//! W01–W10 acceptance battery for the owned-process module.
//!
//! Windows only, and only meaningful on a real Windows OS worker
//! harness: every test launches the test-controllable helper child
//! (`capture_test_helper`) inside a real Job Object and asserts on
//! real process behavior. No test is skipped on Windows; a failure
//! here is a failure of the containment contract.
//!
//! Tests in this file are serialized (one shared lock) because W10
//! measures process-wide handle/thread counts.

#![cfg(windows)]

use forge_capture_app::owned_process::{
    current_process_thread_count, AttemptControl, AttemptDisposition, AttemptIdentity,
    AttemptPhase, AttemptRegistry, CancelRequest, Deadlines, ExpectedOutput, LaunchFaults,
    LaunchSpec, OwnedAttempt, OwnedProcess, PublicationReconciler, ReconcileOutcome,
};
use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

static TEST_LOCK: Mutex<()> = Mutex::new(());

fn helper_path() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_capture_test_helper"))
}

fn unique(prefix: &str) -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("{prefix}-{ms}-{}", std::process::id())
}

fn identity(tag: &str) -> AttemptIdentity {
    AttemptIdentity::new(
        "proj-w-battery",
        format!("step-{tag}"),
        unique(&format!("att-{tag}")),
        format!("tok-{tag}"),
    )
}

/// Launch the helper as `<attempt_id> <mode> [args...]`. The helper
/// prints its RESULT frame as `RESULT::<attempt_id>::<json>`, which
/// is the frozen frame format the extractor requires.
fn launch(tag: &str, mode: &str, args: &[&str], deadlines: Deadlines) -> Arc<OwnedAttempt> {
    let id = identity(tag);
    let mut full: Vec<OsString> = vec![OsString::from(&id.attempt_id), OsString::from(mode)];
    full.extend(args.iter().map(OsString::from));
    OwnedAttempt::launch(id, LaunchSpec::new(helper_path(), full), deadlines)
}

fn fast_deadlines() -> Deadlines {
    Deadlines::for_tests()
}

struct NoopReconciler;
impl PublicationReconciler for NoopReconciler {
    fn reconcile(
        &self,
        _attempt: &AttemptIdentity,
        _expected: &ExpectedOutput,
    ) -> ReconcileOutcome {
        ReconcileOutcome::Uncertain {
            reason: "noop reconciler never confirms".to_string(),
        }
    }
}

/// Confirms publication exactly when the expected file exists. This
/// is the test stand-in for the shared registry's typed contract:
/// the reconciler, not a raw file check in the attempt, decides.
struct FileExistsReconciler;
impl PublicationReconciler for FileExistsReconciler {
    fn reconcile(&self, _attempt: &AttemptIdentity, expected: &ExpectedOutput) -> ReconcileOutcome {
        if expected.output_path.exists() {
            ReconcileOutcome::Confirmed {
                publication_proof: "test:file-exists".to_string(),
            }
        } else {
            ReconcileOutcome::Denied {
                reason: "test: no file at the claimed path".to_string(),
            }
        }
    }
}

fn expected_for(path: &PathBuf) -> ExpectedOutput {
    ExpectedOutput {
        output_path: path.clone(),
        sha256: String::new(),
        presenter_id: "tyler".to_string(),
        kind: "pptx_step".to_string(),
    }
}

fn temp_file(tag: &str) -> PathBuf {
    std::env::temp_dir().join(format!("owned-process-{}.bin", unique(tag)))
}

fn read_heartbeat(path: &PathBuf) -> Option<u128> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| s.trim().parse::<u128>().ok())
}

/// Assert a heartbeat file stops advancing: the process that wrote
/// it is dead.
fn assert_heartbeat_stopped(path: &PathBuf) {
    let first = read_heartbeat(path);
    assert!(first.is_some(), "heartbeat file {path:?} was never written");
    std::thread::sleep(Duration::from_millis(400));
    let second = read_heartbeat(path);
    assert_eq!(
        first, second,
        "heartbeat advanced after the tree was killed: {first:?} -> {second:?}"
    );
}

// W01 — happy path: suspended launch, job assignment, resume,
// single RESULT ok frame, exit 0, reconciled with tree empty.
#[test]
fn w01_happy_path_result_ok_reconciled() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let expected_file = temp_file("w01");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let attempt = launch("w01", "sleep", &["100"], fast_deadlines());
    let disp = attempt.finalize(&FileExistsReconciler, Some(&expected_for(&expected_file)));
    assert!(
        matches!(disp, AttemptDisposition::Succeeded { exit_code: 0, .. }),
        "W01: expected Succeeded(0), got {disp:?}"
    );
    if let AttemptDisposition::Succeeded {
        publication_proof, ..
    } = &disp
    {
        assert_eq!(publication_proof, "test:file-exists");
    }
    assert_eq!(attempt.phase(), AttemptPhase::Reconciled);
    let _ = std::fs::remove_file(&expected_file);
}

// W02 — cancel kills the whole tree: a grandchild sleeping 60s
// must be dead after finalize, proved by its stopped heartbeat.
#[test]
fn w02_cancel_kills_grandchild_tree() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let hb = temp_file("w02-hb");
    let attempt = launch(
        "w02",
        "spawn-child",
        &["sleep-heartbeat", &hb.to_string_lossy(), "60000"],
        fast_deadlines(),
    );
    // Let the grandchild start and heartbeat.
    let deadline = Instant::now() + Duration::from_secs(5);
    while read_heartbeat(&hb).is_none() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(
        read_heartbeat(&hb).is_some(),
        "W02: grandchild never started"
    );
    assert_eq!(attempt.request_cancel(), CancelRequest::Accepted);
    let disp = attempt.finalize(&NoopReconciler, None);
    assert!(
        matches!(disp, AttemptDisposition::Cancelled { .. }),
        "W02: expected Cancelled, got {disp:?}"
    );
    assert_eq!(attempt.phase(), AttemptPhase::Reconciled);
    assert_heartbeat_stopped(&hb);
    let _ = std::fs::remove_file(&hb);
}

// W03 — cancel before any RESULT frame: Cancelled, no late publish.
#[test]
fn w03_cancel_before_result_is_cancelled() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let attempt = launch("w03", "never-exit", &[], fast_deadlines());
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(attempt.request_cancel(), CancelRequest::Accepted);
    let disp = attempt.finalize(&NoopReconciler, None);
    assert!(
        matches!(disp, AttemptDisposition::Cancelled { .. }),
        "W03: expected Cancelled, got {disp:?}"
    );
    assert_eq!(attempt.phase(), AttemptPhase::Reconciled);
}

// W04 — direct child exits while a descendant lingers: bounded
// grace, then terminate; the attempt still succeeds on its RESULT
// ok frame and the descendant is dead.
#[test]
fn w04_direct_exit_with_lingering_descendant() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let hb = temp_file("w04-hb");
    let expected_file = temp_file("w04");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let attempt = launch(
        "w04",
        "spawn-detached",
        &[&hb.to_string_lossy()],
        fast_deadlines(),
    );
    let disp = attempt.finalize(&FileExistsReconciler, Some(&expected_for(&expected_file)));
    assert!(
        matches!(disp, AttemptDisposition::Succeeded { exit_code: 0, .. }),
        "W04: expected Succeeded(0), got {disp:?}"
    );
    assert_eq!(attempt.phase(), AttemptPhase::Reconciled);
    assert_heartbeat_stopped(&hb);
    let _ = std::fs::remove_file(&hb);
    let _ = std::fs::remove_file(&expected_file);
}

// W05 — attempt deadline: the child is killed and the attempt
// fails with a timeout, proved by the stopped heartbeat.
#[test]
fn w05_attempt_deadline_kills_and_fails() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let hb = temp_file("w05-hb");
    let mut deadlines = Deadlines::for_tests();
    deadlines.attempt = Duration::from_secs(1);
    let attempt = launch(
        "w05",
        "sleep-heartbeat",
        &[&hb.to_string_lossy(), "60000"],
        deadlines,
    );
    let disp = attempt.finalize(&NoopReconciler, None);
    assert!(
        matches!(disp, AttemptDisposition::Failed { .. }),
        "W05: expected Failed, got {disp:?}"
    );
    if let AttemptDisposition::Failed { reason } = &disp {
        assert!(
            reason.contains("deadline"),
            "W05: failure must name the deadline: {reason}"
        );
    }
    assert_eq!(attempt.phase(), AttemptPhase::Reconciled);
    assert_heartbeat_stopped(&hb);
    let _ = std::fs::remove_file(&hb);
}

// W06 — late publish: the output file exists before the cancel,
// the reconciler confirms it, the attempt succeeds as late.
#[test]
fn w06_late_publish_confirmed_after_cancel() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let out = temp_file("w06-out");
    let attempt = launch(
        "w06",
        "publish-then-sleep",
        &[&out.to_string_lossy(), "60000"],
        fast_deadlines(),
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while !out.exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(out.exists(), "W06: helper never published");
    assert_eq!(attempt.request_cancel(), CancelRequest::Accepted);
    let disp = attempt.finalize(&FileExistsReconciler, Some(&expected_for(&out)));
    assert!(
        matches!(disp, AttemptDisposition::Succeeded { .. }),
        "W06: expected Succeeded(late), got {disp:?}"
    );
    if let AttemptDisposition::Succeeded {
        result_frame,
        publication_proof,
        ..
    } = &disp
    {
        // No RESULT frame: the child was killed before emitting
        // one. The registry confirmation is the proof.
        assert!(result_frame.is_empty());
        assert_eq!(publication_proof, "test:file-exists");
    }
    assert_eq!(attempt.phase(), AttemptPhase::Reconciled);
    let _ = std::fs::remove_file(&out);
}

// W07 — frame validation: zero, two, malformed, and failed frames
// all fail; none is ever treated as success.
#[test]
fn w07_frame_validation() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    for (tag, mode, args, hint) in [
        ("w07a", "no-result", vec![], "no valid RESULT frame"),
        ("w07b", "two-results", vec![], "no valid RESULT frame"),
        ("w07c", "bad-result", vec![], "not valid JSON"),
        (
            "w07d",
            "fail-result",
            vec!["synthetic failure"],
            "synthetic failure",
        ),
    ] {
        let attempt = launch(tag, mode, &args, fast_deadlines());
        let disp = attempt.finalize(&NoopReconciler, None);
        assert!(
            matches!(disp, AttemptDisposition::Failed { .. }),
            "W07/{mode}: expected Failed, got {disp:?}"
        );
        if let AttemptDisposition::Failed { reason } = &disp {
            assert!(
                reason.contains(hint),
                "W07/{mode}: failure must mention {hint:?}, got: {reason}"
            );
        }
        assert_eq!(attempt.phase(), AttemptPhase::Reconciled, "W07/{mode}");
    }
}

// W08 — stdin is null and the environment passes through: the
// helper records both in a probe file.
#[test]
fn w08_stdin_null_and_env_pass_through() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let probe = temp_file("w08-probe");
    let id = identity("w08");
    let spec = LaunchSpec::new(
        helper_path(),
        vec![
            OsString::from(&id.attempt_id),
            OsString::from("probe"),
            OsString::from(&probe),
        ],
    )
    .with_env(
        OsString::from("HELPER_PROBE_FOO"),
        Some(OsString::from("bar-value")),
    );
    let attempt = OwnedAttempt::launch(id, spec, fast_deadlines());
    let disp = attempt.finalize(&NoopReconciler, None);
    assert!(
        matches!(disp, AttemptDisposition::Succeeded { exit_code: 0, .. }),
        "W08: expected Succeeded, got {disp:?}"
    );
    let content = std::fs::read_to_string(&probe).expect("W08: probe file missing");
    assert!(
        content.contains("env_HELPER_PROBE_FOO=bar-value"),
        "W08: env did not pass through: {content}"
    );
    assert!(
        content.contains("stdin_read=eof") || content.contains("stdin_read=error:"),
        "W08: stdin must be null (EOF or error at once): {content}"
    );
    let _ = std::fs::remove_file(&probe);
}

// W09 — uncertainty is a blocking state, never a pass: a shutdown
// with a 1ms budget cannot prove the tree dead, so it reports
// Uncertain; the attempt is then finalized cleanly.
#[test]
fn w09_uncertain_is_blocking_not_a_pass() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let attempt = launch("w09", "never-exit", &[], fast_deadlines());
    std::thread::sleep(Duration::from_millis(200));
    let disp = attempt.shutdown(Duration::from_millis(1));
    assert!(
        matches!(disp, AttemptDisposition::Uncertain { .. }),
        "W09: shutdown with a 1ms budget must report Uncertain, got {disp:?}"
    );
    // The attempt is not reconciled: a second finalize owns the
    // real terminal transition.
    assert_ne!(attempt.phase(), AttemptPhase::Reconciled);
    let disp = attempt.finalize(&NoopReconciler, None);
    assert!(
        matches!(disp, AttemptDisposition::Cancelled { .. }),
        "W09: finalize after the shutdown race must still Cancel, got {disp:?}"
    );
    assert_eq!(attempt.phase(), AttemptPhase::Reconciled);
}

// W09b — injected launch faults fail clean (no tree ever ran), so
// they are Failed, not Uncertain.
#[test]
fn w09b_launch_faults_fail_clean() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    for (tag, fault) in [
        (
            "w09b1",
            LaunchFaults {
                fail_pipe: true,
                ..Default::default()
            },
        ),
        (
            "w09b2",
            LaunchFaults {
                fail_job_create: true,
                ..Default::default()
            },
        ),
        (
            "w09b3",
            LaunchFaults {
                fail_assign: true,
                ..Default::default()
            },
        ),
        (
            "w09b4",
            LaunchFaults {
                fail_resume: true,
                ..Default::default()
            },
        ),
    ] {
        let id = identity(tag);
        let spec = LaunchSpec::new(
            helper_path(),
            vec![
                OsString::from(&id.attempt_id),
                OsString::from("sleep"),
                OsString::from("100"),
            ],
        )
        .with_faults(fault);
        let attempt = OwnedAttempt::launch(id, spec, fast_deadlines());
        assert_eq!(
            attempt.phase(),
            AttemptPhase::Reconciled,
            "W09b/{tag}: a failed launch must reconcile, not go uncertain"
        );
        assert!(
            matches!(
                attempt.disposition(),
                Some(AttemptDisposition::Failed { .. })
            ),
            "W09b/{tag}: expected Failed, got {:?}",
            attempt.disposition()
        );
    }
}

// W10 — no handle/thread leak over 20 launch/finalize cycles.
#[test]
fn w10_no_handle_or_thread_leak_over_cycles() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let handles_before =
        OwnedProcess::current_process_handle_count().expect("W10: handle count readable");
    let threads_before = current_process_thread_count().expect("W10: thread count readable");
    for i in 0..20 {
        let attempt = launch(&format!("w10-{i}"), "sleep", &["10"], fast_deadlines());
        let disp = attempt.finalize(&NoopReconciler, None);
        assert!(
            matches!(disp, AttemptDisposition::Succeeded { exit_code: 0, .. }),
            "W10: cycle must succeed, got {disp:?}"
        );
    }
    // Reader threads have joined by finalize; allow one GC-ish
    // slack tick for the runtime, then measure.
    std::thread::sleep(Duration::from_millis(200));
    let handles_after =
        OwnedProcess::current_process_handle_count().expect("W10: handle count readable");
    let threads_after = current_process_thread_count().expect("W10: thread count readable");
    assert_eq!(
        threads_after, threads_before,
        "W10: thread count grew {threads_before} -> {threads_after}"
    );
    assert!(
        handles_after <= handles_before + 5,
        "W10: handle count grew {handles_before} -> {handles_after}"
    );
}

// Registry: request_shutdown_all cancels every live attempt and
// reports each disposition; none is uncertain.
#[test]
fn registry_shutdown_all_cancels_live_attempts() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let registry = AttemptRegistry::new();
    let a1 = launch("reg1", "never-exit", &[], fast_deadlines());
    let a2 = launch("reg2", "never-exit", &[], fast_deadlines());
    registry
        .reserve(Arc::clone(&a1) as Arc<dyn AttemptControl>)
        .expect("reserve a1");
    registry
        .reserve(Arc::clone(&a2) as Arc<dyn AttemptControl>)
        .expect("reserve a2");
    assert_eq!(registry.len(), 2);
    // The synthesis worker thread owns finalize; the registry's
    // shutdown only cancels and waits for the worker's terminal
    // disposition. Spawn the workers first so the cancel has a
    // finalize loop to observe it.
    let h1 = {
        let a = Arc::clone(&a1);
        std::thread::spawn(move || a.finalize(&NoopReconciler, None))
    };
    let h2 = {
        let a = Arc::clone(&a2);
        std::thread::spawn(move || a.finalize(&NoopReconciler, None))
    };
    let outcomes = registry.request_shutdown_all(Duration::from_secs(10));
    let d1 = h1.join().expect("finalize thread 1");
    let d2 = h2.join().expect("finalize thread 2");
    assert!(
        matches!(d1, AttemptDisposition::Cancelled { .. }),
        "worker 1 must Cancel, got {d1:?}"
    );
    assert!(
        matches!(d2, AttemptDisposition::Cancelled { .. }),
        "worker 2 must Cancel, got {d2:?}"
    );
    assert_eq!(outcomes.len(), 2);
    assert!(
        outcomes
            .iter()
            .all(|(_, d)| matches!(d, AttemptDisposition::Cancelled { .. })),
        "registry shutdown must cancel both attempts: {outcomes:?}"
    );
    assert!(
        !outcomes.iter().any(|(_, d)| d.is_uncertain()),
        "registry shutdown left an uncertain attempt: {outcomes:?}"
    );
    assert_eq!(a1.phase(), AttemptPhase::Reconciled);
    assert_eq!(a2.phase(), AttemptPhase::Reconciled);
}
