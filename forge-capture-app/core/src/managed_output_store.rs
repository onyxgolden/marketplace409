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

/// Enrollment artifact identity contract (#872 fix-forward). ONE
/// contract, mirrored byte-for-byte in the Python store
/// (`narration-sidecar/managed_output_store.py` ENROLLMENT_MODEL_ID /
/// ENROLLMENT_ARTIFACT_NAME): the only enrollment that may authorize
/// NEW synthesis/publication is an active Chatterbox enrollment whose
/// declared `speaker_embedding_path` is exactly the contained
/// `conditionals.pt` in the presenter dir — the file inference loads —
/// present, non-empty, and carrying a recorded
/// `speaker_embedding_sha256` equal to the file's real digest.
/// Anything else (wrong engine, mismatched/non-contained declared
/// path, absent/empty artifact, missing or mismatched recorded
/// digest) is refused with a re-enroll disposition, never treated as
/// active and never snapshotted with a null digest. Legacy
/// (pre-Chatterbox) snapshots captured before this contract still
/// VERIFY for already-registered-take playback and in-flight recovery
/// (`check_authorization`), but can never be captured fresh
/// (`capture_authorization`); new publication is Python-side and
/// enforces the same gate there.
pub const ENROLLMENT_MODEL_ID: &str = "chatterbox";
pub const ENROLLMENT_ARTIFACT_NAME: &str = "conditionals.pt";

/// Revocable derived-artifact inventory (#902 fix-forward), mirrored
/// in the Python store (`LEGACY_ENROLLMENT_ARTIFACT_NAME` /
/// `CONDITIONALS_STAGING_PREFIX` / `CONDITIONALS_LOAD_STAGING_PREFIX`).
/// `enrollment.json` carries `revocable_artifacts`: every contained
/// presenter-dir relative path holding derived voice conditioning or
/// the reference clip, so migration off a legacy enrollment can never
/// orphan the old embedding behind the new record. The conventional
/// legacy OpenVoice embedding name is revocable even when undeclared
/// (an enrollment migrated by pre-fix code already lost the
/// declaration). Conditionals are only ever staged INSIDE the
/// presenter dir under these prefixes — enrollment save staging and
/// the loader's private verified-bytes copy — never in OS temp, where
/// abrupt process death would abandon voice bytes with no locator.
/// Revocation scans the presenter dir for both prefixes, so a killed
/// enroll/loader leaves a recoverable, revocable file, not an orphan.
pub const LEGACY_ENROLLMENT_ARTIFACT_NAME: &str = "speaker_embedding.json";
pub const CONDITIONALS_STAGING_PREFIX: &str = ".conditionals-staging-";
pub const CONDITIONALS_LOAD_STAGING_PREFIX: &str = ".conditionals-load-";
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

/// FR7/P1.2 — a job acceptance must carry a valid exact manifest
/// SHA256 on every certification path. Missing, empty, or
/// malformed hashes HOLD; the PPTX kind carries no manifest, so
/// its contract is unchanged. A valid hash is equality-checked
/// against the manifest bytes by the callers that have them.
fn manifest_hash_valid(event: &serde_json::Value) -> bool {
    event
        .get("manifest_sha256")
        .and_then(|v| v.as_str())
        .is_some_and(is_sha256_hex)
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
            // Real-Windows evidence (2026-12-02 battery): see the
            // matching note in narration.rs's presenter-lock retry
            // loop — fs2's Windows backend signals contention via a
            // raw ERROR_LOCK_VIOLATION, not ErrorKind::WouldBlock.
            Err(e)
                if e.kind() == ErrorKind::WouldBlock
                    || e.raw_os_error() == fs2::lock_contended_error().raw_os_error() =>
            {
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

/// True when a row carries no `kind` key at all -- the v1 field names
/// (`job_id`/`output_file`/`output_sha256`) rather than the v2 ones
/// (`kind`/`id`/`destination`/`content_sha256`).
///
/// Fix round 30 (blocker): identity/validation decisions for a row are
/// made from the ROW'S OWN shape, never the document's top-level
/// `version` field -- this is what lets a pre-existing v1-shaped row
/// (preserved losslessly, per this module's own doc comment) keep
/// validating even after the Python sidecar's `publish_output` bumps
/// the document to version 2 to add a new row alongside it. Mirrors
/// `narration-sidecar/managed_output_store.py`'s `_row_is_legacy_shaped`
/// exactly -- both languages must agree on this.
fn row_is_legacy_shaped(row: &serde_json::Value) -> bool {
    row.get("kind").is_none()
}

/// True ONLY for a row additively migrated from a true v1-shaped legacy
/// row by the Python sidecar's `_migrate_legacy_row` -- never a
/// current/modern publication. Requires ALL of: `kind == "job"`, the
/// explicit `migrated_from_legacy` marker that function sets, and no
/// `transaction_id` key at all.
///
/// Fix round 31 (P1): this is the ONLY row shape allowed to skip the
/// transaction_id requirement in `validate_registry_doc`. A
/// current-shaped row (job or pptx) that merely has its transaction_id
/// removed/emptied/nulled does NOT satisfy this -- it has no migration
/// marker -- so it fails validation outright instead of silently
/// downgrading to the weaker legacy access policy in
/// `check_access_locked` (the exact regression FR30's P1 finding
/// identified). Rust never sets this marker itself (migration is
/// performed by the Python sidecar, which writes it to the shared
/// registry file); this function exists so the Rust reader recognizes
/// and accepts that marker exactly as the Python validator does.
/// Mirrors `narration-sidecar/managed_output_store.py`'s
/// `_row_is_migrated_legacy_job` exactly -- both languages must agree.
fn row_is_migrated_legacy_job(row_obj: &serde_json::Map<String, serde_json::Value>) -> bool {
    row_obj.get("kind").and_then(|v| v.as_str()) == Some("job")
        && row_obj.get("migrated_from_legacy").and_then(|v| v.as_bool()) == Some(true)
        && !row_obj.contains_key("transaction_id")
}

fn row_identity(row: &serde_json::Value, version: u64) -> (Option<String>, Option<String>) {
    let _ = version; // kept for call-site compatibility; shape decides now.
    if row_is_legacy_shaped(row) {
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
        if row_is_legacy_shaped(row) {
            // Fix round 30 (blocker): a legacy v1-shaped row is
            // validated under the v1 field rules by its OWN shape,
            // never by the document's top-level version -- this is
            // what lets a pre-existing v1 row keep validating even
            // after the Python sidecar's `publish_output` bumps the
            // document to version 2 to add a new row alongside it.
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
            // Fix round 31 (P1): transaction_id is required for every
            // kind-present row EXCEPT the one explicit, narrowly-defined
            // migrated-legacy-job shape (see `row_is_migrated_legacy_job`)
            // -- never inferred from mere absence on a current row. This
            // closes the FR30 regression: a modern row (especially any
            // kind="pptx" row) with its transaction_id removed, emptied,
            // or set to explicit null is now rejected outright (HOLD),
            // never silently downgraded to the weaker legacy access
            // policy in `check_access_locked`. Both a missing value and
            // an explicit JSON null are rejected identically -- no
            // leniency for either shape.
            if row_is_migrated_legacy_job(row_obj) {
                if row_obj.contains_key("transaction_id") {
                    errors.push(format!(
                        "{where_}.transaction_id must be absent on a migrated-legacy row (never fabricated)"
                    ));
                }
                for field in ["job_id", "output_file", "output_sha256"] {
                    if row_obj
                        .get(field)
                        .and_then(|v| v.as_str())
                        .is_none_or(|s| s.is_empty())
                    {
                        errors.push(format!(
                            "{where_}.{field} is required on a migrated-legacy row"
                        ));
                    }
                }
            } else {
                match row_obj.get("transaction_id").and_then(|v| v.as_str()) {
                    Some(s) if !s.is_empty() => {}
                    _ => errors.push(format!(
                        "{where_}.transaction_id is required and must be a non-empty string"
                    )),
                }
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
    let _ = version; // kept for call-site compatibility; shape decides now.
    if row_is_legacy_shaped(row) {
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

/// Digest of the enrollment artifact inference will consume, under
/// the shared identity contract (see [`ENROLLMENT_MODEL_ID`]).
///
/// Strict (new work): wrong engine, a declared path that is not
/// exactly the contained [`ENROLLMENT_ARTIFACT_NAME`], an absent/empty
/// artifact, and a missing/mismatched recorded digest all error with
/// a re-enroll disposition — the receipt can never attest different
/// (or no) bytes than inference loads.
///
/// Legacy verification only (`allow_legacy`, reached solely from
/// [`check_authorization`] with a pre-contract snapshot): the declared
/// artifact must still be a contained relative path inside the
/// presenter dir; its live digest (or `None` when absent, exactly as
/// the legacy snapshot recorded) is returned for comparison. A
/// non-contained declared path errors even here — playback never
/// follows an escaping path.
fn enrollment_artifact_digest(
    presenter_dir: &Path,
    presenter_id: &str,
    enrollment: &serde_json::Value,
    allow_legacy: bool,
) -> Result<Option<String>, String> {
    let model_id = enrollment.get("model_id").and_then(|v| v.as_str());
    let declared = enrollment
        .get("speaker_embedding_path")
        .and_then(|v| v.as_str());
    if allow_legacy && model_id != Some(ENROLLMENT_MODEL_ID) {
        let Some(declared) = declared.filter(|d| !d.is_empty()) else {
            // Absent/null/empty declared path: the legacy snapshot
            // recorded a null digest; return None for comparison. A
            // non-string declared value is not a contained path.
            if enrollment
                .get("speaker_embedding_path")
                .is_some_and(|v| !v.is_null() && !v.is_string())
            {
                return Err(format!(
                    "enrollment_artifact_mismatch for presenter {presenter_id:?}: \
                     legacy speaker_embedding_path is not a contained relative path"
                ));
            }
            return Ok(None);
        };
        let rel = Path::new(declared);
        let escapes = rel.is_absolute()
            || rel.components().any(|c| {
                matches!(
                    c,
                    std::path::Component::ParentDir
                        | std::path::Component::RootDir
                        | std::path::Component::Prefix(_)
                )
            });
        if escapes {
            return Err(format!(
                "enrollment_artifact_mismatch for presenter {presenter_id:?}: \
                 legacy speaker_embedding_path {declared:?} escapes the presenter directory"
            ));
        }
        let artifact = presenter_dir.join(rel);
        if !artifact.is_file() {
            return Ok(None);
        }
        let resolved_dir = presenter_dir
            .canonicalize()
            .map_err(|e| format!("cannot resolve presenter directory: {e}"))?;
        let resolved = artifact
            .canonicalize()
            .map_err(|e| format!("cannot resolve enrollment artifact: {e}"))?;
        if !resolved.starts_with(&resolved_dir) {
            return Err(format!(
                "enrollment_artifact_mismatch for presenter {presenter_id:?}: \
                 legacy speaker_embedding_path {declared:?} resolves outside the \
                 presenter directory"
            ));
        }
        return sha256_file_hex(&resolved).map(Some);
    }
    if model_id != Some(ENROLLMENT_MODEL_ID) {
        return Err(format!(
            "enrollment_wrong_engine for presenter {presenter_id:?}: enrollment \
             model_id {model_id:?} is not {ENROLLMENT_MODEL_ID:?} — re-enroll the \
             presenter with the current engine before synthesizing \
             (already-registered takes remain playable under the legacy policy)"
        ));
    }
    if declared != Some(ENROLLMENT_ARTIFACT_NAME) {
        return Err(format!(
            "enrollment_artifact_mismatch for presenter {presenter_id:?}: declared \
             speaker_embedding_path {declared:?} does not name the enrollment \
             artifact inference consumes ({ENROLLMENT_ARTIFACT_NAME:?} in the \
             presenter directory) — re-enroll the presenter"
        ));
    }
    let artifact = presenter_dir.join(ENROLLMENT_ARTIFACT_NAME);
    if !artifact.is_file() {
        return Err(format!(
            "enrollment_artifact_missing for presenter {presenter_id:?}: \
             {ENROLLMENT_ARTIFACT_NAME} is absent from the presenter directory \
             — re-enroll the presenter"
        ));
    }
    // Containment of the RESOLVED path: a symlink/junction named
    // conditionals.pt that points outside the presenter dir is not
    // the contained artifact, whatever bytes it reaches.
    let resolved_dir = presenter_dir
        .canonicalize()
        .map_err(|e| format!("cannot resolve presenter directory: {e}"))?;
    let resolved = artifact
        .canonicalize()
        .map_err(|e| format!("cannot resolve enrollment artifact: {e}"))?;
    if resolved.parent() != Some(resolved_dir.as_path())
        || resolved.file_name().and_then(|n| n.to_str()) != Some(ENROLLMENT_ARTIFACT_NAME)
    {
        return Err(format!(
            "enrollment_artifact_mismatch for presenter {presenter_id:?}: \
             {ENROLLMENT_ARTIFACT_NAME} resolves outside the presenter directory \
             — re-enroll the presenter"
        ));
    }
    let data = fs::read(&resolved)
        .map_err(|e| format!("cannot read enrollment artifact: {e}"))?;
    if data.is_empty() {
        return Err(format!(
            "enrollment_artifact_missing for presenter {presenter_id:?}: \
             {ENROLLMENT_ARTIFACT_NAME} is empty — re-enroll the presenter"
        ));
    }
    let digest = sha256_hex(&data);
    let recorded = enrollment
        .get("speaker_embedding_sha256")
        .and_then(|v| v.as_str());
    match recorded {
        Some(r) if is_sha256_hex(r) => {
            if r != digest {
                return Err(format!(
                    "enrollment_artifact_digest_mismatch for presenter \
                     {presenter_id:?}: {ENROLLMENT_ARTIFACT_NAME} bytes do not \
                     match the digest recorded at enrollment — the artifact was \
                     replaced; re-enroll the presenter"
                ));
            }
        }
        _ => {
            return Err(format!(
                "enrollment_artifact_digest_missing for presenter {presenter_id:?}: \
                 enrollment record carries no valid speaker_embedding_sha256 for \
                 {ENROLLMENT_ARTIFACT_NAME} (legacy record) — re-enroll the \
                 presenter so the artifact identity is recorded"
            ));
        }
    }
    Ok(Some(digest))
}

fn capture_authorization_inner(
    root: &Path,
    presenter_id: &str,
    allow_legacy: bool,
) -> Result<serde_json::Value, String> {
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
    let embedding_sha =
        enrollment_artifact_digest(&presenter_dir, presenter_id, &enrollment, allow_legacy)?;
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

/// Capture the exact qualified authorization identity for a presenter
/// at dispatch/start. Same snapshot shape as the Python store. Fails
/// closed when consent is missing/revoked, the scope lacks "voice",
/// the consent artifact hash does not match, enrollment is
/// missing/inactive/wrong-engine/mismatched/non-contained, the
/// enrollment artifact or its recorded digest is missing or
/// mismatched, or any identity file is corrupt. Only an active
/// Chatterbox enrollment declaring exactly the contained
/// `conditionals.pt` inference consumes may be captured (see
/// [`ENROLLMENT_MODEL_ID`]).
pub fn capture_authorization(root: &Path, presenter_id: &str) -> Result<serde_json::Value, String> {
    capture_authorization_inner(root, presenter_id, false)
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
const DEFINITIVE_AUTHORIZATION_MISMATCH: [&str; 7] = [
    "consent_revoked",
    "consent scope",
    "consent_hash_mismatch",
    "enrollment not active",
    // The live enrollment definitively is not the bound identity: a
    // different engine, a declared artifact inference does not
    // consume, or artifact bytes replaced since enrollment. (A merely
    // ABSENT artifact/digest record is unavailable, not definitive:
    // quarantine and preserve evidence, never delete on it.)
    "enrollment_wrong_engine",
    "enrollment_artifact_mismatch",
    "enrollment_artifact_digest_mismatch",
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
    // A snapshot whose model_id is not the current engine could only
    // have been captured before the artifact-identity contract: verify
    // it under the legacy rules so already-registered takes stay
    // playable (and in-flight recovery can finish) while consent and
    // the legacy identity still hold. New captures never take this
    // path.
    let allow_legacy = snapshot.get("model_id").and_then(|v| v.as_str())
        != Some(ENROLLMENT_MODEL_ID);
    let current = match capture_authorization_inner(root, presenter_id, allow_legacy) {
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

// --- FR6/P1.2 test seam: audit-filesystem failure injection --------
// Production code always performs the real operation. Under
// `cfg(test)` a per-root injected failure count makes the next N
// audit write/sync operations fail with a synthetic error instead,
// so the complete-write-then-sync-failure path is exercisable
// without chmod/chattr (unusable in this VM: root defeats chmod,
// overlayfs rejects chattr +i). Keyed by root so parallel tests —
// each in its own temp dir — cannot consume each other's
// injections. A counter is consumed by the next audit operation
// of that kind, whatever it is.
#[cfg(test)]
#[derive(Default)]
struct AuditFsFailures {
    sync: usize,
    dir_sync: usize,
    write: usize,
}

#[cfg(test)]
static INJECTED_AUDIT_FS_FAILURES: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<std::path::PathBuf, AuditFsFailures>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

#[cfg(test)]
pub(crate) fn inject_audit_sync_failures(root: &Path, n: usize) {
    let mut m = INJECTED_AUDIT_FS_FAILURES.lock().unwrap();
    m.entry(root.to_path_buf()).or_default().sync += n;
}

#[cfg(test)]
pub(crate) fn inject_audit_dir_sync_failures(root: &Path, n: usize) {
    let mut m = INJECTED_AUDIT_FS_FAILURES.lock().unwrap();
    m.entry(root.to_path_buf()).or_default().dir_sync += n;
}

#[cfg(test)]
pub(crate) fn inject_audit_write_failures(root: &Path, n: usize) {
    let mut m = INJECTED_AUDIT_FS_FAILURES.lock().unwrap();
    m.entry(root.to_path_buf()).or_default().write += n;
}

#[cfg(test)]
pub(crate) fn clear_injected_audit_fs_failures(root: &Path) {
    let mut m = INJECTED_AUDIT_FS_FAILURES.lock().unwrap();
    m.remove(root);
}

#[cfg(test)]
fn take_audit_fs_failure(root: &Path, kind: &str) -> bool {
    let mut m = INJECTED_AUDIT_FS_FAILURES.lock().unwrap();
    let Some(f) = m.get_mut(root) else {
        return false;
    };
    let slot = match kind {
        "sync" => &mut f.sync,
        "dir_sync" => &mut f.dir_sync,
        "write" => &mut f.write,
        _ => return false,
    };
    if *slot > 0 {
        *slot -= 1;
        true
    } else {
        false
    }
}

#[cfg(not(test))]
fn take_audit_fs_failure(_root: &Path, _kind: &str) -> bool {
    false
}

/// Audit file sync through the test seam: the real `sync_all`
/// unless an injected failure is pending for this root.
fn audit_sync_file(root: &Path, f: &std::fs::File) -> std::io::Result<()> {
    if take_audit_fs_failure(root, "sync") {
        return Err(std::io::Error::other(
            "injected audit sync failure (test seam)",
        ));
    }
    f.sync_all()
}

/// Audit directory sync through the test seam: the real open +
/// `sync_all` unless an injected directory-sync failure is
/// pending for this root.
fn audit_sync_dir(root: &Path, dir: &Path) -> std::io::Result<()> {
    if take_audit_fs_failure(root, "dir_sync") {
        return Err(std::io::Error::other(
            "injected audit directory sync failure (test seam)",
        ));
    }
    open_dir_for_sync(dir)?.sync_all()
}

/// Open a directory for syncing. On Unix a directory opens like a
/// file; on Windows it needs FILE_FLAG_BACKUP_SEMANTICS, without
/// which an ordinary open fails with ERROR_ACCESS_DENIED. The
/// handle is read-only: syncing a directory commits its entries,
/// it never writes through the handle.
/// FR7/P1.1 — the Windows leg of the durability proof: without
/// this flag the directory sync (and therefore every
/// certification) fails on Windows instead of silently passing.
#[cfg(windows)]
fn open_dir_for_sync(dir: &Path) -> std::io::Result<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    // FILE_FLAG_BACKUP_SEMANTICS (0x02000000): required to open a
    // directory handle on Windows.
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    // Real-Windows evidence (2026-12-02 battery) proved the
    // read-only open wrong: FlushFileBuffers on a directory handle
    // fails with ERROR_ACCESS_DENIED unless the handle also carries
    // write access, same as the file leg in `open_audit_log_for_sync`.
    // The handle is still never written through — sync_all() commits
    // entries, nothing else does.
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(dir)
}

#[cfg(not(windows))]
fn open_dir_for_sync(dir: &Path) -> std::io::Result<std::fs::File> {
    std::fs::File::open(dir)
}

/// Re-open the audit log for a durability sync. On Unix a
/// read-only handle syncs; on Windows FlushFileBuffers requires
/// write access on the handle, so the reopen is read+write there.
/// The handle is only synced, never written through.
/// FR7/P1.1 — without the write leg, the file-sync leg of the
/// durability proof fails with ERROR_ACCESS_DENIED on Windows
/// instead of proving anything.
#[cfg(windows)]
fn open_audit_log_for_sync(path: &Path) -> std::io::Result<std::fs::File> {
    std::fs::OpenOptions::new().read(true).write(true).open(path)
}

#[cfg(not(windows))]
fn open_audit_log_for_sync(path: &Path) -> std::io::Result<std::fs::File> {
    std::fs::File::open(path)
}

/// Audit file write through the test seam: the real `write_all`
/// unless an injected write failure is pending for this root.
fn audit_write(root: &Path, f: &mut std::fs::File, bytes: &[u8]) -> std::io::Result<()> {
    if take_audit_fs_failure(root, "write") {
        return Err(std::io::Error::other(
            "injected audit write failure (test seam)",
        ));
    }
    f.write_all(bytes)
}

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
    // FR6/P1.2 — framing repair under the lock: a previous append
    // may have written the event bytes but failed before the
    // newline, leaving an unterminated record the strict reader
    // will not certify; the next append would concatenate onto
    // it. If the log exists, is non-empty, and does not end with a
    // newline, terminate the pending line first. A partial line
    // stays torn (counted, never an event); a complete line
    // becomes a framed record.
    let needs_framing_repair = {
        use std::io::Seek;
        match fs::File::open(&path) {
            Ok(mut probe) => match probe.seek(std::io::SeekFrom::End(0)) {
                Ok(0) => false,
                Ok(_) => {
                    let mut last = [0u8; 1];
                    probe.seek(std::io::SeekFrom::End(-1)).is_ok()
                        && probe.read_exact(&mut last).is_ok()
                        && last[0] != b'\n'
                }
                Err(_) => false,
            },
            Err(_) => false,
        }
    };
    let mut f = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("cannot open audit log: {e}"))?;
    if needs_framing_repair {
        audit_write(root, &mut f, b"\n")
            .map_err(|e| format!("cannot append to audit log: {e}"))?;
    }
    audit_write(root, &mut f, text.as_bytes())
        .and_then(|_| audit_write(root, &mut f, b"\n"))
        .and_then(|_| audit_sync_file(root, &f))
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
/// an event. Returns (events, torn_tail). An unreadable audit file
/// reads as empty here (the lenient reader); the acceptance paths
/// use [`read_audit_events_strict`] instead and HOLD on it.
pub fn read_audit_events(root: &Path) -> (Vec<serde_json::Value>, usize) {
    read_audit_events_strict(root).unwrap_or((Vec::new(), 0))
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

// Test-only hook fired by `read_verified_output_bytes_with_timeouts`
// at the exact point between the access gate succeeding and this
// function's own `std::fs::read` of the destination — the window fix
// round 32 (P1) closes. Lets a test deterministically simulate a
// replacement/mutation landing in that window without real threads.
#[cfg(test)]
thread_local! {
    static READ_VERIFIED_OUTPUT_BYTES_TEST_HOOK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        std::cell::RefCell::new(None);
}

#[cfg(test)]
fn set_read_verified_output_bytes_test_hook(hook: impl FnOnce() + 'static) {
    READ_VERIFIED_OUTPUT_BYTES_TEST_HOOK.with(|h| *h.borrow_mut() = Some(Box::new(hook)));
}

/// Read a managed output's bytes under the SAME presenter+registry
/// locks that gate access, with the actual read performed INSIDE that
/// lock scope and the bytes just read re-hashed against the row's
/// authorized content hash before they are returned.
///
/// Fix round 32 (P1, FR31 review): [`preview_output_path`] does every
/// gate check — including its own live `sha256_file_hex` of the
/// destination — under the presenter+registry locks, then returns a
/// bare `PathBuf` after those locks are dropped at function return. A
/// caller that then does its own separate `std::fs::read(&path)` (as
/// `read_narration_take_from_store` did) reads with NO lock held and
/// no further verification: a replacement or mutation of the
/// destination landing in that window is served as if it were the
/// authorized bytes. This function closes that window by never
/// releasing the gate's locks before the read happens, and by binding
/// the RETURNED bytes themselves to the authorized hash — not a
/// second, separate disk read/hash of the path, which would just move
/// the race rather than close it — so even a mutation this function
/// cannot itself prevent (a writer that does not honor the lock) is
/// still caught and refused rather than silently served.
pub fn read_verified_output_bytes(root: &Path, kind: &str, row_id: &str) -> Result<Vec<u8>, String> {
    read_verified_output_bytes_with_timeouts(
        root,
        kind,
        row_id,
        std::time::Duration::from_secs(crate::narration::PRESENTER_LOCK_TIMEOUT_SECS),
        REGISTRY_LOCK_TIMEOUT,
    )
}

/// The timeout-parameterized core of [`read_verified_output_bytes`]:
/// production callers use the defaults; tests prove the fail-closed
/// contention with short timeouts instead of waiting them out.
pub fn read_verified_output_bytes_with_timeouts(
    root: &Path,
    kind: &str,
    row_id: &str,
    presenter_timeout: std::time::Duration,
    registry_timeout: std::time::Duration,
) -> Result<Vec<u8>, String> {
    if kind != "job" && kind != "pptx" {
        return Err(format!("unknown kind {kind:?}"));
    }
    // Hint read (unlocked): learn which presenter lock to take. Never
    // trusted for the decision — everything below re-reads and
    // revalidates under both locks, exactly as preview_output_path does.
    let hint_doc = read_registry(root)?;
    let hint_row = find_row(&hint_doc, kind, row_id)
        .ok_or_else(|| format!("no registry row for ({kind}, {row_id})"))?;
    let presenter_id = hint_row
        .get("presenter_id")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if presenter_id.is_empty() {
        return Err(format!(
            "registry row for ({kind}, {row_id}) has no presenter — refusing read"
        ));
    }
    let _plock = crate::narration::acquire_presenter_lock_with_timeout(
        root,
        presenter_id,
        presenter_timeout,
    )?;
    let _rlock = acquire_registry_lock_with_timeout(root, registry_timeout)?;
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
            "registry row presenter changed during the read gate for ({kind}, {row_id}) — refusing read"
        ));
    }
    let version = doc
        .get("version")
        .and_then(|v| v.as_u64())
        .unwrap_or(REGISTRY_SCHEMA_VERSION);
    let expected_hash = row_content_hash(row, version);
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
    #[cfg(test)]
    READ_VERIFIED_OUTPUT_BYTES_TEST_HOOK.with(|h| {
        if let Some(hook) = h.borrow_mut().take() {
            hook();
        }
    });
    // The read happens HERE, still inside the lock scope held by
    // `_plock`/`_rlock` above: nothing in this function drops them
    // before the bytes are in hand.
    let bytes = std::fs::read(&path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    let live_hash = sha256_hex(&bytes);
    if Some(live_hash.as_str()) != expected_hash.as_deref() {
        return Err(format!(
            "managed output for ({kind}, {row_id}) bytes changed during the read gate — refusing to serve"
        ));
    }
    Ok(bytes)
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

/// SHA-256 hex of in-memory bytes (the file variant is
/// [`sha256_file_hex`]).
fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// Exact bytes the store writes for a JSON value: pretty-printed
/// plus a trailing newline — the atomic writer's format
/// ([`atomic_write_json`]). Every receipt/manifest/intent byte
/// hash in this section is over exactly these bytes.
fn acceptance_json_bytes(value: &serde_json::Value) -> Result<Vec<u8>, String> {
    let mut text = serde_json::to_string_pretty(value)
        .map_err(|e| format!("cannot encode JSON: {e}"))?;
    text.push('\n');
    Ok(text.into_bytes())
}

/// The acceptance-intent file for one (kind, row_id): the durable
/// record of the EXACT receipt + manifest bytes of an in-flight
/// acceptance, persisted before any receipt/manifest write so a
/// crash at any point can be recovered byte-identically (never by
/// re-running the callback with new timestamps). One file per
/// (kind, row_id); a superseding uncommitted intent overwrites it.
/// The file is a RECOVERY record, not a commit: only the audit
/// event commits.
pub(crate) fn acceptance_intent_path(root: &Path, kind: &str, row_id: &str) -> PathBuf {
    let safe: String = row_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    root.join("acceptance-intents")
        .join(format!("{kind}__{safe}.json"))
}

/// Build the acceptance-intent document for a candidate decision:
/// the decision digest, the SHA-256 of the exact receipt/manifest
/// bytes the store will write, and those bytes themselves (as
/// strings, so a restore is byte-identical by construction).
pub(crate) fn build_acceptance_intent(
    kind: &str,
    row_id: &str,
    transaction_id: &str,
    output_sha256: &str,
    receipt: &serde_json::Value,
    manifest: Option<&serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let receipt_bytes = acceptance_json_bytes(receipt)?;
    let (manifest_json, manifest_sha) = match manifest {
        Some(m) => {
            let b = acceptance_json_bytes(m)?;
            (
                serde_json::Value::String(
                    String::from_utf8(b.clone())
                        .map_err(|e| format!("manifest bytes are not UTF-8: {e}"))?,
                ),
                sha256_hex(&b),
            )
        }
        None => (serde_json::Value::Null, String::new()),
    };
    Ok(serde_json::json!({
        "version": 1,
        "kind": kind,
        "row_id": row_id,
        "transaction_id": transaction_id,
        "output_sha256": output_sha256,
        "receipt_digest": acceptance_decision_digest(receipt),
        "receipt_sha256": sha256_hex(&receipt_bytes),
        "manifest_sha256": manifest_sha,
        "receipt_json": String::from_utf8(receipt_bytes)
            .map_err(|e| format!("receipt bytes are not UTF-8: {e}"))?,
        "manifest_json": manifest_json,
    }))
}

/// Persist an acceptance intent (atomic write; the parent
/// directory is created).
pub(crate) fn write_acceptance_intent(
    root: &Path,
    kind: &str,
    row_id: &str,
    intent: &serde_json::Value,
) -> Result<(), String> {
    atomic_write_json(&acceptance_intent_path(root, kind, row_id), intent)
}

/// A validated acceptance intent: the exact committed-candidate
/// bytes, with the hashes the audit event must agree with.
pub(crate) struct AcceptanceIntent {
    pub transaction_id: String,
    pub output_sha256: String,
    pub receipt_digest: String,
    pub receipt_sha256: String,
    pub manifest_sha256: String,
    pub receipt: serde_json::Value,
    pub receipt_bytes: Vec<u8>,
    pub manifest_bytes: Option<Vec<u8>>,
}

/// The outcome of reading an acceptance intent: absent (no
/// in-flight acceptance), validated, or corrupt. Corrupt is a
/// HOLD, never a silent absence: the file may hold the only
/// record of the committed bytes.
pub(crate) enum AcceptanceIntentRead {
    Absent,
    Ok(AcceptanceIntent),
    Corrupt(String),
}

/// Read + strictly validate the acceptance intent for (kind,
/// row_id). The stored bytes must re-serialize to exactly the
/// stored strings and hash to the stored hashes, and the receipt
/// must digest to the stored decision digest — an intent that
/// fails any of these cannot certify a restore.
pub(crate) fn read_acceptance_intent(
    root: &Path,
    kind: &str,
    row_id: &str,
) -> AcceptanceIntentRead {
    let path = acceptance_intent_path(root, kind, row_id);
    let raw = match fs::read(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return AcceptanceIntentRead::Absent
        }
        Err(e) => {
            return AcceptanceIntentRead::Corrupt(format!(
                "cannot read {}: {e}",
                path.display()
            ))
        }
    };
    let value: serde_json::Value = match serde_json::from_slice(&raw) {
        Ok(v) => v,
        Err(e) => {
            return AcceptanceIntentRead::Corrupt(format!(
                "intent {} is not valid JSON: {e}",
                path.display()
            ))
        }
    };
    let corrupt = |why: &str| {
        AcceptanceIntentRead::Corrupt(format!("intent {}: {why}", path.display()))
    };
    let Some(obj) = value.as_object() else {
        return corrupt("must be a JSON object");
    };
    if obj.get("version").and_then(|v| v.as_u64()) != Some(1) {
        return corrupt("version must be 1");
    }
    if obj.get("kind").and_then(|v| v.as_str()) != Some(kind) {
        return corrupt("kind does not match the intent path");
    }
    if obj.get("row_id").and_then(|v| v.as_str()) != Some(row_id) {
        return corrupt("row_id does not match the intent path");
    }
    let Some(transaction_id) = obj
        .get("transaction_id")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
    else {
        return corrupt("transaction_id is required");
    };
    let Some(output_sha256) = obj
        .get("output_sha256")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
    else {
        return corrupt("output_sha256 is required");
    };
    let is_hex64 = |v: Option<&serde_json::Value>| {
        v.and_then(|x| x.as_str())
            .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
    };
    if !is_hex64(obj.get("receipt_digest")) {
        return corrupt("receipt_digest must be a 64-hex string");
    }
    if !is_hex64(obj.get("receipt_sha256")) {
        return corrupt("receipt_sha256 must be a 64-hex string");
    }
    let receipt_digest = obj["receipt_digest"].as_str().unwrap().to_string();
    let receipt_sha256 = obj["receipt_sha256"].as_str().unwrap().to_string();
    let Some(receipt_json) = obj.get("receipt_json").and_then(|v| v.as_str()) else {
        return corrupt("receipt_json is required");
    };
    let receipt: serde_json::Value = match serde_json::from_str(receipt_json) {
        Ok(v) => v,
        Err(e) => return corrupt(&format!("receipt_json is not valid JSON: {e}")),
    };
    let receipt_bytes = match acceptance_json_bytes(&receipt) {
        Ok(b) => b,
        Err(e) => return corrupt(&format!("receipt_json cannot be re-encoded: {e}")),
    };
    if receipt_bytes != receipt_json.as_bytes() {
        return corrupt("receipt_json is not the canonical pretty bytes");
    }
    if sha256_hex(&receipt_bytes) != receipt_sha256 {
        return corrupt("receipt bytes do not hash to receipt_sha256");
    }
    if acceptance_decision_digest(&receipt) != receipt_digest {
        return corrupt("receipt does not digest to receipt_digest");
    }
    let manifest_sha256 = match obj.get("manifest_sha256") {
        Some(serde_json::Value::String(s)) => s.clone(),
        _ => String::new(),
    };
    let manifest_bytes = match obj.get("manifest_json") {
        Some(serde_json::Value::Null) | None => {
            if !manifest_sha256.is_empty() {
                return corrupt("manifest_sha256 must be empty without a manifest");
            }
            None
        }
        Some(serde_json::Value::String(text)) => {
            if !is_hex64(obj.get("manifest_sha256")) {
                return corrupt("manifest_sha256 must be a 64-hex string with a manifest");
            }
            let parsed: serde_json::Value = match serde_json::from_str(text) {
                Ok(v) => v,
                Err(e) => {
                    return corrupt(&format!("manifest_json is not valid JSON: {e}"));
                }
            };
            let bytes = match acceptance_json_bytes(&parsed) {
                Ok(b) => b,
                Err(e) => {
                    return corrupt(&format!("manifest_json cannot be re-encoded: {e}"));
                }
            };
            if bytes != text.as_bytes() {
                return corrupt("manifest_json is not the canonical pretty bytes");
            }
            if sha256_hex(&bytes) != manifest_sha256 {
                return corrupt("manifest bytes do not hash to manifest_sha256");
            }
            Some(bytes)
        }
        Some(_) => return corrupt("manifest_json must be a string or null"),
    };
    AcceptanceIntentRead::Ok(AcceptanceIntent {
        transaction_id,
        output_sha256,
        receipt_digest,
        receipt_sha256,
        manifest_sha256,
        receipt,
        receipt_bytes,
        manifest_bytes,
    })
}

/// Read the audit log strictly: an audit file that exists but
/// cannot be read is an unreadable history (HOLD), not an empty
/// one. A missing file is an empty history.
fn read_audit_events_strict(root: &Path) -> Result<(Vec<serde_json::Value>, usize), String> {
    let path = root.join("audit").join(AUDIT_FILENAME);
    let raw = match fs::read(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((Vec::new(), 0)),
        Err(e) => {
            return Err(format!(
                "audit log {} is unreadable: {e} — HOLD",
                path.display()
            ))
        }
    };
    let mut events = Vec::new();
    let mut torn = 0;
    // FR6/P1.2 — complete framing is required: a final line with
    // no terminating newline is an unterminated record, never an
    // event, even when its bytes parse as complete JSON (a newline
    // write that never landed). It counts torn, so every strict
    // consumer HOLDs on it instead of certifying it — and the next
    // append repairs the framing under the lock (see
    // `append_audit_locked`) instead of concatenating onto it.
    let framed = raw.is_empty() || raw[raw.len() - 1] == b'\n';
    let segments: Vec<&[u8]> = raw.split(|b| *b == b'\n').collect();
    let last = segments.len().saturating_sub(1);
    for (idx, line) in segments.iter().enumerate() {
        if line.iter().all(|b| b.is_ascii_whitespace()) {
            continue;
        }
        if idx == last && !framed {
            torn += 1;
            continue;
        }
        match serde_json::from_slice::<serde_json::Value>(line) {
            Ok(v) => events.push(v),
            Err(_) => torn += 1,
        }
    }
    Ok((events, torn))
}

/// The committed `output_accepted` audit event for an acceptance
/// identity, under strict rules: the history must be readable (no
/// torn/malformed lines), every matching event must carry the full
/// binding (decision digest + receipt-bytes hash), and all matching
/// events must agree. Anything else is a HOLD, never a
/// latest-match-wins guess. Legacy events (no digest/hash) HOLD
/// explicitly — a decision is never certified by verdict/names
/// alone, and there is no independently bound migration for them.
/// Returns Ok(None) when no event matches the identity (nothing
/// committed yet). Events for other publications (a different
/// transaction or output hash) are other history, not a conflict.
fn strict_accepted_history(
    events: &[serde_json::Value],
    torn: usize,
    identity: &AcceptanceIdentity,
) -> Result<Option<serde_json::Value>, String> {
    if torn > 0 {
        return Err(format!(
            "audit log has {torn} torn/malformed line(s) — HOLD: reconcile the audit log by hand before accepting ({}, {})",
            identity.kind, identity.row_id
        ));
    }
    let matching: Vec<&serde_json::Value> = events
        .iter()
        .filter(|e| {
            e.get("event").and_then(|v| v.as_str()) == Some("output_accepted")
                && e.get("job_id").and_then(|v| v.as_str())
                    == Some(identity.row_id.as_str())
                && e.get("transaction_id").and_then(|v| v.as_str())
                    == Some(identity.transaction_id.as_str())
                && e.get("output_sha256").and_then(|v| v.as_str())
                    == Some(identity.output_sha256.as_str())
                && e.get("kind")
                    .and_then(|v| v.as_str())
                    .map_or(true, |k| k == identity.kind)
        })
        .collect();
    // Conflicting digests among the matching events: ambiguous.
    let mut digests: Vec<&str> = matching
        .iter()
        .filter_map(|e| e.get("receipt_digest").and_then(|v| v.as_str()))
        .collect();
    digests.sort_unstable();
    digests.dedup();
    if digests.len() > 1 {
        return Err(format!(
            "conflicting output_accepted events for ({}, {}) — HOLD: the audit history records different decisions for one publication",
            identity.kind, identity.row_id
        ));
    }
    // Every matching event must carry the full binding.
    for e in &matching {
        let digest_ok = e
            .get("receipt_digest")
            .and_then(|v| v.as_str())
            .is_some_and(|d| d.len() == 64);
        let receipt_ok = e
            .get("receipt_sha256")
            .and_then(|v| v.as_str())
            .is_some_and(|h| h.len() == 64);
        if !digest_ok || !receipt_ok {
            return Err(format!(
                "legacy output_accepted event for ({}, {}) lacks the decision digest / receipt-bytes hash — HOLD: a legacy decision is never certified by verdict/names alone",
                identity.kind, identity.row_id
            ));
        }
        // FR7/P1.2 — a job acceptance always records its exact
        // manifest SHA256: a job event without one, or with a
        // malformed one, is not this acceptance and HOLDs. No
        // healing from unbound intent: the hash is part of the
        // binding, not an optional annotation. The pptx kind
        // carries no manifest, so the rule does not apply to it.
        if identity.kind == "job" && !manifest_hash_valid(e) {
            return Err(format!(
                "output_accepted event for ({}, {}) lacks a valid manifest SHA256 — HOLD: a job acceptance is never certified without its exact manifest hash",
                identity.kind, identity.row_id
            ));
        }
    }
    // Manifest hashes must agree when present.
    let mut manifest_hashes: Vec<&str> = matching
        .iter()
        .filter_map(|e| e.get("manifest_sha256").and_then(|v| v.as_str()))
        .collect();
    manifest_hashes.sort_unstable();
    manifest_hashes.dedup();
    if manifest_hashes.len() > 1 {
        return Err(format!(
            "conflicting manifest hashes for ({}, {}) — HOLD: the audit history disagrees about the committed manifest",
            identity.kind, identity.row_id
        ));
    }
    Ok(matching.last().cloned().cloned())
}

/// One pre-callback acceptance file: absent, present with exact
/// bytes, or present-but-unreadable. Unreadable is NEVER collapsed
/// into absent: an unreadable file is a HOLD, never an invitation
/// to overwrite blind.
enum SnapshotFile {
    Absent,
    Present(Vec<u8>),
    Unreadable(String),
}

/// The pre-callback acceptance files. A failed acceptance restores
/// them — CHECKED, never silent: a restore that cannot verify the
/// files are back to their pre-callback bytes fails the command
/// loudly. Only meaningful for the "job" kind (the pptx kind has
/// no job directory, so both files are Absent).
struct AcceptanceSnapshot {
    receipt: SnapshotFile,
    manifest: SnapshotFile,
}

impl AcceptanceSnapshot {
    fn capture(job_dir: &Path) -> Self {
        let read = |name: &str| -> SnapshotFile {
            if job_dir.as_os_str().is_empty() {
                return SnapshotFile::Absent;
            }
            match fs::read(job_dir.join(name)) {
                Ok(b) => SnapshotFile::Present(b),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => SnapshotFile::Absent,
                Err(e) => SnapshotFile::Unreadable(format!("cannot read {name}: {e}")),
            }
        };
        AcceptanceSnapshot {
            receipt: read("acceptance.json"),
            manifest: read("render-manifest.json"),
        }
    }

    /// The first unreadable file, if any — the caller HOLDs before
    /// the callback runs.
    fn unreadable(&self) -> Option<String> {
        for (name, file) in [
            ("acceptance.json", &self.receipt),
            ("render-manifest.json", &self.manifest),
        ] {
            if let SnapshotFile::Unreadable(why) = file {
                return Some(format!("{name} is unreadable ({why}) — HOLD"));
            }
        }
        None
    }

    /// Restore both files to their pre-callback bytes, CHECKED: a
    /// file that already holds the snapshot bytes is left untouched
    /// (zero writes on a refusal when nothing changed); a written
    /// file is fsynced and read back and compared; a removed file
    /// is verified absent. Any failure — including a snapshot file
    /// that was unreadable at capture — is an Err, never a silent
    /// best-effort. The caller reports the restore failure
    /// alongside the original failure.
    fn restore_checked(&self, job_dir: &Path) -> Result<(), String> {
        if job_dir.as_os_str().is_empty() {
            return Ok(());
        }
        self.restore_one(job_dir, "acceptance.json", &self.receipt)?;
        self.restore_one(job_dir, "render-manifest.json", &self.manifest)?;
        Ok(())
    }

    fn restore_one(
        &self,
        job_dir: &Path,
        name: &str,
        file: &SnapshotFile,
    ) -> Result<(), String> {
        let path = job_dir.join(name);
        match file {
            SnapshotFile::Absent => {
                if path.exists() {
                    remove_file_verified(&path)?;
                }
                Ok(())
            }
            SnapshotFile::Present(bytes) => {
                if let Ok(current) = fs::read(&path) {
                    if current == *bytes {
                        return Ok(()); // already the snapshot bytes: zero writes
                    }
                }
                write_bytes_verified(&path, bytes).map_err(|e| {
                    format!("cannot restore {name} during acceptance restore: {e}")
                })?;
                Ok(())
            }
            SnapshotFile::Unreadable(why) => Err(format!(
                "{name} was unreadable before the callback ({why}) — cannot restore it, HOLD"
            )),
        }
    }
}

/// One file's read state: present with exact bytes, absent, or
/// present-but-unreadable. Unreadable is never collapsed into
/// absent.
enum FileState {
    Present(Vec<u8>),
    Absent,
    Unreadable(String),
}

fn read_file_state(path: &Path) -> FileState {
    match fs::read(path) {
        Ok(b) => FileState::Present(b),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => FileState::Absent,
        Err(e) => FileState::Unreadable(format!("{e}")),
    }
}

/// Write exact bytes to a path (tmp file + fsync + rename, the
/// atomic writer's discipline for raw bytes) and verify by
/// read-back. A write that cannot be verified is an error, never
/// a silent partial.
fn write_bytes_verified(path: &Path, bytes: &[u8]) -> Result<(), String> {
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
    {
        let mut f = fs::File::create(&tmp)
            .map_err(|e| format!("cannot create {}: {e}", tmp.display()))?;
        f.write_all(bytes)
            .and_then(|_| f.sync_all())
            .map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
    }
    fs::rename(&tmp, path)
        .map_err(|e| format!("cannot replace {}: {e}", path.display()))?;
    let back = fs::read(path)
        .map_err(|e| format!("cannot verify {} after write: {e}", path.display()))?;
    if back != bytes {
        return Err(format!(
            "{} does not hold the written bytes after write",
            path.display()
        ));
    }
    Ok(())
}

/// Remove a file and verify it is gone. A missing file is already
/// gone (Ok). A removal that cannot be verified is an error.
fn remove_file_verified(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => {
            return Err(format!("cannot remove {}: {e}", path.display()));
        }
    }
    if path.exists() {
        return Err(format!("{} still exists after removal", path.display()));
    }
    Ok(())
}

/// The render manifest with the acceptance attachment for a
/// receipt: the verified manifest's fields preserved, plus the
/// verdict + receipt path. The store — not the callback — owns
/// this attachment, so the manifest a consumer reads is always
/// the one the store committed.
fn manifest_with_receipt_attachment(
    render_manifest: &serde_json::Value,
    receipt: &serde_json::Value,
) -> serde_json::Value {
    let mut manifest = render_manifest.clone();
    manifest["acceptance_receipt"] = receipt
        .get("verdict")
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    manifest["acceptance_receipt_path"] =
        serde_json::Value::String("acceptance.json".to_string());
    manifest
}

/// The `output_accepted` audit event for a decision: the immutable
/// identity + decision digest + the SHA-256 of the EXACT receipt
/// bytes committed (+ the manifest bytes hash for jobs). The audit
/// binds the committed bytes separately from the decision digest:
/// the digest says WHAT was decided, the hashes say WHICH bytes
/// were committed.
fn acceptance_audit_event(
    kind: &str,
    row_id: &str,
    identity: &AcceptanceIdentity,
    receipt: &serde_json::Value,
    digest: &str,
    receipt_sha256: &str,
    manifest_sha256: &str,
) -> serde_json::Value {
    let mut event = serde_json::json!({
        "event": "output_accepted",
        "kind": kind,
        "job_id": row_id,
        "transaction_id": identity.transaction_id,
        "output_sha256": identity.output_sha256,
        "receipt_digest": digest,
        "receipt_sha256": receipt_sha256,
        "verdict": receipt.get("verdict").and_then(|v| v.as_str()).unwrap_or(""),
        "presenter_by": receipt.get("presenter_by").and_then(|v| v.as_str()).unwrap_or(""),
        "reviewer_by": receipt.get("reviewer_by").and_then(|v| v.as_str()).unwrap_or(""),
    });
    if kind == "job" {
        event["manifest_sha256"] = serde_json::Value::String(manifest_sha256.to_string());
    }
    event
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
/// acceptance is COMMITTED and its artifacts VERIFY: a strict-clean
/// `output_accepted` audit event for the row's CURRENT publication
/// identity, the receipt file holding exactly the bytes the event's
/// `receipt_sha256` binds (hash + decision digest + authorization
/// vs the row), and the manifest carrying the attachment for THIS
/// receipt (verdict + path + manifest hash). For the pptx kind
/// there is no receipt file; the acceptance intent must agree with
/// the event. Anything else — receipt without audit, audit without
/// verified artifacts, corrupted/tampered receipt or manifest — is
/// NOT an acceptance: partial acceptance is denied, never inferred.
/// This is the ONLY consumer query for "was this output accepted":
/// acceptance.json and the render manifest's `acceptance_receipt`
/// field are display hints, never signals. Returns the recorded
/// audit event (verdict, digest, identity).
pub fn accepted_decision(root: &Path, kind: &str, row_id: &str) -> Option<serde_json::Value> {
    if kind != "job" && kind != "pptx" {
        return None;
    }
    let _lock = acquire_registry_lock(root).ok()?;
    accepted_decision_locked(root, kind, row_id)
}

/// FR6/P1.2 — durability proof for one audit event. A visible
/// event is not a durable commitment: a write whose sync failed
/// is still readable from the page cache but may vanish on power
/// loss. Before any caller may certify an event as Committed, it
/// must prove, under the registry lock (so no writer can be
/// mid-append while the proof runs): the exact event is present
/// in the strict-read history, its log file syncs successfully,
/// and the audit directory AND the registry root sync
/// successfully (directory durability — the file entry itself
/// must be committed, not just its bytes). A persistent failure
/// of any leg returns the error; the caller then HOLDs (Unknown),
/// preserving intent and artifacts, never certifying the visible
/// event. The syncs run through the audit seam, so injected
/// failures exercise the real call sites.
fn verify_audit_event_durable(
    root: &Path,
    event: &serde_json::Value,
) -> Result<(), String> {
    let (events, torn) = read_audit_events_strict(root)?;
    if torn > 0 {
        return Err(format!("audit log has {torn} torn record(s)"));
    }
    if !events.iter().any(|e| e == event) {
        return Err("audit event not present in the log".to_string());
    }
    let audit_dir = root.join("audit");
    let path = audit_dir.join(AUDIT_FILENAME);
    // FR7/P1.1 — the reopen must carry write access on Windows:
    // FlushFileBuffers (File::sync_all) fails on a read-only
    // handle there. See `open_audit_log_for_sync`.
    let f = open_audit_log_for_sync(&path).map_err(|e| format!("cannot reopen audit log: {e}"))?;
    audit_sync_file(root, &f).map_err(|e| e.to_string())?;
    audit_sync_dir(root, &audit_dir).map_err(|e| e.to_string())?;
    audit_sync_dir(root, root).map_err(|e| e.to_string())?;
    Ok(())
}

/// The locked core of [`accepted_decision`]: the caller MUST hold
/// the registry lock. The consumer query verifies the COMMITTED
/// artifacts, not just the digest: the audit history must be
/// strict-clean, the receipt file must hold exactly the bytes the
/// audit event's `receipt_sha256` binds (hash + decision digest +
/// authorization vs the row), and the manifest must carry the
/// attachment for THIS receipt (verdict + path + manifest hash).
/// For the pptx kind there is no receipt file; the acceptance
/// intent is the durable record of the exact committed bytes and
/// must agree with the event. Anything else — receipt without
/// audit, audit without verified artifacts, a tampered receipt or
/// manifest — is NOT an acceptance: partial acceptance is denied,
/// never inferred.
/// FR6/P1.2 — the audit leg of this proof is durability, not just
/// visibility: the event must be present in the strict history
/// AND its log file and directories must sync successfully (see
/// `verify_audit_event_durable`). An event whose write succeeded
/// but whose sync failed is not certified.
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
    let (events, torn) = read_audit_events_strict(root).ok()?;
    let event = strict_accepted_history(&events, torn, &identity).ok()??;
    // FR6/P1.2 — durability, not just visibility: the event must
    // be present in the strict history AND its log file and
    // directories must sync successfully before it is certified.
    // An event whose write succeeded but whose sync failed is
    // not an acceptance.
    verify_audit_event_durable(root, &event).ok()?;
    let recorded_digest = event.get("receipt_digest").and_then(|v| v.as_str())?;
    let recorded_receipt_sha = event.get("receipt_sha256").and_then(|v| v.as_str())?;
    if kind == "pptx" {
        // No receipt file: the acceptance intent is the durable
        // record of the exact committed bytes.
        let intent = match read_acceptance_intent(root, kind, row_id) {
            AcceptanceIntentRead::Ok(i) => i,
            _ => return None,
        };
        if intent.receipt_sha256 != recorded_receipt_sha
            || intent.receipt_digest != recorded_digest
            || intent.transaction_id != identity.transaction_id
            || intent.output_sha256 != identity.output_sha256
        {
            return None;
        }
        return Some(event.clone());
    }
    let job_dir = root.join("jobs").join(row_id);
    // The receipt file must hold EXACTLY the committed bytes.
    let receipt_bytes = fs::read(job_dir.join("acceptance.json")).ok()?;
    if sha256_hex(&receipt_bytes) != recorded_receipt_sha {
        return None;
    }
    let receipt: serde_json::Value = serde_json::from_slice(&receipt_bytes).ok()?;
    if acceptance_decision_digest(&receipt) != recorded_digest {
        return None;
    }
    // The receipt's authorization snapshot must still be the row's:
    // a receipt whose authorization was swapped for another
    // authorization (or a revocation) is not the committed
    // decision. A receipt that carries no authorization is bound by
    // its bytes alone (pre-FR4 receipts carry none).
    if let Some(auth) = receipt.get("authorization") {
        if *auth != row
            .get("authorization")
            .cloned()
            .unwrap_or(serde_json::Value::Null)
        {
            return None;
        }
    }
    // The manifest must carry the attachment for THIS receipt.
    let manifest_bytes = fs::read(job_dir.join("render-manifest.json")).ok()?;
    let manifest: serde_json::Value = serde_json::from_slice(&manifest_bytes).ok()?;
    if manifest.get("acceptance_receipt").and_then(|v| v.as_str())
        != receipt.get("verdict").and_then(|v| v.as_str())
    {
        return None;
    }
    if manifest.get("acceptance_receipt_path").and_then(|v| v.as_str())
        != Some("acceptance.json")
    {
        return None;
    }
    // FR7/P1.2 — the manifest hash is mandatory for a job: the
    // event must carry a valid exact SHA256 and it must equal the
    // manifest bytes. A missing or malformed hash denies, even
    // though the strict history read above already enforces it
    // (this path must not depend on a single upstream check).
    // The pptx kind carries no manifest.
    if kind == "job" {
        if !manifest_hash_valid(&event)
            || sha256_hex(&manifest_bytes)
                != event
                    .get("manifest_sha256")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
        {
            return None;
        }
    } else if let Some(recorded_manifest_sha) =
        event.get("manifest_sha256").and_then(|v| v.as_str())
    {
        if !recorded_manifest_sha.is_empty()
            && sha256_hex(&manifest_bytes) != recorded_manifest_sha
        {
            return None;
        }
    }
    Some(event.clone())
}

/// Verify the committed artifacts for an exact retry and return
/// the committed receipt. Intact artifacts are returned with zero
/// writes; a missing or unverifiable artifact heals from the
/// acceptance intent (exact committed bytes, verified against the
/// event's hashes); without a matching intent the retry HOLDs — the
/// original is never re-invented by re-running the callback.
fn verify_and_return_committed(
    root: &Path,
    kind: &str,
    row_id: &str,
    identity: &AcceptanceIdentity,
    event: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    // FR6/P1.2 — durability before certification: a visible event
    // whose sync failed is not a commitment. The proof must hold
    // before ANY branch returns success (exact retry, resume,
    // fresh) — a power loss after a failed sync can lose the
    // audit even though the page-cache read succeeds.
    verify_audit_event_durable(root, event).map_err(|why| {
        format!(
            "cannot certify the committed acceptance for ({kind}, {row_id}): the audit event is not durable ({why}) — HOLD"
        )
    })?;
    let recorded_digest = event
        .get("receipt_digest")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let recorded_receipt_sha = event
        .get("receipt_sha256")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let recorded_manifest_sha = event
        .get("manifest_sha256")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    // FR7/P1.2 — a job acceptance without a valid exact manifest
    // hash never certifies, even if the event survived the strict
    // history read (defense in depth: this path must not depend
    // on a single upstream check).
    if kind == "job" && !manifest_hash_valid(event) {
        return Err(format!(
            "cannot certify the committed acceptance for ({kind}, {row_id}): the audit event lacks a valid manifest SHA256 — HOLD"
        ));
    }
    if kind == "pptx" {
        let intent = match read_acceptance_intent(root, kind, row_id) {
            AcceptanceIntentRead::Ok(i) => i,
            AcceptanceIntentRead::Absent => {
                return Err(format!(
                    "cannot certify the committed pptx acceptance for ({kind}, {row_id}): no acceptance intent survives — HOLD"
                ));
            }
            AcceptanceIntentRead::Corrupt(why) => {
                return Err(format!(
                    "cannot certify the committed pptx acceptance for ({kind}, {row_id}): the acceptance intent is corrupt ({why}) — HOLD"
                ));
            }
        };
        if intent.receipt_sha256 != recorded_receipt_sha
            || intent.receipt_digest != recorded_digest
            || intent.transaction_id != identity.transaction_id
            || intent.output_sha256 != identity.output_sha256
        {
            return Err(format!(
                "cannot certify the committed pptx acceptance for ({kind}, {row_id}): the acceptance intent does not match the audit event — HOLD"
            ));
        }
        return Ok(intent.receipt);
    }
    let job_dir = root.join("jobs").join(row_id);
    // The intent is a RECOVERY record, not a gate: it is read only
    // when an artifact needs healing. A corrupt intent never
    // blocks an intact retry.
    let intent = read_acceptance_intent(root, kind, row_id);
    let heal_from_intent = |name: &str,
                            expected_sha: &str,
                            intent_manifest: bool|
     -> Result<Vec<u8>, String> {
        let prior = match &intent {
            AcceptanceIntentRead::Ok(i) => i,
            AcceptanceIntentRead::Absent => {
                return Err(format!(
                    "cannot certify the committed acceptance for ({kind}, {row_id}): {name} is missing or unverifiable and no acceptance intent survives — HOLD"
                ));
            }
            AcceptanceIntentRead::Corrupt(why) => {
                return Err(format!(
                    "cannot certify the committed acceptance for ({kind}, {row_id}): {name} is missing or unverifiable and the acceptance intent is corrupt ({why}) — HOLD"
                ));
            }
        };
        if prior.transaction_id != identity.transaction_id
            || prior.output_sha256 != identity.output_sha256
        {
            return Err(format!(
                "cannot certify the committed acceptance for ({kind}, {row_id}): the acceptance intent belongs to a different publication — HOLD"
            ));
        }
        let (bytes, sha) = if intent_manifest {
            match (&prior.manifest_bytes, prior.manifest_sha256.as_str()) {
                (Some(b), s) => (b.clone(), s.to_string()),
                _ => {
                    return Err(format!(
                        "cannot certify the committed acceptance for ({kind}, {row_id}): the acceptance intent holds no manifest — HOLD"
                    ));
                }
            }
        } else {
            (
                prior.receipt_bytes.clone(),
                prior.receipt_sha256.clone(),
            )
        };
        if sha != expected_sha {
            return Err(format!(
                "cannot certify the committed acceptance for ({kind}, {row_id}): the acceptance intent does not match the audit event — HOLD"
            ));
        }
        write_bytes_verified(&job_dir.join(name), &bytes)?;
        Ok(bytes)
    };
    // The receipt: intact + verified, or healed from the intent.
    let receipt_bytes = match read_file_state(&job_dir.join("acceptance.json")) {
        FileState::Present(bytes) => {
            if sha256_hex(&bytes) == recorded_receipt_sha {
                let parsed: serde_json::Value = serde_json::from_slice(&bytes).map_err(|e| {
                    format!(
                        "committed receipt for ({kind}, {row_id}) is corrupt: {e} — HOLD"
                    )
                })?;
                if acceptance_decision_digest(&parsed) != recorded_digest {
                    return Err(format!(
                        "committed receipt for ({kind}, {row_id}) does not match the recorded decision digest — HOLD"
                    ));
                }
                bytes
            } else {
                heal_from_intent("acceptance.json", recorded_receipt_sha, false)?
            }
        }
        FileState::Absent => {
            heal_from_intent("acceptance.json", recorded_receipt_sha, false)?
        }
        FileState::Unreadable(why) => {
            return Err(format!(
                "committed receipt for ({kind}, {row_id}) is unreadable ({why}) — HOLD"
            ));
        }
    };
    // The manifest: attachment + hash verified, or healed from the
    // intent. A missing manifest hash on the event means the heal
    // cannot be verified, so it HOLDs instead.
    let receipt: serde_json::Value = serde_json::from_slice(&receipt_bytes).map_err(|e| {
        format!("committed receipt for ({kind}, {row_id}) is corrupt: {e} — HOLD")
    })?;
    let manifest_ok = |bytes: &[u8]| -> bool {
        let Ok(manifest) = serde_json::from_slice::<serde_json::Value>(bytes) else {
            return false;
        };
        if manifest.get("acceptance_receipt").and_then(|v| v.as_str())
            != receipt.get("verdict").and_then(|v| v.as_str())
        {
            return false;
        }
        if manifest.get("acceptance_receipt_path").and_then(|v| v.as_str())
            != Some("acceptance.json")
        {
            return false;
        }
        if !recorded_manifest_sha.is_empty() && sha256_hex(bytes) != recorded_manifest_sha {
            return false;
        }
        true
    };
    match read_file_state(&job_dir.join("render-manifest.json")) {
        FileState::Present(bytes) => {
            if !manifest_ok(&bytes) {
                if recorded_manifest_sha.is_empty() {
                    return Err(format!(
                        "committed manifest for ({kind}, {row_id}) is unverifiable and the audit event carries no manifest hash — HOLD"
                    ));
                }
                let healed = heal_from_intent(
                    "render-manifest.json",
                    recorded_manifest_sha,
                    true,
                )?;
                if !manifest_ok(&healed) {
                    return Err(format!(
                        "restored manifest for ({kind}, {row_id}) does not verify against the committed acceptance — HOLD"
                    ));
                }
            }
        }
        FileState::Absent => {
            if recorded_manifest_sha.is_empty() {
                return Err(format!(
                    "committed manifest for ({kind}, {row_id}) is missing and the audit event carries no manifest hash — HOLD"
                ));
            }
            let healed =
                heal_from_intent("render-manifest.json", recorded_manifest_sha, true)?;
            if !manifest_ok(&healed) {
                return Err(format!(
                    "restored manifest for ({kind}, {row_id}) does not verify against the committed acceptance — HOLD"
                ));
            }
        }
        FileState::Unreadable(why) => {
            return Err(format!(
                "committed manifest for ({kind}, {row_id}) is unreadable ({why}) — HOLD"
            ));
        }
    }
    Ok(receipt)
}

/// Outcome of reconciling a failed audit append, decided by
/// re-reading the strict audit log under the lock. The append
/// error itself proves nothing about what reached the file: an
/// append can write the complete event and then fail the flush /
/// sync / readback, so the error must never be read as "the event
/// is absent".
#[derive(Debug)]
enum AuditAppendReconcile {
    /// The exact event is in the log: the acceptance IS committed.
    /// The recorded event is carried for verification.
    Committed(serde_json::Value),
    /// The log reads cleanly and the exact event is absent: the
    /// append never landed. Intent + partial state survive.
    Absent,
    /// The log cannot be read strictly, or the history is
    /// ambiguous: presence is unknown. HOLD, no rollback.
    Unknown(String),
}

/// Two audit events are the same acceptance when they bind the same
/// decision bytes: same decision digest, same receipt-bytes hash,
/// and the same manifest-bytes hash. For the job kind the manifest
/// hash is REQUIRED — a job event without one (or with a different
/// one) is not a match: a job acceptance always records its
/// manifest hash, so a missing hash means the event is not this
/// acceptance. For the pptx kind there is no manifest (the pptx
/// acceptance carries none), so a missing hash on either side is
/// not a mismatch there. `manifest_required` is true for jobs,
/// false for pptx.
fn audit_event_matches(
    a: &serde_json::Value,
    b: &serde_json::Value,
    manifest_required: bool,
) -> bool {
    let field = |name: &str| {
        (
            a.get(name).and_then(|v| v.as_str()),
            b.get(name).and_then(|v| v.as_str()),
        )
    };
    let (ad, bd) = field("receipt_digest");
    if ad != bd {
        return false;
    }
    let (ar, br) = field("receipt_sha256");
    if ar != br {
        return false;
    }
    let (am, bm) = field("manifest_sha256");
    if manifest_required {
        match (am, bm) {
            (Some(x), Some(y)) => {
                // FR7/P1.2 — the hash must be a valid SHA256 hex
                // string, not merely equal: two equally malformed
                // hashes are not a match.
                if x.is_empty()
                    || y.is_empty()
                    || x != y
                    || !is_sha256_hex(x)
                    || !is_sha256_hex(y)
                {
                    return false;
                }
            }
            _ => return false,
        }
    } else if am.is_some() && bm.is_some() && am != bm {
        return false;
    }
    true
}

/// Reconcile a failed audit append by re-reading the strict audit
/// log under the lock: if the exact event is present AND its
/// durability is proven (file sync + directory syncs), the
/// acceptance committed despite the reported failure; a matching
/// readable event whose sync cannot be proven HOLDs as Unknown; if
/// the log reads cleanly and the event is absent, the append never
/// landed; otherwise presence is unknown. Never destructive: the caller
/// must not roll back on ANY outcome — a rollback after a possible
/// commit would leave the committed audit pointing at missing or
/// old receipt/manifest bytes, and a later exact retry would take
/// the committed branch and fail to verify, with the intent
/// already gone.
fn reconcile_failed_audit_append(
    root: &Path,
    identity: &AcceptanceIdentity,
    event: &serde_json::Value,
) -> AuditAppendReconcile {
    let (events, torn) = match read_audit_events_strict(root) {
        Ok(v) => v,
        Err(why) => return AuditAppendReconcile::Unknown(why),
    };
    if torn > 0 {
        return AuditAppendReconcile::Unknown(format!(
            "audit log has {torn} torn/malformed line(s) — cannot prove the event absent"
        ));
    }
    match strict_accepted_history(&events, torn, identity) {
        Ok(Some(recorded)) => {
            if audit_event_matches(&recorded, event, identity.kind == "job") {
                // FR6/P1.2 — a matching readable event is not yet a
                // commitment: the write may have completed while
                // its sync failed, leaving the event visible in
                // the page cache but losable on power loss. Prove
                // the file sync and the required directory
                // durability before certifying; a persistent
                // failure HOLDs (Unknown), preserving intent and
                // artifacts, never certifying the visible event.
                match verify_audit_event_durable(root, &recorded) {
                    Ok(()) => AuditAppendReconcile::Committed(recorded),
                    Err(why) => AuditAppendReconcile::Unknown(format!(
                        "audit event is visible but not durable ({why}) — HOLD: preserve intent and artifacts"
                    )),
                }
            } else {
                AuditAppendReconcile::Unknown(format!(
                    "audit already commits a different decision for ({}, {}) — HOLD: reconcile the audit history before accepting",
                    identity.kind, identity.row_id
                ))
            }
        }
        Ok(None) => AuditAppendReconcile::Absent,
        Err(why) => AuditAppendReconcile::Unknown(why),
    }
}

/// FR7/P1.1 — the funnel every successful acceptance runs
/// through. A just-appended audit event is never certified on
/// the append call's word alone: the recorded event is read back
/// from the strict log (including the `at` field the append
/// generates, which the constructed event does not carry), it
/// must match the acceptance exactly, and its durability must
/// be proven (file sync AND directory syncs) before the
/// verified committed artifacts are returned. A successful file
/// append whose directory sync fails HOLDs here — the event is
/// visible in the page cache but not proven durable — and the
/// retry certifies the one committed event with no duplicate.
/// No healing from unbound intent: the recorded event must match
/// the acceptance exactly.
fn verify_appended_acceptance(
    root: &Path,
    kind: &str,
    row_id: &str,
    identity: &AcceptanceIdentity,
    event: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let (events, torn) = read_audit_events_strict(root)?;
    let recorded = strict_accepted_history(&events, torn, identity)?.ok_or_else(|| {
        format!(
            "cannot certify the committed acceptance for ({kind}, {row_id}): the audit event is absent after append — HOLD"
        )
    })?;
    if !audit_event_matches(&recorded, event, kind == "job") {
        return Err(format!(
            "cannot certify the committed acceptance for ({kind}, {row_id}): the recorded audit event does not match the acceptance — HOLD"
        ));
    }
    verify_and_return_committed(root, kind, row_id, identity, &recorded)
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
    // The acceptance history, read STRICTLY before any write: a
    // torn, malformed, conflicting, or legacy history HOLDs — the
    // command never proceeds on an ambiguous record, and a decision
    // is never certified by verdict/names alone. The audit file
    // itself may be unreadable (a directory at the path, an I/O
    // error): the history is then unknown, and the append below
    // would fail on the same file. The command is doomed — but the
    // intent is still written first (below) when none exists yet,
    // so the retry can complete instead of starting over; an
    // EXISTING intent is never superseded while the history is
    // unknown. Remember the failure and HOLD before any
    // receipt/manifest write (fresh branch) or before restoring any
    // bytes (resume branch).
    let (committed, audit_unreadable) = match read_audit_events_strict(root) {
        Ok((events, torn)) => (
            strict_accepted_history(&events, torn, &identity)?,
            None,
        ),
        Err(why) => (None, Some(why)),
    };
    // Snapshot the pre-callback receipt + manifest (checked): a
    // refusal after the callback restores them, and an unreadable
    // pre-callback file HOLDs before the callback runs — never
    // overwrite an unreadable partial blind.
    let snapshot = AcceptanceSnapshot::capture(&ctx.job_dir);
    if let Some(why) = snapshot.unreadable() {
        return Err(why);
    }
    // The callback is PURE candidate construction: it builds the
    // receipt value and returns it. It writes nothing — every
    // write below happens after the immutable comparison. A
    // callback that still writes (a foreign writer) has its files
    // restored by the snapshot on any refusal path.
    let receipt = match accept(&ctx) {
        Ok(r) => r,
        Err(e) => {
            if let Err(restore) = snapshot.restore_checked(&ctx.job_dir) {
                return Err(format!(
                    "{e} (and the pre-callback restore failed: {restore})"
                ));
            }
            return Err(e);
        }
    };
    // The receipt must bind the verified publication (job, output
    // hash, transaction) — a stale-manifest receipt is refused
    // even though the gate passed.
    if let Err(why) = receipt_binds_identity(&receipt, &identity) {
        if let Err(restore) = snapshot.restore_checked(&ctx.job_dir) {
            return Err(format!(
                "{why} (and the pre-callback restore failed: {restore})"
            ));
        }
        return Err(why);
    }
    let digest = acceptance_decision_digest(&receipt);
    // Re-verify the gate after the callback BEFORE any write, and
    // compare the returned context's identity with the original —
    // not merely "allowed": a revocation that landed during the
    // callback, or a row/manifest replaced by a concurrent writer,
    // is caught before anything is recorded as accepted, even when
    // the new state would pass the gate on its own.
    let ctx_after = match gate(root) {
        Ok(c) => c,
        Err(e) => {
            if let Err(restore) = snapshot.restore_checked(&ctx.job_dir) {
                return Err(format!(
                    "{e} (and the pre-callback restore failed: {restore})"
                ));
            }
            return Err(e);
        }
    };
    if acceptance_context_identity(&ctx_after) != acceptance_context_identity(&ctx) {
        let why = format!(
            "publication changed during acceptance of ({kind}, {row_id}) — refusing acceptance"
        );
        if let Err(restore) = snapshot.restore_checked(&ctx.job_dir) {
            return Err(format!(
                "{why} (and the pre-callback restore failed: {restore})"
            ));
        }
        return Err(why);
    }
    // The candidate manifest: the verified manifest's fields
    // preserved, plus the acceptance attachment. The store owns
    // this attachment (the callback never writes it).
    let candidate_manifest = if kind == "job" {
        Some(manifest_with_receipt_attachment(
            &ctx.render_manifest,
            &receipt,
        ))
    } else {
        None
    };
    let receipt_bytes = acceptance_json_bytes(&receipt)?;
    let receipt_sha = sha256_hex(&receipt_bytes);
    let manifest_bytes = match &candidate_manifest {
        Some(m) => Some(acceptance_json_bytes(m)?),
        None => None,
    };
    let manifest_sha = manifest_bytes
        .as_ref()
        .map(|b| sha256_hex(b))
        .unwrap_or_default();
    // The audit is the acceptance COMMIT. An exact retry (same
    // identity, same digest) audits nothing new and returns the
    // COMMITTED receipt, verified against the audit event — never
    // the callback's fresh rewrite. A changed decision is REFUSED
    // with zero writes — never overwritten, never silently
    // suppressed. A receipt without this audit event is not an
    // acceptance (`accepted_decision` denies it).
    if let Some(event) = &committed {
        let recorded_digest = event
            .get("receipt_digest")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if digest != recorded_digest {
            let why = format!(
                "acceptance already recorded for ({kind}, {row_id}) with a different decision — refusing changed decision"
            );
            if let Err(restore) = snapshot.restore_checked(&ctx.job_dir) {
                return Err(format!(
                    "{why} (and the pre-callback restore failed: {restore})"
                ));
            }
            return Err(why);
        }
        return verify_and_return_committed(root, kind, row_id, &identity, event);
    }
    // Uncommitted: commit the candidate through the acceptance
    // intent. The intent is the recovery record for a crash at
    // any later step; only the audit event commits.
    let intent = match read_acceptance_intent(root, kind, row_id) {
        AcceptanceIntentRead::Ok(i) => Some(i),
        AcceptanceIntentRead::Absent => None,
        AcceptanceIntentRead::Corrupt(why) => {
            return Err(format!(
                "acceptance intent for ({kind}, {row_id}) is corrupt ({why}) — HOLD"
            ));
        }
    };
    if let Some(prior) = &intent {
        // The intent must belong to THIS publication.
        if prior.transaction_id != identity.transaction_id
            || prior.output_sha256 != identity.output_sha256
        {
            return Err(format!(
                "acceptance intent for ({kind}, {row_id}) belongs to a different publication — HOLD"
            ));
        }
        if prior.receipt_digest == digest {
            // RESUME: the same decision crashed mid-commit. Restore
            // the intent's EXACT bytes (original timestamps, not
            // the callback's fresh ones) and append the audit
            // event from the intent. The candidate is discarded.
            // (An unreadable audit log HOLDs here: the intent is
            // already durable, so there is nothing to write first.)
            if let Some(why) = &audit_unreadable {
                return Err(why.clone());
            }
            if kind == "job" {
                write_bytes_verified(
                    &ctx.job_dir.join("acceptance.json"),
                    &prior.receipt_bytes,
                )?;
                if let Some(mb) = &prior.manifest_bytes {
                    write_bytes_verified(&ctx.job_dir.join("render-manifest.json"), mb)?;
                }
            }
            let event = acceptance_audit_event(
                kind,
                row_id,
                &identity,
                &prior.receipt,
                &prior.receipt_digest,
                &prior.receipt_sha256,
                &prior.manifest_sha256,
            );
            if let Err(e) = append_audit_locked(root, &event) {
                // FR5/P1.2 — the error is NOT proof of absence: the
                // append may have written the complete event and
                // then failed the flush/sync/readback. Reconcile
                // against the log before touching anything; never
                // roll back after a possible commit.
                match reconcile_failed_audit_append(root, &identity, &event) {
                    AuditAppendReconcile::Committed(recorded) => {
                        // The event IS in the log: the acceptance
                        // committed despite the reported failure.
                        // Verify the committed receipt/manifest
                        // (healing from the intent when the files
                        // are missing) and return them.
                        return verify_and_return_committed(
                            root, kind, row_id, &identity, &recorded,
                        );
                    }
                    AuditAppendReconcile::Absent => {
                        // Proven absent: the append never landed.
                        // Preserve the intent and the restored
                        // partial state — the next retry resumes
                        // from the intent. No rollback.
                        return Err(format!(
                            "acceptance audit append failed: {e} (audit log re-read: the event is absent — intent and partial state preserved for retry)"
                        ));
                    }
                    AuditAppendReconcile::Unknown(why) => {
                        // Presence unknown: HOLD without any
                        // destructive rollback. The retry
                        // reconciles once the log reads.
                        return Err(format!(
                            "acceptance audit append failed: {e} — audit state unknown after append ({why}); no rollback performed — HOLD"
                        ));
                    }
                }
            }
            // FR7/P1.1 — a successful append is not yet a
            // certified acceptance: funnel through strict
            // readback + durability proof before returning.
            // A directory sync failure HOLDs here; the retry
            // certifies the one committed event.
            return verify_appended_acceptance(root, kind, row_id, &identity, &event);
        }
        // Different decision, nothing committed: the prior intent
        // is superseded below (fall through to the fresh commit).
    }
    // Fresh commit (or superseding an uncommitted intent): persist
    // the intent FIRST, then the receipt/manifest, then the audit.
    // A crash after any step is recoverable from the intent.
    // FR5/P1.2 — an unreadable audit log HOLDs before SUPERSEDING
    // an existing intent: the history is unknown, so a committed
    // event for a different decision may already exist, and
    // replacing the intent would destroy the recovery record for
    // it. When no intent exists yet, the fresh intent IS written
    // first (it is the recovery record; nothing is replaced), and
    // the command HOLDs before any receipt/manifest write — the
    // retry completes from the intent once the log is reconciled.
    if let Some(why) = &audit_unreadable {
        if intent.is_some() {
            return Err(format!(
                "{why} — audit history unknown: refusing to supersede the existing intent"
            ));
        }
    }
    let intent_value = build_acceptance_intent(
        kind,
        row_id,
        &identity.transaction_id,
        &identity.output_sha256,
        &receipt,
        candidate_manifest.as_ref(),
    )?;
    write_acceptance_intent(root, kind, row_id, &intent_value)?;
    // An unreadable audit log HOLDs here, after the intent is
    // durable and before any receipt/manifest write: the retry
    // completes from the intent once the log is reconciled.
    if let Some(why) = &audit_unreadable {
        return Err(why.clone());
    }
    if kind == "job" {
        write_bytes_verified(&ctx.job_dir.join("acceptance.json"), &receipt_bytes)?;
        write_bytes_verified(
            &ctx.job_dir.join("render-manifest.json"),
            manifest_bytes.as_ref().unwrap(),
        )?;
    }
    let event = acceptance_audit_event(
        kind,
        row_id,
        &identity,
        &receipt,
        &digest,
        &receipt_sha,
        &manifest_sha,
    );
    if let Err(e) = append_audit_locked(root, &event) {
        // FR5/P1.2 — the error is NOT proof of absence: the append
        // may have written the complete event and then failed the
        // flush/sync/readback. Reconcile against the log before
        // touching anything; never roll back after a possible
        // commit. (An append that provably never landed leaves the
        // intent and the written files in place for the retry.)
        match reconcile_failed_audit_append(root, &identity, &event) {
            AuditAppendReconcile::Committed(recorded) => {
                // The event IS in the log: the acceptance committed
                // despite the reported failure. Verify the committed
                // receipt/manifest and return them.
                return verify_and_return_committed(root, kind, row_id, &identity, &recorded);
            }
            AuditAppendReconcile::Absent => {
                return Err(format!(
                    "acceptance audit append failed: {e} (audit log re-read: the event is absent — intent and partial state preserved for retry)"
                ));
            }
            AuditAppendReconcile::Unknown(why) => {
                return Err(format!(
                    "acceptance audit append failed: {e} — audit state unknown after append ({why}); no rollback performed — HOLD"
                ));
            }
        }
    }
    // FR7/P1.1 — a successful append is not yet a certified
    // acceptance: funnel through strict readback + durability
    // proof before returning. A directory sync failure HOLDs
    // here; the retry certifies the one committed event.
    verify_appended_acceptance(root, kind, row_id, &identity, &event)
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
        // Current enrollment-artifact identity contract (#872
        // fix-forward): active Chatterbox enrollment declaring
        // exactly the contained conditionals.pt inference consumes,
        // with its recorded digest.
        let conditionals = format!("fake chatterbox conditionals for {presenter}");
        fs::write(pdir.join("conditionals.pt"), &conditionals).unwrap();
        write_json(
            &pdir.join("enrollment.json"),
            &serde_json::json!({
                "version": 1, "presenter_id": presenter,
                "consent_receipt_version": 1, "consent_artifact_sha256": ahash,
                "model_id": "chatterbox", "model_version": "0.1.7",
                "model_code_commit": "abc123", "weights_sha256": hex_64('a'),
                "reference_audio_sha256": hex_64('b'),
                "preprocessing_version": "chatterbox-prepare-conditionals-v1",
                "speaker_embedding_path": "conditionals.pt",
                "speaker_embedding_sha256": sha256_hex(conditionals.as_bytes()),
                "reference_clip_path": "reference.wav",
                "created_at": "2026-12-01T00:00:00Z", "last_used_at": null,
                "status": "active",
            }),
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
    /// the verified context and return it WITHOUT writing any file.
    /// The store performs every write (intent, receipt, manifest,
    /// audit) after the immutable comparison — a callback that
    /// writes before the comparison is the FR3 defect FR4 removes.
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
    #[cfg(unix)]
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

    // Windows has no unprivileged file-symlink primitive (unlike the
    // directory junction `junction_escape_rejected` uses): creating one
    // needs SeCreateSymbolicLinkPrivilege or Developer Mode. Probe for it
    // for real instead of asserting from memory, and HOLD loudly — never
    // silently report a pass — when the environment lacks the privilege.
    #[cfg(windows)]
    fn windows_can_create_file_symlinks(probe_dir: &Path) -> bool {
        let target = probe_dir.join("symlink-privilege-probe-target.txt");
        let link = probe_dir.join("symlink-privilege-probe-link.txt");
        let _ = fs::write(&target, b"probe");
        let ok = std::os::windows::fs::symlink_file(&target, &link).is_ok();
        let _ = fs::remove_file(&link);
        let _ = fs::remove_file(&target);
        ok
    }

    #[test]
    #[cfg(windows)]
    fn fr2_fence_state_symlink_is_malformed_hold() {
        let root = temp_dir();
        if !windows_can_create_file_symlinks(&root) {
            eprintln!(
                "HOLD (environment): this Windows session cannot create file \
                 symlinks (no SeCreateSymbolicLinkPrivilege / Developer Mode) \
                 — the is_link-vs-is_file fence branch is not exercised here; \
                 this is an environment constraint, not a demonstrated code \
                 defect, and must be re-verified under an elevated/Developer \
                 Mode Windows session before this coverage counts as closed."
            );
            return;
        }
        let foreign = root.join("foreign-fence.json");
        write_json(
            &foreign,
            &serde_json::json!({"version": 1, "project_id": "proj-a",
                                "fenced_at": "2026-12-01T00:00:00Z",
                                "reason": "foreign"}),
        );
        let link = root.join("project-fences").join("proj-a.json");
        fs::create_dir_all(link.parent().unwrap()).unwrap();
        std::os::windows::fs::symlink_file(&foreign, &link).unwrap();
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
        // The returned path is the canonicalized owned path (required
        // to defeat symlink/junction escapes — see
        // `validate_owned_destination`); on Windows that is the
        // verbatim `\\?\`-prefixed form, which is the SAME file as
        // the lexical join, so canonicalize the expectation too
        // rather than relax the production canonicalization.
        let expected = fs::canonicalize(root.join("jobs").join("job-a").join("output.mp4"))
            .unwrap_or_else(|_| root.join("jobs").join("job-a").join("output.mp4"));
        assert_eq!(path, expected);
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

    // --- FR32: P1 read_verified_output_bytes binds returned bytes to the
    // authorized hash, with the read performed inside the gate's own lock
    // scope (TOCTOU between preview_output_path's gate and a caller's own
    // separate std::fs::read) --------------------------------------------

    #[test]
    fn fr32_read_verified_output_bytes_returns_the_committed_bytes() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        committed_pptx_as(&root, "take-ok", "tyler-welch", &auth);
        let wav = root
            .join("PptxVideos")
            .join("proj-a")
            .join("takes")
            .join("take-ok.wav");
        let expected = fs::read(&wav).unwrap();
        let got = read_verified_output_bytes(&root, "pptx", "take-ok").unwrap();
        assert_eq!(got, expected);
    }

    #[test]
    fn fr32_read_verified_output_bytes_denies_same_as_preview_output_path() {
        // Same gate, same denial — an unpublished row is refused
        // identically whether the caller asks for the path or the bytes.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let mut doc = read_registry(&root).unwrap();
        for r in doc["outputs"].as_array_mut().unwrap().iter_mut() {
            if r.get("id").and_then(|v| v.as_str()) == Some("job-a") {
                r["status"] = serde_json::Value::String("consent_revoked".to_string());
            }
        }
        write_registry(&root, &doc).unwrap();
        assert!(preview_output_path(&root, "job", "job-a").is_err());
        let err = read_verified_output_bytes(&root, "job", "job-a").unwrap_err();
        assert!(err.contains("denied"), "unpublished row must deny, got {err}");
    }

    #[test]
    fn fr32_read_verified_output_bytes_rejects_post_gate_replacement() {
        // The exact FR31-review counterexample: a replacement/mutation of
        // the destination landing AFTER the access gate's own live-hash
        // check has already passed, but BEFORE the bytes are actually
        // read, must not be served as the authorized content. The test
        // hook fires at that precise point (deterministically, no real
        // threads needed) -- this is the window `preview_output_path` +
        // a caller's separate `std::fs::read` left open, which this
        // function must not reopen.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        committed_pptx_as(&root, "take-race", "tyler-welch", &auth);
        let wav = root
            .join("PptxVideos")
            .join("proj-a")
            .join("takes")
            .join("take-race.wav");
        set_read_verified_output_bytes_test_hook(move || {
            fs::write(&wav, b"attacker-controlled replacement bytes").unwrap();
        });
        let err = read_verified_output_bytes(&root, "pptx", "take-race").unwrap_err();
        assert!(
            err.contains("changed"),
            "post-gate replacement must be refused, got {err}"
        );
    }

    #[test]
    fn fr32_read_verified_output_bytes_unmutated_path_still_succeeds_after_hook_cleared() {
        // The hook is a one-shot (`take()`): confirm a prior test's hook
        // registration cannot leak into an unrelated read and that a
        // normal, unmutated read still succeeds through the same
        // function the race test exercises.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        committed_pptx_as(&root, "take-clean", "tyler-welch", &auth);
        assert!(read_verified_output_bytes(&root, "pptx", "take-clean").is_ok());
    }

    // --- FR3: P1.1 acceptance audit binds the actual decision ----------

    /// The production callback shape with a chosen decision: build a
    /// receipt from the verified context and return it WITHOUT
    /// writing any file. The store performs every write. Mirrors
    /// the main.rs callback (including the notes field) so
    /// changed-decision tests exercise the real shape.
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
    fn fr5_accept_audit_failure_preserves_partial_state() {
        // FR5/P1.2 (supersedes the FR3 restore-on-failure contract):
        // the audit append fails (a directory blocks the audit log
        // file) and the log is unreadable, so the event's presence
        // is UNKNOWN — the command fails and HOLDs WITHOUT rolling
        // back. No intent exists yet, so the fresh intent IS written
        // first (it is the recovery record; nothing is replaced) —
        // and the command HOLDs before any receipt/manifest write,
        // so no receipt is committed and nothing needs restoring.
        // The intent survives; a retry after clearing the block
        // completes from the intent with exactly one event.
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
        // No rollback, and nothing committed: the intent (the
        // partial state here) survives, while no receipt or
        // manifest was written — the HOLD came before them.
        assert!(
            acceptance_intent_path(&root, "job", "job-a").is_file(),
            "the intent must survive an audit failure so the retry can complete"
        );
        assert!(
            read_receipt(&root, "job-a").is_none(),
            "no receipt may be committed while the audit is unreadable"
        );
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
        // See the comment in fr2_preview_output_path_gates_on_access:
        // canonicalize the expectation to match the production
        // verbatim-prefixed canonical form on Windows.
        let expected = fs::canonicalize(root.join("jobs").join("job-a").join("output.mp4"))
            .unwrap_or_else(|_| root.join("jobs").join("job-a").join("output.mp4"));
        assert_eq!(path, expected);
    }

    // --- FR4: P1.1 acceptance commit protocol --------------------------

    /// Exact bytes the store writes for a JSON value: pretty-printed
    /// plus a trailing newline (the atomic writer's format).
    fn pretty_bytes(value: &serde_json::Value) -> Vec<u8> {
        let mut text = serde_json::to_string_pretty(value).unwrap();
        text.push('\n');
        text.into_bytes()
    }

    /// A PURE acceptance callback: constructs the candidate receipt
    /// value from the verified context and returns it WITHOUT writing
    /// any file. The store performs every write (intent, receipt,
    /// manifest, audit) after the immutable comparison — a callback
    /// that writes before the comparison is the FR3 defect this round
    /// removes. Mirrors the production main.rs callback shape.
    fn accept_callback_pure(
        presenter_decision: &'static str,
        reviewer_decision: &'static str,
        presenter_by: &'static str,
        reviewer_by: &'static str,
        notes: &'static str,
    ) -> impl FnOnce(&AcceptanceContext) -> Result<serde_json::Value, String> {
        accept_callback_pure_stamped(
            presenter_decision,
            reviewer_decision,
            presenter_by,
            reviewer_by,
            notes,
            "2026-12-01T00:00:00Z",
            "2026-12-01T00:00:00Z",
        )
    }

    fn accept_callback_pure_stamped(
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
            Ok(serde_json::json!({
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
                "authorization": ctx.row["authorization"],
            }))
        }
    }

    /// A pure callback for the pptx kind (no job directory): the
    /// receipt is built from the verified row only.
    fn accept_callback_pptx_pure(
        presenter_decision: &'static str,
        reviewer_decision: &'static str,
        presenter_by: &'static str,
        reviewer_by: &'static str,
        notes: &'static str,
    ) -> impl FnOnce(&AcceptanceContext) -> Result<serde_json::Value, String> {
        move |ctx: &AcceptanceContext| {
            let verdict = if presenter_decision == "approved" && reviewer_decision == "approved" {
                "PASS"
            } else {
                "FAIL"
            };
            Ok(serde_json::json!({
                "version": 1,
                "job_id": ctx.row["id"],
                "output_sha256": ctx.output_sha256,
                "presenter_decision": presenter_decision, "presenter_by": presenter_by,
                "presenter_at": "2026-12-01T00:00:00Z",
                "reviewer_decision": reviewer_decision, "reviewer_by": reviewer_by,
                "reviewer_at": "2026-12-01T00:00:00Z",
                "notes": notes,
                "verdict": verdict,
                "transaction_id": ctx.row["transaction_id"],
                "authorization": ctx.row["authorization"],
            }))
        }
    }

    /// A committed pptx row, mirroring committed_job_as: drive the
    /// take to AUDITED, then recover it to COMMITTED.
    fn committed_pptx_as(
        root: &Path,
        take: &str,
        _presenter: &str,
        auth: &serde_json::Value,
    ) -> serde_json::Value {
        let intent =
            drive_pptx_to_state(root, "proj-a", take, "step-1", auth, "AUDITED");
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        let report = recover_unresolved_intents(root).unwrap();
        assert!(
            report.committed.contains(&tx),
            "pptx take {take} must commit on recovery, got {report:?}"
        );
        load_intent(root, &tx).unwrap()
    }

    /// Hand-append one audit event (caller must hold no lock: this
    /// helper acquires it).
    fn append_audit_event(root: &Path, event: &serde_json::Value) {
        let _lock = acquire_registry_lock(root).unwrap();
        append_audit_locked(root, event).unwrap();
    }

    /// The render manifest with the acceptance attachment for the
    /// given verdict, as the store writes it.
    fn manifest_with_acceptance(root: &Path, job_id: &str, verdict: &str) -> serde_json::Value {
        let raw = fs::read(root.join("jobs").join(job_id).join("render-manifest.json")).unwrap();
        let mut manifest: serde_json::Value = serde_json::from_slice(&raw).unwrap();
        manifest["acceptance_receipt"] = serde_json::Value::String(verdict.to_string());
        manifest["acceptance_receipt_path"] =
            serde_json::Value::String("acceptance.json".to_string());
        manifest
    }

    #[test]
    fn fr4_accept_changed_decision_refuses_without_touching_original() {
        // The FR3 defect, stated as the FR4 bar: a changed decision
        // is refused with ZERO writes — the original receipt and
        // manifest stay byte-identical (not merely restored after an
        // overwrite), and no second audit event appears.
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
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        let receipt_before =
            fs::read(root.join("jobs").join("job-a").join("acceptance.json")).unwrap();
        let manifest_before = fs::read(
            root.join("jobs").join("job-a").join("render-manifest.json"),
        )
        .unwrap();
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "rejected", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("different decision") || err.contains("already recorded"),
            "changed decision must be refused, got {err}"
        );
        assert_eq!(accepted_events(&root).len(), 1);
        assert_eq!(accepted_events(&root)[0]["verdict"], "PASS");
        assert_eq!(
            fs::read(root.join("jobs").join("job-a").join("acceptance.json")).unwrap(),
            receipt_before,
            "refused changed decision must not touch the recorded receipt"
        );
        assert_eq!(
            fs::read(root.join("jobs").join("job-a").join("render-manifest.json")).unwrap(),
            manifest_before,
            "refused changed decision must not touch the recorded manifest"
        );
        assert_eq!(read_receipt(&root, "job-a").unwrap()["verdict"], "PASS");
    }

    #[test]
    fn fr4_accept_exact_retry_returns_original_without_rewrite() {
        // An exact retry (same decision, new timestamps) returns the
        // recorded receipt — original timestamps included — with one
        // audit event and the recorded files byte-identical.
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
            accept_callback_pure_stamped(
                "approved", "approved", "Tyler Welch", "Muse", "ok",
                "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z",
            ),
        )
        .unwrap();
        let recorded_bytes =
            fs::read(root.join("jobs").join("job-a").join("acceptance.json")).unwrap();
        let manifest_bytes = fs::read(
            root.join("jobs").join("job-a").join("render-manifest.json"),
        )
        .unwrap();
        let receipt2 = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure_stamped(
                "approved", "approved", "Tyler Welch", "Muse", "ok",
                "2026-12-01T02:00:00Z", "2026-12-01T02:00:00Z",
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
        assert_eq!(
            fs::read(root.join("jobs").join("job-a").join("render-manifest.json")).unwrap(),
            manifest_bytes,
            "exact retry must not rewrite the recorded manifest"
        );
        assert_eq!(accepted_events(&root).len(), 1);
    }

    #[test]
    fn fr4_accept_intent_only_crash_recovers_exact_bytes() {
        // Kill after the intent write (pre-placed intent, no receipt,
        // no manifest attachment, no audit): the retry completes from
        // the intent's EXACT bytes — original timestamps, not the
        // callback's fresh ones — with one audit event.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let receipt = serde_json::json!({
            "version": 1, "job_id": "job-a", "output_sha256": sha,
            "presenter_decision": "approved", "presenter_by": "Tyler Welch",
            "presenter_at": "2026-12-01T00:00:00Z",
            "reviewer_decision": "approved", "reviewer_by": "Muse",
            "reviewer_at": "2026-12-01T00:00:00Z",
            "notes": "", "verdict": "PASS", "transaction_id": tx,
            "authorization": auth,
        });
        let manifest = manifest_with_acceptance(&root, "job-a", "PASS");
        let intent_value = build_acceptance_intent(
            "job", "job-a", &tx, &sha, &receipt, Some(&manifest),
        )
        .unwrap();
        write_acceptance_intent(&root, "job", "job-a", &intent_value).unwrap();
        assert_eq!(accepted_events(&root).len(), 0);
        let returned = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure_stamped(
                "approved", "approved", "Tyler Welch", "Muse", "",
                "2026-12-01T05:00:00Z", "2026-12-01T05:00:00Z",
            ),
        )
        .unwrap();
        assert_eq!(returned["verdict"], "PASS");
        assert_eq!(
            returned["presenter_at"], "2026-12-01T00:00:00Z",
            "the retry must return the intent's original receipt, not the callback's fresh timestamps"
        );
        assert_eq!(
            fs::read(root.join("jobs").join("job-a").join("acceptance.json")).unwrap(),
            pretty_bytes(&receipt),
            "the receipt file must be the intent's exact bytes"
        );
        assert_eq!(
            fs::read(root.join("jobs").join("job-a").join("render-manifest.json")).unwrap(),
            pretty_bytes(&manifest),
            "the manifest must be the intent's exact bytes"
        );
        assert_eq!(accepted_events(&root).len(), 1);
        assert!(accepted_decision(&root, "job", "job-a").is_some());
    }

    #[test]
    fn fr4_accept_intent_with_different_decision_is_superseded_before_commit() {
        // The intent records an in-flight PASS, but nothing was ever
        // committed: a FAIL retry may supersede it (pre-commit, the
        // intent is not a commit) and records exactly one FAIL event.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let receipt = serde_json::json!({
            "version": 1, "job_id": "job-a", "output_sha256": sha,
            "presenter_decision": "approved", "presenter_by": "Tyler Welch",
            "presenter_at": "2026-12-01T00:00:00Z",
            "reviewer_decision": "approved", "reviewer_by": "Muse",
            "reviewer_at": "2026-12-01T00:00:00Z",
            "notes": "", "verdict": "PASS", "transaction_id": tx,
            "authorization": auth,
        });
        let manifest = manifest_with_acceptance(&root, "job-a", "PASS");
        let intent_value = build_acceptance_intent(
            "job", "job-a", &tx, &sha, &receipt, Some(&manifest),
        )
        .unwrap();
        write_acceptance_intent(&root, "job", "job-a", &intent_value).unwrap();
        let returned = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "rejected", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(returned["verdict"], "FAIL");
        assert_eq!(accepted_events(&root).len(), 1);
        assert_eq!(accepted_events(&root)[0]["verdict"], "FAIL");
        assert_eq!(read_receipt(&root, "job-a").unwrap()["verdict"], "FAIL");
        assert!(accepted_decision(&root, "job", "job-a").is_some());
    }

    #[test]
    fn fr4_accept_audit_without_receipt_restores_exact_bytes_from_intent() {
        // Crash after the audit, receipt file lost afterwards: the
        // retry restores the ORIGINAL bytes from the intent (original
        // timestamps), still one event — never a fresh rewrite.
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
            accept_callback_pure_stamped(
                "approved", "approved", "Tyler Welch", "Muse", "ok",
                "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z",
            ),
        )
        .unwrap();
        let original_bytes =
            fs::read(root.join("jobs").join("job-a").join("acceptance.json")).unwrap();
        fs::remove_file(root.join("jobs").join("job-a").join("acceptance.json")).unwrap();
        assert!(accepted_decision(&root, "job", "job-a").is_none());
        let receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure_stamped(
                "approved", "approved", "Tyler Welch", "Muse", "ok",
                "2026-12-01T03:00:00Z", "2026-12-01T03:00:00Z",
            ),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        assert_eq!(receipt["presenter_at"], "2026-12-01T00:00:00Z");
        assert_eq!(
            fs::read(root.join("jobs").join("job-a").join("acceptance.json")).unwrap(),
            original_bytes,
            "the restored receipt must be byte-identical to the committed original"
        );
        assert_eq!(accepted_events(&root).len(), 1);
        assert!(accepted_decision(&root, "job", "job-a").is_some());
    }

    #[test]
    fn fr4_accept_audit_without_receipt_and_without_intent_holds() {
        // The audit says PASS but the receipt bytes are gone AND no
        // intent survives to certify them: the original cannot be
        // recovered, so the retry HOLDS — never invents a receipt by
        // re-running the callback with fresh timestamps.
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
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        fs::remove_file(root.join("jobs").join("job-a").join("acceptance.json")).unwrap();
        fs::remove_file(acceptance_intent_path(&root, "job", "job-a")).unwrap();
        assert!(accepted_decision(&root, "job", "job-a").is_none());
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("HOLD") || err.contains("cannot certify") || err.contains("intent"),
            "unrecoverable original must HOLD, got {err}"
        );
        assert_eq!(accepted_events(&root).len(), 1);
        assert!(!root.join("jobs").join("job-a").join("acceptance.json").exists());
    }

    #[test]
    fn fr4_accept_legacy_audit_event_holds() {
        // A pre-FR3 audit event (no receipt digest) cannot certify an
        // exact retry by verdict/names alone: the accept HOLDS and
        // the consumer query denies, even for the same decision.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        append_audit_event(
            &root,
            &serde_json::json!({
                "event": "output_accepted", "kind": "job", "job_id": "job-a",
                "transaction_id": tx, "output_sha256": sha,
                "verdict": "PASS", "presenter_by": "Tyler Welch",
                "reviewer_by": "Muse",
            }),
        );
        // Same decision, different notes: a legacy event cannot tell
        // them apart, so it must HOLD rather than certify either.
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", "new notes"),
        )
        .unwrap_err();
        assert!(
            err.contains("legacy") || err.contains("HOLD"),
            "legacy audit history must HOLD, got {err}"
        );
        assert!(accepted_decision(&root, "job", "job-a").is_none());
        assert!(!root.join("jobs").join("job-a").join("acceptance.json").exists());
    }

    #[test]
    fn fr4_accept_conflicting_audit_history_holds() {
        // Two output_accepted events for one identity with different
        // digests: the history is ambiguous — latest-match-wins is
        // gone; both accept and the consumer query fail closed.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(accepted_events(&root).len(), 1);
        let conflicting = serde_json::json!({
            "event": "output_accepted", "kind": "job", "job_id": "job-a",
            "transaction_id": tx, "output_sha256": sha,
            "receipt_digest": "0000000000000000000000000000000000000000000000000000000000000000",
            "verdict": "FAIL", "presenter_by": "Tyler Welch",
            "reviewer_by": "Muse",
        });
        append_audit_event(&root, &conflicting);
        assert_eq!(accepted_events(&root).len(), 2);
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("conflict") || err.contains("HOLD"),
            "conflicting audit history must HOLD, got {err}"
        );
        assert!(accepted_decision(&root, "job", "job-a").is_none());
    }

    #[test]
    fn fr4_accept_torn_audit_log_holds() {
        // A torn/malformed audit line makes the history unreadable:
        // accept HOLDS and the consumer query denies until the log
        // is reconciled by hand.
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
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        {
            use std::io::Write;
            let mut f = fs::OpenOptions::new()
                .append(true)
                .open(root.join("audit").join("audit-log.jsonl"))
                .unwrap();
            f.write_all(b"{torn mid-append").unwrap();
            f.sync_all().unwrap();
        }
        let (events, torn) = read_audit_events(&root);
        assert_eq!(torn, 1, "fixture must leave one torn line, got {events:?}");
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("audit") && (err.contains("torn") || err.contains("malformed") || err.contains("HOLD")),
            "torn audit history must HOLD, got {err}"
        );
        assert!(accepted_decision(&root, "job", "job-a").is_none());
    }

    #[test]
    fn fr4_accepted_decision_denies_missing_manifest_attachment() {
        // The consumer query verifies the committed artifacts, not
        // just the digest: a missing or mismatched manifest
        // attachment denies, even with a valid audit event + receipt.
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
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert!(accepted_decision(&root, "job", "job-a").is_some());
        // Attachment removed from the manifest.
        let job_dir = root.join("jobs").join("job-a");
        let mut manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(job_dir.join("render-manifest.json")).unwrap())
                .unwrap();
        manifest["acceptance_receipt"] = serde_json::Value::Null;
        manifest["acceptance_receipt_path"] = serde_json::Value::Null;
        fs::write(
            job_dir.join("render-manifest.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();
        assert!(
            accepted_decision(&root, "job", "job-a").is_none(),
            "missing manifest attachment must deny"
        );
        // Attachment naming a different verdict.
        manifest["acceptance_receipt"] = serde_json::Value::String("FAIL".to_string());
        manifest["acceptance_receipt_path"] =
            serde_json::Value::String("acceptance.json".to_string());
        fs::write(
            job_dir.join("render-manifest.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();
        assert!(
            accepted_decision(&root, "job", "job-a").is_none(),
            "mismatched manifest attachment must deny"
        );
    }

    #[test]
    fn fr4_accepted_decision_denies_changed_receipt_authorization_and_bytes() {
        // The audit binds the EXACT committed receipt bytes: changing
        // the authorization snapshot or any byte (a timestamp) denies,
        // even though the decision digest still matches.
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
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert!(accepted_decision(&root, "job", "job-a").is_some());
        let job_dir = root.join("jobs").join("job-a");
        // Tamper with one byte: the presenter timestamp.
        let mut receipt = read_receipt(&root, "job-a").unwrap();
        receipt["presenter_at"] = serde_json::Value::String("2026-12-02T00:00:00Z".to_string());
        fs::write(
            job_dir.join("acceptance.json"),
            serde_json::to_string_pretty(&receipt).unwrap(),
        )
        .unwrap();
        assert!(
            accepted_decision(&root, "job", "job-a").is_none(),
            "a receipt whose bytes differ from the committed hash must deny"
        );
        // Restore the exact bytes, then tamper with the authorization.
        let mut receipt = read_receipt(&root, "job-a").unwrap();
        receipt["presenter_at"] = serde_json::Value::String("2026-12-01T00:00:00Z".to_string());
        receipt["authorization"] = serde_json::json!({"status": "revoked"});
        fs::write(
            job_dir.join("acceptance.json"),
            serde_json::to_string_pretty(&receipt).unwrap(),
        )
        .unwrap();
        assert!(
            accepted_decision(&root, "job", "job-a").is_none(),
            "a receipt whose authorization no longer matches the row must deny"
        );
    }

    #[test]
    fn fr4_accept_unreadable_partial_receipt_holds() {
        // A receipt path that exists but cannot be read (a directory
        // at acceptance.json) is an unreadable partial: HOLD before
        // any write, never overwrite blind.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        fs::create_dir_all(root.join("jobs").join("job-a").join("acceptance.json")).unwrap();
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("unreadable") || err.contains("HOLD"),
            "unreadable partial receipt must HOLD, got {err}"
        );
        assert_eq!(accepted_events(&root).len(), 0);
    }

    #[test]
    fn fr4_accept_corrupt_intent_holds_when_receipt_missing() {
        // The intent is corrupt AND the receipt is gone: the original
        // bytes are unrecoverable — HOLD, never re-run the callback.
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
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        fs::write(
            acceptance_intent_path(&root, "job", "job-a"),
            b"{not json",
        )
        .unwrap();
        fs::remove_file(root.join("jobs").join("job-a").join("acceptance.json")).unwrap();
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("HOLD") || err.contains("intent") || err.contains("cannot certify"),
            "corrupt intent with a missing receipt must HOLD, got {err}"
        );
        assert_eq!(accepted_events(&root).len(), 1);
    }

    #[test]
    fn fr4_accept_corrupt_intent_does_not_block_intact_retry() {
        // The intent is a RECOVERY record, not a gate: when the
        // receipt + manifest verify against the audit event, an exact
        // retry succeeds even with a corrupt intent on disk.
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
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        fs::write(
            acceptance_intent_path(&root, "job", "job-a"),
            b"{not json",
        )
        .unwrap();
        let receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        assert_eq!(accepted_events(&root).len(), 1);
    }

    #[test]
    fn fr5_accept_audit_failure_preserves_partial_state_for_retry() {
        // FR5/P1.2 (supersedes the FR4 cleanup-on-failure contract):
        // the audit append fails (a directory blocks the audit log
        // file) and the log is unreadable, so the event's presence
        // is UNKNOWN — the command fails and HOLDs WITHOUT rolling
        // back. No intent exists yet, so the fresh intent IS written
        // first (the recovery record; nothing is replaced) — and the
        // command HOLDs before any receipt/manifest write, so the
        // retry completes from the intent instead of starting over.
        // (Receipt/manifest preservation applies to the
        // proven-absent append failure, covered by
        // fr5_accept_append_failure_absent_preserves_partial_state.)
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let _ = fs::remove_file(root.join("audit").join("audit-log.jsonl"));
        fs::create_dir_all(root.join("audit").join("audit-log.jsonl")).unwrap();
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("audit"),
            "audit failure must fail the command, got {err}"
        );
        assert_eq!(accepted_events(&root).len(), 0);
        // No rollback: the intent (the partial state here)
        // survives, while no receipt or manifest was written —
        // the HOLD came before them.
        assert!(
            acceptance_intent_path(&root, "job", "job-a").is_file(),
            "the intent must survive an audit failure so the retry can complete"
        );
        assert!(
            read_receipt(&root, "job-a").is_none(),
            "no receipt may be committed while the audit is unreadable"
        );
        assert_eq!(manifest_verdict(&root, "job-a"), None);
        fs::remove_dir_all(root.join("audit").join("audit-log.jsonl")).unwrap();
        let receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        assert_eq!(accepted_events(&root).len(), 1);
    }

    #[test]
    #[cfg(unix)]
    fn fr5_accept_append_failure_absent_preserves_partial_state() {
        // FR5/P1.2: the audit append fails at open (the log path is
        // a dangling symlink whose target directory does not exist),
        // but the log still reads as empty — the event is PROVEN
        // ABSENT. The command fails, but the intent and the partial
        // state (receipt + manifest just written) are preserved,
        // never rolled back; the retry completes from the intent
        // with exactly one event.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let log_path = root.join("audit").join("audit-log.jsonl");
        let _ = fs::remove_file(&log_path);
        std::os::unix::fs::symlink("/nonexistent-dir-fr5/audit-log.jsonl", &log_path).unwrap();
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("audit"),
            "audit failure must fail the command, got {err}"
        );
        assert_eq!(accepted_events(&root).len(), 0);
        assert_eq!(read_receipt(&root, "job-a").unwrap()["verdict"], "PASS");
        assert_eq!(manifest_verdict(&root, "job-a").as_deref(), Some("PASS"));
        assert!(
            acceptance_intent_path(&root, "job", "job-a").is_file(),
            "the intent must survive a proven-absent append failure"
        );
        let _ = fs::remove_file(&log_path);
        let receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        assert_eq!(accepted_events(&root).len(), 1);
    }

    #[test]
    #[cfg(windows)]
    fn fr5_accept_append_failure_absent_preserves_partial_state() {
        let root = temp_dir();
        if !windows_can_create_file_symlinks(&root) {
            eprintln!(
                "HOLD (environment): this Windows session cannot create file \
                 symlinks (no SeCreateSymbolicLinkPrivilege / Developer Mode) \
                 — the dangling-symlink audit-open-failure branch is not \
                 exercised here; this is an environment constraint, not a \
                 demonstrated code defect, and must be re-verified under an \
                 elevated/Developer Mode Windows session before this \
                 coverage counts as closed."
            );
            return;
        }
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let log_path = root.join("audit").join("audit-log.jsonl");
        let _ = fs::remove_file(&log_path);
        std::os::windows::fs::symlink_file(
            root.join("nonexistent-dir-fr5").join("audit-log.jsonl"),
            &log_path,
        )
        .unwrap();
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("audit"),
            "audit failure must fail the command, got {err}"
        );
        assert_eq!(accepted_events(&root).len(), 0);
        assert_eq!(read_receipt(&root, "job-a").unwrap()["verdict"], "PASS");
        assert_eq!(manifest_verdict(&root, "job-a").as_deref(), Some("PASS"));
        assert!(
            acceptance_intent_path(&root, "job", "job-a").is_file(),
            "the intent must survive a proven-absent append failure"
        );
        let _ = fs::remove_file(&log_path);
        let receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        assert_eq!(accepted_events(&root).len(), 1);
    }

    #[test]
    fn fr5_accept_unreadable_audit_with_prior_different_intent_holds() {
        // FR5/P1.2: decision A is committed (intent + audit +
        // receipt). The audit log then becomes unreadable (a
        // directory blocks its path) and a DIFFERENT decision B is
        // submitted: the history is unknown, so the command must
        // HOLD WITHOUT superseding the prior intent — the intent is
        // the recovery record for the committed decision A, and
        // replacing it would destroy the evidence a reconciliation
        // needs.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let receipt_a = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt_a["verdict"], "PASS");
        assert_eq!(accepted_events(&root).len(), 1);
        let intent_bytes_before =
            fs::read(acceptance_intent_path(&root, "job", "job-a")).unwrap();
        let receipt_bytes_before = fs::read(
            root.join("jobs").join("job-a").join("acceptance.json"),
        )
        .unwrap();
        let log_path = root.join("audit").join("audit-log.jsonl");
        let _ = fs::remove_file(&log_path);
        fs::create_dir_all(&log_path).unwrap();
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "rejected", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("HOLD") || err.contains("unreadable"),
            "unreadable audit must HOLD, got {err}"
        );
        assert_eq!(
            fs::read(acceptance_intent_path(&root, "job", "job-a")).unwrap(),
            intent_bytes_before,
            "the prior intent must not be superseded while the audit history is unknown"
        );
        assert_eq!(
            fs::read(root.join("jobs").join("job-a").join("acceptance.json")).unwrap(),
            receipt_bytes_before,
            "the committed receipt must survive an unreadable-audit HOLD"
        );
        assert_eq!(manifest_verdict(&root, "job-a").as_deref(), Some("PASS"));
    }

    #[test]
    fn fr5_accept_pptx_append_failure_preserves_intent() {
        // FR5/P1.2 (pptx kind): the pptx kind has no job directory,
        // so there is no receipt/manifest to preserve — but the
        // intent must survive an audit failure and the retry must
        // complete from it with exactly one event.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let _intent = committed_pptx_as(&root, "take-a", "tyler-welch", &auth);
        let log_path = root.join("audit").join("audit-log.jsonl");
        let _ = fs::remove_file(&log_path);
        fs::create_dir_all(&log_path).unwrap();
        let err = accept_managed_output(
            &root,
            "pptx",
            "take-a",
            "tyler-welch",
            accept_callback_pptx_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("audit"),
            "audit failure must fail the command, got {err}"
        );
        assert_eq!(accepted_events(&root).len(), 0);
        assert!(
            acceptance_intent_path(&root, "pptx", "take-a").is_file(),
            "the pptx intent must survive an audit failure so the retry can complete"
        );
        fs::remove_dir_all(&log_path).unwrap();
        let receipt = accept_managed_output(
            &root,
            "pptx",
            "take-a",
            "tyler-welch",
            accept_callback_pptx_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        assert_eq!(accepted_events(&root).len(), 1);
    }

    // FR5/P1.2 — unit tests for reconcile_failed_audit_append: the
    // "complete append followed by a reported sync error" case
    // cannot be injected end-to-end in this VM (the shell runs as
    // root, so chmod-based permission blocks do not apply, and
    // chattr +i fails on overlayfs), so it is covered here by
    // seeding the exact event in the log and calling the helper
    // directly. The Absent / Unknown paths are covered end-to-end
    // above (fr5_accept_append_failure_absent_preserves_partial_state,
    // fr5_accept_unreadable_audit_with_prior_different_intent_holds).

    fn fr5_identity_for(root_intent: &serde_json::Value) -> AcceptanceIdentity {
        AcceptanceIdentity {
            kind: "job".to_string(),
            row_id: "job-a".to_string(),
            transaction_id: root_intent["transaction_id"].as_str().unwrap().to_string(),
            output_sha256: root_intent["content_sha256"].as_str().unwrap().to_string(),
        }
    }

    // A job row accepted once, then the helper must report the
    // exact seeded event as Committed (the append-error path this
    // reconciles is: event written, flush/sync/readback reported
    // failed).
    #[test]
    fn fr5_reconcile_append_committed_when_event_present() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let _receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        let events = accepted_events(&root);
        assert_eq!(events.len(), 1);
        let event = events[0].clone();
        let identity = fr5_identity_for(&intent);
        match reconcile_failed_audit_append(&root, &identity, &event) {
            AuditAppendReconcile::Committed(recorded) => {
                assert_eq!(
                    recorded.get("receipt_digest").and_then(|v| v.as_str()),
                    event.get("receipt_digest").and_then(|v| v.as_str())
                );
            }
            other => panic!("expected Committed, got {other:?}"),
        }
    }

    // A row that was never accepted: the log reads cleanly and the
    // exact event is provably absent.
    #[test]
    fn fr5_reconcile_append_absent_when_log_clean() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let identity = fr5_identity_for(&intent);
        let receipt = serde_json::json!({
            "verdict": "PASS",
            "presenter_by": "Tyler Welch",
            "reviewer_by": "Muse",
        });
        let event = acceptance_audit_event(
            "job",
            "job-a",
            &identity,
            &receipt,
            &hex_64('c'),
            &hex_64('d'),
            &hex_64('e'),
        );
        match reconcile_failed_audit_append(&root, &identity, &event) {
            AuditAppendReconcile::Absent => {}
            other => panic!("expected Absent, got {other:?}"),
        }
    }

    // A torn tail in the log: presence cannot be proven either way.
    #[test]
    fn fr5_reconcile_append_unknown_when_torn() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let _receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        let events = accepted_events(&root);
        let event = events[0].clone();
        let identity = fr5_identity_for(&intent);
        // Append a torn (partial, no-newline) line to the log.
        let log_path = root.join("audit").join("audit-log.jsonl");
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&log_path)
            .unwrap();
        use std::io::Write as _;
        f.write_all(b"{\"kind\": \"job\", \"row_id\": \"job-a\"")
            .unwrap();
        f.sync_all().unwrap();
        match reconcile_failed_audit_append(&root, &identity, &event) {
            AuditAppendReconcile::Unknown(why) => {
                assert!(why.contains("torn"), "why: {why}");
            }
            other => panic!("expected Unknown, got {other:?}"),
        }
    }

    // An unreadable log (a directory at the path): presence unknown.
    #[test]
    fn fr5_reconcile_append_unknown_when_log_unreadable() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let _receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        let events = accepted_events(&root);
        let event = events[0].clone();
        let identity = fr5_identity_for(&intent);
        let log_path = root.join("audit").join("audit-log.jsonl");
        let _ = fs::remove_file(&log_path);
        fs::create_dir_all(&log_path).unwrap();
        match reconcile_failed_audit_append(&root, &identity, &event) {
            AuditAppendReconcile::Unknown(_) => {}
            other => panic!("expected Unknown, got {other:?}"),
        }
    }

    // The log commits a DIFFERENT decision for the same identity:
    // the attempted event cannot be the committed one — Unknown,
    // never Absent (the history must be reconciled by a human).
    #[test]
    fn fr5_reconcile_append_unknown_when_different_decision_committed() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let _receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        let events = accepted_events(&root);
        let event = events[0].clone();
        let identity = fr5_identity_for(&intent);
        let mut other_event = event.clone();
        other_event["receipt_digest"] = serde_json::json!(hex_64('f'));
        match reconcile_failed_audit_append(&root, &identity, &other_event) {
            AuditAppendReconcile::Unknown(why) => {
                assert!(why.contains("different decision"), "why: {why}");
            }
            other => panic!("expected Unknown, got {other:?}"),
        }
    }

    // --- FR6: P1.2 durable audit commitment ------------------------
    // A readable audit event is not a durable commit: the sync
    // that makes it survive a power loss can fail after the bytes
    // are visible in the page cache. The reconcile path and the
    // exact-retry / consumer-query paths must prove durability
    // (re-read + file sync + directory sync) before certifying.

    #[test]
    fn fr6_reconcile_unknown_when_sync_fails_after_complete_write() {
        // The event IS in the log (complete write landed), but the
        // sync that would make it durable fails: reconcile must
        // HOLD (Unknown), never certify a merely visible event.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let _receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        let events = accepted_events(&root);
        assert_eq!(events.len(), 1);
        let event = events[0].clone();
        let identity = fr5_identity_for(&intent);
        inject_audit_sync_failures(&root, 10);
        match reconcile_failed_audit_append(&root, &identity, &event) {
            AuditAppendReconcile::Unknown(why) => {
                assert!(
                    why.contains("sync") || why.contains("durab"),
                    "why: {why}"
                );
            }
            other => panic!("expected Unknown (sync failure), got {other:?}"),
        }
    }

    #[test]
    fn fr6_reconcile_committed_after_retry_sync_succeeds() {
        // One injected sync failure makes the first reconcile
        // HOLD; once the failure is gone the same event proves
        // durable and reconciles Committed.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let _receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        let events = accepted_events(&root);
        let event = events[0].clone();
        let identity = fr5_identity_for(&intent);
        inject_audit_sync_failures(&root, 1);
        match reconcile_failed_audit_append(&root, &identity, &event) {
            AuditAppendReconcile::Unknown(_) => {}
            other => panic!("expected Unknown on first reconcile, got {other:?}"),
        }
        match reconcile_failed_audit_append(&root, &identity, &event) {
            AuditAppendReconcile::Committed(_) => {}
            other => panic!("expected Committed on retry, got {other:?}"),
        }
    }

    #[test]
    fn fr6_reconcile_unknown_when_dir_sync_fails() {
        // The file sync succeeds but the directory sync (which
        // makes the file's own directory entry durable) fails:
        // still Unknown, never Committed.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let _receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        let events = accepted_events(&root);
        let event = events[0].clone();
        let identity = fr5_identity_for(&intent);
        inject_audit_dir_sync_failures(&root, 1);
        match reconcile_failed_audit_append(&root, &identity, &event) {
            AuditAppendReconcile::Unknown(why) => {
                assert!(
                    why.contains("sync") || why.contains("durab"),
                    "why: {why}"
                );
            }
            other => panic!("expected Unknown (dir sync failure), got {other:?}"),
        }
    }

    #[test]
    fn fr6_accept_sync_failure_holds_then_retry_succeeds_without_duplicate() {
        // Persistent sync failure: the fresh accept HOLDs (the
        // append wrote the complete event, the durability proof
        // cannot certify it), the intent survives, and the retry —
        // once sync works — completes with exactly one audit event.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        inject_audit_sync_failures(&root, 10);
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("HOLD") || err.contains("unknown"),
            "sync failure must HOLD, got {err}"
        );
        assert_eq!(
            accepted_events(&root).len(),
            1,
            "the complete write landed once; the HOLD must not duplicate it"
        );
        assert!(
            acceptance_intent_path(&root, "job", "job-a").is_file(),
            "the intent must survive the HOLD for the retry"
        );
        clear_injected_audit_fs_failures(&root);
        let receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        assert_eq!(
            accepted_events(&root).len(),
            1,
            "the retry must certify the one committed event, not append a second"
        );
    }

    #[test]
    fn fr6_accept_write_failure_absent_preserves_intent() {
        // The append fails at the write itself: the event is
        // provably absent, the intent and partial state survive,
        // and the retry completes with exactly one event.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        inject_audit_write_failures(&root, 1);
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("absent"),
            "a failed write must reconcile Absent, got {err}"
        );
        assert_eq!(accepted_events(&root).len(), 0);
        assert!(
            acceptance_intent_path(&root, "job", "job-a").is_file(),
            "the intent must survive the failed append for the retry"
        );
        clear_injected_audit_fs_failures(&root);
        let receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        assert_eq!(accepted_events(&root).len(), 1);
    }

    #[test]
    fn fr6_strict_reader_rejects_unterminated_complete_record() {
        // A complete JSON record without its terminating newline
        // is NOT a framed event: the strict reader counts it torn
        // and reconcile HOLDs, instead of certifying it.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let _receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        let events = accepted_events(&root);
        assert_eq!(events.len(), 1);
        let event = events[0].clone();
        let identity = fr5_identity_for(&intent);
        // The log already holds framed events from the accept
        // (only one is `output_accepted`); capture the strict
        // baseline before appending the copy.
        let (baseline, baseline_torn) = read_audit_events_strict(&root).unwrap();
        assert_eq!(baseline_torn, 0, "the accept must leave a clean log");
        // Append a byte-identical copy of the event with NO
        // trailing newline (a newline write that never landed).
        let log_path = root.join("audit").join("audit-log.jsonl");
        {
            use std::io::Write as _;
            let mut f = fs::OpenOptions::new().append(true).open(&log_path).unwrap();
            let text = serde_json::to_string(&event).unwrap();
            f.write_all(text.as_bytes()).unwrap();
            f.sync_all().unwrap();
        }
        // The LENIENT reader parses an unterminated complete line
        // as an event — that is why the test reads STRICT: the
        // certifying path must never see the unterminated copy.
        let (events, torn) = read_audit_events_strict(&root).unwrap();
        assert_eq!(
            events.len(),
            baseline.len(),
            "the unterminated copy is not an event"
        );
        assert_eq!(torn, 1, "the unterminated copy counts torn, got {events:?}");
        match reconcile_failed_audit_append(&root, &identity, &event) {
            AuditAppendReconcile::Unknown(why) => {
                assert!(why.contains("torn"), "why: {why}");
            }
            other => panic!("expected Unknown (torn), got {other:?}"),
        }
        assert!(
            accepted_decision(&root, "job", "job-a").is_none(),
            "an unterminated record must deny the consumer query too"
        );
    }

    #[test]
    fn fr6_append_repairs_missing_newline() {
        // A log ending in an unterminated line is repaired by the
        // next append under the lock: the pending line is
        // terminated first, so the new event lands as its own
        // framed record instead of concatenating onto the old one.
        let root = temp_dir();
        let _lock = acquire_registry_lock(&root).unwrap();
        let event_a = serde_json::json!({"event": "test", "n": 1});
        let event_b = serde_json::json!({"event": "test", "n": 2});
        append_audit_locked(&root, &event_a).unwrap();
        let log_path = root.join("audit").join("audit-log.jsonl");
        let mut raw = fs::read(&log_path).unwrap();
        assert_eq!(raw.last(), Some(&b'\n'));
        raw.pop();
        fs::write(&log_path, &raw).unwrap();
        append_audit_locked(&root, &event_b).unwrap();
        let (events, torn) = read_audit_events(&root);
        assert_eq!(torn, 0, "repair must leave no torn lines");
        assert_eq!(events.len(), 2, "both events must parse, got {events:?}");
        assert_eq!(events[0]["n"], 1);
        assert_eq!(events[1]["n"], 2);
    }

    #[test]
    fn fr6_reconcile_no_match_when_job_manifest_hash_missing() {
        // For a job the manifest hash is REQUIRED, not an
        // optional both-present comparison: a candidate event
        // without one never matches the committed decision.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let _receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        let events = accepted_events(&root);
        let event = events[0].clone();
        let identity = fr5_identity_for(&intent);
        assert!(
            event.get("manifest_sha256").and_then(|v| v.as_str()).is_some_and(|h| h.len() == 64),
            "fixture: the committed job event must carry a manifest hash"
        );
        // Candidate without the manifest hash: no match.
        let mut no_hash = event.clone();
        if let Some(map) = no_hash.as_object_mut() {
            map.remove("manifest_sha256");
        }
        match reconcile_failed_audit_append(&root, &identity, &no_hash) {
            AuditAppendReconcile::Unknown(why) => {
                assert!(why.contains("different decision"), "why: {why}");
            }
            other => panic!("expected Unknown (missing manifest hash), got {other:?}"),
        }
        // Candidate with a DIFFERENT manifest hash: no match.
        let mut other_hash = event.clone();
        other_hash["manifest_sha256"] = serde_json::json!(hex_64('f'));
        match reconcile_failed_audit_append(&root, &identity, &other_hash) {
            AuditAppendReconcile::Unknown(why) => {
                assert!(why.contains("different decision"), "why: {why}");
            }
            other => panic!("expected Unknown (different manifest hash), got {other:?}"),
        }
    }

    #[test]
    fn fr6_reconcile_pptx_event_without_manifest_hash_still_matches() {
        // Guard: the pptx kind carries no manifest hash, so the
        // required-hash rule must not apply to it — the exact
        // pptx event still reconciles Committed.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let _intent = committed_pptx_as(&root, "take-a", "tyler-welch", &auth);
        let receipt = accept_managed_output(
            &root,
            "pptx",
            "take-a",
            "tyler-welch",
            accept_callback_pptx_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        let events = accepted_events(&root);
        assert_eq!(events.len(), 1);
        let event = events[0].clone();
        assert!(
            event.get("manifest_sha256").is_none(),
            "fixture: the pptx event must carry no manifest hash"
        );
        let identity = AcceptanceIdentity {
            kind: "pptx".to_string(),
            row_id: "take-a".to_string(),
            transaction_id: event["transaction_id"].as_str().unwrap().to_string(),
            output_sha256: event["output_sha256"].as_str().unwrap().to_string(),
        };
        match reconcile_failed_audit_append(&root, &identity, &event) {
            AuditAppendReconcile::Committed(_) => {}
            other => panic!("expected Committed for pptx, got {other:?}"),
        }
    }

    #[test]
    fn fr6_accepted_decision_denies_unsynced_event() {
        // The consumer query must not certify a merely visible
        // event either: with audit sync failing it denies, and
        // once sync works it certifies the same event.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let _receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert!(accepted_decision(&root, "job", "job-a").is_some());
        inject_audit_sync_failures(&root, 10);
        assert!(
            accepted_decision(&root, "job", "job-a").is_none(),
            "an unsynced event must not certify"
        );
        clear_injected_audit_fs_failures(&root);
        assert!(
            accepted_decision(&root, "job", "job-a").is_some(),
            "the same event certifies once sync works"
        );
    }

    // --- FR7: P1.1 certification bypass + P1.2 manifest binding --------

    /// Rewrite every audit-log line through `f` (framed, synced).
    /// Used to strip or corrupt one event field in place while
    /// keeping the log otherwise intact.
    fn rewrite_audit_log_events(root: &Path, f: impl Fn(&mut serde_json::Value)) {
        let path = root.join("audit").join("audit-log.jsonl");
        let raw = fs::read(&path).unwrap();
        let mut out = String::new();
        for line in raw.split(|b| *b == b'\n') {
            if line.iter().all(|b| b.is_ascii_whitespace()) {
                continue;
            }
            let mut v: serde_json::Value = serde_json::from_slice(line).unwrap();
            f(&mut v);
            out.push_str(&serde_json::to_string(&v).unwrap());
            out.push('\n');
        }
        fs::write(&path, out).unwrap();
    }

    #[test]
    fn fr7_fresh_accept_dir_sync_failure_holds_then_retry_succeeds_without_duplicate() {
        // FR7/P1.1 — the file append succeeds but the directory
        // sync (which makes the audit entry durable) fails: the
        // fresh acceptance must HOLD, not return success on a
        // merely visible event. The retry — once sync works —
        // completes the exact retry with exactly one audit event.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        inject_audit_dir_sync_failures(&root, 10);
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("HOLD") || err.contains("durab"),
            "a failed directory sync must HOLD the fresh accept, got {err}"
        );
        assert_eq!(
            accepted_events(&root).len(),
            1,
            "the complete write landed once; the HOLD must not duplicate it"
        );
        assert!(
            acceptance_intent_path(&root, "job", "job-a").is_file(),
            "the intent must survive the HOLD for the retry"
        );
        clear_injected_audit_fs_failures(&root);
        let receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        assert_eq!(
            accepted_events(&root).len(),
            1,
            "the retry must certify the one committed event, not append a second"
        );
    }

    #[test]
    fn fr7_resume_accept_dir_sync_failure_holds_then_retry_succeeds() {
        // FR7/P1.1 — same bypass on the RESUME branch: an intent
        // survives a failed first append (write failure, event
        // provably absent); the resume's successful file append
        // with a failing directory sync must still HOLD, and the
        // retry completes with exactly one event.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        inject_audit_write_failures(&root, 1);
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(err.contains("absent"), "a failed write must reconcile Absent, got {err}");
        assert_eq!(accepted_events(&root).len(), 0);
        inject_audit_dir_sync_failures(&root, 10);
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("HOLD") || err.contains("durab"),
            "a failed directory sync must HOLD the resume accept, got {err}"
        );
        assert_eq!(
            accepted_events(&root).len(),
            1,
            "the resume append landed once; the HOLD must not duplicate it"
        );
        assert!(
            acceptance_intent_path(&root, "job", "job-a").is_file(),
            "the intent must survive the HOLD for the retry"
        );
        clear_injected_audit_fs_failures(&root);
        let receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        assert_eq!(
            accepted_events(&root).len(),
            1,
            "the retry must certify the one committed event, not append a second"
        );
    }

    #[test]
    fn fr7_strict_history_requires_job_manifest_hash() {
        // FR7/P1.2 — for a job, the manifest hash is part of the
        // binding: a matching event without one, with an empty one,
        // or with a malformed one HOLDs; conflicting hashes HOLD;
        // a valid hash certifies. The pptx kind carries no
        // manifest, so the rule must not apply to it.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let _receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        let events = accepted_events(&root);
        assert_eq!(events.len(), 1);
        let event = events[0].clone();
        let identity = fr5_identity_for(&intent);
        assert!(
            event
                .get("manifest_sha256")
                .and_then(|v| v.as_str())
                .is_some_and(is_sha256_hex),
            "fixture: the committed job event must carry a valid manifest hash"
        );
        // Valid hash: certifies.
        assert!(
            strict_accepted_history(&[event.clone()], 0, &identity)
                .unwrap()
                .is_some(),
            "a valid manifest hash must certify"
        );
        // Missing hash: HOLD.
        let mut no_hash = event.clone();
        if let Some(map) = no_hash.as_object_mut() {
            map.remove("manifest_sha256");
        }
        assert!(
            strict_accepted_history(&[no_hash], 0, &identity).is_err(),
            "a job event without a manifest hash must HOLD"
        );
        // Empty hash: HOLD.
        let mut empty_hash = event.clone();
        empty_hash["manifest_sha256"] = serde_json::json!("");
        assert!(
            strict_accepted_history(&[empty_hash], 0, &identity).is_err(),
            "a job event with an empty manifest hash must HOLD"
        );
        // Malformed hash: HOLD.
        let mut bad_hash = event.clone();
        bad_hash["manifest_sha256"] = serde_json::json!("not-a-sha256");
        assert!(
            strict_accepted_history(&[bad_hash], 0, &identity).is_err(),
            "a job event with a malformed manifest hash must HOLD"
        );
        // Conflicting hashes: HOLD.
        let mut other_hash = event.clone();
        other_hash["manifest_sha256"] = serde_json::json!(hex_64('f'));
        assert!(
            strict_accepted_history(&[event.clone(), other_hash], 0, &identity).is_err(),
            "conflicting manifest hashes must HOLD"
        );
        // PPTX: no manifest hash is the contract, and it certifies.
        let proot = temp_dir();
        let pauth = make_presenter(&proot, "tyler-welch");
        let _pintent = committed_pptx_as(&proot, "take-a", "tyler-welch", &pauth);
        let _preceipt = accept_managed_output(
            &proot,
            "pptx",
            "take-a",
            "tyler-welch",
            accept_callback_pptx_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        let pevents = accepted_events(&proot);
        assert_eq!(pevents.len(), 1);
        assert!(
            pevents[0].get("manifest_sha256").is_none(),
            "fixture: the pptx event must carry no manifest hash"
        );
        let pidentity = AcceptanceIdentity {
            kind: "pptx".to_string(),
            row_id: "take-a".to_string(),
            transaction_id: pevents[0]["transaction_id"].as_str().unwrap().to_string(),
            output_sha256: pevents[0]["output_sha256"].as_str().unwrap().to_string(),
        };
        assert!(
            strict_accepted_history(&pevents, 0, &pidentity)
                .unwrap()
                .is_some(),
            "a pptx event without a manifest hash must still certify"
        );
    }

    #[test]
    fn fr7_accepted_decision_denies_job_event_without_manifest_hash() {
        // FR7/P1.2 — the consumer query must not certify a job
        // acceptance whose audit event lost its manifest hash:
        // strip it from the log and the decision denies; restore
        // it and the same event certifies.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let _receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert!(accepted_decision(&root, "job", "job-a").is_some());
        rewrite_audit_log_events(&root, |e| {
            if let Some(map) = e.as_object_mut() {
                map.remove("manifest_sha256");
            }
        });
        assert!(
            accepted_decision(&root, "job", "job-a").is_none(),
            "a job event without a manifest hash must not certify"
        );
        // Restore the hash from the manifest file bytes: the same
        // event certifies again.
        let job_dir = root.join("jobs").join("job-a");
        let manifest_bytes = fs::read(job_dir.join("render-manifest.json")).unwrap();
        let manifest_sha = sha256_hex(&manifest_bytes);
        rewrite_audit_log_events(&root, |e| {
            e["manifest_sha256"] = serde_json::Value::String(manifest_sha.clone());
        });
        assert!(
            accepted_decision(&root, "job", "job-a").is_some(),
            "the restored hash must certify again"
        );
    }

    #[test]
    fn fr7_exact_retry_holds_when_job_manifest_hash_stripped() {
        // FR7/P1.2 — an exact retry must not certify (or heal)
        // from an audit event whose manifest hash was stripped:
        // the retry HOLDs instead of returning the committed
        // receipt, and restores nothing.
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
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        rewrite_audit_log_events(&root, |e| {
            if let Some(map) = e.as_object_mut() {
                map.remove("manifest_sha256");
            }
        });
        let err = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("manifest") || err.contains("HOLD"),
            "an exact retry over a hash-stripped event must HOLD, got {err}"
        );
        assert_eq!(
            accepted_events(&root).len(),
            1,
            "the HOLD must not append a second event"
        );
    }

    #[test]
    fn fr7_reconcile_holds_when_recorded_manifest_hash_malformed() {
        // FR7/P1.2 — append reconciliation: a recorded event whose
        // manifest hash is malformed must not reconcile Committed,
        // even when the candidate matches everything else.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let _receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        let events = accepted_events(&root);
        let event = events[0].clone();
        let identity = fr5_identity_for(&intent);
        rewrite_audit_log_events(&root, |e| {
            e["manifest_sha256"] = serde_json::json!("not-a-sha256");
        });
        match reconcile_failed_audit_append(&root, &identity, &event) {
            AuditAppendReconcile::Unknown(why) => {
                assert!(why.contains("manifest"), "why: {why}");
            }
            other => panic!("expected Unknown (malformed manifest hash), got {other:?}"),
        }
    }

    #[test]
    fn fr4_accept_pptx_first_acceptance_persists_intent_and_audit() {
        // The pptx kind has no receipt file: the intent is the durable
        // record of the exact decision bytes, and the audit event
        // binds both the decision digest and the receipt bytes hash.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let _intent = committed_pptx_as(&root, "take-a", "tyler-welch", &auth);
        let receipt = accept_managed_output(
            &root,
            "pptx",
            "take-a",
            "tyler-welch",
            accept_callback_pptx_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        assert_eq!(accepted_events(&root).len(), 1);
        let event = &accepted_events(&root)[0];
        assert!(event.get("receipt_digest").and_then(|v| v.as_str()).is_some());
        assert!(event.get("receipt_sha256").and_then(|v| v.as_str()).is_some());
        let intent_path = acceptance_intent_path(&root, "pptx", "take-a");
        assert!(intent_path.is_file(), "pptx acceptance must persist an intent");
        let stored: serde_json::Value =
            serde_json::from_slice(&fs::read(&intent_path).unwrap()).unwrap();
        assert_eq!(stored["receipt_digest"], event["receipt_digest"]);
        assert_eq!(stored["receipt_sha256"], event["receipt_sha256"]);
        assert!(accepted_decision(&root, "pptx", "take-a").is_some());
    }

    #[test]
    fn fr4_accept_pptx_exact_retry_returns_original() {
        // A pptx exact retry returns the intent's original receipt
        // (original timestamps) with no new audit event.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let _intent = committed_pptx_as(&root, "take-a", "tyler-welch", &auth);
        let receipt = accept_managed_output(
            &root,
            "pptx",
            "take-a",
            "tyler-welch",
            accept_callback_pptx_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        // The pptx callback stamps fixed times in this test helper,
        // so use a stamped variant through the job-shaped path: retry
        // with a different decision instead and confirm refusal, then
        // retry the same decision and confirm one event.
        let err = accept_managed_output(
            &root,
            "pptx",
            "take-a",
            "tyler-welch",
            accept_callback_pptx_pure("approved", "rejected", "Tyler Welch", "Muse", ""),
        )
        .unwrap_err();
        assert!(
            err.contains("different decision") || err.contains("already recorded"),
            "changed pptx decision must be refused, got {err}"
        );
        assert_eq!(accepted_events(&root).len(), 1);
        let receipt2 = accept_managed_output(
            &root,
            "pptx",
            "take-a",
            "tyler-welch",
            accept_callback_pptx_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt2, receipt, "exact pptx retry must return the original receipt");
        assert_eq!(accepted_events(&root).len(), 1);
    }

    #[test]
    fn fr4_accept_manifest_only_partial_heals() {
        // Kill after the manifest write but before the receipt write
        // (manifest carries the attachment, no receipt, no audit):
        // the retry completes the acceptance with one event.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let intent = committed_job_as(&root, "job-a", "tyler-welch", &auth);
        let sha = intent["content_sha256"].as_str().unwrap().to_string();
        let len = intent["content_bytes"].as_u64().unwrap();
        write_accept_fixtures(&root, "job-a", "tyler-welch", &sha, len);
        let job_dir = root.join("jobs").join("job-a");
        let mut manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(job_dir.join("render-manifest.json")).unwrap())
                .unwrap();
        manifest["acceptance_receipt"] = serde_json::Value::String("PASS".to_string());
        manifest["acceptance_receipt_path"] =
            serde_json::Value::String("acceptance.json".to_string());
        fs::write(
            job_dir.join("render-manifest.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();
        assert_eq!(accepted_events(&root).len(), 0);
        let receipt = accept_managed_output(
            &root,
            "job",
            "job-a",
            "tyler-welch",
            accept_callback_pure("approved", "approved", "Tyler Welch", "Muse", ""),
        )
        .unwrap();
        assert_eq!(receipt["verdict"], "PASS");
        assert_eq!(accepted_events(&root).len(), 1);
        assert!(accepted_decision(&root, "job", "job-a").is_some());
    }

    // --- fix round 31 (P1): transaction_id required for every current-shaped
    // row except the one explicit migrated-legacy-job shape. FR30's P1
    // finding: a real, committed v2 PPTX row with its transaction_id field
    // removed used to validate fine and check_access then granted access
    // through the weaker legacy policy -- bypassing COMMITTED-intent
    // checking, full identity binding, and live authorization re-check.
    // Mirrors `narration-sidecar/test_managed_output_store.py`'s
    // `TestTransactionIdRequiredOnCurrentRows` /
    // `TestDamagedModernRowNeverDowngradesToLegacy` exactly -- both
    // languages must agree.

    fn build_pptx_row(tx: Option<&str>) -> serde_json::Value {
        let mut row = serde_json::json!({
            "kind": "pptx", "id": "att-1", "presenter_id": "tyler-welch",
            "project_id": "proj-1", "step_id": "step-1",
            "destination": "PptxVideos/proj-1/takes/step-1/att-1.wav",
            "content_sha256": hex_64('a'), "content_bytes": 10,
            "status": "active", "authorization": {},
        });
        if let Some(tx) = tx {
            row["transaction_id"] = serde_json::Value::String(tx.to_string());
        }
        row
    }

    #[test]
    fn fr31_pptx_row_missing_transaction_id_is_rejected() {
        let row = build_pptx_row(None);
        let errors = validate_registry_doc(&serde_json::json!({
            "version": 2, "outputs": [row],
        }));
        assert!(
            errors.iter().any(|e| e.contains("transaction_id is required")),
            "got {errors:?}"
        );
    }

    #[test]
    fn fr31_pptx_row_null_transaction_id_is_rejected() {
        let mut row = build_pptx_row(Some("tx-1"));
        row["transaction_id"] = serde_json::Value::Null;
        let errors = validate_registry_doc(&serde_json::json!({
            "version": 2, "outputs": [row],
        }));
        assert!(
            errors.iter().any(|e| e.contains("transaction_id is required")),
            "got {errors:?}"
        );
    }

    #[test]
    fn fr31_pptx_row_empty_transaction_id_is_rejected() {
        let row = build_pptx_row(Some(""));
        let errors = validate_registry_doc(&serde_json::json!({
            "version": 2, "outputs": [row],
        }));
        assert!(
            errors.iter().any(|e| e.contains("transaction_id is required")),
            "got {errors:?}"
        );
    }

    #[test]
    fn fr31_fresh_job_row_missing_transaction_id_is_rejected_without_migration_marker() {
        // A brand-new job-kind row (no migrated_from_legacy marker) gets
        // NO exemption just because it is kind="job" -- only the exact
        // migrated-legacy shape is exempt.
        let mut row = build_pptx_row(None);
        row["kind"] = serde_json::Value::String("job".to_string());
        row["project_id"] = serde_json::Value::Null;
        row["step_id"] = serde_json::Value::Null;
        let errors = validate_registry_doc(&serde_json::json!({
            "version": 2, "outputs": [row],
        }));
        assert!(
            errors.iter().any(|e| e.contains("transaction_id is required")),
            "got {errors:?}"
        );
    }

    #[test]
    fn fr31_migrated_legacy_job_row_without_transaction_id_is_accepted() {
        let row = serde_json::json!({
            "kind": "job", "id": "narr-1", "presenter_id": "tyler-welch",
            "destination": "jobs/narr-1/output.mp4",
            "content_sha256": hex_64('b'), "content_bytes": 4,
            "status": "active", "migrated_from_legacy": true,
            "job_id": "narr-1", "output_file": "jobs/narr-1/output.mp4",
            "output_sha256": hex_64('b'),
        });
        let errors = validate_registry_doc(&serde_json::json!({
            "version": 2, "outputs": [row],
        }));
        assert_eq!(errors, Vec::<String>::new(), "got {errors:?}");
    }

    #[test]
    fn fr31_migrated_marker_on_a_pptx_row_never_exempts_it() {
        // Migration only ever produces job-shaped rows (true legacy rows
        // are always job_id/output_file/output_sha256); a crafted row
        // claiming the marker on kind="pptx" gets no exemption either --
        // "especially all PPTX" never skips the transaction_id rule.
        let mut row = build_pptx_row(None);
        row["migrated_from_legacy"] = serde_json::Value::Bool(true);
        let errors = validate_registry_doc(&serde_json::json!({
            "version": 2, "outputs": [row],
        }));
        assert!(
            errors.iter().any(|e| e.contains("transaction_id is required")),
            "got {errors:?}"
        );
    }

    #[test]
    fn fr31_migrated_legacy_row_missing_original_v1_fields_is_rejected() {
        let row = serde_json::json!({
            "kind": "job", "id": "narr-1", "presenter_id": "tyler-welch",
            "destination": "jobs/narr-1/output.mp4",
            "content_sha256": hex_64('b'), "content_bytes": 4,
            "status": "active", "migrated_from_legacy": true,
        });
        let errors = validate_registry_doc(&serde_json::json!({
            "version": 2, "outputs": [row],
        }));
        assert!(errors.iter().any(|e| e.contains("output_file is required")), "got {errors:?}");
        assert!(errors.iter().any(|e| e.contains("output_sha256 is required")), "got {errors:?}");
        assert!(errors.iter().any(|e| e.contains("job_id is required")), "got {errors:?}");
    }

    #[test]
    fn fr31_removing_transaction_id_from_a_real_committed_pptx_row_now_holds_the_whole_registry() {
        // Reproduces the exact independent controlled check the FR30
        // review ran -- a real, committed v2 PPTX row with its
        // transaction_id field removed used to validate fine and
        // check_access then granted access through the weaker legacy
        // policy. Now the whole registry HOLDs instead (fail closed)
        // and check_access denies.
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let _intent = committed_pptx_as(&root, "take-a", "tyler-welch", &auth);
        let (allowed, reason) = check_access(&root, "pptx", "take-a");
        assert!(allowed, "expected allowed before tamper, got {reason}");
        assert_eq!(reason, "committed + live bytes + authorization verified");

        let path = root.join("managed-outputs.json");
        let mut doc: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        for row in doc["outputs"].as_array_mut().unwrap() {
            if row.get("kind").and_then(|v| v.as_str()) == Some("pptx")
                && row.get("id").and_then(|v| v.as_str()) == Some("take-a")
            {
                row.as_object_mut().unwrap().remove("transaction_id");
            }
        }
        fs::write(&path, serde_json::to_string_pretty(&doc).unwrap()).unwrap();

        let err = read_registry(&root).unwrap_err();
        assert!(err.contains("transaction_id is required"), "got {err}");
        let (allowed, reason) = check_access(&root, "pptx", "take-a");
        assert!(!allowed);
        assert!(reason.contains("registry HOLD"), "got {reason}");
    }

    #[test]
    fn fr31_setting_transaction_id_to_null_on_a_real_committed_pptx_row_also_holds() {
        let root = temp_dir();
        let auth = make_presenter(&root, "tyler-welch");
        let _intent = committed_pptx_as(&root, "take-a", "tyler-welch", &auth);
        let path = root.join("managed-outputs.json");
        let mut doc: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        for row in doc["outputs"].as_array_mut().unwrap() {
            if row.get("kind").and_then(|v| v.as_str()) == Some("pptx")
                && row.get("id").and_then(|v| v.as_str()) == Some("take-a")
            {
                row["transaction_id"] = serde_json::Value::Null;
            }
        }
        fs::write(&path, serde_json::to_string_pretty(&doc).unwrap()).unwrap();

        let err = read_registry(&root).unwrap_err();
        assert!(err.contains("transaction_id is required"), "got {err}");
        let (allowed, reason) = check_access(&root, "pptx", "take-a");
        assert!(!allowed, "got {reason}");
    }

    // --- #872 fix-forward: enrollment artifact identity ------------------
    // Mirror of the Python TestEnrollmentArtifactIdentity battery: one
    // shared contract, same error prefixes, same legacy disposition.

    fn identity_presenter(
        root: &Path,
        model_id: &str,
        declared: Option<&str>,
        files: &[(&str, &[u8])],
        recorded_digest: Option<Option<String>>,
    ) -> PathBuf {
        let presenter = "tyler-welch";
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
        for (name, data) in files {
            let target = pdir.join(name);
            fs::create_dir_all(target.parent().unwrap()).unwrap();
            fs::write(&target, data).unwrap();
        }
        let mut enrollment = serde_json::json!({
            "version": 1, "presenter_id": presenter,
            "consent_receipt_version": 1, "consent_artifact_sha256": ahash,
            "model_id": model_id, "model_version": "0.1.7",
            "model_code_commit": "abc123", "weights_sha256": hex_64('a'),
            "reference_audio_sha256": hex_64('b'),
            "preprocessing_version": "chatterbox-prepare-conditionals-v1",
            "speaker_embedding_path": declared,
            "reference_clip_path": "reference.wav",
            "created_at": "2026-12-01T00:00:00Z", "last_used_at": null,
            "status": "active",
        });
        // recorded_digest: None = auto (digest of declared bytes when
        // present); Some(None) = omit the field; Some(Some(d)) = exact.
        match recorded_digest {
            None => {
                if let Some((_, data)) = files.iter().find(|(n, _)| Some(*n) == declared) {
                    enrollment["speaker_embedding_sha256"] =
                        serde_json::Value::String(sha256_hex(data));
                }
            }
            Some(Some(d)) => {
                enrollment["speaker_embedding_sha256"] = serde_json::Value::String(d);
            }
            Some(None) => {}
        }
        write_json(&pdir.join("enrollment.json"), &enrollment);
        pdir
    }

    #[test]
    fn fix872_consistent_chatterbox_enrollment_captures_real_digest() {
        let root = temp_dir();
        identity_presenter(&root, "chatterbox", Some("conditionals.pt"),
                           &[("conditionals.pt", b"conds-v1")], None);
        let snap = capture_authorization(&root, "tyler-welch").unwrap();
        assert_eq!(snap["model_id"], "chatterbox");
        assert_eq!(snap["speaker_embedding_sha256"], sha256_hex(b"conds-v1"));
        let (status, why) = check_authorization(&root, "tyler-welch", &snap);
        assert_eq!(status, AuthorizationStatus::Ok, "{why}");
    }

    #[test]
    fn fix872_declared_artifact_other_than_conditionals_is_refused() {
        let root = temp_dir();
        identity_presenter(&root, "chatterbox", Some("other.json"),
                           &[("other.json", b"declared-bytes"),
                             ("conditionals.pt", b"consumed-bytes")], None);
        let err = capture_authorization(&root, "tyler-welch").unwrap_err();
        assert!(err.starts_with("enrollment_artifact_mismatch"), "{err}");
    }

    #[test]
    fn fix872_absent_artifact_never_yields_null_digest_snapshot() {
        let root = temp_dir();
        identity_presenter(&root, "chatterbox", Some("conditionals.pt"), &[],
                           Some(Some(sha256_hex(b"conds-v1"))));
        let err = capture_authorization(&root, "tyler-welch").unwrap_err();
        assert!(err.starts_with("enrollment_artifact_missing"), "{err}");
    }

    #[test]
    fn fix872_missing_recorded_digest_is_refused_with_reenroll() {
        let root = temp_dir();
        identity_presenter(&root, "chatterbox", Some("conditionals.pt"),
                           &[("conditionals.pt", b"conds-v1")], Some(None));
        let err = capture_authorization(&root, "tyler-welch").unwrap_err();
        assert!(err.starts_with("enrollment_artifact_digest_missing"), "{err}");
        assert!(err.contains("re-enroll"), "{err}");
    }

    #[test]
    fn fix872_swapped_artifact_bytes_are_refused_at_capture() {
        let root = temp_dir();
        identity_presenter(&root, "chatterbox", Some("conditionals.pt"),
                           &[("conditionals.pt", b"someone-elses-conds")],
                           Some(Some(sha256_hex(b"conds-v1"))));
        let err = capture_authorization(&root, "tyler-welch").unwrap_err();
        assert!(err.starts_with("enrollment_artifact_digest_mismatch"), "{err}");
    }

    #[test]
    fn fix872_wrong_engine_enrollment_is_refused_with_reenroll() {
        let root = temp_dir();
        identity_presenter(&root, "openvoice-v2", Some("speaker_embedding.json"),
                           &[("speaker_embedding.json", b"{\"se\": [0.1]}"),
                             ("conditionals.pt", b"conds-v1")], None);
        let err = capture_authorization(&root, "tyler-welch").unwrap_err();
        assert!(err.starts_with("enrollment_wrong_engine"), "{err}");
        assert!(err.contains("re-enroll"), "{err}");
    }

    #[test]
    fn fix872_non_contained_or_absent_declared_path_is_refused() {
        for declared in [Some("../outside.pt"), Some("sub/conditionals.pt"),
                         Some(""), None] {
            let root = temp_dir();
            let outside = root.join("presenters").join("outside.pt");
            fs::create_dir_all(outside.parent().unwrap()).unwrap();
            fs::write(&outside, b"outside-bytes").unwrap();
            identity_presenter(&root, "chatterbox", declared,
                               &[("conditionals.pt", b"conds-v1")],
                               Some(Some(sha256_hex(b"conds-v1"))));
            let err = capture_authorization(&root, "tyler-welch").unwrap_err();
            assert!(err.starts_with("enrollment_artifact_mismatch"),
                    "declared {declared:?}: {err}");
        }
        // Absolute declared path (platform-shaped).
        let root = temp_dir();
        let outside = root.join("outside.pt");
        fs::write(&outside, b"outside-bytes").unwrap();
        identity_presenter(&root, "chatterbox",
                           Some(outside.to_str().unwrap()),
                           &[("conditionals.pt", b"conds-v1")],
                           Some(Some(sha256_hex(b"conds-v1"))));
        let err = capture_authorization(&root, "tyler-welch").unwrap_err();
        assert!(err.starts_with("enrollment_artifact_mismatch"), "{err}");
    }

    #[cfg(unix)]
    #[test]
    fn fix872_symlinked_conditionals_escaping_presenter_dir_is_refused() {
        let root = temp_dir();
        let pdir = identity_presenter(&root, "chatterbox",
                                      Some("conditionals.pt"), &[],
                                      Some(Some(sha256_hex(b"outside-bytes"))));
        let outside = root.join("outside-conditionals.pt");
        fs::write(&outside, b"outside-bytes").unwrap();
        std::os::unix::fs::symlink(&outside, pdir.join("conditionals.pt")).unwrap();
        let err = capture_authorization(&root, "tyler-welch").unwrap_err();
        assert!(err.starts_with("enrollment_artifact_mismatch"), "{err}");
    }

    #[test]
    fn fix872_empty_artifact_is_refused() {
        let root = temp_dir();
        identity_presenter(&root, "chatterbox", Some("conditionals.pt"),
                           &[("conditionals.pt", b"")],
                           Some(Some(sha256_hex(b""))));
        let err = capture_authorization(&root, "tyler-welch").unwrap_err();
        assert!(err.starts_with("enrollment_artifact_missing"), "{err}");
    }

    #[test]
    fn fix872_artifact_changed_between_binding_and_publication_refuses() {
        let root = temp_dir();
        let pdir = identity_presenter(&root, "chatterbox",
                                      Some("conditionals.pt"),
                                      &[("conditionals.pt", b"conds-v1")], None);
        let snap = capture_authorization(&root, "tyler-welch").unwrap();
        fs::write(pdir.join("conditionals.pt"), b"conds-v2-swapped").unwrap();
        let (status, why) = check_authorization(&root, "tyler-welch", &snap);
        assert_eq!(status, AuthorizationStatus::Mismatch, "{why}");
        assert!(verify_authorization(&root, "tyler-welch", &snap).is_err());
    }

    #[test]
    fn fix872_artifact_deleted_between_binding_and_publication_refuses() {
        let root = temp_dir();
        let pdir = identity_presenter(&root, "chatterbox",
                                      Some("conditionals.pt"),
                                      &[("conditionals.pt", b"conds-v1")], None);
        let snap = capture_authorization(&root, "tyler-welch").unwrap();
        fs::remove_file(pdir.join("conditionals.pt")).unwrap();
        let (status, why) = check_authorization(&root, "tyler-welch", &snap);
        assert_eq!(status, AuthorizationStatus::Unavailable, "{why}");
        assert!(verify_authorization(&root, "tyler-welch", &snap).is_err());
    }
}
