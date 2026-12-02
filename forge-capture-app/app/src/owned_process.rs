//! Owned Windows process lifecycle — Job Object ownership for Capture.
//!
//! # Contract (scope: `results/chatgpt/capture-pptx-process-lifecycle-scope-2026-12-01.md`)
//!
//! Every synthesis attempt owns its complete Windows process tree from
//! creation through verified termination, including helpers that retain
//! inherited pipes. A cancel, timeout, poll failure, app shutdown or
//! crash must not release a live unowned tree or report a false
//! successful/cancelled publication.
//!
//! ## Job Object containment
//!
//! * One dedicated, noninheritable Job Object per attempt, created with
//!   `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. No breakaway / silent
//!   breakaway is ever requested.
//! * Ownership is established **before** any child user code can spawn
//!   descendants: the child is created suspended (`CREATE_SUSPENDED`),
//!   assigned to the job, and only then resumed. A normal spawn followed
//!   by assignment is an unacceptable race and is never done here.
//! * If job creation, pipe setup, assignment or resume fails (including
//!   an incompatible enclosing/nested job), the attempt never runs
//!   uncontained: the suspended child is terminated and reaped, handles
//!   are closed, and the launch returns an error.
//! * The job handle is never inherited by the child. Only the required
//!   standard-stream pipe ends are inheritable, and they are passed
//!   through an explicit `STARTUPINFOEX` handle list (never a plain
//!   `STARTUPINFOW` with `bInheritHandles=true`, which would hand
//!   the child every inheritable handle in the parent — including a
//!   concurrent launch's pipe ends). The parent copies are closed
//!   promptly. Pipe handles are RAII from the moment they exist, so
//!   no failure path can leak one.
//! * Termination is proved with OS-backed evidence, not a PID list or a
//!   bare `TerminateJobObject` return: the job handle is waited on until
//!   signaled (empty) **and** `JobObjectBasicAccountingInformation`
//!   reports zero active processes. PIDs are never reopened to kill
//!   after a restart (PID reuse). A suspended child that must be
//!   killed before it ever runs is terminated only by verified
//!   kill: `TerminateProcess` success **and** a signaled wait
//!   **and** an exit code other than `STILL_ACTIVE` — an unverified
//!   kill is reported as uncertainty, never as proof.
//!
//! ## State machine
//!
//! ```text
//! Reserved -> Launching -> Running -> Terminating -> Reconciled
//!    |           |           |             |
//!    +-----------+-----------+-------------+--> UncertainCleanup (blocking)
//! ```
//!
//! * `UncertainCleanup` is a **blocking** state: while an attempt is in
//!   it, the same `(project_id, step_id)` key cannot be retried and no
//!   publication from that attempt may be consumed, until the tree is
//!   reconciled (proved dead) or an operator records an explicit
//!   authorized successor. A conservative HOLD is always acceptable;
//!   a false success never is.
//! * Reservation and launch are split: `reserve` takes registry
//!   ownership of the key before any child exists, and `spawn`
//!   creates the child. A duplicate key is rejected at reservation
//!   and can never run a child first; a cancel recorded between
//!   reservation and resume prevents the child from ever running
//!   user code (pre-resume cancel). The dispatch deadline runs
//!   from reservation, not from finalize.
//! * Cancellation carries the exact `(project_id, step_id, attempt_id)`.
//!   A stale cancel (wrong attempt, already finished, or already
//!   decided by a finalize) is a no-op and never touches another
//!   attempt. A cancel for an already-`Succeeded` or `Failed`
//!   attempt is `Stale`, not `Confirmed` — only a `Cancelled`
//!   attempt confirms a cancel. Cancel is reported as
//!   accepted/requested vs confirmed-terminal — never a bare boolean
//!   kill-success masquerading as a completed cancellation.
//! * The map mutex is held only to decide a transition, transfer
//!   ownership, or signal. It is never held across kill/wait, reader
//!   joins, or model work.
//! * Completion and cancel/timeout linearize at terminal observation:
//!   the decision and the ownership transfer happen in the same lock
//!   acquisition that made the observation (see
//!   `completion_decided`), and the attempt is `Terminating` from
//!   that moment — never `Running` with no process.
//! * A direct child exit with live descendants is **not** complete:
//!   bounded drain/grace, then terminate the owned tree and confirm
//!   zero. Normal success also requires tree cleanup.
//!
//! ## Bounded I/O
//!
//! * One monotonic attempt deadline (default 180 s, the synthesis
//!   policy) plus documented sub-budgets for launch, termination,
//!   drain and reader join. The deadline runs from reservation.
//!   Tests use injectable shortened budgets; they never change the
//!   production timeout.
//! * Both streams are drained by dedicated reader threads with
//!   independent caps. Exactly one complete expected `RESULT::` frame
//!   is accepted; foreign, duplicate, truncated or malformed frames
//!   are rejected even when they cross the general log cap — the
//!   sentinel is retained in a separate bounded channel, never
//!   silently discarded with the logs. A read error, an oversized
//!   sentinel line, a truncated sentinel, or a sentinel overflow
//!   each leave the capture unproved (`Uncertain`), independent of
//!   the log cap — and an oversized line is never split into a
//!   false line start.
//! * Readers are joined with a bounded wait after tree exit, on
//!   every terminal path (direct exit, cancel, and timeout alike),
//!   sharing one deadline across both streams. A reader that cannot
//!   be stopped within the bound leaves the attempt `Uncertain`,
//!   never a clean success.
//!
//! ## Publication / consent
//!
//! This module never approves a raw file or a stale registry row. A
//! normal success requires a durable publication proof through the
//! [`PublicationReconciler`] trait — the typed contract owned by the
//! shared managed-output registry dependency. Until that dependency
//! lands, [`NoRegistryProof`] (which always answers `Uncertain`) is
//! the only implementation in this crate; a caller that cannot prove
//! publication through the registry must report `Uncertain`, never
//! success from file bytes alone. Normal success additionally
//! requires a valid frame and a zero exit code with an exact
//! expected output; anything else goes through reconciliation, and
//! a confirmed durable commit on a failure path is a separate
//! `Succeeded` with `late_commit` provenance — never a normal
//! success, never a bare `Failed` without reconciling. `Denied`
//! means the registry positively verified absence; anything
//! unresolved is `Uncertain`.
//!
//! ## Durable record and cleanup
//!
//! `set_terminal` writes the attempt record (via
//! [`append_attempt_record`]) and, for non-uncertain dispositions,
//! runs [`cleanup_attempt_dir`] — the cleanup helper and the record
//! are wired into the actual terminal path, not just exposed as
//! APIs. [`load_attempt_records`] reads the records back after a
//! restart, so an `Uncertain` disposition survives one. Cleanup
//! removes exactly the attempt-private staging files
//! (`<attempt_id>.{partial,tmp,stage}`), validates the canonical
//! project/step identity before any path join, rejects aliases and
//! reparse points, and verifies every deletion.
//!
//! ## Shutdown
//!
//! [`AttemptRegistry::request_shutdown_all`] closes the registry
//! first (no new reservation may escape), cancels every live
//! attempt, then waits each on the shared remaining budget. If the
//! owner process itself exits without finalizing, the Job Object's
//! `KILL_ON_JOB_CLOSE` kills the tree as a crash backstop — but that
//! is **not** proof of completion: [`OwnedProcess`]'s `Drop` never
//! claims cleanup, it only terminates the job and records the
//! uncertainty.
//!
//! ## Platform behavior
//!
//! On non-Windows platforms every launch fails explicitly with
//! [`OwnedProcessError::UnsupportedPlatform`]. There is no silent
//! unowned fallback anywhere in this module.
//!
//! ## Integration point (stacked head)
//!
//! This dependency PR is built on marketplace409 main and does **not**
//! contain `pptx_narration_synthesis.rs` (that file lives on PR #872).
//! The integration at the #872 stacked head replaces that module's
//! `SlotState::Running(Child)` with [`OwnedAttempt`], wires its
//! `SynthesisJobs` map to [`AttemptRegistry`], and passes the shared
//! registry's real [`PublicationReconciler`] into
//! [`OwnedAttempt::finalize`]. The interfaces are frozen here:
//! [`AttemptIdentity`], [`LaunchSpec`], [`Deadlines`],
//! [`OwnedAttempt`], [`AttemptRegistry`], [`PublicationReconciler`].
//!
//! ## Other sidecar launchers (inventory, not migrated)
//!
//! This PR migrates nothing else. For the record, the other process
//! launchers in this app are: `ai_sidecar_client.rs` (AI sidecar,
//! own kill/wait), `capture_worker.rs` (`--capture-worker` self
//! re-exec, own kill/wait + wait thread), `narration_draft.rs`
//! (llama.cpp CLI), and one-shot `cmd`/`xdg-open` status commands in
//! `main.rs` / `sop_workspace.rs`. None of them is the narration
//! synthesis worker's tree, so none is a bypass of it.

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

// ---------------------------------------------------------------------------
// Identity, budgets, phases, dispositions
// ---------------------------------------------------------------------------

/// Identity of one synthesis attempt. Opaque: no narration text, no
/// secrets, no paths. The `request_token` is the exact token the UI
/// layer minted at dispatch; a result is only ever applied when it
/// carries this same token (see the synthesis layer).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AttemptIdentity {
    pub project_id: String,
    pub step_id: String,
    pub attempt_id: String,
    pub request_token: String,
}

impl AttemptIdentity {
    pub fn new(
        project_id: impl Into<String>,
        step_id: impl Into<String>,
        attempt_id: impl Into<String>,
        request_token: impl Into<String>,
    ) -> Self {
        Self {
            project_id: project_id.into(),
            step_id: step_id.into(),
            attempt_id: attempt_id.into(),
            request_token: request_token.into(),
        }
    }

    /// The jobs-map key: `(project_id, step_id)`. Two different
    /// projects sharing a step id never collide.
    pub fn key(&self) -> (String, String) {
        (self.project_id.clone(), self.step_id.clone())
    }
}

/// Budgets for one attempt. A single monotonic attempt deadline
/// (default 180 s, the synthesis policy) plus documented sub-budgets.
/// The total worst-case wall time for one attempt is bounded by
/// `attempt + terminate + drain + reader_join`; tests use injectable
/// shortened budgets via [`Deadlines::for_tests`] and never change the
/// production timeout.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Deadlines {
    /// Whole-attempt deadline: spawn through terminal observation.
    pub attempt: Duration,
    /// Suspended-create through assign-and-resume.
    pub launch: Duration,
    /// `TerminateJobObject` through proved tree-zero.
    pub terminate: Duration,
    /// Grace drain after the direct child exits with live descendants.
    pub drain: Duration,
    /// Bounded join of the stdout/stderr reader threads after tree exit.
    pub reader_join: Duration,
}

impl Default for Deadlines {
    fn default() -> Self {
        Self {
            attempt: Duration::from_secs(180),
            launch: Duration::from_secs(10),
            terminate: Duration::from_secs(30),
            drain: Duration::from_secs(10),
            reader_join: Duration::from_secs(5),
        }
    }
}

impl Deadlines {
    /// Shortened budgets for tests only. Production code must use
    /// `Deadlines::default()`.
    pub fn for_tests() -> Self {
        Self {
            attempt: Duration::from_secs(30),
            launch: Duration::from_secs(5),
            terminate: Duration::from_secs(10),
            drain: Duration::from_secs(2),
            reader_join: Duration::from_secs(2),
        }
    }

    /// The documented total upper bound for one attempt's wall time.
    pub fn total_upper_bound(&self) -> Duration {
        self.attempt + self.terminate + self.drain + self.reader_join
    }
}

/// Phase of one attempt. `UncertainCleanup` is a blocking state: while
/// an attempt is in it, the same key cannot be retried and no
/// publication from it may be consumed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AttemptPhase {
    Reserved,
    Launching,
    Running,
    Terminating,
    Reconciled,
    UncertainCleanup,
}

impl AttemptPhase {
    /// True once the attempt has reached a terminal phase (nothing
    /// further may happen to it except an explicit authorized
    /// successor record).
    pub fn is_terminal(self) -> bool {
        matches!(self, AttemptPhase::Reconciled | AttemptPhase::UncertainCleanup)
    }

    /// True only for the blocking uncertain state.
    pub fn blocks_retry(self) -> bool {
        matches!(self, AttemptPhase::UncertainCleanup)
    }
}

/// OS-backed proof that a process tree is empty: the job handle was
/// waited on until signaled **and** the accounting query reported zero
/// active processes. A bare `TerminateJobObject` return is never
/// proof on its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TreeZeroProof {
    pub active_processes: u32,
    pub job_signaled: bool,
    pub waited_ms: u64,
}

/// Terminal disposition of one attempt. Only `Succeeded` is a success,
/// and it requires both tree-zero proof and a durable publication
/// proof through the registry contract.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AttemptDisposition {
    /// Normal completion: direct child exited, tree proved zero,
    /// exactly one expected RESULT frame, durable publication
    /// confirmed by the registry. `publication_proof` is the opaque
    /// registry proof reference (never a raw path or hash alone).
    /// `late_commit` is true only when the publication was confirmed
    /// through reconciliation on a path that did not prove it
    /// normally (cancel, timeout, nonzero exit, invalid frame):
    /// the output is a confirmed late commit, with the same
    /// registry proof — never a normal success.
    Succeeded {
        exit_code: i32,
        result_frame: String,
        publication_proof: String,
        late_commit: bool,
    },
    /// The attempt failed (spawn/launch/exit/frame/protocol) with the
    /// tree proved zero, or no tree ever existed. `reason` is bounded
    /// and sanitized — never raw narration text or a secret.
    Failed {
        reason: String,
    },
    /// Cancel was requested and the tree was proved zero before any
    /// publication. A late publication confirmed by the registry is
    /// reported as `Succeeded`, never as `Cancelled`.
    Cancelled {
        proof: TreeZeroProof,
    },
    /// Termination or publication could not be proved. The attempt is
    /// blocked for retry/publication until reconciled; evidence is
    /// preserved and `proof_reference` names where to find it.
    Uncertain {
        reason: String,
        proof_reference: String,
    },
}

impl AttemptDisposition {
    pub fn is_success(&self) -> bool {
        matches!(self, AttemptDisposition::Succeeded { .. })
    }

    /// True only when the success is a confirmed late commit (the
    /// publication was proved through reconciliation on a path that
    /// did not prove it normally). A normal success is false.
    pub fn is_late_commit(&self) -> bool {
        matches!(
            self,
            AttemptDisposition::Succeeded {
                late_commit: true,
                ..
            }
        )
    }

    pub fn is_uncertain(&self) -> bool {
        matches!(self, AttemptDisposition::Uncertain { .. })
    }
}

/// Errors from the owned-process layer. Every variant is a refusal or
/// an explicit uncertainty — never a silent fallback to an unowned
/// child.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OwnedProcessError {
    /// The platform cannot provide Job Object ownership. Launch is
    /// refused; there is no unowned fallback.
    UnsupportedPlatform(String),
    /// The launch spec itself is invalid (non-absolute program, empty
    /// args, bad identity). Nothing was spawned.
    InvalidSpec(String),
    /// A pipe could not be created or configured. Nothing was spawned.
    PipeFailed(String),
    /// The Job Object could not be created or configured. Nothing was
    /// spawned.
    JobFailed(String),
    /// The suspended child could not be assigned to the job (including
    /// an incompatible enclosing/nested job). The suspended child was
    /// terminated and reaped; it never ran uncontained.
    AssignmentFailed(String),
    /// The suspended child could not be resumed. The child was
    /// terminated and reaped; it never ran user code.
    ResumeFailed(String),
    /// The child could not be spawned at all.
    SpawnFailed(String),
    /// Cancel arrived before the suspended child was resumed, so the
    /// child never ran user code. The launch is refused, not failed.
    Cancelled(String),
    /// Termination could not be proved within the budget (tree not
    /// zero, query failed, wait timed out). The attempt is uncertain;
    /// ownership is retained, never released.
    TerminateFailed(String),
    /// A bounded wait expired.
    Timeout(String),
    /// An I/O or OS error surfaced from a reader, join, or wait.
    Io(String),
}

impl std::fmt::Display for OwnedProcessError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            OwnedProcessError::UnsupportedPlatform(m)
            | OwnedProcessError::InvalidSpec(m)
            | OwnedProcessError::PipeFailed(m)
            | OwnedProcessError::JobFailed(m)
            | OwnedProcessError::AssignmentFailed(m)
            | OwnedProcessError::ResumeFailed(m)
            | OwnedProcessError::SpawnFailed(m)
            | OwnedProcessError::Cancelled(m)
            | OwnedProcessError::TerminateFailed(m)
            | OwnedProcessError::Timeout(m)
            | OwnedProcessError::Io(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for OwnedProcessError {}

// ---------------------------------------------------------------------------
// Publication reconciliation contract (owned by the shared registry)
// ---------------------------------------------------------------------------

/// The output a RESULT frame claims, for reconciliation against the
/// durable registry. Values come from the frame; the registry — not
/// this module — decides whether they match a real committed entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExpectedOutput {
    pub output_path: PathBuf,
    pub sha256: String,
    pub presenter_id: String,
    /// Registry row kind, e.g. `"pptx_step"`.
    pub kind: String,
}

/// Outcome of reconciling a claimed output against the durable
/// managed-output registry. Only `Confirmed` authorizes treating the
/// output as a success.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReconcileOutcome {
    /// A durable, bound registry entry exactly matches the claim.
    /// `publication_proof` is the registry's opaque proof reference.
    Confirmed { publication_proof: String },
    /// The registry positively denies the claim (revoked, superseded,
    /// never recorded) — i.e. it has VERIFIED the absence of a
    /// committed entry. Anything the registry could not verify comes
    /// back `Uncertain`, never `Denied`: a `Denied` with unresolved
    /// state would let a cancel stand on unproved absence. This
    /// distinction is the contract: `Denied` = verified absence,
    /// `Uncertain` = could not resolve.
    Denied { reason: String },
    /// The registry could not be read, is malformed, or has no entry
    /// for the claim. The output must be treated as uncertain, never
    /// as a success — and never deleted on this evidence alone.
    Uncertain { reason: String },
    /// A file exists at the claimed path but no registry entry binds
    /// it (e.g. crash between rename and registry commit). The file
    /// is preserved exactly as found; the attempt is uncertain.
    Orphan { reason: String },
}

/// Typed contract the shared managed-output registry dependency owns.
/// This module consumes it; it never independently approves a raw file
/// or a stale registry row. Implementations must be read-only with
/// respect to the registry (reconciliation never writes).
pub trait PublicationReconciler: Send + Sync {
    fn reconcile(&self, attempt: &AttemptIdentity, expected: &ExpectedOutput) -> ReconcileOutcome;
}

/// The only reconciler in this crate until the shared registry
/// dependency lands: it always answers `Uncertain`, so a caller that
/// cannot prove publication through the registry reports uncertainty
/// instead of a false success.
#[derive(Debug, Default)]
pub struct NoRegistryProof;

impl PublicationReconciler for NoRegistryProof {
    fn reconcile(&self, _attempt: &AttemptIdentity, _expected: &ExpectedOutput) -> ReconcileOutcome {
        ReconcileOutcome::Uncertain {
            reason: "no shared managed-output registry proof available \
                     (registry dependency not yet integrated)"
                .to_string(),
        }
    }
}

// ---------------------------------------------------------------------------
// RESULT frame extraction (platform-independent, strict)
// ---------------------------------------------------------------------------

/// The `RESULT::<attempt_id>::<json>` sentinel prefix. Only a line
/// carrying exactly this prefix for the expected attempt is a result.
pub const RESULT_PREFIX: &str = "RESULT::";

/// Maximum bytes of one captured stream retained as general log.
/// Bytes past the cap are dropped, never read into memory. The
/// sentinel line is retained separately (see
/// [`MAX_RETAINED_SENTINEL_BYTES`]).
pub const MAX_CAPTURED_STREAM_BYTES: usize = 1024 * 1024;

/// Separate bounded buffer for `RESULT::` lines that would otherwise
/// fall past the general log cap. A noisy sidecar must never silently
/// discard the one line that matters.
pub const MAX_RETAINED_SENTINEL_BYTES: usize = 64 * 1024;
pub const MAX_RETAINED_SENTINEL_LINES: usize = 16;

/// Errors from strict RESULT frame extraction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameError {
    /// No complete `RESULT::<attempt>::` line was found.
    Missing(String),
    /// More than one line for the expected attempt.
    Duplicate(String),
    /// A `RESULT::` line for a different attempt id was found
    /// (mixed frames are rejected even when the expected one is
    /// also present).
    Foreign(String),
    /// A `RESULT::` line for the expected attempt is truncated
    /// (unterminated, or an empty payload).
    Truncated(String),
    /// The payload is not valid JSON, or is not a JSON object.
    Malformed(String),
}

impl std::fmt::Display for FrameError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            FrameError::Missing(m)
            | FrameError::Duplicate(m)
            | FrameError::Foreign(m)
            | FrameError::Truncated(m)
            | FrameError::Malformed(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for FrameError {}

/// Extract exactly one complete expected RESULT frame from captured
/// stdout bytes.
///
/// Rules (all strict, no tolerance):
/// * The stdout bytes are the concatenation of the general capped
///   capture and the separately retained sentinel buffer (see
///   `spawn_stdout_reader` in the synthesis worker); the two never
///   double-count a line.
/// * Exactly one line must start with `RESULT::<expected_attempt_id>::`
///   and be terminated by `\n` with a non-empty payload. A final line
///   without `\n` is truncated evidence (the child was killed
///   mid-write), never a result.
/// * Any `RESULT::` line for a different attempt id is a foreign
///   frame and fails the extraction, even if the expected line is
///   also present.
/// * The payload must parse as a JSON object.
///
/// The returned string is the raw JSON payload (not yet interpreted);
/// the caller validates status/presenter/digest/duration and
/// reconciles publication through the registry.
pub fn extract_result_frame(stdout: &[u8], expected_attempt_id: &str) -> Result<String, FrameError> {
    let expected_prefix = format!("{RESULT_PREFIX}{expected_attempt_id}::");
    let mut found: Option<String> = None;
    // A line is complete only when terminated by `\n`. Split keeps a
    // trailing unterminated remainder as the last element; that element
    // is never a complete frame.
    let text = String::from_utf8_lossy(stdout);
    let mut lines = text.split('\n').peekable();
    while let Some(line) = lines.next() {
        let is_last = lines.peek().is_none();
        let line = line.strip_suffix('\r').unwrap_or(line);
        if !line.starts_with(RESULT_PREFIX) {
            continue;
        }
        if is_last {
            // Unterminated final line: the child was killed mid-write
            // (or the output was truncated). Truncated evidence is
            // never a result, even if it carries the right prefix.
            if line.starts_with(&expected_prefix) {
                return Err(FrameError::Truncated(
                    "RESULT line for the expected attempt is unterminated".to_string(),
                ));
            }
            return Err(FrameError::Foreign(
                "unterminated RESULT line for another attempt".to_string(),
            ));
        }
        if let Some(payload) = line.strip_prefix(&expected_prefix) {
            if payload.is_empty() {
                return Err(FrameError::Truncated(
                    "RESULT line for the expected attempt has an empty payload".to_string(),
                ));
            }
            if found.is_some() {
                return Err(FrameError::Duplicate(format!(
                    "found more than one RESULT::{expected_attempt_id}:: line"
                )));
            }
            found = Some(payload.to_string());
        } else {
            return Err(FrameError::Foreign(format!(
                "RESULT line for a different attempt: {line:.64}"
            )));
        }
    }
    let payload = found.ok_or_else(|| {
        FrameError::Missing(format!(
            "no complete RESULT::{expected_attempt_id}:: line in captured stdout"
        ))
    })?;
    // The payload must be a JSON object. Parsing here (without
    // interpreting fields) keeps a non-JSON "result" from ever
    // reaching the caller as if it were one.
    let value: serde_json::Value = serde_json::from_str(&payload).map_err(|e| {
        FrameError::Malformed(format!("RESULT payload is not valid JSON: {e}"))
    })?;
    if !value.is_object() {
        return Err(FrameError::Malformed(
            "RESULT payload is not a JSON object".to_string(),
        ));
    }
    Ok(payload)
}

/// Quote one argument for a Win32 command line (no shell is ever
/// involved; this is the `CreateProcessW` quoting rule: quote when the
/// argument contains a space, tab or quote, and escape backslashes
/// preceding a quote). Pure and platform-independent so the quoting
/// itself is unit-testable on any host.
pub fn quote_windows_arg(arg: &OsStr) -> OsString {
    let s = arg.to_string_lossy();
    if !s.chars().any(|c| c == ' ' || c == '\t' || c == '"' || c.is_control()) {
        return arg.to_os_string();
    }
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for c in s.chars() {
        if c == '\\' {
            backslashes += 1;
        } else if c == '"' {
            out.push_str(&"\\".repeat(backslashes * 2 + 1));
            backslashes = 0;
            out.push('"');
        } else {
            if backslashes > 0 {
                out.push_str(&"\\".repeat(backslashes));
                backslashes = 0;
            }
            out.push(c);
        }
    }
    if backslashes > 0 {
        out.push_str(&"\\".repeat(backslashes * 2));
    }
    out.push('"');
    OsString::from(out)
}

// ---------------------------------------------------------------------------
// Attempt control trait + registry (platform-independent coordination)
// ---------------------------------------------------------------------------

/// What a cancel request returns. `Accepted` means the request was
/// recorded and termination is in progress; `Confirmed` means the
/// tree is already proved dead. Neither is a bare boolean
/// kill-success: only a terminal observation confirms cancellation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CancelRequest {
    /// The attempt exists and the cancel was recorded; termination is
    /// in progress (or already complete — see `Confirmed`).
    Accepted,
    /// The attempt was already terminal with the tree proved dead.
    Confirmed,
    /// No attempt matches this exact `(project, step, attempt)` —
    /// already finished, never started, or superseded. A no-op, never
    /// an error and never touching another attempt.
    Stale,
}

/// The control surface one live attempt exposes to the registry. The
/// Windows [`OwnedAttempt`] implements this for real; tests use a fake.
/// The registry never touches OS handles directly — it only decides
/// transitions and signals through this trait, and never holds its
/// mutex across a kill/wait/join.
pub trait AttemptControl: Send + Sync {
    fn identity(&self) -> &AttemptIdentity;
    fn phase(&self) -> AttemptPhase;
    /// Record a cancel request for this exact attempt. Idempotent.
    fn request_cancel(&self) -> CancelRequest;
    /// Block (bounded) until the attempt reaches a terminal phase,
    /// returning the disposition, or `None` on timeout. Does not
    /// itself cancel.
    fn wait_terminal(&self, budget: Duration) -> Option<AttemptDisposition>;
    /// Orderly shutdown: request cancel, then wait (bounded) for a
    /// terminal disposition. Returns the disposition, or `Uncertain`
    /// when the budget expires with the tree unproved.
    fn shutdown(&self, budget: Duration) -> AttemptDisposition;
}

/// Outcome of reserving a key in the registry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReserveError {
    /// Another attempt already owns this key (running or uncertain).
    /// The new attempt was rejected, never replacing the first.
    AlreadyRunning {
        project_id: String,
        step_id: String,
    },
    /// The key is blocked by an attempt in `UncertainCleanup`.
    BlockedUncertain {
        project_id: String,
        step_id: String,
        proof_reference: String,
    },
    /// The registry is closing down (app shutdown in progress).
    /// No new reservation may escape the shutdown.
    ShutdownInProgress,
}

/// Registry of live synthesis attempts, keyed by
/// `(project_id, step_id)`. At most one attempt per key may exist.
/// A second concurrent request for the same key is rejected outright,
/// never silently superseding the first and losing track of its child.
/// An attempt in `UncertainCleanup` blocks the key until reconciled.
///
/// The reserve-before-launch sequence is: [`OwnedAttempt::reserve`]
/// creates the attempt (no child), `reserve` takes registry
/// ownership of the key, then [`OwnedAttempt::spawn`] creates the
/// child. A duplicate key is rejected at reservation, so it can
/// never run a child first; a cancel recorded between reservation
/// and spawn prevents the child from ever running.
#[derive(Default)]
pub struct AttemptRegistry {
    inner: Mutex<RegistryInner>,
}

#[derive(Default)]
struct RegistryInner {
    map: HashMap<(String, String), Arc<dyn AttemptControl>>,
    /// True once [`AttemptRegistry::request_shutdown_all`] has
    /// started. No new reservation may escape the shutdown.
    closing: bool,
}

impl AttemptRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Reserve a key for a new attempt. Fails when the key is already
    /// owned (running or uncertain), and fails when the registry is
    /// closing down. The registry never replaces an existing
    /// attempt. Reserve BEFORE spawning (see the
    /// reserve-before-launch sequence on [`AttemptRegistry`]): the
    /// attempt passed here must not have spawned yet, so a rejected
    /// reservation can never have a child behind it.
    pub fn reserve(
        &self,
        control: Arc<dyn AttemptControl>,
    ) -> Result<(), ReserveError> {
        let key = control.identity().key();
        let mut guard = self.inner.lock().unwrap();
        if guard.closing {
            return Err(ReserveError::ShutdownInProgress);
        }
        if let Some(existing) = guard.map.get(&key) {
            if existing.phase().blocks_retry() {
                return Err(ReserveError::BlockedUncertain {
                    project_id: key.0.clone(),
                    step_id: key.1.clone(),
                    proof_reference: format!(
                        "attempt {} is in UncertainCleanup; reconcile before retry",
                        existing.identity().attempt_id
                    ),
                });
            }
            return Err(ReserveError::AlreadyRunning {
                project_id: key.0,
                step_id: key.1,
            });
        }
        guard.map.insert(key, control);
        Ok(())
    }

    /// Cancel the exact attempt named by `(project, step, attempt)`.
    /// A cancel for a different attempt id, a finished attempt, or a
    /// missing key is `Stale` — a no-op that never touches another
    /// attempt.
    pub fn cancel(
        &self,
        project_id: &str,
        step_id: &str,
        attempt_id: &str,
    ) -> CancelRequest {
        let key = (project_id.to_string(), step_id.to_string());
        let control = {
            let guard = self.inner.lock().unwrap();
            match guard.map.get(&key) {
                Some(c) if c.identity().attempt_id == attempt_id => c.clone(),
                _ => return CancelRequest::Stale,
            }
        };
        control.request_cancel()
    }

    /// Remove a slot, but only when the attempt it names is terminal
    /// and the attempt id still matches. Never removes a live or a
    /// newer attempt.
    pub fn remove_if_terminal(
        &self,
        project_id: &str,
        step_id: &str,
        attempt_id: &str,
    ) -> bool {
        let key = (project_id.to_string(), step_id.to_string());
        let mut guard = self.inner.lock().unwrap();
        match guard.map.get(&key) {
            Some(c) if c.identity().attempt_id == attempt_id && c.phase().is_terminal() => {
                guard.map.remove(&key);
                true
            }
            _ => false,
        }
    }

    /// True while the key is blocked by an attempt in
    /// `UncertainCleanup`.
    pub fn is_blocked(&self, project_id: &str, step_id: &str) -> bool {
        let key = (project_id.to_string(), step_id.to_string());
        let guard = self.inner.lock().unwrap();
        guard
            .map
            .get(&key)
            .map(|c| c.phase().blocks_retry())
            .unwrap_or(false)
    }

    /// Number of attempts currently registered (live or uncertain).
    pub fn len(&self) -> usize {
        self.inner.lock().unwrap().map.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// App shutdown: orderly-cancel every live attempt within a
    /// bounded total budget, then report each disposition. The
    /// registry closes FIRST (no new reservation may escape the
    /// shutdown), then every attempt is signalled cancel, and only
    /// then is each waited on — against the shared remaining
    /// budget, not sequential per-attempt slices. Any attempt still
    /// unproved when the budget expires is reported `Uncertain` and
    /// stays registered (blocked for retry) — it is never silently
    /// dropped. The Job Object kill-on-close backstop still applies
    /// if the owner process exits afterwards, but that is not proof
    /// of completion and is never reported as such.
    pub fn request_shutdown_all(&self, total_budget: Duration) -> Vec<(AttemptIdentity, AttemptDisposition)> {
        let controls: Vec<Arc<dyn AttemptControl>> = {
            let mut guard = self.inner.lock().unwrap();
            // Close the gate before snapshotting: a reservation
            // racing the shutdown must fail, never escape it.
            guard.closing = true;
            guard.map.values().cloned().collect()
        };
        if controls.is_empty() {
            return Vec::new();
        }
        // Signal ALL first: every attempt starts terminating
        // before any of them is waited on.
        for control in &controls {
            control.request_cancel();
        }
        let deadline = Instant::now() + total_budget;
        let mut out = Vec::with_capacity(controls.len());
        for control in controls {
            let identity = control.identity().clone();
            let remaining = deadline.saturating_duration_since(Instant::now());
            // `shutdown` (not a bare wait): a reserved-never-spawned
            // attempt cancels immediately inside `shutdown` instead
            // of waiting out the budget with nothing to wait for.
            // The cancel was already recorded above, so this only
            // waits — the all-cancel-first ordering is preserved.
            let disposition = control.shutdown(remaining);
            out.push((identity, disposition));
        }
        out
    }
}

// ---------------------------------------------------------------------------
// Attempt-private cleanup (platform-independent)
// ---------------------------------------------------------------------------

/// Compare two canonical paths component-wise. On Windows the
/// comparison is case-insensitive (the filesystem preserves case,
/// so the on-disk spelling may differ from the caller's); elsewhere
/// it is exact.
fn same_canonical_path(a: &Path, b: &Path) -> bool {
    let mut ac = a.components();
    let mut bc = b.components();
    loop {
        match (ac.next(), bc.next()) {
            (None, None) => return true,
            (Some(x), Some(y)) => {
                let xs = x.as_os_str().to_string_lossy();
                let ys = y.as_os_str().to_string_lossy();
                #[cfg(windows)]
                let eq = xs.eq_ignore_ascii_case(&ys);
                #[cfg(not(windows))]
                let eq = xs == ys;
                if !eq {
                    return false;
                }
            }
            _ => return false,
        }
    }
}

/// Outcome of cleaning one attempt's private staging area.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CleanupOutcome {
    /// Attempt-private files actually removed.
    pub removed: Vec<PathBuf>,
    /// Files left in place because they are not attempt-private
    /// (a successful take, another attempt's file, or anything else).
    pub preserved: Vec<PathBuf>,
    /// Paths that could not be removed (explicit, recoverable).
    pub failed: Vec<(PathBuf, String)>,
}

/// Delete only attempt-private staging files for one attempt:
/// `<cache_root>/<project_id>/<step_id>/<attempt_id>.{partial,tmp,stage}`.
/// Never deletes a successful take (`<attempt_id>.wav`), another
/// attempt's files, or anything outside the canonical cache root.
/// Cleanup failure is an explicit recoverable state (`failed`
/// entries), never a silent success. Call only after the process
/// tree is confirmed dead and the registry has dispositioned the
/// attempt.
///
/// Identity is validated **before** any path join, and the resolved
/// step directory must be **exactly**
/// `<canonical_root>/<project_id>/<step_id>` (component-wise): a
/// junction or symlink anywhere in the path that redirects to another
/// project is refused, not followed. Entries that are reparse points
/// or symlinks are never removed; read errors while listing are
/// explicit failures, never silently skipped; every deletion is
/// verified by re-checking existence afterwards.
pub fn cleanup_attempt_dir(
    cache_root: &Path,
    project_id: &str,
    step_id: &str,
    attempt_id: &str,
) -> Result<CleanupOutcome, String> {
    // Validate the ids BEFORE any path join, so a bad id can never
    // escape the step dir (defense in depth — the synthesis layer
    // validates them first, but this helper must not trust that).
    for (kind, v) in [
        ("project_id", project_id),
        ("step_id", step_id),
        ("attempt_id", attempt_id),
    ] {
        if v.is_empty()
            || v.contains('/')
            || v.contains('\\')
            || v == "."
            || v == ".."
        {
            return Err(format!("{kind} {v:?} is not a single path component"));
        }
    }
    let canonical_root = std::fs::canonicalize(cache_root)
        .map_err(|e| format!("cannot resolve cache root: {e}"))?;
    // Exact canonical identity: the resolved step dir must be
    // precisely root/project/step. A junction that redirects the
    // step (or project) dir to another project resolves elsewhere
    // and is refused here — a `starts_with(root)` check alone
    // would still allow an in-root alias to another project.
    // Components are compared case-insensitively on Windows (the
    // filesystem is case-preserving there, so the on-disk case
    // may differ from the caller's).
    let expected_step = canonical_root.join(project_id).join(step_id);
    let canonical_step = std::fs::canonicalize(&expected_step)
        .map_err(|e| format!("cannot resolve step dir: {e}"))?;
    if !same_canonical_path(&canonical_step, &expected_step) {
        return Err(format!(
            "step dir {canonical_step:?} is not the canonical identity {expected_step:?} (alias/reparse point?)"
        ));
    }
    let mut outcome = CleanupOutcome {
        removed: Vec::new(),
        preserved: Vec::new(),
        failed: Vec::new(),
    };
    let entries = match std::fs::read_dir(&canonical_step) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(outcome),
        Err(e) => return Err(format!("cannot list step dir: {e}")),
    };
    // Only the exact attempt's staging files are private to this
    // attempt: exactly `<attempt_id>.partial`, `<attempt_id>.tmp`
    // or `<attempt_id>.stage`. Lookalikes (`<attempt_id>.partial2`,
    // `<attempt_id>.tmp.bak`) are NOT attempt-private and are
    // preserved; the final `<attempt_id>.wav` is a successful take
    // and is always preserved; anything else is another attempt's
    // file.
    let staging_names: Vec<String> = ["partial", "tmp", "stage"]
        .iter()
        .map(|ext| format!("{attempt_id}.{ext}"))
        .collect();
    for entry in entries {
        let entry = match entry {
            Ok(e) => e,
            // A listing error is explicit, never silently skipped:
            // the directory could not be fully inventoried, so the
            // cleanup cannot claim completeness.
            Err(e) => {
                outcome.failed.push((
                    canonical_step.clone(),
                    format!("cannot list step dir entry: {e}"),
                ));
                continue;
            }
        };
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if !staging_names.iter().any(|n| n == &name) {
            outcome.preserved.push(path);
            continue;
        }
        // A reparse point or symlink entry is never removed, even
        // when its name matches the exact inventory: it may point
        // outside the step dir. Refuse explicitly.
        match entry.file_type() {
            Ok(ft) if ft.is_symlink() => {
                outcome.failed.push((
                    path,
                    "reparse point / symlink entry is never removed".to_string(),
                ));
                continue;
            }
            Ok(_) => {}
            Err(e) => {
                outcome.failed.push((path, format!("cannot stat entry: {e}")));
                continue;
            }
        }
        match std::fs::remove_file(&path) {
            Ok(()) => {
                // Verified deletion: the path must actually be
                // gone afterwards, not merely reported removed.
                if path.exists() || std::fs::symlink_metadata(&path).is_ok() {
                    outcome.failed.push((
                        path,
                        "file still exists after remove_file".to_string(),
                    ));
                } else {
                    outcome.removed.push(path);
                }
            }
            Err(e) => outcome.failed.push((path, e.to_string())),
        }
    }
    Ok(outcome)
}

// ---------------------------------------------------------------------------
// Durable attempt record (for recovery; written by the caller at finalize)
// ---------------------------------------------------------------------------

/// Durable record of one attempt's terminal disposition, for recovery
/// after a crash or restart. Opaque identity, phase, a bounded
/// sanitized reason, and the publication proof reference — never raw
/// narration text or secrets.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct AttemptRecord {
    pub project_id: String,
    pub step_id: String,
    pub attempt_id: String,
    pub request_token: String,
    pub phase: String,
    pub disposition: String,
    pub reason: String,
    pub publication_proof: Option<String>,
    /// True when the success was a confirmed late commit (see
    /// [`AttemptDisposition::Succeeded::late_commit`]). Defaults
    /// to false for records written before this field existed.
    #[serde(default)]
    pub late_commit: bool,
    pub recorded_unix_secs: u64,
}

impl AttemptRecord {
    pub fn from_disposition(
        identity: &AttemptIdentity,
        phase: AttemptPhase,
        disposition: &AttemptDisposition,
    ) -> Self {
        let (disposition_name, reason, publication_proof, late_commit) = match disposition {
            AttemptDisposition::Succeeded {
                publication_proof,
                late_commit,
                ..
            } => (
                "succeeded",
                String::new(),
                Some(publication_proof.clone()),
                *late_commit,
            ),
            AttemptDisposition::Failed { reason } => {
                ("failed", truncate_reason(reason), None, false)
            }
            AttemptDisposition::Cancelled { .. } => ("cancelled", String::new(), None, false),
            AttemptDisposition::Uncertain {
                reason,
                proof_reference,
            } => (
                "uncertain",
                truncate_reason(reason),
                Some(proof_reference.clone()),
                false,
            ),
        };
        let recorded_unix_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        Self {
            project_id: identity.project_id.clone(),
            step_id: identity.step_id.clone(),
            attempt_id: identity.attempt_id.clone(),
            request_token: identity.request_token.clone(),
            phase: format!("{phase:?}"),
            disposition: disposition_name.to_string(),
            reason,
            publication_proof,
            late_commit,
            recorded_unix_secs,
        }
    }
}

/// Bound a reason string to 512 chars (sanitized, no raw text).
pub fn truncate_reason(reason: &str) -> String {
    const MAX: usize = 512;
    if reason.len() <= MAX {
        reason.to_string()
    } else {
        format!("{}…", &reason[..MAX])
    }
}

/// Append one attempt record (one JSON object per line) to the
/// attempt-private record file `<record_dir>/<attempt_id>.jsonl`,
/// created exclusively per attempt. Appending is single-writer
/// (the attempt owner); multi-writer coordination belongs to the
/// registry, not this helper.
pub fn append_attempt_record(record_dir: &Path, record: &AttemptRecord) -> Result<PathBuf, String> {
    std::fs::create_dir_all(record_dir)
        .map_err(|e| format!("cannot create record dir: {e}"))?;
    let path = record_dir.join(format!("{}.jsonl", record.attempt_id));
    let line = serde_json::to_string(record).map_err(|e| format!("cannot serialize record: {e}"))?;
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("cannot open record file: {e}"))?;
    writeln!(file, "{line}").map_err(|e| format!("cannot write record: {e}"))?;
    Ok(path)
}

/// Load every attempt record from `<record_dir>/*.jsonl` (the
/// restart side of [`append_attempt_record`]). Records are returned
/// in file order; a malformed line is skipped with its file named in
/// the returned warnings — a corrupt line must not hide the
/// uncertain dispositions the restart needs to see. Returns
/// `(records, warnings)`.
pub fn load_attempt_records(record_dir: &Path) -> (Vec<AttemptRecord>, Vec<String>) {
    let mut records = Vec::new();
    let mut warnings = Vec::new();
    let entries = match std::fs::read_dir(record_dir) {
        Ok(e) => e,
        Err(_) => return (records, warnings),
    };
    let mut paths: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().map(|x| x == "jsonl").unwrap_or(false))
        .collect();
    paths.sort();
    for path in paths {
        let text = match std::fs::read_to_string(&path) {
            Ok(t) => t,
            Err(e) => {
                warnings.push(format!("cannot read {}: {e}", path.display()));
                continue;
            }
        };
        for (n, line) in text.lines().enumerate() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            match serde_json::from_str::<AttemptRecord>(line) {
                Ok(r) => records.push(r),
                Err(e) => warnings.push(format!(
                    "malformed record {}:{}: {e}",
                    path.display(),
                    n + 1
                )),
            }
        }
    }
    (records, warnings)
}

/// Sub-budget for one reconcile call. The frozen
/// [`PublicationReconciler`] trait carries no deadline, so a hung
/// reconciler cannot be interrupted — that is a registry defect,
/// documented here. What this bound does cover: a reconcile that
/// returns `Confirmed` after taking longer than the budget is
/// downgraded to `Uncertain` (the confirmation arrived too late to
/// trust for this dispatch). The call itself is timed, never killed.
pub const RECONCILE_BUDGET: Duration = Duration::from_secs(10);

// ---------------------------------------------------------------------------
// Launch spec — the typed command factory (production IPC never passes
// an arbitrary executable/args; the synthesis layer builds this from
// fixed trusted constants)
// ---------------------------------------------------------------------------

/// Typed launch specification. The only way production code launches
/// a child through this module. No shell is ever involved; the
/// program must be an absolute path (no `PATH` search, so a planted
/// executable can never be picked up by name) and the arguments are
/// passed verbatim as the child argv.
#[derive(Debug, Clone)]
pub struct LaunchSpec {
    /// Fixed trusted executable, absolute path.
    pub program: PathBuf,
    /// Owned arguments (argv[1..]); never shell-interpreted.
    pub args: Vec<OsString>,
    /// Working directory, or `None` to inherit the parent's.
    pub current_dir: Option<PathBuf>,
    /// Extra environment variables. `None` entries are removed.
    /// The parent environment is inherited unless `clear_env` is set.
    pub env: Vec<(OsString, Option<OsString>)>,
    pub clear_env: bool,
    /// Stdin for the child. Production sidecar use is `Null`.
    pub stdin_null: bool,
    /// Fault injection for tests (see [`LaunchFaults`]). Production
    /// passes [`LaunchFaults::none()`].
    pub faults: LaunchFaults,
}

/// Test-only fault injection at the real owner boundary (W01/W05).
/// Each flag forces one failure at the exact step named; the launch
/// must then terminate/reap the suspended child (if any) and return
/// an error — never an uncontained running child. The `fail_pipe2`,
/// `fail_handle_info`, `fail_stdin`, `fail_spawn`, `fail_reader` and
/// `fail_kill` flags cover the allocation steps the first round left
/// un-injected (second pipe, handle flags, NUL stdin, spawn, reader
/// startup, and the kill itself).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LaunchFaults {
    pub fail_pipe: bool,
    pub fail_pipe2: bool,
    pub fail_handle_info: bool,
    pub fail_stdin: bool,
    pub fail_job_create: bool,
    pub fail_assign: bool,
    pub fail_resume: bool,
    pub fail_spawn: bool,
    pub fail_reader: bool,
    pub fail_kill: bool,
}

impl LaunchFaults {
    pub fn none() -> Self {
        Self::default()
    }

    pub fn any(&self) -> bool {
        self.fail_pipe
            || self.fail_pipe2
            || self.fail_handle_info
            || self.fail_stdin
            || self.fail_job_create
            || self.fail_assign
            || self.fail_resume
            || self.fail_spawn
            || self.fail_reader
            || self.fail_kill
    }
}

impl LaunchSpec {
    pub fn new(program: PathBuf, args: Vec<OsString>) -> Self {
        Self {
            program,
            args,
            current_dir: None,
            env: Vec::new(),
            clear_env: false,
            stdin_null: true,
            faults: LaunchFaults::none(),
        }
    }

    fn validate(&self) -> Result<(), OwnedProcessError> {
        if !self.program.is_absolute() {
            return Err(OwnedProcessError::InvalidSpec(format!(
                "program path must be absolute, got {:?}",
                self.program
            )));
        }
        if self.args.iter().any(|a| a.is_empty()) {
            return Err(OwnedProcessError::InvalidSpec(
                "arguments must not be empty".to_string(),
            ));
        }
        Ok(())
    }
}

/// Outcome of draining one captured stream.
#[derive(Debug, Default)]
pub struct DrainOutcome {
    /// General log bytes, capped at [`MAX_CAPTURED_STREAM_BYTES`].
    /// Bytes past the cap are dropped, never read into memory.
    pub capped_log: Vec<u8>,
    /// `RESULT::` lines retained in the separate bounded channel
    /// (only meaningful for stdout). Never double-counts lines that
    /// are already in `capped_log`.
    pub retained_sentinel: Vec<u8>,
    /// True when more sentinel lines arrived than the retained
    /// channel holds (`MAX_RETAINED_SENTINEL_LINES` /
    /// `MAX_RETAINED_SENTINEL_BYTES`). The extraction then cannot
    /// prove exactly-one and fails closed.
    pub sentinel_overflow: bool,
    /// True when general log bytes were dropped past the cap.
    pub log_truncated: bool,
    /// A read error from the pipe (never a clean EOF). The capture
    /// is unproved when this is set: the caller must report
    /// `Uncertain`, never extract a frame from a partial stream.
    pub read_error: Option<String>,
    /// True when a `RESULT::` line (or its prefix) exceeded the
    /// retained-sentinel bound. An oversized frame is rejected
    /// outright — it is never split into a false line start, and
    /// never silently dropped as ordinary log.
    pub sentinel_oversized: bool,
    /// True when the stream ended with an unterminated `RESULT::`
    /// line (a truncated sentinel). The frame extractor would also
    /// reject it, but the flag survives even when the capped log
    /// already dropped the bytes — so a truncated frame is rejected
    /// independent of the log cap.
    pub sentinel_truncated: bool,
}

/// Join a reader thread with a bounded wait. Returns `Ok(outcome)` on
/// a clean join, `Err` when the bound expires (the reader is then
/// detached — it will finish when its pipe closes — and the caller
/// must treat the capture as unproved, never as a clean success).
pub fn join_bounded<T: Send + 'static>(
    handle: std::thread::JoinHandle<T>,
    budget: Duration,
) -> Result<T, String> {
    let (tx, rx) = std::sync::mpsc::channel::<Result<T, String>>();
    std::thread::spawn(move || {
        let _ = tx.send(match handle.join() {
            Ok(v) => Ok(v),
            Err(_) => Err("reader thread panicked".to_string()),
        });
    });
    match rx.recv_timeout(budget) {
        Ok(v) => v,
        Err(_) => Err(format!("reader did not finish within {budget:?}")),
    }
}

/// Drain one pipe to EOF with independent caps. `is_stdout` selects
/// the sentinel-retention behavior; stderr is drained as plain
/// bounded log. A single line longer than
/// [`MAX_RETAINED_SENTINEL_BYTES`] can never be a valid RESULT frame:
/// it is counted, flagged (`sentinel_oversized` when it carries the
/// sentinel prefix), and discarded as one line — the bytes past the
/// bound belong to the same line and are never re-interpreted as a
/// new line start, so no foreign/duplicate frame can be created or
/// lost by the split. A read error is recorded (`read_error`), never
/// treated as a clean EOF.
pub fn drain_stream<R: std::io::Read + Send + 'static>(
    mut reader: R,
    is_stdout: bool,
) -> DrainOutcome {
    drain_stream_impl(&mut reader, is_stdout)
}

fn drain_stream_impl<R: std::io::Read>(reader: &mut R, is_stdout: bool) -> DrainOutcome {
    let mut out = DrainOutcome::default();
    let mut line_acc: Vec<u8> = Vec::new();
    // Once a line passes the sentinel bound it can never be a
    // valid RESULT frame, but its bytes are still ordinary log:
    // they are flushed to the capped log progressively (bounded by
    // the log cap), and the line is tracked until its `\n` so the
    // bytes are never re-interpreted as a new line start. Only
    // whether the line carried the sentinel prefix is remembered.
    let mut oversized_sentinel: Option<bool> = None;
    let mut buf = [0u8; 8192];
    let mut sentinel_lines = 0usize;
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break, // EOF: all writers closed.
            Ok(n) => {
                for &b in &buf[..n] {
                    if let Some(is_sentinel) = oversized_sentinel {
                        // Tail of an oversized line: its bytes are
                        // log bytes of the SAME line, not a new
                        // line. Only the `\n` ends it.
                        if b == b'\n' {
                            push_capped(&mut out, b"\n");
                            if is_stdout && is_sentinel {
                                out.sentinel_oversized = true;
                            }
                            oversized_sentinel = None;
                        } else {
                            push_capped(&mut out, &[b]);
                        }
                        continue;
                    }
                    line_acc.push(b);
                    if b != b'\n' {
                        if line_acc.len() > MAX_RETAINED_SENTINEL_BYTES {
                            // Oversized line: it can never be a
                            // sentinel candidate. Remember whether
                            // it carried the prefix, flush what was
                            // accumulated to the capped log as the
                            // start of this same line, and keep
                            // consuming its tail above.
                            oversized_sentinel = Some(
                                line_acc.starts_with(RESULT_PREFIX.as_bytes()),
                            );
                            let acc = std::mem::take(&mut line_acc);
                            push_capped(&mut out, &acc);
                        }
                        continue;
                    }
                    // Complete line (including the trailing `\n`).
                    let line = std::mem::take(&mut line_acc);
                    if is_stdout && line.starts_with(RESULT_PREFIX.as_bytes()) {
                        if sentinel_lines >= MAX_RETAINED_SENTINEL_LINES
                            || out.retained_sentinel.len() + line.len()
                                > MAX_RETAINED_SENTINEL_BYTES
                        {
                            out.sentinel_overflow = true;
                        } else {
                            out.retained_sentinel.extend_from_slice(&line);
                            sentinel_lines += 1;
                        }
                    } else {
                        push_capped(&mut out, &line);
                    }
                }
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => {
                // Read error: NOT an EOF. Record it so the caller
                // reports Uncertain instead of extracting a frame
                // from a partial stream.
                out.read_error = Some(e.to_string());
                break;
            }
        }
    }
    // A trailing unterminated remainder is truncated evidence: keep
    // it in the capped log (never a sentinel) so the frame extractor
    // sees it and rejects it as truncated rather than silently
    // dropping it. The flag survives even when the capped log has
    // already dropped the bytes.
    if let Some(is_sentinel) = oversized_sentinel {
        // The stream ended mid-way through an oversized line: a
        // truncated sentinel candidate, never a complete frame.
        if is_stdout && is_sentinel {
            out.sentinel_truncated = true;
        }
    } else if !line_acc.is_empty() {
        if is_stdout && line_acc.starts_with(RESULT_PREFIX.as_bytes()) {
            out.sentinel_truncated = true;
        }
        // Clone the bytes into the capped log for the extractor.
        let remainder = line_acc.clone();
        push_capped(&mut out, &remainder);
    }
    out
}

fn push_capped(out: &mut DrainOutcome, bytes: &[u8]) {
    let remaining = MAX_CAPTURED_STREAM_BYTES.saturating_sub(out.capped_log.len());
    if remaining == 0 {
        out.log_truncated = true;
        return;
    }
    let take = remaining.min(bytes.len());
    out.capped_log.extend_from_slice(&bytes[..take]);
    if take < bytes.len() {
        out.log_truncated = true;
    }
}

// ---------------------------------------------------------------------------
// OwnedProcess — one owned Windows process tree (Windows only)
// ---------------------------------------------------------------------------

use std::sync::Condvar;
use std::time::Instant;

impl LaunchSpec {
    /// Add one environment entry (mirrors the frozen `env` field).
    pub fn with_env(mut self, key: OsString, value: Option<OsString>) -> Self {
        self.env.push((key, value));
        self
    }

    /// Set the fault-injection flags (tests only).
    pub fn with_faults(mut self, faults: LaunchFaults) -> Self {
        self.faults = faults;
        self
    }

    /// Set the child's working directory.
    pub fn with_current_dir(mut self, dir: PathBuf) -> Self {
        self.current_dir = Some(dir);
        self
    }
}

#[cfg(windows)]
mod windows_impl {
    use super::*;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::FromRawHandle;
    use std::sync::atomic::{AtomicBool, Ordering};
    use windows::Win32::Foundation::{
        CloseHandle, GetLastError, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT,
        STILL_ACTIVE, WAIT_OBJECT_0, GENERIC_READ,
    };
    use windows::Win32::Security::SECURITY_ATTRIBUTES;
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows::Win32::System::Console::{GetStdHandle, STD_INPUT_HANDLE};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, QueryInformationJobObject,
        SetInformationJobObject, TerminateJobObject, JobObjectBasicAccountingInformation,
        JobObjectExtendedLimitInformation, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows::Win32::System::Pipes::CreatePipe;
    use windows::Win32::System::Threading::{
        CreateProcessW, GetCurrentProcess, GetExitCodeProcess, GetProcessHandleCount, ResumeThread,
        TerminateProcess, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
        CREATE_UNICODE_ENVIRONMENT, PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOW,
        DeleteProcThreadAttributeList, InitializeProcThreadAttributeList,
        UpdateProcThreadAttribute, EXTENDED_STARTUPINFO_PRESENT, LPPROC_THREAD_ATTRIBUTE_LIST,
        PROC_THREAD_ATTRIBUTE_HANDLE_LIST, STARTUPINFOEXW,
    };
    use windows::core::{PCWSTR, PWSTR};

    /// RAII Windows handle. Closes on drop; never duplicated.
    pub struct OwnedHandle(pub HANDLE);

    impl OwnedHandle {
        pub fn from_raw(h: HANDLE) -> Option<Self> {
            if h.is_invalid() {
                None
            } else {
                Some(Self(h))
            }
        }

        pub fn raw(&self) -> HANDLE {
            self.0
        }

        /// Transfer ownership of the raw handle out of the RAII
        /// wrapper (the caller becomes responsible for closing it).
        /// Used only to hand a read end to a reader thread's `File`.
        pub fn into_raw(self) -> HANDLE {
            let h = self.0;
            std::mem::forget(self);
            h
        }
    }

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    // Soundness: a handle value is only ever touched while holding
    // the attempt state mutex, or after ownership has been
    // transferred out of it — so no two threads can use the same
    // handle concurrently. `HANDLE` is a raw pointer wrapper and
    // therefore `!Send`/`!Sync` by default; these impls restore
    // the sharing the state machine's locking already guarantees.
    unsafe impl Send for OwnedHandle {}
    unsafe impl Sync for OwnedHandle {}

    impl std::fmt::Debug for OwnedHandle {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "OwnedHandle({:?})", self.0)
        }
    }

    fn last_error(context: &str) -> String {
        let e = unsafe { GetLastError() };
        format!("{context}: Win32 error {}", e.0)
    }

    /// A dedicated, noninheritable Job Object with
    /// `KILL_ON_JOB_CLOSE`. The only handle owner is this struct.
    pub struct JobObject {
        handle: OwnedHandle,
    }

    impl JobObject {
        pub fn create() -> Result<Self, OwnedProcessError> {
            let mut sa = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: std::ptr::null_mut(),
                bInheritHandle: false.into(),
            };
            let handle = unsafe { CreateJobObjectW(Some(&mut sa), PCWSTR::null()) }
                .map_err(|_| OwnedProcessError::JobFailed(last_error("CreateJobObjectW")))?;
            let handle = OwnedHandle::from_raw(handle).ok_or_else(|| {
                OwnedProcessError::JobFailed("CreateJobObjectW returned null".into())
            })?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            unsafe {
                SetInformationJobObject(
                    handle.raw(),
                    JobObjectExtendedLimitInformation,
                    &info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION as *const _,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            }
            .map_err(|_| {
                OwnedProcessError::JobFailed(last_error(
                    "SetInformationJobObject (KILL_ON_JOB_CLOSE)",
                ))
            })?;
            Ok(Self { handle })
        }

        pub fn raw(&self) -> HANDLE {
            self.handle.raw()
        }

        /// OS-backed active-process count for the job.
        pub fn active_processes(&self) -> Result<u32, OwnedProcessError> {
            let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
            let mut returned = 0u32;
            unsafe {
                QueryInformationJobObject(
                    Some(self.handle.raw()),
                    JobObjectBasicAccountingInformation,
                    &mut info as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION as *mut _,
                    std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                    Some(&mut returned),
                )
            }
            .map_err(|_| OwnedProcessError::Io(last_error("QueryInformationJobObject")))?;
            Ok(info.ActiveProcesses)
        }

        /// Wait until the job is signaled (empty) or the budget
        /// expires. Returns true when signaled.
        pub fn wait_empty(&self, budget: Duration) -> bool {
            let ms = budget.as_millis().min(u32::MAX as u128) as u32;
            unsafe { WaitForSingleObject(self.handle.raw(), ms) == WAIT_OBJECT_0 }
        }

        /// Initiate termination of the whole tree. Returns
        /// immediately; the caller must still prove tree-zero.
        pub fn terminate(&self) -> Result<(), OwnedProcessError> {
            unsafe { TerminateJobObject(self.handle.raw(), 1) }
                .map_err(|_| OwnedProcessError::TerminateFailed(last_error("TerminateJobObject")))
        }
    }

    fn wide_null_terminated(s: &OsStr) -> Vec<u16> {
        let mut v: Vec<u16> = s.encode_wide().collect();
        v.push(0);
        v
    }

    fn build_command_line(program: &Path, args: &[OsString]) -> Vec<u16> {
        let mut parts: Vec<OsString> = Vec::with_capacity(args.len() + 1);
        parts.push(program.as_os_str().to_os_string());
        parts.extend(args.iter().cloned());
        let joined = parts
            .iter()
            .map(|a| quote_windows_arg(a).to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(" ");
        wide_null_terminated(OsStr::new(&joined))
    }

    /// Build a UTF-16 environment block for `CreateProcessW` from
    /// the spec's overrides. Returns `None` when the child should
    /// inherit the parent environment unchanged (no overrides and
    /// no `clear_env`).
    fn build_environment_block(spec: &LaunchSpec) -> Option<Vec<u16>> {
        if spec.env.is_empty() && !spec.clear_env {
            return None;
        }
        let mut entries: Vec<(OsString, OsString)> = Vec::new();
        if !spec.clear_env {
            for (k, v) in std::env::vars_os() {
                entries.push((k, v));
            }
        }
        for (k, v) in &spec.env {
            entries.retain(|(ek, _)| ek != k);
            if let Some(v) = v {
                entries.push((k.clone(), v.clone()));
            }
        }
        let mut block: Vec<u16> = Vec::new();
        for (k, v) in entries {
            let mut s = k.to_string_lossy().into_owned();
            s.push('=');
            s.push_str(&v.to_string_lossy());
            block.extend(s.encode_utf16());
            block.push(0);
        }
        block.push(0);
        Some(block)
    }

    /// Open the NUL device for the child's stdin. A null handle must
    /// never be passed as hStdInput: on this platform a null stdin
    /// does not reliably error at once (a read can block), while NUL
    /// returns EOF immediately — the same behavior as `Stdio::null()`.
    /// The handle is inheritable so the child receives it.
    fn open_nul_stdin() -> Result<OwnedHandle, OwnedProcessError> {
        let mut sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: std::ptr::null_mut(),
            bInheritHandle: true.into(),
        };
        let name = wide_null_terminated(OsStr::new("NUL"));
        let handle = unsafe {
            CreateFileW(
                PCWSTR::from_raw(name.as_ptr()),
                GENERIC_READ.0,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                Some(&mut sa),
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )
        }
        .map_err(|_| OwnedProcessError::SpawnFailed(last_error("CreateFileW(NUL) for stdin")))?;
        OwnedHandle::from_raw(handle).ok_or_else(|| {
            OwnedProcessError::SpawnFailed("CreateFileW(NUL) returned null".to_string())
        })
    }

    /// Terminate a suspended child that never ran user code and
    /// PROVE it is dead: `TerminateProcess` must succeed, the
    /// process handle must signal within the budget, and the exit
    /// code must no longer be `STILL_ACTIVE`. Returns the exit code
    /// on verified death. A failed or unverified kill is NEVER
    /// reported as proof: the caller must set `no_tree_proved:
    /// false` and the attempt goes to `UncertainCleanup`. Handles
    /// are not closed here (the caller owns them). When `fail_kill`
    /// is set the termination is simulated as refused — the child
    /// is left exactly as found and the error reports that.
    fn kill_suspended(
        pi: &PROCESS_INFORMATION,
        budget: Duration,
        fail_kill: bool,
    ) -> Result<i32, String> {
        if fail_kill {
            return Err(
                "injected fault: TerminateProcess refused for suspended child".to_string(),
            );
        }
        unsafe {
            TerminateProcess(pi.hProcess, 1)
                .map_err(|_| last_error("TerminateProcess(suspended child)"))?;
            let ms = budget.as_millis().min(u32::MAX as u128) as u32;
            if WaitForSingleObject(pi.hProcess, ms) != WAIT_OBJECT_0 {
                return Err(format!(
                    "suspended child did not signal within {budget:?} after TerminateProcess"
                ));
            }
            let mut code = 0u32;
            GetExitCodeProcess(pi.hProcess, &mut code)
                .map_err(|_| last_error("GetExitCodeProcess(suspended child)"))?;
            if code == STILL_ACTIVE.0 as u32 {
                return Err(
                    "suspended child still reports STILL_ACTIVE after the wait signaled"
                        .to_string(),
                );
            }
            Ok(code as i32)
        }
    }

    /// Close a suspended child's process/thread handles (ownership
    /// cleanup after a launch failure; closing a handle never kills
    /// the process, so this is only correct after `kill_suspended`
    /// has verified the death — or after the attempt has been
    /// recorded `UncertainCleanup` when it could not).
    fn close_suspended(pi: &PROCESS_INFORMATION) {
        unsafe {
            let _ = CloseHandle(pi.hProcess);
            let _ = CloseHandle(pi.hThread);
        }
    }

    /// One owned Windows process tree: a Job Object, a direct child
    /// created suspended then assigned then resumed, and bounded
    /// reader threads for its stdout/stderr. Exactly one owner.
    pub struct OwnedProcess {
        identity: AttemptIdentity,
        job: JobObject,
        process: OwnedHandle,
        stdout_reader: Option<std::thread::JoinHandle<DrainOutcome>>,
        stderr_reader: Option<std::thread::JoinHandle<DrainOutcome>>,
        exit_code: Option<i32>,
        /// True once a terminal disposition has been produced; the
        /// `Drop` backstop only fires when this is false.
        finalized: AtomicBool,
    }

    /// A launch failure, with whether the failure provably left no
    /// live tree behind (suspended child terminated+reaped, or never
    /// created). When `no_tree_proved` is false the attempt must go
    /// to `UncertainCleanup`, never to a clean `Failed`.
    pub struct LaunchFailure {
        pub error: OwnedProcessError,
        pub no_tree_proved: bool,
    }

    impl OwnedProcess {
        /// Launch per the containment contract: create pipes, create
        /// the job, create the child suspended, assign it to the job,
        /// start the readers, then resume. Any failure terminates and
        /// reaps the suspended child and returns an error — the child
        /// never runs uncontained.
        ///
        /// The child inherits **exactly** the three standard-stream
        /// handles through a `STARTUPINFOEX` attribute list — never
        /// every inheritable handle in the parent (a plain
        /// `STARTUPINFOW` with `bInheritHandles=true` would hand a
        /// concurrent launch's pipe write ends, or any unrelated
        /// inheritable handle, to this child and break EOF). The job
        /// handle is never inherited. `pre_resume_cancelled` is
        /// consulted immediately before the resume: when it reports
        /// a cancel, the suspended child is terminated (verified)
        /// and the launch is refused as `Cancelled` — the child
        /// never runs user code. `launch_deadline` bounds the whole
        /// spawn phase; expiring it aborts the launch the same way.
        pub fn launch(
            identity: AttemptIdentity,
            spec: &LaunchSpec,
            pre_resume_cancelled: &dyn Fn() -> bool,
            launch_deadline: Instant,
        ) -> Result<Self, LaunchFailure> {
            spec.validate().map_err(|e| LaunchFailure {
                error: e,
                no_tree_proved: true,
            })?;

            if spec.faults.fail_pipe {
                return Err(LaunchFailure {
                    error: OwnedProcessError::PipeFailed(
                        "injected fault: pipe creation refused".to_string(),
                    ),
                    no_tree_proved: true,
                });
            }

            // Pipes first: inheritable write ends for the child,
            // non-inheritable read ends for the parent. Every raw
            // handle is wrapped in RAII the moment it exists, so
            // no failure path below can leak one.
            let mut sa = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: std::ptr::null_mut(),
                bInheritHandle: true.into(),
            };
            let (stdout_read, stdout_write) = {
                let mut r = HANDLE::default();
                let mut w = HANDLE::default();
                unsafe { CreatePipe(&mut r, &mut w, Some(&mut sa), 0) }.map_err(|_| {
                    LaunchFailure {
                        error: OwnedProcessError::PipeFailed(last_error("CreatePipe(stdout)")),
                        no_tree_proved: true,
                    }
                })?;
                (
                    OwnedHandle::from_raw(r).ok_or(LaunchFailure {
                        error: OwnedProcessError::PipeFailed(
                            "CreatePipe(stdout) returned null".to_string(),
                        ),
                        no_tree_proved: true,
                    })?,
                    OwnedHandle::from_raw(w).ok_or(LaunchFailure {
                        error: OwnedProcessError::PipeFailed(
                            "CreatePipe(stdout) returned null".to_string(),
                        ),
                        no_tree_proved: true,
                    })?,
                )
            };
            if spec.faults.fail_pipe2 {
                return Err(LaunchFailure {
                    error: OwnedProcessError::PipeFailed(
                        "injected fault: second pipe creation refused".to_string(),
                    ),
                    no_tree_proved: true,
                });
            }
            let (stderr_read, stderr_write) = {
                let mut r = HANDLE::default();
                let mut w = HANDLE::default();
                unsafe { CreatePipe(&mut r, &mut w, Some(&mut sa), 0) }.map_err(|_| {
                    LaunchFailure {
                        error: OwnedProcessError::PipeFailed(last_error("CreatePipe(stderr)")),
                        no_tree_proved: true,
                    }
                })?;
                (
                    OwnedHandle::from_raw(r).ok_or(LaunchFailure {
                        error: OwnedProcessError::PipeFailed(
                            "CreatePipe(stderr) returned null".to_string(),
                        ),
                        no_tree_proved: true,
                    })?,
                    OwnedHandle::from_raw(w).ok_or(LaunchFailure {
                        error: OwnedProcessError::PipeFailed(
                            "CreatePipe(stderr) returned null".to_string(),
                        ),
                        no_tree_proved: true,
                    })?,
                )
            };
            // Parent read ends must not be inherited by the child:
            // the child (and its descendants) must hold only the
            // write ends, so EOF is observable when the tree dies.
            // (Belt and braces with the explicit handle list below:
            // the list is the authority, this keeps the read ends
            // non-inheritable even if the list were ever bypassed.)
            for read in [&stdout_read, &stderr_read] {
                unsafe {
                    SetHandleInformation(read.raw(), HANDLE_FLAG_INHERIT.0, Default::default())
                }
                .map_err(|_| LaunchFailure {
                    error: OwnedProcessError::PipeFailed(last_error(
                        "SetHandleInformation(read end non-inheritable)",
                    )),
                    no_tree_proved: true,
                })?;
            }
            if spec.faults.fail_handle_info {
                return Err(LaunchFailure {
                    error: OwnedProcessError::PipeFailed(
                        "injected fault: read-end handle flags refused".to_string(),
                    ),
                    no_tree_proved: true,
                });
            }

            if spec.faults.fail_job_create {
                return Err(LaunchFailure {
                    error: OwnedProcessError::JobFailed(
                        "injected fault: job creation refused".to_string(),
                    ),
                    no_tree_proved: true,
                });
            }
            // Pipe handles are RAII from here on: every early
            // return below drops them, so no failure path leaks.
            let job = JobObject::create().map_err(|e| LaunchFailure {
                error: e,
                no_tree_proved: true,
            })?;

            // Build the command line (mutable: CreateProcessW may
            // modify the buffer), the environment block, and the
            // startup info with the inherited pipe ends.
            let program_wide = wide_null_terminated(spec.program.as_os_str());
            let mut command_line = build_command_line(&spec.program, &spec.args);
            let env_block = build_environment_block(spec);
            // Stdin: an open NUL handle when the spec asks for null
            // stdin (reads return EOF at once); the parent's stdin
            // otherwise. Opened before spawn; the parent's copy is
            // closed right after it.
            if spec.faults.fail_stdin {
                return Err(LaunchFailure {
                    error: OwnedProcessError::SpawnFailed(
                        "injected fault: NUL stdin open refused".to_string(),
                    ),
                    no_tree_proved: true,
                });
            }
            let stdin_nul = if spec.stdin_null {
                Some(open_nul_stdin().map_err(|e| LaunchFailure {
                    error: e,
                    no_tree_proved: true,
                })?)
            } else {
                None
            };
            let stdin_handle = match &stdin_nul {
                Some(h) => h.raw(),
                None => unsafe { GetStdHandle(STD_INPUT_HANDLE) }.unwrap_or_default(),
            };
            // Explicit handle list: the child inherits exactly these
            // three stdio handles — stdin (NUL), stdout write end,
            // stderr write end — and nothing else. No job handle,
            // no other launcher's pipe ends, no unrelated
            // inheritable handle in this process. `bInheritHandles`
            // must still be TRUE for the list to apply; with the
            // list present it is a whitelist, not a broadcast.
            let inherit: [HANDLE; 3] = [stdin_handle, stdout_write.raw(), stderr_write.raw()];
            let mut attr_size = 0usize;
            let _ = unsafe {
                InitializeProcThreadAttributeList(None, 1, Some(0), &mut attr_size)
            };
            let mut attr_buf = vec![0u8; attr_size];
            let attr_list =
                LPPROC_THREAD_ATTRIBUTE_LIST(attr_buf.as_mut_ptr() as *mut core::ffi::c_void);
            let attr_init = unsafe {
                InitializeProcThreadAttributeList(
                    Some(LPPROC_THREAD_ATTRIBUTE_LIST(
                        attr_buf.as_mut_ptr() as *mut core::ffi::c_void
                    )),
                    1,
                    Some(0),
                    &mut attr_size,
                )
            };
            if let Err(e) = attr_init {
                let _ = e;
                return Err(LaunchFailure {
                    error: OwnedProcessError::SpawnFailed(last_error(
                        "InitializeProcThreadAttributeList",
                    )),
                    no_tree_proved: true,
                });
            }
            if spec.faults.fail_handle_info {
                unsafe { DeleteProcThreadAttributeList(attr_list) };
                return Err(LaunchFailure {
                    error: OwnedProcessError::PipeFailed(
                        "injected fault: attribute-list handle update refused".to_string(),
                    ),
                    no_tree_proved: true,
                });
            }
            let attr_update = unsafe {
                UpdateProcThreadAttribute(
                    LPPROC_THREAD_ATTRIBUTE_LIST(
                        attr_buf.as_mut_ptr() as *mut core::ffi::c_void
                    ),
                    0,
                    PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                    Some(inherit.as_ptr() as *const core::ffi::c_void),
                    inherit.len() * std::mem::size_of::<HANDLE>(),
                    None,
                    None,
                )
            };
            if let Err(e) = attr_update {
                let _ = e;
                unsafe { DeleteProcThreadAttributeList(attr_list) };
                return Err(LaunchFailure {
                    error: OwnedProcessError::SpawnFailed(last_error(
                        "UpdateProcThreadAttribute(HANDLE_LIST)",
                    )),
                    no_tree_proved: true,
                });
            }
            let mut si_ex = STARTUPINFOEXW {
                StartupInfo: STARTUPINFOW {
                    cb: std::mem::size_of::<STARTUPINFOEXW>() as u32,
                    dwFlags: STARTF_USESTDHANDLES,
                    hStdInput: stdin_handle,
                    hStdOutput: stdout_write.raw(),
                    hStdError: stderr_write.raw(),
                    ..Default::default()
                },
                lpAttributeList: attr_list,
            };
            let current_dir_wide = spec
                .current_dir
                .as_ref()
                .map(|d| wide_null_terminated(d.as_os_str()));
            let mut pi = PROCESS_INFORMATION::default();
            if Instant::now() >= launch_deadline {
                unsafe { DeleteProcThreadAttributeList(attr_list) };
                return Err(LaunchFailure {
                    error: OwnedProcessError::Timeout(
                        "launch budget exceeded before spawn".to_string(),
                    ),
                    no_tree_proved: true,
                });
            }
            let spawn = if spec.faults.fail_spawn {
                Err(())
            } else {
                unsafe {
                    CreateProcessW(
                        PCWSTR::from_raw(program_wide.as_ptr()),
                        Some(PWSTR::from_raw(command_line.as_mut_ptr())),
                        None,
                        None,
                        true.into(),
                        EXTENDED_STARTUPINFO_PRESENT
                            | CREATE_SUSPENDED
                            | CREATE_NO_WINDOW
                            | CREATE_UNICODE_ENVIRONMENT,
                        match &env_block {
                            Some(b) => Some(b.as_ptr() as *const _),
                            None => None,
                        },
                        match &current_dir_wide {
                            Some(d) => PCWSTR::from_raw(d.as_ptr()),
                            None => PCWSTR::null(),
                        },
                        &mut si_ex as *mut STARTUPINFOEXW as *mut STARTUPINFOW,
                        &mut pi,
                    )
                    .map(|_| ())
                    .map_err(|_| ())
                }
            };
            // The attribute list is freed once the spawn call has
            // returned, success or failure; the buffer itself drops
            // with the scope.
            unsafe { DeleteProcThreadAttributeList(attr_list) };
            // The parent's copies of the write ends (and the NUL
            // stdin handle) are closed immediately after spawn — the
            // child holds its own inherited copies, and only then can
            // EOF be observed when the tree dies. RAII drops them.
            drop(stdout_write);
            drop(stderr_write);
            drop(stdin_nul);
            if let Err(e) = spawn {
                let _ = e;
                return Err(LaunchFailure {
                    error: OwnedProcessError::SpawnFailed(last_error("CreateProcessW")),
                    no_tree_proved: true,
                });
            }

            // The child exists but is suspended: it has run no user
            // code and cannot have spawned descendants yet. Assign
            // it to the job BEFORE resuming — this ordering is the
            // whole containment contract.
            // Bounded wait for the suspended-child kill below: the
            // child never ran, so this is a local operation — but
            // the RESULT is honored, unlike the old best-effort
            // kill. An unverified kill is reported as such.
            const KILL_BUDGET: Duration = Duration::from_secs(5);
            if spec.faults.fail_assign {
                let killed = kill_suspended(&pi, KILL_BUDGET, spec.faults.fail_kill);
                close_suspended(&pi);
                return Err(LaunchFailure {
                    error: OwnedProcessError::AssignmentFailed(
                        "injected fault: AssignProcessToJobObject refused".to_string(),
                    ),
                    no_tree_proved: killed.is_ok(),
                });
            }
            if let Err(e) = unsafe { AssignProcessToJobObject(job.raw(), pi.hProcess) } {
                let _ = e;
                let killed = kill_suspended(&pi, KILL_BUDGET, spec.faults.fail_kill);
                close_suspended(&pi);
                return Err(LaunchFailure {
                    error: OwnedProcessError::AssignmentFailed(last_error(
                        "AssignProcessToJobObject (incompatible enclosing/nested job?)",
                    )),
                    // `no_tree_proved` comes from the verified kill,
                    // never from the attempt: an unverified kill
                    // leaves the attempt UncertainCleanup.
                    no_tree_proved: killed.is_ok(),
                });
            }

            // Start the readers BEFORE resuming, so no output can
            // block on a full pipe or be lost before draining starts.
            // Reader startup is fallible (`Builder::spawn`): a
            // failure terminates the suspended child (verified) and
            // fails the launch — never a resumed child with no
            // reader draining its pipe.
            let stdout_reader = {
                let file = unsafe { std::fs::File::from_raw_handle(stdout_read.into_raw().0) };
                if spec.faults.fail_reader {
                    drop(file);
                    let killed = kill_suspended(&pi, KILL_BUDGET, spec.faults.fail_kill);
                    close_suspended(&pi);
                    return Err(LaunchFailure {
                        error: OwnedProcessError::Io(
                            "injected fault: stdout reader startup refused".to_string(),
                        ),
                        no_tree_proved: killed.is_ok(),
                    });
                }
                match std::thread::Builder::new()
                    .name("owned-stdout-reader".to_string())
                    .spawn(move || drain_stream(file, true))
                {
                    Ok(h) => Some(h),
                    Err(e) => {
                        let killed = kill_suspended(&pi, KILL_BUDGET, spec.faults.fail_kill);
                        close_suspended(&pi);
                        return Err(LaunchFailure {
                            error: OwnedProcessError::Io(format!(
                                "stdout reader spawn failed: {e}"
                            )),
                            no_tree_proved: killed.is_ok(),
                        });
                    }
                }
            };
            let stderr_reader = {
                let file = unsafe { std::fs::File::from_raw_handle(stderr_read.into_raw().0) };
                match std::thread::Builder::new()
                    .name("owned-stderr-reader".to_string())
                    .spawn(move || drain_stream(file, false))
                {
                    Ok(h) => Some(h),
                    Err(e) => {
                        let killed = kill_suspended(&pi, KILL_BUDGET, spec.faults.fail_kill);
                        close_suspended(&pi);
                        return Err(LaunchFailure {
                            error: OwnedProcessError::Io(format!(
                                "stderr reader spawn failed: {e}"
                            )),
                            no_tree_proved: killed.is_ok(),
                        });
                    }
                }
            };

            // Pre-resume cancel: a cancel that arrived while the
            // child was being created must prevent user code from
            // ever running. The child is terminated (verified) and
            // the launch is refused as Cancelled.
            if pre_resume_cancelled() {
                let killed = kill_suspended(&pi, KILL_BUDGET, spec.faults.fail_kill);
                close_suspended(&pi);
                return Err(LaunchFailure {
                    error: OwnedProcessError::Cancelled(
                        "cancel requested before resume; child never ran".to_string(),
                    ),
                    no_tree_proved: killed.is_ok(),
                });
            }
            if Instant::now() >= launch_deadline {
                let killed = kill_suspended(&pi, KILL_BUDGET, spec.faults.fail_kill);
                close_suspended(&pi);
                return Err(LaunchFailure {
                    error: OwnedProcessError::Timeout(
                        "launch budget exceeded before resume".to_string(),
                    ),
                    no_tree_proved: killed.is_ok(),
                });
            }
            if spec.faults.fail_resume {
                let killed = kill_suspended(&pi, KILL_BUDGET, spec.faults.fail_kill);
                close_suspended(&pi);
                return Err(LaunchFailure {
                    error: OwnedProcessError::ResumeFailed(
                        "injected fault: ResumeThread refused".to_string(),
                    ),
                    no_tree_proved: killed.is_ok(),
                });
            }
            let prev_suspend = unsafe { ResumeThread(pi.hThread) };
            if prev_suspend == u32::MAX {
                let killed = kill_suspended(&pi, KILL_BUDGET, spec.faults.fail_kill);
                close_suspended(&pi);
                return Err(LaunchFailure {
                    error: OwnedProcessError::ResumeFailed(last_error("ResumeThread")),
                    no_tree_proved: killed.is_ok(),
                });
            }
            // The main-thread handle was only needed to resume it;
            // the thread itself keeps running after this closes.
            unsafe {
                let _ = CloseHandle(pi.hThread);
            }

            Ok(Self {
                identity,
                job,
                process: OwnedHandle::from_raw(pi.hProcess).expect("valid process handle"),
                stdout_reader,
                stderr_reader,
                exit_code: None,
                finalized: AtomicBool::new(false),
            })
        }

        pub fn identity(&self) -> &AttemptIdentity {
            &self.identity
        }

        /// The direct child's exit code, once observed.
        pub fn exit_code(&self) -> Option<i32> {
            self.exit_code
        }

        /// Non-blocking poll: the direct child's exit code, or `None`
        /// while still running.
        pub fn try_wait_exit(&self) -> Option<i32> {
            if unsafe { WaitForSingleObject(self.process.raw(), 0) } != WAIT_OBJECT_0 {
                return None;
            }
            let mut code = 0u32;
            unsafe { GetExitCodeProcess(self.process.raw(), &mut code) }
                .ok()
                .map(|_| code as i32)
        }

        /// Blocking wait for the direct child only (not the tree).
        /// Returns the exit code, or `None` on timeout.
        pub fn wait_exit(&self, budget: Duration) -> Option<i32> {
            let ms = budget.as_millis().min(u32::MAX as u128) as u32;
            if unsafe { WaitForSingleObject(self.process.raw(), ms) } != WAIT_OBJECT_0 {
                return None;
            }
            let mut code = 0u32;
            unsafe { GetExitCodeProcess(self.process.raw(), &mut code) }
                .ok()
                .map(|_| code as i32)
        }

        /// OS-backed active-process count for the whole tree.
        pub fn active_processes(&self) -> Result<u32, OwnedProcessError> {
            self.job.active_processes()
        }

        /// Wait until the job is signaled (empty) within the budget
        /// and confirm zero active processes through the accounting
        /// query. Returns the OS-backed proof. Used on the
        /// direct-exit path: a direct child exit with live
        /// descendants is not complete until the tree is proved
        /// empty (or terminated). The signal is actually waited on
        /// — never constructed from an active-count snapshot alone.
        pub fn wait_tree_empty(&self, budget: Duration) -> Result<TreeZeroProof, OwnedProcessError> {
            let start = Instant::now();
            if !self.job.wait_empty(budget) {
                return Err(OwnedProcessError::Timeout(format!(
                    "job did not empty within {budget:?}"
                )));
            }
            let active = self.job.active_processes()?;
            if active != 0 {
                return Err(OwnedProcessError::TerminateFailed(format!(
                    "job signaled empty but accounting still reports {active} active processes"
                )));
            }
            Ok(TreeZeroProof {
                active_processes: 0,
                job_signaled: true,
                waited_ms: start.elapsed().as_millis() as u64,
            })
        }

        /// Initiate termination of the whole tree. Returns
        /// immediately; use [`OwnedProcess::terminate_and_reap`] to
        /// prove the tree is dead.
        pub fn terminate_initiate(&self) -> Result<(), OwnedProcessError> {
            self.job.terminate()
        }

        /// Terminate the whole tree and prove it is empty: wait for
        /// the job handle to signal **and** confirm zero active
        /// processes through the accounting query, then reap the
        /// direct child and collect its exit code. Every wait is
        /// bounded by the shared `budget` (no fixed extra waits):
        /// the direct-child wait uses only the budget remaining
        /// after the job emptied, and its result is honored — a
        /// child that does not signal, or still reports
        /// `STILL_ACTIVE`, is an error, never a presumed reap.
        pub fn terminate_and_reap(
            &mut self,
            budget: Duration,
        ) -> Result<TreeZeroProof, OwnedProcessError> {
            let start = Instant::now();
            // Initiate termination. If it fails, the accounting
            // query below is still the authority: an already-empty
            // job may report the terminate as failed, and a live job
            // reports its real count.
            let _ = self.job.terminate();
            let remaining = budget.saturating_sub(start.elapsed());
            if !self.job.wait_empty(remaining) {
                return Err(OwnedProcessError::TerminateFailed(format!(
                    "job did not empty within {budget:?}"
                )));
            }
            let active = self.job.active_processes()?;
            if active != 0 {
                return Err(OwnedProcessError::TerminateFailed(format!(
                    "job signaled empty but accounting still reports {active} active processes"
                )));
            }
            // Reap the direct child within the REMAINING budget.
            let remaining = budget.saturating_sub(start.elapsed());
            let ms = remaining.as_millis().min(u32::MAX as u128) as u32;
            if unsafe { WaitForSingleObject(self.process.raw(), ms) } != WAIT_OBJECT_0 {
                return Err(OwnedProcessError::TerminateFailed(format!(
                    "direct child did not exit within the remaining {remaining:?} after the job emptied"
                )));
            }
            let mut code = 0u32;
            if unsafe { GetExitCodeProcess(self.process.raw(), &mut code) }.is_ok() {
                if code == STILL_ACTIVE.0 as u32 {
                    return Err(OwnedProcessError::TerminateFailed(
                        "direct child still reports STILL_ACTIVE after the wait signaled"
                            .to_string(),
                    ));
                }
                self.exit_code = Some(code as i32);
            } else {
                return Err(OwnedProcessError::TerminateFailed(last_error(
                    "GetExitCodeProcess after reap",
                )));
            }
            Ok(TreeZeroProof {
                active_processes: 0,
                job_signaled: true,
                waited_ms: start.elapsed().as_millis() as u64,
            })
        }

        /// Join both reader threads within one shared `budget`. The
        /// deadline is shared across both streams (not the full
        /// budget twice): stdout gets the remaining time, then
        /// stderr gets what is left. On timeout the readers are
        /// detached (they finish when their pipes close) and the
        /// caller must treat the capture as unproved.
        pub fn join_readers(
            &mut self,
            budget: Duration,
        ) -> Result<(DrainOutcome, DrainOutcome), OwnedProcessError> {
            let deadline = Instant::now() + budget;
            let stdout = match self.stdout_reader.take() {
                Some(h) => join_bounded(
                    h,
                    deadline.saturating_duration_since(Instant::now()),
                )
                .map_err(OwnedProcessError::Io)?,
                None => DrainOutcome::default(),
            };
            let stderr = match self.stderr_reader.take() {
                Some(h) => join_bounded(
                    h,
                    deadline.saturating_duration_since(Instant::now()),
                )
                .map_err(OwnedProcessError::Io)?,
                None => DrainOutcome::default(),
            };
            Ok((stdout, stderr))
        }

        /// Mark this process finalized: the `Drop` backstop will not
        /// fire. Call only after a terminal disposition was produced
        /// with tree-zero proved (or no tree ever existed).
        pub fn mark_finalized(&self) {
            self.finalized.store(true, Ordering::SeqCst);
        }

        /// Count of handles in the CURRENT process (diagnostics for
        /// W10: the handle baseline must return after cycles).
        pub fn current_process_handle_count() -> Option<u32> {
            let current = unsafe { GetCurrentProcess() };
            let mut count = 0u32;
            unsafe { GetProcessHandleCount(current, &mut count) }
                .ok()
                .map(|_| count)
        }
    }

    impl Drop for OwnedProcess {
        fn drop(&mut self) {
            if !self.finalized.load(Ordering::SeqCst) {
                // Crash backstop only: terminate the job and let the
                // handle close kill the tree (KILL_ON_JOB_CLOSE).
                // This is NOT proof of completion — the attempt is
                // recorded uncertain by whoever observes the drop.
                let _ = self.job.terminate();
                eprintln!(
                    "owned_process: attempt {} dropped without finalize; \
                     job terminated as backstop (cleanup NOT proved)",
                    self.identity.attempt_id
                );
            }
            // Handles close in declaration order; closing the job
            // handle also kills the tree, but the explicit terminate
            // above already did.
        }
    }

    /// Count of threads in the current process (diagnostics for W10).
    /// Uses a ToolHelp snapshot filtered to this process id.
    pub fn current_process_thread_count() -> Option<u32> {
        use windows::Win32::System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD,
            THREADENTRY32,
        };
        let pid = std::process::id();
        let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) }.ok()?;
        let snap = OwnedHandle::from_raw(snap)?;
        let mut entry = THREADENTRY32::default();
        entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
        let mut count = 0u32;
        if unsafe { Thread32First(snap.raw(), &mut entry) }.is_ok() {
            loop {
                if entry.th32OwnerProcessID == pid {
                    count += 1;
                }
                match unsafe { Thread32Next(snap.raw(), &mut entry) } {
                    Ok(()) => continue,
                    Err(_) => break,
                }
            }
        }
        Some(count)
    }
}

#[cfg(windows)]
pub use windows_impl::{
    current_process_thread_count, JobObject, LaunchFailure, OwnedHandle, OwnedProcess,
};

/// Non-Windows: every launch fails explicitly. There is no silent
/// unowned fallback — a caller on an unsupported platform gets a
/// refusal, never a running child it cannot own.
#[cfg(not(windows))]
pub mod windows_impl {
    use super::*;

    pub struct OwnedProcess {
        identity: AttemptIdentity,
        exit_code: Option<i32>,
    }

    pub struct LaunchFailure {
        pub error: OwnedProcessError,
        pub no_tree_proved: bool,
    }

    impl OwnedProcess {
        pub fn launch(
            _identity: AttemptIdentity,
            _spec: &LaunchSpec,
            _pre_resume_cancelled: &dyn Fn() -> bool,
            _launch_deadline: Instant,
        ) -> Result<Self, LaunchFailure> {
            Err(LaunchFailure {
                error: OwnedProcessError::UnsupportedPlatform(
                    "Job Object ownership requires Windows; refusing to launch unowned"
                        .to_string(),
                ),
                no_tree_proved: true,
            })
        }

        pub fn identity(&self) -> &AttemptIdentity {
            &self.identity
        }

        pub fn exit_code(&self) -> Option<i32> {
            self.exit_code
        }

        pub fn try_wait_exit(&self) -> Option<i32> {
            None
        }

        pub fn wait_exit(&self, _budget: Duration) -> Option<i32> {
            None
        }

        pub fn active_processes(&self) -> Result<u32, OwnedProcessError> {
            Err(OwnedProcessError::UnsupportedPlatform(
                "no job exists on this platform".to_string(),
            ))
        }

        pub fn wait_tree_empty(&self, _budget: Duration) -> Result<TreeZeroProof, OwnedProcessError> {
            Err(OwnedProcessError::UnsupportedPlatform(
                "no job exists on this platform".to_string(),
            ))
        }

        pub fn terminate_initiate(&self) -> Result<(), OwnedProcessError> {
            Err(OwnedProcessError::UnsupportedPlatform(
                "no job exists on this platform".to_string(),
            ))
        }

        pub fn terminate_and_reap(
            &mut self,
            _budget: Duration,
        ) -> Result<TreeZeroProof, OwnedProcessError> {
            Err(OwnedProcessError::UnsupportedPlatform(
                "no job exists on this platform".to_string(),
            ))
        }

        pub fn join_readers(
            &mut self,
            _budget: Duration,
        ) -> Result<(DrainOutcome, DrainOutcome), OwnedProcessError> {
            Err(OwnedProcessError::UnsupportedPlatform(
                "no job exists on this platform".to_string(),
            ))
        }

        pub fn mark_finalized(&self) {}

        pub fn current_process_handle_count() -> Option<u32> {
            None
        }
    }

    pub fn current_process_thread_count() -> Option<u32> {
        None
    }
}

#[cfg(not(windows))]
pub use windows_impl::{current_process_thread_count, LaunchFailure, OwnedProcess};

// ---------------------------------------------------------------------------
// OwnedAttempt — the terminal state machine over one owned process
// ---------------------------------------------------------------------------

/// The three ways a blocking `finalize` can stop waiting.
enum FinalizeOutcome {
    Cancelled,
    TimedOut,
    DirectExit(i32),
}

struct AttemptState {
    phase: AttemptPhase,
    process: Option<OwnedProcess>,
    cancel_requested: bool,
    /// True while a `finalize` call owns the terminal transition;
    /// a second concurrent `finalize` waits on the condvar instead
    /// of racing it.
    finalizing: bool,
    /// True once a `finalize` has observed the terminal outcome
    /// and taken ownership of the process (decision + ownership
    /// linearized under one lock). A cancel arriving after this
    /// point is stale: the outcome is already chosen.
    completion_decided: bool,
    /// True once a child was actually spawned (a process existed).
    /// Cleanup only runs for attempts that spawned.
    spawned: bool,
    disposition: Option<AttemptDisposition>,
    /// Durable record location (set by the integration layer).
    /// `set_terminal` writes the attempt record here.
    record_dir: Option<PathBuf>,
    /// Attempt-private staging root (set by the integration layer).
    /// `set_terminal` runs [`cleanup_attempt_dir`] here for
    /// non-uncertain dispositions.
    cache_root: Option<PathBuf>,
    /// Last cleanup outcome, for inspection.
    last_cleanup: Option<CleanupOutcome>,
    /// Last record file written, for inspection.
    last_record_path: Option<PathBuf>,
    /// Last record/cleanup failure, for inspection.
    last_record_error: Option<String>,
}

/// One attempt: the state machine that owns a single
/// [`OwnedProcess`] from launch to a terminal disposition. The
/// machine is the single source of truth for the attempt's phase;
/// every path through it ends in either `Reconciled` (tree-zero
/// proved, disposition recorded) or `UncertainCleanup` (the tree
/// could not be proved dead — a blocking state, never a pass).
///
/// Reservation and launch are split: [`OwnedAttempt::reserve`]
/// takes registry ownership of the key **before** any child exists,
/// and [`OwnedAttempt::spawn`] creates the child. A duplicate key is
/// rejected at reservation, so it can never run a child first; a
/// cancel recorded between reservation and resume prevents the child
/// from ever running user code. [`OwnedAttempt::launch`] is the
/// reserve+spawn convenience for callers that do both at once.
///
/// The dispatch deadline starts at reservation (`reserved_at`), not
/// at finalize: the launch, the run, and the terminal work all draw
/// from the same monotonic budget.
pub struct OwnedAttempt {
    identity: AttemptIdentity,
    deadlines: Deadlines,
    /// Monotonic clock start: the reservation instant. All budgets
    /// (launch, attempt, reconcile, shutdown) are measured from
    /// here, never from finalize.
    reserved_at: Instant,
    inner: Mutex<AttemptState>,
    changed: Condvar,
}

impl OwnedAttempt {
    /// Reserve the attempt: create it in `Reserved` phase with the
    /// dispatch clock running, but spawn nothing. The caller
    /// registers the attempt with the [`AttemptRegistry`] and then
    /// calls [`OwnedAttempt::spawn`]. A blank identity is rejected
    /// here, before any child can exist.
    pub fn reserve(identity: AttemptIdentity, deadlines: Deadlines) -> Arc<Self> {
        let attempt = Arc::new(Self {
            identity: identity.clone(),
            deadlines,
            reserved_at: Instant::now(),
            inner: Mutex::new(AttemptState {
                phase: AttemptPhase::Reserved,
                process: None,
                cancel_requested: false,
                finalizing: false,
                completion_decided: false,
                spawned: false,
                disposition: None,
                record_dir: None,
                cache_root: None,
                last_cleanup: None,
                last_record_path: None,
                last_record_error: None,
            }),
            changed: Condvar::new(),
        });
        if identity.project_id.is_empty()
            || identity.step_id.is_empty()
            || identity.attempt_id.is_empty()
        {
            attempt.set_terminal(AttemptDisposition::Failed {
                reason: "invalid attempt identity (blank project/step/attempt id)".to_string(),
            });
        }
        attempt
    }

    /// Spawn the reserved child. No-op when the attempt is not in
    /// `Reserved` phase (already spawned, or already terminal). A
    /// cancel recorded before this call — or arriving while the
    /// child is created suspended — prevents the child from ever
    /// running user code: the attempt becomes `Cancelled` with no
    /// tree, never `Running`. A launch failure is recorded on the
    /// attempt itself as a terminal `Failed` disposition (or
    /// `UncertainCleanup` when the failure could not prove the
    /// absence of a live tree); read it from
    /// [`OwnedAttempt::disposition`].
    pub fn spawn(&self, spec: LaunchSpec) {
        let launch_deadline = self.reserved_at + self.deadlines.launch;
        {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if st.phase != AttemptPhase::Reserved {
                return;
            }
            if st.cancel_requested {
                // Cancel arrived between reservation and spawn:
                // no child ever exists, so the vacuous zero proof
                // is the honest evidence.
                let disp = AttemptDisposition::Cancelled {
                    proof: TreeZeroProof {
                        active_processes: 0,
                        job_signaled: true,
                        waited_ms: 0,
                    },
                };
                drop(st);
                self.set_terminal(disp);
                return;
            }
            st.phase = AttemptPhase::Launching;
        }
        // The pre-resume predicate reads the cancel flag live, so a
        // cancel that lands while the child is created suspended
        // still prevents the resume.
        match OwnedProcess::launch(
            self.identity.clone(),
            &spec,
            &|| self.cancel_requested(),
            launch_deadline,
        ) {
            Ok(proc) => {
                let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                st.process = Some(proc);
                st.spawned = true;
                if st.cancel_requested {
                    // Cancel arrived while the child was being
                    // created: initiate termination immediately.
                    if let Some(p) = st.process.as_ref() {
                        let _ = p.terminate_initiate();
                    }
                    st.phase = AttemptPhase::Terminating;
                } else {
                    st.phase = AttemptPhase::Running;
                }
                self.changed.notify_all();
            }
            Err(failure) => {
                let disp = match failure.error {
                    OwnedProcessError::Cancelled(ref reason) => {
                        // The child never ran user code; the
                        // vacuous zero proof is honest here only
                        // when the kill was verified — which the
                        // `Cancelled` error itself guarantees (it
                        // is only produced after the pre-resume
                        // kill path).
                        let _ = reason;
                        if failure.no_tree_proved {
                            AttemptDisposition::Cancelled {
                                proof: TreeZeroProof {
                                    active_processes: 0,
                                    job_signaled: true,
                                    waited_ms: 0,
                                },
                            }
                        } else {
                            AttemptDisposition::Uncertain {
                                reason: failure.error.to_string(),
                                proof_reference: format!(
                                    "attempt:{}",
                                    self.identity.attempt_id
                                ),
                            }
                        }
                    }
                    _ if failure.no_tree_proved => AttemptDisposition::Failed {
                        reason: failure.error.to_string(),
                    },
                    _ => AttemptDisposition::Uncertain {
                        reason: failure.error.to_string(),
                        proof_reference: format!("attempt:{}", self.identity.attempt_id),
                    },
                };
                self.set_terminal(disp);
            }
        }
    }

    /// Launch the attempt (reserve + spawn). This never fails to
    /// return the attempt: a launch failure is recorded on the
    /// attempt itself as a terminal `Failed` disposition (or
    /// `UncertainCleanup` when the failure could not prove the
    /// absence of a live tree), and the caller reads it from
    /// [`OwnedAttempt::disposition`].
    pub fn launch(
        identity: AttemptIdentity,
        spec: LaunchSpec,
        deadlines: Deadlines,
    ) -> Arc<Self> {
        let attempt = Self::reserve(identity, deadlines);
        attempt.spawn(spec);
        attempt
    }

    pub fn identity(&self) -> &AttemptIdentity {
        &self.identity
    }

    pub fn phase(&self) -> AttemptPhase {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .phase
    }

    pub fn disposition(&self) -> Option<AttemptDisposition> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .disposition
            .clone()
    }

    pub fn cancel_requested(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .cancel_requested
    }

    fn uncertain(&self, reason: &str) -> AttemptDisposition {
        AttemptDisposition::Uncertain {
            reason: reason.to_string(),
            proof_reference: format!("attempt:{}", self.identity.attempt_id),
        }
    }

    /// Set the durable record directory. The integration layer
    /// calls this before spawning; `set_terminal` then writes the
    /// attempt record here, so an `Uncertain` disposition survives
    /// a restart (see [`load_attempt_records`]).
    pub fn set_record_dir(&self, dir: PathBuf) {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        st.record_dir = Some(dir);
    }

    /// Set the attempt-private staging root. The integration layer
    /// calls this before spawning; `set_terminal` then runs
    /// [`cleanup_attempt_dir`] here for non-uncertain dispositions.
    pub fn set_cache_root(&self, dir: PathBuf) {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        st.cache_root = Some(dir);
    }

    /// Last cleanup outcome produced by `set_terminal`, if any.
    pub fn last_cleanup(&self) -> Option<CleanupOutcome> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .last_cleanup
            .clone()
    }

    /// Last attempt-record file written by `set_terminal`, if any.
    pub fn last_record_path(&self) -> Option<PathBuf> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .last_record_path
            .clone()
    }

    /// Last record/cleanup failure from `set_terminal`, if any.
    /// A failure here never changes the disposition — it is
    /// recorded for inspection and reported on stderr.
    pub fn last_record_error(&self) -> Option<String> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .last_record_error
            .clone()
    }

    fn set_terminal(&self, disp: AttemptDisposition) -> AttemptDisposition {
        let phase = match &disp {
            AttemptDisposition::Uncertain { .. } => AttemptPhase::UncertainCleanup,
            _ => AttemptPhase::Reconciled,
        };
        // Decide the record and cleanup under the same lock that
        // publishes the terminal state, then do the file work
        // after releasing it (never hold the state lock across
        // disk I/O).
        let (record_dir, cache_root, spawned, identity) = {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.disposition = Some(disp.clone());
            st.phase = phase;
            st.finalizing = false;
            st.completion_decided = true;
            self.changed.notify_all();
            (
                st.record_dir.clone(),
                st.cache_root.clone(),
                st.spawned,
                self.identity.clone(),
            )
        };
        // Durable record first: an Uncertain disposition must
        // survive a restart, so the record is written for every
        // terminal disposition, including Uncertain. A write
        // failure is reported, never fatal to the disposition.
        if let Some(dir) = record_dir {
            let record = AttemptRecord::from_disposition(&identity, phase, &disp);
            match append_attempt_record(&dir, &record) {
                Ok(path) => {
                    let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    st.last_record_path = Some(path);
                    st.last_record_error = None;
                }
                Err(e) => {
                    eprintln!("owned_process: cannot write attempt record: {e}");
                    let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    st.last_record_error = Some(e);
                }
            }
        }
        // Cleanup only for attempts that actually spawned, and
        // never for Uncertain: the staging files are evidence
        // while the tree is unproved. A cleanup failure is
        // recorded, never fatal to the disposition.
        if spawned && !matches!(disp, AttemptDisposition::Uncertain { .. }) {
            if let Some(root) = cache_root {
                match cleanup_attempt_dir(
                    &root,
                    &identity.project_id,
                    &identity.step_id,
                    &identity.attempt_id,
                ) {
                    Ok(outcome) => {
                        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                        st.last_cleanup = Some(outcome);
                    }
                    Err(e) => {
                        eprintln!("owned_process: cleanup failed: {e}");
                        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                        st.last_record_error = Some(e);
                    }
                }
            }
        }
        disp
    }

    /// Blocking worker path: wait for the direct child to exit, a
    /// cancel, or the attempt deadline, then drive the attempt to a
    /// terminal disposition. Always returns a disposition; a second
    /// concurrent `finalize` waits for the first — bounded by the
    /// remaining dispatch budget, never unbounded — and returns the
    /// same disposition (or `Uncertain` when that wait expires).
    /// The dispatch deadline runs from reservation, not from this
    /// call: the launch, the run, and the terminal work all draw
    /// from the same monotonic budget.
    pub fn finalize(
        &self,
        reconciler: &dyn PublicationReconciler,
        expected: Option<&ExpectedOutput>,
    ) -> AttemptDisposition {
        // Claim the finalize, or wait for the claim holder.
        {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(d) = &st.disposition {
                return d.clone();
            }
            if st.finalizing {
                loop {
                    if let Some(d) = &st.disposition {
                        return d.clone();
                    }
                    let remaining = (self.reserved_at + self.deadlines.attempt)
                        .saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        return self.uncertain(
                            "concurrent finalize did not complete within the dispatch deadline",
                        );
                    }
                    let (next, timeout) = self
                        .changed
                        .wait_timeout(st, remaining)
                        .unwrap_or_else(|e| e.into_inner());
                    st = next;
                    if timeout.timed_out() {
                        if let Some(d) = &st.disposition {
                            return d.clone();
                        }
                        return self.uncertain(
                            "concurrent finalize did not complete within the dispatch deadline",
                        );
                    }
                }
            }
            st.finalizing = true;
        }

        // The dispatch deadline: reservation + attempt budget. The
        // launch already consumed part of it; finalize does not get
        // a fresh clock.
        let deadline = self.reserved_at + self.deadlines.attempt;
        let (outcome, process) = loop {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(d) = &st.disposition {
                // Already terminal (e.g. the launch failed while
                // this finalize was polling). The path that set it
                // already ran the record/cleanup wiring; return it
                // without touching it again.
                let d = d.clone();
                st.finalizing = false;
                self.changed.notify_all();
                return d;
            }
            if st.phase == AttemptPhase::Reserved {
                // Never spawned: no child can exist. Terminal now;
                // a later `spawn` call sees a non-Reserved phase
                // and no-ops, so no child can run after this.
                drop(st);
                return self.set_terminal(AttemptDisposition::Failed {
                    reason: "attempt was reserved but never spawned".to_string(),
                });
            }
            let cancel = st.cancel_requested;
            let exit = st.process.as_ref().and_then(|p| p.try_wait_exit());
            let timed_out = Instant::now() >= deadline;
            if cancel || exit.is_some() || timed_out {
                let outcome = if cancel {
                    FinalizeOutcome::Cancelled
                } else if let Some(code) = exit {
                    FinalizeOutcome::DirectExit(code)
                } else {
                    FinalizeOutcome::TimedOut
                };
                // Linearize: the decision and the ownership
                // transfer happen in this one critical section.
                // From here the attempt is Terminating with no
                // process left in the state — never Running with
                // no process, and no cancel can interleave between
                // the observation and the take.
                let process = st.process.take();
                st.phase = AttemptPhase::Terminating;
                st.completion_decided = true;
                break (outcome, process);
            }
            drop(st);
            std::thread::sleep(Duration::from_millis(50));
        };

        let disp = self.finish(outcome, reconciler, expected, process);
        self.set_terminal(disp)
    }

    /// Take the (already transferred) process and do the blocking
    /// terminal work without holding the state lock. The process
    /// is marked finalized only when the returned disposition is
    /// not `Uncertain` — in the uncertain case the `Drop` backstop
    /// is deliberately left armed so it still tries to kill the
    /// tree when this handle drops.
    fn finish(
        &self,
        outcome: FinalizeOutcome,
        reconciler: &dyn PublicationReconciler,
        expected: Option<&ExpectedOutput>,
        mut process: Option<OwnedProcess>,
    ) -> AttemptDisposition {
        let disp = self.finish_with_process(outcome, reconciler, expected, process.as_mut());
        if !matches!(disp, AttemptDisposition::Uncertain { .. }) {
            if let Some(proc) = process.as_ref() {
                proc.mark_finalized();
            }
        }
        disp
    }

    fn finish_with_process(
        &self,
        outcome: FinalizeOutcome,
        reconciler: &dyn PublicationReconciler,
        expected: Option<&ExpectedOutput>,
        process: Option<&mut OwnedProcess>,
    ) -> AttemptDisposition {
        match outcome {
            FinalizeOutcome::Cancelled | FinalizeOutcome::TimedOut => {
                let reason = match outcome {
                    FinalizeOutcome::Cancelled => "cancel requested",
                    FinalizeOutcome::TimedOut => "attempt deadline exceeded",
                    FinalizeOutcome::DirectExit(_) => unreachable!(),
                };
                match process {
                    Some(proc) => match proc.terminate_and_reap(self.deadlines.terminate) {
                        Ok(proof) => {
                            // Readers join on this path too: a
                            // cancel/timeout must not report a clean
                            // terminal result with a reader still
                            // blocked on the pipe.
                            match proc.join_readers(self.deadlines.reader_join) {
                                Ok((stdout, stderr)) => {
                                    if let Some(e) = &stdout.read_error {
                                        return self.uncertain(&format!(
                                            "stdout read error: {e}"
                                        ));
                                    }
                                    if let Some(e) = &stderr.read_error {
                                        return self.uncertain(&format!(
                                            "stderr read error: {e}"
                                        ));
                                    }
                                    self.late_publish_or(
                                        outcome,
                                        reconciler,
                                        expected,
                                        reason,
                                        proof,
                                        proc.exit_code(),
                                    )
                                }
                                Err(e) => self.uncertain(&e.to_string()),
                            }
                        }
                        Err(e) => self.uncertain(&e.to_string()),
                    },
                    None => {
                        // No process (launch failed earlier or never
                        // started): no tree can exist.
                        let proof = TreeZeroProof {
                            active_processes: 0,
                            job_signaled: true,
                            waited_ms: 0,
                        };
                        self.late_publish_or(outcome, reconciler, expected, reason, proof, None)
                    }
                }
            }
            FinalizeOutcome::DirectExit(code) => {
                let proc = match process {
                    Some(p) => p,
                    None => {
                        return AttemptDisposition::Failed {
                            reason: "direct child exited but no process handle was held"
                                .to_string(),
                        }
                    }
                };
                // Descendants may still live after the direct child
                // exits. Wait for the job to actually signal empty
                // (real OS proof, not an active-count snapshot)
                // within the drain grace; if any remain, terminate
                // the tree and prove it dead.
                let tree_proof = match proc.wait_tree_empty(self.deadlines.drain) {
                    Ok(proof) => proof,
                    Err(_) => match proc.terminate_and_reap(self.deadlines.terminate) {
                        Ok(proof) => proof,
                        Err(e) => {
                            return self.uncertain(&format!(
                                "descendant(s) remained; reap failed: {e}"
                            ))
                        }
                    },
                };
                // Readers join on every terminal path. A read error,
                // an overflow, or a truncated sentinel leaves the
                // capture unproved — Uncertain, never a frame
                // extracted from a partial stream. The log cap
                // alone (`log_truncated`) is not a failure: the
                // sentinel is retained separately past the cap.
                let (stdout, stderr) = match proc.join_readers(self.deadlines.reader_join) {
                    Ok(v) => v,
                    Err(e) => return self.uncertain(&e.to_string()),
                };
                if let Some(e) = &stdout.read_error {
                    return self.uncertain(&format!("stdout read error: {e}"));
                }
                if let Some(e) = &stderr.read_error {
                    return self.uncertain(&format!("stderr read error: {e}"));
                }
                if stdout.sentinel_overflow {
                    return self.uncertain(
                        "too many RESULT frames retained (sentinel overflow); exactly-one unprovable",
                    );
                }
                if stdout.sentinel_oversized {
                    return self.uncertain(
                        "oversized RESULT line (sentinel oversized); frame rejected",
                    );
                }
                if stdout.sentinel_truncated {
                    return self.uncertain(
                        "truncated RESULT line at end of stream (sentinel truncated)",
                    );
                }
                // The frozen extractor takes the concatenation of
                // the capped log and the separately retained
                // sentinel buffer.
                let mut bytes = stdout.capped_log.clone();
                bytes.extend_from_slice(&stdout.retained_sentinel);
                let frame = match extract_result_frame(&bytes, &self.identity.attempt_id) {
                    Ok(f) => f,
                    Err(e) => {
                        // No valid frame — but a durable commit may
                        // still exist. Reconcile before failing.
                        return self.reconcile_late_or(
                            reconciler,
                            expected,
                            code,
                            None,
                            AttemptDisposition::Failed {
                                reason: format!("exit {code}; no valid RESULT frame: {e}"),
                            },
                        );
                    }
                };
                let parsed: serde_json::Value = match serde_json::from_str(&frame) {
                    Ok(v) => v,
                    Err(e) => {
                        return self.reconcile_late_or(
                            reconciler,
                            expected,
                            code,
                            Some(frame),
                            AttemptDisposition::Failed {
                                reason: format!("RESULT frame is not valid JSON: {e}"),
                            },
                        );
                    }
                };
                let status = parsed
                    .get("status")
                    .and_then(|s| s.as_str())
                    .unwrap_or("");
                match status {
                    "ok" => {
                        if code != 0 {
                            // An "ok" frame with a nonzero exit is
                            // not a normal success — but the output
                            // may still have committed durably.
                            return self.reconcile_late_or(
                                reconciler,
                                expected,
                                code,
                                Some(frame),
                                AttemptDisposition::Failed {
                                    reason: format!(
                                        "exit {code} is nonzero despite an ok RESULT frame"
                                    ),
                                },
                            );
                        }
                        match expected {
                            Some(exp) => match self.reconcile_bounded(reconciler, exp) {
                                ReconcileOutcome::Confirmed { publication_proof } => {
                                    AttemptDisposition::Succeeded {
                                        exit_code: code,
                                        result_frame: frame,
                                        publication_proof,
                                        late_commit: false,
                                    }
                                }
                                ReconcileOutcome::Denied { reason } => {
                                    AttemptDisposition::Failed { reason }
                                }
                                ReconcileOutcome::Uncertain { reason } => {
                                    self.uncertain(&reason)
                                }
                                ReconcileOutcome::Orphan { reason } => {
                                    self.uncertain(&reason)
                                }
                            },
                            None => {
                                // No expected output was claimed, so
                                // there is no exact identity to
                                // reconcile: an "ok" frame alone is
                                // not a success.
                                AttemptDisposition::Failed {
                                    reason: "no expected output was provided to reconcile the ok RESULT frame against"
                                        .to_string(),
                                }
                            }
                        }
                    }
                    "failed" => {
                        let reason = parsed
                            .get("reason")
                            .and_then(|r| r.as_str())
                            .unwrap_or("sidecar reported failure");
                        self.reconcile_late_or(
                            reconciler,
                            expected,
                            code,
                            Some(frame),
                            AttemptDisposition::Failed {
                                reason: format!("exit {code}: {reason}"),
                            },
                        )
                    }
                    "cancelled" => {
                        if self.cancel_requested() {
                            self.reconcile_late_or(
                                reconciler,
                                expected,
                                code,
                                Some(frame),
                                AttemptDisposition::Cancelled { proof: tree_proof },
                            )
                        } else {
                            self.reconcile_late_or(
                                reconciler,
                                expected,
                                code,
                                Some(frame),
                                AttemptDisposition::Failed {
                                    reason: "sidecar reported cancelled without a cancel request"
                                        .to_string(),
                                },
                            )
                        }
                    }
                    other => self.reconcile_late_or(
                        reconciler,
                        expected,
                        code,
                        Some(frame),
                        AttemptDisposition::Failed {
                            reason: format!(
                                "RESULT frame has unknown status {other:?} (exit {code})"
                            ),
                        },
                    ),
                }
            }
        }
    }

    /// Time one reconcile call. A `Confirmed` that arrives after
    /// [`RECONCILE_BUDGET`] is downgraded to `Uncertain` — the
    /// confirmation is too late to trust for this dispatch. (The
    /// frozen trait carries no deadline, so a hung reconciler
    /// cannot be interrupted; that is a registry defect,
    /// documented at [`RECONCILE_BUDGET`].)
    fn reconcile_bounded(
        &self,
        reconciler: &dyn PublicationReconciler,
        expected: &ExpectedOutput,
    ) -> ReconcileOutcome {
        let start = Instant::now();
        let outcome = reconciler.reconcile(&self.identity, expected);
        if matches!(outcome, ReconcileOutcome::Confirmed { .. })
            && start.elapsed() > RECONCILE_BUDGET
        {
            return ReconcileOutcome::Uncertain {
                reason: format!(
                    "registry confirmed publication only after {:?} (budget {:?}); confirmation not trusted for this dispatch",
                    start.elapsed(),
                    RECONCILE_BUDGET
                ),
            };
        }
        outcome
    }

    /// Failure-path reconciliation: when the normal path did not
    /// prove success (invalid frame, failed status, nonzero exit),
    /// ask the registry whether the expected output committed
    /// durably anyway. A confirmation is a late success (with
    /// `late_commit` provenance); a denial keeps the normal
    /// disposition; anything unresolved is `Uncertain`. With no
    /// expected output there is nothing to reconcile, so the normal
    /// disposition stands.
    fn reconcile_late_or(
        &self,
        reconciler: &dyn PublicationReconciler,
        expected: Option<&ExpectedOutput>,
        code: i32,
        frame: Option<String>,
        normal: AttemptDisposition,
    ) -> AttemptDisposition {
        let Some(exp) = expected else {
            return normal;
        };
        match self.reconcile_bounded(reconciler, exp) {
            ReconcileOutcome::Confirmed { publication_proof } => AttemptDisposition::Succeeded {
                exit_code: code,
                result_frame: frame.unwrap_or_default(),
                publication_proof,
                late_commit: true,
            },
            ReconcileOutcome::Denied { .. } => normal,
            ReconcileOutcome::Uncertain { reason } => self.uncertain(&reason),
            ReconcileOutcome::Orphan { reason } => self.uncertain(&reason),
        }
    }

    /// Cancel/timeout path: the tree is proved dead (the caller
    /// passes the proof); the only remaining question is whether the
    /// expected output was published before the kill. The typed
    /// reconciler decides — never a raw file check, never a stale
    /// row. A late publication confirmed by the registry is a
    /// `Succeeded` (with `late_commit` provenance), never a
    /// `Cancelled`. The reconciler is ALWAYS consulted when an
    /// expected output exists: an absent or inaccessible path
    /// proves nothing about intent or partial publication, so the
    /// old `output_path.exists()` gate is gone.
    fn late_publish_or(
        &self,
        outcome: FinalizeOutcome,
        reconciler: &dyn PublicationReconciler,
        expected: Option<&ExpectedOutput>,
        reason: &str,
        proof: TreeZeroProof,
        exit_code: Option<i32>,
    ) -> AttemptDisposition {
        match expected {
            Some(exp) => match self.reconcile_bounded(reconciler, exp) {
                ReconcileOutcome::Confirmed { publication_proof } => {
                    AttemptDisposition::Succeeded {
                        // No RESULT frame: the child was killed
                        // before emitting one. The registry
                        // confirmation is the proof.
                        exit_code: exit_code.unwrap_or(-1),
                        result_frame: String::new(),
                        publication_proof,
                        late_commit: true,
                    }
                }
                ReconcileOutcome::Denied { reason: deny } => match outcome {
                    FinalizeOutcome::Cancelled => AttemptDisposition::Cancelled { proof },
                    _ => AttemptDisposition::Failed {
                        reason: format!("{reason}; publication denied: {deny}"),
                    },
                },
                ReconcileOutcome::Uncertain { reason: r } => self.uncertain(&r),
                ReconcileOutcome::Orphan { reason: r } => self.uncertain(&r),
            },
            None => match outcome {
                FinalizeOutcome::Cancelled => AttemptDisposition::Cancelled { proof },
                FinalizeOutcome::TimedOut => AttemptDisposition::Failed {
                    reason: format!("{reason}; no publication was claimed for the expected output"),
                },
                FinalizeOutcome::DirectExit(_) => AttemptDisposition::Failed {
                    reason: "no process; no publication was claimed".to_string(),
                },
            },
        }
    }
}

impl AttemptControl for OwnedAttempt {
    fn identity(&self) -> &AttemptIdentity {
        OwnedAttempt::identity(self)
    }

    fn phase(&self) -> AttemptPhase {
        OwnedAttempt::phase(self)
    }

    fn request_cancel(&self) -> CancelRequest {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        // Already terminal: the cancel's meaning depends on what
        // the attempt became. A `Cancelled` attempt confirms the
        // cancel (the tree is proved dead). An `Uncertain` attempt
        // still accepts it (termination may still be in progress).
        // A `Succeeded` or `Failed` attempt is finished: the cancel
        // is stale — it never touched the attempt, so it must not
        // be reported as confirmed.
        if let Some(d) = &st.disposition {
            return match d {
                AttemptDisposition::Cancelled { .. } => CancelRequest::Confirmed,
                AttemptDisposition::Uncertain { .. } => {
                    st.cancel_requested = true;
                    CancelRequest::Accepted
                }
                _ => CancelRequest::Stale,
            };
        }
        // A finalize has already chosen the terminal outcome and
        // owns the transition: the cancel is too late to affect
        // it, so it is stale rather than falsely accepted.
        if st.completion_decided {
            return CancelRequest::Stale;
        }
        st.cancel_requested = true;
        match st.phase {
            AttemptPhase::Running => {
                if let Some(proc) = st.process.as_ref() {
                    // Initiate termination now; the finalize loop
                    // owns the blocking reap. An initiate error is
                    // not fatal — the reap's proof check decides.
                    let _ = proc.terminate_initiate();
                }
                st.phase = AttemptPhase::Terminating;
                self.changed.notify_all();
                CancelRequest::Accepted
            }
            // Reserved / Launching / Terminating: the flag is
            // recorded; the spawn's pre-spawn check and the
            // pre-resume predicate (or the finalize loop) observe
            // it. Nothing further to do under this lock.
            _ => {
                self.changed.notify_all();
                CancelRequest::Accepted
            }
        }
    }

    fn wait_terminal(&self, budget: Duration) -> Option<AttemptDisposition> {
        let deadline = Instant::now() + budget;
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(d) = &st.disposition {
                return Some(d.clone());
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return None;
            }
            let (next, timeout) = self
                .changed
                .wait_timeout(st, remaining)
                .unwrap_or_else(|e| e.into_inner());
            st = next;
            if timeout.timed_out() {
                return None;
            }
        }
    }

    fn shutdown(&self, budget: Duration) -> AttemptDisposition {
        self.request_cancel();
        // A reserved-never-spawned attempt cancels immediately:
        // no child exists, so there is nothing to wait for.
        if self.phase() == AttemptPhase::Reserved {
            return self.set_terminal(AttemptDisposition::Cancelled {
                proof: TreeZeroProof {
                    active_processes: 0,
                    job_signaled: true,
                    waited_ms: 0,
                },
            });
        }
        match self.wait_terminal(budget) {
            Some(d) => d,
            None => self.uncertain(&format!(
                "attempt did not reach a terminal state within {budget:?}"
            )),
        }
    }
}

// ---------------------------------------------------------------------------
// Unit tests (platform-independent contract; Windows behavior is
// covered by the W01–W10 integration battery on real Windows)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn test_identity() -> AttemptIdentity {
        AttemptIdentity::new("proj-test", "step-test", "att-test-001", "tok-test-001")
    }

    #[test]
    fn identity_key_is_project_and_step() {
        let id = test_identity();
        assert_eq!(id.key(), ("proj-test".to_string(), "step-test".to_string()));
        assert_eq!(id.attempt_id, "att-test-001");
        assert_eq!(id.request_token, "tok-test-001");
    }

    #[test]
    fn launch_spec_rejects_relative_program() {
        let spec = LaunchSpec::new(PathBuf::from("helper.exe"), vec![]);
        assert!(matches!(
            spec.validate(),
            Err(OwnedProcessError::InvalidSpec(_))
        ));
    }

    #[test]
    fn launch_spec_rejects_empty_args() {
        // Absolute program (via temp_dir, portable) so the failure
        // is genuinely about the empty argument, not the path.
        let spec = LaunchSpec::new(
            std::env::temp_dir().join("helper.exe"),
            vec![OsString::from("")],
        );
        assert!(matches!(
            spec.validate(),
            Err(OwnedProcessError::InvalidSpec(_))
        ));
    }

    #[test]
    fn launch_spec_accepts_absolute_program() {
        // temp_dir() is absolute on every platform; a Unix-style
        // "/abs/..." literal is NOT absolute on Windows (no drive
        // prefix), so it must not be used here.
        let program = std::env::temp_dir().join("helper.exe");
        let spec = LaunchSpec::new(
            program,
            vec![OsString::from("--mode"), OsString::from("sleep")],
        )
        .with_env(OsString::from("HELPER_MODE"), Some(OsString::from("ok")))
        .with_faults(LaunchFaults::none());
        assert!(spec.validate().is_ok());
        assert_eq!(spec.env.len(), 1);
    }

    #[test]
    fn quote_windows_arg_matches_frozen_rules() {
        assert_eq!(quote_windows_arg(OsStr::new("plain")), "plain");
        assert_eq!(quote_windows_arg(OsStr::new("a b")), "\"a b\"");
        // The frozen quoter only quotes when the arg contains a
        // space, tab, quote or control char; an empty arg stays empty.
        assert_eq!(quote_windows_arg(OsStr::new("")), "");
        assert_eq!(
            quote_windows_arg(OsStr::new("say \"hi\"")),
            "\"say \\\"hi\\\"\""
        );
        // No space/tab/quote/control: returned unchanged, even with a
        // trailing backslash (the quoter only doubles backslashes
        // inside quotes, and only quotes on a trigger char).
        assert_eq!(quote_windows_arg(OsStr::new("C:\\path\\")), "C:\\path\\");
        // With a space, the arg is quoted and the trailing backslash
        // is doubled so it cannot escape the closing quote.
        assert_eq!(
            quote_windows_arg(OsStr::new("C:\\my path\\")),
            "\"C:\\my path\\\\\""
        );
    }

    #[test]
    fn deadlines_for_tests_are_shorter_than_default() {
        let d = Deadlines::for_tests();
        assert!(d.total_upper_bound() < Deadlines::default().total_upper_bound());
        assert_eq!(d.attempt, Duration::from_secs(30));
        assert_eq!(d.reader_join, Duration::from_secs(2));
    }

    fn frame_bytes(lines: &[&str]) -> Vec<u8> {
        let mut v = Vec::new();
        for l in lines {
            v.extend_from_slice(l.as_bytes());
            v.push(b'\n');
        }
        v
    }

    #[test]
    fn extract_frame_accepts_single_frame() {
        let bytes = frame_bytes(&[
            "sidecar starting",
            "RESULT::att-test-001::{\"status\":\"ok\",\"job_id\":\"j1\"}",
            "sidecar done",
        ]);
        let frame = extract_result_frame(&bytes, "att-test-001").expect("one frame");
        assert!(frame.contains("\"status\":\"ok\""));
    }

    #[test]
    fn extract_frame_rejects_missing() {
        let bytes = frame_bytes(&["log only", "no frame here"]);
        assert!(matches!(
            extract_result_frame(&bytes, "att-test-001"),
            Err(FrameError::Missing(_))
        ));
    }

    #[test]
    fn extract_frame_rejects_duplicate() {
        let bytes = frame_bytes(&[
            "RESULT::att-test-001::{\"status\":\"ok\"}",
            "RESULT::att-test-001::{\"status\":\"failed\"}",
        ]);
        assert!(matches!(
            extract_result_frame(&bytes, "att-test-001"),
            Err(FrameError::Duplicate(_))
        ));
    }

    #[test]
    fn extract_frame_rejects_foreign() {
        let bytes = frame_bytes(&[
            "RESULT::att-other::{\"status\":\"ok\"}",
            "RESULT::att-test-001::{\"status\":\"ok\"}",
        ]);
        assert!(matches!(
            extract_result_frame(&bytes, "att-test-001"),
            Err(FrameError::Foreign(_))
        ));
    }

    #[test]
    fn extract_frame_rejects_unterminated_final_line() {
        let mut bytes = frame_bytes(&["log"]);
        bytes.extend_from_slice(b"RESULT::att-test-001::{\"status\":\"ok\"}");
        assert!(matches!(
            extract_result_frame(&bytes, "att-test-001"),
            Err(FrameError::Truncated(_))
        ));
    }

    #[test]
    fn extract_frame_rejects_malformed_json() {
        let bytes = frame_bytes(&["RESULT::att-test-001::{not json"]);
        assert!(matches!(
            extract_result_frame(&bytes, "att-test-001"),
            Err(FrameError::Malformed(_))
        ));
    }

    #[test]
    fn extract_frame_rejects_non_object_payload() {
        let bytes = frame_bytes(&["RESULT::att-test-001::[1,2,3]"]);
        assert!(matches!(
            extract_result_frame(&bytes, "att-test-001"),
            Err(FrameError::Malformed(_))
        ));
    }

    #[test]
    fn drain_stream_caps_log_and_retains_sentinel() {
        let dir = std::env::temp_dir();
        let path = dir.join("owned_process_drain_test.txt");
        {
            let mut f = std::fs::File::create(&path).expect("create temp file");
            f.write_all(b"RESULT::att-test-001::{\"status\":\"ok\"}\n")
                .expect("write frame");
            f.write_all(&vec![b'y'; MAX_CAPTURED_STREAM_BYTES + 4096])
                .expect("write padding");
        }
        let file = std::fs::File::open(&path).expect("open temp file");
        let outcome = drain_stream(file, true);
        assert_eq!(outcome.capped_log.len(), MAX_CAPTURED_STREAM_BYTES);
        assert!(outcome.log_truncated);
        assert!(outcome
            .retained_sentinel
            .starts_with(b"RESULT::att-test-001::"));
        assert!(!outcome.sentinel_overflow);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn drain_stream_flags_sentinel_overflow() {
        let mut data = Vec::new();
        for i in 0..(MAX_RETAINED_SENTINEL_LINES + 2) {
            data.extend_from_slice(
                format!("RESULT::att-test-001::{{\"n\":{i}}}\n").as_bytes(),
            );
        }
        let outcome = drain_stream(std::io::Cursor::new(data), true);
        assert!(outcome.sentinel_overflow);
    }

    #[test]
    fn join_bounded_times_out_and_succeeds() {
        let slow = std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(500));
            DrainOutcome::default()
        });
        assert!(join_bounded(slow, Duration::from_millis(10)).is_err());
        let fast = std::thread::spawn(DrainOutcome::default);
        assert!(join_bounded(fast, Duration::from_secs(5)).is_ok());
    }

    #[test]
    fn no_registry_proof_is_always_uncertain() {
        let r = NoRegistryProof;
        let out = r.reconcile(
            &test_identity(),
            &ExpectedOutput {
                output_path: PathBuf::from("/tmp/x.wav"),
                sha256: String::new(),
                presenter_id: "tyler".to_string(),
                kind: "pptx_step".to_string(),
            },
        );
        assert!(matches!(out, ReconcileOutcome::Uncertain { .. }));
    }

    #[test]
    fn attempt_record_round_trip() {
        let disp = AttemptDisposition::Succeeded {
            exit_code: 0,
            result_frame: "{\"status\":\"ok\"}".to_string(),
            publication_proof: "registry:row-1".to_string(),
            late_commit: false,
        };
        let record = AttemptRecord::from_disposition(
            &test_identity(),
            AttemptPhase::Reconciled,
            &disp,
        );
        assert_eq!(record.disposition, "succeeded");
        assert_eq!(record.publication_proof.as_deref(), Some("registry:row-1"));
        assert!(!record.late_commit, "a normal success is not a late commit");
        let json = serde_json::to_string(&record).expect("serialize record");
        let back: AttemptRecord = serde_json::from_str(&json).expect("deserialize record");
        assert_eq!(back.attempt_id, record.attempt_id);
        // Append + read back from a temp record dir.
        let dir = std::env::temp_dir().join("owned_process_records_test");
        let path = append_attempt_record(&dir, &record).expect("append record");
        let content = std::fs::read_to_string(&path).expect("read record");
        assert!(content.contains("att-test-001"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleanup_attempt_dir_removes_only_staging() {
        let root = std::env::temp_dir().join("owned_process_cleanup_test");
        let step = root.join("proj-test").join("step-test");
        std::fs::create_dir_all(&step).expect("create step dir");
        std::fs::write(step.join("att-test-001.partial"), b"x").unwrap();
        std::fs::write(step.join("att-test-001.wav"), b"take").unwrap();
        std::fs::write(step.join("att-other.tmp"), b"y").unwrap();
        let out = cleanup_attempt_dir(&root, "proj-test", "step-test", "att-test-001")
            .expect("cleanup");
        assert_eq!(out.removed.len(), 1);
        assert!(!step.join("att-test-001.partial").exists());
        assert!(step.join("att-test-001.wav").exists());
        assert!(step.join("att-other.tmp").exists());
        assert_eq!(out.preserved.len(), 2);
        let _ = std::fs::remove_dir_all(&root);
    }

    // FR1 P1.4 (phase 1): exact attempt-private inventory — only
    // `<attempt_id>.partial|.tmp|.stage` are removed; broader
    // prefixes are preserved, not deleted.
    #[test]
    fn fr1_cleanup_exact_inventory_preserves_lookalikes() {
        let root = std::env::temp_dir().join("owned_process_fr1_exact_test");
        let _ = std::fs::remove_dir_all(&root);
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

    // FR1 P1.4 (phase 1): a step dir that is a symlink to another
    // project's step dir inside the same root must be refused —
    // root containment alone does not prove canonical identity.
    // Unix-only here (no privilege needed for symlinks); the
    // Windows junction case is covered by the W-battery.
    #[test]
    #[cfg(unix)]
    fn fr1_cleanup_symlink_step_dir_is_refused() {
        let root = std::env::temp_dir().join("owned_process_fr1_alias_test");
        // A previous run may have left the dir behind (its own
        // assertion failed before the end-of-test cleanup).
        let _ = std::fs::remove_dir_all(&root);
        let real_step = root.join("proj-real").join("step-real");
        std::fs::create_dir_all(&real_step).expect("create real step dir");
        std::fs::write(real_step.join("att-test-001.partial"), b"x").expect("write file");
        let alias_step = root.join("proj-test").join("step-test");
        std::fs::create_dir_all(alias_step.parent().unwrap()).expect("create alias parent");
        std::os::unix::fs::symlink(&real_step, &alias_step).expect("create symlink");
        let out = cleanup_attempt_dir(&root, "proj-test", "step-test", "att-test-001");
        assert!(
            out.is_err(),
            "symlink alias to another project must be refused, got {out:?}"
        );
        assert!(
            real_step.join("att-test-001.partial").exists(),
            "aliased file must be untouched"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    // FR1 P1.4 (phase 1): a staging entry that is a symlink is
    // refused, never deleted.
    #[test]
    #[cfg(unix)]
    fn fr1_cleanup_symlink_entry_is_not_deleted() {
        let root = std::env::temp_dir().join("owned_process_fr1_link_test");
        let _ = std::fs::remove_dir_all(&root);
        let step = root.join("proj-test").join("step-test");
        std::fs::create_dir_all(&step).expect("create step dir");
        let target = root.join("elsewhere.bin");
        std::fs::write(&target, b"target").expect("write target");
        std::os::unix::fs::symlink(&target, &step.join("att-test-001.partial"))
            .expect("create symlink");
        let out = cleanup_attempt_dir(&root, "proj-test", "step-test", "att-test-001")
            .expect("cleanup");
        assert!(out.removed.is_empty(), "symlink entry must not be removed: {out:?}");
        assert_eq!(out.failed.len(), 1, "symlink entry must fail explicitly: {out:?}");
        assert!(target.exists(), "symlink target must be untouched");
        assert!(
            step.join("att-test-001.partial").exists(),
            "symlink entry itself must be untouched"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    #[cfg(not(windows))]
    fn launch_on_unsupported_platform_fails_clean() {
        let attempt = OwnedAttempt::launch(
            test_identity(),
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            Deadlines::for_tests(),
        );
        assert_eq!(attempt.phase(), AttemptPhase::Reconciled);
        assert!(matches!(
            attempt.disposition(),
            Some(AttemptDisposition::Failed { .. })
        ));
    }

    /// A fake control for registry behavior tests: a settable phase
    /// and identity, no OS handles.
    struct FakeControl {
        identity: AttemptIdentity,
        phase: Mutex<AttemptPhase>,
    }

    impl FakeControl {
        fn new(id: AttemptIdentity, phase: AttemptPhase) -> Arc<Self> {
            Arc::new(Self {
                identity: id,
                phase: Mutex::new(phase),
            })
        }
    }

    impl AttemptControl for FakeControl {
        fn identity(&self) -> &AttemptIdentity {
            &self.identity
        }

        fn phase(&self) -> AttemptPhase {
            *self.phase.lock().unwrap()
        }

        fn request_cancel(&self) -> CancelRequest {
            CancelRequest::Confirmed
        }

        fn wait_terminal(&self, _budget: Duration) -> Option<AttemptDisposition> {
            Some(AttemptDisposition::Failed {
                reason: "fake".to_string(),
            })
        }

        fn shutdown(&self, _budget: Duration) -> AttemptDisposition {
            AttemptDisposition::Failed {
                reason: "fake".to_string(),
            }
        }
    }

    #[test]
    fn registry_reserve_cancel_remove_round_trip() {
        let registry = AttemptRegistry::new();
        let control = FakeControl::new(test_identity(), AttemptPhase::Running);
        registry
            .reserve(Arc::clone(&control) as Arc<dyn AttemptControl>)
            .expect("first reserve");
        assert_eq!(registry.len(), 1);
        // Second reserve of the same key is rejected, never replacing.
        let dup = FakeControl::new(test_identity(), AttemptPhase::Running);
        assert!(matches!(
            registry.reserve(dup),
            Err(ReserveError::AlreadyRunning { .. })
        ));
        // Wrong attempt id is a stale no-op.
        assert_eq!(
            registry.cancel("proj-test", "step-test", "att-wrong"),
            CancelRequest::Stale
        );
        // Missing key is stale too.
        assert_eq!(
            registry.cancel("proj-test", "step-nope", "att-test-001"),
            CancelRequest::Stale
        );
        // Live attempts cannot be removed.
        assert!(!registry.remove_if_terminal("proj-test", "step-test", "att-test-001"));
        // Terminal attempts can.
        *control.phase.lock().unwrap() = AttemptPhase::Reconciled;
        assert!(registry.remove_if_terminal("proj-test", "step-test", "att-test-001"));
        assert!(registry.is_empty());
    }

    #[test]
    fn registry_uncertain_blocks_retry() {
        let registry = AttemptRegistry::new();
        let control = FakeControl::new(test_identity(), AttemptPhase::UncertainCleanup);
        registry.reserve(control).expect("reserve uncertain");
        assert!(registry.is_blocked("proj-test", "step-test"));
        let dup = FakeControl::new(test_identity(), AttemptPhase::Running);
        assert!(matches!(
            registry.reserve(dup),
            Err(ReserveError::BlockedUncertain { .. })
        ));
    }

    #[test]
    fn registry_shutdown_all_reports_dispositions() {
        let registry = AttemptRegistry::new();
        let c1 = FakeControl::new(
            AttemptIdentity::new("p", "s1", "a1", "t1"),
            AttemptPhase::Running,
        );
        let c2 = FakeControl::new(
            AttemptIdentity::new("p", "s2", "a2", "t2"),
            AttemptPhase::Running,
        );
        registry.reserve(c1).unwrap();
        registry.reserve(c2).unwrap();
        let out = registry.request_shutdown_all(Duration::from_secs(5));
        assert_eq!(out.len(), 2);
        assert!(out
            .iter()
            .all(|(_, d)| matches!(d, AttemptDisposition::Failed { .. })));
    }

    // ---- FR1 phase 2 (new APIs) -------------------------------------------

    /// A reader that yields its bytes and then fails: the drain must
    /// record the error, never treat it as a clean EOF.
    struct FailAfter {
        data: std::io::Cursor<Vec<u8>>,
        failed: bool,
    }

    impl std::io::Read for FailAfter {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.failed {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Other,
                    "test read failure",
                ));
            }
            let n = self.data.read(buf)?;
            if n == 0 {
                self.failed = true;
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Other,
                    "test read failure",
                ));
            }
            Ok(n)
        }
    }

    #[test]
    fn drain_stream_records_read_error() {
        let reader = FailAfter {
            data: std::io::Cursor::new(b"partial line\n".to_vec()),
            failed: false,
        };
        let outcome = drain_stream(reader, true);
        assert!(
            outcome.read_error.is_some(),
            "a read failure must be recorded, not treated as EOF: {outcome:?}"
        );
        assert!(outcome.read_error.unwrap().contains("test read failure"));
    }

    #[test]
    fn drain_stream_flags_oversized_sentinel_line() {
        // One RESULT line with a ~70KB payload: oversized, never a
        // valid frame — and never split into a false line start.
        let mut data = b"RESULT::att-test-001::{\"status\":\"ok\",\"pad\":\"".to_vec();
        data.extend(std::iter::repeat(b'x').take(70 * 1024));
        data.extend_from_slice(b"\"}\n");
        data.extend_from_slice(b"RESULT::att-test-001::{\"status\":\"ok\"}\n");
        let outcome = drain_stream(std::io::Cursor::new(data), true);
        assert!(outcome.sentinel_oversized, "oversized RESULT line: {outcome:?}");
        // The oversized line itself is never retained as a sentinel
        // candidate — only the valid frame after it is.
        assert_eq!(
            outcome.retained_sentinel,
            b"RESULT::att-test-001::{\"status\":\"ok\"}\n".to_vec(),
            "only the valid frame is retained: {outcome:?}"
        );
    }

    #[test]
    fn drain_stream_flags_truncated_sentinel() {
        let data = b"some log\nRESULT::att-test-001::{\"status\":\"ok\"}";
        let outcome = drain_stream(std::io::Cursor::new(data.to_vec()), true);
        assert!(
            outcome.sentinel_truncated,
            "unterminated RESULT line: {outcome:?}"
        );
        assert!(outcome.retained_sentinel.is_empty());
    }

    #[test]
    fn drain_stream_oversized_log_line_keeps_log_cap() {
        // One 1MB+ log line with no newline: it is not a sentinel,
        // so it fills the capped log progressively (old behavior
        // preserved) without creating a false line start.
        let data = vec![b'y'; MAX_CAPTURED_STREAM_BYTES + 4096];
        let outcome = drain_stream(std::io::Cursor::new(data), true);
        assert_eq!(outcome.capped_log.len(), MAX_CAPTURED_STREAM_BYTES);
        assert!(outcome.log_truncated);
        assert!(!outcome.sentinel_oversized, "a log line is not a sentinel");
        assert!(!outcome.sentinel_truncated, "a log line is not a sentinel");
    }

    #[test]
    fn reserve_then_spawn_split() {
        // Reserve alone spawns nothing and starts the clock.
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        assert_eq!(attempt.phase(), AttemptPhase::Reserved);
        assert!(attempt.disposition().is_none());
        attempt.spawn(LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]));
        // On this platform the launch is refused (no Windows job);
        // the attempt is terminal Failed, and a second spawn is a
        // no-op that changes nothing.
        assert_eq!(attempt.phase(), AttemptPhase::Reconciled);
        assert!(matches!(
            attempt.disposition(),
            Some(AttemptDisposition::Failed { .. })
        ));
        attempt.spawn(LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]));
        assert!(matches!(
            attempt.disposition(),
            Some(AttemptDisposition::Failed { .. })
        ));
    }

    #[test]
    fn prelaunch_cancel_never_spawns() {
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        assert_eq!(attempt.request_cancel(), CancelRequest::Accepted);
        attempt.spawn(LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]));
        // No child ever existed: Cancelled with the vacuous proof,
        // never a launch failure.
        assert!(matches!(
            attempt.disposition(),
            Some(AttemptDisposition::Cancelled { .. })
        ));
        assert_eq!(attempt.phase(), AttemptPhase::Reconciled);
    }

    #[test]
    fn cancel_after_failed_launch_is_stale() {
        // A finished attempt (here: launch refused on this
        // platform) takes no cancel: Stale, never Confirmed.
        let attempt = OwnedAttempt::launch(
            test_identity(),
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            Deadlines::for_tests(),
        );
        assert!(matches!(
            attempt.disposition(),
            Some(AttemptDisposition::Failed { .. })
        ));
        assert_eq!(attempt.request_cancel(), CancelRequest::Stale);
    }

    #[test]
    fn registry_closing_gate_rejects_new_reservations() {
        let registry = AttemptRegistry::new();
        let control = FakeControl::new(test_identity(), AttemptPhase::Running);
        registry.reserve(control).expect("first reserve");
        // Shutdown closes the gate even with a live attempt.
        let _ = registry.request_shutdown_all(Duration::from_secs(5));
        let dup = FakeControl::new(
            AttemptIdentity::new("p", "s9", "a9", "t9"),
            AttemptPhase::Running,
        );
        assert!(matches!(
            registry.reserve(dup),
            Err(ReserveError::ShutdownInProgress)
        ));
    }

    /// A fake control that records the order of cancel vs wait
    /// calls, to prove shutdown signals all before waiting any.
    struct OrderFake {
        identity: AttemptIdentity,
        log: Arc<Mutex<Vec<String>>>,
    }

    impl AttemptControl for OrderFake {
        fn identity(&self) -> &AttemptIdentity {
            &self.identity
        }

        fn phase(&self) -> AttemptPhase {
            AttemptPhase::Running
        }

        fn request_cancel(&self) -> CancelRequest {
            self.log
                .lock()
                .unwrap()
                .push(format!("cancel:{}", self.identity.attempt_id));
            CancelRequest::Accepted
        }

        fn wait_terminal(&self, _budget: Duration) -> Option<AttemptDisposition> {
            self.log
                .lock()
                .unwrap()
                .push(format!("wait:{}", self.identity.attempt_id));
            Some(AttemptDisposition::Failed {
                reason: "fake".to_string(),
            })
        }

        fn shutdown(&self, _budget: Duration) -> AttemptDisposition {
            self.log
                .lock()
                .unwrap()
                .push(format!("shutdown:{}", self.identity.attempt_id));
            AttemptDisposition::Failed {
                reason: "fake".to_string(),
            }
        }
    }

    #[test]
    fn registry_shutdown_cancels_all_before_waiting() {
        let registry = AttemptRegistry::new();
        let log = Arc::new(Mutex::new(Vec::<String>::new()));
        for (step, att) in [("s1", "a1"), ("s2", "a2"), ("s3", "a3")] {
            let fake = Arc::new(OrderFake {
                identity: AttemptIdentity::new("p", step, att, "t"),
                log: Arc::clone(&log),
            });
            registry.reserve(fake).unwrap();
        }
        let out = registry.request_shutdown_all(Duration::from_secs(5));
        assert_eq!(out.len(), 3);
        let events = log.lock().unwrap().clone();
        // Every cancel precedes every shutdown/wait: no sequential
        // cancel+wait per attempt.
        let first_wait = events
            .iter()
            .position(|e| e.starts_with("shutdown:") || e.starts_with("wait:"))
            .unwrap();
        assert!(
            events[..first_wait].iter().all(|e| e.starts_with("cancel:")),
            "all cancels must precede all shutdowns: {events:?}"
        );
        assert_eq!(events.iter().filter(|e| e.starts_with("cancel:")).count(), 3);
    }

    #[test]
    fn set_terminal_writes_record_and_reports_cleanup() {
        // A launch refused on this platform still writes its
        // record through the terminal path (the wiring, not just
        // the helper). No child spawned, so no cleanup runs.
        let dir = std::env::temp_dir().join("owned_process_fr1_records_test");
        let _ = std::fs::remove_dir_all(&dir);
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        attempt.set_record_dir(dir.clone());
        attempt.set_cache_root(std::env::temp_dir().join("owned_process_fr1_cache_test"));
        attempt.spawn(LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]));
        let path = attempt
            .last_record_path()
            .expect("record must be written by set_terminal");
        assert!(path.exists(), "record file must exist: {path:?}");
        let (records, warnings) = load_attempt_records(&dir);
        assert!(warnings.is_empty(), "no warnings expected: {warnings:?}");
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].disposition, "failed");
        assert_eq!(records[0].attempt_id, "att-test-001");
        assert!(
            attempt.last_cleanup().is_none(),
            "no child spawned, so no cleanup runs"
        );
        assert!(attempt.last_record_error().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_attempt_records_round_trip_and_warnings() {
        let dir = std::env::temp_dir().join("owned_process_fr1_load_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let late = AttemptDisposition::Succeeded {
            exit_code: 0,
            result_frame: "{}".to_string(),
            publication_proof: "registry:row-9".to_string(),
            late_commit: true,
        };
        let rec1 = AttemptRecord::from_disposition(
            &test_identity(),
            AttemptPhase::Reconciled,
            &late,
        );
        append_attempt_record(&dir, &rec1).unwrap();
        let unc = AttemptDisposition::Uncertain {
            reason: "tree unproved".to_string(),
            proof_reference: "attempt:att-test-001".to_string(),
        };
        let rec2 = AttemptRecord::from_disposition(
            &test_identity(),
            AttemptPhase::UncertainCleanup,
            &unc,
        );
        append_attempt_record(&dir, &rec2).unwrap();
        // A malformed line in a second file must not hide the rest.
        std::fs::write(dir.join("att-other.jsonl"), "{not json\n").unwrap();
        let (records, warnings) = load_attempt_records(&dir);
        assert_eq!(records.len(), 2, "both valid records load: {records:?}");
        assert!(records[0].late_commit, "late-commit provenance survives");
        assert_eq!(records[1].disposition, "uncertain");
        assert_eq!(warnings.len(), 1, "one malformed line warned: {warnings:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn attempt_record_late_commit_defaults_false() {
        // Records written before the late_commit field existed
        // still parse, defaulting to a normal success.
        let json = r#"{"project_id":"p","step_id":"s","attempt_id":"a","request_token":"t","phase":"Reconciled","disposition":"succeeded","reason":"","publication_proof":"x","recorded_unix_secs":0}"#;
        let back: AttemptRecord = serde_json::from_str(json).expect("old record parses");
        assert!(!back.late_commit);
    }
}
