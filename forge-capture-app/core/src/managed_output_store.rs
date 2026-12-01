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
            | ("UNCERTAIN", "FILES_PUBLISHED")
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
    // FR2 (P1.2): an intent quarantined to UNCERTAIN keeps its durable
    // last forward state and the quarantine reason ON the record — an
    // UNCERTAIN intent that originated REGISTERED/AUDITED is not "never
    // published", and a later recovery (or operator) must be able to
    // tell where it came from. The fields are cleared when the intent
    // leaves UNCERTAIN; the history array keeps the full audit trail.
    if to_state == "UNCERTAIN"
        && matches!(current.as_str(), "PREPARED" | "FILES_PUBLISHED" | "REGISTERED" | "AUDITED")
    {
        intent["last_forward_state"] = serde_json::Value::String(current.clone());
        intent["quarantine_reason"] = serde_json::Value::String(note.to_string());
    } else if current == "UNCERTAIN" {
        if let Some(map) = intent.as_object_mut() {
            map.remove("last_forward_state");
            map.remove("quarantine_reason");
        }
    }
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
/// The outcome of a typed authorization re-check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthorizationStatus {
    /// The live identity exists and matches the snapshot.
    Ok,
    /// The live identity exists and definitively differs from the
    /// snapshot (revoked/replaced consent, scope, artifact,
    /// enrollment, or model identity). The work is invalidated.
    Mismatch,
    /// The identity cannot be compared right now — the
    /// consent/enrollment file is missing, unreadable, or corrupt,
    /// or the artifact file is unreadable. Uncertainty, not
    /// invalidation: the caller must quarantine and preserve
    /// evidence, never delete on it.
    Unavailable,
}

/// Capture failures that prove the live identity DEFINITIVELY differs
/// from the snapshot. Any other capture failure means the identity
/// cannot be compared right now and is UNAVAILABLE, never a mismatch.
const DEFINITIVE_AUTHORIZATION_MISMATCH: [&str; 4] = [
    "consent_revoked",
    "consent scope",
    "consent_hash_mismatch",
    "enrollment not active",
];

const AUTHORIZATION_KEYS: [&str; 13] = [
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
];

/// Typed authorization re-check: (status, reason). "Mismatch" means
/// the live identity exists and definitively differs from the
/// snapshot; "Unavailable" means the identity cannot be compared
/// right now (missing/unreadable/corrupt files). A missing consent
/// file is unavailable (this system never deletes a consent receipt),
/// never a silent mismatch.
pub fn check_authorization(
    root: &Path,
    presenter_id: &str,
    snapshot: &serde_json::Value,
) -> (AuthorizationStatus, String) {
    if !snapshot.is_object() {
        return (
            AuthorizationStatus::Mismatch,
            "authorization snapshot must be an object".to_string(),
        );
    }
    let current = match capture_authorization(root, presenter_id) {
        Ok(c) => c,
        Err(message) => {
            if DEFINITIVE_AUTHORIZATION_MISMATCH
                .iter()
                .any(|prefix| message.starts_with(prefix))
            {
                return (AuthorizationStatus::Mismatch, message);
            }
            return (AuthorizationStatus::Unavailable, message);
        }
    };
    for key in AUTHORIZATION_KEYS {
        if snapshot.get(key) != current.get(key) {
            return (
                AuthorizationStatus::Mismatch,
                format!(
                    "authorization changed during generation for presenter \
                     {presenter_id:?}: {key} was {:?}, now {:?} — refusing publication",
                    snapshot.get(key),
                    current.get(key)
                ),
            );
        }
    }
    (AuthorizationStatus::Ok, String::new())
}

/// Re-check the SAME authorization identities captured at dispatch.
/// Any difference raises an error: the work is invalidated and must
/// not publish. An identity that cannot be compared (unreadable or
/// corrupt files) also raises — callers that must distinguish a
/// definitive mismatch from an unavailable identity use
/// check_authorization directly.
pub fn verify_authorization(
    root: &Path,
    presenter_id: &str,
    snapshot: &serde_json::Value,
) -> Result<(), String> {
    let (status, reason) = check_authorization(root, presenter_id, snapshot);
    if status != AuthorizationStatus::Ok {
        return Err(reason);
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

/// Per-path outcome of deleting an intent's owned derivatives.
/// `deleted` paths were removed and verified absent; `absent` paths
/// were already gone; `uncertain` paths (path, reason) could NOT be
/// verified gone — the caller must quarantine, never certify the
/// cleanup complete with residuals.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct DeletionOutcome {
    pub deleted: Vec<String>,
    pub absent: Vec<String>,
    pub uncertain: Vec<(String, String)>,
}

/// Delete ONLY the intent's proven owned derivatives (destination +
/// listed derivatives), each validated against its owner directory
/// first. A path that fails validation, is the wrong kind (a directory
/// declared as a file, or vice versa), or cannot be removed is
/// reported uncertain — never silently skipped.
pub fn delete_owned_derivatives(root: &Path, intent: &serde_json::Value) -> DeletionOutcome {
    let mut outcome = DeletionOutcome::default();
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
    let mut seen: Vec<(String, String)> = Vec::new();
    for (rel, entry_kind) in entries {
        if rel.is_empty() {
            continue;
        }
        if seen.contains(&(rel.clone(), entry_kind.clone())) {
            continue;
        }
        seen.push((rel.clone(), entry_kind.clone()));
        let path = match validate_owned_destination(root, &rel, kind, row_id, project_id) {
            Ok(p) => p,
            Err(e) => {
                outcome
                    .uncertain
                    .push((rel, format!("not an owned path: {e}")));
                continue;
            }
        };
        if entry_kind == "dir" {
            if path.is_dir() {
                match fs::remove_dir_all(&path) {
                    Ok(()) => outcome.deleted.push(rel),
                    Err(e) => outcome
                        .uncertain
                        .push((rel, format!("could not remove directory: {e}"))),
                }
            } else if path.is_file() {
                outcome.uncertain.push((
                    rel,
                    "declared a directory but a file sits at the path".to_string(),
                ));
            } else {
                outcome.absent.push(rel);
            }
        } else if path.is_file() {
            match fs::remove_file(&path) {
                Ok(()) => outcome.deleted.push(rel),
                Err(e) => outcome
                    .uncertain
                    .push((rel, format!("could not delete file: {e}"))),
            }
        } else if path.is_dir() {
            outcome.uncertain.push((
                rel,
                "declared a file but a directory sits at the path".to_string(),
            ));
        } else {
            outcome.absent.push(rel);
        }
    }
    outcome
}

/// Full row-intent binding: a registry row names an intent in EVERY
/// identity field (kind/id/presenter/project/step/destination/hash/
/// bytes/authorization), not merely by hash. Returns Ok(()) or the
/// first mismatch, named. A row repointed at another intent with the
/// same bytes, or a row whose fields were tampered with, fails here.
fn row_matches_intent(
    row: &serde_json::Value,
    intent: &serde_json::Value,
    version: u64,
) -> Result<(), String> {
    let (rk, ri) = row_identity(row, version);
    let kind = intent.get("kind").and_then(|v| v.as_str()).unwrap_or("");
    let id = intent.get("id").and_then(|v| v.as_str()).unwrap_or("");
    if rk.as_deref() != Some(kind) {
        return Err(format!("row kind {rk:?} != intent kind {kind:?}"));
    }
    if ri.as_deref() != Some(id) {
        return Err(format!("row id {ri:?} != intent id {id:?}"));
    }
    for field in ["presenter_id", "project_id", "step_id", "destination"] {
        let rv = row.get(field).unwrap_or(&serde_json::Value::Null);
        let iv = intent.get(field).unwrap_or(&serde_json::Value::Null);
        if rv != iv {
            return Err(format!("row {field} {rv} != intent {field} {iv}"));
        }
    }
    let rh = row_content_hash(row, version);
    let ih = intent.get("content_sha256").and_then(|v| v.as_str());
    if rh.as_deref() != ih {
        return Err(format!(
            "row content hash {rh:?} != intent content hash {ih:?}"
        ));
    }
    let rb = row.get("content_bytes").and_then(|v| v.as_u64());
    let ib = intent.get("content_bytes").and_then(|v| v.as_u64());
    if rb != ib {
        return Err(format!(
            "row content bytes {rb:?} != intent content bytes {ib:?}"
        ));
    }
    let ra = row.get("authorization").unwrap_or(&serde_json::Value::Null);
    let ia = intent
        .get("authorization")
        .unwrap_or(&serde_json::Value::Null);
    if ra != ia {
        return Err("row authorization != intent authorization".to_string());
    }
    Ok(())
}

/// A project's fence state: (fenced, malformed, reason). A malformed
/// fence record is NOT "not fenced" — it HOLDS (fenced=false,
/// malformed=true), so a publication/recovery can never read a corrupt
/// fence as permission to proceed.
fn fence_state(root: &Path, project_id: Option<&str>) -> (bool, bool, String) {
    let Some(pid) = project_id else {
        return (false, false, String::new());
    };
    if !project_id_valid(pid) {
        return (false, false, String::new());
    }
    let path = fence_path(root, pid);
    // Fail-closed (FR2/P1.4): ANY filesystem object at the fence path —
    // a directory, symlink, FIFO, or other non-regular file — is
    // malformed (HOLD). A non-regular path must never read as "absent"
    // (a directory at the fence path previously made the project look
    // unfenced), and a symlink is never followed: a canonical alias
    // for another project's fence still holds this project. Follows
    // the existing malformed convention: (false, true, reason) — the
    // callers treat malformed as a HOLD either way.
    if std::fs::symlink_metadata(&path).is_err() {
        return (false, false, String::new());
    }
    let is_link = path
        .symlink_metadata()
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false);
    if is_link || !path.is_file() {
        return (
            false,
            true,
            format!("fence record for {pid:?} is malformed (not a regular file) (HOLD)"),
        );
    }
    let Ok(bytes) = fs::read(&path) else {
        return (
            false,
            true,
            format!("fence record for {pid:?} is unreadable (HOLD)"),
        );
    };
    let Ok(doc) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return (
            false,
            true,
            format!("fence record for {pid:?} is malformed (HOLD)"),
        );
    };
    if doc.get("project_id").and_then(|v| v.as_str()) == Some(pid) {
        (
            true,
            false,
            doc.get("reason")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
        )
    } else {
        (
            false,
            true,
            format!("fence record for {pid:?} is malformed (HOLD)"),
        )
    }
}

/// Every listed derivative of an intent exists at its owned path (a
/// directory must be a directory) and matches its recorded hash/size
/// when recorded. The destination itself is covered by
/// `destination_matches`; this checks the rest.
fn derivatives_verified(root: &Path, intent: &serde_json::Value) -> bool {
    let kind = intent.get("kind").and_then(|v| v.as_str()).unwrap_or("");
    let row_id = intent.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let project_id = intent.get("project_id").and_then(|v| v.as_str());
    let Some(list) = intent.get("derivatives").and_then(|v| v.as_array()) else {
        return true;
    };
    for d in list {
        let Some(p) = d.get("path").and_then(|v| v.as_str()) else {
            return false;
        };
        if p.is_empty() {
            return false;
        }
        let Ok(path) = validate_owned_destination(root, p, kind, row_id, project_id) else {
            return false;
        };
        let entry_kind = d.get("kind").and_then(|v| v.as_str()).unwrap_or("file");
        if entry_kind == "dir" {
            if !path.is_dir() {
                return false;
            }
        } else {
            if !path.is_file() {
                return false;
            }
            if let Some(h) = d.get("content_sha256").and_then(|v| v.as_str()) {
                if sha256_file_hex(&path).ok().as_deref() != Some(h) {
                    return false;
                }
            }
            if let Some(n) = d.get("content_bytes").and_then(|v| v.as_u64()) {
                if fs::metadata(&path).map(|m| m.len()).unwrap_or(u64::MAX) != n {
                    return false;
                }
            }
        }
    }
    true
}

/// A job's result.json binds the publication: it parses, its status
/// is done, its job_id matches, its render hash/bytes match the
/// intent, and every listed segment exists under the job's segments
/// directory with its recorded hash. PPTX intents have no result
/// file and bind vacuously (their evidence is the destination +
/// derivatives). A missing or mismatched result is NOT proof the
/// publication never completed — it is proof the evidence is
/// incomplete, so recovery quarantines rather than certifies.
fn result_binding_ok(root: &Path, intent: &serde_json::Value) -> bool {
    let kind = intent.get("kind").and_then(|v| v.as_str()).unwrap_or("");
    if kind != "job" {
        return true;
    }
    let job_id = intent.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let path = root.join("jobs").join(job_id).join("result.json");
    let Ok(bytes) = fs::read(&path) else {
        return false;
    };
    let Ok(result) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return false;
    };
    if result.get("status").and_then(|v| v.as_str()) != Some("done") {
        return false;
    }
    if result.get("job_id").and_then(|v| v.as_str()) != Some(job_id) {
        return false;
    }
    let Some(render) = result.get("render") else {
        return false;
    };
    if render.get("output_sha256").and_then(|v| v.as_str())
        != intent.get("content_sha256").and_then(|v| v.as_str())
    {
        return false;
    }
    if render.get("output_bytes").and_then(|v| v.as_u64())
        != intent.get("content_bytes").and_then(|v| v.as_u64())
    {
        return false;
    }
    if let Some(segments) = result.get("segments").and_then(|v| v.as_array()) {
        for seg in segments {
            let Some(file) = seg.get("audio_file").and_then(|v| v.as_str()) else {
                return false;
            };
            if !file.starts_with("segments/") {
                return false;
            }
            let seg_path = root.join("jobs").join(job_id).join(file);
            if !seg_path.is_file() {
                return false;
            }
            if sha256_file_hex(&seg_path).ok().as_deref()
                != seg.get("audio_sha256").and_then(|v| v.as_str())
            {
                return false;
            }
        }
    }
    true
}

/// Canonical owned paths for one intent's destination + derivatives.
/// A path that fails validation is skipped: it cannot overlap a
/// committed row's validated paths, and its own deletion would report
/// UNCERTAIN downstream anyway.
fn intent_owned_paths(
    root: &Path,
    intent: &serde_json::Value,
) -> std::collections::HashSet<String> {
    let mut paths = std::collections::HashSet::new();
    let kind = intent.get("kind").and_then(|v| v.as_str()).unwrap_or("");
    let row_id = intent.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let project_id = intent.get("project_id").and_then(|v| v.as_str());
    let mut entries: Vec<&str> = Vec::new();
    if let Some(dest) = intent.get("destination").and_then(|v| v.as_str()) {
        entries.push(dest);
    }
    if let Some(derivs) = intent.get("derivatives").and_then(|v| v.as_array()) {
        for d in derivs {
            if let Some(p) = d.get("path").and_then(|v| v.as_str()) {
                entries.push(p);
            }
        }
    }
    for rel in entries {
        if let Ok(path) = validate_owned_destination(root, rel, kind, row_id, project_id) {
            paths.insert(path.to_string_lossy().into_owned());
        }
    }
    paths
}

/// An ACTIVE committed row (or a COMMITTED intent behind one) for
/// ANOTHER transaction whose destination or any derivative path
/// overlaps this intent's destination or derivatives. Returns the
/// conflicting {"kind", "id", "transaction_id", "path"} or None. The
/// caller MUST hold the registry lock.
///
/// Ownership of a directory is not ownership of a transaction: a
/// committed take's bytes are never another intent's to delete, even
/// when the conflicting intent names the same destination. The
/// intent's OWN row (same transaction) is not a conflict. A legacy
/// active row (no transaction) counts as committed output; a row
/// whose intent is dead (ABORTED/REVOKED) is stale, not live output;
/// a row whose intent is unreadable fails closed (an overlap is a
/// conflict).
fn conflicting_committed_output(
    root: &Path,
    intent: &serde_json::Value,
) -> Option<serde_json::Value> {
    let tx_id = intent
        .get("transaction_id")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let mine = intent_owned_paths(root, intent);
    if mine.is_empty() {
        return None;
    }
    let doc = read_registry(root).ok()?;
    let version = doc
        .get("version")
        .and_then(|v| v.as_u64())
        .unwrap_or(REGISTRY_SCHEMA_VERSION);
    let outputs = doc.get("outputs")?.as_array()?;
    for row in outputs {
        if row.get("status").and_then(|v| v.as_str()) != Some("active") {
            continue;
        }
        let row_tx = row.get("transaction_id").and_then(|v| v.as_str());
        if row_tx == Some(tx_id) {
            continue;
        }
        let (kind, row_id) = row_identity(row, version);
        let (Some(kind), Some(row_id)) = (kind, row_id) else {
            continue;
        };
        let mut row_paths = std::collections::HashSet::new();
        let dest = row
            .get("destination")
            .or_else(|| row.get("output_file"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !dest.is_empty() {
            if let Ok(path) = validate_owned_destination(
                root,
                dest,
                &kind,
                &row_id,
                row.get("project_id").and_then(|v| v.as_str()),
            ) {
                row_paths.insert(path.to_string_lossy().into_owned());
            }
        }
        if let Some(rtx) = row_tx {
            match load_intent(root, rtx) {
                Ok(row_intent) => {
                    if matches!(
                        row_intent.get("state").and_then(|v| v.as_str()),
                        Some("ABORTED") | Some("REVOKED")
                    ) {
                        // Stale row for a dead publication: its bytes
                        // are orphaned, not live output — not a
                        // conflict.
                        continue;
                    }
                    row_paths.extend(intent_owned_paths(root, &row_intent));
                }
                Err(_) => {
                    // The row's transaction is unreadable: fail closed
                    // — an overlap with this row is a conflict.
                }
            }
        }
        // A legacy row (no transaction) is a live take by definition.
        let mut overlap: Vec<&String> = mine.intersection(&row_paths).collect();
        if !overlap.is_empty() {
            overlap.sort();
            return Some(serde_json::json!({
                "kind": kind, "id": row_id,
                "transaction_id": row_tx,
                "path": overlap[0],
            }));
        }
    }
    None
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
    let project_id = intent.get("project_id").and_then(|v| v.as_str());
    let state = intent
        .get("state")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    // Quarantine helper: move to UNCERTAIN (unless already there) and
    // report "uncertain". Evidence is retained, nothing is certified.
    let quarantine =
        |root: &Path, tx: &str, state: &str, note: &str| -> Result<&'static str, String> {
            if state != "UNCERTAIN" {
                transition_intent(root, tx, "UNCERTAIN", note)?;
            }
            Ok("uncertain")
        };
    // (0) Conflicting committed output FIRST: no destructive step may
    // run before ownership is checked.
    if let Some(conflict) = conflicting_committed_output(root, intent) {
        return quarantine(
            root,
            &tx_id,
            &state,
            &format!(
                "conflicts with committed ({}, {}) transaction {} at {} — HOLD, bytes preserved",
                conflict.get("kind").and_then(|v| v.as_str()).unwrap_or(""),
                conflict.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                conflict
                    .get("transaction_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or(""),
                conflict.get("path").and_then(|v| v.as_str()).unwrap_or(""),
            ),
        );
    }
    // (1) Authorization, typed: a DEFINITIVE mismatch (revoked/
    // replaced identity) invalidates the work no matter how far
    // publication got — delete the owned derivatives and certify
    // REVOKED only when every path is verified gone. An UNAVAILABLE
    // identity (missing/unreadable/corrupt files) quarantines with NO
    // deletion: uncertainty denies access but never destroys evidence.
    let (auth_status, auth_reason) = match intent.get("authorization") {
        Some(snap) => check_authorization(root, &presenter_id, snap),
        None => (
            AuthorizationStatus::Mismatch,
            "intent has no authorization snapshot".to_string(),
        ),
    };
    if auth_status == AuthorizationStatus::Unavailable {
        return quarantine(
            root,
            &tx_id,
            &state,
            &format!("authorization unavailable — HOLD: {auth_reason}"),
        );
    }
    if auth_status == AuthorizationStatus::Mismatch {
        let outcome = delete_owned_derivatives(root, intent);
        if outcome.uncertain.is_empty() {
            transition_intent(
                root,
                &tx_id,
                "REVOKED",
                "authorization revoked or replaced while unresolved",
            )?;
            return Ok("revoked");
        }
        return quarantine(root, &tx_id, &state, "revocation cleanup uncertain — HOLD");
    }
    // (2) PPTX project fenced (or fence malformed) -> HOLD: recovery
    // never commits a fenced project.
    if kind == "pptx" {
        let (fenced, malformed, fence_reason) = fence_state(root, project_id);
        if fenced || malformed {
            return quarantine(
                root,
                &tx_id,
                &state,
                &format!("project fenced ({fence_reason}) — HOLD"),
            );
        }
    }
    // (3) Job terminally failed (failed marker + non-done result) ->
    // delete + ABORTED when verified, else UNCERTAIN. From PREPARED,
    // or from UNCERTAIN whose durable last forward state is PREPARED
    // (it provably never got past PREPARED). Any other UNCERTAIN
    // intent stays UNCERTAIN — no auto-abort on uncertainty.
    if kind == "job" {
        let job_dir = root.join("jobs").join(&row_id);
        let failed = job_dir.join(".failed").is_file();
        let mut result_done = false;
        if let Ok(bytes) = fs::read(job_dir.join("result.json")) {
            if let Ok(result) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                result_done = result.get("status").and_then(|v| v.as_str()) == Some("done");
            }
        }
        if failed && !result_done {
            if state == "UNCERTAIN"
                && intent.get("last_forward_state").and_then(|v| v.as_str()) != Some("PREPARED")
            {
                return Ok("uncertain");
            }
            let outcome = delete_owned_derivatives(root, intent);
            if outcome.uncertain.is_empty() {
                transition_intent(
                    root,
                    &tx_id,
                    "ABORTED",
                    "job terminally failed — publication did not complete",
                )?;
                return Ok("aborted");
            }
            return quarantine(root, &tx_id, &state, "failed-job cleanup uncertain — HOLD");
        }
    }
    // (4) Publication provably complete (live bytes + result binding +
    // derivatives + row agreement) -> finish idempotently + COMMITTED.
    // A PREPARED intent with complete finals commits (the crash was
    // after the finals, before the marker); a post-finals state with
    // incomplete evidence stays UNCERTAIN (corruption, not an
    // incomplete publication).
    let complete = destination_matches(root, intent)
        && derivatives_verified(root, intent)
        && result_binding_ok(root, intent);
    if complete {
        let mut doc = read_registry(root)?;
        let version = doc
            .get("version")
            .and_then(|v| v.as_u64())
            .unwrap_or(REGISTRY_SCHEMA_VERSION);
        match find_row(&doc, &kind, &row_id) {
            Some(row) => {
                let row_tx = row.get("transaction_id").and_then(|v| v.as_str());
                if row_tx != Some(tx_id.as_str()) {
                    // A row naming ANOTHER transaction is a conflict:
                    // recovery never overwrites it.
                    return quarantine(
                        root,
                        &tx_id,
                        &state,
                        "registry row names a different transaction — HOLD",
                    );
                }
                if let Err(why) = row_matches_intent(row, intent, version) {
                    return quarantine(
                        root,
                        &tx_id,
                        &state,
                        &format!("registry row does not match its intent: {why} — HOLD"),
                    );
                }
                if row.get("status").and_then(|v| v.as_str()) != Some("active") {
                    return quarantine(
                        root,
                        &tx_id,
                        &state,
                        "registry row is not active — HOLD",
                    );
                }
            }
            None => {
                // No row yet: write it from the intent (the
                // FILES_PUBLISHED recovery path). The row is the
                // intent's own publication, not a replacement.
                let row = if kind == "job" {
                    serde_json::json!({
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
                    })
                } else {
                    serde_json::json!({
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
                    })
                };
                if let Some(outputs) = doc.get_mut("outputs").and_then(|v| v.as_array_mut()) {
                    outputs.retain(|r| {
                        row_identity(r, version) != (Some(kind.clone()), Some(row_id.clone()))
                    });
                    outputs.push(row);
                }
                doc["version"] = serde_json::Value::from(REGISTRY_SCHEMA_VERSION);
                write_registry(root, &doc)?;
            }
        }
        // Advance through the states. An UNCERTAIN intent may re-enter
        // at FILES_PUBLISHED when its quarantine cause cleared.
        let mut cur = state.clone();
        if cur == "PREPARED" || cur == "UNCERTAIN" {
            transition_intent(root, &tx_id, "FILES_PUBLISHED", "recovery: finals verified")?;
            cur = "FILES_PUBLISHED".to_string();
        }
        if cur == "FILES_PUBLISHED" {
            transition_intent(root, &tx_id, "REGISTERED", "recovery: registry row ensured")?;
            cur = "REGISTERED".to_string();
        }
        if cur == "REGISTERED" {
            let (events, _) = read_audit_events(root);
            let event_name = if kind == "job" {
                "job_completed"
            } else {
                "pptx_output_published"
            };
            if !events.iter().any(|e| {
                e.get("transaction_id").and_then(|v| v.as_str()) == Some(tx_id.as_str())
                    && e.get("event").and_then(|v| v.as_str()) == Some(event_name)
            }) {
                let event = if kind == "job" {
                    serde_json::json!({
                        "event": "job_completed", "job_id": row_id,
                        "presenter_id": presenter_id,
                        "output_sha256": intent.get("content_sha256"),
                        "transaction_id": tx_id,
                        "destination": intent.get("destination"),
                        "content_sha256": intent.get("content_sha256"),
                    })
                } else {
                    serde_json::json!({
                        "event": "pptx_output_published",
                        "project_id": intent.get("project_id"),
                        "step_id": intent.get("step_id"),
                        "presenter_id": presenter_id,
                        "transaction_id": tx_id,
                        "destination": intent.get("destination"),
                        "content_sha256": intent.get("content_sha256"),
                    })
                };
                append_audit_locked(root, &event)?;
            }
            transition_intent(root, &tx_id, "AUDITED", "recovery: audit event ensured")?;
        }
        if kind == "job" {
            let job_dir = root.join("jobs").join(&row_id);
            if !job_dir.join(".done").is_file() {
                let _ = fs::write(job_dir.join(".done"), b"");
                let _ = fs::remove_file(job_dir.join(".processing"));
            }
        }
        transition_intent(
            root,
            &tx_id,
            "COMMITTED",
            "recovery: publication provably complete",
        )?;
        return Ok("committed");
    }
    // (5) Provably never completed: PREPARED with incomplete evidence,
    // or UNCERTAIN whose durable last_forward_state is PREPARED (it
    // provably never got past PREPARED — a retry after an obstruction
    // clears may abort) -> delete + ABORTED when verified, else
    // UNCERTAIN. Any other UNCERTAIN intent NEVER auto-aborts on
    // incomplete evidence: it may originate REGISTERED/AUDITED, and
    // its last forward state is preserved durably for a later
    // recovery or operator. An UNCERTAIN intent with NO recorded
    // last forward state (quarantined before FR2) also stays: its
    // origin is unproven.
    if state == "UNCERTAIN"
        && intent.get("last_forward_state").and_then(|v| v.as_str()) != Some("PREPARED")
    {
        return Ok("uncertain");
    }
    if state == "PREPARED" || state == "UNCERTAIN" {
        let outcome = delete_owned_derivatives(root, intent);
        if outcome.uncertain.is_empty() {
            transition_intent(
                root,
                &tx_id,
                "ABORTED",
                "publication never completed — finals removed",
            )?;
            return Ok("aborted");
        }
        return quarantine(root, &tx_id, &state, "cleanup uncertain — HOLD");
    }
    // (6) Anything else is ambiguous: quarantine, deny access, retain
    // evidence. Never pretend success, never delete what is not proven.
    quarantine(
        root,
        &tx_id,
        &state,
        "recovery cannot prove the publication state — HOLD",
    )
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

/// The identity fields a later reload must match exactly for a
/// recovery to act on an enumerated intent: kind/id/presenter/
/// project/step/destination/hash/bytes/authorization. Any change
/// means a cooperating writer moved the intent meanwhile — the
/// recovery must not act on the stale snapshot.
fn intent_identity_snapshot(intent: &serde_json::Value) -> serde_json::Value {
    serde_json::json!([
        intent.get("kind"),
        intent.get("id"),
        intent.get("presenter_id"),
        intent.get("project_id"),
        intent.get("step_id"),
        intent.get("destination"),
        intent.get("content_sha256"),
        intent.get("content_bytes"),
        intent.get("authorization"),
    ])
}

/// Enumerate all unresolved intents under the registry lock and
/// resolve each idempotently. Run on restart, before revocation
/// inventory, and before acceptance access.
///
/// Per-identity ordered locking (FR2/P1.1): the enumeration snapshot
/// is taken under the registry lock, the lock is RELEASED, and each
/// intent is then recovered under THAT intent's presenter lock
/// followed by the registry lock (declared order: presenter ->
/// registry — a presenter lock is NEVER acquired while the registry
/// lock is held). The intent is reloaded and its identity
/// revalidated under the locks before any effect; a changed, vanished,
/// or already-terminal intent is reported uncertain (or skipped) and
/// left for a later run. A presenter lock that cannot be acquired
/// reports that identity uncertain WITHOUT blocking the others. No
/// all-presenter recovery ever runs under one presenter's lock.
pub fn recover_unresolved_intents(root: &Path) -> Result<RecoveryReport, String> {
    recover_unresolved_intents_with_timeout(root, REGISTRY_LOCK_TIMEOUT)
}

pub fn recover_unresolved_intents_with_timeout(
    root: &Path,
    presenter_lock_timeout: Duration,
) -> Result<RecoveryReport, String> {
    let mut report = RecoveryReport::default();
    let snapshot: Vec<(String, serde_json::Value)>;
    {
        let _lock = acquire_registry_lock(root)?;
        let (intents, malformed) = list_intents(root);
        for name in malformed {
            report
                .uncertain
                .push(name.trim_end_matches(".json").to_string());
        }
        snapshot = intents
            .iter()
            .filter(|intent| {
                !intent
                    .get("state")
                    .and_then(|v| v.as_str())
                    .is_some_and(|s| TERMINAL_STATES.contains(&s))
            })
            .map(|intent| {
                (
                    intent
                        .get("transaction_id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    intent_identity_snapshot(intent),
                )
            })
            .collect();
    }
    for (tx, identity) in snapshot {
        let presenter_id = identity
            .get(2)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        // Presenter-lock failure is per-identity (timeout or invalid
        // id): report uncertain and keep recovering the others. The
        // registry lock and the recovery itself are SYSTEMIC: an error
        // there (a corrupt registry, a failed write) propagates and
        // fails the whole recovery — the runner exits 2 instead of
        // reporting the identity uncertain and processing jobs
        // against a broken inventory.
        let _plock = match crate::narration::acquire_presenter_lock_with_timeout(
            root,
            &presenter_id,
            presenter_lock_timeout,
        ) {
            Ok(l) => l,
            Err(_) => {
                report.uncertain.push(tx);
                continue;
            }
        };
        let _rlock = acquire_registry_lock(root)?;
        let current = match load_intent(root, &tx) {
            Ok(c) => c,
            Err(_) => {
                report.uncertain.push(tx);
                continue;
            }
        };
        if current
            .get("state")
            .and_then(|v| v.as_str())
            .is_some_and(|s| TERMINAL_STATES.contains(&s))
        {
            continue;
        }
        if intent_identity_snapshot(&current) != identity {
            report.uncertain.push(tx);
            continue;
        }
        match recover_intent_locked(root, &current)? {
            "committed" => report.committed.push(tx),
            "aborted" => report.aborted.push(tx),
            "revoked" => report.revoked.push(tx),
            _ => report.uncertain.push(tx),
        }
    }
    Ok(report)
}

/// Recover the unresolved intent for ONE identity (kind, row_id)
/// under the caller's locks (presenter lock for presenter_id, then
/// registry lock). Returns the outcome ("committed" / "aborted" /
/// "revoked" / "uncertain", or "none" when no unresolved intent
/// exists for the identity). An unresolved intent for the same
/// identity naming ANOTHER presenter is a conflicting unresolved
/// ownership: Err (HOLD) — never recover another presenter's intent
/// under the wrong lock. A malformed intent file cannot be
/// attributed to any identity, so its presence also HOLDS.
pub fn recover_unresolved_for_identity_locked(
    root: &Path,
    kind: &str,
    row_id: &str,
    presenter_id: &str,
) -> Result<&'static str, String> {
    let (intents, malformed) = list_intents(root);
    if !malformed.is_empty() {
        return Err(format!(
            "malformed intent files present {malformed:?} — HOLD: \
             unattributable corruption must be resolved before any new \
             publication"
        ));
    }
    for intent in intents {
        if intent.get("kind").and_then(|v| v.as_str()) != Some(kind)
            || intent.get("id").and_then(|v| v.as_str()) != Some(row_id)
        {
            continue;
        }
        if intent
            .get("state")
            .and_then(|v| v.as_str())
            .is_some_and(|s| TERMINAL_STATES.contains(&s))
        {
            continue;
        }
        if intent.get("presenter_id").and_then(|v| v.as_str()) != Some(presenter_id) {
            return Err(format!(
                "unresolved intent {} for ({kind}, {row_id}) belongs to presenter {:?}, not {presenter_id:?} — conflicting unresolved ownership (HOLD), refusing publication",
                intent.get("transaction_id").and_then(|v| v.as_str()).unwrap_or(""),
                intent.get("presenter_id").and_then(|v| v.as_str()).unwrap_or(""),
            ));
        }
        return recover_intent_locked(root, &intent);
    }
    Ok("none")
}

// --- access check (the committed-proof consumer) -----------------------------

/// The canonical absolute path of a committed output, for the local
/// preview gate: allowed ONLY when the access check passes, resolved
/// from the verified row under the same locks. The UI must never
/// construct a preview path from a result record — it asks here.
/// The gate takes the presenter's lock FIRST (FR3/P1.2), then the
/// registry lock, and re-reads + revalidates the row under both:
/// the row's presenter is only a HINT for which lock to take (read
/// unlocked), never trusted for the decision — an authorization
/// writer (revocation) holding the presenter lock blocks issuance
/// instead of interleaving between the check and the path return.
/// Returns Err on any denial, or when the destination file is not
/// live (the row claims bytes that are not on disk).
pub fn preview_output_path(root: &Path, kind: &str, row_id: &str) -> Result<PathBuf, String> {
    preview_output_path_with_timeouts(
        root,
        kind,
        row_id,
        std::time::Duration::from_secs(crate::narration::PRESENTER_LOCK_TIMEOUT_SECS),
        REGISTRY_LOCK_TIMEOUT,
    )
}

/// The timeout-parameterized core of [`preview_output_path`]:
/// production callers use the defaults; tests prove the fail-closed
/// contention with short timeouts instead of waiting them out.
pub fn preview_output_path_with_timeouts(
    root: &Path,
    kind: &str,
    row_id: &str,
    presenter_timeout: std::time::Duration,
    registry_timeout: std::time::Duration,
) -> Result<PathBuf, String> {
    if kind != "job" && kind != "pptx" {
        return Err(format!("unknown kind {kind:?}"));
    }
    // Hint read (unlocked): learn which presenter lock to take.
    // Never trusted for the decision — everything below re-reads
    // and revalidates under both locks.
    let hint_doc = read_registry(root)?;
    let hint_row = find_row(&hint_doc, kind, row_id)
        .ok_or_else(|| format!("no registry row for ({kind}, {row_id})"))?;
    let presenter_id = hint_row
        .get("presenter_id")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if presenter_id.is_empty() {
        return Err(format!(
            "registry row for ({kind}, {row_id}) has no presenter — refusing preview"
        ));
    }
    let _plock = crate::narration::acquire_presenter_lock_with_timeout(
        root,
        presenter_id,
        presenter_timeout,
    )?;
    let _rlock = acquire_registry_lock_with_timeout(root, registry_timeout)?;
    // Revalidate under both locks: the row may have been revoked or
    // replaced while the hint was read, and an authorization writer
    // could not have interleaved past this point.
    let (allowed, reason) = check_access_locked(root, kind, row_id);
    if !allowed {
        return Err(format!(
            "managed-output access denied for ({kind}, {row_id}): {reason}"
        ));
    }
    let doc = read_registry(root)?;
    let row = find_row(&doc, kind, row_id)
        .ok_or_else(|| format!("no registry row for ({kind}, {row_id})"))?;
    if row.get("presenter_id").and_then(|v| v.as_str()) != Some(presenter_id) {
        return Err(format!(
            "registry row presenter changed during the preview gate for ({kind}, {row_id}) — refusing preview"
        ));
    }
    let destination = row
        .get("destination")
        .or_else(|| row.get("output_file"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("registry row for ({kind}, {row_id}) has no destination"))?;
    let path = validate_owned_destination(
        root,
        destination,
        kind,
        row_id,
        row.get("project_id").and_then(|v| v.as_str()),
    )?;
    if !path.is_file() {
        return Err(format!(
            "managed output for ({kind}, {row_id}) is not a live file: {}",
            path.display()
        ));
    }
    Ok(path)
}

/// Whether a registered output may be accessed. Allowed ONLY when the
/// registry row is active; the row's transaction names a COMMITTED
/// intent whose EVERY identity field matches the row (kind/id/
/// presenter/project/step/destination/hash/bytes/authorization — a
/// hash-only match is not binding) AND whose authorization still
/// verifies live against the presenter's current consent/enrollment/
/// embedding/model identity (a re-granted consent with a new artifact
/// or scope denies, even with an active status); the destination is
/// the canonical owned path with a live hash equal to the row. Legacy
/// v1 rows (no transaction id) are allowed ONLY under the explicit
/// legacy policy: live file + matching hash + currently active consent
/// with the 'voice' scope (+ artifact-hash agreement when the row
/// records one). Ambiguity denies. Returns (allowed, reason).
pub fn check_access(root: &Path, kind: &str, row_id: &str) -> (bool, String) {
    if kind != "job" && kind != "pptx" {
        return (false, format!("unknown kind {kind:?}"));
    }
    let _lock = match acquire_registry_lock(root) {
        Ok(l) => l,
        Err(e) => return (false, format!("registry lock unavailable: {e}")),
    };
    check_access_locked(root, kind, row_id)
}

/// The locked core of check_access: the caller MUST hold the registry
/// lock. Same binding rules (full row-intent binding, live exact
/// authorization, explicit legacy policy).
fn check_access_locked(root: &Path, kind: &str, row_id: &str) -> (bool, String) {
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
    let tx_id = row.get("transaction_id").and_then(|v| v.as_str());
    if let Some(tx_id) = tx_id {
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
        // Full row-intent binding, not a hash-only check: a row
        // repointed at another intent with the same bytes, or a row
        // whose presenter/destination/authorization was tampered
        // with, fails here.
        if let Err(why) = row_matches_intent(row, &intent, version) {
            return (
                false,
                format!("registry row does not match its intent: {why}"),
            );
        }
        // Live exact authorization: the intent's snapshot must still
        // verify against the presenter's CURRENT identity. A replaced
        // consent with an active status but a wrong scope or hash
        // denies here.
        let presenter_id = row
            .get("presenter_id")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if let Err(e) = verify_authorization(root, presenter_id, intent.get("authorization").unwrap_or(&serde_json::Value::Null)) {
            return (false, format!("authorization no longer valid: {e}"));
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
    if tx_id.is_some() {
        // The live exact authorization was already verified above
        // (the intent's snapshot against the presenter's current
        // identity); the live bytes agree, so access is proven.
        return (
            true,
            "committed + live bytes + authorization verified".to_string(),
        );
    }
    // Explicit legacy policy (v1 rows carry no transaction, so no
    // publication proof exists): allow ONLY when the live file exists
    // with a matching hash AND the presenter's CURRENT consent is
    // active with the 'voice' scope AND the consent artifact hash
    // matches the row's recorded artifact hash (when the row records
    // one). Anything else denies.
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
            let scope = consent
                .get("scope")
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str())
                        .collect::<Vec<&str>>()
                })
                .unwrap_or_default();
            if !scope.contains(&"voice") {
                return (
                    false,
                    "presenter consent scope lacks 'voice'".to_string(),
                );
            }
            let recorded = row
                .get("artifact_sha256")
                .and_then(|v| v.as_str())
                .or_else(|| {
                    row.get("authorization")
                        .and_then(|a| a.get("consent_artifact_sha256"))
                        .and_then(|v| v.as_str())
                });
            if let Some(recorded) = recorded {
                if consent.get("artifact_sha256").and_then(|v| v.as_str()) != Some(recorded) {
                    return (
                        false,
                        "legacy row artifact hash disagrees with the live consent receipt"
                            .to_string(),
                    );
                }
            }
        }
        Ok(None) => return (false, "presenter consent is missing".to_string()),
        Err(e) => return (false, format!("consent unreadable: {e}")),
    }
    (
        true,
        "legacy row + live bytes + consent active".to_string(),
    )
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

/// Accept a managed output under one held transaction: the presenter
/// lock (which cooperates with revocation and publication — a revoke
/// cannot interleave) then the registry lock, held through the gate
/// check AND the acceptance callback. The callback receives the
/// verified registry row and writes the acceptance receipt +
/// render-manifest attachment; the gate is re-verified after the
/// callback returns and the returned context's identity is compared
/// with the original, so a revocation that landed during the write,
/// or a row/manifest replaced by a concurrent writer, is caught
/// before the receipt is returned. The caller passes the output hash
/// the human reviewed, and it must equal the row's content hash
/// under the lock — so the receipt binds the exact row
/// (transaction_id, output hash, authorization snapshot).
///
/// The audit event is the acceptance COMMIT (FR3/P1.1): it is
/// appended under the same locks, keyed on the full publication
/// identity (kind, job, transaction, output hash) plus the decision
/// digest of the receipt. An exact retry (same identity, same
/// digest) audits nothing new and returns the recorded receipt
/// with the pre-callback files restored, so a retry never rewrites
/// the recorded receipt; a changed decision is REFUSED (the
/// pre-callback files are restored and the command errors) — a
/// changed decision needs an explicit superseding mechanism, which
/// does not exist yet. A receipt without its audit event is NOT an
/// acceptance (`accepted_decision` denies it): a crash between the
/// callback and the audit leaves only a partial that the next
/// attempt heals (same decision) or replaces (nothing was ever
/// committed). Any failure after the callback restores the
/// pre-callback receipt + manifest, so no partial acceptance is
/// ever visible. Returns the callback's receipt value (or the
/// recorded receipt on an exact retry).
/// The verified acceptance context handed to the callback: the
/// registry row and the exact job/result/render-manifest records,
/// all reloaded under the held presenter + registry locks, plus the
/// live output hash computed under those locks. The callback MUST
/// build the receipt from THIS context — never from records read
/// outside the locks — and write the receipt + manifest attachment
/// from these verified values. A stale manifest or row cannot reach
/// the callback: the gate reloads and revalidates them first.
#[derive(Debug, Clone)]
pub struct AcceptanceContext {
    /// The verified registry row (cloned under the locks).
    pub row: serde_json::Value,
    /// Parsed job.json, reloaded under the locks (kind "job" only;
    /// Null for other kinds).
    pub job_manifest: serde_json::Value,
    /// Parsed result.json, reloaded under the locks (kind "job" only).
    pub result: serde_json::Value,
    /// Parsed render-manifest.json, reloaded under the locks (kind
    /// "job" only).
    pub render_manifest: serde_json::Value,
    /// The live output hash, computed under the locks.
    pub output_sha256: String,
    /// The job directory (kind "job" only; empty otherwise).
    pub job_dir: PathBuf,
}

/// The immutable identity of one acceptance: the publication it
/// binds to. A retry is the SAME acceptance only when every field
/// matches; a different transaction, output hash, or row is a
/// different publication, never a retry. A legacy row carries an
/// empty transaction id — the output hash then carries the binding.
#[derive(Debug, Clone, PartialEq, Eq)]
struct AcceptanceIdentity {
    kind: String,
    row_id: String,
    transaction_id: String,
    output_sha256: String,
}

impl AcceptanceIdentity {
    fn of(ctx: &AcceptanceContext, kind: &str, row_id: &str) -> Self {
        AcceptanceIdentity {
            kind: kind.to_string(),
            row_id: row_id.to_string(),
            transaction_id: ctx
                .row
                .get("transaction_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            output_sha256: ctx.output_sha256.clone(),
        }
    }
}

/// The decision digest of an acceptance receipt: SHA-256 over the
/// canonical JSON of the DECISION-bearing fields only (job, output
/// hash, transaction, both decisions, both names, notes, verdict).
/// Timestamps (presenter_at/reviewer_at) are deliberately excluded:
/// every invocation stamps "now", so a retry with the same decision
/// would otherwise never dedup. A changed decision, reviewer, or
/// note changes the digest; a changed timestamp does not. Missing
/// fields read as null, so receipts written before a field existed
/// still digest deterministically. The field order is fixed in the
/// format string, never dependent on map ordering.
fn acceptance_decision_digest(receipt: &serde_json::Value) -> String {
    let field = |name: &str| {
        serde_json::to_string(receipt.get(name).unwrap_or(&serde_json::Value::Null))
            .unwrap_or_else(|_| "null".to_string())
    };
    let text = format!(
        "{{\"job_id\":{},\"notes\":{},\"output_sha256\":{},\"presenter_by\":{},\"presenter_decision\":{},\"reviewer_by\":{},\"reviewer_decision\":{},\"transaction_id\":{},\"verdict\":{}}}",
        field("job_id"),
        field("notes"),
        field("output_sha256"),
        field("presenter_by"),
        field("presenter_decision"),
        field("reviewer_by"),
        field("reviewer_decision"),
        field("transaction_id"),
        field("verdict"),
    );
    let mut h = Sha256::new();
    h.update(text.as_bytes());
    format!("{:x}", h.finalize())
}

/// The recorded `output_accepted` audit event for an acceptance
/// identity, if one exists. Current events carry the full identity
/// (kind, job_id, transaction_id, output_sha256) and the decision
/// digest; pre-FR3 events carry only (job_id, transaction_id) and
/// no digest — those match on the legacy key and report no digest,
/// so a retry compares the recorded decision fields instead. The
/// latest matching event wins (the log is append-only; dedup
/// normally leaves exactly one).
fn find_accepted_event<'a>(
    events: &'a [serde_json::Value],
    identity: &AcceptanceIdentity,
) -> Option<&'a serde_json::Value> {
    events.iter().rev().find(|e| {
        if e.get("event").and_then(|v| v.as_str()) != Some("output_accepted") {
            return false;
        }
        if e.get("job_id").and_then(|v| v.as_str()) != Some(identity.row_id.as_str()) {
            return false;
        }
        if e.get("transaction_id").and_then(|v| v.as_str())
            != Some(identity.transaction_id.as_str())
        {
            return false;
        }
        if let Some(kind) = e.get("kind").and_then(|v| v.as_str()) {
            if kind != identity.kind {
                return false;
            }
        }
        if let Some(hash) = e.get("output_sha256").and_then(|v| v.as_str()) {
            if hash != identity.output_sha256 {
                return false;
            }
        }
        true
    })
}

/// Whether a pre-FR3 audit event (no receipt digest) records the
/// same decision as a receipt: same verdict and both names. The
/// legacy event's recorded fields are the authority.
fn legacy_event_matches_receipt(event: &serde_json::Value, receipt: &serde_json::Value) -> bool {
    let field_eq = |name: &str| {
        event.get(name).and_then(|v| v.as_str()).unwrap_or("")
            == receipt.get(name).and_then(|v| v.as_str()).unwrap_or("")
    };
    field_eq("verdict") && field_eq("presenter_by") && field_eq("reviewer_by")
}

/// The acceptance receipt file for a job publication, if present
/// and parseable. `None` covers missing, unreadable, and corrupt —
/// all three deny, never heal silently.
fn read_acceptance_receipt_file(job_dir: &Path) -> Option<serde_json::Value> {
    if job_dir.as_os_str().is_empty() {
        return None;
    }
    let raw = fs::read(job_dir.join("acceptance.json")).ok()?;
    serde_json::from_slice(&raw).ok()
}

/// The pre-callback acceptance files: a failed acceptance restores
/// them, so a failed command never leaves a new receipt or manifest
/// attachment visible. Only meaningful for the "job" kind (the
/// pptx kind has no job directory).
struct AcceptanceSnapshot {
    receipt: Option<Vec<u8>>,
    manifest: Option<Vec<u8>>,
}

impl AcceptanceSnapshot {
    fn capture(job_dir: &Path) -> Self {
        AcceptanceSnapshot {
            receipt: fs::read(job_dir.join("acceptance.json")).ok(),
            manifest: fs::read(job_dir.join("render-manifest.json")).ok(),
        }
    }

    /// Best-effort restore: rewrite what existed, remove what did
    /// not. A restore failure is ignored — the audit remains the
    /// authority, and `accepted_decision` denies anything the audit
    /// does not record.
    fn restore(&self, job_dir: &Path) {
        if job_dir.as_os_str().is_empty() {
            return;
        }
        match &self.receipt {
            Some(bytes) => {
                let _ = fs::write(job_dir.join("acceptance.json"), bytes);
            }
            None => {
                let _ = fs::remove_file(job_dir.join("acceptance.json"));
            }
        }
        match &self.manifest {
            Some(bytes) => {
                let _ = fs::write(job_dir.join("render-manifest.json"), bytes);
            }
            None => {
                let _ = fs::remove_file(job_dir.join("render-manifest.json"));
            }
        }
    }
}

/// The receipt the callback returned must bind the verified
/// publication: its job, output hash, and transaction must equal
/// the context's. A receipt for other bytes, another transaction,
/// or another job is refused — the gate passing does not make a
/// stale-manifest receipt acceptable.
fn receipt_binds_identity(
    receipt: &serde_json::Value,
    identity: &AcceptanceIdentity,
) -> Result<(), String> {
    let job_id = receipt.get("job_id").and_then(|v| v.as_str()).unwrap_or("");
    if job_id != identity.row_id {
        return Err(format!(
            "acceptance receipt job_id {job_id:?} does not match publication {} — refusing acceptance",
            identity.row_id
        ));
    }
    let hash = receipt
        .get("output_sha256")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if hash != identity.output_sha256 {
        return Err(format!(
            "acceptance receipt output_sha256 does not match the verified output for {} — refusing acceptance",
            identity.row_id
        ));
    }
    let tx = receipt
        .get("transaction_id")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if tx != identity.transaction_id {
        return Err(format!(
            "acceptance receipt transaction_id {tx:?} does not match the verified publication for {} — refusing acceptance",
            identity.row_id
        ));
    }
    Ok(())
}

/// The comparable identity of a verified acceptance context: the
/// publication + manifest identity the post-gate re-verification
/// must reproduce exactly. Compared after the callback, not merely
/// "allowed": a row or manifest replaced during the callback is
/// caught even when the new state would pass the gate on its own.
fn acceptance_context_identity(ctx: &AcceptanceContext) -> serde_json::Value {
    serde_json::json!({
        "job_id": ctx.job_manifest.get("job_id").cloned().unwrap_or(serde_json::Value::Null),
        "output_sha256": ctx.output_sha256,
        "presenter_id": ctx.job_manifest.get("presenter_id").cloned().unwrap_or(serde_json::Value::Null),
        "render_manifest_job_id": ctx.render_manifest.get("job_id").cloned().unwrap_or(serde_json::Value::Null),
        "render_manifest_output_hash": ctx.render_manifest.get("output_hash").cloned().unwrap_or(serde_json::Value::Null),
        "transaction_id": ctx.row.get("transaction_id").cloned().unwrap_or(serde_json::Value::Null),
    })
}

/// The recorded acceptance decision for (kind, row_id), if the
/// acceptance is COMMITTED: an `output_accepted` audit event
/// exists for the row's CURRENT publication identity AND the
/// receipt file on disk agrees with the recorded decision digest.
/// Anything else — receipt without audit, audit without a
/// matching receipt, corrupted receipt — is NOT an acceptance:
/// partial acceptance is denied, never inferred. For the pptx
/// kind there is no receipt file; the audit event alone is the
/// record. This is the ONLY consumer query for "was this output
/// accepted": acceptance.json and the render manifest's
/// `acceptance_receipt` field are display hints, never signals.
/// Returns the recorded audit event (verdict, digest, identity).
pub fn accepted_decision(root: &Path, kind: &str, row_id: &str) -> Option<serde_json::Value> {
    if kind != "job" && kind != "pptx" {
        return None;
    }
    let _lock = acquire_registry_lock(root).ok()?;
    accepted_decision_locked(root, kind, row_id)
}

/// The locked core of [`accepted_decision`]: the caller MUST hold
/// the registry lock. Same agreement rules.
fn accepted_decision_locked(root: &Path, kind: &str, row_id: &str) -> Option<serde_json::Value> {
    let doc = read_registry(root).ok()?;
    let row = find_row(&doc, kind, row_id)?;
    let version = doc
        .get("version")
        .and_then(|v| v.as_u64())
        .unwrap_or(REGISTRY_SCHEMA_VERSION);
    let hash = row_content_hash(&row, version)?;
    let identity = AcceptanceIdentity {
        kind: kind.to_string(),
        row_id: row_id.to_string(),
        transaction_id: row
            .get("transaction_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        output_sha256: hash,
    };
    let (events, _) = read_audit_events(root);
    let event = find_accepted_event(&events, &identity)?;
    if kind == "pptx" {
        return Some(event.clone());
    }
    let job_dir = root.join("jobs").join(row_id);
    let stored = read_acceptance_receipt_file(&job_dir)?;
    match event.get("receipt_digest").and_then(|v| v.as_str()) {
        Some(recorded) => {
            if acceptance_decision_digest(&stored) == recorded {
                Some(event.clone())
            } else {
                None
            }
        }
        None => {
            if legacy_event_matches_receipt(event, &stored) {
                Some(event.clone())
            } else {
                None
            }
        }
    }
}

pub fn accept_managed_output<F>(
    root: &Path,
    kind: &str,
    row_id: &str,
    presenter_id: &str,
    accept: F,
) -> Result<serde_json::Value, String>
where
    F: FnOnce(&AcceptanceContext) -> Result<serde_json::Value, String>,
{
    if kind != "job" && kind != "pptx" {
        return Err(format!("unknown kind {kind:?}"));
    }
    // Presenter lock first (the declared lock order: presenter, then
    // registry). A revocation holding the presenter lock blocks here
    // instead of interleaving between the gate and the receipt.
    let _plock = crate::narration::acquire_presenter_lock(root, presenter_id)?;
    let _rlock = acquire_registry_lock(root)?;
    // Per-identity recovery only: a foreign presenter's unresolved
    // intent HOLDS (never recover another presenter under this
    // lock); an uncertain outcome refuses acceptance.
    match recover_unresolved_for_identity_locked(root, kind, row_id, presenter_id)? {
        "uncertain" => {
            return Err(format!(
                "unresolved intent for ({kind}, {row_id}) is UNCERTAIN — refusing acceptance"
            ));
        }
        _ => {}
    }
    // The gate, run under the held locks: full access check
    // (row-intent binding + live exact authorization + live bytes),
    // the row's presenter bound to the LOCKED presenter (the caller
    // supplies the id, but only the row binds it), and — for jobs —
    // the exact job/result/render-manifest records reloaded under the
    // locks with digest + identity validated against the live bytes.
    let gate = |root: &Path| -> Result<AcceptanceContext, String> {
        let (allowed, reason) = check_access_locked(root, kind, row_id);
        if !allowed {
            return Err(format!(
                "managed-output access denied for ({kind}, {row_id}): {reason}"
            ));
        }
        let doc = read_registry(root)?;
        let version = doc
            .get("version")
            .and_then(|v| v.as_u64())
            .unwrap_or(REGISTRY_SCHEMA_VERSION);
        let row = find_row(&doc, kind, row_id)
            .ok_or_else(|| format!("no registry row for ({kind}, {row_id})"))?;
        if row.get("presenter_id").and_then(|v| v.as_str()) != Some(presenter_id) {
            return Err(format!(
                "registry row for ({kind}, {row_id}) belongs to presenter {:?}, not {presenter_id:?} — refusing acceptance",
                row.get("presenter_id").and_then(|v| v.as_str()).unwrap_or("")
            ));
        }
        let mut job_manifest = serde_json::Value::Null;
        let mut result = serde_json::Value::Null;
        let mut render_manifest = serde_json::Value::Null;
        let mut output_sha256 = String::new();
        let mut job_dir = PathBuf::new();
        if kind == "job" {
            job_dir = root.join("jobs").join(row_id);
            // job.json: canonical identity + presenter binding, read
            // under the locks (never the caller's copy).
            let job_bytes = fs::read(job_dir.join("job.json"))
                .map_err(|e| format!("job {row_id} has no job.json: {e}"))?;
            job_manifest = serde_json::from_slice(&job_bytes)
                .map_err(|e| format!("job {row_id} job.json is corrupt: {e}"))?;
            if job_manifest.get("job_id").and_then(|v| v.as_str()) != Some(row_id) {
                return Err(format!(
                    "job.json job_id {:?} != {row_id:?} — stale manifest, refusing acceptance",
                    job_manifest
                        .get("job_id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                ));
            }
            if job_manifest.get("presenter_id").and_then(|v| v.as_str()) != Some(presenter_id) {
                return Err(format!(
                    "job.json presenter {:?} != {presenter_id:?} — stale manifest, refusing acceptance",
                    job_manifest.get("presenter_id").and_then(|v| v.as_str()).unwrap_or("")
                ));
            }
            // result.json + render manifest + live hash, all under
            // the locks. The manifest's identity is its job_id +
            // output_hash (job_id is unique per job; the presenter
            // is bound through job.json + the row).
            let result_bytes = fs::read(job_dir.join("result.json"))
                .map_err(|e| format!("job {row_id} has no result.json: {e}"))?;
            let parsed_result: crate::narration::NarrationResult =
                serde_json::from_slice(&result_bytes)
                    .map_err(|e| format!("job {row_id} result.json is corrupt: {e}"))?;
            let (live, manifest) =
                crate::narration::verify_acceptance_output(&job_dir, &parsed_result)?;
            if manifest.job_id != row_id {
                return Err(format!(
                    "render manifest job_id {:?} != {row_id:?} — stale manifest, refusing acceptance",
                    manifest.job_id
                ));
            }
            let hash = row_content_hash(&row, version);
            if hash.as_deref() != Some(live.as_str()) {
                return Err(format!(
                    "live output hash {live} does not match the registry row {hash:?} for ({kind}, {row_id})"
                ));
            }
            result = serde_json::to_value(&parsed_result)
                .map_err(|e| format!("cannot encode result.json: {e}"))?;
            render_manifest = serde_json::to_value(&manifest)
                .map_err(|e| format!("cannot encode render manifest: {e}"))?;
            output_sha256 = live;
        } else {
            // PPTX has no job records: the row hash is the binding
            // (check_access already verified the live bytes).
            output_sha256 = row_content_hash(&row, version).ok_or_else(|| {
                format!("registry row for ({kind}, {row_id}) has no content hash")
            })?;
        }
        Ok(AcceptanceContext {
            row: row.clone(),
            job_manifest,
            result,
            render_manifest,
            output_sha256,
            job_dir,
        })
    };
    let ctx = gate(root)?;
    let identity = AcceptanceIdentity::of(&ctx, kind, row_id);
    // Was this acceptance already committed with a payload that
    // still agrees? The exact-retry path below restores the
    // recorded receipt instead of the callback's rewrite — but the
    // callback still runs, so a changed decision is caught and
    // refused rather than silently returning the old receipt for a
    // new decision.
    let pre_committed = accepted_decision_locked(root, kind, row_id).is_some();
    // Snapshot the pre-callback receipt + manifest: any failure
    // after the callback restores them, so a failed acceptance
    // never leaves a new receipt visible.
    let snapshot = AcceptanceSnapshot::capture(&ctx.job_dir);
    let receipt = match accept(&ctx) {
        Ok(r) => r,
        Err(e) => {
            snapshot.restore(&ctx.job_dir);
            return Err(e);
        }
    };
    // The receipt must bind the verified publication (job, output
    // hash, transaction) — a stale-manifest receipt is refused
    // even though the gate passed.
    if let Err(why) = receipt_binds_identity(&receipt, &identity) {
        snapshot.restore(&ctx.job_dir);
        return Err(why);
    }
    let digest = acceptance_decision_digest(&receipt);
    // Re-verify the gate after the callback BEFORE auditing, and
    // compare the returned context's identity with the original —
    // not merely "allowed": a revocation that landed during the
    // writes, or a row/manifest replaced by a concurrent writer,
    // is caught before anything is recorded as accepted, even when
    // the new state would pass the gate on its own.
    let ctx_after = match gate(root) {
        Ok(c) => c,
        Err(e) => {
            snapshot.restore(&ctx.job_dir);
            return Err(e);
        }
    };
    if acceptance_context_identity(&ctx_after) != acceptance_context_identity(&ctx) {
        snapshot.restore(&ctx.job_dir);
        return Err(format!(
            "publication changed during acceptance of ({kind}, {row_id}) — refusing acceptance"
        ));
    }
    // The audit is the acceptance COMMIT: appended under the same
    // locks, keyed on the full identity + decision digest. An exact
    // retry (same identity, same digest) audits nothing new; a
    // changed decision is REFUSED — never overwritten, never
    // silently suppressed. A failed append fails the command and
    // restores the snapshot: no success on partial. A receipt
    // without this audit event is not an acceptance
    // (`accepted_decision` denies it), so a crash between the
    // callback and the audit leaves only a partial that the next
    // attempt heals (same decision) or replaces (nothing was ever
    // committed).
    let (events, _) = read_audit_events(root);
    if let Some(existing) = find_accepted_event(&events, &identity) {
        let matches = match existing.get("receipt_digest").and_then(|v| v.as_str()) {
            Some(recorded) => recorded == digest,
            None => legacy_event_matches_receipt(existing, &receipt),
        };
        if matches {
            // Exact retry: the recorded receipt stands. When the
            // payload already agreed, restore the pre-callback
            // files so a retry never rewrites the recorded receipt
            // (timestamps included) and return the recorded
            // receipt; when the payload was missing or corrupt,
            // the callback's rewrite is the heal — keep it.
            if pre_committed {
                snapshot.restore(&ctx.job_dir);
                if let Some(stored) = read_acceptance_receipt_file(&ctx.job_dir) {
                    return Ok(stored);
                }
            }
            return Ok(receipt);
        }
        snapshot.restore(&ctx.job_dir);
        return Err(format!(
            "acceptance already recorded for ({kind}, {row_id}) with a different decision — refusing changed decision"
        ));
    }
    let event = serde_json::json!({
        "event": "output_accepted",
        "kind": kind,
        "job_id": row_id,
        "transaction_id": identity.transaction_id,
        "output_sha256": identity.output_sha256,
        "receipt_digest": digest,
        "verdict": receipt.get("verdict").and_then(|v| v.as_str()).unwrap_or(""),
        "presenter_by": receipt.get("presenter_by").and_then(|v| v.as_str()).unwrap_or(""),
        "reviewer_by": receipt.get("reviewer_by").and_then(|v| v.as_str()).unwrap_or(""),
    });
    if let Err(e) = append_audit_locked(root, &event) {
        snapshot.restore(&ctx.job_dir);
        return Err(format!("acceptance audit append failed: {e}"));
    }
    Ok(receipt)
}

/// The typed durable-intent state for one identity.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DurableIntentState {
    /// A non-terminal intent exists for the identity.
    Present,
    /// No intent exists for the identity, or only terminal
    /// (ABORTED/REVOKED) ones — AND the intent list read cleanly.
    Absent,
    /// The registry lock could not be acquired, or a malformed intent
    /// file exists (an unattributable record may belong to this
    /// identity). Unknown must never authorize ordinary cleanup: the
    /// caller preserves state on unknown.
    Unknown,
}

/// 'Present' | 'Absent' | 'Unknown' for (kind, row_id). See
/// [`DurableIntentState`].
pub fn durable_intent_state(root: &Path, kind: &str, row_id: &str) -> DurableIntentState {
    durable_intent_state_with_timeout(root, kind, row_id, REGISTRY_LOCK_TIMEOUT)
}

pub fn durable_intent_state_with_timeout(
    root: &Path,
    kind: &str,
    row_id: &str,
    timeout: Duration,
) -> DurableIntentState {
    let Ok(_lock) = acquire_registry_lock_with_timeout(root, timeout) else {
        return DurableIntentState::Unknown;
    };
    let (intents, malformed) = list_intents(root);
    if !malformed.is_empty() {
        return DurableIntentState::Unknown;
    }
    if intents.iter().any(|intent| {
        intent.get("kind").and_then(|v| v.as_str()) == Some(kind)
            && intent.get("id").and_then(|v| v.as_str()) == Some(row_id)
            && intent
                .get("state")
                .and_then(|v| v.as_str())
                .is_some_and(|s| s != "ABORTED" && s != "REVOKED")
    }) {
        DurableIntentState::Present
    } else {
        DurableIntentState::Absent
    }
}

/// True when an intent exists for (kind, row_id) in any state other
/// than ABORTED/REVOKED — i.e. the publication reached a durable
/// state (PREPARED, FILES_PUBLISHED, REGISTERED, AUDITED, UNCERTAIN,
/// or COMMITTED) that only recovery may resolve. A caller that hits
/// an error after publication must preserve the state and return
/// without ordinary failure cleanup when this is True. Fail-closed:
/// an UNKNOWN state (registry lock unavailable, or a malformed
/// intent file that may belong to this identity) also returns True —
/// an unproven absence never authorizes cleanup. Only a proven
/// 'Absent' returns False.
pub fn has_durable_intent(root: &Path, kind: &str, row_id: &str) -> bool {
    durable_intent_state(root, kind, row_id) != DurableIntentState::Absent
}

pub fn has_durable_intent_with_timeout(
    root: &Path,
    kind: &str,
    row_id: &str,
    timeout: Duration,
) -> bool {
    durable_intent_state_with_timeout(root, kind, row_id, timeout) != DurableIntentState::Absent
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
        // Ownership FIRST (FR2/P1.2): a conflicting committed take's
        // bytes are never this revocation's to delete. Quarantine
        // the intent and leave the bytes alone.
        if let Some(conflict) = conflicting_committed_output(root, &intent) {
            let state = intent.get("state").and_then(|v| v.as_str()).unwrap_or("");
            if state != "UNCERTAIN" {
                transition_intent(
                    root,
                    &tx,
                    "UNCERTAIN",
                    &format!(
                        "conflicts with committed ({}, {}) transaction {} at {} — HOLD, bytes preserved",
                        conflict.get("kind").and_then(|v| v.as_str()).unwrap_or(""),
                        conflict.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                        conflict.get("transaction_id").and_then(|v| v.as_str()).unwrap_or(""),
                        conflict.get("path").and_then(|v| v.as_str()).unwrap_or(""),
                    ),
                )?;
            }
            uncertain.push(tx);
            continue;
        }
        // Certify the revocation ONLY when every owned path is
        // verified gone; any uncertain path quarantines the intent
        // instead of recording a REVOKED that leaves files behind.
        let outcome = delete_owned_derivatives(root, &intent);
        if !outcome.uncertain.is_empty() {
            // Already UNCERTAIN stays UNCERTAIN (UNCERTAIN -> UNCERTAIN
            // is not a transition); only move it when it is not.
            if intent.get("state").and_then(|v| v.as_str()) != Some("UNCERTAIN") {
                transition_intent(
                    root,
                    &tx,
                    "UNCERTAIN",
                    "revocation cleanup uncertain — HOLD",
                )?;
            }
            uncertain.push(tx);
            continue;
        }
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
/// unchanged (idempotent). The fence is written UNDER the registry
/// lock — the same lock publications hold through intent creation —
/// so a fence can never land between a publication's fence check and
/// its intent creation, and a fence request waits for an in-flight
/// publication instead of slipping underneath it. The caller must
/// NOT already hold the registry lock.
pub fn fence_project(
    root: &Path,
    project_id: &str,
    reason: &str,
) -> Result<serde_json::Value, String> {
    if !project_id_valid(project_id) {
        return Err(format!("invalid project id: {project_id:?}"));
    }
    let _lock = acquire_registry_lock(root)?;
    fence_project_locked(root, project_id, reason)
}

/// The locked core of fence_project: the caller MUST hold the
/// registry lock.
fn fence_project_locked(
    root: &Path,
    project_id: &str,
    reason: &str,
) -> Result<serde_json::Value, String> {
    let fence_dir = root.join(FENCES_DIRNAME);
    fs::create_dir_all(&fence_dir).map_err(|e| format!("cannot create fences dir: {e}"))?;
    let path = fence_path(root, project_id);
    // Fail-closed (FR2/P1.4): a non-regular object at the fence path
    // (directory, symlink, FIFO) is a HOLD, never a bare I/O error
    // and never silently overwritten.
    if std::fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink() || !m.is_file())
    {
        return Err(format!(
            "fence record for {project_id:?} is malformed (not a regular file) (HOLD)"
        ));
    }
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
    // Fail-closed: ANY filesystem object at the fence path (regular
    // file, symlink, directory) counts as fenced.
    std::fs::symlink_metadata(fence_path(root, project_id)).is_ok()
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
    reconcile_project_locked(root, project_id, &mut verified, &mut unresolved, &mut problems)?;
    Ok((verified, unresolved, problems))
}

/// The locked core of reconcile_project: the caller MUST hold the
/// registry lock. Fills in `verified`, `unresolved` and `problems`
/// for the project.
fn reconcile_project_locked(
    root: &Path,
    project_id: &str,
    verified: &mut Vec<String>,
    unresolved: &mut Vec<String>,
    problems: &mut Vec<String>,
) -> Result<(), String> {
    let doc = match read_registry(root) {
        Ok(d) => d,
        Err(e) => {
            problems.push(format!("registry HOLD: {e}"));
            return Ok(());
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
    Ok(())
}

/// Remove a project's fence. Allowed only after reconciliation shows
/// no in-flight intent AND no problems for the project; otherwise
/// HOLD (the fence stays and the caller must resolve the in-flight
/// work or the problems first). The reconciliation and the fence
/// removal run under ONE registry lock, so no publication can land
/// between the check and the removal.
pub fn unfence_project(root: &Path, project_id: &str) -> Result<(), String> {
    if !project_id_valid(project_id) {
        return Err(format!("invalid project id: {project_id:?}"));
    }
    let path = fence_path(root, project_id);
    if !path.is_file() {
        return Ok(());
    }
    let _lock = acquire_registry_lock(root)?;
    let mut verified = Vec::new();
    let mut unresolved = Vec::new();
    let mut problems = Vec::new();
    reconcile_project_locked(root, project_id, &mut verified, &mut unresolved, &mut problems)?;
    let _ = verified;
    if !unresolved.is_empty() {
        return Err(format!(
            "project {project_id:?} has in-flight intents {unresolved:?} — resolve them before unfencing"
        ));
    }
    if !problems.is_empty() {
        return Err(format!(
            "project {project_id:?} has unresolved problems {problems:?} — resolve them before unfencing"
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
        // The result binds the render (hash + bytes) so recovery can
        // prove the publication completed from the result alone.
        write_json(
            &job_dir.join("result.json"),
            &serde_json::json!({"status": "done", "job_id": job_id,
                                "render": {"output_sha256": sha,
                                           "output_bytes": len}}),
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

    // --- FR1: deletion certification, access binding, fences, recovery ---

    /// Drive a PPTX publication manually to a persisted state, then
    /// "crash". Mirrors drive_job_to_state for the pptx kind.
    fn drive_pptx_to_state(
        root: &Path,
        project: &str,
        take: &str,
        step: &str,
        auth: &serde_json::Value,
        target: &str,
    ) -> serde_json::Value {
        let data = b"fake wav";
        let (sha, len) = (sha256_hex(data), data.len() as u64);
        // The Rust store resolves the PPTX tree under the root itself
        // unless the root is named "narration" (app_data_root): the
        // wav belongs at <root>/PptxVideos/<project>/takes/<take>.wav.
        let wav = root
            .join("PptxVideos")
            .join(project)
            .join("takes")
            .join(format!("{take}.wav"));
        fs::create_dir_all(wav.parent().unwrap()).unwrap();
        let _lock = acquire_registry_lock(root).unwrap();
        let intent = create_intent(
            root,
            "pptx",
            take,
            "tyler-welch",
            Some(project),
            Some(step),
            &format!("PptxVideos/{project}/takes/{take}.wav"),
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
        fs::write(&wav, data).unwrap();
        transition_intent(root, &tx, "FILES_PUBLISHED", "").unwrap();
        if target == "FILES_PUBLISHED" {
            return load_intent(root, &tx).unwrap();
        }
        let mut doc = read_registry(root).unwrap();
        let row = serde_json::json!({
            "kind": "pptx", "id": take, "presenter_id": "tyler-welch",
            "project_id": project, "step_id": step,
            "destination": format!("PptxVideos/{project}/takes/{take}.wav"),
            "content_sha256": sha, "content_bytes": len,
            "status": "active", "transaction_id": tx,
            "publication_state": "committed", "authorization": auth,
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
                "event": "pptx_output_published", "project_id": project,
                "step_id": step, "presenter_id": "tyler-welch",
                "transaction_id": tx,
                "destination": format!("PptxVideos/{project}/takes/{take}.wav"),
                "content_sha256": sha,
            }),
        )
        .unwrap();
        transition_intent(root, &tx, "AUDITED", "").unwrap();
        load_intent(root, &tx).unwrap()
    }

    /// Replace a presenter's consent with a NEW active receipt (new
    /// artifact bytes/hash, same scope). The old authorization snapshot
    /// must no longer verify.
    fn regrant_consent(root: &Path, presenter: &str) {
        let pdir = root.join("presenters").join(presenter);
        fs::write(
            pdir.join("consent-artifact.txt"),
            format!("re-granted consent statement for {presenter}"),
        )
        .unwrap();
        let ahash = sha256_file_hex(&pdir.join("consent-artifact.txt")).unwrap();
        let consent_path = pdir.join("consent.json");
        let mut consent: serde_json::Value =
            serde_json::from_slice(&fs::read(&consent_path).unwrap()).unwrap();
        consent["artifact_sha256"] = serde_json::Value::String(ahash);
        consent["granted_at"] = serde_json::Value::String("2026-12-01T11:00:00Z".to_string());
        write_json(&consent_path, &consent);
    }

    /// Rewrite an intent record's derivatives list in place (test
    /// setup for deletion-certification cases).
    fn set_intent_derivatives(root: &Path, tx: &str, derivatives: serde_json::Value) {
        let path = intent_path(root, tx);
        let mut intent: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        intent["derivatives"] = derivatives;
        write_json(&path, &intent);
    }

    /// Mutate one registry row in place.
    fn mutate_row<F: FnOnce(&mut serde_json::Value)>(root: &Path, kind: &str, row_id: &str, f: F) {
        let _lock = acquire_registry_lock(root).unwrap();
        let mut doc = read_registry(root).unwrap();
        let version = doc["version"].as_u64().unwrap_or(REGISTRY_SCHEMA_VERSION);
        let idx = doc["outputs"]
            .as_array()
            .unwrap()
            .iter()
            .position(|r| {
                let (k, i) = row_identity(r, version);
                k.as_deref() == Some(kind) && i.as_deref() == Some(row_id)
            })
            .expect("row not found");
        f(&mut doc["outputs"][idx]);
        write_registry(root, &doc).unwrap();
    }

    #[test]
    fn fr1_invalid_derivative_path_is_uncertain_not_silent() {
        // An invalid owned path must quarantine the intent, not be
        // silently skipped while recovery certifies the abort.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = drive_job_to_state(&root, "job-a", &auth, "PREPARED");
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        set_intent_derivatives(
            &root,
            &tx,
            serde_json::json!([
                {"path": "jobs/job-a/output.mp4", "kind": "file"},
                {"path": "../escape.mp4", "kind": "file"},
            ]),
        );
        let report = recover_unresolved_intents(&root).unwrap();
        assert!(report.uncertain.contains(&tx), "{report:?}");
        assert_eq!(load_intent(&root, &tx).unwrap()["state"], "UNCERTAIN");
    }

    #[test]
    fn fr1_partial_deletion_quarantines_and_retries() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = drive_job_to_state(&root, "job-a", &auth, "PREPARED");
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        let job_dir = root.join("jobs").join("job-a");
        fs::create_dir(job_dir.join("captions.vtt")).unwrap();
        set_intent_derivatives(
            &root,
            &tx,
            serde_json::json!([
                {"path": "jobs/job-a/output.mp4", "kind": "file"},
                {"path": "jobs/job-a/captions.vtt", "kind": "file"},
            ]),
        );
        let report = recover_unresolved_intents(&root).unwrap();
        assert!(report.uncertain.contains(&tx), "{report:?}");
        assert_eq!(load_intent(&root, &tx).unwrap()["state"], "UNCERTAIN");
        // A restart after the obstruction clears retries and aborts.
        fs::remove_dir(job_dir.join("captions.vtt")).unwrap();
        let report2 = recover_unresolved_intents(&root).unwrap();
        assert!(report2.aborted.contains(&tx), "{report2:?}");
        assert_eq!(load_intent(&root, &tx).unwrap()["state"], "ABORTED");
    }

    #[test]
    fn fr1_revoke_with_uncertain_deletion_reports_uncertain() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = drive_job_to_state(&root, "job-a", &auth, "REGISTERED");
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        set_intent_derivatives(
            &root,
            &tx,
            serde_json::json!([
                {"path": "jobs/job-a/output.mp4", "kind": "file"},
                {"path": "../escape.mp4", "kind": "file"},
            ]),
        );
        let (revoked, uncertain) = revoke_presenter_intents(
            &root,
            "tyler-welch",
            "2026-12-01T10:00:00Z",
            "test revocation",
        )
        .unwrap();
        assert!(uncertain.contains(&tx), "revoked={revoked:?} uncertain={uncertain:?}");
        assert!(!revoked.contains(&tx));
        assert_eq!(load_intent(&root, &tx).unwrap()["state"], "UNCERTAIN");
    }

    #[test]
    fn fr1_regranted_consent_with_new_artifact_denies() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        drive_to_committed(&root, "job-a", &auth);
        assert!(check_access(&root, "job", "job-a").0);
        regrant_consent(&root, "tyler-welch");
        let (allowed, reason) = check_access(&root, "job", "job-a");
        assert!(!allowed, "re-granted consent must deny access");
        assert!(reason.contains("authorization"), "{reason}");
    }

    #[test]
    fn fr1_regranted_consent_with_new_scope_denies() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        drive_to_committed(&root, "job-a", &auth);
        let pdir = root.join("presenters").join("tyler-welch");
        let consent_path = pdir.join("consent.json");
        let mut consent: serde_json::Value =
            serde_json::from_slice(&fs::read(&consent_path).unwrap()).unwrap();
        consent["scope"] = serde_json::json!(["voice", "face"]);
        write_json(&consent_path, &consent);
        let (allowed, reason) = check_access(&root, "job", "job-a");
        assert!(!allowed);
        assert!(reason.contains("authorization"), "{reason}");
    }

    #[test]
    fn fr1_row_pointing_at_other_intent_with_same_bytes_denies() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let tx_a = drive_to_committed(&root, "job-a", &auth);
        let tx_b = drive_to_committed(&root, "job-b", &auth);
        assert_ne!(tx_a, tx_b);
        mutate_row(&root, "job", "job-a", |r| {
            r["transaction_id"] = serde_json::Value::String(tx_b.clone());
        });
        let (allowed, reason) = check_access(&root, "job", "job-a");
        assert!(!allowed);
        assert!(
            reason.contains("job-b") || reason.contains("intent"),
            "{reason}"
        );
    }

    #[test]
    fn fr1_intent_field_mismatch_denies() {
        for (field, value) in [
            ("presenter_id", serde_json::json!("josh-morgan")),
            ("destination", serde_json::json!("jobs/job-a/other.mp4")),
            ("content_bytes", serde_json::json!(999999)),
            ("authorization", serde_json::json!({"forged": true})),
        ] {
            let root = temp_dir();
            let auth = make_presenter(&root, "tyler-welch");
            drive_to_committed(&root, "job-a", &auth);
            mutate_row(&root, "job", "job-a", |r| {
                r[field] = value.clone();
            });
            let (allowed, reason) = check_access(&root, "job", "job-a");
            assert!(!allowed, "row {field} tamper must deny: {reason}");
        }
    }

    #[test]
    fn fr1_crash_prepared_with_complete_finals_finishes() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = drive_job_to_state(&root, "job-a", &auth, "PREPARED");
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        let job_dir = root.join("jobs").join("job-a");
        let (sha, len) = (sha256_hex(b"fake mp4 bytes"), b"fake mp4 bytes".len() as u64);
        fs::write(job_dir.join("output.mp4"), b"fake mp4 bytes").unwrap();
        write_json(
            &job_dir.join("result.json"),
            &serde_json::json!({"status": "done", "job_id": "job-a",
                                "render": {"output_sha256": sha, "output_bytes": len}}),
        );
        let report = recover_unresolved_intents(&root).unwrap();
        assert!(report.committed.contains(&tx), "{report:?}");
        assert_eq!(load_intent(&root, &tx).unwrap()["state"], "COMMITTED");
        assert!(job_dir.join(".done").is_file());
    }

    #[test]
    fn fr1_recovery_does_not_commit_fenced_project() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = drive_pptx_to_state(&root, "proj-a", "take-1", "step-1", &auth, "FILES_PUBLISHED");
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        fence_project(&root, "proj-a", "deletion in progress").unwrap();
        let report = recover_unresolved_intents(&root).unwrap();
        assert!(report.uncertain.contains(&tx), "{report:?}");
        assert_eq!(load_intent(&root, &tx).unwrap()["state"], "UNCERTAIN");
        assert!(!check_access(&root, "pptx", "take-1").0);
    }

    #[test]
    fn fr1_malformed_fence_holds_recovery() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = drive_pptx_to_state(&root, "proj-a", "take-1", "step-1", &auth, "FILES_PUBLISHED");
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        let fence_dir = root.join("project-fences");
        fs::create_dir_all(&fence_dir).unwrap();
        write_json(
            &fence_dir.join("proj-a.json"),
            &serde_json::json!({"version": 1, "project_id": "proj-B",
                                "fenced_at": "2026-12-01T00:00:00Z", "reason": "x"}),
        );
        let report = recover_unresolved_intents(&root).unwrap();
        assert!(report.uncertain.contains(&tx), "{report:?}");
        assert_eq!(load_intent(&root, &tx).unwrap()["state"], "UNCERTAIN");
    }

    #[test]
    fn fr1_recovery_conflicting_row_quarantines() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let committed_tx = drive_to_committed(&root, "job-a", &auth);
        let intent2 = drive_job_to_state(&root, "job-a", &auth, "FILES_PUBLISHED");
        let tx2 = intent2["transaction_id"].as_str().unwrap().to_string();
        assert_ne!(tx2, committed_tx);
        let report = recover_unresolved_intents(&root).unwrap();
        assert!(report.uncertain.contains(&tx2), "{report:?}");
        assert_eq!(load_intent(&root, &tx2).unwrap()["state"], "UNCERTAIN");
        let doc = read_registry(&root).unwrap();
        assert_eq!(
            find_row(&doc, "job", "job-a").unwrap()["transaction_id"],
            committed_tx
        );
    }

    #[test]
    fn fr1_recovery_same_transaction_row_mismatch_quarantines() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = drive_job_to_state(&root, "job-a", &auth, "REGISTERED");
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        mutate_row(&root, "job", "job-a", |r| {
            r["destination"] = serde_json::Value::String("jobs/job-a/other.mp4".to_string());
        });
        let report = recover_unresolved_intents(&root).unwrap();
        assert!(report.uncertain.contains(&tx), "{report:?}");
        assert_eq!(load_intent(&root, &tx).unwrap()["state"], "UNCERTAIN");
        let doc = read_registry(&root).unwrap();
        assert_eq!(
            find_row(&doc, "job", "job-a").unwrap()["destination"],
            "jobs/job-a/other.mp4"
        );
    }

    #[test]
    fn fr1_fence_waits_for_in_flight_publication() {
        let root = temp_dir();
        let _auth = make_presenter(&root, "tyler-welch");
        // Hold the registry lock on this thread; the fence must wait
        // for it, not land underneath an in-flight publication.
        let (tx_done, rx_done) = std::sync::mpsc::channel::<Result<serde_json::Value, String>>();
        let root2 = root.clone();
        let _held = acquire_registry_lock(&root).unwrap();
        let handle = std::thread::spawn(move || {
            let res = fence_project(&root2, "proj-a", "deletion");
            let _ = tx_done.send(res);
        });
        // The fence thread must still be waiting 300 ms in.
        assert!(
            rx_done.recv_timeout(std::time::Duration::from_millis(300)).is_err(),
            "fence must wait for the in-flight publication's lock"
        );
        drop(_held);
        let record = rx_done
            .recv_timeout(std::time::Duration::from_secs(35))
            .expect("fence never completed")
            .expect("fence failed");
        assert_eq!(record["project_id"], "proj-a");
        assert!(is_project_fenced(&root, "proj-a"));
        handle.join().unwrap();
    }

    #[test]
    fn fr1_unfence_refuses_when_problems_exist() {
        let root = temp_dir();
        let _auth = make_presenter(&root, "tyler-welch");
        fence_project(&root, "proj-a", "deletion in progress").unwrap();
        let intents_dir = root.join("publication-intents");
        fs::create_dir_all(&intents_dir).unwrap();
        fs::write(intents_dir.join("deadbeef.json"), b"{not json").unwrap();
        assert!(unfence_project(&root, "proj-a").is_err());
        assert!(is_project_fenced(&root, "proj-a"));
    }

    #[test]
    fn fr1_delete_owned_derivatives_reports_per_path_outcome() {
        // Direct API test for the deletion outcome: present files are
        // deleted and reported, absent paths are reported absent, and
        // an invalid path / a directory declared as a file are
        // reported uncertain — never silently skipped.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = drive_job_to_state(&root, "job-a", &auth, "PREPARED");
        let job_dir = root.join("jobs").join("job-a");
        fs::write(job_dir.join("output.mp4"), b"fake mp4 bytes").unwrap();
        fs::create_dir(job_dir.join("captions.vtt")).unwrap();
        set_intent_derivatives(
            &root,
            intent["transaction_id"].as_str().unwrap(),
            serde_json::json!([
                {"path": "jobs/job-a/output.mp4", "kind": "file"},
                {"path": "jobs/job-a/captions.vtt", "kind": "file"},
                {"path": "jobs/job-a/missing.vtt", "kind": "file"},
                {"path": "../escape.mp4", "kind": "file"},
            ]),
        );
        let intent = load_intent(&root, intent["transaction_id"].as_str().unwrap()).unwrap();
        let outcome = delete_owned_derivatives(&root, &intent);
        assert_eq!(outcome.deleted, vec!["jobs/job-a/output.mp4".to_string()]);
        assert_eq!(outcome.absent, vec!["jobs/job-a/missing.vtt".to_string()]);
        assert_eq!(outcome.uncertain.len(), 2);
        assert!(outcome.uncertain.iter().any(|(p, _)| p == "jobs/job-a/captions.vtt"));
        assert!(outcome.uncertain.iter().any(|(p, _)| p == "../escape.mp4"));
        assert!(!job_dir.join("output.mp4").exists());
        // The directory-as-file was never touched.
        assert!(job_dir.join("captions.vtt").is_dir());
    }

    // --- FR2: P1.1 recovery lock order ---------------------------------------

    /// Parameterized drive_job_to_state: same manual walk, but the
    /// presenter is a parameter so two-presenter barriers can be built.
    fn drive_job_to_state_as(
        root: &Path,
        job_id: &str,
        presenter: &str,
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
            presenter,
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
            &serde_json::json!({"status": "done", "job_id": job_id,
                                "render": {"output_sha256": sha,
                                           "output_bytes": len}}),
        );
        transition_intent(root, &tx, "FILES_PUBLISHED", "").unwrap();
        if target == "FILES_PUBLISHED" {
            return load_intent(root, &tx).unwrap();
        }
        let mut doc = read_registry(root).unwrap();
        let row = serde_json::json!({
            "kind": "job", "id": job_id, "presenter_id": presenter,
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
                "presenter_id": presenter, "output_sha256": sha,
                "transaction_id": tx,
                "destination": format!("jobs/{job_id}/output.mp4"),
                "content_sha256": sha,
            }),
        )
        .unwrap();
        transition_intent(root, &tx, "AUDITED", "").unwrap();
        load_intent(root, &tx).unwrap()
    }

    /// A fully committed job via the public API + recovery. Returns the
    /// reloaded COMMITTED intent.
    fn committed_job_as(
        root: &Path,
        job_id: &str,
        presenter: &str,
        auth: &serde_json::Value,
    ) -> serde_json::Value {
        let intent = drive_job_to_state_as(root, job_id, presenter, auth, "AUDITED");
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        let report = recover_unresolved_intents(root).unwrap();
        assert!(
            report.committed.contains(&tx),
            "job {job_id} must commit on recovery, got {report:?}"
        );
        load_intent(root, &tx).unwrap()
    }

    #[test]
    fn fr2_global_recovery_uses_each_presenters_own_lock() {
        // A committed job (tyler) + an unresolved PREPARED job (gabby).
        // Global recovery resolves gabby's intent and leaves tyler's
        // committed take — bytes, row, and intent — untouched.
        let root = temp_dir();
        let auth_a = make_presenter(&root, "tyler-welch");
        let auth_b = make_presenter(&root, "gabby-smith");
        let intent_a = committed_job_as(&root, "job-a", "tyler-welch", &auth_a);
        let intent_b = drive_job_to_state_as(&root, "job-b", "gabby-smith", &auth_b, "PREPARED");
        let tx_b = intent_b["transaction_id"].as_str().unwrap().to_string();
        let report = recover_unresolved_intents(&root).unwrap();
        assert!(report.aborted.contains(&tx_b), "gabby's PREPARED intent must abort, got {report:?}");
        assert!(report.committed.is_empty(), "nothing else may commit, got {report:?}");
        assert!(report.uncertain.is_empty(), "nothing may quarantine, got {report:?}");
        assert!(root.join("jobs").join("job-a").join("output.mp4").is_file());
        let doc = read_registry(&root).unwrap();
        let row = find_row(&doc, "job", "job-a").unwrap();
        assert_eq!(row["status"], "active");
        assert_eq!(row["transaction_id"], intent_a["transaction_id"]);
        assert!(check_access(&root, "job", "job-a").0);
    }

    #[test]
    fn fr2_recovery_presenter_lock_timeout_reports_that_identity_uncertain() {
        // Hold tyler's presenter lock for the whole recovery; a short
        // presenter timeout must report tyler's identity uncertain
        // WITHOUT blocking gabby's recovery.
        let root = temp_dir();
        let auth_a = make_presenter(&root, "tyler-welch");
        let auth_b = make_presenter(&root, "gabby-smith");
        let intent_a = drive_job_to_state_as(&root, "job-a", "tyler-welch", &auth_a, "PREPARED");
        let intent_b = drive_job_to_state_as(&root, "job-b", "gabby-smith", &auth_b, "PREPARED");
        let tx_a = intent_a["transaction_id"].as_str().unwrap().to_string();
        let tx_b = intent_b["transaction_id"].as_str().unwrap().to_string();
        let root2 = root.clone();
        let handle = std::thread::spawn(move || {
            let _plock =
                crate::narration::acquire_presenter_lock(&root2, "tyler-welch").unwrap();
            std::thread::sleep(std::time::Duration::from_secs(2));
        });
        std::thread::sleep(std::time::Duration::from_millis(100));
        let report = recover_unresolved_intents_with_timeout(
            &root,
            std::time::Duration::from_millis(200),
        )
        .unwrap();
        handle.join().unwrap();
        assert!(report.uncertain.contains(&tx_a), "tyler's intent must be uncertain on lock timeout, got {report:?}");
        assert!(report.aborted.contains(&tx_b), "gabby's intent must still abort, got {report:?}");
        // Tyler's intent is untouched: still PREPARED, still recoverable.
        let reloaded = load_intent(&root, &tx_a).unwrap();
        assert_eq!(reloaded["state"], "PREPARED");
    }

    #[test]
    fn fr2_recovery_does_not_deadlock_against_concurrent_publication() {
        // The inversion shape: a publisher holds tyler's presenter
        // lock and then wants the registry lock, while recovery wants
        // the presenter lock. Recovery must NEVER hold the registry
        // lock while waiting for a presenter lock, so both complete.
        let root = temp_dir();
        let auth_a = make_presenter(&root, "tyler-welch");
        let auth_b = make_presenter(&root, "gabby-smith");
        let intent_a = drive_job_to_state_as(&root, "job-a", "tyler-welch", &auth_a, "PREPARED");
        let intent_b = drive_job_to_state_as(&root, "job-b", "gabby-smith", &auth_b, "PREPARED");
        let tx_a = intent_a["transaction_id"].as_str().unwrap().to_string();
        let tx_b = intent_b["transaction_id"].as_str().unwrap().to_string();
        let root_p = root.clone();
        let handle = std::thread::spawn(move || {
            let _plock =
                crate::narration::acquire_presenter_lock(&root_p, "tyler-welch").unwrap();
            std::thread::sleep(std::time::Duration::from_millis(300));
            let _rlock = acquire_registry_lock(&root_p).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(100));
        });
        let report = recover_unresolved_intents_with_timeout(
            &root,
            std::time::Duration::from_secs(10),
        )
        .unwrap();
        handle.join().unwrap();
        assert!(report.aborted.contains(&tx_a), "tyler's intent must abort, got {report:?}");
        assert!(report.aborted.contains(&tx_b), "gabby's intent must abort, got {report:?}");
        assert!(report.uncertain.is_empty(), "nothing may quarantine, got {report:?}");
    }

    #[test]
    fn fr2_resolve_for_identity_holds_on_foreign_presenter() {
        // Same identity, another presenter's unresolved intent: the
        // per-identity resolver must HOLD, never recover gabby's
        // intent under tyler's lock — and must recover it under
        // gabby's own lock.
        let root = temp_dir();
        let auth_a = make_presenter(&root, "tyler-welch");
        let auth_b = make_presenter(&root, "gabby-smith");
        let intent_b = drive_job_to_state_as(&root, "job-x", "gabby-smith", &auth_b, "PREPARED");
        let tx_b = intent_b["transaction_id"].as_str().unwrap().to_string();
        {
            let _plock =
                crate::narration::acquire_presenter_lock(&root, "tyler-welch").unwrap();
            let _rlock = acquire_registry_lock(&root).unwrap();
            let err = recover_unresolved_for_identity_locked(
                &root, "job", "job-x", "tyler-welch",
            )
            .unwrap_err();
            assert!(err.contains("HOLD"), "wrong-lock recovery must HOLD, got {err}");
        }
        // The intent is untouched by the refused attempt.
        assert_eq!(load_intent(&root, &tx_b).unwrap()["state"], "PREPARED");
        {
            let _plock =
                crate::narration::acquire_presenter_lock(&root, "gabby-smith").unwrap();
            let _rlock = acquire_registry_lock(&root).unwrap();
            let outcome = recover_unresolved_for_identity_locked(
                &root, "job", "job-x", "gabby-smith",
            )
            .unwrap();
            assert_eq!(outcome, "aborted");
        }
        assert_eq!(load_intent(&root, &tx_b).unwrap()["state"], "ABORTED");
        let _ = auth_a;
    }

    // --- FR2: P1.2 destructive recovery before conflict check -------------

    #[test]
    fn fr2_check_authorization_distinguishes_mismatch_from_unavailable() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let (status, _) = check_authorization(&root, "tyler-welch", &auth);
        assert_eq!(status, AuthorizationStatus::Ok);
        // Revoked consent: a definitive mismatch.
        let consent_path = root.join("presenters").join("tyler-welch").join("consent.json");
        let mut consent: serde_json::Value =
            serde_json::from_slice(&fs::read(&consent_path).unwrap()).unwrap();
        consent["status"] = serde_json::Value::String("revoked".to_string());
        fs::write(&consent_path, serde_json::to_string_pretty(&consent).unwrap()).unwrap();
        let (status, reason) = check_authorization(&root, "tyler-welch", &auth);
        assert_eq!(status, AuthorizationStatus::Mismatch, "{reason}");
        // Corrupt consent file: unavailable, never a mismatch.
        fs::write(&consent_path, b"{not json").unwrap();
        let (status, reason) = check_authorization(&root, "tyler-welch", &auth);
        assert_eq!(status, AuthorizationStatus::Unavailable, "{reason}");
        // Missing consent file: unavailable, never a mismatch.
        fs::remove_file(&consent_path).unwrap();
        let (status, reason) = check_authorization(&root, "tyler-welch", &auth);
        assert_eq!(status, AuthorizationStatus::Unavailable, "{reason}");
    }

    /// A conflicting unresolved intent for the same job id, owned by
    /// another presenter. Built with the public create_intent API.
    fn conflicting_intent(
        root: &Path,
        job_id: &str,
        presenter: &str,
        auth: &serde_json::Value,
    ) -> serde_json::Value {
        // Deliberately DIFFERENT bytes from A's take: B claims the
        // same destination for different content, so the old recovery
        // cannot "complete" B on A's evidence — it must hit the
        // conflict check (new) or the destructive rules (old).
        let data = b"conflicting fake mp4 bytes";
        let (sha, len) = (sha256_hex(data), data.len() as u64);
        let _lock = acquire_registry_lock(root).unwrap();
        create_intent(
            root,
            "job",
            job_id,
            presenter,
            None,
            None,
            &format!("jobs/{job_id}/output.mp4"),
            &sha,
            len,
            auth,
            &[],
        )
        .unwrap()
    }

    #[test]
    fn fr2_recovery_quarantines_conflicting_revoked_intent() {
        // Committed job A (tyler). Conflicting unresolved intent B
        // (gabby, same destination) whose authorization is revoked:
        // recovery must quarantine B WITHOUT touching A's bytes.
        let root = temp_dir();
        let auth_a = make_presenter(&root, "tyler-welch");
        let auth_b = make_presenter(&root, "gabby-smith");
        let intent_a = committed_job_as(&root, "job-a", "tyler-welch", &auth_a);
        let intent_b = conflicting_intent(&root, "job-a", "gabby-smith", &auth_b);
        let tx_b = intent_b["transaction_id"].as_str().unwrap().to_string();
        // Revoke gabby's consent after B was created.
        let consent_path = root.join("presenters").join("gabby-smith").join("consent.json");
        let mut consent: serde_json::Value =
            serde_json::from_slice(&fs::read(&consent_path).unwrap()).unwrap();
        consent["status"] = serde_json::Value::String("revoked".to_string());
        fs::write(&consent_path, serde_json::to_string_pretty(&consent).unwrap()).unwrap();
        let report = recover_unresolved_intents(&root).unwrap();
        assert!(report.uncertain.contains(&tx_b), "conflicting revoked B must quarantine, got {report:?}");
        assert!(report.revoked.is_empty(), "nothing may revoke over a conflict, got {report:?}");
        assert_eq!(load_intent(&root, &tx_b).unwrap()["state"], "UNCERTAIN");
        // A's committed bytes, row, and access survive untouched.
        assert!(root.join("jobs").join("job-a").join("output.mp4").is_file());
        assert!(check_access(&root, "job", "job-a").0);
        let doc = read_registry(&root).unwrap();
        assert_eq!(find_row(&doc, "job", "job-a").unwrap()["transaction_id"], intent_a["transaction_id"]);
    }

    #[test]
    fn fr2_recovery_quarantines_conflicting_failed_intent() {
        // Same shape, B terminally failed (.failed + non-done result):
        // the failed-job rule must not run before the conflict check.
        let root = temp_dir();
        let auth_a = make_presenter(&root, "tyler-welch");
        let auth_b = make_presenter(&root, "gabby-smith");
        let _intent_a = committed_job_as(&root, "job-a", "tyler-welch", &auth_a);
        let intent_b = conflicting_intent(&root, "job-a", "gabby-smith", &auth_b);
        let tx_b = intent_b["transaction_id"].as_str().unwrap().to_string();
        let job_dir = root.join("jobs").join("job-a");
        fs::write(job_dir.join(".failed"), b"").unwrap();
        write_json(
            &job_dir.join("result.json"),
            &serde_json::json!({"status": "failed", "job_id": "job-a",
                                "failure_reason": "crashed"}),
        );
        let report = recover_unresolved_intents(&root).unwrap();
        assert!(report.uncertain.contains(&tx_b), "conflicting failed B must quarantine, got {report:?}");
        assert!(report.aborted.is_empty(), "nothing may abort over a conflict, got {report:?}");
        assert_eq!(load_intent(&root, &tx_b).unwrap()["state"], "UNCERTAIN");
        assert!(job_dir.join("output.mp4").is_file());
        assert!(check_access(&root, "job", "job-a").0);
    }

    #[test]
    fn fr2_recovery_quarantines_conflicting_incomplete_intent() {
        // B PREPARED with no finals of its own: the "never completed"
        // rule must not delete A's bytes through B's shared destination.
        let root = temp_dir();
        let auth_a = make_presenter(&root, "tyler-welch");
        let auth_b = make_presenter(&root, "gabby-smith");
        let _intent_a = committed_job_as(&root, "job-a", "tyler-welch", &auth_a);
        let intent_b = conflicting_intent(&root, "job-a", "gabby-smith", &auth_b);
        let tx_b = intent_b["transaction_id"].as_str().unwrap().to_string();
        let report = recover_unresolved_intents(&root).unwrap();
        assert!(report.uncertain.contains(&tx_b), "conflicting incomplete B must quarantine, got {report:?}");
        assert!(report.aborted.is_empty(), "nothing may abort over a conflict, got {report:?}");
        assert_eq!(load_intent(&root, &tx_b).unwrap()["state"], "UNCERTAIN");
        assert!(root.join("jobs").join("job-a").join("output.mp4").is_file());
        assert!(check_access(&root, "job", "job-a").0);
    }

    #[test]
    fn fr2_uncertain_preserves_last_forward_state() {
        // A REGISTERED job whose destination vanished: recovery
        // quarantines (not aborts) and records where it came from.
        // Restoring the bytes lets a later recovery finish it, and
        // leaving UNCERTAIN clears the provenance fields.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = drive_job_to_state_as(&root, "job-a", "tyler-welch", &auth, "REGISTERED");
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        fs::remove_file(root.join("jobs").join("job-a").join("output.mp4")).unwrap();
        let report = recover_unresolved_intents(&root).unwrap();
        assert!(report.uncertain.contains(&tx), "must quarantine, got {report:?}");
        let reloaded = load_intent(&root, &tx).unwrap();
        assert_eq!(reloaded["state"], "UNCERTAIN");
        assert_eq!(reloaded["last_forward_state"], "REGISTERED");
        assert!(!reloaded["quarantine_reason"].as_str().unwrap_or("").is_empty());
        // Restore the exact bytes: the next recovery commits, and the
        // provenance fields are cleared on leaving UNCERTAIN.
        fake_final(&root, "job-a", b"fake mp4 bytes");
        let report = recover_unresolved_intents(&root).unwrap();
        assert!(report.committed.contains(&tx), "must commit after restore, got {report:?}");
        let reloaded = load_intent(&root, &tx).unwrap();
        assert_eq!(reloaded["state"], "COMMITTED");
        assert!(reloaded.get("last_forward_state").is_none());
        assert!(reloaded.get("quarantine_reason").is_none());
    }

    #[test]
    fn fr2_uncertain_after_audited_is_not_aborted_on_restart() {
        // An AUDITED job whose destination vanished is uncertain, not
        // "never published": recovery must never auto-abort it.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = drive_job_to_state_as(&root, "job-a", "tyler-welch", &auth, "AUDITED");
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        fs::remove_file(root.join("jobs").join("job-a").join("output.mp4")).unwrap();
        let report = recover_unresolved_intents(&root).unwrap();
        assert!(report.uncertain.contains(&tx), "must quarantine, got {report:?}");
        assert!(report.aborted.is_empty(), "must never auto-abort, got {report:?}");
        let reloaded = load_intent(&root, &tx).unwrap();
        assert_eq!(reloaded["state"], "UNCERTAIN");
        assert_eq!(reloaded["last_forward_state"], "AUDITED");
    }

    #[test]
    fn fr2_unreadable_authorization_quarantines_without_deleting() {
        // PREPARED job with finals present, consent file corrupt:
        // the identity is UNAVAILABLE — quarantine, keep the bytes.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = drive_job_to_state_as(&root, "job-a", "tyler-welch", &auth, "PREPARED");
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        fake_final(&root, "job-a", b"fake mp4 bytes");
        fs::write(
            root.join("presenters").join("tyler-welch").join("consent.json"),
            b"{not json",
        )
        .unwrap();
        let report = recover_unresolved_intents(&root).unwrap();
        assert!(report.uncertain.contains(&tx), "must quarantine, got {report:?}");
        assert!(report.revoked.is_empty(), "must not revoke on unreadable auth, got {report:?}");
        assert_eq!(load_intent(&root, &tx).unwrap()["state"], "UNCERTAIN");
        assert!(root.join("jobs").join("job-a").join("output.mp4").is_file());
    }

    #[test]
    fn fr2_revoke_presenter_intents_preserves_conflicting_committed_output() {
        // Revoking gabby must not delete tyler's committed bytes when
        // gabby's unresolved intent names the same destination.
        let root = temp_dir();
        let auth_a = make_presenter(&root, "tyler-welch");
        let auth_b = make_presenter(&root, "gabby-smith");
        let _intent_a = committed_job_as(&root, "job-a", "tyler-welch", &auth_a);
        let intent_b = conflicting_intent(&root, "job-a", "gabby-smith", &auth_b);
        let tx_b = intent_b["transaction_id"].as_str().unwrap().to_string();
        let (revoked, uncertain) =
            revoke_presenter_intents(&root, "gabby-smith", "2026-12-01T00:00:00Z", "test").unwrap();
        assert!(uncertain.contains(&tx_b), "conflicting B must be uncertain, got revoked={revoked:?} uncertain={uncertain:?}");
        assert!(revoked.is_empty());
        assert_eq!(load_intent(&root, &tx_b).unwrap()["state"], "UNCERTAIN");
        assert!(root.join("jobs").join("job-a").join("output.mp4").is_file());
        assert!(check_access(&root, "job", "job-a").0);
    }

    // --- FR2: P1.2 durable intent state --------------------------------------

    #[test]
    fn fr2_durable_intent_state_present_absent_unknown() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        assert_eq!(durable_intent_state(&root, "job", "job-a"), DurableIntentState::Absent);
        assert!(!has_durable_intent(&root, "job", "job-a"));
        let intent = drive_job_to_state_as(&root, "job-a", "tyler-welch", &auth, "PREPARED");
        assert_eq!(durable_intent_state(&root, "job", "job-a"), DurableIntentState::Present);
        assert!(has_durable_intent(&root, "job", "job-a"));
        // A malformed intent file may belong to any identity: unknown,
        // and has_durable_intent fails closed (true) even for an
        // identity with no intent at all.
        let intents_dir = root.join("publication-intents");
        fs::write(intents_dir.join("deadbeef.json"), b"{not json").unwrap();
        assert_eq!(durable_intent_state(&root, "job", "job-a"), DurableIntentState::Unknown);
        assert!(has_durable_intent(&root, "job", "job-a"));
        assert!(has_durable_intent(&root, "job", "no-such-job"));
        // A terminal intent is absent once the corruption is gone.
        fs::remove_file(intents_dir.join("deadbeef.json")).unwrap();
        transition_intent(&root, intent["transaction_id"].as_str().unwrap(), "ABORTED", "").unwrap();
        assert_eq!(durable_intent_state(&root, "job", "job-a"), DurableIntentState::Absent);
        assert!(!has_durable_intent(&root, "job", "job-a"));
    }

    #[test]
    fn fr2_durable_intent_state_unknown_when_lock_unavailable() {
        let root = temp_dir();
        let root2 = root.clone();
        let handle = std::thread::spawn(move || {
            let _lock = acquire_registry_lock(&root2).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(600));
        });
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert_eq!(
            durable_intent_state_with_timeout(
                &root, "job", "job-a", std::time::Duration::from_millis(100)
            ),
            DurableIntentState::Unknown
        );
        assert!(has_durable_intent_with_timeout(
            &root, "job", "job-a", std::time::Duration::from_millis(100)
        ));
        handle.join().unwrap();
    }

    // --- FR2: P1.3 acceptance --------------------------------------------------

    /// job.json + result.json + render-manifest.json for an accept test:
    /// all three reloadable under the locks, bound to the same hash.
    fn write_accept_fixtures(
        root: &Path,
        job_id: &str,
        presenter: &str,
        sha: &str,
        len: u64,
    ) {
        let job_dir = root.join("jobs").join(job_id);
        fs::create_dir_all(&job_dir).unwrap();
        write_json(
            &job_dir.join("job.json"),
            &serde_json::json!({
                "version": 1, "job_id": job_id, "job_type": "narrate",
                "presenter_id": presenter, "consent_receipt_version": 1,
                "capture_file": "capture.mp4", "capture_path": "library/capture.mp4",
                "capture_sha256": hex_64('a'),
                "model_id": "openvoice-v2", "model_version": "v2",
                "script_sha256": hex_64('b'),
                "created_at": "2026-12-01T00:00:00Z", "status": "done",
            }),
        );
        // The production runner writes the full NarrationResult shape
        // (narration_runner.py make_result); the accept gate parses
        // result.json into that typed struct, so the fixture must
        // carry every required field.
        write_json(
            &job_dir.join("result.json"),
            &serde_json::json!({
                "version": 1, "job_id": job_id, "status": "done",
                "failure_reason": null,
                "segments": [{"step_id": "step-1", "audio_file": "seg.wav",
                              "audio_sha256": hex_64('e'), "duration_sec": 5.0,
                              "real_time_factor": 1.0}],
                "render": {"output_file": "output.mp4", "output_sha256": sha,
                           "output_bytes": len, "ffmpeg_version": "7.0",
                           "ffmpeg_command": "ffmpeg -i in.wav output.mp4",
                           "captions_file": "", "render_sec": 1.0},
                "resources": {"peak_vram_mib": null, "peak_ram_mib": null, "gpu": ""},
                "outbound_requests": [],
                "model": {"model_id": "openvoice-v2", "model_version": "v2",
                          "code_commit": "abc123", "weights_sha256": hex_64('d'),
                          "base_tts": "", "base_tts_commit": ""},
                "consent_receipt_version": 1,
                "completed_at": "2026-12-01T00:00:00Z",
            }),
        );
        write_json(
            &job_dir.join("render-manifest.json"),
            &serde_json::json!({
                "version": 1, "job_id": job_id,
                "input_hashes": {"capture_sha256": hex_64('a'),
                                 "script_sha256": hex_64('b'),
                                 "reference_audio_sha256": hex_64('c')},
                "model_hashes": {"model_id": "openvoice-v2",
                                 "code_commit": "abc123",
                                 "weights_sha256": hex_64('d')},
                "ffmpeg_version": "7.0",
                "ffmpeg_command": "ffmpeg -i in.wav output.mp4",
                "consent_receipt_version": 1,
                "output_hash": sha,
                "caption_path": "",
                "acceptance_receipt": null,
            }),
        );
    }

    /// The production callback shape, reduced: build a receipt from
    /// the verified context, write acceptance.json + attach the
    /// verdict to the verified render manifest, return the receipt.
    fn accept_callback_ok(ctx: &AcceptanceContext) -> Result<serde_json::Value, String> {
        let job_id = ctx.row["id"].as_str().unwrap_or("").to_string();
        let receipt = serde_json::json!({
            "version": 1, "job_id": job_id,
            "output_sha256": ctx.output_sha256,
            "presenter_decision": "approved", "presenter_by": "Tyler Welch",
            "reviewer_decision": "approved", "reviewer_by": "Muse",
            "verdict": "PASS",
            "transaction_id": ctx.row["transaction_id"],
        });
        let job_dir = ctx.job_dir.clone();
        fs::write(
            job_dir.join("acceptance.json"),
            serde_json::to_string_pretty(&receipt).unwrap(),
        )
        .map_err(|e| format!("cannot write acceptance.json: {e}"))?;
        let mut manifest = ctx.render_manifest.clone();
        manifest["acceptance_receipt"] = serde_json::Value::String("PASS".to_string());
        manifest["acceptance_receipt_path"] =
            serde_json::Value::String("acceptance.json".to_string());
        fs::write(
            job_dir.join("render-manifest.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .map_err(|e| format!("cannot write render-manifest.json: {e}"))?;
        Ok(receipt)
    }

    fn count_output_accepted_events(root: &Path) -> usize {
        let (events, _) = read_audit_events(root);
        events
            .iter()
            .filter(|e| {
                e.get("event").and_then(|v| v.as_str()) == Some("output_accepted")
            })
            .count()
    }

    #[test]
    fn fr2_accept_rejects_mismatched_presenter_with_same_hash() {
        // Same output hash, wrong presenter: the row's presenter must
        // equal the locked presenter — the hash alone never binds.
        let root = temp_dir();
        let auth_a = make_presenter(&root, "tyler-welch");
        let _auth_b = make_presenter(&root, "gabby-smith");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth_a);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let err = accept_managed_output(&root, "job", "job-a", "gabby-smith", accept_callback_ok)
            .unwrap_err();
        assert!(err.contains("presenter"), "mismatched presenter must be refused, got {err}");
        assert_eq!(count_output_accepted_events(&root), 0);
        assert!(!root.join("jobs").join("job-a").join("acceptance.json").exists());
    }

    #[test]
    fn fr2_accept_rejects_stale_manifest() {
        // A result.json / render-manifest.json swapped for different
        // bytes must fail the locked gate, even with a live row.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        // Swap the manifest for one naming different bytes.
        let job_dir = root.join("jobs").join("job-a");
        let mut manifest: serde_json::Value = serde_json::from_slice(
            &fs::read(job_dir.join("render-manifest.json")).unwrap(),
        )
        .unwrap();
        manifest["output_hash"] = serde_json::Value::String(hex_64('f'));
        fs::write(
            job_dir.join("render-manifest.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();
        let err = accept_managed_output(&root, "job", "job-a", "tyler-welch", accept_callback_ok)
            .unwrap_err();
        assert!(err.contains("hash") || err.contains("manifest"), "stale manifest must be refused, got {err}");
        assert_eq!(count_output_accepted_events(&root), 0);
    }

    #[test]
    fn fr2_accept_fails_when_receipt_write_fails() {
        // The callback fails: no success, no audit event, no visible
        // acceptance — and a retry afterwards still succeeds.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let err = accept_managed_output(&root, "job", "job-a", "tyler-welch", |_ctx| {
            Err("simulated receipt write failure".to_string())
        })
        .unwrap_err();
        assert!(err.contains("simulated receipt write failure"), "{err}");
        assert_eq!(count_output_accepted_events(&root), 0);
        assert!(!root.join("jobs").join("job-a").join("acceptance.json").exists());
        // Retry succeeds and audits exactly once.
        let receipt = accept_managed_output(&root, "job", "job-a", "tyler-welch", accept_callback_ok).unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        assert_eq!(count_output_accepted_events(&root), 1);
    }

    #[test]
    fn fr2_accept_rejects_manifest_replaced_during_callback() {
        // A concurrent writer swaps the manifest inside the callback:
        // the post-gate re-verification must catch it before success.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let err = accept_managed_output(&root, "job", "job-a", "tyler-welch", |ctx| {
            // Write the receipt, then a foreign manifest replaces the
            // verified one (simulated concurrent writer).
            let receipt = serde_json::json!({
                "version": 1, "job_id": "job-a",
                "output_sha256": ctx.output_sha256,
                "presenter_decision": "approved", "presenter_by": "Tyler Welch",
                "reviewer_decision": "approved", "reviewer_by": "Muse",
                "verdict": "PASS",
                "transaction_id": ctx.row["transaction_id"],
            });
            let job_dir = ctx.job_dir.clone();
            fs::write(
                job_dir.join("acceptance.json"),
                serde_json::to_string_pretty(&receipt).unwrap(),
            )
            .unwrap();
            let mut foreign = ctx.render_manifest.clone();
            foreign["output_hash"] = serde_json::Value::String(hex_64('e'));
            fs::write(
                job_dir.join("render-manifest.json"),
                serde_json::to_string_pretty(&foreign).unwrap(),
            )
            .unwrap();
            Ok(receipt)
        })
        .unwrap_err();
        assert!(err.contains("hash") || err.contains("manifest"), "replaced manifest must be caught, got {err}");
        assert_eq!(count_output_accepted_events(&root), 0);
    }

    #[test]
    fn fr2_accept_appends_audit_and_dedups_on_retry() {
        // Success audits output_accepted (job + transaction + verdict
        // + both names) inside the transaction; a retry audits nothing
        // new — the event is deduped on (event, job_id, transaction_id).
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let receipt = accept_managed_output(&root, "job", "job-a", "tyler-welch", accept_callback_ok).unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        let (events, torn) = read_audit_events(&root);
        assert_eq!(torn, 0);
        let accepted: Vec<&serde_json::Value> = events
            .iter()
            .filter(|e| e.get("event").and_then(|v| v.as_str()) == Some("output_accepted"))
            .collect();
        assert_eq!(accepted.len(), 1);
        assert_eq!(accepted[0]["job_id"], "job-a");
        assert_eq!(accepted[0]["transaction_id"], tx);
        assert_eq!(accepted[0]["verdict"], "PASS");
        assert_eq!(accepted[0]["presenter_by"], "Tyler Welch");
        assert_eq!(accepted[0]["reviewer_by"], "Muse");
        // Idempotent retry: same receipt, no second audit event.
        let receipt2 = accept_managed_output(&root, "job", "job-a", "tyler-welch", accept_callback_ok).unwrap();
        assert_eq!(receipt2["verdict"], "PASS");
        assert_eq!(count_output_accepted_events(&root), 1);
    }

    #[test]
    fn fr2_accept_holds_presenter_lock_through_callback() {
        // The revoke barrier is at the actual callback: while it runs,
        // neither the presenter lock nor the registry lock can be
        // taken by another thread.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let root2 = root.clone();
        let root3 = root.clone();
        let receipt = accept_managed_output(&root, "job", "job-a", "tyler-welch", |ctx| {
            let presenter_blocked = std::thread::scope(|s| {
                s.spawn(|| {
                    crate::narration::acquire_presenter_lock_with_timeout(
                        &root2,
                        "tyler-welch",
                        std::time::Duration::from_millis(200),
                    )
                    .is_err()
                })
                .join()
                .unwrap()
            });
            let registry_blocked = std::thread::scope(|s| {
                s.spawn(|| {
                    acquire_registry_lock_with_timeout(
                        &root3,
                        std::time::Duration::from_millis(200),
                    )
                    .is_err()
                })
                .join()
                .unwrap()
            });
            assert!(presenter_blocked, "presenter lock must be held through the callback");
            assert!(registry_blocked, "registry lock must be held through the callback");
            Ok(serde_json::json!({"version": 1, "job_id": "job-a",
                                   "output_sha256": ctx.output_sha256,
                                   "verdict": "PASS",
                                   "presenter_by": "Tyler Welch",
                                   "reviewer_by": "Muse",
                                   "transaction_id": ctx.row["transaction_id"]}))
        })
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
    }

    // --- FR2: P1.4 fence fail-closed ------------------------------------------

    #[test]
    fn fr2_fence_state_directory_is_malformed_hold() {
        let root = temp_dir();
        let path = root.join("project-fences").join("proj-a.json");
        fs::create_dir_all(&path).unwrap();
        let (fenced, malformed, _) = fence_state(&root, Some("proj-a"));
        assert!(malformed, "a directory at the fence path is malformed");
        assert!(fenced || malformed, "a directory at the fence path must HOLD");
        assert!(is_project_fenced(&root, "proj-a"));
    }

    #[test]
    fn fr2_fence_state_symlink_is_malformed_hold() {
        // A symlink at the fence path — even one pointing at another
        // project's valid fence — is malformed and holds this project.
        let root = temp_dir();
        // A valid fence record for proj-a, but stored OUTSIDE the
        // fences dir: the fence path is a symlink to it. The old code
        // follows the link and reads a valid fence; the new code
        // treats any symlink at the fence path as malformed.
        let foreign = root.join("foreign-fence.json");
        write_json(
            &foreign,
            &serde_json::json!({"version": 1, "project_id": "proj-a",
                                "fenced_at": "2026-12-01T00:00:00Z",
                                "reason": "foreign"}),
        );
        let link = root.join("project-fences").join("proj-a.json");
        fs::create_dir_all(link.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&foreign, &link).unwrap();
        let (fenced, malformed, _) = fence_state(&root, Some("proj-a"));
        assert!(malformed, "a symlink at the fence path is malformed");
        assert!(fenced || malformed, "a symlink at the fence path must HOLD");
        assert!(is_project_fenced(&root, "proj-a"));
    }

    #[test]
    fn fr2_fence_project_refuses_nonregular_existing_path() {
        let root = temp_dir();
        let path = root.join("project-fences").join("proj-a.json");
        fs::create_dir_all(&path).unwrap();
        let err = fence_project(&root, "proj-a", "test").unwrap_err();
        assert!(err.contains("malformed"), "non-regular fence path must HOLD, got {err}");
    }

    // --- FR2: P1.3 preview gate ----------------------------------------------

    #[test]
    fn fr2_preview_output_path_gates_on_access() {
        // A committed job's preview path is the canonical owned file;
        // an unknown job, or a job whose row is unpublished, is
        // denied — the UI can never learn a path for output it may
        // not show.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let _intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let path = preview_output_path(&root, "job", "job-a").unwrap();
        assert_eq!(path, root.join("jobs").join("job-a").join("output.mp4"));
        assert!(path.is_file());
        assert!(preview_output_path(&root, "job", "no-such-job").is_err());
        // Unpublish the row: the gate closes even though the bytes
        // are still on disk.
        let mut doc = read_registry(&root).unwrap();
        if let Some(outputs) = doc.get_mut("outputs").and_then(|v| v.as_array_mut()) {
            for r in outputs.iter_mut() {
                if r.get("id").and_then(|v| v.as_str()) == Some("job-a") {
                    r["status"] = serde_json::Value::String("consent_revoked".to_string());
                }
            }
        }
        write_registry(&root, &doc).unwrap();
        let err = preview_output_path(&root, "job", "job-a").unwrap_err();
        assert!(err.contains("denied"), "unpublished row must deny, got {err}");
    }

    // --- FR3: P1.1 acceptance audit binds the actual decision ----------

    /// The production callback shape with a chosen decision: build a
    /// receipt from the verified context, write acceptance.json +
    /// attach the verdict to the verified render manifest, return the
    /// receipt. Mirrors the main.rs callback (including the notes
    /// field) so changed-decision tests exercise the real shape.
    fn accept_callback_decision(
        presenter_decision: &'static str,
        reviewer_decision: &'static str,
        presenter_by: &'static str,
        reviewer_by: &'static str,
        notes: &'static str,
    ) -> impl FnOnce(&AcceptanceContext) -> Result<serde_json::Value, String> {
        accept_callback_decision_stamped(
            presenter_decision,
            reviewer_decision,
            presenter_by,
            reviewer_by,
            notes,
            "2026-12-01T00:00:00Z",
            "2026-12-01T00:00:00Z",
        )
    }

    /// The same callback with chosen timestamps: an exact retry
    /// stamps "now" on every invocation, so the retry's receipt
    /// differs in timestamps only — the decision digest must still
    /// match, and the recorded receipt must be restored byte-for-byte.
    fn accept_callback_decision_stamped(
        presenter_decision: &'static str,
        reviewer_decision: &'static str,
        presenter_by: &'static str,
        reviewer_by: &'static str,
        notes: &'static str,
        presenter_at: &'static str,
        reviewer_at: &'static str,
    ) -> impl FnOnce(&AcceptanceContext) -> Result<serde_json::Value, String> {
        move |ctx: &AcceptanceContext| {
            let verdict = if presenter_decision == "approved" && reviewer_decision == "approved" {
                "PASS"
            } else {
                "FAIL"
            };
            // The job id is the job directory's name: legacy v1
            // rows name their id `job_id`, committed rows `id` —
            // the directory is the one stable form for both.
            let job_id = ctx
                .job_dir
                .file_name()
                .and_then(|n| n.to_str())
                .map(|s| s.to_string())
                .or_else(|| {
                    ctx.row
                        .get("id")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                })
                .or_else(|| {
                    ctx.row
                        .get("job_id")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                })
                .unwrap_or_default();
            let receipt = serde_json::json!({
                "version": 1,
                "job_id": job_id,
                "output_sha256": ctx.output_sha256,
                "presenter_decision": presenter_decision, "presenter_by": presenter_by,
                "presenter_at": presenter_at,
                "reviewer_decision": reviewer_decision, "reviewer_by": reviewer_by,
                "reviewer_at": reviewer_at,
                "notes": notes,
                "verdict": verdict,
                "transaction_id": ctx.row["transaction_id"],
            });
            let job_dir = ctx.job_dir.clone();
            fs::write(
                job_dir.join("acceptance.json"),
                serde_json::to_string_pretty(&receipt).unwrap(),
            )
            .map_err(|e| format!("cannot write acceptance.json: {e}"))?;
            let mut manifest = ctx.render_manifest.clone();
            manifest["acceptance_receipt"] = serde_json::Value::String(verdict.to_string());
            manifest["acceptance_receipt_path"] =
                serde_json::Value::String("acceptance.json".to_string());
            fs::write(
                job_dir.join("render-manifest.json"),
                serde_json::to_string_pretty(&manifest).unwrap(),
            )
            .map_err(|e| format!("cannot write render-manifest.json: {e}"))?;
            Ok(receipt)
        }
    }

    fn accepted_events(root: &Path) -> Vec<serde_json::Value> {
        let (events, _) = read_audit_events(root);
        events
            .into_iter()
            .filter(|e| e.get("event").and_then(|v| v.as_str()) == Some("output_accepted"))
            .collect()
    }

    fn read_receipt(root: &Path, job_id: &str) -> Option<serde_json::Value> {
        let raw = fs::read(root.join("jobs").join(job_id).join("acceptance.json")).ok()?;
        serde_json::from_slice(&raw).ok()
    }

    fn manifest_verdict(root: &Path, job_id: &str) -> Option<String> {
        let raw = fs::read(root.join("jobs").join(job_id).join("render-manifest.json")).ok()?;
        let v: serde_json::Value = serde_json::from_slice(&raw).ok()?;
        v.get("acceptance_receipt")
            .and_then(|x| x.as_str())
            .map(|s| s.to_string())
    }

    /// Hand-write a receipt + manifest attachment for (job_id)
    /// WITHOUT going through the store — the partial state a crash
    /// after the callback but before the audit leaves behind.
    fn write_partial_acceptance(
        root: &Path,
        job_id: &str,
        sha: &str,
        tx: &str,
        verdict: &str,
        reviewer_by: &str,
        notes: &str,
    ) {
        let job_dir = root.join("jobs").join(job_id);
        let (pd, rd) = if verdict == "PASS" {
            ("approved", "approved")
        } else {
            ("approved", "rejected")
        };
        let receipt = serde_json::json!({
            "version": 1, "job_id": job_id, "output_sha256": sha,
            "presenter_decision": pd, "presenter_by": "Tyler Welch",
            "reviewer_decision": rd, "reviewer_by": reviewer_by,
            "notes": notes, "verdict": verdict, "transaction_id": tx,
        });
        fs::write(
            job_dir.join("acceptance.json"),
            serde_json::to_string_pretty(&receipt).unwrap(),
        )
        .unwrap();
        let mut manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(job_dir.join("render-manifest.json")).unwrap())
                .unwrap();
        manifest["acceptance_receipt"] = serde_json::Value::String(verdict.to_string());
        manifest["acceptance_receipt_path"] =
            serde_json::Value::String("acceptance.json".to_string());
        fs::write(
            job_dir.join("render-manifest.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();
    }

    /// A legacy v1 row (no transaction id) for an accept test: live
    /// bytes + active consent allow it, and the output hash is the
    /// only publication binding.
    fn write_legacy_accept_fixtures(
        root: &Path,
        job_id: &str,
        presenter: &str,
        sha: &str,
        len: u64,
    ) {
        write_json(
            &root.join("managed-outputs.json"),
            &serde_json::json!({ "version": 1, "outputs": [{
                "job_id": job_id, "presenter_id": presenter,
                "output_file": format!("jobs/{job_id}/output.mp4"),
                "output_sha256": sha, "status": "active",
                "published_at": null, "saved_to_forge": false,
            }] }),
        );
        write_accept_fixtures(root, job_id, presenter, sha, len);
    }

    #[test]
    fn fr3_accept_rejects_changed_verdict_pass_then_fail() {
        // The verdict's concrete failure: PASS recorded, then FAIL
        // submitted for the same publication. The old code overwrote
        // the receipt + manifest, the old audit suppressed the new
        // one, and the command returned success with FAIL. Now the
        // changed decision is refused, the PASS receipt + manifest
        // are restored, and no second audit event appears.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_decision("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        assert_eq!(accepted_events(&root).len(), 1);
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_decision("approved", "rejected", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("different decision") || err.contains("already recorded"),
            "changed decision must be refused, got {err}"
        );
        assert_eq!(accepted_events(&root).len(), 1);
        assert_eq!(accepted_events(&root)[0]["verdict"], "PASS");
        assert_eq!(read_receipt(&root, "job-a").unwrap()["verdict"], "PASS");
        assert_eq!(manifest_verdict(&root, "job-a").as_deref(), Some("PASS"));
    }

    #[test]
    fn fr3_accept_rejects_changed_verdict_fail_then_pass() {
        // The reverse direction is equally a changed decision.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_decision("approved", "rejected", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "FAIL");
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_decision("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("different decision") || err.contains("already recorded"),
            "changed decision must be refused, got {err}"
        );
        assert_eq!(accepted_events(&root).len(), 1);
        assert_eq!(read_receipt(&root, "job-a").unwrap()["verdict"], "FAIL");
    }

    #[test]
    fn fr3_accept_rejects_changed_reviewer_or_notes() {
        // Same PASS verdict, different reviewer or different notes:
        // the decision digest changes, so the retry is a changed
        // decision, not an exact retry.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_decision("approved", "approved", "Tyler Welch", "Muse", "looks good"),
        )
        .unwrap();
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_decision(
                "approved",
                "approved",
                "Tyler Welch",
                "ChatGPT",
                "looks good",
            ),
        )
        .unwrap_err();
        assert!(
            err.contains("different decision") || err.contains("already recorded"),
            "changed reviewer must be refused, got {err}"
        );
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_decision(
                "approved",
                "approved",
                "Tyler Welch",
                "Muse",
                "actually, no",
            ),
        )
        .unwrap_err();
        assert!(
            err.contains("different decision") || err.contains("already recorded"),
            "changed notes must be refused, got {err}"
        );
        assert_eq!(accepted_events(&root).len(), 1);
        assert_eq!(read_receipt(&root, "job-a").unwrap()["reviewer_by"], "Muse");
    }

    #[test]
    fn fr3_accept_exact_retry_returns_recorded_receipt_without_overwrite() {
        // An exact retry (same decision content, new timestamps —
        // every invocation stamps "now") succeeds with one audit
        // event — and the recorded receipt is restored byte-for-byte:
        // the retry's new timestamps must never overwrite it.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_decision_stamped(
                "approved",
                "approved",
                "Tyler Welch",
                "Muse",
                "ok",
                "2026-12-01T00:00:00Z",
                "2026-12-01T00:00:00Z",
            ),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        let recorded_bytes =
            fs::read(root.join("jobs").join("job-a").join("acceptance.json")).unwrap();
        let receipt2 = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_decision_stamped(
                "approved",
                "approved",
                "Tyler Welch",
                "Muse",
                "ok",
                "2026-12-01T02:00:00Z",
                "2026-12-01T02:00:00Z",
            ),
        )
        .unwrap();
        assert_eq!(receipt2["verdict"], "PASS");
        assert_eq!(receipt2["presenter_at"], "2026-12-01T00:00:00Z");
        assert_eq!(
            fs::read(root.join("jobs").join("job-a").join("acceptance.json")).unwrap(),
            recorded_bytes,
            "exact retry must not rewrite the recorded receipt"
        );
        assert_eq!(accepted_events(&root).len(), 1);
    }

    #[test]
    fn fr3_accept_heals_audit_without_receipt() {
        // Crash after the audit but before the receipt is durable
        // (simulated by deleting acceptance.json): the retry with
        // the same decision heals the payload, still one event.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_decision("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        fs::remove_file(root.join("jobs").join("job-a").join("acceptance.json")).unwrap();
        let receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_decision("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        assert_eq!(accepted_events(&root).len(), 1);
        assert_eq!(read_receipt(&root, "job-a").unwrap()["verdict"], "PASS");
        assert!(accepted_decision(&root, "job", "job-a").is_some());
    }

    #[test]
    fn fr3_accept_partial_receipt_without_audit_is_completed_by_retry() {
        // Crash after the callback but before the audit: a receipt
        // + manifest exist with NO audit event. The retry completes
        // the acceptance (same decision) with exactly one event.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        write_partial_acceptance(&root, "job-a", &sha, &tx, "PASS", "Muse", "");
        assert_eq!(accepted_events(&root).len(), 0);
        assert!(accepted_decision(&root, "job", "job-a").is_none());
        let receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_decision("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        assert_eq!(accepted_events(&root).len(), 1);
        assert!(accepted_decision(&root, "job", "job-a").is_some());
    }

    #[test]
    fn fr3_accept_partial_receipt_may_be_superseded_before_commit() {
        // The same partial state, but the retry submits a different
        // decision: nothing was ever committed, so the FAIL records
        // cleanly — the uncommitted PASS receipt is replaced, not
        // "changed".
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        write_partial_acceptance(&root, "job-a", &sha, &tx, "PASS", "Muse", "");
        let receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_decision("approved", "rejected", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "FAIL");
        assert_eq!(accepted_events(&root).len(), 1);
        assert_eq!(accepted_events(&root)[0]["verdict"], "FAIL");
        assert_eq!(read_receipt(&root, "job-a").unwrap()["verdict"], "FAIL");
    }

    #[test]
    fn fr3_accept_audit_failure_restores_previous_state() {
        // The audit append fails (a directory blocks the audit log
        // file): the command fails AND the receipt + manifest the
        // callback wrote are restored, so no partial acceptance is
        // visible. A retry after clearing the block succeeds.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        // The fixtures already wrote audit events; remove the log
        // file and block its path with a directory so the append
        // fails at open.
        let _ = fs::remove_file(root.join("audit").join("audit-log.jsonl"));
        fs::create_dir_all(root.join("audit").join("audit-log.jsonl")).unwrap();
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_decision("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("audit"),
            "audit failure must fail the command, got {err}"
        );
        assert_eq!(accepted_events(&root).len(), 0);
        assert!(!root
            .join("jobs")
            .join("job-a")
            .join("acceptance.json")
            .exists());
        assert_eq!(manifest_verdict(&root, "job-a"), None);
        assert!(accepted_decision(&root, "job", "job-a").is_none());
        fs::remove_dir_all(root.join("audit").join("audit-log.jsonl")).unwrap();
        let receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_decision("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        assert_eq!(accepted_events(&root).len(), 1);
    }

    #[test]
    fn fr3_accept_rejects_receipt_with_wrong_output_hash() {
        // The callback returns a receipt bound to different bytes
        // than the verified context (a stale-manifest receipt): the
        // gate passes, but the receipt identity does not match the
        // publication — refused, nothing audited, no receipt left.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let err = accept_managed_output(&root, "job", "job-a", "tyler-welch", |ctx| {
            let mut receipt = serde_json::json!({
                "version": 1, "job_id": "job-a",
                "output_sha256": hex_64('f'),
                "presenter_decision": "approved", "presenter_by": "Tyler Welch",
                "reviewer_decision": "approved", "reviewer_by": "Muse",
                "verdict": "PASS",
                "transaction_id": ctx.row["transaction_id"],
            });
            let job_dir = ctx.job_dir.clone();
            fs::write(
                job_dir.join("acceptance.json"),
                serde_json::to_string_pretty(&receipt).unwrap(),
            )
            .unwrap();
            receipt["output_sha256"] = serde_json::Value::String(hex_64('f'));
            Ok(receipt)
        })
        .unwrap_err();
        assert!(
            err.contains("output_sha256") || err.contains("hash") || err.contains("bind"),
            "receipt bound to other bytes must be refused, got {err}"
        );
        assert_eq!(accepted_events(&root).len(), 0);
        assert!(!root
            .join("jobs")
            .join("job-a")
            .join("acceptance.json")
            .exists());
    }

    #[test]
    fn fr3_accept_rejects_receipt_with_wrong_transaction() {
        // Same shape, wrong transaction id on the receipt.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let err = accept_managed_output(&root, "job", "job-a", "tyler-welch", |ctx| {
            let receipt = serde_json::json!({
                "version": 1, "job_id": "job-a",
                "output_sha256": ctx.output_sha256,
                "presenter_decision": "approved", "presenter_by": "Tyler Welch",
                "reviewer_decision": "approved", "reviewer_by": "Muse",
                "verdict": "PASS",
                "transaction_id": "tx-someone-else",
            });
            Ok(receipt)
        })
        .unwrap_err();
        assert!(
            err.contains("transaction") || err.contains("bind"),
            "receipt bound to another transaction must be refused, got {err}"
        );
        assert_eq!(accepted_events(&root).len(), 0);
    }

    #[test]
    fn fr3_accept_legacy_empty_transaction_binds_by_hash() {
        // A legacy v1 row carries no transaction id: the identity
        // is (job, output hash). PASS records once; a FAIL retry is
        // a changed decision and is refused; an identical PASS retry
        // succeeds with still one event.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let (sha, len) = fake_final(&root, "job-b", b"fake mp4 bytes");
        write_legacy_accept_fixtures(&root, "job-b", "tyler-welch", &sha, len);
        let receipt = accept_managed_output(
            &root,
            "job",
            "job-b",
            "tyler-welch",
            accept_callback_decision("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        assert_eq!(accepted_events(&root).len(), 1);
        assert_eq!(accepted_events(&root)[0]["transaction_id"], "");
        assert_eq!(accepted_events(&root)[0]["output_sha256"], sha);
        let err = accept_managed_output(
            &root,
            "job",
            "job-b",
            "tyler-welch",
            accept_callback_decision("approved", "rejected", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("different decision") || err.contains("already recorded"),
            "changed decision on a legacy row must be refused, got {err}"
        );
        assert_eq!(accepted_events(&root).len(), 1);
        let receipt2 = accept_managed_output(
            &root,
            "job",
            "job-b",
            "tyler-welch",
            accept_callback_decision("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt2["verdict"], "PASS");
        assert_eq!(accepted_events(&root).len(), 1);
    }

    #[test]
    fn fr3_accepted_decision_denies_partial_acceptance() {
        // The consumer query is the commit protocol: it answers
        // only when the audit event AND the receipt file agree.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        // Receipt file only (partial): denied.
        write_partial_acceptance(&root, "job-a", &sha, &tx, "PASS", "Muse", "");
        assert!(accepted_decision(&root, "job", "job-a").is_none());
        // Full acceptance: recorded.
        let receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_decision("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        let recorded =
            accepted_decision(&root, "job", "job-a").expect("committed acceptance must read back");
        assert_eq!(recorded["verdict"], "PASS");
        // Corrupted receipt file: denied, even with the audit.
        fs::write(
            root.join("jobs").join("job-a").join("acceptance.json"),
            b"{not json",
        )
        .unwrap();
        assert!(accepted_decision(&root, "job", "job-a").is_none());
        // Deleted receipt file: denied, even with the audit.
        fs::remove_file(root.join("jobs").join("job-a").join("acceptance.json")).unwrap();
        assert!(accepted_decision(&root, "job", "job-a").is_none());
    }

    #[test]
    fn fr3_acceptance_decision_digest_is_stable_and_decision_bound() {
        // Key order must not change the digest; a changed note
        // must; a changed timestamp must not (timestamps stamp
        // "now" on every invocation, so a retry would never dedup
        // if they were included).
        let a = serde_json::json!({
            "job_id": "job-a", "output_sha256": hex_64('a'),
            "presenter_decision": "approved", "presenter_by": "Tyler Welch",
            "reviewer_decision": "approved", "reviewer_by": "Muse",
            "notes": "ok", "verdict": "PASS", "transaction_id": "tx-1",
            "presenter_at": "2026-12-01T00:00:00Z",
            "reviewer_at": "2026-12-01T00:00:00Z",
        });
        let b = serde_json::json!({
            "verdict": "PASS", "transaction_id": "tx-1",
            "reviewer_at": "2026-12-01T01:00:00Z",
            "reviewer_by": "Muse", "reviewer_decision": "approved",
            "presenter_at": "2026-12-01T01:00:00Z",
            "presenter_by": "Tyler Welch", "presenter_decision": "approved",
            "output_sha256": hex_64('a'), "notes": "ok", "job_id": "job-a",
        });
        assert_eq!(
            acceptance_decision_digest(&a),
            acceptance_decision_digest(&b)
        );
        let mut c = a.clone();
        c["notes"] = serde_json::Value::String("changed".to_string());
        assert_ne!(
            acceptance_decision_digest(&a),
            acceptance_decision_digest(&c)
        );
        let mut d = a.clone();
        d["verdict"] = serde_json::Value::String("FAIL".to_string());
        assert_ne!(
            acceptance_decision_digest(&a),
            acceptance_decision_digest(&d)
        );
    }

    // --- FR3: P1.2 preview gate lock order ----------------------------------

    #[test]
    fn fr3_preview_waits_for_presenter_lock() {
        // The preview gate must acquire the presenter's lock BEFORE
        // the registry lock: while a revocation holds the presenter
        // lock, the gate blocks (short timeout) instead of returning
        // a path from a stale authorization read.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let _intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let root2 = root.clone();
        let handle = std::thread::spawn(move || {
            let _plock = crate::narration::acquire_presenter_lock(&root2, "tyler-welch").unwrap();
            std::thread::sleep(std::time::Duration::from_secs(2));
        });
        std::thread::sleep(std::time::Duration::from_millis(100));
        let err = preview_output_path_with_timeouts(
            &root,
            "job",
            "job-a",
            std::time::Duration::from_millis(200),
            std::time::Duration::from_millis(200),
        )
        .unwrap_err();
        assert!(
            err.contains("timed out") || err.contains("lock"),
            "preview must block on the held presenter lock, got {err}"
        );
        handle.join().unwrap();
        // Once the holder releases, the gate serves the path again.
        let path = preview_output_path(&root, "job", "job-a").unwrap();
        assert_eq!(path, root.join("jobs").join("job-a").join("output.mp4"));
    }
}
