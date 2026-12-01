//! Cross-language acceptance tests (R01, R06): the Python sidecar
//! publishes managed outputs (real subprocess writers), the Rust core
//! consumes them (registry read, access check, revocation). This is
//! the proof the two implementations share ONE on-disk contract —
//! not two parallel registries that happen to agree in unit tests.
//!
//! Requires `python3` on PATH (the sidecar runs on Python on every
//! machine that runs the app; the fixture/publisher code is stdlib
//! only). If python3 is absent the test FAILS loudly — a missing
//! publisher is not a pass.

use forge_capture_core::managed_output_store as store;
use forge_capture_core::narration;
use std::path::{Path, PathBuf};
use std::process::Command;

fn sidecar_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("narration-sidecar")
}

fn temp_dir(suffix: &str) -> PathBuf {
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!(
        "forge-crosslang-{suffix}-{}-{n}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn python3() -> String {
    // The sidecar's venv python is not on PATH in CI; the system
    // python3 is stdlib-only and sufficient (the store is pure stdlib).
    "python3".to_string()
}

/// Build the consent/enrollment fixtures with the Python store's own
/// fixture builder, so the Rust side consumes exactly what the Python
/// side produces.
fn build_fixtures(root: &Path, presenters: &[&str]) {
    let driver = root.parent().unwrap().join("build_fixtures.py");
    let mut lines = vec![
        "import sys".to_string(),
        format!("sys.path.insert(0, {:?})", sidecar_dir().to_string_lossy()),
        "from pathlib import Path".to_string(),
        "from managed_output_test_support import make_presenter".to_string(),
        format!("root = Path({:?})", root.to_string_lossy()),
    ];
    for p in presenters {
        lines.push(format!("make_presenter(root, {p:?})"));
        // The revocation's derived-asset list expects a reference clip.
        lines.push(format!(
            "(root / 'presenters' / {p:?} / 'reference.wav').write_bytes(b'fake reference audio')"
        ));
    }
    std::fs::write(&driver, lines.join("\n")).unwrap();
    let out = Command::new(python3())
        .arg(&driver)
        .output()
        .expect("python3 must run to build fixtures");
    assert!(
        out.status.success(),
        "fixture build failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

/// Publish one output with the Python store (real subprocess writer).
/// Returns the process output for failure diagnosis.
fn python_publish(
    root: &Path,
    presenter: &str,
    kind: &str,
    id: &str,
    project: &str,
    step: &str,
) -> std::process::Output {
    Command::new(python3())
        .arg(sidecar_dir().join("managed_output_test_support.py"))
        .arg("--publish")
        .arg(root)
        .arg(presenter)
        .arg(kind)
        .arg(id)
        .arg(project)
        .arg(step)
        .output()
        .expect("python3 must run to publish")
}

fn write_job_manifest(root: &Path, job_id: &str, presenter: &str, status: &str) {
    let job_dir = root.join("jobs").join(job_id);
    std::fs::create_dir_all(&job_dir).unwrap();
    let manifest = serde_json::json!({
        "version": 1, "job_id": job_id, "job_type": "narrate",
        "presenter_id": presenter, "consent_receipt_version": 1,
        "capture_file": "capture.mp4", "capture_path": "library/capture.mp4",
        "capture_sha256": "a".repeat(64),
        "model_id": "openvoice-v2", "model_version": "checkpoints_v2_0417",
        "script_sha256": "b".repeat(64),
        "created_at": "2026-12-01T00:00:00Z", "status": status,
    });
    std::fs::write(
        job_dir.join("job.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
}

#[test]
fn python_writers_rust_consumer_concurrent() {
    // R01, cross-language: four real Python publisher processes
    // (job/job, job/PPTX, PPTX/PPTX, two presenters) publish
    // concurrently; the Rust store then reads the registry, checks
    // access, and verifies the audit log. No lost entries, no audit
    // corruption, every event exactly once.
    let parent = temp_dir("r01");
    let root = parent.join("narration");
    std::fs::create_dir_all(&root).unwrap();
    build_fixtures(&root, &["tyler-welch", "josh-morgan"]);
    let jobs = [
        ("tyler-welch", "job", "job-a", "", ""),
        ("josh-morgan", "job", "job-b", "", ""),
        ("tyler-welch", "pptx", "take-1", "proj-one", "step-1"),
        ("josh-morgan", "pptx", "take-2", "proj-one", "step-1"),
    ];
    let mut children = Vec::new();
    for (presenter, kind, id, project, step) in jobs {
        let child = Command::new(python3())
            .arg(sidecar_dir().join("managed_output_test_support.py"))
            .arg("--publish")
            .arg(&root)
            .arg(presenter)
            .arg(kind)
            .arg(id)
            .arg(project)
            .arg(step)
            .spawn()
            .expect("python3 must spawn the publisher");
        children.push((format!("{kind}/{id}"), child));
    }
    for (label, mut child) in children {
        let status = child.wait().expect("publisher must exit");
        assert!(status.success(), "publisher {label} failed");
    }
    let doc = store::read_registry(&root).unwrap();
    let outputs = doc["outputs"].as_array().unwrap();
    assert_eq!(outputs.len(), 4);
    let mut ids: Vec<(String, String)> = outputs
        .iter()
        .map(|r| {
            (
                r["kind"].as_str().unwrap().to_string(),
                r["id"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    ids.sort();
    assert_eq!(
        ids,
        vec![
            ("job".to_string(), "job-a".to_string()),
            ("job".to_string(), "job-b".to_string()),
            ("pptx".to_string(), "take-1".to_string()),
            ("pptx".to_string(), "take-2".to_string()),
        ]
    );
    let tx_ids: Vec<&str> = outputs
        .iter()
        .map(|r| r["transaction_id"].as_str().unwrap())
        .collect();
    let mut uniq = tx_ids.clone();
    uniq.sort();
    uniq.dedup();
    assert_eq!(
        uniq.len(),
        4,
        "every publication needs its own transaction id"
    );
    for (kind, id) in &ids {
        assert!(
            store::check_access(&root, kind, id).0,
            "committed {kind}/{id} must be accessible from Rust"
        );
    }
    let (events, torn) = store::read_audit_events(&root);
    assert_eq!(torn, 0);
    let pub_events = events
        .iter()
        .filter(|e| tx_ids.contains(&e["transaction_id"].as_str().unwrap_or("")))
        .count();
    assert_eq!(pub_events, 4);
}

#[test]
fn rust_revocation_consumes_python_published_outputs() {
    // R06: the actual Rust execute_revocation on Python-created
    // outputs — a committed legacy job, a committed PPTX take, and an
    // unresolved intent-owned job — plus an unrelated presenter's job
    // that must survive untouched.
    let parent = temp_dir("r06");
    let root = parent.join("narration");
    std::fs::create_dir_all(&root).unwrap();
    build_fixtures(&root, &["tyler-welch", "josh-morgan"]);

    // Committed job (Python publisher) + manifest so revocation's
    // scan can inventory it. Canonical narr- ids: scan_jobs only
    // inventories valid job ids (narration_job_id_valid).
    let out = python_publish(&root, "tyler-welch", "job", "narr-aaaaaaaaaaaaaaaa", "", "");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    write_job_manifest(&root, "narr-aaaaaaaaaaaaaaaa", "tyler-welch", "done");
    // Committed PPTX take.
    let out = python_publish(&root, "tyler-welch", "pptx", "take-1", "proj-one", "step-1");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    // Unrelated presenter's committed job (must survive).
    let out = python_publish(&root, "josh-morgan", "job", "narr-bbbbbbbbbbbbbbbb", "", "");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    write_job_manifest(&root, "narr-bbbbbbbbbbbbbbbb", "josh-morgan", "done");

    // Unresolved intent-owned job: drive a job to FILES_PUBLISHED
    // with the Python store and leave it there (crash simulation).
    // The job dir needs a manifest (revocation scans it) and a
    // .processing marker.
    let driver = parent.join("drive_intent.py");
    std::fs::write(
        &driver,
        format!(
            "import sys\nsys.path.insert(0, {:?})\nfrom pathlib import Path\n\
             from managed_output_test_support import make_presenter, _drive_to_state\n\
             root = Path({:?})\nauth = make_presenter(root, 'tyler-welch')\n\
             intent, _ = _drive_to_state(root, 'narr-cccccccccccccccc', auth, 'FILES_PUBLISHED')\n\
             print(intent['transaction_id'])\n",
            sidecar_dir().to_string_lossy(),
            root.to_string_lossy()
        ),
    )
    .unwrap();
    let out = Command::new(python3()).arg(&driver).output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let intent_tx = String::from_utf8_lossy(&out.stdout).trim().to_string();
    assert!(!intent_tx.is_empty());
    write_job_manifest(&root, "narr-cccccccccccccccc", "tyler-welch", "processing");
    std::fs::write(
        root.join("jobs")
            .join("narr-cccccccccccccccc")
            .join(".processing"),
        b"",
    )
    .unwrap();
    // A queued job for the plan (blocked, not published).
    write_job_manifest(&root, "narr-dddddddddddddddd", "tyler-welch", "queued");
    std::fs::write(
        root.join("jobs")
            .join("narr-dddddddddddddddd")
            .join(".queued"),
        b"",
    )
    .unwrap();

    let receipt =
        narration::execute_revocation(&root, "tyler-welch", "Presenter withdrew consent.")
            .expect("revocation must succeed");
    // Job + PPTX rows unpublished (job via the plan, PPTX via the store).
    assert!(receipt
        .unpublished_outputs
        .contains(&"narr-aaaaaaaaaaaaaaaa".to_string()));
    assert!(receipt.unpublished_outputs.contains(&"take-1".to_string()));
    // The unresolved intent was revoked (its finals deleted).
    assert!(receipt.aborted_intents.contains(&intent_tx));
    assert!(!root
        .join("jobs")
        .join("narr-cccccccccccccccc")
        .join("output.mp4")
        .exists());
    // The committed job's file is unpublished, not deleted.
    assert!(root
        .join("jobs")
        .join("narr-aaaaaaaaaaaaaaaa")
        .join("output.mp4")
        .exists());
    // Access denied for both revoked outputs.
    assert!(!store::check_access(&root, "job", "narr-aaaaaaaaaaaaaaaa").0);
    assert!(!store::check_access(&root, "pptx", "take-1").0);
    // Consent + enrollment revoked; source capture + audit preserved.
    let consent: serde_json::Value = serde_json::from_slice(
        &std::fs::read(
            root.join("presenters")
                .join("tyler-welch")
                .join("consent.json"),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(consent["status"], "revoked");
    assert!(root.join("audit").join("audit-log.jsonl").is_file());
    // Unrelated presenter's job survives: still active + accessible.
    let doc = store::read_registry(&root).unwrap();
    let row = store::find_row(&doc, "job", "narr-bbbbbbbbbbbbbbbb").unwrap();
    assert_eq!(row["status"], "active");
    assert!(store::check_access(&root, "job", "narr-bbbbbbbbbbbbbbbb").0);
    // The queued job was blocked.
    assert!(receipt
        .blocked_jobs
        .contains(&"narr-dddddddddddddddd".to_string()));
}
