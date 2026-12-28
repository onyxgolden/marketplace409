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
    // Real-Windows evidence (2026-12-02 battery): "python3" is a
    // Unix/macOS naming convention. On real Windows the working
    // interpreter is invoked as "python" or via the "py" launcher,
    // and "python3"/"python" on PATH are frequently the Microsoft
    // Store's disabled execution-alias stubs, which exit with an
    // install-from-Store message rather than running. Probe real
    // candidates by actually invoking them, in the order a working
    // machine is most likely to satisfy; still fail loudly (per this
    // function's own contract) when nothing on PATH actually runs.
    for candidate in ["python3", "python", "py"] {
        let works = Command::new(candidate)
            .arg("--version")
            .output()
            .map(|out| out.status.success())
            .unwrap_or(false);
        if works {
            return candidate.to_string();
        }
    }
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

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    let digest = sha2::Sha256::digest(bytes);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// Write the runner-shaped job records for an already-published job:
/// job.json (presenter binding), a result.json whose render names the
/// bare output file (the production runner writes "output.mp4", not
/// the staging path the test publisher records), and a valid
/// render-manifest.json bound to the live bytes.
fn write_accept_fixtures(root: &Path, job_id: &str, presenter: &str) {
    let job_dir = root.join("jobs").join(job_id);
    let bytes = std::fs::read(job_dir.join("output.mp4")).unwrap();
    let sha = sha256_hex(&bytes);
    let len = bytes.len() as u64;
    write_job_manifest(root, job_id, presenter, "done");
    // The production runner writes the full NarrationResult shape
    // (narration_runner.py make_result); the accept gate parses
    // result.json into that typed struct, so the fixture must carry
    // every required field.
    std::fs::write(
        job_dir.join("result.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "version": 1, "job_id": job_id, "status": "done",
            "failure_reason": null,
            "segments": [{"step_id": "step-1", "audio_file": "seg.wav",
                          "audio_sha256": "e".repeat(64), "duration_sec": 5.0,
                          "real_time_factor": 1.0}],
            "render": {"output_file": "output.mp4", "output_sha256": sha,
                       "output_bytes": len, "ffmpeg_version": "7.0",
                       "ffmpeg_command": "ffmpeg -i in.wav output.mp4",
                       "captions_file": "", "render_sec": 1.0},
            "resources": {"peak_vram_mib": null, "peak_ram_mib": null, "gpu": ""},
            "outbound_requests": [],
            "model": {"model_id": "openvoice-v2", "model_version": "v2",
                      "code_commit": "abc123", "weights_sha256": "d".repeat(64),
                      "base_tts": "", "base_tts_commit": ""},
            "consent_receipt_version": 1,
            "completed_at": "2026-12-01T00:00:00Z",
        }))
        .unwrap(),
    )
    .unwrap();
    std::fs::write(
        job_dir.join("render-manifest.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "version": 1, "job_id": job_id,
            "input_hashes": {"capture_sha256": "a".repeat(64),
                             "script_sha256": "b".repeat(64),
                             "reference_audio_sha256": "c".repeat(64)},
            "model_hashes": {"model_id": "openvoice-v2",
                             "code_commit": "abc123",
                             "weights_sha256": "d".repeat(64)},
            "ffmpeg_version": "7.0",
            "ffmpeg_command": "ffmpeg -i in.wav output.mp4",
            "consent_receipt_version": 1,
            "output_hash": sha,
            "caption_path": "",
            "acceptance_receipt": null,
        }))
        .unwrap(),
    )
    .unwrap();
}

#[test]
fn rust_recovery_quarantines_python_conflicting_intent() {
    // FR2/P1.2 cross-language: Python publishes committed job A
    // (tyler); a second Python process drives a conflicting
    // unresolved intent B (gabby, same destination, different bytes)
    // and crashes. Rust recovery must quarantine B WITHOUT deleting
    // A's committed bytes — the conflict check is shared, not
    // per-language.
    let parent = temp_dir("fr2-conflict");
    let root = parent.join("narration");
    std::fs::create_dir_all(&root).unwrap();
    build_fixtures(&root, &["tyler-welch", "gabby-smith"]);

    let out = python_publish(&root, "tyler-welch", "job", "narr-aaaaaaaaaaaaaaaa", "", "");
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(store::check_access(&root, "job", "narr-aaaaaaaaaaaaaaaa").0);

    // Conflicting intent B, driven by a real Python subprocess.
    let driver = parent.join("drive_conflict.py");
    std::fs::write(
        &driver,
        format!(
            "import sys\nsys.path.insert(0, {:?})\nfrom pathlib import Path\n\
             import managed_output_store as store\n\
             from managed_output_test_support import sha256_bytes\n\
             root = Path({:?})\n\
             auth = store.capture_authorization(root, 'gabby-smith')\n\
             data = b'conflicting fake mp4 bytes'\n\
             render = {{'output_sha256': sha256_bytes(data), 'output_bytes': len(data)}}\n\
             with store.registry_lock(root):\n\
             \tintent = store.create_intent(root, kind='job', row_id='narr-aaaaaaaaaaaaaaaa',\n\
             \t\tpresenter_id='gabby-smith', destination='jobs/narr-aaaaaaaaaaaaaaaa/output.mp4',\n\
             \t\tcontent_sha256=render['output_sha256'], content_bytes=render['output_bytes'],\n\
             \t\tauthorization=auth, derivatives=[])\n\
             \tprint(intent['transaction_id'])\n",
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
    let tx_b = String::from_utf8_lossy(&out.stdout).trim().to_string();
    assert!(!tx_b.is_empty());

    let report = store::recover_unresolved_intents(&root).unwrap();
    assert!(
        report.uncertain.contains(&tx_b),
        "conflicting B must quarantine, got {report:?}"
    );
    assert!(report.revoked.is_empty() && report.aborted.is_empty());
    assert!(root
        .join("jobs")
        .join("narr-aaaaaaaaaaaaaaaa")
        .join("output.mp4")
        .is_file());
    assert!(store::check_access(&root, "job", "narr-aaaaaaaaaaaaaaaa").0);
}

#[test]
fn rust_accept_after_python_publish() {
    // FR2/P1.3 cross-language: Python publishes committed job A; the
    // Rust accept path reloads job/result/render-manifest under the
    // locks, binds the row presenter, writes the receipt + manifest
    // attachment, and audits output_accepted exactly once — and a
    // retry audits nothing new.
    let parent = temp_dir("fr2-accept");
    let root = parent.join("narration");
    std::fs::create_dir_all(&root).unwrap();
    build_fixtures(&root, &["tyler-welch"]);

    let out = python_publish(&root, "tyler-welch", "job", "narr-aaaaaaaaaaaaaaaa", "", "");
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    write_accept_fixtures(&root, "narr-aaaaaaaaaaaaaaaa", "tyler-welch");

    let accept_cb = |ctx: &store::AcceptanceContext| -> Result<serde_json::Value, String> {
        let receipt = serde_json::json!({
            "version": 1, "job_id": "narr-aaaaaaaaaaaaaaaa",
            "output_sha256": ctx.output_sha256,
            "presenter_decision": "approved", "presenter_by": "Tyler Welch",
            "reviewer_decision": "approved", "reviewer_by": "Muse",
            "verdict": "PASS",
            "transaction_id": ctx.row["transaction_id"],
        });
        let job_dir = ctx.job_dir.clone();
        std::fs::write(
            job_dir.join("acceptance.json"),
            serde_json::to_string_pretty(&receipt).unwrap(),
        )
        .map_err(|e| format!("cannot write acceptance.json: {e}"))?;
        let mut manifest = ctx.render_manifest.clone();
        manifest["acceptance_receipt"] = serde_json::Value::String("PASS".to_string());
        manifest["acceptance_receipt_path"] =
            serde_json::Value::String("acceptance.json".to_string());
        std::fs::write(
            job_dir.join("render-manifest.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .map_err(|e| format!("cannot write render-manifest.json: {e}"))?;
        Ok(receipt)
    };
    let receipt = store::accept_managed_output(
        &root,
        "job",
        "narr-aaaaaaaaaaaaaaaa",
        "tyler-welch",
        accept_cb,
    )
    .unwrap();
    assert_eq!(receipt["verdict"], "PASS");
    let (events, torn) = store::read_audit_events(&root);
    assert_eq!(torn, 0);
    let accepted: Vec<&serde_json::Value> = events
        .iter()
        .filter(|e| e.get("event").and_then(|v| v.as_str()) == Some("output_accepted"))
        .collect();
    assert_eq!(accepted.len(), 1);
    assert_eq!(accepted[0]["job_id"], "narr-aaaaaaaaaaaaaaaa");
    // Idempotent retry: no second audit event.
    let receipt2 = store::accept_managed_output(
        &root,
        "job",
        "narr-aaaaaaaaaaaaaaaa",
        "tyler-welch",
        |ctx: &store::AcceptanceContext| -> Result<serde_json::Value, String> {
            Ok(serde_json::json!({
                "version": 1, "job_id": "narr-aaaaaaaaaaaaaaaa",
                "output_sha256": ctx.output_sha256,
                "presenter_decision": "approved", "presenter_by": "Tyler Welch",
                "reviewer_decision": "approved", "reviewer_by": "Muse",
                "verdict": "PASS",
                "transaction_id": ctx.row["transaction_id"],
            }))
        },
    )
    .unwrap();
    assert_eq!(receipt2["verdict"], "PASS");
    let (events, _) = store::read_audit_events(&root);
    assert_eq!(
        events
            .iter()
            .filter(|e| e.get("event").and_then(|v| v.as_str()) == Some("output_accepted"))
            .count(),
        1
    );
}

#[test]
fn legacy_reenroll_then_rust_revocation_leaves_no_derived_conditioning() {
    // #902 fix-forward, cross-language: a legacy OpenVoice enrollment
    // is re-enrolled by the real Python runner (fake model stack,
    // synthetic bytes only), then revoked by the real Rust
    // transaction. The legacy embedding must be deleted by the
    // migration itself, and revocation must leave no derived
    // conditioning or reference clip behind.
    let parent = temp_dir("902-legacy");
    let root = parent.join("narration");
    std::fs::create_dir_all(&root).unwrap();
    build_fixtures(&root, &["tyler-welch"]);
    let pdir = root.join("presenters").join("tyler-welch");
    std::fs::write(pdir.join("speaker_embedding.json"), b"{\"se\": [0.1]}").unwrap();
    std::fs::write(
        pdir.join("enrollment.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "version": 1, "presenter_id": "tyler-welch", "status": "active",
            "model_id": "openvoice-v2",
            "speaker_embedding_path": "speaker_embedding.json",
            "reference_clip_path": "reference.wav",
        }))
        .unwrap(),
    )
    .unwrap();

    let driver = parent.join("reenroll_legacy.py");
    std::fs::write(
        &driver,
        format!(
            "import sys, types\nsys.path.insert(0, {:?})\nfrom pathlib import Path\n\
             import narration_runner as runner\n\
             class FakeConds:\n\
             \tdef save(self, path):\n\
             \t\tPath(path).write_bytes(b're-derived-conditionals')\n\
             class FakeModel:\n\
             \tdef prepare_conditionals(self, wav, exaggeration=0.5):\n\
             \t\tself.conds = FakeConds()\n\
             class FakeTTS:\n\
             \t@classmethod\n\
             \tdef from_local(cls, ckpt_dir, device):\n\
             \t\treturn FakeModel()\n\
             fake_torch = types.ModuleType('torch')\n\
             fake_torch.cuda = types.SimpleNamespace(is_available=lambda: False)\n\
             sys.modules['torch'] = fake_torch\n\
             fake_tts = types.ModuleType('chatterbox.tts')\n\
             fake_tts.ChatterboxTTS = FakeTTS\n\
             fake_pkg = types.ModuleType('chatterbox')\n\
             fake_pkg.tts = fake_tts\n\
             sys.modules['chatterbox'] = fake_pkg\n\
             sys.modules['chatterbox.tts'] = fake_tts\n\
             runner.validate_weights_receipt = lambda *a: runner.WEIGHTS_SHA256_PINNED\n\
             runner.weights_sha256 = lambda *a: runner.WEIGHTS_SHA256_PINNED\n\
             root = Path({:?})\n\
             enrollment = runner.enroll_presenter(root, 'tyler-welch', root / 'weights')\n\
             print(enrollment['revocable_artifacts'])\n",
            sidecar_dir().to_string_lossy(),
            root.to_string_lossy()
        ),
    )
    .unwrap();
    let out = Command::new(python3()).arg(&driver).output().unwrap();
    assert!(
        out.status.success(),
        "re-enroll driver failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    // Migration deleted the legacy embedding; it is not orphaned
    // behind the new Chatterbox record.
    assert!(!pdir.join("speaker_embedding.json").exists());
    assert_eq!(
        std::fs::read(pdir.join("conditionals.pt")).unwrap(),
        b"re-derived-conditionals"
    );

    let receipt = narration::execute_revocation(&root, "tyler-welch", "Withdrawn.")
        .expect("revocation must succeed");
    for gone in ["reference.wav", "conditionals.pt", "speaker_embedding.json"] {
        assert!(
            receipt.deleted_assets.contains(&gone.to_string()),
            "receipt names {gone}: {:?}",
            receipt.deleted_assets
        );
        assert!(!pdir.join(gone).exists(), "{gone} deleted");
    }
    assert!(pdir.join("consent.json").is_file());
    let staging_left: Vec<String> = std::fs::read_dir(&pdir)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.starts_with(".conditionals-"))
        .collect();
    assert!(
        staging_left.is_empty(),
        "no staging remains: {staging_left:?}"
    );
}

#[test]
fn killed_loader_staging_is_revoked_by_rust() {
    // #902 fix-forward, cross-language: the real Python loader is
    // killed (os._exit, no finally) inside Conditionals.load. Its
    // verified-bytes copy must be scoped staging inside the
    // presenter dir — recoverable by the Rust revocation scan — not
    // an OS-temp orphan. Revocation then deletes it with every other
    // derived asset.
    let parent = temp_dir("902-killed-loader");
    let root = parent.join("narration");
    std::fs::create_dir_all(&root).unwrap();
    build_fixtures(&root, &["tyler-welch"]);
    let pdir = root.join("presenters").join("tyler-welch");
    let marker = parent.join("staging-path.txt");

    let driver = parent.join("killed_loader.py");
    std::fs::write(
        &driver,
        format!(
            "import os, sys, types\nsys.path.insert(0, {:?})\nfrom pathlib import Path\n\
             import managed_output_store as store\n\
             import narration_runner as runner\n\
             class FakeConditionals:\n\
             \t@staticmethod\n\
             \tdef load(path, map_location=None):\n\
             \t\tPath({:?}).write_text(str(path))\n\
             \t\tos._exit(9)\n\
             fake_tts = types.ModuleType('chatterbox.tts')\n\
             fake_tts.Conditionals = FakeConditionals\n\
             fake_pkg = types.ModuleType('chatterbox')\n\
             fake_pkg.tts = fake_tts\n\
             sys.modules['chatterbox'] = fake_pkg\n\
             sys.modules['chatterbox.tts'] = fake_tts\n\
             root = Path({:?})\n\
             auth = store.capture_authorization(root, 'tyler-welch')\n\
             runner.load_target_conditionals(root, 'tyler-welch', 'cpu', auth)\n",
            sidecar_dir().to_string_lossy(),
            marker.to_string_lossy(),
            root.to_string_lossy()
        ),
    )
    .unwrap();
    let out = Command::new(python3()).arg(&driver).output().unwrap();
    assert_eq!(out.status.code(), Some(9), "loader died abruptly");
    let staging = PathBuf::from(std::fs::read_to_string(&marker).unwrap());
    assert_eq!(staging.parent(), Some(pdir.as_path()), "scoped staging");
    assert!(
        staging
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with(store::CONDITIONALS_LOAD_STAGING_PREFIX),
        "staging prefix is the revocation locator"
    );
    assert!(staging.is_file(), "killed loader left the staging copy");

    let receipt = narration::execute_revocation(&root, "tyler-welch", "Withdrawn.")
        .expect("revocation must succeed");
    let staging_name = staging.file_name().unwrap().to_string_lossy().into_owned();
    assert!(receipt.deleted_assets.contains(&staging_name));
    assert!(!staging.exists(), "staging deleted by revocation");
    assert!(!pdir.join("conditionals.pt").exists());
    assert!(!pdir.join("reference.wav").exists());
    assert!(pdir.join("consent.json").is_file());
}

#[test]
fn rust_revocation_refuses_alias_inventory_then_revokes_regular_nested() {
    // #946 fix-forward, cross-language: Python-built presenter whose
    // enrollment inventory names a Windows case alias of the consent
    // record (and, on Unix, a leaf symlink to an unlisted contained
    // blob). Rust revocation must fail closed with the pending state
    // retained and nothing deleted. #959 fix-forward narrows the
    // correction path: removing the alias entries from the
    // inventory drops only the proven protected declaration
    // (CONSENT.JSON); the symlink's unresolved derived bytes keep
    // their pending evidence and still refuse until the blob itself
    // is named and the alias removed, after which the same
    // transaction revokes cleanly.
    let parent = temp_dir("946-alias");
    let root = parent.join("narration");
    std::fs::create_dir_all(&root).unwrap();
    build_fixtures(&root, &["tyler-welch"]);
    let pdir = root.join("presenters").join("tyler-welch");
    std::fs::write(pdir.join("conditionals.pt"), b"fake conditionals").unwrap();
    std::fs::write(pdir.join("derived-blob.json"), b"derived bytes").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(pdir.join("derived-blob.json"), pdir.join("linked.json")).unwrap();
    // Mutate the Python-built enrollment's inventory only, keeping
    // every other field exactly as the Python side wrote it.
    let write_enrollment = |inventory: serde_json::Value| {
        let mut enrollment: serde_json::Value =
            serde_json::from_slice(&std::fs::read(pdir.join("enrollment.json")).unwrap())
                .unwrap();
        enrollment["revocable_artifacts"] = inventory;
        std::fs::write(
            pdir.join("enrollment.json"),
            serde_json::to_string_pretty(&enrollment).unwrap(),
        )
        .unwrap();
    };
    write_enrollment(serde_json::json!(["CONSENT.JSON", "linked.json"]));

    let err = narration::execute_revocation(&root, "tyler-welch", "Withdrawn.").unwrap_err();
    assert!(err.contains("protected"), "error names protection: {err}");
    assert!(pdir.join("consent.json").is_file());
    assert!(pdir.join("conditionals.pt").is_file());
    assert!(pdir.join("reference.wav").is_file());
    assert_eq!(
        std::fs::read(pdir.join("derived-blob.json")).unwrap(),
        b"derived bytes"
    );
    assert!(pdir.join("revocation-pending.json").is_file());

    // Regular nested asset + killed-loader staging: preserved
    // control — revocation deletes both and completes.
    std::fs::create_dir_all(pdir.join("legacy")).unwrap();
    std::fs::write(pdir.join("legacy").join("embedding.json"), b"legacy").unwrap();
    std::fs::write(pdir.join(".conditionals-load-999-killed.pt"), b"staged").unwrap();
    write_enrollment(serde_json::json!(["legacy/embedding.json"]));
    #[cfg(unix)]
    {
        // Corrected inventory alone does not abandon the planned
        // symlink's derived bytes (#959): still refused, pending
        // evidence retained, blob intact, nothing deleted.
        let err = narration::execute_revocation(&root, "tyler-welch", "Withdrawn.").unwrap_err();
        assert!(err.contains("does not abandon"), "retention named: {err}");
        assert!(pdir.join("revocation-pending.json").is_file());
        assert_eq!(
            std::fs::read(pdir.join("derived-blob.json")).unwrap(),
            b"derived bytes"
        );
        assert!(pdir.join("conditionals.pt").is_file());
        // Resolution: name the blob itself and remove the alias;
        // the absent planned alias then drops as proven-absent.
        write_enrollment(serde_json::json!([
            "legacy/embedding.json",
            "derived-blob.json"
        ]));
        std::fs::remove_file(pdir.join("linked.json")).unwrap();
    }
    let receipt = narration::execute_revocation(&root, "tyler-welch", "Withdrawn.")
        .expect("revocation of regular assets must succeed");
    for gone in [
        "reference.wav",
        "conditionals.pt",
        "legacy/embedding.json",
        ".conditionals-load-999-killed.pt",
    ] {
        assert!(
            receipt.deleted_assets.contains(&gone.to_string()),
            "receipt names {gone}: {:?}",
            receipt.deleted_assets
        );
        assert!(!pdir.join(gone).exists(), "{gone} deleted");
    }
    assert!(pdir.join("consent.json").is_file());
}
