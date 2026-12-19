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
    append_attempt_record, cleanup_attempt_dir, current_process_thread_count, load_attempt_records,
    AttemptControl, AttemptDisposition, AttemptIdentity, AttemptPhase, AttemptRecord,
    AttemptRegistry, CancelRequest, Deadlines, ExpectedOutput, LaunchFaults, LaunchPermit,
    LaunchSpec, OwnedAttempt, OwnedProcess, PublicationReconciler, ReconcileOutcome, ReserveError,
    SpawnRefusal,
};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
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

/// Attach the identity an expected output claims to a launch
/// spec (FR9): the FR3 rule requires the child's RESULT frame to
/// claim every field the expected output claims, so a lifecycle
/// mode (sleep, probe, ...) must be told the identity to print.
/// Per-launch env only — the parent process environment is never
/// touched. Empty expected fields set nothing.
fn spec_with_identity(
    program: PathBuf,
    args: Vec<OsString>,
    expected: &ExpectedOutput,
) -> LaunchSpec {
    let mut spec = LaunchSpec::new(program, args);
    if !expected.output_path.as_os_str().is_empty() {
        spec = spec.with_env(
            OsString::from("HELPER_OUTPUT_PATH"),
            Some(expected.output_path.clone().into_os_string()),
        );
    }
    if !expected.sha256.is_empty() {
        spec = spec.with_env(
            OsString::from("HELPER_SHA256"),
            Some(OsString::from(&expected.sha256)),
        );
    }
    if !expected.presenter_id.is_empty() {
        spec = spec.with_env(
            OsString::from("HELPER_PRESENTER_ID"),
            Some(OsString::from(&expected.presenter_id)),
        );
    }
    if !expected.kind.is_empty() {
        spec = spec.with_env(
            OsString::from("HELPER_KIND"),
            Some(OsString::from(&expected.kind)),
        );
    }
    spec
}

/// `launch`, but the child prints the RESULT frame bound to the
/// given expected output (FR9). Use it wherever a test finalizes
/// with a constraining expected output and the child exits ok.
fn launch_expected(
    tag: &str,
    mode: &str,
    args: &[&str],
    deadlines: Deadlines,
    expected: &ExpectedOutput,
) -> Arc<OwnedAttempt> {
    let id = identity(tag);
    let mut full: Vec<OsString> = vec![OsString::from(&id.attempt_id), OsString::from(mode)];
    full.extend(args.iter().map(OsString::from));
    OwnedAttempt::launch(
        id,
        spec_with_identity(helper_path(), full, expected),
        deadlines,
    )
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

/// A fresh registry with startup restore already run against a
/// unique nonexistent temp dir (the fresh-store case): no
/// warnings, `restore_done` set, so `reserve` may proceed. Every
/// W test that reserves must use this — a registry that never ran
/// restore refuses every reservation (FR3 P1.2).
fn restored_registry() -> AttemptRegistry {
    let registry = AttemptRegistry::new();
    let dir = std::env::temp_dir().join(format!("owned-process-fr3-restore-{}", unique("restore")));
    let (restored, warnings) = registry.restore_blocked(&dir);
    assert!(warnings.is_empty(), "fresh store must restore cleanly: {warnings:?}");
    assert_eq!(restored, 0, "fresh store must restore nothing");
    registry
}

/// A fresh registry bound to the given record directory as its
/// ONE canonical store (FR4 P1.2): the same directory the
/// attempt's records go to, so permit, reconcile and release all
/// read the one store. Synthesis tests that launch with a record
/// dir must use this, not `restored_registry` (whose store is a
/// different scratch dir).
fn registry_for_store(dir: &Path) -> AttemptRegistry {
    let registry = AttemptRegistry::new();
    let (restored, warnings) = registry.restore_blocked(dir);
    assert!(warnings.is_empty(), "fresh store must restore cleanly: {warnings:?}");
    assert_eq!(restored, 0, "fresh store must restore nothing");
    registry
}

/// Reserve an attempt in `registry`, configure its durable record
/// dir, and issue its launch permit: the synthesis spawn flow, for
/// W tests that need the attempt handle first (the same steps
/// [`OwnedAttempt::launch_with`] performs). The registry must be
/// kept alive while the attempt runs (it governs the key).
fn synthesis_permit(
    registry: &AttemptRegistry,
    attempt: &Arc<OwnedAttempt>,
    record_dir: &Path,
    expected: &ExpectedOutput,
) -> LaunchPermit {
    attempt.set_record_dir(record_dir.to_path_buf());
    registry
        .reserve(Arc::clone(attempt) as Arc<dyn AttemptControl>)
        .expect("reserve synthesis attempt");
    registry
        .issue_launch_permit(attempt.identity(), expected)
        .expect("issue launch permit")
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
    let expected = expected_for(&expected_file);
    let attempt = launch_expected("w01", "sleep", &["100"], fast_deadlines(), &expected);
    let disp = attempt.finalize(Arc::new(FileExistsReconciler), Some(&expected));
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
    let disp = attempt.finalize(Arc::new(NoopReconciler), None);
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
    let disp = attempt.finalize(Arc::new(NoopReconciler), None);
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
    let expected = expected_for(&expected_file);
    let attempt = launch_expected(
        "w04",
        "spawn-detached",
        &[&hb.to_string_lossy()],
        fast_deadlines(),
        &expected,
    );
    let disp = attempt.finalize(Arc::new(FileExistsReconciler), Some(&expected));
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
    let disp = attempt.finalize(Arc::new(NoopReconciler), None);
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
    let disp = attempt.finalize(Arc::new(FileExistsReconciler), Some(&expected_for(&out)));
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
        let disp = attempt.finalize(Arc::new(NoopReconciler), None);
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
    let expected = expected_for(&probe);
    let spec = spec_with_identity(
        helper_path(),
        vec![
            OsString::from(&id.attempt_id),
            OsString::from("probe"),
            OsString::from(&probe),
        ],
        &expected,
    )
    .with_env(
        OsString::from("HELPER_PROBE_FOO"),
        Some(OsString::from("bar-value")),
    );
    let attempt = OwnedAttempt::launch(id, spec, fast_deadlines());
    // FR1: an "ok" frame with no expected output is no longer a
    // success (nothing to reconcile), so the probe file itself is
    // the expected output here.
    let disp = attempt.finalize(Arc::new(FileExistsReconciler), Some(&expected));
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
    let disp = attempt.finalize(Arc::new(NoopReconciler), None);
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
    // FR1: an "ok" frame with no expected output is no longer a
    // success, so every cycle reconciles one shared expected file.
    let expected_file = temp_file("w10");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    // Fix round 25: warm-up cycles BEFORE the baseline. FR24's
    // isolated reruns grew the handle count by exactly +6 twice
    // (72 -> 78, 66 -> 72) with the thread count steady — and a
    // source trace of the whole launch/finalize path (job, process,
    // pipes, reader threads, pi.hThread, record-store lock) finds
    // every handle RAII-closed per cycle, with no per-cycle leak
    // visible. A fixed +6 across different baselines is consistent
    // with a one-time initialization cost (first-use of the spawn /
    // thread / pipe machinery in this process), not a per-cycle
    // leak — but the old measurement could not tell the two apart.
    // Two throwaway cycles absorb any one-time cost, so the
    // baseline below measures only what the 20 measured cycles add.
    // If the growth persists after warm-up on the Windows proof, it
    // is a real per-cycle leak and the next round investigates with
    // handle enumeration — this change does not hide that signal.
    for i in 0..2 {
        let attempt = launch_expected(
            &format!("w10-warm-{i}"),
            "sleep",
            &["10"],
            fast_deadlines(),
            &expected,
        );
        let disp = attempt.finalize(Arc::new(FileExistsReconciler), Some(&expected));
        assert!(
            matches!(disp, AttemptDisposition::Succeeded { exit_code: 0, .. }),
            "W10: warm-up cycle must succeed, got {disp:?}"
        );
    }
    // Fix round 24: let background threads settle BEFORE taking the
    // baseline — the pre-cycle count itself is timing-sensitive
    // (3 vs 5 across runs), so an unsettled baseline fails even
    // when the count falls. Same 200ms slack as the post-cycle
    // measurement, so both snapshots are steady-state.
    std::thread::sleep(Duration::from_millis(200));
    let handles_before =
        OwnedProcess::current_process_handle_count().expect("W10: handle count readable");
    let threads_before = current_process_thread_count().expect("W10: thread count readable");
    // FR26 HOLD item 1: report the before/after counts unconditionally
    // (stdout, visible under --nocapture) so passing runs leave real
    // numbers behind too -- cargo's harness only prints them via the
    // assert failure message below, which a passing run never hits.
    // Reporting only; the assert logic and thresholds are unchanged.
    println!("W10: handles_before={handles_before} threads_before={threads_before}");
    for i in 0..20 {
        let attempt = launch_expected(
            &format!("w10-{i}"),
            "sleep",
            &["10"],
            fast_deadlines(),
            &expected,
        );
        let disp = attempt.finalize(Arc::new(FileExistsReconciler), Some(&expected));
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
    // FR26 HOLD item 1: same unconditional reporting as handles_before/
    // threads_before above.
    println!("W10: handles_after={handles_after} threads_after={threads_after}");
    // Fix round 24: no-growth, not exact equality — a decrease is
    // background threads finishing, not a leak. (The FR23 failures
    // were 3 -> 2 and 5 -> 2: the count fell, the equality assert
    // failed anyway.)
    assert!(
        threads_after <= threads_before,
        "W10: thread count grew {threads_before} -> {threads_after}"
    );
    assert!(
        handles_after <= handles_before + 5,
        "W10: handle count grew {handles_before} -> {handles_after}"
    );
    let _ = std::fs::remove_file(&expected_file);
}

// Registry: request_shutdown_all cancels every live attempt and
// reports each disposition; none is uncertain.
#[test]
fn registry_shutdown_all_cancels_live_attempts() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let registry = restored_registry();
    // Reserve-before-spawn: the registry owns the key before any
    // child exists, so a shutdown can never meet an already-running
    // attempt it did not reserve.
    let a1 = OwnedAttempt::reserve(identity("reg1"), fast_deadlines());
    registry
        .reserve(Arc::clone(&a1) as Arc<dyn AttemptControl>)
        .expect("reserve a1");
    a1.spawn(spec_for(a1.identity(), "never-exit", &[])).expect("spawn proceeds");
    let a2 = OwnedAttempt::reserve(identity("reg2"), fast_deadlines());
    registry
        .reserve(Arc::clone(&a2) as Arc<dyn AttemptControl>)
        .expect("reserve a2");
    a2.spawn(spec_for(a2.identity(), "never-exit", &[])).expect("spawn proceeds");
    assert_eq!(registry.len(), 2);
    // The synthesis worker thread owns finalize; the registry's
    // shutdown only cancels and waits for the worker's terminal
    // disposition. Spawn the workers first so the cancel has a
    // finalize loop to observe it.
    let h1 = {
        let a = Arc::clone(&a1);
        std::thread::spawn(move || a.finalize(Arc::new(NoopReconciler), None))
    };
    let h2 = {
        let a = Arc::clone(&a2);
        std::thread::spawn(move || a.finalize(Arc::new(NoopReconciler), None))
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

// ---------------------------------------------------------------------------
// FR1 tests (verdict drop ed85d8728, PR #874 NEEDS CHANGES at 234402ca).
// Phase 1: behavior changes testable through the existing public API
// (these compile against the unfixed head, so they are the red-before
// evidence on real Windows). Phase 2 (new APIs: reserve/spawn,
// record/cache setters, fault flags) is added with the implementation.
// ---------------------------------------------------------------------------

/// The registry cannot read the claim (or has no entry): the output
/// must be treated as uncertain, never as a success — and never
/// deleted on this evidence alone.
struct UncertainReconciler;
impl PublicationReconciler for UncertainReconciler {
    fn reconcile(
        &self,
        _attempt: &AttemptIdentity,
        _expected: &ExpectedOutput,
    ) -> ReconcileOutcome {
        ReconcileOutcome::Uncertain {
            reason: "test: unresolved intent".to_string(),
        }
    }
}

/// The registry positively verifies the claim is not committed.
struct DeniedReconciler;
impl PublicationReconciler for DeniedReconciler {
    fn reconcile(
        &self,
        _attempt: &AttemptIdentity,
        _expected: &ExpectedOutput,
    ) -> ReconcileOutcome {
        ReconcileOutcome::Denied {
            reason: "test: verified absent".to_string(),
        }
    }
}

// FR1 P1.1 — concurrent launches must not inherit each other's pipe
// write ends: child 2 is launched while child 1 is alive, so a
// leaking launcher hands child 2 child 1's stdout write end and
// child 1's pipe never reaches EOF. The discriminating assertion is
// the thread count after child 1's finalize: a leaked reader stays
// blocked on the pipe (child 2 still holds the write end).
#[test]
fn fr1_concurrent_launch_does_not_inherit_sibling_pipe_ends() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let threads_before = current_process_thread_count().expect("thread count readable");
    let hb = temp_file("fr1-iso-hb");
    let child1 = launch(
        "fr1iso1",
        "sleep-heartbeat",
        &[&hb.to_string_lossy(), "60000"],
        fast_deadlines(),
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while read_heartbeat(&hb).is_none() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(read_heartbeat(&hb).is_some(), "child 1 never started");
    let child2 = launch("fr1iso2", "never-exit", &[], fast_deadlines());
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(child1.request_cancel(), CancelRequest::Accepted);
    let disp = child1.finalize(Arc::new(NoopReconciler), None);
    assert!(
        matches!(disp, AttemptDisposition::Cancelled { .. }),
        "child 1 must Cancel, got {disp:?}"
    );
    // The readers must have joined before finalize returned.
    // Child 2 is still running, so its two reader threads are
    // legitimately alive: the count after child 1's finalize is
    // the baseline plus child 2's readers. A leaked child-1 reader
    // (blocked on the pipe because child 2 inherited the write end)
    // would show as baseline + 4 instead.
    std::thread::sleep(Duration::from_millis(200));
    let threads_after = current_process_thread_count().expect("thread count readable");
    assert_eq!(
        threads_after,
        threads_before + 2,
        "reader threads leaked after child 1 finalize: {threads_before} -> {threads_after}"
    );
    // Cleanup: child 2 dies too (it held child 1's pipe open while
    // it lived, if the launcher leaked).
    assert_eq!(child2.request_cancel(), CancelRequest::Accepted);
    let disp2 = child2.finalize(Arc::new(NoopReconciler), None);
    assert!(
        matches!(disp2, AttemptDisposition::Cancelled { .. }),
        "child 2 must Cancel, got {disp2:?}"
    );
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(
        current_process_thread_count().expect("thread count readable"),
        threads_before,
        "thread count did not return to baseline after cleanup"
    );
    let _ = std::fs::remove_file(&hb);
}

// FR1 P1.4 — a failed RESULT frame with a durably committed output
// is a late success (the registry decides, independent of the frame
// status), never a bare Failed without reconciling.
#[test]
fn fr1_failed_frame_with_committed_proof_is_late_success() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let expected_file = temp_file("fr1-late");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let attempt = launch("fr1late", "fail-result", &["synthetic failure"], fast_deadlines());
    let disp = attempt.finalize(Arc::new(FileExistsReconciler), Some(&expected_for(&expected_file)));
    assert!(
        matches!(disp, AttemptDisposition::Succeeded { .. }),
        "failed frame + committed proof must Succeed (late), got {disp:?}"
    );
    let _ = std::fs::remove_file(&expected_file);
}

// FR1 P1.4 — the expected file is missing and the registry cannot
// resolve the intent: Uncertain, never Cancelled on missing bytes.
#[test]
fn fr1_missing_file_unresolved_intent_is_uncertain() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let missing = temp_file("fr1-missing");
    assert!(!missing.exists());
    let attempt = launch("fr1miss", "never-exit", &[], fast_deadlines());
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(attempt.request_cancel(), CancelRequest::Accepted);
    let disp = attempt.finalize(Arc::new(UncertainReconciler), Some(&expected_for(&missing)));
    assert!(
        matches!(disp, AttemptDisposition::Uncertain { .. }),
        "missing file + unresolved intent must be Uncertain, got {disp:?}"
    );
}

// FR1 P1.4 — the same missing file, but the registry positively
// verifies absence: the cancel stands (Denied distinguishes verified
// absence from denial with unresolved state).
#[test]
fn fr1_missing_file_denied_is_cancelled() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let missing = temp_file("fr1-missing2");
    assert!(!missing.exists());
    let attempt = launch("fr1miss2", "never-exit", &[], fast_deadlines());
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(attempt.request_cancel(), CancelRequest::Accepted);
    let disp = attempt.finalize(Arc::new(DeniedReconciler), Some(&expected_for(&missing)));
    assert!(
        matches!(disp, AttemptDisposition::Cancelled { .. }),
        "missing file + verified-absence denial must Cancel, got {disp:?}"
    );
}

// FR1 P1.4 — an "ok" frame with no expected output is not a
// success: there is no exact expected identity to reconcile.
#[test]
fn fr1_ok_frame_without_expected_is_failed() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let attempt = launch("fr1noexp", "sleep", &["100"], fast_deadlines());
    let disp = attempt.finalize(Arc::new(NoopReconciler), None);
    assert!(
        matches!(disp, AttemptDisposition::Failed { .. }),
        "ok frame with no expected output must Fail, got {disp:?}"
    );
    if let AttemptDisposition::Failed { reason } = &disp {
        assert!(
            reason.contains("no expected output"),
            "failure must name the missing expected output: {reason}"
        );
    }
}

// FR1 P1.3 — logs past the 1 MiB cap, RESULT frame at the end: the
// sentinel is retained past the cap and the attempt succeeds.
#[test]
fn fr1_huge_stdout_result_past_cap_succeeds() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let expected_file = temp_file("fr1huge");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    let attempt = launch_expected("fr1huge", "huge-stdout", &[], fast_deadlines(), &expected);
    let disp = attempt.finalize(Arc::new(FileExistsReconciler), Some(&expected));
    assert!(
        matches!(disp, AttemptDisposition::Succeeded { exit_code: 0, .. }),
        "RESULT past the log cap must Succeed, got {disp:?}"
    );
    let _ = std::fs::remove_file(&expected_file);
}

// FR1 P1.3 — 20 RESULT frames overflow the 16-line sentinel
// channel: the capture is unproved (Uncertain), never a bare
// Duplicate failure that hides the overflow.
#[test]
fn fr1_many_result_frames_overflow_is_uncertain() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let attempt = launch("fr1many", "many-results", &[], fast_deadlines());
    let disp = attempt.finalize(Arc::new(NoopReconciler), None);
    assert!(
        matches!(disp, AttemptDisposition::Uncertain { .. }),
        "sentinel overflow must be Uncertain, got {disp:?}"
    );
}

// FR1 P1.3 — one RESULT line past the 64 KiB sentinel buffer: the
// drain must flag it oversized, never split it into a false line
// start and accept it.
#[test]
fn fr1_oversized_result_line_is_uncertain() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let attempt = launch("fr1over", "oversized-result", &[], fast_deadlines());
    let disp = attempt.finalize(Arc::new(NoopReconciler), None);
    assert!(
        matches!(disp, AttemptDisposition::Uncertain { .. }),
        "oversized RESULT line must be Uncertain, got {disp:?}"
    );
}

// FR1 P1.3 — logs past the cap, then an unterminated RESULT line:
// the truncated sentinel must be flagged, never silently dropped
// with the capped logs.
#[test]
fn fr1_truncated_result_after_cap_is_uncertain() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let attempt = launch("fr1trunc", "truncated-result-after-cap", &[], fast_deadlines());
    let disp = attempt.finalize(Arc::new(NoopReconciler), None);
    assert!(
        matches!(disp, AttemptDisposition::Uncertain { .. }),
        "truncated RESULT after the cap must be Uncertain, got {disp:?}"
    );
}

fn mklink_junction(link: &PathBuf, target: &PathBuf) {
    let status = std::process::Command::new("cmd")
        .args([
            "/C",
            "mklink",
            "/J",
            &link.to_string_lossy(),
            &target.to_string_lossy(),
        ])
        .status()
        .expect("run mklink /J");
    assert!(
        status.success(),
        "mklink /J must succeed on this machine (no privilege skip): {link:?} -> {target:?}"
    );
}

// FR1 P1.4 — a step dir that is a junction to another project's
// step dir inside the same root must be refused: root containment
// alone does not prove canonical project/step identity.
#[test]
fn fr1_cleanup_alias_junction_is_refused() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let root = std::env::temp_dir().join(format!("owned-process-fr1-alias-{}", unique("root")));
    let real_step = root.join("proj-real").join("step-real");
    std::fs::create_dir_all(&real_step).expect("create real step dir");
    std::fs::write(real_step.join("att-test-001.partial"), b"x").expect("write aliased file");
    let alias_step = root.join("proj-test").join("step-test");
    std::fs::create_dir_all(alias_step.parent().unwrap()).expect("create alias parent");
    mklink_junction(&alias_step, &real_step);
    let out = cleanup_attempt_dir(&root, "proj-test", "step-test", "att-test-001");
    assert!(
        out.is_err(),
        "junction alias to another project must be refused, got {out:?}"
    );
    assert!(
        real_step.join("att-test-001.partial").exists(),
        "aliased file must be untouched"
    );
    let _ = std::fs::remove_dir_all(&root);
}

// FR1 P1.4 — exact attempt-private inventory: only
// `<attempt_id>.partial|.tmp|.stage` are removed; lookalikes with
// a broader prefix are preserved.
#[test]
fn fr1_cleanup_exact_inventory_preserves_lookalikes() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let root = std::env::temp_dir().join(format!("owned-process-fr1-exact-{}", unique("root")));
    let step = root.join("proj-test").join("step-test");
    std::fs::create_dir_all(&step).expect("create step dir");
    std::fs::write(step.join("att-test-001.partial"), b"x").unwrap();
    std::fs::write(step.join("att-test-001.partial2"), b"x").unwrap();
    std::fs::write(step.join("att-test-001.tmp.bak"), b"x").unwrap();
    std::fs::write(step.join("att-test-001.wav"), b"take").unwrap();
    let out = cleanup_attempt_dir(&root, "proj-test", "step-test", "att-test-001")
        .expect("cleanup");
    assert_eq!(out.removed.len(), 1, "only the exact staging file: {out:?}");
    assert!(!step.join("att-test-001.partial").exists());
    assert!(step.join("att-test-001.partial2").exists(), ".partial2 is not staging");
    assert!(step.join("att-test-001.tmp.bak").exists(), ".tmp.bak is not staging");
    assert!(step.join("att-test-001.wav").exists(), "take is preserved");
    let _ = std::fs::remove_dir_all(&root);
}

// FR1 P1.4 — a staging entry that is a reparse point (junction)
// is refused, never deleted: deleting the link would still be
// deleting something the attempt does not own outright.
#[test]
fn fr1_cleanup_symlink_entry_is_not_deleted() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let root = std::env::temp_dir().join(format!("owned-process-fr1-link-{}", unique("root")));
    let step = root.join("proj-test").join("step-test");
    std::fs::create_dir_all(&step).expect("create step dir");
    let target_dir = root.join("elsewhere");
    std::fs::create_dir_all(&target_dir).expect("create target dir");
    std::fs::write(target_dir.join("keep.bin"), b"keep").expect("write target file");
    mklink_junction(&step.join("att-test-001.partial"), &target_dir);
    let out = cleanup_attempt_dir(&root, "proj-test", "step-test", "att-test-001")
        .expect("cleanup");
    assert!(out.removed.is_empty(), "reparse entry must not be removed: {out:?}");
    assert_eq!(out.failed.len(), 1, "reparse entry must fail explicitly: {out:?}");
    assert!(
        target_dir.join("keep.bin").exists(),
        "reparse target must be untouched"
    );
    assert!(
        step.join("att-test-001.partial").exists(),
        "reparse entry itself must be untouched"
    );
    let _ = std::fs::remove_dir_all(&root);
}

// FR1 P1.4 — a step path that is a file, not a directory: the
// read failure is an explicit error, never a silent success.
#[test]
fn fr1_cleanup_read_dir_failure_is_explicit() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let root = std::env::temp_dir().join(format!("owned-process-fr1-rd-{}", unique("root")));
    let step_file = root.join("proj-test").join("step-test");
    std::fs::create_dir_all(step_file.parent().unwrap()).expect("create parent");
    std::fs::write(&step_file, b"not a dir").expect("write step file");
    let out = cleanup_attempt_dir(&root, "proj-test", "step-test", "att-test-001");
    assert!(out.is_err(), "step path as a file must error, got {out:?}");
    let _ = std::fs::remove_dir_all(&root);
}

// ---- FR1 phase 2 (new APIs: reserve/spawn, fault flags,
// record/cache setters, late-commit provenance) ----------------------
// These tests use only APIs added with the FR1 implementation; they
// are appended after the phase-1 red-before run, so they carry no
// red-before evidence of their own — the phase-1 tests above do.

/// Build the LaunchSpec for `<attempt_id> <mode> [args...]` from an
/// explicit identity (needed when the test must know the attempt id
/// before spawning, e.g. to pre-create its staging file).
fn spec_for(id: &AttemptIdentity, mode: &str, args: &[&str]) -> LaunchSpec {
    let mut full: Vec<OsString> = vec![OsString::from(&id.attempt_id), OsString::from(mode)];
    full.extend(args.iter().map(OsString::from));
    LaunchSpec::new(helper_path(), full)
}

/// `spec_for`, but the child prints the RESULT frame bound to the
/// given expected output (FR9).
fn spec_for_expected(
    id: &AttemptIdentity,
    mode: &str,
    args: &[&str],
    expected: &ExpectedOutput,
) -> LaunchSpec {
    let mut full: Vec<OsString> = vec![OsString::from(&id.attempt_id), OsString::from(mode)];
    full.extend(args.iter().map(OsString::from));
    spec_with_identity(helper_path(), full, expected)
}

/// A reconciler that confirms only after a long sleep — used to
/// prove a late confirmation is downgraded to Uncertain.
struct SlowReconciler;
impl PublicationReconciler for SlowReconciler {
    fn reconcile(
        &self,
        _attempt: &AttemptIdentity,
        _expected: &ExpectedOutput,
    ) -> ReconcileOutcome {
        std::thread::sleep(Duration::from_secs(11));
        ReconcileOutcome::Confirmed {
            publication_proof: "test:slow-confirm".to_string(),
        }
    }
}

// FR1 P1.2 — reservation precedes spawn: a duplicate key is
// rejected at reservation and never runs a child.
#[test]
fn fr1_reserve_before_spawn_duplicate_spawns_no_child() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let registry = restored_registry();
    let first = OwnedAttempt::reserve(identity("fr1dup1"), fast_deadlines());
    registry
        .reserve(Arc::clone(&first) as Arc<dyn AttemptControl>)
        .expect("first reserve");
    first.spawn(spec_for(first.identity(), "never-exit", &[])).expect("spawn proceeds");
    assert_eq!(first.phase(), AttemptPhase::Running);
    let second = OwnedAttempt::reserve(
        AttemptIdentity::new(
            "proj-w-battery",
            "step-fr1dup1",
            unique("att-fr1dup2"),
            "tok-fr1dup2",
        ),
        fast_deadlines(),
    );
    assert!(matches!(
        registry.reserve(Arc::clone(&second) as Arc<dyn AttemptControl>),
        Err(ReserveError::AlreadyRunning { .. })
    ));
    assert_eq!(second.phase(), AttemptPhase::Reserved);
    assert!(
        second.disposition().is_none(),
        "a rejected duplicate never spawned"
    );
    // Cleanup: the first attempt dies; the duplicate stays Reserved.
    assert_eq!(first.request_cancel(), CancelRequest::Accepted);
    let disp = first.finalize(Arc::new(NoopReconciler), None);
    assert!(
        matches!(disp, AttemptDisposition::Cancelled { .. }),
        "first must Cancel, got {disp:?}"
    );
    assert_eq!(second.phase(), AttemptPhase::Reserved);
}

// FR1 P1.2 — a cancel recorded between reservation and spawn
// prevents the child from ever running user code (the heartbeat
// file is the proof: it is only written by a running child).
#[test]
fn fr1_prelaunch_cancel_never_runs_child() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let hb = temp_file("fr1-prelaunch-hb");
    let attempt = OwnedAttempt::reserve(identity("fr1pre"), fast_deadlines());
    assert_eq!(attempt.request_cancel(), CancelRequest::Accepted);
    attempt.spawn(spec_for(
        attempt.identity(),
        "sleep-heartbeat",
        &[&hb.to_string_lossy(), "60000"],
    )).expect("spawn proceeds");
    std::thread::sleep(Duration::from_millis(500));
    assert!(
        !hb.exists(),
        "a prelaunch-cancelled child must never run (no heartbeat)"
    );
    assert!(
        matches!(
            attempt.disposition(),
            Some(AttemptDisposition::Cancelled { .. })
        ),
        "prelaunch cancel must Cancel, got {:?}",
        attempt.disposition()
    );
    assert_eq!(attempt.phase(), AttemptPhase::Reconciled);
    let _ = std::fs::remove_file(&hb);
}

// FR1 P1.2 — the completion/cancel barrier: once finalize has
// chosen success, a cancel is stale — never a false Confirmed for
// an already-succeeded attempt.
#[test]
fn fr1_completion_cancel_barrier_is_stale_after_success() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let expected_file = temp_file("fr1-barrier");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    let attempt = launch_expected("fr1bar", "sleep", &["100"], fast_deadlines(), &expected);
    let disp = attempt.finalize(Arc::new(FileExistsReconciler), Some(&expected));
    assert!(
        matches!(disp, AttemptDisposition::Succeeded { .. }),
        "must Succeed, got {disp:?}"
    );
    assert_eq!(attempt.request_cancel(), CancelRequest::Stale);
    let _ = std::fs::remove_file(&expected_file);
}

// FR1 P1.2 — shutdown closes the registry: a reserved attempt
// cancels on shutdown, and no new reservation may escape it.
#[test]
fn fr1_shutdown_closes_registry_for_new_reservations() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let registry = restored_registry();
    let first = OwnedAttempt::reserve(identity("fr1shut"), fast_deadlines());
    registry
        .reserve(Arc::clone(&first) as Arc<dyn AttemptControl>)
        .expect("reserve");
    let out = registry.request_shutdown_all(Duration::from_secs(5));
    assert_eq!(out.len(), 1);
    assert!(
        matches!(out[0].1, AttemptDisposition::Cancelled { .. }),
        "a reserved attempt cancels on shutdown, got {:?}",
        out[0].1
    );
    let second = OwnedAttempt::reserve(identity("fr1shut2"), fast_deadlines());
    assert!(matches!(
        registry.reserve(Arc::clone(&second) as Arc<dyn AttemptControl>),
        Err(ReserveError::ShutdownInProgress)
    ));
}

// FR1 P1.2 — a concurrent finalize waits (bounded by the dispatch
// budget) and returns the same disposition as the first — it never
// races the terminal transition.
#[test]
fn fr1_delayed_second_finalize_returns_same_disposition() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let attempt = launch("fr1conc", "never-exit", &[], fast_deadlines());
    assert_eq!(attempt.request_cancel(), CancelRequest::Accepted);
    let other = Arc::clone(&attempt);
    let handle = std::thread::spawn(move || other.finalize(Arc::new(NoopReconciler), None));
    let started = Instant::now();
    let disp2 = attempt.finalize(Arc::new(NoopReconciler), None);
    let waited = started.elapsed();
    let disp1 = handle.join().expect("finalize thread");
    assert!(
        matches!(disp1, AttemptDisposition::Cancelled { .. }),
        "first must Cancel, got {disp1:?}"
    );
    assert_eq!(
        format!("{disp2:?}"),
        format!("{disp1:?}"),
        "a concurrent finalize must return the same disposition"
    );
    assert!(
        waited < Duration::from_secs(25),
        "the second finalize must be bounded, waited {waited:?}"
    );
}

// FR1 P1.1 — fault injection after each allocation step: every
// step's failure is a clean Failed (no tree ever ran), never an
// uncontained child.
#[test]
fn fr1_fault_injection_after_each_allocation() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    for (tag, fault) in [
        (
            "fr1f1",
            LaunchFaults {
                fail_pipe2: true,
                ..Default::default()
            },
        ),
        (
            "fr1f2",
            LaunchFaults {
                fail_handle_info: true,
                ..Default::default()
            },
        ),
        (
            "fr1f3",
            LaunchFaults {
                fail_stdin: true,
                ..Default::default()
            },
        ),
        (
            "fr1f4",
            LaunchFaults {
                fail_spawn: true,
                ..Default::default()
            },
        ),
        (
            "fr1f5",
            LaunchFaults {
                fail_reader: true,
                ..Default::default()
            },
        ),
    ] {
        let id = identity(tag);
        let spec = spec_for(&id, "sleep", &["100"]).with_faults(fault);
        let attempt = OwnedAttempt::launch(id, spec, fast_deadlines());
        assert_eq!(
            attempt.phase(),
            AttemptPhase::Reconciled,
            "{tag}: a failed launch must reconcile, not go uncertain"
        );
        assert!(
            matches!(
                attempt.disposition(),
                Some(AttemptDisposition::Failed { .. })
            ),
            "{tag}: expected Failed, got {:?}",
            attempt.disposition()
        );
    }
}

// FR1 P1.1 — when the kill itself fails, the launch failure is
// UncertainCleanup (blocking), never a claimed Failed. NOTE: the
// suspended child is left exactly as found by the injected fault —
// one stray suspended helper process per run, never resumed, which
// is the fail-closed price of an unverifiable kill.
#[test]
fn fr1_kill_failure_is_uncertain_cleanup() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let id = identity("fr1kill");
    let spec = spec_for(&id, "sleep", &["100"]).with_faults(LaunchFaults {
        fail_assign: true,
        fail_kill: true,
        ..Default::default()
    });
    let attempt = OwnedAttempt::launch(id, spec, fast_deadlines());
    assert_eq!(
        attempt.phase(),
        AttemptPhase::UncertainCleanup,
        "an unverified kill must block, got {:?}",
        attempt.phase()
    );
    assert!(
        matches!(
            attempt.disposition(),
            Some(AttemptDisposition::Uncertain { .. })
        ),
        "expected Uncertain, got {:?}",
        attempt.disposition()
    );
}

// FR1 P1.4 — late-commit provenance is separate from normal
// success: a normal success is not a late commit, and a
// reconciled failure-path success is.
#[test]
fn fr1_late_commit_provenance_is_separate() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let expected_file = temp_file("fr1-prov-ok");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    let attempt = launch_expected("fr1prov1", "sleep", &["100"], fast_deadlines(), &expected);
    let disp = attempt.finalize(Arc::new(FileExistsReconciler), Some(&expected));
    assert!(disp.is_success(), "normal success expected, got {disp:?}");
    assert!(
        !disp.is_late_commit(),
        "a normal success is not a late commit: {disp:?}"
    );
    // Failed frame + committed proof: a late success.
    let expected_file2 = temp_file("fr1-prov-late");
    std::fs::write(&expected_file2, b"bytes").unwrap();
    let attempt2 = launch(
        "fr1prov2",
        "fail-result",
        &["synthetic failure"],
        fast_deadlines(),
    );
    let disp2 = attempt2.finalize(Arc::new(FileExistsReconciler), Some(&expected_for(&expected_file2)));
    assert!(
        disp2.is_success(),
        "a late commit must Succeed, got {disp2:?}"
    );
    assert!(
        disp2.is_late_commit(),
        "a reconciled failure-path success is a late commit: {disp2:?}"
    );
    // Nonzero exit + ok frame + committed proof: also a late
    // success, never a normal one.
    let expected_file3 = temp_file("fr1-prov-nz");
    std::fs::write(&expected_file3, b"bytes").unwrap();
    let attempt3 = launch("fr1prov3", "nonzero-ok", &[], fast_deadlines());
    let disp3 = attempt3.finalize(Arc::new(FileExistsReconciler), Some(&expected_for(&expected_file3)));
    assert!(
        disp3.is_success(),
        "a nonzero-ok late commit must Succeed, got {disp3:?}"
    );
    assert!(
        disp3.is_late_commit(),
        "a nonzero exit success is a late commit: {disp3:?}"
    );
    let _ = std::fs::remove_file(&expected_file);
    let _ = std::fs::remove_file(&expected_file2);
    let _ = std::fs::remove_file(&expected_file3);
}

// FR1 P1.2 — a confirmation that arrives after the reconcile
// budget is downgraded to Uncertain, never trusted for the
// dispatch.
#[test]
fn fr1_reconcile_overrun_downgrades_to_uncertain() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let expected_file = temp_file("fr1-overrun");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    let attempt = launch_expected("fr1over", "sleep", &["100"], fast_deadlines(), &expected);
    let started = Instant::now();
    let disp = attempt.finalize(Arc::new(SlowReconciler), Some(&expected));
    assert!(
        matches!(disp, AttemptDisposition::Uncertain { .. }),
        "a confirmation after the reconcile budget must downgrade to Uncertain, got {disp:?}"
    );
    assert!(
        started.elapsed() >= Duration::from_secs(10),
        "the reconciler must actually have run long"
    );
    let _ = std::fs::remove_file(&expected_file);
}

// FR1 P1.4 — the record and the cleanup are wired into the actual
// terminal path: finalize writes the record and removes the exact
// staging file, and both are observable afterwards.
#[test]
fn fr1_record_and_cleanup_wired_into_terminal_path() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let id = identity("fr1wire");
    let record_dir =
        std::env::temp_dir().join(format!("owned-process-fr1-rec-{}", unique("rec")));
    let cache_root =
        std::env::temp_dir().join(format!("owned-process-fr1-cache-{}", unique("cache")));
    let step_dir = cache_root.join(&id.project_id).join(&id.step_id);
    std::fs::create_dir_all(&step_dir).expect("create step dir");
    let staging = step_dir.join(format!("{}.partial", id.attempt_id));
    std::fs::write(&staging, b"partial").expect("write staging");
    // Cleanup reports canonical (`\\?\`-prefixed) paths, so compare
    // against the canonical form of the staging file.
    let staging = std::fs::canonicalize(&staging).expect("canonicalize staging");
    let expected_file = temp_file("fr1-wire-exp");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    let attempt = OwnedAttempt::reserve(id.clone(), fast_deadlines());
    attempt.set_record_dir(record_dir.clone());
    attempt.set_cache_root(cache_root.clone());
    attempt
        .spawn(spec_for_expected(&id, "sleep", &["100"], &expected))
        .expect("spawn proceeds");
    let disp = attempt.finalize(Arc::new(FileExistsReconciler), Some(&expected));
    assert!(disp.is_success(), "must Succeed, got {disp:?}");
    let record_path = attempt.last_record_path().expect("record path recorded");
    assert!(record_path.exists(), "record file must exist: {record_path:?}");
    let (records, warnings) = load_attempt_records(&record_dir);
    assert!(warnings.is_empty(), "no warnings: {warnings:?}");
    // FR10: three records — the terminal install writes the
    // intermediate `cleanup_pending` record FIRST (step 1a: the
    // durable state must never claim clean before the cleanup is
    // verified), then the terminal `succeeded` record after the
    // cleanup is verified. The pre-FR10 expectation of 2
    // (reserved + succeeded) predates the cleanup-pending record
    // on this path.
    assert_eq!(
        records.len(),
        3,
        "prelaunch 'reserved' plus intermediate 'cleanup_pending' plus terminal 'succeeded': {records:?}"
    );
    assert_eq!(records[0].disposition, "reserved");
    assert_eq!(records[1].disposition, "cleanup_pending");
    assert_eq!(records[2].disposition, "succeeded");
    assert_eq!(records[2].attempt_id, id.attempt_id);
    assert!(!records[2].late_commit);
    let cleanup = attempt.last_cleanup().expect("cleanup must have run");
    assert!(
        cleanup.removed.contains(&staging),
        "the staging file must be removed: {cleanup:?}"
    );
    assert!(!staging.exists(), "the staging file must be gone");
    assert!(attempt.last_record_error().is_none());
    let _ = std::fs::remove_file(&expected_file);
    let _ = std::fs::remove_dir_all(&record_dir);
    let _ = std::fs::remove_dir_all(&cache_root);
}

// FR1 P1.2 — an Uncertain disposition is recorded durably, so a
// restart can load it and must not retry the key; and Uncertain
// preserves its evidence (no cleanup runs).
#[test]
fn fr1_restart_uncertain_record_survives() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let id = identity("fr1rest");
    let record_dir =
        std::env::temp_dir().join(format!("owned-process-fr1-rest-{}", unique("rest")));
    let attempt = OwnedAttempt::reserve(id.clone(), fast_deadlines());
    attempt.set_record_dir(record_dir.clone());
    attempt.spawn(spec_for(&id, "sleep", &["100"]).with_faults(LaunchFaults {
        fail_assign: true,
        fail_kill: true,
        ..Default::default()
    })).expect("spawn proceeds");
    assert_eq!(attempt.phase(), AttemptPhase::UncertainCleanup);
    let (records, warnings) = load_attempt_records(&record_dir);
    assert!(warnings.is_empty(), "no warnings: {warnings:?}");
    assert_eq!(
        records.len(),
        2,
        "prelaunch 'reserved' plus terminal 'uncertain': {records:?}"
    );
    assert_eq!(records[0].disposition, "reserved");
    assert_eq!(records[1].disposition, "uncertain");
    assert_eq!(records[1].attempt_id, id.attempt_id);
    assert!(
        attempt.last_cleanup().is_none(),
        "uncertain must not clean up evidence"
    );
    let _ = std::fs::remove_dir_all(&record_dir);
}

// ---------------------------------------------------------------------------
// FR2 tests (verdict drop 91743bfc, PR #874 NEEDS CHANGES at 0e24e25).
// Phase 1: behavior changes testable through the existing public API
// (these compile against the unfixed head, so they are the red-before
// evidence on real Windows). Phase 2 (new APIs: spawn_with /
// launch_with, release_blocked / restore_blocked, record-store
// poison, launch_delay_ms fault) is added with the implementation.
// ---------------------------------------------------------------------------

/// A reconciler that never answers within the test's patience: it
/// sleeps 30s and only then confirms. A bounded reconciler must stop
/// waiting at the reconcile budget, not at the reconciler.
struct BlockedReconciler;
impl PublicationReconciler for BlockedReconciler {
    fn reconcile(
        &self,
        _attempt: &AttemptIdentity,
        _expected: &ExpectedOutput,
    ) -> ReconcileOutcome {
        std::thread::sleep(Duration::from_secs(30));
        ReconcileOutcome::Confirmed {
            publication_proof: "test:blocked-confirm".to_string(),
        }
    }
}

/// A reconciler that denies only after a long sleep: the denial
/// arrives after the reconcile budget, so the outcome must be
/// Uncertain, never the late denial's Failed.
struct SlowDeniedReconciler;
impl PublicationReconciler for SlowDeniedReconciler {
    fn reconcile(
        &self,
        _attempt: &AttemptIdentity,
        _expected: &ExpectedOutput,
    ) -> ReconcileOutcome {
        std::thread::sleep(Duration::from_secs(11));
        ReconcileOutcome::Denied {
            reason: "test:slow-denial".to_string(),
        }
    }
}

// FR2 P1.2 — an uncertain attempt stays blocked: normal terminal
// cleanup must not remove it, and a duplicate reservation for the
// same key is rejected as blocked.
#[test]
fn fr2_uncertain_blocks_retry_after_remove_attempt() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let registry = restored_registry();
    let attempt = OwnedAttempt::reserve(identity("fr2unc"), fast_deadlines());
    registry
        .reserve(Arc::clone(&attempt) as Arc<dyn AttemptControl>)
        .expect("reserve");
    attempt.spawn(spec_for(attempt.identity(), "never-exit", &[])).expect("spawn proceeds");
    assert_eq!(attempt.phase(), AttemptPhase::Running);
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(attempt.request_cancel(), CancelRequest::Accepted);
    let missing = temp_file("fr2-unc");
    let disp = attempt.finalize(Arc::new(UncertainReconciler), Some(&expected_for(&missing)));
    assert!(
        matches!(disp, AttemptDisposition::Uncertain { .. }),
        "unresolved intent must be Uncertain, got {disp:?}"
    );
    let attempt_id = attempt.identity().attempt_id.clone();
    assert!(
        !registry.remove_if_terminal("proj-w-battery", "step-fr2unc", &attempt_id),
        "uncertain cleanup must not be removable by normal terminal cleanup"
    );
    assert!(
        registry.is_blocked("proj-w-battery", "step-fr2unc"),
        "uncertain attempt must still block its key"
    );
    let dup = OwnedAttempt::reserve(
        AttemptIdentity::new(
            "proj-w-battery",
            "step-fr2unc",
            unique("att-fr2unc2"),
            "tok-fr2unc2",
        ),
        fast_deadlines(),
    );
    assert!(
        matches!(
            registry.reserve(dup),
            Err(ReserveError::BlockedUncertain { .. })
        ),
        "a duplicate reservation for an uncertain key must be blocked"
    );
}

// FR2 P1.1/P1.2 — a shutdown that times out installs durable
// blocking uncertainty (record + phase), never a bare value that
// leaves the registry free to retry the key.
#[test]
fn fr2_shutdown_timeout_is_durable_uncertain() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let record_dir =
        std::env::temp_dir().join(format!("owned-process-fr2-shutdown-{}", unique("shutdown")));
    let attempt = OwnedAttempt::reserve(identity("fr2shutdown"), fast_deadlines());
    attempt.set_record_dir(record_dir.clone());
    attempt.spawn(spec_for(attempt.identity(), "never-exit", &[])).expect("spawn proceeds");
    assert_eq!(attempt.phase(), AttemptPhase::Running);
    // No finalize worker runs: the shutdown's bounded wait expires
    // with the tree unproved.
    let disp = attempt.shutdown(Duration::from_secs(1));
    assert!(
        matches!(disp, AttemptDisposition::Uncertain { .. }),
        "shutdown timeout must be Uncertain, got {disp:?}"
    );
    assert_eq!(
        attempt.phase(),
        AttemptPhase::UncertainCleanup,
        "shutdown timeout must install blocking uncertainty, not a bare value"
    );
    let (records, warnings) = load_attempt_records(&record_dir);
    assert!(warnings.is_empty(), "no warnings: {warnings:?}");
    assert!(
        records.iter().any(|r| r.disposition == "uncertain"),
        "shutdown timeout must write a durable uncertain record: {records:?}"
    );
    let _ = std::fs::remove_dir_all(&record_dir);
}

// FR2 P1.3 — a RESULT frame whose identity does not match the
// expected output is a failure, even when the reconciler confirms
// the file exists: the frame is never bound to the claim on a
// filename alone.
#[test]
fn fr2_wrong_frame_identity_is_failed() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let expected_file = temp_file("fr2-frame");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let path_str = expected_file.to_string_lossy().to_string();
    let attempt = launch(
        "fr2frame",
        "result-identity",
        &[&path_str, "sha-aaa", "tyler", "ok"],
        fast_deadlines(),
    );
    let mut expected = expected_for(&expected_file);
    expected.sha256 = "sha-bbb".to_string();
    let disp = attempt.finalize(Arc::new(FileExistsReconciler), Some(&expected));
    assert!(
        matches!(disp, AttemptDisposition::Failed { .. }),
        "a frame claiming a different sha must Fail, got {disp:?}"
    );
    if let AttemptDisposition::Failed { reason } = &disp {
        assert!(
            reason.contains("identity"),
            "the failure must name the identity mismatch: {reason}"
        );
    }
    let _ = std::fs::remove_file(&expected_file);
}

// FR2 P1.3 — a finalize that starts late must not get fresh
// terminal budgets: the child exits at ~25s of a 30s dispatch
// deadline, so the 11s reconciler must be cut off by the ~5s that
// remain, and the whole finalize must land near the deadline.
#[test]
fn fr2_delayed_finalize_uses_remaining_budget() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let expected_file = temp_file("fr2-delayed");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    let started = Instant::now();
    let attempt = launch_expected(
        "fr2delayed",
        "sleep",
        &["25000"],
        fast_deadlines(),
        &expected,
    );
    let disp = attempt.finalize(Arc::new(SlowReconciler), Some(&expected));
    let elapsed = started.elapsed();
    assert!(
        matches!(disp, AttemptDisposition::Uncertain { .. }),
        "delayed finalize must be Uncertain, got {disp:?}"
    );
    assert!(
        elapsed < Duration::from_secs(33),
        "delayed finalize must use the remaining dispatch budget, took {elapsed:?}"
    );
    let _ = std::fs::remove_file(&expected_file);
}

// FR2 P1.2 — a cleanup failure is Uncertain, never the clean
// disposition it could not prove: the staging evidence stays.
#[test]
fn fr2_cleanup_failure_is_uncertain() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let cache_file = temp_file("fr2-cache-file");
    std::fs::write(&cache_file, b"not a directory").unwrap();
    let attempt = OwnedAttempt::reserve(identity("fr2cleanup"), fast_deadlines());
    attempt.set_cache_root(cache_file.clone());
    attempt.spawn(spec_for(attempt.identity(), "sleep", &["100"])).expect("spawn proceeds");
    let disp = attempt.finalize(Arc::new(NoopReconciler), None);
    assert!(
        matches!(disp, AttemptDisposition::Uncertain { .. }),
        "a cleanup failure must be Uncertain, got {disp:?}"
    );
    assert_eq!(attempt.phase(), AttemptPhase::UncertainCleanup);
    assert!(
        attempt.last_cleanup().is_some(),
        "the failed cleanup must be recorded"
    );
    let _ = std::fs::remove_file(&cache_file);
}

// FR2 P1.3 — a reconciler that blocks past the budget must be cut
// off: the finalize returns Uncertain within the reconcile budget,
// not after the reconciler's 30s sleep.
#[test]
fn fr2_blocked_reconciler_is_bounded() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let expected_file = temp_file("fr2-blocked");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    let started = Instant::now();
    let attempt = launch_expected("fr2blocked", "sleep", &["100"], fast_deadlines(), &expected);
    let disp = attempt.finalize(Arc::new(BlockedReconciler), Some(&expected));
    let elapsed = started.elapsed();
    assert!(
        matches!(disp, AttemptDisposition::Uncertain { .. }),
        "a blocked reconciler must resolve to Uncertain, got {disp:?}"
    );
    assert!(
        elapsed < Duration::from_secs(20),
        "a blocked reconciler must be bounded, took {elapsed:?}"
    );
    let _ = std::fs::remove_file(&expected_file);
}

// FR2 P1.3 — a denial that arrives after the reconcile budget is
// not a Failed: the outcome is Uncertain, because the denial was
// never established within the budget.
#[test]
fn fr2_slow_denied_is_uncertain_not_denied() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let expected_file = temp_file("fr2-slowdenied");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    let attempt = launch_expected(
        "fr2slowdenied",
        "sleep",
        &["100"],
        fast_deadlines(),
        &expected,
    );
    let disp = attempt.finalize(Arc::new(SlowDeniedReconciler), Some(&expected));
    assert!(
        matches!(disp, AttemptDisposition::Uncertain { .. }),
        "a denial after the reconcile budget must be Uncertain, got {disp:?}"
    );
    let _ = std::fs::remove_file(&expected_file);
}

// ---------------------------------------------------------------------------
// FR2 phase 2 (new APIs: spawn_with / launch_with, restore_blocked,
// launch_delay_ms fault).
// ---------------------------------------------------------------------------

// FR2 P1.1 — the launch/finalize ownership barrier: a finalize that
// races a launch must wait for the install, never certify a vacuous
// tree-zero proof while the child is running but not yet installed.
// The launch delay holds the child resumed-but-uninstalled for 3s;
// a finalize called during that window must return only after the
// install (and the verified kill), with the heartbeat stopped.
#[test]
fn fr2_launch_finalize_race_no_vacuous_cancel() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let hb = temp_file("fr2-race-hb");
    let hb_str = hb.to_string_lossy().to_string();
    let attempt = OwnedAttempt::reserve(identity("fr2race"), fast_deadlines());
    let spec = spec_for(attempt.identity(), "sleep-heartbeat", &[&hb_str, "60000"]).with_faults(
        LaunchFaults {
            launch_delay_ms: 3000,
            ..Default::default()
        },
    );
    let worker = {
        let a = Arc::clone(&attempt);
        std::thread::spawn(move || {
            let _ = a.spawn(spec);
        })
    };
    // Wait until the spawn has entered the launch (phase
    // Launching), then give it time to reach the post-resume delay
    // — the finalize below must land while the child is running
    // but not yet installed.
    let deadline = Instant::now() + Duration::from_secs(5);
    while attempt.phase() != AttemptPhase::Launching && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(
        attempt.phase(),
        AttemptPhase::Launching,
        "the spawn must be in flight"
    );
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(attempt.request_cancel(), CancelRequest::Accepted);
    let started = Instant::now();
    let disp = attempt.finalize(Arc::new(NoopReconciler), None);
    let elapsed = started.elapsed();
    worker.join().expect("spawn thread");
    assert!(
        matches!(disp, AttemptDisposition::Cancelled { .. }),
        "the raced finalize must Cancel, got {disp:?}"
    );
    assert!(
        elapsed >= Duration::from_millis(1500),
        "finalize must wait for the install, not certify a vacuous proof: took {elapsed:?}"
    );
    assert_heartbeat_stopped(&hb);
}

// FR2 P1.1 — a cancel recorded before spawn prevents the child from
// ever running: pre-resume barrier (the child is never created).
#[test]
fn fr2_cancel_before_spawn_never_runs_child() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let hb = temp_file("fr2-prespawn-hb");
    let hb_str = hb.to_string_lossy().to_string();
    let attempt = OwnedAttempt::reserve(identity("fr2prespawn"), fast_deadlines());
    assert_eq!(attempt.request_cancel(), CancelRequest::Accepted);
    attempt.spawn(spec_for(
        attempt.identity(),
        "sleep-heartbeat",
        &[&hb_str, "60000"],
    )).expect("spawn proceeds");
    assert!(
        matches!(
            attempt.disposition(),
            Some(AttemptDisposition::Cancelled { .. })
        ),
        "a cancel before spawn must Cancel: {:?}",
        attempt.disposition()
    );
    assert_eq!(attempt.phase(), AttemptPhase::Reconciled);
    std::thread::sleep(Duration::from_millis(500));
    assert!(
        read_heartbeat(&hb).is_none(),
        "a cancel before spawn must never run the child"
    );
}

// FR2 P1.3 — a synthesis attempt finalized without its expected
// output holds Uncertain: no disposition that was never reconciled
// is returned.
#[test]
fn fr2_finalize_without_expected_on_synthesis_is_uncertain() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let expected_file = temp_file("fr2-noexp");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    let id = identity("fr2noexp");
    // A real record dir: without one the synthesis spawn itself
    // refuses (FR3 P1.1), and the test would pass for the wrong
    // reason. The child must actually spawn for this to test the
    // finalize-without-expected rule.
    let record_dir =
        std::env::temp_dir().join(format!("owned-process-fr2-noexp-{}", unique("noexp")));
    let registry = registry_for_store(&record_dir);
    let attempt = OwnedAttempt::launch_with(
        &registry,
        id.clone(),
        spec_for(&id, "sleep", &["100"]),
        fast_deadlines(),
        Arc::new(FileExistsReconciler),
        Some(&expected),
        Some(record_dir.clone()),
    );
    let disp = attempt.finalize(Arc::new(NoopReconciler), None);
    assert!(
        matches!(disp, AttemptDisposition::Uncertain { .. }),
        "a synthesis attempt finalized without its expected output must hold Uncertain, got {disp:?}"
    );
    let _ = std::fs::remove_file(&expected_file);
    let _ = std::fs::remove_dir_all(&record_dir);
}

// FR2 P1.3 — a launch failure with an expected output is reconciled
// at spawn: unresolved intent holds Uncertain, a denial keeps the
// Failed.
#[test]
fn fr2_launch_failure_with_unresolved_intent_is_uncertain() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let expected_file = temp_file("fr2-launchfail");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    let record_dir = std::env::temp_dir().join(format!(
        "owned-process-fr2-launchfail-{}",
        unique("launchfail")
    ));
    let registry = registry_for_store(&record_dir);
    let id = identity("fr2launchfail");
    let attempt = OwnedAttempt::launch_with(
        &registry,
        id.clone(),
        spec_for(&id, "sleep", &["100"]).with_faults(LaunchFaults {
            fail_spawn: true,
            ..Default::default()
        }),
        fast_deadlines(),
        Arc::new(UncertainReconciler),
        Some(&expected),
        Some(record_dir.clone()),
    );
    assert!(
        matches!(
            attempt.disposition(),
            Some(AttemptDisposition::Uncertain { .. })
        ),
        "a launch failure with unresolved intent must be Uncertain: {:?}",
        attempt.disposition()
    );

    let id = identity("fr2launchfail2");
    let attempt = OwnedAttempt::launch_with(
        &registry,
        id.clone(),
        spec_for(&id, "sleep", &["100"]).with_faults(LaunchFaults {
            fail_spawn: true,
            ..Default::default()
        }),
        fast_deadlines(),
        Arc::new(DeniedReconciler),
        Some(&expected),
        Some(record_dir.clone()),
    );
    assert!(
        matches!(
            attempt.disposition(),
            Some(AttemptDisposition::Failed { .. })
        ),
        "a launch failure with a denial keeps the Failed: {:?}",
        attempt.disposition()
    );
    let _ = std::fs::remove_file(&expected_file);
    let _ = std::fs::remove_dir_all(&record_dir);
}

// FR2 P1.3 — a prelaunch cancel with an expected output is
// reconciled at spawn: unresolved intent holds Uncertain, a denial
// keeps the Cancelled.
#[test]
fn fr2_prelaunch_cancel_with_expected_reconciles() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let expected_file = temp_file("fr2-precan");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    let record_dir =
        std::env::temp_dir().join(format!("owned-process-fr2-precan-{}", unique("precan")));
    let registry = registry_for_store(&record_dir);
    let attempt = OwnedAttempt::reserve(identity("fr2precan"), fast_deadlines());
    assert_eq!(attempt.request_cancel(), CancelRequest::Accepted);
    let permit = synthesis_permit(&registry, &attempt, &record_dir, &expected);
    attempt.spawn_with(
        spec_for(attempt.identity(), "sleep", &["100"]),
        permit,
        Arc::new(UncertainReconciler),
        Some(&expected),
    ).expect("spawn proceeds");
    assert!(
        matches!(
            attempt.disposition(),
            Some(AttemptDisposition::Uncertain { .. })
        ),
        "a prelaunch cancel with unresolved intent must be Uncertain: {:?}",
        attempt.disposition()
    );

    let attempt = OwnedAttempt::reserve(identity("fr2precan2"), fast_deadlines());
    assert_eq!(attempt.request_cancel(), CancelRequest::Accepted);
    let permit = synthesis_permit(&registry, &attempt, &record_dir, &expected);
    attempt.spawn_with(
        spec_for(attempt.identity(), "sleep", &["100"]),
        permit,
        Arc::new(DeniedReconciler),
        Some(&expected),
    ).expect("spawn proceeds");
    assert!(
        matches!(
            attempt.disposition(),
            Some(AttemptDisposition::Cancelled { .. })
        ),
        "a prelaunch cancel with a denial keeps the Cancelled: {:?}",
        attempt.disposition()
    );
    let _ = std::fs::remove_file(&expected_file);
    let _ = std::fs::remove_dir_all(&record_dir);
}

// FR2 P1.2 — crash before terminal: the child is dropped without a
// finalize, and the restart loader blocks the key from the
// prelaunch record alone — no retry until an authorized release.
#[test]
fn fr2_crash_before_terminal_blocks_on_restart() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let record_dir =
        std::env::temp_dir().join(format!("owned-process-fr2-crash-{}", unique("crash")));
    let hb = temp_file("fr2-crash-hb");
    let hb_str = hb.to_string_lossy().to_string();
    let registry = restored_registry();
    let attempt = OwnedAttempt::reserve(identity("fr2crash"), fast_deadlines());
    attempt.set_record_dir(record_dir.clone());
    registry
        .reserve(Arc::clone(&attempt) as Arc<dyn AttemptControl>)
        .expect("reserve");
    attempt.spawn(spec_for(
        attempt.identity(),
        "sleep-heartbeat",
        &[&hb_str, "60000"],
    )).expect("spawn proceeds");
    assert_eq!(attempt.phase(), AttemptPhase::Running);
    let deadline = Instant::now() + Duration::from_secs(5);
    while read_heartbeat(&hb).is_none() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(read_heartbeat(&hb).is_some(), "child never started");
    // Crash: drop the registry first (releasing its Arc), then the
    // attempt, without any finalize. The Drop backstop kills the
    // tree; the prelaunch record is the only durable evidence.
    drop(registry);
    drop(attempt);
    assert_heartbeat_stopped(&hb);
    // Restart: a fresh registry loads the store and blocks the key.
    let registry = AttemptRegistry::new();
    let (restored, warnings) = registry.restore_blocked(&record_dir);
    assert!(warnings.is_empty(), "no warnings: {warnings:?}");
    assert_eq!(restored, 1, "the crashed attempt must block its key");
    assert!(registry.is_blocked("proj-w-battery", "step-fr2crash"));
    assert!(registry.record_store_unavailable().is_none());
    let dup = OwnedAttempt::reserve(
        AttemptIdentity::new(
            "proj-w-battery",
            "step-fr2crash",
            unique("att-fr2crash2"),
            "tok-fr2crash2",
        ),
        fast_deadlines(),
    );
    assert!(
        matches!(
            registry.reserve(dup),
            Err(ReserveError::BlockedUncertain { .. })
        ),
        "a retry after a crash must be blocked until reconciled"
    );
    let _ = std::fs::remove_dir_all(&record_dir);
}

// ---------------------------------------------------------------------------
// FR3 tests (verdict drop bc5591bd, PR #874 NEEDS CHANGES at 6885fe42).
// Phase 1: behavior changes testable on real Windows (these are the
// red-before evidence on the iBUYPOWER; the Norton-disabled window
// closed ~14:55 CST Dec 1, before they were written, so no Windows
// run was possible for the red-before record). Phase 2 (permit /
// proof / poison APIs) is covered by the Linux unit tests; the
// Windows-only phase-2 tests below exercise the same APIs through
// a real child.
// ---------------------------------------------------------------------------

// FR3 P1.1 — a late child never overwrites a terminal phase: the
// finalize installs Uncertain at the 2s dispatch deadline while
// the launch is still in its 3s post-resume delay; when the
// install lands at ~3s it must reap-and-drop the late child, and
// the phase stays UncertainCleanup with the heartbeat stopped.
// (Coarse timing: the old code's separate check usually also saw
// the disposition and reaped, so this test pins the outcome as a
// regression guard; the deterministic defect is the check/install
// gap, verified by inspection.)
#[test]
fn fr3_late_child_never_overwrites_terminal_phase() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let hb = temp_file("fr3-late-hb");
    let hb_str = hb.to_string_lossy().to_string();
    let deadlines = Deadlines {
        attempt: Duration::from_secs(2),
        launch: Duration::from_secs(5),
        terminate: Duration::from_secs(5),
        drain: Duration::from_secs(5),
        reader_join: Duration::from_secs(5),
    };
    let attempt = OwnedAttempt::reserve(identity("fr3late"), deadlines);
    let spec = spec_for(attempt.identity(), "sleep-heartbeat", &[&hb_str, "60000"]).with_faults(
        LaunchFaults {
            launch_delay_ms: 3000,
            ..Default::default()
        },
    );
    let worker = {
        let a = Arc::clone(&attempt);
        std::thread::spawn(move || {
            let _ = a.spawn(spec);
        })
    };
    // Wait until the spawn has entered the launch, then finalize:
    // the finalize must land while the child is running but not
    // yet installed, and time out at the 2s dispatch deadline.
    let deadline = Instant::now() + Duration::from_secs(5);
    while attempt.phase() != AttemptPhase::Launching && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(
        attempt.phase(),
        AttemptPhase::Launching,
        "the spawn must be in flight"
    );
    let started = Instant::now();
    let disp = attempt.finalize(Arc::new(NoopReconciler), None);
    let elapsed = started.elapsed();
    worker.join().expect("spawn thread");
    assert!(
        matches!(disp, AttemptDisposition::Uncertain { .. }),
        "the timed-out finalize must install Uncertain, got {disp:?}"
    );
    assert!(
        elapsed < Duration::from_secs(5),
        "the finalize must return at the dispatch deadline, took {elapsed:?}"
    );
    assert_eq!(
        attempt.phase(),
        AttemptPhase::UncertainCleanup,
        "the late install must never overwrite the terminal phase"
    );
    assert!(
        matches!(
            attempt.disposition(),
            Some(AttemptDisposition::Uncertain { .. })
        ),
        "the terminal disposition must stay Uncertain: {:?}",
        attempt.disposition()
    );
    assert_heartbeat_stopped(&hb);
}

// FR3 P1.3 — a launch failure with an unproved tree stays
// Uncertain even when the reconciler would confirm: no late
// commit may upgrade unproved tree cleanup to a clean success.
#[test]
fn fr3_launch_failure_unproved_tree_stays_uncertain() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let expected_file = temp_file("fr3-unproved");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    let record_dir = std::env::temp_dir().join(format!(
        "owned-process-fr3-unproved-{}",
        unique("unproved")
    ));
    let registry = registry_for_store(&record_dir);
    let id = identity("fr3unproved");
    let attempt = OwnedAttempt::launch_with(
        &registry,
        id.clone(),
        spec_for(&id, "sleep", &["100"]).with_faults(LaunchFaults {
            fail_assign: true,
            fail_kill: true,
            ..Default::default()
        }),
        fast_deadlines(),
        Arc::new(FileExistsReconciler),
        Some(&expected),
        Some(record_dir.clone()),
    );
    assert!(
        matches!(
            attempt.disposition(),
            Some(AttemptDisposition::Uncertain { .. })
        ),
        "an unproved-tree launch failure must stay Uncertain even with a confirming reconciler: {:?}",
        attempt.disposition()
    );
    assert_eq!(attempt.phase(), AttemptPhase::UncertainCleanup);
    let _ = std::fs::remove_file(&expected_file);
    let _ = std::fs::remove_dir_all(&record_dir);
}

// FR3 P1.3 — a finalize with an expected output different from
// the one bound at spawn refuses the caller's identity: the
// child ran and the reconciler would confirm the caller's file,
// but the disposition must be Uncertain, never a success for
// the wrong identity.
#[test]
fn fr3_finalize_mismatch_is_uncertain() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let file_a = temp_file("fr3-mismatch-a");
    let file_b = temp_file("fr3-mismatch-b");
    std::fs::write(&file_a, b"bytes").unwrap();
    std::fs::write(&file_b, b"bytes").unwrap();
    let record_dir = std::env::temp_dir().join(format!(
        "owned-process-fr3-mismatch-{}",
        unique("mismatch")
    ));
    let registry = registry_for_store(&record_dir);
    let id = identity("fr3mismatch");
    let attempt = OwnedAttempt::launch_with(
        &registry,
        id.clone(),
        spec_for(&id, "sleep", &["100"]),
        fast_deadlines(),
        Arc::new(FileExistsReconciler),
        Some(&expected_for(&file_a)),
        Some(record_dir.clone()),
    );
    assert_eq!(attempt.phase(), AttemptPhase::Running);
    let other = expected_for(&file_b);
    let disp = attempt.finalize(Arc::new(FileExistsReconciler), Some(&other));
    assert!(
        matches!(disp, AttemptDisposition::Uncertain { .. }),
        "a finalize with a mismatched expected identity must be Uncertain, got {disp:?}"
    );
    if let AttemptDisposition::Uncertain { reason, .. } = &disp {
        assert!(
            reason.contains("does not match the identity bound at spawn"),
            "the refusal must name the mismatch: {reason}"
        );
    }
    let _ = std::fs::remove_file(&file_a);
    let _ = std::fs::remove_file(&file_b);
    let _ = std::fs::remove_dir_all(&record_dir);
}

// FR3 P1.2 — a cleanup failure leaves a cleanup-pending record
// and then an Uncertain record, never a clean record: the
// durable sequence is [reserved, cleanup_pending, uncertain].
#[test]
fn fr3_cleanup_failure_leaves_pending_then_uncertain() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let cache_file = temp_file("fr3-cache-file");
    std::fs::write(&cache_file, b"not a directory").unwrap();
    let record_dir = std::env::temp_dir().join(format!(
        "owned-process-fr3-cleanfail-{}",
        unique("cleanfail")
    ));
    let attempt = OwnedAttempt::reserve(identity("fr3cleanfail"), fast_deadlines());
    attempt.set_record_dir(record_dir.clone());
    attempt.set_cache_root(cache_file.clone());
    attempt.spawn(spec_for(attempt.identity(), "sleep", &["100"])).expect("spawn proceeds");
    let disp = attempt.finalize(Arc::new(NoopReconciler), None);
    assert!(
        matches!(disp, AttemptDisposition::Uncertain { .. }),
        "a cleanup failure must be Uncertain, got {disp:?}"
    );
    assert_eq!(attempt.phase(), AttemptPhase::UncertainCleanup);
    let (records, warnings) = load_attempt_records(&record_dir);
    assert!(warnings.is_empty(), "no warnings: {warnings:?}");
    let dispositions: Vec<&str> = records.iter().map(|r| r.disposition.as_str()).collect();
    assert_eq!(
        dispositions,
        ["reserved", "cleanup_pending", "uncertain"],
        "the durable sequence must never claim clean before verified cleanup: {dispositions:?}"
    );
    let _ = std::fs::remove_file(&cache_file);
    let _ = std::fs::remove_dir_all(&record_dir);
}

// FR3 P1.2 — a clean terminal disposition writes the
// cleanup-pending record first and the final clean record only
// after verified cleanup: the durable sequence is [reserved,
// cleanup_pending, succeeded], and the staging file is gone.
#[test]
fn fr3_clean_terminal_writes_pending_then_final() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let expected_file = temp_file("fr3-clean-ok");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    let cache_root = std::env::temp_dir().join(format!(
        "owned-process-fr3-cleancache-{}",
        unique("cleancache")
    ));
    let record_dir = std::env::temp_dir().join(format!(
        "owned-process-fr3-cleanok-{}",
        unique("cleanok")
    ));
    let id = identity("fr3cleanok");
    // The step dir must exist for the cleanup to resolve it; a
    // staging file for this attempt proves the cleanup ran.
    let step_dir = cache_root.join("proj-w-battery").join("step-fr3cleanok");
    std::fs::create_dir_all(&step_dir).unwrap();
    let staging = step_dir.join(format!("{}.partial", id.attempt_id));
    std::fs::write(&staging, b"partial").unwrap();
    let attempt = OwnedAttempt::reserve(id.clone(), fast_deadlines());
    attempt.set_record_dir(record_dir.clone());
    attempt.set_cache_root(cache_root.clone());
    attempt
        .spawn(spec_for_expected(&id, "sleep", &["100"], &expected))
        .expect("spawn proceeds");
    let disp = attempt.finalize(Arc::new(FileExistsReconciler), Some(&expected));
    assert!(
        matches!(disp, AttemptDisposition::Succeeded { .. }),
        "a clean run must Succeed, got {disp:?}"
    );
    assert_eq!(attempt.phase(), AttemptPhase::Reconciled);
    assert!(!staging.exists(), "the verified cleanup must remove the staging file");
    let (records, warnings) = load_attempt_records(&record_dir);
    assert!(warnings.is_empty(), "no warnings: {warnings:?}");
    let dispositions: Vec<&str> = records.iter().map(|r| r.disposition.as_str()).collect();
    assert_eq!(
        dispositions,
        ["reserved", "cleanup_pending", "succeeded"],
        "the clean record must come only after the pending record and verified cleanup: {dispositions:?}"
    );
    let _ = std::fs::remove_file(&expected_file);
    let _ = std::fs::remove_dir_all(&record_dir);
    let _ = std::fs::remove_dir_all(&cache_root);
}

// FR4 P1.1 — a permit is bound to the exact control instance: a
// second OwnedAttempt with the same identity (project, step,
// attempt, request token) cannot launch with the first attempt's
// permit. FR5 P1.1: the refusal is typed and non-mutating — the
// spawn returns the typed refusal, the second attempt stays
// Reserved with no disposition, and no child runs (the heartbeat
// file is never written). Deterministic: the refusal happens in
// `spawn_with` before the launch, not on a timing window.
#[test]
fn fr4_permit_bound_to_live_reservation() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let expected_file = temp_file("fr4-permit");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    let record_dir = std::env::temp_dir().join(format!(
        "owned-process-fr4-permit-{}",
        unique("permit")
    ));
    let registry = registry_for_store(&record_dir);
    let id = identity("fr4permit");
    let a = OwnedAttempt::reserve(id.clone(), fast_deadlines());
    let permit = synthesis_permit(&registry, &a, &record_dir, &expected);
    // B: a distinct control with the same identity.
    let b = OwnedAttempt::reserve(id.clone(), fast_deadlines());
    assert_ne!(a.instance_id(), b.instance_id(), "two controls must differ");
    b.set_record_dir(record_dir.clone());
    let hb = temp_file("fr4-permit-hb");
    let result = b.spawn_with(
        spec_for(&id, "sleep-heartbeat", &[&hb.to_string_lossy(), "60000"]),
        permit,
        Arc::new(FileExistsReconciler),
        Some(&expected),
    );
    assert!(
        matches!(result, Err(SpawnRefusal::WrongInstance)),
        "B spawning with A's permit must refuse with the typed refusal, got {result:?}"
    );
    assert_eq!(
        b.phase(),
        AttemptPhase::Reserved,
        "a refused spawn must leave B Reserved, not terminalize it"
    );
    assert!(
        b.disposition().is_none(),
        "a refused spawn must install no disposition: {:?}",
        b.disposition()
    );
    assert!(!b.spawned(), "B must never have spawned");
    assert!(
        !hb.exists(),
        "no child may have run: the heartbeat file must not exist"
    );
    let _ = std::fs::remove_file(&expected_file);
    let _ = std::fs::remove_dir_all(&record_dir);
}

// FR4 P1.1 — a permit issued before shutdown can never launch
// after it: the shutdown invalidates the gate, and the reserved
// attempt is terminalized to Cancelled, so the spawn refuses
// (FR5 P1.1: a typed refusal, not a second terminalization) and
// no child runs (the heartbeat file is never written). The
// gate-level proof — that the permit itself is spent — is the
// deterministic lib test `fr4_shutdown_invalidates_outstanding_permits`;
// this test pins the end-to-end outcome on real Windows, that no
// child process ever starts after the shutdown.
#[test]
fn fr4_shutdown_race_never_runs_child() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let expected_file = temp_file("fr4-shutdown");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    let record_dir = std::env::temp_dir().join(format!(
        "owned-process-fr4-shutdown-{}",
        unique("shutdown")
    ));
    let registry = registry_for_store(&record_dir);
    let id = identity("fr4shutdown");
    let attempt = OwnedAttempt::reserve(id.clone(), fast_deadlines());
    let permit = synthesis_permit(&registry, &attempt, &record_dir, &expected);
    let out = registry.request_shutdown_all(Duration::from_secs(5));
    assert_eq!(out.len(), 1, "shutdown must report the attempt");
    let hb = temp_file("fr4-shutdown-hb");
    let result = attempt.spawn_with(
        spec_for(&id, "sleep-heartbeat", &[&hb.to_string_lossy(), "60000"]),
        permit,
        Arc::new(FileExistsReconciler),
        Some(&expected),
    );
    assert!(
        matches!(
            result,
            Err(SpawnRefusal::NotSpawnable {
                phase: AttemptPhase::Reconciled
            })
        ),
        "a spawn after shutdown must refuse with the typed refusal, got {result:?}"
    );
    assert!(
        matches!(
            attempt.disposition(),
            Some(AttemptDisposition::Cancelled { .. })
        ),
        "the shutdown's Cancelled disposition must stand (the refusal must not re-terminalize it): {:?}",
        attempt.disposition()
    );
    assert!(
        !attempt.spawned(),
        "no child may run after shutdown: {:?}",
        attempt.disposition()
    );
    assert!(
        !hb.exists(),
        "no child may have run: the heartbeat file must not exist"
    );
    let _ = std::fs::remove_file(&expected_file);
    let _ = std::fs::remove_dir_all(&record_dir);
}

// FR5 P1.1 — a duplicate permit while the first child is really
// running: the second spawn refuses with the typed refusal and
// must not terminalize the running attempt or reap its child.
// The legitimate child keeps running (the attempt stays Running
// with no disposition) until it is cancelled; the refused spawn
// installs no disposition, writes no record, and runs no cleanup.
#[test]
fn fr5_duplicate_permit_while_child_running_refuses_without_mutation() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let expected_file = temp_file("fr5-dup-running");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    let record_dir = std::env::temp_dir().join(format!(
        "owned-process-fr5-dup-running-{}",
        unique("dup-running")
    ));
    let registry = registry_for_store(&record_dir);
    let id = identity("fr5duprunning");
    let attempt = OwnedAttempt::reserve(id.clone(), fast_deadlines());
    let first = synthesis_permit(&registry, &attempt, &record_dir, &expected);
    // A duplicate issuance for the same control shares the same
    // single-use gate.
    let second = registry
        .issue_launch_permit(attempt.identity(), &expected)
        .expect("issue duplicate permit");
    attempt
        .spawn_with(
            spec_for(&id, "never-exit", &[]),
            first,
            Arc::new(FileExistsReconciler),
            Some(&expected),
        )
        .expect("first spawn proceeds");
    assert_eq!(
        attempt.phase(),
        AttemptPhase::Running,
        "the legitimate child must be running"
    );
    let result = attempt.spawn_with(
        spec_for(&id, "never-exit", &[]),
        second,
        Arc::new(FileExistsReconciler),
        Some(&expected),
    );
    assert!(
        matches!(
            result,
            Err(SpawnRefusal::NotSpawnable {
                phase: AttemptPhase::Running
            })
        ),
        "a duplicate permit while the child is running must refuse with the typed refusal, got {result:?}"
    );
    assert_eq!(
        attempt.phase(),
        AttemptPhase::Running,
        "the running attempt must stay Running after a refused duplicate permit"
    );
    assert!(
        attempt.disposition().is_none(),
        "a refused duplicate permit must install no disposition: {:?}",
        attempt.disposition()
    );
    // The legitimate child is still alive: cancelling it is what
    // ends it, not the refused spawn.
    assert_eq!(attempt.request_cancel(), CancelRequest::Accepted);
    let disp = attempt.finalize(Arc::new(NoopReconciler), None);
    assert!(
        matches!(disp, AttemptDisposition::Cancelled { .. }),
        "the running child must end Cancelled on cancel, got {disp:?}"
    );
    let _ = std::fs::remove_file(&expected_file);
    let _ = std::fs::remove_dir_all(&record_dir);
}

// FR5 P1.1 — a wrong permit against a really running control: the
// spawn refuses with the typed refusal, the running control keeps
// its child, and the foreign control stays Reserved with no
// disposition and no child of its own (the heartbeat file is never
// written). This is the live-process proof of the lib test
// `fr5_wrong_permit_against_running_control_refuses_without_mutation`.
#[test]
fn fr5_wrong_permit_against_running_control_refuses_without_mutation() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let expected_file = temp_file("fr5-wrong-running");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    let record_dir = std::env::temp_dir().join(format!(
        "owned-process-fr5-wrong-running-{}",
        unique("wrong-running")
    ));
    let registry = registry_for_store(&record_dir);
    let id = identity("fr5wrongrunning");
    let a = OwnedAttempt::reserve(id.clone(), fast_deadlines());
    // Two permits for A, issued while A is Reserved (a duplicate
    // issuance shares A's single-use gate); the first launches A,
    // the second is the wrong permit presented to B.
    let permit = synthesis_permit(&registry, &a, &record_dir, &expected);
    let a_permit = registry
        .issue_launch_permit(a.identity(), &expected)
        .expect("issue a duplicate permit for A");
    a.spawn_with(
        spec_for(&id, "never-exit", &[]),
        permit,
        Arc::new(FileExistsReconciler),
        Some(&expected),
    )
    .expect("A's spawn proceeds");
    assert_eq!(
        a.phase(),
        AttemptPhase::Running,
        "A's legitimate child must be running"
    );
    // B: a distinct control with the same identity, carrying A's
    // permit (the wrong permit for B).
    let b = OwnedAttempt::reserve(id.clone(), fast_deadlines());
    assert_ne!(a.instance_id(), b.instance_id(), "two controls must differ");
    b.set_record_dir(record_dir.clone());
    let hb = temp_file("fr5-wrong-running-hb");
    let result = b.spawn_with(
        spec_for(&id, "sleep-heartbeat", &[&hb.to_string_lossy(), "60000"]),
        a_permit,
        Arc::new(FileExistsReconciler),
        Some(&expected),
    );
    assert!(
        matches!(result, Err(SpawnRefusal::WrongInstance)),
        "B spawning with A's permit must refuse with the typed refusal, got {result:?}"
    );
    assert_eq!(
        b.phase(),
        AttemptPhase::Reserved,
        "a refused spawn must leave B Reserved, not terminalize it"
    );
    assert!(
        b.disposition().is_none(),
        "a refused spawn must install no disposition on B: {:?}",
        b.disposition()
    );
    assert!(!b.spawned(), "B must never have spawned");
    assert!(
        !hb.exists(),
        "no child may have run for B: the heartbeat file must not exist"
    );
    // A's child is untouched by the refused spawn.
    assert_eq!(
        a.phase(),
        AttemptPhase::Running,
        "A must still be Running after the refused spawn against it"
    );
    assert_eq!(a.request_cancel(), CancelRequest::Accepted);
    let disp = a.finalize(Arc::new(NoopReconciler), None);
    assert!(
        matches!(disp, AttemptDisposition::Cancelled { .. }),
        "A's running child must end Cancelled on cancel, got {disp:?}"
    );
    let _ = std::fs::remove_file(&expected_file);
    let _ = std::fs::remove_dir_all(&record_dir);
}

// FR8 P1 — recovery certification on real Windows: append a
// record, then load it through the public API. The load runs the
// compound guard on a real Windows directory — the file sync and
// the directory-handle flush (FILE_FLAG_BACKUP_SEMANTICS) — so a
// green run here is the runtime proof that a durable pair
// recovers on Windows. Owed runtime proof: this test only runs
// on real Windows, never in the Linux VM.
#[test]
fn fr8_recovery_certification_loads_durable_pair_on_windows() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let record_dir = std::env::temp_dir().join(format!(
        "owned-process-fr8-recovery-cert-{}",
        unique("recovery-cert")
    ));
    let _ = std::fs::remove_dir_all(&record_dir);
    std::fs::create_dir_all(&record_dir).unwrap();
    let id = identity("fr8recoverycert");
    let record = AttemptRecord::from_disposition(
        &id,
        AttemptPhase::Reconciled,
        &AttemptDisposition::Succeeded {
            exit_code: 0,
            result_frame: String::new(),
            publication_proof: "test:clean".to_string(),
            late_commit: false,
        },
    );
    append_attempt_record(&record_dir, &record).expect("append the record");
    let (records, warnings) = load_attempt_records(&record_dir);
    assert_eq!(
        records.len(),
        1,
        "a durable pair must recover on real Windows: {records:?}"
    );
    assert_eq!(records[0].disposition, "succeeded");
    assert!(
        warnings.is_empty(),
        "a recovered pair warns nothing on real Windows: {warnings:?}"
    );
    let _ = std::fs::remove_dir_all(&record_dir);
}

// FR8 P1 — a frame without its commit never certifies on real
// Windows either: append a record, then truncate the commit line
// off by hand (a crash mid-append), and the frame must not load.
// Owed runtime proof: this test only runs on real Windows.
#[test]
fn fr8_frame_without_commit_never_certifies_on_windows() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let record_dir = std::env::temp_dir().join(format!(
        "owned-process-fr8-frame-only-{}",
        unique("frame-only")
    ));
    let _ = std::fs::remove_dir_all(&record_dir);
    std::fs::create_dir_all(&record_dir).unwrap();
    let id = identity("fr8frameonly");
    let record = AttemptRecord::from_disposition(
        &id,
        AttemptPhase::Reconciled,
        &AttemptDisposition::Succeeded {
            exit_code: 0,
            result_frame: String::new(),
            publication_proof: "test:clean".to_string(),
            late_commit: false,
        },
    );
    let path = append_attempt_record(&record_dir, &record).expect("append the record");
    // Truncate the commit line off: keep only the first line.
    let text = std::fs::read_to_string(&path).expect("read the record file");
    let first_line_end = text.find('\n').expect("the frame line ends with a newline") + 1;
    std::fs::write(&path, &text[..first_line_end]).expect("truncate the commit line off");
    let (records, warnings) = load_attempt_records(&record_dir);
    assert!(
        records.is_empty(),
        "a frame without its commit must never load on real Windows: {records:?}"
    );
    assert!(
        warnings.iter().any(|w| w.contains("no commit")),
        "the frame without its commit must warn: {warnings:?}"
    );
    let _ = std::fs::remove_dir_all(&record_dir);
}

// FR11 P1 — DirectExit with a lingering descendant after the
// dispatch budget reaches zero: the direct child exits at once,
// the grandchild heartbeats on, and finalize runs after the 1s
// attempt deadline has passed. The drain, the reap, and the
// reader join must still get the bounded teardown allowance —
// on the old code all three got 0ns (`capped`), so the reap
// failed with "job did not empty within 0ns" and the attempt
// went durable `Uncertain`. The dispatch deadline still decides
// the timeout: this is a DirectExit (the child exited), not a
// TimedOut, so the attempt succeeds on its RESULT ok frame and
// the descendant is proved dead. Owed runtime proof: this test
// only runs on real Windows, never in the Linux VM.
#[test]
fn fr11_direct_exit_zero_budget_lingering_descendant_succeeds() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let hb = temp_file("fr11-hb");
    let expected_file = temp_file("fr11");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    let mut deadlines = Deadlines::for_tests();
    deadlines.attempt = Duration::from_secs(1);
    let attempt = launch_expected(
        "fr11desc",
        "spawn-detached",
        &[&hb.to_string_lossy()],
        deadlines,
        &expected,
    );
    // Let the direct child exit and the dispatch deadline pass:
    // the child exits at once, the grandchild heartbeats on.
    std::thread::sleep(Duration::from_millis(1500));
    let disp = attempt.finalize(Arc::new(FileExistsReconciler), Some(&expected));
    assert!(
        matches!(disp, AttemptDisposition::Succeeded { exit_code: 0, .. }),
        "FR11: direct exit at zero dispatch budget must still Succeed(0), got {disp:?}"
    );
    assert_eq!(attempt.phase(), AttemptPhase::Reconciled);
    assert_heartbeat_stopped(&hb);
    let _ = std::fs::remove_file(&hb);
    let _ = std::fs::remove_file(&expected_file);
}

// FR11 P1 — DirectExit with a blocked reader after the dispatch
// budget reaches zero: the detached grandchild holds the direct
// child's stdout pipe open, so the reader cannot see EOF until
// the tree is reaped. The reader join must get the teardown
// allowance too — with 0ns it fails the instant after the reap,
// before the reader thread can observe EOF, and the RESULT frame
// is lost to `Uncertain`. Success here proves the frame was read
// out of the joined stream, not merely that the tree died.
// Owed runtime proof: this test only runs on real Windows.
#[test]
fn fr11_direct_exit_zero_budget_blocked_reader_joins() {
    let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let hb = temp_file("fr11-hb-reader");
    let expected_file = temp_file("fr11-reader");
    std::fs::write(&expected_file, b"bytes").unwrap();
    let expected = expected_for(&expected_file);
    let mut deadlines = Deadlines::for_tests();
    deadlines.attempt = Duration::from_secs(1);
    let attempt = launch_expected(
        "fr11reader",
        "spawn-detached",
        &[&hb.to_string_lossy()],
        deadlines,
        &expected,
    );
    std::thread::sleep(Duration::from_millis(1500));
    let disp = attempt.finalize(Arc::new(FileExistsReconciler), Some(&expected));
    assert!(
        matches!(disp, AttemptDisposition::Succeeded { exit_code: 0, .. }),
        "FR11: direct exit at zero dispatch budget must still Succeed(0), got {disp:?}"
    );
    if let AttemptDisposition::Succeeded {
        result_frame,
        publication_proof,
        ..
    } = &disp
    {
        assert!(
            result_frame.contains("\"status\":\"ok\""),
            "FR11: the RESULT frame must survive the zero-budget reader join, got {result_frame:?}"
        );
        assert_eq!(publication_proof, "test:file-exists");
    }
    assert_eq!(attempt.phase(), AttemptPhase::Reconciled);
    assert_heartbeat_stopped(&hb);
    let _ = std::fs::remove_file(&hb);
    let _ = std::fs::remove_file(&expected_file);
}
