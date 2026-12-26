// FORGE Capture — PPTX-to-video Slice 3 narration-synthesis backend.
//
// Brief §Slice 3: per-step audio synthesis in a presenter's cloned voice,
// with preview/regenerate/retry/cancellation. This module is an ADAPTER
// only — it shells out to the existing Slice A OpenVoice V2 sidecar
// (`narration-sidecar/narration_runner.py --synthesize-text`, deployed at
// `C:\forge-bridge\narration\sidecar\narration_runner.py`, same convention
// as the rest of the narration feature). No TTS, voice cloning, or
// consent/enrollment logic lives here or is duplicated here — the sidecar
// re-runs every preflight gate (consent, weights, MeloTTS, BERT
// provenance) `process_job` uses before any model work, and reuses the
// presenter's existing enrollment (or lazily enrolls, same gate
// `--enroll-only` uses) exactly as Slice A does.
//
// Unlike Slice A's job-spool model (an independently-running `--loop`
// process polls a disk spool), this slice's per-step preview/regenerate
// UX needs a direct call per request — the same pattern Slice 2's
// narration-draft backend (`narration_draft.rs`) already uses for its
// llama.cpp calls. Each call is a fresh process (the sidecar reloads
// OpenVoice/MeloTTS/BERT from disk every invocation — there is no
// long-running warm sidecar process in this slice). Cancellation
// terminates the whole owned process tree (a Windows Job Object,
// via `OwnedProcess` from the #874 lifecycle module — fix round 12).
//
// Consent is re-verified by the sidecar itself on every call (fail
// closed); this module never caches a "voice is available" result past a
// single `pptx_video_list_voices` call, and `pptx_video_synthesize_step`
// never bypasses the sidecar's own live check.
//
// --- Fix round 1 (safety review, 4 P1 findings) -----------------------
// 1. Ownership: every attempt gets a unique, process-generated
//    `attempt_id`; synthesis takes are project-local
//    (`PptxVideos/<project_id>/takes/<step_id>/<attempt_id>.wav`), never
//    a single global `<step_id>.wav` that regeneration overwrote in place
//    and that collided across different projects sharing a step id.
//    Publication is atomic through the shared store (the sidecar
//    publishes via `managed_output_store.publish_output(kind="pptx", ...)`
//    only after its own consent re-check; see narration_runner.py's
//    `_publish_synthesis_output`) — a cancelled or failed attempt's own
//    partial file is the only thing ever cleaned up.
// 2. Consent lifecycle: unchanged here (the sidecar owns the
//    re-check-under-lock-then-publish gate); this module only surfaces
//    the sidecar's result and never writes to the takes path itself.
// 3. Child ownership/cancellation/pipes: attempts are reserved in the
//    jobs map BEFORE spawning (atomic check-and-insert, reservation
//    rejected outright rather than silently replacing an in-flight
//    attempt for the same step — "no replacement" by construction).
//    stdout/stderr are drained concurrently on dedicated threads while
//    the process runs, bounded, so pipe-buffer saturation cannot
//    deadlock it. The Tauri command is `async` and the blocking work
//    runs on `tauri::async_runtime::spawn_blocking`, so a concurrent
//    cancel call can actually observe and kill the child while synthesis
//    is still in flight — the previous synchronous command blocked the
//    calling thread, making cancellation during generation impossible in
//    practice. The caller learns the reserved `attempt_id` via a
//    `pptx-synthesis-started` event emitted the instant reservation
//    succeeds (before the child is even spawned), so it can target
//    `pptx_video_cancel_synthesis_step` at exactly this attempt — cancel
//    now requires `attempt_id` so a cancel meant for a finished attempt
//    can never reach a different, newer attempt that reused the same
//    `step_id`.
// 4. Result protocol: only a line of the exact form
//    `RESULT::<attempt_id>::<json>` is ever trusted (never "the last
//    parseable JSON line") — missing, duplicate, or mismatched-attempt
//    sentinels are a hard failure. A nonzero exit can never produce
//    `status: "ok"` regardless of what the line claims. `digest`/
//    `duration`/`audio_path` are validated for shape, and the file's
//    bytes are independently re-hashed and checked for a RIFF/WAVE
//    header before being treated as published — the sidecar's own
//    claims are evidence, not proof.
//
// --- Fix round 12 (process-tree ownership; verdict on the FR11 head
// f4fba40 — "cancelling the narration sidecar kills only the named
// process and reproducibly leaves its model child running as an
// orphan", proved twice on real Windows 11 in the FR11 proof run) ----
// The worker no longer spawns the sidecar with a bare
// `std::process::Command` and no longer kills only the named child.
// It launches through `OwnedProcess::launch` (the #874 Job Object
// pattern, as a shared extraction — NOT the full `OwnedAttempt`
// migration, which was rejected as too large for a fix round):
// CREATE_SUSPENDED, assign to the job, then resume, with a
// pre-resume check that refuses the launch when the exact attempt
// was already cancelled. `SlotState::Running` holds the
// `OwnedProcess`; cancel, timeout, failure cleanup, and shutdown
// all terminate the same owned tree (`terminate_and_reap`, which
// proves the job empty) outside the jobs-map lock, and the worker
// never holds that lock across a kill/wait. If job ownership cannot
// be established, the launch fails closed — there is no silent
// fallback to single-process cancellation. The exact-attempt and
// token/slot linearization guarantees from fix rounds 1 and 7 are
// unchanged.
//
// --- Fix round 13 (blocking uncertain state; verdict on the FR12 head
// 2129cf92 — "unproved tree cleanup is discarded, so retry and terminal
// publication can proceed without reconciliation") ---------------------
// FR12 proved the tree dead in the normal path but discarded the
// ownership record whenever proof FAILED: the launch error arm, the
// install-time cancel, the explicit cancel, the timeout path, the
// direct-exit path, and shutdown all released the key and reported a
// clean failed/cancelled/ok result over an unproved tree. This round
// adds the blocking state the shared lifecycle contract requires:
// `SlotState::UncertainCleanup` retains the exact attempt, its
// `OwnedProcess` owner, and the reason/evidence, and the key stays
// reserved — no retry may start and no terminal result may be
// consumed over that attempt — until
// `pptx_video_reconcile_synthesis_step` proves the tree dead and
// releases the key. A cancel or shutdown that is mid-termination
// leaves a `Cancelling` marker instead of removing the slot, so the
// worker never reports a cancel over a termination still in flight.
// The `LaunchFailure::no_tree_proved` polarity is corrected to the
// shared contract's meaning (true = proved no tree remains, false =
// uncertain). Dropping a Job Object (kill-on-job-close) remains a
// crash backstop only — never proof the tree is already empty.
//
// --- Fix round 14 (blocking finalization + durable uncertainty;
// verdict on the FR13 head 524f435e — two P1 residuals) -------------
// P1 #1: the worker released the key BEFORE proof. On normal exit and
// timeout it removed the `Running` slot, then ran tree/reader proof in
// `finish_synthesis` with the key empty — a concurrent request could
// reserve the same project/step mid-proof, and a failed proof then
// hit `install_uncertain`'s refusal to replace a newer attempt's
// slot, dropping the old evidence/owner. This round transfers
// `Running` ownership under the mutex into a `SlotState::Finalizing`
// marker (never an empty key) that stays in place throughout proof
// and is atomically settled to retained uncertainty on failure or
// removed only after proof. `remove_slot` cannot remove the marker;
// cancel, shutdown, and reconciliation all treat it as worker-owned.
// P1 #2: uncertainty was session-scoped — the jobs map cleared on
// restart, so an unproved launch or shutdown followed by a restart
// could permit retry without any proof of old-tree death. This round
// persists every uncertain install as a framed `AttemptRecord`
// (disposition "uncertain") in a synthesis-owned canonical record
// store via the shared #874 record-store layer
// (`append_attempt_record` / `load_attempt_records`), restores
// blocked keys at startup (fail closed: a malformed store poisons
// all reservations until an operator clears it), and releases a
// blocking record only on proof (a "released_proved" record) or
// typed operator recovery (an "operator_released" record carrying
// the operator's confirmation and reason). Kill-on-close remains a
// crash backstop only — never proof, especially for an unassigned
// suspended child.
//
// --- Fix round 15 (durable prelaunch ownership + live-owner fence;
// verdict on the FR14 head a7711220 — two P1 residuals) -------------
// P1 #1: durable ownership started too late — `try_reserve` inserted
// only an in-memory `Reserved` slot and the first persistence happened
// on uncertainty, so a crash after process creation but before that
// append left a clean store and permitted retry over an unproved
// tree (including the suspended/unassigned launch interval); and a
// failed uncertainty append fell back to session-only blocking. This
// round uses the #874 durable prelaunch protocol: `try_reserve`
// commits an `AttemptRecord::prelaunch` ("reserved") record — bound
// to project/step/attempt/token — before any process creation, and
// refuses the launch when that commit fails. Every non-certified-
// terminal latest record ("reserved", "cleanup_pending", "uncertain")
// blocks on startup, and every proved terminal path persists its
// proof-bound terminal disposition ("succeeded" / "failed" /
// "cancelled") BEFORE releasing the reservation — the prelaunch
// record retains the block when any later append fails, so a failed
// append never silently downgrades to session-only protection.
// P1 #2: operator recovery could release a record while a live proof
// owner remained active — shutdown converted a live Finalizing /
// Cancelling marker to ownerless uncertainty, and reconcile took an
// owner out of an uncertain slot while the slot stayed ownerless, yet
// the operator release path accepted both. This round fences live
// proof ownership in the record itself (`proof_owner_live` on the
// evidence, set when a worker or reconciler holds the owner outside
// the slot) and serializes operator release with a claim
// (`release_claimed`): the release is refused while a live owner or
// an in-flight release exists, the claim is taken atomically with
// the liveness check, and it is cleared again when the durable
// append fails or finds nothing to release. `settle_finalizing_proved`
// now commits the terminal record before removing the in-memory
// record (same durable-first protocol), and reconcile never removes
// another attempt's slot. Kill-on-close remains a crash backstop
// only — never proof, especially for an unassigned suspended child.
//
// --- Fix round 16 (cross-process lifecycle transaction; verdict on
// the FR15 head 99d13b35 — one P1 residual) ------------------------
// P1: reservation and proof-owner exclusion were process-local, not
// a single shared lifecycle transaction. The jobs mutex and the
// `SynthesisDurableStore` mutex are ordinary process-local `Mutex`
// values, and the durable read/check/append was not one
// interprocess transaction: `persist_prelaunch_record` loaded the
// directory and computed the generation before calling
// `append_attempt_record`, which acquires the shared OS record-store
// lock only inside the append call; the preceding load and the
// per-key admission check ran outside that lock. Two running Capture
// processes could each restore an empty store, each reserve the same
// (project, step) under different attempt ids, and both launch —
// the later startup restore would poison the key, but only after
// the duplicate trees had already run concurrently. The operator
// fence had the same boundary: `proof_owner_live` / `release_claimed`
// are in-memory fields, so a second process could restore the
// durable uncertain record as ownerless and release it while the
// first process still held the live proof owner outside its slot.
// This round runs every durable decision as ONE transaction under
// the #874 lifecycle authority's shared record-store guard
// (`acquire_record_store_guard`, held across load → validate →
// append — the same fence the registry's own restore/release/
// takeover paths use): the prelaunch reservation admits against the
// records re-read under the guard; a live proof owner is claimed
// DURABLY ("proof_claimed" record, appended before the owner leaves
// the slot) so a second process sees it and refuses operator release
// and reservation; terminal commits and operator releases re-read
// under the guard and refuse when another party already decided,
// so exactly one ordered terminal decision lands per attempt. A
// claim names its claimant process id in its reason, and is only
// live while that process is alive — a stale claim (crashed
// claimant, or one that exited normally after the shutdown sweep
// converted its marker) is releasable by the operator, or a normal
// shutdown would brick the key forever. Fix round 17: the
// prelaunch ("reserved") and "cleanup_pending" records likewise
// name their writing process, and an operator release of either
// refuses while that process is alive (or its liveness cannot be
// established) — so a failed durable proof claim can never leave
// the attempt releasable over a live owner in another process.
// Liveness is tri-state (`ProcessLiveness`): only a positively
// observed non-STILL_ACTIVE exit state, or an open failure that
// positively means "no such process", is Dead; any inconclusive
// query is Unknown and refuses release. A file lock held only
// around the append is no longer anywhere in this module's paths —
// every persist/release helper acquires the guard first and calls
// the `_locked` variants while holding it.
// The in-memory `proof_owner_live` / `release_claimed` fences stay
// as the same-process optimization; the durable record is the
// cross-process authority. Kill-on-close remains a crash backstop
// only — never proof, especially for an unassigned suspended child.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::Emitter;

use forge_capture_app::owned_process::{
    acquire_record_store_guard, append_attempt_record, append_attempt_record_locked,
    current_process_claim_tag, is_unresolved_disposition, load_attempt_records,
    load_attempt_records_locked, process_identity_liveness, process_liveness, truncate_reason,
    AttemptDisposition, AttemptIdentity, AttemptPhase, AttemptRecord, Deadlines, LaunchFailure,
    LaunchSpec, OwnedProcess, ProcessLiveness,
};
// Fix round 19: the test-only contention probe and the guard
// constructor for a probed file (both `#[cfg(any(test, feature = "test-support"))] pub` in the
// library crate, the same pattern as the fault setters). Used only
// inside `#[cfg(test)]` blocks below; never compiled into the
// shipped binary.
// FR21: the library crate's test-only surface is feature-gated (see
// `Cargo.toml`): a bare `#[cfg(test)]` in the library is invisible to
// this binary crate's test build, so run the app crate's tests with
// `cargo test --features forge-capture-app/test-support`.
#[cfg(all(test, not(feature = "test-support")))]
compile_error!("the app crate's tests need `--features forge-capture-app/test-support` (FR21: the lib's test-only surface is feature-gated, not cfg(test)-gated)");
#[cfg(test)]
use forge_capture_app::owned_process::{
    acquire_record_store_guard_with_file, probe_store_lock, StoreLockProbe,
};
use forge_capture_core::narration::{ConsentReceipt, VoiceEnrollment};

/// Deployed sidecar entry point — same convention as the rest of the
/// narration feature (`docs/narration.md`: "Copy the sidecar into place
/// first"). Not configurable at runtime: a different install location is
/// a different deployment, not a setting.
const SIDECAR_SCRIPT: &str = r"C:\forge-bridge\narration\sidecar\narration_runner.py";
/// Chatterbox adoption (Dec 21, 2026): repointed from the retired
/// OpenVoice V2 venv (`...\narration\venv\`, left in place but unused) to
/// the new venv built by `tools/narration/setup-chatterbox-venv.ps1`.
const VENV_PYTHON: &str = r"C:\forge-bridge\narration\venv-chatterbox\Scripts\python.exe";

/// Cold-load (Chatterbox weights from disk) plus generation for a short
/// paragraph has been observed to take 20-30s on this machine (RTX 5080)
/// per call, since every invocation is a fresh process. Bounded well
/// above that so a slow-but-real synthesis is never mistaken for a hang;
/// a genuinely stuck process still gets killed rather than blocking the
/// UI forever.
const SYNTHESIS_TIMEOUT: Duration = Duration::from_secs(180);

/// How long the worker waits for a `Cancelling` marker to settle
/// before concluding the cancelling caller is gone (fix round 13):
/// the terminate budget the canceller itself uses, plus scheduling
/// slack. Past this bound the worker keeps the key blocked by
/// transitioning the marker to `UncertainCleanup` (ownerless — the
/// caller still holds the tree) instead of waiting forever.
const CANCELLING_SETTLE_BOUND: Duration = Duration::from_secs(35);

/// Monotonic per-process counter used (together with wall-clock
/// nanoseconds) to generate unique attempt ids without pulling in a new
/// crate — unique within this process's lifetime, and the timestamp
/// component keeps it unique across restarts too.
static ATTEMPT_COUNTER: AtomicU64 = AtomicU64::new(0);

fn new_attempt_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = ATTEMPT_COUNTER.fetch_add(1, Ordering::SeqCst);
    format!("att-{nanos:x}-{seq:x}")
}

/// Evidence retained when an attempt's tree cleanup could not be
/// proved (fix round 13). The slot keeps the key blocked until
/// reconciliation proves the tree dead — the owner (whose Job Object
/// close is only a crash backstop), the reason, and the identity a
/// later reconciliation needs are all retained, never discarded.
struct UncertainEvidence {
    /// The owned process tree, when this module still holds it.
    /// `None` only while a reconciliation is in flight (the
    /// reconciler holds the owner outside the slot) or when no
    /// owner ever existed (a launch failure that could not prove
    /// the tree empty — there is no job handle to retain).
    owner: Option<OwnedProcess>,
    /// What could not be proved (launch cleanup / termination /
    /// reader drain / tree-zero / shutdown), with the underlying
    /// error text. Never a path, hash, or narration text.
    reason: String,
    /// Presenter id, retained so a later reconciliation can check
    /// a late publication against the registry.
    presenter_id: String,
    /// Request token of the exact dispatch, binding any later
    /// reconciliation to this attempt.
    request_token: String,
    /// Fix round 15: true while a live proof owner holds this
    /// attempt's tree OUTSIDE the slot — the worker finalizing
    /// after shutdown (or a timed-out waiter) converted its
    /// marker to this ownerless record, or a reconciler took the
    /// owner out to re-prove it. While true, operator release is
    /// refused: the record looks ownerless but a live worker or
    /// reconciler is still operating on the tree, and releasing
    /// the key under it could let a retry reserve while the prior
    /// owner is still working. In-memory only — a restart clears
    /// it, because no live owner survives a process exit (the
    /// restored record is then genuinely ownerless and releasable).
    /// The flag is set atomically with the take-out / conversion
    /// under the jobs lock, and it goes away with the slot (or
    /// with the owner, when the owner is put back) — no path ever
    /// needs to clear it on a live record.
    proof_owner_live: bool,
    /// Fix round 15: true while an operator release has claimed
    /// this record and is mid-append of its "operator_released"
    /// record. The claim is taken atomically with the liveness
    /// check under the jobs lock, so a reconciler cannot take the
    /// owner out between the check and the durable append; it is
    /// cleared again when the append fails or finds nothing to
    /// release. While true, a second operator release and any
    /// reconciliation are refused.
    release_claimed: bool,
}

/// State of one in-flight (or just-finished-but-not-yet-removed) synthesis
/// attempt, keyed by `(project_id, step_id)` in `SynthesisJobs` — see the
/// module doc for the ownership rules this enforces.
enum SlotState {
    /// Reserved before the child process is spawned. A cancel that
    /// arrives while still `Reserved` has nothing to kill yet; it is
    /// recorded as `CancelRequested` and honored the instant the child
    /// exists.
    Reserved,
    /// The sidecar is running as an `OwnedProcess`: the Windows Job
    /// Object for the whole sidecar tree travels with this value.
    /// Cancellation, timeout, failure cleanup, and shutdown all
    /// terminate this same owned tree (never just the named child)
    /// and prove it dead before a result is published.
    Running(OwnedProcess),
    /// The worker took the owned process out of `Running` and is
    /// proving the tree dead / draining readers in
    /// `finish_synthesis` (fix round 14). BLOCKING: the key stays
    /// reserved — no retry may start, and no cancel, shutdown, or
    /// reconciliation may take the owner — until the worker settles
    /// it: removal only after proof, or an atomic transition to
    /// `UncertainCleanup` (owner retained) on failure. The marker
    /// holds no owner itself; the worker holds the `OwnedProcess`
    /// outside the slot while finalizing.
    Finalizing,
    /// A cancel arrived after the child started. The worker polls
    /// this state and stops; the cancel call itself owns the
    /// termination of the tree it took out of the slot.
    CancelRequested,
    /// A cancel or shutdown is mid-termination: the owner was taken
    /// out of the slot by the cancelling caller, which is
    /// terminating the tree outside the lock. The worker polls this
    /// state and waits; the caller removes the marker when the tree
    /// is proved dead, or replaces it with `UncertainCleanup` when
    /// it is not. The marker keeps the key reserved so no retry can
    /// start while termination is in flight.
    Cancelling,
    /// Tree cleanup could not be proved. BLOCKING: the key stays
    /// reserved, no retry may start, and no terminal result may be
    /// consumed over this attempt, until reconciliation proves the
    /// tree dead (see `pptx_video_reconcile_synthesis_step`) or an
    /// operator-authorized successor releases it.
    UncertainCleanup(UncertainEvidence),
}

struct Slot {
    attempt_id: String,
    /// Presenter id of the exact dispatch — retained so any later
    /// uncertain-cleanup record can be reconciled against the
    /// registry (fix round 13).
    presenter_id: String,
    /// Request token of the exact dispatch — retained for the same
    /// reason, binding reconciliation to this attempt.
    request_token: String,
    state: SlotState,
}

/// What one poll-loop observation found. Owned data only — no borrow
/// of the jobs map is retained past the observation, so the caller can
/// act on it (including taking the slot out) inside the same lock
/// acquisition that made it (fix round 3, P1.3 residual: observe +
/// remove in one acquisition, no gap for a concurrent cancel to act
/// on a slot whose child has already exited).
enum Observed {
    /// The direct child exited with this code.
    Exited(i32),
    /// Still running (direct child alive).
    Running,
    /// A cancel was requested for this exact attempt.
    Cancelled,
    /// A cancel or shutdown is mid-termination for this exact
    /// attempt (the `Cancelling` marker). The worker waits for
    /// the marker to settle — never reports over it.
    Cancelling,
    /// The worker itself owns finalization for this exact attempt
    /// (the `Finalizing` marker, fix round 14). Unreachable in the
    /// worker's own poll loop — the worker installs the marker and
    /// leaves the loop — but handled like `Cancelling` so no path
    /// ever reports over a finalization still in flight.
    Finalizing,
    /// The attempt is in the blocking uncertain state: tree
    /// cleanup could not be proved. The worker must not emit a
    /// terminal result over it.
    Uncertain,
    /// The slot is gone (removed or superseded under us).
    Gone,
    /// Still `Reserved` — unreachable once installed, kept explicit.
    Reserved,
}

/// Install decision at spawn time (which way the install block goes).
enum Install {
    /// The slot is still ours and not cancelled — install the owned
    /// process as `Running`.
    Proceed,
    /// A cancel raced in while `Reserved` — terminate the
    /// just-launched tree and report cancelled.
    CancelRequested,
    /// Our own reservation is gone — terminate and fail safe.
    Gone,
}

/// The jobs-map key: `(project_id, step_id)`. Fix round 3 (P1.3
/// residual): the map was previously keyed by `step_id` alone, so two
/// DIFFERENT projects that both happened to use a step id like
/// `slide-2` would collide — a synthesis in project B would be rejected
/// as "already running" by an unrelated in-flight attempt in project A.
/// Keying on the pair makes each project's steps independent, matching
/// the same project-scoping fix round 1 already applied to the on-disk
/// takes path.
type JobKey = (String, String);

/// Per-process registry of in-flight synthesis attempts, keyed by
/// `(project_id, step_id)`. At most one attempt per key may exist at a
/// time — a second concurrent request for the same (project, step) is
/// REJECTED outright (fix round 1, P1 child ownership: "no replacement")
/// rather than silently superseding the first and losing track of its
/// child process. `Arc`-wrapped so the blocking synthesis task (run on
/// `tauri::async_runtime::spawn_blocking`) can share it with the async
/// command handler that services concurrent cancel requests.
#[derive(Clone)]
pub struct SynthesisJobs(
    pub Arc<Mutex<HashMap<JobKey, Slot>>>,
    pub Arc<Mutex<SynthesisDurableStore>>,
);

impl Default for SynthesisJobs {
    fn default() -> Self {
        let jobs = Arc::new(Mutex::new(HashMap::new()));
        let store = Arc::new(Mutex::new(SynthesisDurableStore::default()));
        // Startup restore (fix round 14): fail-closed loading of
        // the durable uncertainty store, so a restart re-blocks
        // every key whose old tree was never proved dead. Warnings
        // poison the store; they are logged here and surface on
        // reservation as a store-unavailable refusal.
        let (restored, warnings) = restore_durable_uncertainty(&jobs, &store);
        for warning in warnings {
            eprintln!("pptx narration: durable restore warning: {warning}");
        }
        if restored > 0 {
            eprintln!("pptx narration: durable restore re-blocked {restored} key(s)");
        }
        Self(jobs, store)
    }
}

impl SynthesisJobs {
    /// Test-only: jobs bound to an explicit durable store
    /// directory, so tests never touch the real `%LOCALAPPDATA%`
    /// store. No restore runs here — the first reservation (or
    /// reconcile / operator release) restores lazily.
    #[cfg(test)]
    pub fn with_store_dir(dir: PathBuf) -> Self {
        Self(
            Arc::new(Mutex::new(HashMap::new())),
            Arc::new(Mutex::new(SynthesisDurableStore::for_dir(dir))),
        )
    }
}

/// Canonical directory of the synthesis attempt-record store (fix
/// round 14): `%LOCALAPPDATA%\FORGE Capture\narration\synthesis-attempt-records`,
/// a sibling of the managed-outputs registry
/// (`narration_managed_outputs_path`). Synthesis-owned — the #874
/// registry's store (if one is ever bound in production) is a
/// different directory with a different lifecycle, so the two
/// writers can never interfere.
fn synthesis_attempt_records_dir() -> Result<PathBuf, String> {
    let base = std::env::var("LOCALAPPDATA").map_err(|_| "LOCALAPPDATA is not set".to_string())?;
    Ok(PathBuf::from(base)
        .join("FORGE Capture")
        .join("narration")
        .join("synthesis-attempt-records"))
}

/// Durable uncertainty for synthesis attempts (fix round 14, FR13
/// P1 #2). The in-memory `UncertainCleanup` slot does not survive a
/// restart, so every uncertain install also appends a framed
/// `AttemptRecord` (disposition "uncertain") to the synthesis
/// record store via the shared #874 record-store layer
/// (`append_attempt_record` / `load_attempt_records` — framed,
/// digest-certified, commit-paired records under the shared
/// record-store lock, one `<attempt_id>.jsonl` file per attempt).
/// Startup restore re-blocks every key whose latest record is
/// uncertain; a malformed/unreadable store poisons all reservations
/// until an operator clears it. A blocking record is released only
/// by a proved reconciliation (a "released_proved" record) or by
/// typed operator recovery (an "operator_released" record carrying
/// the operator's confirmation and reason). The two release
/// dispositions are synthesis-local: they carry no serialized
/// `ReconciliationEvidence` (the #874 `verified` constructor is
/// test-only by design — production code must not manufacture
/// evidence), so they are never consumed by the #874 registry, only
/// by this module's own restore. Records are append-only; the
/// latest record per attempt is the highest generation, stamped one
/// above the previous maximum on every append, so a stale
/// lower-generation record can never supersede a newer decision.
struct SynthesisDurableStore {
    dir: Option<PathBuf>,
    /// True once startup (or lazy) restore has run, including the
    /// fresh-store case. Reservations before restore would let a
    /// retry run under a key a crashed attempt still blocks.
    restore_done: bool,
    /// Set when restore found loader warnings (malformed /
    /// unreadable store): every reservation fails closed until an
    /// operator repairs the store and clears it with
    /// `pptx_video_clear_synthesis_store_block`. Mirrors the #874
    /// registry's `records_unavailable` poison.
    unavailable: Option<String>,
    /// Keys with more than one unresolved uncertain attempt: fail
    /// closed per-key until an operator releases attempts and
    /// clears the poison. Re-running restore never clears a
    /// poison; only the explicit clear does.
    poisoned_keys: HashMap<JobKey, String>,
    /// Attempts whose latest durable record is unresolved, kept in
    /// sync with the store on every append so reservation can
    /// check it without re-reading the directory. Maps attempt id
    /// to its latest unresolved disposition ("uncertain",
    /// "reserved", or "cleanup_pending" — fix round 15), so the
    /// reservation refusal can name the interruption instead of
    /// always claiming an unproved cleanup. A live attempt's
    /// prelaunch record is NOT entered here — its in-memory slot
    /// governs it, and entering it would misreport a running
    /// attempt as blocked pending reconciliation; restore enters
    /// it when the process restarts and no live slot exists.
    durable_blocked: HashMap<JobKey, HashMap<String, String>>,
    /// Last durable-append failure, if any. Loud and visible; the
    /// in-memory block still holds for the session.
    last_write_error: Option<String>,
}

impl Default for SynthesisDurableStore {
    fn default() -> Self {
        Self {
            dir: synthesis_attempt_records_dir().ok(),
            restore_done: false,
            unavailable: None,
            poisoned_keys: HashMap::new(),
            durable_blocked: HashMap::new(),
            last_write_error: None,
        }
    }
}

impl SynthesisDurableStore {
    /// A store bound to an explicit directory. The directory is
    /// created on first append; a missing directory at restore
    /// time is the fresh-store case.
    fn for_dir(dir: PathBuf) -> Self {
        Self {
            dir: Some(dir),
            ..Self::default()
        }
    }
}

/// The latest durable record for one exact identity (project, step,
/// attempt, request token): the highest generation wins, with the
/// last line in file order breaking a same-generation tie. The
/// shared loader already warns (and restore already poisons) on a
/// conflicting terminal tie, so a clean load never reaches here
/// ambiguous.
fn latest_durable_record<'a>(
    records: &'a [AttemptRecord],
    identity: &AttemptIdentity,
) -> Option<&'a AttemptRecord> {
    records
        .iter()
        .filter(|r| {
            r.project_id == identity.project_id
                && r.step_id == identity.step_id
                && r.attempt_id == identity.attempt_id
                && r.request_token == identity.request_token
        })
        .max_by_key(|r| r.generation)
}

/// Next authority generation for one attempt: one above the current
/// maximum in the store (0 when the attempt has no records yet).
fn next_record_generation(records: &[AttemptRecord], identity: &AttemptIdentity) -> u64 {
    records
        .iter()
        .filter(|r| {
            r.project_id == identity.project_id
                && r.step_id == identity.step_id
                && r.attempt_id == identity.attempt_id
                && r.request_token == identity.request_token
        })
        .map(|r| r.generation)
        .max()
        .map(|g| g + 1)
        .unwrap_or(0)
}

/// A synthesis-local release record: disposition "released_proved"
/// (this module proved the tree dead) or "operator_released"
/// (typed operator recovery). Built as a literal — the shared
/// `AttemptRecord::reconciled` constructor requires typed verified
/// evidence, which production code cannot manufacture by design —
/// so the release carries the operator/proof reference as its
/// reason instead, and only this module's restore consumes it.
fn release_record(
    identity: &AttemptIdentity,
    disposition: &str,
    reason: &str,
    generation: u64,
) -> AttemptRecord {
    let recorded_unix_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    AttemptRecord {
        project_id: identity.project_id.clone(),
        step_id: identity.step_id.clone(),
        attempt_id: identity.attempt_id.clone(),
        request_token: identity.request_token.clone(),
        phase: "Released".to_string(),
        disposition: disposition.to_string(),
        reason: reason.to_string(),
        publication_proof: None,
        late_commit: false,
        recorded_unix_secs,
        generation,
        reconciliation_evidence: None,
    }
}

/// Append a durable "uncertain" record for this exact attempt (fix
/// round 14). Called FIRST whenever an uncertain record is
/// installed in memory — the durable record survives even when the
/// in-memory install is refused (a newer attempt owns the key) or
/// the process restarts.
///
/// Fix round 16: the load → validate → append runs as ONE
/// transaction under the shared record-store guard, so a terminal
/// decision by another process cannot land between the check and
/// the append. Returns `Ok(true)` when the record was appended,
/// `Ok(false)` when the attempt was already terminally decided (no
/// append — the caller must not install uncertainty over a terminal
/// decision), and `Err` on a dirty store or a failed append. On
/// failure the caller logs loudly and keeps the in-memory block;
/// the failure is recorded in `last_write_error`.
fn persist_uncertain_record(
    store: &Arc<Mutex<SynthesisDurableStore>>,
    identity: &AttemptIdentity,
    reason: &str,
) -> Result<bool, String> {
    let mut guard = store.lock().unwrap();
    let Some(dir) = guard.dir.clone() else {
        let e =
            "synthesis attempt record store is not bound (LOCALAPPDATA is not set)".to_string();
        guard.last_write_error = Some(e.clone());
        return Err(e);
    };
    // Fix round 16: hold the shared record-store guard across the
    // whole load → validate → append, so no other process can
    // decide this attempt between the read and the write. The
    // `_locked` variants below must be used while it is held — the
    // public load/append entry points re-acquire the guard and
    // would deadlock (the lock is not re-entrant).
    let _store_guard = acquire_record_store_guard(&dir)?;
    let (records, warnings) = load_attempt_records_locked(&dir);
    if !warnings.is_empty() {
        let e = format!(
            "synthesis attempt record store {} is not clean ({} warning(s); first: {})",
            dir.display(),
            warnings.len(),
            warnings[0]
        );
        guard.unavailable = Some(e.clone());
        guard.last_write_error = Some(e.clone());
        return Err(e);
    }
    if let Some(latest) = latest_durable_record(&records, identity) {
        if !is_unresolved_durable_disposition(&latest.disposition) {
            // Already terminally decided by another party (an
            // operator release, a reconcile, or another terminal
            // commit) — do not append uncertainty over it.
            return Ok(false);
        }
    }
    let generation = next_record_generation(&records, identity);
    let record = AttemptRecord::from_disposition(
        identity,
        AttemptPhase::UncertainCleanup,
        &AttemptDisposition::Uncertain {
            reason: reason.to_string(),
            proof_reference: format!("synthesis-uncertain:{}", identity.attempt_id),
        },
    )
    .with_generation(generation);
    if let Err(e) = append_attempt_record_locked(&dir, &record) {
        guard.last_write_error = Some(e.clone());
        return Err(e);
    }
    guard
        .durable_blocked
        .entry(identity.key())
        .or_default()
        .insert(identity.attempt_id.clone(), "uncertain".to_string());
    Ok(true)
}

/// Append the durable live-proof-owner claim for this exact attempt
/// (fix round 16): the "proof_claimed" record a finalizer or
/// reconciler commits the moment it takes the tree owner outside
/// the slot — BEFORE the owner leaves the slot — so a second
/// Capture process restoring the store sees the claim and refuses
/// operator release (and reservation) while the first process still
/// holds the live proof owner. Runs as ONE transaction under the
/// shared record-store guard (load → validate → append). Returns
/// `Ok(true)` when the claim was appended — or already stands (a
/// previous take-out claimed and the claim is still the latest
/// record, so the durable state already says a live owner holds
/// this attempt), `Ok(false)` when the attempt was already
/// terminally decided (no claim — the caller must not take the
/// owner out), and `Err` on a dirty store or a failed append.
fn persist_proof_claim_record(
    store: &Arc<Mutex<SynthesisDurableStore>>,
    identity: &AttemptIdentity,
    reason: &str,
) -> Result<bool, String> {
    let mut guard = store.lock().unwrap();
    let Some(dir) = guard.dir.clone() else {
        let e =
            "synthesis attempt record store is not bound (LOCALAPPDATA is not set)".to_string();
        guard.last_write_error = Some(e.clone());
        return Err(e);
    };
    let _store_guard = acquire_record_store_guard(&dir)?;
    let (records, warnings) = load_attempt_records_locked(&dir);
    if !warnings.is_empty() {
        let e = format!(
            "synthesis attempt record store {} is not clean ({} warning(s); first: {})",
            dir.display(),
            warnings.len(),
            warnings[0]
        );
        guard.unavailable = Some(e.clone());
        guard.last_write_error = Some(e.clone());
        return Err(e);
    }
    if let Some(latest) = latest_durable_record(&records, identity) {
        if latest.disposition == "proof_claimed" {
            // The claim already stands — the durable state already
            // says a live owner holds this attempt.
            return Ok(true);
        }
        if !is_unresolved_durable_disposition(&latest.disposition) {
            // Already terminally decided — do not claim an owner
            // for a decided attempt.
            return Ok(false);
        }
    }
    let generation = next_record_generation(&records, identity);
    // Fix round 16: the claim names its claimant process — the
    // "(pid N, start S)" suffix (PID-reuse-hardened since PR #872;
    // see `current_process_claim_tag`) is the staleness
    // discriminator. A claim is only live while its claimant is
    // alive: a crashed claimant, or one that exited normally after
    // the shutdown sweep converted its marker, leaves a stale claim
    // the operator may release (see `claim_pid_and_start` and the
    // release path) — and a PID the OS has since recycled for an
    // unrelated live process can never be mistaken for the
    // claimant still being alive.
    let record = AttemptRecord::proof_claimed(
        identity,
        &format!("{reason} {}", current_process_claim_tag()),
    )
    .with_generation(generation);
    if let Err(e) = append_attempt_record_locked(&dir, &record) {
        guard.last_write_error = Some(e.clone());
        return Err(e);
    }
    guard
        .durable_blocked
        .entry(identity.key())
        .or_default()
        .insert(identity.attempt_id.clone(), "proof_claimed".to_string());
    Ok(true)
}

/// The bare claimant process id embedded in a "proof_claimed" or
/// pre-claim record's reason, in the legacy "(pid N)" shape only
/// (fix round 16/17, pre-PR-#872): `persist_proof_claim_record`,
/// `AttemptRecord::prelaunch`, and `AttemptRecord::cleanup_pending`
/// all used to append exactly this. Still used directly as the
/// fallback parse for a record written before PR #872's PID-reuse
/// hardening added a start-time marker — see `claim_pid_and_start`,
/// which every release path actually calls. Returns `None` when the
/// reason carries no PID at all (a hand-built record) — the release
/// path fails closed on that (refuses), never open.
fn proof_claim_pid(reason: &str) -> Option<u32> {
    let start = reason.rfind("(pid ")? + "(pid ".len();
    let rest = &reason[start..];
    let end = rest.find(')')?;
    rest[..end].parse().ok()
}

/// The claimant/reserver identity embedded in a "proof_claimed" or
/// pre-claim ("reserved"/"cleanup_pending") record's reason
/// (PID-reuse hardening, PR #872). A record written since this
/// hardening carries `"(pid N, start S)"` (see
/// `current_process_claim_tag`) and parses to `(N, Some(S))`; a
/// record written before it (or hand-built) carries only `"(pid
/// N)"` and parses to `(N, None)` — the caller falls back to the
/// bare PID-only liveness check for that shape, exactly the
/// pre-hardening behavior. Returns `None` only when no PID at all
/// is parseable, same as `proof_claim_pid`.
fn claim_pid_and_start(reason: &str) -> Option<(u32, Option<u64>)> {
    if let Some(after) = reason.rfind("(pid ").map(|i| &reason[i + "(pid ".len()..]) {
        if let Some(end) = after.find(')') {
            let inner = &after[..end];
            if let Some(comma) = inner.find(',') {
                let pid: u32 = inner[..comma].trim().parse().ok()?;
                let start: u64 = inner[comma + 1..]
                    .trim()
                    .strip_prefix("start ")?
                    .trim()
                    .parse()
                    .ok()?;
                return Some((pid, Some(start)));
            }
        }
    }
    proof_claim_pid(reason).map(|pid| (pid, None))
}

/// The claimant/reserver's liveness for a "proof_claimed" or
/// pre-claim record's reason (PID-reuse hardening, PR #872): a
/// record carrying a start-time identity (`claim_pid_and_start`
/// returns `(pid, Some(start))`) is checked with
/// `process_identity_liveness`, so a PID the OS has since recycled
/// for an unrelated live process can never be mistaken for the
/// original claimant/reserver still being alive. A record written
/// before this hardening (`(pid, None)`) falls back to the bare
/// `process_liveness` check, exactly as before. Returns `None` only
/// when no PID at all is parseable — the caller fails closed on
/// that, as before.
fn claimant_liveness(reason: &str) -> Option<(u32, ProcessLiveness)> {
    let (pid, start) = claim_pid_and_start(reason)?;
    let liveness = match start {
        Some(start) => process_identity_liveness(pid, start),
        None => process_liveness(pid),
    };
    Some((pid, liveness))
}

/// True for a durable disposition that leaves its key unresolved
/// (fix round 15; "proof_claimed" added in fix round 16 — see the
/// shared `is_unresolved_disposition` in owned_process.rs, which
/// this delegates to so the two can never drift apart again).
/// Every other disposition ("succeeded", "failed", "cancelled",
/// "reconciled", "released_proved", "operator_released") is a
/// certified-terminal decision that resolves the key. Note:
/// "proof_claimed" is unresolved and is releasable by an operator
/// ONLY when its claimant process is dead (a stale claim — see
/// `proof_claim_pid`); while the claimant is alive, only a terminal
/// disposition supersedes it (see `release_durable_record`).
fn is_unresolved_durable_disposition(disposition: &str) -> bool {
    is_unresolved_disposition(disposition)
}

/// The blocking reason for a record restored at startup (fix round
/// 15): an "uncertain" record carries its own reason, but a
/// "reserved" prelaunch record and a "cleanup_pending" record carry
/// only their reserver's PID (fix round 17) — the interruption
/// itself is the reason, so name the disposition instead of
/// restoring the raw reason string.
fn restored_block_reason(record: &AttemptRecord) -> String {
    match record.disposition.as_str() {
        "reserved" => format!(
            "interrupted after reservation with no terminal record (attempt {}); \
             the process tree state is unproved — see the app log",
            record.attempt_id
        ),
        "cleanup_pending" => format!(
            "interrupted during terminal cleanup with no terminal record (attempt {}); \
             the process tree state is unproved — see the app log",
            record.attempt_id
        ),
        // Fix round 16: a live proof owner in another process
        // holds this attempt — the interruption is the owner, not
        // a missing record. (When the owning process has exited,
        // the claim is stale and operator recovery can release
        // it; a restart alone does not clear a live claim.)
        "proof_claimed" => format!(
            "a live proof owner in another process holds this attempt (attempt {}); \
             the process tree state is unproved — wait for the owner to settle; if the \
             owning process has exited, operator recovery can release it",
            record.attempt_id
        ),
        _ => record.reason.clone(),
    }
}

/// The outcome of the durable prelaunch commit (fix round 16):
/// `Committed` when the prelaunch record landed and the
/// reservation stands; `Blocked` when another attempt already
/// blocks the key durably (its latest record is unresolved) — the
/// reason names the blocking attempt, the reservation is refused,
/// and the key stays blocked (never "free for retry").
enum PrelaunchCommit {
    Committed,
    Blocked(String),
}

/// Append the durable prelaunch ownership record for this exact
/// attempt (fix round 15 — the #874 durable prelaunch protocol,
/// `AttemptRecord::prelaunch`: phase "Reserved", disposition
/// "reserved"). Written by `try_reserve` after the in-memory slot
/// is inserted and BEFORE any process creation, so a crash at any
/// later point — during the suspended/unassigned launch interval,
/// while Running, while Finalizing — still leaves attempt evidence
/// a restart can block on.
///
/// Fix round 16: the load → admit → append runs as ONE transaction
/// under the shared record-store guard. The admission check reads
/// the records re-loaded under the guard — any attempt for this key
/// whose latest record is unresolved ("reserved",
/// "cleanup_pending", "uncertain", "proof_claimed") refuses the
/// reservation — so two Capture processes can no longer both
/// reserve the same key: the second one's transaction re-reads the
/// first one's prelaunch record and refuses, and its in-memory slot
/// is removed again by the caller. The process-local
/// `durable_blocked` map stays a fast path only; the durable
/// records re-read under the guard are the authority. On failure
/// the caller refuses the reservation outright (no launch may
/// proceed); the failure is recorded in `last_write_error`. The
/// attempt is deliberately NOT entered in `durable_blocked` here —
/// the live in-memory slot governs it, and entering it would
/// misreport a running attempt as blocked pending reconciliation;
/// restore enters it if the process restarts with no live slot.
/// The fix-round-18 deterministic reservation rendezvous
/// (test-only): when a helper was spawned for the rendezvous race,
/// the env names the marker/go files. Returns
/// `(acquiring, seam, go, contended)`: `acquiring` is written just
/// before this process probes for the shared record-store guard —
/// diagnostic only, it is NEVER proof of contention (fix round
/// 18's mistake was accepting it as such); `seam` is written when
/// it reaches the seam inside the guarded transaction; `go` is the
/// file the parent writes to release both helpers together; and
/// `contended` is written only after the helper's nonblocking
/// probe observes the OS lock-busy / `WouldBlock` result (fix
/// round 19) — that observed busy result is the contention
/// evidence, not the `acquiring` marker. `None` in every
/// production path and every non-rendezvous test — the seam is
/// inert unless the helper set these vars. Never compiled into
/// the shipped binary.
#[cfg(test)]
fn rendezvous_seam_files() -> Option<(
    std::path::PathBuf,
    std::path::PathBuf,
    std::path::PathBuf,
    std::path::PathBuf,
)> {
    if std::env::var("FORGE_SYNTHESIS_HELPER_RENDEZVOUS")
        .ok()
        .as_deref()
        != Some("1")
    {
        return None;
    }
    let acquiring =
        std::env::var("FORGE_SYNTHESIS_HELPER_RENDEZVOUS_ACQUIRING_FILE").ok()?;
    let seam = std::env::var("FORGE_SYNTHESIS_HELPER_RENDEZVOUS_SEAM_FILE").ok()?;
    let go = std::env::var("FORGE_SYNTHESIS_HELPER_RENDEZVOUS_GO_FILE").ok()?;
    let contended =
        std::env::var("FORGE_SYNTHESIS_HELPER_RENDEZVOUS_CONTENDED_FILE").ok()?;
    Some((
        std::path::PathBuf::from(acquiring),
        std::path::PathBuf::from(seam),
        std::path::PathBuf::from(go),
        std::path::PathBuf::from(contended),
    ))
}

/// Fix round (872 reservation-test root cause): the restore
/// barrier, test-only. `ensure_durable_restored` (called
/// unconditionally at the top of every `try_reserve`, production
/// and test alike) takes the same cross-process OS file lock that
/// the rendezvous seam below holds artificially for up to 60s.
/// Without this barrier, whichever helper reaches the seam hold
/// first starves the other helper's own restore-lock acquisition
/// for the full hold duration — far longer than any real caller
/// would ever hold the lock, and longer than this test's own 30s
/// patience, so the race deterministically times out before either
/// helper's restore even completes. This barrier makes both
/// helpers finish restore (a near-instant read in every real case)
/// before either is allowed to proceed toward the seam, so the
/// actual OS-lock race begins from a fair starting line instead of
/// racing against an unrelated, artificially-extended hold.
/// `restored` is written by this helper once restore completes;
/// `restored_go` is the file the parent writes once BOTH helpers'
/// `restored` markers exist, releasing them together into the real
/// race. `None` in production and in every non-rendezvous test.
#[cfg(test)]
fn rendezvous_restore_barrier_files() -> Option<(std::path::PathBuf, std::path::PathBuf)> {
    if std::env::var("FORGE_SYNTHESIS_HELPER_RENDEZVOUS")
        .ok()
        .as_deref()
        != Some("1")
    {
        return None;
    }
    let restored = std::env::var("FORGE_SYNTHESIS_HELPER_RENDEZVOUS_RESTORED_FILE").ok()?;
    let restored_go =
        std::env::var("FORGE_SYNTHESIS_HELPER_RENDEZVOUS_RESTORED_GO_FILE").ok()?;
    Some((
        std::path::PathBuf::from(restored),
        std::path::PathBuf::from(restored_go),
    ))
}

fn persist_prelaunch_record(
    store: &Arc<Mutex<SynthesisDurableStore>>,
    identity: &AttemptIdentity,
) -> Result<PrelaunchCommit, String> {
    let mut guard = store.lock().unwrap();
    let Some(dir) = guard.dir.clone() else {
        let e =
            "synthesis attempt record store is not bound (LOCALAPPDATA is not set)".to_string();
        guard.last_write_error = Some(e.clone());
        return Err(e);
    };
    // Fix round 19: the contention probe — test-only. Before the
    // blocking guard acquisition, open the same lock file and make
    // a nonblocking exclusive-lock probe with the same OS
    // primitive as production. If the probe acquires the lock, keep
    // the file: it becomes this transaction's guard file, so the
    // probe and the acquisition are one atomic step and no other
    // process can observe a free lock in between. If the OS
    // reports WouldBlock, another process holds the lock right
    // now — record the distinct `contended` marker (only after
    // that result is observed) and fall through to the normal
    // blocking acquisition, which proceeds once the holder releases
    // and whose guarded reload then refuses the duplicate. Any
    // other probe outcome is an error: the reservation fails
    // closed, like every other lock failure here. The `acquiring`
    // marker is diagnostic only and is never proof of contention.
    // Inert in production and in every non-rendezvous test (the
    // env is unset).
    #[cfg(test)]
    let rendezvous_probe_file = {
        let mut probed: Option<std::fs::File> = None;
        if let Some((acquiring, _, _, contended)) = rendezvous_seam_files() {
            let _ = std::fs::write(&acquiring, "acquiring");
            match probe_store_lock(&dir) {
                Ok(StoreLockProbe::Acquired(file)) => probed = Some(file),
                Ok(StoreLockProbe::Contended) => {
                    let _ = std::fs::write(&contended, "contended");
                }
                Err(e) => {
                    guard.last_write_error = Some(e.clone());
                    return Err(e);
                }
            }
        }
        probed
    };
    // Fix round 16: hold the shared record-store guard across the
    // whole load → admit → append, so no other process can reserve
    // this key between the read and the write. The `_locked`
    // variants below must be used while it is held — the public
    // load/append entry points re-acquire the guard and would
    // deadlock (the lock is not re-entrant). Fix round 19: when
    // the contention probe acquired the lock, the guard is built
    // around the probed file instead of re-acquiring (see above);
    // otherwise the normal blocking acquisition runs.
    #[cfg(test)]
    let _store_guard = match rendezvous_probe_file {
        Some(file) => acquire_record_store_guard_with_file(file)?,
        None => acquire_record_store_guard(&dir)?,
    };
    #[cfg(not(test))]
    let _store_guard = acquire_record_store_guard(&dir)?;
    let (records, warnings) = load_attempt_records_locked(&dir);
    if !warnings.is_empty() {
        let e = format!(
            "synthesis attempt record store {} is not clean ({} warning(s); first: {})",
            dir.display(),
            warnings.len(),
            warnings[0]
        );
        guard.unavailable = Some(e.clone());
        guard.last_write_error = Some(e.clone());
        return Err(e);
    }
    // Fix round 16: admit against the records re-read under the
    // guard — not the process-local map. Any attempt for this key
    // whose latest record is unresolved (a live prelaunch, an
    // unproved cleanup, a live proof claim) refuses the
    // reservation; the refusal names the blocking attempt.
    let mut seen: HashSet<(String, String)> = HashSet::new();
    for record in &records {
        if record.project_id != identity.project_id || record.step_id != identity.step_id {
            continue;
        }
        if !seen.insert((record.attempt_id.clone(), record.request_token.clone())) {
            continue;
        }
        let other = AttemptIdentity::new(
            &record.project_id,
            &record.step_id,
            &record.attempt_id,
            &record.request_token,
        );
        if let Some(latest) = latest_durable_record(&records, &other) {
            if is_unresolved_durable_disposition(&latest.disposition) {
                return Ok(PrelaunchCommit::Blocked(format!(
                    "step {:?} in project {:?} is blocked by attempt {:?} (durable record {:?}); \
                     the step is blocked for retry pending reconciliation — see the app log",
                    identity.step_id, identity.project_id, latest.attempt_id, latest.disposition
                )));
            }
        }
    }
    // Fix round 18: the rendezvous seam — test-only, inside the
    // guarded transaction, after locked load/admission observed no
    // blocker and before append. The helper signals it is at the
    // seam and waits for the parent to release both helpers
    // together, so both processes are provably inside the critical
    // section when the race resolves: one holds the guard, the
    // other is blocked on it, and the second re-loads and refuses
    // after the winner's append. Without the production OS lock
    // both helpers reach the seam and both append — the negative
    // control. Bounded at 60s: on timeout the reservation fails
    // closed (the guard drops, the caller removes the slot) and
    // the helper reports the error — a forgotten parent can never
    // wedge the store. Inert in production and in every
    // non-rendezvous test (the env is unset).
    #[cfg(test)]
    if let Some((_, seam, go, _)) = rendezvous_seam_files() {
        let _ = std::fs::write(&seam, "at-seam");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
        while !go.exists() {
            if std::time::Instant::now() > deadline {
                return Err(
                    "reservation rendezvous: the parent did not release the seam within 60s"
                        .to_string(),
                );
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    let generation = next_record_generation(&records, identity);
    let record = AttemptRecord::prelaunch(identity).with_generation(generation);
    if let Err(e) = append_attempt_record_locked(&dir, &record) {
        guard.last_write_error = Some(e.clone());
        return Err(e);
    }
    Ok(PrelaunchCommit::Committed)
}

/// The proof-bound terminal disposition a finalizing worker commits
/// before releasing its reservation (fix round 15). The disposition
/// is the worker's proved outcome — "succeeded" only with the
/// independently-verified publication proof, "failed" with the
/// failure reason, "cancelled" when the tree was terminated before
/// any publication — and `late_commit` marks a success confirmed
/// through late-publish reconciliation rather than the normal path.
struct TerminalDisposition {
    disposition: &'static str,
    reason: String,
    publication_proof: Option<String>,
    late_commit: bool,
}

impl TerminalDisposition {
    /// Derive the terminal disposition from the result the worker
    /// is about to return: an "ok" result commits as "succeeded"
    /// with its independently-verified audio digest as the
    /// publication proof; anything else commits as "failed" with
    /// the result's failure reason. `late_commit` is true only
    /// when the success was confirmed through late-publish
    /// reconciliation (cancel/timeout), never for a normal success.
    fn from_result(result: &SynthesizeStepResult, late_commit: bool) -> Self {
        if result.status == "ok" {
            Self {
                disposition: "succeeded",
                reason: String::new(),
                publication_proof: result.audio_sha256.clone(),
                late_commit,
            }
        } else {
            Self {
                disposition: "failed",
                reason: result
                    .failure_reason
                    .clone()
                    .unwrap_or_default(),
                publication_proof: None,
                late_commit: false,
            }
        }
    }

    /// A proved cancellation: the tree was terminated before any
    /// publication, and the termination was proved dead.
    fn cancelled() -> Self {
        Self {
            disposition: "cancelled",
            reason: String::new(),
            publication_proof: None,
            late_commit: false,
        }
    }

    /// A proved failure: the launch left no tree, or the attempt
    /// failed after proof, with the reason on record.
    fn failed(reason: String) -> Self {
        Self {
            disposition: "failed",
            reason,
            publication_proof: None,
            late_commit: false,
        }
    }
}

/// A synthesis-local terminal record (fix round 15): phase
/// "Reconciled", matching the #874 terminal commit
/// (`append_terminal_record_locked` writes clean dispositions at
/// phase `Reconciled`). Built as a literal, like `release_record`:
/// the shared `AttemptRecord::from_disposition` constructors for
/// "succeeded" and "cancelled" need a raw result-frame string and
/// a `TreeZeroProof` this module cannot honestly supply (the frame
/// is validated and discarded by `parse_sidecar_result`, and a
/// `TreeZeroProof` can only be built from an actual job query
/// inside owned_process.rs) — the literal carries exactly the
/// fields the record store certifies (disposition, reason,
/// publication proof, late-commit flag), so the record bytes are
/// identical to what the shared constructor would produce for
/// these dispositions.
fn terminal_record(
    identity: &AttemptIdentity,
    terminal: &TerminalDisposition,
    generation: u64,
) -> AttemptRecord {
    let recorded_unix_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    AttemptRecord {
        project_id: identity.project_id.clone(),
        step_id: identity.step_id.clone(),
        attempt_id: identity.attempt_id.clone(),
        request_token: identity.request_token.clone(),
        phase: "Reconciled".to_string(),
        disposition: terminal.disposition.to_string(),
        reason: truncate_reason(&terminal.reason),
        publication_proof: terminal.publication_proof.clone(),
        late_commit: terminal.late_commit,
        recorded_unix_secs,
        generation,
        reconciliation_evidence: None,
    }
}

/// Append a proof-bound terminal record for this exact attempt
/// (fix round 15): the durable-first commit every proved terminal
/// path makes BEFORE releasing the reservation (removing the slot
/// or marker). Returns `Ok(Some(generation))` when the record
/// committed, `Ok(None)` when the attempt was already terminally
/// decided by another party (an operator release, a reconcile, or
/// another terminal commit — no record is appended, and the caller
/// must NOT report a clean outcome for this attempt), and `Err` on
/// a dirty store or a failed append. EXCEPTION (fix round 15): a
/// "cancelled" latest record is supersedeable — the canceller
/// proved the tree dead, and a proved outcome (a confirmed late
/// publication, or the worker's own terminal commit) supersedes it;
/// `Ok(None)` never fires over "cancelled".
///
/// Fix round 16: the load → validate → append runs as ONE
/// transaction under the shared record-store guard, so a terminal
/// commit and an operator release cannot interleave: exactly one
/// ordered terminal decision lands per attempt, and the loser
/// observes the winner's record and stands down. On success the
/// attempt leaves `durable_blocked` (its latest record is now
/// terminal); on failure the caller must NOT release the
/// reservation — the prelaunch record still blocks the key, and the
/// caller retains the block in memory (with the owner, when it
/// holds one).
fn persist_terminal_record(
    store: &Arc<Mutex<SynthesisDurableStore>>,
    identity: &AttemptIdentity,
    terminal: &TerminalDisposition,
) -> Result<Option<u64>, String> {
    let mut guard = store.lock().unwrap();
    let Some(dir) = guard.dir.clone() else {
        let e =
            "synthesis attempt record store is not bound (LOCALAPPDATA is not set)".to_string();
        guard.last_write_error = Some(e.clone());
        return Err(e);
    };
    // Fix round 16: hold the shared record-store guard across the
    // whole load → validate → append, so no other process can
    // decide this attempt between the read and the write.
    let _store_guard = acquire_record_store_guard(&dir)?;
    let (records, warnings) = load_attempt_records_locked(&dir);
    if !warnings.is_empty() {
        let e = format!(
            "synthesis attempt record store {} is not clean ({} warning(s); first: {})",
            dir.display(),
            warnings.len(),
            warnings[0]
        );
        guard.unavailable = Some(e.clone());
        guard.last_write_error = Some(e.clone());
        return Err(e);
    }
    if let Some(latest) = latest_durable_record(&records, identity) {
        if !is_unresolved_durable_disposition(&latest.disposition) {
            // Already terminally decided by another party — do not
            // append a second terminal decision over it. EXCEPTION
            // (fix round 15): a "cancelled" record is supersedeable
            // — the canceller proved the tree dead, and a proved
            // outcome (a confirmed late publication, or the
            // worker's own terminal commit) supersedes it. Every
            // other terminal disposition governs: an operator or
            // reconciler release, or a recorded succeeded/failed/
            // reconciled outcome — exactly one ordered terminal
            // decision lands per attempt.
            if latest.disposition != "cancelled" {
                return Ok(None);
            }
        }
    }
    let generation = next_record_generation(&records, identity);
    let record = terminal_record(identity, terminal, generation);
    if let Err(e) = append_attempt_record_locked(&dir, &record) {
        guard.last_write_error = Some(e.clone());
        return Err(e);
    }
    if let Some(attempts) = guard.durable_blocked.get_mut(&identity.key()) {
        attempts.remove(&identity.attempt_id);
        if attempts.is_empty() {
            guard.durable_blocked.remove(&identity.key());
        }
    }
    Ok(Some(generation))
}

/// Release a stale uncertain record written AFTER a terminal
/// decision (fix round 15): a shutdown sweep (or a timed-out
/// waiter) can persist uncertainty for an attempt whose worker is
/// still proving the tree — if the proof then succeeds, that
/// uncertainty is stale: the tree was proved dead after it was
/// written, so it must not keep blocking the key on restart. Only
/// an "uncertain" record at a generation above the terminal
/// decision is released (anything at or below it predates the
/// decision and is already superseded). Best-effort and silent on
/// a clean store: a failed release leaves the key durable-blocked
/// (fail closed) and is logged loudly.
fn release_stale_uncertain_after_terminal(
    store: &Arc<Mutex<SynthesisDurableStore>>,
    identity: &AttemptIdentity,
    terminal_generation: u64,
) {
    let latest = {
        let guard = store.lock().unwrap();
        let Some(dir) = guard.dir.clone() else {
            return;
        };
        let (records, warnings) = load_attempt_records(&dir);
        if !warnings.is_empty() {
            return;
        }
        latest_durable_record(&records, identity).cloned()
    };
    if let Some(record) = latest {
        if record.disposition == "uncertain" && record.generation > terminal_generation {
            if let Err(e) = release_durable_record(
                store,
                identity,
                "released_proved",
                "uncertainty recorded after the terminal decision; the tree was proved dead",
            ) {
                eprintln!(
                    "pptx narration: could not release a stale uncertain record for attempt \
                     {}: {e}; the key stays durable-blocked until an operator releases it",
                    identity.attempt_id
                );
            }
        }
    }
}

/// Clear a `release_claimed` flag set by an operator release whose
/// durable append failed or found nothing to release (fix round
/// 15): the key stays blocked and the release may be retried.
/// A no-op when the slot is gone or belongs to another attempt.
fn clear_release_claim(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    key: &JobKey,
    attempt_id: &str,
) {
    let mut guard = jobs.lock().unwrap();
    if let Some(slot) = guard.get_mut(key) {
        if slot.attempt_id == attempt_id {
            if let SlotState::UncertainCleanup(evidence) = &mut slot.state {
                evidence.release_claimed = false;
            }
        }
    }
}

/// Release a durable uncertain record (fix round 14, extended in
/// fix round 15): append a release record — "released_proved" when
/// this module proved the tree dead, "operator_released" on typed
/// operator recovery — but ONLY when the latest durable record for
/// the attempt is unresolved ("uncertain", "reserved", or
/// "cleanup_pending": fix round 15 — a prelaunch record with no
/// terminal disposition, or an interrupted terminal cleanup, is
/// released by proof or operator recovery exactly like an uncertain
/// record; a terminal latest record means there is nothing to
/// release). Returns `Ok(true)` when a release record was
/// appended, `Ok(false)` when there was nothing unresolved to
/// release (already released, already terminal, or never
/// recorded).
///
/// Fix round 16: the load → validate → append runs as ONE
/// transaction under the shared record-store guard, so a release
/// and a terminal commit (or a second release) cannot interleave:
/// exactly one ordered terminal decision lands per attempt. The
/// request token is validated against the latest record for the
/// attempt under the guard — a mismatch is an error, never a silent
/// no-op. `refuse_live_owner`: when true (the operator path), a
/// latest "proof_claimed" record refuses with an error — a live
/// proof owner in another process holds the tree, and the release
/// must wait for it to settle. When false (reconciliation and
/// stale-release paths), a "proof_claimed" latest is releasable:
/// the caller itself holds the proof (its own claim) or proved the
/// tree dead. Fix round 17 (P1.1/P1.3): a latest "reserved" or
/// "cleanup_pending" record refuses in BOTH modes while the
/// process that wrote it is alive, or its liveness cannot be
/// established — only a positively dead reserver may be released,
/// so a failed durable proof claim can never leave the attempt
/// releasable over a live owner in another process. Liveness is
/// tri-state (`ProcessLiveness`): only a positively observed
/// non-STILL_ACTIVE exit state, or an open failure that positively
/// means "no such process", is Dead; any inconclusive query is
/// Unknown and refuses.
fn release_durable_record_inner(
    store: &Arc<Mutex<SynthesisDurableStore>>,
    identity: &AttemptIdentity,
    disposition: &str,
    reason: &str,
    refuse_live_owner: bool,
) -> Result<bool, String> {
    debug_assert!(disposition == "released_proved" || disposition == "operator_released");
    let mut guard = store.lock().unwrap();
    let Some(dir) = guard.dir.clone() else {
        return Err(
            "synthesis attempt record store is not bound (LOCALAPPDATA is not set)".to_string(),
        );
    };
    // Fix round 16: hold the shared record-store guard across the
    // whole load → validate → append, so no other process can
    // decide this attempt between the read and the write.
    let _store_guard = acquire_record_store_guard(&dir)?;
    let (records, warnings) = load_attempt_records_locked(&dir);
    if !warnings.is_empty() {
        let e = format!(
            "synthesis attempt record store {} is not clean ({} warning(s); first: {})",
            dir.display(),
            warnings.len(),
            warnings[0]
        );
        guard.unavailable = Some(e.clone());
        return Err(e);
    }
    // Distinguish "no blocking record" from "wrong token": the
    // token binds the release to the exact dispatch, and a token
    // mismatch is an error, not a silent no-op.
    let key = identity.key();
    match latest_durable_record_for_attempt(&records, &key, &identity.attempt_id) {
        None => return Ok(false),
        Some(latest) if latest.request_token != identity.request_token => {
            return Err(format!(
                "request token does not match the blocked attempt {}; refusing the release",
                identity.attempt_id
            ));
        }
        Some(latest) if latest.disposition == "proof_claimed" => {
            if refuse_live_owner {
                // Fix round 16: a claim is only live while its
                // claimant process is alive. A stale claim (the
                // claimant crashed, or exited normally after the
                // shutdown sweep converted its marker) is
                // releasable — otherwise a normal shutdown would
                // brick the key forever. Fix round 17 (P1.3):
                // liveness is tri-state — only a positively dead
                // claimant releases; an inconclusive query, or a
                // claim with no parseable PID, fails closed.
                // PID-reuse hardening (PR #872): `claimant_liveness`
                // checks the claimant's creation-time identity too,
                // when the record carries one, so a PID the OS has
                // since recycled for an unrelated live process can
                // never be mistaken for the claimant still being
                // alive.
                match claimant_liveness(&latest.reason) {
                    Some((pid, liveness)) => match liveness {
                        ProcessLiveness::Dead => {}
                        ProcessLiveness::Alive => {
                            return Err(format!(
                                "attempt {} still has a live proof owner (a finalizer or reconciler \
                                 in another process holds its tree); wait for it to settle",
                                identity.attempt_id
                            ));
                        }
                        ProcessLiveness::Unknown => {
                            return Err(format!(
                                "attempt {} still has a proof owner whose liveness cannot be \
                                 established (process {pid}); refusing the release — wait for it \
                                 to settle",
                                identity.attempt_id
                            ));
                        }
                    },
                    None => {
                        return Err(format!(
                            "attempt {} has a proof claim with no claimant process recorded; \
                             refusing the release",
                            identity.attempt_id
                        ));
                    }
                }
            }
            // A proof claim the caller itself holds (its own claim,
            // or a tree it just proved dead) — releasable.
        }
        Some(latest)
            if latest.disposition == "reserved" || latest.disposition == "cleanup_pending" =>
        {
            // Fix round 17 (P1.1): a pre-claim record names the
            // process that reserved it. While that process is
            // alive it may still hold the live proof owner — the
            // marker transition refuses to convert on a failed
            // proof claim precisely so this record stays the
            // fence. Only a positively dead reserver may be
            // released; an inconclusive liveness query, or a
            // record with no parseable PID, fails closed. (This
            // holds for the reconciliation and stale-release
            // paths too: a live reserver means a live owner may
            // exist, whatever the caller.) PID-reuse hardening (PR
            // #872): `claimant_liveness` checks the reserver's
            // creation-time identity too, when the record carries
            // one, so a PID the OS has since recycled for an
            // unrelated live process can never be mistaken for the
            // original reserver still being alive.
            match claimant_liveness(&latest.reason) {
                Some((pid, liveness)) => match liveness {
                    ProcessLiveness::Dead => {}
                    ProcessLiveness::Alive => {
                        return Err(format!(
                            "attempt {} is still owned by live process {pid} (pre-claim record {:?}); \
                             the owner may still hold the tree — wait for it to settle or for the \
                             process to exit",
                            identity.attempt_id, latest.disposition
                        ));
                    }
                    ProcessLiveness::Unknown => {
                        return Err(format!(
                            "attempt {} has a pre-claim record {:?} whose owning process {pid} \
                             cannot be shown dead; refusing the release",
                            identity.attempt_id, latest.disposition
                        ));
                    }
                },
                None => {
                    return Err(format!(
                        "attempt {} has a pre-claim record {:?} with no owning process recorded \
                         (written before the reserver PID was recorded); refusing the release — \
                         confirm no Capture process holds this tree, remove the stale \
                         {{attempt_id}}.jsonl record file from the synthesis record store, and \
                         clear the store block",
                        identity.attempt_id, latest.disposition
                    ));
                }
            }
        }
        Some(latest) if is_unresolved_durable_disposition(&latest.disposition) => {}
        Some(_) => return Ok(false),
    }
    let generation = next_record_generation(&records, identity);
    let record = release_record(identity, disposition, reason, generation);
    if let Err(e) = append_attempt_record_locked(&dir, &record) {
        guard.last_write_error = Some(e.clone());
        return Err(e);
    }
    if let Some(attempts) = guard.durable_blocked.get_mut(&identity.key()) {
        attempts.remove(&identity.attempt_id);
        if attempts.is_empty() {
            guard.durable_blocked.remove(&identity.key());
        }
    }
    Ok(true)
}

/// Release a blocking durable record (reconciliation and
/// stale-release paths): the latest record must be unresolved, and
/// a "proof_claimed" latest is releasable — the caller holds the
/// proof (its own claim) or proved the tree dead.
fn release_durable_record(
    store: &Arc<Mutex<SynthesisDurableStore>>,
    identity: &AttemptIdentity,
    disposition: &str,
    reason: &str,
) -> Result<bool, String> {
    release_durable_record_inner(store, identity, disposition, reason, false)
}

/// Release a blocking durable record, refusing while a live proof
/// owner holds the attempt in another process (fix round 16 — the
/// operator path): a latest "proof_claimed" record whose claimant
/// process is still alive is an error, never a release; a stale
/// claim (claimant exited) IS releasable, or a normal shutdown
/// would brick the key forever. A token mismatch is an error, never
/// a silent no-op; anything else behaves as
/// `release_durable_record`.
fn release_durable_record_refusing_live_owner(
    store: &Arc<Mutex<SynthesisDurableStore>>,
    identity: &AttemptIdentity,
    disposition: &str,
    reason: &str,
) -> Result<bool, String> {
    release_durable_record_inner(store, identity, disposition, reason, true)
}

/// Restart gate (fix round 14): load the durable record store and
/// block every key whose latest record is unresolved — an
/// "uncertain" latest record. A key already governed by a live
/// in-memory attempt is left alone. Returns `(restored, warnings)`:
/// how many keys were blocked and the loader's warnings (plus one
/// conflict note per poisoned key).
///
/// A key with MORE THAN ONE unresolved uncertain attempt is NOT
/// restored: releasing one would permit a retry despite the other.
/// The key is poisoned instead and the conflict is reported — the
/// poison is per-key, other keys restore normally, and re-running
/// restore never clears a poison; only the explicit operator clear
/// does. Any loader warning poisons the store globally: the record
/// store is unreadable or malformed, so no new reservation may
/// proceed until an operator repairs the store and clears the
/// block. A missing record directory is the fresh-store case:
/// nothing is restored and no warning is raised. `restore_done` is
/// set on every call, including the fresh-store case: startup
/// restore is mandatory before reservation.
fn restore_durable_uncertainty(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
) -> (usize, Vec<String>) {
    let mut guard = store.lock().unwrap();
    if guard.restore_done {
        return (0, Vec::new());
    }
    guard.restore_done = true;
    let Some(dir) = guard.dir.clone() else {
        let warning = "synthesis attempt record store is not bound (LOCALAPPDATA is not set); \
                        no records restored"
            .to_string();
        guard.unavailable = Some(warning.clone());
        return (0, vec![warning]);
    };
    let (records, mut warnings) = load_attempt_records(&dir);
    if !warnings.is_empty() {
        let e = format!(
            "synthesis attempt record store {} is unreadable or malformed ({} warning(s); first: {})",
            dir.display(),
            warnings.len(),
            warnings[0]
        );
        guard.unavailable = Some(e);
        return (0, warnings);
    }
    // Group unresolved ("uncertain" latest) attempts by key. The
    // shared `AttemptRecord` carries no presenter id, so a restored
    // slot records an empty presenter — it only ever blocks and
    // carries the identity an operator release needs; publication
    // reconciliation never runs on an ownerless restored record.
    let mut by_key: HashMap<JobKey, Vec<AttemptRecord>> = HashMap::new();
    let mut seen: HashSet<(String, String, String, String)> = HashSet::new();
    for r in &records {
        let id = (
            r.project_id.clone(),
            r.step_id.clone(),
            r.attempt_id.clone(),
            r.request_token.clone(),
        );
        if !seen.insert(id) {
            continue;
        }
        let identity =
            AttemptIdentity::new(&r.project_id, &r.step_id, &r.attempt_id, &r.request_token);
        if let Some(latest) = latest_durable_record(&records, &identity) {
            match latest.disposition.as_str() {
                // Fix round 15: every non-certified-terminal latest
                // record blocks — not just "uncertain". A "reserved"
                // prelaunch record means the attempt was interrupted
                // after reservation with no terminal disposition
                // (crash during launch, while Running, or while
                // Finalizing); a "cleanup_pending" record means it
                // was interrupted during terminal cleanup. Both
                // leave the tree state unproved, so both re-block
                // the key until proof or typed operator recovery.
                // Fix round 16: a "proof_claimed" record means a
                // live proof owner in another process holds the
                // tree — the key stays blocked until the owner
                // settles and the attempt reaches a terminal
                // disposition.
                "uncertain" | "reserved" | "cleanup_pending" | "proof_claimed" => {
                    by_key
                        .entry((r.project_id.clone(), r.step_id.clone()))
                        .or_default()
                        .push(latest.clone());
                }
                "released_proved" | "operator_released" | "succeeded" | "failed"
                | "cancelled" | "reconciled" => {}
                other => {
                    let key = (r.project_id.clone(), r.step_id.clone());
                    let reason = format!(
                        "key {:?} has an unrecognized latest durable disposition {other:?} for \
                         attempt {}; failing closed",
                        key, r.attempt_id
                    );
                    guard.poisoned_keys.insert(key, reason.clone());
                    warnings.push(format!("conflict: {reason}"));
                }
            }
        }
    }
    // Populate the durable-blocked index and collect the
    // in-memory installs first (under the store lock), then
    // install them after dropping it — reservations already fail
    // closed on the index before the slots land.
    let mut to_install: Vec<(JobKey, AttemptRecord)> = Vec::new();
    let mut restored = 0;
    for (key, attempts) in by_key {
        for attempt in &attempts {
            guard
                .durable_blocked
                .entry(key.clone())
                .or_default()
                .insert(attempt.attempt_id.clone(), attempt.disposition.clone());
        }
        if attempts.len() > 1 {
            let reason = format!(
                "key {key:?} has {} unresolved uncertain attempts; release all but one before retry",
                attempts.len()
            );
            guard.poisoned_keys.insert(key, reason.clone());
            warnings.push(format!("conflict: {reason}"));
            continue;
        }
        to_install.push((key, attempts[0].clone()));
    }
    drop(guard);
    {
        let mut jobs_guard = jobs.lock().unwrap();
        for (key, record) in to_install {
            if jobs_guard.contains_key(&key) {
                // A live attempt governs this key — leave it alone.
                continue;
            }
            jobs_guard.insert(
                key,
                Slot {
                    attempt_id: record.attempt_id.clone(),
                    presenter_id: String::new(),
                    request_token: record.request_token.clone(),
                    state: SlotState::UncertainCleanup(UncertainEvidence {
                        owner: None,
                        reason: restored_block_reason(&record),
                        presenter_id: String::new(),
                        request_token: record.request_token.clone(),
                        proof_owner_live: false,
                        release_claimed: false,
                    }),
                },
            );
            restored += 1;
        }
    }
    (restored, warnings)
}

/// Run the restart restore if it has not run yet (fix round 14).
/// The `Default` construction already restores at startup; this is
/// the backstop for jobs built without it (tests, and any future
/// construction path) — the first reservation, reconcile, or
/// operator release restores before acting.
fn ensure_durable_restored(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
) {
    let done = store.lock().unwrap().restore_done;
    if !done {
        let (restored, warnings) = restore_durable_uncertainty(jobs, store);
        for warning in warnings {
            eprintln!("pptx narration: durable restore warning: {warning}");
        }
        if restored > 0 {
            eprintln!("pptx narration: durable restore re-blocked {restored} key(s)");
        }
    }
}

/// Install an ownerless blocking slot for a durable-blocked
/// attempt that has no in-memory slot (fix round 14) — a restart
/// cleared the map, or a poisoned key was never restored. Loads
/// the latest durable record for the exact attempt and installs
/// it as an ownerless `UncertainCleanup` record. Returns `Ok(true)`
/// when a slot was installed, `Ok(false)` when the attempt has no
/// durable uncertain record (nothing to install).
fn install_restored_slot(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
    key: &JobKey,
    attempt_id: &str,
) -> Result<bool, String> {
    let record = {
        let guard = store.lock().unwrap();
        let Some(dir) = guard.dir.clone() else {
            return Err(
                "synthesis attempt record store is not bound (LOCALAPPDATA is not set)"
                    .to_string(),
            );
        };
        let (records, warnings) = load_attempt_records(&dir);
        if !warnings.is_empty() {
            return Err(format!(
                "synthesis attempt record store {} is not clean ({} warning(s); first: {})",
                dir.display(),
                warnings.len(),
                warnings[0]
            ));
        }
        let Some(record) = records.iter().find(|r| {
            r.project_id == key.0 && r.step_id == key.1 && r.attempt_id == attempt_id
        }) else {
            return Ok(false);
        };
        // The latest record for the attempt must be unresolved —
        // a terminally decided attempt has nothing to install.
        // Fix round 15: a "reserved" prelaunch record or a
        // "cleanup_pending" record blocks exactly like an
        // "uncertain" one — the attempt was interrupted with no
        // terminal disposition.
        let identity = AttemptIdentity::new(
            &record.project_id,
            &record.step_id,
            &record.attempt_id,
            &record.request_token,
        );
        match latest_durable_record(&records, &identity) {
            Some(latest) if is_unresolved_durable_disposition(&latest.disposition) => {
                latest.clone()
            }
            _ => return Ok(false),
        }
    };
    let mut jobs_guard = jobs.lock().unwrap();
    if let Some(slot) = jobs_guard.get(key) {
        // A slot already governs this key — never clobber it, even
        // with a restored record for the same attempt.
        return Ok(slot.attempt_id == attempt_id
            && matches!(slot.state, SlotState::UncertainCleanup(_)));
    }
    jobs_guard.insert(
        key.clone(),
        Slot {
            attempt_id: record.attempt_id.clone(),
            presenter_id: String::new(),
            request_token: record.request_token.clone(),
            state: SlotState::UncertainCleanup(UncertainEvidence {
                owner: None,
                reason: restored_block_reason(&record),
                presenter_id: String::new(),
                request_token: record.request_token.clone(),
                proof_owner_live: false,
                release_claimed: false,
            }),
        },
    );
    Ok(true)
}

/// The durable-blocked reason for a key, if any — the blocking
/// attempt id, for the reservation refusal message. Worded like
/// the in-memory uncertain refusal, so the caller cannot tell (and
/// need not care) whether the block is in memory or on disk.
fn durable_blocked_reason(
    store: &Arc<Mutex<SynthesisDurableStore>>,
    key: &JobKey,
) -> Option<String> {
    let guard = store.lock().unwrap();
    guard.durable_blocked.get(key).and_then(|attempts| {
        attempts.iter().next().map(|(attempt_id, disposition)| {
            // Fix round 15: name the interruption. A "reserved"
            // prelaunch record means the attempt never reached a
            // terminal disposition — it did not "end with unproved
            // cleanup", it was interrupted — and a
            // "cleanup_pending" record means it died mid-cleanup.
            match disposition.as_str() {
                "reserved" => format!(
                    "a previous synthesis attempt for step {:?} in project \
                     {:?} was interrupted before a terminal disposition was recorded \
                     (attempt {:?}); the step is blocked for retry pending \
                     reconciliation — see the app log",
                    key.1, key.0, attempt_id
                ),
                "cleanup_pending" => format!(
                    "a previous synthesis attempt for step {:?} in project \
                     {:?} was interrupted during terminal cleanup with no terminal \
                     disposition recorded \
                     (attempt {:?}); the step is blocked for retry pending \
                     reconciliation — see the app log",
                    key.1, key.0, attempt_id
                ),
                // Fix round 16: a live proof owner in another
                // process holds this attempt.
                "proof_claimed" => format!(
                    "a previous synthesis attempt for step {:?} in project \
                     {:?} is held by a live proof owner in another process \
                     (attempt {:?}); the step is blocked for retry pending \
                     reconciliation — see the app log",
                    key.1, key.0, attempt_id
                ),
                _ => format!(
                    "a previous synthesis attempt for step {:?} in project \
                     {:?} ended with unproved process-tree cleanup \
                     (attempt {:?}); the step is blocked for retry pending \
                     reconciliation — see the app log",
                    key.1, key.0, attempt_id
                ),
            }
        })
    })
}

/// Reserve a key for a new attempt (fix round 14: extracted from
/// `pptx_video_synthesize_step` so tests can drive the exact
/// reservation a concurrent request performs). Fails closed, in
/// order: the durable store must have restored and be available;
/// the key must not be poisoned; the key must have no durable
/// uncertain record; and no in-memory slot may exist. A previous
/// attempt in the blocking uncertain state rejects a retry with a
/// distinguishable message — the step is blocked pending
/// reconciliation, not merely busy. On success the slot is
/// `Reserved` and the caller owns the attempt. Fix round 15: the
/// reservation also commits the durable prelaunch record
/// (`AttemptRecord::prelaunch`, bound to project/step/attempt/
/// token) before returning — no process may be created for an
/// attempt with no durable record — and a failed commit refuses
/// the reservation outright (the slot is removed again), so a
/// launch can never proceed over an unrecorded attempt.
fn try_reserve(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
    key: &JobKey,
    attempt_id: &str,
    presenter_id: &str,
    request_token: &str,
) -> Result<(), String> {
    ensure_durable_restored(jobs, store);
    // Test-only (872 reservation-test root cause): signal restore
    // is done and wait for the parent's joint release before
    // proceeding toward the seam below — see
    // `rendezvous_restore_barrier_files`. Bounded at 30s so a
    // forgotten parent can never wedge a helper; on timeout the
    // reservation fails closed, same error-handling shape as the
    // seam wait.
    #[cfg(test)]
    if let Some((restored, restored_go)) = rendezvous_restore_barrier_files() {
        let _ = std::fs::write(&restored, "restored");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while !restored_go.exists() {
            if std::time::Instant::now() > deadline {
                return Err(
                    "reservation rendezvous: the parent did not release the restore barrier within 30s"
                        .to_string(),
                );
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    {
        let guard = store.lock().unwrap();
        if let Some(reason) = &guard.unavailable {
            return Err(format!(
                "synthesis is unavailable: the attempt record store is blocked ({reason}); \
                 an operator must repair the store and clear the block"
            ));
        }
        if let Some(reason) = guard.poisoned_keys.get(key) {
            return Err(format!("step {:?} in project {:?} is blocked: {reason}", key.1, key.0));
        }
    }
    if let Some(reason) = durable_blocked_reason(store, key) {
        return Err(reason);
    }
    let mut guard = jobs.lock().unwrap();
    if let Some(slot) = guard.get(key) {
        // Fix round 13: a previous attempt in the blocking
        // uncertain state rejects a retry with a distinguishable
        // message — the step is blocked pending reconciliation,
        // not merely busy.
        if matches!(slot.state, SlotState::UncertainCleanup(_)) {
            return Err(format!(
                "a previous synthesis attempt for step {:?} in project \
                 {:?} ended with unproved process-tree cleanup \
                 (attempt {:?}); the step is blocked for retry pending \
                 reconciliation — see the app log",
                key.1, key.0, slot.attempt_id
            ));
        }
        return Err(format!(
            "a synthesis attempt is already running for step {:?} \
             in project {:?}; cancel it before starting another",
            key.1, key.0
        ));
    }
    guard.insert(
        key.clone(),
        Slot {
            attempt_id: attempt_id.to_string(),
            presenter_id: presenter_id.to_string(),
            request_token: request_token.to_string(),
            state: SlotState::Reserved,
        },
    );
    drop(guard);
    // Fix round 15 — durable prelaunch ownership (#874 protocol):
    // the "reserved" record is committed before any process
    // creation, so a crash at any later point still leaves attempt
    // evidence a restart can block on. The slot was inserted first
    // (under the jobs lock) so two concurrent reservations in THIS
    // process for the same key cannot both append a record — the
    // loser fails at the slot check above and leaves no dangling
    // record — and a crash between the insert and this append is
    // safe: no process exists yet, so a retry after restart is over
    // no tree. Fix round 16: across processes the slot check
    // cannot fence the race — the durable commit itself is the
    // fence. Its admission check runs under the shared
    // record-store guard, so the losing process is refused here
    // with the blocking attempt's reason and its slot is removed
    // again; the key stays blocked, never "free for retry". A
    // failed commit refuses the reservation outright: the slot is
    // removed again and no launch may proceed for this attempt.
    let identity = AttemptIdentity::new(
        key.0.clone(),
        key.1.clone(),
        attempt_id,
        request_token,
    );
    match persist_prelaunch_record(store, &identity) {
        Ok(PrelaunchCommit::Committed) => Ok(()),
        Ok(PrelaunchCommit::Blocked(reason)) => {
            remove_slot(jobs, key, attempt_id);
            Err(reason)
        }
        Err(e) => {
            remove_slot(jobs, key, attempt_id);
            Err(format!(
                "synthesis cannot start: the durable prelaunch record for attempt \
                 {attempt_id} could not be committed ({e}); refusing the launch — \
                 the step stays free for retry"
            ))
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SynthesizeStepDto {
    pub project_id: String,
    pub step_id: String,
    pub presenter_id: String,
    pub text: String,
    /// Fix round 6 (P1.1 residual #3): the JS-minted
    /// `synthesisRequestToken` for this specific dispatch (see
    /// `ui/pptx-narration-core.js`'s `requestSynthesis`). Opaque to the
    /// Rust side -- never validated, just carried through unchanged into
    /// the emitted `pptx-synthesis-started` event so the UI can bind the
    /// started event to the exact request that caused it, rather than
    /// merely to whichever request currently occupies this step.
    pub request_token: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SynthesizeStepResult {
    pub status: String, // "ok" | "failed" | "cancelled"
    pub attempt_id: Option<String>,
    /// Echoed back so the JS caller can bind the result to the voice it
    /// actually requested without re-reading the DTO it sent (fix round
    /// 1: the prior DTO lacked this field even though the JS manifest
    /// layer's `applySynthesizedAudio` already destructured `presenterId`
    /// from the result — a real, previously-silent contract mismatch).
    pub presenter_id: Option<String>,
    pub audio_path: Option<String>,
    pub audio_sha256: Option<String>,
    pub duration_sec: Option<f64>,
    pub real_time_factor: Option<f64>,
    pub failure_reason: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceOption {
    pub presenter_id: String,
    pub display_name: String,
    pub available: bool,
    /// Human-readable reason the voice is unavailable (absent when
    /// `available` is true). Never a raw path or hash — this is a picker
    /// label, not a diagnostic dump.
    pub unavailable_reason: Option<String>,
}

/// Emitted the instant an attempt is reserved (before the child process
/// is even spawned), so the UI layer can learn the real `attempt_id`
/// early enough to target a precise cancel while synthesis is still
/// running — the command itself does not return until synthesis
/// finishes, which would otherwise be too late to cancel (fix round 1,
/// P1 child ownership).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SynthesisStartedEvent {
    /// Fix round 3 (P1.3 residual): the event previously lacked project
    /// identity, so a UI observing multiple open projects could not tell
    /// which project's step this attempt belongs to.
    project_id: String,
    step_id: String,
    attempt_id: String,
    /// Fix round 6 (P1.1 residual #3): carried straight from
    /// `SynthesizeStepDto.request_token` so a listener can bind this
    /// started event to the exact request it was emitted for, instead of
    /// inferring it from `(project_id, step_id)` alone -- which a stale
    /// event for an already-superseded request could still match.
    request_token: String,
}

/// Root of the per-step synthesis takes, inside the project tree the
/// shared managed-output store owns: `<data_root>/PptxVideos`. A PPTX
/// step has no capture video, no job manifest, no render; it is just a
/// take per (project, step, attempt) at
/// `PptxVideos/<project_id>/takes/<step_id>/<attempt_id>.wav` -- the
/// store-owned destination `publish_output(kind="pptx", ...)` records
/// (fix round 7, integrated review, P1 publication authority: the take
/// no longer lives in the `pptx-narration-audio` cache the store cannot
/// own). Reuses the same `PptxVideos` root `pptx_video` itself owns, so
/// there is exactly one notion of where a project's files live.
fn pptx_takes_root() -> Result<PathBuf, String> {
    crate::pptx_video::pptx_videos_root()
}

fn narration_presenters_dir() -> Result<PathBuf, String> {
    let base = std::env::var("LOCALAPPDATA")
        .map_err(|_| "LOCALAPPDATA is not set".to_string())?;
    Ok(PathBuf::from(base)
        .join("FORGE Capture")
        .join("narration")
        .join("presenters"))
}

/// Path to the SAME `managed-outputs.json` registry the Python sidecar's
/// shared store (`managed_output_store.publish_output(kind="pptx", ...)`,
/// merged #873) writes under `default_narration_root()`
/// (`%LOCALAPPDATA%\FORGE Capture\narration`, the direct parent of
/// `narration_presenters_dir()`) -- fix round 4, P1.3 residual: lets
/// `reconciled_late_publish_result` check for durable, bound publication
/// evidence instead of trusting raw file bytes alone.
fn narration_managed_outputs_path() -> Result<PathBuf, String> {
    let base = std::env::var("LOCALAPPDATA")
        .map_err(|_| "LOCALAPPDATA is not set".to_string())?;
    Ok(PathBuf::from(base)
        .join("FORGE Capture")
        .join("narration")
        .join("managed-outputs.json"))
}

/// True only if the registry contains an `active`, `kind: "pptx"` entry
/// for this attempt AND the store intent it names is COMMITTED with
/// every identity field matching -- the committed marker for a PPTX
/// take is the store's COMMITTED intent state (fix round 7, integrated
/// review, P1 publication authority), never the mere existence of the
/// WAV at its final path. A late-published file whose bytes merely LOOK
/// right is not itself proof that the sidecar's own store-mediated
/// publish path actually ran and durably recorded it (fix round 4, P1.3
/// residual: "reconcile only against durable bound publication
/// evidence ... do not fabricate a presenter or a success"). Legacy
/// `kind: "pptx_step"` rows (the pre-store local upsert's shape, no
/// transaction) never confirm a publication. Pure over an already-parsed
/// registry document, so it can be unit-tested without touching the real
/// filesystem -- except for the intent file itself, which is read from
/// disk (see `narration_intent_path`).
fn registry_confirms_publication(
    registry: &Value,
    attempt_id: &str,
    presenter_id: &str,
    project_id: &str,
    step_id: &str,
    out_wav: &Path,
    audio_sha256: &str,
) -> bool {
    let expected_destination = format!("PptxVideos/{project_id}/takes/{step_id}/{attempt_id}.wav");
    // The path this attempt was told to publish to must itself be the
    // store-owned destination for this (project, step, attempt) -- a
    // row for the right identity at the wrong path proves nothing.
    let mut expected_tail = PathBuf::from("PptxVideos");
    expected_tail.push(project_id);
    expected_tail.push("takes");
    expected_tail.push(step_id);
    expected_tail.push(format!("{attempt_id}.wav"));
    if !out_wav.ends_with(&expected_tail) {
        return false;
    }
    let Some(outputs) = registry.get("outputs").and_then(|v| v.as_array()) else {
        return false;
    };
    let Some(row) = outputs.iter().find(|o| {
        o.get("kind").and_then(|v| v.as_str()) == Some("pptx")
            && o.get("id").and_then(|v| v.as_str()) == Some(attempt_id)
            && o.get("status").and_then(|v| v.as_str()) == Some("active")
            && o.get("presenter_id").and_then(|v| v.as_str()) == Some(presenter_id)
            && o.get("project_id").and_then(|v| v.as_str()) == Some(project_id)
            && o.get("step_id").and_then(|v| v.as_str()) == Some(step_id)
            && o.get("destination").and_then(|v| v.as_str()) == Some(expected_destination.as_str())
            && o.get("content_sha256")
                .and_then(|v| v.as_str())
                .is_some_and(|h| h.eq_ignore_ascii_case(audio_sha256))
    }) else {
        return false;
    };
    let Some(transaction_id) = row.get("transaction_id").and_then(|v| v.as_str()) else {
        return false;
    };
    // The row alone is not proof: its `publication_state` is written at
    // REGISTERED, before the audit event and the COMMITTED flip. The
    // intent file is the durable record of whether the transaction
    // actually committed.
    let Ok(intent_path) = narration_intent_path(transaction_id) else {
        return false;
    };
    let Ok(intent_text) = std::fs::read_to_string(&intent_path) else {
        return false;
    };
    let Ok(intent) = serde_json::from_str::<Value>(&intent_text) else {
        return false;
    };
    intent.get("state").and_then(|v| v.as_str()) == Some("COMMITTED")
        && intent.get("kind").and_then(|v| v.as_str()) == Some("pptx")
        && intent.get("id").and_then(|v| v.as_str()) == Some(attempt_id)
        && intent.get("presenter_id").and_then(|v| v.as_str()) == Some(presenter_id)
        && intent.get("project_id").and_then(|v| v.as_str()) == Some(project_id)
        && intent.get("step_id").and_then(|v| v.as_str()) == Some(step_id)
        && intent.get("destination").and_then(|v| v.as_str()) == Some(expected_destination.as_str())
        && intent
            .get("content_sha256")
            .and_then(|v| v.as_str())
            .is_some_and(|h| h.eq_ignore_ascii_case(audio_sha256))
}

/// Path to one store intent record: `<narration>/intents/<transaction_id>.json`.
/// The transaction id comes from a registry row, never from a caller, and
/// must be a bare file stem -- anything shaped like a path is refused
/// rather than followed.
fn narration_intent_path(transaction_id: &str) -> Result<PathBuf, String> {
    if transaction_id.is_empty()
        || transaction_id.contains('/')
        || transaction_id.contains('\\')
        || transaction_id.contains("..")
    {
        return Err(format!("invalid transaction id: {transaction_id:?}"));
    }
    let registry_path = narration_managed_outputs_path()?;
    let narration_root = registry_path
        .parent()
        .ok_or_else(|| "managed-outputs path has no parent".to_string())?;
    Ok(narration_root
        .join("intents")
        .join(format!("{transaction_id}.json")))
}

/// Windows reserved device names (case-insensitive), with or without a
/// following extension — `CON`, `CON.txt`, `com1`, etc. are all reserved
/// at the filesystem level regardless of what a naive ASCII allowlist
/// permits.
const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL",
    "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
    "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Strict identity-component validator shared by `project_id`, `step_id`,
/// and `presenter_id` (fix round 1, P1 ownership: "reject invalid IDs
/// rather than lossy mapping ... validate containment/reparse points and
/// Windows reserved names"). ASCII letters/digits/hyphen/underscore only,
/// 1-128 characters, never `.` or `..`, never a Windows-reserved device
/// name (with or without an extension). Returns the id unchanged (never a
/// sanitized/rewritten variant) on success — an id outside this set is a
/// hard error, never silently remapped to something else that could
/// collide with an unrelated caller's id.
fn validate_id_component(kind: &str, raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.len() > 128 {
        return Err(format!("{kind} must be 1-128 characters, got {}", raw.len()));
    }
    if raw == "." || raw == ".." {
        return Err(format!("{kind} must not be '.' or '..'"));
    }
    if !raw
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(format!(
            "{kind} {raw:?} contains a character outside [A-Za-z0-9_-]"
        ));
    }
    let stem = raw.split('.').next().unwrap_or(raw);
    if WINDOWS_RESERVED_NAMES
        .iter()
        .any(|r| r.eq_ignore_ascii_case(stem))
    {
        return Err(format!("{kind} {raw:?} is a reserved Windows device name"));
    }
    Ok(raw.to_string())
}

/// True if `meta` describes a reparse point (Windows: symlink, junction, or
/// any other reparse tag; off Windows: a symlink). Checked via
/// [`std::fs::symlink_metadata`] (never [`std::fs::metadata`], which would
/// itself follow the link before this function ever saw it) — mirrors
/// `sop_workspace::is_reparse_point`'s raw-attribute check rather than
/// `FileType::is_symlink()`, since on Windows the latter does not reliably
/// recognize a directory junction (`IO_REPARSE_TAG_MOUNT_POINT`), only a
/// true symbolic link.
fn is_reparse_point(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

/// Resolves and validates the project-local output path for one attempt:
/// `PptxVideos/<project_id>/takes/<step_id>/<attempt_id>.wav` under the
/// takes root. Every path component is validated independently via
/// `validate_id_component` before any path is built, and the final
/// resolved path is confirmed to still be contained under the project
/// directory (defense in depth against a reparse point or symlink
/// planted at any level) before being handed to the sidecar.
fn resolve_attempt_wav_path(
    project_id: &str,
    step_id: &str,
    attempt_id: &str,
) -> Result<PathBuf, String> {
    let project_id = validate_id_component("project_id", project_id)?;
    let step_id = validate_id_component("step_id", step_id)?;
    // Fix round 7 (integrated review, P1 publication authority): the
    // take lives in the store-owned project tree, not the old synthesis
    // cache. The project directory itself must already exist -- the
    // command verifies real project/step membership before resolving,
    // and this module must never invent a project directory for an
    // unverified id -- so a reparse point planted at the project level
    // is checked BEFORE canonicalizing (canonicalize would silently
    // follow it and the escape would never be seen). Only the `takes/`
    // and `<step_id>/` levels below it are created here, one level at a
    // time with the fix-round-4 walk.
    let takes_root = pptx_takes_root()?;
    let project_dir = takes_root.join(project_id.as_str());
    match std::fs::symlink_metadata(&project_dir) {
        Ok(meta) => {
            if is_reparse_point(&meta) || !meta.is_dir() {
                return Err(
                    "resolved synthesis output path escapes the project takes root (reparse point?)"
                        .to_string(),
                );
            }
        }
        Err(e) => {
            return Err(format!("cannot resolve synthesis project dir: {e}"));
        }
    }
    let canonical_project_dir = std::fs::canonicalize(&project_dir)
        .map_err(|e| format!("cannot resolve synthesis project dir: {e}"))?;
    // Fix round 4, P1.1 residual: the prior code built the full
    // `<project_id>/<step_id>` path and called `create_dir_all` on it in one
    // shot, only canonicalizing and checking containment AFTER both levels
    // were created -- so a reparse point planted at either level (by
    // whatever created the tree, or by another process racing this
    // one) would already have been traversed into and written through
    // before the escape was ever detected. Walk one level at a time instead:
    // before creating or descending into each level, confirm it doesn't
    // already exist as a reparse point. This closes the gap without
    // requiring the level to already exist (a real project's first
    // synthesis attempt legitimately needs both levels created fresh).
    let mut dir = canonical_project_dir.clone();
    for component in ["takes", step_id.as_str()] {
        dir.push(component);
        match std::fs::symlink_metadata(&dir) {
            Ok(meta) => {
                if is_reparse_point(&meta) || !meta.is_dir() {
                    return Err(
                        "resolved synthesis output path escapes the project takes root (reparse point?)"
                            .to_string(),
                    );
                }
            }
            Err(_) => {
                std::fs::create_dir(&dir)
                    .map_err(|e| format!("cannot create synthesis takes dir: {e}"))?;
            }
        }
    }
    let canonical_step_dir = std::fs::canonicalize(&dir)
        .map_err(|e| format!("cannot resolve synthesis takes dir: {e}"))?;
    if !canonical_step_dir.starts_with(&canonical_project_dir) {
        return Err("resolved synthesis output path escapes the project takes root (reparse point?)"
            .to_string());
    }
    // attempt_id is generated by this module, not caller-controlled, but
    // validate it too — any future caller-supplied attempt id must meet
    // the exact same bar, never a special case.
    let attempt_id = validate_id_component("attempt_id", attempt_id)?;
    Ok(canonical_step_dir.join(format!("{attempt_id}.wav")))
}

/// Verifies that `(project_id, step_id)` names a real project and one of
/// its real steps -- fix round 4, P1.1 residual: "project/step authoritative
/// membership ... no arbitrary caller ownership inference." The existing
/// `pptx_video` module IS this app's authoritative project store
/// (`pptx_video_get_project`/`pptx_video_delete_project` already read and
/// own `project.json` under its own validated `project_dir`); this reuses
/// that same store via `read_manifest` rather than inventing a second,
/// parallel notion of project identity.
///
/// Step ids are deterministic and fully derivable from the manifest (see
/// `ui/pptx-narration-core.js`'s `buildInitialSteps`): exactly `step-cover`,
/// `step-ending`, or `step-<slideId>` for a slide actually present in
/// `manifest.slides` (membership is checked against every slide in the
/// deck, not only currently-`selected` ones -- a step for a slide that was
/// selected when narration began and later deselected must not become
/// retroactively "unowned").
fn verify_project_owns_step(project_id: &str, step_id: &str) -> Result<(), String> {
    let manifest = crate::pptx_video::read_manifest(project_id)
        .map_err(|e| format!("project {project_id:?} could not be verified: {e}"))?;
    // Fix round 4, P1.1 residual: `read_manifest` only parses JSON -- it does
    // not check that the manifest is actually well-formed or that its own
    // `id` field matches the project_id it was read under. Reuse the same
    // structural gate `pptx_video` itself enforces before trusting its own
    // manifests, so a malformed manifest or one whose embedded `id` doesn't
    // match `project_id` (e.g. copied/renamed on disk) is rejected here too,
    // not silently treated as owning whatever step was asked about.
    crate::pptx_video::check_manifest_shape(project_id, &manifest)
        .map_err(|e| format!("project {project_id:?} could not be verified: {e}"))?;
    if step_id == "step-cover" || step_id == "step-ending" {
        return Ok(());
    }
    let slides = manifest
        .get("slides")
        .and_then(|v| v.as_array())
        .ok_or_else(|| format!("project {project_id:?} has no slides to own step {step_id:?}"))?;
    let owns = slides.iter().any(|slide| {
        slide
            .get("id")
            .and_then(|v| v.as_str())
            .is_some_and(|slide_id| step_id == format!("step-{slide_id}"))
    });
    if owns {
        Ok(())
    } else {
        Err(format!(
            "step {step_id:?} does not belong to project {project_id:?} \
             (not step-cover/step-ending, and no matching slide id found)"
        ))
    }
}

/// The narration root the shared managed-output store owns:
/// `%LOCALAPPDATA%\FORGE Capture\narration`, the parent of
/// [`narration_managed_outputs_path`]. Exposed separately so the
/// store-authority read path below can be exercised against a tempdir
/// in tests without touching the real `%LOCALAPPDATA%`.
fn narration_root() -> Result<PathBuf, String> {
    let registry_path = narration_managed_outputs_path()?;
    registry_path
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "managed-outputs path has no parent".to_string())
}

/// Fix round 30 (P2) / fix round 31 (P1, FR30 review): reads back a
/// staged narration take's WAV bytes for in-app playback on the
/// Review-narration surface. There is no asset-protocol scope
/// configured for this app (`capabilities/default.json` grants no
/// filesystem/asset permission, and the window CSP's `media-src` allows
/// only `'self' blob:'`, not an `asset:`/custom scheme) -- so this
/// returns raw bytes over the same IPC channel `pptx_video_read_thumb`
/// already uses for images, and the frontend wraps them in a `Blob` +
/// `URL.createObjectURL`, which that CSP does allow.
///
/// Fix round 31 (P1): FR30's `resolve_attempt_wav_path` only
/// canonicalized the STEP DIRECTORY and appended the requested leaf
/// lexically -- it never examined the final leaf itself, so an existing
/// reparse point named a valid attempt WAV could point outside the
/// step directory and have its target served, and mere existence of a
/// file at that path (no registry row required) was treated as proof
/// of a real take. This command now delegates entirely to
/// [`read_narration_take_from_store`], which uses the shared store's
/// own authority (`forge_capture_core::managed_output_store`) -- the
/// exact same COMMITTED-intent binding, live hash/authorization
/// verification, and existing-file/non-reparse containment the
/// synthesis publish path itself is held to -- rather than a bespoke
/// path join. `verify_project_owns_step` still runs first (real
/// project/step membership, unrelated to the store); the store
/// authority then separately binds the registry row's OWN
/// project_id/step_id to the caller's claim, so a take published under
/// one project/step can never be served under another.
#[tauri::command]
pub fn pptx_video_read_narration_take(
    project_id: String,
    step_id: String,
    attempt_id: String,
) -> Result<Vec<u8>, String> {
    verify_project_owns_step(&project_id, &step_id)?;
    let root = narration_root()?;
    read_narration_take_from_store(&root, &project_id, &step_id, &attempt_id)
}

/// Testable core of [`pptx_video_read_narration_take`], parameterized
/// over the narration root so tests can point it at a tempdir instead
/// of the real `%LOCALAPPDATA%`.
///
/// Binds `(project_id, step_id, attempt_id)` to a real, COMMITTED,
/// `kind: "pptx"` registry row whose OWN `project_id`/`step_id` match
/// the caller's claim exactly (never inferred, never a different row
/// with the same attempt id under another project/step), then reads
/// the bytes from the store's own validated, contained, live-hash- and
/// authorization-verified path, with the actual read itself performed
/// under the SAME locks that gate access
/// (`forge_capture_core::managed_output_store::read_verified_output_bytes`)
/// -- the same authority `check_access`/`preview_output_path` already
/// hold every other managed-output read to. A caller cannot use this to
/// read an unregistered file, a non-committed or revoked take, a take
/// whose bytes or authorization no longer verify, or a path that
/// escapes the project's owned PptxVideos tree via a reparse point at
/// the final leaf.
///
/// Fix round 32 (P1, FR31 review): this used to call
/// `preview_output_path` (gate + live hash check under the presenter
/// and registry locks), drop those locks at that call's return, and
/// only THEN do its own separate `std::fs::read(&path)` with no lock
/// held and no further verification -- a replacement/mutation of the
/// destination landing in that window was served as if it were the
/// authorized bytes. `read_verified_output_bytes` never releases the
/// gate's locks before reading, and re-hashes the exact bytes it
/// returns against the row's authorized content hash.
fn read_narration_take_from_store(
    narration_root: &Path,
    project_id: &str,
    step_id: &str,
    attempt_id: &str,
) -> Result<Vec<u8>, String> {
    let attempt_id = validate_id_component("attempt_id", attempt_id)?;
    let doc = forge_capture_core::managed_output_store::read_registry(narration_root)
        .map_err(|e| format!("cannot verify narration take: {e}"))?;
    let row = forge_capture_core::managed_output_store::find_row(&doc, "pptx", &attempt_id)
        .ok_or_else(|| {
            "no published narration take is registered for this attempt".to_string()
        })?;
    if row.get("project_id").and_then(|v| v.as_str()) != Some(project_id)
        || row.get("step_id").and_then(|v| v.as_str()) != Some(step_id)
    {
        return Err(
            "narration take is not registered under the requested project/step".to_string(),
        );
    }
    forge_capture_core::managed_output_store::read_verified_output_bytes(
        narration_root,
        "pptx",
        &attempt_id,
    )
    .map_err(|e| format!("cannot verify narration take: {e}"))
}

/// Consent-aware voice picker (brief §Slice 3): lists every enrolled
/// presenter, each marked `available` only if BOTH their consent receipt
/// is `status: "active"` with `"voice"` in scope AND the hash of their
/// consent artifact on disk still matches the receipt, AND their
/// enrollment is `status: "active"`. This is the same live check the
/// sidecar re-runs on every synthesis call -- the picker never grants a
/// voice the synthesis call would itself refuse, and never infers
/// availability from a cached or assumed state. Tyler-specific defaulting
/// (brief: "Tyler as default, subject to valid consent/enrollment") is a
/// UI-layer choice over this same list, not special-cased here -- every
/// future enrolled presenter goes through the identical check.
#[tauri::command]
pub fn pptx_video_list_voices() -> Result<Vec<VoiceOption>, String> {
    let presenters_dir = narration_presenters_dir()?;
    Ok(list_voices_in_dir(&presenters_dir))
}

/// Pure directory-driven core of [`pptx_video_list_voices`], extracted so
/// tests can point it at a tempdir instead of mutating the real
/// `%LOCALAPPDATA%` (which this module has no injectable override for,
/// unlike [`SynthesisJobs::with_store_dir`]).
///
/// A missing presenter directory, or a presenter directory with no
/// `consent.json` AT ALL, is silently skipped (not a presenter yet —
/// not an error). Fix round 31 (P2, FR30 review): a `consent.json` that
/// EXISTS but cannot be read -- unreadable (permission/access error) or
/// not valid UTF-8, not merely absent -- used to be treated identically
/// to "no file at all" and silently dropped too; that is the gap this
/// round closes. It, and a `consent.json` that exists but fails to
/// parse (bad JSON, or missing one of the fields still strictly
/// required below), are now both surfaced as an unavailable entry with
/// a loud `eprintln!`, a reason, and a display name that identifies the
/// presenter (the presenter id, never an empty string) -- the picker
/// tells the truth about why a presenter isn't selectable instead of
/// pretending they don't exist. A consent file that parses using the
/// newer fields' `#[serde(default)]` fallback (i.e. it predates
/// `display_name`/`recorded_at`/`reviewed_by`/`granted_at`/
/// `audit_events`) also gets a loud log, but is listed normally.
fn list_voices_in_dir(presenters_dir: &Path) -> Vec<VoiceOption> {
    let mut out = Vec::new();
    let entries = match std::fs::read_dir(presenters_dir) {
        Ok(e) => e,
        Err(_) => return out, // no narration root yet => no voices yet, not an error
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let presenter_id = match path.file_name().and_then(|n| n.to_str()) {
            Some(s) => s.to_string(),
            None => continue,
        };
        if validate_id_component("presenter_id", &presenter_id).is_err() {
            // A directory name that could not itself have been created by
            // this module's own validated writes (or the sidecar's,
            // which uses the same rule) is not a presenter we trust —
            // skip it rather than risk evaluating consent for an
            // unvalidated identity.
            continue;
        }
        let consent_path = path.join("consent.json");
        let consent_text = match std::fs::read_to_string(&consent_path) {
            Ok(s) => s,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                continue; // no consent receipt at all => not a presenter yet, not listed
            }
            Err(e) => {
                // Fix round 31 (P2): a consent file that EXISTS but could
                // not be read at all (invalid UTF-8, permission/access
                // error) must not vanish the same way a genuinely
                // missing file does -- surface it exactly like a parse
                // failure below, naming the presenter rather than an
                // empty display name.
                eprintln!(
                    "pptx narration: presenter {presenter_id} has a consent.json that exists \
                     but could not be read ({e}); listing as unavailable instead of silently \
                     omitting it"
                );
                out.push(VoiceOption {
                    presenter_id: presenter_id.clone(),
                    display_name: presenter_id,
                    available: false,
                    unavailable_reason: Some(format!("consent record unreadable: {e}")),
                });
                continue;
            }
        };
        let consent: ConsentReceipt = match serde_json::from_str(&consent_text) {
            Ok(c) => c,
            Err(e) => {
                // Fix round 30 (P1): a consent file that exists but cannot
                // be parsed used to vanish from the list via a silent
                // `.ok()` skip — the exact defect this round closes.
                eprintln!(
                    "pptx narration: presenter {presenter_id} has a consent.json that could not \
                     be read ({e}); listing as unavailable instead of silently omitting it"
                );
                out.push(VoiceOption {
                    presenter_id: presenter_id.clone(),
                    display_name: presenter_id,
                    available: false,
                    unavailable_reason: Some(format!("consent record malformed: {e}")),
                });
                continue;
            }
        };
        // Fix round 31 (P2): all FIVE `#[serde(default)]` fields the
        // FR30 P1 fix added to `ConsentReceipt` (display_name,
        // recorded_at, reviewed_by, granted_at, audit_events) -- the
        // prior warning checked only three of them, so a receipt
        // defaulting ONLY `display_name` and/or `reviewed_by` (and
        // genuinely carrying the other three) predated the current
        // schema just as much, silently, with no log at all.
        if consent_predates_current_schema(&consent) {
            eprintln!(
                "pptx narration: presenter {presenter_id} consent.json predates the current \
                 consent schema (missing display_name/recorded_at/reviewed_by/granted_at/\
                 audit_events) -- loading with legacy-tolerant defaults; re-issue consent under \
                 the current schema when practical"
            );
        }
        let display_name = if consent.display_name.is_empty() {
            presenter_id.clone()
        } else {
            consent.display_name.clone()
        };
        let (available, reason) = evaluate_voice_availability(&path, &consent);
        out.push(VoiceOption {
            presenter_id,
            display_name,
            available,
            unavailable_reason: reason,
        });
    }
    // Stable order for the UI: presenter_id, ascending.
    out.sort_by(|a, b| a.presenter_id.cmp(&b.presenter_id));
    out
}

/// True when `consent` only parsed via one or more of `ConsentReceipt`'s
/// five `#[serde(default)]` fields (`display_name`, `recorded_at`,
/// `reviewed_by`, `granted_at`, `audit_events`) -- i.e. the receipt on
/// disk predates the current consent schema. Fix round 31 (P2, FR30
/// review): extracted as its own predicate, checking ALL FIVE fields,
/// so this claim is directly testable rather than only observable via
/// an `eprintln!` the FR30 version left three of the five fields out
/// of.
fn consent_predates_current_schema(consent: &ConsentReceipt) -> bool {
    consent.display_name.is_empty()
        || consent.recorded_at.is_empty()
        || consent.reviewed_by.is_empty()
        || consent.granted_at.is_empty()
        || consent.audit_events.is_empty()
}

fn evaluate_voice_availability(
    presenter_dir: &Path,
    consent: &ConsentReceipt,
) -> (bool, Option<String>) {
    if consent.status != "active" {
        return (false, Some("consent not active".to_string()));
    }
    if !consent.scope.iter().any(|s| s == "voice") {
        return (false, Some("consent scope does not include voice".to_string()));
    }
    let artifact_path = {
        let p = Path::new(&consent.consent_artifact_path);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            presenter_dir.join(p)
        }
    };
    match std::fs::read(&artifact_path) {
        Ok(bytes) => {
            use sha2::{Digest, Sha256};
            let mut hasher = Sha256::new();
            hasher.update(&bytes);
            let hex = format!("{:x}", hasher.finalize());
            if hex != consent.artifact_sha256 {
                return (false, Some("consent artifact hash mismatch".to_string()));
            }
        }
        Err(_) => return (false, Some("consent artifact unreadable".to_string())),
    }
    let enrollment_path = presenter_dir.join("enrollment.json");
    let enrollment: Option<VoiceEnrollment> = std::fs::read_to_string(&enrollment_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    match enrollment {
        Some(e) if e.status == "active" => {
            // #872 fix-forward: "active" status alone is not
            // availability. The voice is available for NEW synthesis
            // only when the shared enrollment-artifact identity
            // contract captures cleanly (active Chatterbox enrollment
            // declaring exactly the contained conditionals.pt with a
            // recorded digest matching its bytes). A legacy /
            // wrong-engine / mismatched record lists as unavailable
            // with the store's re-enroll disposition instead of
            // offering a voice synthesis would refuse.
            let presenter_id = presenter_dir
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("");
            let root = presenter_dir
                .parent()
                .and_then(|presenters| presenters.parent());
            match root {
                Some(root) => {
                    match forge_capture_core::managed_output_store::capture_authorization(
                        root,
                        presenter_id,
                    ) {
                        Ok(_) => (true, None),
                        Err(reason) => (false, Some(reason)),
                    }
                }
                None => (
                    false,
                    Some("enrollment identity cannot be verified".to_string()),
                ),
            }
        }
        Some(_) => (false, Some("enrollment not active".to_string())),
        None => (false, Some("not yet enrolled".to_string())),
    }
}

/// Fix round 4 (P1.3 residual): how long the final collection point will
/// wait for a reader thread before giving up on it. `kill()`ing the
/// immediate child does not close its stdout/stderr pipe if a descendant
/// process inherited the same handle and is still alive -- the reader
/// thread's blocking `read()` then never sees EOF, and a plain
/// `JoinHandle::join()` would hang this whole Tauri command forever.
/// Rust has no safe way to force a blocked OS thread to stop, so this
/// bounds the WAIT, not the thread itself: a thread that outlives the
/// bound is left to finish on its own time (harmless; it only ever holds
/// a Vec<u8> buffer) while the command proceeds with a conservative
/// failure instead of hanging.
const READER_JOIN_BOUND: Duration = Duration::from_secs(5);

/// Waits for `handle` to finish, but no longer than `bound`. Uses a
/// forwarding thread + channel rather than polling `JoinHandle` directly
/// (the standard library offers no non-blocking/timed join), so the
/// timeout applies to the WAIT, never to the underlying thread.
/// Test-only since fix round 12: production draining moved into
/// `OwnedProcess` (which has its own `join_bounded`); this copy
/// survives only for the two timing tests below.
#[cfg(test)]
fn join_bounded<T: Send + 'static>(
    handle: std::thread::JoinHandle<T>,
    bound: Duration,
) -> Result<T, &'static str> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(handle.join());
    });
    match rx.recv_timeout(bound) {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(_)) => Err("reader thread panicked"),
        Err(_) => Err("reader thread did not finish within the join bound"),
    }
}

/// Synthesize one PPTX narration step. Reserves a unique `attempt_id`
/// atomically before spawning anything (a second concurrent request for
/// the same `step_id` is rejected, never silently superseding the first),
/// emits `pptx-synthesis-started` with that id so the UI can target a
/// precise cancel, then runs the actual spawn/poll/reap on a blocking
/// worker thread so this async command's own await point lets a
/// concurrent `pptx_video_cancel_synthesis_step` call actually interleave
/// and kill the child while synthesis is still running. The sidecar
/// re-verifies consent and enrollment itself before any model work and
/// again immediately before publishing — this function does not
/// duplicate either check, only surfaces the result.
#[tauri::command]
pub async fn pptx_video_synthesize_step(
    dto: SynthesizeStepDto,
    app: tauri::AppHandle,
    jobs: tauri::State<'_, SynthesisJobs>,
) -> Result<SynthesizeStepResult, String> {
    if dto.text.trim().is_empty() {
        return Err("text must not be empty".to_string());
    }
    let project_id = validate_id_component("project_id", &dto.project_id)?;
    let step_id = validate_id_component("step_id", &dto.step_id)?;
    let presenter_id = validate_id_component("presenter_id", &dto.presenter_id)?;
    // Fix round 4 (P1.1 residual): verify real project/step membership
    // against the actual authoritative project store BEFORE reserving an
    // attempt or creating any cache directory -- a syntactically-valid but
    // nonexistent/unowned (project_id, step_id) pair is rejected here, not
    // silently accepted as any caller's to use.
    verify_project_owns_step(&project_id, &step_id)?;

    let attempt_id = new_attempt_id();
    let out_wav = resolve_attempt_wav_path(&project_id, &step_id, &attempt_id)?;
    // Fix round 3 (P1.3 residual): keyed by (project_id, step_id), not
    // step_id alone — two different projects sharing a step id (e.g.
    // both calling it "slide-2") must never collide or block each other.
    let key: JobKey = (project_id.clone(), step_id.clone());

    let jobs_arc = jobs.0.clone();
    let store_arc = jobs.1.clone();
    try_reserve(
        &jobs_arc,
        &store_arc,
        &key,
        &attempt_id,
        &presenter_id,
        &dto.request_token,
    )?;
    // Emitted BEFORE spawning the child: even a slow spawn (unlikely, but
    // never assumed) cannot delay the UI learning the id it needs to
    // cancel precisely.
    let _ = app.emit(
        "pptx-synthesis-started",
        SynthesisStartedEvent {
            project_id: project_id.clone(),
            step_id: step_id.clone(),
            attempt_id: attempt_id.clone(),
            request_token: dto.request_token.clone(),
        },
    );

    let text = dto.text.clone();
    let key_for_task = key.clone();
    let attempt_id_for_task = attempt_id.clone();
    let request_token_for_task = dto.request_token.clone();
    let out_wav_for_task = out_wav.clone();

    let join = tauri::async_runtime::spawn_blocking(move || {
        run_synthesis_blocking(
            jobs_arc,
            store_arc,
            key_for_task,
            attempt_id_for_task,
            request_token_for_task,
            presenter_id,
            text,
            out_wav_for_task,
        )
    })
    .await;

    // Fix round 3 (P1.4 residual): this no longer blindly overwrites
    // `result.presenter_id` with the requested id -- `parse_sidecar_result`
    // now validates the sidecar's claimed presenter against exactly this
    // requested id itself and fails the attempt on any mismatch, so by
    // the time a result reaches here `presenter_id` is either genuinely
    // confirmed (on an "ok" status) or correctly `None` (failed/cancelled).
    // Overwriting it here would have concealed exactly the kind of
    // mismatch this validation exists to catch.
    match join {
        Ok(result) => Ok(result),
        Err(e) => Err(format!("synthesis worker thread panicked: {e}")),
    }
}

/// The actual spawn/drain/poll/reap/parse sequence, run on a blocking
/// worker thread so the async command above can stay responsive to a
/// concurrent cancel. Always settles this attempt's own slot before
/// returning, on every path (success, failure, timeout, or
/// cancellation) — the worker transfers `Running` into a
/// `Finalizing` marker before proof and `finish_synthesis` removes
/// it only after proof (or transitions it to retained uncertainty on
/// failure); no exit path ever leaves a stale entry behind.
fn run_synthesis_blocking(
    jobs: Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: Arc<Mutex<SynthesisDurableStore>>,
    key: JobKey,
    attempt_id: String,
    request_token: String,
    presenter_id: String,
    text: String,
    out_wav: PathBuf,
) -> SynthesizeStepResult {
    // Fix round 12: the sidecar is launched as an `OwnedProcess` — a
    // Windows Job Object with kill-on-close / explicit job termination
    // — not a bare `std::process::Command`. The child is created
    // suspended, assigned to the job, then resumed, so it can never
    // spawn a descendant before ownership is established. If the
    // exact attempt was already cancelled, the pre-resume check
    // refuses the launch outright (cancel-before-publication).
    let identity = AttemptIdentity::new(
        key.0.clone(),
        key.1.clone(),
        attempt_id.clone(),
        request_token.clone(),
    );
    let spec = LaunchSpec::new(
        PathBuf::from(VENV_PYTHON),
        vec![
            OsString::from(SIDECAR_SCRIPT),
            OsString::from("--synthesize-text"),
            OsString::from("--presenter-id"),
            OsString::from(presenter_id.clone()),
            OsString::from("--text"),
            OsString::from(text.clone()),
            OsString::from("--out-wav"),
            OsString::from(out_wav.clone()),
            OsString::from("--attempt-id"),
            OsString::from(attempt_id.clone()),
        ],
    );
    // Pre-resume cancellation check: refuses the launch when this
    // exact attempt was already cancelled. Runs while the worker
    // holds NO lock (the launch happens before install), so it can
    // briefly take the jobs mutex without deadlocking.
    let jobs_for_cancel_check = jobs.clone();
    let key_for_cancel_check = key.clone();
    let attempt_id_for_cancel_check = attempt_id.clone();
    let pre_resume_cancelled = move || {
        let guard = jobs_for_cancel_check.lock().unwrap();
        if let Some(slot) = guard.get(&key_for_cancel_check) {
            if slot.attempt_id == attempt_id_for_cancel_check {
                return matches!(slot.state, SlotState::CancelRequested);
            }
        }
        false
    };
    let launch_deadline = Instant::now() + Deadlines::default().launch;
    let launched = match OwnedProcess::launch(
        identity,
        &spec,
        &pre_resume_cancelled,
        launch_deadline,
    ) {
        Ok(owned) => owned,
        // Fix round 13: the polarity is the shared contract's, not
        // FR12's inverted reading — `no_tree_proved: true` means the
        // launch provably left no tree behind (nothing spawned, or
        // the suspended child was verified dead), so an ordinary
        // failure frees the key; `false` is the uncertain case, and
        // the key stays blocked in `UncertainCleanup` (see
        // `handle_launch_failure`).
        Err(failure) => {
            return handle_launch_failure(
                &jobs,
                &store,
                &key,
                &attempt_id,
                &presenter_id,
                &request_token,
                failure,
            );
        }
    };

    // Install the owned process for ownership/cancellation, and
    // check whether a cancel already raced in while this attempt was
    // only `Reserved`. Termination always happens OUTSIDE the lock
    // (never hold the map mutex across kill/wait); on an unproved
    // termination the key stays blocked in `UncertainCleanup`
    // instead of reporting a clean cancel/failure (see
    // `install_launched`). On `Proceed` the owned process is
    // installed as `Running` and the poll loop below observes it
    // through the slot.
    if let InstallOutcome::Terminal(result) = install_launched(
        &jobs,
        &store,
        &key,
        &attempt_id,
        &presenter_id,
        &request_token,
        launched,
    ) {
        return result;
    }

    let start = Instant::now();
    // Fix round 3 (P1.3 residual): every terminal observation below
    // removes this attempt's own slot INSIDE the same lock acquisition
    // that made the observation, so there is no gap in which a
    // concurrent cancel could act on a slot whose child has already
    // exited (or vice versa). Every removal is also conditional on
    // `s.attempt_id == attempt_id`, including the timeout branch, which
    // previously removed unconditionally and could delete a newer
    // attempt's reservation if a cancel+retry raced in during the same
    // timeout window.
    // Fix round 12: the loop observes via `try_wait_exit` (an exit
    // code, not a `Child` status) and takes the `OwnedProcess` out of
    // the slot in the same acquisition — termination always happens
    // OUTSIDE the lock, on the taken value.
    // Fix round 13: the loop also observes the `Cancelling` marker
    // (a cancel/shutdown is mid-termination — wait for it to settle,
    // never report over it) and `UncertainCleanup` (tree cleanup
    // unproved — no terminal result may be emitted over it).
    let mut owned: Option<OwnedProcess> = None;
    let mut cancelling_since: Option<Instant> = None;
    let mut blocked_uncertain = false;
    let exit_status: Option<Result<i32, String>> = loop {
        let mut guard = jobs.lock().unwrap();
        // Observe first (this borrow ends before any mutation below).
        let observed = match guard.get(&key) {
            Some(slot) if slot.attempt_id == attempt_id => match &slot.state {
                SlotState::Running(process) => match process.try_wait_exit() {
                    Some(code) => Observed::Exited(code),
                    None => Observed::Running,
                },
                SlotState::CancelRequested => Observed::Cancelled,
                SlotState::Reserved => Observed::Reserved,
                SlotState::Cancelling => Observed::Cancelling,
                SlotState::Finalizing => Observed::Finalizing,
                SlotState::UncertainCleanup(_) => Observed::Uncertain,
            },
            _ => Observed::Gone,
        };
        match observed {
            Observed::Exited(code) => {
                // Fix round 14: transfer the `Running` ownership
                // under the mutex into a `Finalizing` marker in
                // THIS SAME lock acquisition, so a concurrent
                // cancel can never take it from under us after we
                // observed the exit — and a concurrent request can
                // never reserve the key while proof runs. The
                // marker is settled by `finish_synthesis` below.
                owned = take_for_finalizing(&mut guard, &key, &attempt_id);
                drop(guard);
                break Some(Ok(code));
            }
            Observed::Running => {
                cancelling_since = None;
                if start.elapsed() > SYNTHESIS_TIMEOUT {
                    // Fix round 14: same handoff as the exit path —
                    // the key stays blocked in `Finalizing` while
                    // the timeout termination and proof run.
                    let taken = take_for_finalizing(&mut guard, &key, &attempt_id);
                    drop(guard);
                    // Terminate the owned tree OUTSIDE the lock.
                    // The late-publish reconciliation for a timeout
                    // (the sidecar may have renamed the WAV an
                    // instant before the termination landed) happens
                    // in `finish_synthesis` below — and is refused
                    // there whenever the tree is unproved.
                    if let Some(mut process) = taken {
                        match process.terminate_and_reap(Deadlines::default().terminate) {
                            Ok(_) => process.mark_finalized(),
                            Err(e) => eprintln!(
                                "pptx narration: failed to terminate timed-out sidecar tree \
                                 (attempt {attempt_id}): {e}"
                            ),
                        }
                        owned = Some(process);
                    }
                    break Some(Err(format!(
                        "synthesis exceeded {SYNTHESIS_TIMEOUT:?}"
                    )));
                }
                drop(guard);
                std::thread::sleep(Duration::from_millis(150));
            }
            Observed::Cancelling => {
                // A cancel/shutdown owns termination and is still
                // working: wait for the marker to settle (proved =
                // marker removed, unproved = uncertain record).
                // Bounded: a marker that never settles means the
                // cancelling caller is gone — keep the key blocked
                // rather than waiting forever.
                let since = *cancelling_since.get_or_insert_with(Instant::now);
                if since.elapsed() > CANCELLING_SETTLE_BOUND {
                    drop(guard);
                    // Fix round 14: the transition also persists
                    // the uncertainty durably. When it reports the
                    // marker already settled under us, the canceller
                    // proved the tree dead — do not claim uncertainty.
                    // Fix round 17: a failed proof claim also
                    // keeps the key blocked — the marker stays in
                    // place and its owner is still live.
                    match transition_marker_to_uncertain(
                        &jobs,
                        &store,
                        &key,
                        &attempt_id,
                        "cancellation did not settle within the termination bound; \
                         the cancelling caller still holds the tree",
                    ) {
                        MarkerTransition::Converted | MarkerTransition::ClaimFailed => {
                            blocked_uncertain = true;
                        }
                        MarkerTransition::AlreadySettled => {}
                    }
                    break None;
                }
                drop(guard);
                std::thread::sleep(Duration::from_millis(150));
            }
            Observed::Finalizing => {
                // Defensive (fix round 14): the worker installs the
                // `Finalizing` marker and leaves the loop, so it
                // never observes its own marker — but no path ever
                // reports over a finalization still in flight.
                // Bounded wait, then keep the key blocked.
                let since = *cancelling_since.get_or_insert_with(Instant::now);
                if since.elapsed() > CANCELLING_SETTLE_BOUND {
                    drop(guard);
                    // Fix round 17: a failed proof claim also
                    // keeps the key blocked — the marker stays in
                    // place and its owner is still live.
                    match transition_marker_to_uncertain(
                        &jobs,
                        &store,
                        &key,
                        &attempt_id,
                        "finalization did not settle within the termination bound; \
                         the worker still holds the tree",
                    ) {
                        MarkerTransition::Converted | MarkerTransition::ClaimFailed => {
                            blocked_uncertain = true;
                        }
                        MarkerTransition::AlreadySettled => {}
                    }
                    break None;
                }
                drop(guard);
                std::thread::sleep(Duration::from_millis(150));
            }
            Observed::Uncertain => {
                // The tree is unproved and the key is blocked — no
                // terminal result may be emitted over this attempt.
                blocked_uncertain = true;
                drop(guard);
                break None;
            }
            Observed::Cancelled | Observed::Gone => {
                // Removed or superseded under us — treat as cancelled;
                // nothing left for us to reap here (whoever removed it
                // is responsible for the tree, see cancel's own
                // termination). With the fix-round-13 `Cancelling`
                // marker, `Gone` now means the canceller removed the
                // marker only after proving the tree dead.
                drop(guard);
                break None;
            }
            Observed::Reserved => unreachable!("already transitioned to Running above"),
        }
    };

    // Any removal that still needed to happen (the `None` breaks above,
    // where ownership was already someone else's) is a safe no-op here:
    // `remove_slot` only removes a slot whose attempt_id still matches
    // ours, and the Ok/Err paths above already transferred their own
    // slot to `Finalizing` inline (settled by `finish_synthesis`
    // below). It never removes a `Cancelling` marker, a `Finalizing`
    // marker, or a blocking `UncertainCleanup` record (fix rounds
    // 13–14).
    remove_slot(&jobs, &key, &attempt_id);

    // The worker owns the readers only when it took the owned process
    // out of the slot itself (normal exit / timeout). On the
    // cancel/shutdown paths someone else took it — they own
    // termination and the readers, so there is nothing to join here.
    // Tree proof, reader drain, and the terminal decision all live in
    // `finish_synthesis`: a late publication is never consumed over
    // an unproved tree (fix round 13).
    finish_synthesis(
        &jobs,
        &store,
        &key,
        &attempt_id,
        &presenter_id,
        &request_token,
        &out_wav,
        exit_status,
        blocked_uncertain,
        owned,
    )
}

fn remove_slot(jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>, key: &JobKey, attempt_id: &str) {
    let mut guard = jobs.lock().unwrap();
    if let Some(slot) = guard.get(key) {
        // Fix rounds 13–14: never remove a `Cancelling` marker, a
        // `Finalizing` marker, or a blocking `UncertainCleanup`
        // record — those belong to a canceller's in-flight
        // termination, the worker's in-flight proof, or a blocked
        // key, and only their owner may settle them.
        if slot.attempt_id == attempt_id
            && !matches!(
                slot.state,
                SlotState::Cancelling
                    | SlotState::Finalizing
                    | SlotState::UncertainCleanup(_)
            )
        {
            guard.remove(key);
        }
        // else: a different (newer) attempt now owns this key —
        // never remove someone else's slot.
    }
}

/// Install (or replace) a blocking `UncertainCleanup` slot for this
/// exact attempt (fix round 13). Only touches a slot this attempt
/// owns (matching attempt_id) or an empty key; a different (newer)
/// attempt's slot is never clobbered — in that case the evidence's
/// owner drops here, and its Job Object kill-on-close is the crash
/// backstop (not proof). Fix round 14: the uncertainty is persisted
/// durably FIRST, so the refusal branch no longer loses the record
/// — the durable record survives and blocks the key on restart (and
/// via the durable-blocked index) until proof or typed operator
/// recovery.
fn install_uncertain(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
    key: &JobKey,
    attempt_id: &str,
    evidence: UncertainEvidence,
) {
    // Fix round 16: when the attempt was already terminally
    // decided by another party, there is nothing to block — do NOT
    // install an in-memory uncertain record over the terminal
    // decision (it would re-block a key the durable record just
    // freed).
    match persist_uncertain_record(
        store,
        &AttemptIdentity::new(
            key.0.clone(),
            key.1.clone(),
            attempt_id,
            evidence.request_token.clone(),
        ),
        &evidence.reason,
    ) {
        Ok(false) => {
            eprintln!(
                "pptx narration: attempt {attempt_id} was already terminally decided by \
                 another party; not installing an uncertain-cleanup record over it"
            );
            return;
        }
        Ok(true) => {}
        Err(e) => {
            // Fix round 15: this is no longer a silent downgrade to
            // session-only protection — the prelaunch "reserved" record
            // committed at reservation still blocks the key durably on
            // restart, so a failed uncertainty append cannot lose the
            // block. The in-memory record still holds for this session,
            // and the failure is loud (and in `last_write_error`) so an
            // operator can see the store is unhealthy.
            eprintln!(
                "pptx narration: could not persist uncertain-cleanup record for attempt \
                 {attempt_id}: {e}; the prelaunch record still blocks the key durably, \
                 and it stays blocked in memory for this session"
            );
        }
    }
    install_uncertain_in_memory(jobs, key, attempt_id, evidence);
}

/// The in-memory half of `install_uncertain` (fix round 14): the
/// durable persist above already ran. Only called through
/// `install_uncertain`, except by `settle_finalizing_uncertain`,
/// which persists once itself and then installs here.
fn install_uncertain_in_memory(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    key: &JobKey,
    attempt_id: &str,
    evidence: UncertainEvidence,
) {
    let mut guard = jobs.lock().unwrap();
    match guard.get(key) {
        Some(slot) if slot.attempt_id == attempt_id => {
            guard.insert(
                key.clone(),
                Slot {
                    attempt_id: attempt_id.to_string(),
                    presenter_id: evidence.presenter_id.clone(),
                    request_token: evidence.request_token.clone(),
                    state: SlotState::UncertainCleanup(evidence),
                },
            );
        }
        None => {
            guard.insert(
                key.clone(),
                Slot {
                    attempt_id: attempt_id.to_string(),
                    presenter_id: evidence.presenter_id.clone(),
                    request_token: evidence.request_token.clone(),
                    state: SlotState::UncertainCleanup(evidence),
                },
            );
        }
        Some(slot) => {
            eprintln!(
                "pptx narration: refusing to install an uncertain-cleanup record for \
                 attempt {attempt_id}: key {key:?} is owned by a different attempt {}",
                slot.attempt_id
            );
        }
    }
}

/// Transfer `Running` ownership under the mutex into a
/// `Finalizing` marker (fix round 14): the worker's exit/timeout
/// handoff. The caller holds the jobs-map lock across this call;
/// the observation and the transfer happen in the same acquisition,
/// so no concurrent cancel can take the owner between them and no
/// concurrent request can reserve the key while proof runs. The
/// marker keeps the attempt's presenter/request token. Returns the
/// taken owner, or `None` when the slot is not `Running` for this
/// exact attempt (defensive — the caller observed `Running` under
/// the same lock, so this only fires if the state moved
/// unexpectedly).
fn take_for_finalizing(
    guard: &mut std::sync::MutexGuard<'_, HashMap<JobKey, Slot>>,
    key: &JobKey,
    attempt_id: &str,
) -> Option<OwnedProcess> {
    let Some(slot) = guard.get(key) else {
        return None;
    };
    if slot.attempt_id != attempt_id || !matches!(slot.state, SlotState::Running(_)) {
        return None;
    }
    let presenter_id = slot.presenter_id.clone();
    let request_token = slot.request_token.clone();
    // The state was just observed under this same lock, so the
    // remove below must yield the `Running` slot — anything else
    // is re-inserted untouched (defensive; unreachable in practice).
    match guard.remove(key) {
        Some(Slot {
            state: SlotState::Running(process),
            ..
        }) => {
            guard.insert(
                key.clone(),
                Slot {
                    attempt_id: attempt_id.to_string(),
                    presenter_id,
                    request_token,
                    state: SlotState::Finalizing,
                },
            );
            Some(process)
        }
        Some(other) => {
            guard.insert(key.clone(), other);
            None
        }
        None => None,
    }
}

/// The outcome of settling a `Finalizing` marker after proof
/// (fix round 16): `Settled` when this call committed the terminal
/// record and removed the marker; `NotPersisted` when the terminal
/// commit failed (the key stays blocked in retained uncertainty and
/// the caller must NOT report a clean result); `AlreadyDecided`
/// when another party already decided the attempt terminally (an
/// operator release, a reconcile, or another terminal commit) —
/// the caller must NOT report the clean result it computed, even
/// though the marker was removed (the durable terminal decision
/// governs).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FinalizeSettlement {
    Settled,
    NotPersisted,
    AlreadyDecided,
}

/// Settle the worker's `Finalizing` marker after proof (fix round
/// 14, durable-first in fix round 15): commit the proof-bound
/// terminal disposition FIRST, and remove the marker only after
/// that commit lands — never the reverse. The FR14 order removed
/// the in-memory record and only then tried to release the durable
/// one, so a failed durable write left the key free in memory over
/// an unrecorded terminal disposition. Returns `Settled` when the
/// terminal record committed and the marker was removed;
/// `NotPersisted` when the commit failed — the key then stays
/// blocked in retained uncertainty (the owner is retained when the
/// worker still holds it, so a later reconciliation can re-prove),
/// and the caller must NOT report the clean result it computed.
/// `AlreadyDecided` when another party already decided the attempt
/// terminally — the marker is removed (the durable terminal
/// decision governs, so this process must not keep blocking the
/// key over a decided attempt) and the caller must still NOT
/// report the clean result it computed. When shutdown (or a
/// timed-out canceller wait) already replaced the marker with an
/// ownerless uncertain record for this same attempt, the worker's
/// proof settles that record too — the terminal record supersedes
/// it, so no separate durable release is needed. An uncertain
/// record WITH a retained owner is never removed here: someone
/// else owns that proof. A no-op when the slot is gone or belongs
/// to another attempt (the terminal record is still committed —
/// the attempt's own history must record its proved outcome even
/// when the slot already moved on). After the removal, a stale
/// uncertain record written after this terminal decision (a
/// shutdown sweep racing the proof) is released, so it cannot
/// re-block the key on restart.
fn settle_finalizing_proved(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
    key: &JobKey,
    attempt_id: &str,
    terminal: &TerminalDisposition,
    owner: Option<OwnedProcess>,
    presenter_id: &str,
    request_token: &str,
) -> FinalizeSettlement {
    let identity = AttemptIdentity::new(
        key.0.clone(),
        key.1.clone(),
        attempt_id,
        request_token,
    );
    let generation = match persist_terminal_record(store, &identity, terminal) {
        Ok(Some(generation)) => generation,
        Ok(None) => {
            // Fix round 16: another party already decided this
            // attempt terminally (an operator release, a
            // reconcile, or another terminal commit) — there is
            // nothing for this proof to commit. The durable
            // terminal decision governs: remove the marker so
            // this process does not keep blocking the key over a
            // decided attempt, and return `AlreadyDecided` so the
            // caller does NOT report the clean result it computed.
            {
                let mut guard = jobs.lock().unwrap();
                let settle = match guard.get(key) {
                    Some(slot) if slot.attempt_id == attempt_id => match &slot.state {
                        SlotState::Finalizing => true,
                        SlotState::UncertainCleanup(evidence) if evidence.owner.is_none() => {
                            true
                        }
                        _ => false,
                    },
                    _ => false,
                };
                if settle {
                    guard.remove(key);
                }
            }
            return FinalizeSettlement::AlreadyDecided;
        }
        Err(e) => {
            eprintln!(
                "pptx narration: proved finalization for attempt {attempt_id} could not persist \
                 its terminal record: {e}; the key stays blocked — the prelaunch record still \
                 blocks it durably"
            );
            match owner {
                Some(process) => settle_finalizing_uncertain(
                    jobs,
                    store,
                    key,
                    attempt_id,
                    process,
                    format!("terminal record could not be persisted: {e}"),
                    presenter_id,
                    request_token,
                ),
                None => install_uncertain(
                    jobs,
                    store,
                    key,
                    attempt_id,
                    UncertainEvidence {
                        owner: None,
                        reason: format!("terminal record could not be persisted: {e}"),
                        presenter_id: presenter_id.to_string(),
                        request_token: request_token.to_string(),
                        proof_owner_live: false,
                        release_claimed: false,
                    },
                ),
            }
            return FinalizeSettlement::NotPersisted;
        }
    };
    // Decide and act under one lock acquisition: a second
    // acquisition could race a newer attempt in.
    {
        let mut guard = jobs.lock().unwrap();
        let settle = match guard.get(key) {
            Some(slot) if slot.attempt_id == attempt_id => match &slot.state {
                SlotState::Finalizing => true,
                SlotState::UncertainCleanup(evidence) if evidence.owner.is_none() => true,
                _ => false,
            },
            _ => false,
        };
        if settle {
            guard.remove(key);
        }
    }
    release_stale_uncertain_after_terminal(store, &identity, generation);
    FinalizeSettlement::Settled
}

/// Settle the worker's `Finalizing` marker on failed proof (fix
/// round 14): atomically transition it to retained uncertainty with
/// the owner, never releasing the key over an unproved tree. The
/// uncertainty is persisted durably FIRST (so the record survives
/// even when the in-memory slot is gone or owned by a newer
/// attempt). When the marker was already replaced by an ownerless
/// uncertain record for this same attempt (shutdown recorded it
/// while the worker was proving), the record is upgraded with the
/// retained owner. Otherwise — slot gone, or a newer attempt owns
/// the key — the in-memory install falls back to
/// `install_uncertain_in_memory`, which refuses to clobber a newer
/// attempt; the durable record is what blocks the key then.
#[allow(clippy::too_many_arguments)]
fn settle_finalizing_uncertain(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
    key: &JobKey,
    attempt_id: &str,
    owner: OwnedProcess,
    reason: String,
    presenter_id: &str,
    request_token: &str,
) {
    // Fix round 16: when the attempt was already terminally
    // decided by another party, there is nothing to block — do NOT
    // install retained uncertainty over the terminal decision. The
    // owner drops here (kill-on-close); the durable terminal
    // record governs.
    match persist_uncertain_record(
        store,
        &AttemptIdentity::new(
            key.0.clone(),
            key.1.clone(),
            attempt_id,
            request_token,
        ),
        &reason,
    ) {
        Ok(false) => {
            eprintln!(
                "pptx narration: attempt {attempt_id} was already terminally decided by \
                 another party; not settling it into retained uncertainty"
            );
            return;
        }
        Ok(true) => {}
        Err(e) => {
            // Fix round 15: the prelaunch "reserved" record committed
            // at reservation still blocks the key durably on restart,
            // so this failure cannot lose the block — it only means
            // the uncertainty itself is not durably recorded.
            eprintln!(
                "pptx narration: could not persist uncertain-cleanup record for attempt \
                 {attempt_id}: {e}; the prelaunch record still blocks the key durably, \
                 and it stays blocked in memory for this session"
            );
        }
    }
    let mut guard = jobs.lock().unwrap();
    let install = match guard.get(key) {
        Some(slot) if slot.attempt_id == attempt_id => matches!(
            slot.state,
            SlotState::Finalizing | SlotState::UncertainCleanup(_)
        ),
        _ => false,
    };
    if install {
        guard.insert(
            key.clone(),
            Slot {
                attempt_id: attempt_id.to_string(),
                presenter_id: presenter_id.to_string(),
                request_token: request_token.to_string(),
                state: SlotState::UncertainCleanup(UncertainEvidence {
                    owner: Some(owner),
                    reason,
                    presenter_id: presenter_id.to_string(),
                    request_token: request_token.to_string(),
                    proof_owner_live: false,
                    release_claimed: false,
                }),
            },
        );
        return;
    }
    drop(guard);
    install_uncertain_in_memory(
        jobs,
        key,
        attempt_id,
        UncertainEvidence {
            owner: Some(owner),
            reason,
            presenter_id: presenter_id.to_string(),
            request_token: request_token.to_string(),
            proof_owner_live: false,
            release_claimed: false,
        },
    );
}

/// True only when this exact attempt is in the blocking uncertain
/// state for this key.
fn slot_is_uncertain_for(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    key: &JobKey,
    attempt_id: &str,
) -> bool {
    let guard = jobs.lock().unwrap();
    matches!(
        guard.get(key),
        Some(slot) if slot.attempt_id == attempt_id
            && matches!(slot.state, SlotState::UncertainCleanup(_))
    )
}

/// Test-only proof gate (fix round 14): lets a test pause
/// `finish_synthesis` at the exact point where tree/reader proof
/// is about to start, assert the key stays blocked DURING proof,
/// and then release it. The gate tests take `GATE_TEST_LOCK` for
/// their whole body, so two gate tests can never arm it
/// concurrently (tests run in parallel in one process). Never
/// compiled into the shipped binary.
#[cfg(test)]
static PROOF_GATE: Mutex<Option<ProofGate>> = Mutex::new(None);

#[cfg(test)]
struct ProofGate {
    started: std::sync::mpsc::Sender<()>,
    release: std::sync::mpsc::Receiver<()>,
}

/// Test-only hook (fix round 14): when the proof gate is armed,
/// signal that proof is about to start and wait for the test to
/// release it. A test that arms the gate and never releases it
/// hangs this call for at most 60s (bounded, so a test bug cannot
/// hang the suite forever); on timeout proof proceeds.
#[cfg(test)]
fn wait_for_proof_gate() {
    let gate = PROOF_GATE.lock().unwrap().take();
    if let Some(gate) = gate {
        let _ = gate.started.send(());
        let _ = gate.release.recv_timeout(Duration::from_secs(60));
    }
}

/// Test-only reconcile gate (fix round 16): lets a test pause
/// `reconcile_synthesis_step` at the exact point where the durable
/// proof claim has committed but the owner has not yet left the
/// slot, attempt an operator release from a second instance, and
/// assert it is refused. The gate tests take `GATE_TEST_LOCK` for
/// their whole body, so two gate tests can never arm it
/// concurrently (tests run in parallel in one process). Never
/// compiled into the shipped binary.
#[cfg(test)]
static RECONCILE_GATE: Mutex<Option<ReconcileGate>> = Mutex::new(None);

#[cfg(test)]
struct ReconcileGate {
    started: std::sync::mpsc::Sender<()>,
    release: std::sync::mpsc::Receiver<()>,
}

/// Test-only hook (fix round 16): when the reconcile gate is
/// armed, signal that the claim committed and wait for the test to
/// release it. Bounded at 60s, like the proof gate, so a test bug
/// cannot hang the suite forever; on timeout reconciliation
/// proceeds.
#[cfg(test)]
fn wait_for_reconcile_gate() {
    let gate = RECONCILE_GATE.lock().unwrap().take();
    if let Some(gate) = gate {
        let _ = gate.started.send(());
        let _ = gate.release.recv_timeout(Duration::from_secs(60));
    }
}

/// Test-only: clear the injected proof fault on the owner retained
/// in an `UncertainCleanup` record, so a test can prove that
/// reconciliation releases the key once the fault clears (fix round
/// 13). The owner is otherwise unreachable after it is retained —
/// this is the only handle a test has to it. Never compiled into
/// the shipped binary.
#[cfg(test)]
fn clear_retained_proof_fault(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    key: &JobKey,
    attempt_id: &str,
) {
    let guard = jobs.lock().unwrap();
    if let Some(slot) = guard.get(key) {
        if slot.attempt_id == attempt_id {
            if let SlotState::UncertainCleanup(evidence) = &slot.state {
                if let Some(owner) = &evidence.owner {
                    owner.set_fail_proof(false);
                }
            }
        }
    }
}

/// Transition a `Cancelling` (or `Finalizing`) marker this worker
/// observed into a blocking ownerless uncertain record (fix round
/// 13, extended in fix round 14 to `Finalizing`): the owning caller
/// did not settle the marker within the bound, so the key stays
/// blocked with the reason on record. The caller still holds the
/// tree; when it eventually settles, its own remove-or-uncertain
/// step must not disturb this record. The uncertainty is persisted
/// durably first. Fix round 15: the converted record carries
/// `proof_owner_live` — the marker's owner is still operating on
/// the tree outside the slot, so operator release is refused until
/// that owner settles — and when the attempt is already terminally
/// decided (a terminal record is the latest), nothing is persisted
/// or converted at all: the owner already committed its
/// disposition, and no stale uncertainty may be written over it.
/// Outcome of `transition_marker_to_uncertain` (fix round 17):
/// the callers must treat `ClaimFailed` exactly like
/// `Converted` — the key stays blocked — because the marker is
/// still in place and its owner is still live; only
/// `AlreadySettled` means the owner settled the marker itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MarkerTransition {
    /// The marker was converted to an ownerless uncertain record
    /// (the durable proof claim landed first).
    Converted,
    /// The marker was already settled under us (proved, or
    /// unproved into an uncertain record) — nothing to convert.
    AlreadySettled,
    /// The durable proof claim could not be certified, so the
    /// marker was left in place (still locally owned and
    /// blocking) — fail closed. The caller must treat the key as
    /// blocked; a second process cannot release the attempt
    /// while this process is alive (the prelaunch record names
    /// the reserver — see `release_durable_record_inner`).
    ClaimFailed,
}

/// marker for this attempt was present (the owner settled it under
/// us — the caller must not claim uncertainty) or when the attempt
/// is already terminally decided. When the marker vanished between
/// the persist and the transition because the owner settled with
/// proof, the just-persisted record is released again, so the key
/// does not stay blocked over a proved-dead tree; when it vanished
/// into an uncertain record (the owner settled unproved), the
/// durable record is left in place — it agrees with the in-memory
/// record. Fix round 17 (P1.1): when the durable proof claim
/// cannot be certified, the marker is NOT converted — converting
/// it would leave the attempt releasable as ownerless (the
/// durable latest is still the prelaunch "reserved" record) while
/// this process still holds the live proof owner. The marker
/// stays, the owner settles it through its normal path, and the
/// caller is told the claim failed so it keeps the key blocked.
/// Returns a `MarkerTransition`: `Converted` when a marker was
/// transitioned, `AlreadySettled` when the owner settled it under
/// us (or the attempt was already terminally decided), and
/// `ClaimFailed` when the durable proof claim could not be
/// certified — the marker is left in place and the key stays
/// blocked.
fn transition_marker_to_uncertain(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
    key: &JobKey,
    attempt_id: &str,
    reason: &str,
) -> MarkerTransition {
    let request_token = {
        let guard = jobs.lock().unwrap();
        match guard.get(key) {
            Some(slot)
                if slot.attempt_id == attempt_id
                    && matches!(
                        slot.state,
                        SlotState::Cancelling | SlotState::Finalizing
                    ) =>
            {
                slot.request_token.clone()
            }
            _ => return MarkerTransition::AlreadySettled,
        }
    };
    let identity = AttemptIdentity::new(
        key.0.clone(),
        key.1.clone(),
        attempt_id,
        request_token,
    );
    // Fix round 16: claim the live proof owner durably BEFORE
    // converting the marker — the "proof_claimed" record IS the
    // durable record for this uncertainty, not an "uncertain" one:
    // a second Capture process restoring the store sees the claim
    // and refuses operator release while this process still holds
    // the live owner outside the slot. When the attempt was already
    // terminally decided, do NOT convert — return, the marker
    // stays, and the owner settles it. Fix round 17 (P1.1): on a
    // failed claim append, do NOT fall through to the in-memory
    // install below — the prelaunch record still blocks the key
    // durably on restart, but converting the marker would make
    // the attempt releasable as ownerless in another process
    // while this process still holds the live owner. Keep the
    // marker (a locally owned blocking state) and fail closed.
    match persist_proof_claim_record(store, &identity, reason) {
        Ok(false) => return MarkerTransition::AlreadySettled,
        Ok(true) => {}
        Err(e) => {
            eprintln!(
                "pptx narration: could not persist proof-claim record for attempt \
                 {attempt_id}: {e}; the marker stays in place and the key stays blocked"
            );
            return MarkerTransition::ClaimFailed;
        }
    }
    {
        let mut guard = jobs.lock().unwrap();
        if let Some(slot) = guard.get(key) {
            if slot.attempt_id == attempt_id
                && matches!(
                    slot.state,
                    SlotState::Cancelling | SlotState::Finalizing
                )
            {
                let presenter_id = slot.presenter_id.clone();
                let request_token = slot.request_token.clone();
                guard.insert(
                    key.clone(),
                    Slot {
                        attempt_id: attempt_id.to_string(),
                        presenter_id: presenter_id.clone(),
                        request_token: request_token.clone(),
                        state: SlotState::UncertainCleanup(UncertainEvidence {
                            owner: None,
                            reason: reason.to_string(),
                            presenter_id,
                            request_token,
                            // Fix round 15: the marker's owner is
                            // still live outside the slot — it
                            // holds the tree and will settle this
                            // record itself. Operator release is
                            // refused until it does.
                            proof_owner_live: true,
                            release_claimed: false,
                        }),
                    },
                );
                return MarkerTransition::Converted;
            }
            if slot.attempt_id == attempt_id
                && matches!(slot.state, SlotState::UncertainCleanup(_))
            {
                // The owner settled unproved under us — the key is
                // already blocked with the owner's record, and the
                // durable record just persisted agrees with it.
                return MarkerTransition::AlreadySettled;
            }
        }
    }
    // The marker is gone and no uncertain record replaced it: the
    // owner settled with proof under us. Release the proof-claim
    // record this call just persisted, so the key does not stay
    // blocked over a proved-dead tree.
    let _ = release_durable_record(
        store,
        &identity,
        "released_proved",
        "marker settled with proof while the uncertainty was being recorded; \
         releasing the just-written record",
    );
    MarkerTransition::AlreadySettled
}

/// The launch error arm of `run_synthesis_blocking` (fix round 13).
/// The shared contract's polarity — the opposite of FR12's reading —
/// is: `no_tree_proved: true` means the launch provably left no
/// tree behind (nothing spawned, or the suspended child was verified
/// dead), so an ordinary failure frees the key; `false` is the
/// uncertain case (the suspended child may still be alive, with no
/// job handle retained), so the key stays blocked in
/// `UncertainCleanup` and the failure says so. Either way there is
/// no silent fallback to single-process cancellation.
fn handle_launch_failure(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
    key: &JobKey,
    attempt_id: &str,
    presenter_id: &str,
    request_token: &str,
    failure: LaunchFailure,
) -> SynthesizeStepResult {
    if failure.no_tree_proved {
        // Fix round 15: the launch provably left no tree, so the
        // key is free — but only once the proved terminal
        // disposition is committed durably. Without it the
        // prelaunch "reserved" record would stay the latest record
        // and block the key on restart over a tree that was proved
        // empty. When the terminal commit itself fails, the key
        // stays blocked (the prelaunch record retains it) instead
        // of freeing over an unrecorded outcome.
        let identity = AttemptIdentity::new(
            key.0.clone(),
            key.1.clone(),
            attempt_id,
            request_token,
        );
        let terminal = TerminalDisposition::failed(format!(
            "cannot establish job ownership for the narration sidecar: {}",
            failure.error
        ));
        match persist_terminal_record(store, &identity, &terminal) {
            Ok(_) => {
                remove_slot(jobs, key, attempt_id);
                return failed_result(format!(
                    "cannot establish job ownership for the narration sidecar: {}",
                    failure.error
                ));
            }
            Err(e) => {
                eprintln!(
                    "pptx narration: proved-empty launch failure for attempt {attempt_id} could \
                     not persist its terminal record: {e}; the step stays blocked"
                );
                install_uncertain(
                    jobs,
                    store,
                    key,
                    attempt_id,
                    UncertainEvidence {
                        owner: None,
                        reason: format!(
                            "launch left no tree per the launch contract, but the terminal \
                             record could not be persisted: {e}"
                        ),
                        presenter_id: presenter_id.to_string(),
                        request_token: request_token.to_string(),
                        proof_owner_live: false,
                        release_claimed: false,
                    },
                );
                return failed_result(format!(
                    "cannot establish job ownership for the narration sidecar ({}) and the \
                     terminal record could not be persisted ({e}) — failing closed; the step \
                     is blocked for retry pending reconciliation; see the app log",
                    failure.error
                ));
            }
        }
    }
    eprintln!(
        "pptx narration: job ownership could not be established for attempt {attempt_id}: {}; \
         the launch cleanup could not be proved -- failing closed and blocking the step",
        failure.error
    );
    install_uncertain(
        jobs,
        store,
        key,
        attempt_id,
        UncertainEvidence {
            owner: None,
            reason: format!("launch cleanup unproved: {}", failure.error),
            presenter_id: presenter_id.to_string(),
            request_token: request_token.to_string(),
            proof_owner_live: false,
            release_claimed: false,
        },
    );
    failed_result(format!(
        "job ownership could not be established for the narration sidecar ({}) and the launch \
         cleanup could not be proved -- failing closed; the step is blocked for retry pending \
         reconciliation; see the app log",
        failure.error
    ))
}

/// Outcome of installing a just-launched owned process.
enum InstallOutcome {
    /// Installed as `Running`; the worker continues polling.
    Proceed,
    /// A terminal result the worker must return at once (a cancel
    /// raced in, or the reservation was lost).
    Terminal(SynthesizeStepResult),
}

/// The install block of `run_synthesis_blocking` (fix round 13):
/// install the launched tree as `Running`, or terminate it when a
/// cancel already raced in / the reservation is gone. The observation
/// and the install happen in ONE lock acquisition (fix round 3, P1.3
/// residual), so a cancel racing in cannot be overwritten by a
/// `Running` install. Termination always happens OUTSIDE the lock.
/// On an unproved termination the key stays blocked in
/// `UncertainCleanup` and the result is a failure naming the
/// uncertainty — never a clean cancel.
fn install_launched(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
    key: &JobKey,
    attempt_id: &str,
    presenter_id: &str,
    request_token: &str,
    launched: OwnedProcess,
) -> InstallOutcome {
    let mut guard = jobs.lock().unwrap();
    let install = match guard.get(key) {
        Some(slot) if slot.attempt_id == attempt_id => match &slot.state {
            SlotState::CancelRequested | SlotState::Cancelling => Install::CancelRequested,
            SlotState::Reserved => Install::Proceed,
            // Running / UncertainCleanup here means another owner
            // already settled this attempt — never overwrite a
            // blocking record or a live install (fix round 13).
            _ => Install::Gone,
        },
        _ => Install::Gone,
    };
    match install {
        Install::Proceed => {
            guard.insert(
                key.clone(),
                Slot {
                    attempt_id: attempt_id.to_string(),
                    presenter_id: presenter_id.to_string(),
                    request_token: request_token.to_string(),
                    state: SlotState::Running(launched),
                },
            );
            InstallOutcome::Proceed
        }
        Install::CancelRequested => {
            drop(guard);
            install_cancel_termination(
                jobs, store, key, attempt_id, presenter_id, request_token, launched,
            )
        }
        Install::Gone => {
            drop(guard);
            install_gone_termination(
                jobs, store, key, attempt_id, presenter_id, request_token, launched,
            )
        }
    }
}

/// Shared termination for the install-time cancel path (fix round 13):
/// terminate the just-launched tree outside the lock; on proof,
/// remove the slot and report the cancel; on failure, block the key
/// with the owner retained and report the uncertainty.
fn install_cancel_termination(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
    key: &JobKey,
    attempt_id: &str,
    presenter_id: &str,
    request_token: &str,
    launched: OwnedProcess,
) -> InstallOutcome {
    let mut launched = launched;
    match launched.terminate_and_reap(Deadlines::default().terminate) {
        Ok(_) => {
            launched.mark_finalized();
            // Fix round 15: the proved cancellation is committed
            // durably BEFORE the slot is released — without it the
            // prelaunch "reserved" record would stay the latest
            // record and block the key on restart over a tree that
            // was proved dead. When the commit itself fails, the
            // key stays blocked with the owner retained (the tree
            // is dead, so a later reconciliation can re-prove it
            // and release the key) instead of reporting a clean
            // cancel over an unrecorded outcome.
            let identity = AttemptIdentity::new(
                key.0.clone(),
                key.1.clone(),
                attempt_id,
                request_token,
            );
            match persist_terminal_record(
                store,
                &identity,
                &TerminalDisposition::cancelled(),
            ) {
                Ok(Some(_)) => {
                    remove_slot(jobs, key, attempt_id);
                    InstallOutcome::Terminal(cancelled_result())
                }
                Ok(None) => {
                    // Fix round 16: another party already decided
                    // this attempt terminally — do not report a
                    // clean cancel over that decision. The durable
                    // terminal decision governs, so the slot is
                    // removed; the result is a failure naming the
                    // race.
                    eprintln!(
                        "pptx narration: install-time cancel for attempt {attempt_id} proved the \
                         tree dead but the attempt was already decided terminally by another \
                         party; not reporting a clean cancel over that decision"
                    );
                    remove_slot(jobs, key, attempt_id);
                    InstallOutcome::Terminal(failed_result(
                        "cancellation proved the sidecar tree dead but the attempt was already \
                         decided terminally by another party; not reporting a clean cancel \
                         over that decision"
                            .to_string(),
                    ))
                }
                Err(e) => {
                    eprintln!(
                        "pptx narration: install-time cancel for attempt {attempt_id} proved the \
                         tree dead but could not persist its terminal record: {e}; the step \
                         stays blocked"
                    );
                    install_uncertain(
                        jobs,
                        store,
                        key,
                        attempt_id,
                        UncertainEvidence {
                            owner: Some(launched),
                            reason: format!(
                                "install-time cancel proved the tree dead, but the terminal \
                                 record could not be persisted: {e}"
                            ),
                            presenter_id: presenter_id.to_string(),
                            request_token: request_token.to_string(),
                            proof_owner_live: false,
                            release_claimed: false,
                        },
                    );
                    InstallOutcome::Terminal(failed_result(format!(
                        "cancellation proved the sidecar tree dead but the terminal record \
                         could not be persisted ({e}); the step is blocked for retry pending \
                         reconciliation"
                    )))
                }
            }
        }
        Err(e) => {
            eprintln!(
                "pptx narration: failed to terminate sidecar tree for cancelled \
                 attempt {attempt_id}: {e}"
            );
            install_uncertain(
                jobs,
                store,
                key,
                attempt_id,
                UncertainEvidence {
                    owner: Some(launched),
                    reason: format!("install-time cancel could not prove the tree dead: {e}"),
                    presenter_id: presenter_id.to_string(),
                    request_token: request_token.to_string(),
                    proof_owner_live: false,
                    release_claimed: false,
                },
            );
            InstallOutcome::Terminal(failed_result(format!(
                "cancellation could not prove the sidecar tree dead ({e}); the step is \
                 blocked for retry pending reconciliation"
            )))
        }
    }
}

/// Shared termination for the install-time lost-registration path
/// (fix round 13): our own reservation is gone — terminate the
/// just-launched tree outside the lock; on proof, report the lost
/// registration as a failure; on failure, block the key with the
/// owner retained (only if the key is free) and report the
/// uncertainty. Only this function (for this exact attempt_id) ever
/// inserts or removes its own slot except via a matching cancel, so
/// this should be unreachable in practice — fail safe rather than
/// assume.
fn install_gone_termination(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
    key: &JobKey,
    attempt_id: &str,
    presenter_id: &str,
    request_token: &str,
    launched: OwnedProcess,
) -> InstallOutcome {
    let mut launched = launched;
    match launched.terminate_and_reap(Deadlines::default().terminate) {
        Ok(_) => {
            launched.mark_finalized();
            // Fix round 15: same durable-first rule as the
            // install-time cancel — the proved failure is committed
            // before the attempt is reported, so the prelaunch
            // record cannot outlive the outcome and block the key
            // on restart. On a failed commit the owner is retained
            // (the tree is dead, so a later reconciliation can
            // re-prove it).
            let identity = AttemptIdentity::new(
                key.0.clone(),
                key.1.clone(),
                attempt_id,
                request_token,
            );
            let terminal =
                TerminalDisposition::failed("attempt registration lost unexpectedly".to_string());
            match persist_terminal_record(store, &identity, &terminal) {
                Ok(_) => InstallOutcome::Terminal(failed_result(
                    "attempt registration lost unexpectedly".to_string(),
                )),
                Err(e) => {
                    eprintln!(
                        "pptx narration: unregistered attempt {attempt_id} proved the tree dead \
                         but could not persist its terminal record: {e}; the step stays blocked"
                    );
                    install_uncertain(
                        jobs,
                        store,
                        key,
                        attempt_id,
                        UncertainEvidence {
                            owner: Some(launched),
                            reason: format!(
                                "reservation lost and the tree proved dead, but the terminal \
                                 record could not be persisted: {e}"
                            ),
                            presenter_id: presenter_id.to_string(),
                            request_token: request_token.to_string(),
                            proof_owner_live: false,
                            release_claimed: false,
                        },
                    );
                    InstallOutcome::Terminal(failed_result(format!(
                        "attempt registration lost unexpectedly, and the terminal record could \
                         not be persisted ({e}); the step is blocked for retry pending \
                         reconciliation"
                    )))
                }
            }
        }
        Err(e) => {
            eprintln!(
                "pptx narration: failed to terminate sidecar tree for \
                 unregistered attempt {attempt_id}: {e}"
            );
            install_uncertain(
                jobs,
                store,
                key,
                attempt_id,
                UncertainEvidence {
                    owner: Some(launched),
                    reason: format!("reservation lost and termination unproved: {e}"),
                    presenter_id: presenter_id.to_string(),
                    request_token: request_token.to_string(),
                    proof_owner_live: false,
                    release_claimed: false,
                },
            );
            InstallOutcome::Terminal(failed_result(format!(
                "attempt registration lost unexpectedly, and the sidecar tree \
                 could not be proved dead ({e}); the step is blocked for retry \
                 pending reconciliation"
            )))
        }
    }
}

/// The post-loop tail of `run_synthesis_blocking` (fix round 13):
/// tree proof, reader drain, and the terminal decision. The worker
/// owns the readers only when it took the owned process out of the
/// slot itself (normal exit / timeout); on the cancel/shutdown paths
/// `owned` is `None` and someone else owns termination.
///
/// Invariants (the FR12 verdict's residual): a late publication is
/// NEVER consumed over an unproved tree — whenever launch cleanup,
/// termination, reader drain, or tree-zero proof is uncertain, the
/// owner is retained in a blocking `UncertainCleanup` slot and the
/// result is a failure naming the uncertainty. `blocked_uncertain`
/// is set when the poll loop already observed the blocking state
/// (a canceller installed it, or a `Cancelling` marker timed out).
#[allow(clippy::too_many_arguments)]
fn finish_synthesis(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
    key: &JobKey,
    attempt_id: &str,
    presenter_id: &str,
    request_token: &str,
    out_wav: &Path,
    exit_status: Option<Result<i32, String>>,
    blocked_uncertain: bool,
    owned: Option<OwnedProcess>,
) -> SynthesizeStepResult {
    // The poll loop already observed a blocking uncertain state:
    // the tree is unproved and the key is blocked. Never emit a
    // terminal result over it — not even a cancel.
    if blocked_uncertain || slot_is_uncertain_for(jobs, key, attempt_id) {
        return failed_result(
            "the sidecar tree cleanup could not be proved; the step is blocked for retry \
             pending reconciliation"
                .to_string(),
        );
    }

    // Test-only proof gate (fix round 14): when armed, signal that
    // proof is about to start and wait for the test to release it,
    // so a test can assert the key stays blocked DURING proof.
    // Never compiled into the shipped binary.
    #[cfg(test)]
    wait_for_proof_gate();

    let mut owned = owned;
    let mut tree_uncertain = false;
    let mut reader_failure: Option<String> = None;
    let (stdout_bytes, stderr_bytes) = match owned.as_mut() {
        Some(process) => {
            // Normal exit: the direct child is gone, but a descendant
            // may still be alive — the tree is not proved dead until
            // the job is empty. Bounded drain, then terminate the
            // owned tree if anything lingers. (On the timeout path
            // the tree was already terminated above, so
            // `wait_tree_empty` returns at once.)
            match process.wait_tree_empty(Deadlines::default().drain) {
                Ok(_) => process.mark_finalized(),
                Err(_) => match process.terminate_and_reap(Deadlines::default().terminate) {
                    Ok(_) => process.mark_finalized(),
                    Err(e) => {
                        tree_uncertain = true;
                        eprintln!(
                            "pptx narration: sidecar exited but its process tree could not \
                             be proved dead (attempt {attempt_id}): {e}"
                        );
                    }
                },
            }
            // Fix round 4 (P1.3 residual): a reader thread that does
            // not finish within `READER_JOIN_BOUND` means we cannot
            // prove what the sidecar actually wrote. Report a
            // conservative, distinguishable failure rather than
            // either hanging this command forever or silently
            // treating a partial/absent capture as if it were the
            // complete, real output. Fix round 13: a stuck reader
            // also means a descendant may still hold the pipe, so
            // the tree is unproved — block the key, never consume a
            // late publication over it.
            match process.join_readers(READER_JOIN_BOUND) {
                Ok((stdout_outcome, stderr_outcome)) => {
                    // The retained-sentinel buffer only ever holds
                    // lines that were NOT already fully captured in
                    // `capped_log`, so concatenating the two can never
                    // double-count a sentinel line.
                    let mut stdout = stdout_outcome.capped_log;
                    stdout.extend_from_slice(&stdout_outcome.retained_sentinel);
                    (stdout, stderr_outcome.capped_log)
                }
                Err(e) => {
                    reader_failure = Some(format!("{e}"));
                    (Vec::new(), Vec::new())
                }
            }
        }
        None => (Vec::new(), Vec::new()),
    };

    // Reader drain unproved: block the key with the owner retained
    // and fail — never consume a late publication over it.
    if let Some(join_err) = reader_failure {
        if let Some(process) = owned.take() {
            settle_finalizing_uncertain(
                jobs,
                store,
                key,
                attempt_id,
                process,
                format!("reader drain unproved: {join_err}"),
                presenter_id,
                request_token,
            );
        }
        return failed_result(format!(
            "could not confirm the sidecar's captured output within the reader join bound \
             (a descendant process may still be holding its stdout/stderr pipe open after \
             the tree was terminated) -- treating as unresolved rather than guessing: {join_err}; \
             the step is blocked for retry pending reconciliation"
        ));
    }

    match exit_status {
        None => {
            // Cancelled or superseded under us. Same late-publish
            // reconciliation as the timeout path: a cancel's job
            // termination can still lose a race against the sidecar's
            // own atomic rename. The uncertain check above already
            // excluded the case where the canceller could not prove
            // the tree dead.
            if out_wav.is_file() {
                let reconciled = reconciled_late_publish_result(
                    out_wav,
                    attempt_id,
                    presenter_id,
                    &key.0,
                    &key.1,
                );
                if reconciled.status == "ok" {
                    // Fix round 15: the canceller already committed
                    // a "cancelled" terminal record for this
                    // attempt; the confirmed late publication
                    // supersedes it — but only when the superseding
                    // "succeeded" record itself commits. The tree
                    // was proved dead by the canceller, so a failed
                    // commit here does not leave a live tree — it
                    // leaves the durable record saying "cancelled"
                    // while the publication is real, so the result
                    // must say so rather than claim an unrecorded
                    // success, and the step stays free for retry.
                    let terminal =
                        TerminalDisposition::from_result(&reconciled, true);
                    let identity = AttemptIdentity::new(
                        key.0.clone(),
                        key.1.clone(),
                        attempt_id,
                        request_token,
                    );
                    match persist_terminal_record(store, &identity, &terminal) {
                        Ok(Some(_)) => reconciled,
                        Ok(None) => {
                            // Fix round 16: another party already
                            // decided this attempt terminally — do
                            // not report the clean late-publication
                            // result over that decision.
                            eprintln!(
                                "pptx narration: late publication confirmed for attempt \
                                 {attempt_id} but the attempt was already decided terminally by \
                                 another party; reporting a failure rather than an unrecorded \
                                 success"
                            );
                            failed_result(
                                "late publication confirmed but the attempt was already decided \
                                 terminally by another party; not reporting the success over \
                                 that decision"
                                    .to_string(),
                            )
                        }
                        Err(e) => {
                            eprintln!(
                                "pptx narration: late publication confirmed for attempt \
                                 {attempt_id} but its terminal record could not be persisted: \
                                 {e}; reporting a failure rather than an unrecorded success"
                            );
                            failed_result(format!(
                                "late publication confirmed but the terminal record could not \
                                 be persisted ({e}); the step is free for retry — the tree was \
                                 proved dead by the canceller"
                            ))
                        }
                    }
                } else {
                    reconciled
                }
            } else {
                cancelled_result()
            }
        }
        Some(Err(e)) => {
            // Timeout (the poll-error arm no longer exists:
            // `try_wait_exit` cannot fail). Fix round 13: when the
            // tree is unproved, never consume a late publication
            // over it — block the key and fail instead.
            if tree_uncertain {
                if let Some(process) = owned.take() {
                    settle_finalizing_uncertain(
                        jobs,
                        store,
                        key,
                        attempt_id,
                        process,
                        format!(
                            "timeout: tree cleanup unproved after termination attempt: {e}"
                        ),
                        presenter_id,
                        request_token,
                    );
                }
                return failed_result(format!(
                    "synthesis timed out and the sidecar tree could not be proved dead ({e}); \
                     the step is blocked for retry pending reconciliation"
                ));
            }
            // Same late-publish reconciliation as before: the sidecar
            // publishes the final WAV atomically (stage-then-rename)
            // and could have completed that rename an instant before
            // the termination landed. Never report a timeout over a
            // take that is actually sitting on disk, durably
            // published (fix round 3, P1.3 residual). Fix round 14:
            // the `Finalizing` marker is settled only now, after
            // proof — never before it. Fix round 15: the settlement
            // commits the proof-bound terminal disposition first,
            // and a failed commit substitutes a failure for the
            // clean result — no clean result over an unrecorded
            // terminal disposition.
            let result = if out_wav.is_file() {
                reconciled_late_publish_result(
                    out_wav,
                    attempt_id,
                    presenter_id,
                    &key.0,
                    &key.1,
                )
            } else {
                failed_result(e)
            };
            let late_commit = out_wav.is_file() && result.status == "ok";
            let terminal = TerminalDisposition::from_result(&result, late_commit);
            match settle_finalizing_proved(
                jobs,
                store,
                key,
                attempt_id,
                &terminal,
                owned,
                presenter_id,
                request_token,
            ) {
                FinalizeSettlement::Settled => result,
                FinalizeSettlement::NotPersisted => failed_result(
                    "the terminal record could not be persisted; the step is blocked for retry \
                     pending reconciliation"
                        .to_string(),
                ),
                // Fix round 16: another party already decided this
                // attempt terminally — the clean result computed
                // here must NOT be reported over that decision.
                FinalizeSettlement::AlreadyDecided => failed_result(
                    "the attempt was already decided terminally by another party; the step is \
                     blocked for retry pending reconciliation"
                        .to_string(),
                ),
            }
        }
        Some(Ok(code)) => {
            if tree_uncertain {
                // The sidecar exited, but its tree could not be
                // proved dead — a descendant may still be running.
                // Fix round 13: never let a matching late
                // publication override that uncertainty with an
                // `ok` result — block the key and fail instead.
                if let Some(process) = owned.take() {
                    settle_finalizing_uncertain(
                        jobs,
                        store,
                        key,
                        attempt_id,
                        process,
                        "sidecar exited but its process tree could not be proved dead"
                            .to_string(),
                        presenter_id,
                        request_token,
                    );
                }
                return failed_result(
                    "sidecar exited but its process tree could not be proved dead \
                     (a descendant may still be running); the step is blocked for retry \
                     pending reconciliation"
                        .to_string(),
                );
            }
            // Fix round 14: the `Finalizing` marker is settled
            // only now, after proof — never before it. Fix round
            // 15: the settlement commits the proof-bound terminal
            // disposition first, and a failed commit substitutes a
            // failure for the clean result — no clean result over
            // an unrecorded terminal disposition.
            let result = parse_sidecar_result(
                code == 0,
                &stdout_bytes,
                &stderr_bytes,
                attempt_id,
                presenter_id,
                out_wav,
            );
            let terminal = TerminalDisposition::from_result(&result, false);
            match settle_finalizing_proved(
                jobs,
                store,
                key,
                attempt_id,
                &terminal,
                owned,
                presenter_id,
                request_token,
            ) {
                FinalizeSettlement::Settled => result,
                FinalizeSettlement::NotPersisted => failed_result(
                    "the terminal record could not be persisted; the step is blocked for retry \
                     pending reconciliation"
                        .to_string(),
                ),
                // Fix round 16: another party already decided this
                // attempt terminally — the clean result computed
                // here must NOT be reported over that decision.
                FinalizeSettlement::AlreadyDecided => failed_result(
                    "the attempt was already decided terminally by another party; the step is \
                     blocked for retry pending reconciliation"
                        .to_string(),
                ),
            }
        }
    }
}

fn failed_result(reason: String) -> SynthesizeStepResult {
    SynthesizeStepResult {
        status: "failed".to_string(),
        attempt_id: None,
        presenter_id: None,
        audio_path: None,
        audio_sha256: None,
        duration_sec: None,
        real_time_factor: None,
        failure_reason: Some(reason),
    }
}

fn cancelled_result() -> SynthesizeStepResult {
    SynthesizeStepResult {
        status: "cancelled".to_string(),
        attempt_id: None,
        presenter_id: None,
        audio_path: None,
        audio_sha256: None,
        duration_sec: None,
        real_time_factor: None,
        failure_reason: Some("cancelled".to_string()),
    }
}

/// Fix round 1, P1 result protocol. Only a line of the exact form
/// `RESULT::<attempt_id>::<json>` is ever trusted. A nonzero exit forces
/// `status: "failed"` regardless of what (if anything) the line claims.
/// Exactly one matching sentinel line is required — zero or more than one
/// is a hard failure, never "whichever one wins." On an `ok` status, the
/// claimed `audio_sha256`/`duration_sec`/`audio_path` are validated for
/// shape, the referenced file's existence and container-correct path are
/// confirmed, its bytes are independently re-hashed (never trusting the
/// sidecar's own hash), and its first bytes are checked for a RIFF/WAVE
/// header — any mismatch is a failure, not a downgraded warning.
fn parse_sidecar_result(
    exited_successfully: bool,
    stdout_bytes: &[u8],
    stderr_bytes: &[u8],
    expected_attempt_id: &str,
    expected_presenter_id: &str,
    expected_out_wav: &Path,
) -> SynthesizeStepResult {
    let prefix = format!("RESULT::{expected_attempt_id}::");
    let generic_prefix = "RESULT::";
    let text = String::from_utf8_lossy(stdout_bytes);
    let mut matches: Vec<&str> = Vec::new();
    let mut foreign_count = 0usize;
    for line in text.lines().map(str::trim) {
        if line.starts_with(&prefix) {
            matches.push(line);
        } else if line.starts_with(generic_prefix) {
            // Fix round 4 (P1.4 residual): this is a one-attempt-per-process
            // protocol -- a fresh sidecar process is spawned per attempt
            // and told exactly one `--attempt-id`, so a `RESULT::` line for
            // ANY other attempt id appearing in THIS process's own stdout
            // is itself a protocol violation (log injection, a confused
            // sidecar, or corrupted output), never something to silently
            // filter out while still trusting whatever else is present.
            // Previously this branch did not exist at all: a foreign-id
            // line simply failed `starts_with(&prefix)` and vanished from
            // consideration with no record that it had been seen.
            foreign_count += 1;
        }
    }
    if foreign_count > 0 {
        return failed_result(format!(
            "stdout contained {foreign_count} RESULT:: sentinel line(s) for an attempt id \
             other than the expected {expected_attempt_id:?} -- refusing to trust this \
             process's output at all (one-attempt-per-process protocol violation)"
        ));
    }

    if matches.len() != 1 {
        let stderr_tail: String = String::from_utf8_lossy(stderr_bytes)
            .chars()
            .rev()
            .take(500)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        return failed_result(format!(
            "expected exactly one RESULT::{expected_attempt_id}:: sentinel line, found {} \
             (exit_success={exited_successfully}); stderr tail: {stderr_tail}",
            matches.len()
        ));
    }
    let json_text = &matches[0][prefix.len()..];
    let v: Value = match serde_json::from_str(json_text) {
        Ok(v) => v,
        Err(e) => return failed_result(format!("RESULT sentinel line was not valid JSON: {e}")),
    };

    let claimed_status = v.get("status").and_then(|s| s.as_str()).unwrap_or("failed");
    if !exited_successfully {
        // A nonzero exit can never yield "ok", no matter what the line
        // says — the process's own exit code is authoritative over a
        // self-reported status.
        let reason = v
            .get("failure_reason")
            .and_then(|s| s.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| "sidecar exited with a nonzero status".to_string());
        return failed_result(reason);
    }
    if claimed_status != "ok" {
        let reason = v
            .get("failure_reason")
            .and_then(|s| s.as_str())
            .unwrap_or("unknown failure")
            .to_string();
        return failed_result(reason);
    }

    // Fix round 3 (P1.4 residual): the claimed presenter is now actually
    // compared against the presenter this attempt was started for,
    // instead of being read-but-never-checked (the wrapper used to then
    // unconditionally overwrite this field with the requested id,
    // concealing any mismatch or missing identity entirely).
    let claimed_presenter_id = match v.get("presenter_id").and_then(|s| s.as_str()) {
        Some(p) => p,
        None => return failed_result("RESULT ok but presenter_id is missing".to_string()),
    };
    if claimed_presenter_id != expected_presenter_id {
        return failed_result(format!(
            "RESULT ok but claimed presenter_id {claimed_presenter_id:?} does not match \
             the requested presenter {expected_presenter_id:?}"
        ));
    }
    // Fix round 4 (P1.4 residual): the JSON body's own `attempt_id` field
    // (distinct from the sentinel line's `RESULT::<attempt_id>::` prefix,
    // which is already checked above) is now REQUIRED, not merely
    // validated when present. The prior `if let Some(...)` form let a
    // response with a MISSING field, or one present with the wrong JSON
    // TYPE (a number instead of a string, say), pass through this check
    // entirely -- `Value::as_str()` returns `None` for both "absent" and
    // "wrong type", so both silently skipped the comparison. The sidecar
    // is expected to always emit this field (see `sentinel_result_line`'s
    // auto-injection in tests, and the Python side's success-frame
    // construction) -- its absence or wrong shape is itself a failure.
    match v.get("attempt_id") {
        Some(Value::String(json_attempt_id)) if json_attempt_id == expected_attempt_id => {}
        Some(Value::String(json_attempt_id)) => {
            return failed_result(format!(
                "RESULT ok but the JSON body's attempt_id {json_attempt_id:?} does not \
                 match the expected attempt {expected_attempt_id:?}"
            ));
        }
        other => {
            return failed_result(format!(
                "RESULT ok but the JSON body's attempt_id is missing or not a string: {other:?}"
            ));
        }
    }
    let claimed_digest = match v.get("audio_sha256").and_then(|s| s.as_str()) {
        Some(d) => d,
        None => return failed_result("RESULT ok but audio_sha256 is missing".to_string()),
    };
    if claimed_digest.len() != 64 || !claimed_digest.chars().all(|c| c.is_ascii_hexdigit()) {
        return failed_result(format!(
            "RESULT ok but audio_sha256 is not a 64-hex-character digest: {claimed_digest:?}"
        ));
    }
    let claimed_duration = match v.get("duration_sec").and_then(|n| n.as_f64()) {
        Some(d) if d.is_finite() && d > 0.0 => d,
        other => {
            return failed_result(format!(
                "RESULT ok but duration_sec is not a finite positive number: {other:?}"
            ))
        }
    };
    let claimed_path = match v.get("audio_file").and_then(|s| s.as_str()) {
        Some(p) => p,
        None => return failed_result("RESULT ok but audio_file is missing".to_string()),
    };
    // The claimed path must be exactly the path we told the sidecar to
    // publish to -- never trusted to be "close enough" or resolved
    // separately, and never used to read a DIFFERENT path than the one
    // this attempt owns.
    let claimed_path_buf = PathBuf::from(claimed_path);
    if claimed_path_buf != *expected_out_wav {
        return failed_result(format!(
            "RESULT ok but audio_file {claimed_path_buf:?} does not match the \
             expected attempt-bound path {expected_out_wav:?}"
        ));
    }
    if !expected_out_wav.is_file() {
        return failed_result(format!(
            "RESULT ok but the published file does not exist at {expected_out_wav:?}"
        ));
    }
    let real_bytes = match std::fs::read(expected_out_wav) {
        Ok(b) => b,
        Err(e) => return failed_result(format!("could not read published audio file: {e}")),
    };
    if real_bytes.len() < 12 || &real_bytes[0..4] != b"RIFF" || &real_bytes[8..12] != b"WAVE" {
        return failed_result(
            "published file does not have a valid RIFF/WAVE header".to_string(),
        );
    }
    // Fix round 3 (P1.4 residual): a 12-byte RIFF/WAVE header alone is
    // not a playable WAV -- a header-only file with no real `data` chunk
    // previously passed as long as a matching (also-fake) digest and a
    // claimed duration were supplied. The actual PCM `data` chunk is now
    // parsed and its real, positive duration is computed and compared
    // against the claimed one.
    let real_duration = match compute_wav_duration_sec(&real_bytes) {
        Ok(d) if d > 0.0 => d,
        Ok(_) => {
            return failed_result(
                "published file's data chunk yields zero duration -- no real audio".to_string(),
            )
        }
        Err(e) => return failed_result(format!("published file is not a valid WAV: {e}")),
    };
    // Rounding tolerance: encoder/measurement rounding plus the fixed
    // VAD/padding frame size (OpenVoice/MeloTTS output), generous enough
    // to absorb that without letting a grossly wrong claim through.
    let tolerance = (claimed_duration * 0.05).max(0.2);
    if (real_duration - claimed_duration).abs() > tolerance {
        return failed_result(format!(
            "published file's real duration {real_duration:.3}s does not match the \
             claimed duration_sec {claimed_duration:.3}s (tolerance {tolerance:.3}s)"
        ));
    }
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(&real_bytes);
    let real_digest = format!("{:x}", hasher.finalize());
    if !real_digest.eq_ignore_ascii_case(claimed_digest) {
        return failed_result(format!(
            "published file hash {real_digest} does not match the claimed \
             audio_sha256 {claimed_digest} -- refusing to trust the sidecar's own hash"
        ));
    }

    let real_time_factor = v.get("real_time_factor").and_then(|n| n.as_f64());
    SynthesizeStepResult {
        status: "ok".to_string(),
        attempt_id: Some(expected_attempt_id.to_string()),
        presenter_id: Some(claimed_presenter_id.to_string()),
        audio_path: Some(expected_out_wav.to_string_lossy().into_owned()),
        audio_sha256: Some(real_digest),
        // The independently-verified real duration, not the sidecar's
        // bare claim -- they are only ever within `tolerance` of each
        // other at this point, but the real one is authoritative.
        duration_sec: Some(real_duration),
        real_time_factor,
        failure_reason: None,
    }
}

/// Walks a WAV file's RIFF subchunks to find `fmt ` and `data`, and
/// computes the real playback duration from the actual PCM data size
/// (fix round 3, P1.4 residual: a RIFF/WAVE 12-byte header alone proves
/// nothing about whether real audio data follows it).
fn compute_wav_duration_sec(bytes: &[u8]) -> Result<f64, String> {
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err("missing RIFF/WAVE header".to_string());
    }
    // Fix round 4 (P1.4 residual): the outer RIFF chunk's own declared size
    // (bytes[4..8]) was never checked against the file's real length -- a
    // file could declare any RIFF size at all and this function would
    // still happily walk whatever subchunks were physically present. The
    // RIFF size is defined as the total file length minus the 8 bytes of
    // the RIFF header itself (the ChunkID + ChunkSize fields it does not
    // count); require it to match exactly.
    let riff_declared_size = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    let riff_actual_size = bytes.len() - 8;
    if riff_declared_size != riff_actual_size {
        return Err(format!(
            "RIFF chunk declares {riff_declared_size} bytes but the file is {riff_actual_size} \
             bytes after the RIFF header (wrong or truncated file)"
        ));
    }
    // Fix round 4 (P1.4 residual): restrict to plain integer PCM only. The
    // prior version also accepted WAVE_FORMAT_EXTENSIBLE (0xFFFE) without
    // validating the fields that make it meaningful (extension length,
    // valid-bits-per-sample, channel mask, SubFormat GUID), so a malformed
    // 16-byte extensible fmt chunk could pass as long as the ordinary
    // fields happened to look internally consistent. This module never
    // produces or needs extensible-format output; narrowing to the one tag
    // it actually supports is safer than a half-validated second one.
    const WAVE_FORMAT_PCM: u16 = 1;
    let mut pos = 12usize;
    let mut sample_rate: Option<u32> = None;
    let mut channels: Option<u16> = None;
    let mut bits_per_sample: Option<u16> = None;
    let mut format_tag: Option<u16> = None;
    let mut byte_rate: Option<u32> = None;
    let mut block_align: Option<u16> = None;
    let mut data_len: Option<usize> = None;
    let mut saw_fmt = false;
    let mut saw_data = false;

    while pos + 8 <= bytes.len() {
        let chunk_id = &bytes[pos..pos + 4];
        let chunk_size = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().unwrap()) as usize;
        let body_start = pos + 8;
        // Fix round 3 (P1.4 residual): a chunk whose DECLARED size reaches
        // past the bytes actually present is a truncated/malformed file,
        // not something to silently clamp and measure anyway -- the old
        // `.min(bytes.len())` here let a `data` chunk claim far more bytes
        // than were really written and still produce a plausible-looking
        // duration from whatever happened to be left in the buffer.
        let body_end = body_start
            .checked_add(chunk_size)
            .filter(|&e| e <= bytes.len())
            .ok_or_else(|| {
                format!(
                    "{} chunk declares {chunk_size} bytes but only {} are present (truncated file)",
                    String::from_utf8_lossy(chunk_id),
                    bytes.len().saturating_sub(body_start)
                )
            })?;
        if chunk_id == b"fmt " {
            // Fix round 3 (P1.4 residual): a second `fmt ` chunk is
            // rejected rather than silently overwriting the first -- a
            // well-formed WAV never has more than one, and accepting a
            // duplicate let a later, differently-shaped chunk silently
            // replace the format that was actually validated.
            if saw_fmt {
                return Err("duplicate fmt chunk".to_string());
            }
            saw_fmt = true;
            if body_end - body_start < 16 {
                return Err("fmt chunk is too short".to_string());
            }
            let fmt = &bytes[body_start..body_end];
            let tag = u16::from_le_bytes(fmt[0..2].try_into().unwrap());
            if tag != WAVE_FORMAT_PCM {
                return Err(format!(
                    "unsupported WAV format tag {tag:#06x} (only PCM is accepted)"
                ));
            }
            format_tag = Some(tag);
            channels = Some(u16::from_le_bytes(fmt[2..4].try_into().unwrap()));
            sample_rate = Some(u32::from_le_bytes(fmt[4..8].try_into().unwrap()));
            byte_rate = Some(u32::from_le_bytes(fmt[8..12].try_into().unwrap()));
            block_align = Some(u16::from_le_bytes(fmt[12..14].try_into().unwrap()));
            bits_per_sample = Some(u16::from_le_bytes(fmt[14..16].try_into().unwrap()));
        } else if chunk_id == b"data" {
            // Fix round 3 (P1.4 residual): a second `data` chunk is
            // rejected the same way -- never let a later chunk silently
            // override the length/hash-relevant bytes already measured.
            if saw_data {
                return Err("duplicate data chunk".to_string());
            }
            saw_data = true;
            data_len = Some(body_end - body_start);
        }
        // RIFF chunks are padded to an even byte boundary. Fix round 4
        // (P1.4 residual): the prior code added the padding byte to
        // `advance` unconditionally, assuming it was present, without ever
        // checking that the buffer actually extends far enough to contain
        // it -- an odd-sized final chunk with no real padding byte just
        // walked `pos` silently past `bytes.len()`, which the loop
        // condition then quietly treated as "nothing more to parse"
        // instead of the truncation it actually was.
        let needs_padding = chunk_size % 2 == 1;
        if needs_padding && body_end >= bytes.len() {
            return Err(format!(
                "{} chunk has an odd size ({chunk_size}) but no padding byte follows it \
                 (truncated file)",
                String::from_utf8_lossy(chunk_id)
            ));
        }
        pos = body_end + if needs_padding { 1 } else { 0 };
        // Note: a zero-size chunk still advances `pos` by the 8-byte
        // header it already consumed (`body_end == body_start == pos_old +
        // 8`), so there is no infinite-loop risk and no need to break out
        // early -- doing so (as the prior version did) left every byte
        // after a zero-size chunk completely unvalidated instead of
        // continuing to walk them.
    }
    // Fix round 4 (P1.4 residual): every byte of the file must be accounted
    // for by a complete, padding-included chunk. If the loop stopped
    // because fewer than 8 bytes remained, those leftover bytes are a
    // partial chunk header, not a legitimately-ended file -- reject rather
    // than silently ignore them.
    if pos != bytes.len() {
        return Err(format!(
            "{} trailing byte(s) after the last chunk do not form a complete chunk header \
             (truncated file)",
            bytes.len() - pos
        ));
    }

    let _format_tag = format_tag.ok_or("no fmt chunk found")?;
    let sample_rate = sample_rate.ok_or("no fmt chunk found")?;
    let channels = channels.ok_or("no fmt chunk found")? as usize;
    let bits_per_sample = bits_per_sample.ok_or("no fmt chunk found")? as usize;
    let byte_rate = byte_rate.ok_or("no fmt chunk found")?;
    let block_align = block_align.ok_or("no fmt chunk found")? as usize;
    let data_len = data_len.ok_or("no data chunk found")?;
    if sample_rate == 0 || channels == 0 || bits_per_sample == 0 {
        return Err("fmt chunk has a zero field".to_string());
    }
    // Fix round 3 (P1.4 residual): this module only produces/accepts
    // byte-aligned sample widths -- a bit depth that is not a multiple of
    // 8 (e.g. a corrupt or exotic fmt chunk) is rejected rather than
    // rounded via `(bits_per_sample / 8).max(1)`, which previously turned
    // any 1-7 bit depth into a silently-wrong 1-byte frame size.
    if bits_per_sample % 8 != 0 {
        return Err(format!(
            "bits_per_sample {bits_per_sample} is not byte-aligned (must be a multiple of 8)"
        ));
    }
    let expected_block_align = channels * (bits_per_sample / 8);
    if block_align != expected_block_align {
        return Err(format!(
            "block_align {block_align} is inconsistent with channels={channels} \
             bits_per_sample={bits_per_sample} (expected {expected_block_align})"
        ));
    }
    let expected_byte_rate = sample_rate as usize * expected_block_align;
    if byte_rate as usize != expected_byte_rate {
        return Err(format!(
            "byte_rate {byte_rate} is inconsistent with sample_rate={sample_rate} \
             block_align={block_align} (expected {expected_byte_rate})"
        ));
    }
    if data_len == 0 {
        return Err("data chunk is empty".to_string());
    }
    // Fix round 3 (P1.4 residual): an incomplete trailing frame (data_len
    // not an exact multiple of the frame size) is rejected rather than
    // silently truncated by integer division -- a well-formed encoder
    // output never ends mid-frame.
    if data_len % expected_block_align != 0 {
        return Err(format!(
            "data chunk length {data_len} is not a whole number of {expected_block_align}-byte frames"
        ));
    }
    Ok(data_len as f64 / expected_byte_rate as f64)
}

/// Built when a cancel or timeout kill lost a race against the
/// sidecar's own atomic publish (fix round 3, P1.3 residual: "do not
/// report cancelled after durable publication without reconciliation").
/// Re-reads and re-verifies the file exactly as `parse_sidecar_result`
/// would for a normal success, rather than trusting that its mere
/// existence means it is valid -- the same independent-hash/duration
/// discipline applies here too.
fn reconciled_late_publish_result(
    out_wav: &Path,
    attempt_id: &str,
    presenter_id: &str,
    project_id: &str,
    step_id: &str,
) -> SynthesizeStepResult {
    let real_bytes = match std::fs::read(out_wav) {
        Ok(b) => b,
        Err(e) => return failed_result(format!(
            "cancelled/timed out, and the late-published file could not be read: {e}"
        )),
    };
    if real_bytes.len() < 12 || &real_bytes[0..4] != b"RIFF" || &real_bytes[8..12] != b"WAVE" {
        return failed_result(
            "cancelled/timed out, and the late-published file is not a valid WAV".to_string(),
        );
    }
    let real_duration = match compute_wav_duration_sec(&real_bytes) {
        Ok(d) if d > 0.0 => d,
        _ => return failed_result(
            "cancelled/timed out, and the late-published file has no real audio data".to_string(),
        ),
    };
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(&real_bytes);
    let real_digest = format!("{:x}", hasher.finalize());

    // Fix round 4 (P1.3 residual): raw file bytes/hash alone are not proof
    // that the sidecar's own consent/enrollment-gated publish path ran --
    // this file could be left over from a rename that happened just
    // before a failed registry write, or (worse) belong to a take whose
    // consent was revoked between the rename and whatever this reconciler
    // is racing against. Require a durable, bound registry entry too;
    // without one, report a conservative, distinguishable failure and
    // preserve the file on disk exactly as found -- never fabricate a
    // presenter identity or a false "ok" from bytes alone.
    let registry: Value = match narration_managed_outputs_path()
        .and_then(|p| std::fs::read_to_string(&p).map_err(|e| e.to_string()))
        .and_then(|t| serde_json::from_str(&t).map_err(|e| e.to_string()))
    {
        Ok(v) => v,
        Err(_) => serde_json::json!({"outputs": []}),
    };
    if !registry_confirms_publication(
        &registry,
        attempt_id,
        presenter_id,
        project_id,
        step_id,
        out_wav,
        &real_digest,
    ) {
        return failed_result(format!(
            "cancelled/timed out, and a late-published file exists at {out_wav:?} with a \
             verified RIFF/WAVE body and hash {real_digest}, but no matching active \
             managed-registry entry confirms the sidecar's own publish path actually ran -- \
             treating as uncertain rather than a false success; the file is left on disk, \
             not deleted"
        ));
    }

    SynthesizeStepResult {
        status: "ok".to_string(),
        attempt_id: Some(attempt_id.to_string()),
        presenter_id: Some(presenter_id.to_string()),
        audio_path: Some(out_wav.to_string_lossy().into_owned()),
        audio_sha256: Some(real_digest),
        duration_sec: Some(real_duration),
        real_time_factor: None,
        failure_reason: None,
    }
}

/// Which way the explicit-cancel call goes.
enum CancelStep {
    /// The slot holds a running owned process — take it out and
    /// terminate its tree.
    Take,
    /// The slot is still `Reserved` — record the request.
    MarkRequested,
    /// A cancel was already requested for this exact attempt.
    AlreadyRequested,
    /// A `Cancelling` marker is already in place — a termination is
    /// in flight for this exact attempt and the worker is waiting
    /// on it (fix round 13).
    Cancelling,
    /// A `Finalizing` marker is in place — the worker owns
    /// finalization for this exact attempt and its terminal result
    /// is imminent (fix round 14). There is nothing for a cancel
    /// to take; the marker is left untouched.
    Finalizing,
    /// No slot for this exact attempt (already finished, never
    /// started, or superseded), or the attempt is already in the
    /// blocking uncertain state (already terminal).
    Stale,
}

/// Outcome of terminating a taken owned process (fix round 13).
/// `Unproved` carries the owner back to the caller so it can be
/// retained in a blocking `UncertainCleanup` record instead of
/// being dropped — the FR12 defect was exactly that the owner was
/// dropped here and no uncertain record remained.
enum TerminateTaken {
    /// The tree was proved dead (or nothing was taken).
    Proved,
    /// Termination could not be proved; the caller keeps the owner.
    Unproved(OwnedProcess, String),
}

/// Terminate a taken owned process (outside any lock). `Proved` is
/// reported only when the tree was PROVED dead.
fn terminate_taken(taken: Option<OwnedProcess>, attempt_id: &str) -> TerminateTaken {
    match taken {
        Some(mut process) => match process.terminate_and_reap(Deadlines::default().terminate) {
            Ok(_) => {
                process.mark_finalized();
                TerminateTaken::Proved
            }
            Err(e) => TerminateTaken::Unproved(
                process,
                format!(
                    "cancellation for attempt {attempt_id} could not prove the process tree dead: {e}"
                ),
            ),
        },
        None => TerminateTaken::Proved,
    }
}

/// Remove a `Cancelling` marker — or an `UncertainCleanup` record
/// this attempt's worker installed after timing the marker out —
/// once the tree has been proved dead (fix round 13). A no-op when
/// the slot is gone or belongs to another attempt. Only called with
/// proof in hand; never used to free a key over an unproved tree.
/// Fix round 15: this no longer releases the durable record — the
/// caller commits the proof-bound terminal record ("cancelled")
/// BEFORE calling this, and the terminal record supersedes whatever
/// uncertain record was on disk, so a separate "released_proved"
/// record after it would be redundant history. (The FR14 release
/// here existed because no terminal record was ever written; the
/// terminal commit is now the release.)
fn remove_marker_or_uncertain(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    key: &JobKey,
    attempt_id: &str,
) {
    let mut guard = jobs.lock().unwrap();
    if let Some(slot) = guard.get(key) {
        if slot.attempt_id == attempt_id
            && matches!(
                slot.state,
                SlotState::Cancelling | SlotState::UncertainCleanup(_)
            )
        {
            guard.remove(key);
        }
    }
}

/// Settle a termination performed by a canceller (explicit cancel or
/// shutdown) after the taken process was terminated outside the lock
/// (fix round 13). `Ok(())` when the tree was proved dead and the
/// marker/record was removed; `Err` (carrying the reason) when the
/// tree is still unproved and the owner was retained in a blocking
/// `UncertainCleanup` record. Fix round 15: on proof the terminal
/// "cancelled" disposition is committed durably BEFORE the marker
/// is removed — the terminal record is the release, so a restart
/// never re-blocks a key whose tree was proved dead — and a failed
/// commit keeps the key blocked (ownerless: the owner was consumed
/// by the termination) instead of freeing it over an unrecorded
/// outcome.
fn settle_taken_termination(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
    key: &JobKey,
    attempt_id: &str,
    presenter_id: &str,
    request_token: &str,
    outcome: TerminateTaken,
) -> Result<(), String> {
    match outcome {
        TerminateTaken::Proved => {
            let identity = AttemptIdentity::new(
                key.0.clone(),
                key.1.clone(),
                attempt_id,
                request_token,
            );
            let generation = match persist_terminal_record(
                store,
                &identity,
                &TerminalDisposition::cancelled(),
            ) {
                Ok(Some(generation)) => Some(generation),
                // Fix round 16: another party already decided this
                // attempt terminally — the termination was still
                // proved, the tree is dead, and the durable
                // terminal decision governs, so the marker is
                // removed all the same (no stale release to run:
                // the winner's record is already the latest).
                Ok(None) => None,
                Err(e) => {
                    eprintln!(
                        "pptx narration: proved termination for attempt {attempt_id} could not \
                         persist its terminal record: {e}; the key stays blocked"
                    );
                    install_uncertain(
                        jobs,
                        store,
                        key,
                        attempt_id,
                        UncertainEvidence {
                            owner: None,
                            reason: format!(
                                "termination proved the tree dead, but the terminal record could \
                                 not be persisted: {e}"
                            ),
                            presenter_id: presenter_id.to_string(),
                            request_token: request_token.to_string(),
                            proof_owner_live: false,
                            release_claimed: false,
                        },
                    );
                    return Err(format!(
                        "termination proved the tree dead but the terminal record could not be \
                         persisted ({e}); the step is blocked for retry pending reconciliation"
                    ));
                }
            };
            remove_marker_or_uncertain(jobs, key, attempt_id);
            if let Some(generation) = generation {
                release_stale_uncertain_after_terminal(store, &identity, generation);
            }
            Ok(())
        }
        TerminateTaken::Unproved(process, e) => {
            eprintln!(
                "pptx narration: termination for attempt {attempt_id} could not prove the tree dead: {e}"
            );
            install_uncertain(
                jobs,
                store,
                key,
                attempt_id,
                UncertainEvidence {
                    owner: Some(process),
                    reason: format!("termination could not prove the tree dead: {e}"),
                    presenter_id: presenter_id.to_string(),
                    request_token: request_token.to_string(),
                    proof_owner_live: false,
                    release_claimed: false,
                },
            );
            Err(e)
        }
    }
}

/// Terminate a taken process and settle the marker (fix round 13):
/// on proof, remove the marker and report the cancel as recorded;
/// on failure, retain the owner in a blocking uncertain record and
/// report the uncertainty as an error.
fn terminate_and_settle(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
    key: &JobKey,
    attempt_id: &str,
    presenter_id: &str,
    request_token: &str,
    taken: Option<OwnedProcess>,
) -> Result<bool, String> {
    let outcome = terminate_taken(taken, attempt_id);
    settle_taken_termination(jobs, store, key, attempt_id, presenter_id, request_token, outcome)?;
    Ok(true)
}

/// Cancel an in-flight step synthesis (extracted inner, fix round
/// 13 — the Tauri command delegates to this so tests can drive it
/// directly). Requires the exact `attempt_id` the caller is trying
/// to cancel (learned from the `pptx-synthesis-started` event) — a
/// cancel for an attempt that has already finished (and whose
/// `step_id` may since have been reused by a newer attempt) is a
/// no-op, never reaching into a different attempt it was not meant
/// to touch (fix round 1, P1 child ownership: "cancel-then-retry
/// lets the old call observe the new job" is exactly the hazard
/// this closes). Returns `true` if this exact attempt was found
/// and its whole process tree was terminated and proved dead,
/// `false` if there was nothing matching to cancel (already
/// finished, never started, or superseded) — a `false` result is
/// not an error. An `Err` means the attempt matched but its tree
/// could not be proved dead; the owner is retained in a blocking
/// `UncertainCleanup` record and the key stays blocked for retry
/// pending reconciliation. The JS caller swallows rejections here,
/// so the UI is unaffected, but the uncertainty is on the record.
fn cancel_synthesis_step(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
    key: &JobKey,
    attempt_id: &str,
) -> Result<bool, String> {
    // Take the owned process out of the slot under the lock and
    // install a `Cancelling` marker in its place, so the worker
    // waits (bounded) for this termination to settle instead of
    // observing a missing slot as a clean cancel; terminate OUTSIDE
    // the lock (never hold the map mutex across kill/wait). Fix
    // round 12: termination is `terminate_and_reap` on the whole
    // owned tree, not `kill()` on the named child — and `Ok(true)`
    // is returned only when the tree was PROVED dead. Fix round 13:
    // the marker replaces the old slot-removed-first behavior that
    // discarded the ownership record before proof.
    let mut guard = jobs.lock().unwrap();
    let step = match guard.get(key) {
        Some(slot) if slot.attempt_id == attempt_id => match &slot.state {
            SlotState::Running(_) => CancelStep::Take,
            SlotState::Reserved => CancelStep::MarkRequested,
            SlotState::CancelRequested => CancelStep::AlreadyRequested,
            SlotState::Cancelling => CancelStep::Cancelling,
            SlotState::Finalizing => CancelStep::Finalizing,
            SlotState::UncertainCleanup(_) => CancelStep::Stale,
        },
        _ => CancelStep::Stale,
    };
    match step {
        CancelStep::Stale => Ok(false),
        // Fix round 14: finalizing is worker-owned — the terminal
        // result is imminent and there is no owner to take. Report
        // nothing to cancel and leave the marker untouched.
        CancelStep::Finalizing => Ok(false),
        CancelStep::AlreadyRequested | CancelStep::Cancelling => Ok(true),
        CancelStep::MarkRequested => {
            // The mutex was held throughout, so the state cannot have
            // changed since the observation above.
            if let Some(slot) = guard.get_mut(key) {
                if slot.attempt_id == attempt_id && matches!(slot.state, SlotState::Reserved) {
                    slot.state = SlotState::CancelRequested;
                    return Ok(true);
                }
            }
            // Defensive fall-through (unreachable in practice): the
            // state moved on; take whatever is there now.
            let presenter_id = guard
                .get(key)
                .map(|slot| slot.presenter_id.clone())
                .unwrap_or_default();
            let request_token = guard
                .get(key)
                .map(|slot| slot.request_token.clone())
                .unwrap_or_default();
            let taken = guard.remove(key).and_then(|slot| match slot.state {
                SlotState::Running(process) => Some(process),
                _ => None,
            });
            if taken.is_some() {
                guard.insert(
                    key.clone(),
                    Slot {
                        attempt_id: attempt_id.to_string(),
                        presenter_id: presenter_id.clone(),
                        request_token: request_token.clone(),
                        state: SlotState::Cancelling,
                    },
                );
            }
            drop(guard);
            terminate_and_settle(jobs, store, key, attempt_id, &presenter_id, &request_token, taken)
        }
        CancelStep::Take => {
            let presenter_id = guard
                .get(key)
                .map(|slot| slot.presenter_id.clone())
                .unwrap_or_default();
            let request_token = guard
                .get(key)
                .map(|slot| slot.request_token.clone())
                .unwrap_or_default();
            let taken = guard.remove(key).and_then(|slot| match slot.state {
                SlotState::Running(process) => Some(process),
                _ => None,
            });
            guard.insert(
                key.clone(),
                Slot {
                    attempt_id: attempt_id.to_string(),
                    presenter_id: presenter_id.clone(),
                    request_token: request_token.clone(),
                    state: SlotState::Cancelling,
                },
            );
            drop(guard);
            terminate_and_settle(jobs, store, key, attempt_id, &presenter_id, &request_token, taken)
        }
    }
}

/// Cancel an in-flight step synthesis. Requires the exact `attempt_id`
/// the caller is trying to cancel (learned from the `pptx-synthesis-started`
/// event) — a cancel for an attempt that has already finished (and whose
/// `step_id` may since have been reused by a newer attempt) is a no-op,
/// never reaching into a different attempt it was not meant to touch
/// (fix round 1, P1 child ownership: "cancel-then-retry lets the old call
/// observe the new job" is exactly the hazard this closes). Returns
/// `true` if this exact attempt was found and its whole process tree
/// was terminated and proved dead, `false` if there was nothing
/// matching to cancel (already finished, never started, or
/// superseded) — a `false` result is not an error. An `Err` means the
/// attempt matched but its tree could not be proved dead (fix round
/// 12); the JS caller swallows rejections here, so the UI is
/// unaffected, but the uncertainty is on the record. Fix round 13:
/// the owner is retained in a blocking `UncertainCleanup` record and
/// the key stays blocked for retry pending reconciliation.
#[tauri::command]
pub fn pptx_video_cancel_synthesis_step(
    project_id: String,
    step_id: String,
    attempt_id: String,
    jobs: tauri::State<'_, SynthesisJobs>,
) -> Result<bool, String> {
    cancel_synthesis_step(&jobs.0, &jobs.1, &(project_id, step_id), &attempt_id)
}

/// Which way the shutdown sweep goes for one slot.
enum ShutdownStep {
    /// The slot holds a running owned process — take it out and
    /// terminate its tree.
    Take,
    /// The slot is still `Reserved` — record the request so its
    /// worker refuses the launch / terminates at install.
    MarkRequested,
    /// Already requested, already cancelling, already uncertain,
    /// already finalizing, or no slot — nothing to do.
    Skip,
}

/// Orderly shutdown (fix round 12): terminate every live owned
/// synthesis tree, bounded by the shared `budget`. Reserved slots
/// are marked `CancelRequested` (their worker terminates at install,
/// or the pre-resume check refuses the launch); Running slots are
/// taken out and terminated here, outside the lock. Fix round 13:
/// a `Cancelling` marker is left in place of each taken slot while
/// its termination runs, and an unproved termination retains the
/// owner in a blocking `UncertainCleanup` record instead of only
/// logging the identity — the key stays blocked for retry pending
/// reconciliation. Returns the `(project_id, step_id, attempt_id)`
/// of every attempt whose tree could not be proved dead. Called
/// from the `ExitRequested` handler in `main.rs` after the #874
/// registry shutdown.
pub fn shutdown_all_synthesis_jobs(
    jobs: &SynthesisJobs,
    budget: Duration,
) -> Vec<(String, String, String)> {
    let deadline = Instant::now() + budget;
    // Take every Running owned process out under one lock acquisition;
    // mark every Reserved slot CancelRequested; leave a `Cancelling`
    // marker where each taken process was, so a polling worker waits
    // (bounded) instead of observing a missing slot as a clean cancel.
    let mut taken: Vec<((String, String), String, String, String, OwnedProcess)> = Vec::new();
    {
        let mut guard = jobs.0.lock().unwrap();
        let keys: Vec<JobKey> = guard.keys().cloned().collect();
        for key in keys {
            let step = match guard.get(&key) {
                Some(slot) => match &slot.state {
                    SlotState::Running(_) => ShutdownStep::Take,
                    SlotState::Reserved => ShutdownStep::MarkRequested,
                    SlotState::CancelRequested
                    | SlotState::Cancelling
                    | SlotState::Finalizing
                    | SlotState::UncertainCleanup(_) => ShutdownStep::Skip,
                },
                None => ShutdownStep::Skip,
            };
            match step {
                ShutdownStep::Take => {
                    let presenter_id = guard
                        .get(&key)
                        .map(|slot| slot.presenter_id.clone())
                        .unwrap_or_default();
                    let request_token = guard
                        .get(&key)
                        .map(|slot| slot.request_token.clone())
                        .unwrap_or_default();
                    if let Some(Slot {
                        state: SlotState::Running(process),
                        attempt_id,
                        ..
                    }) = guard.remove(&key)
                    {
                        guard.insert(
                            key.clone(),
                            Slot {
                                attempt_id: attempt_id.clone(),
                                presenter_id: presenter_id.clone(),
                                request_token: request_token.clone(),
                                state: SlotState::Cancelling,
                            },
                        );
                        taken.push((key, attempt_id, presenter_id, request_token, process));
                    }
                }
                ShutdownStep::MarkRequested => {
                    if let Some(slot) = guard.get_mut(&key) {
                        slot.state = SlotState::CancelRequested;
                    }
                }
                ShutdownStep::Skip => {}
            }
        }
    }
    let mut unproved = Vec::new();
    for ((project_id, step_id), attempt_id, presenter_id, request_token, mut process) in taken {
        let key: JobKey = (project_id.clone(), step_id.clone());
        let remaining = deadline.saturating_duration_since(Instant::now());
        let outcome = match process.terminate_and_reap(remaining) {
            Ok(_) => {
                process.mark_finalized();
                TerminateTaken::Proved
            }
            Err(e) => TerminateTaken::Unproved(
                process,
                format!(
                    "shutdown could not prove the process tree dead for attempt {attempt_id}: {e}"
                ),
            ),
        };
        if settle_taken_termination(
            &jobs.0,
            &jobs.1,
            &key,
            &attempt_id,
            &presenter_id,
            &request_token,
            outcome,
        )
        .is_err()
        {
            unproved.push((project_id, step_id, attempt_id));
        }
    }
    // Fix round 14: markers left by others — a `Cancelling` marker
    // whose canceller is still terminating, or a `Finalizing`
    // marker whose worker is still proving the tree — are waited
    // on (bounded by the remaining budget) and then transitioned
    // to ownerless uncertainty, persisted durably, when they do
    // not settle. Without this the process would exit with the
    // marker lost from memory and no record of the unproved tree.
    settle_leftover_markers_at_shutdown(&jobs.0, &jobs.1, deadline, &mut unproved);
    unproved
}

/// Wait for leftover `Cancelling` / `Finalizing` markers to settle
/// at shutdown, then block the unsettled ones (fix round 14).
/// The markers' owners (a canceller, or the worker finalizing)
/// settle them when their termination/proof completes; this sweep
/// only acts when they do not settle within the remaining budget.
/// Each unsettled marker is transitioned to an ownerless uncertain
/// record (persisted durably) and reported as unproved. Markers
/// that settle while this sweep waits are left alone — their owner
/// already removed them or installed uncertainty.
fn settle_leftover_markers_at_shutdown(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
    deadline: Instant,
    unproved: &mut Vec<(String, String, String)>,
) {
    loop {
        let leftover: Vec<(JobKey, String)> = {
            let guard = jobs.lock().unwrap();
            guard
                .iter()
                .filter_map(|(key, slot)| {
                    if matches!(
                        slot.state,
                        SlotState::Cancelling | SlotState::Finalizing
                    ) {
                        Some((key.clone(), slot.attempt_id.clone()))
                    } else {
                        None
                    }
                })
                .collect()
        };
        if leftover.is_empty() {
            return;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            for (key, attempt_id) in leftover {
                // Fix round 17: a failed proof claim also reports
                // the attempt unproved — the marker stays in place
                // and its owner is still live at shutdown.
                match transition_marker_to_uncertain(
                    jobs,
                    store,
                    &key,
                    &attempt_id,
                    "shutdown: termination/finalization did not settle within the shutdown budget",
                ) {
                    MarkerTransition::Converted | MarkerTransition::ClaimFailed => {
                        unproved.push((key.0, key.1, attempt_id));
                    }
                    MarkerTransition::AlreadySettled => {}
                }
            }
            return;
        }
        std::thread::sleep(std::cmp::min(remaining, Duration::from_millis(150)));
    }
}

/// Supersede a proof claim with uncertainty (fix round 16): the
/// reconcile's compensation when the take-out aborts after the
/// claim committed, or when proof fails and the owner is put back
/// in the slot — the claim says a live proof owner holds the
/// attempt outside the slot, which is no longer true, so the
/// durable state goes back to ownerless uncertainty and the key
/// stays blocked pending operator recovery (or a later retry). A
/// no-op when the attempt was already terminally decided (the
/// worker settled it under us): the terminal record stands and
/// nothing is appended. On a failed append the claim is left
/// standing — the key stays blocked, fail closed, and the failure
/// is loud so an operator can repair the store.
fn supersede_claim_with_uncertainty(
    store: &Arc<Mutex<SynthesisDurableStore>>,
    identity: &AttemptIdentity,
    reason: &str,
) {
    match persist_uncertain_record(store, identity, reason) {
        Ok(_) => {}
        Err(e) => {
            eprintln!(
                "pptx narration: could not supersede the proof claim for attempt {} with \
                 uncertainty: {e}; the claim still blocks the key durably",
                identity.attempt_id
            );
        }
    }
}

/// Re-attempt tree proof on a retained uncertain attempt (fix round
/// 13). Returns:
/// - `Ok(true)` — the tree was proved dead and the blocking record
///   was removed; the key is free for retry.
/// - `Ok(false)` — the key is not in a blocking uncertain state for
///   this attempt (nothing to reconcile: already freed, superseded,
///   or never uncertain).
/// - `Err(...)` — the tree is still unproved; the owner is retained
///   in the blocking record and the key stays blocked. An ownerless
///   uncertain record (launch cleanup, or a worker-timed-out
///   `Cancelling` marker) has no tree handle to re-prove, so it
///   stays blocked pending operator recovery — never silently freed.
fn reconcile_synthesis_step(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
    key: &JobKey,
    attempt_id: &str,
) -> Result<bool, String> {
    // Fix round 14: restore first, so a durable-only record (the
    // process restarted since the uncertainty was recorded) is
    // visible here; and install the restored slot when the key is
    // durable-blocked for this attempt but has no in-memory slot.
    ensure_durable_restored(jobs, store);
    if !jobs.lock().unwrap().contains_key(key) {
        install_restored_slot(jobs, store, key, attempt_id)?;
    }
    // Fix round 16 — claim-first: the durable proof claim is
    // committed BEFORE the owner leaves the slot, so a second
    // Capture process restoring the store sees the claim and
    // refuses operator release (and reservation) while this
    // reconciler still holds the live owner. The claim is the
    // fence; the in-memory `proof_owner_live` flag is only the
    // in-process half of it. The request token is read first (the
    // claim binds to this exact dispatch), and an operator release
    // already claimed in this process refuses the reconcile before
    // the claim, so the two can never hold the same attempt at
    // once.
    let request_token = {
        let guard = jobs.lock().unwrap();
        match guard.get(key) {
            Some(slot) if slot.attempt_id == attempt_id => match &slot.state {
                SlotState::UncertainCleanup(evidence) => {
                    if evidence.release_claimed {
                        return Err(format!(
                            "attempt {attempt_id} has an operator release in progress; \
                             retry the reconciliation after it completes"
                        ));
                    }
                    slot.request_token.clone()
                }
                _ => return Ok(false),
            },
            _ => return Ok(false),
        }
    };
    match persist_proof_claim_record(
        store,
        &AttemptIdentity::new(key.0.clone(), key.1.clone(), attempt_id, &request_token),
        "reconciliation: proof owner claimed",
    ) {
        Ok(true) => {}
        // Already terminally decided by another party (an operator
        // release, or a concurrent reconcile that committed
        // first) — there is nothing to reconcile.
        Ok(false) => return Ok(false),
        Err(e) => {
            return Err(format!(
                "reconciliation could not claim the proof owner for attempt {attempt_id}: {e}; \
                 the step stays blocked"
            ));
        }
    }
    // Test-only reconcile gate (fix round 16): when armed, signal
    // that the claim committed and wait for the test to release it,
    // so a test can attempt an operator release from a second
    // instance while the claim stands. Never compiled into the
    // shipped binary.
    #[cfg(test)]
    wait_for_reconcile_gate();
    // Take the owner out of the uncertain slot under the lock (the
    // slot stays as an ownerless uncertain record while the proof
    // runs, so a concurrent retry still fails closed); re-attempt
    // the tree proof OUTSIDE the lock. Fix round 15: the take-out
    // sets `proof_owner_live` atomically with it, so an operator
    // release can tell this record still has a live proof owner
    // (the reconciler, holding the tree outside the slot) from a
    // genuinely ownerless one.
    let owned = {
        let mut guard = jobs.lock().unwrap();
        match guard.get_mut(key) {
            Some(slot) if slot.attempt_id == attempt_id => match &mut slot.state {
                SlotState::UncertainCleanup(evidence) => {
                    if evidence.release_claimed {
                        // The operator claimed the release after
                        // the claim committed: the operator's
                        // durable release is refused while the
                        // claim stands, so stand down and let a
                        // retry re-claim once the release clears.
                        // The claim is NOT superseded — the owner
                        // is still in the slot, and the next
                        // reconcile re-takes it.
                        return Err(format!(
                            "attempt {attempt_id} has an operator release in progress; \
                             retry the reconciliation after it completes"
                        ));
                    }
                    let taken = evidence.owner.take();
                    if taken.is_some() {
                        evidence.proof_owner_live = true;
                    }
                    taken
                }
                _ => {
                    // The slot moved on under us (the worker
                    // settled it terminally, or a newer attempt
                    // owns the key): supersede the claim with
                    // uncertainty when the attempt is still
                    // unresolved — the owner is lost with the slot,
                    // so the key must stay blocked pending operator
                    // recovery — and stand down. When the attempt
                    // was already terminally decided, the supersede
                    // is a no-op and there is nothing to reconcile.
                    drop(guard);
                    supersede_claim_with_uncertainty(
                        store,
                        &AttemptIdentity::new(
                            key.0.clone(),
                            key.1.clone(),
                            attempt_id,
                            &request_token,
                        ),
                        "reconciliation aborted: the blocking record moved on while the proof \
                         owner was being claimed; the owner is lost with the slot",
                    );
                    return Ok(false);
                }
            },
            _ => {
                // Same compensation as above: the slot is gone.
                drop(guard);
                supersede_claim_with_uncertainty(
                    store,
                    &AttemptIdentity::new(
                        key.0.clone(),
                        key.1.clone(),
                        attempt_id,
                        &request_token,
                    ),
                    "reconciliation aborted: the blocking record is gone; the owner is lost \
                     with the slot",
                );
                return Ok(false);
            }
        }
    };
    let Some(mut process) = owned else {
        return Err(format!(
            "attempt {attempt_id} has an unproved tree cleanup with no retained owner \
             (launch cleanup or a timed-out cancellation); the step stays blocked pending \
             operator recovery"
        ));
    };
    // First try a bounded drain — the tree may already be dead
    // (the child exited on its own after the uncertain event).
    // Only terminate when something is still alive.
    match process.wait_tree_empty(Deadlines::default().drain) {
        Ok(_) => process.mark_finalized(),
        Err(_) => match process.terminate_and_reap(Deadlines::default().terminate) {
            Ok(_) => process.mark_finalized(),
            Err(e) => {
                // Still unproved: put the owner back so the next
                // reconcile (or operator recovery) can retry.
                let mut guard = jobs.lock().unwrap();
                if let Some(slot) = guard.get_mut(key) {
                    if slot.attempt_id == attempt_id {
                        if let SlotState::UncertainCleanup(evidence) = &mut slot.state {
                            evidence.owner = Some(process);
                            // Fix round 15: the owner is back in
                            // the slot, so no live proof owner
                            // holds it outside anymore.
                            evidence.proof_owner_live = false;
                            // Fix round 16: supersede the claim
                            // with uncertainty — the owner is back
                            // in the slot, so the claim must not
                            // keep refusing operator release. The
                            // jobs lock is dropped first: the
                            // supersede takes the store lock.
                            drop(guard);
                            supersede_claim_with_uncertainty(
                                store,
                                &AttemptIdentity::new(
                                    key.0.clone(),
                                    key.1.clone(),
                                    attempt_id,
                                    &request_token,
                                ),
                                "reconciliation could not prove the tree dead; the owner is \
                                 retained for a later retry",
                            );
                            return Err(format!(
                                "reconciliation could not prove the process tree dead for \
                                 attempt {attempt_id}: {e}; the step stays blocked"
                            ));
                        }
                    }
                }
                // The record vanished under us (an operator or a
                // concurrent settle removed it) — the owner drops
                // here; its Job Object kill-on-close is the crash
                // backstop, not proof. Supersede the claim first,
                // so the key does not stay blocked under a claim
                // no live owner holds (a no-op when the worker
                // settled the attempt terminally under us).
                drop(guard);
                supersede_claim_with_uncertainty(
                    store,
                    &AttemptIdentity::new(
                        key.0.clone(),
                        key.1.clone(),
                        attempt_id,
                        &request_token,
                    ),
                    "reconciliation could not prove the tree dead and the blocking record is \
                     gone; the owner is lost with the record",
                );
                return Err(format!(
                    "reconciliation could not prove the process tree dead for attempt \
                     {attempt_id}: {e}; the blocking record is gone, so the owner could \
                     not be retained"
                ));
            }
        },
    }
    // Proof succeeded: remove the blocking record — and release
    // its durable record, so a restart does not re-block the key.
    // Fix round 14: when the durable release cannot be appended,
    // the key stays blocked and the in-memory record is retained,
    // so a later reconcile can re-attempt the release. The token is
    // re-read from the slot (rather than reusing the claim's): the
    // record must still be this attempt's uncertain record, and a
    // vanished record means the proof still holds.
    let slot_token = {
        let guard = jobs.lock().unwrap();
        match guard.get(key) {
            Some(slot)
                if slot.attempt_id == attempt_id
                    && matches!(slot.state, SlotState::UncertainCleanup(_)) =>
            {
                Some(slot.request_token.clone())
            }
            _ => None,
        }
    };
    let Some(slot_token) = slot_token else {
        // The record vanished under us (an operator or a
        // concurrent settle removed it) — the proof still holds,
        // so this is a success.
        return Ok(true);
    };
    match release_durable_record(
        store,
        &AttemptIdentity::new(key.0.clone(), key.1.clone(), attempt_id, &slot_token),
        "released_proved",
        "reconciliation proved the tree dead",
    ) {
        Ok(_) => {
            // Fix round 15: remove the blocking record — but only
            // when it is still this attempt's uncertain record. A
            // newer attempt may own the key by now (an operator
            // release plus a retry interleaved with this proof);
            // removing unconditionally would delete that attempt's
            // reservation. When the slot already moved on, the
            // proof still holds — return success without touching
            // it.
            let mut guard = jobs.lock().unwrap();
            if let Some(slot) = guard.get(key) {
                if slot.attempt_id == attempt_id
                    && matches!(slot.state, SlotState::UncertainCleanup(_))
                {
                    guard.remove(key);
                }
            }
            Ok(true)
        }
        Err(e) => {
            // Fix round 15: the reconciler is done — the tree was
            // proved dead, but the proof was not committed
            // durably — so clear the live-owner flag before
            // returning. Leaving it set would refuse operator
            // release forever over a tree nobody holds anymore;
            // the operator's typed recovery is the right path
            // from here. Fix round 16: supersede the stale claim
            // with uncertainty too, or the claim would refuse that
            // operator release durably. Best effort — when the
            // store itself is broken the supersede fails the same
            // way and the failure is loud, so an operator can
            // repair the store.
            {
                let mut guard = jobs.lock().unwrap();
                if let Some(slot) = guard.get_mut(key) {
                    if slot.attempt_id == attempt_id {
                        if let SlotState::UncertainCleanup(evidence) = &mut slot.state {
                            evidence.proof_owner_live = false;
                        }
                    }
                }
            }
            supersede_claim_with_uncertainty(
                store,
                &AttemptIdentity::new(key.0.clone(), key.1.clone(), attempt_id, &slot_token),
                "reconciliation proved the tree dead, but the durable release failed; the \
                 claim is superseded so operator recovery can proceed",
            );
            Err(format!(
                "reconciliation proved the tree dead for attempt {attempt_id}, but its durable \
                 uncertain record could not be released ({e}); the step stays blocked"
            ))
        }
    }
}

/// Reconcile a step whose synthesis cleanup could not be proved
/// (fix round 13). Re-attempts the tree proof on the retained
/// owner; on proof the blocking record is removed and the key is
/// free for retry (`Ok(true)`). `Ok(false)` means the key is not
/// in a blocking uncertain state for this attempt (nothing to
/// reconcile). `Err` means the tree is still unproved and the key
/// stays blocked. Called by the UI after a failed-uncertain result,
/// or by an operator recovery flow. Fix round 14: restores the
/// durable store first (a restart since the uncertainty was
/// recorded), installs the restored slot when the key is
/// durable-blocked but has no in-memory slot, and releases the
/// durable record on a proved reconciliation — so a restart does
/// not re-block a key whose tree was proved dead.
#[tauri::command]
pub fn pptx_video_reconcile_synthesis_step(
    project_id: String,
    step_id: String,
    attempt_id: String,
    jobs: tauri::State<'_, SynthesisJobs>,
) -> Result<bool, String> {
    reconcile_synthesis_step(&jobs.0, &jobs.1, &(project_id, step_id), &attempt_id)
}

/// Typed operator authorization for a blocked-step recovery (fix
/// round 14): a bare boolean would be too easy to pass by accident
/// and would leave no record of why. The operator must explicitly
/// confirm (and say why) — the confirmation and reason are written
/// into the durable release record, so the recovery is auditable
/// after the fact.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperatorRecoveryAuthorization {
    /// The operator verified out of band that the old tree is dead
    /// (release) or that the store is repaired / the key is
    /// reconciled (clear). Must be true — `false` is a refusal,
    /// never a silent no-op.
    pub operator_confirmed: bool,
    /// Why the operator is satisfied (free text, recorded in the
    /// durable record). Never a path, hash, or narration text.
    pub reason: String,
}

/// Release a step blocked by an unproved tree cleanup whose owner
/// is gone (fix round 14) — a launch failure that could not prove
/// the tree empty, or a shutdown/cancellation whose termination
/// outlived the process. The tree cannot be re-proved from a
/// retained owner (there is none), so the release rests entirely on
/// the operator's typed authorization: the exact attempt identity
/// (project, step, attempt, request token) must match the durable
/// record, the latest durable record must be "uncertain", and the
/// operator must confirm out of band that the old tree is dead.
/// On success an "operator_released" record is appended (the
/// release is itself durable) and the key is free for retry.
/// Returns `Ok(false)` when the attempt has no blocking record
/// (nothing to release). A live attempt is never released — cancel
/// or finish it first. Fix round 15: neither is an uncertain
/// record whose proof owner is still live (a worker finalizing, a
/// reconciler proving the tree, or a marker's owner settling after
/// a shutdown sweep) nor one another release already claimed; the
/// release is claimed under the jobs lock and the claim is cleared
/// whenever the durable commit does not land. No JS caller wires
/// this yet — the UI reconciliation flow gains it in a later
/// slice; it is callable via `invoke` today.
#[tauri::command]
pub fn pptx_video_release_blocked_synthesis_step(
    project_id: String,
    step_id: String,
    attempt_id: String,
    request_token: String,
    authorization: OperatorRecoveryAuthorization,
    jobs: tauri::State<'_, SynthesisJobs>,
) -> Result<bool, String> {
    let project_id = validate_id_component("project_id", &project_id)?;
    let step_id = validate_id_component("step_id", &step_id)?;
    let attempt_id = validate_id_component("attempt_id", &attempt_id)?;
    release_blocked_synthesis_step(
        &jobs.0,
        &jobs.1,
        &(project_id, step_id),
        &attempt_id,
        &request_token,
        &authorization,
    )
}

fn release_blocked_synthesis_step(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
    key: &JobKey,
    attempt_id: &str,
    request_token: &str,
    authorization: &OperatorRecoveryAuthorization,
) -> Result<bool, String> {
    if !authorization.operator_confirmed {
        return Err(
            "operator recovery refused: the operator did not confirm the old tree is dead"
                .to_string(),
        );
    }
    if authorization.reason.trim().is_empty() {
        return Err(
            "operator recovery refused: a reason is required (it is recorded in the durable record)"
                .to_string(),
        );
    }
    ensure_durable_restored(jobs, store);
    // A live attempt is never released — cancel or finish it first.
    // Fix round 15: neither is an uncertain record whose proof
    // owner is still live — a worker finalizing, a reconciler
    // proving the tree, or a marker's owner settling after a
    // shutdown sweep — nor one an operator release already
    // claimed. A typed boolean/reason is not a fence; the live
    // owner is. Releasing over either would let a retry reserve
    // while the prior owner is still operating on the tree.
    {
        let guard = jobs.lock().unwrap();
        if let Some(slot) = guard.get(key) {
            if slot.attempt_id == attempt_id {
                match &slot.state {
                    SlotState::UncertainCleanup(evidence) => {
                        if evidence.proof_owner_live {
                            return Err(format!(
                                "attempt {attempt_id} still has a live proof owner; wait for it to settle"
                            ));
                        }
                        if evidence.release_claimed {
                            return Err(format!(
                                "attempt {attempt_id} already has an operator release in \
                                 progress; wait for it to complete"
                            ));
                        }
                    }
                    _ => {
                        return Err(format!(
                            "attempt {attempt_id} is still live; cancel or finish it first"
                        ));
                    }
                }
            }
        }
    }
    let identity = AttemptIdentity::new(
        key.0.clone(),
        key.1.clone(),
        attempt_id,
        request_token,
    );
    // Fix round 16: there is NO separate durable load-check here
    // anymore — the token check and the live-proof-owner refusal
    // run inside the guarded release below, under the shared
    // record-store guard, as ONE transaction with the append. A
    // load-check outside the guard could not fence a second
    // process: the other process could claim the proof (or decide
    // the attempt) between this check and the release. The release
    // distinguishes "no blocking record" (Ok(false)) from "wrong
    // token" (Err) and refuses while a "proof_claimed" record
    // stands (Err naming the live proof owner).
    // Fix round 15: claim the release under the jobs lock,
    // atomically with a second liveness re-check — a worker or
    // reconciler may have taken ownership between the check above
    // and this claim. While the claim stands, reconcile refuses
    // the take-out and a second release refuses at the live-check,
    // so exactly one recovery holds the attempt. The claim is
    // cleared below whenever the durable release does not commit;
    // a restart clears it too (a restored record is genuinely
    // ownerless — no live owner survives a process exit).
    let claimed = {
        let mut guard = jobs.lock().unwrap();
        match guard.get_mut(key) {
            Some(slot) if slot.attempt_id == attempt_id => match &mut slot.state {
                SlotState::UncertainCleanup(evidence) => {
                    if evidence.proof_owner_live {
                        return Err(format!(
                            "attempt {attempt_id} still has a live proof owner; wait for it to settle"
                        ));
                    }
                    if evidence.release_claimed {
                        return Err(format!(
                            "attempt {attempt_id} already has an operator release in progress; \
                             wait for it to complete"
                        ));
                    }
                    evidence.release_claimed = true;
                    true
                }
                _ => {
                    return Err(format!(
                        "attempt {attempt_id} is still live; cancel or finish it first"
                    ));
                }
            },
            _ => false,
        }
    };
    // Fix round 16: the durable release runs as ONE transaction
    // under the shared record-store guard and refuses while a live
    // proof owner holds the attempt in another process (a
    // "proof_claimed" latest record) — the in-memory claim above
    // fences this process; the guarded release fences the others.
    let released = match release_durable_record_refusing_live_owner(
        store,
        &identity,
        "operator_released",
        &format!("operator recovery: {}", authorization.reason.trim()),
    ) {
        Ok(released) => released,
        Err(e) => {
            if claimed {
                clear_release_claim(jobs, key, attempt_id);
            }
            return Err(e);
        }
    };
    if !released {
        if claimed {
            clear_release_claim(jobs, key, attempt_id);
        }
        return Ok(false);
    }
    // Drop the in-memory record for this exact attempt, if any.
    {
        let mut guard = jobs.lock().unwrap();
        if let Some(slot) = guard.get(key) {
            if slot.attempt_id == attempt_id
                && matches!(slot.state, SlotState::UncertainCleanup(_))
            {
                guard.remove(key);
            }
        }
    }
    eprintln!(
        "pptx narration: operator released blocked step {:?} attempt {attempt_id}: {}",
        key,
        authorization.reason.trim()
    );
    Ok(true)
}

/// The latest durable record for one (project, step, attempt),
/// ignoring the request token: the highest generation wins, with
/// the last line in file order breaking a same-generation tie.
/// Used where the caller must distinguish a token mismatch from
/// "no record at all" (the operator release).
fn latest_durable_record_for_attempt<'a>(
    records: &'a [AttemptRecord],
    key: &JobKey,
    attempt_id: &str,
) -> Option<&'a AttemptRecord> {
    records
        .iter()
        .filter(|r| r.project_id == key.0 && r.step_id == key.1 && r.attempt_id == attempt_id)
        .max_by_key(|r| r.generation)
}

/// Attempts for one key whose latest durable record is unresolved.
fn unresolved_durable_attempts<'a>(
    records: &'a [AttemptRecord],
    key: &JobKey,
) -> Vec<&'a AttemptRecord> {
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut out = Vec::new();
    for r in records {
        if r.project_id != key.0 || r.step_id != key.1 {
            continue;
        }
        if !seen.insert((r.attempt_id.clone(), r.request_token.clone())) {
            continue;
        }
        let identity =
            AttemptIdentity::new(&r.project_id, &r.step_id, &r.attempt_id, &r.request_token);
        if let Some(latest) = latest_durable_record(records, &identity) {
            // Fix round 16: every unresolved disposition blocks —
            // not just "uncertain" (a "proof_claimed" latest means
            // a live proof owner in another process holds the
            // tree; a "reserved" latest means the attempt was
            // interrupted after reservation).
            if is_unresolved_durable_disposition(&latest.disposition) {
                out.push(latest);
            }
        }
    }
    out
}

/// Clear a durable-store block (fix round 14): the global
/// store-unavailable poison (malformed/unreadable store) or one
/// key's poison (more than one unresolved uncertain attempt).
/// Pass no project/step to clear the global block, or both to
/// clear one key's poison — never one without the other. The store
/// is re-read before clearing: a global clear is refused while the
/// store still loads with warnings (repair it first), and a key
/// clear is refused while the key still has more than one
/// unresolved uncertain attempt (release attempts first). A global
/// clear re-runs the restore afterwards, so a repaired store's
/// uncertain records block again at once instead of waiting for
/// the next restart. Typed operator authorization is required, as
/// for the release. No JS caller wires this yet — callable via
/// `invoke` today.
#[tauri::command]
pub fn pptx_video_clear_synthesis_store_block(
    project_id: Option<String>,
    step_id: Option<String>,
    authorization: OperatorRecoveryAuthorization,
    jobs: tauri::State<'_, SynthesisJobs>,
) -> Result<bool, String> {
    let key = match (project_id, step_id) {
        (None, None) => None,
        (Some(project_id), Some(step_id)) => Some((
            validate_id_component("project_id", &project_id)?,
            validate_id_component("step_id", &step_id)?,
        )),
        _ => {
            return Err(
                "clear requires both a project id and a step id (one key), or neither (the whole store)"
                    .to_string(),
            );
        }
    };
    clear_synthesis_store_block(&jobs.0, &jobs.1, key.as_ref(), &authorization)
}

fn clear_synthesis_store_block(
    jobs: &Arc<Mutex<HashMap<JobKey, Slot>>>,
    store: &Arc<Mutex<SynthesisDurableStore>>,
    key: Option<&JobKey>,
    authorization: &OperatorRecoveryAuthorization,
) -> Result<bool, String> {
    if !authorization.operator_confirmed {
        return Err(
            "operator clear refused: the operator did not confirm the store is repaired / the key is reconciled"
                .to_string(),
        );
    }
    if authorization.reason.trim().is_empty() {
        return Err(
            "operator clear refused: a reason is required (it is recorded in the app log)"
                .to_string(),
        );
    }
    ensure_durable_restored(jobs, store);
    let mut guard = store.lock().unwrap();
    let Some(dir) = guard.dir.clone() else {
        return Err(
            "synthesis attempt record store is not bound (LOCALAPPDATA is not set)".to_string(),
        );
    };
    let (records, warnings) = load_attempt_records(&dir);
    match key {
        None => {
            // Global clear: refused while the store still warns.
            if !warnings.is_empty() {
                return Err(format!(
                    "store block cannot be cleared: the record store {} still loads with {} warning(s); first: {}; repair the store first",
                    dir.display(),
                    warnings.len(),
                    warnings[0]
                ));
            }
            let had_block = guard.unavailable.take().is_some();
            // Re-run the restore, so a repaired store's uncertain
            // records block again at once instead of waiting for
            // the next restart.
            guard.restore_done = false;
            drop(guard);
            ensure_durable_restored(jobs, store);
            eprintln!(
                "pptx narration: operator cleared the synthesis store block: {}",
                authorization.reason.trim()
            );
            Ok(had_block)
        }
        Some(key) => {
            // Per-key clear: refused while the key still has more
            // than one unresolved uncertain attempt.
            let unresolved = unresolved_durable_attempts(&records, key);
            if unresolved.len() > 1 {
                return Err(format!(
                    "key {key:?} still has {} unresolved uncertain attempts; release all but one before clearing the block",
                    unresolved.len()
                ));
            }
            let had_poison = guard.poisoned_keys.remove(key).is_some();
            eprintln!(
                "pptx narration: operator cleared the synthesis store block for key {key:?}: {}",
                authorization.reason.trim()
            );
            Ok(had_poison)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use forge_capture_app::owned_process::OwnedProcessError;
    // Fix round 17: the fault-injection setters and the liveness
    // override (all `#[cfg(any(test, feature = "test-support"))] pub` in the library crate, the
    // same pattern as `OwnedProcess::set_fail_proof`) let the
    // real-process helper arm a fault in its own address space
    // and let the release-decision tests freeze `Unknown`.
    use forge_capture_app::owned_process::{
        test_append_fault_set, test_append_fault_set_sync, test_process_liveness_override_clear,
        test_process_liveness_override_set, test_store_lock_fault_set_bypass,
        test_store_lock_fault_set_lock, test_store_lock_fault_set_open,
    };

    /// A header-only, no-data "WAV" -- valid RIFF/WAVE magic bytes, no
    /// `fmt `/`data` chunks at all. Fix round 3, P1.4 residual: this must
    /// never again be accepted just because a digest/duration happen to
    /// be claimed to match it.
    fn header_only_wav_bytes() -> Vec<u8> {
        let mut v = b"RIFF".to_vec();
        v.extend_from_slice(&[0, 0, 0, 0]);
        v.extend_from_slice(b"WAVE");
        v
    }

    /// A real, minimal, parseable mono 16-bit PCM WAV at 8000 Hz,
    /// containing `num_pcm_bytes` of (arbitrary, non-silent) sample
    /// data. Returns the file bytes and the REAL duration those bytes
    /// actually encode, so callers can set a matching (or deliberately
    /// mismatched) `duration_sec` claim.
    fn real_wav_bytes(num_pcm_bytes: usize) -> (Vec<u8>, f64) {
        const SAMPLE_RATE: u32 = 8000;
        const CHANNELS: u16 = 1;
        const BITS_PER_SAMPLE: u16 = 16;
        let data = vec![0x11u8; num_pcm_bytes];
        let duration = num_pcm_bytes as f64
            / (SAMPLE_RATE as f64 * CHANNELS as f64 * (BITS_PER_SAMPLE as f64 / 8.0));

        let mut fmt_chunk = Vec::new();
        fmt_chunk.extend_from_slice(&1u16.to_le_bytes()); // PCM
        fmt_chunk.extend_from_slice(&CHANNELS.to_le_bytes());
        fmt_chunk.extend_from_slice(&SAMPLE_RATE.to_le_bytes());
        let byte_rate = SAMPLE_RATE * CHANNELS as u32 * (BITS_PER_SAMPLE as u32 / 8);
        fmt_chunk.extend_from_slice(&byte_rate.to_le_bytes());
        let block_align: u16 = CHANNELS * (BITS_PER_SAMPLE / 8);
        fmt_chunk.extend_from_slice(&block_align.to_le_bytes());
        fmt_chunk.extend_from_slice(&BITS_PER_SAMPLE.to_le_bytes());

        let mut body = Vec::new();
        body.extend_from_slice(b"WAVE");
        body.extend_from_slice(b"fmt ");
        body.extend_from_slice(&(fmt_chunk.len() as u32).to_le_bytes());
        body.extend_from_slice(&fmt_chunk);
        body.extend_from_slice(b"data");
        body.extend_from_slice(&(data.len() as u32).to_le_bytes());
        body.extend_from_slice(&data);
        // Fix round 4 (P1.4 residual): the RIFF chunk's own declared size
        // must now match the file's real length (bytes.len() - 8) -- this
        // helper previously wrote a literal zero here with a comment
        // admitting the parser didn't check it. `body.len()` is always the
        // file's REAL total size regardless of parity (some existing tests
        // deliberately pass an odd `num_pcm_bytes` to build a malformed,
        // unpadded trailing `data` chunk on purpose), so no separate
        // padding adjustment is needed here -- this just reports the truth.
        let mut v = Vec::new();
        v.extend_from_slice(b"RIFF");
        v.extend_from_slice(&(body.len() as u32).to_le_bytes());
        v.extend_from_slice(&body);
        (v, duration)
    }

    fn sentinel_result_line(attempt_id: &str, json: &Value) -> String {
        // Fix round 4 (P1.4 residual): the JSON body's own `attempt_id`
        // field is now REQUIRED by `parse_sidecar_result` (previously only
        // checked when present, so a missing or wrong-typed field silently
        // passed). Auto-inject it here unless a test has deliberately set
        // a different value on purpose (the "JSON body disagrees with the
        // sentinel prefix" test), so every existing fixture keeps testing
        // the exact scenario it was written for instead of failing on a
        // field it never had reason to think about.
        let mut v = json.clone();
        if let Value::Object(map) = &mut v {
            map.entry("attempt_id".to_string())
                .or_insert_with(|| Value::String(attempt_id.to_string()));
        }
        format!("RESULT::{attempt_id}::{v}")
    }

    const PRESENTER: &str = "tyler-welch";

    // --- verify_project_owns_step: fix round 4, P1.1 residual --------------
    // ("project/step authoritative membership ... no arbitrary caller
    // ownership inference") -- a real project.json is written under the
    // same `pptx_videos_root()` the production `pptx_video` module itself
    // reads from, so these are genuine integration tests against the real
    // authoritative store, not a mocked stand-in for it.

    fn write_real_test_project(project_id: &str, slide_ids: &[&str]) {
        let root = crate::pptx_video::pptx_videos_root().unwrap();
        let dir = root.join(project_id);
        std::fs::create_dir_all(&dir).unwrap();
        let slides: Vec<Value> = slide_ids
            .iter()
            .map(|id| {
                serde_json::json!({"id": id, "index": 0, "selected": true, "title": "t"})
            })
            .collect();
        // Fix round 4 (P1.1 residual): this previously hardcoded a guessed
        // `schemaVersion` literal ("pptx-video-v1") that never matched the
        // real `PPTX_VIDEO_SCHEMA` constant -- harmless before this round,
        // since nothing here called `check_manifest_shape` yet, but it
        // would make every one of these tests fail now that
        // `verify_project_owns_step` actually enforces it. Use the real
        // constant so this fixture is a genuinely schema-valid manifest.
        let manifest = serde_json::json!({
            "schemaVersion": crate::pptx_video::PPTX_VIDEO_SCHEMA,
            "id": project_id,
            "title": "test project",
            "source": {"sha256": "a".repeat(64)},
            "slides": slides,
        });
        std::fs::write(
            dir.join("project.json"),
            serde_json::to_string(&manifest).unwrap(),
        )
        .unwrap();
    }

    fn remove_real_test_project(project_id: &str) {
        if let Ok(root) = crate::pptx_video::pptx_videos_root() {
            let _ = std::fs::remove_dir_all(root.join(project_id));
        }
    }

    #[test]
    fn verify_project_owns_step_accepts_cover_and_ending_for_any_real_project() {
        let pid = "test-own-fixed-steps";
        write_real_test_project(pid, &["slide-a"]);
        assert!(verify_project_owns_step(pid, "step-cover").is_ok());
        assert!(verify_project_owns_step(pid, "step-ending").is_ok());
        remove_real_test_project(pid);
    }

    #[test]
    fn verify_project_owns_step_accepts_a_real_slide_id_actually_in_the_manifest() {
        let pid = "test-own-real-slide";
        write_real_test_project(pid, &["slide-xyz"]);
        assert!(verify_project_owns_step(pid, "step-slide-xyz").is_ok());
        remove_real_test_project(pid);
    }

    #[test]
    fn verify_project_owns_step_rejects_a_slide_id_not_in_the_manifest() {
        let pid = "test-own-wrong-slide";
        write_real_test_project(pid, &["slide-real"]);
        let err = verify_project_owns_step(pid, "step-slide-imaginary").unwrap_err();
        assert!(err.contains("does not belong"), "expected an ownership rejection, got: {err}");
        remove_real_test_project(pid);
    }

    #[test]
    fn verify_project_owns_step_rejects_a_project_that_does_not_exist_at_all() {
        let err = verify_project_owns_step("test-own-nonexistent-project-xyz", "step-cover")
            .unwrap_err();
        assert!(err.contains("could not be verified"), "expected a not-found rejection, got: {err}");
    }

    /// Writes a `project.json` directly, bypassing `write_real_test_project`'s
    /// always-valid manifest, so a genuinely malformed/mismatched manifest
    /// can be tested against the real read path.
    fn write_raw_test_manifest(project_id: &str, manifest: &Value) {
        let root = crate::pptx_video::pptx_videos_root().unwrap();
        let dir = root.join(project_id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("project.json"), serde_json::to_string(manifest).unwrap())
            .unwrap();
    }

    #[test]
    fn verify_project_owns_step_rejects_a_manifest_with_no_slides_array() {
        // Fix round 4, P1.1 residual: `verify_project_owns_step` called raw
        // `read_manifest` (parses JSON only) without `check_manifest_shape`
        // (the structural gate `pptx_video` enforces on itself), so a
        // manifest missing required fields entirely still "verified".
        let pid = "test-own-malformed-manifest";
        write_raw_test_manifest(pid, &serde_json::json!({"not": "a real manifest"}));
        let err = verify_project_owns_step(pid, "step-cover").unwrap_err();
        assert!(err.contains("could not be verified"), "expected a shape rejection, got: {err}");
        remove_real_test_project(pid);
    }

    #[test]
    fn verify_project_owns_step_rejects_a_manifest_whose_embedded_id_does_not_match() {
        // A manifest copied/renamed on disk so its own `id` field no longer
        // matches the directory (project_id) it's read under must not be
        // treated as owning whatever step was asked about.
        let pid = "test-own-id-mismatch";
        write_raw_test_manifest(
            pid,
            &serde_json::json!({
                "schemaVersion": crate::pptx_video::PPTX_VIDEO_SCHEMA,
                "id": "a-totally-different-project",
                "title": "t",
                "source": {"sha256": "a".repeat(64)},
                "slides": [{"id": "s1", "index": 0, "selected": true, "title": "t"}],
            }),
        );
        let err = verify_project_owns_step(pid, "step-cover").unwrap_err();
        // A real schema match isolates this test to the id-mismatch check
        // specifically, rather than passing coincidentally via whichever
        // `check_manifest_shape` validation happens to fire first.
        assert!(
            err.contains("does not belong to this project"),
            "expected an id-mismatch rejection specifically, got: {err}"
        );
        remove_real_test_project(pid);
    }

    // --- validate_id_component: P1 ownership -------------------------------

    #[test]
    fn validate_id_component_accepts_plain_ascii_ids() {
        assert_eq!(validate_id_component("x", "step-03_a").unwrap(), "step-03_a");
    }

    #[test]
    fn validate_id_component_rejects_traversal() {
        assert!(validate_id_component("x", "../../evil").is_err());
        assert!(validate_id_component("x", "..").is_err());
        assert!(validate_id_component("x", ".").is_err());
    }

    #[test]
    fn validate_id_component_rejects_path_separators() {
        assert!(validate_id_component("x", "a/b").is_err());
        assert!(validate_id_component("x", "a\\b").is_err());
    }

    #[test]
    fn validate_id_component_rejects_windows_reserved_names_case_insensitively() {
        for bad in ["CON", "con", "NUL", "com1", "LPT9", "PRN.wav"] {
            assert!(
                validate_id_component("x", bad).is_err(),
                "expected {bad:?} to be rejected"
            );
        }
    }

    #[test]
    fn validate_id_component_rejects_empty_and_overlong() {
        assert!(validate_id_component("x", "").is_err());
        let long = "a".repeat(129);
        assert!(validate_id_component("x", &long).is_err());
    }

    // --- resolve_attempt_wav_path: two different projects never collide ---

    /// Creates an (empty) project directory for `project_id` under the
    /// real PptxVideos root, so `resolve_attempt_wav_path` -- which
    /// refuses to invent a project directory for an unverified id --
    /// can resolve under it. Deliberately left in place (like the old
    /// cache dirs these tests used to create): removing it would race
    /// parallel tests resolving under the same project id.
    fn ensure_project_dir(project_id: &str) -> PathBuf {
        let dir = crate::pptx_video::pptx_videos_root()
            .unwrap()
            .join(project_id);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn resolve_attempt_wav_path_keeps_same_step_id_separate_across_projects() {
        ensure_project_dir("project-a");
        ensure_project_dir("project-b");
        let p1 = resolve_attempt_wav_path("project-a", "slide-2", "att-1").unwrap();
        let p2 = resolve_attempt_wav_path("project-b", "slide-2", "att-2").unwrap();
        assert_ne!(
            p1, p2,
            "the same step_id in two projects must never resolve to the same path"
        );
        assert!(p1.to_string_lossy().contains("project-a"));
        assert!(p2.to_string_lossy().contains("project-b"));
        assert!(p1.to_string_lossy().contains("takes"));
        assert!(p1.ends_with("att-1.wav"));
    }

    #[test]
    fn resolve_attempt_wav_path_keeps_different_attempts_of_the_same_step_separate() {
        ensure_project_dir("project-a");
        let p1 = resolve_attempt_wav_path("project-a", "slide-2", "att-1").unwrap();
        let p2 = resolve_attempt_wav_path("project-a", "slide-2", "att-2").unwrap();
        assert_ne!(
            p1, p2,
            "two attempts of the same step must never share a filename"
        );
    }

    #[test]
    fn resolve_attempt_wav_path_rejects_a_traversal_project_id() {
        assert!(resolve_attempt_wav_path("../escape", "slide-2", "att-1").is_err());
    }

    #[test]
    fn resolve_attempt_wav_path_rejects_a_missing_project_dir() {
        // Fix round 7: the project directory must already exist (the
        // command verifies real membership before resolving) -- this
        // module never invents one for an unverified id.
        assert!(
            resolve_attempt_wav_path("definitely-not-a-real-project", "slide-2", "att-1").is_err()
        );
    }

    #[cfg(windows)]
    #[test]
    fn resolve_attempt_wav_path_rejects_a_real_junction_planted_at_the_project_level() {
        // Fix round 4, P1.1 residual: the prior code created both
        // `<project_id>/<step_id>` levels in one `create_dir_all` call and
        // only checked containment afterward -- so a reparse point already
        // planted at the project level would be traversed into (and the
        // step directory created THROUGH it, outside the takes root)
        // before the escape was ever detected. This plants a real Windows
        // junction (`mklink /J`, no elevation required, unlike a symlink)
        // and proves the project-level reparse check (which runs BEFORE
        // canonicalizing, so the junction cannot be silently followed)
        // refuses to descend into it.
        let takes_root = pptx_takes_root().unwrap();
        std::fs::create_dir_all(&takes_root).unwrap();
        let project_id = "test-resolve-junction-escape";
        let link = takes_root.join(project_id);
        let outside = std::env::temp_dir().join("pptx-synth-junction-escape-target");
        std::fs::create_dir_all(&outside).unwrap();
        let _ = std::fs::remove_dir(&link); // in case a prior run left it
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J", &link.to_string_lossy(), &outside.to_string_lossy()])
            .status();
        match status {
            Ok(s) if s.success() => {
                let err = resolve_attempt_wav_path(project_id, "slide-9", "att-1").unwrap_err();
                assert!(
                    err.contains("escapes the project takes root"),
                    "expected the junction to be refused, got: {err}"
                );
                // The takes/step directories must never have been created
                // THROUGH the junction, outside the real takes root.
                assert!(!outside.join("takes").exists());
                let _ = std::fs::remove_dir(&link);
                let _ = std::fs::remove_dir_all(&outside);
            }
            _ => {
                // mklink itself unavailable/denied in this environment
                // (locked-down CI image) -- skip rather than false-fail.
                let _ = std::fs::remove_dir_all(&outside);
            }
        }
    }

    // --- parse_sidecar_result: P1 result protocol --------------------------

    #[test]
    fn parse_sidecar_result_accepts_a_well_formed_sentinel_with_a_real_matching_file() {
        let tmp = std::env::temp_dir().join(format!(
            "pptx-test-{}.wav",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let (bytes, real_duration) = real_wav_bytes(27200);
        std::fs::write(&tmp, &bytes).unwrap();
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(&bytes);
        let digest = format!("{:x}", hasher.finalize());

        let json = serde_json::json!({
            "status": "ok",
            "presenter_id": PRESENTER,
            "attempt_id": "att-1",
            "audio_file": tmp.to_string_lossy(),
            "audio_sha256": digest,
            "duration_sec": real_duration,
            "real_time_factor": 1.2,
        });
        let line = sentinel_result_line("att-1", &json);
        let r = parse_sidecar_result(true, line.as_bytes(), b"", "att-1", PRESENTER, &tmp);
        assert_eq!(r.status, "ok");
        assert_eq!(r.audio_sha256, Some(digest));
        assert_eq!(r.presenter_id, Some(PRESENTER.to_string()));
        assert!((r.duration_sec.unwrap() - real_duration).abs() < 1e-9);
        std::fs::remove_file(&tmp).ok();
    }

    #[test]
    fn parse_sidecar_result_rejects_a_claimed_hash_that_does_not_match_the_real_file() {
        let tmp = std::env::temp_dir().join(format!(
            "pptx-test-badhash-{}.wav",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let (bytes, real_duration) = real_wav_bytes(8000);
        std::fs::write(&tmp, &bytes).unwrap();
        let json = serde_json::json!({
            "status": "ok",
            "presenter_id": PRESENTER,
            "audio_file": tmp.to_string_lossy(),
            "audio_sha256": "a".repeat(64),
            "duration_sec": real_duration,
        });
        let line = sentinel_result_line("att-1", &json);
        let r = parse_sidecar_result(true, line.as_bytes(), b"", "att-1", PRESENTER, &tmp);
        assert_eq!(r.status, "failed");
        assert!(r.failure_reason.unwrap().contains("does not match"));
        std::fs::remove_file(&tmp).ok();
    }

    #[test]
    fn parse_sidecar_result_rejects_a_nonzero_exit_claiming_ok() {
        let json = serde_json::json!({"status": "ok", "presenter_id": PRESENTER, "audio_sha256": "a".repeat(64), "duration_sec": 1.0, "audio_file": "x.wav"});
        let line = sentinel_result_line("att-1", &json);
        let r = parse_sidecar_result(false, line.as_bytes(), b"some stderr noise", "att-1", PRESENTER, Path::new("x.wav"));
        assert_eq!(r.status, "failed");
    }

    #[test]
    fn parse_sidecar_result_rejects_zero_sentinel_lines() {
        let r = parse_sidecar_result(true, b"just some warning noise\nno sentinel here\n", b"", "att-1", PRESENTER, Path::new("x.wav"));
        assert_eq!(r.status, "failed");
        assert!(r.failure_reason.unwrap().contains("found 0"));
    }

    #[test]
    fn parse_sidecar_result_rejects_two_sentinel_lines_for_the_same_attempt() {
        let json = serde_json::json!({"status": "ok", "presenter_id": PRESENTER, "audio_sha256": "a".repeat(64), "duration_sec": 1.0, "audio_file": "x.wav"});
        let line = sentinel_result_line("att-1", &json);
        let noisy = format!("{line}\nsome noise\n{line}\n");
        let r = parse_sidecar_result(true, noisy.as_bytes(), b"", "att-1", PRESENTER, Path::new("x.wav"));
        assert_eq!(r.status, "failed");
        assert!(r.failure_reason.unwrap().contains("found 2"));
    }

    #[test]
    fn parse_sidecar_result_rejects_a_sentinel_for_a_different_attempt_id() {
        // Fix round 4 (P1.4 residual): a stray/leaked RESULT:: line for a
        // DIFFERENT attempt is a one-attempt-per-process protocol
        // violation in its own right -- it is now rejected outright
        // (never silently treated as "no result found for us", which
        // would mask exactly the kind of log-injection/confused-sidecar
        // scenario this check exists to catch).
        let json = serde_json::json!({"status": "ok", "presenter_id": PRESENTER, "audio_sha256": "a".repeat(64), "duration_sec": 1.0, "audio_file": "x.wav"});
        let foreign_line = sentinel_result_line("att-OTHER", &json);
        let r = parse_sidecar_result(true, foreign_line.as_bytes(), b"", "att-1", PRESENTER, Path::new("x.wav"));
        assert_eq!(r.status, "failed");
        let reason = r.failure_reason.unwrap();
        assert!(reason.contains("other than the expected"), "expected a foreign-sentinel rejection, got: {reason}");
    }

    #[test]
    fn parse_sidecar_result_rejects_mixed_legitimate_and_foreign_frames() {
        // Fix round 4 (P1.4 residual): FR2 silently filtered a foreign
        // frame out and still used the legitimate one underneath it --
        // that violates the one-attempt-per-process protocol (why would
        // THIS process's stdout ever legitimately carry a result for a
        // different attempt at all?). The presence of the foreign frame
        // must now reject the whole result, even though a well-formed
        // frame for OUR OWN attempt is also present.
        let ours = serde_json::json!({"status": "ok", "presenter_id": PRESENTER, "audio_sha256": "a".repeat(64), "duration_sec": 1.0, "audio_file": "x.wav"});
        let foreign = serde_json::json!({"status": "ok", "presenter_id": "someone-else", "audio_sha256": "b".repeat(64), "duration_sec": 9.0, "audio_file": "y.wav"});
        let mixed = format!(
            "{}\nsome unrelated log noise\n{}\n",
            sentinel_result_line("att-OTHER-1", &foreign),
            sentinel_result_line("att-1", &ours),
        );
        let r = parse_sidecar_result(true, mixed.as_bytes(), b"", "att-1", PRESENTER, Path::new("x.wav"));
        assert_eq!(r.status, "failed");
        let reason = r.failure_reason.unwrap();
        assert!(
            reason.contains("other than the expected"),
            "expected rejection specifically for the foreign frame's presence, got: {reason}"
        );
    }

    #[test]
    fn parse_sidecar_result_rejects_an_audio_file_path_that_does_not_match_the_expected_attempt_path() {
        let json = serde_json::json!({
            "status": "ok", "presenter_id": PRESENTER, "audio_sha256": "a".repeat(64), "duration_sec": 1.0,
            "audio_file": "C:\\somewhere\\else\\sneaky.wav",
        });
        let line = sentinel_result_line("att-1", &json);
        let r = parse_sidecar_result(true, line.as_bytes(), b"", "att-1", PRESENTER, Path::new("C:\\expected\\att-1.wav"));
        assert_eq!(r.status, "failed");
        assert!(r.failure_reason.unwrap().contains("does not match"));
    }

    #[test]
    fn parse_sidecar_result_rejects_malformed_digest_shape() {
        let json = serde_json::json!({"status": "ok", "presenter_id": PRESENTER, "audio_sha256": "not-hex", "duration_sec": 1.0, "audio_file": "x.wav"});
        let line = sentinel_result_line("att-1", &json);
        let r = parse_sidecar_result(true, line.as_bytes(), b"", "att-1", PRESENTER, Path::new("x.wav"));
        assert_eq!(r.status, "failed");
    }

    #[test]
    fn parse_sidecar_result_rejects_zero_and_negative_duration() {
        for bad_duration in [0.0, -1.0] {
            let json = serde_json::json!({"status": "ok", "presenter_id": PRESENTER, "audio_sha256": "a".repeat(64), "duration_sec": bad_duration, "audio_file": "x.wav"});
            let line = sentinel_result_line("att-1", &json);
            let r = parse_sidecar_result(true, line.as_bytes(), b"", "att-1", PRESENTER, Path::new("x.wav"));
            assert_eq!(r.status, "failed", "duration {bad_duration} must be rejected");
        }
    }

    #[test]
    fn parse_sidecar_result_surfaces_a_failed_status_with_its_reason() {
        let json = serde_json::json!({"status": "failed", "failure_reason": "consent_revoked"});
        let line = sentinel_result_line("att-1", &json);
        let r = parse_sidecar_result(true, line.as_bytes(), b"", "att-1", PRESENTER, Path::new("x.wav"));
        assert_eq!(r.status, "failed");
        assert_eq!(r.failure_reason, Some("consent_revoked".to_string()));
        assert!(r.audio_sha256.is_none());
    }

    // --- parse_sidecar_result: fix round 3, P1.4 residual tests -----------

    #[test]
    fn parse_sidecar_result_rejects_a_missing_presenter_id() {
        let json = serde_json::json!({"status": "ok", "audio_sha256": "a".repeat(64), "duration_sec": 1.0, "audio_file": "x.wav"});
        let line = sentinel_result_line("att-1", &json);
        let r = parse_sidecar_result(true, line.as_bytes(), b"", "att-1", PRESENTER, Path::new("x.wav"));
        assert_eq!(r.status, "failed");
        assert!(r.failure_reason.unwrap().contains("presenter_id is missing"));
    }

    #[test]
    fn parse_sidecar_result_rejects_a_wrong_presenter_id() {
        let json = serde_json::json!({"status": "ok", "presenter_id": "someone-else", "audio_sha256": "a".repeat(64), "duration_sec": 1.0, "audio_file": "x.wav"});
        let line = sentinel_result_line("att-1", &json);
        let r = parse_sidecar_result(true, line.as_bytes(), b"", "att-1", PRESENTER, Path::new("x.wav"));
        assert_eq!(r.status, "failed");
        let reason = r.failure_reason.unwrap();
        assert!(reason.contains("someone-else") && reason.contains(PRESENTER));
    }

    #[test]
    fn parse_sidecar_result_rejects_a_wrong_json_body_attempt_id() {
        // The sentinel line's PREFIX says att-1 (so the line is found),
        // but the JSON body's own `attempt_id` field disagrees -- this
        // must be caught, not just the prefix match.
        let json = serde_json::json!({
            "status": "ok", "presenter_id": PRESENTER, "attempt_id": "att-DIFFERENT",
            "audio_sha256": "a".repeat(64), "duration_sec": 1.0, "audio_file": "x.wav",
        });
        let line = sentinel_result_line("att-1", &json);
        let r = parse_sidecar_result(true, line.as_bytes(), b"", "att-1", PRESENTER, Path::new("x.wav"));
        assert_eq!(r.status, "failed");
        assert!(r.failure_reason.unwrap().contains("does not match the expected attempt"));
    }

    #[test]
    fn parse_sidecar_result_rejects_a_wrong_typed_json_body_attempt_id() {
        // Fix round 4 (P1.4 residual): a wrong-TYPE `attempt_id` (a number
        // instead of a string) must be rejected the same as a missing one
        // -- `as_str()` returns `None` for both, and the prior `if let
        // Some(...)` form silently let either slip through unchecked.
        let json = serde_json::json!({
            "status": "ok", "presenter_id": PRESENTER, "attempt_id": 12345,
            "audio_sha256": "a".repeat(64), "duration_sec": 1.0, "audio_file": "x.wav",
        });
        // Bypass sentinel_result_line's auto-injection entirely by
        // building the line directly -- this test needs the wrong-typed
        // field to actually be the one present, not overwritten back to
        // a correct string.
        let line = format!("RESULT::att-1::{json}");
        let r = parse_sidecar_result(true, line.as_bytes(), b"", "att-1", PRESENTER, Path::new("x.wav"));
        assert_eq!(r.status, "failed");
        assert!(r.failure_reason.unwrap().contains("missing or not a string"));
    }

    #[test]
    fn parse_sidecar_result_rejects_a_missing_json_body_attempt_id() {
        // Fix round 4 (P1.4 residual): the field being entirely absent
        // must also be rejected now, not treated as "nothing to check".
        let json = serde_json::json!({
            "status": "ok", "presenter_id": PRESENTER,
            "audio_sha256": "a".repeat(64), "duration_sec": 1.0, "audio_file": "x.wav",
        });
        let line = format!("RESULT::att-1::{json}"); // no auto-injection, built directly
        let r = parse_sidecar_result(true, line.as_bytes(), b"", "att-1", PRESENTER, Path::new("x.wav"));
        assert_eq!(r.status, "failed");
        assert!(r.failure_reason.unwrap().contains("missing or not a string"));
    }

    #[test]
    fn parse_sidecar_result_rejects_a_header_only_wav_with_no_real_data() {
        let tmp = std::env::temp_dir().join(format!(
            "pptx-test-headeronly-{}.wav",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let bytes = header_only_wav_bytes();
        std::fs::write(&tmp, &bytes).unwrap();
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(&bytes);
        let digest = format!("{:x}", hasher.finalize());
        let json = serde_json::json!({
            "status": "ok", "presenter_id": PRESENTER,
            "audio_file": tmp.to_string_lossy(), "audio_sha256": digest, "duration_sec": 3.4,
        });
        let line = sentinel_result_line("att-1", &json);
        let r = parse_sidecar_result(true, line.as_bytes(), b"", "att-1", PRESENTER, &tmp);
        assert_eq!(r.status, "failed");
        assert!(r.failure_reason.unwrap().contains("not a valid WAV"));
        std::fs::remove_file(&tmp).ok();
    }

    #[test]
    fn parse_sidecar_result_rejects_a_duration_that_does_not_match_the_real_audio() {
        let tmp = std::env::temp_dir().join(format!(
            "pptx-test-durmismatch-{}.wav",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let (bytes, real_duration) = real_wav_bytes(8000); // real_duration == 0.5s
        std::fs::write(&tmp, &bytes).unwrap();
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(&bytes);
        let digest = format!("{:x}", hasher.finalize());
        // Claims a wildly different duration than the real 0.5s of PCM.
        let claimed_duration = real_duration + 30.0;
        let json = serde_json::json!({
            "status": "ok", "presenter_id": PRESENTER,
            "audio_file": tmp.to_string_lossy(), "audio_sha256": digest, "duration_sec": claimed_duration,
        });
        let line = sentinel_result_line("att-1", &json);
        let r = parse_sidecar_result(true, line.as_bytes(), b"", "att-1", PRESENTER, &tmp);
        assert_eq!(r.status, "failed");
        assert!(r.failure_reason.unwrap().contains("does not match the claimed duration_sec"));
        std::fs::remove_file(&tmp).ok();
    }

    // --- child ownership / cancellation (real fake child processes) -------
    //
    // Uses a real OS child process (a short `cmd /c` sleep on Windows,
    // `sh -c sleep` elsewhere) through the actual `SynthesisJobs` map and
    // `pptx_video_cancel_synthesis_step` command, not simulated timing --
    // this exercises the exact reservation/registration/termination path
    // `run_synthesis_blocking` and cancel share. Since fix round 12 the
    // sleeper is an `OwnedProcess` (a real job-owned process on Windows,
    // a wrapped test child elsewhere), not a bare `Child`.
    fn spawn_sleeper(seconds: u32) -> OwnedProcess {
        let identity = AttemptIdentity::new(
            "proj-1",
            "step-sleeper",
            format!("att-sleeper-{seconds}"),
            "tok-test",
        );
        // FR22: the Windows / non-Windows split must be compile-time
        // (`#[cfg(...)]` blocks, as in `is_reparse_point`), NOT a runtime
        // `if cfg!(windows)` — the runtime form forces BOTH branches to
        // compile on every target, but `from_test_child` only exists in
        // the non-Windows `OwnedProcess` impl, so the Windows test build
        // failed with E0599. Each block below compiles on exactly one
        // platform, so the unresolvable symbol never appears there.
        #[cfg(windows)]
        {
            let program =
                std::env::var("ComSpec").unwrap_or_else(|_| r"C:\Windows\System32\cmd.exe".to_string());
            let spec = LaunchSpec::new(
                PathBuf::from(program),
                vec![
                    OsString::from("/c"),
                    OsString::from(format!("ping -n {} 127.0.0.1 > nul", seconds + 1)),
                ],
            );
            OwnedProcess::launch(identity, &spec, &|| false, Instant::now() + Duration::from_secs(10))
                .expect("spawn ping sleeper")
        }
        #[cfg(not(windows))]
        {
            let child = std::process::Command::new("sh")
                .arg("-c")
                .arg(format!("sleep {seconds}"))
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .expect("spawn sh sleeper");
            OwnedProcess::from_test_child(identity, child)
        }
    }

    #[test]
    fn cancel_on_a_reserved_slot_kills_the_child_the_instant_it_is_installed() {
        let jobs = Arc::new(Mutex::new(HashMap::<JobKey, Slot>::new()));
        let key: JobKey = ("proj-1".to_string(), "step-cancel-reserved".to_string());
        let attempt_id = "att-cancel-reserved".to_string();
        jobs.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: attempt_id.clone(),
                presenter_id: "presenter-test".to_string(),
                request_token: "req-test".to_string(),
                state: SlotState::Reserved,
            },
        );
        // Simulate the cancel API's own logic directly against the Reserved slot.
        {
            let mut guard = jobs.lock().unwrap();
            if let Some(slot) = guard.get_mut(&key) {
                assert_eq!(slot.attempt_id, attempt_id);
                slot.state = SlotState::CancelRequested;
            }
        }
        let mut owned = spawn_sleeper(30);
        // Mirror run_synthesis_blocking's own post-spawn check.
        let guard = jobs.lock().unwrap();
        let slot = guard.get(&key).unwrap();
        assert!(matches!(slot.state, SlotState::CancelRequested));
        drop(guard);
        // Fix round 12: the install-time cancel terminates the whole
        // owned tree and proves it dead — no bare kill/wait.
        let proof = owned.terminate_and_reap(Duration::from_secs(10));
        assert!(proof.is_ok(), "the owned tree must be proved dead: {:?}", proof.err());
        owned.mark_finalized();
        assert!(
            owned.try_wait_exit().is_some(),
            "the owned process must actually be reaped"
        );
    }

    #[test]
    fn cancel_with_the_wrong_attempt_id_never_touches_a_newer_attempts_child() {
        let (jobs, store) = test_jobs();
        let key: JobKey = ("proj-1".to_string(), "step-shared".to_string());
        let old_attempt = "att-old".to_string();
        let new_attempt = "att-new".to_string();
        let owned = spawn_sleeper(30);
        jobs.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: new_attempt.clone(),
                presenter_id: "presenter-test".to_string(),
                request_token: "req-test".to_string(),
                state: SlotState::Running(owned),
            },
        );

        // A stale cancel for the OLD (already-finished) attempt arrives
        // after a NEW attempt has already taken over the same key.
        let jobs_state = SynthesisJobs(jobs.clone(), store.clone());
        let cancelled = {
            let guard = jobs_state.0.lock().unwrap();
            guard.get(&key).map(|s| s.attempt_id == old_attempt).unwrap_or(false)
        };
        assert!(!cancelled, "the stale attempt id must not match the new attempt");

        // The real child (new_attempt's) must still be alive and owned.
        {
            let guard = jobs.lock().unwrap();
            let slot = guard.get(&key).expect("new attempt's slot must still be present");
            assert_eq!(slot.attempt_id, new_attempt);
            if let SlotState::Running(process) = &slot.state {
                assert!(
                    process.try_wait_exit().is_none(),
                    "the new attempt's process must still be running"
                );
            } else {
                panic!("expected Running state");
            }
        }
        // Clean up: take the newer attempt's owned process out and
        // terminate its tree (fix round 12 — no bare kill/wait).
        let mut taken = match jobs.lock().unwrap().remove(&key) {
            Some(Slot { state: SlotState::Running(process), .. }) => process,
            _ => panic!("new attempt's slot must still be present"),
        };
        assert!(
            taken.terminate_and_reap(Duration::from_secs(10)).is_ok(),
            "the newer attempt's tree must be proved dead"
        );
        taken.mark_finalized();
    }

    #[test]
    fn reservation_rejects_a_second_concurrent_attempt_for_the_same_step() {
        let jobs: Arc<Mutex<HashMap<JobKey, Slot>>> = Arc::new(Mutex::new(HashMap::new()));
        let key: JobKey = ("proj-1".to_string(), "step-dup".to_string());
        {
            let mut guard = jobs.lock().unwrap();
            guard.insert(
                key.clone(),
                Slot {
                    attempt_id: "att-first".to_string(),
                    presenter_id: "presenter-test".to_string(),
                    request_token: "req-test".to_string(),
                    state: SlotState::Reserved,
                },
            );
        }
        // Mirrors the exact check pptx_video_synthesize_step performs
        // before ever reserving a slot.
        let guard = jobs.lock().unwrap();
        assert!(
            guard.contains_key(&key),
            "a second attempt for the same step must see the first reservation and be rejected, never silently replace it"
        );
    }

    #[test]
    fn reservation_allows_the_same_step_id_in_a_different_project() {
        // Fix round 3 (P1.3 residual): the jobs map is keyed by
        // (project_id, step_id), not step_id alone -- two unrelated
        // projects that both happen to use "step-dup" must not collide.
        let jobs: Arc<Mutex<HashMap<JobKey, Slot>>> = Arc::new(Mutex::new(HashMap::new()));
        let key_a: JobKey = ("proj-a".to_string(), "step-dup".to_string());
        let key_b: JobKey = ("proj-b".to_string(), "step-dup".to_string());
        {
            let mut guard = jobs.lock().unwrap();
            guard.insert(
                key_a.clone(),
                Slot {
                    attempt_id: "att-a".to_string(),
                    presenter_id: "presenter-test".to_string(),
                    request_token: "req-test".to_string(),
                    state: SlotState::Reserved,
                },
            );
        }
        let guard = jobs.lock().unwrap();
        assert!(
            !guard.contains_key(&key_b),
            "project B's identical step id must not be blocked by project A's in-flight attempt"
        );
    }

    #[test]
    fn remove_slot_never_removes_a_different_attempts_slot() {
        let jobs: Arc<Mutex<HashMap<JobKey, Slot>>> = Arc::new(Mutex::new(HashMap::new()));
        let key: JobKey = ("proj-1".to_string(), "step-x".to_string());
        jobs.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: "att-newer".to_string(),
                presenter_id: "presenter-test".to_string(),
                request_token: "req-test".to_string(),
                state: SlotState::Reserved,
            },
        );
        // An older attempt's own cleanup call must not remove the newer
        // attempt's slot just because it shares a key.
        remove_slot(&jobs, &key, "att-older-finished-already");
        assert!(
            jobs.lock().unwrap().contains_key(&key),
            "removing by a mismatched attempt_id must be a no-op"
        );
    }

    #[test]
    fn evaluate_voice_availability_rejects_inactive_consent() {
        let consent = ConsentReceipt {
            version: 1,
            presenter_id: "x".to_string(),
            display_name: "X".to_string(),
            consent_artifact_path: "consent-artifact.mp4".to_string(),
            artifact_sha256: "deadbeef".to_string(),
            recorded_at: "2026-01-01T00:00:00Z".to_string(),
            reviewed_by: "Jason".to_string(),
            scope: vec!["voice".to_string()],
            status: "revoked".to_string(),
            granted_at: "2026-01-01T00:00:00Z".to_string(),
            revoked_at: Some("2026-01-02T00:00:00Z".to_string()),
            revoke_reason: Some("test".to_string()),
            audit_events: vec![],
        };
        let (available, reason) =
            evaluate_voice_availability(Path::new("does-not-matter"), &consent);
        assert!(!available);
        assert_eq!(reason, Some("consent not active".to_string()));
    }

    #[test]
    fn evaluate_voice_availability_rejects_consent_missing_voice_scope() {
        let consent = ConsentReceipt {
            version: 1,
            presenter_id: "x".to_string(),
            display_name: "X".to_string(),
            consent_artifact_path: "consent-artifact.mp4".to_string(),
            artifact_sha256: "deadbeef".to_string(),
            recorded_at: "2026-01-01T00:00:00Z".to_string(),
            reviewed_by: "Jason".to_string(),
            scope: vec!["face".to_string()],
            status: "active".to_string(),
            granted_at: "2026-01-01T00:00:00Z".to_string(),
            revoked_at: None,
            revoke_reason: None,
            audit_events: vec![],
        };
        let (available, reason) =
            evaluate_voice_availability(Path::new("does-not-matter"), &consent);
        assert!(!available);
        assert_eq!(
            reason,
            Some("consent scope does not include voice".to_string())
        );
    }

    // --- list_voices_in_dir: fix round 30, P1 (ConsentReceipt schema
    // tolerance / loud-not-silent malformed consent) --------------------

    fn voices_test_dir(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "pptx-test-voices-{name}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    const VOICES_TEST_ARTIFACT_BYTES: &[u8] = b"not a real mp4, just consent-artifact fixture bytes";

    fn voices_test_artifact_sha256_hex() -> String {
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(VOICES_TEST_ARTIFACT_BYTES);
        format!("{:x}", hasher.finalize())
    }

    /// Writes the presenter's `consent-artifact.mp4` (fixed known bytes,
    /// so its SHA-256 is `voices_test_artifact_sha256_hex()`) and
    /// `consent.json`, then optionally an active `enrollment.json`.
    fn write_presenter_fixture(
        presenters_dir: &Path,
        presenter_id: &str,
        consent_json: &str,
        with_active_enrollment: bool,
    ) {
        let dir = presenters_dir.join(presenter_id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("consent-artifact.mp4"), VOICES_TEST_ARTIFACT_BYTES).unwrap();
        std::fs::write(dir.join("consent.json"), consent_json).unwrap();
        if with_active_enrollment {
            // Contract enrollment (#872 fix-forward): Chatterbox,
            // contained conditionals.pt, recorded digest. The consent
            // artifact hash must be the real one for capture to bind.
            let conditionals = b"fake chatterbox conditionals";
            std::fs::write(dir.join("conditionals.pt"), conditionals).unwrap();
            let conditionals_sha256 = {
                use sha2::{Digest, Sha256};
                format!("{:x}", Sha256::digest(conditionals))
            };
            let enrollment = serde_json::json!({
                "version": 1,
                "presenter_id": presenter_id,
                "consent_receipt_version": 1,
                "consent_artifact_sha256": voices_test_artifact_sha256_hex(),
                "model_id": "chatterbox",
                "model_version": "0.1.7",
                "model_code_commit": "0000000000000000000000000000000000000000",
                "weights_sha256": "0".repeat(64),
                "reference_audio_sha256": "0".repeat(64),
                "preprocessing_version": "chatterbox-prepare-conditionals-v1",
                "speaker_embedding_path": "conditionals.pt",
                "speaker_embedding_sha256": conditionals_sha256,
                "reference_clip_path": "ref.wav",
                "created_at": "2026-01-01T00:00:00Z",
                "last_used_at": serde_json::Value::Null,
                "status": "active",
            });
            std::fs::write(
                dir.join("enrollment.json"),
                serde_json::to_string(&enrollment).unwrap(),
            )
            .unwrap();
        }
    }

    #[test]
    fn list_voices_reads_a_real_shape_legacy_consent_file_and_selects_the_voice() {
        // Byte-for-byte the real on-disk shape this fix closes: the
        // original Slice A consent.json, written before display_name/
        // recorded_at/reviewed_by/granted_at/audit_events existed on
        // ConsentReceipt. Confirmed against the actual production file
        // on this machine (narration/presenters/tyler-welch/consent.json)
        // before this fix landed: that exact shape returned `[]` from
        // pptx_video_list_voices (Tyler silently absent). This fixture
        // reproduces the identical field set, not a simplification.
        let dir = voices_test_dir("legacy-shape");
        let presenters_dir = dir.join("presenters");
        std::fs::create_dir_all(&presenters_dir).unwrap();
        let hash = voices_test_artifact_sha256_hex();
        write_presenter_fixture(
            &presenters_dir,
            "legacy-presenter",
            &format!(
                r#"{{"version":1,"presenter_id":"legacy-presenter","status":"active","scope":["voice"],"consent_artifact_path":"consent-artifact.mp4","artifact_sha256":"{hash}"}}"#
            ),
            true,
        );

        let voices = list_voices_in_dir(&presenters_dir);
        let found = voices
            .iter()
            .find(|v| v.presenter_id == "legacy-presenter")
            .unwrap_or_else(|| {
                panic!("legacy-shape presenter must be listed, got {voices:?}")
            });
        assert!(
            found.available,
            "legacy-shape consent + active enrollment + matching artifact hash must select \
             as available, got {found:?}"
        );
        assert_eq!(found.unavailable_reason, None);
        // display_name falls back to presenter_id when the legacy file
        // carries no display_name at all.
        assert_eq!(found.display_name, "legacy-presenter");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn list_voices_legacy_enrollment_is_unavailable_with_reenroll_reason() {
        // #872 fix-forward: an active-status LEGACY (OpenVoice)
        // enrollment is not an available voice for new synthesis --
        // the receipt would hash speaker_embedding.json while
        // inference loads conditionals.pt. It lists unavailable with
        // the re-enroll disposition, never silently available.
        let dir = voices_test_dir("legacy-enrollment");
        let presenters_dir = dir.join("presenters");
        std::fs::create_dir_all(&presenters_dir).unwrap();
        let hash = voices_test_artifact_sha256_hex();
        write_presenter_fixture(
            &presenters_dir,
            "legacy-voice",
            &format!(
                r#"{{"version":1,"presenter_id":"legacy-voice","status":"active","scope":["voice"],"consent_artifact_path":"consent-artifact.mp4","artifact_sha256":"{hash}"}}"#
            ),
            false,
        );
        let pdir = presenters_dir.join("legacy-voice");
        std::fs::write(pdir.join("speaker_embedding.json"), b"{\"se\": [0.1]}").unwrap();
        std::fs::write(pdir.join("conditionals.pt"), b"conds").unwrap();
        std::fs::write(
            pdir.join("enrollment.json"),
            serde_json::to_string(&serde_json::json!({
                "version": 1, "presenter_id": "legacy-voice",
                "consent_receipt_version": 1,
                "consent_artifact_sha256": hash,
                "model_id": "openvoice-v2",
                "model_version": "checkpoints_v2_0417",
                "model_code_commit": "0000000000000000000000000000000000000000",
                "weights_sha256": "0".repeat(64),
                "reference_audio_sha256": "0".repeat(64),
                "preprocessing_version": "1",
                "speaker_embedding_path": "speaker_embedding.json",
                "reference_clip_path": "ref.wav",
                "created_at": "2026-01-01T00:00:00Z",
                "last_used_at": serde_json::Value::Null,
                "status": "active",
            }))
            .unwrap(),
        )
        .unwrap();

        let voices = list_voices_in_dir(&presenters_dir);
        let found = voices
            .iter()
            .find(|v| v.presenter_id == "legacy-voice")
            .unwrap_or_else(|| panic!("legacy presenter must be listed, got {voices:?}"));
        assert!(!found.available, "legacy enrollment must not be available: {found:?}");
        let reason = found.unavailable_reason.clone().unwrap_or_default();
        assert!(reason.contains("enrollment_wrong_engine"), "reason: {reason}");
        assert!(reason.contains("re-enroll"), "reason: {reason}");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn list_voices_never_silently_drops_a_malformed_consent_file() {
        let dir = voices_test_dir("malformed");
        let presenters_dir = dir.join("presenters");
        std::fs::create_dir_all(&presenters_dir).unwrap();
        let presenter_dir = presenters_dir.join("broken-presenter");
        std::fs::create_dir_all(&presenter_dir).unwrap();
        // Missing artifact_sha256 entirely (one of the still-strictly-
        // required base fields) -- this is corrupt/incomplete, not
        // merely old-schema, and must never be silently absent from the
        // list.
        std::fs::write(
            presenter_dir.join("consent.json"),
            r#"{"version":1,"presenter_id":"broken-presenter","status":"active","scope":["voice"],"consent_artifact_path":"consent-artifact.mp4"}"#,
        )
        .unwrap();

        let voices = list_voices_in_dir(&presenters_dir);
        let found = voices
            .iter()
            .find(|v| v.presenter_id == "broken-presenter")
            .unwrap_or_else(|| {
                panic!("a malformed consent file must still be listed (unavailable), not silently dropped, got {voices:?}")
            });
        assert!(!found.available);
        assert!(
            found
                .unavailable_reason
                .as_ref()
                .is_some_and(|r| r.contains("malformed")),
            "expected a 'malformed' reason, got {:?}",
            found.unavailable_reason
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn list_voices_still_skips_a_presenter_directory_with_no_consent_file_at_all() {
        // Not a regression target of this fix: a presenter mid-enrollment
        // with no consent.json yet is legitimately not listed at all,
        // not listed as unavailable -- distinct from the malformed case.
        let dir = voices_test_dir("no-consent-yet");
        let presenters_dir = dir.join("presenters");
        let presenter_dir = presenters_dir.join("mid-enrollment");
        std::fs::create_dir_all(&presenter_dir).unwrap();

        let voices = list_voices_in_dir(&presenters_dir);
        assert!(
            !voices.iter().any(|v| v.presenter_id == "mid-enrollment"),
            "a presenter directory with no consent.json at all must not be listed, got {voices:?}"
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn list_voices_lists_an_existing_but_unreadable_consent_file_as_unavailable() {
        // Fix round 31 (P2, FR30 review): a consent.json that EXISTS but
        // cannot be read (here: it is actually a directory, so
        // `read_to_string` fails with something other than NotFound)
        // must be surfaced as unavailable, exactly like a parse
        // failure -- NOT silently skipped the way a genuinely missing
        // file is.
        let dir = voices_test_dir("unreadable");
        let presenters_dir = dir.join("presenters");
        let presenter_dir = presenters_dir.join("unreadable-presenter");
        std::fs::create_dir_all(&presenter_dir).unwrap();
        std::fs::create_dir_all(presenter_dir.join("consent.json")).unwrap();

        let voices = list_voices_in_dir(&presenters_dir);
        let found = voices
            .iter()
            .find(|v| v.presenter_id == "unreadable-presenter")
            .unwrap_or_else(|| {
                panic!("an existing-but-unreadable consent file must still be listed (unavailable), got {voices:?}")
            });
        assert!(!found.available);
        assert_eq!(
            found.display_name, "unreadable-presenter",
            "the unavailable display name must identify the presenter, not be empty"
        );
        assert!(
            found
                .unavailable_reason
                .as_ref()
                .is_some_and(|r| r.contains("unreadable")),
            "expected an 'unreadable' reason, got {:?}",
            found.unavailable_reason
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn list_voices_lists_an_invalid_utf8_consent_file_as_unavailable() {
        // Fix round 31 (P2): invalid UTF-8 is a `read_to_string` error
        // (`ErrorKind::InvalidData`), not NotFound -- the FR30 version's
        // blanket `Err(_) => continue` treated it identically to a
        // missing file and silently dropped it.
        let dir = voices_test_dir("invalid-utf8");
        let presenters_dir = dir.join("presenters");
        let presenter_dir = presenters_dir.join("badutf8-presenter");
        std::fs::create_dir_all(&presenter_dir).unwrap();
        std::fs::write(presenter_dir.join("consent.json"), [0xff, 0xfe, 0x00, 0x01]).unwrap();

        let voices = list_voices_in_dir(&presenters_dir);
        let found = voices
            .iter()
            .find(|v| v.presenter_id == "badutf8-presenter")
            .unwrap_or_else(|| {
                panic!("an invalid-UTF-8 consent file must still be listed (unavailable), got {voices:?}")
            });
        assert!(!found.available);
        assert_eq!(found.display_name, "badutf8-presenter");
        assert!(
            found
                .unavailable_reason
                .as_ref()
                .is_some_and(|r| r.contains("unreadable")),
            "expected an 'unreadable' reason, got {:?}",
            found.unavailable_reason
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn list_voices_malformed_consent_display_name_identifies_the_presenter() {
        // Fix round 31 (P2): the malformed-JSON branch had the same
        // empty-display_name bug as the unreadable-file branch.
        let dir = voices_test_dir("malformed-display-name");
        let presenters_dir = dir.join("presenters");
        let presenter_dir = presenters_dir.join("broken-presenter-b");
        std::fs::create_dir_all(&presenter_dir).unwrap();
        std::fs::write(
            presenter_dir.join("consent.json"),
            r#"{"version":1,"presenter_id":"broken-presenter-b","status":"active","scope":["voice"],"consent_artifact_path":"consent-artifact.mp4"}"#,
        )
        .unwrap();

        let voices = list_voices_in_dir(&presenters_dir);
        let found = voices
            .iter()
            .find(|v| v.presenter_id == "broken-presenter-b")
            .unwrap();
        assert_eq!(found.display_name, "broken-presenter-b");

        std::fs::remove_dir_all(&dir).ok();
    }

    // --- consent_predates_current_schema: fix round 31 (P2, FR30
    // review) -- all five #[serde(default)] fields, not three ---------

    fn consent_receipt_all_fields_present() -> ConsentReceipt {
        ConsentReceipt {
            version: 1,
            presenter_id: "p".to_string(),
            display_name: "Presenter".to_string(),
            consent_artifact_path: "consent-artifact.mp4".to_string(),
            artifact_sha256: "a".repeat(64),
            recorded_at: "2026-12-01T00:00:00Z".to_string(),
            reviewed_by: "self".to_string(),
            scope: vec!["voice".to_string()],
            status: "active".to_string(),
            granted_at: "2026-12-01T00:00:00Z".to_string(),
            revoked_at: None,
            revoke_reason: None,
            audit_events: vec![forge_capture_core::narration::ConsentAuditEvent {
                event: "consent_granted".to_string(),
                at: "2026-12-01T00:00:00Z".to_string(),
                by: "self".to_string(),
                detail: "fixture".to_string(),
            }],
        }
    }

    #[test]
    fn consent_predates_current_schema_is_false_when_all_five_fields_present() {
        assert!(!consent_predates_current_schema(&consent_receipt_all_fields_present()));
    }

    #[test]
    fn consent_predates_current_schema_catches_each_of_the_five_fields_independently() {
        // Each of these defaults ONLY the one named field -- the other
        // four stay genuinely present. The FR30 warning (recorded_at/
        // granted_at/audit_events only) missed the display_name-only
        // and reviewed_by-only cases entirely.
        let mut c = consent_receipt_all_fields_present();
        c.display_name = String::new();
        assert!(consent_predates_current_schema(&c), "display_name-only default must be caught");

        let mut c = consent_receipt_all_fields_present();
        c.recorded_at = String::new();
        assert!(consent_predates_current_schema(&c), "recorded_at-only default must be caught");

        let mut c = consent_receipt_all_fields_present();
        c.reviewed_by = String::new();
        assert!(consent_predates_current_schema(&c), "reviewed_by-only default must be caught");

        let mut c = consent_receipt_all_fields_present();
        c.granted_at = String::new();
        assert!(consent_predates_current_schema(&c), "granted_at-only default must be caught");

        let mut c = consent_receipt_all_fields_present();
        c.audit_events = Vec::new();
        assert!(consent_predates_current_schema(&c), "audit_events-only default must be caught");
    }

    // --- pptx_video_read_narration_take: fix round 30, P2 (Review
    // narration Play control) -----------------------------------------

    #[test]
    fn read_narration_take_returns_the_real_staged_wav_bytes() {
        // Fix round 31 (P1, FR30 review): the FR30 version of this test
        // wrote a raw WAV with no publication record and expected
        // success -- exactly the gap the review flagged ("mere existence
        // of a file ... is not itself proof that the sidecar's own
        // store-mediated publish path actually ran"). This now drives a
        // REAL presenter + REAL COMMITTED store intent + registry row
        // through the shared store's own public API before reading it
        // back through the real command end to end (verify_project_owns_step
        // + the real `%LOCALAPPDATA%` narration root).
        let project_id = "test-read-take-project-a";
        let presenter_id = "test-read-take-presenter-a";
        write_real_test_project(project_id, &["slide-2"]);
        let store_root = narration_root().unwrap();
        let wav_root = store_root.parent().unwrap().to_path_buf();
        let auth = fr31_make_presenter(&store_root, presenter_id);
        let (bytes, _duration) = real_wav_bytes(16000);
        fr31_commit_pptx_take(
            &store_root, &wav_root, project_id, "step-slide-2", "att-1",
            presenter_id, &auth, &bytes, "COMMITTED",
        );

        let got = pptx_video_read_narration_take(
            project_id.to_string(), "step-slide-2".to_string(), "att-1".to_string(),
        )
        .unwrap();
        assert_eq!(got, bytes);

        fr31_remove_presenter(&store_root, presenter_id);
        remove_registry_entry("att-1");
        remove_real_test_project(project_id);
    }

    #[test]
    fn read_narration_take_rejects_a_step_the_project_does_not_own() {
        let project_id = "test-read-take-project-b";
        write_real_test_project(project_id, &["slide-2"]);
        let wav_path =
            resolve_attempt_wav_path(project_id, "step-slide-9", "att-1").unwrap();
        std::fs::write(&wav_path, b"not actually owned").unwrap();

        // slide-9 is not in this project's manifest -- the read must be
        // refused by `verify_project_owns_step`, never served, even
        // though a file happens to exist at the resolved path.
        let err = pptx_video_read_narration_take(
            project_id.to_string(),
            "step-slide-9".to_string(),
            "att-1".to_string(),
        )
        .unwrap_err();
        assert!(err.contains("does not belong to project"), "got: {err}");

        remove_real_test_project(project_id);
    }

    #[test]
    fn read_narration_take_fails_loud_when_no_take_was_ever_staged() {
        let project_id = "test-read-take-project-c";
        write_real_test_project(project_id, &["slide-2"]);

        let err = pptx_video_read_narration_take(
            project_id.to_string(),
            "step-slide-2".to_string(),
            "att-never-synthesized".to_string(),
        )
        .unwrap_err();
        assert!(err.contains("no published narration take is registered"), "got: {err}");

        remove_real_test_project(project_id);
    }

    // --- read_narration_take_from_store: fix round 31 (P1, FR30 review)
    // -- store-authority binding for the Play IPC leaf, parameterized
    // over a tempdir narration root so these never touch the real
    // `%LOCALAPPDATA%`. -------------------------------------------------

    fn fr31_fresh_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "pptx-fr31-store-{tag}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn fr31_sha256_hex(data: &[u8]) -> String {
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(data);
        format!("{:x}", hasher.finalize())
    }

    /// A real presenter (consent + enrollment + embedding) under
    /// `store_root/presenters/<presenter>`, captured into a live
    /// authorization snapshot the same way `create_intent` requires --
    /// mirrors `forge-capture-core`'s own `make_presenter` test fixture
    /// exactly, using only that crate's `pub` API.
    fn fr31_make_presenter(store_root: &Path, presenter: &str) -> Value {
        use forge_capture_core::managed_output_store as store;
        let pdir = store_root.join("presenters").join(presenter);
        std::fs::create_dir_all(&pdir).unwrap();
        let artifact = pdir.join("consent-artifact.txt");
        std::fs::write(&artifact, format!("fake consent statement for {presenter}")).unwrap();
        let ahash = fr31_sha256_hex(&std::fs::read(&artifact).unwrap());
        std::fs::write(
            pdir.join("consent.json"),
            serde_json::to_string(&serde_json::json!({
                "version": 1, "presenter_id": presenter, "display_name": presenter,
                "consent_artifact_path": "consent-artifact.txt",
                "artifact_sha256": ahash, "recorded_at": "2026-12-01T00:00:00Z",
                "reviewed_by": "self", "scope": ["voice"], "status": "active",
                "granted_at": "2026-12-01T00:00:00Z", "revoked_at": null,
                "revoke_reason": null,
                "audit_events": [{"event": "consent_granted", "at": "2026-12-01T00:00:00Z",
                                  "by": "self", "detail": "fixture"}],
            }))
            .unwrap(),
        )
        .unwrap();
        // Current enrollment-artifact identity contract (#872
        // fix-forward), mirroring core's make_presenter exactly.
        let conditionals = format!("fake chatterbox conditionals for {presenter}");
        std::fs::write(pdir.join("conditionals.pt"), &conditionals).unwrap();
        std::fs::write(
            pdir.join("enrollment.json"),
            serde_json::to_string(&serde_json::json!({
                "version": 1, "presenter_id": presenter,
                "consent_receipt_version": 1, "consent_artifact_sha256": ahash,
                "model_id": "chatterbox", "model_version": "0.1.7",
                "model_code_commit": "abc123", "weights_sha256": "a".repeat(64),
                "reference_audio_sha256": "b".repeat(64),
                "preprocessing_version": "chatterbox-prepare-conditionals-v1",
                "speaker_embedding_path": "conditionals.pt",
                "speaker_embedding_sha256": fr31_sha256_hex(conditionals.as_bytes()),
                "reference_clip_path": "reference.wav",
                "created_at": "2026-12-01T00:00:00Z", "last_used_at": null,
                "status": "active",
            }))
            .unwrap(),
        )
        .unwrap();
        store::capture_authorization(store_root, presenter).unwrap()
    }

    fn fr31_remove_presenter(store_root: &Path, presenter: &str) {
        let _ = std::fs::remove_dir_all(store_root.join("presenters").join(presenter));
    }

    /// Replaces `consent-artifact.txt` with NEW bytes (new hash, same
    /// scope/status) -- the presenter's CURRENT identity no longer
    /// matches the authorization snapshot an earlier intent captured,
    /// mirroring a real re-grant/revocation-by-replacement.
    fn fr31_regrant_consent(store_root: &Path, presenter: &str) {
        let pdir = store_root.join("presenters").join(presenter);
        std::fs::write(
            pdir.join("consent-artifact.txt"),
            format!("re-granted consent statement for {presenter}"),
        )
        .unwrap();
        let ahash = fr31_sha256_hex(&std::fs::read(pdir.join("consent-artifact.txt")).unwrap());
        let mut consent: Value =
            serde_json::from_str(&std::fs::read_to_string(pdir.join("consent.json")).unwrap())
                .unwrap();
        consent["artifact_sha256"] = Value::String(ahash);
        consent["granted_at"] = Value::String("2026-12-01T11:00:00Z".to_string());
        std::fs::write(
            pdir.join("consent.json"),
            serde_json::to_string(&consent).unwrap(),
        )
        .unwrap();
    }

    /// Drives one PPTX take through the shared store's real public API
    /// (`create_intent` -> `FILES_PUBLISHED` -> registry row ->
    /// `REGISTERED` -> audit event -> `AUDITED` -> `COMMITTED`) up to
    /// `target`, then stops -- mirrors `forge-capture-core`'s own
    /// `drive_pptx_to_state`/`committed_pptx_as` test fixtures exactly,
    /// using only that crate's `pub` API, so the resulting row/intent is
    /// genuinely store-valid rather than hand-shaped JSON that happens
    /// to parse. `wav_root` is the directory directly containing
    /// `PptxVideos/` (the app-data root); `store_root` is the narration
    /// root the registry/intents live under -- the same tempdir for
    /// every test below, distinct only for the one real-`%LOCALAPPDATA%`
    /// command-level test above.
    fn fr31_commit_pptx_take(
        store_root: &Path,
        wav_root: &Path,
        project: &str,
        step: &str,
        attempt: &str,
        presenter: &str,
        auth: &Value,
        data: &[u8],
        target: &str,
    ) -> Value {
        use forge_capture_core::managed_output_store as store;
        let wav = wav_root
            .join("PptxVideos")
            .join(project)
            .join("takes")
            .join(step)
            .join(format!("{attempt}.wav"));
        std::fs::create_dir_all(wav.parent().unwrap()).unwrap();
        std::fs::write(&wav, data).unwrap();
        let sha = fr31_sha256_hex(data);
        let len = data.len() as u64;
        let destination = format!("PptxVideos/{project}/takes/{step}/{attempt}.wav");
        let _lock = store::acquire_registry_lock(store_root).unwrap();
        let intent = store::create_intent(
            store_root, "pptx", attempt, presenter, Some(project), Some(step),
            &destination, &sha, len, auth, &[],
        )
        .unwrap();
        let tx = intent["transaction_id"].as_str().unwrap().to_string();
        if target == "PREPARED" {
            return intent;
        }
        store::transition_intent(store_root, &tx, "FILES_PUBLISHED", "").unwrap();
        if target == "FILES_PUBLISHED" {
            return store::load_intent(store_root, &tx).unwrap();
        }
        let mut doc = store::read_registry(store_root).unwrap();
        let row = serde_json::json!({
            "kind": "pptx", "id": attempt, "presenter_id": presenter,
            "project_id": project, "step_id": step,
            "destination": destination, "content_sha256": sha, "content_bytes": len,
            "status": "active", "transaction_id": tx,
            "publication_state": "committed", "authorization": auth,
        });
        doc["outputs"].as_array_mut().unwrap().push(row);
        store::write_registry(store_root, &doc).unwrap();
        store::transition_intent(store_root, &tx, "REGISTERED", "").unwrap();
        if target == "REGISTERED" {
            return store::load_intent(store_root, &tx).unwrap();
        }
        store::append_audit_locked(
            store_root,
            &serde_json::json!({
                "event": "pptx_output_published", "project_id": project, "step_id": step,
                "presenter_id": presenter, "transaction_id": tx,
                "destination": destination, "content_sha256": sha,
            }),
        )
        .unwrap();
        store::transition_intent(store_root, &tx, "AUDITED", "").unwrap();
        if target == "AUDITED" {
            return store::load_intent(store_root, &tx).unwrap();
        }
        store::transition_intent(store_root, &tx, "COMMITTED", "").unwrap();
        store::load_intent(store_root, &tx).unwrap()
    }

    #[test]
    fn read_narration_take_from_store_returns_bytes_for_a_real_owned_committed_take() {
        let root = fr31_fresh_root("pass");
        let auth = fr31_make_presenter(&root, PRESENTER);
        let data = b"real committed pptx take bytes for fr31";
        fr31_commit_pptx_take(&root, &root, "proj-a", "step-1", "att-1", PRESENTER, &auth, data, "COMMITTED");

        let got = read_narration_take_from_store(&root, "proj-a", "step-1", "att-1").unwrap();
        assert_eq!(got, data);
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn read_narration_take_from_store_rejects_wrong_project_or_step() {
        let root = fr31_fresh_root("wrongbind");
        let auth = fr31_make_presenter(&root, PRESENTER);
        let data = b"bound to proj-a/step-1";
        fr31_commit_pptx_take(&root, &root, "proj-a", "step-1", "att-1", PRESENTER, &auth, data, "COMMITTED");

        let wrong_project = read_narration_take_from_store(&root, "proj-OTHER", "step-1", "att-1").unwrap_err();
        assert!(wrong_project.contains("not registered under the requested project/step"), "got: {wrong_project}");

        let wrong_step = read_narration_take_from_store(&root, "proj-a", "step-OTHER", "att-1").unwrap_err();
        assert!(wrong_step.contains("not registered under the requested project/step"), "got: {wrong_step}");

        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn read_narration_take_from_store_rejects_an_unregistered_attempt() {
        let root = fr31_fresh_root("unregistered");
        std::fs::create_dir_all(root.join("PptxVideos/proj-a/takes/step-1")).unwrap();
        std::fs::write(
            root.join("PptxVideos/proj-a/takes/step-1/att-1.wav"),
            b"a file exists but was never published through the store",
        )
        .unwrap();

        let err = read_narration_take_from_store(&root, "proj-a", "step-1", "att-1").unwrap_err();
        assert!(err.contains("no published narration take is registered"), "got: {err}");
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn read_narration_take_from_store_rejects_a_non_committed_take() {
        let root = fr31_fresh_root("notcommitted");
        let auth = fr31_make_presenter(&root, PRESENTER);
        let data = b"registered but never committed";
        // Stop at REGISTERED: the registry row exists but the intent
        // never reached COMMITTED (crash between REGISTERED and AUDITED).
        fr31_commit_pptx_take(&root, &root, "proj-a", "step-1", "att-1", PRESENTER, &auth, data, "REGISTERED");

        let err = read_narration_take_from_store(&root, "proj-a", "step-1", "att-1").unwrap_err();
        assert!(err.contains("cannot verify narration take"), "got: {err}");
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn read_narration_take_from_store_rejects_revoked_or_mismatched_authorization() {
        let root = fr31_fresh_root("revokedauth");
        let auth = fr31_make_presenter(&root, PRESENTER);
        let data = b"committed under an authorization that later changes";
        fr31_commit_pptx_take(&root, &root, "proj-a", "step-1", "att-1", PRESENTER, &auth, data, "COMMITTED");
        // Re-grant consent with NEW artifact bytes: the presenter's
        // CURRENT identity no longer matches the authorization snapshot
        // the COMMITTED intent captured at creation.
        fr31_regrant_consent(&root, PRESENTER);

        let err = read_narration_take_from_store(&root, "proj-a", "step-1", "att-1").unwrap_err();
        assert!(err.contains("cannot verify narration take"), "got: {err}");
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn read_narration_take_from_store_rejects_changed_bytes() {
        let root = fr31_fresh_root("changedbytes");
        let auth = fr31_make_presenter(&root, PRESENTER);
        let data = b"the original committed bytes";
        fr31_commit_pptx_take(&root, &root, "proj-a", "step-1", "att-1", PRESENTER, &auth, data, "COMMITTED");
        std::fs::write(
            root.join("PptxVideos/proj-a/takes/step-1/att-1.wav"),
            b"tampered bytes that do not match the registered hash",
        )
        .unwrap();

        let err = read_narration_take_from_store(&root, "proj-a", "step-1", "att-1").unwrap_err();
        assert!(err.contains("cannot verify narration take"), "got: {err}");
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn read_narration_take_from_store_rejects_a_missing_file() {
        let root = fr31_fresh_root("missingfile");
        let auth = fr31_make_presenter(&root, PRESENTER);
        let data = b"committed then deleted before playback";
        fr31_commit_pptx_take(&root, &root, "proj-a", "step-1", "att-1", PRESENTER, &auth, data, "COMMITTED");
        std::fs::remove_file(root.join("PptxVideos/proj-a/takes/step-1/att-1.wav")).unwrap();

        let err = read_narration_take_from_store(&root, "proj-a", "step-1", "att-1").unwrap_err();
        assert!(err.contains("cannot verify narration take"), "got: {err}");
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    #[cfg(windows)]
    fn read_narration_take_from_store_rejects_an_outside_leaf_reparse_point() {
        // Fix round 31 (P1): the exact gap the FR30 review identified --
        // the step DIRECTORY is real and owned, but the final LEAF
        // itself is a reparse point pointing outside the project's
        // owned PptxVideos tree. A real NTFS directory junction at the
        // leaf path (unprivileged, unlike a file symlink) proves this:
        // the test FAILS if the junction cannot be created, never
        // silently skips.
        let root = fr31_fresh_root("leafreparse");
        let auth = fr31_make_presenter(&root, PRESENTER);
        let data = b"committed real bytes before the leaf is replaced";
        fr31_commit_pptx_take(&root, &root, "proj-a", "step-1", "att-1", PRESENTER, &auth, data, "COMMITTED");
        let leaf = root
            .join("PptxVideos")
            .join("proj-a")
            .join("takes")
            .join("step-1")
            .join("att-1.wav");
        std::fs::remove_file(&leaf).unwrap();
        let outside = root.join("outside-fr31-leaf-target");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("evil.wav"), b"evil bytes outside the owner directory").unwrap();
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J", &leaf.to_string_lossy(), &outside.to_string_lossy()])
            .status()
            .expect("cmd must run to create the junction");
        assert!(status.success(), "mklink /J failed — junction test cannot run, failing loudly");

        let err = read_narration_take_from_store(&root, "proj-a", "step-1", "att-1").unwrap_err();
        assert!(
            err.contains("cannot verify narration take"),
            "a reparse point at the leaf must be rejected by containment, got: {err}"
        );
        std::fs::remove_dir_all(&root).ok();
    }

    // --- compute_wav_duration_sec: fix round 3, P1.4 residual --------------

    #[test]
    fn compute_wav_duration_sec_matches_a_real_minimal_wav() {
        let (bytes, expected) = real_wav_bytes(16000);
        let got = compute_wav_duration_sec(&bytes).unwrap();
        assert!((got - expected).abs() < 1e-9);
    }

    #[test]
    fn compute_wav_duration_sec_rejects_a_header_only_file() {
        assert!(compute_wav_duration_sec(&header_only_wav_bytes()).is_err());
    }

    #[test]
    fn compute_wav_duration_sec_rejects_a_fmt_chunk_with_zero_sample_rate() {
        let (mut bytes, _) = real_wav_bytes(8000);
        // The fmt chunk's sample_rate field starts at byte offset 24
        // (12 header + 8 fmt-chunk-header + 4 audio_format/channels).
        bytes[24..28].copy_from_slice(&0u32.to_le_bytes());
        assert!(compute_wav_duration_sec(&bytes).is_err());
    }

    // --- compute_wav_duration_sec: fix round 4, P1.4 residual (strict ------
    // RIFF/WAVE validation) ---------------------------------------------

    #[test]
    fn compute_wav_duration_sec_accepts_a_real_valid_encoder_shaped_file() {
        // Positive control: the exact shape `real_wav_bytes` produces (the
        // same shape every other passing test in this file already relies
        // on) must still be accepted after the stricter validation below --
        // the new checks must not have made the validator reject
        // everything.
        let (bytes, expected) = real_wav_bytes(16000);
        let got = compute_wav_duration_sec(&bytes).expect("a well-formed file must be accepted");
        assert!((got - expected).abs() < 1e-9);
    }

    #[test]
    fn compute_wav_duration_sec_rejects_a_non_pcm_format_tag() {
        let (mut bytes, _) = real_wav_bytes(8000);
        // The fmt chunk's format-tag field is the first two bytes of the
        // fmt chunk body, at offset 20 (12 header + 8 fmt-chunk-header).
        // 0x0002 is WAVE_FORMAT_ADPCM -- a real, non-PCM tag. Fix round 4:
        // WAVE_FORMAT_EXTENSIBLE (0xFFFE) is no longer accepted either
        // (see compute_wav_duration_sec's own comment); only tag 1 (PCM)
        // passes now.
        bytes[20..22].copy_from_slice(&0x0002u16.to_le_bytes());
        let err = compute_wav_duration_sec(&bytes).unwrap_err();
        assert!(err.contains("format tag"), "expected a format-tag rejection, got: {err}");
    }

    #[test]
    fn compute_wav_duration_sec_rejects_a_data_chunk_that_declares_more_bytes_than_are_present() {
        let (mut bytes, _) = real_wav_bytes(8000);
        // The `data` chunk's declared-size field sits right after its 4-byte
        // "data" tag, at offset (12 header + 8 + 16 fmt chunk + 4) = 40.
        let declared_too_large = (8000u32 + 4096).to_le_bytes();
        bytes[40..44].copy_from_slice(&declared_too_large);
        // Do NOT also grow `bytes` -- the file is genuinely truncated
        // relative to what it claims.
        let err = compute_wav_duration_sec(&bytes).unwrap_err();
        assert!(err.contains("truncated"), "expected a truncation rejection, got: {err}");
    }

    #[test]
    fn compute_wav_duration_sec_rejects_an_inconsistent_block_align() {
        let (mut bytes, _) = real_wav_bytes(8000);
        // block_align sits at fmt-chunk-body offset 12 (channels=2,
        // sample_rate=4..8, byte_rate=8..12), i.e. absolute offset
        // 12 + 8 + 12 = 32. Corrupt it to a value inconsistent with
        // channels=1/bits_per_sample=16 (which requires block_align=2).
        bytes[32..34].copy_from_slice(&99u16.to_le_bytes());
        let err = compute_wav_duration_sec(&bytes).unwrap_err();
        assert!(err.contains("block_align"), "expected a block_align rejection, got: {err}");
    }

    #[test]
    fn compute_wav_duration_sec_rejects_an_inconsistent_byte_rate() {
        let (mut bytes, _) = real_wav_bytes(8000);
        // byte_rate sits at fmt-chunk-body offset 8, absolute offset
        // 12 + 8 + 8 = 28.
        bytes[28..32].copy_from_slice(&123456u32.to_le_bytes());
        let err = compute_wav_duration_sec(&bytes).unwrap_err();
        assert!(err.contains("byte_rate"), "expected a byte_rate rejection, got: {err}");
    }

    #[test]
    fn compute_wav_duration_sec_rejects_an_incomplete_trailing_frame() {
        // 16-bit mono: each frame is 2 bytes. An odd data length can never
        // be a whole number of frames -- and, being the final (odd-sized)
        // chunk with no padding byte after it, this file is now ALSO
        // caught one step earlier by the fix-round-4 missing-padding check
        // (both are correct, independent rejections of the same genuinely
        // malformed file; whichever fires first, this must still error).
        let (mut bytes, _) = real_wav_bytes(8001);
        // `real_wav_bytes` wrote the real (odd) length into the data
        // chunk's own size field already; nothing else to corrupt.
        let _ = &mut bytes; // keep as constructed by real_wav_bytes(8001)
        let err = compute_wav_duration_sec(&bytes).unwrap_err();
        assert!(
            err.contains("whole number") || err.contains("padding"),
            "expected an incomplete-frame or missing-padding rejection, got: {err}"
        );
    }

    #[test]
    fn compute_wav_duration_sec_rejects_a_duplicate_fmt_chunk() {
        let (bytes, _) = real_wav_bytes(8000);
        // Splice in a second, identical fmt chunk right after the first
        // one (before "data"): RIFF(4) + size(4) + WAVE(4) + "fmt "(4) +
        // fmt_size(4) + fmt_body(16) = 36 bytes before the second chunk ID.
        let fmt_chunk_total = 8 + 16; // "fmt " + size + 16-byte body
        let first_fmt_end = 12 + fmt_chunk_total;
        let mut spliced = bytes[..first_fmt_end].to_vec();
        spliced.extend_from_slice(&bytes[12..first_fmt_end]); // duplicate fmt chunk
        spliced.extend_from_slice(&bytes[first_fmt_end..]); // original data chunk
        // Fix round 4: keep the RIFF declared size honest for the now-
        // longer file, same reasoning as the duplicate-data-chunk test
        // above -- this test is about the duplicate fmt chunk, not RIFF
        // size validation.
        let new_riff_size = (spliced.len() - 8) as u32;
        spliced[4..8].copy_from_slice(&new_riff_size.to_le_bytes());
        let err = compute_wav_duration_sec(&spliced).unwrap_err();
        assert!(err.contains("duplicate fmt"), "expected a duplicate-fmt rejection, got: {err}");
    }

    #[test]
    fn compute_wav_duration_sec_rejects_a_duplicate_data_chunk() {
        let (bytes, _) = real_wav_bytes(8000);
        // Append the entire file's data chunk a second time after itself.
        let fmt_chunk_total = 8 + 16;
        let first_fmt_end = 12 + fmt_chunk_total;
        let second_data_chunk = bytes[first_fmt_end..].to_vec();
        let mut spliced = bytes.clone();
        spliced.extend_from_slice(&second_data_chunk);
        // Fix round 4: the RIFF chunk's declared size must match the
        // (now longer) real file length, or the new RIFF-size check would
        // reject this file for the wrong reason before the chunk walk
        // ever reaches the duplicate `data` chunk this test is actually
        // exercising.
        let new_riff_size = (spliced.len() - 8) as u32;
        spliced[4..8].copy_from_slice(&new_riff_size.to_le_bytes());
        let err = compute_wav_duration_sec(&spliced).unwrap_err();
        assert!(err.contains("duplicate data"), "expected a duplicate-data rejection, got: {err}");
    }

    // --- compute_wav_duration_sec: fix round 4, P1.4 residual (RIFF size, --
    // padding, trailing bytes, extensible format) -------------------------

    #[test]
    fn compute_wav_duration_sec_rejects_a_wrong_riff_declared_size() {
        let (mut bytes, _) = real_wav_bytes(8000);
        // Claim a RIFF size that doesn't match the real file length at
        // all (previously never checked -- a file could declare anything
        // here and still be walked as if it were correctly sized).
        let wrong_size = (bytes.len() as u32).wrapping_add(1000); // off from the real bytes.len()-8
        bytes[4..8].copy_from_slice(&wrong_size.to_le_bytes());
        let err = compute_wav_duration_sec(&bytes).unwrap_err();
        assert!(err.contains("RIFF chunk declares"), "expected a RIFF-size rejection, got: {err}");
    }

    #[test]
    fn compute_wav_duration_sec_rejects_a_missing_odd_pad_byte() {
        // Build a file whose `data` chunk is deliberately odd-sized (one
        // PCM byte, not a whole 16-bit-mono frame -- so it would also fail
        // the later frame-alignment check) AND with no padding byte after
        // it, with the RIFF size kept honest so the RIFF-size check itself
        // does not mask what this test is actually exercising.
        let mut fmt_chunk = Vec::new();
        fmt_chunk.extend_from_slice(&1u16.to_le_bytes()); // PCM
        fmt_chunk.extend_from_slice(&1u16.to_le_bytes()); // mono
        fmt_chunk.extend_from_slice(&8000u32.to_le_bytes()); // sample_rate
        fmt_chunk.extend_from_slice(&16000u32.to_le_bytes()); // byte_rate = 8000*1*2
        fmt_chunk.extend_from_slice(&2u16.to_le_bytes()); // block_align
        fmt_chunk.extend_from_slice(&16u16.to_le_bytes()); // bits_per_sample
        let mut body = Vec::new();
        body.extend_from_slice(b"WAVE");
        body.extend_from_slice(b"fmt ");
        body.extend_from_slice(&(fmt_chunk.len() as u32).to_le_bytes());
        body.extend_from_slice(&fmt_chunk);
        body.extend_from_slice(b"data");
        body.extend_from_slice(&1u32.to_le_bytes()); // odd size: 1 byte
        body.push(0x11); // the single data byte, no padding byte after it
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(body.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&body);
        let err = compute_wav_duration_sec(&bytes).unwrap_err();
        assert!(err.contains("padding byte"), "expected a missing-padding rejection, got: {err}");
    }

    #[test]
    fn compute_wav_duration_sec_rejects_a_partial_trailing_chunk_header() {
        let (mut bytes, _) = real_wav_bytes(8000);
        // Append 3 stray bytes after an otherwise-complete, correctly-
        // sized file -- not enough to form another 8-byte chunk header,
        // and (with the RIFF size kept honest for the new total length)
        // must be rejected as trailing garbage, not silently ignored.
        bytes.extend_from_slice(&[0xAA, 0xBB, 0xCC]);
        let new_riff_size = (bytes.len() - 8) as u32;
        bytes[4..8].copy_from_slice(&new_riff_size.to_le_bytes());
        let err = compute_wav_duration_sec(&bytes).unwrap_err();
        assert!(
            err.contains("do not form a complete chunk header"),
            "expected a trailing-bytes rejection, got: {err}"
        );
    }

    #[test]
    fn compute_wav_duration_sec_rejects_a_zero_size_unknown_chunk_followed_by_a_malformed_tail() {
        // A zero-size chunk of an unrecognized id must not cause early
        // termination that leaves whatever comes after it unvalidated --
        // here, a malformed 3-byte tail that can never be a real chunk.
        let (bytes, _) = real_wav_bytes(8000);
        let mut extended = bytes.clone();
        extended.extend_from_slice(b"junk"); // unknown 4-byte chunk id
        extended.extend_from_slice(&0u32.to_le_bytes()); // declared size 0
        extended.extend_from_slice(&[0xAA, 0xBB, 0xCC]); // malformed tail, not a full header
        let new_riff_size = (extended.len() - 8) as u32;
        extended[4..8].copy_from_slice(&new_riff_size.to_le_bytes());
        let err = compute_wav_duration_sec(&extended).unwrap_err();
        assert!(
            err.contains("do not form a complete chunk header"),
            "expected the tail after the zero-size chunk to be validated and rejected, got: {err}"
        );
    }

    #[test]
    fn compute_wav_duration_sec_rejects_wave_format_extensible() {
        // Fix round 4: WAVE_FORMAT_EXTENSIBLE (0xFFFE) is no longer
        // accepted at all -- this module never validated its extension
        // fields (cbSize/validBitsPerSample/channelMask/SubFormat GUID),
        // so a malformed extensible fmt chunk could previously pass as
        // long as the ordinary fields looked consistent. A real-shaped
        // 16-byte fmt chunk claiming the extensible tag must now be
        // rejected outright, with no attempt to partially validate it.
        let (mut bytes, _) = real_wav_bytes(8000);
        bytes[20..22].copy_from_slice(&0xFFFEu16.to_le_bytes());
        let err = compute_wav_duration_sec(&bytes).unwrap_err();
        assert!(err.contains("format tag"), "expected a format-tag rejection, got: {err}");
    }

    // --- reconciled_late_publish_result: fix round 3, P1.3 residual -------
    // "do not report cancelled after durable publication without
    // reconciliation" -- a cancel/timeout that loses the race against
    // the sidecar's own atomic rename must still surface the real,
    // independently-reverified take, not a false cancellation/timeout.

    /// Writes one real entry into the SAME real `managed-outputs.json`
    /// `registry_confirms_publication` reads, preserving any other
    /// entries already present (read-modify-write, never a blind
    /// overwrite of a file other tests or a real local sidecar run might
    /// also be using).
    /// Writes one real v2 entry into the SAME real `managed-outputs.json`
    /// `registry_confirms_publication` reads, preserving any other
    /// entries already present (read-modify-write, never a blind
    /// overwrite of a file other tests or a real local sidecar run might
    /// also be using) -- plus the COMMITTED store intent the row names,
    /// which is the committed marker (fix round 7, integrated review, P1
    /// publication authority). Returns the transaction id, so callers can
    /// rewrite the intent state for negative tests.
    fn write_registry_entry(
        attempt_id: &str,
        presenter_id: &str,
        project_id: &str,
        step_id: &str,
        output_file: &Path,
        output_sha256: &str,
    ) -> String {
        let transaction_id = format!("tx-test-{attempt_id}");
        let destination = format!("PptxVideos/{project_id}/takes/{step_id}/{attempt_id}.wav");
        let path = narration_managed_outputs_path().unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut doc: Value = std::fs::read_to_string(&path)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_else(|| serde_json::json!({"version": 2, "outputs": []}));
        let outputs = doc["outputs"].as_array_mut().unwrap();
        outputs.retain(|o| o.get("id").and_then(|v| v.as_str()) != Some(attempt_id));
        outputs.push(serde_json::json!({
            "kind": "pptx", "id": attempt_id, "presenter_id": presenter_id,
            "project_id": project_id, "step_id": step_id,
            "destination": destination, "content_sha256": output_sha256,
            "transaction_id": transaction_id, "status": "active",
        }));
        std::fs::write(&path, serde_json::to_string(&doc).unwrap()).unwrap();
        let intent_path = narration_intent_path(&transaction_id).unwrap();
        std::fs::create_dir_all(intent_path.parent().unwrap()).unwrap();
        let content_bytes = std::fs::metadata(output_file).map(|m| m.len()).unwrap_or(0);
        let intent = serde_json::json!({
            "version": 1, "transaction_id": transaction_id,
            "kind": "pptx", "id": attempt_id, "presenter_id": presenter_id,
            "project_id": project_id, "step_id": step_id,
            "destination": destination, "content_sha256": output_sha256,
            "content_bytes": content_bytes, "authorization": {}, "derivatives": [],
            "state": "COMMITTED",
            "created_at": "2026-12-03T00:00:00Z", "updated_at": "2026-12-03T00:00:00Z",
            "history": [],
        });
        std::fs::write(&intent_path, serde_json::to_string(&intent).unwrap()).unwrap();
        transaction_id
    }

    /// Removes the registry row for `attempt_id` AND the intent file it
    /// names (looked up from the row before removal), so no orphaned
    /// COMMITTED intent can confirm a later test's file.
    fn remove_registry_entry(attempt_id: &str) {
        let Ok(path) = narration_managed_outputs_path() else {
            return;
        };
        let Some(mut doc) = std::fs::read_to_string(&path)
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        else {
            return;
        };
        let mut transaction_id: Option<String> = None;
        if let Some(outputs) = doc["outputs"].as_array_mut() {
            for o in outputs.iter() {
                if o.get("id").and_then(|v| v.as_str()) == Some(attempt_id) {
                    transaction_id = o
                        .get("transaction_id")
                        .and_then(|v| v.as_str())
                        .map(str::to_string);
                }
            }
            outputs.retain(|o| o.get("id").and_then(|v| v.as_str()) != Some(attempt_id));
        }
        let _ = std::fs::write(&path, serde_json::to_string(&doc).unwrap());
        if let Some(tx) = transaction_id {
            if let Ok(intent_path) = narration_intent_path(&tx) {
                let _ = std::fs::remove_file(&intent_path);
            }
        }
    }

    #[test]
    fn reconciled_late_publish_result_accepts_a_real_late_published_file_confirmed_in_the_registry() {
        // The take lives at its real store-owned destination:
        // PptxVideos/<project>/takes/<step>/<attempt>.wav (fix round 7).
        let project_id = "test-reconcile-ok";
        let step_id = "step-1";
        let attempt_id = format!(
            "att-reconcile-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        ensure_project_dir(project_id);
        let out_wav = resolve_attempt_wav_path(project_id, step_id, &attempt_id).unwrap();
        let (bytes, expected_duration) = real_wav_bytes(16000);
        std::fs::write(&out_wav, &bytes).unwrap();
        use sha2::{Digest, Sha256};
        let digest = format!("{:x}", Sha256::digest(&bytes));
        write_registry_entry(
            &attempt_id,
            PRESENTER,
            project_id,
            step_id,
            &out_wav,
            &digest,
        );

        let r =
            reconciled_late_publish_result(&out_wav, &attempt_id, PRESENTER, project_id, step_id);
        assert_eq!(r.status, "ok");
        assert_eq!(r.attempt_id, Some(attempt_id.clone()));
        assert_eq!(r.presenter_id, Some(PRESENTER.to_string()));
        assert!((r.duration_sec.unwrap() - expected_duration).abs() < 1e-9);
        assert_eq!(r.audio_sha256, Some(digest));

        remove_registry_entry(&attempt_id);
        std::fs::remove_file(&out_wav).ok();
        std::fs::remove_dir_all(crate::pptx_video::pptx_videos_root().unwrap().join(project_id)).ok();
    }

    #[test]
    fn reconciled_late_publish_result_fails_closed_when_the_registry_has_no_matching_entry() {
        // Fix round 4 (P1.3 residual, explicit test): valid RIFF/WAVE
        // bytes on disk alone must NOT be enough -- without a durable,
        // bound registry entry, this must report a conservative failure,
        // not a false "ok", and must leave the file exactly as found
        // (never delete evidence of an uncertain state).
        let tmp = std::env::temp_dir().join(format!(
            "pptx-test-reconcile-noregistry-{}.wav",
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let (bytes, _) = real_wav_bytes(16000);
        std::fs::write(&tmp, &bytes).unwrap();
        let attempt_id = format!("att-noreg-{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos());
        // Deliberately no write_registry_entry call for this attempt_id.

        let r = reconciled_late_publish_result(&tmp, &attempt_id, PRESENTER, "test-reconcile-noreg", "step-1");
        assert_eq!(r.status, "failed");
        assert!(
            r.failure_reason.unwrap().contains("uncertain"),
            "expected the uncertain/no-registry-confirmation reason"
        );
        assert!(tmp.is_file(), "the file must be left on disk, not deleted, on an uncertain outcome");
        std::fs::remove_file(&tmp).ok();
    }

    #[test]
    fn reconciled_late_publish_result_fails_closed_on_a_missing_file() {
        let tmp = std::env::temp_dir().join("pptx-test-reconcile-missing-does-not-exist.wav");
        std::fs::remove_file(&tmp).ok();
        let r = reconciled_late_publish_result(&tmp, "att-1", PRESENTER, "test-reconcile-missing", "step-1");
        assert_eq!(r.status, "failed");
    }

    #[test]
    fn reconciled_late_publish_result_fails_closed_on_a_header_only_file() {
        let tmp = std::env::temp_dir().join(format!(
            "pptx-test-reconcile-headeronly-{}.wav",
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::write(&tmp, header_only_wav_bytes()).unwrap();
        let r = reconciled_late_publish_result(&tmp, "att-1", PRESENTER, "test-reconcile-header", "step-1");
        assert_eq!(r.status, "failed");
        std::fs::remove_file(&tmp).ok();
    }

    // --- join_bounded: fix round 4, P1.3 residual ---------------------------

    #[test]
    fn join_bounded_returns_promptly_for_a_thread_that_finishes_immediately() {
        let handle = std::thread::spawn(|| 42);
        let r = join_bounded(handle, Duration::from_secs(5));
        assert_eq!(r, Ok(42));
    }

    #[test]
    fn join_bounded_gives_up_within_the_bound_on_a_thread_that_never_finishes() {
        // Simulates a reader thread blocked on `read()` forever because a
        // descendant process still holds the pipe open after the parent
        // was killed -- the real scenario this residual closes. The
        // spawned thread is deliberately leaked (never joined by anyone):
        // that is the documented, accepted tradeoff of bounding the WAIT
        // rather than the underlying unkillable OS thread.
        let handle: std::thread::JoinHandle<()> =
            std::thread::spawn(|| loop {
                std::thread::sleep(Duration::from_secs(3600));
            });
        let started = std::time::Instant::now();
        let r = join_bounded(handle, Duration::from_millis(100));
        assert!(r.is_err(), "expected a bound-exceeded error, got {r:?}");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "join_bounded must return promptly once its bound elapses, took {:?}",
            started.elapsed()
        );
    }

    // --- registry_confirms_publication: pure unit coverage -----------------

    // The new `registry_confirms_publication` also reads the store
    // intent file the row names, so these "pure" tests write a real
    // intent fixture next to the real registry path (the same file
    // `narration_intent_path` resolves to) and remove it afterward.
    // The out_wav path must end with the store-owned destination tail
    // `PptxVideos/<project>/takes/<step>/<attempt>.wav`.

    fn write_intent_fixture(transaction_id: &str, state: &str) {
        let intent_path = narration_intent_path(transaction_id).unwrap();
        std::fs::create_dir_all(intent_path.parent().unwrap()).unwrap();
        let intent = serde_json::json!({
            "version": 1, "transaction_id": transaction_id,
            "kind": "pptx", "id": "att-1", "presenter_id": PRESENTER,
            "project_id": "proj-1", "step_id": "step-1",
            "destination": "PptxVideos/proj-1/takes/step-1/att-1.wav",
            "content_sha256": "a".repeat(64),
            "state": state,
        });
        std::fs::write(&intent_path, serde_json::to_string(&intent).unwrap()).unwrap();
    }

    fn remove_intent_fixture(transaction_id: &str) {
        if let Ok(intent_path) = narration_intent_path(transaction_id) {
            let _ = std::fs::remove_file(&intent_path);
        }
    }

    fn v2_registry_row() -> Value {
        serde_json::json!({"outputs": [
            {"id": "att-1", "kind": "pptx", "presenter_id": PRESENTER,
             "project_id": "proj-1", "step_id": "step-1",
             "destination": "PptxVideos/proj-1/takes/step-1/att-1.wav",
             "content_sha256": "a".repeat(64), "transaction_id": "tx-test-att-1",
             "status": "active"},
        ]})
    }

    fn v2_out_wav() -> &'static Path {
        Path::new(
            r"C:\Users\x\AppData\Local\FORGE Capture\PptxVideos\proj-1\takes\step-1\att-1.wav",
        )
    }

    #[test]
    fn registry_confirms_publication_requires_every_field_to_match_exactly() {
        let reg = v2_registry_row();
        write_intent_fixture("tx-test-att-1", "COMMITTED");
        let hash = "a".repeat(64);
        assert!(registry_confirms_publication(
            &reg,
            "att-1",
            PRESENTER,
            "proj-1",
            "step-1",
            v2_out_wav(),
            &hash
        ));
        assert!(
            !registry_confirms_publication(
                &reg,
                "att-DIFFERENT",
                PRESENTER,
                "proj-1",
                "step-1",
                v2_out_wav(),
                &hash
            ),
            "wrong attempt_id must not match"
        );
        assert!(
            !registry_confirms_publication(
                &reg,
                "att-1",
                "someone-else",
                "proj-1",
                "step-1",
                v2_out_wav(),
                &hash
            ),
            "wrong presenter must not match"
        );
        assert!(
            !registry_confirms_publication(
                &reg,
                "att-1",
                PRESENTER,
                "proj-OTHER",
                "step-1",
                v2_out_wav(),
                &hash
            ),
            "wrong project must not match"
        );
        assert!(
            !registry_confirms_publication(
                &reg,
                "att-1",
                PRESENTER,
                "proj-1",
                "step-OTHER",
                v2_out_wav(),
                &hash
            ),
            "wrong step must not match"
        );
        assert!(
            !registry_confirms_publication(
                &reg,
                "att-1",
                PRESENTER,
                "proj-1",
                "step-1",
                Path::new(r"C:\y.wav"),
                &hash
            ),
            "wrong output path must not match"
        );
        assert!(
            !registry_confirms_publication(
                &reg,
                "att-1",
                PRESENTER,
                "proj-1",
                "step-1",
                v2_out_wav(),
                &"b".repeat(64)
            ),
            "wrong hash must not match"
        );
        remove_intent_fixture("tx-test-att-1");
    }

    #[test]
    fn registry_confirms_publication_rejects_an_inactive_status() {
        let reg = serde_json::json!({"outputs": [
            {"id": "att-1", "kind": "pptx", "presenter_id": PRESENTER,
             "project_id": "proj-1", "step_id": "step-1",
             "destination": "PptxVideos/proj-1/takes/step-1/att-1.wav",
             "content_sha256": "a".repeat(64), "transaction_id": "tx-test-att-1",
             "status": "revoked"},
        ]});
        assert!(!registry_confirms_publication(
            &reg,
            "att-1",
            PRESENTER,
            "proj-1",
            "step-1",
            v2_out_wav(),
            &"a".repeat(64)
        ));
    }

    #[test]
    fn registry_confirms_publication_rejects_a_row_without_a_committed_intent() {
        // Fix round 7: the row alone is not proof -- its
        // `publication_state` is written at REGISTERED, before the audit
        // event and the COMMITTED flip. A PREPARED (or missing) intent
        // must not confirm the publication.
        let reg = v2_registry_row();
        write_intent_fixture("tx-test-att-1", "PREPARED");
        assert!(
            !registry_confirms_publication(
                &reg,
                "att-1",
                PRESENTER,
                "proj-1",
                "step-1",
                v2_out_wav(),
                &"a".repeat(64)
            ),
            "a PREPARED intent must not confirm"
        );
        remove_intent_fixture("tx-test-att-1");
        assert!(
            !registry_confirms_publication(
                &reg,
                "att-1",
                PRESENTER,
                "proj-1",
                "step-1",
                v2_out_wav(),
                &"a".repeat(64)
            ),
            "a missing intent must not confirm"
        );
    }

    #[test]
    fn registry_confirms_publication_rejects_a_legacy_pptx_step_row() {
        // Fix round 7: legacy `kind: "pptx_step"` rows (the pre-store
        // local upsert's shape, no transaction) never confirm.
        let reg = serde_json::json!({"outputs": [
            {"job_id": "att-1", "kind": "pptx_step", "presenter_id": PRESENTER,
             "output_file": r"C:\x.wav", "output_sha256": "a".repeat(64), "status": "active"},
        ]});
        assert!(!registry_confirms_publication(&reg, "att-1", PRESENTER, "proj-1", "step-1", v2_out_wav(), &"a".repeat(64)));
    }

    // --- run_synthesis_blocking's terminal-removal race, at the map/lock --
    // level (fix round 3, P1.3 residual) -- mirrors the exact fixed logic
    // using real child processes, the same established pattern the
    // existing cancel/ownership tests above use (run_synthesis_blocking
    // itself hardcodes the real Python venv sidecar path and is not
    // independently invokable with a fake process in this test module).

    #[test]
    fn a_cancel_arriving_after_try_wait_observes_exit_must_not_touch_the_removed_slot() {
        // Mirrors the fixed ordering: the poller observes the exit code
        // and removes the slot INSIDE that same lock acquisition, before
        // a concurrent cancel can ever run. This proves that once removed,
        // a subsequent cancel attempt for the same attempt_id is correctly
        // a no-op rather than silently "succeeding" against a slot that no
        // longer represents a live child.
        let jobs = Arc::new(Mutex::new(HashMap::<JobKey, Slot>::new()));
        let key: JobKey = ("proj-1".to_string(), "step-race".to_string());
        let attempt_id = "att-race".to_string();
        let owned = spawn_sleeper(0); // exits almost immediately
        jobs.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: attempt_id.clone(),
                presenter_id: "presenter-test".to_string(),
                request_token: "req-test".to_string(),
                state: SlotState::Running(owned),
            },
        );
        // Wait for the real child to actually exit.
        let mut taken: Option<OwnedProcess> = None;
        loop {
            let mut guard = jobs.lock().unwrap();
            let exited = match guard.get(&key) {
                Some(slot) if slot.attempt_id == attempt_id => match &slot.state {
                    SlotState::Running(process) => process.try_wait_exit(),
                    _ => None,
                },
                _ => None,
            };
            if exited.is_some() {
                // Fixed behavior: remove inside this same lock
                // acquisition, atomically with the observation.
                taken = guard.remove(&key).and_then(|slot| match slot.state {
                    SlotState::Running(process) => Some(process),
                    _ => None,
                });
                break;
            }
            drop(guard);
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(taken.is_some(), "the exited process must have been taken out of the slot");
        // A "cancel" for this exact attempt, arriving after the above,
        // must see nothing to cancel -- the race window the old code left
        // open (separate lock acquisitions for try_wait vs remove_slot) no
        // longer exists.
        let guard = jobs.lock().unwrap();
        let still_matches = guard.get(&key).map(|s| s.attempt_id == attempt_id).unwrap_or(false);
        assert!(!still_matches, "the slot must already be gone, atomically, by the time any cancel could run");
        drop(guard);
        if let Some(mut process) = taken {
            // The tree is already dead (the child exited); prove it and
            // finalize so the Drop backstop stays silent.
            let _ = process.wait_tree_empty(Duration::from_secs(5));
            process.mark_finalized();
        }
    }

    // --- fix round 12: Job Object ownership ------------------------------
    //
    // The Windows-only tests below prove the P1 correction on the
    // platform where Job Objects exist (the FR11 failure mode was the
    // parent dying in ~25 ms while the model child survived). The
    // Linux test proves the fail-closed half: no unowned launch is
    // ever possible there.

    #[test]
    #[cfg(windows)]
    fn cancel_terminates_the_whole_job_tree() {
        // A sleeper that spawns a REAL descendant (a second ping via
        // `start`), so the job holds at least two processes.
        // Terminating must leave ZERO processes behind.
        let identity = AttemptIdentity::new("proj-1", "step-tree", "att-tree", "tok-tree");
        let program =
            std::env::var("ComSpec").unwrap_or_else(|_| r"C:\Windows\System32\cmd.exe".to_string());
        let spec = LaunchSpec::new(
            PathBuf::from(program),
            vec![
                OsString::from("/c"),
                OsString::from(
                    "start /min ping -n 30 127.0.0.1 > nul & ping -n 30 127.0.0.1 > nul",
                ),
            ],
        );
        let mut owned = OwnedProcess::launch(
            identity,
            &spec,
            &|| false,
            Instant::now() + Duration::from_secs(10),
        )
        .expect("spawn tree sleeper");
        // Wait until the descendant actually exists (bounded): the job
        // must hold at least the cmd plus one spawned ping.
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            match owned.active_processes() {
                Ok(n) if n >= 2 => break,
                _ => {
                    assert!(
                        Instant::now() < deadline,
                        "the sleeper never produced a descendant within 10s"
                    );
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        }
        let proof = owned.terminate_and_reap(Duration::from_secs(30));
        assert!(proof.is_ok(), "termination must prove the tree dead: {:?}", proof.err());
        owned.mark_finalized();
        assert_eq!(
            owned.active_processes().unwrap_or(u32::MAX),
            0,
            "no process of the cancelled tree may survive"
        );
        assert!(owned.try_wait_exit().is_some(), "the direct child must be reaped");
    }

    #[test]
    #[cfg(windows)]
    fn launch_fails_closed_when_job_creation_fails() {
        let identity = AttemptIdentity::new("proj-1", "step-fault", "att-fault-job", "tok-fault");
        let program =
            std::env::var("ComSpec").unwrap_or_else(|_| r"C:\Windows\System32\cmd.exe".to_string());
        let mut spec = LaunchSpec::new(
            PathBuf::from(program),
            vec![OsString::from("/c"), OsString::from("ping -n 2 127.0.0.1 > nul")],
        );
        spec.faults.fail_job_create = true;
        let result = OwnedProcess::launch(
            identity,
            &spec,
            &|| false,
            Instant::now() + Duration::from_secs(10),
        );
        let failure = result.expect_err("job creation failure must fail the launch");
        assert!(
            matches!(&failure.error, OwnedProcessError::JobFailed(_)),
            "expected JobFailed, got {:?}",
            failure.error
        );
        assert!(failure.no_tree_proved, "a failed job creation must leave nothing unproved");
    }

    #[test]
    #[cfg(windows)]
    fn launch_fails_closed_when_assignment_fails() {
        let identity = AttemptIdentity::new("proj-1", "step-fault", "att-fault-assign", "tok-fault");
        let program =
            std::env::var("ComSpec").unwrap_or_else(|_| r"C:\Windows\System32\cmd.exe".to_string());
        let mut spec = LaunchSpec::new(
            PathBuf::from(program),
            vec![OsString::from("/c"), OsString::from("ping -n 2 127.0.0.1 > nul")],
        );
        spec.faults.fail_assign = true;
        let result = OwnedProcess::launch(
            identity,
            &spec,
            &|| false,
            Instant::now() + Duration::from_secs(10),
        );
        let failure = result.expect_err("assignment failure must fail the launch");
        assert!(
            matches!(&failure.error, OwnedProcessError::AssignmentFailed(_)),
            "expected AssignmentFailed, got {:?}",
            failure.error
        );
        assert!(failure.no_tree_proved, "a failed assignment must leave nothing unproved");
    }

    #[test]
    #[cfg(windows)]
    fn launch_refuses_a_pre_resume_cancel() {
        let identity =
            AttemptIdentity::new("proj-1", "step-precancel", "att-precancel", "tok-precancel");
        let program =
            std::env::var("ComSpec").unwrap_or_else(|_| r"C:\Windows\System32\cmd.exe".to_string());
        let spec = LaunchSpec::new(
            PathBuf::from(program),
            vec![OsString::from("/c"), OsString::from("ping -n 2 127.0.0.1 > nul")],
        );
        let result = OwnedProcess::launch(
            identity,
            &spec,
            &|| true,
            Instant::now() + Duration::from_secs(10),
        );
        let failure = result.expect_err("a pre-resume cancel must refuse the launch");
        assert!(
            matches!(&failure.error, OwnedProcessError::Cancelled(_)),
            "expected Cancelled, got {:?}",
            failure.error
        );
        assert!(failure.no_tree_proved, "a refused launch must leave nothing unproved");
    }

    #[test]
    #[cfg(not(windows))]
    fn launch_fails_closed_on_unsupported_platform() {
        let identity = AttemptIdentity::new("proj-1", "step-linux", "att-linux", "tok-linux");
        let spec = LaunchSpec::new(
            PathBuf::from("/bin/sh"),
            vec![OsString::from("-c"), OsString::from("sleep 1")],
        );
        let result = OwnedProcess::launch(
            identity,
            &spec,
            &|| false,
            Instant::now() + Duration::from_secs(10),
        );
        let failure = result.expect_err("a launch on a non-Windows platform must fail closed");
        assert!(
            matches!(&failure.error, OwnedProcessError::UnsupportedPlatform(_)),
            "expected UnsupportedPlatform, got {:?}",
            failure.error
        );
        assert!(failure.no_tree_proved, "a refused launch must leave nothing unproved");
    }

    #[test]
    fn shutdown_terminates_live_trees() {
        let jobs = test_synthesis_jobs();
        let key: JobKey = ("proj-1".to_string(), "step-shutdown".to_string());
        let attempt_id = "att-shutdown".to_string();
        let owned = spawn_sleeper(30);
        jobs.0.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: attempt_id.clone(),
                presenter_id: "presenter-test".to_string(),
                request_token: "req-test".to_string(),
                state: SlotState::Running(owned),
            },
        );
        // A Reserved slot must be marked CancelRequested, not killed.
        let reserved_key: JobKey = ("proj-1".to_string(), "step-shutdown-reserved".to_string());
        jobs.0.lock().unwrap().insert(
            reserved_key.clone(),
            Slot {
                attempt_id: "att-shutdown-reserved".to_string(),
                presenter_id: "presenter-test".to_string(),
                request_token: "req-test".to_string(),
                state: SlotState::Reserved,
            },
        );
        let unproved = shutdown_all_synthesis_jobs(&jobs, Duration::from_secs(10));
        assert!(unproved.is_empty(), "every live tree must be proved dead: {unproved:?}");
        let guard = jobs.0.lock().unwrap();
        assert!(!guard.contains_key(&key), "the terminated attempt's slot must be gone");
        let reserved = guard.get(&reserved_key).expect("the reserved slot must still be present");
        assert!(
            matches!(reserved.state, SlotState::CancelRequested),
            "a reserved slot must be marked CancelRequested at shutdown"
        );
    }

    // --- fix round 13: blocking uncertain state for unproved --------
    // --- process-tree cleanup -----------------------------------------
    // The fault injection in `OwnedProcess::set_fail_proof` makes
    // `wait_tree_empty`, `terminate_and_reap`, and `join_readers`
    // fail as if the tree could not be proved dead, so these tests
    // are deterministic on every platform (including this VM's
    // non-Windows stub) and on real Windows, where the app suite
    // actually runs. Every test proves the same invariant for its
    // scenario: the key stays blocked in `UncertainCleanup` and no
    // `ok` / confirmed-`cancelled` terminal result is emitted until
    // a reconciliation proves the tree dead.

    /// A unique attempt id, so registry entries and take paths never
    /// collide between tests running in the same process.
    fn unique_attempt(prefix: &str) -> String {
        format!(
            "{prefix}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        )
    }

    /// Writes a VALID late publication for `attempt_id` (a real
    /// parseable WAV at its real store-owned destination, with a
    /// matching active registry entry and COMMITTED intent), so a
    /// test can prove an unproved tree never lets that publication
    /// through as an `ok` result. Returns the WAV path. Callers
    /// must call `remove_registry_entry(attempt_id)` when done.
    fn write_valid_late_publication(project_id: &str, step_id: &str, attempt_id: &str) -> PathBuf {
        ensure_project_dir(project_id);
        let out_wav = resolve_attempt_wav_path(project_id, step_id, attempt_id).unwrap();
        let (bytes, _duration) = real_wav_bytes(16000);
        std::fs::write(&out_wav, &bytes).unwrap();
        use sha2::{Digest, Sha256};
        let digest = format!("{:x}", Sha256::digest(&bytes));
        write_registry_entry(attempt_id, PRESENTER, project_id, step_id, &out_wav, &digest);
        out_wav
    }

    /// A fresh jobs map bound to a fresh temporary durable store
    /// (fix round 14): one isolated store per test, so no test
    /// reads another test's records and no test touches the real
    /// `%LOCALAPPDATA%` store. The directory is left under the
    /// system temp dir (same class of test litter as the real
    /// project dirs these tests already leave behind).
    static TEST_STORE_COUNTER: AtomicU64 = AtomicU64::new(0);

    fn test_jobs() -> (
        Arc<Mutex<HashMap<JobKey, Slot>>>,
        Arc<Mutex<SynthesisDurableStore>>,
    ) {
        let n = TEST_STORE_COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "forge-synthesis-records-test-{}-{n}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        (
            Arc::new(Mutex::new(HashMap::<JobKey, Slot>::new())),
            Arc::new(Mutex::new(SynthesisDurableStore::for_dir(dir))),
        )
    }

    /// A jobs pair bound to an EXISTING durable store directory
    /// (fix round 16): two instances over one directory are two
    /// Capture processes sharing one store, so a test can prove
    /// the cross-process fence — one store, two `SynthesisJobs`,
    /// the real OS record-store lock between them. The directory
    /// must already exist (created by `test_jobs`); the instance
    /// restores lazily through `ensure_durable_restored`, exactly
    /// like a restarted process.
    fn test_jobs_on_dir(
        dir: &Path,
    ) -> (
        Arc<Mutex<HashMap<JobKey, Slot>>>,
        Arc<Mutex<SynthesisDurableStore>>,
    ) {
        (
            Arc::new(Mutex::new(HashMap::<JobKey, Slot>::new())),
            Arc::new(Mutex::new(SynthesisDurableStore::for_dir(dir.to_path_buf()))),
        )
    }

    /// A `SynthesisJobs` bound to a fresh temporary durable store
    /// (fix round 14), for tests that drive the `SynthesisJobs`
    /// struct itself (shutdown, cancel commands).
    fn test_synthesis_jobs() -> SynthesisJobs {
        let (jobs, store) = test_jobs();
        SynthesisJobs(jobs, store)
    }

    /// The durable store directory behind a test jobs pair, so a
    /// test can simulate a restart (a fresh jobs map + fresh store
    /// handle over the same directory) or inspect the records.
    fn test_store_dir(store: &Arc<Mutex<SynthesisDurableStore>>) -> PathBuf {
        store
            .lock()
            .unwrap()
            .dir
            .clone()
            .expect("a test store always has a directory")
    }

    /// The latest durable record for one exact identity in a test
    /// store, or `None` when the attempt has no records.
    fn latest_test_record(
        store: &Arc<Mutex<SynthesisDurableStore>>,
        identity: &AttemptIdentity,
    ) -> Option<AttemptRecord> {
        let dir = test_store_dir(store);
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            warnings.is_empty(),
            "the test store must load cleanly: {warnings:?}"
        );
        latest_durable_record(&records, identity).cloned()
    }

    /// Serializes the proof-gate tests (fix round 14): the gate is
    /// process-wide and tests run in parallel, so each gate test
    /// holds this lock for its whole body.
    static GATE_TEST_LOCK: Mutex<()> = Mutex::new(());

    /// Arm the proof gate. Returns `(started, release)`: the test
    /// waits on `started` until `finish_synthesis` reaches proof,
    /// asserts while proof is paused, then sends on `release` to
    /// let proof run.
    fn arm_proof_gate() -> (std::sync::mpsc::Receiver<()>, std::sync::mpsc::Sender<()>) {
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        *PROOF_GATE.lock().unwrap() = Some(ProofGate {
            started: started_tx,
            release: release_rx,
        });
        (started_rx, release_tx)
    }

    fn disarm_proof_gate() {
        *PROOF_GATE.lock().unwrap() = None;
    }

    /// Arm the reconcile gate. Returns `(started, release)`: the
    /// test waits on `started` until `reconcile_synthesis_step`
    /// commits its durable proof claim, asserts while the proof is
    /// paused, then sends on `release` to let the proof run.
    /// Takes `GATE_TEST_LOCK` in the test body, like the proof
    /// gate — the gate is process-wide.
    fn arm_reconcile_gate() -> (std::sync::mpsc::Receiver<()>, std::sync::mpsc::Sender<()>) {
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        *RECONCILE_GATE.lock().unwrap() = Some(ReconcileGate {
            started: started_tx,
            release: release_rx,
        });
        (started_rx, release_tx)
    }

    fn disarm_reconcile_gate() {
        *RECONCILE_GATE.lock().unwrap() = None;
    }

    // --- fix round 17, P1.2: real-process helper harness --------
    // The FR16 "cross-process" battery ran two instances in ONE
    // process (two `SynthesisJobs` over one directory, racing two
    // `std::thread::spawn` calls) — they serialized on the static
    // process mutex even if the OS file lock were absent, and every
    // proof claim named the same PID. That cannot prove the OS
    // interprocess fence or independent PID behavior. These tests
    // spawn the test binary itself as a separate helper process
    // (independent address space, its own PID, its own process
    // mutex) against the same record directory, exercising the
    // production OS lock and the production PID-liveness path.
    //
    // The helper is the test `synthesis_test_helper_process`
    // below, run `#[ignore]`d so the normal suite never runs it
    // as an ordinary test; the parent spawns
    // `std::env::current_exe()` with that test's full name plus
    // `--exact --ignored --nocapture` and drives it through
    // `FORGE_SYNTHESIS_HELPER_*` env vars. Rendezvous is files in
    // a per-spawn temp dir: the helper writes its result file,
    // then its ready file; the parent asserts, then writes the go
    // file (or lets the `HelperChild` drop-kill it). A wrong test
    // name makes the harness exit 0 with "0 tests ran" and no
    // ready file — every parent asserts the ready file exists
    // (and reads the result file) before asserting anything else,
    // so a silent no-op can never pass.
    const HELPER_TEST_NAME: &str = "pptx_narration_synthesis::tests::synthesis_test_helper_process";

    /// A spawned helper process. Drop-kills the child, so a
    /// parent test that fails (or panics) before writing the go
    // file never leaves a helper holding a key.
    struct HelperChild {
        child: std::process::Child,
        result_file: PathBuf,
        ready_file: PathBuf,
        go_file: PathBuf,
        stderr_file: PathBuf,
        /// Fix round 18: the rendezvous marker files (only for
        /// the rendezvous race). `acquiring_file` is written by
        /// the helper just before it contends for the shared
        /// record-store guard — diagnostic only, never proof of
        /// contention; `seam_file` is written when it reaches the
        /// seam inside the guarded transaction. Fix round 19:
        /// `contended_file` is written only after the helper's
        /// nonblocking probe observes the OS lock-busy /
        /// `WouldBlock` result — that observed busy result is the
        /// contention evidence the parent waits for. The parent
        /// releases the helper by writing its go file (shared with
        /// the other hold actions). `None` for every other action.
        acquiring_file: Option<PathBuf>,
        seam_file: Option<PathBuf>,
        contended_file: Option<PathBuf>,
        /// 872 reservation-test root cause fix: the restore
        /// barrier files (see `rendezvous_restore_barrier_files`).
        /// `restored_file` is written by the helper once its
        /// unconditional pre-seam restore completes;
        /// `restored_go_file` is written by the parent once BOTH
        /// helpers' `restored_file`s exist, releasing them together
        /// toward the seam. `None` for every other action.
        restored_file: Option<PathBuf>,
        restored_go_file: Option<PathBuf>,
    }

    impl Drop for HelperChild {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    impl HelperChild {
        /// Wait for the helper's ready file, or panic naming the
        /// result and stderr files so a helper failure is
        /// diagnosable instead of a bare timeout.
        fn wait_ready(&mut self, timeout: Duration) {
            let deadline = Instant::now() + timeout;
            while Instant::now() < deadline {
                if self.ready_file.exists() {
                    return;
                }
                if let Ok(Some(_)) = self.child.try_wait() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            let result = std::fs::read_to_string(&self.result_file)
                .unwrap_or_else(|_| "(no result file)".to_string());
            let stderr = std::fs::read_to_string(&self.stderr_file)
                .unwrap_or_else(|_| "(no stderr file)".to_string());
            panic!(
                "the helper process did not become ready within {timeout:?}; result file: {result}; stderr: {stderr}"
            );
        }

        /// Let the helper proceed past its hold point.
        fn go(&self) {
            std::fs::write(&self.go_file, "go").expect("the go file must be writable");
        }

        /// Wait for the helper to exit after `go`, or panic
        /// naming the result and stderr files.
        fn wait_exit(&mut self, timeout: Duration) {
            let deadline = Instant::now() + timeout;
            loop {
                match self.child.try_wait() {
                    Ok(Some(status)) => {
                        assert!(
                            status.success(),
                            "the helper process must exit successfully, got: {status}; result file: {}; stderr: {}",
                            std::fs::read_to_string(&self.result_file)
                                .unwrap_or_else(|_| "(no result file)".to_string()),
                            std::fs::read_to_string(&self.stderr_file)
                                .unwrap_or_else(|_| "(no stderr file)".to_string()),
                        );
                        return;
                    }
                    Ok(None) => {
                        if Instant::now() > deadline {
                            panic!(
                                "the helper process did not exit within {timeout:?}; result file: {}",
                                std::fs::read_to_string(&self.result_file)
                                    .unwrap_or_else(|_| "(no result file)".to_string()),
                            );
                        }
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    Err(e) => panic!("could not wait on the helper process: {e}"),
                }
            }
        }

        /// The helper's result file contents (empty when the
        /// helper never wrote one).
        fn result(&self) -> String {
            std::fs::read_to_string(&self.result_file).unwrap_or_default()
        }

        /// The helper process id, from its result file.
        fn pid(&self) -> u32 {
            self.result()
                .lines()
                .find_map(|line| line.strip_prefix("pid=")?.parse().ok())
                .expect("the helper must report its pid")
        }

        /// The helper has signalled it is about to contend for
        /// the shared record-store guard (fix round 18 rendezvous
        /// only; false for every other action).
        fn is_acquiring(&self) -> bool {
            self.acquiring_file
                .as_ref()
                .map(|f| f.exists())
                .unwrap_or(false)
        }

        /// The helper has reached the rendezvous seam inside the
        /// guarded reservation transaction (fix round 18
        /// rendezvous only; false for every other action).
        fn is_at_seam(&self) -> bool {
            self.seam_file.as_ref().map(|f| f.exists()).unwrap_or(false)
        }

        /// The helper's nonblocking probe observed the OS lock
        /// busy — another process holds the record-store guard
        /// right now (fix round 19 rendezvous only; false for
        /// every other action). This is the contention evidence:
        /// unlike `is_acquiring`, it cannot be true for a helper
        /// that merely intended to acquire and was descheduled
        /// before reaching the lock call.
        fn is_contended(&self) -> bool {
            self.contended_file
                .as_ref()
                .map(|f| f.exists())
                .unwrap_or(false)
        }

        /// 872 reservation-test root cause fix: the helper has
        /// finished its unconditional pre-seam restore and is
        /// waiting at the restore barrier (rendezvous only; false
        /// for every other action).
        fn is_restored(&self) -> bool {
            self.restored_file
                .as_ref()
                .map(|f| f.exists())
                .unwrap_or(false)
        }

        /// Release the helper past the restore barrier, toward the
        /// seam (rendezvous only).
        fn go_restored(&self) {
            if let Some(f) = &self.restored_go_file {
                std::fs::write(f, "go").expect("the restored-go file must be writable");
            }
        }
    }

    /// Spawn the helper for one action against one record
    /// directory. `fault` selects the fault the helper arms for
    /// `transition_with_fault` (ignored by the other actions):
    /// `lock_open` | `lock` | `dirty` | `append` | `sync` |
    /// `none`; for `reserve_with_rendezvous` it also selects the
    /// negative control (`bypass_lock` bypasses the OS lock in the
    /// helper's own process). The parent must call `wait_ready`
    /// before asserting anything about the helper.
    fn spawn_helper(
        action: &str,
        fault: &str,
        dir: &Path,
        key: &JobKey,
        attempt: &str,
        token: &str,
        tag: &str,
    ) -> HelperChild {
        let base = std::env::temp_dir().join(format!(
            "forge-synthesis-helper-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let ready_file = base.join("ready");
        let go_file = base.join("go");
        let result_file = base.join("result");
        let stderr_file = base.join("stderr");
        // Fix round 18: the rendezvous marker files, only for the
        // rendezvous race. The helper writes `acquiring` just
        // before it contends for the shared record-store guard and
        // `seam` when it reaches the seam inside the guarded
        // transaction; fix round 19 adds `contended`, written only
        // after its nonblocking probe observes the OS lock busy.
        // The parent releases it by writing its go file. Other
        // actions never set the rendezvous env, so the seam stays
        // inert for them.
        let (acquiring_file, seam_file, contended_file) = if action == "reserve_with_rendezvous" {
            (
                Some(base.join("acquiring")),
                Some(base.join("seam")),
                Some(base.join("contended")),
            )
        } else {
            (None, None, None)
        };
        // 872 reservation-test root cause fix: the restore barrier
        // files, only for the rendezvous race (see
        // `rendezvous_restore_barrier_files`).
        let (restored_file, restored_go_file) = if action == "reserve_with_rendezvous" {
            (Some(base.join("restored")), Some(base.join("restored-go")))
        } else {
            (None, None)
        };
        let stderr_handle = std::fs::File::create(&stderr_file).unwrap();
        let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
        cmd.arg(HELPER_TEST_NAME)
            .arg("--exact")
            .arg("--ignored")
            .arg("--nocapture")
            .env("FORGE_SYNTHESIS_HELPER_ACTION", action)
            .env("FORGE_SYNTHESIS_HELPER_FAULT", fault)
            .env("FORGE_SYNTHESIS_HELPER_DIR", dir)
            .env("FORGE_SYNTHESIS_HELPER_PROJECT", &key.0)
            .env("FORGE_SYNTHESIS_HELPER_STEP", &key.1)
            .env("FORGE_SYNTHESIS_HELPER_ATTEMPT", attempt)
            .env("FORGE_SYNTHESIS_HELPER_TOKEN", token)
            .env("FORGE_SYNTHESIS_HELPER_READY_FILE", &ready_file)
            .env("FORGE_SYNTHESIS_HELPER_GO_FILE", &go_file)
            .env("FORGE_SYNTHESIS_HELPER_RESULT_FILE", &result_file)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::from(stderr_handle));
        // Fix round 18: activate the rendezvous seam only for the
        // rendezvous race. The seam files are the ones this parent
        // polls; the go file is the release the parent writes.
        // Fix round 19 adds the contended file: the helper writes
        // it only after its nonblocking probe observes the OS lock
        // busy, and the parent waits for it (see
        // `wait_for_rendezvous`).
        if let (Some(acquiring), Some(seam), Some(contended)) =
            (&acquiring_file, &seam_file, &contended_file)
        {
            cmd.env("FORGE_SYNTHESIS_HELPER_RENDEZVOUS", "1")
                .env(
                    "FORGE_SYNTHESIS_HELPER_RENDEZVOUS_ACQUIRING_FILE",
                    acquiring,
                )
                .env("FORGE_SYNTHESIS_HELPER_RENDEZVOUS_SEAM_FILE", seam)
                .env("FORGE_SYNTHESIS_HELPER_RENDEZVOUS_GO_FILE", &go_file)
                .env(
                    "FORGE_SYNTHESIS_HELPER_RENDEZVOUS_CONTENDED_FILE",
                    contended,
                );
        }
        // 872 reservation-test root cause fix: wire the restore
        // barrier env vars whenever the rendezvous is active (the
        // helper checks the same `FORGE_SYNTHESIS_HELPER_RENDEZVOUS`
        // flag already set above).
        if let (Some(restored), Some(restored_go)) = (&restored_file, &restored_go_file) {
            cmd.env("FORGE_SYNTHESIS_HELPER_RENDEZVOUS_RESTORED_FILE", restored)
                .env(
                    "FORGE_SYNTHESIS_HELPER_RENDEZVOUS_RESTORED_GO_FILE",
                    restored_go,
                );
        }
        let child = cmd.spawn().expect("the helper process must spawn");
        HelperChild {
            child,
            result_file,
            ready_file,
            go_file,
            stderr_file,
            acquiring_file,
            seam_file,
            contended_file,
            restored_file,
            restored_go_file,
        }
    }

    /// One env var for the helper, or a panic naming it — a
    /// missing var is a harness bug, never a test outcome.
    fn helper_env(name: &str) -> String {
        std::env::var(name).unwrap_or_else(|_| panic!("the helper needs env {name}"))
    }

    /// The real-process helper (fix round 17, P1.2). `#[ignore]`d
    /// so the normal suite skips it; the parent spawns this test
    /// binary with this test's name. With no action env var it is
    /// a no-op pass, so running it directly can never fail the
    /// suite — but the parent asserts the result file, so a
    /// silent no-op can never pass a real-process test either.
    #[test]
    #[ignore]
    fn synthesis_test_helper_process() {
        let Ok(action) = std::env::var("FORGE_SYNTHESIS_HELPER_ACTION") else {
            return;
        };
        helper_main(&action);
    }

    /// The helper's work, by action. Every action writes its
    /// result file before its ready file (hold actions) or before
    /// exiting (exit actions), so the parent can assert on the
    /// result even when the helper dies.
    fn helper_main(action: &str) {
        let dir = PathBuf::from(helper_env("FORGE_SYNTHESIS_HELPER_DIR"));
        let project = helper_env("FORGE_SYNTHESIS_HELPER_PROJECT");
        let step = helper_env("FORGE_SYNTHESIS_HELPER_STEP");
        let attempt = helper_env("FORGE_SYNTHESIS_HELPER_ATTEMPT");
        let token = helper_env("FORGE_SYNTHESIS_HELPER_TOKEN");
        let ready_file = PathBuf::from(helper_env("FORGE_SYNTHESIS_HELPER_READY_FILE"));
        let go_file = PathBuf::from(helper_env("FORGE_SYNTHESIS_HELPER_GO_FILE"));
        let result_file = PathBuf::from(helper_env("FORGE_SYNTHESIS_HELPER_RESULT_FILE"));
        let key: JobKey = (project.clone(), step.clone());
        let (jobs, store) = test_jobs_on_dir(&dir);
        let mut result = vec![format!("pid={}", std::process::id())];
        let write_result = |lines: &[String]| {
            std::fs::write(&result_file, lines.join("\n"))
                .expect("the result file must be writable");
        };
        match action {
            // Reserve once and exit: the reservation race (two
            // helpers, one key) and the restart tests.
            "reserve_and_exit" => {
                match try_reserve(&jobs, &store, &key, &attempt, PRESENTER, &token) {
                    Ok(()) => result.push("reserve=ok".to_string()),
                    Err(e) => result.push(format!("reserve=err:{e}")),
                }
                write_result(&result);
            }
            // Reserve through the fix-round-18 rendezvous seam:
            // the parent holds both helpers at the seam inside the
            // guarded reservation transaction, then releases them
            // together, so the one-winner property is proved by
            // the OS lock, not by timing. With fault
            // "bypass_lock" the OS lock is bypassed in this
            // process (negative control): the helper reaches the
            // seam and appends without exclusion, so both helpers
            // win.
            "reserve_with_rendezvous" => {
                if helper_env("FORGE_SYNTHESIS_HELPER_FAULT") == "bypass_lock" {
                    test_store_lock_fault_set_bypass(&dir, true);
                }
                match try_reserve(&jobs, &store, &key, &attempt, PRESENTER, &token) {
                    Ok(()) => result.push("reserve=ok".to_string()),
                    Err(e) => result.push(format!("reserve=err:{e}")),
                }
                write_result(&result);
            }
            // Reserve, claim the live proof owner durably, and
            // hold: the parent asserts a second process cannot
            // release or reserve while this process is alive.
            "claim_and_hold" => {
                match try_reserve(&jobs, &store, &key, &attempt, PRESENTER, &token) {
                    Ok(()) => result.push("reserve=ok".to_string()),
                    Err(e) => {
                        result.push(format!("reserve=err:{e}"));
                        write_result(&result);
                        return;
                    }
                }
                jobs.lock().unwrap().insert(
                    key.clone(),
                    Slot {
                        attempt_id: attempt.clone(),
                        presenter_id: PRESENTER.to_string(),
                        request_token: token.clone(),
                        state: SlotState::Finalizing,
                    },
                );
                let transition = transition_marker_to_uncertain(
                    &jobs,
                    &store,
                    &key,
                    &attempt,
                    "helper: claim the live proof owner",
                );
                result.push(format!("transition={transition:?}"));
                write_result(&result);
                std::fs::write(&ready_file, "ready").expect("the ready file must be writable");
                wait_for_go_file(&go_file);
            }
            // Reserve, claim the live proof owner durably, and
            // exit at once — a crash while holding the claim. The
            // parent asserts the claim is stale (releasable) once
            // this process is gone.
            "claim_and_exit" => {
                match try_reserve(&jobs, &store, &key, &attempt, PRESENTER, &token) {
                    Ok(()) => result.push("reserve=ok".to_string()),
                    Err(e) => {
                        result.push(format!("reserve=err:{e}"));
                        write_result(&result);
                        return;
                    }
                }
                jobs.lock().unwrap().insert(
                    key.clone(),
                    Slot {
                        attempt_id: attempt.clone(),
                        presenter_id: PRESENTER.to_string(),
                        request_token: token.clone(),
                        state: SlotState::Finalizing,
                    },
                );
                let transition = transition_marker_to_uncertain(
                    &jobs,
                    &store,
                    &key,
                    &attempt,
                    "helper: claim the live proof owner, then exit",
                );
                result.push(format!("transition={transition:?}"));
                write_result(&result);
            }
            // Reserve, install a Finalizing marker, arm one fault,
            // and transition: the proof claim must fail and the
            // marker must stay. Holds so the parent can assert a
            // second process cannot release or reserve while this
            // process is alive — then exits on `go`, so the parent
            // can assert the release is allowed once the reserver
            // is dead (except the dirty mode, where the store
            // itself stays unclean).
            "transition_with_fault" => {
                match try_reserve(&jobs, &store, &key, &attempt, PRESENTER, &token) {
                    Ok(()) => result.push("reserve=ok".to_string()),
                    Err(e) => {
                        result.push(format!("reserve=err:{e}"));
                        write_result(&result);
                        return;
                    }
                }
                jobs.lock().unwrap().insert(
                    key.clone(),
                    Slot {
                        attempt_id: attempt.clone(),
                        presenter_id: PRESENTER.to_string(),
                        request_token: token.clone(),
                        state: SlotState::Finalizing,
                    },
                );
                let fault = helper_env("FORGE_SYNTHESIS_HELPER_FAULT");
                match fault.as_str() {
                    "lock_open" => test_store_lock_fault_set_open(&dir, true),
                    "lock" => test_store_lock_fault_set_lock(&dir, true),
                    "dirty" => {
                        use std::io::Write;
                        let path = dir.join(format!("{attempt}.jsonl"));
                        let mut file = std::fs::OpenOptions::new()
                            .create(true)
                            .append(true)
                            .open(&path)
                            .expect("the record file must open for append");
                        file.write_all(b"{not json\n")
                            .expect("the garbage line must append");
                    }
                    "append" => test_append_fault_set(&dir, 0, true),
                    "sync" => test_append_fault_set_sync(&dir, true),
                    "none" => {}
                    other => panic!("unknown helper fault: {other}"),
                }
                let transition = transition_marker_to_uncertain(
                    &jobs,
                    &store,
                    &key,
                    &attempt,
                    "helper: transition with a fault armed",
                );
                result.push(format!("transition={transition:?}"));
                let marker = {
                    let guard = jobs.lock().unwrap();
                    match guard.get(&key) {
                        Some(slot) if slot.attempt_id == attempt => match &slot.state {
                            SlotState::Finalizing => "Finalizing",
                            SlotState::Cancelling => "Cancelling",
                            SlotState::UncertainCleanup(_) => "UncertainCleanup",
                            _ => "other",
                        },
                        _ => "gone",
                    }
                    .to_string()
                };
                result.push(format!("marker={marker}"));
                write_result(&result);
                std::fs::write(&ready_file, "ready").expect("the ready file must be writable");
                wait_for_go_file(&go_file);
            }
            // Install uncertainty with a live sleeper owner, then
            // reconcile paused at the gate (the durable proof
            // claim has committed): the parent asserts a second
            // process cannot release while this reconciler holds
            // the claim. On `go` the reconcile runs to completion
            // and proves the tree dead.
            "reconcile_and_hold" => {
                let _gate_lock = GATE_TEST_LOCK.lock().unwrap();
                match try_reserve(&jobs, &store, &key, &attempt, PRESENTER, &token) {
                    Ok(()) => result.push("reserve=ok".to_string()),
                    Err(e) => {
                        result.push(format!("reserve=err:{e}"));
                        write_result(&result);
                        return;
                    }
                }
                let owned = spawn_sleeper(30);
                install_uncertain(
                    &jobs,
                    &store,
                    &key,
                    &attempt,
                    UncertainEvidence {
                        owner: Some(owned),
                        reason: "helper: unproved tree".to_string(),
                        presenter_id: PRESENTER.to_string(),
                        request_token: token.clone(),
                        proof_owner_live: false,
                        release_claimed: false,
                    },
                );
                let (started, release) = arm_reconcile_gate();
                let jobs2 = jobs.clone();
                let store2 = store.clone();
                let key2 = key.clone();
                let attempt2 = attempt.clone();
                let handle = std::thread::spawn(move || {
                    reconcile_synthesis_step(&jobs2, &store2, &key2, &attempt2)
                });
                match started.recv_timeout(Duration::from_secs(30)) {
                    Ok(()) => result.push("reconcile=started".to_string()),
                    Err(e) => {
                        result.push(format!("reconcile=gate_timeout:{e}"));
                        write_result(&result);
                        return;
                    }
                }
                write_result(&result);
                std::fs::write(&ready_file, "ready").expect("the ready file must be writable");
                wait_for_go_file(&go_file);
                let _ = release.send(());
                match join_bounded(handle, Duration::from_secs(60)) {
                    Ok(Ok(reconciled)) => {
                        result.push(format!("reconciled={reconciled}"));
                    }
                    Ok(Err(e)) => result.push(format!("reconcile=err:{e}")),
                    Err(e) => result.push(format!("reconcile=join_timeout:{e}")),
                }
                write_result(&result);
                disarm_reconcile_gate();
            }
            // Reserve, launch, and finalize paused at the proof
            // gate: the parent asserts a second process cannot
            // release or reserve while this finalizer is live.
            // On `go` the finalizer settles — its terminal commit
            // must stand (or stand down as AlreadyDecided when
            // another party already decided).
            "finalize_and_hold" => {
                let _gate_lock = GATE_TEST_LOCK.lock().unwrap();
                match try_reserve(&jobs, &store, &key, &attempt, PRESENTER, &token) {
                    Ok(()) => result.push("reserve=ok".to_string()),
                    Err(e) => {
                        result.push(format!("reserve=err:{e}"));
                        write_result(&result);
                        return;
                    }
                }
                let mut owned = spawn_sleeper(30);
                // Pre-kill the sleeper (the FR14 control pattern):
                // proof then returns at once instead of waiting
                // out the drain budget on a live child. The gate
                // — not the tree — is what this helper pauses on.
                owned
                    .terminate_and_reap(Duration::from_secs(5))
                    .expect("pre-kill the sleeper for the control");
                owned.mark_finalized();
                let outcome =
                    install_launched(&jobs, &store, &key, &attempt, PRESENTER, &token, owned);
                if !matches!(outcome, InstallOutcome::Proceed) {
                    result.push("install=not-proceed".to_string());
                    write_result(&result);
                    return;
                }
                result.push("install=Proceed".to_string());
                let out_wav = write_valid_late_publication(&project, &step, &attempt);
                let (started, release) = arm_proof_gate();
                let jobs2 = jobs.clone();
                let store2 = store.clone();
                let key2 = key.clone();
                let attempt2 = attempt.clone();
                let token2 = token.clone();
                let handle = std::thread::spawn(move || {
                    let taken = take_for_finalizing(&mut jobs2.lock().unwrap(), &key2, &attempt2)
                        .expect("the Running slot must transfer into a Finalizing marker");
                    finish_synthesis(
                        &jobs2,
                        &store2,
                        &key2,
                        &attempt2,
                        PRESENTER,
                        &token2,
                        &out_wav,
                        None,
                        false,
                        Some(taken),
                    )
                });
                match started.recv_timeout(Duration::from_secs(30)) {
                    Ok(()) => result.push("finish=started".to_string()),
                    Err(e) => {
                        result.push(format!("finish=gate_timeout:{e}"));
                        write_result(&result);
                        return;
                    }
                }
                write_result(&result);
                std::fs::write(&ready_file, "ready").expect("the ready file must be writable");
                wait_for_go_file(&go_file);
                let _ = release.send(());
                match join_bounded(handle, Duration::from_secs(60)) {
                    Ok(finished) => {
                        result.push(format!("finish_status={}", finished.status));
                    }
                    Err(e) => result.push(format!("finish=join_timeout:{e}")),
                }
                let identity =
                    AttemptIdentity::new(project.clone(), step.clone(), &attempt, &token);
                if let Some(record) = latest_test_record(&store, &identity) {
                    result.push(format!("durable={}", record.disposition));
                }
                write_result(&result);
                remove_registry_entry(&attempt);
                disarm_proof_gate();
            }
            other => {
                result.push(format!("action=unknown:{other}"));
                write_result(&result);
            }
        }
    }

    /// The helper's hold loop: poll for the parent's go file.
    /// Bounded at 120s, so a forgotten helper never lingers
    /// forever — the parent normally writes `go` (or drop-kills
    /// the child) long before that.
    fn wait_for_go_file(go_file: &Path) {
        let deadline = Instant::now() + Duration::from_secs(120);
        while Instant::now() < deadline {
            if go_file.exists() {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// 872 reservation-test root cause fix: wait until BOTH helpers
    /// have finished their unconditional pre-seam restore, then
    /// release them together. Restore takes the same cross-process
    /// OS lock the seam below holds artificially for up to 60s;
    /// without this barrier whichever helper reaches the seam first
    /// starves the other's restore-lock acquisition for the full
    /// hold, deterministically timing out `wait_for_rendezvous`
    /// before either helper gets anywhere near the seam. Bounded
    /// like every other rendezvous wait; a timeout here means
    /// restore itself did not complete for one helper, named in the
    /// panic exactly like a seam-wait failure.
    fn wait_for_both_restored(a: &mut HelperChild, b: &mut HelperChild, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if a.is_restored() && b.is_restored() {
                a.go_restored();
                b.go_restored();
                return;
            }
            if a.child.try_wait().ok().flatten().is_some()
                || b.child.try_wait().ok().flatten().is_some()
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!(
            "the reservation restore barrier did not form within {timeout:?}; A restored={} result={:?} stderr={:?}; B restored={} result={:?} stderr={:?}",
            a.is_restored(),
            a.result(),
            std::fs::read_to_string(&a.stderr_file).unwrap_or_default(),
            b.is_restored(),
            b.result(),
            std::fs::read_to_string(&b.stderr_file).unwrap_or_default(),
        );
    }

    /// Wait until one rendezvous helper is at the seam and the
    /// other has observed OS lock contention (fix round 19).
    /// Bounded, so a stuck race fails with both helpers' result
    /// and stderr files named instead of hanging the suite; the
    /// `HelperChild` drop-kill reaps the children. The formed
    /// rendezvous is what makes the race deterministic: the helper
    /// at the seam holds the guard, and the other's `contended`
    /// marker proves its nonblocking probe observed the OS
    /// lock-busy / `WouldBlock` result while the seam holder held
    /// the guard — so the second helper is provably contending
    /// for the lock at release time, and its re-load happens only
    /// after the winner's append. Fix round 18 accepted the
    /// `acquiring` marker here instead, but that marker is
    /// written before the lock call, so a helper could be
    /// descheduled after writing it and the race could still
    /// resolve sequentially; `acquiring` is diagnostic only and
    /// is never accepted as proof of contention anymore.
    fn wait_for_rendezvous(a: &mut HelperChild, b: &mut HelperChild, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if (a.is_at_seam() && b.is_contended()) || (b.is_at_seam() && a.is_contended()) {
                return;
            }
            if a.child.try_wait().ok().flatten().is_some()
                || b.child.try_wait().ok().flatten().is_some()
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        panic!(
            "the reservation rendezvous did not form within {timeout:?}; A acquiring={} at-seam={} contended={} result={:?} stderr={:?}; B acquiring={} at-seam={} contended={} result={:?} stderr={:?}",
            a.is_acquiring(),
            a.is_at_seam(),
            a.is_contended(),
            a.result(),
            std::fs::read_to_string(&a.stderr_file).unwrap_or_default(),
            b.is_acquiring(),
            b.is_at_seam(),
            b.is_contended(),
            b.result(),
            std::fs::read_to_string(&b.stderr_file).unwrap_or_default(),
        );
    }

    /// Wait until BOTH rendezvous helpers are at the seam (fix
    /// round 18, negative control). Bounded like
    /// `wait_for_rendezvous`: with the OS lock bypassed, both
    /// helpers reach the seam — each loaded an empty store and
    /// admitted — before either appends.
    fn wait_for_both_at_seam(a: &mut HelperChild, b: &mut HelperChild, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if a.is_at_seam() && b.is_at_seam() {
                return;
            }
            if a.child.try_wait().ok().flatten().is_some()
                || b.child.try_wait().ok().flatten().is_some()
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        panic!(
            "both helpers did not reach the reservation seam within {timeout:?}; A acquiring={} at-seam={} result={:?} stderr={:?}; B acquiring={} at-seam={} result={:?} stderr={:?}",
            a.is_acquiring(),
            a.is_at_seam(),
            a.result(),
            std::fs::read_to_string(&a.stderr_file).unwrap_or_default(),
            b.is_acquiring(),
            b.is_at_seam(),
            b.result(),
            std::fs::read_to_string(&b.stderr_file).unwrap_or_default(),
        );
    }

    #[test]
    fn explicit_cancel_with_terminate_failure_blocks_the_key_until_reconciled() {
        let (jobs, store) = test_jobs();
        let key: JobKey = ("proj-fr13-cancel".to_string(), "step-cancel".to_string());
        let attempt_id = unique_attempt("att-fr13-cancel");
        let owned = spawn_sleeper(30);
        owned.set_fail_proof(true);
        jobs.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: attempt_id.clone(),
                presenter_id: PRESENTER.to_string(),
                request_token: "req-fr13-cancel".to_string(),
                state: SlotState::Running(owned),
            },
        );

        // The cancel must NOT report success: the tree could not be
        // proved dead, so the key stays blocked.
        let err = cancel_synthesis_step(&jobs, &store, &key, &attempt_id)
            .expect_err("an unproved termination must be an error, never Ok(true)");
        assert!(
            err.contains("could not prove"),
            "expected an unproved-tree error, got: {err}"
        );
        assert!(
            slot_is_uncertain_for(&jobs, &key, &attempt_id),
            "the key must be in the blocking uncertain state after an unproved cancel"
        );

        // A retry fails closed while the key is uncertain: the
        // reservation check rejects it (mirrored here at the map
        // level — the same check the synthesize command performs
        // before reserving a slot).
        {
            let guard = jobs.lock().unwrap();
            let slot = guard
                .get(&key)
                .expect("the uncertain record must still be present");
            assert!(
                matches!(slot.state, SlotState::UncertainCleanup(_)),
                "a retry must see the blocking record, not a free key"
            );
        }

        // Reconciliation while the fault is still set stays blocked.
        let reconciled = reconcile_synthesis_step(&jobs, &store, &key, &attempt_id);
        assert!(
            reconciled.is_err(),
            "reconcile must fail while the tree is still unproved: {reconciled:?}"
        );
        assert!(slot_is_uncertain_for(&jobs, &key, &attempt_id));

        // Once the fault clears, reconciliation proves the tree dead
        // and frees the key.
        clear_retained_proof_fault(&jobs, &key, &attempt_id);
        assert!(
            reconcile_synthesis_step(&jobs, &store, &key, &attempt_id).unwrap(),
            "reconcile must release the key once the tree can be proved dead"
        );
        assert!(
            !jobs.lock().unwrap().contains_key(&key),
            "the key must be free after reconciliation"
        );
        // Fix round 14: the reconcile also releases the durable
        // record, so a restart after the release does not re-block.
        let identity = AttemptIdentity::new(
            key.0.clone(),
            key.1.clone(),
            &attempt_id,
            "req-fr13-cancel",
        );
        let record = latest_test_record(&store, &identity)
            .expect("the reconcile must release the durable record");
        assert_eq!(
            record.disposition, "released_proved",
            "the durable record must say released_proved, got: {}",
            record.disposition
        );
    }

    #[test]
    fn install_time_cancel_with_terminate_failure_blocks_the_key_until_reconciled() {
        let (jobs, store) = test_jobs();
        let key: JobKey = ("proj-fr13-install".to_string(), "step-install".to_string());
        let attempt_id = unique_attempt("att-fr13-install");
        jobs.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: attempt_id.clone(),
                presenter_id: PRESENTER.to_string(),
                request_token: "req-fr13-install".to_string(),
                state: SlotState::Reserved,
            },
        );
        // A cancel races in before the launch is installed.
        {
            let mut guard = jobs.lock().unwrap();
            if let Some(slot) = guard.get_mut(&key) {
                slot.state = SlotState::CancelRequested;
            }
        }
        let owned = spawn_sleeper(30);
        owned.set_fail_proof(true);
        let outcome = install_launched(
            &jobs,
            &store,
            &key,
            &attempt_id,
            PRESENTER,
            "req-fr13-install",
            owned,
        );
        let result = match outcome {
            InstallOutcome::Terminal(result) => result,
            InstallOutcome::Proceed => {
                panic!("a CancelRequested install must terminate, never proceed")
            }
        };
        assert_eq!(
            result.status, "failed",
            "an unproved install-time cancel must fail, never report cancelled"
        );
        assert!(
            result
                .failure_reason
                .as_ref()
                .map(|r| r.contains("could not prove"))
                .unwrap_or(false),
            "the failure must name the unproved tree: {:?}",
            result.failure_reason
        );
        assert!(
            slot_is_uncertain_for(&jobs, &key, &attempt_id),
            "the key must be blocked after an unproved install-time cancel"
        );

        assert!(reconcile_synthesis_step(&jobs, &store, &key, &attempt_id).is_err());
        clear_retained_proof_fault(&jobs, &key, &attempt_id);
        assert!(reconcile_synthesis_step(&jobs, &store, &key, &attempt_id).unwrap());
        assert!(!jobs.lock().unwrap().contains_key(&key));
    }

    #[test]
    fn timeout_with_unproved_tree_never_returns_ok_over_a_valid_late_publication() {
        let project_id = "test-fr13-timeout";
        let step_id = "step-timeout";
        let attempt_id = unique_attempt("att-fr13-timeout");
        let out_wav = write_valid_late_publication(project_id, step_id, &attempt_id);
        let (jobs, store) = test_jobs();
        let key: JobKey = (project_id.to_string(), step_id.to_string());
        let owned = spawn_sleeper(30);
        owned.set_fail_proof(true);
        let result = finish_synthesis(
            &jobs,
            &store,
            &key,
            &attempt_id,
            PRESENTER,
            "req-fr13-timeout",
            &out_wav,
            Some(Err("synthesis exceeded 300s".to_string())),
            false,
            Some(owned),
        );
        assert_ne!(
            result.status, "ok",
            "a timeout over an unproved tree must never return ok, even with a valid late publication on disk"
        );
        assert_eq!(result.status, "failed");
        assert!(
            slot_is_uncertain_for(&jobs, &key, &attempt_id),
            "the key must be blocked after an unproved timeout"
        );
        assert!(reconcile_synthesis_step(&jobs, &store, &key, &attempt_id).is_err());
        clear_retained_proof_fault(&jobs, &key, &attempt_id);
        assert!(reconcile_synthesis_step(&jobs, &store, &key, &attempt_id).unwrap());
        assert!(!jobs.lock().unwrap().contains_key(&key));
        remove_registry_entry(&attempt_id);
    }

    #[test]
    fn timeout_with_proved_tree_reconciles_a_valid_late_publication() {
        // Control for the test above: the same timeout + valid late
        // publication, but with the tree provable, must still
        // reconcile to `ok` — the fix refuses the publication only
        // over an UNPROVED tree, it does not disable late-publish
        // reconciliation.
        let project_id = "test-fr13-timeout-ok";
        let step_id = "step-timeout-ok";
        let attempt_id = unique_attempt("att-fr13-timeout-ok");
        let out_wav = write_valid_late_publication(project_id, step_id, &attempt_id);
        let (jobs, store) = test_jobs();
        let key: JobKey = (project_id.to_string(), step_id.to_string());
        let owned = spawn_sleeper(30);
        let result = finish_synthesis(
            &jobs,
            &store,
            &key,
            &attempt_id,
            PRESENTER,
            "req-fr13-timeout-ok",
            &out_wav,
            Some(Err("synthesis exceeded 300s".to_string())),
            false,
            Some(owned),
        );
        assert_eq!(
            result.status, "ok",
            "a proved timeout must still reconcile a valid late publication: {:?}",
            result.failure_reason
        );
        assert!(!slot_is_uncertain_for(&jobs, &key, &attempt_id));
        remove_registry_entry(&attempt_id);
    }

    #[test]
    fn direct_exit_with_unproved_tree_never_returns_ok_over_a_valid_late_publication() {
        let project_id = "test-fr13-direct";
        let step_id = "step-direct";
        let attempt_id = unique_attempt("att-fr13-direct");
        let out_wav = write_valid_late_publication(project_id, step_id, &attempt_id);
        let (jobs, store) = test_jobs();
        let key: JobKey = (project_id.to_string(), step_id.to_string());
        let owned = spawn_sleeper(30);
        owned.set_fail_proof(true);
        let result = finish_synthesis(
            &jobs,
            &store,
            &key,
            &attempt_id,
            PRESENTER,
            "req-fr13-direct",
            &out_wav,
            Some(Ok(0)),
            false,
            Some(owned),
        );
        assert_ne!(
            result.status, "ok",
            "a direct exit over an unproved tree must never return ok, even with a valid late publication on disk"
        );
        assert_eq!(result.status, "failed");
        assert!(
            slot_is_uncertain_for(&jobs, &key, &attempt_id),
            "the key must be blocked after an unproved direct exit"
        );
        assert!(reconcile_synthesis_step(&jobs, &store, &key, &attempt_id).is_err());
        clear_retained_proof_fault(&jobs, &key, &attempt_id);
        assert!(reconcile_synthesis_step(&jobs, &store, &key, &attempt_id).unwrap());
        assert!(!jobs.lock().unwrap().contains_key(&key));
        remove_registry_entry(&attempt_id);
    }

    #[test]
    fn direct_exit_with_proved_tree_frees_the_key_despite_a_protocol_failure() {
        // Control: the same direct exit with a provable tree, but
        // the sleeper prints no RESULT sentinel, so the result is a
        // protocol failure — and the key must still be FREE, because
        // the tree was proved dead. A failed result over a proved
        // tree never blocks the key; only an unproved tree does.
        let project_id = "test-fr13-direct-ok";
        let step_id = "step-direct-ok";
        let attempt_id = unique_attempt("att-fr13-direct-ok");
        ensure_project_dir(project_id);
        let out_wav = resolve_attempt_wav_path(project_id, step_id, &attempt_id).unwrap();
        let (jobs, store) = test_jobs();
        let key: JobKey = (project_id.to_string(), step_id.to_string());
        let owned = spawn_sleeper(30);
        let result = finish_synthesis(
            &jobs,
            &store,
            &key,
            &attempt_id,
            PRESENTER,
            "req-fr13-direct-ok",
            &out_wav,
            Some(Ok(0)),
            false,
            Some(owned),
        );
        assert_eq!(result.status, "failed");
        assert!(!slot_is_uncertain_for(&jobs, &key, &attempt_id));
        assert!(
            !jobs.lock().unwrap().contains_key(&key),
            "a proved direct exit must leave the key free"
        );
    }

    #[test]
    fn shutdown_with_terminate_failure_blocks_the_key_until_reconciled() {
        let jobs = test_synthesis_jobs();
        let key: JobKey = (
            "proj-fr13-shutdown".to_string(),
            "step-shutdown".to_string(),
        );
        let attempt_id = unique_attempt("att-fr13-shutdown");
        let owned = spawn_sleeper(30);
        owned.set_fail_proof(true);
        jobs.0.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: attempt_id.clone(),
                presenter_id: PRESENTER.to_string(),
                request_token: "req-fr13-shutdown".to_string(),
                state: SlotState::Running(owned),
            },
        );
        let unproved = shutdown_all_synthesis_jobs(&jobs, Duration::from_secs(10));
        assert_eq!(
            unproved.len(),
            1,
            "the unproved tree must be reported: {unproved:?}"
        );
        assert_eq!(unproved[0].2, attempt_id);
        assert!(
            slot_is_uncertain_for(&jobs.0, &key, &attempt_id),
            "shutdown must retain the unproved attempt as a blocking record, not just log its identity"
        );
        assert!(reconcile_synthesis_step(&jobs.0, &jobs.1, &key, &attempt_id).is_err());
        clear_retained_proof_fault(&jobs.0, &key, &attempt_id);
        assert!(reconcile_synthesis_step(&jobs.0, &jobs.1, &key, &attempt_id).unwrap());
        assert!(!jobs.0.lock().unwrap().contains_key(&key));
        // Fix round 14: the reconcile also releases the durable
        // record, so a restart after the release does not re-block.
        let identity = AttemptIdentity::new(
            key.0.clone(),
            key.1.clone(),
            &attempt_id,
            "req-fr13-shutdown",
        );
        let record = latest_test_record(&jobs.1, &identity)
            .expect("the reconcile must release the durable record");
        assert_eq!(
            record.disposition, "released_proved",
            "the durable record must say released_proved, got: {}",
            record.disposition
        );
    }

    #[test]
    fn launch_failure_polarity_proved_empty_frees_the_key_and_uncertain_blocks_it() {
        let (jobs, store) = test_jobs();
        let key: JobKey = ("proj-fr13-launch".to_string(), "step-launch".to_string());
        let attempt_id = unique_attempt("att-fr13-launch");
        ensure_project_dir("proj-fr13-launch");

        // Proved empty: no tree remains, so the failure is ordinary
        // and the key is free.
        jobs.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: attempt_id.clone(),
                presenter_id: PRESENTER.to_string(),
                request_token: "req-fr13-launch".to_string(),
                state: SlotState::Reserved,
            },
        );
        let proved = handle_launch_failure(
            &jobs,
            &store,
            &key,
            &attempt_id,
            PRESENTER,
            "req-fr13-launch",
            LaunchFailure {
                error: OwnedProcessError::UnsupportedPlatform("test launch refused".to_string()),
                no_tree_proved: true,
            },
        );
        assert_eq!(proved.status, "failed");
        assert!(
            !jobs.lock().unwrap().contains_key(&key),
            "a proved-empty launch failure must free the key"
        );

        // Uncertain: the launch cleanup could not be proved, so the
        // failure must say so and the key stays blocked.
        //
        // Fix round 24: this scenario needs its own attempt id — the
        // proved-empty scenario terminally decided "att-fr13-launch"
        // durably (FR15 terminal record), and the FR16 guard rightly
        // refuses to install uncertainty over a terminally-decided
        // attempt. Reusing the id made the test assert on a
        // transition production correctly refuses.
        let attempt_id_uncertain = unique_attempt("att-fr13-launch-uncertain");
        jobs.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: attempt_id_uncertain.clone(),
                presenter_id: PRESENTER.to_string(),
                request_token: "req-fr13-launch".to_string(),
                state: SlotState::Reserved,
            },
        );
        let uncertain = handle_launch_failure(
            &jobs,
            &store,
            &key,
            &attempt_id_uncertain,
            PRESENTER,
            "req-fr13-launch",
            LaunchFailure {
                error: OwnedProcessError::UnsupportedPlatform(
                    "test launch cleanup unproved".to_string(),
                ),
                no_tree_proved: false,
            },
        );
        assert_eq!(uncertain.status, "failed");
        assert!(
            uncertain
                .failure_reason
                .as_ref()
                .map(|r| r.contains("blocked"))
                .unwrap_or(false),
            "the uncertain launch failure must say the step is blocked: {:?}",
            uncertain.failure_reason
        );
        assert!(
            slot_is_uncertain_for(&jobs, &key, &attempt_id_uncertain),
            "an uncertain launch failure must block the key"
        );
        // Fix round 14: the ownerless uncertainty is persisted
        // durably, so a restart cannot retry without proof.
        let identity = AttemptIdentity::new(
            key.0.clone(),
            key.1.clone(),
            &attempt_id_uncertain,
            "req-fr13-launch",
        );
        let record = latest_test_record(&store, &identity)
            .expect("an uncertain launch failure must persist its record durably");
        assert_eq!(
            record.disposition, "uncertain",
            "the durable record must be uncertain, got: {}",
            record.disposition
        );

        // An ownerless uncertain record has no tree handle to
        // re-prove, so reconcile keeps it blocked rather than
        // silently freeing it.
        let reconciled = reconcile_synthesis_step(&jobs, &store, &key, &attempt_id_uncertain);
        assert!(
            reconciled.is_err(),
            "an ownerless uncertain record must stay blocked: {reconciled:?}"
        );
        assert!(slot_is_uncertain_for(&jobs, &key, &attempt_id_uncertain));
    }

    #[test]
    fn reader_drain_failure_blocks_the_key_until_reconciled() {
        // The fault injection faults tree proof AND reader drain
        // together (both are the same underlying uncertainty: the
        // tree cannot be proved dead). With the drain unproved, the
        // result must be a failure and the key must stay blocked —
        // never a cancel, and never a late publication consumed
        // over it.
        let project_id = "test-fr13-reader";
        let step_id = "step-reader";
        let attempt_id = unique_attempt("att-fr13-reader");
        let out_wav = write_valid_late_publication(project_id, step_id, &attempt_id);
        let (jobs, store) = test_jobs();
        let key: JobKey = (project_id.to_string(), step_id.to_string());
        let owned = spawn_sleeper(30);
        owned.set_fail_proof(true);
        let result = finish_synthesis(
            &jobs,
            &store,
            &key,
            &attempt_id,
            PRESENTER,
            "req-fr13-reader",
            &out_wav,
            None,
            false,
            Some(owned),
        );
        assert_ne!(
            result.status, "cancelled",
            "a cancelled observation over an unproved drain must never confirm the cancel"
        );
        assert_eq!(result.status, "failed");
        assert!(
            slot_is_uncertain_for(&jobs, &key, &attempt_id),
            "the key must be blocked after an unproved reader drain"
        );
        assert!(reconcile_synthesis_step(&jobs, &store, &key, &attempt_id).is_err());
        clear_retained_proof_fault(&jobs, &key, &attempt_id);
        assert!(reconcile_synthesis_step(&jobs, &store, &key, &attempt_id).unwrap());
        assert!(!jobs.lock().unwrap().contains_key(&key));
        remove_registry_entry(&attempt_id);
    }

    #[test]
    fn reconcile_returns_false_for_a_non_uncertain_slot() {
        let (jobs, store) = test_jobs();
        let key: JobKey = (
            "proj-fr13-reconcile".to_string(),
            "step-reconcile".to_string(),
        );
        let attempt_id = unique_attempt("att-fr13-reconcile");
        // No slot at all: nothing to reconcile.
        assert!(!reconcile_synthesis_step(&jobs, &store, &key, &attempt_id).unwrap());
        // A live Reserved slot is not uncertain: nothing to reconcile.
        jobs.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: attempt_id.clone(),
                presenter_id: PRESENTER.to_string(),
                request_token: "req-fr13-reconcile".to_string(),
                state: SlotState::Reserved,
            },
        );
        assert!(!reconcile_synthesis_step(&jobs, &store, &key, &attempt_id).unwrap());
        assert!(
            jobs.lock().unwrap().contains_key(&key),
            "reconcile must not disturb a live slot"
        );
    }

    #[test]
    fn remove_slot_never_removes_a_cancelling_marker_or_an_uncertain_record() {
        let jobs = Arc::new(Mutex::new(HashMap::<JobKey, Slot>::new()));
        let key: JobKey = ("proj-fr13-remove".to_string(), "step-remove".to_string());
        let attempt_id = unique_attempt("att-fr13-remove");
        jobs.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: attempt_id.clone(),
                presenter_id: PRESENTER.to_string(),
                request_token: "req-fr13-remove".to_string(),
                state: SlotState::Cancelling,
            },
        );
        remove_slot(&jobs, &key, &attempt_id);
        assert!(
            jobs.lock().unwrap().contains_key(&key),
            "remove_slot must never remove a Cancelling marker"
        );
        jobs.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: attempt_id.clone(),
                presenter_id: PRESENTER.to_string(),
                request_token: "req-fr13-remove".to_string(),
                state: SlotState::UncertainCleanup(UncertainEvidence {
                    owner: None,
                    reason: "test".to_string(),
                    presenter_id: PRESENTER.to_string(),
                    request_token: "req-fr13-remove".to_string(),
                    proof_owner_live: false,
                    release_claimed: false,
                }),
            },
        );
        remove_slot(&jobs, &key, &attempt_id);
        assert!(
            jobs.lock().unwrap().contains_key(&key),
            "remove_slot must never remove a blocking uncertain record"
        );
        // Fix round 14: the worker-owned Finalizing marker is
        // equally untouchable — a generic remove must never drop
        // it mid-proof and free the key over a live tree.
        jobs.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: attempt_id.clone(),
                presenter_id: PRESENTER.to_string(),
                request_token: "req-fr13-remove".to_string(),
                state: SlotState::Finalizing,
            },
        );
        remove_slot(&jobs, &key, &attempt_id);
        assert!(
            jobs.lock().unwrap().contains_key(&key),
            "remove_slot must never remove a Finalizing marker"
        );
    }

    /// Fix round 14, P1 #1: while the worker owns finalization
    /// (proof paused at the gate), a concurrent reservation for
    /// the same key must fail — the key is never empty mid-proof —
    /// and when proof then fails, the ownership is retained as a
    /// blocking uncertain record (in memory and durably, so a
    /// restart still blocks).
    #[test]
    fn finalizing_blocks_concurrent_reservation_and_retains_ownership_on_failed_proof() {
        let _gate_lock = GATE_TEST_LOCK.lock().unwrap();
        let project_id = "test-fr14-gate";
        let step_id = "step-gate";
        let attempt_id = unique_attempt("att-fr14-gate");
        let out_wav = write_valid_late_publication(project_id, step_id, &attempt_id);
        let (jobs, store) = test_jobs();
        let key: JobKey = (project_id.to_string(), step_id.to_string());
        let owned = spawn_sleeper(30);
        owned.set_fail_proof(true);
        jobs.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: attempt_id.clone(),
                presenter_id: PRESENTER.to_string(),
                request_token: "req-fr14-gate".to_string(),
                state: SlotState::Running(owned),
            },
        );
        // Drive the Running -> Finalizing handoff, exactly as the
        // worker's direct-exit path does, then pause proof at the
        // gate in a worker thread.
        let (started, release) = arm_proof_gate();
        let jobs2 = jobs.clone();
        let store2 = store.clone();
        let key2 = key.clone();
        let attempt2 = attempt_id.clone();
        let handle = std::thread::spawn(move || {
            let taken = take_for_finalizing(&mut jobs2.lock().unwrap(), &key2, &attempt2)
                .expect("the Running slot must transfer into a Finalizing marker");
            finish_synthesis(
                &jobs2,
                &store2,
                &key2,
                &attempt2,
                PRESENTER,
                "req-fr14-gate",
                &out_wav,
                Some(Ok(0)),
                false,
                Some(taken),
            )
        });
        // Proof is now paused at the gate: the key must be blocked.
        started
            .recv_timeout(Duration::from_secs(30))
            .expect("finish_synthesis must reach the proof gate");
        {
            let guard = jobs.lock().unwrap();
            let slot = guard
                .get(&key)
                .expect("the Finalizing marker must be present during proof");
            assert_eq!(slot.attempt_id, attempt_id);
            assert!(
                matches!(slot.state, SlotState::Finalizing),
                "the key must carry a Finalizing marker during proof"
            );
        }
        let reserve_err = try_reserve(
            &jobs,
            &store,
            &key,
            &unique_attempt("att-fr14-gate-rival"),
            PRESENTER,
            "req-fr14-gate-rival",
        )
        .expect_err("a concurrent reservation during finalization must fail");
        assert!(
            reserve_err.contains("already running"),
            "expected an already-running reservation error during finalization, got: {reserve_err}"
        );
        // Let proof run: it fails (injected fault), so the marker
        // must become retained uncertainty with the owner — and the
        // valid late publication must never turn into an `ok`.
        let _ = release.send(());
        let result = handle.join().expect("the worker thread must not panic");
        assert_eq!(
            result.status, "failed",
            "failed proof must fail, never consume the late publication as ok"
        );
        assert!(
            slot_is_uncertain_for(&jobs, &key, &attempt_id),
            "failed proof must retain the owner as a blocking uncertain record"
        );
        // The durable record survives: a restart still blocks.
        let dir = test_store_dir(&store);
        let jobs3 = Arc::new(Mutex::new(HashMap::<JobKey, Slot>::new()));
        let store3 = Arc::new(Mutex::new(SynthesisDurableStore::for_dir(dir)));
        let reserve_err = try_reserve(
            &jobs3,
            &store3,
            &key,
            &unique_attempt("att-fr14-gate-after-restart"),
            PRESENTER,
            "req-fr14-gate-restart",
        )
        .expect_err("the key must stay blocked after a restart");
        assert!(
            reserve_err.contains("blocked for retry"),
            "expected a blocked-retry error after restart, got: {reserve_err}"
        );
        remove_registry_entry(&attempt_id);
        disarm_proof_gate();
    }

    /// Fix round 14, P1 #1 (proved-success control): when proof
    /// succeeds, the `Finalizing` marker is released only after
    /// proof and the key frees for a new attempt. (The result
    /// itself is `failed` here — the unit test feeds no sidecar
    /// RESULT sentinel — but the key state is what this control
    /// proves.)
    #[test]
    fn finalizing_with_proved_tree_frees_the_key_after_proof() {
        let _gate_lock = GATE_TEST_LOCK.lock().unwrap();
        let (jobs, store) = test_jobs();
        let key: JobKey = ("proj-fr14-gate-ok".to_string(), "step-gate-ok".to_string());
        let attempt_id = unique_attempt("att-fr14-gate-ok");
        ensure_project_dir("proj-fr14-gate-ok");
        let mut owned = spawn_sleeper(30);
        // No fault: proof must succeed. Pre-kill the sleeper so
        // `wait_tree_empty` returns at once instead of waiting out
        // the drain budget on a live child.
        owned
            .terminate_and_reap(Duration::from_secs(5))
            .expect("pre-kill the sleeper for the control");
        jobs.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: attempt_id.clone(),
                presenter_id: PRESENTER.to_string(),
                request_token: "req-fr14-gate-ok".to_string(),
                state: SlotState::Running(owned),
            },
        );
        let out_wav = resolve_attempt_wav_path(&key.0, &key.1, &attempt_id).unwrap();
        let (started, release) = arm_proof_gate();
        let jobs2 = jobs.clone();
        let store2 = store.clone();
        let key2 = key.clone();
        let attempt2 = attempt_id.clone();
        let handle = std::thread::spawn(move || {
            let taken = take_for_finalizing(&mut jobs2.lock().unwrap(), &key2, &attempt2)
                .expect("the Running slot must transfer into a Finalizing marker");
            finish_synthesis(
                &jobs2,
                &store2,
                &key2,
                &attempt2,
                PRESENTER,
                "req-fr14-gate-ok",
                &out_wav,
                Some(Ok(0)),
                false,
                Some(taken),
            )
        });
        started
            .recv_timeout(Duration::from_secs(30))
            .expect("finish_synthesis must reach the proof gate");
        {
            let guard = jobs.lock().unwrap();
            let slot = guard
                .get(&key)
                .expect("the Finalizing marker must be present during proof");
            assert!(matches!(slot.state, SlotState::Finalizing));
        }
        let reserve_err = try_reserve(
            &jobs,
            &store,
            &key,
            &unique_attempt("att-fr14-gate-ok-rival"),
            PRESENTER,
            "req-fr14-gate-ok-rival",
        )
        .expect_err("a concurrent reservation during finalization must fail");
        assert!(reserve_err.contains("already running"));
        let _ = release.send(());
        let _result = handle.join().expect("the worker thread must not panic");
        assert!(
            !jobs.lock().unwrap().contains_key(&key),
            "proved finalization must free the key"
        );
        assert!(
            try_reserve(
                &jobs,
                &store,
                &key,
                &unique_attempt("att-fr14-gate-ok-next"),
                PRESENTER,
                "req-fr14-gate-ok-next",
            )
            .is_ok(),
            "a new attempt must be able to reserve the freed key"
        );
        disarm_proof_gate();
    }

    /// Fix round 14, P1 #1: a cancel arriving while the worker
    /// owns finalization must not touch the marker — the worker
    /// settles it once proof completes.
    #[test]
    fn cancel_while_finalizing_leaves_the_marker_untouched() {
        let (jobs, store) = test_jobs();
        let key: JobKey = ("proj-fr14-cancel-fin".to_string(), "step-cancel-fin".to_string());
        let attempt_id = unique_attempt("att-fr14-cancel-fin");
        jobs.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: attempt_id.clone(),
                presenter_id: PRESENTER.to_string(),
                request_token: "req-fr14-cancel-fin".to_string(),
                state: SlotState::Finalizing,
            },
        );
        assert!(
            !cancel_synthesis_step(&jobs, &store, &key, &attempt_id).unwrap(),
            "a cancel during finalization must report no action, never remove the marker"
        );
        let guard = jobs.lock().unwrap();
        let slot = guard
            .get(&key)
            .expect("the Finalizing marker must survive a cancel");
        assert!(
            matches!(slot.state, SlotState::Finalizing),
            "the marker must still be Finalizing after the cancel"
        );
    }

    /// Fix round 14, P1 #1 + P1 #2: shutdown waits for a
    /// `Finalizing` marker to settle, and when it does not settle
    /// within the budget the marker becomes ownerless uncertainty
    /// — in memory and durably, so a restart still blocks.
    #[test]
    fn shutdown_blocks_an_unsettled_finalizing_marker() {
        let jobs = test_synthesis_jobs();
        let key: JobKey = (
            "proj-fr14-shutdown-fin".to_string(),
            "step-shutdown-fin".to_string(),
        );
        let attempt_id = unique_attempt("att-fr14-shutdown-fin");
        ensure_project_dir("proj-fr14-shutdown-fin");
        jobs.0.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: attempt_id.clone(),
                presenter_id: PRESENTER.to_string(),
                request_token: "req-fr14-shutdown-fin".to_string(),
                state: SlotState::Finalizing,
            },
        );
        let unproved = shutdown_all_synthesis_jobs(&jobs, Duration::from_secs(1));
        assert_eq!(
            unproved.len(),
            1,
            "the unsettled Finalizing marker must be reported as unproved: {unproved:?}"
        );
        assert_eq!(unproved[0].2, attempt_id);
        assert!(
            slot_is_uncertain_for(&jobs.0, &key, &attempt_id),
            "shutdown must retain the unsettled marker as a blocking record"
        );
        let identity = AttemptIdentity::new(
            key.0.clone(),
            key.1.clone(),
            &attempt_id,
            "req-fr14-shutdown-fin",
        );
        let record = latest_test_record(&jobs.1, &identity)
            .expect("shutdown must persist the uncertainty durably");
        // Fix round 24 (FR16 design): the marker conversion persists
        // a "proof_claimed" record as the durable record for this
        // uncertainty — not an "uncertain" one — so a second process
        // sees the live-owner claim and refuses release while the
        // owner is live. The key still stays blocked (in-memory
        // UncertainCleanup + proof_owner_live), which is what this
        // test proves; the FR14-era "uncertain" expectation is stale.
        // "proof_claimed" is an unresolved, blocking disposition.
        assert_eq!(
            record.disposition, "proof_claimed",
            "the durable record must be the proof claim, got: {}",
            record.disposition
        );
    }

    /// Fix round 14, P1 #2: ownerless uncertainty (as an unproved
    /// launch failure would leave it) survives a restart — a fresh
    /// jobs map + fresh store handle over the same directory still
    /// refuses the key — until an operator release with the exact
    /// request token, which frees the key and records the release
    /// durably. A wrong token is an error, never a silent no-op.
    #[test]
    fn durable_uncertainty_survives_restart_until_operator_release() {
        let (jobs, store) = test_jobs();
        let key: JobKey = ("proj-fr14-restart".to_string(), "step-restart".to_string());
        let attempt_id = unique_attempt("att-fr14-restart");
        let token = "req-fr14-restart";
        install_uncertain(
            &jobs,
            &store,
            &key,
            &attempt_id,
            UncertainEvidence {
                owner: None,
                reason: "test: unproved launch".to_string(),
                presenter_id: PRESENTER.to_string(),
                request_token: token.to_string(),
                proof_owner_live: false,
                release_claimed: false,
            },
        );
        assert!(
            slot_is_uncertain_for(&jobs, &key, &attempt_id),
            "the key must be blocked in memory after the uncertain install"
        );
        // Simulate a restart: a fresh jobs map + fresh store handle
        // over the same directory.
        let dir = test_store_dir(&store);
        let jobs2 = Arc::new(Mutex::new(HashMap::<JobKey, Slot>::new()));
        let store2 = Arc::new(Mutex::new(SynthesisDurableStore::for_dir(dir)));
        let reserve_err = try_reserve(
            &jobs2,
            &store2,
            &key,
            &unique_attempt("att-fr14-restart-rival"),
            PRESENTER,
            "req-fr14-restart-rival",
        )
        .expect_err("a restarted app must still refuse the blocked key");
        assert!(
            reserve_err.contains("blocked for retry"),
            "expected a blocked-retry error after restart, got: {reserve_err}"
        );
        let auth = OperatorRecoveryAuthorization {
            operator_confirmed: true,
            reason: "test recovery".to_string(),
        };
        let err = release_blocked_synthesis_step(
            &jobs2,
            &store2,
            &key,
            &attempt_id,
            "req-wrong-token",
            &auth,
        )
        .expect_err("a token mismatch must be an error, never a silent no-op");
        assert!(
            err.contains("does not match"),
            "expected a token-mismatch error, got: {err}"
        );
        assert!(
            release_blocked_synthesis_step(&jobs2, &store2, &key, &attempt_id, token, &auth)
                .unwrap(),
            "the exact-token release must succeed"
        );
        assert!(
            try_reserve(
                &jobs2,
                &store2,
                &key,
                &unique_attempt("att-fr14-restart-after"),
                PRESENTER,
                "req-fr14-restart-after",
            )
            .is_ok(),
            "the key must free for a new attempt after the operator release"
        );
        let identity = AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_id, token);
        let record = latest_test_record(&store2, &identity)
            .expect("the operator release must be recorded durably");
        assert_eq!(
            record.disposition, "operator_released",
            "the durable record must say operator_released, got: {}",
            record.disposition
        );
    }

    /// Fix round 14, P1 #2: a malformed durable store fails
    /// closed — no new reservation may proceed — until an operator
    /// repairs the store and clears the block, after which
    /// reservation works again.
    #[test]
    fn malformed_durable_store_fails_closed_until_repaired() {
        let (jobs, store) = test_jobs();
        let dir = test_store_dir(&store);
        std::fs::write(dir.join("garbage.jsonl"), "this is not a framed record\n").unwrap();
        let key: JobKey = ("proj-fr14-malformed".to_string(), "step-malformed".to_string());
        let err = try_reserve(
            &jobs,
            &store,
            &key,
            &unique_attempt("att-fr14-malformed"),
            PRESENTER,
            "req-fr14-malformed",
        )
        .expect_err("a malformed store must fail closed, never reserve");
        assert!(
            err.contains("unavailable") || err.contains("blocked"),
            "expected a store-blocked error, got: {err}"
        );
        // Repair the store, then clear the block: reservation works.
        std::fs::remove_file(dir.join("garbage.jsonl")).unwrap();
        let auth = OperatorRecoveryAuthorization {
            operator_confirmed: true,
            reason: "test repair".to_string(),
        };
        assert!(
            clear_synthesis_store_block(&jobs, &store, None, &auth).unwrap(),
            "clearing the block after repair must report that a block was held"
        );
        assert!(
            try_reserve(
                &jobs,
                &store,
                &key,
                &unique_attempt("att-fr14-malformed-2"),
                PRESENTER,
                "req-fr14-malformed-2",
            )
            .is_ok(),
            "reservation must work again once the store is repaired and the block cleared"
        );
    }

    /// Fix round 15, P1 #1: the durable prelaunch record committed
    /// at reservation blocks a restart until a terminal disposition
    /// or an exact-token operator release frees the key. A crash
    /// after reservation — before any process creation — must never
    /// permit a retry over an unproved tree. Fix round 17: the
    /// reservation is made by a REAL separate helper process that
    /// exits (a same-process "fresh jobs map" cannot model this —
    /// its reserver PID is the test process itself, still alive,
    /// so the release must refuse).
    #[test]
    fn prelaunch_record_blocks_restart_until_terminal_or_operator_release() {
        let (jobs, store) = test_jobs();
        let key: JobKey = ("proj-fr15-prelaunch".to_string(), "step-prelaunch".to_string());
        let attempt_id = unique_attempt("att-fr15-prelaunch");
        let token = "req-fr15-prelaunch";
        let dir = test_store_dir(&store);
        drop(jobs);
        drop(store);
        // A real separate process reserves and exits — a crash
        // with no terminal record.
        let mut helper = spawn_helper(
            "reserve_and_exit",
            "none",
            &dir,
            &key,
            &attempt_id,
            token,
            "fr15-prelaunch",
        );
        helper.wait_exit(Duration::from_secs(30));
        assert!(
            helper.result().contains("reserve=ok"),
            "the helper reservation must succeed, got: {}",
            helper.result()
        );
        let helper_pid = helper.pid();
        drop(helper);
        let identity = AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_id, token);
        // The prelaunch record names its (now dead) reserver.
        let (jobs_probe, store_probe) = test_jobs_on_dir(&dir);
        let record = latest_test_record(&store_probe, &identity)
            .expect("reservation must commit a prelaunch record");
        assert_eq!(
            record.disposition, "reserved",
            "the prelaunch record must say reserved, got: {}",
            record.disposition
        );
        assert_eq!(
            record.generation, 0,
            "the prelaunch record is the attempt's first record"
        );
        assert!(
            record.reason.contains(&format!("(pid {helper_pid}, start ")),
            "the prelaunch record must name its reserver, got: {}",
            record.reason
        );
        drop(jobs_probe);
        drop(store_probe);
        // Simulate a restart: a fresh jobs map + fresh store handle
        // over the same directory.
        let jobs2 = Arc::new(Mutex::new(HashMap::<JobKey, Slot>::new()));
        let store2 = Arc::new(Mutex::new(SynthesisDurableStore::for_dir(dir)));
        let reserve_err = try_reserve(
            &jobs2,
            &store2,
            &key,
            &unique_attempt("att-fr15-prelaunch-rival"),
            PRESENTER,
            "req-fr15-prelaunch-rival",
        )
        .expect_err("a restarted app must refuse the key over the unproved prelaunch record");
        assert!(
            reserve_err.contains("blocked for retry"),
            "expected a blocked-retry error after restart, got: {reserve_err}"
        );
        assert!(
            reserve_err.contains("interrupted before a terminal disposition"),
            "the refusal must name the interruption, got: {reserve_err}"
        );
        // The restored slot is ownerless uncertainty: no live owner
        // survives a restart, so the exact-token operator release
        // is the recovery.
        {
            let guard = jobs2.lock().unwrap();
            let slot = guard
                .get(&key)
                .expect("the restart must restore a blocking slot");
            assert_eq!(slot.attempt_id, attempt_id);
            match &slot.state {
                SlotState::UncertainCleanup(evidence) => {
                    assert!(
                        evidence.owner.is_none(),
                        "the restored record must be ownerless"
                    );
                    assert!(
                        !evidence.proof_owner_live,
                        "no live proof owner survives a restart"
                    );
                }
                _ => panic!("expected a restored UncertainCleanup slot"),
            }
        }
        let auth = OperatorRecoveryAuthorization {
            operator_confirmed: true,
            reason: "test recovery".to_string(),
        };
        assert!(
            release_blocked_synthesis_step(&jobs2, &store2, &key, &attempt_id, token, &auth)
                .unwrap(),
            "the exact-token release must succeed once the reserver is dead"
        );
        let record = latest_test_record(&store2, &identity)
            .expect("the operator release must be recorded durably");
        assert_eq!(
            record.disposition, "operator_released",
            "the durable record must say operator_released, got: {}",
            record.disposition
        );
        assert!(
            try_reserve(
                &jobs2,
                &store2,
                &key,
                &unique_attempt("att-fr15-prelaunch-after"),
                PRESENTER,
                "req-fr15-prelaunch-after",
            )
            .is_ok(),
            "the key must free for a new attempt after the operator release"
        );
    }

    /// Fix round 15, P1 #1: a failed durable prelaunch commit
    /// refuses the reservation outright — the slot is removed again
    /// and no launch may proceed for the attempt, so no process is
    /// ever created over an unrecorded attempt.
    #[test]
    fn prelaunch_append_failure_refuses_reservation_and_leaves_no_slot() {
        let (jobs, store) = test_jobs();
        let key_a: JobKey = (
            "proj-fr15-prelaunch-fail".to_string(),
            "step-a".to_string(),
        );
        let attempt_a = unique_attempt("att-fr15-prelaunch-fail-a");
        try_reserve(
            &jobs,
            &store,
            &key_a,
            &attempt_a,
            PRESENTER,
            "req-fr15-prelaunch-fail-a",
        )
        .expect("the first reservation must succeed");
        let dir = test_store_dir(&store);
        std::fs::write(dir.join("garbage.jsonl"), "this is not a framed record\n").unwrap();
        let key_b: JobKey = (
            "proj-fr15-prelaunch-fail".to_string(),
            "step-b".to_string(),
        );
        let attempt_b = unique_attempt("att-fr15-prelaunch-fail-b");
        let err = try_reserve(
            &jobs,
            &store,
            &key_b,
            &attempt_b,
            PRESENTER,
            "req-fr15-prelaunch-fail-b",
        )
        .expect_err("a reservation whose prelaunch record cannot commit must fail");
        assert!(
            err.contains("prelaunch"),
            "the refusal must name the uncommitted prelaunch record, got: {err}"
        );
        assert!(
            !jobs.lock().unwrap().contains_key(&key_b),
            "a refused reservation must leave no slot"
        );
        // Repair the store: no record was ever written for B, and
        // clearing the poison lets B reserve.
        std::fs::remove_file(dir.join("garbage.jsonl")).unwrap();
        let identity_b = AttemptIdentity::new(
            key_b.0.clone(),
            key_b.1.clone(),
            &attempt_b,
            "req-fr15-prelaunch-fail-b",
        );
        assert!(
            latest_test_record(&store, &identity_b).is_none(),
            "a refused reservation must leave no durable record"
        );
        let auth = OperatorRecoveryAuthorization {
            operator_confirmed: true,
            reason: "test repair".to_string(),
        };
        assert!(
            clear_synthesis_store_block(&jobs, &store, None, &auth).unwrap(),
            "clearing the block after repair must report that a block was held"
        );
        assert!(
            try_reserve(
                &jobs,
                &store,
                &key_b,
                &attempt_b,
                PRESENTER,
                "req-fr15-prelaunch-fail-b",
            )
            .is_ok(),
            "reservation must work again once the store is repaired and the block cleared"
        );
    }

    /// Fix round 15, P1 #1 (proved-empty control): a launch failure
    /// that proves the tree empty commits a terminal "failed"
    /// record before freeing the key, so the prelaunch record
    /// cannot re-block the key on restart over a tree that was
    /// proved empty.
    #[test]
    fn proved_empty_launch_failure_records_a_terminal_failed_record() {
        let (jobs, store) = test_jobs();
        let key: JobKey = ("proj-fr15-launch".to_string(), "step-launch".to_string());
        let attempt_id = unique_attempt("att-fr15-launch");
        jobs.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: attempt_id.clone(),
                presenter_id: PRESENTER.to_string(),
                request_token: "req-fr15-launch".to_string(),
                state: SlotState::Reserved,
            },
        );
        let failed = handle_launch_failure(
            &jobs,
            &store,
            &key,
            &attempt_id,
            PRESENTER,
            "req-fr15-launch",
            LaunchFailure {
                error: OwnedProcessError::UnsupportedPlatform("test launch refused".to_string()),
                no_tree_proved: true,
            },
        );
        assert_eq!(failed.status, "failed");
        assert!(
            !jobs.lock().unwrap().contains_key(&key),
            "a proved-empty launch failure must free the key"
        );
        let identity = AttemptIdentity::new(
            key.0.clone(),
            key.1.clone(),
            &attempt_id,
            "req-fr15-launch",
        );
        let record = latest_test_record(&store, &identity)
            .expect("a proved-empty launch failure must commit a terminal record");
        assert_eq!(
            record.disposition, "failed",
            "the durable record must be failed, got: {}",
            record.disposition
        );
        // A restart must not re-block the key: the terminal record
        // is the release.
        let dir = test_store_dir(&store);
        let jobs2 = Arc::new(Mutex::new(HashMap::<JobKey, Slot>::new()));
        let store2 = Arc::new(Mutex::new(SynthesisDurableStore::for_dir(dir)));
        assert!(
            try_reserve(
                &jobs2,
                &store2,
                &key,
                &unique_attempt("att-fr15-launch-next"),
                PRESENTER,
                "req-fr15-launch-next",
            )
            .is_ok(),
            "a new attempt must be able to reserve the freed key after restart"
        );
    }

    /// Fix round 15, P1 #1 (proved terminal release control): a
    /// proved finalization commits its terminal record before the
    /// key is freed, so a restart never re-blocks a key whose
    /// outcome was proved.
    #[test]
    fn proved_finalization_writes_a_terminal_record_before_freeing_the_key() {
        let (jobs, store) = test_jobs();
        let key: JobKey = ("proj-fr15-final".to_string(), "step-final".to_string());
        let attempt_id = unique_attempt("att-fr15-final");
        let token = "req-fr15-final";
        ensure_project_dir("proj-fr15-final");
        try_reserve(&jobs, &store, &key, &attempt_id, PRESENTER, token)
            .expect("reservation must succeed");
        let mut owned = spawn_sleeper(30);
        // No fault: proof must succeed. Pre-kill the sleeper so
        // `wait_tree_empty` returns at once instead of waiting out
        // the drain budget on a live child.
        owned
            .terminate_and_reap(Duration::from_secs(5))
            .expect("pre-kill the sleeper for the control");
        let outcome = install_launched(&jobs, &store, &key, &attempt_id, PRESENTER, token, owned);
        assert!(
            matches!(outcome, InstallOutcome::Proceed),
            "the install must proceed"
        );
        let taken = take_for_finalizing(&mut jobs.lock().unwrap(), &key, &attempt_id)
            .expect("the Running slot must transfer into a Finalizing marker");
        let out_wav = resolve_attempt_wav_path(&key.0, &key.1, &attempt_id).unwrap();
        let result = finish_synthesis(
            &jobs,
            &store,
            &key,
            &attempt_id,
            PRESENTER,
            token,
            &out_wav,
            Some(Ok(0)),
            false,
            Some(taken),
        );
        assert_eq!(
            result.status, "failed",
            "empty stdout must fail, got: {}",
            result.status
        );
        assert!(
            !jobs.lock().unwrap().contains_key(&key),
            "proved finalization must free the key"
        );
        let identity = AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_id, token);
        let record = latest_test_record(&store, &identity)
            .expect("proved finalization must commit a terminal record");
        assert_eq!(
            record.disposition, "failed",
            "the durable record must be failed, got: {}",
            record.disposition
        );
        // A restart must not re-block the key.
        let dir = test_store_dir(&store);
        let jobs2 = Arc::new(Mutex::new(HashMap::<JobKey, Slot>::new()));
        let store2 = Arc::new(Mutex::new(SynthesisDurableStore::for_dir(dir)));
        assert!(
            try_reserve(
                &jobs2,
                &store2,
                &key,
                &unique_attempt("att-fr15-final-next"),
                PRESENTER,
                "req-fr15-final-next",
            )
            .is_ok(),
            "a new attempt must be able to reserve the freed key after restart"
        );
    }

    /// Fix round 15, P1 #1 (the big test): when the terminal append
    /// itself fails — and the uncertain append fails with it — the
    /// key stays blocked on the prelaunch "reserved" record, never
    /// freed over an unrecorded outcome. A restart still refuses
    /// the key, and a later reconciliation re-proves the tree and
    /// releases it.
    #[test]
    fn terminal_append_failure_keeps_the_key_blocked_on_the_prelaunch_record() {
        let (jobs, store) = test_jobs();
        let key: JobKey = (
            "proj-fr15-terminal-fail".to_string(),
            "step-terminal-fail".to_string(),
        );
        let attempt_id = unique_attempt("att-fr15-terminal-fail");
        let token = "req-fr15-terminal-fail";
        ensure_project_dir("proj-fr15-terminal-fail");
        try_reserve(&jobs, &store, &key, &attempt_id, PRESENTER, token)
            .expect("reservation must succeed");
        let mut owned = spawn_sleeper(30);
        owned
            .terminate_and_reap(Duration::from_secs(5))
            .expect("pre-kill the sleeper for the control");
        let outcome = install_launched(&jobs, &store, &key, &attempt_id, PRESENTER, token, owned);
        assert!(
            matches!(outcome, InstallOutcome::Proceed),
            "the install must proceed"
        );
        let dir = test_store_dir(&store);
        std::fs::write(dir.join("garbage.jsonl"), "this is not a framed record\n").unwrap();
        let taken = take_for_finalizing(&mut jobs.lock().unwrap(), &key, &attempt_id)
            .expect("the Running slot must transfer into a Finalizing marker");
        let out_wav = resolve_attempt_wav_path(&key.0, &key.1, &attempt_id).unwrap();
        let result = finish_synthesis(
            &jobs,
            &store,
            &key,
            &attempt_id,
            PRESENTER,
            token,
            &out_wav,
            Some(Ok(0)),
            false,
            Some(taken),
        );
        assert_eq!(result.status, "failed");
        assert!(
            result
                .failure_reason
                .as_ref()
                .map(|r| r.contains("terminal record could not be persisted"))
                .unwrap_or(false),
            "the failure must name the unpersisted terminal record: {:?}",
            result.failure_reason
        );
        // The key stays blocked in retained uncertainty, with the
        // owner held for a later reconciliation.
        {
            let guard = jobs.lock().unwrap();
            let slot = guard.get(&key).expect("the key must stay blocked");
            assert_eq!(slot.attempt_id, attempt_id);
            match &slot.state {
                SlotState::UncertainCleanup(evidence) => {
                    assert!(
                        evidence.owner.is_some(),
                        "the owner must be retained for reconciliation"
                    );
                }
                _ => panic!("expected a retained UncertainCleanup record"),
            }
        }
        // Repair the store: the latest record is still the
        // prelaunch "reserved" — no terminal record was ever
        // committed — so a restart still refuses the key.
        std::fs::remove_file(dir.join("garbage.jsonl")).unwrap();
        let identity = AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_id, token);
        let record = latest_test_record(&store, &identity)
            .expect("the prelaunch record must survive");
        assert_eq!(
            record.disposition, "reserved",
            "the latest record must still be the prelaunch reservation, got: {}",
            record.disposition
        );
        let jobs2 = Arc::new(Mutex::new(HashMap::<JobKey, Slot>::new()));
        let store2 = Arc::new(Mutex::new(SynthesisDurableStore::for_dir(dir)));
        let reserve_err = try_reserve(
            &jobs2,
            &store2,
            &key,
            &unique_attempt("att-fr15-terminal-fail-rival"),
            PRESENTER,
            "req-fr15-terminal-fail-rival",
        )
        .expect_err("a restarted app must refuse the key over the uncommitted terminal record");
        assert!(
            reserve_err.contains("blocked for retry"),
            "expected a blocked-retry error after restart, got: {reserve_err}"
        );
        // Back on the original pair, reconciliation re-proves the
        // (pre-killed) tree and releases the key.
        assert!(
            reconcile_synthesis_step(&jobs, &store, &key, &attempt_id).unwrap(),
            "reconciliation must release the key once the tree is proved dead"
        );
        let record = latest_test_record(&store, &identity)
            .expect("reconciliation must release the record durably");
        assert_eq!(
            record.disposition, "released_proved",
            "the durable record must say released_proved, got: {}",
            record.disposition
        );
        assert!(
            !jobs.lock().unwrap().contains_key(&key),
            "reconciliation must free the key"
        );
    }

    /// Fix round 15, P1 #2: an operator release is refused while a
    /// finalizer is still live — a shutdown sweep converts the
    /// marker to ownerless uncertainty, but the marker's owner is
    /// still operating on the tree outside the slot, so the
    /// converted record carries a live proof owner. Once the
    /// finalizer settles with proof, the terminal record commits
    /// and the key frees.
    #[test]
    fn operator_release_refused_while_finalizer_live() {
        let (jobs, store) = test_jobs();
        let key: JobKey = ("proj-fr15-fin-live".to_string(), "step-fin-live".to_string());
        let attempt_id = unique_attempt("att-fr15-fin-live");
        let token = "req-fr15-fin-live";
        jobs.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: attempt_id.clone(),
                presenter_id: PRESENTER.to_string(),
                request_token: token.to_string(),
                state: SlotState::Finalizing,
            },
        );
        // A shutdown sweep converts the marker to ownerless
        // uncertainty — but the marker's owner is still live
        // outside the slot, so the converted record carries the
        // live-owner flag.
        assert_eq!(
            transition_marker_to_uncertain(
                &jobs,
                &store,
                &key,
                &attempt_id,
                "test: shutdown sweep"
            ),
            MarkerTransition::Converted,
            "the shutdown sweep must convert the unsettled Finalizing marker"
        );
        {
            let guard = jobs.lock().unwrap();
            let slot = guard
                .get(&key)
                .expect("the converted record must be present");
            match &slot.state {
                SlotState::UncertainCleanup(evidence) => {
                    assert!(
                        evidence.proof_owner_live,
                        "the converted record must carry a live proof owner"
                    );
                }
                _ => panic!("expected an UncertainCleanup record after the sweep"),
            }
        }
        let auth = OperatorRecoveryAuthorization {
            operator_confirmed: true,
            reason: "test recovery".to_string(),
        };
        let err = release_blocked_synthesis_step(&jobs, &store, &key, &attempt_id, token, &auth)
            .expect_err("an operator release over a live proof owner must be refused");
        assert!(
            err.contains("live proof owner"),
            "the refusal must name the live proof owner, got: {err}"
        );
        // The slot and its durable record survive the refusal.
        assert!(
            slot_is_uncertain_for(&jobs, &key, &attempt_id),
            "the refusal must leave the blocking record intact"
        );
        let identity = AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_id, token);
        let record = latest_test_record(&store, &identity)
            .expect("the uncertainty must be recorded durably");
        // Fix round 16: the sweep claims the live proof owner
        // durably ("proof_claimed"), not an ownerless "uncertain"
        // record — a second process restoring the store sees the
        // claim and refuses operator release too.
        assert_eq!(
            record.disposition, "proof_claimed",
            "the durable record must be proof_claimed, got: {}",
            record.disposition
        );
        // Once the finalizer settles with proof, the terminal
        // record commits and the key frees.
        let ok_result = SynthesizeStepResult {
            status: "ok".to_string(),
            attempt_id: Some(attempt_id.clone()),
            presenter_id: Some(PRESENTER.to_string()),
            audio_path: Some("test.wav".to_string()),
            audio_sha256: Some("0123456789abcdef".repeat(4)),
            duration_sec: Some(1.0),
            real_time_factor: Some(1.0),
            failure_reason: None,
        };
        let terminal = TerminalDisposition::from_result(&ok_result, false);
        assert_eq!(
            settle_finalizing_proved(
                &jobs, &store, &key, &attempt_id, &terminal, None, PRESENTER, token
            ),
            FinalizeSettlement::Settled,
            "the finalizer's proved settlement must commit"
        );
        assert!(
            !jobs.lock().unwrap().contains_key(&key),
            "the proved settlement must free the key"
        );
        let record = latest_test_record(&store, &identity)
            .expect("the proved settlement must be recorded durably");
        assert_eq!(
            record.disposition, "succeeded",
            "the durable record must be succeeded, got: {}",
            record.disposition
        );
    }

    /// Fix round 15, P1 #2: an operator release is refused while a
    /// reconciler holds the owner outside the slot — the take-out
    /// marks the record live, so the release cannot interleave
    /// with the proof. The reconciler then proves the tree dead
    /// and releases the key itself.
    #[test]
    fn operator_release_refused_while_reconciler_live() {
        let (jobs, store) = test_jobs();
        let key: JobKey = (
            "proj-fr15-reconciler-live".to_string(),
            "step-reconciler-live".to_string(),
        );
        let attempt_id = unique_attempt("att-fr15-reconciler-live");
        let token = "req-fr15-reconciler-live";
        let owned = spawn_sleeper(30);
        install_uncertain(
            &jobs,
            &store,
            &key,
            &attempt_id,
            UncertainEvidence {
                owner: Some(owned),
                reason: "test: unproved tree".to_string(),
                presenter_id: PRESENTER.to_string(),
                request_token: token.to_string(),
                proof_owner_live: false,
                release_claimed: false,
            },
        );
        let jobs2 = jobs.clone();
        let store2 = store.clone();
        let key2 = key.clone();
        let attempt2 = attempt_id.clone();
        let handle =
            std::thread::spawn(move || reconcile_synthesis_step(&jobs2, &store2, &key2, &attempt2));
        // Wait until the reconciler has taken the owner (the slot
        // is ownerless-uncertain with a live proof owner), then
        // attempt the release while the proof is still running —
        // the drain budget keeps the reconciler busy for ~10s on a
        // live child.
        let deadline = Instant::now() + Duration::from_secs(8);
        let mut live_seen = false;
        while Instant::now() < deadline {
            let flag = {
                let guard = jobs.lock().unwrap();
                match guard.get(&key) {
                    Some(slot) if slot.attempt_id == attempt_id => match &slot.state {
                        SlotState::UncertainCleanup(evidence) => {
                            evidence.owner.is_none() && evidence.proof_owner_live
                        }
                        _ => false,
                    },
                    _ => false,
                }
            };
            if flag {
                live_seen = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(
            live_seen,
            "the reconciler must take the owner and mark it live within 8s"
        );
        let auth = OperatorRecoveryAuthorization {
            operator_confirmed: true,
            reason: "test recovery".to_string(),
        };
        let err = release_blocked_synthesis_step(&jobs, &store, &key, &attempt_id, token, &auth)
            .expect_err("an operator release over a live reconciler must be refused");
        assert!(
            err.contains("live proof owner"),
            "the refusal must name the live proof owner, got: {err}"
        );
        let reconciled = join_bounded(handle, Duration::from_secs(30))
            .expect("the reconciler thread must finish within its bound")
            .expect("the reconciler must prove the live tree dead");
        assert!(
            reconciled,
            "the reconciler must release the key once the tree is proved dead"
        );
        let identity = AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_id, token);
        let record = latest_test_record(&store, &identity)
            .expect("the reconciliation must be recorded durably");
        assert_eq!(
            record.disposition, "released_proved",
            "the durable record must say released_proved, got: {}",
            record.disposition
        );
        assert!(
            !jobs.lock().unwrap().contains_key(&key),
            "the reconciler must free the key"
        );
    }

    /// Fix round 15, P1 #2: a reconciliation that proves the tree
    /// dead must never remove a newer attempt's reservation — the
    /// slot is removed only when it is still this attempt's
    /// uncertain record.
    #[test]
    fn reconcile_never_removes_a_newer_attempts_slot() {
        let (jobs, store) = test_jobs();
        let key: JobKey = (
            "proj-fr15-reconcile-newer".to_string(),
            "step-reconcile-newer".to_string(),
        );
        let attempt_a = unique_attempt("att-fr15-reconcile-a");
        let token_a = "req-fr15-reconcile-a";
        let owned = spawn_sleeper(30);
        install_uncertain(
            &jobs,
            &store,
            &key,
            &attempt_a,
            UncertainEvidence {
                owner: Some(owned),
                reason: "test: unproved tree".to_string(),
                presenter_id: PRESENTER.to_string(),
                request_token: token_a.to_string(),
                proof_owner_live: false,
                release_claimed: false,
            },
        );
        let jobs2 = jobs.clone();
        let store2 = store.clone();
        let key2 = key.clone();
        let attempt2 = attempt_a.clone();
        let handle =
            std::thread::spawn(move || reconcile_synthesis_step(&jobs2, &store2, &key2, &attempt2));
        // Wait until the reconciler has taken A's owner, then
        // simulate the worker-settle + retry interleaving: A's slot
        // is replaced by a newer attempt's reservation while the
        // proof is still running.
        let deadline = Instant::now() + Duration::from_secs(8);
        let mut live_seen = false;
        while Instant::now() < deadline {
            let flag = {
                let guard = jobs.lock().unwrap();
                match guard.get(&key) {
                    Some(slot) if slot.attempt_id == attempt_a => match &slot.state {
                        SlotState::UncertainCleanup(evidence) => {
                            evidence.owner.is_none() && evidence.proof_owner_live
                        }
                        _ => false,
                    },
                    _ => false,
                }
            };
            if flag {
                live_seen = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(
            live_seen,
            "the reconciler must take the owner and mark it live within 8s"
        );
        let attempt_b = unique_attempt("att-fr15-reconcile-b");
        jobs.lock().unwrap().insert(
            key.clone(),
            Slot {
                attempt_id: attempt_b.clone(),
                presenter_id: PRESENTER.to_string(),
                request_token: "req-fr15-reconcile-b".to_string(),
                state: SlotState::Reserved,
            },
        );
        let reconciled = join_bounded(handle, Duration::from_secs(30))
            .expect("the reconciler thread must finish within its bound")
            .expect("the reconciler must still report success — its proof holds");
        assert!(
            reconciled,
            "the reconciler must report success once the tree is proved dead"
        );
        // The newer attempt's reservation survives untouched.
        {
            let guard = jobs.lock().unwrap();
            let slot = guard
                .get(&key)
                .expect("the newer attempt's slot must survive the reconciliation");
            assert_eq!(
                slot.attempt_id, attempt_b,
                "the slot must still belong to the newer attempt"
            );
            assert!(
                matches!(slot.state, SlotState::Reserved),
                "the newer attempt's slot must still be Reserved"
            );
        }
    }

    /// Fix round 16, P1 (test 1): two Capture processes reserving
    /// the same (project, step) at once — exactly one
    /// prelaunch/launch winner. Two independent `SynthesisJobs`
    /// over one store directory (two processes), racing
    /// `try_reserve` from two threads: one commits its prelaunch
    /// record, the other is refused with the blocking attempt's
    /// reason. Exactly one "reserved" record lands, and the
    /// loser's slot is gone. (Two instances in one process share
    /// the static mutex as well as the OS file lock; the guard's
    /// transaction is what this proves — the OS lock is acquired
    /// on every transaction either way.)
    #[test]
    fn cross_process_simultaneous_reservation_has_exactly_one_winner() {
        let (jobs_a, store_a) = test_jobs();
        let dir = test_store_dir(&store_a);
        let (jobs_b, store_b) = test_jobs_on_dir(&dir);
        let key: JobKey = ("proj-fr16-race".to_string(), "step-fr16-race".to_string());
        let attempt_a = unique_attempt("att-fr16-race-a");
        let attempt_b = unique_attempt("att-fr16-race-b");
        let att_a = attempt_a.clone();
        let att_b = attempt_b.clone();
        let jobs_a2 = jobs_a.clone();
        let store_a2 = store_a.clone();
        let key_a = key.clone();
        let handle_a = std::thread::spawn(move || {
            try_reserve(
                &jobs_a2,
                &store_a2,
                &key_a,
                &att_a,
                PRESENTER,
                "req-fr16-race-a",
            )
        });
        let jobs_b2 = jobs_b.clone();
        let store_b2 = store_b.clone();
        let key_b = key.clone();
        let handle_b = std::thread::spawn(move || {
            try_reserve(
                &jobs_b2,
                &store_b2,
                &key_b,
                &att_b,
                PRESENTER,
                "req-fr16-race-b",
            )
        });
        let res_a = handle_a
            .join()
            .expect("reservation thread A must not panic");
        let res_b = handle_b
            .join()
            .expect("reservation thread B must not panic");
        assert!(
            res_a.is_ok() ^ res_b.is_ok(),
            "exactly one reservation must win, got A={res_a:?} B={res_b:?}"
        );
        // Exactly one prelaunch record landed, for the winner.
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            warnings.is_empty(),
            "the test store must load cleanly: {warnings:?}"
        );
        let reserved: Vec<&AttemptRecord> = records
            .iter()
            .filter(|r| r.disposition == "reserved")
            .collect();
        assert_eq!(
            reserved.len(),
            1,
            "exactly one prelaunch record must land, got: {:?}",
            reserved
                .iter()
                .map(|r| (&r.attempt_id, &r.disposition))
                .collect::<Vec<_>>()
        );
        // The winner's slot stands; the loser's slot is gone; the
        // loser's refusal names the blocking attempt.
        let (winner_jobs, winner_attempt) = if res_a.is_ok() {
            (&jobs_a, &attempt_a)
        } else {
            (&jobs_b, &attempt_b)
        };
        assert!(
            winner_jobs.lock().unwrap().contains_key(&key),
            "the winner must hold the slot"
        );
        let (loser_jobs, loser_err) = if res_a.is_ok() {
            (&jobs_b, res_b)
        } else {
            (&jobs_a, res_a)
        };
        assert!(
            !loser_jobs.lock().unwrap().contains_key(&key),
            "the loser must not hold a slot"
        );
        let err = loser_err.expect_err("the loser must be refused");
        assert!(
            err.contains(winner_attempt.as_str()),
            "the refusal must name the blocking attempt, got: {err}"
        );
    }

    /// Fix round 16, P1 (test 2): an operator release from a second
    /// instance is refused while the first instance's reconciler
    /// holds the live proof owner — the reconciler is paused at the
    /// gate after its durable claim committed, so instance B sees
    /// the claim and refuses. Once the reconciler finishes, the
    /// release commits and a retry finds nothing to release.
    #[test]
    fn cross_process_operator_release_refused_while_reconciler_holds_the_claim() {
        let _gate_lock = GATE_TEST_LOCK.lock().unwrap();
        let (jobs_a, store_a) = test_jobs();
        let key: JobKey = (
            "proj-fr16-xproc-rel".to_string(),
            "step-fr16-xproc-rel".to_string(),
        );
        let attempt_id = unique_attempt("att-fr16-xproc-rel");
        let token = "req-fr16-xproc-rel";
        let owned = spawn_sleeper(30);
        install_uncertain(
            &jobs_a,
            &store_a,
            &key,
            &attempt_id,
            UncertainEvidence {
                owner: Some(owned),
                reason: "test: unproved tree".to_string(),
                presenter_id: PRESENTER.to_string(),
                request_token: token.to_string(),
                proof_owner_live: false,
                release_claimed: false,
            },
        );
        let dir = test_store_dir(&store_a);
        let (jobs_b, store_b) = test_jobs_on_dir(&dir);
        let (started, release) = arm_reconcile_gate();
        let jobs_a2 = jobs_a.clone();
        let store_a2 = store_a.clone();
        let key2 = key.clone();
        let attempt2 = attempt_id.clone();
        let handle = std::thread::spawn(move || {
            reconcile_synthesis_step(&jobs_a2, &store_a2, &key2, &attempt2)
        });
        // The reconciler has claimed durably and is paused at the
        // gate: instance B must refuse the operator release.
        started
            .recv_timeout(Duration::from_secs(30))
            .expect("the reconciler must reach the gate");
        let auth = OperatorRecoveryAuthorization {
            operator_confirmed: true,
            reason: "test recovery".to_string(),
        };
        let err =
            release_blocked_synthesis_step(&jobs_b, &store_b, &key, &attempt_id, token, &auth)
                .expect_err(
                    "an operator release from a second instance over a live claim must be refused",
                );
        assert!(
            err.contains("live proof owner"),
            "the refusal must name the live proof owner, got: {err}"
        );
        // Let the reconciler finish: it proves the tree dead and
        // releases the key.
        let _ = release.send(());
        let reconciled = join_bounded(handle, Duration::from_secs(30))
            .expect("the reconciler thread must finish within its bound")
            .expect("the reconciler must prove the live tree dead");
        assert!(
            reconciled,
            "the reconciler must release the key once the tree is proved dead"
        );
        let identity = AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_id, token);
        let record = latest_test_record(&store_a, &identity)
            .expect("the reconciliation must be recorded durably");
        assert_eq!(
            record.disposition, "released_proved",
            "the durable record must say released_proved, got: {}",
            record.disposition
        );
        assert!(
            !release_blocked_synthesis_step(&jobs_b, &store_b, &key, &attempt_id, token, &auth)
                .expect("a retry after the release must not error"),
            "a retry after the release must find nothing to release"
        );
        disarm_reconcile_gate();
    }

    /// Fix round 16, P1 (test 3): a terminal commit racing an
    /// operator release — exactly one ordered terminal decision
    /// lands, and no newer slot is deleted. Instance A finalizes
    /// with proof paused at the gate; instance B operator-releases
    /// the attempt and reserves the freed key for a newer
    /// attempt; A is released and settles. Fix round 17: the
    /// operator release is now REFUSED while A's process is alive
    /// — the prelaunch record names its reserver, and a live
    /// reserver may still hold the proof owner (the FR16 behavior
    /// of preempting an unclaimed live finalizer is exactly the
    /// hole P1.1 closes: a failed durable proof claim must never
    /// leave the attempt releasable over a live owner). So the
    /// single terminal decision here is A's own "succeeded"
    /// commit, and B reserves the freed key only after A settles.
    #[test]
    fn cross_process_terminal_commit_vs_operator_release_has_one_decision() {
        let _gate_lock = GATE_TEST_LOCK.lock().unwrap();
        let (jobs_a, store_a) = test_jobs();
        let dir = test_store_dir(&store_a);
        let (jobs_b, store_b) = test_jobs_on_dir(&dir);
        let project_id = "proj-fr16-term-race";
        let step_id = "step-fr16-term-race";
        let key: JobKey = (project_id.to_string(), step_id.to_string());
        let attempt_id = unique_attempt("att-fr16-term-race");
        let token = "req-fr16-term-race";
        try_reserve(&jobs_a, &store_a, &key, &attempt_id, PRESENTER, token)
            .expect("reservation must succeed");
        let owned = spawn_sleeper(30);
        let outcome = install_launched(
            &jobs_a,
            &store_a,
            &key,
            &attempt_id,
            PRESENTER,
            token,
            owned,
        );
        assert!(
            matches!(outcome, InstallOutcome::Proceed),
            "the install must proceed"
        );
        let out_wav = write_valid_late_publication(project_id, step_id, &attempt_id);
        let (started, release) = arm_proof_gate();
        let jobs_a2 = jobs_a.clone();
        let store_a2 = store_a.clone();
        let key2 = key.clone();
        let attempt2 = attempt_id.clone();
        let handle = std::thread::spawn(move || {
            let taken = take_for_finalizing(&mut jobs_a2.lock().unwrap(), &key2, &attempt2)
                .expect("the Running slot must transfer into a Finalizing marker");
            // `None` exit status (cancelled/superseded under us):
            // the confirmed late publication yields a genuinely
            // clean `ok` result — which the settlement commits
            // once B's preempting release is refused.
            finish_synthesis(
                &jobs_a2,
                &store_a2,
                &key2,
                &attempt2,
                PRESENTER,
                token,
                &out_wav,
                None,
                false,
                Some(taken),
            )
        });
        started
            .recv_timeout(Duration::from_secs(30))
            .expect("finish_synthesis must reach the proof gate");
        // Instance B operator-releases while A's finalizer is
        // paused in proof: refused — A's process is alive and the
        // prelaunch record names it, so the attempt is not
        // releasable over the live owner. A rival reservation is
        // refused the same way.
        let auth = OperatorRecoveryAuthorization {
            operator_confirmed: true,
            reason: "test recovery".to_string(),
        };
        let err =
            release_blocked_synthesis_step(&jobs_b, &store_b, &key, &attempt_id, token, &auth)
                .expect_err("the operator release over a live finalizer must be refused");
        assert!(
            err.contains("still owned by live process"),
            "the refusal must name the live reserver, got: {err}"
        );
        let reserve_err = try_reserve(
            &jobs_b,
            &store_b,
            &key,
            &unique_attempt("att-fr16-term-race-rival"),
            PRESENTER,
            "req-fr16-term-race-rival",
        )
        .expect_err("a rival reservation over a live finalizer must be refused");
        assert!(
            reserve_err.contains("blocked for retry"),
            "expected a blocked-retry error, got: {reserve_err}"
        );
        // Release A's proof: its terminal commit stands — the
        // single terminal decision for this attempt — and it
        // reports its clean result.
        let _ = release.send(());
        let result = join_bounded(handle, Duration::from_secs(30))
            .expect("the finalizer thread must finish within its bound");
        assert_eq!(
            result.status, "ok",
            "the finalizer must report its clean result once the release is refused, got: {:?}",
            result.failure_reason
        );
        // Exactly one terminal decision: A's "succeeded" commit.
        let identity = AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_id, token);
        let record =
            latest_test_record(&store_a, &identity).expect("the decision must be recorded durably");
        assert_eq!(
            record.disposition, "succeeded",
            "the durable record must say succeeded, got: {}",
            record.disposition
        );
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            warnings.is_empty(),
            "the test store must load cleanly: {warnings:?}"
        );
        assert!(
            !records
                .iter()
                .any(|r| r.attempt_id == attempt_id && r.disposition == "operator_released"),
            "no operator release may land over the finalizer's commit"
        );
        // B reserves the freed key for a newer attempt after A
        // settles — over a fresh handle, as a restart would: the
        // refused release left B's restored slot in place, and a
        // retry after the terminal commit re-reads the store.
        let (jobs_b2, store_b2) = test_jobs_on_dir(&dir);
        let attempt_b = unique_attempt("att-fr16-term-race-b");
        try_reserve(
            &jobs_b2,
            &store_b2,
            &key,
            &attempt_b,
            PRESENTER,
            "req-fr16-term-race-b",
        )
        .expect("the newer attempt must be able to reserve the freed key");
        {
            let guard = jobs_b2.lock().unwrap();
            let slot = guard
                .get(&key)
                .expect("the newer attempt's slot must be present");
            assert_eq!(
                slot.attempt_id, attempt_b,
                "the slot must belong to the newer attempt"
            );
            assert!(
                matches!(slot.state, SlotState::Reserved),
                "the newer slot must be Reserved"
            );
        }
        remove_registry_entry(&attempt_id);
        disarm_proof_gate();
    }

    /// Fix round 16, P1 (test 4): restart after each interleaving
    /// preserves the correct blocking/terminal disposition. (a)
    /// After a lost reservation race, a restart still blocks the
    /// key on the winner's prelaunch record. (b) After the winner
    /// is operator-released (terminal), a restart frees the key.
    /// (c) After a reconcile claims the proof owner, a restart
    /// still blocks the key — and the operator release from the
    /// restarted instance is refused while the claimant (this test
    /// process) is alive — but once the reconcile commits its
    /// release, a restart frees the key. Fix round 17: the
    /// winner in (a)/(b) is a REAL separate helper process that
    /// exits — a same-process reservation cannot model a restart,
    /// because its reserver PID is the test process itself, still
    /// alive, so the operator release in (b) must refuse.
    #[test]
    fn cross_process_restart_preserves_blocking_and_terminal_disposition() {
        let _gate_lock = GATE_TEST_LOCK.lock().unwrap();
        let (jobs_a, store_a) = test_jobs();
        let dir = test_store_dir(&store_a);
        let key: JobKey = ("proj-fr16-restart".to_string(), "step-fr16-restart".to_string());
        let attempt_a = unique_attempt("att-fr16-restart-a");
        let token_a = "req-fr16-restart-a";
        // The winner is a real separate process that reserves and
        // exits — a crash with no terminal record.
        let mut winner = spawn_helper(
            "reserve_and_exit",
            "none",
            &dir,
            &key,
            &attempt_a,
            token_a,
            "fr16-restart-winner",
        );
        winner.wait_exit(Duration::from_secs(30));
        assert!(
            winner.result().contains("reserve=ok"),
            "the winner reservation must succeed, got: {}",
            winner.result()
        );
        drop(winner);
        // (a) A restart still blocks the key on the winner's
        // prelaunch record.
        let (jobs_r, store_r) = test_jobs_on_dir(&dir);
        let reserve_err = try_reserve(
            &jobs_r,
            &store_r,
            &key,
            &unique_attempt("att-fr16-restart-rival"),
            PRESENTER,
            "req-fr16-restart-rival",
        )
        .expect_err("the key must stay blocked after a restart");
        assert!(
            reserve_err.contains("blocked for retry"),
            "expected a blocked-retry error after restart, got: {reserve_err}"
        );
        // (b) The operator releases the winner — allowed because
        // the reserving helper process is dead — and a restart
        // frees the key.
        let auth = OperatorRecoveryAuthorization {
            operator_confirmed: true,
            reason: "test recovery".to_string(),
        };
        assert!(
            release_blocked_synthesis_step(&jobs_r, &store_r, &key, &attempt_a, token_a, &auth)
                .expect("the operator release must not error"),
            "the operator release must commit once the reserver is dead"
        );
        let (jobs_r2, store_r2) = test_jobs_on_dir(&dir);
        try_reserve(
            &jobs_r2,
            &store_r2,
            &key,
            &unique_attempt("att-fr16-restart-next"),
            PRESENTER,
            "req-fr16-restart-next",
        )
        .expect("the key must be free after the terminal release and a restart");
        // (c) A reconcile claims the proof owner on a second key;
        // a restart still blocks it, and the operator release from
        // the restarted instance is refused while the claimant is
        // alive.
        let key_b: JobKey = (
            "proj-fr16-restart".to_string(),
            "step-fr16-restart-b".to_string(),
        );
        let attempt_b = unique_attempt("att-fr16-restart-b");
        let token_b = "req-fr16-restart-b";
        try_reserve(&jobs_a, &store_a, &key_b, &attempt_b, PRESENTER, token_b)
            .expect("the second reservation must succeed");
        let owned = spawn_sleeper(30);
        install_uncertain(
            &jobs_a,
            &store_a,
            &key_b,
            &attempt_b,
            UncertainEvidence {
                owner: Some(owned),
                reason: "test: unproved tree".to_string(),
                presenter_id: PRESENTER.to_string(),
                request_token: token_b.to_string(),
                proof_owner_live: false,
                release_claimed: false,
            },
        );
        let (started, release) = arm_reconcile_gate();
        let jobs_a2 = jobs_a.clone();
        let store_a2 = store_a.clone();
        let key2 = key_b.clone();
        let attempt2 = attempt_b.clone();
        let handle = std::thread::spawn(move || {
            reconcile_synthesis_step(&jobs_a2, &store_a2, &key2, &attempt2)
        });
        started
            .recv_timeout(Duration::from_secs(30))
            .expect("the reconciler must reach the gate");
        let (jobs_r3, store_r3) = test_jobs_on_dir(&dir);
        let reserve_err = try_reserve(
            &jobs_r3,
            &store_r3,
            &key_b,
            &unique_attempt("att-fr16-restart-rival-b"),
            PRESENTER,
            "req-fr16-restart-rival-b",
        )
        .expect_err("the key must stay blocked after a restart while the claim stands");
        assert!(
            reserve_err.contains("blocked for retry"),
            "expected a blocked-retry error after restart, got: {reserve_err}"
        );
        let err = release_blocked_synthesis_step(
            &jobs_r3,
            &store_r3,
            &key_b,
            &attempt_b,
            token_b,
            &auth,
        )
        .expect_err(
            "the operator release from the restarted instance must be refused while the claimant is alive",
        );
        assert!(
            err.contains("live proof owner"),
            "the refusal must name the live proof owner, got: {err}"
        );
        // Let the reconcile finish, then a restart frees the key.
        let _ = release.send(());
        let reconciled = join_bounded(handle, Duration::from_secs(30))
            .expect("the reconciler thread must finish within its bound")
            .expect("the reconciler must prove the live tree dead");
        assert!(
            reconciled,
            "the reconciler must release the key once the tree is proved dead"
        );
        let (jobs_r4, store_r4) = test_jobs_on_dir(&dir);
        try_reserve(
            &jobs_r4,
            &store_r4,
            &key_b,
            &unique_attempt("att-fr16-restart-final"),
            PRESENTER,
            "req-fr16-restart-final",
        )
        .expect("the key must be free after the reconcile and a restart");
        disarm_reconcile_gate();
    }

    /// Fix round 16: a "proof_claimed" record whose claimant
    /// process has exited is stale — the operator may release it.
    /// (Without this, a normal shutdown after the sweep converted
    /// a marker would brick the key forever.) A claim naming a
    /// dead pid releases; a claim naming a live pid refuses. The
    /// pid parser itself is pinned down too.
    #[test]
    fn operator_release_releases_a_stale_claim_but_refuses_a_live_one() {
        assert_eq!(
            proof_claim_pid("reconciliation: proof owner claimed (pid 1234)"),
            Some(1234)
        );
        assert_eq!(proof_claim_pid("no pid here"), None);
        let (jobs, store) = test_jobs();
        let dir = test_store_dir(&store);
        let key: JobKey = (
            "proj-fr16-stale-claim".to_string(),
            "step-fr16-stale-claim".to_string(),
        );
        let auth = OperatorRecoveryAuthorization {
            operator_confirmed: true,
            reason: "test recovery".to_string(),
        };
        // A claim naming a dead pid: spawn a trivial child, reap
        // it, and use its pid — certainly dead (modulo immediate
        // reuse, vanishingly unlikely in a test).
        #[cfg(windows)]
        let mut cmd = std::process::Command::new("cmd");
        #[cfg(windows)]
        cmd.args(["/C", "exit", "0"]);
        #[cfg(not(windows))]
        let mut cmd = std::process::Command::new("/bin/true");
        let mut child = cmd.spawn().expect("a trivial child must spawn");
        let dead_pid = child.id();
        child.wait().expect("the trivial child must exit");
        let attempt_stale = unique_attempt("att-fr16-stale-claim");
        let token_stale = "req-fr16-stale-claim";
        let identity_stale =
            AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_stale, token_stale);
        let stale_record = AttemptRecord::proof_claimed(
            &identity_stale,
            &format!("test stale claim (pid {dead_pid})"),
        )
        .with_generation(0);
        append_attempt_record(&dir, &stale_record).expect("the stale claim record must append");
        assert!(
            release_blocked_synthesis_step(&jobs, &store, &key, &attempt_stale, token_stale, &auth)
                .expect("the operator release over a stale claim must not error"),
            "the operator release over a stale claim must commit"
        );
        // A claim naming a live pid (this test process): the
        // release is refused.
        let attempt_live = unique_attempt("att-fr16-live-claim");
        let token_live = "req-fr16-live-claim";
        let identity_live =
            AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_live, token_live);
        assert!(
            persist_proof_claim_record(&store, &identity_live, "test live claim")
                .expect("the live claim must commit"),
            "the live claim must commit"
        );
        let err =
            release_blocked_synthesis_step(&jobs, &store, &key, &attempt_live, token_live, &auth)
                .expect_err("the operator release over a live claim must be refused");
        assert!(
            err.contains("live proof owner"),
            "the refusal must name the live proof owner, got: {err}"
        );
    }

    /// `claim_pid_and_start` parses both the PID-reuse-hardened
    /// shape (PR #872) and the pre-hardening legacy shape it still
    /// falls back to for old data; `proof_claim_pid` is pinned
    /// separately above (it stays as the legacy-only parser
    /// `claim_pid_and_start` delegates to).
    #[test]
    fn claim_pid_and_start_parses_new_and_legacy_formats() {
        assert_eq!(
            claim_pid_and_start("reconciliation: proof owner claimed (pid 1234, start 9876543210)"),
            Some((1234, Some(9876543210)))
        );
        assert_eq!(
            claim_pid_and_start("reconciliation: proof owner claimed (pid 1234)"),
            Some((1234, None))
        );
        assert_eq!(claim_pid_and_start("no pid here"), None);
    }

    /// PID-reuse hardening (PR #872, dispatched as
    /// `commands/claude/pr872-pid-reuse-proof-dec17.md`): the
    /// claim/release path must never mistake a PID the OS has
    /// recycled for an unrelated live process for the original
    /// claimant/reserver still being alive. Two genuinely separate
    /// real OS processes exercise this — no same-process thread
    /// stands in for either, per FR16's own rule that a
    /// same-process claimant can never prove the cross-process
    /// fence.
    ///
    /// Helper A reserves the attempt through the real, unmodified
    /// production path (`try_reserve`, inside its own process, via
    /// `spawn_helper("reserve_and_exit", ...)`), so the durable
    /// record's "(pid N, start S)" tag is entirely production-
    /// written, not test-constructed — then A exits (the same
    /// "crash" convention the FR15 restart test already relies on:
    /// the record state machine cannot tell a graceful exit from a
    /// crash, only that no terminal record followed the
    /// reservation). Helper B is a second, wholly unrelated,
    /// independently spawned real process, kept alive, that never
    /// touches the synthesis store at all.
    ///
    /// True OS PID reuse cannot be forced deterministically (the OS
    /// alone assigns PIDs) — so the reuse condition is presented to
    /// the checks directly: B's own real, live PID is paired with
    /// A's now-stale recorded identity, exactly the shape a real
    /// reuse would present (a live process at that PID whose
    /// creation time does not match the one on record).
    ///
    /// Two cases, same live process B throughout:
    /// - A record carrying A's start-time identity next to B's pid
    ///   (simulating reuse) must release: the identity mismatch
    ///   proves A is positively gone, whatever B is doing.
    /// - A record in the legacy "(pid N)" shape (no start marker —
    ///   the pre-#872 convention `claim_pid_and_start` still falls
    ///   back to for old data) naming the SAME live pid must refuse:
    ///   this is the negative control. Without an identity to check,
    ///   the PID-only fallback cannot tell B apart from A and
    ///   reports B as "Alive" — proving this fixture actually
    ///   catches the bug the identity check fixes, not a scenario
    ///   the old code already handled correctly.
    #[test]
    fn fr_pid_reuse_release_decision_uses_identity_not_bare_pid() {
        let (jobs, store) = test_jobs();
        let dir = test_store_dir(&store);
        let key: JobKey = ("proj-pid-reuse".to_string(), "step-pid-reuse".to_string());
        let attempt_a = unique_attempt("att-pid-reuse-a");
        let token_a = "req-pid-reuse-a";

        // Helper A: real separate process, real production
        // reservation, then exits.
        let mut helper_a = spawn_helper(
            "reserve_and_exit",
            "none",
            &dir,
            &key,
            &attempt_a,
            token_a,
            "pid-reuse-a",
        );
        helper_a.wait_exit(Duration::from_secs(30));
        assert!(
            helper_a.result().contains("reserve=ok"),
            "helper A's reservation must succeed, got: {}",
            helper_a.result()
        );
        drop(helper_a);

        // Read back A's genuine, production-written identity —
        // never re-derive it — then confirm A is positively dead
        // before trusting it as the stale half of the simulated
        // reuse.
        let identity_a = AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_a, token_a);
        let record_a = latest_test_record(&store, &identity_a)
            .expect("helper A's reservation must commit a prelaunch record");
        assert_eq!(record_a.disposition, "reserved");
        let (pid_a, start_a) = claim_pid_and_start(&record_a.reason)
            .expect("the record must carry a parseable claimant identity");
        let start_a = start_a.expect(
            "a record written by current production code must carry a start-time identity",
        );
        assert_eq!(
            process_liveness(pid_a),
            ProcessLiveness::Dead,
            "helper A must be positively dead before this test proceeds"
        );

        // Helper B: a second, unrelated, real process — alive, and
        // never registered with the synthesis store.
        #[cfg(windows)]
        let mut cmd = std::process::Command::new("cmd");
        #[cfg(windows)]
        cmd.args(["/C", "ping", "-n", "30", "127.0.0.1", ">", "nul"]);
        #[cfg(not(windows))]
        let mut cmd = std::process::Command::new("/bin/sleep");
        #[cfg(not(windows))]
        cmd.arg("30");
        let mut helper_b = cmd.spawn().expect("helper B must spawn");
        let pid_b = helper_b.id();
        assert_ne!(
            pid_b, pid_a,
            "helper B must be a genuinely different process from helper A"
        );

        // Direct proof on the raw primitive first: identity, not
        // the bare PID, decides.
        assert_eq!(
            process_identity_liveness(pid_b, start_a),
            ProcessLiveness::Dead,
            "a live process at A's recorded pid, but with a different creation-time \
             identity, must be treated as A being gone — never as A still being alive"
        );

        let auth = OperatorRecoveryAuthorization {
            operator_confirmed: true,
            reason: "test recovery".to_string(),
        };

        // Case 1 (the fix): a record simulating the reuse — B's
        // real live pid, A's stale start identity.
        let attempt_sim = unique_attempt("att-pid-reuse-sim");
        let token_sim = "req-pid-reuse-sim";
        let identity_sim = AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_sim, token_sim);
        let sim_record = AttemptRecord::proof_claimed(
            &identity_sim,
            &format!("simulated pid-reuse claim (pid {pid_b}, start {start_a})"),
        )
        .with_generation(0);
        append_attempt_record(&dir, &sim_record).expect("the simulated-reuse record must append");
        assert!(
            release_blocked_synthesis_step(&jobs, &store, &key, &attempt_sim, token_sim, &auth)
                .expect("the release over a pid-reuse-simulated stale claim must not error"),
            "the release must commit: the live pid's creation time does not match the \
             claim's recorded identity, so the original claimant is positively gone"
        );

        // Case 2 (the negative control): the identical live pid,
        // named by a legacy-format record (no start marker).
        let attempt_legacy = unique_attempt("att-pid-reuse-legacy");
        let token_legacy = "req-pid-reuse-legacy";
        let identity_legacy =
            AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_legacy, token_legacy);
        let legacy_record = AttemptRecord::proof_claimed(
            &identity_legacy,
            &format!("simulated pid-reuse claim, legacy format (pid {pid_b})"),
        )
        .with_generation(0);
        append_attempt_record(&dir, &legacy_record).expect("the legacy record must append");
        let err =
            release_blocked_synthesis_step(&jobs, &store, &key, &attempt_legacy, token_legacy, &auth)
                .expect_err(
                    "the legacy PID-only fallback must be fooled by this exact reuse \
                     scenario — proving the fixture catches a real bug, not a scenario \
                     the old code already handled correctly",
                );
        assert!(
            err.contains("live proof owner"),
            "the (wrong, pre-#872) refusal must still name a live proof owner, got: {err}"
        );

        let _ = helper_b.kill();
        let _ = helper_b.wait();
    }

    /// PID-reuse hardening (PR #872): an inconclusive identity
    /// liveness query on a NEW-format (start-time-carrying) record
    /// is `Unknown` — never `Dead` — and fails closed exactly like
    /// the pre-#872 bare-PID path
    /// (`operator_release_refused_when_reserver_liveness_unknown`,
    /// fix round 17, below). The real Windows query failures
    /// (OpenProcess access denial, a successful open followed by a
    /// failed GetProcessTimes/GetExitCodeProcess) cannot be
    /// triggered on demand, so the override stands in, exactly as
    /// fix round 17's own tests already do for the bare-PID path.
    #[test]
    fn operator_release_refused_when_reserver_identity_liveness_unknown() {
        let (jobs, store) = test_jobs();
        let dir = test_store_dir(&store);
        let key: JobKey = (
            "proj-pid-reuse-unknown".to_string(),
            "step-pid-reuse-unknown".to_string(),
        );
        let attempt_id = unique_attempt("att-pid-reuse-unknown");
        let token = "req-pid-reuse-unknown";
        let identity = AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_id, token);
        let fake_pid = 424247u32;
        let fake_start = 999u64;
        let mut record = AttemptRecord::prelaunch(&identity);
        record.reason = format!("prelaunch reservation (pid {fake_pid}, start {fake_start})");
        let record = record.with_generation(0);
        append_attempt_record(&dir, &record).expect("the prelaunch record must append");
        test_process_liveness_override_set(fake_pid, ProcessLiveness::Unknown);
        let auth = OperatorRecoveryAuthorization {
            operator_confirmed: true,
            reason: "test recovery".to_string(),
        };
        let err = release_blocked_synthesis_step(&jobs, &store, &key, &attempt_id, token, &auth)
            .expect_err(
                "an operator release over an Unknown identity-checked reserver must be refused",
            );
        assert!(
            err.contains("cannot be shown dead"),
            "the refusal must name the unprovable liveness, got: {err}"
        );
        test_process_liveness_override_clear(fake_pid);
    }

    /// Fix round 15, P1 #1 + P1 #2: a proved cancellation commits
    /// its terminal "cancelled" record before the marker is
    /// removed, so the prelaunch record cannot re-block the key on
    /// restart over a tree that was proved dead.
    #[test]
    fn cancelled_terminal_record_is_written_before_the_marker_is_removed() {
        let (jobs, store) = test_jobs();
        let key: JobKey = ("proj-fr15-cancel".to_string(), "step-cancel".to_string());
        let attempt_id = unique_attempt("att-fr15-cancel");
        let token = "req-fr15-cancel";
        try_reserve(&jobs, &store, &key, &attempt_id, PRESENTER, token)
            .expect("reservation must succeed");
        let owned = spawn_sleeper(30);
        let outcome = install_launched(&jobs, &store, &key, &attempt_id, PRESENTER, token, owned);
        assert!(
            matches!(outcome, InstallOutcome::Proceed),
            "the install must proceed"
        );
        assert!(
            cancel_synthesis_step(&jobs, &store, &key, &attempt_id).unwrap(),
            "the proved cancel must report that it acted"
        );
        assert!(
            !jobs.lock().unwrap().contains_key(&key),
            "the proved cancel must free the key"
        );
        let identity = AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_id, token);
        let record = latest_test_record(&store, &identity)
            .expect("the proved cancel must commit a terminal record");
        assert_eq!(
            record.disposition, "cancelled",
            "the durable record must be cancelled, got: {}",
            record.disposition
        );
        // A restart must not re-block the key.
        let dir = test_store_dir(&store);
        let jobs2 = Arc::new(Mutex::new(HashMap::<JobKey, Slot>::new()));
        let store2 = Arc::new(Mutex::new(SynthesisDurableStore::for_dir(dir)));
        assert!(
            try_reserve(
                &jobs2,
                &store2,
                &key,
                &unique_attempt("att-fr15-cancel-next"),
                PRESENTER,
                "req-fr15-cancel-next",
            )
            .is_ok(),
            "a new attempt must be able to reserve the freed key after restart"
        );
    }

    /// Fix round 15, P1 #1: a confirmed late publication supersedes
    /// the canceller's "cancelled" terminal record — but only when
    /// the superseding "succeeded" record itself commits, marked
    /// as a late commit.
    #[test]
    fn late_publish_supersedes_the_canceller_record() {
        let project_id = "test-fr15-late";
        let step_id = "step-late";
        let attempt_id = unique_attempt("att-fr15-late");
        let out_wav = write_valid_late_publication(project_id, step_id, &attempt_id);
        let (jobs, store) = test_jobs();
        let key: JobKey = (project_id.to_string(), step_id.to_string());
        let token = "req-fr15-late";
        try_reserve(&jobs, &store, &key, &attempt_id, PRESENTER, token)
            .expect("reservation must succeed");
        let owned = spawn_sleeper(30);
        let outcome = install_launched(&jobs, &store, &key, &attempt_id, PRESENTER, token, owned);
        assert!(
            matches!(outcome, InstallOutcome::Proceed),
            "the install must proceed"
        );
        assert!(
            cancel_synthesis_step(&jobs, &store, &key, &attempt_id).unwrap(),
            "the proved cancel must report that it acted"
        );
        let identity = AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_id, token);
        let record = latest_test_record(&store, &identity)
            .expect("the cancel must commit a terminal record");
        assert_eq!(
            record.disposition, "cancelled",
            "the durable record must be cancelled, got: {}",
            record.disposition
        );
        // The worker's finish runs after the cancel: the confirmed
        // late publication supersedes the canceller's record.
        let result = finish_synthesis(
            &jobs,
            &store,
            &key,
            &attempt_id,
            PRESENTER,
            token,
            &out_wav,
            None,
            false,
            None,
        );
        assert_eq!(
            result.status, "ok",
            "a confirmed late publication must reconcile to ok, got: {}",
            result.status
        );
        let record = latest_test_record(&store, &identity)
            .expect("the superseding success must be recorded durably");
        assert_eq!(
            record.disposition, "succeeded",
            "the durable record must be succeeded, got: {}",
            record.disposition
        );
        assert!(
            record.late_commit,
            "the superseding record must be marked a late commit"
        );
        assert!(
            !jobs.lock().unwrap().contains_key(&key),
            "the key must be free after the late-publish reconciliation"
        );
        remove_registry_entry(&attempt_id);
    }

    // --- fix round 17, P1.2: real-process evidence --------------
    // Every test below spawns a REAL separate helper process (see
    // the harness above `explicit_cancel_...`) — independent
    // address space, its own PID, the production OS file lock —
    // never two instances in this process.

    /// Fix round 18, P1.2: two real helper processes racing the
    /// same key through the rendezvous seam — the parent holds
    /// both at the seam inside the guarded reservation
    /// transaction and releases them together, so exactly one
    /// reservation wins BECAUSE the production OS lock serializes
    /// the two transactions, not because one helper happened to
    /// finish first. Fix round 19: the parent releases only after
    /// one helper is at the seam (holding the guard) AND the
    /// other has observed lock contention — its nonblocking probe
    /// returned the OS lock-busy / `WouldBlock` result while the
    /// seam holder held the guard, recorded as the `contended`
    /// marker. That observed busy result is what proves the
    /// second process was contending for the lock at release time
    /// (fix round 18 accepted the `acquiring` marker instead,
    /// which is written before the lock call and could not prove
    /// it). The second helper's re-load after the winner's
    /// append must see the winner's record. The loser's refusal
    /// names the winner, the two helpers are distinct processes,
    /// and exactly one prelaunch record lands. (Fix round 17's
    /// version of this test spawned two `reserve_and_exit`
    /// helpers with no barrier, so it could pass sequentially
    /// even with the lock absent.)
    #[test]
    fn real_process_simultaneous_reservation_has_exactly_one_winner() {
        let (jobs, store) = test_jobs();
        let dir = test_store_dir(&store);
        drop(jobs);
        drop(store);
        let key: JobKey = ("proj-fr18-race".to_string(), "step-fr18-race".to_string());
        let attempt_a = unique_attempt("att-fr18-race-a");
        let attempt_b = unique_attempt("att-fr18-race-b");
        ensure_project_dir("proj-fr18-race");
        let mut helper_a = spawn_helper(
            "reserve_with_rendezvous",
            "none",
            &dir,
            &key,
            &attempt_a,
            "req-fr18-race-a",
            "fr18-race-a",
        );
        let mut helper_b = spawn_helper(
            "reserve_with_rendezvous",
            "none",
            &dir,
            &key,
            &attempt_b,
            "req-fr18-race-b",
            "fr18-race-b",
        );
        // 872 reservation-test root cause fix: let both helpers
        // clear their unconditional pre-seam restore before either
        // is allowed toward the seam — see `wait_for_both_restored`.
        wait_for_both_restored(&mut helper_a, &mut helper_b, Duration::from_secs(30));
        // Hold one helper at the seam and wait for the other to
        // observe lock contention, then release them together —
        // the race resolves by the OS lock, never by scheduler
        // luck (fix round 19: `wait_for_rendezvous` requires the
        // observed-busy `contended` marker, not the pre-lock
        // `acquiring` marker).
        wait_for_rendezvous(&mut helper_a, &mut helper_b, Duration::from_secs(30));
        helper_a.go();
        helper_b.go();
        helper_a.wait_exit(Duration::from_secs(30));
        helper_b.wait_exit(Duration::from_secs(30));
        let res_a = helper_a.result();
        let res_b = helper_b.result();
        let a_won = res_a.contains("reserve=ok");
        let b_won = res_b.contains("reserve=ok");
        assert!(
            a_won ^ b_won,
            "exactly one reservation must win, got A={res_a:?} B={res_b:?}"
        );
        assert_ne!(
            helper_a.pid(),
            helper_b.pid(),
            "the two helpers must be distinct processes"
        );
        let (winner_attempt, loser_result) = if a_won {
            (&attempt_a, &res_b)
        } else {
            (&attempt_b, &res_a)
        };
        assert!(
            loser_result.contains(winner_attempt.as_str()),
            "the loser refusal must name the winner, got: {loser_result}"
        );
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            warnings.is_empty(),
            "the test store must load cleanly: {warnings:?}"
        );
        let reserved: Vec<&AttemptRecord> = records
            .iter()
            .filter(|r| r.disposition == "reserved")
            .collect();
        assert_eq!(
            reserved.len(),
            1,
            "exactly one prelaunch record must land, got: {:?}",
            reserved
                .iter()
                .map(|r| (&r.attempt_id, &r.disposition))
                .collect::<Vec<_>>()
        );
        assert_eq!(
            reserved[0].attempt_id, *winner_attempt,
            "the prelaunch record must belong to the winner"
        );
    }

    /// Fix round 18, P1.2 (negative control): the same two-helper
    /// race with the OS interprocess lock bypassed in both
    /// helpers — only process-local serialization remains. Both
    /// helpers reach the seam (each loaded an empty store and
    /// admitted) and both append after the joint release, so TWO
    /// prelaunch records land and both helpers report success.
    /// This proves the deterministic race test is sensitive to
    /// the OS lock: if the lock were irrelevant, this control
    /// would show exactly one winner. It must keep showing two
    /// winners as long as the bypass is armed — if it ever shows
    /// one winner, the control is broken and the positive test's
    /// evidence is suspect.
    #[test]
    fn real_process_reservation_race_without_os_lock_has_two_winners() {
        let (jobs, store) = test_jobs();
        let dir = test_store_dir(&store);
        drop(jobs);
        drop(store);
        let key: JobKey = (
            "proj-fr18-race-nolock".to_string(),
            "step-fr18-race-nolock".to_string(),
        );
        let attempt_a = unique_attempt("att-fr18-race-nolock-a");
        let attempt_b = unique_attempt("att-fr18-race-nolock-b");
        let mut helper_a = spawn_helper(
            "reserve_with_rendezvous",
            "bypass_lock",
            &dir,
            &key,
            &attempt_a,
            "req-fr18-race-nolock-a",
            "fr18-race-nolock-a",
        );
        let mut helper_b = spawn_helper(
            "reserve_with_rendezvous",
            "bypass_lock",
            &dir,
            &key,
            &attempt_b,
            "req-fr18-race-nolock-b",
            "fr18-race-nolock-b",
        );
        // 872 reservation-test root cause fix: same restore barrier
        // as the positive test, for structural consistency — the
        // bypassed lock means this control was never actually
        // exposed to the deadlock, but the barrier is harmless when
        // restore has nothing to contend with.
        wait_for_both_restored(&mut helper_a, &mut helper_b, Duration::from_secs(30));
        // Both helpers must reach the seam before either appends
        // — the parent releases only after BOTH are at the seam,
        // so both provably loaded an empty store and admitted.
        wait_for_both_at_seam(&mut helper_a, &mut helper_b, Duration::from_secs(30));
        helper_a.go();
        helper_b.go();
        helper_a.wait_exit(Duration::from_secs(30));
        helper_b.wait_exit(Duration::from_secs(30));
        let res_a = helper_a.result();
        let res_b = helper_b.result();
        assert!(
            res_a.contains("reserve=ok"),
            "without the OS lock helper A must win its own race, got: {res_a:?}"
        );
        assert!(
            res_b.contains("reserve=ok"),
            "without the OS lock helper B must win its own race, got: {res_b:?}"
        );
        assert_ne!(
            helper_a.pid(),
            helper_b.pid(),
            "the two helpers must be distinct processes"
        );
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            warnings.is_empty(),
            "the test store must load cleanly: {warnings:?}"
        );
        let reserved: Vec<&AttemptRecord> = records
            .iter()
            .filter(|r| r.disposition == "reserved")
            .collect();
        assert_eq!(
            reserved.len(),
            2,
            "without the OS lock both prelaunch records must land, got: {:?}",
            reserved
                .iter()
                .map(|r| (&r.attempt_id, &r.disposition))
                .collect::<Vec<_>>()
        );
        let attempts: Vec<&str> = reserved.iter().map(|r| r.attempt_id.as_str()).collect();
        assert!(
            attempts.contains(&attempt_a.as_str()) && attempts.contains(&attempt_b.as_str()),
            "both attempts must have a prelaunch record, got: {attempts:?}"
        );
    }

    /// Fix round 17, P1.2: a second process cannot operator-release
    /// (or reserve) while a real helper process holds a durable
    /// proof claim — the claim names the live helper PID. Once the
    /// helper exits, the claim is stale and the release commits.
    #[test]
    fn real_process_operator_release_refused_while_helper_holds_proof_claim() {
        let (jobs, store) = test_jobs();
        let dir = test_store_dir(&store);
        drop(jobs);
        drop(store);
        let key: JobKey = (
            "proj-fr17-claim-hold".to_string(),
            "step-fr17-claim-hold".to_string(),
        );
        let attempt_id = unique_attempt("att-fr17-claim-hold");
        let token = "req-fr17-claim-hold";
        let mut helper = spawn_helper(
            "claim_and_hold",
            "none",
            &dir,
            &key,
            &attempt_id,
            token,
            "fr17-claim-hold",
        );
        helper.wait_ready(Duration::from_secs(30));
        let result = helper.result();
        assert!(
            result.contains("reserve=ok"),
            "the helper reservation must succeed, got: {result}"
        );
        assert!(
            result.contains("transition=Converted"),
            "the helper must claim the proof owner durably, got: {result}"
        );
        let helper_pid = helper.pid();
        let identity = AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_id, token);
        let (jobs_probe, store_probe) = test_jobs_on_dir(&dir);
        let record = latest_test_record(&store_probe, &identity)
            .expect("the claim must be recorded durably");
        assert_eq!(
            record.disposition, "proof_claimed",
            "the durable record must be proof_claimed, got: {}",
            record.disposition
        );
        assert!(
            record.reason.contains(&format!("(pid {helper_pid}, start ")),
            "the claim must name the live helper, got: {}",
            record.reason
        );
        drop(jobs_probe);
        drop(store_probe);
        let (jobs_b, store_b) = test_jobs_on_dir(&dir);
        let auth = OperatorRecoveryAuthorization {
            operator_confirmed: true,
            reason: "test recovery".to_string(),
        };
        let err =
            release_blocked_synthesis_step(&jobs_b, &store_b, &key, &attempt_id, token, &auth)
                .expect_err("an operator release over a live claim must be refused");
        assert!(
            err.contains("live proof owner"),
            "the refusal must name the live proof owner, got: {err}"
        );
        let reserve_err = try_reserve(
            &jobs_b,
            &store_b,
            &key,
            &unique_attempt("att-fr17-claim-hold-rival"),
            PRESENTER,
            "req-fr17-claim-hold-rival",
        )
        .expect_err("a rival reservation over a live claim must be refused");
        assert!(
            reserve_err.contains("blocked for retry"),
            "expected a blocked-retry error, got: {reserve_err}"
        );
        // Let the helper exit: the claim is stale, so the release
        // commits and the key frees.
        helper.go();
        helper.wait_exit(Duration::from_secs(30));
        assert!(
            release_blocked_synthesis_step(&jobs_b, &store_b, &key, &attempt_id, token, &auth)
                .expect("the release over a stale claim must not error"),
            "the release must commit once the claimant is dead"
        );
        let record =
            latest_test_record(&store_b, &identity).expect("the release must be recorded durably");
        assert_eq!(
            record.disposition, "operator_released",
            "the durable record must say operator_released, got: {}",
            record.disposition
        );
    }

    /// Fix round 17, P1.2: a reconciler in a real helper process,
    /// paused at the gate after its durable proof claim committed
    /// — a second process cannot release while the claim stands.
    /// Once the reconciler runs to completion it proves the tree
    /// dead and releases the key itself.
    #[test]
    fn real_process_reconciler_claim_refuses_operator_release() {
        let (jobs, store) = test_jobs();
        let dir = test_store_dir(&store);
        drop(jobs);
        drop(store);
        let key: JobKey = (
            "proj-fr17-reconcile".to_string(),
            "step-fr17-reconcile".to_string(),
        );
        let attempt_id = unique_attempt("att-fr17-reconcile");
        let token = "req-fr17-reconcile";
        let mut helper = spawn_helper(
            "reconcile_and_hold",
            "none",
            &dir,
            &key,
            &attempt_id,
            token,
            "fr17-reconcile",
        );
        helper.wait_ready(Duration::from_secs(30));
        let result = helper.result();
        assert!(
            result.contains("reserve=ok"),
            "the helper reservation must succeed, got: {result}"
        );
        assert!(
            result.contains("reconcile=started"),
            "the helper reconciler must reach the gate, got: {result}"
        );
        let (jobs_b, store_b) = test_jobs_on_dir(&dir);
        let auth = OperatorRecoveryAuthorization {
            operator_confirmed: true,
            reason: "test recovery".to_string(),
        };
        let err =
            release_blocked_synthesis_step(&jobs_b, &store_b, &key, &attempt_id, token, &auth)
                .expect_err("an operator release over a live reconciler claim must be refused");
        assert!(
            err.contains("live proof owner"),
            "the refusal must name the live proof owner, got: {err}"
        );
        helper.go();
        helper.wait_exit(Duration::from_secs(90));
        assert!(
            helper.result().contains("reconciled=true"),
            "the helper reconciler must prove the tree dead, got: {}",
            helper.result()
        );
        let identity = AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_id, token);
        let record = latest_test_record(&store_b, &identity)
            .expect("the reconciliation must be recorded durably");
        assert_eq!(
            record.disposition, "released_proved",
            "the durable record must say released_proved, got: {}",
            record.disposition
        );
        assert!(
            !release_blocked_synthesis_step(&jobs_b, &store_b, &key, &attempt_id, token, &auth)
                .expect("a retry after the release must not error"),
            "a retry after the release must find nothing to release"
        );
    }

    /// Fix round 17, P1.2: a helper that claims the proof owner
    /// and exits at once — a crash while holding the claim — leaves
    /// a stale claim a second process may release. Only the
    /// intended claim goes stale: the exit, not a live holder.
    #[test]
    fn real_process_claim_is_stale_after_helper_exit() {
        let (jobs, store) = test_jobs();
        let dir = test_store_dir(&store);
        drop(jobs);
        drop(store);
        let key: JobKey = (
            "proj-fr17-claim-exit".to_string(),
            "step-fr17-claim-exit".to_string(),
        );
        let attempt_id = unique_attempt("att-fr17-claim-exit");
        let token = "req-fr17-claim-exit";
        let mut helper = spawn_helper(
            "claim_and_exit",
            "none",
            &dir,
            &key,
            &attempt_id,
            token,
            "fr17-claim-exit",
        );
        helper.wait_exit(Duration::from_secs(30));
        let result = helper.result();
        assert!(
            result.contains("reserve=ok"),
            "the helper reservation must succeed, got: {result}"
        );
        assert!(
            result.contains("transition=Converted"),
            "the helper must claim the proof owner durably, got: {result}"
        );
        let helper_pid = helper.pid();
        drop(helper);
        let identity = AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_id, token);
        let (jobs_b, store_b) = test_jobs_on_dir(&dir);
        let record =
            latest_test_record(&store_b, &identity).expect("the claim must be recorded durably");
        assert_eq!(
            record.disposition, "proof_claimed",
            "the durable record must be proof_claimed, got: {}",
            record.disposition
        );
        assert!(
            record.reason.contains(&format!("(pid {helper_pid}, start ")),
            "the claim must name the exited helper, got: {}",
            record.reason
        );
        let auth = OperatorRecoveryAuthorization {
            operator_confirmed: true,
            reason: "test recovery".to_string(),
        };
        assert!(
            release_blocked_synthesis_step(&jobs_b, &store_b, &key, &attempt_id, token, &auth)
                .expect("the release over a stale claim must not error"),
            "the release must commit once the claimant is dead"
        );
        assert!(
            try_reserve(
                &jobs_b,
                &store_b,
                &key,
                &unique_attempt("att-fr17-claim-exit-next"),
                PRESENTER,
                "req-fr17-claim-exit-next",
            )
            .is_ok(),
            "the key must free for a new attempt after the release"
        );
    }

    /// Fix round 17, P1.2: a terminal commit racing an operator
    /// release across REAL processes — exactly one ordered
    /// terminal decision lands. The helper finalizes paused at the
    /// proof gate; the parent's operator release is refused while
    /// the helper's process is alive, and the helper's terminal
    /// commit stands as the single decision.
    #[test]
    fn real_process_terminal_commit_vs_operator_release_has_one_decision() {
        let (jobs, store) = test_jobs();
        let dir = test_store_dir(&store);
        drop(jobs);
        drop(store);
        let project_id = "proj-fr17-term-race";
        let step_id = "step-fr17-term-race";
        let key: JobKey = (project_id.to_string(), step_id.to_string());
        let attempt_id = unique_attempt("att-fr17-term-race");
        let token = "req-fr17-term-race";
        let mut helper = spawn_helper(
            "finalize_and_hold",
            "none",
            &dir,
            &key,
            &attempt_id,
            token,
            "fr17-term-race",
        );
        helper.wait_ready(Duration::from_secs(30));
        let result = helper.result();
        assert!(
            result.contains("reserve=ok"),
            "the helper reservation must succeed, got: {result}"
        );
        assert!(
            result.contains("install=Proceed"),
            "the helper install must proceed, got: {result}"
        );
        assert!(
            result.contains("finish=started"),
            "the helper finalizer must reach the proof gate, got: {result}"
        );
        let (jobs_b, store_b) = test_jobs_on_dir(&dir);
        let auth = OperatorRecoveryAuthorization {
            operator_confirmed: true,
            reason: "test recovery".to_string(),
        };
        let err =
            release_blocked_synthesis_step(&jobs_b, &store_b, &key, &attempt_id, token, &auth)
                .expect_err("the operator release over a live finalizer must be refused");
        assert!(
            err.contains("still owned by live process"),
            "the refusal must name the live reserver, got: {err}"
        );
        let reserve_err = try_reserve(
            &jobs_b,
            &store_b,
            &key,
            &unique_attempt("att-fr17-term-race-rival"),
            PRESENTER,
            "req-fr17-term-race-rival",
        )
        .expect_err("a rival reservation over a live finalizer must be refused");
        assert!(
            reserve_err.contains("blocked for retry"),
            "expected a blocked-retry error, got: {reserve_err}"
        );
        helper.go();
        helper.wait_exit(Duration::from_secs(90));
        let result = helper.result();
        assert!(
            result.contains("finish_status=ok"),
            "the finalizer must report its clean result, got: {result}"
        );
        assert!(
            result.contains("durable=succeeded"),
            "the finalizer must commit succeeded, got: {result}"
        );
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            warnings.is_empty(),
            "the test store must load cleanly: {warnings:?}"
        );
        assert!(
            !records
                .iter()
                .any(|r| r.attempt_id == attempt_id && r.disposition == "operator_released"),
            "no operator release may land over the finalizer's commit"
        );
        let (jobs_b2, store_b2) = test_jobs_on_dir(&dir);
        try_reserve(
            &jobs_b2,
            &store_b2,
            &key,
            &unique_attempt("att-fr17-term-race-next"),
            PRESENTER,
            "req-fr17-term-race-next",
        )
        .expect("the key must free for a new attempt after the terminal commit");
    }

    // --- fix round 17, P1.1: failed proof claim fails closed ----
    // One test per failure mode. In every mode the helper's
    // transition must report `ClaimFailed` with the marker still
    // `Finalizing`; a second process must be unable to
    // operator-release or reserve while the helper is alive; and
    // once the helper exits, the release is allowed — EXCEPT the
    // dirty mode, where the store itself stays unclean and the
    // release must still error on "not clean".

    /// One failed-claim mode, driven by a real helper process.
    fn failed_proof_claim_keeps_marker_and_refuses_release(mode: &str) {
        let (jobs, store) = test_jobs();
        let dir = test_store_dir(&store);
        drop(jobs);
        drop(store);
        let key: JobKey = (
            format!("proj-fr17-fault-{mode}"),
            format!("step-fr17-fault-{mode}"),
        );
        let attempt_id = unique_attempt(&format!("att-fr17-fault-{mode}"));
        let token = format!("req-fr17-fault-{mode}");
        let mut helper = spawn_helper(
            "transition_with_fault",
            mode,
            &dir,
            &key,
            &attempt_id,
            &token,
            &format!("fr17-fault-{mode}"),
        );
        helper.wait_ready(Duration::from_secs(30));
        let result = helper.result();
        assert!(
            result.contains("reserve=ok"),
            "the helper reservation must succeed for mode {mode}, got: {result}"
        );
        assert!(
            result.contains("transition=ClaimFailed"),
            "the transition must report ClaimFailed for mode {mode}, got: {result}"
        );
        assert!(
            result.contains("marker=Finalizing"),
            "the marker must stay Finalizing for mode {mode}, got: {result}"
        );
        let (jobs_b, store_b) = test_jobs_on_dir(&dir);
        let auth = OperatorRecoveryAuthorization {
            operator_confirmed: true,
            reason: "test recovery".to_string(),
        };
        let err =
            release_blocked_synthesis_step(&jobs_b, &store_b, &key, &attempt_id, &token, &auth)
                .expect_err("an operator release over a live owner must be refused");
        if mode == "dirty" {
            assert!(
                err.contains("is not clean"),
                "the dirty-mode refusal must name the unclean store, got: {err}"
            );
        } else {
            assert!(
                err.contains("still owned by live process"),
                "the refusal must name the live reserver for mode {mode}, got: {err}"
            );
        }
        let reserve_err = try_reserve(
            &jobs_b,
            &store_b,
            &key,
            &unique_attempt(&format!("att-fr17-fault-{mode}-rival")),
            PRESENTER,
            &format!("req-fr17-fault-{mode}-rival"),
        )
        .expect_err("a rival reservation over a live owner must be refused");
        if mode == "dirty" {
            assert!(
                reserve_err.contains("is not clean"),
                "the dirty-mode reservation refusal must name the unclean store, got: {reserve_err}"
            );
        } else {
            assert!(
                reserve_err.contains("blocked for retry"),
                "expected a blocked-retry error for mode {mode}, got: {reserve_err}"
            );
        }
        // Let the helper exit: the reserver is dead, so the
        // release is allowed — except the dirty mode, where the
        // store itself stays unclean and the release must still
        // error.
        helper.go();
        helper.wait_exit(Duration::from_secs(30));
        if mode == "dirty" {
            let err =
                release_blocked_synthesis_step(&jobs_b, &store_b, &key, &attempt_id, &token, &auth)
                    .expect_err(
                        "a dirty store must still refuse the release after the owner exits",
                    );
            assert!(
                err.contains("is not clean"),
                "the dirty-mode release after exit must name the unclean store, got: {err}"
            );
            let (records, warnings) = load_attempt_records(&dir);
            assert!(
                !warnings.is_empty(),
                "the dirty store must still warn after the owner exits"
            );
            assert!(
                records
                    .iter()
                    .any(|r| r.attempt_id == attempt_id && r.disposition == "reserved"),
                "the prelaunch record must still stand in the dirty store"
            );
        } else {
            assert!(
                release_blocked_synthesis_step(
                    &jobs_b, &store_b, &key, &attempt_id, &token, &auth,
                )
                .expect("the release after the owner exits must not error"),
                "the release must commit once the reserver is dead (mode {mode})"
            );
            let identity = AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_id, &token);
            let record = latest_test_record(&store_b, &identity)
                .expect("the release must be recorded durably");
            assert_eq!(
                record.disposition, "operator_released",
                "the durable record must say operator_released for mode {mode}, got: {}",
                record.disposition
            );
            assert!(
                try_reserve(
                    &jobs_b,
                    &store_b,
                    &key,
                    &unique_attempt(&format!("att-fr17-fault-{mode}-after")),
                    PRESENTER,
                    &format!("req-fr17-fault-{mode}-after"),
                )
                .is_ok(),
                "the key must free for a new attempt after the release (mode {mode})"
            );
        }
    }

    #[test]
    fn failed_proof_claim_lock_open_keeps_marker_and_refuses_release() {
        failed_proof_claim_keeps_marker_and_refuses_release("lock_open");
    }

    #[test]
    fn failed_proof_claim_lock_keeps_marker_and_refuses_release() {
        failed_proof_claim_keeps_marker_and_refuses_release("lock");
    }

    #[test]
    fn failed_proof_claim_dirty_load_keeps_marker_and_refuses_release() {
        failed_proof_claim_keeps_marker_and_refuses_release("dirty");
    }

    #[test]
    fn failed_proof_claim_append_keeps_marker_and_refuses_release() {
        failed_proof_claim_keeps_marker_and_refuses_release("append");
    }

    #[test]
    fn failed_proof_claim_sync_keeps_marker_and_refuses_release() {
        failed_proof_claim_keeps_marker_and_refuses_release("sync");
    }

    // --- fix round 17, P1.3: release decisions on tri-state -----
    // liveness. The override freezes `Unknown` / `Dead` for a PID
    // no other test uses — the stand-in for the Windows query
    // failures (OpenProcess access denial, GetExitCodeProcess
    // failure) that cannot be triggered on demand. The fake PIDs
    // below name no real process, so no other test can observe the
    // overrides and no serialization lock is needed.

    /// An operator release is refused when the reserver's liveness
    /// cannot be established: `Unknown` fails closed, never open.
    #[test]
    fn operator_release_refused_when_reserver_liveness_unknown() {
        let (jobs, store) = test_jobs();
        let dir = test_store_dir(&store);
        let key: JobKey = (
            "proj-fr17-unknown".to_string(),
            "step-fr17-unknown".to_string(),
        );
        let attempt_id = unique_attempt("att-fr17-unknown");
        let token = "req-fr17-unknown";
        let identity = AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_id, token);
        let fake_pid = 424244u32;
        let mut record = AttemptRecord::prelaunch(&identity);
        record.reason = format!("prelaunch reservation (pid {fake_pid})");
        let record = record.with_generation(0);
        append_attempt_record(&dir, &record).expect("the prelaunch record must append");
        test_process_liveness_override_set(fake_pid, ProcessLiveness::Unknown);
        let auth = OperatorRecoveryAuthorization {
            operator_confirmed: true,
            reason: "test recovery".to_string(),
        };
        let err = release_blocked_synthesis_step(&jobs, &store, &key, &attempt_id, token, &auth)
            .expect_err("an operator release over an Unknown reserver must be refused");
        assert!(
            err.contains("cannot be shown dead"),
            "the refusal must name the unprovable liveness, got: {err}"
        );
        let reserve_err = try_reserve(
            &jobs,
            &store,
            &key,
            &unique_attempt("att-fr17-unknown-rival"),
            PRESENTER,
            "req-fr17-unknown-rival",
        )
        .expect_err("the key must stay blocked while liveness is Unknown");
        assert!(
            reserve_err.contains("blocked for retry"),
            "expected a blocked-retry error, got: {reserve_err}"
        );
        test_process_liveness_override_clear(fake_pid);
    }

    /// An operator release is allowed when the reserver is
    /// positively dead — the override freezes `Dead`, proving the
    /// decision path reads the tri-state result rather than
    /// treating any non-alive answer as releasable.
    #[test]
    fn operator_release_allowed_when_reserver_liveness_overridden_dead() {
        let (jobs, store) = test_jobs();
        let dir = test_store_dir(&store);
        let key: JobKey = ("proj-fr17-dead".to_string(), "step-fr17-dead".to_string());
        let attempt_id = unique_attempt("att-fr17-dead");
        let token = "req-fr17-dead";
        let identity = AttemptIdentity::new(key.0.clone(), key.1.clone(), &attempt_id, token);
        let fake_pid = 424245u32;
        let mut record = AttemptRecord::prelaunch(&identity);
        record.reason = format!("prelaunch reservation (pid {fake_pid})");
        let record = record.with_generation(0);
        append_attempt_record(&dir, &record).expect("the prelaunch record must append");
        test_process_liveness_override_set(fake_pid, ProcessLiveness::Dead);
        let auth = OperatorRecoveryAuthorization {
            operator_confirmed: true,
            reason: "test recovery".to_string(),
        };
        assert!(
            release_blocked_synthesis_step(&jobs, &store, &key, &attempt_id, token, &auth)
                .expect("the release over a positively dead reserver must not error"),
            "the release must commit once the reserver is positively dead"
        );
        let record =
            latest_test_record(&store, &identity).expect("the release must be recorded durably");
        assert_eq!(
            record.disposition, "operator_released",
            "the durable record must say operator_released, got: {}",
            record.disposition
        );
        test_process_liveness_override_clear(fake_pid);
    }
}
