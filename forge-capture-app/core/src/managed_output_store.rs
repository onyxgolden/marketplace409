//! Shared managed-output publication / consent / revocation store.
//!
//! One local managed-output authority for existing job renders and PPTX
//! takes, shared by the Rust core and the Python sidecar
//! (`narration-sidecar/managed_output_store.py`) against ONE on-disk
//! contract: same files, same wire format, same lock, same state
//! machine, same recovery rules. Neither language keeps a parallel
//! registry.
//!
//! On-disk contract (under the narration root `<root>`):
//! - `managed-outputs.json` — the authoritative registry (strict
//!   versioned typed schema; v1 legacy rows preserved losslessly,
//!   anything malformed is a HOLD, never a filter or reset).
//! - `.managed-outputs-lock` — the registry lock file. Created once,
//!   never deleted or recreated. OS advisory lock (flock / LockFileEx
//!   via `fs2`) — the same mechanism as the presenter lock, so the
//!   Tauri app process, the Rust core and the Python runner genuinely
//!   exclude each other.
//! - `publication-intents/<txid>.json` — write-ahead intent records,
//!   create-exclusive, state machine
//!   PREPARED -> FILES_PUBLISHED -> REGISTERED -> AUDITED -> COMMITTED
//!   (terminal: COMMITTED / ABORTED / REVOKED; UNCERTAIN quarantines).
//! - `project-fences/<project_id>.json` — project deletion fences.
//! - `audit/audit-log.jsonl` — append-only audit log (format unchanged);
//!   publication events are written under the registry lock.
//!
//! Lock order (mandatory): project lifecycle fence -> presenter lock ->
//! registry lock. A presenter/project lock is NEVER acquired while the
//! registry lock is held.
//!
//! No claim of protection against arbitrary noncooperating OS access: a
//! process that bypasses this store can still corrupt the files. The
//! store detects it (strict validation + HOLD) instead of silently
//! adopting it.
//!
//! The Rust store implements the registry/intent/recovery/access/
//! revocation/fence API used by revocation and acceptance. Job
//! publication itself stays in the Python runner in this PR (it is the
//! only publisher at this base); the generic transaction entry points
//! (`create_intent`, `transition_intent`, `write_registry`,
//! `append_audit_locked`) are the same primitives the future Rust PPTX
//! publisher will compose.

use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

pub const REGISTRY_FILENAME: &str = "managed-outputs.json";
pub const REGISTRY_LOCK_FILENAME: &str = ".managed-outputs-lock";
pub const INTENTS_DIRNAME: &str = "publication-intents";
pub const FENCES_DIRNAME: &str = "project-fences";
pub const AUDIT_FILENAME: &str = "audit-log.jsonl";
pub const REGISTRY_SCHEMA_VERSION: u64 = 2;
pub const INTENT_VERSION: u64 = 1;
pub const REGISTRY_LOCK_TIMEOUT: Duration = Duration::from_secs(30);
const REGISTRY_LOCK_POLL: Duration = Duration::from_millis(50);

pub const INTENT_STATES: [&str; 8] = [
    "PREPARED",
    "FILES_PUBLISHED",
    "REGISTERED",
    "AUDITED",
    "COMMITTED",
    "ABORTED",
    "REVOKED",
    "UNCERTAIN",
];
pub const TERMINAL_STATES: [&str; 3] = ["COMMITTED", "ABORTED", "REVOKED"];
const REGISTRY_STATUSES: [&str; 2] = ["active", "consent_revoked"];
const REGISTRY_KINDS: [&str; 2] = ["job", "pptx"];

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64
        && s.chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
}

fn project_id_valid(id: &str) -> bool {
    // Mirror of `is_valid_project_id` in app/src/pptx_video.rs (and
    // `isValidProjectId` in ui/pptx-project-core.js).
    !id.is_empty()
        && id.len() <= 64
        && id.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn step_id_valid(id: &str) -> bool {
    !id.is_empty() && !id.contains('/') && !id.contains('\\') && id != "." && id != ".."
}

fn utc_now() -> String {
    crate::timestamp::now_utc_iso8601()
}

fn sha256_file_hex(path: &Path) -> Result<String, String> {
    let mut f = fs::File::open(path).map_err(|e| format!("cannot open {}: {e}", path.display()))?;
    let mut h = Sha256::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = f
            .read(&mut buf)
            .map_err(|e| format!("cannot read {}: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(format!("{:x}", h.finalize()))
}

fn atomic_write_json(path: &Path, value: &serde_json::Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = path.with_file_name(format!(
        ".{}.{}.{}.tmp",
        path.file_name().unwrap_or_default().to_string_lossy(),
        std::process::id(),
        stamp
    ));
    let text =
        serde_json::to_string_pretty(value).map_err(|e| format!("cannot encode JSON: {e}"))?;
    {
        let mut f =
            fs::File::create(&tmp).map_err(|e| format!("cannot create {}: {e}", tmp.display()))?;
        f.write_all(text.as_bytes())
            .and_then(|_| f.write_all(b"\n"))
            .and_then(|_| f.sync_all())
            .map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
    }
    fs::rename(&tmp, path).map_err(|e| format!("cannot replace {}: {e}", path.display()))?;
    Ok(())
}

// --- registry lock -----------------------------------------------------------

/// RAII guard for the shared registry lock. Dropping the guard (any
/// return path, including errors) releases the OS lock. The lock file
/// itself is never deleted.
#[derive(Debug)]
pub struct RegistryLock {
    file: fs::File,
}

impl Drop for RegistryLock {
    fn drop(&mut self) {
        use fs2::FileExt;
        let _ = self.file.unlock();
    }
}

/// Hold the shared registry lock for the guard's lifetime. Bounded
/// acquisition (30 s, same as the presenter lock), timeout fails closed.
/// The file is created once and never unlinked or recreated.
pub fn acquire_registry_lock(root: &Path) -> Result<RegistryLock, String> {
    acquire_registry_lock_with_timeout(root, REGISTRY_LOCK_TIMEOUT)
}

pub fn acquire_registry_lock_with_timeout(
    root: &Path,
    timeout: Duration,
) -> Result<RegistryLock, String> {
    let path = root.join(REGISTRY_LOCK_FILENAME);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("cannot create narration root: {e}"))?;
    }
    let file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .open(&path)
        .map_err(|e| format!("cannot open registry lock file: {e}"))?;
    use fs2::FileExt;
    let deadline = Instant::now() + timeout;
    loop {
        match file.try_lock_exclusive() {
            Ok(()) => return Ok(RegistryLock { file }),
            Err(e) if e.kind() == ErrorKind::WouldBlock => {
                if Instant::now() >= deadline {
                    return Err(format!(
                        "timed out waiting {timeout:?} for the managed-outputs \
                         registry lock (another process holds it)"
                    ));
                }
                std::thread::sleep(REGISTRY_LOCK_POLL);
            }
            Err(e) => {
                return Err(format!("cannot lock registry lock file: {e}"));
            }
        }
    }
}

// --- owned-path validation ---------------------------------------------------

fn canonical_root(root: &Path) -> PathBuf {
    // fs::canonicalize requires existence; the narration root always
    // exists by the time the store runs (the lock file creation above
    // creates it). Fall back to the lexical path when it does not.
    fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf())
}

fn app_data_root(root: &Path) -> PathBuf {
    // Production layout: `<app>/narration` next to `<app>/PptxVideos`.
    if root.file_name().is_some_and(|n| n == "narration") {
        root.parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| root.to_path_buf())
    } else {
        root.to_path_buf()
    }
}

fn owner_dir_for(root: &Path, kind: &str, row_id: &str, project_id: Option<&str>) -> PathBuf {
    if kind == "job" {
        canonical_root(root).join("jobs").join(row_id)
    } else {
        canonical_root(&app_data_root(root))
            .join("PptxVideos")
            .join(project_id.unwrap_or_default())
    }
}

/// Validate an owned destination path. Returns the absolute canonical
/// path.
///
/// Destinations are root-relative: `jobs/<id>/output.mp4` for jobs
/// (narration-root-relative, the v1 convention), and
/// `PptxVideos/<project>/...` for PPTX takes (app-data-root-relative,
/// because the PPTX project tree is a sibling of the narration root).
/// The canonicalized path must stay inside the output's owner
/// directory (rejects symlink/junction escapes and external
/// destinations); on Windows the canonical path must also spell the
/// same file (rejects case aliases for an existing file).
pub fn validate_owned_destination(
    root: &Path,
    destination: &str,
    kind: &str,
    row_id: &str,
    project_id: Option<&str>,
) -> Result<PathBuf, String> {
    if destination.is_empty() {
        return Err("destination must be a non-empty relative path".to_string());
    }
    if destination.starts_with('/')
        || destination.starts_with('\\')
        || destination.chars().take(3).any(|c| c == ':')
    {
        return Err(format!(
            "destination {destination:?} must be relative, not absolute"
        ));
    }
    if destination.contains('\\') {
        return Err(format!(
            "destination {destination:?} must use '/' separators"
        ));
    }
    let parts: Vec<&str> = destination.split('/').collect();
    if parts
        .iter()
        .any(|p| p.is_empty() || *p == "." || *p == "..")
    {
        return Err(format!(
            "destination {destination:?} has an empty, '.' or '..' segment"
        ));
    }
    if kind != "job" && kind != "pptx" {
        return Err(format!("unknown kind: {kind:?}"));
    }
    let base = if kind == "job" {
        canonical_root(root)
    } else {
        canonical_root(&app_data_root(root))
    };
    let owner = owner_dir_for(root, kind, row_id, project_id);
    let candidate = parts.iter().fold(base, |acc, p| acc.join(p));
    // Canonicalize what exists: the full path when the file exists,
    // else the deepest existing prefix, joined lexically below it.
    // A symlink/junction in any existing prefix that points outside
    // the owner dir is caught by the containment check.
    let mut existing = candidate.clone();
    let mut suffix: Vec<String> = Vec::new();
    while !existing.exists() {
        match existing.file_name() {
            Some(name) => {
                suffix.push(name.to_string_lossy().into_owned());
                existing = existing.parent().unwrap_or(&existing).to_path_buf();
            }
            None => break,
        }
    }
    let mut canon = fs::canonicalize(&existing)
        .map_err(|e| format!("cannot resolve {}: {e}", existing.display()))?;
    suffix.reverse();
    for s in &suffix {
        canon = canon.join(s);
    }
    if !canon.starts_with(&owner) {
        return Err(format!(
            "destination {destination:?} is outside its owner directory {}",
            owner.display()
        ));
    }
    if cfg!(windows) {
        // On a case-insensitive filesystem the canonical path spells
        // the on-disk case; a case-variant spelling of an existing
        // file fails here.
        let canon_s = canon.to_string_lossy().to_lowercase();
        let cand_s = candidate.to_string_lossy().to_lowercase();
        if canon_s != cand_s {
            return Err(format!(
                "destination {destination:?} is an alias for a different path"
            ));
        }
    }
    Ok(canon)
}

// --- registry (strict versioned typed schema) -------------------------------

fn empty_registry() -> serde_json::Value {
    serde_json::json!({ "version": REGISTRY_SCHEMA_VERSION, "outputs": [] })
}

fn row_identity(row: &serde_json::Value, version: u64) -> (Option<String>, Option<String>) {
    if version == 1 {
        (
            Some("job".to_string()),
            row.get("job_id")
                .and_then(|v| v.as_str())
                .map(str::to_string),
        )
    } else {
        (
            row.get("kind").and_then(|v| v.as_str()).map(str::to_string),
            row.get("id").and_then(|v| v.as_str()).map(str::to_string),
        )
    }
}

/// Strict validation of a registry document. Returns error strings
/// (empty means valid). Unknown fields are allowed and preserved.
/// Anything malformed is an error: the caller must HOLD, never filter
/// or reset.
pub fn validate_registry_doc(doc: &serde_json::Value) -> Vec<String> {
    let mut errors = Vec::new();
    let obj = match doc.as_object() {
        Some(o) => o,
        None => return vec!["registry must be a JSON object".to_string()],
    };
    let version = obj.get("version").and_then(|v| v.as_u64());
    if version != Some(1) && version != Some(2) {
        return vec![format!(
            "registry version must be 1 or 2, got {:?}",
            obj.get("version")
        )];
    }
    let version = version.unwrap();
    let outputs = match obj.get("outputs").and_then(|v| v.as_array()) {
        Some(o) => o,
        None => return vec!["registry 'outputs' must be a list".to_string()],
    };
    let mut seen: Vec<(String, String)> = Vec::new();
    for (idx, row) in outputs.iter().enumerate() {
        let where_ = format!("outputs[{idx}]");
        let Some(row_obj) = row.as_object() else {
            errors.push(format!("{where_} must be an object"));
            continue;
        };
        if version == 1 {
            for field in [
                "job_id",
                "presenter_id",
                "output_file",
                "output_sha256",
                "status",
            ] {
                if row_obj
                    .get(field)
                    .and_then(|v| v.as_str())
                    .is_none_or(|s| s.is_empty())
                {
                    errors.push(format!("{where_}.{field} is required"));
                }
            }
            if let Some(h) = row_obj.get("output_sha256").and_then(|v| v.as_str()) {
                if !is_sha256_hex(h) {
                    errors.push(format!("{where_}.output_sha256 must be 64 lowercase hex"));
                }
            }
        } else {
            let kind = row_obj.get("kind").and_then(|v| v.as_str());
            if kind != Some("job") && kind != Some("pptx") {
                errors.push(format!("{where_}.kind must be one of [\"job\", \"pptx\"]"));
            }
            if row_obj
                .get("id")
                .and_then(|v| v.as_str())
                .is_none_or(|s| s.is_empty())
            {
                errors.push(format!("{where_}.id is required"));
            }
            if row_obj
                .get("presenter_id")
                .and_then(|v| v.as_str())
                .is_none_or(|s| s.is_empty())
            {
                errors.push(format!("{where_}.presenter_id is required"));
            }
            if row_obj
                .get("destination")
                .and_then(|v| v.as_str())
                .is_none_or(|s| s.is_empty())
            {
                errors.push(format!("{where_}.destination is required"));
            }
            match row_obj.get("content_sha256").and_then(|v| v.as_str()) {
                Some(h) if is_sha256_hex(h) => {}
                _ => errors.push(format!("{where_}.content_sha256 must be 64 lowercase hex")),
            }
            if row_obj
                .get("transaction_id")
                .and_then(|v| v.as_str())
                .is_none_or(|s| s.is_empty())
            {
                errors.push(format!("{where_}.transaction_id is required"));
            }
            if let Some(auth) = row_obj.get("authorization") {
                if !auth.is_object() {
                    errors.push(format!("{where_}.authorization must be an object"));
                }
            }
            if kind == Some("pptx") {
                if row_obj
                    .get("project_id")
                    .and_then(|v| v.as_str())
                    .is_none_or(|s| s.is_empty())
                {
                    errors.push(format!("{where_}.project_id is required for pptx rows"));
                }
                if row_obj
                    .get("step_id")
                    .and_then(|v| v.as_str())
                    .is_none_or(|s| s.is_empty())
                {
                    errors.push(format!("{where_}.step_id is required for pptx rows"));
                }
            }
        }
        match row_obj.get("status").and_then(|v| v.as_str()) {
            Some(s) if REGISTRY_STATUSES.contains(&s) => {}
            other => errors.push(format!(
                "{where_}.status must be one of {:?}, got {other:?}",
                REGISTRY_STATUSES
            )),
        }
        let (k, i) = row_identity(row, version);
        if let (Some(k), Some(i)) = (k, i) {
            if seen.contains(&(k.clone(), i.clone())) {
                errors.push(format!(
                    "duplicate registry identity ({k}, {i}) at {where_}"
                ));
            } else {
                seen.push((k, i));
            }
        }
    }
    errors
}

/// Read and strictly validate the registry. Missing file means no
/// managed outputs (empty v2 doc). Malformed JSON, wrong schema/version,
/// missing outputs, non-object rows, duplicates or conflicting entries
/// raise an error — HOLD, original bytes untouched. Callers must hold
/// the registry lock for a consistent read.
pub fn read_registry(root: &Path) -> Result<serde_json::Value, String> {
    let path = root.join(REGISTRY_FILENAME);
    if path.exists() && !path.is_file() {
        return Err(format!(
            "managed outputs registry {} is not a file (HOLD)",
            path.display()
        ));
    }
    let bytes = match fs::read(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(empty_registry()),
        Err(e) => return Err(format!("cannot read managed outputs: {e}")),
    };
    let doc: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|e| format!("managed outputs are corrupt: {e}"))?;
    let errors = validate_registry_doc(&doc);
    if !errors.is_empty() {
        return Err(format!(
            "managed-outputs registry is invalid (HOLD, bytes preserved): {}",
            errors.join("; ")
        ));
    }
    Ok(doc)
}

/// Validate then atomically write the registry. The caller MUST hold
/// the registry lock. Validation failure raises before any byte is
/// written.
pub fn write_registry(root: &Path, doc: &serde_json::Value) -> Result<(), String> {
    let errors = validate_registry_doc(doc);
    if !errors.is_empty() {
        return Err(format!(
            "refusing to write an invalid registry: {}",
            errors.join("; ")
        ));
    }
    atomic_write_json(&root.join(REGISTRY_FILENAME), doc)
}

pub fn find_row<'a>(
    doc: &'a serde_json::Value,
    kind: &str,
    row_id: &str,
) -> Option<&'a serde_json::Value> {
    let version = doc.get("version").and_then(|v| v.as_u64()).unwrap_or(2);
    doc.get("outputs")
        .and_then(|v| v.as_array())
        .and_then(|rows| {
            rows.iter().find(|row| {
                let (k, i) = row_identity(row, version);
                k.as_deref() == Some(kind) && i.as_deref() == Some(row_id)
            })
        })
}

fn row_content_hash(row: &serde_json::Value, version: u64) -> Option<String> {
    if version == 1 {
        row.get("output_sha256")
            .and_then(|v| v.as_str())
            .map(str::to_string)
    } else {
        row.get("content_sha256")
            .and_then(|v| v.as_str())
            .map(str::to_string)
    }
}

// --- intents -----------------------------------------------------------------

fn intent_path(root: &Path, transaction_id: &str) -> PathBuf {
    root.join(INTENTS_DIRNAME)
        .join(format!("{transaction_id}.json"))
}

fn validate_intent(intent: &serde_json::Value) -> Vec<String> {
    let mut errors = Vec::new();
    let Some(o) = intent.as_object() else {
        return vec!["intent must be a JSON object".to_string()];
    };
    if o.get("version").and_then(|v| v.as_u64()) != Some(INTENT_VERSION) {
        errors.push(format!(
            "intent version must be {INTENT_VERSION}, got {:?}",
            o.get("version")
        ));
    }
    if o.get("transaction_id")
        .and_then(|v| v.as_str())
        .is_none_or(|s| s.is_empty())
    {
        errors.push("intent.transaction_id is required".to_string());
    }
    let kind = o.get("kind").and_then(|v| v.as_str());
    if kind != Some("job") && kind != Some("pptx") {
        errors.push("intent.kind must be one of [\"job\", \"pptx\"]".to_string());
    }
    if o.get("id")
        .and_then(|v| v.as_str())
        .is_none_or(|s| s.is_empty())
    {
        errors.push("intent.id is required".to_string());
    }
    if o.get("presenter_id")
        .and_then(|v| v.as_str())
        .is_none_or(|s| s.is_empty())
    {
        errors.push("intent.presenter_id is required".to_string());
    }
    if kind == Some("pptx") {
        if o.get("project_id")
            .and_then(|v| v.as_str())
            .is_none_or(|s| s.is_empty())
        {
            errors.push("intent.project_id is required for pptx intents".to_string());
        }
        if o.get("step_id")
            .and_then(|v| v.as_str())
            .is_none_or(|s| s.is_empty())
        {
            errors.push("intent.step_id is required for pptx intents".to_string());
        }
    }
    if o.get("destination")
        .and_then(|v| v.as_str())
        .is_none_or(|s| s.is_empty())
    {
        errors.push("intent.destination is required".to_string());
    }
    match o.get("content_sha256").and_then(|v| v.as_str()) {
        Some(h) if is_sha256_hex(h) => {}
        _ => errors.push("intent.content_sha256 must be 64 lowercase hex".to_string()),
    }
    if !o.get("content_bytes").and_then(|v| v.as_u64()).is_some() {
        errors.push("intent.content_bytes must be a non-negative integer".to_string());
    }
    if !o.get("authorization").is_some_and(|v| v.is_object()) {
        errors.push("intent.authorization must be an object".to_string());
    }
    if !o
        .get("state")
        .and_then(|v| v.as_str())
        .is_some_and(|s| INTENT_STATES.contains(&s))
    {
        errors.push(format!("intent.state must be one of {:?}", INTENT_STATES));
    }
    match o.get("derivatives").and_then(|v| v.as_array()) {
        Some(list) => {
            for (idx, d) in list.iter().enumerate() {
                if !d.is_object()
                    || d.get("path")
                        .and_then(|v| v.as_str())
                        .is_none_or(|s| s.is_empty())
                {
                    errors.push(format!("intent.derivatives[{idx}].path is required"));
                } else if let Some(k) = d.get("kind").and_then(|v| v.as_str()) {
                    if k != "file" && k != "dir" {
                        errors.push(format!(
                            "intent.derivatives[{idx}].kind must be 'file' or 'dir'"
                        ));
                    }
                }
            }
        }
        None => errors.push("intent.derivatives must be a list".to_string()),
    }
    if !o.get("history").is_some_and(|v| v.is_array()) {
        errors.push("intent.history must be a list".to_string());
    }
    errors
}

fn allowed_transition(from: &str, to: &str) -> bool {
    matches!(
        (from, to),
        ("PREPARED", "FILES_PUBLISHED")
            | ("PREPARED", "ABORTED")
            | ("PREPARED", "REVOKED")
            | ("PREPARED", "UNCERTAIN")
            | ("FILES_PUBLISHED", "REGISTERED")
            | ("FILES_PUBLISHED", "ABORTED")
            | ("FILES_PUBLISHED", "REVOKED")
            | ("FILES_PUBLISHED", "UNCERTAIN")
            | ("REGISTERED", "AUDITED")
            | ("REGISTERED", "ABORTED")
            | ("REGISTERED", "REVOKED")
            | ("REGISTERED", "UNCERTAIN")
            | ("AUDITED", "COMMITTED")
            | ("AUDITED", "ABORTED")
            | ("AUDITED", "REVOKED")
            | ("AUDITED", "UNCERTAIN")
            | ("UNCERTAIN", "ABORTED")
            | ("UNCERTAIN", "REVOKED")
    )
}

/// Create a PREPARED intent record, create-exclusive. The caller MUST
/// hold the registry lock.
pub fn create_intent(
    root: &Path,
    kind: &str,
    row_id: &str,
    presenter_id: &str,
    project_id: Option<&str>,
    step_id: Option<&str>,
    destination: &str,
    content_sha256: &str,
    content_bytes: u64,
    authorization: &serde_json::Value,
    derivatives: &[serde_json::Value],
) -> Result<serde_json::Value, String> {
    if kind != "job" && kind != "pptx" {
        return Err(format!("intent kind must be one of {:?}", REGISTRY_KINDS));
    }
    if !crate::narration::presenter_id_valid(presenter_id) {
        return Err(format!("invalid presenter id: {presenter_id:?}"));
    }
    if row_id.is_empty() || row_id.contains('/') || row_id.contains('\\') {
        return Err(format!("invalid intent id: {row_id:?}"));
    }
    if kind == "pptx" {
        if !project_id.is_some_and(project_id_valid) {
            return Err(format!("invalid project id: {project_id:?}"));
        }
        if !step_id.is_some_and(step_id_valid) {
            return Err(format!("invalid step id: {step_id:?}"));
        }
    }
    if !is_sha256_hex(content_sha256) {
        return Err("intent content_sha256 must be 64 lowercase hex".to_string());
    }
    if !authorization.is_object() {
        return Err("intent authorization must be an object".to_string());
    }
    validate_owned_destination(root, destination, kind, row_id, project_id)?;
    let intent_dir = root.join(INTENTS_DIRNAME);
    fs::create_dir_all(&intent_dir).map_err(|e| format!("cannot create intents dir: {e}"))?;
    for _ in 0..8 {
        let transaction_id = {
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            format!("{:x}{:x}", std::process::id(), stamp)
        };
        let path = intent_path(root, &transaction_id);
        if path.exists() {
            continue;
        }
        let now = utc_now();
        let intent = serde_json::json!({
            "version": INTENT_VERSION,
            "transaction_id": transaction_id,
            "kind": kind,
            "id": row_id,
            "presenter_id": presenter_id,
            "project_id": project_id,
            "step_id": step_id,
            "destination": destination,
            "content_sha256": content_sha256,
            "content_bytes": content_bytes,
            "authorization": authorization,
            "derivatives": derivatives,
            "state": "PREPARED",
            "created_at": now,
            "updated_at": now,
            "history": [{"state": "PREPARED", "at": now,
                         "note": "intent persisted before any final visibility"}],
        });
        let errors = validate_intent(&intent);
        if !errors.is_empty() {
            return Err(format!(
                "refusing to create an invalid intent: {}",
                errors.join("; ")
            ));
        }
        // Create-exclusive: O_EXCL via OpenOptions, then write + sync.
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|e| format!("cannot create intent record: {e}"))?;
        let text = serde_json::to_string_pretty(&intent)
            .map_err(|e| format!("cannot encode intent: {e}"))?;
        f.write_all(text.as_bytes())
            .and_then(|_| f.write_all(b"\n"))
            .and_then(|_| f.sync_all())
            .map_err(|e| format!("cannot write intent record: {e}"))?;
        return Ok(intent);
    }
    Err("could not mint a unique transaction id".to_string())
}

/// Load and validate one intent record. Missing or malformed is an
/// error (malformed intent files are never trusted).
pub fn load_intent(root: &Path, transaction_id: &str) -> Result<serde_json::Value, String> {
    if transaction_id.is_empty() || transaction_id.contains('/') || transaction_id.contains('\\') {
        return Err(format!("invalid transaction id: {transaction_id:?}"));
    }
    let path = intent_path(root, transaction_id);
    if !path.is_file() {
        return Err(format!("no intent record {transaction_id}"));
    }
    let bytes = fs::read(&path).map_err(|e| format!("cannot read intent {transaction_id}: {e}"))?;
    let doc: serde_json::Value = serde_json::from_slice(&bytes)
        .map_err(|e| format!("intent {transaction_id} is corrupt: {e}"))?;
    let errors = validate_intent(&doc);
    if !errors.is_empty() {
        return Err(format!(
            "intent {transaction_id} is invalid (HOLD): {}",
            errors.join("; ")
        ));
    }
    Ok(doc)
}

/// All intent records: (valid, malformed file names). Malformed files
/// are reported by name, never trusted or deleted.
pub fn list_intents(root: &Path) -> (Vec<serde_json::Value>, Vec<String>) {
    let mut valid = Vec::new();
    let mut malformed = Vec::new();
    let dir = root.join(INTENTS_DIRNAME);
    let Ok(entries) = fs::read_dir(&dir) else {
        return (valid, malformed);
    };
    let mut names: Vec<String> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.ends_with(".json") {
            names.push(name);
        }
    }
    names.sort();
    for name in names {
        let path = dir.join(&name);
        let Ok(bytes) = fs::read(&path) else {
            malformed.push(name);
            continue;
        };
        let Ok(doc) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
            malformed.push(name);
            continue;
        };
        if validate_intent(&doc).is_empty() {
            valid.push(doc);
        } else {
            malformed.push(name);
        }
    }
    (valid, malformed)
}

/// Move an intent to a new state, atomically. The transition must be
/// allowed; anything else is an error and the file is untouched. The
/// caller MUST hold the registry lock.
pub fn transition_intent(
    root: &Path,
    transaction_id: &str,
    to_state: &str,
    note: &str,
) -> Result<serde_json::Value, String> {
    if !INTENT_STATES.contains(&to_state) {
        return Err(format!("unknown intent state: {to_state:?}"));
    }
    let mut intent = load_intent(root, transaction_id)?;
    let current = intent
        .get("state")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if !allowed_transition(&current, to_state) {
        return Err(format!(
            "intent {transaction_id} cannot move {current} -> {to_state}"
        ));
    }
    intent["state"] = serde_json::Value::String(to_state.to_string());
    let updated_at = utc_now();
    intent["updated_at"] = serde_json::Value::String(updated_at.clone());
    if let Some(history) = intent.get_mut("history").and_then(|v| v.as_array_mut()) {
        history.push(serde_json::json!({
            "state": to_state,
            "at": updated_at,
            "note": note,
        }));
    }
    atomic_write_json(&intent_path(root, transaction_id), &intent)?;
    Ok(intent)
}

// --- authorization identity (exact consent/enrollment/model binding) --------

fn read_presenter_json(
    root: &Path,
    presenter_id: &str,
    name: &str,
) -> Result<Option<serde_json::Value>, String> {
    let path = root.join("presenters").join(presenter_id).join(name);
    match fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|e| format!("{name} for {presenter_id} is corrupt: {e}"))
            .map(Some),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("cannot read {name} for {presenter_id}: {e}")),
    }
}

/// Capture the exact qualified authorization identity for a presenter
/// at dispatch/start. Same snapshot shape as the Python store. Fails
/// closed when consent is missing/revoked, the scope lacks "voice",
/// the artifact hash does not match the stored file, enrollment is
/// missing/inactive, or any identity file is corrupt.
pub fn capture_authorization(root: &Path, presenter_id: &str) -> Result<serde_json::Value, String> {
    if !crate::narration::presenter_id_valid(presenter_id) {
        return Err(format!("invalid presenter id: {presenter_id:?}"));
    }
    let presenter_dir = root.join("presenters").join(presenter_id);
    let consent = read_presenter_json(root, presenter_id, "consent.json")?
        .ok_or_else(|| format!("consent_missing for presenter {presenter_id:?}"))?;
    if !consent.is_object() {
        return Err(format!(
            "consent receipt for {presenter_id:?} is not an object"
        ));
    }
    if consent.get("status").and_then(|v| v.as_str()) != Some("active") {
        return Err(format!("consent_revoked for presenter {presenter_id:?}"));
    }
    let scope: Vec<String> = consent
        .get("scope")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    if !scope.iter().any(|s| s == "voice") {
        return Err(format!(
            "consent scope for {presenter_id:?} lacks 'voice': {scope:?}"
        ));
    }
    let artifact_rel = consent
        .get("consent_artifact_path")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let expected = consent
        .get("artifact_sha256")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if artifact_rel.is_empty() || !is_sha256_hex(&expected) {
        return Err(format!(
            "consent receipt for {presenter_id:?} has no valid artifact digest"
        ));
    }
    let artifact = if Path::new(&artifact_rel).is_absolute() {
        PathBuf::from(&artifact_rel)
    } else {
        presenter_dir.join(&artifact_rel)
    };
    if !artifact.is_file() {
        return Err(format!(
            "consent artifact missing for {presenter_id:?}: {artifact_rel:?}"
        ));
    }
    if sha256_file_hex(&artifact)? != expected {
        return Err(format!(
            "consent_hash_mismatch for presenter {presenter_id:?}"
        ));
    }
    let enrollment = read_presenter_json(root, presenter_id, "enrollment.json")?
        .ok_or_else(|| format!("no enrollment for presenter {presenter_id:?}"))?;
    if !enrollment.is_object() {
        return Err(format!("enrollment for {presenter_id:?} is not an object"));
    }
    if enrollment.get("status").and_then(|v| v.as_str()) != Some("active") {
        return Err(format!(
            "enrollment not active for presenter {presenter_id:?}: {:?}",
            enrollment.get("status")
        ));
    }
    let embedding_path = presenter_dir.join("speaker_embedding.json");
    let embedding_sha = if embedding_path.is_file() {
        Some(sha256_file_hex(&embedding_path)?)
    } else {
        None
    };
    let mut scope_sorted = scope.clone();
    scope_sorted.sort();
    Ok(serde_json::json!({
        "consent_receipt_version": consent.get("version"),
        "consent_artifact_sha256": expected,
        "consent_scope": scope_sorted,
        "enrollment_status": enrollment.get("status"),
        "enrollment_consent_receipt_version": enrollment.get("consent_receipt_version"),
        "enrollment_consent_artifact_sha256": enrollment.get("consent_artifact_sha256"),
        "model_id": enrollment.get("model_id"),
        "model_version": enrollment.get("model_version"),
        "model_code_commit": enrollment.get("model_code_commit"),
        "weights_sha256": enrollment.get("weights_sha256"),
        "reference_audio_sha256": enrollment.get("reference_audio_sha256"),
        "preprocessing_version": enrollment.get("preprocessing_version"),
        "speaker_embedding_sha256": embedding_sha,
    }))
}

/// Re-check the SAME authorization identities captured at dispatch.
/// Any difference raises an error: the work is invalidated and must
/// not publish.
pub fn verify_authorization(
    root: &Path,
    presenter_id: &str,
    snapshot: &serde_json::Value,
) -> Result<(), String> {
    if !snapshot.is_object() {
        return Err("authorization snapshot must be an object".to_string());
    }
    let current = capture_authorization(root, presenter_id)?;
    for key in [
        "consent_receipt_version",
        "consent_artifact_sha256",
        "consent_scope",
        "enrollment_status",
        "enrollment_consent_receipt_version",
        "enrollment_consent_artifact_sha256",
        "model_id",
        "model_version",
        "model_code_commit",
        "weights_sha256",
        "reference_audio_sha256",
        "preprocessing_version",
        "speaker_embedding_sha256",
    ] {
        if snapshot.get(key) != current.get(key) {
            return Err(format!(
                "authorization changed during generation for presenter \
                 {presenter_id:?}: {key} was {:?}, now {:?} — refusing publication",
                snapshot.get(key),
                current.get(key)
            ));
        }
    }
    Ok(())
}

// --- audit (coordinated writer) ----------------------------------------------

/// Append one JSON line to audit/audit-log.jsonl. The caller MUST hold
/// the registry lock. Single write of line + newline, then sync, so
/// concurrent writers cannot interleave bytes. Format unchanged.
pub fn append_audit_locked(root: &Path, event: &serde_json::Value) -> Result<(), String> {
    let audit_dir = root.join("audit");
    fs::create_dir_all(&audit_dir).map_err(|e| format!("cannot create audit dir: {e}"))?;
    let mut line = serde_json::Map::new();
    line.insert("at".to_string(), serde_json::Value::String(utc_now()));
    if let Some(map) = event.as_object() {
        for (k, v) in map {
            line.insert(k.clone(), v.clone());
        }
    }
    let text = serde_json::to_string(&serde_json::Value::Object(line))
        .map_err(|e| format!("cannot encode audit event: {e}"))?;
    let path = audit_dir.join(AUDIT_FILENAME);
    let mut f = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("cannot open audit log: {e}"))?;
    f.write_all(text.as_bytes())
        .and_then(|_| f.write_all(b"\n"))
        .and_then(|_| f.sync_all())
        .map_err(|e| format!("cannot append to audit log: {e}"))?;
    Ok(())
}

/// Coordinated audit append: acquires the registry lock, appends one
/// line, releases. All audit writers go through here.
pub fn append_audit_event(root: &Path, event: &serde_json::Value) -> Result<(), String> {
    let _lock = acquire_registry_lock(root)?;
    append_audit_locked(root, event)
}

/// Read the audit log as parsed JSON lines. A torn trailing line (crash
/// mid-append) is skipped and counted — never deleted, never treated as
/// an event. Returns (events, torn_tail).
pub fn read_audit_events(root: &Path) -> (Vec<serde_json::Value>, usize) {
    let path = root.join("audit").join(AUDIT_FILENAME);
    let Ok(raw) = fs::read(&path) else {
        return (Vec::new(), 0);
    };
    let mut events = Vec::new();
    let mut torn = 0;
    for line in raw.split(|b| *b == b'\n') {
        if line.iter().all(|b| b.is_ascii_whitespace()) {
            continue;
        }
        match serde_json::from_slice::<serde_json::Value>(line) {
            Ok(v) => events.push(v),
            Err(_) => torn += 1,
        }
    }
    (events, torn)
}

// --- recovery ------------------------------------------------------------------

fn destination_matches(root: &Path, intent: &serde_json::Value) -> bool {
    let Some(destination) = intent.get("destination").and_then(|v| v.as_str()) else {
        return false;
    };
    let kind = intent.get("kind").and_then(|v| v.as_str()).unwrap_or("");
    let row_id = intent.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let project_id = intent.get("project_id").and_then(|v| v.as_str());
    let Ok(path) = validate_owned_destination(root, destination, kind, row_id, project_id) else {
        return false;
    };
    if !path.is_file() {
        return false;
    }
    let Ok(meta) = fs::metadata(&path) else {
        return false;
    };
    if meta.len()
        != intent
            .get("content_bytes")
            .and_then(|v| v.as_u64())
            .unwrap_or(u64::MAX)
    {
        return false;
    }
    match sha256_file_hex(&path) {
        Ok(h) => Some(h.as_str()) == intent.get("content_sha256").and_then(|v| v.as_str()),
        Err(_) => false,
    }
}

/// Delete ONLY the intent's proven owned derivatives (destination +
/// listed derivatives), each validated against its owner directory
/// first. Returns the paths actually removed. A path that fails
/// validation is never touched.
fn delete_owned_derivatives(root: &Path, intent: &serde_json::Value) -> Vec<String> {
    let mut removed = Vec::new();
    let kind = intent.get("kind").and_then(|v| v.as_str()).unwrap_or("");
    let row_id = intent.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let project_id = intent.get("project_id").and_then(|v| v.as_str());
    let mut entries: Vec<(String, String)> = vec![(
        intent
            .get("destination")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        "file".to_string(),
    )];
    if let Some(list) = intent.get("derivatives").and_then(|v| v.as_array()) {
        for d in list {
            let p = d
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let k = d
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("file")
                .to_string();
            entries.push((p, k));
        }
    }
    for (rel, entry_kind) in entries {
        if rel.is_empty() {
            continue;
        }
        let Ok(path) = validate_owned_destination(root, &rel, kind, row_id, project_id) else {
            continue;
        };
        if entry_kind == "dir" {
            if path.is_dir() && fs::remove_dir_all(&path).is_ok() {
                removed.push(rel);
            }
        } else if path.is_file() && fs::remove_file(&path).is_ok() {
            removed.push(rel);
        }
    }
    removed
}

fn recover_intent_locked(root: &Path, intent: &serde_json::Value) -> Result<&'static str, String> {
    let tx_id = intent
        .get("transaction_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let kind = intent
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let row_id = intent
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let presenter_id = intent
        .get("presenter_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let state = intent
        .get("state")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    // Authorization first: a revoked/replaced identity invalidates the
    // work no matter how far publication got.
    let auth_ok = intent
        .get("authorization")
        .is_some_and(|snap| verify_authorization(root, &presenter_id, snap).is_ok());
    if !auth_ok {
        delete_owned_derivatives(root, intent);
        transition_intent(
            root,
            &tx_id,
            "REVOKED",
            "authorization revoked or replaced while unresolved",
        )?;
        return Ok("revoked");
    }
    if kind == "job" {
        let job_dir = root.join("jobs").join(&row_id);
        let done = job_dir.join(".done").is_file();
        let failed = job_dir.join(".failed").is_file();
        let result_path = job_dir.join("result.json");
        let mut result_done = false;
        if let Ok(bytes) = fs::read(&result_path) {
            if let Ok(result) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                result_done = result.get("status").and_then(|v| v.as_str()) == Some("done");
            }
        }
        let bytes_ok = destination_matches(root, intent);
        if failed && !result_done {
            delete_owned_derivatives(root, intent);
            transition_intent(
                root,
                &tx_id,
                "ABORTED",
                "job terminally failed — publication did not complete",
            )?;
            return Ok("aborted");
        }
        if state == "PREPARED" && !bytes_ok {
            delete_owned_derivatives(root, intent);
            transition_intent(
                root,
                &tx_id,
                "ABORTED",
                "no matching finals at PREPARED — publication never started",
            )?;
            return Ok("aborted");
        }
        if result_done
            && bytes_ok
            && (done || ["FILES_PUBLISHED", "REGISTERED", "AUDITED"].contains(&state.as_str()))
        {
            let mut doc = read_registry(root)?;
            let version = doc
                .get("version")
                .and_then(|v| v.as_u64())
                .unwrap_or(REGISTRY_SCHEMA_VERSION);
            let row_missing_or_other_tx = match find_row(&doc, &kind, &row_id) {
                None => true,
                Some(row) => {
                    row.get("transaction_id").and_then(|v| v.as_str()) != Some(tx_id.as_str())
                }
            };
            if row_missing_or_other_tx {
                let row = serde_json::json!({
                    "kind": kind, "id": row_id,
                    "presenter_id": presenter_id,
                    "project_id": intent.get("project_id"),
                    "step_id": intent.get("step_id"),
                    "destination": intent.get("destination"),
                    "content_sha256": intent.get("content_sha256"),
                    "content_bytes": intent.get("content_bytes"),
                    "status": "active", "transaction_id": tx_id,
                    "publication_state": "committed",
                    "authorization": intent.get("authorization"),
                    "job_id": row_id,
                    "output_file": intent.get("destination"),
                    "output_sha256": intent.get("content_sha256"),
                });
                if let Some(outputs) = doc.get_mut("outputs").and_then(|v| v.as_array_mut()) {
                    outputs.retain(|r| {
                        row_identity(r, version) != (Some(kind.clone()), Some(row_id.clone()))
                    });
                    outputs.push(row);
                }
                doc["version"] = serde_json::Value::from(REGISTRY_SCHEMA_VERSION);
                write_registry(root, &doc)?;
            }
            let mut cur = state.clone();
            if cur == "PREPARED" {
                transition_intent(root, &tx_id, "FILES_PUBLISHED", "recovery: finals verified")?;
                cur = "FILES_PUBLISHED".to_string();
            }
            if cur == "FILES_PUBLISHED" {
                transition_intent(root, &tx_id, "REGISTERED", "recovery: registry row ensured")?;
                cur = "REGISTERED".to_string();
            }
            if cur == "REGISTERED" {
                let (events, _) = read_audit_events(root);
                if !events.iter().any(|e| {
                    e.get("transaction_id").and_then(|v| v.as_str()) == Some(tx_id.as_str())
                        && e.get("event").and_then(|v| v.as_str()) == Some("job_completed")
                }) {
                    append_audit_locked(
                        root,
                        &serde_json::json!({
                            "event": "job_completed", "job_id": row_id,
                            "presenter_id": presenter_id,
                            "output_sha256": intent.get("content_sha256"),
                            "transaction_id": tx_id,
                            "destination": intent.get("destination"),
                            "content_sha256": intent.get("content_sha256"),
                        }),
                    )?;
                }
                transition_intent(root, &tx_id, "AUDITED", "recovery: audit event ensured")?;
            }
            if !done {
                let _ = fs::write(job_dir.join(".done"), b"");
                let _ = fs::remove_file(job_dir.join(".processing"));
            }
            transition_intent(
                root,
                &tx_id,
                "COMMITTED",
                "recovery: publication provably complete",
            )?;
            return Ok("committed");
        }
    } else {
        // pptx: no job markers; the registry row + live bytes decide.
        let doc = read_registry(root)?;
        let row = find_row(&doc, &kind, &row_id);
        let bytes_ok = destination_matches(root, intent);
        if (state == "REGISTERED" || state == "AUDITED")
            && row.is_some_and(|r| {
                r.get("transaction_id").and_then(|v| v.as_str()) == Some(tx_id.as_str())
            })
            && bytes_ok
        {
            if state == "REGISTERED" {
                let (events, _) = read_audit_events(root);
                if !events.iter().any(|e| {
                    e.get("transaction_id").and_then(|v| v.as_str()) == Some(tx_id.as_str())
                }) {
                    append_audit_locked(
                        root,
                        &serde_json::json!({
                            "event": "pptx_output_published",
                            "project_id": intent.get("project_id"),
                            "step_id": intent.get("step_id"),
                            "presenter_id": presenter_id,
                            "transaction_id": tx_id,
                            "destination": intent.get("destination"),
                            "content_sha256": intent.get("content_sha256"),
                        }),
                    )?;
                }
                transition_intent(root, &tx_id, "AUDITED", "recovery: audit event ensured")?;
            }
            transition_intent(
                root,
                &tx_id,
                "COMMITTED",
                "recovery: publication provably complete",
            )?;
            return Ok("committed");
        }
        if state == "FILES_PUBLISHED" && bytes_ok {
            let mut doc = read_registry(root)?;
            let version = doc
                .get("version")
                .and_then(|v| v.as_u64())
                .unwrap_or(REGISTRY_SCHEMA_VERSION);
            let row = serde_json::json!({
                "kind": kind, "id": row_id,
                "presenter_id": presenter_id,
                "project_id": intent.get("project_id"),
                "step_id": intent.get("step_id"),
                "destination": intent.get("destination"),
                "content_sha256": intent.get("content_sha256"),
                "content_bytes": intent.get("content_bytes"),
                "status": "active", "transaction_id": tx_id,
                "publication_state": "committed",
                "authorization": intent.get("authorization"),
            });
            if let Some(outputs) = doc.get_mut("outputs").and_then(|v| v.as_array_mut()) {
                outputs.retain(|r| {
                    row_identity(r, version) != (Some(kind.clone()), Some(row_id.clone()))
                });
                outputs.push(row);
            }
            doc["version"] = serde_json::Value::from(REGISTRY_SCHEMA_VERSION);
            write_registry(root, &doc)?;
            transition_intent(root, &tx_id, "REGISTERED", "recovery: registry row written")?;
            append_audit_locked(
                root,
                &serde_json::json!({
                    "event": "pptx_output_published",
                    "project_id": intent.get("project_id"),
                    "step_id": intent.get("step_id"),
                    "presenter_id": presenter_id,
                    "transaction_id": tx_id,
                    "destination": intent.get("destination"),
                    "content_sha256": intent.get("content_sha256"),
                }),
            )?;
            transition_intent(root, &tx_id, "AUDITED", "recovery: audit event appended")?;
            transition_intent(root, &tx_id, "COMMITTED", "recovery: publication completed")?;
            return Ok("committed");
        }
        if state == "PREPARED" && !bytes_ok {
            delete_owned_derivatives(root, intent);
            transition_intent(
                root,
                &tx_id,
                "ABORTED",
                "no matching finals at PREPARED — publication never started",
            )?;
            return Ok("aborted");
        }
    }
    // Anything else is ambiguous: quarantine, deny access, retain
    // evidence. Never pretend success, never delete what is not proven.
    if state != "UNCERTAIN" {
        transition_intent(
            root,
            &tx_id,
            "UNCERTAIN",
            "recovery cannot prove the publication state — HOLD",
        )?;
    }
    Ok("uncertain")
}

/// Recovery report: transaction ids per outcome (malformed intent
/// files are named by file stem under "uncertain").
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct RecoveryReport {
    pub committed: Vec<String>,
    pub aborted: Vec<String>,
    pub revoked: Vec<String>,
    pub uncertain: Vec<String>,
}

/// Enumerate all unresolved intents under the registry lock and
/// resolve each idempotently. Run on restart, before revocation
/// inventory, and before acceptance access.
pub fn recover_unresolved_intents(root: &Path) -> Result<RecoveryReport, String> {
    let mut report = RecoveryReport::default();
    let _lock = acquire_registry_lock(root)?;
    let (intents, malformed) = list_intents(root);
    for name in malformed {
        report
            .uncertain
            .push(name.trim_end_matches(".json").to_string());
    }
    for intent in intents {
        let state = intent.get("state").and_then(|v| v.as_str()).unwrap_or("");
        if TERMINAL_STATES.contains(&state) {
            continue;
        }
        let tx = intent
            .get("transaction_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        match recover_intent_locked(root, &intent)? {
            "committed" => report.committed.push(tx),
            "aborted" => report.aborted.push(tx),
            "revoked" => report.revoked.push(tx),
            _ => report.uncertain.push(tx),
        }
    }
    Ok(report)
}

// --- access check (the committed-proof consumer) -----------------------------

/// Whether a registered output may be accessed. Allowed ONLY when the
/// registry row is active, the row's transaction names a COMMITTED
/// intent (legacy v1 rows: live file + matching hash + currently active
/// consent), the destination is the canonical owned path with a live
/// hash equal to the row, and the presenter's current consent is
/// active. Returns (allowed, reason).
pub fn check_access(root: &Path, kind: &str, row_id: &str) -> (bool, String) {
    if kind != "job" && kind != "pptx" {
        return (false, format!("unknown kind {kind:?}"));
    }
    let _lock = match acquire_registry_lock(root) {
        Ok(l) => l,
        Err(e) => return (false, format!("registry lock unavailable: {e}")),
    };
    let doc = match read_registry(root) {
        Ok(d) => d,
        Err(e) => return (false, format!("registry HOLD: {e}")),
    };
    let Some(row) = find_row(&doc, kind, row_id) else {
        return (false, "no registry row".to_string());
    };
    if row.get("status").and_then(|v| v.as_str()) != Some("active") {
        return (
            false,
            format!("registry row status is {:?}", row.get("status")),
        );
    }
    let version = doc
        .get("version")
        .and_then(|v| v.as_u64())
        .unwrap_or(REGISTRY_SCHEMA_VERSION);
    let content_hash = row_content_hash(row, version);
    let destination = row
        .get("destination")
        .or_else(|| row.get("output_file"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if destination.is_empty() {
        return (false, "registry row has no destination".to_string());
    }
    if let Some(tx_id) = row.get("transaction_id").and_then(|v| v.as_str()) {
        let intent = match load_intent(root, tx_id) {
            Ok(i) => i,
            Err(e) => return (false, format!("intent {tx_id} unreadable: {e}")),
        };
        if intent.get("state").and_then(|v| v.as_str()) != Some("COMMITTED") {
            return (
                false,
                format!(
                    "publication intent {tx_id} is {:?}, not COMMITTED",
                    intent.get("state")
                ),
            );
        }
        if intent.get("content_sha256").and_then(|v| v.as_str()) != content_hash.as_deref() {
            return (false, "intent hash disagrees with registry row".to_string());
        }
    }
    let project_id = row.get("project_id").and_then(|v| v.as_str());
    let path = match validate_owned_destination(root, &destination, kind, row_id, project_id) {
        Ok(p) => p,
        Err(e) => return (false, format!("destination not owned: {e}")),
    };
    if !path.is_file() {
        return (false, "destination file missing".to_string());
    }
    match sha256_file_hex(&path) {
        Ok(live) => {
            if Some(live.as_str()) != content_hash.as_deref() {
                return (
                    false,
                    "live file hash differs from the registry row".to_string(),
                );
            }
        }
        Err(e) => return (false, format!("destination unreadable: {e}")),
    }
    // Second line of defence: the presenter's CURRENT consent must be
    // active (revocation normally unpublished the row already).
    let presenter_id = row
        .get("presenter_id")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    match read_presenter_json(root, presenter_id, "consent.json") {
        Ok(Some(consent)) => {
            if consent.get("status").and_then(|v| v.as_str()) != Some("active") {
                return (
                    false,
                    "presenter consent is not currently active".to_string(),
                );
            }
        }
        Ok(None) => return (false, "presenter consent is missing".to_string()),
        Err(e) => return (false, format!("consent unreadable: {e}")),
    }
    (true, "committed + live bytes + consent active".to_string())
}

/// The access check as a `Result` for command call sites (acceptance):
/// `Ok(())` when allowed, `Err(reason)` when denied.
pub fn verify_managed_access(root: &Path, kind: &str, row_id: &str) -> Result<(), String> {
    let (allowed, reason) = check_access(root, kind, row_id);
    if allowed {
        Ok(())
    } else {
        Err(format!(
            "managed-output access denied for ({kind}, {row_id}): {reason}"
        ))
    }
}

// --- revocation support ------------------------------------------------------

/// Resolve every unresolved intent of one presenter as part of a
/// revocation: delete the proven owned derivatives and record REVOKED.
/// Returns (revoked tx ids, uncertain tx ids). Malformed intent files
/// are reported uncertain by name and left untouched.
pub fn revoke_presenter_intents(
    root: &Path,
    presenter_id: &str,
    revoked_at: &str,
    reason: &str,
) -> Result<(Vec<String>, Vec<String>), String> {
    let mut revoked = Vec::new();
    let mut uncertain = Vec::new();
    let _lock = acquire_registry_lock(root)?;
    let (intents, malformed) = list_intents(root);
    for name in malformed {
        uncertain.push(name.trim_end_matches(".json").to_string());
    }
    for intent in intents {
        if intent.get("presenter_id").and_then(|v| v.as_str()) != Some(presenter_id) {
            continue;
        }
        if intent
            .get("state")
            .and_then(|v| v.as_str())
            .is_some_and(|s| TERMINAL_STATES.contains(&s))
        {
            continue;
        }
        let tx = intent
            .get("transaction_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        delete_owned_derivatives(root, &intent);
        transition_intent(
            root,
            &tx,
            "REVOKED",
            &format!("revoked {revoked_at}: {reason}"),
        )?;
        revoked.push(tx);
    }
    Ok((revoked, uncertain))
}

/// Unpublish every active registry row of one presenter (both kinds),
/// under the registry lock. Returns the (kind, id) pairs unpublished.
/// Used by revocation for the PPTX rows the job-scoped plan does not
/// cover (job rows are unpublished by the revocation's own step (f)).
pub fn unpublish_presenter_outputs(
    root: &Path,
    presenter_id: &str,
) -> Result<Vec<(String, String)>, String> {
    let mut unpublished = Vec::new();
    let _lock = acquire_registry_lock(root)?;
    let mut doc = read_registry(root)?;
    let version = doc
        .get("version")
        .and_then(|v| v.as_u64())
        .unwrap_or(REGISTRY_SCHEMA_VERSION);
    let mut changed = false;
    if let Some(outputs) = doc.get_mut("outputs").and_then(|v| v.as_array_mut()) {
        for row in outputs.iter_mut() {
            let is_presenter =
                row.get("presenter_id").and_then(|v| v.as_str()) == Some(presenter_id);
            let is_active = row.get("status").and_then(|v| v.as_str()) == Some("active");
            if is_presenter && is_active {
                let (k, i) = row_identity(row, version);
                if let (Some(k), Some(i)) = (k, i) {
                    // Job rows are the revocation step (f)'s job; only
                    // unpublish non-job rows here so the two steps do
                    // not fight over the same row.
                    if k == "job" {
                        continue;
                    }
                    row["status"] = serde_json::Value::String("consent_revoked".to_string());
                    unpublished.push((k, i));
                    changed = true;
                }
            }
        }
    }
    if changed {
        write_registry(root, &doc)?;
    }
    Ok(unpublished)
}

/// Active registry rows for one presenter, as (kind, id) pairs.
/// Used by the revocation final sweep (both kinds).
pub fn active_rows_for_presenter(
    root: &Path,
    presenter_id: &str,
) -> Result<Vec<(String, String)>, String> {
    let _lock = acquire_registry_lock(root)?;
    let doc = read_registry(root)?;
    let version = doc
        .get("version")
        .and_then(|v| v.as_u64())
        .unwrap_or(REGISTRY_SCHEMA_VERSION);
    let mut out = Vec::new();
    if let Some(outputs) = doc.get("outputs").and_then(|v| v.as_array()) {
        for row in outputs {
            let is_presenter =
                row.get("presenter_id").and_then(|v| v.as_str()) == Some(presenter_id);
            let is_active = row.get("status").and_then(|v| v.as_str()) == Some("active");
            if is_presenter && is_active {
                let (k, i) = row_identity(row, version);
                if let (Some(k), Some(i)) = (k, i) {
                    out.push((k, i));
                }
            }
        }
    }
    Ok(out)
}

// --- project deletion fencing -------------------------------------------------

fn fence_path(root: &Path, project_id: &str) -> PathBuf {
    root.join(FENCES_DIRNAME).join(format!("{project_id}.json"))
}

/// Fence a project: no new publication for it may start until
/// unfenced. Create-exclusive; an existing fence is returned
/// unchanged (idempotent).
pub fn fence_project(
    root: &Path,
    project_id: &str,
    reason: &str,
) -> Result<serde_json::Value, String> {
    if !project_id_valid(project_id) {
        return Err(format!("invalid project id: {project_id:?}"));
    }
    let fence_dir = root.join(FENCES_DIRNAME);
    fs::create_dir_all(&fence_dir).map_err(|e| format!("cannot create fences dir: {e}"))?;
    let path = fence_path(root, project_id);
    if path.is_file() {
        let bytes = fs::read(&path).map_err(|e| format!("cannot read fence record: {e}"))?;
        let doc: serde_json::Value = serde_json::from_slice(&bytes)
            .map_err(|e| format!("fence record for {project_id:?} is corrupt: {e}"))?;
        if doc.get("project_id").and_then(|v| v.as_str()) == Some(project_id) {
            return Ok(doc);
        }
        return Err(format!(
            "fence record for {project_id:?} is malformed (HOLD)"
        ));
    }
    let record = serde_json::json!({
        "version": 1,
        "project_id": project_id,
        "fenced_at": utc_now(),
        "reason": reason,
    });
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|e| format!("cannot create fence record: {e}"))?;
    let text = serde_json::to_string_pretty(&record)
        .map_err(|e| format!("cannot encode fence record: {e}"))?;
    f.write_all(text.as_bytes())
        .and_then(|_| f.write_all(b"\n"))
        .and_then(|_| f.sync_all())
        .map_err(|e| format!("cannot write fence record: {e}"))?;
    Ok(record)
}

pub fn is_project_fenced(root: &Path, project_id: &str) -> bool {
    if !project_id_valid(project_id) {
        return false;
    }
    fence_path(root, project_id).is_file()
}

/// Reconcile one project's managed outputs: enumerate its registry
/// rows and intents, verify each committed row's file exists with
/// matching hash, list unresolved intents. Only ever names the given
/// project. Returns (verified ids, unresolved intent tx ids, problems).
pub fn reconcile_project(
    root: &Path,
    project_id: &str,
) -> Result<(Vec<String>, Vec<String>, Vec<String>), String> {
    if !project_id_valid(project_id) {
        return Err(format!("invalid project id: {project_id:?}"));
    }
    let mut verified = Vec::new();
    let mut unresolved = Vec::new();
    let mut problems = Vec::new();
    let _lock = acquire_registry_lock(root)?;
    let doc = match read_registry(root) {
        Ok(d) => d,
        Err(e) => {
            problems.push(format!("registry HOLD: {e}"));
            return Ok((verified, unresolved, problems));
        }
    };
    let version = doc
        .get("version")
        .and_then(|v| v.as_u64())
        .unwrap_or(REGISTRY_SCHEMA_VERSION);
    if let Some(outputs) = doc.get("outputs").and_then(|v| v.as_array()) {
        for row in outputs {
            if row.get("kind").and_then(|v| v.as_str()) != Some("pptx") {
                continue;
            }
            if row.get("project_id").and_then(|v| v.as_str()) != Some(project_id) {
                continue;
            }
            let id = row
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let destination = row
                .get("destination")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            match validate_owned_destination(root, destination, "pptx", &id, Some(project_id)) {
                Ok(path) => {
                    let live = path.is_file().then(|| sha256_file_hex(&path)).transpose();
                    match live {
                        Ok(Some(h))
                            if Some(h.as_str())
                                == row.get("content_sha256").and_then(|v| v.as_str())
                                && row.get("status").and_then(|v| v.as_str()) == Some("active") =>
                        {
                            verified.push(id);
                        }
                        _ => problems.push(format!(
                            "row {id}: file missing, hash mismatch or status not active"
                        )),
                    }
                }
                Err(e) => problems.push(format!("row {id}: {e}")),
            }
            let _ = version;
        }
    }
    let (intents, malformed) = list_intents(root);
    for name in malformed {
        problems.push(format!("malformed intent file {name}"));
    }
    for intent in intents {
        if intent.get("kind").and_then(|v| v.as_str()) == Some("pptx")
            && intent.get("project_id").and_then(|v| v.as_str()) == Some(project_id)
            && intent
                .get("state")
                .and_then(|v| v.as_str())
                .is_some_and(|s| !TERMINAL_STATES.contains(&s))
        {
            unresolved.push(
                intent
                    .get("transaction_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
            );
        }
    }
    Ok((verified, unresolved, problems))
}

/// Remove a project's fence. Allowed only after reconciliation shows
/// no in-flight intent for the project; otherwise HOLD.
pub fn unfence_project(root: &Path, project_id: &str) -> Result<(), String> {
    if !project_id_valid(project_id) {
        return Err(format!("invalid project id: {project_id:?}"));
    }
    let path = fence_path(root, project_id);
    if !path.is_file() {
        return Ok(());
    }
    let (_verified, unresolved, _problems) = reconcile_project(root, project_id)?;
    if !unresolved.is_empty() {
        return Err(format!(
            "project {project_id:?} has in-flight intents {unresolved:?} — resolve them before unfencing"
        ));
    }
    fs::remove_file(&path).map_err(|e| format!("cannot remove fence record: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "forge-managed-store-test-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn hex_64(ch: char) -> String {
        ch.to_string().repeat(64)
    }

    fn write_json(path: &Path, value: &serde_json::Value) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, serde_json::to_string_pretty(value).unwrap()).unwrap();
    }

    fn sha256_hex(bytes: &[u8]) -> String {
        let digest = Sha256::digest(bytes);
        digest.iter().map(|b| format!("{b:02x}")).collect()
    }

    /// Synthetic consent + enrollment fixture. Returns the captured
    /// authorization snapshot.
    fn make_presenter(root: &Path, presenter: &str) -> serde_json::Value {
        let pdir = root.join("presenters").join(presenter);
        fs::create_dir_all(&pdir).unwrap();
        let artifact = pdir.join("consent-artifact.txt");
        fs::write(&artifact, format!("fake consent statement for {presenter}")).unwrap();
        let ahash = sha256_file_hex(&artifact).unwrap();
        write_json(
            &pdir.join("consent.json"),
            &serde_json::json!({
                "version": 1, "presenter_id": presenter, "display_name": presenter,
                "consent_artifact_path": "consent-artifact.txt",
                "artifact_sha256": ahash, "recorded_at": "2026-12-01T00:00:00Z",
                "reviewed_by": "self", "scope": ["voice"], "status": "active",
                "granted_at": "2026-12-01T00:00:00Z", "revoked_at": null,
                "revoke_reason": null,
                "audit_events": [{"event": "consent_granted", "at": "2026-12-01T00:00:00Z",
                                  "by": "self", "detail": "fixture"}],
            }),
        );
        write_json(
            &pdir.join("enrollment.json"),
            &serde_json::json!({
                "version": 1, "presenter_id": presenter,
                "consent_receipt_version": 1, "consent_artifact_sha256": ahash,
                "model_id": "openvoice-v2", "model_version": "v2",
                "model_code_commit": "abc123", "weights_sha256": hex_64('a'),
                "reference_audio_sha256": hex_64('b'), "preprocessing_version": "1",
                "speaker_embedding_path": "speaker_embedding.json",
                "reference_clip_path": "reference.wav",
                "created_at": "2026-12-01T00:00:00Z", "last_used_at": null,
                "status": "active",
            }),
        );
        write_json(
            &pdir.join("speaker_embedding.json"),
            &serde_json::json!({"se": [0.1, 0.2], "model": "openvoice-v2",
                                "reference_audio_sha256": hex_64('b')}),
        );
        capture_authorization(root, presenter).unwrap()
    }

    fn fake_final(root: &Path, job_id: &str, data: &[u8]) -> (String, u64) {
        let out = root.join("jobs").join(job_id).join("output.mp4");
        fs::create_dir_all(out.parent().unwrap()).unwrap();
        fs::write(&out, data).unwrap();
        (sha256_hex(data), data.len() as u64)
    }

    /// Drive a job publication manually to a persisted state, then
    /// "crash" (stop without finishing). Uses only the public store API
    /// plus direct file writes for the job's own records.
    fn drive_job_to_state(
        root: &Path,
        job_id: &str,
        auth: &serde_json::Value,
        target: &str,
    ) -> serde_json::Value {
        let data = b"fake mp4 bytes";
        let (sha, len) = (sha256_hex(data), data.len() as u64);
        let job_dir = root.join("jobs").join(job_id);
        fs::create_dir_all(&job_dir).unwrap();
        fs::write(job_dir.join(".processing"), b"").unwrap();
        let _lock = acquire_registry_lock(root).unwrap();
        let intent = create_intent(
            root,
            "job",
            job_id,
            "tyler-welch",
            None,
            None,
            &format!("jobs/{job_id}/output.mp4"),
            &sha,
            len,
            auth,
            &[],
        )
        .unwrap();
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        if target == "PREPARED" {
            return intent;
        }
        fake_final(root, job_id, data);
        write_json(
            &job_dir.join("result.json"),
            &serde_json::json!({"status": "done", "job_id": job_id}),
        );
        transition_intent(root, &tx, "FILES_PUBLISHED", "").unwrap();
        if target == "FILES_PUBLISHED" {
            return load_intent(root, &tx).unwrap();
        }
        let mut doc = read_registry(root).unwrap();
        let row = serde_json::json!({
            "kind": "job", "id": job_id, "presenter_id": "tyler-welch",
            "destination": format!("jobs/{job_id}/output.mp4"),
            "content_sha256": sha, "content_bytes": len,
            "status": "active", "transaction_id": tx,
            "publication_state": "committed", "authorization": auth,
            "job_id": job_id, "output_file": format!("jobs/{job_id}/output.mp4"),
            "output_sha256": sha,
        });
        doc["outputs"].as_array_mut().unwrap().push(row);
        write_registry(root, &doc).unwrap();
        transition_intent(root, &tx, "REGISTERED", "").unwrap();
        if target == "REGISTERED" {
            return load_intent(root, &tx).unwrap();
        }
        append_audit_locked(
            root,
            &serde_json::json!({
                "event": "job_completed", "job_id": job_id,
                "presenter_id": "tyler-welch", "output_sha256": sha,
                "transaction_id": tx,
                "destination": format!("jobs/{job_id}/output.mp4"),
                "content_sha256": sha,
            }),
        )
        .unwrap();
        transition_intent(root, &tx, "AUDITED", "").unwrap();
        load_intent(root, &tx).unwrap()
    }

    // --- R04: strict schema --------------------------------------------------

    #[test]
    fn missing_registry_is_empty() {
        let root = temp_dir();
        assert_eq!(read_registry(&root).unwrap(), empty_registry());
    }

    #[test]
    fn malformed_json_holds_and_preserves_bytes() {
        let root = temp_dir();
        let raw = b"{\"version\": 2, \"outputs\": [broken";
        fs::write(root.join(REGISTRY_FILENAME), raw).unwrap();
        assert!(read_registry(&root).is_err());
        assert_eq!(fs::read(root.join(REGISTRY_FILENAME)).unwrap(), raw);
    }

    #[test]
    fn wrong_version_holds() {
        let root = temp_dir();
        fs::write(
            root.join(REGISTRY_FILENAME),
            b"{\"version\": 3, \"outputs\": []}\n",
        )
        .unwrap();
        let err = read_registry(&root).unwrap_err();
        assert!(err.contains("version must be 1 or 2"), "{err}");
    }

    #[test]
    fn duplicate_identity_holds() {
        let root = temp_dir();
        let row = serde_json::json!({
            "kind": "job", "id": "j1", "presenter_id": "tyler-welch",
            "destination": "jobs/j1/output.mp4",
            "content_sha256": hex_64('a'), "content_bytes": 1,
            "status": "active", "transaction_id": "t1", "authorization": {},
        });
        write_json(
            &root.join(REGISTRY_FILENAME),
            &serde_json::json!({ "version": 2, "outputs": [row.clone(), row] }),
        );
        let err = read_registry(&root).unwrap_err();
        assert!(err.contains("duplicate registry identity"), "{err}");
    }

    #[test]
    fn directory_in_place_of_registry_holds() {
        let root = temp_dir();
        fs::create_dir(root.join(REGISTRY_FILENAME)).unwrap();
        assert!(read_registry(&root).is_err());
    }

    #[test]
    fn legacy_v1_rows_preserved_losslessly() {
        let root = temp_dir();
        write_json(
            &root.join(REGISTRY_FILENAME),
            &serde_json::json!({ "version": 1, "outputs": [{
                "job_id": "j1", "presenter_id": "tyler-welch",
                "output_file": "jobs/j1/output.mp4",
                "output_sha256": hex_64('c'), "status": "active",
                "published_at": null, "saved_to_forge": false,
                "future_unknown_field": {"nested": [1, 2, 3]},
            }] }),
        );
        let doc = read_registry(&root).unwrap();
        assert_eq!(
            find_row(&doc, "job", "j1").unwrap()["future_unknown_field"],
            serde_json::json!({"nested": [1, 2, 3]})
        );
        {
            let _lock = acquire_registry_lock(&root).unwrap();
            write_registry(&root, &doc).unwrap();
        }
        let back = read_registry(&root).unwrap();
        assert_eq!(
            back["outputs"][0]["future_unknown_field"],
            serde_json::json!({"nested": [1, 2, 3]})
        );
        assert_eq!(back["version"], 1);
    }

    // --- intent state machine -------------------------------------------------

    #[test]
    fn intent_walks_states_and_rejects_illegal_moves() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = create_intent(
            &root,
            "job",
            "j1",
            "tyler-welch",
            None,
            None,
            "jobs/j1/output.mp4",
            &hex_64('d'),
            4,
            &auth,
            &[],
        )
        .unwrap();
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        assert_eq!(intent["state"], "PREPARED");
        for next in ["FILES_PUBLISHED", "REGISTERED", "AUDITED", "COMMITTED"] {
            let out = transition_intent(&root, &tx, next, "").unwrap();
            assert_eq!(out["state"], next);
        }
        // Terminal: no moves out.
        assert!(transition_intent(&root, &tx, "ABORTED", "").is_err());
        // Illegal skip: PREPARED -> COMMITTED.
        let intent2 = create_intent(
            &root,
            "job",
            "j2",
            "tyler-welch",
            None,
            None,
            "jobs/j2/output.mp4",
            &hex_64('d'),
            4,
            &auth,
            &[],
        )
        .unwrap();
        let tx2 = intent2["transaction_id"].as_str().unwrap().to_string();
        let err = transition_intent(&root, &tx2, "COMMITTED", "").unwrap_err();
        assert!(err.contains("cannot move PREPARED -> COMMITTED"), "{err}");
        // UNCERTAIN resolves only to ABORTED / REVOKED.
        transition_intent(&root, &tx2, "UNCERTAIN", "").unwrap();
        assert!(transition_intent(&root, &tx2, "COMMITTED", "").is_err());
        assert_eq!(
            transition_intent(&root, &tx2, "ABORTED", "").unwrap()["state"],
            "ABORTED"
        );
    }

    // --- R02: lock contention ---------------------------------------------------

    #[test]
    fn lock_timeout_fails_closed() {
        let root = temp_dir();
        let _held = acquire_registry_lock(&root).unwrap();
        let start = Instant::now();
        let err =
            acquire_registry_lock_with_timeout(&root, Duration::from_millis(300)).unwrap_err();
        assert!(err.contains("timed out"), "{err}");
        assert!(start.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn lock_file_never_deleted() {
        let root = temp_dir();
        {
            let _lock = acquire_registry_lock(&root).unwrap();
        }
        assert!(root.join(REGISTRY_LOCK_FILENAME).is_file());
    }

    // --- R03: crash recovery ----------------------------------------------------

    #[test]
    fn prepared_with_no_finals_aborts() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = drive_job_to_state(&root, "job-a", &auth, "PREPARED");
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        let report = recover_unresolved_intents(&root).unwrap();
        assert!(report.aborted.contains(&tx));
        assert_eq!(load_intent(&root, &tx).unwrap()["state"], "ABORTED");
    }

    #[test]
    fn crash_after_finals_finishes_idempotently() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        for state in ["FILES_PUBLISHED", "REGISTERED", "AUDITED"] {
            let job_id = format!("job-{state}");
            let intent = drive_job_to_state(&root, &job_id, &auth, state);
            let tx = intent["transaction_id"].as_str().unwrap().to_string();
            let report = recover_unresolved_intents(&root).unwrap();
            assert!(report.committed.contains(&tx), "state {state}: {report:?}");
            // Restart twice: the second recovery is a no-op.
            let report2 = recover_unresolved_intents(&root).unwrap();
            assert_eq!(report2, RecoveryReport::default());
            assert_eq!(load_intent(&root, &tx).unwrap()["state"], "COMMITTED");
            assert!(root.join("jobs").join(&job_id).join(".done").is_file());
            assert!(check_access(&root, "job", &job_id).0);
            let (events, torn) = read_audit_events(&root);
            assert_eq!(torn, 0);
            assert_eq!(
                events
                    .iter()
                    .filter(|e| e.get("transaction_id").and_then(|v| v.as_str())
                        == Some(tx.as_str())
                        && e.get("event").and_then(|v| v.as_str()) == Some("job_completed"))
                    .count(),
                1
            );
        }
    }

    #[test]
    fn failed_job_aborts_and_deletes_finals() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = drive_job_to_state(&root, "job-a", &auth, "FILES_PUBLISHED");
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        let job_dir = root.join("jobs").join("job-a");
        write_json(
            &job_dir.join("result.json"),
            &serde_json::json!({"status": "failed", "job_id": "job-a", "error": "boom"}),
        );
        fs::write(job_dir.join(".failed"), b"").unwrap();
        let report = recover_unresolved_intents(&root).unwrap();
        assert!(report.aborted.contains(&tx));
        assert!(!job_dir.join("output.mp4").exists());
        assert!(!check_access(&root, "job", "job-a").0);
    }

    #[test]
    fn unprovable_state_quarantines_uncertain() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        // Finals exist with the right hash, but result.json is missing
        // entirely — the store cannot prove the render completed.
        let (sha, len) = fake_final(&root, "job-a", b"fake mp4 bytes");
        {
            let _lock = acquire_registry_lock(&root).unwrap();
            let intent = create_intent(
                &root,
                "job",
                "job-a",
                "tyler-welch",
                None,
                None,
                "jobs/job-a/output.mp4",
                &sha,
                len,
                &auth,
                &[],
            )
            .unwrap();
            transition_intent(
                &root,
                intent["transaction_id"].as_str().unwrap(),
                "FILES_PUBLISHED",
                "",
            )
            .unwrap();
        }
        let report = recover_unresolved_intents(&root).unwrap();
        assert_eq!(report.uncertain.len(), 1);
        let tx = &report.uncertain[0];
        assert_eq!(load_intent(&root, tx).unwrap()["state"], "UNCERTAIN");
        assert!(root.join("jobs").join("job-a").join("output.mp4").exists());
        assert!(!check_access(&root, "job", "job-a").0);
    }

    // --- R05: revoke ---------------------------------------------------------------

    #[test]
    fn revoke_unresolved_intent_deletes_finals() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        for state in ["PREPARED", "FILES_PUBLISHED", "REGISTERED", "AUDITED"] {
            let job_id = format!("job-{state}");
            let intent = drive_job_to_state(&root, &job_id, &auth, state);
            let tx = intent["transaction_id"].as_str().unwrap().to_string();
            let (revoked, uncertain) =
                revoke_presenter_intents(&root, "tyler-welch", "2026-12-01T10:00:00Z", "test")
                    .unwrap();
            assert!(revoked.contains(&tx), "state {state}");
            assert!(uncertain.is_empty());
            assert_eq!(load_intent(&root, &tx).unwrap()["state"], "REVOKED");
            assert!(!root.join("jobs").join(&job_id).join("output.mp4").exists());
        }
    }

    #[test]
    fn authorization_change_is_detected() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        // Replace the enrollment (new weights) mid-generation.
        let pdir = root.join("presenters").join("tyler-welch");
        let mut enrollment: serde_json::Value =
            serde_json::from_slice(&fs::read(pdir.join("enrollment.json")).unwrap()).unwrap();
        enrollment["weights_sha256"] = serde_json::Value::String(hex_64('e'));
        write_json(&pdir.join("enrollment.json"), &enrollment);
        let err = verify_authorization(&root, "tyler-welch", &auth).unwrap_err();
        assert!(err.contains("authorization changed"), "{err}");
    }

    // --- R07: paths and fences -------------------------------------------------------

    #[test]
    #[cfg(unix)]
    fn symlink_escape_rejected() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let outside = root.parent().unwrap().join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("evil.mp4"), b"evil").unwrap();
        let job_dir = root.join("jobs").join("job-a");
        fs::create_dir_all(&job_dir).unwrap();
        std::os::unix::fs::symlink(outside.join("evil.mp4"), job_dir.join("link.mp4")).unwrap();
        let err = create_intent(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            None,
            None,
            "jobs/job-a/link.mp4",
            &sha256_hex(b"evil"),
            4,
            &auth,
            &[],
        )
        .unwrap_err();
        assert!(err.contains("outside its owner"), "{err}");
    }

    #[test]
    #[cfg(windows)]
    fn junction_escape_rejected() {
        // A real NTFS junction, not a privilege skip: the test FAILS
        // when the junction cannot be created.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let outside = root.parent().unwrap().join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("evil.mp4"), b"evil").unwrap();
        let job_dir = root.join("jobs").join("job-a");
        fs::create_dir_all(&job_dir).unwrap();
        let link = job_dir.join("linked");
        let status = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &outside.to_string_lossy(),
            ])
            .status()
            .expect("cmd must run to create the junction");
        assert!(
            status.success(),
            "mklink /J failed — junction test cannot run, failing loudly"
        );
        let err = create_intent(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            None,
            None,
            "jobs/job-a/linked/evil.mp4",
            &sha256_hex(b"evil"),
            4,
            &auth,
            &[],
        )
        .unwrap_err();
        assert!(err.contains("outside its owner"), "{err}");
    }

    #[test]
    fn wrong_project_destination_rejected() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let err = create_intent(
            &root,
            "pptx",
            "take-1",
            "tyler-welch",
            Some("proj-a"),
            Some("step-1"),
            "PptxVideos/proj-b/takes/take-1.wav",
            &hex_64('a'),
            1,
            &auth,
            &[],
        )
        .unwrap_err();
        assert!(err.contains("outside its owner"), "{err}");
    }

    #[test]
    fn fence_and_reconcile() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        fence_project(&root, "proj-a", "deletion in progress").unwrap();
        assert!(is_project_fenced(&root, "proj-a"));
        assert!(!is_project_fenced(&root, "proj-b"));
        // An in-flight intent blocks unfencing; reconcile lists it.
        let wav_dir = root
            .parent()
            .unwrap()
            .join("PptxVideos")
            .join("proj-a")
            .join("takes");
        fs::create_dir_all(&wav_dir).unwrap();
        fs::write(wav_dir.join("take-1.wav"), b"fake wav").unwrap();
        {
            let _lock = acquire_registry_lock(&root).unwrap();
            create_intent(
                &root,
                "pptx",
                "take-1",
                "tyler-welch",
                Some("proj-a"),
                Some("step-1"),
                "PptxVideos/proj-a/takes/take-1.wav",
                &sha256_hex(b"fake wav"),
                8,
                &auth,
                &[],
            )
            .unwrap();
        }
        assert!(unfence_project(&root, "proj-a").is_err());
        let (verified, unresolved, problems) = reconcile_project(&root, "proj-a").unwrap();
        assert!(verified.is_empty());
        assert_eq!(unresolved.len(), 1);
        assert!(problems.is_empty());
        // Resolve the intent, then unfencing succeeds.
        let (revoked, _) =
            revoke_presenter_intents(&root, "tyler-welch", "2026-12-01T10:00:00Z", "test").unwrap();
        assert_eq!(revoked.len(), 1);
        unfence_project(&root, "proj-a").unwrap();
        assert!(!is_project_fenced(&root, "proj-a"));
    }

    // --- R08: access check ---------------------------------------------------------------

    fn drive_to_committed(root: &Path, job_id: &str, auth: &serde_json::Value) -> String {
        let intent = drive_job_to_state(root, job_id, auth, "AUDITED");
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        fs::write(root.join("jobs").join(job_id).join(".done"), b"").unwrap();
        let report = recover_unresolved_intents(root).unwrap();
        assert!(report.committed.contains(&tx));
        tx
    }

    #[test]
    fn access_allows_committed_and_denies_tamper_and_revoked() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        drive_to_committed(&root, "job-a", &auth);
        assert!(check_access(&root, "job", "job-a").0);
        // Tampered bytes deny.
        fs::write(
            root.join("jobs").join("job-a").join("output.mp4"),
            b"tampered",
        )
        .unwrap();
        let (allowed, reason) = check_access(&root, "job", "job-a");
        assert!(!allowed);
        assert!(reason.contains("hash differs"), "{reason}");
        // Restore, then revoke the row: denies.
        fake_final(&root, "job-a", b"fake mp4 bytes");
        assert!(check_access(&root, "job", "job-a").0);
        {
            let _lock = acquire_registry_lock(&root).unwrap();
            let mut doc = read_registry(&root).unwrap();
            let row = find_row(&doc, "job", "job-a").unwrap().clone();
            let _ = row;
            let outputs = doc["outputs"].as_array_mut().unwrap();
            for r in outputs.iter_mut() {
                if r.get("id").and_then(|v| v.as_str()) == Some("job-a") {
                    r["status"] = serde_json::Value::String("consent_revoked".to_string());
                }
            }
            write_registry(&root, &doc).unwrap();
        }
        let (allowed, reason) = check_access(&root, "job", "job-a");
        assert!(!allowed);
        assert!(reason.contains("consent_revoked"), "{reason}");
    }

    #[test]
    fn access_denies_uncommitted_and_legacy_v1_allows() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        drive_job_to_state(&root, "job-a", &auth, "REGISTERED");
        assert!(!check_access(&root, "job", "job-a").0);
        // Legacy v1 row: live bytes + active consent allow.
        let (sha, _) = fake_final(&root, "job-b", b"fake mp4 bytes");
        write_json(
            &root.join("managed-outputs.json"),
            &serde_json::json!({ "version": 1, "outputs": [{
                "job_id": "job-b", "presenter_id": "tyler-welch",
                "output_file": "jobs/job-b/output.mp4",
                "output_sha256": sha, "status": "active",
                "published_at": null, "saved_to_forge": false,
            }] }),
        );
        assert!(check_access(&root, "job", "job-b").0);
    }
}
