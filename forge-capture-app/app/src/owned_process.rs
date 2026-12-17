//! Owned Windows process lifecycle — Job Object ownership for Capture.
//!
//! ## Test-only surface (FR21)
//!
//! The fault-injection setters, the liveness overrides, the store-lock
//! probe, and the `set_fail_proof` / `from_test_child` helpers are
//! test-only, but they are used by the binary crate's tests, so a bare
//! `#[cfg(test)]` does not reach them: `cfg(test)` is only active when
//! this library crate itself is the test target, and the binary crate's
//! test build compiles this crate as an ordinary dependency. Those items
//! are therefore gated on `#[cfg(any(test, feature = "test-support"))]`
//! instead. The feature is enabled only by passing
//! `--features forge-capture-app/test-support` to `cargo test`; it is
//! never enabled for release builds, so none of this surface compiles
//! into the shipped binary.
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

/// One component of an attempt identity (a project id, a step id, or
/// an attempt id) is valid only as a single path component: non-empty,
/// not exactly `.` or `..`, and containing no path separator. The
/// same rule guards record filenames and staging paths, so two
/// different identities can never alias to the same file.
fn valid_id_component(value: &str) -> bool {
    !value.is_empty()
        && value != "."
        && value != ".."
        && !value.contains('/')
        && !value.contains('\\')
}

/// One per-stage floor bound for the bounded post-run teardown
/// allowance (FR12; the 5 s bound FR10/FR11 already use for the
/// kill/reap and DirectExit budgets). Each terminal-proof stage
/// that runs after the dispatch deadline is exhausted gets at
/// most the smaller of its configured budget and this floor — so
/// the whole terminal sequence (drain, terminate, reader join,
/// reconcile, commit) can overrun the dispatch deadline by at
/// most the sum of the stage floors, never without bound.
const TEARDOWN_STAGE_FLOOR: Duration = Duration::from_secs(5);

/// Budgets for one attempt. A single shared absolute deadline — the
/// dispatch deadline (`reserved_at + attempt`, default 180 s, the
/// synthesis policy) — bounds the run: launch, the child's run,
/// and every terminal stage draw from the remaining dispatch
/// budget while it lasts. Once it is exhausted, the terminal
/// stages that must still prove the outcome (terminate, drain,
/// reader join, reconcile, commit) draw from one bounded
/// post-run teardown allowance instead — the sum of the
/// per-stage floors ([`Deadlines::teardown_allowance`], FR12) —
/// never from fresh per-stage budgets. The total worst-case wall
/// time for one attempt is therefore bounded by `attempt` plus
/// that allowance (plus the small, bounded record/cleanup tail
/// that runs after the terminal decision).
/// Tests use injectable shortened budgets via
/// [`Deadlines::for_tests`] and never change the production timeout.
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

    /// The bounded post-run teardown allowance (FR12): the sum
    /// of the per-stage floors — drain, terminate, reader join,
    /// and reconcile ([`RECONCILE_BUDGET`]) — each capped at
    /// [`TEARDOWN_STAGE_FLOOR`]. This is the total wall time
    /// the terminal-proof sequence may spend past the dispatch
    /// deadline, shared across its stages: a stage that runs
    /// after the deadline is exhausted draws from what is left
    /// of this window, so the run cannot outlive the dispatch
    /// deadline plus this allowance. Test deadlines: 2 + 5 + 2
    /// + 5 = 14 s; production defaults: 5 + 5 + 5 + 5 = 20 s.
    pub fn teardown_allowance(&self) -> Duration {
        self.drain.min(TEARDOWN_STAGE_FLOOR)
            + self.terminate.min(TEARDOWN_STAGE_FLOOR)
            + self.reader_join.min(TEARDOWN_STAGE_FLOOR)
            + RECONCILE_BUDGET.min(TEARDOWN_STAGE_FLOOR)
    }

    /// The documented total upper bound for one attempt's wall time:
    /// the dispatch deadline plus the bounded post-run teardown
    /// allowance (FR12). Every terminal stage draws from the
    /// remaining dispatch budget while it lasts and from the
    /// teardown allowance after it, so the run cannot outlive
    /// this sum (apart from the small bounded record/cleanup
    /// tail).
    pub fn total_upper_bound(&self) -> Duration {
        self.attempt + self.teardown_allowance()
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
/// proof on its own. (Serde: stored in [`ReconciliationEvidence`], so
/// a reconciliation's tree proof survives a restart.)
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct TreeZeroProof {
    active_processes: u32,
    job_signaled: bool,
    waited_ms: u64,
}

impl TreeZeroProof {
    /// Read-only accessors (FR7 P1.1): the fields are private so
    /// no caller can fabricate a proof by assigning them; a proof
    /// is only built from an actual job query.
    pub fn active_processes(&self) -> u32 {
        self.active_processes
    }

    pub fn job_signaled(&self) -> bool {
        self.job_signaled
    }

    pub fn waited_ms(&self) -> u64 {
        self.waited_ms
    }
}

/// Typed verified evidence for a reconciliation (FR6 P1.1): a
/// reconciled record is only proof when it carries ALL of this —
/// a digest of a record with an arbitrary reference string is not
/// proof that the tree, readers, publication, and cleanup were
/// actually reconciled. `is_verified` enforces every field:
/// the tree must be proved zero (0 active processes, job
/// signaled), the readers must be drained, the publication must
/// be `Confirmed` or `Denied` (positively verified absence — never
/// `Uncertain` or `Orphan`), the cleanup must be verified, and
/// the reference must be non-empty. `reference` is descriptive
/// only (a ticket, a runbook step, a registry proof reference);
/// it never substitutes for the typed fields.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ReconciliationEvidence {
    tree_zero: TreeZeroProof,
    readers_drained: bool,
    publication: ReconcileOutcome,
    cleanup_verified: bool,
    reference: String,
}

impl ReconciliationEvidence {
    /// Read-only accessors (FR7 P1.1): the fields are private so
    /// no caller can fabricate evidence by assigning them.
    /// Evidence only arrives deserialized from the store (where
    /// it was written by a verified operation) or, in tests, from
    /// the test-only constructors below.
    pub fn tree_zero(&self) -> TreeZeroProof {
        self.tree_zero
    }

    pub fn readers_drained(&self) -> bool {
        self.readers_drained
    }

    pub fn publication(&self) -> &ReconcileOutcome {
        &self.publication
    }

    pub fn cleanup_verified(&self) -> bool {
        self.cleanup_verified
    }

    pub fn reference(&self) -> &str {
        &self.reference
    }

    /// A fully proved reconciliation: tree zero, readers drained,
    /// publication confirmed by the registry, cleanup verified.
    /// Test-only (FR7 P1.1): production code has no constructor
    /// that manufactures evidence from an arbitrary reference —
    /// evidence only arrives deserialized from the store, where
    /// it was written by actual verified operations. Recovery
    /// stays HOLD until a real proof path exists.
    #[cfg(test)]
    pub fn verified(reference: &str) -> Self {
        Self {
            tree_zero: TreeZeroProof {
                active_processes: 0,
                job_signaled: true,
                waited_ms: 0,
            },
            readers_drained: true,
            publication: ReconcileOutcome::Confirmed {
                publication_proof: format!("reconciled:{reference}"),
            },
            cleanup_verified: true,
            reference: reference.to_string(),
        }
    }

    /// An unproved reconciliation: no typed proof at all. It
    /// exists so tests (and callers) can name the failure mode
    /// explicitly instead of passing an arbitrary string.
    /// Test-only (FR7 P1.1), like `verified` above.
    #[cfg(test)]
    pub fn unproved(reference: &str) -> Self {
        Self {
            tree_zero: TreeZeroProof {
                active_processes: 0,
                job_signaled: false,
                waited_ms: 0,
            },
            readers_drained: false,
            publication: ReconcileOutcome::Uncertain {
                reason: "no publication evidence".to_string(),
            },
            cleanup_verified: false,
            reference: reference.to_string(),
        }
    }

    /// True only when every typed proof holds. Any single gap —
    /// an unproved tree, undrained readers, an unresolved
    /// publication, an unverified cleanup, an empty reference —
    /// is not evidence.
    pub fn is_verified(&self) -> bool {
        self.tree_zero.active_processes == 0
            && self.tree_zero.job_signaled
            && self.readers_drained
            && matches!(
                self.publication,
                ReconcileOutcome::Confirmed { .. } | ReconcileOutcome::Denied { .. }
            )
            && self.cleanup_verified
            && !self.reference.trim().is_empty()
    }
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
    /// FR6 P1.3 — return-only outcome: the bounded caller returned
    /// within its bound while the worker still owns completion.
    /// It is NEVER stored as a disposition and NEVER written to the
    /// record store (`from_disposition` /
    /// `record_matches_disposition` treat it as unreachable): the
    /// worker retains the `terminal_installing` claim and completes
    /// the durable commit when the stall clears, and the key stays
    /// blocked for retry in the meantime. A caller that receives
    /// `Pending` must not treat the attempt as decided.
    Pending,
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
/// output as a success. (Serde: stored in [`ReconciliationEvidence`],
/// so a reconciliation's publication proof survives a restart.)
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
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
    /// True when the attempt is terminal AND no terminal installer
    /// is still in flight: the disposition is final, the durable
    /// record is written, and no worker can still publish a
    /// different disposition. A release or a retry may only proceed
    /// on a settled attempt. The default reads the disposition
    /// with a zero budget; controls with an in-flight installer
    /// (see [`OwnedAttempt::is_settled`]) override it.
    fn is_settled(&self) -> bool {
        self.wait_terminal(Duration::ZERO).is_some()
    }
    /// Orderly shutdown: request cancel, then wait (bounded) for a
    /// terminal disposition. Returns the disposition, or `Uncertain`
    /// when the budget expires with the tree unproved.
    fn shutdown(&self, budget: Duration) -> AttemptDisposition;
    /// The exact control instance (FR4 P1.1): a unique id assigned
    /// when the attempt was created, so a launch permit can be
    /// bound to this control and no other. Two distinct controls
    /// carrying the same identity (project/step/attempt/token) have
    /// different instance ids; a permit issued for one never
    /// launches the other. Defaults to 0 (fakes, which never hold
    /// a permit).
    fn instance_id(&self) -> u64 {
        0
    }
    /// Bind the expected output into this control at permit
    /// issuance (FR4 P1.1): the expected output, request token and
    /// canonical durable store must be bound before the
    /// reservation becomes visible, so a later caller cannot
    /// substitute a different identity. Idempotent when the
    /// attempt is still Reserved and already bound to the equal
    /// expected; an error otherwise (a different expected is
    /// already bound, or the attempt already spawned). The
    /// default refuses (fakes never hold a permit).
    fn bind_expected(&self, _expected: &ExpectedOutput) -> Result<(), String> {
        Err("this control cannot bind an expected output".to_string())
    }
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
    /// The control passed to `reserve` is not in the `Reserved`
    /// phase: it already spawned (or already reached a terminal
    /// state), so registering it would put an already-running child
    /// behind a fresh reservation. Reserve-before-spawn is enforced
    /// here, not by caller convention.
    NotReservable {
        /// The phase the control was actually in.
        phase: AttemptPhase,
    },
    /// The durable record store is unavailable (unreadable or
    /// malformed state was found at restart). No new reservation
    /// may proceed until the store is reconciled and the flag is
    /// cleared with [`AttemptRegistry::clear_record_store_unavailable`].
    RecordStoreUnavailable {
        reason: String,
    },
    /// A launch permit was requested for an attempt the registry
    /// never registered: no reservation exists for this identity,
    /// so no permit can be issued and nothing may spawn under it.
    NotRegistered {
        project_id: String,
        step_id: String,
        attempt_id: String,
    },
    /// Binding the expected output, request token or canonical
    /// durable store to the reservation failed (FR4 P1.1): the
    /// permit could not be bound to the live reservation, so no
    /// permit is issued and nothing may spawn under it.
    BindingFailed {
        reason: String,
    },
}

impl std::fmt::Display for ReserveError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ReserveError::AlreadyRunning {
                project_id,
                step_id,
            } => write!(
                f,
                "attempt already running for {project_id}/{step_id}"
            ),
            ReserveError::BlockedUncertain {
                project_id,
                step_id,
                proof_reference,
            } => write!(
                f,
                "attempt blocked by an uncertain attempt for {project_id}/{step_id} (proof {proof_reference})"
            ),
            ReserveError::ShutdownInProgress => {
                write!(f, "registry is closing down; no new reservation")
            }
            ReserveError::NotReservable { phase } => {
                write!(f, "control is not reservable (phase {phase:?})")
            }
            ReserveError::RecordStoreUnavailable { reason } => {
                write!(f, "record store unavailable: {reason}")
            }
            ReserveError::NotRegistered {
                project_id,
                step_id,
                attempt_id,
            } => write!(
                f,
                "attempt {attempt_id} for {project_id}/{step_id} was never registered with the registry"
            ),
            ReserveError::BindingFailed { reason } => {
                write!(f, "launch permit binding failed: {reason}")
            }
        }
    }
}

/// The single-use gate of a launch permit (FR4 P1.1). A permit
/// is consumed exactly once, atomically, under the live registry
/// gate: `try_consume` moves the state 0 (live) -> 1 (consumed)
/// by compare-and-swap, so a second spawn with the same permit —
/// or with a second permit issued for the same reservation —
/// fails. `invalidate` moves 0 -> 2 (invalidated) only while the
/// permit is still live: removal, release and shutdown all
/// invalidate outstanding permits, so a stale or replayed permit
/// can never launch after its reservation is gone. A permit
/// already consumed stays consumed; a permit already
/// invalidated stays invalidated. The `generation` is the
/// reservation generation the permit was issued for (bumped on
/// every re-reservation of the key), so a permit issued for an
/// earlier reservation is stale after re-registration. It is
/// binding evidence, read by tests to prove two permits share
/// one gate for one reservation.
#[derive(Debug)]
struct PermitGate {
    state: std::sync::atomic::AtomicU64,
    #[allow(dead_code)]
    generation: u64,
}

impl PermitGate {
    fn new(generation: u64) -> Self {
        Self {
            state: std::sync::atomic::AtomicU64::new(0),
            generation,
        }
    }

    /// Atomically consume this permit exactly once. True only
    /// for the first caller; every later caller (replay, second
    /// permit for the same reservation) gets false.
    fn try_consume(&self) -> bool {
        self.state
            .compare_exchange(
                0,
                1,
                std::sync::atomic::Ordering::AcqRel,
                std::sync::atomic::Ordering::Relaxed,
            )
            .is_ok()
    }

    /// Invalidate this permit while it is still live (removal,
    /// release, shutdown). A consumed permit is already spent and
    /// stays consumed.
    fn invalidate(&self) {
        let _ = self.state.compare_exchange(
            0,
            2,
            std::sync::atomic::Ordering::AcqRel,
            std::sync::atomic::Ordering::Relaxed,
        );
    }
}

/// A registry-issued permit to launch one registered attempt.
/// Only [`AttemptRegistry::issue_launch_permit`] constructs one,
/// and only for an attempt the registry currently governs in the
/// Reserved phase. The fields are private and the type is not
/// Clone: a permit is a capability, not a value — it can only be
/// obtained from the registry for the exact identity it names, and
/// it is consumed by moving it into
/// [`OwnedAttempt::spawn_with`]. A rejected or never-registered
/// attempt has no permit, so it cannot spawn under the synthesis
/// path at all. The unforgeability is the private fields plus
/// registry-only construction: no caller can build a permit for
/// an identity the registry did not issue it for, and
/// [`OwnedAttempt::spawn_with`] checks the permit's identity
/// against the attempt before any child exists.
///
/// FR4 P1.1 — the permit is bound to the live reservation, not
/// just to the identity strings: the full request token, the
/// exact control instance id, the reservation generation, the
/// expected output and the canonical durable store are all
/// carried, and the shared single-use gate is consumed exactly
/// once. Two distinct controls with the same identity, a
/// duplicate issuance, a stale permit after removal or
/// re-registration, a wrong request token or store, and a
/// shutdown race all fail at `spawn_with`, before any child
/// exists. The expected output is bound at issuance, so a
/// `spawn_with` with `expected: None` can no longer bypass the
/// synthesis storage gate.
#[derive(Debug)]
pub struct LaunchPermit {
    key: (String, String),
    attempt_id: String,
    request_token: String,
    instance_id: u64,
    expected: ExpectedOutput,
    canonical_store: PathBuf,
    gate: std::sync::Arc<PermitGate>,
}

/// A rejected launch authorization (FR5 P1.1). A refusal is typed
/// and non-mutating: it never changes the attempt, its records,
/// its cleanup, or its disposition, and it never spends the
/// single-use gate — only the legitimate launch owner (the holder
/// of the live gate, spawning a `Reserved` attempt through its
/// permit) may terminalize the attempt. A refused spawn leaves the
/// attempt `Reserved` (or in whatever phase it already had), so
/// the legitimate launch can still proceed afterwards.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpawnRefusal {
    /// The single-use gate was already consumed or invalidated
    /// (replay, duplicate issuance, shutdown, removal).
    PermitConsumed,
    /// The permit belongs to a different attempt identity
    /// (project/step/attempt/request token).
    WrongIdentity,
    /// The permit belongs to a different attempt instance (a
    /// distinct control carrying the same identity).
    WrongInstance,
    /// The permit's expected output does not match the expected
    /// output the spawn was called with.
    WrongExpected,
    /// A synthesis spawn with a launch permit requires an
    /// expected output, and none was supplied.
    MissingExpected,
    /// The permit's durable record store does not match the
    /// attempt's record directory.
    WrongStore,
    /// The attempt carries a bound expected output and must spawn
    /// through its launch permit; the non-synthesis convenience
    /// cannot launch it.
    PermitRequired,
    /// A synthesis spawn was called with an expected output but
    /// no launch permit. Unreachable through the public API
    /// (`spawn_with` always takes a permit); a programming error,
    /// not a launch.
    MissingPermit,
    /// The attempt is not in a phase that can spawn (already
    /// launched, or already terminal).
    NotSpawnable { phase: AttemptPhase },
}

/// A proof-bound durable reconciliation successor. Only
/// [`AttemptRegistry::verify_reconciliation_successor`] constructs
/// one, and only after re-reading the durable store and finding a
/// `reconciled` record that is still the latest for the exact
/// identity (project/step/attempt/request token) with the exact
/// reference. It is the only proof
/// [`AttemptRegistry::release_blocked`] accepts: a release is
/// bound to this exact durable record, not to an arbitrary
/// authorization string. All fields are private; the struct is
/// not Clone, so a successor cannot be duplicated into a second
/// release.
///
/// FR5 P1.2 — the proof binds the exact record, not just its
/// disposition and reference: `generation` and `record_digest`
/// (the stable FNV-1a digest of the record's canonical JSON)
/// are captured at verification, and
/// [`AttemptRegistry::release_blocked`] re-reads the store and
/// re-verifies them. A same-second same-reference replacement
/// (a different record at the same generation, or the same
/// generation with different content) fails the release — the
/// successor proves the exact record the operator verified,
/// never a lookalike.
#[derive(Debug)]
pub struct ReconciliationSuccessor {
    project_id: String,
    step_id: String,
    attempt_id: String,
    request_token: String,
    reference: String,
    record_path: PathBuf,
    recorded_unix_secs: u64,
    /// The generation of the reconciled record this successor
    /// proves (FR5 P1.2).
    generation: u64,
    /// The stable digest of that exact record (FR5 P1.2).
    record_digest: String,
    /// The typed verified evidence stored on that record (FR6
    /// P1.1): the release re-verifies the stored evidence
    /// equals this exactly, so a successor cannot release on a
    /// record whose proof was replaced or stripped.
    evidence: ReconciliationEvidence,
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
///
/// `reserve` is the permit: it only accepts a control still in the
/// `Reserved` phase, so an already-spawned control can never be
/// registered, and a reservation can never be taken out after the
/// child exists. The registry is also the restart gate:
/// [`AttemptRegistry::restore_blocked`] loads the durable record
/// store and blocks every key whose latest record is unresolved;
/// when the store itself is unreadable or malformed, the registry
/// is poisoned and every reservation fails until an operator
/// reconciles the store explicitly.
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
    /// Set when [`AttemptRegistry::restore_blocked`] finds the
    /// record store unreadable or malformed. While set, every
    /// reservation fails with
    /// [`ReserveError::RecordStoreUnavailable`]; it is cleared only
    /// by an explicit operator reconciliation (see
    /// [`AttemptRegistry::clear_record_store_unavailable`]).
    records_unavailable: Option<String>,
    /// True once [`AttemptRegistry::restore_blocked`] has run
    /// (including the fresh-store case). Startup restore is
    /// mandatory before any reservation: a reservation before
    /// restore would let a retry run under a key a crashed attempt
    /// still blocks. Set on every `restore_blocked` call.
    restore_done: bool,
    /// Keys whose durable store holds more than one unresolved
    /// attempt. A poisoned key rejects every reservation with
    /// [`ReserveError::RecordStoreUnavailable`] (carrying this
    /// reason) until an operator reconciles the store and clears
    /// it with [`AttemptRegistry::clear_poisoned_key`]. Re-running
    /// restore never clears a poison; only the explicit clear
    /// does. Other keys are unaffected.
    poisoned_keys: HashMap<(String, String), String>,
    /// Launch permits issued per key (FR4 P1.1): the shared
    /// single-use gate for the key's current reservation. A
    /// duplicate issuance for the same reservation returns a
    /// permit bound to the SAME gate, so the second permit cannot
    /// launch after the first is consumed. The gate is removed
    /// and invalidated when its key leaves the registry (removal,
    /// release, shutdown), so a stale permit can never launch.
    /// See [`AttemptRegistry::issue_launch_permit`].
    permits: HashMap<(String, String), Arc<PermitGate>>,
    /// Reservation generation per key (FR4 P1.1): bumped on every
    /// reservation of the key, carried on the permit gate, so a
    /// permit issued for an earlier reservation is stale after
    /// re-registration.
    generations: HashMap<(String, String), u64>,
    /// The registry's ONE canonical durable record store (FR4
    /// P1.2): bound once — by an explicit
    /// [`AttemptRegistry::bind_record_store`] or by the first
    /// [`AttemptRegistry::restore_blocked`] — and immutable
    /// afterwards. Every reconcile, release and restore reads
    /// this store and no other: a caller-selected directory can
    /// never release a real blocked attempt. `None` until bound.
    canonical_store: Option<PathBuf>,
}

impl AttemptRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Reserve a key for a new attempt. Fails when the key is already
    /// owned (running or uncertain), when the record store is
    /// unavailable, and when the registry is closing down. The
    /// registry never replaces an existing attempt. Reserve BEFORE
    /// spawning (see the reserve-before-launch sequence on
    /// [`AttemptRegistry`]): the attempt passed here must still be
    /// in the `Reserved` phase — an already-spawned control is
    /// rejected outright, so a reservation can never be taken out
    /// after the child exists.
    ///
    /// Gate order: startup restore must have run first (a
    /// reservation before restore could retry under a key a
    /// crashed attempt still blocks), then the global store poison,
    /// then shutdown, then the per-key poison, then the canonical
    /// store must be bound (FR4 P1.1: the expected output,
    /// request token and durable store are bound before the
    /// reservation becomes visible), then the phase check, then
    /// the existing-entry check. A successful reservation bumps
    /// the key's generation, so a permit issued for an earlier
    /// reservation is stale after re-registration.
    pub fn reserve(
        &self,
        control: Arc<dyn AttemptControl>,
    ) -> Result<(), ReserveError> {
        let key = control.identity().key();
        let mut guard = self.inner.lock().unwrap();
        if !guard.restore_done {
            return Err(ReserveError::RecordStoreUnavailable {
                reason: "startup restore has not run; call restore_blocked before reserving"
                    .to_string(),
            });
        }
        if let Some(reason) = &guard.records_unavailable {
            return Err(ReserveError::RecordStoreUnavailable {
                reason: reason.clone(),
            });
        }
        if guard.closing {
            return Err(ReserveError::ShutdownInProgress);
        }
        if let Some(reason) = guard.poisoned_keys.get(&key) {
            return Err(ReserveError::RecordStoreUnavailable {
                reason: reason.clone(),
            });
        }
        if guard.canonical_store.is_none() {
            return Err(ReserveError::RecordStoreUnavailable {
                reason: "record store is not bound; call bind_record_store before reserving"
                    .to_string(),
            });
        }
        if control.phase() != AttemptPhase::Reserved {
            return Err(ReserveError::NotReservable {
                phase: control.phase(),
            });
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
        let generation = guard.generations.get(&key).copied().unwrap_or(0) + 1;
        guard.generations.insert(key.clone(), generation);
        guard.map.insert(key, control);
        Ok(())
    }

    /// Bind the registry to its ONE canonical durable record
    /// store (FR4 P1.2). Idempotent for the same store; a
    /// different store is refused — the binding is immutable once
    /// set, so no caller can re-point the registry at another
    /// directory and release a real blocked attempt from it. The
    /// first [`AttemptRegistry::restore_blocked`] binds
    /// implicitly, so a registry that only ever restores needs no
    /// explicit bind; the synthesis path binds explicitly before
    /// reserving, so the store is bound before the reservation
    /// becomes visible.
    pub fn bind_record_store(&self, dir: PathBuf) -> Result<(), String> {
        let mut guard = self.inner.lock().unwrap();
        match &guard.canonical_store {
            None => {
                guard.canonical_store = Some(dir);
                Ok(())
            }
            Some(bound) if same_store_path(bound, &dir) => Ok(()),
            Some(bound) => Err(format!(
                "record store {} does not match the registry's canonical store {}; the binding is immutable",
                dir.display(),
                bound.display()
            )),
        }
    }

    /// The registry's canonical durable record store, if bound.
    pub fn canonical_store(&self) -> Option<PathBuf> {
        self.inner.lock().unwrap().canonical_store.clone()
    }

    /// Issue the launch permit for one registered attempt. Only a
    /// permit issued here — for the exact identity the registry
    /// governs, in the Reserved phase — lets the synthesis path
    /// spawn: [`OwnedAttempt::spawn_with`] requires the permit, so
    /// a rejected or never-registered attempt cannot spawn. The
    /// issue is idempotent for the same key, attempt id and
    /// expected output (a permit bound to the same single-use
    /// gate is returned); a permit for a different attempt, a
    /// never-registered attempt, a poisoned key, or a closing
    /// registry is refused.
    ///
    /// FR4 P1.1 — the permit is bound to the LIVE reservation:
    /// the full request token, the exact control instance id,
    /// the reservation generation, the expected output and the
    /// canonical durable store are all bound at issuance, and
    /// the expected output is bound into the control itself
    /// (so a pre-spawn finalize reconciles against it, and a
    /// later caller cannot substitute a different identity).
    /// A duplicate issuance returns a permit bound to the SAME
    /// gate, so the second permit cannot launch after the first
    /// is consumed; a different expected output is refused.
    pub fn issue_launch_permit(
        &self,
        identity: &AttemptIdentity,
        expected: &ExpectedOutput,
    ) -> Result<LaunchPermit, ReserveError> {
        let key = identity.key();
        let mut guard = self.inner.lock().unwrap();
        if !guard.restore_done {
            return Err(ReserveError::RecordStoreUnavailable {
                reason: "startup restore has not run; call restore_blocked before issuing a launch permit"
                    .to_string(),
            });
        }
        if let Some(reason) = &guard.records_unavailable {
            return Err(ReserveError::RecordStoreUnavailable {
                reason: reason.clone(),
            });
        }
        if guard.closing {
            return Err(ReserveError::ShutdownInProgress);
        }
        if let Some(reason) = guard.poisoned_keys.get(&key) {
            return Err(ReserveError::RecordStoreUnavailable {
                reason: reason.clone(),
            });
        }
        let Some(canonical_store) = guard.canonical_store.clone() else {
            return Err(ReserveError::RecordStoreUnavailable {
                reason: "record store is not bound; call bind_record_store before issuing a launch permit"
                    .to_string(),
            });
        };
        let Some(existing) = guard.map.get(&key).cloned() else {
            return Err(ReserveError::NotRegistered {
                project_id: key.0,
                step_id: key.1,
                attempt_id: identity.attempt_id.clone(),
            });
        };
        if existing.identity().attempt_id != identity.attempt_id {
            return Err(ReserveError::AlreadyRunning {
                project_id: key.0,
                step_id: key.1,
            });
        }
        if existing.identity().request_token != identity.request_token {
            return Err(ReserveError::BindingFailed {
                reason: format!(
                    "launch permit request token for {}/{} does not match the registered attempt",
                    key.0, key.1
                ),
            });
        }
        if existing.phase() != AttemptPhase::Reserved {
            return Err(ReserveError::NotReservable {
                phase: existing.phase(),
            });
        }
        // Bind the expected output into the control before the
        // reservation becomes visible through the permit: the
        // bound identity is the authority for every later step
        // (spawn, pre-spawn finalize), not a later caller's.
        existing.bind_expected(expected).map_err(|reason| {
            ReserveError::BindingFailed { reason }
        })?;
        let instance_id = existing.instance_id();
        let generation = guard.generations.get(&key).copied().unwrap_or(0);
        if let Some(gate) = guard.permits.get(&key) {
            return Ok(LaunchPermit {
                key: key.clone(),
                attempt_id: identity.attempt_id.clone(),
                request_token: identity.request_token.clone(),
                instance_id,
                expected: expected.clone(),
                canonical_store,
                gate: gate.clone(),
            });
        }
        let gate = Arc::new(PermitGate::new(generation));
        guard.permits.insert(key.clone(), gate.clone());
        Ok(LaunchPermit {
            key,
            attempt_id: identity.attempt_id.clone(),
            request_token: identity.request_token.clone(),
            instance_id,
            expected: expected.clone(),
            canonical_store,
            gate,
        })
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

    /// Remove a slot, but only when the attempt it names is
    /// `Reconciled` and the attempt id still matches. An attempt in
    /// `UncertainCleanup` is terminal but BLOCKED, never removed by
    /// normal terminal cleanup: it stays registered until an
    /// explicit authorized reconciliation releases it (see
    /// [`AttemptRegistry::release_blocked`]). Never removes a live
    /// or a newer attempt. Removing the slot also removes its
    /// launch permit, so the permit can never outlive the
    /// reservation it was issued for.
    pub fn remove_if_terminal(
        &self,
        project_id: &str,
        step_id: &str,
        attempt_id: &str,
    ) -> bool {
        let key = (project_id.to_string(), step_id.to_string());
        let mut guard = self.inner.lock().unwrap();
        match guard.map.get(&key) {
            Some(c)
                if c.identity().attempt_id == attempt_id
                    && c.phase() == AttemptPhase::Reconciled =>
            {
                guard.map.remove(&key);
                // Invalidate the outstanding permit (if any) so
                // it can never launch after its reservation is
                // gone; a later reservation gets a fresh gate.
                if let Some(gate) = guard.permits.remove(&key) {
                    gate.invalidate();
                }
                true
            }
            _ => false,
        }
    }

    /// True while the key is blocked by an attempt in
    /// `UncertainCleanup`, or while the key is poisoned by a
    /// conflicting durable store (see
    /// [`AttemptRegistry::clear_poisoned_key`]).
    pub fn is_blocked(&self, project_id: &str, step_id: &str) -> bool {
        let key = (project_id.to_string(), step_id.to_string());
        let guard = self.inner.lock().unwrap();
        if guard.poisoned_keys.contains_key(&key) {
            return true;
        }
        guard
            .map
            .get(&key)
            .map(|c| c.phase().blocks_retry())
            .unwrap_or(false)
    }

    /// The reason a key is poisoned, if
    /// [`AttemptRegistry::restore_blocked`] found more than one
    /// unresolved attempt for it. `None` for an unpoisoned key.
    pub fn poisoned_key_reason(&self, project_id: &str, step_id: &str) -> Option<String> {
        let key = (project_id.to_string(), step_id.to_string());
        self.inner
            .lock()
            .unwrap()
            .poisoned_keys
            .get(&key)
            .cloned()
    }

    /// The reason the record store is unavailable, if
    /// [`AttemptRegistry::restore_blocked`] found it unreadable or
    /// malformed. While `Some`, every reservation fails.
    pub fn record_store_unavailable(&self) -> Option<String> {
        self.inner.lock().unwrap().records_unavailable.clone()
    }

    /// Clear the record-store block after an operator has reconciled
    /// the store (fixed or removed the damaged records, verified the
    /// remaining inventory). The `authorization` is a non-empty
    /// reference to that reconciliation (a ticket, a runbook step, a
    /// decision record) — it is required, never optional, so the
    /// block cannot be lifted by accident. The store is RE-READ
    /// before the flag is cleared: while any loader warning
    /// remains, the clear is refused (the reconciliation is not
    /// complete). This does not release any blocked attempt; use
    /// [`AttemptRegistry::release_blocked`] for that, key by key.
    pub fn clear_record_store_unavailable(
        &self,
        record_dir: &Path,
        authorization: &str,
    ) -> Result<(), String> {
        if authorization.trim().is_empty() {
            return Err(
                "clearing the record-store block requires a non-empty authorization reference"
                    .to_string(),
            );
        }
        // The clear is bound to the registry's canonical store
        // (FR4 P1.2): a caller-selected directory never clears
        // the block for the store the registry actually reads.
        if let Some(bound) = self.inner.lock().unwrap().canonical_store.clone() {
            if !same_store_path(&bound, record_dir) {
                return Err(format!(
                    "record store {} does not match the registry's canonical store {}; clear the block against the canonical store",
                    record_dir.display(),
                    bound.display()
                ));
            }
        }
        let (_records, warnings) = load_attempt_records(record_dir);
        if !warnings.is_empty() {
            return Err(format!(
                "record store still has {} warning(s); first: {}; reconcile the store before clearing",
                warnings.len(),
                warnings[0]
            ));
        }
        self.inner.lock().unwrap().records_unavailable = None;
        Ok(())
    }

    /// Clear a poisoned key after an operator has reconciled its
    /// durable store. The `authorization` is a non-empty reference
    /// to that reconciliation — it is required, never optional.
    /// The store is RE-READ first: while more than one unresolved
    /// attempt remains for the key, the clear is refused (the
    /// conflict persists). When exactly one unresolved attempt
    /// remains and no live control governs the key, the key stays
    /// blocked by a restored [`BlockedRecord`] for that attempt —
    /// clearing the poison never itself permits a retry. Clearing
    /// a key that is not poisoned is a no-op success.
    pub fn clear_poisoned_key(
        &self,
        record_dir: &Path,
        project_id: &str,
        step_id: &str,
        authorization: &str,
    ) -> Result<(), String> {
        if authorization.trim().is_empty() {
            return Err(
                "clearing a poisoned key requires a non-empty authorization reference"
                    .to_string(),
            );
        }
        // The clear is bound to the registry's canonical store
        // (FR4 P1.2): a caller-selected directory never clears a
        // poison for the store the registry actually reads.
        if let Some(bound) = self.inner.lock().unwrap().canonical_store.clone() {
            if !same_store_path(&bound, record_dir) {
                return Err(format!(
                    "record store {} does not match the registry's canonical store {}; clear the poison against the canonical store",
                    record_dir.display(),
                    bound.display()
                ));
            }
        }
        let key = (project_id.to_string(), step_id.to_string());
        let (records, warnings) = load_attempt_records(record_dir);
        if !warnings.is_empty() {
            return Err(format!(
                "record store still has {} warning(s); first: {}; reconcile the store before clearing",
                warnings.len(),
                warnings[0]
            ));
        }
        // Latest record per attempt for this key, by generation
        // (FR4 P1.3): the highest generation wins, ties broken by
        // file order.
        let mut latest: HashMap<String, &AttemptRecord> = HashMap::new();
        for record in &records {
            if record.project_id == project_id && record.step_id == step_id {
                match latest.get(&record.attempt_id) {
                    Some(current) if current.generation > record.generation => {}
                    _ => {
                        latest.insert(record.attempt_id.clone(), record);
                    }
                }
            }
        }
        let unresolved: Vec<&&AttemptRecord> = latest
            .values()
            .filter(|r| is_unresolved_disposition(&r.disposition))
            .collect();
        if unresolved.len() > 1 {
            let mut ids: Vec<&str> = unresolved
                .iter()
                .map(|r| r.attempt_id.as_str())
                .collect();
            ids.sort_unstable();
            return Err(format!(
                "key {project_id}/{step_id} still has {} unresolved attempts ({}); reconcile the store first",
                unresolved.len(),
                ids.join(", ")
            ));
        }
        let mut guard = self.inner.lock().unwrap();
        if !guard.poisoned_keys.contains_key(&key) {
            return Ok(());
        }
        guard.poisoned_keys.remove(&key);
        if unresolved.len() == 1 && !guard.map.contains_key(&key) {
            guard
                .map
                .insert(key, Arc::new(BlockedRecord::from_record(unresolved[0])));
        }
        Ok(())
    }

    /// Verify that a durable reconciliation successor exists for
    /// one attempt, and bind it to a proof object. The record
    /// store is re-read from `record_dir`; any loader warning
    /// fails the verification (a malformed line could hide the
    /// successor). The latest record for the EXACT identity
    /// (project/step/attempt/request token) must be a `reconciled`
    /// record whose reason is exactly `reference`. The returned
    /// [`ReconciliationSuccessor`] is the only proof
    /// [`AttemptRegistry::release_blocked`] accepts, and it is
    /// re-verified there — a successor that is no longer the
    /// latest record is refused.
    /// Verify a reconciliation successor against the registry's
    /// ONE canonical durable store (FR4 P1.2): the store is the
    /// registry's binding, never a caller-selected directory, so
    /// a record in another directory can never authorize a
    /// release. The successor record must still be the latest
    /// for the exact identity (project/step/attempt/request
    /// token, by generation) with the exact reference. Returns
    /// the proof-bound successor for
    /// [`AttemptRegistry::release_blocked`].
    pub fn verify_reconciliation_successor(
        &self,
        identity: &AttemptIdentity,
        reference: &str,
    ) -> Result<ReconciliationSuccessor, String> {
        if reference.trim().is_empty() {
            return Err(
                "a reconciliation successor requires a non-empty reference".to_string(),
            );
        }
        let canonical_store = self.inner.lock().unwrap().canonical_store.clone();
        let Some(record_dir) = canonical_store else {
            return Err(
                "record store is not bound; call bind_record_store or restore_blocked before verifying a reconciliation successor"
                    .to_string(),
            );
        };
        // FR6 P1.1: ONE store guard across the load and the latest
        // computation, so no writer can append between the read
        // and the successor binding. FR7 P1.1: a lock failure is a
        // typed error — verify refuses, never degrades.
        let _store_guard = record_store_lock_for(Some(&record_dir))
            .map_err(|e| format!("cannot verify a reconciliation successor: {e}"))?;
        let (records, warnings) = load_attempt_records_locked(&record_dir);
        if !warnings.is_empty() {
            return Err(format!(
                "record store has {} warning(s); first: {}; reconcile the store before verifying",
                warnings.len(),
                warnings[0]
            ));
        }
        // FR5 P1.3: a conflicting terminal tie makes the latest
        // ambiguous — fail closed, never pick a line.
        let latest = latest_record_for_identity(&records, identity).map_err(|e| {
            format!("cannot verify a reconciliation successor: {e}")
        })?;
        let Some(record) = latest else {
            return Err(format!(
                "no record for attempt {} in {}",
                identity.attempt_id,
                record_dir.display()
            ));
        };
        if record.disposition != "reconciled" {
            return Err(format!(
                "latest record for attempt {} is {:?}, not reconciled; reconcile the attempt before releasing it",
                identity.attempt_id, record.disposition
            ));
        }
        if record.reason != reference {
            return Err(format!(
                "latest reconciled record for attempt {} carries a different reference; re-verify with its exact reference",
                identity.attempt_id
            ));
        }
        // FR6 P1.1: a digest of a reconciled record with an
        // arbitrary reference is not proof of actual
        // reconciliation. The record must carry typed verified
        // evidence (tree zero, readers drained, publication
        // confirmed/denied, cleanup verified), and its reference
        // must be the verified reference.
        let evidence = match &record.reconciliation_evidence {
            Some(e) if e.is_verified() => e.clone(),
            Some(_) => {
                return Err(format!(
                    "latest reconciled record for attempt {} carries unproved evidence; reconcile with typed verified evidence before releasing it",
                    identity.attempt_id
                ));
            }
            None => {
                return Err(format!(
                    "latest reconciled record for attempt {} carries no reconciliation evidence; reconcile with typed verified evidence before releasing it",
                    identity.attempt_id
                ));
            }
        };
        if evidence.reference() != reference {
            return Err(format!(
                "latest reconciled record for attempt {} carries evidence for a different reference; re-verify with its exact reference",
                identity.attempt_id
            ));
        }
        Ok(ReconciliationSuccessor {
            project_id: identity.project_id.clone(),
            step_id: identity.step_id.clone(),
            attempt_id: identity.attempt_id.clone(),
            request_token: identity.request_token.clone(),
            reference: reference.to_string(),
            record_path: record_dir.join(format!("{}.jsonl", identity.attempt_id)),
            recorded_unix_secs: record.recorded_unix_secs,
            // FR5 P1.2: bind the exact record — its generation
            // and its stable digest — so the release re-verifies
            // the same record, not a lookalike.
            generation: record.generation,
            record_digest: record_digest(record),
            // FR6 P1.1: bind the exact typed evidence, so the
            // release re-verifies the same proof, not a record
            // whose evidence was replaced or stripped.
            evidence,
        })
    }

    /// Release a blocked attempt (phase `UncertainCleanup`) after
    /// an explicit proof-bound reconciliation. The `successor`
    /// must be the [`ReconciliationSuccessor`] verified by
    /// [`AttemptRegistry::verify_reconciliation_successor`] for
    /// this exact attempt and reference: an arbitrary string is
    /// never accepted. The successor is RE-VERIFIED here — the
    /// store is re-read and the successor record must still be
    /// the latest for the attempt — so a release cannot race a
    /// newer record. Returns `Ok(true)` when the entry was
    /// released, `Ok(false)` when no blocked entry exists for
    /// that key and attempt, and `Err` when the successor does
    /// not match, the proof no longer holds, the registered
    /// attempt is not blocked, or a terminal installer is still
    /// in flight (release only on a settled attempt).
    ///
    /// FR4 P1.2 — the release is bound to the registry's ONE
    /// canonical store and to the exact identity: the
    /// successor's record directory must be the canonical store
    /// (a successor verified against another directory never
    /// releases anything here), and the successor's request token
    /// must match the registered control's token (a successor
    /// for one token never releases an attempt carrying another).
    /// FR6 P1.1 — the store revalidation, successor commit and
    /// release are serialized under the registry guard AND the
    /// single compound store guard held across the whole
    /// re-read/validate/settled/remove: a later unresolved append
    /// racing the re-read makes the successor no longer the
    /// latest, and the release fails closed — and no writer can
    /// append between the re-read and the removal at all. A
    /// successful release invalidates the key's outstanding
    /// permit, so a stale permit can never launch after the key
    /// is freed.
    pub fn release_blocked(
        &self,
        project_id: &str,
        step_id: &str,
        attempt_id: &str,
        successor: &ReconciliationSuccessor,
    ) -> Result<bool, String> {
        let key = (project_id.to_string(), step_id.to_string());
        if successor.project_id != project_id
            || successor.step_id != step_id
            || successor.attempt_id != attempt_id
        {
            return Err(format!(
                "reconciliation successor is bound to {}/{}/{}, not {project_id}/{step_id}/{attempt_id}",
                successor.project_id, successor.step_id, successor.attempt_id
            ));
        }
        // The successor must name the registry's canonical store:
        // a successor verified against any other directory is
        // not proof for this registry.
        let canonical_store = self.inner.lock().unwrap().canonical_store.clone();
        let Some(canonical_store) = canonical_store else {
            return Err(
                "record store is not bound; call bind_record_store or restore_blocked before releasing a blocked attempt"
                    .to_string(),
            );
        };
        let Some(successor_dir) = successor.record_path.parent() else {
            return Err("reconciliation successor names no record directory".to_string());
        };
        if !same_store_path(successor_dir, &canonical_store) {
            return Err(format!(
                "reconciliation successor names record store {}, not the registry's canonical store {}; re-verify against the canonical store",
                successor_dir.display(),
                canonical_store.display()
            ));
        }
        // FR6 P1.1: the registry guard AND the compound store
        // guard are held across the whole re-read, validation,
        // settled check, and removal — the store lock is never
        // released between the read and the removal, so no writer
        // can append in between. (Lock order: registry, then
        // store — the same order restore_blocked uses; no path
        // takes the registry lock while holding the store guard.)
        let mut guard = self.inner.lock().unwrap();
        // FR7 P1.1: a lock failure is a typed error — release
        // refuses, never degrades.
        let _store_guard = record_store_lock_for(Some(&canonical_store))
            .map_err(|e| format!("cannot release a blocked attempt: {e}"))?;
        self.release_blocked_locked(&mut guard, &canonical_store, &key, successor)
    }

    /// The locked release (FR6 P1.1): the caller holds the
    /// registry guard AND the compound store guard. The store is
    /// re-read and the successor record must still be the latest
    /// for the attempt — a release cannot race a newer record.
    fn release_blocked_locked(
        &self,
        guard: &mut RegistryInner,
        canonical_store: &Path,
        key: &(String, String),
        successor: &ReconciliationSuccessor,
    ) -> Result<bool, String> {
        let (records, warnings) = load_attempt_records_locked(canonical_store);
        if !warnings.is_empty() {
            return Err(format!(
                "record store has {} warning(s); first: {}; re-verify the successor before releasing",
                warnings.len(),
                warnings[0]
            ));
        }
        let successor_identity = AttemptIdentity::new(
            &successor.project_id,
            &successor.step_id,
            &successor.attempt_id,
            &successor.request_token,
        );
        // FR6 P1.1: the re-read is serialized under the single
        // compound store guard held across this whole release, so
        // no writer can append between the re-read and the
        // removal. A conflicting terminal tie fails closed here.
        let latest = latest_record_for_identity(&records, &successor_identity).map_err(|e| {
            format!("cannot release a blocked attempt: {e}")
        })?;
        let Some(record) = latest else {
            return Err(format!(
                "successor record for attempt {} is no longer in the store; re-verify before releasing",
                successor.attempt_id
            ));
        };
        // FR6 P1.1: re-verify the EXACT record — disposition,
        // reference, recording second, generation, digest, AND
        // typed verified evidence. A same-second same-reference
        // replacement (a different record at the same generation,
        // or the same generation with different content or
        // different evidence) fails the release.
        if record.disposition != "reconciled"
            || record.reason != successor.reference
            || record.recorded_unix_secs != successor.recorded_unix_secs
            || record.generation != successor.generation
            || record_digest(record) != successor.record_digest
            || record.reconciliation_evidence.as_ref() != Some(&successor.evidence)
        {
            return Err(format!(
                "successor record for attempt {} is no longer the latest reconciled record; re-verify before releasing",
                successor.attempt_id
            ));
        }
        match guard.map.get(key) {
            None => Ok(false),
            Some(c) if c.identity().attempt_id != successor.attempt_id => Ok(false),
            Some(c) => {
                // The successor must match the registered
                // control's request token, not just the attempt
                // id: a successor for one token never releases an
                // attempt carrying another.
                if c.identity().request_token != successor.request_token {
                    return Err(format!(
                        "reconciliation successor is bound to request token {}, but the registered attempt carries a different token; re-verify for the registered attempt",
                        successor.request_token
                    ));
                }
                if !c.phase().blocks_retry() {
                    return Err(format!(
                        "attempt {} is in phase {:?}, not blocked; \
                         release_blocked only releases UncertainCleanup attempts",
                        successor.attempt_id,
                        c.phase()
                    ));
                }
                if !c.is_settled() {
                    return Err(format!(
                        "attempt {} has a launch or finalizer worker still in flight; retry the release when it settles",
                        successor.attempt_id
                    ));
                }
                guard.map.remove(key);
                if let Some(gate) = guard.permits.remove(key) {
                    gate.invalidate();
                }
                Ok(true)
            }
        }
    }

    /// Restart gate: load the durable record store and block every
    /// key whose latest record is unresolved — an `uncertain`
    /// terminal record, a `reserved` prelaunch record with no
    /// terminal record after it (a crash before terminal), or a
    /// `cleanup_pending` record whose cleanup was never verified.
    /// A key already registered (a live attempt governs) is left
    /// alone. Returns `(restored, warnings)`: how many keys were
    /// blocked and the loader's warnings (plus one conflict note
    /// per poisoned key).
    ///
    /// A key with MORE THAN ONE unresolved attempt is NOT
    /// restored: releasing one would permit a retry despite the
    /// other. The key is poisoned instead (see
    /// [`AttemptRegistry::clear_poisoned_key`]) and the conflict
    /// is reported in the returned warnings — visible, and
    /// `restore_done` is still set. The poison is per-key: other
    /// keys restore and reserve normally. Re-running restore never
    /// clears a poison; only the explicit clear does.
    ///
    /// Any loader warning poisons the registry globally: the
    /// record store is unreadable or malformed, so no new
    /// reservation may proceed until an operator reconciles the
    /// store and clears the block with
    /// [`AttemptRegistry::clear_record_store_unavailable`]. A
    /// malformed line cannot be attributed to a key reliably, so
    /// it is handled by the poison, not by blocking a single key.
    /// A missing record directory is the fresh-store case: nothing
    /// is restored and no warning is raised. `restore_done` is set
    /// on every call, including the fresh-store case: startup
    /// restore is mandatory before reservation (see
    /// [`AttemptRegistry::reserve`]).
    ///
    /// FR4 P1.2 — the restore is bound to the registry's ONE
    /// canonical store: the first restore binds the registry to
    /// the directory it reads, and a later restore from a
    /// different directory is REFUSED outright (returning 0 and a
    /// warning naming the canonical store, without setting
    /// `restore_done` for the refused store and without loading
    /// its records), so a caller-selected directory can never
    /// block keys in this registry. The latest record per attempt
    /// is the highest generation (FR4 P1.3), never the last line
    /// in file order.
    pub fn restore_blocked(&self, record_dir: &Path) -> (usize, Vec<String>) {
        // Bind the canonical store on first restore; refuse a
        // different store outright (no load, no restore_done).
        {
            let mut guard = self.inner.lock().unwrap();
            match &guard.canonical_store {
                None => {
                    guard.canonical_store = Some(record_dir.to_path_buf());
                }
                Some(bound) if same_store_path(bound, record_dir) => {}
                Some(bound) => {
                    return (
                        0,
                        vec![format!(
                            "record store {} does not match the registry's canonical store {}; refusing restore",
                            record_dir.display(),
                            bound.display()
                        )],
                    );
                }
            }
        }
        let (records, mut warnings) = load_attempt_records(record_dir);
        // Latest record per attempt (FR5 P1.2/P1.3): the highest
        // generation wins, with a terminal record at the max
        // generation superseding a pending record there, so a
        // stale lower-generation record can never supersede a
        // blocking takeover.
        let mut latest: HashMap<(String, String, String), &AttemptRecord> = HashMap::new();
        for record in &records {
            let key = (
                record.project_id.clone(),
                record.step_id.clone(),
                record.attempt_id.clone(),
            );
            if latest.contains_key(&key) {
                continue;
            }
            if let Some(l) = latest_record_for_attempt(
                &records,
                &record.project_id,
                &record.step_id,
                &record.attempt_id,
            ) {
                latest.insert(key, l);
            }
        }
        // FR5 P1.3: an attempt whose terminal records conflict
        // at the max generation (for any token it carries) is
        // ambiguous — its key is poisoned (never restored as a
        // single BlockedRecord that would pick one outcome)
        // until an operator reconciles the store and clears it.
        let mut conflicted_keys: std::collections::HashSet<(String, String)> =
            std::collections::HashSet::new();
        for record in &records {
            if terminal_tie_conflict(
                &records,
                &record.project_id,
                &record.step_id,
                &record.attempt_id,
                &record.request_token,
            )
            .is_some()
            {
                conflicted_keys.insert((record.project_id.clone(), record.step_id.clone()));
            }
        }
        // Group the latest unresolved records by key: a key is
        // restorable only when exactly one attempt is unresolved
        // for it. A conflicted attempt is never restorable.
        let mut unresolved_by_key: HashMap<(String, String), Vec<&&AttemptRecord>> =
            HashMap::new();
        for ((project, step, _attempt), record) in &latest {
            if conflicted_keys.contains(&(project.clone(), step.clone())) {
                continue;
            }
            if is_unresolved_disposition(&record.disposition) {
                unresolved_by_key
                    .entry((project.clone(), step.clone()))
                    .or_default()
                    .push(record);
            }
        }
        let mut restored = 0usize;
        {
            let mut guard = self.inner.lock().unwrap();
            for key in &conflicted_keys {
                if guard.map.contains_key(key) || guard.poisoned_keys.contains_key(key) {
                    continue;
                }
                let reason = format!(
                    "key {}/{} has conflicting terminal records at the same generation; reconcile the store and clear with clear_poisoned_key",
                    key.0, key.1
                );
                guard.poisoned_keys.insert(key.clone(), reason.clone());
                warnings.push(format!("conflict: {reason}"));
            }
            for (key, attempts) in &unresolved_by_key {
                if guard.map.contains_key(key) {
                    continue;
                }
                if guard.poisoned_keys.contains_key(key) {
                    continue;
                }
                if attempts.len() > 1 {
                    let mut ids: Vec<&str> = attempts
                        .iter()
                        .map(|r| r.attempt_id.as_str())
                        .collect();
                    ids.sort_unstable();
                    let reason = format!(
                        "key {}/{} has {} unresolved attempts ({}); reconcile the store and clear with clear_poisoned_key",
                        key.0,
                        key.1,
                        attempts.len(),
                        ids.join(", ")
                    );
                    guard.poisoned_keys.insert(key.clone(), reason.clone());
                    warnings.push(format!("conflict: {reason}"));
                    continue;
                }
                guard
                    .map
                    .insert(key.clone(), Arc::new(BlockedRecord::from_record(attempts[0])));
                restored += 1;
            }
            if !warnings.is_empty() {
                // Conflict notes are warnings too, but they are
                // per-key poisons, not a global store failure: only
                // loader warnings (the ones `load_attempt_records`
                // produced) set the global poison. A conflicted key
                // must not block unrelated keys.
                let loader_warnings = warnings
                    .iter()
                    .filter(|w| !w.starts_with("conflict:"))
                    .count();
                if loader_warnings > 0 {
                    guard.records_unavailable = Some(format!(
                        "{loader_warnings} record-store warning(s); first: {}",
                        warnings
                            .iter()
                            .find(|w| !w.starts_with("conflict:"))
                            .map(String::as_str)
                            .unwrap_or("")
                    ));
                }
            }
            guard.restore_done = true;
        }
        (restored, warnings)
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
            // Invalidate every outstanding launch permit (FR4
            // P1.1): a permit issued before the shutdown can
            // never launch after it, whatever thread holds it.
            for gate in guard.permits.values() {
                gate.invalidate();
            }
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

/// A control standing in for an attempt whose durable record is
/// unresolved (an `uncertain` terminal record, or a `reserved`
/// prelaunch record with no terminal record after it). It holds the
/// key blocked: it never spawns, never cancels anything, and always
/// reports the recorded Uncertain disposition. Only
/// [`AttemptRegistry::release_blocked`] removes it, after an
/// explicit authorized reconciliation.
struct BlockedRecord {
    identity: AttemptIdentity,
    disposition: AttemptDisposition,
}

impl BlockedRecord {
    fn from_record(record: &AttemptRecord) -> Self {
        let disposition = match record.disposition.as_str() {
            "uncertain" => AttemptDisposition::Uncertain {
                reason: if record.reason.is_empty() {
                    format!(
                        "attempt {} left an uncertain record; reconcile before retry",
                        record.attempt_id
                    )
                } else {
                    record.reason.clone()
                },
                proof_reference: record.publication_proof.clone().unwrap_or_else(|| {
                    format!("attempt:{}", record.attempt_id)
                }),
            },
            // A cleanup-pending record with no final record after
            // it: the attempt's cleanup was never verified (crash
            // during cleanup, or a failed final-record append).
            // The staging state is unknown, so the key stays
            // blocked until an operator reconciles it.
            "cleanup_pending" => AttemptDisposition::Uncertain {
                reason: format!(
                    "attempt {} left a cleanup-pending record; cleanup was never verified; reconcile before retry",
                    record.attempt_id
                ),
                proof_reference: format!("attempt:{}", record.attempt_id),
            },
            // A prelaunch record with no terminal record after it:
            // the attempt was reserved but never reached a terminal
            // state (crash before terminal).
            _ => AttemptDisposition::Uncertain {
                reason: format!(
                    "attempt {} was reserved but left no terminal record; reconcile before retry",
                    record.attempt_id
                ),
                proof_reference: format!("attempt:{}", record.attempt_id),
            },
        };
        Self {
            identity: AttemptIdentity::new(
                &record.project_id,
                &record.step_id,
                &record.attempt_id,
                &record.request_token,
            ),
            disposition,
        }
    }
}

impl AttemptControl for BlockedRecord {
    fn identity(&self) -> &AttemptIdentity {
        &self.identity
    }

    fn phase(&self) -> AttemptPhase {
        AttemptPhase::UncertainCleanup
    }

    fn request_cancel(&self) -> CancelRequest {
        // Nothing live to signal: the attempt is already gone.
        CancelRequest::Stale
    }

    fn wait_terminal(&self, _budget: Duration) -> Option<AttemptDisposition> {
        Some(self.disposition.clone())
    }

    fn shutdown(&self, _budget: Duration) -> AttemptDisposition {
        self.disposition.clone()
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

/// Compare two record-store paths (FR4 P1.2): canonicalize
/// both when possible and compare component-wise; when either
/// cannot be canonicalized (a fresh store that does not exist
/// yet), fall back to a lexical comparison. Two spellings of
/// the same store (e.g. a symlink vs its target) compare equal.
fn same_store_path(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(ca), Ok(cb)) => same_canonical_path(&ca, &cb),
        _ => a == b,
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

impl CleanupOutcome {
    /// True only when the cleanup is verified: every
    /// attempt-private file was removed and nothing failed. A
    /// cleanup that returns `Ok` with failed entries is NOT
    /// verified (FR6 P1.2) — the staging may still be in place,
    /// so no clean disposition may be committed on it.
    pub fn is_verified(&self) -> bool {
        self.failed.is_empty()
    }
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
/// Tri-state liveness of a process id (fix round 17, P1.3): only
/// a positively observed non-`STILL_ACTIVE` exit state — or an
/// open failure that positively means "no such process" — is
/// `Dead`. Any inconclusive query is `Unknown` and must be
/// treated as alive by every release path: a transient query
/// failure must never release a live claimant. PID reuse can
/// make a stale claim look live until the unrelated holder
/// exits; that fails closed (a refused release), never the
/// reverse.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessLiveness {
    /// Positively observed running (exit code STILL_ACTIVE, or a
    /// present `/proc` entry on non-Windows).
    Alive,
    /// Positively observed dead (no such process, or an observed
    /// non-STILL_ACTIVE exit code).
    Dead,
    /// The query was inconclusive — treat as alive.
    Unknown,
}

/// Test-only liveness overrides (fix round 17, P1.3): a test
/// forces `process_liveness` for a PID, so the release paths'
/// fail-closed handling of `Unknown` (and the `Dead` release
/// allowance) is frozen deterministically on any platform — the
/// real Windows query failures (access denial, failed exit-code
/// query) cannot be triggered deterministically. Never compiled
/// into the shipped binary.
// FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
#[cfg(any(test, feature = "test-support"))]
static TEST_PROCESS_LIVENESS_OVERRIDES: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<u32, ProcessLiveness>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

// FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
#[cfg(any(test, feature = "test-support"))]
pub(crate) fn test_liveness_override(pid: u32) -> Option<ProcessLiveness> {
    TEST_PROCESS_LIVENESS_OVERRIDES
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&pid)
        .copied()
}

// FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
#[cfg(any(test, feature = "test-support"))]
pub fn test_process_liveness_override_set(pid: u32, liveness: ProcessLiveness) {
    TEST_PROCESS_LIVENESS_OVERRIDES
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(pid, liveness);
}

// FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
#[cfg(any(test, feature = "test-support"))]
pub fn test_process_liveness_override_clear(pid: u32) {
    TEST_PROCESS_LIVENESS_OVERRIDES
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&pid);
}

// FR19: this derive belongs to `AttemptRecord` — it was stranded
// above `ProcessLiveness` by the FR17 insertion (which left the
// record with no derives and the enum with two, so the crate did
// not compile). Restored to its FR16 placement; the enum keeps
// only its own `#[derive(Debug, Clone, Copy, PartialEq, Eq)]`.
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
    /// Terminal authority generation (FR4 P1.3): a takeover
    /// bumps the generation before appending its uncertain
    /// record, so a stale lower-generation record — a clean
    /// record appended after the takeover published uncertainty
    /// — can never supersede a blocking takeover on restart.
    /// Records written before FR4 read as 0.
    #[serde(default)]
    pub generation: u64,
    /// Typed verified evidence for a reconciled record (FR6
    /// P1.1): the tree/reader/publication/cleanup proof the
    /// reconciliation actually verified. `None` on every other
    /// disposition and on reconciled records written before FR6
    /// (which carry no proof and must not verify). A reconciled
    /// record without verified evidence is not proof of
    /// anything, whatever its reference string says.
    #[serde(default)]
    pub reconciliation_evidence: Option<ReconciliationEvidence>,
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
            // FR6 P1.3: Pending is a return-only outcome and is
            // never stored. A caller that tries to write it has a
            // logic error; fail loudly instead of writing a bogus
            // record that a restart could mistake for a decision.
            AttemptDisposition::Pending => unreachable!(
                "AttemptDisposition::Pending is return-only and must never be written to the record store"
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
            generation: 0,
            reconciliation_evidence: None,
        }
    }

    /// The durable prelaunch ownership record: written before the
    /// child is created, so a crash before terminal still leaves
    /// attempt evidence. Phase "Reserved", disposition "reserved".
    /// Fix round 17 (P1.1): the reason names the reserving
    /// process ("(pid N, start S)", the same convention as the FR16
    /// proof claim — PID-reuse-hardened since PR #872 to also carry
    /// the reserver's creation-time identity, see
    /// `current_process_claim_tag`) — an operator release of a
    /// pre-claim record may only proceed once that process is
    /// positively dead, so a live reserver can never be released
    /// over by another process, and a PID the OS has since recycled
    /// for an unrelated live process can never be mistaken for the
    /// original reserver still being alive.
    pub fn prelaunch(identity: &AttemptIdentity) -> Self {
        let recorded_unix_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        Self {
            project_id: identity.project_id.clone(),
            step_id: identity.step_id.clone(),
            attempt_id: identity.attempt_id.clone(),
            request_token: identity.request_token.clone(),
            phase: format!("{:?}", AttemptPhase::Reserved),
            disposition: "reserved".to_string(),
            reason: format!("prelaunch reservation {}", current_process_claim_tag()),
            publication_proof: None,
            late_commit: false,
            recorded_unix_secs,
            generation: 0,
            reconciliation_evidence: None,
        }
    }

    /// The durable cleanup-pending record: written BEFORE the
    /// staging cleanup runs for a clean terminal disposition, and
    /// superseded by the final clean record only after the cleanup
    /// is verified. A crash between this record and the final one
    /// leaves the key blocked (the disposition is unresolved), never
    /// clean with staging uncleaned. Phase "CleanupPending",
    /// disposition "cleanup_pending". Fix round 17 (P1.1): the
    /// reason names the writing process ("(pid N, start S)" since
    /// PR #872, see `current_process_claim_tag`) — like the
    /// prelaunch record, an operator release may only proceed
    /// once that process is positively dead, PID-reuse included.
    pub fn cleanup_pending(identity: &AttemptIdentity) -> Self {
        let recorded_unix_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        Self {
            project_id: identity.project_id.clone(),
            step_id: identity.step_id.clone(),
            attempt_id: identity.attempt_id.clone(),
            request_token: identity.request_token.clone(),
            phase: "CleanupPending".to_string(),
            disposition: "cleanup_pending".to_string(),
            reason: format!("cleanup pending {}", current_process_claim_tag()),
            publication_proof: None,
            late_commit: false,
            recorded_unix_secs,
            generation: 0,
            reconciliation_evidence: None,
        }
    }

    /// The durable reconciliation-successor record: written by an
    /// operator (or the integration) after verifying, outside this
    /// module, that a blocked attempt is resolved. The `evidence`
    /// is the typed verified proof of that reconciliation (tree
    /// zero, readers drained, publication confirmed/denied,
    /// cleanup verified) — it is stored on the record, and the
    /// `reference` inside it is stored verbatim (bounded) as the
    /// reason, so [`AttemptRegistry::release_blocked`] can bind a
    /// release to this exact record AND its exact proof. An
    /// unproved evidence (see [`ReconciliationEvidence::is_verified`])
    /// is stored as given but never verifies: the writer is
    /// responsible for passing proved evidence, and the verifier
    /// refuses anything else. Phase "Reconciled", disposition
    /// "reconciled". A reconciled record is a terminal successor:
    /// it unblocks the key on restart, and it is the only
    /// disposition [`AttemptRegistry::release_blocked`] accepts
    /// as proof.
    pub fn reconciled(identity: &AttemptIdentity, evidence: &ReconciliationEvidence) -> Self {
        let recorded_unix_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        Self {
            project_id: identity.project_id.clone(),
            step_id: identity.step_id.clone(),
            attempt_id: identity.attempt_id.clone(),
            request_token: identity.request_token.clone(),
            phase: format!("{:?}", AttemptPhase::Reconciled),
            disposition: "reconciled".to_string(),
            reason: truncate_reason(evidence.reference()),
            publication_proof: None,
            late_commit: false,
            recorded_unix_secs,
            generation: 0,
            reconciliation_evidence: Some(evidence.clone()),
        }
    }

    /// The durable live-proof-owner claim (fix round 16): written
    /// by a finalizer or reconciler the moment it takes the tree
    /// owner outside the slot — before the owner leaves the slot —
    /// so a second Capture process restoring the store sees the
    /// claim and refuses operator release (and reservation) while
    /// the first process still holds the live proof owner. Phase
    /// "ProofClaimed", disposition "proof_claimed". Unresolved
    /// (see [`is_unresolved_disposition`]) and never releasable by
    /// an operator: only a terminal disposition for the same
    /// attempt supersedes it, or a fresh "uncertain" record when
    /// the owner is put back in the slot without proving the tree.
    /// The `reason` is the uncertainty that made the owner live
    /// (the same reason the in-memory record carries).
    pub fn proof_claimed(identity: &AttemptIdentity, reason: &str) -> Self {
        let recorded_unix_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        Self {
            project_id: identity.project_id.clone(),
            step_id: identity.step_id.clone(),
            attempt_id: identity.attempt_id.clone(),
            request_token: identity.request_token.clone(),
            phase: "ProofClaimed".to_string(),
            disposition: "proof_claimed".to_string(),
            reason: truncate_reason(reason),
            publication_proof: None,
            late_commit: false,
            recorded_unix_secs,
            generation: 0,
            reconciliation_evidence: None,
        }
    }

    /// Stamp this record with a terminal authority generation
    /// (FR4 P1.3). The terminal installer stamps its claimed
    /// generation; a takeover stamps the bumped generation; an
    /// operator reconciliation stamps one above the current
    /// maximum, so the newest authority always wins on restart.
    pub fn with_generation(mut self, generation: u64) -> Self {
        self.generation = generation;
        self
    }
}

/// The latest record for one exact identity (including the
/// request token): the highest generation wins, with a terminal
/// record at the max generation superseding a pending record
/// there. Used wherever a reconciliation successor must be
/// validated against the exact attempt, never a same-id
/// attempt carrying another token. FR5 P1.3: returns an error
/// on a conflicting terminal tie at the max generation — the
/// latest is ambiguous and the caller must fail closed, not
/// pick a line.
fn latest_record_for_identity<'a>(
    records: &'a [AttemptRecord],
    identity: &AttemptIdentity,
) -> Result<Option<&'a AttemptRecord>, String> {
    // The tie is per identity (including the token), so check
    // it before picking a latest.
    if let Some(desc) = terminal_tie_conflict(
        records,
        &identity.project_id,
        &identity.step_id,
        &identity.attempt_id,
        &identity.request_token,
    ) {
        return Err(format!(
            "conflicting terminal records for this attempt: {desc}"
        ));
    }
    let identity_records: Vec<&AttemptRecord> = records
        .iter()
        .filter(|r| {
            r.project_id == identity.project_id
                && r.step_id == identity.step_id
                && r.attempt_id == identity.attempt_id
                && r.request_token == identity.request_token
        })
        .collect();
    let Some(max_gen) = identity_records.iter().map(|r| r.generation).max() else {
        return Ok(None);
    };
    // A terminal record at the max generation supersedes a
    // pending record there; the last terminal record in file
    // order is the latest write.
    if let Some(t) = identity_records
        .iter()
        .rev()
        .find(|r| r.generation == max_gen && is_terminal_disposition(&r.disposition))
    {
        return Ok(Some(t));
    }
    Ok(identity_records
        .iter()
        .rev()
        .find(|r| r.generation == max_gen)
        .copied())
}

/// Append a reconciled record for an operator reconciliation,
/// stamped one generation above the current maximum for this
/// attempt, so it is the durable latest and supersedes any
/// stale lower-generation record. Returns the record path.
/// (FR4 P1.3: the operator path is the only writer that may
/// supersede a blocking takeover, and only by generation.)
/// Test-only: production code reconciles through
/// [`AttemptRegistry::verify_reconciliation_successor`] and
/// [`AttemptRegistry::release_blocked`]; the tests use this to
/// simulate the operator writing the durable record.
///
/// FR6 P1.1: ONE store guard is held across the whole
/// load/generation-allocation/append, so no writer can interleave
/// between the generation read and the append (the FR5 split let
/// two concurrent reconciliations allocate the same generation).
/// Unproved evidence is refused at write time: only a proved
/// reconciliation may enter the store as a reconciled record.
/// The `evidence.reference` is the reconciliation decision
/// recorded on the record.
#[cfg(test)]
fn append_reconciled_record(
    record_dir: &Path,
    identity: &AttemptIdentity,
    evidence: &ReconciliationEvidence,
) -> Result<PathBuf, String> {
    // FR7 P1.1: a lock failure is a typed error — the operator
    // helper refuses, never degrades.
    let _guard = record_store_lock_for(Some(record_dir)).map_err(|e| e.to_string())?;
    append_reconciled_record_locked(record_dir, identity, evidence)
}

/// The locked reconciled-record append (FR6 P1.1): the caller
/// holds the shared record-store guard.
#[cfg(test)]
fn append_reconciled_record_locked(
    record_dir: &Path,
    identity: &AttemptIdentity,
    evidence: &ReconciliationEvidence,
) -> Result<PathBuf, String> {
    if !evidence.is_verified() {
        return Err(
            "reconciliation refused: the evidence is not verified (tree, readers, publication, cleanup, reference); a reconciled record requires typed verified evidence"
                .to_string(),
        );
    }
    let (records, warnings) = load_attempt_records_locked(record_dir);
    if !warnings.is_empty() {
        return Err(format!(
            "reconciliation refused: record store {dir} is not clean: {warnings:?}",
            dir = record_dir.display()
        ));
    }
    let generation = records
        .iter()
        .filter(|r| {
            r.project_id == identity.project_id
                && r.step_id == identity.step_id
                && r.attempt_id == identity.attempt_id
        })
        .map(|r| r.generation)
        .max()
        .unwrap_or(0)
        + 1;
    append_attempt_record_locked(
        record_dir,
        &AttemptRecord::reconciled(identity, evidence).with_generation(generation),
    )
}

/// True for a record disposition that leaves its key unresolved:
/// an `uncertain` terminal record, a `reserved` prelaunch record
/// with no terminal record after it, or a `cleanup_pending` record
/// whose cleanup was never verified. Every other disposition
/// (including `reconciled`) resolves the key.
/// True for a durable disposition that leaves its key unresolved
/// (fix round 15; "proof_claimed" added in fix round 16): a live
/// proof owner holds the tree outside the slot, so the key stays
/// blocked exactly like an uncertain record — and, unlike the
/// other unresolved dispositions, it is NOT releasable by an
/// operator (only a terminal decision supersedes it).
///
/// Crate-visible since fix round 16: the synthesis module's
/// `is_unresolved_durable_disposition` delegates to this one, so
/// the two can never drift apart again.
// FR20: `pub`, not `pub(crate)` — the binary crate's
// `pptx_narration_synthesis` module imports this from the library
// crate, and `pub(crate)` is invisible across the crate boundary
// (E0603 on the Windows build).
pub fn is_unresolved_disposition(disposition: &str) -> bool {
    matches!(
        disposition,
        "uncertain" | "reserved" | "cleanup_pending" | "proof_claimed"
    )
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

// FR20: `pub`, not `pub(crate)` — the binary crate's
// `pptx_narration_synthesis` module calls this too, and
// `pub(crate)` is invisible across the crate boundary.
/// The current process's claimant tag embedded in a claim/
/// reservation record's reason (PID-reuse hardening, PR #872):
/// `"(pid N, start S)"`, where `S` is this process's own creation
/// time (see `process_identity_liveness`) — recorded once, at claim
/// time, so a later release decision can tell a PID the OS has
/// since recycled for an unrelated process apart from the process
/// that actually wrote the claim. Falls back to the bare `"(pid N)"`
/// marker (no start identity) only if querying this process's own
/// start time fails, which should not happen in practice; the
/// release path's parser already treats that shape as "no start
/// identity available" and falls back to the pre-hardening,
/// PID-only check, exactly as it does for a record written before
/// this convention existed.
pub fn current_process_claim_tag() -> String {
    let pid = std::process::id();
    match windows_impl::process_start_time(pid) {
        Some(start) => format!("(pid {pid}, start {start})"),
        None => format!("(pid {pid})"),
    }
}

/// Test-only fault injection for the record append path (FR5
/// P1.2/P1.3, FR6 P1.3): a per-store delay (holding the append open so a
/// concurrent writer or release can be sequenced against it), a
/// forced append failure, and a forced sync failure (FR6: the bytes
/// are written, then the sync is reported failed, so the truncation
/// on a failed sync is testable). Compiled out in non-test builds; the
/// production append path never consults them. The fault is keyed
/// by the record directory, so parallel tests in other stores are
/// unaffected; a test sets a fault for its own store and clears it
/// on drop (see `AppendFaultGuard` in the tests). The setters are
/// `pub` (fix round 17) so the binary crate's synthesis tests — and
/// the real-process helper they spawn — can arm them; same
/// `#[cfg(any(test, feature = "test-support"))] pub` pattern as `OwnedProcess::set_fail_proof`.
// FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
#[cfg(any(test, feature = "test-support"))]
static TEST_RECORD_APPEND_FAULTS: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<std::path::PathBuf, TestAppendFault>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

// FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
#[cfg(any(test, feature = "test-support"))]
#[derive(Clone, Copy, Default)]
struct TestAppendFault {
    /// Stall the append this long (ms) after the fault is read.
    delay_ms: u64,
    /// Fail the append without writing anything.
    fail: bool,
    /// Fail the append AFTER writing, as if the sync failed.
    /// The bytes are on disk but unproven; the locked append
    /// must truncate them back off (FR6 P1.3).
    fail_sync: bool,
    /// Fail ONLY the commit sync (the second sync_all) in the
    /// append (FR8 P1): the frame sync succeeds, the commit
    /// line is written, then its sync fails — a complete
    /// frame+commit can remain readable. The loader's recovery
    /// certification must decide it, never the append's
    /// rollback.
    fail_second_sync: bool,
    /// Report the loader's recovery file sync as failed (FR8
    /// P1): a structurally complete pair must not certify when
    /// its durability cannot be re-proven on recovery.
    fail_recovery_sync: bool,
    /// Report the loader's recovery directory sync as failed
    /// (FR8 P1).
    fail_recovery_dir_sync: bool,
    /// Report the loader's exact readback as mismatched (FR8
    /// P1): the bytes re-read on recovery differ from the first
    /// read.
    fail_recovery_readback: bool,
    /// Write only a prefix of the line, then report the write as
    /// failed (FR7 P1.3): the torn bytes must be rolled back or
    /// the store marked uncertain — never left as a readable
    /// record.
    partial_write: bool,
    /// Report the rollback truncation as failed (FR7 P1.3): the
    /// unproven bytes stay in the file and the store must be
    /// marked uncertain, so no decision certifies them.
    fail_truncate: bool,
    /// Report the directory sync as failed (FR7 P1.3): the
    /// append must fail — a directory sync is required, not
    /// best-effort.
    fail_dir_sync: bool,
    /// True while an append for this store is inside its delay.
    /// A test waits on this as a barrier: it proves the append
    /// has started and is stalled, so a concurrent operation
    /// runs strictly during it.
    entered: bool,
    /// Number of times an append for this store entered its
    /// delay. A test waits on this to sequence against the
    /// SECOND stalled append (e.g. the commit after the pending
    /// record), where the `entered` flag alone cannot tell the
    /// two apart.
    entered_count: u64,
}

// FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
#[cfg(any(test, feature = "test-support"))]
pub fn test_append_fault_set(dir: &std::path::Path, delay_ms: u64, fail: bool) {
    let mut faults = TEST_RECORD_APPEND_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    faults.insert(
        dir.to_path_buf(),
        TestAppendFault {
            delay_ms,
            fail,
            fail_sync: false,
            fail_second_sync: false,
            fail_recovery_sync: false,
            fail_recovery_dir_sync: false,
            fail_recovery_readback: false,
            partial_write: false,
            fail_truncate: false,
            fail_dir_sync: false,
            entered: false,
            entered_count: 0,
        },
    );
}

/// Set only the fail_sync fault for a store (FR6 P1.3): the bytes
/// are written, then the sync is reported failed.
// FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
#[cfg(any(test, feature = "test-support"))]
pub fn test_append_fault_set_sync(dir: &std::path::Path, fail_sync: bool) {
    let mut faults = TEST_RECORD_APPEND_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let entry = faults.entry(dir.to_path_buf()).or_default();
    entry.fail_sync = fail_sync;
}

/// Set only the partial_write fault for a store (FR7 P1.3): the
/// append writes a prefix of the line, then reports the write as
/// failed.
#[cfg(test)]
fn test_append_fault_set_partial(dir: &std::path::Path, partial_write: bool) {
    let mut faults = TEST_RECORD_APPEND_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let entry = faults.entry(dir.to_path_buf()).or_default();
    entry.partial_write = partial_write;
}

/// Set only the fail_truncate fault for a store (FR7 P1.3): the
/// rollback truncation after a failed sync/write is reported failed,
/// so the unproven bytes stay in the file.
#[cfg(test)]
fn test_append_fault_set_truncate(dir: &std::path::Path, fail_truncate: bool) {
    let mut faults = TEST_RECORD_APPEND_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let entry = faults.entry(dir.to_path_buf()).or_default();
    entry.fail_truncate = fail_truncate;
}

/// Set only the fail_dir_sync fault for a store (FR7 P1.3): the
/// directory sync after a write is reported failed.
#[cfg(test)]
fn test_append_fault_set_dir_sync(dir: &std::path::Path, fail_dir_sync: bool) {
    let mut faults = TEST_RECORD_APPEND_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let entry = faults.entry(dir.to_path_buf()).or_default();
    entry.fail_dir_sync = fail_dir_sync;
}

/// Set only the fail_second_sync fault for a store (FR8 P1): only
/// the commit sync (the second sync_all) in the append is
/// reported failed; the frame sync succeeds.
#[cfg(test)]
fn test_append_fault_set_second_sync(dir: &std::path::Path, fail_second_sync: bool) {
    let mut faults = TEST_RECORD_APPEND_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let entry = faults.entry(dir.to_path_buf()).or_default();
    entry.fail_second_sync = fail_second_sync;
}

/// Set only the fail_recovery_sync fault for a store (FR8 P1):
/// the loader's recovery file sync is reported failed, so a
/// structurally complete pair must not certify.
#[cfg(test)]
fn test_append_fault_set_recovery_sync(dir: &std::path::Path, fail_recovery_sync: bool) {
    let mut faults = TEST_RECORD_APPEND_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let entry = faults.entry(dir.to_path_buf()).or_default();
    entry.fail_recovery_sync = fail_recovery_sync;
}

/// Set only the fail_recovery_dir_sync fault for a store (FR8
/// P1): the loader's recovery directory sync is reported failed.
#[cfg(test)]
fn test_append_fault_set_recovery_dir_sync(dir: &std::path::Path, fail_recovery_dir_sync: bool) {
    let mut faults = TEST_RECORD_APPEND_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let entry = faults.entry(dir.to_path_buf()).or_default();
    entry.fail_recovery_dir_sync = fail_recovery_dir_sync;
}

/// Set only the fail_recovery_readback fault for a store (FR8
/// P1): the loader's exact readback is reported mismatched.
#[cfg(test)]
fn test_append_fault_set_recovery_readback(dir: &std::path::Path, fail_recovery_readback: bool) {
    let mut faults = TEST_RECORD_APPEND_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let entry = faults.entry(dir.to_path_buf()).or_default();
    entry.fail_recovery_readback = fail_recovery_readback;
}

/// Test-only fault injection for the record-store lock file (FR7
/// P1.1/P1.2): stall or fail the lock-file open, or fail the OS
/// lock call with a non-`WouldBlock` error. The lock must never
/// degrade to process-only on these failures — it must return a
/// typed error — and the bounded timeout path must never open the
/// lock file at all. Keyed by the record directory, like the
/// append faults.
// FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
#[cfg(any(test, feature = "test-support"))]
static TEST_STORE_LOCK_FAULTS: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<std::path::PathBuf, TestStoreLockFault>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

// FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
#[cfg(any(test, feature = "test-support"))]
#[derive(Clone, Copy, Default)]
struct TestStoreLockFault {
    /// Stall the lock-file open this long (ms).
    stall_open_ms: u64,
    /// Fail the lock-file open with a synthetic I/O error.
    fail_open: bool,
    /// Fail the OS lock call with a synthetic non-`WouldBlock`
    /// I/O error.
    fail_lock: bool,
    /// Bypass the OS interprocess file lock entirely (fix round
    /// 18): the guard holds only the process-local mutex, so two
    /// processes for the same store no longer exclude each other.
    /// The negative control for the deterministic reservation
    /// race — it proves the race test fails when only
    /// process-local serialization is available.
    bypass_lock: bool,
    /// True while a lock-file open for this store is inside its
    /// stall. A test waits on this as a barrier — and, for the
    /// bounded timeout path, asserts it NEVER becomes true (the
    /// timeout path must not touch the lock file at all).
    entered_open: bool,
}

#[cfg(test)]
fn test_store_lock_fault_set(dir: &std::path::Path, fault: TestStoreLockFault) {
    let mut faults = TEST_STORE_LOCK_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    faults.insert(dir.to_path_buf(), fault);
}

/// Test-only: fail the lock-file open for one store (fix round
/// 17). The synthesis helper arms this in its own process to
/// prove a failed durable proof claim keeps the marker in place
/// and the attempt unreleasable. `pub` (not `pub(crate)`) so the
/// binary crate's tests can use it — the same `#[cfg(any(test, feature = "test-support"))] pub`
/// pattern as `OwnedProcess::set_fail_proof`. Never compiled into
/// the shipped binary.
// FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
#[cfg(any(test, feature = "test-support"))]
pub fn test_store_lock_fault_set_open(dir: &std::path::Path, fail_open: bool) {
    let mut faults = TEST_STORE_LOCK_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    faults.entry(dir.to_path_buf()).or_default().fail_open = fail_open;
}

/// Test-only: fail the OS lock call for one store (fix round 17).
/// Same visibility and purpose as
/// `test_store_lock_fault_set_open`, for the lock-failure mode.
// FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
#[cfg(any(test, feature = "test-support"))]
pub fn test_store_lock_fault_set_lock(dir: &std::path::Path, fail_lock: bool) {
    let mut faults = TEST_STORE_LOCK_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    faults.entry(dir.to_path_buf()).or_default().fail_lock = fail_lock;
}

/// Test-only: bypass the OS interprocess file lock for one store
/// (fix round 18). The guard holds only the process-local mutex,
/// so two processes for the same store no longer exclude each
/// other — the negative control for the deterministic reservation
/// race. `pub` (not `pub(crate)`) so the binary crate's tests can
/// use it — the same `#[cfg(any(test, feature = "test-support"))] pub` pattern as
/// `test_store_lock_fault_set_open`. Never compiled into the
/// shipped binary.
// FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
#[cfg(any(test, feature = "test-support"))]
pub fn test_store_lock_fault_set_bypass(dir: &std::path::Path, bypass: bool) {
    let mut faults = TEST_STORE_LOCK_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    faults.entry(dir.to_path_buf()).or_default().bypass_lock = bypass;
}

// FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
#[cfg(any(test, feature = "test-support"))]
fn test_store_lock_fault_get(dir: &std::path::Path) -> TestStoreLockFault {
    let faults = TEST_STORE_LOCK_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    faults.get(dir).copied().unwrap_or_default()
}

// FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
#[cfg(any(test, feature = "test-support"))]
fn test_store_lock_fault_mark_entered_open(dir: &std::path::Path) {
    let mut faults = TEST_STORE_LOCK_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(f) = faults.get_mut(dir) {
        f.entered_open = true;
    }
}

#[cfg(test)]
fn test_store_lock_fault_entered_open(dir: &std::path::Path) -> bool {
    let faults = TEST_STORE_LOCK_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    faults.get(dir).map(|f| f.entered_open).unwrap_or(false)
}

#[cfg(test)]
pub fn test_store_lock_fault_clear(dir: &std::path::Path) {
    let mut faults = TEST_STORE_LOCK_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    faults.remove(dir);
}

#[cfg(test)]
fn test_append_fault_entered_count(dir: &std::path::Path) -> u64 {
    let faults = TEST_RECORD_APPEND_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    faults.get(dir).map(|f| f.entered_count).unwrap_or(0)
}

#[cfg(test)]
pub fn test_append_fault_clear(dir: &std::path::Path) {
    let mut faults = TEST_RECORD_APPEND_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    faults.remove(dir);
}

#[cfg(test)]
fn test_append_fault_entered(dir: &std::path::Path) -> bool {
    let faults = TEST_RECORD_APPEND_FAULTS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    faults.get(dir).map(|f| f.entered).unwrap_or(false)
}

/// The single shared record-store lock (FR5 P1.2/P1.3, FR6 P1.1):
/// every production writer and every release serializes through
/// it, so a terminal commit and a takeover claim cannot interleave
/// and a release cannot read a half-written store. Lock order is
/// store, then attempt state (never the reverse). The lock is a
/// plain `Mutex<()>` — it guards the directory, not a value.
///
/// FR6 P1.1 — scope is explicit, and it is NOT process-local
/// alone: a [`StoreLockGuard`] holds BOTH this process-local mutex
/// AND the OS interprocess file lock on `<store>/.store.lock`
/// (via `fs2`: flock on Unix, LockFileEx on Windows — the same
/// crate the core already uses for the narration lock). Two
/// writer processes for the same store therefore exclude each
/// other across processes, not just within one process; the OS
/// releases the file lock if a holder dies, so no stale lock can
/// wedge the store. Where no record dir exists (`None`), only
/// the process mutex is held (there is no store to exclude across
/// processes); the process mutex is in every guard, so a dir-less
/// holder still serializes with every dir-holding holder. A file
/// lock that cannot be opened at all (a plain I/O error, e.g. the
/// record dir is a file) degrades to process-mutex-only — the
/// store is unusable there anyway and every append fails — and
/// the degradation is logged; only `WouldBlock` contention
/// retries.
static RECORD_STORE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// One store guard (FR6 P1.1): the process-local mutex PLUS the
/// OS interprocess file lock for the store, held across a whole
/// read/validate/append sequence. The file is held open for the
/// guard's lifetime; dropping the guard closes it, which releases
/// the OS lock. `None` when the store has no record dir (or the
/// file lock could not be opened): the process mutex alone still
/// serializes within this process.
///
/// Fix round 16: crate-visible, so the synthesis module can run
/// its reservation / proof-claim / terminal / release transactions
/// under the SAME shared fence (the #874 lifecycle authority's
/// cross-process project/attempt fence) instead of its own
/// process-local coordination plus a file lock held only around
/// each append. A synthesis transaction acquires the guard once
/// and calls the `_locked` variants below while holding it; the
/// guard is not re-entrant, so a held guard must never be
/// re-acquired (the public load/append entry points acquire it
/// themselves — never call those while holding it).
///
/// Fix round 19: `pub` (not `pub(crate)`) so the binary crate's
/// test-only contention probe can build a guard around a file it
/// already locked — the same `#[cfg(any(test, feature = "test-support"))] pub` pattern as the
/// fault setters. The fields stay private, so nothing outside
/// this module can construct a guard.
pub struct StoreLockGuard {
    _process: std::sync::MutexGuard<'static, ()>,
    _file: Option<std::fs::File>,
}

/// A typed record-store lock failure (FR7 P1.1). A bound durable
/// store must never degrade to process-only exclusion on a lock
/// error: the caller gets this error, performs zero writes and
/// zero releases, and holds. `OpenFailed` is the lock file
/// itself failing to open (or create); `LockFailed` is a
/// non-`WouldBlock` OS lock error. Contention is NOT an error:
/// the blocking path blocks on it and the try path returns
/// `Ok(None)`.
#[derive(Debug, Clone, PartialEq, Eq)]
enum StoreLockError {
    OpenFailed(String),
    LockFailed(String),
}

impl std::fmt::Display for StoreLockError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StoreLockError::OpenFailed(e) => {
                write!(f, "record store lock open failed: {e}")
            }
            StoreLockError::LockFailed(e) => {
                write!(f, "record store lock failed: {e}")
            }
        }
    }
}

impl std::error::Error for StoreLockError {}

/// Acquire the shared record-store guard for a store (poison is
/// recovered: a poisoned lock still guards the store; the caller
/// re-verifies the store contents under it). The OS file lock
/// blocks until acquired, like the process mutex. FR7 P1.1: a
/// lock-file open error or a non-`WouldBlock` lock error is a
/// typed [`StoreLockError`] — the caller must fail closed (zero
/// writes, zero releases), never degrade to process-mutex-only.
fn record_store_lock_for(dir: Option<&Path>) -> Result<StoreLockGuard, StoreLockError> {
    let process = RECORD_STORE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let file = match dir {
        None => None,
        Some(d) => Some(store_lock_file(d)?),
    };
    Ok(StoreLockGuard {
        _process: process,
        _file: file,
    })
}

/// Acquire the shared record-store guard for a synthesis
/// transaction (fix round 16): the cross-process fence the
/// synthesis module holds across a whole read → validate → append
/// sequence (reservation admission, proof-claim install, terminal
/// commit, operator release). Blocking, like the durable worker's
/// own acquisition. A lock failure is a plain error string — the
/// caller fails closed (zero writes, zero releases), never
/// degrades to process-only exclusion.
// FR20: `pub`, not `pub(crate)` — the binary crate's
// `pptx_narration_synthesis` module imports this from the library
// crate, and `pub(crate)` is invisible across the crate boundary
// (E0603 on the Windows build).
pub fn acquire_record_store_guard(dir: &Path) -> Result<StoreLockGuard, String> {
    record_store_lock_for(Some(dir)).map_err(|e| e.to_string())
}

/// The outcome of a nonblocking store-lock probe (fix round 19,
/// test-only).
// FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
#[cfg(any(test, feature = "test-support"))]
#[derive(Debug)]
pub enum StoreLockProbe {
    /// The probe acquired the OS lock; the caller holds this file
    /// and must hand it to `acquire_record_store_guard_with_file`
    /// — dropping it releases the lock. The process-local mutex
    /// is NOT held yet; the guard constructor takes it.
    Acquired(std::fs::File),
    /// The OS reported lock contention — another process holds the
    /// lock right now. This is observed contention, not an
    /// intention to acquire.
    Contended,
}

/// Whether an OS file-lock error means "another process holds the
/// lock right now" (observed contention, not a failure). Rust's
/// stdlib maps POSIX `EWOULDBLOCK` to `ErrorKind::WouldBlock`, but
/// on Windows `fs2`'s `try_lock_exclusive()` surfaces a contended
/// lock as raw OS error 33 (`ERROR_LOCK_VIOLATION`), which stdlib
/// does NOT map to `WouldBlock` — so a `WouldBlock`-only check
/// classifies every genuinely contended Windows lock as a plain
/// error. Accept both, so the same contention is classified the
/// same on both platforms. (FR23: the FR18/FR19 contention probe
/// failed on real Windows for exactly this reason — raw OS error 33
/// fell through to the generic error arm.) Raw 33 cannot arise
/// from a POSIX lock call (it is `EDOM` there), so the extra check
/// is inert off Windows.
fn is_lock_contention(e: &std::io::Error) -> bool {
    e.kind() == std::io::ErrorKind::WouldBlock || e.raw_os_error() == Some(33)
}

/// Test-only (fix round 19): probe the store lock without
/// blocking. Opens the same lock file as production
/// (`open_store_lock_file`) and attempts a nonblocking exclusive
/// OS lock with the same primitive (`fs2`
/// `try_lock_exclusive`) production uses. Honors the same test
/// faults as `store_lock_file`: `fail_lock` is a typed error,
/// `bypass_lock` returns the file unlocked as `Acquired` (no OS
/// exclusion is in force, so there is nothing to contend with).
/// Returns `Contended` only when the OS reports contention
/// (`WouldBlock`, or raw OS error 33 on Windows — see
/// `is_lock_contention`).
/// Any other failure is a plain error string — the caller fails
/// closed. `pub` (not `pub(crate)`) so the binary crate's tests
/// can use it — the same `#[cfg(any(test, feature = "test-support"))] pub` pattern as the fault
/// setters. Never compiled into the shipped binary.
// FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
#[cfg(any(test, feature = "test-support"))]
pub fn probe_store_lock(dir: &Path) -> Result<StoreLockProbe, String> {
    use fs2::FileExt;
    let file =
        open_store_lock_file(dir).map_err(|e| format!("record store lock open failed: {e}"))?;
    if test_store_lock_fault_get(dir).fail_lock {
        return Err("test-injected store lock failure".to_string());
    }
    if test_store_lock_fault_get(dir).bypass_lock {
        return Ok(StoreLockProbe::Acquired(file));
    }
    match file.try_lock_exclusive() {
        Ok(()) => Ok(StoreLockProbe::Acquired(file)),
        Err(e) if is_lock_contention(&e) => Ok(StoreLockProbe::Contended),
        Err(e) => Err(format!("record store lock failed: {e}")),
    }
}

/// Test-only (fix round 19): build the shared record-store guard
/// around a file `probe_store_lock` already locked exclusively.
/// Takes the process-local mutex exactly as
/// `record_store_lock_for` does; the OS lock is already held on
/// `file`, so no second lock call is made — the probe and the
/// acquisition are one atomic step, and no other process can
/// observe a free lock between them. Lock-order note: the probe
/// takes the OS lock before this takes the process mutex, the
/// reverse of the production order (mutex first, then OS lock).
/// That is safe here because the probe runs only in a
/// single-purpose helper process — no other thread in that
/// process can hold the process mutex while waiting on the OS
/// lock — and the process mutex is per-process, so no
/// cross-process lock-order cycle is possible. `pub` (not
/// `pub(crate)`) for the same reason as `probe_store_lock`.
/// Never compiled into the shipped binary.
// FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
#[cfg(any(test, feature = "test-support"))]
pub fn acquire_record_store_guard_with_file(file: std::fs::File) -> Result<StoreLockGuard, String> {
    let process = RECORD_STORE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    Ok(StoreLockGuard {
        _process: process,
        _file: Some(file),
    })
}

/// Acquire the shared record-store guard with no store directory
/// (process-mutex-only). Test-only: the production paths all bind
/// a store directory; the holder test uses this to stall the
/// process mutex without a store.
#[cfg(test)]
fn record_store_lock() -> StoreLockGuard {
    record_store_lock_for(None).expect("the test-only process-mutex-only lock must acquire")
}

/// Try to acquire the shared record-store guard within `bound`
/// (FR6 P1.3): returns `Ok(None)` on timeout instead of blocking.
/// The bounded caller (a takeover, a repair) uses this so a
/// stalled filesystem can never make it wait unbounded; the
/// durable worker (a terminal commit) keeps the blocking
/// acquisition. Retries on lock contention only (`WouldBlock`, or
/// raw OS error 33 on Windows — see `is_lock_contention`). FR7
/// P1.1: a plain I/O error opening the lock file, or a
/// non-`WouldBlock` OS lock error, is a typed
/// [`StoreLockError`] — never a silent degrade to
/// process-mutex-only, and never `Ok(None)` (contention alone
/// returns `Ok(None)`).
fn try_record_store_lock_for(
    dir: Option<&Path>,
    bound: Duration,
) -> Result<Option<StoreLockGuard>, StoreLockError> {
    use fs2::FileExt;
    let deadline = std::time::Instant::now() + bound;
    loop {
        let process = match RECORD_STORE_LOCK.try_lock() {
            Ok(g) => g,
            // A poisoned lock still guards the store; the caller
            // re-verifies the store contents under it (the same
            // recovery as the blocking path). Without this, a
            // poisoned mutex would make every bounded takeover
            // return Pending forever, even with the lock free.
            Err(std::sync::TryLockError::Poisoned(e)) => e.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => {
                if std::time::Instant::now() >= deadline {
                    return Ok(None);
                }
                std::thread::sleep(std::time::Duration::from_millis(5));
                continue;
            }
        };
        let file = match dir {
            None => None,
            Some(d) => match open_store_lock_file(d) {
                Ok(f) => {
                    // Test-only (FR7 P1.1): a synthetic
                    // non-`WouldBlock` lock error. It is a typed
                    // error, never a degrade.
                    // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
                    #[cfg(any(test, feature = "test-support"))]
                    if test_store_lock_fault_get(d).fail_lock {
                        return Err(StoreLockError::LockFailed(
                            "test-injected store lock failure".to_string(),
                        ));
                    }
                    match f.try_lock_exclusive() {
                        Ok(()) => Some(f),
                        Err(e) if is_lock_contention(&e) => {
                            // Another process holds the file lock;
                            // drop the process mutex and retry
                            // until the bound.
                            drop(process);
                            if std::time::Instant::now() >= deadline {
                                return Ok(None);
                            }
                            std::thread::sleep(std::time::Duration::from_millis(5));
                            continue;
                        }
                        Err(e) => {
                            // A non-`WouldBlock` lock error:
                            // fail closed, never degrade.
                            return Err(StoreLockError::LockFailed(e.to_string()));
                        }
                    }
                }
                Err(e) => {
                    return Err(StoreLockError::OpenFailed(e.to_string()));
                }
            },
        };
        return Ok(Some(StoreLockGuard {
            _process: process,
            _file: file,
        }));
    }
}

/// Open (creating) the store's interprocess lock file, then take
/// the blocking exclusive OS lock on it. FR7 P1.1: every failure
/// is a typed [`StoreLockError`] — the caller must fail closed,
/// never degrade to process-mutex-only.
fn store_lock_file(dir: &Path) -> Result<std::fs::File, StoreLockError> {
    use fs2::FileExt;
    let file = open_store_lock_file(dir).map_err(|e| StoreLockError::OpenFailed(e.to_string()))?;
    // Test-only (FR7 P1.1): a synthetic non-`WouldBlock` lock
    // error. It is a typed error, never a degrade.
    // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
    #[cfg(any(test, feature = "test-support"))]
    if test_store_lock_fault_get(dir).fail_lock {
        return Err(StoreLockError::LockFailed(
            "test-injected store lock failure".to_string(),
        ));
    }
    // Test-only (fix round 18): bypass the OS lock — return the
    // file unlocked, so the guard holds only the process-local
    // mutex. The negative control for the deterministic
    // reservation race: with the lock bypassed, two processes can
    // both pass admission and append, proving the race test fails
    // when the OS lock is absent. The file is still opened (an
    // open failure still surfaces); only the locking is skipped.
    // Never compiled into the shipped binary.
    // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
    #[cfg(any(test, feature = "test-support"))]
    if test_store_lock_fault_get(dir).bypass_lock {
        return Ok(file);
    }
    file.lock_exclusive()
        .map(|()| file)
        .map_err(|e| StoreLockError::LockFailed(e.to_string()))
}

/// Open (creating) `<dir>/.store.lock`. The file carries no data;
/// its only purpose is the OS lock. Not a `.jsonl` file, so the
/// record loader never reads it as a record. The directory is
/// created first, so the interprocess exclusion holds from the
/// very first write to a fresh store (not only once the dir
/// exists); a load that creates an empty dir still reads an empty
/// store.
fn open_store_lock_file(dir: &Path) -> std::io::Result<std::fs::File> {
    // Test-only (FR7 P1.1/P1.2): stall or fail the lock-file open.
    // The stall is a barrier: `entered_open` proves the open was
    // attempted, so a test can assert a path never touches the lock
    // file at all.
    // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
    #[cfg(any(test, feature = "test-support"))]
    {
        let fault = test_store_lock_fault_get(dir);
        if fault.stall_open_ms > 0 {
            test_store_lock_fault_mark_entered_open(dir);
            std::thread::sleep(std::time::Duration::from_millis(fault.stall_open_ms));
        }
        if fault.fail_open {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Other,
                "test-injected store lock open failure",
            ));
        }
    }
    std::fs::create_dir_all(dir)?;
    std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .open(dir.join(".store.lock"))
}

/// The bound for a takeover / repair lock acquisition (FR6
/// P1.3): a bounded caller that cannot acquire the store guard
/// within 250 ms returns [`AttemptDisposition::Pending`] (or
/// skips the repair) instead of waiting on the same I/O the
/// durable worker holds. Short enough to keep a timeout waiter
/// within its budget, long enough to absorb ordinary contention.
const TAKEOVER_LOCK_BOUND: Duration = Duration::from_millis(250);

/// One framed record line (FR7 P1.3): strict framing for the
/// record store. The checksum is `record_digest(&record)`
/// (SHA-256 over the canonical record JSON); the loader requires
/// `v == 1` and a matching checksum, and — for certification — a
/// matching commit line (see [`FramedCommit`]). A bare record JSON
/// line (the pre-FR7 format) is not a frame and is skipped with
/// an `uncertain:` warning: no legacy fallback.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct FramedRecord {
    v: u32,
    sha256: String,
    record: AttemptRecord,
}

/// The commit line for one framed record (FR7 P1.3): the second
/// line of a two-phase append. A record is certified only when
/// its frame line AND its commit line are both durable in the
/// file — a frame line without its commit line is an uncertain
/// write (its sync, dir sync, or readback failed, or the process
/// crashed mid-append) and is never loaded as a decision. This
/// is durable in the bytes themselves, so it survives a real
/// crash/restart: no process-local state is needed to keep an
/// unproven write uncertain.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct FramedCommit {
    v: u32,
    commit: String,
}

/// Sync a record directory (FR7 P1.3): the file's creation and
/// size must survive a crash, not just its contents. Unix: open
/// the directory and sync it. Windows: open for write with
/// `FILE_FLAG_BACKUP_SEMANTICS` (`0x02000000`) and flush —
/// FlushFileBuffers requires a write-capable handle (FR9). A
/// failure fails the append — directory sync is required, not
/// best-effort.
fn sync_record_dir(dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::fs::File::open(dir)?.sync_all()
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FR9: the handle MUST be opened for write. FlushFileBuffers
        // requires a write-capable handle — a read-only directory
        // handle fails with ERROR_ACCESS_DENIED (os error 5) on
        // real Windows 11 (battery 2026-12-02: both new FR8 W tests
        // and ~69 owned_process unit tests failed on exactly this).
        // The handle is only flushed, never written through.
        std::fs::OpenOptions::new()
            .write(true)
            .custom_flags(0x02000000) // FILE_FLAG_BACKUP_SEMANTICS
            .open(dir)?
            .sync_all()
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = dir;
        Ok(())
    }
}

/// The stable digest of one record (FR6 P1.1): SHA-256 hex (64
/// chars) over the record's canonical JSON (the serialized struct
/// fields, in order). A reconciliation successor binds to this
/// digest, so a release can prove it releases the exact record
/// the operator verified — not a same-generation replacement with
/// different content. SHA-256 (not FNV-1a) is the authority
/// digest: a 64-bit non-cryptographic hash is not proof of exact
/// identity for a release decision.
fn record_digest(record: &AttemptRecord) -> String {
    use sha2::Digest;
    let json = serde_json::to_string(record).unwrap_or_default();
    let mut hasher = sha2::Sha256::new();
    hasher.update(json.as_bytes());
    format!("{:x}", hasher.finalize())
}

/// True for a record disposition that is terminal: the attempt
/// is over (succeeded, failed, cancelled, uncertain, or
/// reconciled), as opposed to a pending record (reserved,
/// cleanup_pending) that leaves the key unresolved.
fn is_terminal_disposition(disposition: &str) -> bool {
    matches!(
        disposition,
        "succeeded" | "failed" | "cancelled" | "uncertain" | "reconciled"
    )
}

/// True when two records agree on everything a terminal record
/// certifies: the disposition, the reason, the publication proof,
/// the late-commit flag, and — for reconciled records — the typed
/// verified evidence. The timestamp is deliberately not compared —
/// a duplicate re-write of the same outcome may carry a different
/// recording time. FR6 P1.1: same-generation reconciled records
/// with different evidence are a conflicting tie (fail closed),
/// even when their references match.
fn terminal_dispositions_agree(a: &AttemptRecord, b: &AttemptRecord) -> bool {
    a.disposition == b.disposition
        && a.reason == b.reason
        && a.publication_proof == b.publication_proof
        && a.late_commit == b.late_commit
        && a.reconciliation_evidence == b.reconciliation_evidence
}

/// True when a durable record certifies the same terminal
/// outcome as a disposition: the same disposition name, reason,
/// publication proof, and late-commit flag. Used wherever a
/// writer must tell whether the durable latest already names
/// the outcome it is about to commit (a repair, or a terminal
/// commit reusing an attempt id).
fn record_matches_disposition(record: &AttemptRecord, disp: &AttemptDisposition) -> bool {
    let (disposition_name, reason, publication_proof, late_commit) = match disp {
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
        // FR6 P1.3: Pending is return-only and never has a durable
        // record, so no record can match it. See from_disposition.
        AttemptDisposition::Pending => return false,
    };
    record.disposition == disposition_name
        && record.reason == reason
        && record.publication_proof == publication_proof
        && record.late_commit == late_commit
}

/// The conflicting-terminal-tie check (FR5 P1.3): among the
/// terminal records for one exact identity (project/step/
/// attempt/request token) at the highest generation present,
/// if two disagree on what the terminal outcome was, the store
/// is ambiguous and the restart must fail closed —
/// later-line-wins would silently pick one outcome. Records
/// carrying a different request token are a different identity
/// and never conflict with each other. Returns a description of
/// the conflict, or `None` when the terminal records at the max
/// generation all agree (or there are none).
fn terminal_tie_conflict(
    records: &[AttemptRecord],
    project_id: &str,
    step_id: &str,
    attempt_id: &str,
    request_token: &str,
) -> Option<String> {
    let max_gen = records
        .iter()
        .filter(|r| {
            r.project_id == project_id
                && r.step_id == step_id
                && r.attempt_id == attempt_id
                && r.request_token == request_token
        })
        .map(|r| r.generation)
        .max()?;
    let terminal: Vec<&AttemptRecord> = records
        .iter()
        .filter(|r| {
            r.project_id == project_id
                && r.step_id == step_id
                && r.attempt_id == attempt_id
                && r.request_token == request_token
                && r.generation == max_gen
                && is_terminal_disposition(&r.disposition)
        })
        .collect();
    let first = terminal.first()?;
    for other in &terminal[1..] {
        if !terminal_dispositions_agree(first, other) {
            return Some(format!(
                "attempt {project_id}/{step_id}/{attempt_id} (token {request_token}) has conflicting terminal records \
                 at generation {max_gen}: {:?} vs {:?}",
                (first.disposition.clone(), first.reason.clone()),
                (other.disposition.clone(), other.reason.clone())
            ));
        }
    }
    None
}

/// The latest record for one attempt (FR5 P1.2/P1.3): the
/// highest generation wins; at the max generation a terminal
/// record supersedes a pending record (the terminal outcome is
/// the authoritative one), and among agreeing terminal records
/// the first in file order stands. A conflicting terminal tie
/// at the max generation is NOT resolved here — the loader
/// warns about it and the callers fail closed.
fn latest_record_for_attempt<'a>(
    records: &'a [AttemptRecord],
    project_id: &str,
    step_id: &str,
    attempt_id: &str,
) -> Option<&'a AttemptRecord> {
    let max_gen = records
        .iter()
        .filter(|r| {
            r.project_id == project_id && r.step_id == step_id && r.attempt_id == attempt_id
        })
        .map(|r| r.generation)
        .max()?;
    // A terminal record at the max generation supersedes a
    // pending record there; the LAST terminal record in file
    // order is the latest write (records for different tokens
    // are different identities, and the later line is the more
    // recent state for the attempt).
    let terminal = records.iter().rev().find(|r| {
        r.project_id == project_id
            && r.step_id == step_id
            && r.attempt_id == attempt_id
            && r.generation == max_gen
            && is_terminal_disposition(&r.disposition)
    });
    if let Some(t) = terminal {
        return Some(t);
    }
    // No terminal record at the max generation: the last record
    // written at that generation is the latest.
    records.iter().rev().find(|r| {
        r.project_id == project_id
            && r.step_id == step_id
            && r.attempt_id == attempt_id
            && r.generation == max_gen
    })
}

/// Append one attempt record (one JSON object per line) to the
/// attempt-private record file `<record_dir>/<attempt_id>.jsonl`,
/// created exclusively per attempt. Appending is single-writer by
/// design (the attempt owner); a terminal installer and a
/// takeover installing blocking uncertainty may still race on the
/// same file, so each append is a single O_APPEND `write_all` of
/// the whole line — the reader always sees whole lines, never two
/// records interleaved mid-line.
///
/// FR5 P1.2: every writer serializes through the shared
/// record-store lock ([`record_store_lock`]); the public entry
/// point acquires it and delegates to
/// [`append_attempt_record_locked`]. Callers that already hold
/// the lock (a terminal commit, a takeover claim) call the
/// locked variant directly — the lock is not re-entrant.
pub fn append_attempt_record(record_dir: &Path, record: &AttemptRecord) -> Result<PathBuf, String> {
    // FR7 P1.1: a lock failure is a typed error — the append
    // fails, zero writes, never degrades.
    let _guard = record_store_lock_for(Some(record_dir)).map_err(|e| e.to_string())?;
    append_attempt_record_locked(record_dir, record)
}

/// The locked append (FR5 P1.2): the caller holds the shared
/// record-store lock. A test-injected delay stalls here WITH the
/// lock held, so a concurrent writer or release is sequenced
/// strictly after this append.
///
/// Fix round 16: crate-visible, so a synthesis transaction that
/// already holds the guard (reservation, proof claim, terminal
/// commit, operator release) appends without re-acquiring it —
/// the lock is not re-entrant.
// FR20: `pub`, not `pub(crate)` — the binary crate's
// `pptx_narration_synthesis` module imports this from the library
// crate, and `pub(crate)` is invisible across the crate boundary
// (E0603 on the Windows build).
pub fn append_attempt_record_locked(
    record_dir: &Path,
    record: &AttemptRecord,
) -> Result<PathBuf, String> {
    // The filename is the identity: a record whose attempt id is
    // not a single path component must never be written, or two
    // identities could alias to one file (or escape the store).
    if !valid_id_component(&record.attempt_id) {
        return Err(format!(
            "refusing to write a record for invalid attempt id {:?}: \
             record filenames must be single path components",
            record.attempt_id
        ));
    }
    // Test-only fault injection (FR5): see
    // `TEST_RECORD_APPEND_FAULTS`. The fault is read once, before
    // any I/O: a failing append writes nothing, and a delayed
    // append stalls before the write (on the fixed code, under
    // the store lock) while the caller waits on `entered`.
    // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
    #[cfg(any(test, feature = "test-support"))]
    {
        let fault = {
            let faults = TEST_RECORD_APPEND_FAULTS
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            match faults.get(record_dir) {
                Some(f) => *f,
                None => TestAppendFault::default(),
            }
        };
        if fault.fail {
            return Err("test-injected record append failure".to_string());
        }
        if fault.delay_ms > 0 {
            {
                let mut faults = TEST_RECORD_APPEND_FAULTS
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if let Some(f) = faults.get_mut(record_dir) {
                    f.entered = true;
                    f.entered_count += 1;
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(fault.delay_ms));
            {
                let mut faults = TEST_RECORD_APPEND_FAULTS
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if let Some(f) = faults.get_mut(record_dir) {
                    f.entered = false;
                }
            }
        }
    }
    std::fs::create_dir_all(record_dir).map_err(|e| format!("cannot create record dir: {e}"))?;
    let path = record_dir.join(format!("{}.jsonl", record.attempt_id));
    // FR7 P1.3 — strict framed, two-phase append. The prior
    // length is established FIRST: any metadata error other than
    // NotFound fails the append before writing, so prior history
    // is never truncated on unknown length.
    let prior_len = match std::fs::metadata(&path) {
        Ok(m) => m.len(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
        Err(e) => {
            return Err(format!(
                "cannot establish prior record length for {}: {e}",
                path.display()
            ));
        }
    };
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        // FR12: the handle MUST be a plain write handle — no
        // `.append(true)`. FR10 added `.write(true)` beside
        // `.append(true)` believing it made the handle
        // write-capable, but Rust std's Windows access mapping
        // (`get_access_mode`) matches on `append` first: with
        // append set, the access is `FILE_GENERIC_WRITE &
        // !FILE_WRITE_DATA` no matter what `write` says, so
        // `.write(true)` was a no-op and the rollback's `set_len`
        // — `SetFileInformationByHandle(FileEndOfFileInfo)`,
        // which requires `FILE_WRITE_DATA` — stayed
        // systematically denied on Windows (the FR11 battery
        // still failed fr6 identically). With append dropped,
        // the access is plain `GENERIC_WRITE` (which includes
        // `FILE_WRITE_DATA`), so the rollback truncates. Writes
        // still land at EOF: every append runs under the shared
        // record-store lock, so an explicit seek-to-end before
        // each write cannot interleave with another writer.
        // Same access-correction pattern FR9 applied to the
        // directory handle in `sync_record_dir`.
        .write(true)
        .open(&path)
        .map_err(|e| format!("cannot open record file: {e}"))?;
    // The frame line and its commit line: the record is certified
    // only when BOTH are durable in the file.
    let digest = record_digest(record);
    let frame = FramedRecord {
        v: 1,
        sha256: digest.clone(),
        record: record.clone(),
    };
    let frame_line =
        serde_json::to_string(&frame).map_err(|e| format!("cannot serialize record: {e}"))?;
    let frame_bytes = format!("{frame_line}\n");
    let commit_line = serde_json::to_string(&FramedCommit {
        v: 1,
        commit: digest.clone(),
    })
    .map_err(|e| format!("cannot serialize record commit: {e}"))?;
    let commit_bytes = format!("{commit_line}\n");
    // Rollback: truncate to the prior length, sync, and verify
    // the length. A failed or unverified rollback still returns
    // Err from the append — the bytes left behind are uncertain
    // by construction (a frame line without its commit line, or
    // a torn frame line failing its digest), so the loader warns
    // and skips them. No destructive truncation of prior history
    // on unknown length: the prior length was established above.
    // FR8 P1: rollback is best-effort — a `set_len` can fail,
    // so it can never be made infallible, and its outcome never
    // certifies anything. The loader's recovery certification is
    // the authority for any complete pair a failed rollback
    // leaves behind: the pair certifies only under the compound
    // guard, never because the rollback did or did not run.
    // FR12: the handle above is now a plain write handle (no
    // append mode), so the rollback's `set_len` is no longer
    // systematically denied on Windows — FR10's `.write(true)`
    // beside `.append(true)` was a no-op under Rust std's
    // access mapping, which is why fr6 still failed identically
    // at FR11. The best-effort caveat still stands for any
    // other `set_len` failure; a failed verification is logged
    // so a battery can see it instead of silently passing an
    // uncertain append.
    let rollback = |file: &mut std::fs::File| -> bool {
        // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
        #[cfg(any(test, feature = "test-support"))]
        let truncate_failed = {
            let faults = TEST_RECORD_APPEND_FAULTS
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            faults
                .get(record_dir)
                .map(|f| f.fail_truncate)
                .unwrap_or(false)
        };
        // FR21: the non-test arm of the test-support gate.
        #[cfg(not(any(test, feature = "test-support")))]
        let truncate_failed = false;
        if !truncate_failed {
            let _ = file.set_len(prior_len);
            let _ = file.sync_all();
        }
        let verified = std::fs::metadata(&path)
            .map(|m| m.len() == prior_len)
            .unwrap_or(false);
        if !verified {
            eprintln!(
                "owned_process: record rollback did not restore prior length for {}",
                path.display()
            );
        }
        verified
    };
    use std::io::{Seek, Write};
    // Seek to EOF explicitly (see the open above): with no
    // append mode the handle starts at offset 0, and every
    // write must land at EOF. The store lock serializes
    // appends, so no writer can interleave between the seek
    // and the write.
    if let Err(e) = file.seek(std::io::SeekFrom::End(0)) {
        return Err(format!("cannot seek record file to end: {e}"));
    }
    // One write for the whole frame line: a concurrent appender
    // (a terminal installer racing a takeover) cannot interleave
    // mid-line; the reader sees whole lines or none.
    // Test-only (FR7 P1.3): a partial write — a prefix of the
    // frame line lands, then the write is reported failed.
    // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
    #[cfg(any(test, feature = "test-support"))]
    let write_result = {
        let partial_write = {
            let faults = TEST_RECORD_APPEND_FAULTS
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            faults
                .get(record_dir)
                .map(|f| f.partial_write)
                .unwrap_or(false)
        };
        if partial_write {
            let half = frame_bytes.len() / 2;
            let _ = file.write_all(&frame_bytes.as_bytes()[..half]);
            Err(std::io::Error::new(
                std::io::ErrorKind::Other,
                "test-injected partial record write",
            ))
        } else {
            file.write_all(frame_bytes.as_bytes())
        }
    };
    // FR21: the non-test arm of the test-support gate.
    #[cfg(not(any(test, feature = "test-support")))]
    let write_result = file.write_all(frame_bytes.as_bytes());
    if let Err(e) = write_result {
        rollback(&mut file);
        return Err(format!("cannot write record: {e}"));
    }
    // Durability: the frame line is fsynced before the commit
    // line is written. A failed sync is a failed write, never a
    // silent success.
    // Test-only: the `fail_sync` fault reports the sync as failed
    // after the write (both syncs — a persistent sync failure
    // fails every sync). The `fail_second_sync` fault (FR8 P1)
    // fails only the commit sync below, so the frame sync
    // succeeds and a complete frame+commit can remain readable.
    // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
    #[cfg(any(test, feature = "test-support"))]
    let fail_sync = {
        let faults = TEST_RECORD_APPEND_FAULTS
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        faults.get(record_dir).map(|f| f.fail_sync).unwrap_or(false)
    };
    // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
    #[cfg(any(test, feature = "test-support"))]
    let fail_second_sync = {
        let faults = TEST_RECORD_APPEND_FAULTS
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        faults
            .get(record_dir)
            .map(|f| f.fail_second_sync)
            .unwrap_or(false)
    };
    let sync_result = file.sync_all();
    // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
    #[cfg(any(test, feature = "test-support"))]
    let sync_result = if fail_sync {
        Err(std::io::Error::new(
            std::io::ErrorKind::Other,
            "test-injected record sync failure",
        ))
    } else {
        sync_result
    };
    if let Err(e) = sync_result {
        rollback(&mut file);
        return Err(format!("cannot sync record file: {e}"));
    }
    // The commit line: written and synced after the frame line.
    // Only when both lines are durable is the record certified.
    // Seek to EOF again (see above): the frame sync does not
    // move the position, but the seek makes the append explicit
    // rather than positional.
    if let Err(e) = file.seek(std::io::SeekFrom::End(0)) {
        rollback(&mut file);
        return Err(format!("cannot seek record file to end: {e}"));
    }
    if let Err(e) = file.write_all(commit_bytes.as_bytes()) {
        rollback(&mut file);
        return Err(format!("cannot write record commit: {e}"));
    }
    let sync_result = file.sync_all();
    // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
    #[cfg(any(test, feature = "test-support"))]
    let sync_result = if fail_sync || fail_second_sync {
        Err(std::io::Error::new(
            std::io::ErrorKind::Other,
            "test-injected record sync failure",
        ))
    } else {
        sync_result
    };
    if let Err(e) = sync_result {
        rollback(&mut file);
        return Err(format!("cannot sync record file: {e}"));
    }
    // Directory sync is REQUIRED (FR7 P1.3): the file's creation
    // and size must survive a crash, not just its contents. A
    // failure fails the append (with rollback), never a silent
    // success.
    let dir_sync_result = sync_record_dir(record_dir);
    // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
    #[cfg(any(test, feature = "test-support"))]
    let dir_sync_result = {
        let fail_dir_sync = {
            let faults = TEST_RECORD_APPEND_FAULTS
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            faults
                .get(record_dir)
                .map(|f| f.fail_dir_sync)
                .unwrap_or(false)
        };
        if fail_dir_sync {
            Err(std::io::Error::new(
                std::io::ErrorKind::Other,
                "test-injected record dir sync failure",
            ))
        } else {
            dir_sync_result
        }
    };
    if let Err(e) = dir_sync_result {
        rollback(&mut file);
        return Err(format!("cannot sync record dir: {e}"));
    }
    // Exact durable readback (FR7 P1.3): re-read the appended
    // byte range and verify it equals the written frame + commit
    // bytes. A mismatch (or an unreadable range) fails the
    // append — the record is not certified.
    {
        use std::io::{Read, Seek, SeekFrom};
        let mut expected = frame_bytes.into_bytes();
        expected.extend_from_slice(commit_bytes.as_bytes());
        let readback = (|| -> std::io::Result<Vec<u8>> {
            let mut f = std::fs::File::open(&path)?;
            f.seek(SeekFrom::Start(prior_len))?;
            let mut buf = Vec::new();
            f.read_to_end(&mut buf)?;
            Ok(buf)
        })();
        match readback {
            Ok(bytes) if bytes == expected => {}
            Ok(_) => {
                rollback(&mut file);
                return Err(format!("record readback mismatch for {}", path.display()));
            }
            Err(e) => {
                rollback(&mut file);
                return Err(format!("cannot read back record {}: {e}", path.display()));
            }
        }
    }
    Ok(path)
}

/// Load every attempt record from `<record_dir>/*.jsonl` (the
/// restart side of [`append_attempt_record`]). Records are returned
/// in file order; a malformed line is skipped with its file named in
/// the returned warnings — a corrupt line must not hide the
/// uncertain dispositions the restart needs to see. Returns
/// `(records, warnings)`.
///
/// FR6 P1.1: every reader serializes through the shared
/// record-store guard, so a release cannot read a half-written
/// store. The public entry point acquires it and delegates to
/// [`load_attempt_records_locked`].
pub fn load_attempt_records(record_dir: &Path) -> (Vec<AttemptRecord>, Vec<String>) {
    // FR7 P1.1: a lock failure is a typed error surfaced as an
    // "unavailable" warning — zero records, never a degraded read.
    match record_store_lock_for(Some(record_dir)) {
        Ok(_guard) => load_attempt_records_locked(record_dir),
        Err(e) => (
            Vec::new(),
            vec![format!("record store unavailable: {e}; no records loaded")],
        ),
    }
}

/// The locked loader (FR5 P1.2): the caller holds the shared
/// record-store lock.
///
/// Fix round 16: crate-visible, so a synthesis transaction that
/// already holds the guard reads the store without re-acquiring
/// it — the lock is not re-entrant.
///
/// The store is fail-closed: an unreadable directory (anything other
/// than "not found", which is the fresh-store case) warns; a
/// directory entry that cannot be read warns; a symlink or any other
/// non-regular file is never followed and warns; and a record whose
/// attempt id does not match its filename (or is not a single path
/// component) is skipped with a warning — the filename is the
/// identity, so a mismatched record cannot be trusted to belong to
/// the attempt it names.
// FR20: `pub`, not `pub(crate)` — the binary crate's
// `pptx_narration_synthesis` module imports this from the library
// crate, and `pub(crate)` is invisible across the crate boundary
// (E0603 on the Windows build).
pub fn load_attempt_records_locked(record_dir: &Path) -> (Vec<AttemptRecord>, Vec<String>) {
    let mut records = Vec::new();
    let mut warnings = Vec::new();
    let entries = match std::fs::read_dir(record_dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return (records, warnings),
        Err(e) => {
            warnings.push(format!(
                "cannot read record dir {}: {e}",
                record_dir.display()
            ));
            return (records, warnings);
        }
    };
    let mut paths: Vec<PathBuf> = Vec::new();
    for entry in entries {
        let entry = match entry {
            Ok(e) => e,
            Err(e) => {
                warnings.push(format!(
                    "cannot read record dir entry in {}: {e}",
                    record_dir.display()
                ));
                continue;
            }
        };
        let path = entry.path();
        if !path
            .extension()
            .map(|x| x == "jsonl")
            .unwrap_or(false)
        {
            continue;
        }
        // The store is a flat directory of real files: a symlink or
        // any other non-file is never followed or loaded.
        let file_type = match entry.file_type() {
            Ok(t) => t,
            Err(e) => {
                warnings.push(format!("cannot stat {}: {e}", path.display()));
                continue;
            }
        };
        if file_type.is_symlink() {
            warnings.push(format!(
                "record entry {} is a symlink; not followed",
                path.display()
            ));
            continue;
        }
        if !file_type.is_file() {
            warnings.push(format!(
                "record entry {} is not a regular file; skipped",
                path.display()
            ));
            continue;
        }
        paths.push(path);
    }
    paths.sort();
    for path in paths {
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        let text = match std::fs::read_to_string(&path) {
            Ok(t) => t,
            Err(e) => {
                warnings.push(format!("cannot read {}: {e}", path.display()));
                continue;
            }
        };
        // FR7 P1.3 — strict framed records with two-phase commit.
        // A frame line is certified only when its commit line is
        // present in the same file; a frame without a commit is
        // an uncertain write (its sync, dir sync, or readback
        // failed, or the process crashed mid-append) and is never
        // loaded as a decision. A line that is not a valid frame
        // (torn write, corrupt bytes, legacy bare record JSON) is
        // skipped with an `uncertain:` warning — no legacy
        // fallback.
        //
        // FR8 P1 — ordered adjacent one-to-one frame/commit
        // pairs. A commit line certifies ONLY the immediately
        // preceding frame with the same digest: a commit before
        // its frame, an orphan commit, a duplicate commit line,
        // and a commit that does not match the pending frame are
        // all rejected, and a later frame may never borrow an old
        // commit. Two byte-identical adjacent pairs are still two
        // valid pairs (FR5 agreeing-duplicates rule — a
        // repair-append duplicating the installed disposition
        // names the same outcome twice); only the extra commit
        // line, not the repeated pair, is a duplicate. A final
        // line without its newline terminator is a torn /
        // interrupted append and is never certified, even when it
        // parses. Every rejection warns naming the file, so the
        // history is ambiguous for that attempt and every
        // authority path HOLDs.
        let mut certified: Vec<(usize, FramedRecord)> = Vec::new();
        let mut pending: Option<(usize, FramedRecord)> = None;
        let unterminated_final = !text.is_empty() && !text.ends_with('\n');
        let line_count = text.lines().count();
        for (n, raw_line) in text.lines().enumerate() {
            let line_no = n + 1;
            if line_no == line_count && unterminated_final {
                // The final line never got its newline: the
                // append was interrupted before the line closed.
                // The bytes may parse, but they were never
                // closed — never certify them.
                if let Some((pn, _)) = pending.take() {
                    warnings.push(format!(
                        "uncertain write {}:{}: record has no commit line; skipped",
                        path.display(),
                        pn + 1
                    ));
                }
                warnings.push(format!(
                    "uncertain record {}:{}: final line has no newline terminator; skipped",
                    path.display(),
                    line_no
                ));
                continue;
            }
            let line = raw_line.trim();
            if line.is_empty() {
                continue;
            }
            // A commit line certifies only the pending frame with
            // the same digest. Anything else is an orphan: a
            // commit before its frame, a commit with no frame at
            // all, a duplicate commit line, or a commit for a
            // different digest.
            if let Ok(commit) = serde_json::from_str::<FramedCommit>(line) {
                if commit.v == 1 {
                    match pending.take() {
                        Some((pn, frame)) if frame.sha256 == commit.commit => {
                            certified.push((pn, frame));
                        }
                        Some((pn, _frame)) => {
                            warnings.push(format!(
                                "uncertain write {}:{}: record has no commit line; skipped",
                                path.display(),
                                pn + 1
                            ));
                            warnings.push(format!(
                                "orphan commit {}:{}: commit line has no preceding frame with a matching digest; skipped",
                                path.display(),
                                line_no
                            ));
                        }
                        None => {
                            warnings.push(format!(
                                "orphan commit {}:{}: commit line has no preceding frame with a matching digest; skipped",
                                path.display(),
                                line_no
                            ));
                        }
                    }
                    continue;
                }
                // A commit line with a bad version is not a frame
                // either: fall through to the frame parse, which
                // warns it as an unknown record shape.
            }
            match serde_json::from_str::<FramedRecord>(line) {
                Ok(frame) => {
                    if frame.v != 1 || frame.sha256 != record_digest(&frame.record) {
                        if let Some((pn, _)) = pending.take() {
                            warnings.push(format!(
                                "uncertain write {}:{}: record has no commit line; skipped",
                                path.display(),
                                pn + 1
                            ));
                        }
                        warnings.push(format!(
                            "uncertain record {}:{}: bad frame version or checksum; skipped",
                            path.display(),
                            line_no
                        ));
                        continue;
                    }
                    // A new frame displaces the pending one: the
                    // pending frame has no commit line of its own.
                    if let Some((pn, _)) = pending.take() {
                        warnings.push(format!(
                            "uncertain write {}:{}: record has no commit line; skipped",
                            path.display(),
                            pn + 1
                        ));
                    }
                    pending = Some((n, frame));
                }
                Err(_) => {
                    if let Some((pn, _)) = pending.take() {
                        warnings.push(format!(
                            "uncertain write {}:{}: record has no commit line; skipped",
                            path.display(),
                            pn + 1
                        ));
                    }
                    warnings.push(format!(
                        "uncertain record {}:{}: malformed line; skipped",
                        path.display(),
                        line_no
                    ));
                }
            }
        }
        if let Some((pn, _)) = pending.take() {
            warnings.push(format!(
                "uncertain write {}:{}: record has no commit line; skipped",
                path.display(),
                pn + 1
            ));
        }
        // Identity check, then recovery certification (FR8 P1):
        // a structurally valid pair is treated as durable ONLY
        // after the compound guard re-proves it — the file is
        // re-synced, the directory is re-synced, and an exact
        // readback matches the bytes first read. Any failure
        // HOLDs the whole file's pairs: nothing from the file is
        // certified, and the warning names the file so every
        // authority path refuses. The loader never mutates the
        // store as authority — no rollback, no truncation.
        let mut file_records: Vec<AttemptRecord> = Vec::new();
        for (n, frame) in certified {
            let r = frame.record;
            if !valid_id_component(&r.attempt_id) || r.attempt_id != stem {
                warnings.push(format!(
                    "record {}:{} has attempt id {:?} but its file is {:?}; skipped",
                    path.display(),
                    n + 1,
                    r.attempt_id,
                    stem
                ));
                continue;
            }
            file_records.push(r);
        }
        if !file_records.is_empty() {
            match certify_recovered_file(record_dir, &path, &text) {
                Ok(()) => records.extend(file_records),
                Err(e) => {
                    warnings.push(format!(
                        "uncertain recovery {}: {e}; no record from this file is certified",
                        path.display()
                    ));
                }
            }
        }
    }
    // FR5 P1.3: fail closed on conflicting same-generation
    // terminal records, not later-line-wins. One `conflict:`
    // warning per conflicted attempt; the callers refuse on it
    // (verify/release/clear) or poison the key (restore).
    {
        let mut seen: Vec<(String, String, String, String)> = Vec::new();
        for r in &records {
            let key = (
                r.project_id.clone(),
                r.step_id.clone(),
                r.attempt_id.clone(),
                r.request_token.clone(),
            );
            if seen.contains(&key) {
                continue;
            }
            seen.push(key);
            if let Some(desc) = terminal_tie_conflict(
                &records,
                &r.project_id,
                &r.step_id,
                &r.attempt_id,
                &r.request_token,
            ) {
                warnings.push(format!("conflict: {desc}"));
            }
        }
    }
    (records, warnings)
}

/// Recovery certification under the compound guard (FR8 P1): a
/// structurally valid frame/commit pair is treated as durable
/// ONLY after (1) the file is re-synced, (2) the record
/// directory is re-synced, and (3) an exact readback of the
/// whole file matches the bytes first read. Any failure HOLDs:
/// the caller loads nothing from the file and warns naming it.
/// A successful fsync IS the durability proof — the bytes were
/// on stable storage at that moment — so a complete pair that
/// passes the guard is a recovered committed outcome, explicitly
/// distinct from the pending/uncertain caller response of an
/// append that returned `Err` because it could not prove
/// durability at append time. The loader never mutates the store
/// here: no rollback, no truncation — a failed guard leaves the
/// bytes in place and the outcome uncertain, never clean and
/// never silently dropped. The directory sync is required, not
/// best-effort: the file's creation and size must survive a
/// crash, not just its contents (on Windows the directory handle
/// is opened with `FILE_FLAG_BACKUP_SEMANTICS` and flushed; its
/// runtime proof is owed on real Windows).
fn certify_recovered_file(
    record_dir: &Path,
    path: &Path,
    first_read: &str,
) -> Result<(), String> {
    // (1) Re-sync the file. The handle must be opened with write
    // access on Windows: FlushFileBuffers requires a write-capable
    // handle and fails with ERROR_ACCESS_DENIED on a read-only one
    // (confirmed on real Windows 11 hardware, FR9 — the FR8
    // verdict flagged this read-only open explicitly). On Linux a
    // read-only open is enough: fsync flushes the page cache to
    // stable storage.
    #[cfg(windows)]
    let file = std::fs::OpenOptions::new()
        .write(true)
        .open(path)
        .map_err(|e| format!("cannot open record file for recovery sync: {e}"))?;
    #[cfg(not(windows))]
    let file = std::fs::File::open(path)
        .map_err(|e| format!("cannot open record file for recovery sync: {e}"))?;
    let sync_result = file.sync_all();
    // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
    #[cfg(any(test, feature = "test-support"))]
    let sync_result = {
        let fail_recovery_sync = {
            let faults = TEST_RECORD_APPEND_FAULTS
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            faults
                .get(record_dir)
                .map(|f| f.fail_recovery_sync)
                .unwrap_or(false)
        };
        if fail_recovery_sync {
            Err(std::io::Error::new(
                std::io::ErrorKind::Other,
                "test-injected recovery sync failure",
            ))
        } else {
            sync_result
        }
    };
    sync_result.map_err(|e| format!("recovery file sync failed: {e}"))?;
    // (2) Re-sync the directory (required, not best-effort).
    let dir_result = sync_record_dir(record_dir);
    // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
    #[cfg(any(test, feature = "test-support"))]
    let dir_result = {
        let fail_recovery_dir_sync = {
            let faults = TEST_RECORD_APPEND_FAULTS
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            faults
                .get(record_dir)
                .map(|f| f.fail_recovery_dir_sync)
                .unwrap_or(false)
        };
        if fail_recovery_dir_sync {
            Err(std::io::Error::new(
                std::io::ErrorKind::Other,
                "test-injected recovery directory sync failure",
            ))
        } else {
            dir_result
        }
    };
    dir_result.map_err(|e| format!("recovery directory sync failed: {e}"))?;
    // (3) Exact readback: the bytes re-read now must equal the
    // bytes first read. A mismatch means the first read was torn
    // or the file changed under the lock — either way the pair
    // is not proven.
    let second_read = std::fs::read_to_string(path)
        .map_err(|e| format!("cannot re-read record file for recovery: {e}"))?;
    // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
    #[cfg(any(test, feature = "test-support"))]
    let second_read = {
        let fail_recovery_readback = {
            let faults = TEST_RECORD_APPEND_FAULTS
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            faults
                .get(record_dir)
                .map(|f| f.fail_recovery_readback)
                .unwrap_or(false)
        };
        if fail_recovery_readback {
            // Simulate a torn second read: the bytes differ from
            // the first read.
            format!("{second_read} ")
        } else {
            second_read
        }
    };
    if second_read != first_read {
        return Err("recovery readback mismatch: the bytes re-read differ from the first read"
            .to_string());
    }
    Ok(())
}

/// True when the loader warnings make one attempt's history
/// ambiguous (FR7 P1.3): a warning names that attempt's file
/// (`<attempt_id>.jsonl`), or is a dir-level read failure, or is
/// a `conflict:` for that attempt. Callers refuse to mint a
/// generation or commit from ambiguous history — never guess.
fn store_history_ambiguous_for_attempt(warnings: &[String], attempt_id: &str) -> bool {
    let file_name = format!("{attempt_id}.jsonl");
    warnings.iter().any(|w| {
        w.contains(&file_name)
            || w.contains("cannot read record dir")
            || w.contains("cannot read record dir entry")
            || (w.starts_with("conflict:") && w.contains(attempt_id))
    })
}

/// Sub-budget for one reconcile call. The frozen
/// [`PublicationReconciler`] trait carries no deadline, so the call
/// runs on a worker thread and is cut off at this budget (or the
/// remaining dispatch budget, whichever is smaller): a reconciler
/// that blocks past the budget resolves to `Uncertain`, and a
/// `Confirmed` that arrives after the budget is downgraded to
/// `Uncertain` (the confirmation arrived too late to trust for this
/// dispatch). The worker thread itself is not killed — it owns only
/// the reconciler `Arc` and clones of the identity and the expected
/// output, and the reconciler contract is read-only, so no detached
/// thread mutates attempt state after the call returns.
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
    /// Test-only launch delay (milliseconds) applied after the child
    /// is resumed and before `launch` returns it to the spawner:
    /// the child is running but not yet installed in attempt state.
    /// It widens the post-resume / pre-install window so the
    /// launch/finalize ownership barrier is observable in a test
    /// (a finalize racing the launch must wait for the install,
    /// never certify a vacuous tree-zero proof). Not a failure, so
    /// it is deliberately excluded from [`LaunchFaults::any`].
    pub launch_delay_ms: u64,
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
    // FR21 (Group C): Debug so OwnedProcess can derive it (its only field has a manual Debug impl).
    #[derive(Debug)]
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
    // FR21 (Group C): Debug so the bin crate's tests can unwrap Results involving this type.
    #[derive(Debug)]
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
        /// Test-only proof fault (fix round 13): when set,
        /// `wait_tree_empty`, `terminate_and_reap`, and
        /// `join_readers` all fail as if the tree could not be
        /// proved dead. Lets the #872 module's fault tests
        /// exercise the blocking uncertain-cleanup paths
        /// deterministically. Never set in production code.
        // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
        #[cfg(any(test, feature = "test-support"))]
        fail_proof: std::sync::atomic::AtomicBool,
    }

    /// A launch failure, with whether the failure provably left no
    /// live tree behind (suspended child terminated+reaped, or never
    /// created). When `no_tree_proved` is false the attempt must go
    /// to `UncertainCleanup`, never to a clean `Failed`.
    // FR21 (Group C): Debug so the bin crate's tests can unwrap Results involving this type.
    #[derive(Debug)]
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
            // Test-only launch delay: the child is running, but the
            // spawner has not installed it in attempt state yet.
            // A finalize racing this window must wait for the
            // install, never certify a vacuous tree-zero proof.
            if spec.faults.launch_delay_ms > 0 {
                std::thread::sleep(Duration::from_millis(spec.faults.launch_delay_ms));
            }

            Ok(Self {
                identity,
                job,
                process: OwnedHandle::from_raw(pi.hProcess).expect("valid process handle"),
                stdout_reader,
                stderr_reader,
                exit_code: None,
                finalized: AtomicBool::new(false),
                // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
                #[cfg(any(test, feature = "test-support"))]
                fail_proof: std::sync::atomic::AtomicBool::new(false),
            })
        }

        pub fn identity(&self) -> &AttemptIdentity {
            &self.identity
        }

        /// Test-only (fix round 13): make the next tree-proof
        /// operations fail, so a test can exercise the
        /// uncertain-cleanup paths deterministically. The tree is
        /// left exactly as found; the `Drop` backstop still fires
        /// when the owner is dropped without finalize.
        // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
        #[cfg(any(test, feature = "test-support"))]
        pub fn set_fail_proof(&self, fail: bool) {
            self.fail_proof
                .store(fail, std::sync::atomic::Ordering::SeqCst);
        }

        // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
        #[cfg(any(test, feature = "test-support"))]
        fn proof_fault(&self) -> bool {
            self.fail_proof.load(std::sync::atomic::Ordering::SeqCst)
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
            // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
            #[cfg(any(test, feature = "test-support"))]
            if self.proof_fault() {
                return Err(OwnedProcessError::Timeout(
                    "injected fault: tree proof refused".to_string(),
                ));
            }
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
            // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
            #[cfg(any(test, feature = "test-support"))]
            if self.proof_fault() {
                return Err(OwnedProcessError::Timeout(
                    "injected fault: termination proof refused".to_string(),
                ));
            }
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
            // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
            #[cfg(any(test, feature = "test-support"))]
            if self.proof_fault() {
                return Err(OwnedProcessError::Timeout(
                    "injected fault: reader drain refused".to_string(),
                ));
            }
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

    /// Tri-state liveness of a process id (fix round 17, P1.3):
    /// the staleness check for a "proof_claimed" record — and, for
    /// a "reserved"/"cleanup_pending" record, its reserving
    /// process — whose claimant may have crashed, or exited
    /// normally after the shutdown sweep converted its marker.
    /// Only a positively observed non-`STILL_ACTIVE` exit state,
    /// or an open failure that positively means "no such
    /// process" (`ERROR_INVALID_PARAMETER`), is `Dead`. Any
    /// inconclusive query — an open failure for any other reason
    /// (including access denial: a process exists but cannot be
    /// queried) or a failed exit-code query after a successful
    /// open — is `Unknown` and must be treated as alive by every
    /// release path: a transient query failure must never release
    /// a live claimant. PID reuse can make a stale claim look live
    /// until the unrelated holder exits; that fails closed (a
    /// refused release), never the reverse.
    pub fn process_liveness(pid: u32) -> super::ProcessLiveness {
        // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
        #[cfg(any(test, feature = "test-support"))]
        if let Some(liveness) = super::test_liveness_override(pid) {
            return liveness;
        }
        use windows::Win32::Foundation::ERROR_INVALID_PARAMETER;
        use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
        let Ok(handle) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) })
        else {
            // Distinguish "no such process" from "exists but
            // unqueryable": only ERROR_INVALID_PARAMETER is a
            // positive observation of death. Every other open
            // failure fails closed as Unknown.
            if unsafe { GetLastError() } == ERROR_INVALID_PARAMETER {
                return super::ProcessLiveness::Dead;
            }
            return super::ProcessLiveness::Unknown;
        };
        let mut code = 0u32;
        let queried = (unsafe { GetExitCodeProcess(handle, &mut code) }).is_ok();
        let _ = unsafe { CloseHandle(handle) };
        if !queried {
            // Fix round 17, P1.3: a failed exit-code query after
            // a successful open is inconclusive — it must NOT be
            // read as dead.
            return super::ProcessLiveness::Unknown;
        }
        if code == STILL_ACTIVE.0 as u32 {
            super::ProcessLiveness::Alive
        } else {
            super::ProcessLiveness::Dead
        }
    }

    /// Whether a process id is still alive (fix round 16): the
    /// staleness check for a "proof_claimed" record, whose claimant
    /// may have crashed — or exited normally after the shutdown
    /// sweep converted its marker. Fail-closed: true unless the
    /// process is positively dead (see `process_liveness`).
    pub fn is_process_alive(pid: u32) -> bool {
        process_liveness(pid) != super::ProcessLiveness::Dead
    }

    /// Positively observed process creation time ("start identity"),
    /// queried once at claim/reservation time and persisted
    /// alongside the PID (PID-reuse hardening, PR #872): a bare PID
    /// cannot tell a process the OS has since recycled that number
    /// for apart from the process that actually wrote the claim, so
    /// the claim/release path also records this. `GetProcessTimes`'
    /// creation-time `FILETIME`, packed into a `u64` (100 ns ticks
    /// since 1601-01-01 — opaque other than for equality, never
    /// interpreted as a wall-clock value). `None` only when the time
    /// itself cannot be established (no such process, or a query
    /// failure after a successful open) — a caller persisting a
    /// claim tag falls back to a PID-only marker in that case, which
    /// the reading side treats as "no start identity available" (the
    /// pre-hardening behavior), never as a reason to fail open.
    pub fn process_start_time(pid: u32) -> Option<u64> {
        use windows::Win32::Foundation::FILETIME;
        use windows::Win32::System::Threading::{
            GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
        let mut creation = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        let queried = (unsafe {
            GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user)
        })
        .is_ok();
        let _ = unsafe { CloseHandle(handle) };
        if !queried {
            return None;
        }
        Some(((creation.dwHighDateTime as u64) << 32) | creation.dwLowDateTime as u64)
    }

    /// Tri-state liveness of a *specific process identity* — a PID
    /// plus the creation time recorded for it at claim time
    /// (PID-reuse hardening, PR #872). `process_liveness` alone
    /// answers only "is some process alive at this PID right now";
    /// it cannot tell a live-but-unrelated process the OS has since
    /// recycled the PID to apart from the process that actually
    /// wrote the claim. This compares the live occupant's creation
    /// time against the one recorded at claim time: a mismatch means
    /// the original claimant is positively gone — `Dead`, never
    /// `Alive` — whatever the current occupant of that PID is doing.
    /// Same fail-closed rule as `process_liveness` otherwise: an
    /// inconclusive query (an open failure other than positive
    /// non-existence, or a failed times/exit-code query after a
    /// successful open) is `Unknown`, never `Dead`. A confirmed-same
    /// identity falls back to the exit-code check exactly like
    /// `process_liveness`.
    pub fn process_identity_liveness(
        pid: u32,
        claimed_start_time: u64,
    ) -> super::ProcessLiveness {
        // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
        #[cfg(any(test, feature = "test-support"))]
        if let Some(liveness) = super::test_liveness_override(pid) {
            return liveness;
        }
        use windows::Win32::Foundation::{ERROR_INVALID_PARAMETER, FILETIME};
        use windows::Win32::System::Threading::{
            GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        let Ok(handle) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) })
        else {
            if unsafe { GetLastError() } == ERROR_INVALID_PARAMETER {
                return super::ProcessLiveness::Dead;
            }
            return super::ProcessLiveness::Unknown;
        };
        let mut creation = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        let times_ok = (unsafe {
            GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user)
        })
        .is_ok();
        if !times_ok {
            let _ = unsafe { CloseHandle(handle) };
            return super::ProcessLiveness::Unknown;
        }
        let current_start =
            ((creation.dwHighDateTime as u64) << 32) | creation.dwLowDateTime as u64;
        if current_start != claimed_start_time {
            // A live process occupies this PID, but it is not the
            // one that wrote the claim — the OS has recycled the
            // number. The original claimant is positively gone.
            let _ = unsafe { CloseHandle(handle) };
            return super::ProcessLiveness::Dead;
        }
        let mut code = 0u32;
        let queried = (unsafe { GetExitCodeProcess(handle, &mut code) }).is_ok();
        let _ = unsafe { CloseHandle(handle) };
        if !queried {
            return super::ProcessLiveness::Unknown;
        }
        if code == STILL_ACTIVE.0 as u32 {
            super::ProcessLiveness::Alive
        } else {
            super::ProcessLiveness::Dead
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
    current_process_thread_count, is_process_alive, process_identity_liveness, process_liveness,
    process_start_time, JobObject, LaunchFailure, OwnedHandle, OwnedProcess,
};

/// Non-Windows: every launch fails explicitly. There is no silent
/// unowned fallback — a caller on an unsupported platform gets a
/// refusal, never a running child it cannot own.
#[cfg(not(windows))]
pub mod windows_impl {
    use super::*;

    // FR21 (Group C): Debug so the bin crate's tests can unwrap Results involving this type.
    #[derive(Debug)]
    pub struct OwnedProcess {
        identity: AttemptIdentity,
        exit_code: Option<i32>,
        /// Test-only wrapped child (non-Windows test builds only): lets
        /// the #872 module's sleeper tests exercise the `OwnedProcess`
        /// API (try_wait/terminate) without a Job Object, which does
        /// not exist on this platform. Never present in production
        /// code — `launch` fails closed with `UnsupportedPlatform`
        /// here, so no production path can construct one. The `Mutex`
        /// is interior mutability for the `&self` wait methods, which
        /// mirror the Windows handle-based API.
        // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
        #[cfg(any(test, feature = "test-support"))]
        child: Option<std::sync::Mutex<std::process::Child>>,
        /// Test-only proof fault (non-Windows test builds only):
        /// when set, `wait_tree_empty`, `terminate_and_reap`, and
        /// `join_readers` all fail as if the tree could not be
        /// proved dead. Lets the #872 module's fix-round-13 fault
        /// tests exercise the blocking uncertain-cleanup paths
        /// deterministically, without a Job Object. Never present
        /// in production code.
        // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
        #[cfg(any(test, feature = "test-support"))]
        fail_proof: std::sync::atomic::AtomicBool,
    }

    // FR21 (Group C): Debug so the bin crate's tests can unwrap Results involving this type.
    #[derive(Debug)]
    pub struct LaunchFailure {
        pub error: OwnedProcessError,
        pub no_tree_proved: bool,
    }

    impl OwnedProcess {
        /// Test-only constructor (non-Windows test builds): wrap an
        /// already spawned `std::process::Child` so the #872 module's
        /// tests can exercise the `OwnedProcess` API without a Job
        /// Object. The wrapped child is a single process — there is
        /// no job, so the "tree" is exactly that one child;
        /// `terminate_and_reap` kills and reaps it and returns a
        /// test-only `TreeZeroProof` for it. Production code can never
        /// reach this: `launch` fails closed on this platform.
        // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
        #[cfg(any(test, feature = "test-support"))]
        pub fn from_test_child(identity: AttemptIdentity, child: std::process::Child) -> Self {
            Self {
                identity,
                exit_code: None,
                child: Some(std::sync::Mutex::new(child)),
                fail_proof: std::sync::atomic::AtomicBool::new(false),
            }
        }

        /// Test-only (fix round 13): make the next tree-proof
        /// operations fail, so a test can exercise the
        /// uncertain-cleanup paths deterministically. The wrapped
        /// child is left exactly as found; the `Drop` backstop
        /// still reaps it when the owner is dropped.
        // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
        #[cfg(any(test, feature = "test-support"))]
        pub fn set_fail_proof(&self, fail: bool) {
            self.fail_proof
                .store(fail, std::sync::atomic::Ordering::SeqCst);
        }

        // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
        #[cfg(any(test, feature = "test-support"))]
        fn proof_fault(&self) -> bool {
            self.fail_proof.load(std::sync::atomic::Ordering::SeqCst)
        }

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
            // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
            #[cfg(any(test, feature = "test-support"))]
            if let Some(child) = &self.child {
                if let Ok(mut guard) = child.lock() {
                    return guard
                        .try_wait()
                        .ok()
                        .flatten()
                        .map(|status| status.code().unwrap_or(-1));
                }
            }
            None
        }

        pub fn wait_exit(&self, budget: Duration) -> Option<i32> {
            // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
            #[cfg(any(test, feature = "test-support"))]
            {
                let deadline = Instant::now() + budget;
                while Instant::now() < deadline {
                    if let Some(code) = self.try_wait_exit() {
                        return Some(code);
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                return self.try_wait_exit();
            }
            // FR21: the non-test arm of the test-support gate.
            #[cfg(not(any(test, feature = "test-support")))]
            {
                let _ = budget;
                None
            }
        }

        pub fn active_processes(&self) -> Result<u32, OwnedProcessError> {
            // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
            #[cfg(any(test, feature = "test-support"))]
            {
                if self.child.is_some() {
                    return Ok(if self.try_wait_exit().is_some() { 0 } else { 1 });
                }
            }
            Err(OwnedProcessError::UnsupportedPlatform(
                "no job exists on this platform".to_string(),
            ))
        }

        pub fn wait_tree_empty(&self, _budget: Duration) -> Result<TreeZeroProof, OwnedProcessError> {
            // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
            #[cfg(any(test, feature = "test-support"))]
            {
                if self.proof_fault() {
                    return Err(OwnedProcessError::Timeout(
                        "injected fault: tree proof refused".to_string(),
                    ));
                }
                if self.child.is_some() {
                    let start = Instant::now();
                    while start.elapsed() < _budget {
                        match self.active_processes() {
                            Ok(0) => {
                                return Ok(TreeZeroProof {
                                    active_processes: 0,
                                    job_signaled: true,
                                    waited_ms: start
                                        .elapsed()
                                        .as_millis()
                                        .min(u128::from(u64::MAX))
                                        as u64,
                                });
                            }
                            Ok(_) => std::thread::sleep(Duration::from_millis(5)),
                            Err(e) => return Err(e),
                        }
                    }
                    return Err(OwnedProcessError::Timeout(format!(
                        "test child did not exit within {_budget:?}"
                    )));
                }
            }
            Err(OwnedProcessError::UnsupportedPlatform(
                "no job exists on this platform".to_string(),
            ))
        }

        pub fn terminate_initiate(&self) -> Result<(), OwnedProcessError> {
            // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
            #[cfg(any(test, feature = "test-support"))]
            {
                if let Some(child) = &self.child {
                    if let Ok(mut guard) = child.lock() {
                        return guard
                            .kill()
                            .map_err(|e| OwnedProcessError::Io(format!("kill test child: {e}")));
                    }
                }
            }
            Err(OwnedProcessError::UnsupportedPlatform(
                "no job exists on this platform".to_string(),
            ))
        }

        pub fn terminate_and_reap(
            &mut self,
            _budget: Duration,
        ) -> Result<TreeZeroProof, OwnedProcessError> {
            // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
            #[cfg(any(test, feature = "test-support"))]
            {
                if self.proof_fault() {
                    return Err(OwnedProcessError::Timeout(
                        "injected fault: termination proof refused".to_string(),
                    ));
                }
                if let Some(child) = &self.child {
                    let start = Instant::now();
                    let mut guard = match child.lock() {
                        Ok(guard) => guard,
                        Err(poisoned) => poisoned.into_inner(),
                    };
                    // Best effort: kill the wrapped child. A child
                    // that already exited makes kill() fail with
                    // InvalidInput — that is success, not an error.
                    match guard.kill() {
                        Ok(()) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::InvalidInput => {}
                        Err(e) => {
                            return Err(OwnedProcessError::Io(format!("kill test child: {e}")));
                        }
                    }
                    // Reap (bounded): wait for the exit status.
                    let status = loop {
                        match guard.try_wait() {
                            Ok(Some(status)) => break Some(status),
                            Ok(None) => {
                                if start.elapsed() >= _budget {
                                    break None;
                                }
                                std::thread::sleep(Duration::from_millis(5));
                            }
                            Err(e) => {
                                return Err(OwnedProcessError::Io(format!("wait test child: {e}")));
                            }
                        }
                    };
                    match status {
                        Some(status) => {
                            let code = status.code().unwrap_or(-1);
                            drop(guard);
                            self.exit_code = Some(code);
                            return Ok(TreeZeroProof {
                                active_processes: 0,
                                job_signaled: true,
                                waited_ms: start
                                    .elapsed()
                                    .as_millis()
                                    .min(u128::from(u64::MAX))
                                    as u64,
                            });
                        }
                        None => {
                            return Err(OwnedProcessError::Timeout(format!(
                                "test child did not exit after kill within {_budget:?}"
                            )));
                        }
                    }
                }
            }
            Err(OwnedProcessError::UnsupportedPlatform(
                "no job exists on this platform".to_string(),
            ))
        }

        pub fn join_readers(
            &mut self,
            _budget: Duration,
        ) -> Result<(DrainOutcome, DrainOutcome), OwnedProcessError> {
            // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
            #[cfg(any(test, feature = "test-support"))]
            {
                if self.proof_fault() {
                    return Err(OwnedProcessError::Timeout(
                        "injected fault: reader drain refused".to_string(),
                    ));
                }
                if self.child.is_some() {
                    // The wrapped test child has no reader threads (its
                    // pipes were never drained); there is no captured
                    // output to return. The sleeper fixtures print
                    // nothing.
                    return Ok((DrainOutcome::default(), DrainOutcome::default()));
                }
            }
            Err(OwnedProcessError::UnsupportedPlatform(
                "no job exists on this platform".to_string(),
            ))
        }

        pub fn mark_finalized(&self) {}

        pub fn current_process_handle_count() -> Option<u32> {
            None
        }
    }

    /// Test-only backstop: kill and reap a wrapped test child a test
    /// forgot to terminate, so no sleeper survives the test process.
    // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
    #[cfg(any(test, feature = "test-support"))]
    impl Drop for OwnedProcess {
        fn drop(&mut self) {
            if let Some(child) = &self.child {
                if let Ok(mut guard) = child.lock() {
                    let _ = guard.kill();
                    let _ = guard.wait();
                }
            }
        }
    }

    pub fn current_process_thread_count() -> Option<u32> {
        None
    }

    /// Tri-state liveness of a process id (fix round 17, P1.3):
    /// the non-Windows fallback reads `/proc` (Linux test
    /// builds). The shipped app is Windows-only; this path never
    /// gates a production release. A present `/proc` entry is
    /// `Alive` (a zombie still has one — fail closed); a missing
    /// entry is `Dead`; any other metadata error is `Unknown`.
    pub fn process_liveness(pid: u32) -> super::ProcessLiveness {
        // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
        #[cfg(any(test, feature = "test-support"))]
        if let Some(liveness) = super::test_liveness_override(pid) {
            return liveness;
        }
        match std::fs::metadata(format!("/proc/{pid}")) {
            Ok(_) => super::ProcessLiveness::Alive,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => super::ProcessLiveness::Dead,
            Err(_) => super::ProcessLiveness::Unknown,
        }
    }

    /// Whether a process id is still alive (fix round 16): the
    /// non-Windows fallback reads `/proc` (Linux test builds).
    /// Fail-closed: true unless the process is positively dead
    /// (see `process_liveness`).
    pub fn is_process_alive(pid: u32) -> bool {
        process_liveness(pid) != super::ProcessLiveness::Dead
    }

    /// Non-Windows fallback for `process_start_time` (PID-reuse
    /// hardening, PR #872): the Linux test-build equivalent of
    /// `GetProcessTimes`' creation time, `/proc/{pid}/stat`'s
    /// `starttime` field (field 22, in clock ticks since boot).
    /// `None` when it cannot be read (no such process, or an
    /// unparseable `stat` — e.g. the `comm` field itself containing
    /// `)`, handled by searching from the last `)`).
    pub fn process_start_time(pid: u32) -> Option<u64> {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let after_comm = stat.rfind(')')?;
        stat[after_comm + 2..].split_whitespace().nth(19)?.parse().ok()
    }

    /// Non-Windows fallback for `process_identity_liveness`
    /// (PID-reuse hardening, PR #872): compares the live occupant's
    /// `/proc` start time against the one recorded at claim time. A
    /// mismatch means the original claimant is positively gone
    /// (`Dead`), whatever currently occupies that PID. The shipped
    /// app is Windows-only; this path never gates a production
    /// release.
    pub fn process_identity_liveness(pid: u32, claimed_start_time: u64) -> super::ProcessLiveness {
        // FR21: gate on the test-support feature — #[cfg(test)] in the lib is invisible to the bin crate's test build.
        #[cfg(any(test, feature = "test-support"))]
        if let Some(liveness) = super::test_liveness_override(pid) {
            return liveness;
        }
        match process_start_time(pid) {
            Some(start) if start == claimed_start_time => process_liveness(pid),
            Some(_) => super::ProcessLiveness::Dead,
            None => super::ProcessLiveness::Unknown,
        }
    }
}

#[cfg(not(windows))]
pub use windows_impl::{
    current_process_thread_count, is_process_alive, process_identity_liveness, process_liveness,
    process_start_time, LaunchFailure, OwnedProcess,
};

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
    /// True while a terminal disposition is being installed
    /// (record + cleanup + publish). The first writer claims it;
    /// any other installer waits for the published disposition
    /// instead of racing the file work. This is what makes
    /// `set_terminal` first-writer-wins instead of
    /// last-writer-wins.
    terminal_installing: bool,
    /// Terminal authority generation (FR4 P1.3): the generation
    /// claimed by the current terminal installer, stamped on
    /// every record it appends. A takeover bumps it before
    /// appending its uncertain record, so a stale installer
    /// appending with an older generation can never supersede
    /// the takeover on restart. Starts at 0.
    terminal_generation: u64,
    /// True when the installed terminal disposition was produced
    /// with typed reconciliation against an expected output (or
    /// when the attempt never claimed a publication). A disposition
    /// installed without reconciliation may still be reconciled by
    /// a later `finalize` that supplies an expected output — but
    /// only while the attempt never spawned.
    terminal_reconciled: bool,
    /// True when the attempt was spawned as a synthesis attempt
    /// (an expected output was supplied to `spawn_with`): its
    /// terminal disposition must be reconciled against that
    /// expected identity, so a `finalize` without one holds
    /// `Uncertain` instead of returning a disposition that was
    /// never reconciled.
    expects_publication: bool,
    /// True when the installed `Uncertain` disposition came from
    /// a `shutdown` whose bounded wait expired (FR10/W09): the
    /// timeout reported only that the tree could not be proved
    /// dead within the shutdown budget — an observation limit,
    /// not a failed proof. A later `finalize` that can prove
    /// the (cancel-requested) kill may supersede it with the
    /// real `Cancelled`. Any other stored `Uncertain` is never
    /// upgraded (see `replace_terminal_if_unreconciled`): only
    /// this shutdown-timeout provenance is supersedeable, and
    /// only by a proved cancel — never by a reconciler vote.
    shutdown_timeout_uncertain: bool,
    /// The exact expected output identity bound at spawn (for a
    /// synthesis attempt). Immutable once set: every later
    /// reconciliation — `finalize`, the late commit, the
    /// reconciler — is checked against THIS identity, never
    /// against an independent caller-supplied one. A `finalize`
    /// that supplies a different expected output is refused
    /// (Uncertain), it never reconciles against the caller's
    /// identity. `None` for a non-synthesis attempt.
    expected_output: Option<ExpectedOutput>,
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
    /// The exact control instance (FR4 P1.1): a unique id
    /// assigned at reservation, so a launch permit can be bound
    /// to this control and no other. Two distinct controls
    /// carrying the same identity have different instance ids.
    instance_id: u64,
    /// Monotonic clock start: the reservation instant. All budgets
    /// (launch, attempt, reconcile, shutdown) are measured from
    /// here, never from finalize.
    reserved_at: Instant,
    inner: Mutex<AttemptState>,
    changed: Condvar,
}

/// Counter for [`OwnedAttempt::instance_id`]: every attempt
/// created in this process gets a distinct id, so a launch
/// permit bound to one control instance can never launch
/// another.
static NEXT_INSTANCE_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// Terminal authority state at a checkpoint inside
/// [`OwnedAttempt::install_terminal`] (FR4 P1.3).
///
/// The generation is the terminal authority: a takeover bumps
/// it before appending its uncertain record, so a stale
/// installer appending with an older generation can never
/// supersede the takeover on restart.
enum GenerationCheck {
    /// The claimed generation is still current and no
    /// disposition is published: the installer may proceed.
    Current,
    /// A disposition was published (by a takeover): the
    /// installer must abort and return it.
    Published(AttemptDisposition),
    /// A takeover bumped the generation but has not published
    /// yet: the installer must stop its destructive work and
    /// convert to a takeover itself.
    Superseded,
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
            instance_id: NEXT_INSTANCE_ID
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            reserved_at: Instant::now(),
            inner: Mutex::new(AttemptState {
                phase: AttemptPhase::Reserved,
                process: None,
                cancel_requested: false,
                finalizing: false,
                completion_decided: false,
                spawned: false,
                terminal_installing: false,
                terminal_generation: 0,
                terminal_reconciled: false,
                expects_publication: false,
                shutdown_timeout_uncertain: false,
                expected_output: None,
                disposition: None,
                record_dir: None,
                cache_root: None,
                last_cleanup: None,
                last_record_path: None,
                last_record_error: None,
            }),
            changed: Condvar::new(),
        });
        if !valid_id_component(&identity.project_id)
            || !valid_id_component(&identity.step_id)
            || !valid_id_component(&identity.attempt_id)
        {
            attempt.set_terminal(AttemptDisposition::Failed {
                reason: "invalid attempt identity (project/step/attempt ids must be non-empty single path components)".to_string(),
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
    ///
    /// This is the NON-SYNTHESIS convenience: it claims no expected
    /// output, so no publication is reconciled, and it takes no
    /// registry permit. A synthesis attempt must use
    /// [`OwnedAttempt::spawn_with`] with its registry-issued
    /// [`LaunchPermit`] — this path can never carry an expected
    /// output, and it is for tests and non-synthesis use only.
    ///
    /// Returns `Err(SpawnRefusal)` for a rejected authorization
    /// (see [`SpawnRefusal`]); `Ok(())` means the spawn proceeded
    /// (the launch outcome itself is the terminal disposition).
    pub fn spawn(&self, spec: LaunchSpec) -> Result<(), SpawnRefusal> {
        self.spawn_impl(spec, None, Arc::new(NoRegistryProof), None)
    }

    /// Spawn the reserved child as a synthesis attempt, routing
    /// every terminal path (launch failure, prelaunch cancel)
    /// through typed reconciliation against `expected` before the
    /// reservation is released. The reconciler is held in an `Arc`
    /// because reconciliation runs on a worker thread bounded by
    /// the reconcile budget (see
    /// [`OwnedAttempt::reconcile_bounded`]).
    ///
    /// The `permit` must be the [`LaunchPermit`] the registry
    /// issued for this exact attempt (see
    /// [`AttemptRegistry::issue_launch_permit`]): a permit bound
    /// to a different identity fails the launch closed, and a
    /// synthesis spawn without a permit is impossible through
    /// this API. The expected output is bound into the attempt
    /// here (see [`AttemptState::expected_output`]): every later
    /// reconciliation is checked against the stored identity,
    /// never against an independent caller-supplied one.
    ///
    /// A refused authorization returns `Err(SpawnRefusal)` and
    /// changes nothing (see [`SpawnRefusal`]); only the
    /// legitimate launch owner may terminalize the attempt.
    pub fn spawn_with(
        &self,
        spec: LaunchSpec,
        permit: LaunchPermit,
        reconciler: Arc<dyn PublicationReconciler>,
        expected: Option<&ExpectedOutput>,
    ) -> Result<(), SpawnRefusal> {
        self.spawn_impl(spec, Some(permit), reconciler, expected)
    }

    /// Shared spawn implementation. `permit` is `Some` for the
    /// synthesis path ([`OwnedAttempt::spawn_with`]) and `None`
    /// for the non-synthesis convenience
    /// ([`OwnedAttempt::spawn`]); an expected output with no
    /// permit is unreachable through the public API and is a
    /// typed refusal, not a launch.
    fn spawn_impl(
        &self,
        spec: LaunchSpec,
        permit: Option<LaunchPermit>,
        reconciler: Arc<dyn PublicationReconciler>,
        expected: Option<&ExpectedOutput>,
    ) -> Result<(), SpawnRefusal> {
        // A synthesis spawn without its registry permit is a
        // programming error, not a launch: refuse it before any
        // child exists.
        if expected.is_some() && permit.is_none() {
            return Err(SpawnRefusal::MissingPermit);
        }
        // FR5 P1.1 — the phase is checked BEFORE the gate: a
        // spawn that cannot proceed (already launched, or already
        // terminal) refuses without spending the single-use gate,
        // so a refused spawn never destroys the legitimate launch.
        {
            let phase = self
                .inner
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .phase;
            if phase != AttemptPhase::Reserved {
                return Err(SpawnRefusal::NotSpawnable { phase });
            }
        }
        // FR4 P1.1 — the permit is bound to the LIVE reservation,
        // not just to the identity strings, and it is consumed
        // exactly once. FR5 P1.1 — every check below is a typed
        // refusal, in this order: identity, instance, expected
        // output, durable store, and only then the single-use
        // gate (LAST, so a refused spawn never spends it). No
        // check mutates the attempt, its records, or its
        // disposition: the full request token, the exact control
        // instance, the reservation generation (via the gate),
        // the expected output (a permit with `expected: None`
        // can no longer bypass the synthesis storage gate), and
        // the canonical durable store (the attempt's record
        // directory must be the store the permit was issued for).
        if let Some(permit) = &permit {
            if permit.key != self.identity.key()
                || permit.attempt_id != self.identity.attempt_id
                || permit.request_token != self.identity.request_token
            {
                return Err(SpawnRefusal::WrongIdentity);
            }
            if permit.instance_id != self.instance_id {
                return Err(SpawnRefusal::WrongInstance);
            }
            match expected {
                None => {
                    return Err(SpawnRefusal::MissingExpected);
                }
                Some(exp) if exp != &permit.expected => {
                    return Err(SpawnRefusal::WrongExpected);
                }
                _ => {}
            }
            // Read the record dir into an owned value FIRST
            // (the guard must be dropped before any
            // `set_terminal` below: it locks the same mutex,
            // and holding the guard across it deadlocks).
            let record_dir = self
                .inner
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .record_dir
                .clone();
            match record_dir {
                None => {
                    // No durable store: a synthesis launch with
                    // nowhere to write its prelaunch record can
                    // never be durable. This is a durability
                    // failure, not an authorization refusal, so
                    // it terminalizes Uncertain (FR3-accepted)
                    // and returns Ok — the call completed, the
                    // attempt is terminal, and the disposition
                    // (not the return) carries the outcome.
                    self.set_terminal(self.uncertain(
                        "synthesis attempt has no durable record directory configured; refusing launch",
                    ));
                    return Ok(());
                }
                Some(dir) if !same_store_path(&dir, &permit.canonical_store) => {
                    return Err(SpawnRefusal::WrongStore);
                }
                _ => {}
            }
            if !permit.gate.try_consume() {
                return Err(SpawnRefusal::PermitConsumed);
            }
        }
        // A non-synthesis convenience spawn must never carry a
        // synthesis attempt: when an expected output was bound
        // at permit issuance, the attempt must spawn through its
        // permit. The convenience path is not an actual synthesis
        // path.
        if permit.is_none() {
            let bound = self
                .inner
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .expected_output
                .is_some();
            if bound {
                return Err(SpawnRefusal::PermitRequired);
            }
        }
        let launch_deadline = self.reserved_at + self.deadlines.launch;
        {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if st.phase != AttemptPhase::Reserved {
                // The phase moved between the pre-check and this
                // lock (a concurrent terminal install, cancel, or
                // takeover): the attempt terminalized concurrently,
                // so the gate — already spent by this call — is
                // moot. Refuse without touching the installed
                // disposition.
                let phase = st.phase;
                return Err(SpawnRefusal::NotSpawnable { phase });
            }
            // Bind the expected identity immutably, before any
            // terminal path can run: every later reconciliation is
            // checked against this stored identity, never against
            // an independent caller-supplied one. (A prelaunch
            // cancel below still reconciles against it.)
            if let Some(exp) = expected {
                st.expected_output = Some(exp.clone());
                st.expects_publication = true;
            }
            if st.cancel_requested {
                // Cancel arrived between reservation and spawn:
                // claim the terminal transition under this lock
                // (phase + completion_decided together) so no spawn
                // can interleave between the check and the install.
                // No child ever exists, so the vacuous zero proof
                // is the honest evidence — but the cancel itself is
                // still reconciled against the expected output when
                // one was claimed.
                st.phase = AttemptPhase::Terminating;
                st.completion_decided = true;
                drop(st);
                let base = AttemptDisposition::Cancelled {
                    proof: TreeZeroProof {
                        active_processes: 0,
                        job_signaled: true,
                        waited_ms: 0,
                    },
                };
                let disp = self.reconcile_expected(&reconciler, expected, base);
                if expected.is_some() {
                    self.set_terminal_reconciled(disp);
                } else {
                    self.set_terminal(disp);
                }
                // The cancel terminalized the attempt (Cancelled,
                // reconciled when an expected output was claimed):
                // the call completed, no child exists.
                return Ok(());
            }
            // A synthesis attempt (permit issued) without a
            // durable record directory refuses the launch: the
            // prelaunch record is the evidence a restart relies
            // on, and a synthesis launch with nowhere to write it
            // must never happen. The permit check above already
            // verified the directory; this is the same gate under
            // the state lock, so a directory change racing the
            // spawn still fails closed. (The prelaunch-cancel
            // path above is exempt: no child will exist, so there
            // is nothing to record.)
            if permit.is_some() && st.record_dir.is_none() {
                st.phase = AttemptPhase::Terminating;
                st.completion_decided = true;
                drop(st);
                self.set_terminal(self.uncertain(
                    "synthesis attempt has no durable record directory configured; refusing launch",
                ));
                // Durability failure, not a refusal: the attempt
                // terminalized Uncertain (see the permit check
                // above), so the call completed.
                return Ok(());
            }
            st.phase = AttemptPhase::Launching;
        }
        // Durable prelaunch ownership: the record is written before
        // the child is created, so a crash before terminal still
        // leaves attempt evidence. When no record dir is configured
        // the launch proceeds without one (documented non-durable);
        // the synthesis integration must configure a record dir.
        // A record write that cannot be made durable refuses the
        // launch — fail-closed, no child, Uncertain.
        if let Some(dir) = {
            let st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.record_dir.clone()
        } {
            // The prelaunch record is stamped with the current
            // terminal generation (FR4 P1.3): it is the first
            // record for this attempt, and the generation orders
            // it below any later takeover record.
            let generation = self
                .inner
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .terminal_generation;
            let record = AttemptRecord::prelaunch(&self.identity).with_generation(generation);
            match append_attempt_record(&dir, &record) {
                Ok(path) => {
                    let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    st.last_record_path = Some(path);
                }
                Err(e) => {
                    self.set_terminal(self.uncertain(&format!(
                        "prelaunch record could not be written durably: {e}"
                    )));
                    // The attempt terminalized Uncertain (a
                    // durability failure): the call completed, no
                    // child exists.
                    return Ok(());
                }
            }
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
                // Atomic check-and-install: the disposition check,
                // the terminal-install claim, and the process
                // install are decided under ONE lock acquisition.
                // A timeout installer can publish Uncertain (or
                // hold `terminal_installing` while it writes the
                // record) between a separate check and the install;
                // a late child installed behind it would overwrite
                // the phase to Running/Terminating and lose the
                // terminal disposition. Here the late child is
                // never installed: it is reaped (verified) and
                // dropped — it stays owned until proven reaped.
                // The installed disposition already stands; the
                // reap's proof belongs to the terminal path, not to
                // a second disposition. If the reap itself cannot
                // prove the tree dead, the installed disposition is
                // already Uncertain (a timeout installs
                // uncertainty), and the `Drop` backstop still tries
                // to kill the tree when this handle drops. With a
                // zero remaining budget the reap's wait may fail,
                // but `terminate` still fires and `Drop` kills the
                // tree — the disposition is already Uncertain, so
                // the proof there is best-effort.
                let mut proc = Some(proc);
                let installed = {
                    let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    if st.disposition.is_some() || st.terminal_installing {
                        false
                    } else {
                        st.process = proc.take();
                        st.spawned = true;
                        if st.cancel_requested {
                            // Cancel arrived while the child was
                            // being created: initiate termination
                            // immediately.
                            if let Some(p) = st.process.as_ref() {
                                let _ = p.terminate_initiate();
                            }
                            st.phase = AttemptPhase::Terminating;
                        } else {
                            st.phase = AttemptPhase::Running;
                        }
                        self.changed.notify_all();
                        true
                    }
                };
                if !installed {
                    let mut proc = proc.take().expect("late child still owned");
                    let budget = self.capped(self.deadlines.terminate);
                    if proc.terminate_and_reap(budget).is_ok() {
                        proc.mark_finalized();
                    }
                    drop(proc);
                }
            }
            Err(failure) => {
                let base = match failure.error {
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
                // A launch failure is a terminal path: reconcile it
                // against the expected output before releasing the
                // reservation, so an unresolved intent holds
                // Uncertain instead of a Failed that hides it.
                let disp = self.reconcile_expected(&reconciler, expected, base);
                if expected.is_some() {
                    self.set_terminal_reconciled(disp);
                } else {
                    self.set_terminal(disp);
                }
            }
        }
        // The spawn proceeded: the launch outcome (a running
        // child, or a terminal disposition on launch failure) is
        // on the attempt.
        Ok(())
    }

    /// Reconcile a terminal disposition against an expected output
    /// when one was claimed; otherwise return the disposition
    /// unchanged. This is the single funnel for every synthesis
    /// terminal path that did not go through `finish` (launch
    /// failure, prelaunch cancel): a confirmation is a late success
    /// (with `late_commit` provenance), a denial keeps the normal
    /// disposition, and anything unresolved is `Uncertain`.
    fn reconcile_expected(
        &self,
        reconciler: &Arc<dyn PublicationReconciler>,
        expected: Option<&ExpectedOutput>,
        base: AttemptDisposition,
    ) -> AttemptDisposition {
        let Some(exp) = expected else {
            return base;
        };
        // No late commit may upgrade unproved state: an Uncertain
        // base stays Uncertain, whatever the reconciler says. The
        // reconciler is not even consulted — its confirmation
        // cannot prove a tree the attempt never proved dead.
        if matches!(base, AttemptDisposition::Uncertain { .. }) {
            return base;
        }
        match self.reconcile_bounded(reconciler, exp) {
            ReconcileOutcome::Confirmed { publication_proof } => AttemptDisposition::Succeeded {
                exit_code: -1,
                result_frame: String::new(),
                publication_proof,
                late_commit: true,
            },
            ReconcileOutcome::Denied { .. } => base,
            ReconcileOutcome::Uncertain { reason } => self.uncertain(&reason),
            ReconcileOutcome::Orphan { reason } => self.uncertain(&reason),
        }
    }

    /// Launch the attempt (reserve + spawn). This never fails to
    /// return the attempt: a launch failure is recorded on the
    /// attempt itself as a terminal `Failed` disposition (or
    /// `UncertainCleanup` when the failure could not prove the
    /// absence of a live tree), and the caller reads it from
    /// [`OwnedAttempt::disposition`].
    ///
    /// This is the NON-SYNTHESIS convenience (see
    /// [`OwnedAttempt::spawn`]): no registry, no permit, no
    /// expected output. A synthesis launch must use
    /// [`OwnedAttempt::launch_with`] with its registry.
    pub fn launch(
        identity: AttemptIdentity,
        spec: LaunchSpec,
        deadlines: Deadlines,
    ) -> Arc<Self> {
        let attempt = Self::reserve(identity, deadlines);
        // A refused spawn leaves the attempt Reserved (see
        // [`SpawnRefusal`]); the caller reads the phase and
        // disposition to tell a refusal from a launched child.
        let _ = attempt.spawn(spec);
        attempt
    }

    /// Launch the attempt (reserve + spawn) as a synthesis attempt,
    /// routing every terminal path through typed reconciliation
    /// against `expected` (see [`OwnedAttempt::spawn_with`]).
    /// The synthesis launch is registry-owned: the registry is
    /// bound to the durable record store first (FR4 P1.2: one
    /// canonical store, bound before the reservation becomes
    /// visible), then the attempt is reserved, then a launch
    /// permit is issued for it, and only then is the child
    /// spawned. A binding, reservation or permit refusal fails
    /// the attempt closed (Failed) before any child exists —
    /// never a spawn behind a refused reservation. `record_dir`
    /// (when `Some`) is the durable record directory the attempt
    /// must have before a synthesis launch is allowed (see
    /// [`OwnedAttempt::spawn_with`]).
    pub fn launch_with(
        registry: &AttemptRegistry,
        identity: AttemptIdentity,
        spec: LaunchSpec,
        deadlines: Deadlines,
        reconciler: Arc<dyn PublicationReconciler>,
        expected: Option<&ExpectedOutput>,
        record_dir: Option<PathBuf>,
    ) -> Arc<Self> {
        let attempt = Self::reserve(identity.clone(), deadlines);
        if let Some(dir) = record_dir {
            // Bind the registry to the attempt's durable store
            // before the reservation becomes visible: the store
            // is the one the permit, the reconcile and the
            // release will all read.
            if let Err(e) = registry.bind_record_store(dir.clone()) {
                attempt.set_terminal(AttemptDisposition::Failed {
                    reason: format!("registry record store binding refused: {e}"),
                });
                return attempt;
            }
            attempt.set_record_dir(dir);
        }
        if let Err(e) = registry.reserve(attempt.clone()) {
            attempt.set_terminal(AttemptDisposition::Failed {
                reason: format!("registry reservation refused: {e}"),
            });
            return attempt;
        }
        let Some(expected) = expected else {
            attempt.set_terminal(AttemptDisposition::Failed {
                reason: "synthesis launch requires an expected output; refusing launch"
                    .to_string(),
            });
            return attempt;
        };
        let permit = match registry.issue_launch_permit(&identity, expected) {
            Ok(permit) => permit,
            Err(e) => {
                attempt.set_terminal(AttemptDisposition::Failed {
                    reason: format!("registry launch permit refused: {e}"),
                });
                return attempt;
            }
        };
        // A refused spawn leaves the attempt Reserved (see
        // [`SpawnRefusal`]); the caller reads the phase and
        // disposition to tell a refusal from a launched child.
        let _ = attempt.spawn_with(spec, permit, reconciler, Some(expected));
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

    /// True once a child was actually spawned (a process existed).
    pub fn spawned(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .spawned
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

    /// The shared absolute deadline for the whole attempt:
    /// reservation through terminal observation. Launch, the run,
    /// and every terminal stage draw from it.
    fn dispatch_deadline(&self) -> Instant {
        self.reserved_at + self.deadlines.attempt
    }

    /// Time left before the dispatch deadline (zero once it passes).
    fn remaining_dispatch_budget(&self) -> Duration {
        self.dispatch_deadline()
            .saturating_duration_since(Instant::now())
    }

    /// Cap a stage budget at the remaining dispatch budget: no stage
    /// ever gets fresh time once the dispatch deadline is near.
    fn capped(&self, budget: Duration) -> Duration {
        budget.min(self.remaining_dispatch_budget())
    }

    /// The budget for one terminal-proof stage (FR10/FR11 floor,
    /// FR13 enforcement): the dispatch deadline bounds the RUN,
    /// but a stage that must still prove the outcome after the
    /// dispatch budget is exhausted gets a floor — the smaller
    /// of its configured budget and [`TEARDOWN_STAGE_FLOOR`] —
    /// so a 0ns budget can never turn a provable outcome into
    /// `Uncertain` (W05 on real Windows 11: "job did not empty
    /// within 0ns"; the FR11 DirectExit failure). The floor is
    /// NOT fresh time per stage: it is capped by what is left
    /// of the one shared teardown window (FR13 — the FR12
    /// verdict's P1: the old formula returned the floor with
    /// no `min(remaining_teardown_budget())`, so a stage that
    /// started after the window expired still received a
    /// positive floor, and precomputed stage budgets could sum
    /// past the window). A stage that starts after the window
    /// expired gets ZERO, and the stage fails closed — a 0ns
    /// wait cannot prove a tree dead, a 0ns reconcile cannot
    /// confirm a publication. Every stage recomputes this
    /// immediately before it runs, so a prior stage that
    /// consumed the window leaves nothing for the next: the
    /// whole terminal sequence is bounded by the dispatch
    /// deadline plus [`Deadlines::teardown_allowance`], never
    /// per stage in isolation. The dispatch deadline still
    /// decides whether the run timed out (see `finalize`); the
    /// allowance exists only to establish tree/reader terminal
    /// proof, never more execution time.
    fn teardown_budget(&self, budget: Duration) -> Duration {
        self.capped(budget)
            .max(budget.min(TEARDOWN_STAGE_FLOOR))
            .min(self.remaining_teardown_budget())
    }

    /// The total bounded post-run teardown allowance for this
    /// attempt (FR12): the sum of the per-stage floors (see
    /// [`Deadlines::teardown_allowance`]). The terminal-proof
    /// stages share this one window past the dispatch deadline:
    /// each stage draws from what is left of it, so the whole
    /// sequence — drain, terminate, reader join, reconcile,
    /// commit — is bounded together, not per stage in isolation.
    fn teardown_allowance(&self) -> Duration {
        self.deadlines.teardown_allowance()
    }

    /// The instant the teardown window runs out: the dispatch
    /// deadline plus the allowance. A terminal-proof stage that
    /// starts before this instant may run until it; past it,
    /// the attempt's authority is spent and only `Uncertain`
    /// may be installed.
    fn teardown_deadline(&self) -> Instant {
        self.dispatch_deadline() + self.teardown_allowance()
    }

    /// Time left in the teardown window (zero once it passes).
    fn remaining_teardown_budget(&self) -> Duration {
        self.teardown_deadline()
            .saturating_duration_since(Instant::now())
    }

    /// Time left before a clean terminal disposition may no
    /// longer be committed (FR12). An attempt that spawned a
    /// child earned the teardown allowance: its terminal proof
    /// (kill/reap/join/reconcile) legitimately runs past the
    /// dispatch deadline, so the commit that publishes the
    /// proved disposition is bounded by the teardown window,
    /// not the raw deadline. An attempt that never spawned ran
    /// no terminal proof and earned nothing — its commit stays
    /// bounded by the dispatch deadline itself (the FR4/FR5
    /// rule, unchanged).
    fn remaining_commit_budget(&self, spawned: bool) -> Duration {
        if spawned {
            self.remaining_teardown_budget()
        } else {
            self.remaining_dispatch_budget()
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
    /// A record or cleanup failure turns the disposition `Uncertain`
    /// (fail-closed); the failure is recorded here for inspection
    /// and reported on stderr.
    pub fn last_record_error(&self) -> Option<String> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .last_record_error
            .clone()
    }

    /// Install a terminal disposition (first-writer-wins), produced
    /// without typed reconciliation. See [`OwnedAttempt::install_terminal`].
    fn set_terminal(&self, disp: AttemptDisposition) -> AttemptDisposition {
        self.install_terminal(disp, false)
    }

    /// Install a terminal disposition produced with typed
    /// reconciliation against an expected output.
    fn set_terminal_reconciled(&self, disp: AttemptDisposition) -> AttemptDisposition {
        self.install_terminal(disp, true)
    }

/// The single terminal installer. Claims `terminal_installing`
    /// under the state lock (first-writer-wins: a second installer
    /// waits on the condvar for the published disposition instead of
    /// racing the file work), then does the file work without the
    /// lock (never hold the state lock across disk I/O), then
    /// publishes under the lock. The terminal phase is
    /// `UncertainCleanup` for `Uncertain`, `Reconciled` otherwise.
    ///
    /// FR5 P1.3 — the fencing protocol. The bounded caller response
    /// (finalize/shutdown return within budget, via the takeover
    /// protocol) is separated from durable worker completion (the
    /// single serialized terminal commit):
    /// 1. A cleanup-pending record is written FIRST (for a clean
    ///    disposition with staging to clean up). The durable
    ///    state must never claim clean before the cleanup is
    ///    verified; a crash after this record leaves the key
    ///    blocked, never clean with staging uncleaned.
    /// 2. FR6 P1.2 — the cleanup runs BEFORE the commit (restoring
    ///    the accepted FR3 ordering): only for a still-clean
    ///    disposition, after the settled-workers and deadline
    ///    checks, and it must return `Ok` with an EMPTY `failed`
    ///    list. A cleanup failure — an error, or an `Ok` with
    ///    failed entries — converts the disposition to `Uncertain`
    ///    with the failure recorded, and the commit appends the
    ///    `Uncertain` record: the durable cleanup-pending record
    ///    already blocks the key, and no clean record may follow
    ///    an unverified cleanup. There is no deferred-cleanup
    ///    path here: a deferred cleanup would need a separate
    ///    scoped contract with durable pending state blocking
    ///    retry, not a clean disposition.
    /// 3. The single serialized terminal commit: under the shared
    ///    record-store guard, the generation check, the deadline
    ///    check, the durable append, and the in-memory publish
    ///    are one atomic step. Either the whole commit lands (the
    ///    durable record and the published disposition agree) or
    ///    it aborts to the installed disposition (a takeover that
    ///    serialized first). A deadline expiring DURING the final
    ///    sync no longer flips a committed outcome — the
    ///    serialized commit stands. There is no post-append
    ///    deadline correction record: a compensating append is
    ///    not safety proof.
    ///
    /// A clean disposition is therefore never published without a
    /// durable record behind it, and an `Uncertain` disposition
    /// never loses its evidence to a cleanup that ran first.
    /// The record I/O is bounded by the commit budget (FR12):
    /// the dispatch deadline for an attempt that never spawned,
    /// the teardown window for one whose terminal proof ran
    /// past it. The terminal work does not run past the total
    /// attempt budget (dispatch plus the bounded teardown
    /// allowance) and then publish clean anyway.
    fn install_terminal(
        &self,
        disp: AttemptDisposition,
        reconciled: bool,
    ) -> AttemptDisposition {
        // Claim (first-writer-wins). A concurrent installer waits
        // for the published disposition; an already-installed
        // disposition is returned unchanged.
        let (record_dir, cache_root, spawned, claimed_generation) = {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(d) = &st.disposition {
                return d.clone();
            }
            if st.terminal_installing {
                loop {
                    if let Some(d) = &st.disposition {
                        return d.clone();
                    }
                    let remaining = self.remaining_dispatch_budget();
                    if remaining.is_zero() {
                        // The installer is unresponsive past the
                        // dispatch deadline: install blocking
                        // uncertainty durably (see
                        // `install_uncertain_takeover`) instead of
                        // returning a bare Uncertain — a bare
                        // return would leave this waiter without a
                        // terminal state while the original
                        // installer may later publish clean.
                        drop(st);
                        return self.install_uncertain_takeover(
                            "terminal installer did not complete within the dispatch deadline",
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
                        // See the zero-budget branch above: drop
                        // the guard first, then take over.
                        drop(st);
                        return self.install_uncertain_takeover(
                            "terminal installer did not complete within the dispatch deadline",
                        );
                    }
                }
            }
            st.terminal_installing = true;
            // Claim the terminal generation with the install,
            // under the same lock: every record this install
            // appends is stamped with it (FR4 P1.3).
            let claimed_generation = st.terminal_generation;
            (
                st.record_dir.clone(),
                st.cache_root.clone(),
                st.spawned,
                claimed_generation,
            )
        };
        let mut disp = disp;
        let mut record_error: Option<String> = None;
        // A cleanup will run only for a spawned, non-uncertain
        // attempt with a staging root.
        let will_clean = spawned
            && !matches!(disp, AttemptDisposition::Uncertain { .. })
            && cache_root.is_some();
        if will_clean {
            // Generation checkpoint (FR4 P1.3) before the
            // cleanup-pending append: a takeover that already
            // bumped the generation stops this install from
            // writing a stale record or running destructive
            // cleanup. A published disposition aborts; a
            // bumped generation converts this install into a
            // takeover (blocking uncertainty, not a clean
            // record).
            match self.check_terminal_generation(claimed_generation) {
                GenerationCheck::Published(installed) => {
                    return self.abort_superseded_install(installed, record_dir);
                }
                GenerationCheck::Superseded => {
                    return self.install_uncertain_takeover(
                        "terminal install superseded by a takeover before cleanup",
                    );
                }
                GenerationCheck::Current => {}
            }
            // 1a. Cleanup-pending record FIRST: the durable state
            // must never claim clean before the cleanup is
            // verified. (No record dir: there is no durable state
            // to protect — the synthesis gate in `spawn_impl`
            // keeps synthesis attempts out of this branch, so a
            // clean publish here is non-synthesis only.) The
            // record is stamped with the claimed generation.
            if let Some(dir) = &record_dir {
                match append_attempt_record(
                    dir,
                    &AttemptRecord::cleanup_pending(&self.identity)
                        .with_generation(claimed_generation),
                ) {
                    Ok(_) => {}
                    Err(e) => {
                        eprintln!(
                            "owned_process: cannot write cleanup-pending attempt record: {e}"
                        );
                        record_error = Some(e);
                        disp = self.uncertain(
                            "cleanup-pending record could not be written durably",
                        );
                    }
                }
            }
            // 1b. A takeover may have published while the pending
            // record was written: abort and keep the installed
            // disposition.
            if !matches!(disp, AttemptDisposition::Uncertain { .. }) {
                if let Some(installed) = self.published_disposition() {
                    return self.abort_superseded_install(installed, record_dir);
                }
            }
            if !matches!(disp, AttemptDisposition::Uncertain { .. }) {
                // Generation checkpoint before the commit: a
                // takeover that bumped while the pending record
                // was written must stop this install from
                // committing a stale record. (The commit itself
                // re-checks under the store lock.)
                match self.check_terminal_generation(claimed_generation) {
                    GenerationCheck::Published(installed) => {
                        return self.abort_superseded_install(installed, record_dir);
                    }
                    GenerationCheck::Superseded => {
                        return self.install_uncertain_takeover(
                            "terminal install superseded by a takeover before the terminal commit",
                        );
                    }
                    GenerationCheck::Current => {}
                }
                // Deadline decision before the commit (FR12): a
                // clean disposition may not be committed past its
                // commit budget — the dispatch deadline for an
                // attempt that never spawned, the teardown window
                // for one whose terminal proof legitimately ran
                // past the dispatch deadline (see
                // `remaining_commit_budget`). The commit appends
                // the Uncertain record when the budget expired.
                if self.remaining_commit_budget(spawned).is_zero() {
                    disp = self.uncertain("dispatch deadline expired before terminal commit");
                }
            }
            // FR6 P1.2 — the cleanup runs BEFORE the commit, only
            // for a still-clean disposition, and it must be
            // VERIFIED (Ok with an empty failed list). A failure
            // converts the disposition to Uncertain with the
            // failure recorded; the durable cleanup-pending
            // record already blocks the key, and the commit
            // appends the Uncertain record — never a clean one.
            // The staging evidence is preserved on failure until
            // a safe cleanup decision, never deleted to prove a
            // failure.
            if !matches!(disp, AttemptDisposition::Uncertain { .. }) {
                let root = cache_root.as_ref().expect("will_clean implies a cache root");
                match cleanup_attempt_dir(
                    root,
                    &self.identity.project_id,
                    &self.identity.step_id,
                    &self.identity.attempt_id,
                ) {
                    Ok(outcome) if outcome.is_verified() => {
                        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                        st.last_cleanup = Some(outcome);
                    }
                    Ok(outcome) => {
                        let e = format!(
                            "cleanup could not be verified: {} entr{} could not be removed",
                            outcome.failed.len(),
                            if outcome.failed.len() == 1 { "y" } else { "ies" }
                        );
                        eprintln!("owned_process: {e}");
                        // FR10: the failed cleanup is recorded,
                        // not just reported — the outcome itself
                        // carries the failed entries, so it is
                        // the record of the failure.
                        {
                            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                            st.last_cleanup = Some(outcome);
                        }
                        record_error = Some(e.clone());
                        disp =
                            self.uncertain(&format!("cleanup failed before terminal commit: {e}"));
                    }
                    Err(e) => {
                        eprintln!("owned_process: cleanup failed before terminal commit: {e}");
                        // FR10: the failed cleanup is recorded,
                        // not just reported. The step dir never
                        // resolved (e.g. "cannot resolve step dir:
                        // os error 3" when the cache root is not
                        // a directory), so the failed entry names
                        // the expected — unresolved — step path:
                        // without a `last_cleanup` the failure
                        // was invisible and the FR2 test's
                        // "the failed cleanup must be recorded"
                        // assertion failed.
                        {
                            let failed = CleanupOutcome {
                                removed: Vec::new(),
                                preserved: Vec::new(),
                                failed: vec![(
                                    root.join(&self.identity.project_id)
                                        .join(&self.identity.step_id),
                                    e.clone(),
                                )],
                            };
                            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                            st.last_cleanup = Some(failed);
                        }
                        record_error = Some(e.clone());
                        disp =
                            self.uncertain(&format!("cleanup failed before terminal commit: {e}"));
                    }
                }
            }
        } else {
            // No cleanup will run. Generation AND deadline are
            // decided BEFORE the terminal commit (FR4 P1.3/FR5
            // P1.3): a clean disposition is never written first
            // and then "corrected" by a second append.
            match self.check_terminal_generation(claimed_generation) {
                GenerationCheck::Published(installed) => {
                    return self.abort_superseded_install(installed, record_dir);
                }
                GenerationCheck::Superseded => {
                    return self.install_uncertain_takeover(
                        "terminal install superseded by a takeover before the terminal commit",
                    );
                }
                GenerationCheck::Current => {}
            }
            if self.remaining_commit_budget(spawned).is_zero()
                && !matches!(disp, AttemptDisposition::Uncertain { .. })
            {
                disp = self.uncertain("dispatch deadline expired before terminal commit");
            }
        }
        // 3. The single serialized terminal commit: the
        // generation check, the deadline check, the durable
        // append, and the publish are one atomic step under the
        // shared record-store guard. A takeover that serialized
        // first wins; a clean commit that serialized first
        // stands. There is no post-append deadline correction:
        // a deadline expiring during the final sync no longer
        // flips a committed outcome. (FR6 P1.2: there is no
        // post-commit cleanup — the cleanup already ran and was
        // verified before this commit, or the disposition is
        // Uncertain and the staging is preserved as evidence.)
        let installed = match record_store_lock_for(record_dir.as_deref()) {
            Ok(_store_guard) => self.commit_terminal_locked(
                disp,
                reconciled,
                &record_dir,
                claimed_generation,
                record_error,
                spawned,
            ),
            Err(e) => {
                // FR7 P1.1: the store lock cannot be acquired — the
                // commit cannot write, so nothing is published
                // durably. Publish Uncertain in-memory with the
                // failure recorded; the pending record (if any)
                // already blocks the key, and the worker retains
                // authority to complete the commit when the store
                // is reachable again.
                self.publish_uncertain_refusal(
                    format!("terminal commit refused: {e}"),
                    record_error,
                )
            }
        };
        installed
    }

    /// Publish an Uncertain disposition in-memory for a refused
    /// durable write (FR7 P1.3): the store is ambiguous or
    /// unreachable, so nothing is appended and the key stays
    /// blocked by whatever record already blocks it. The refusal
    /// is recorded in `last_record_error` (with any prior record
    /// error kept alongside). Returns the published Uncertain
    /// disposition. If a disposition is already published, it
    /// stands and is returned instead.
    fn publish_uncertain_refusal(
        &self,
        refusal: String,
        prior_record_error: Option<String>,
    ) -> AttemptDisposition {
        let uncertain = self.uncertain(&refusal);
        let mut recorded = refusal;
        if let Some(prior) = prior_record_error {
            recorded = format!("{recorded}; earlier record error: {prior}");
        }
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(installed) = &st.disposition {
            return installed.clone();
        }
        st.disposition = Some(uncertain.clone());
        st.phase = AttemptPhase::UncertainCleanup;
        st.terminal_installing = false;
        st.terminal_reconciled = false;
        st.finalizing = false;
        st.completion_decided = true;
        st.last_record_error = Some(recorded);
        self.changed.notify_all();
        uncertain
    }

    /// Claim the next terminal authority generation for a
    /// repair, takeover, or terminal commit (FR5 P1.3): one above
    /// the highest generation already in the store for this
    /// attempt (or above the in-memory counter when the store
    /// cannot be read), so the claim supersedes every record
    /// already in the file — including records written by a
    /// previous process, whose generations the in-memory
    /// counter never saw. Updates the in-memory counter to the
    /// returned value. The caller holds the shared record-store
    /// lock (the store is read under it, so the claim is
    /// atomic with the read); the counter update takes the max,
    /// so a concurrent bump cannot regress it.
    fn claim_terminal_generation_locked(&self, record_dir: &Option<PathBuf>) -> Option<u64> {
        let current = self
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .terminal_generation;
        let mut next = current + 1;
        if let Some(dir) = record_dir {
            let (records, warnings) = load_attempt_records_locked(dir);
            // FR7 P1.3: refuse ambiguous history — never mint a
            // generation from a store that cannot be read.
            if store_history_ambiguous_for_attempt(&warnings, &self.identity.attempt_id) {
                return None;
            }
            if let Some(max) = records
                .iter()
                .filter(|r| {
                    r.project_id == self.identity.project_id
                        && r.step_id == self.identity.step_id
                        && r.attempt_id == self.identity.attempt_id
                })
                .map(|r| r.generation)
                .max()
            {
                next = next.max(max + 1);
            }
        }
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        next = next.max(st.terminal_generation + 1);
        st.terminal_generation = next;
        Some(next)
    }

    /// Check the terminal authority at a checkpoint: the claimed
    /// generation must still be current and no disposition may
    /// be published. Read under the state lock (a fast check,
    /// never across I/O).
    fn check_terminal_generation(&self, claimed: u64) -> GenerationCheck {
        let st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(d) = &st.disposition {
            return GenerationCheck::Published(d.clone());
        }
        if st.terminal_generation != claimed {
            return GenerationCheck::Superseded;
        }
        GenerationCheck::Current
    }

    /// The installed terminal disposition, if one was published
    /// (by this installer or by a takeover). `None` while no
    /// disposition is installed.
    fn published_disposition(&self) -> Option<AttemptDisposition> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .disposition
            .clone()
    }

    /// The locked terminal-record append (FR5 P1.3): the caller
    /// holds the shared record-store lock (a terminal commit or
    /// a takeover claim), so the append is serialized with every
    /// other writer and release. Appends the durable record for
    /// a terminal disposition (phase from the disposition:
    /// `Uncertain` → `UncertainCleanup`, anything else →
    /// `Reconciled`), stamped with the given terminal authority
    /// generation. Returns the record path on success (`None`
    /// when no record dir is configured). A failure is reported
    /// once and returned; the caller turns it into an `Uncertain`
    /// disposition. This helper does NOT touch
    /// `terminal_installing`: a waiter never holds the claim, and
    /// a claim holder clears it after this returns.
    fn append_terminal_record_locked(
        &self,
        record_dir: &Option<PathBuf>,
        disp: &AttemptDisposition,
        generation: u64,
    ) -> Result<Option<PathBuf>, String> {
        let Some(dir) = record_dir else {
            return Ok(None);
        };
        let phase = match disp {
            AttemptDisposition::Uncertain { .. } => AttemptPhase::UncertainCleanup,
            _ => AttemptPhase::Reconciled,
        };
        let record =
            AttemptRecord::from_disposition(&self.identity, phase, disp).with_generation(generation);
        match append_attempt_record_locked(dir, &record) {
            Ok(path) => Ok(Some(path)),
            Err(e) => {
                eprintln!("owned_process: cannot write attempt record: {e}");
                Err(e)
            }
        }
    }

    /// The single serialized terminal commit (FR5 P1.3): the
    /// caller holds the shared record-store lock, and under it
    /// the generation check, the deadline check, the durable
    /// append, and the in-memory publish are one atomic step.
    /// Either the whole commit lands (the durable record and
    /// the published disposition agree) or it aborts to the
    /// installed disposition (a takeover that serialized first).
    /// A clean commit can never land after a takeover claim, and
    /// a takeover can never claim after a clean commit has
    /// published: whichever serializes first wins, the other
    /// defers. A deadline expiring DURING the final sync no
    /// longer flips a committed outcome — the serialized commit
    /// stands (the bounded caller response is the takeover
    /// protocol, not a correction record). `prior_record_error`
    /// carries a record failure from the pre-commit work (a
    /// failed cleanup-pending record); it is recorded alongside
    /// a commit failure, the earlier one first. `spawned`
    /// carries whether the attempt ever spawned a child (FR12):
    /// a spawned attempt's commit is bounded by the teardown
    /// window, a never-spawned attempt's by the dispatch
    /// deadline (see `remaining_commit_budget`). Returns the
    /// disposition in force.
    fn commit_terminal_locked(
        &self,
        disp: AttemptDisposition,
        reconciled: bool,
        record_dir: &Option<PathBuf>,
        claimed_generation: u64,
        prior_record_error: Option<String>,
        spawned: bool,
    ) -> AttemptDisposition {
        let mut disp = disp;
        let mut record_error: Option<String> = None;
        let mut record_path: Option<PathBuf> = None;
        // Generation checkpoint, under the lock: a takeover that
        // serialized first has already published (or bumped) —
        // this install defers to it.
        match self.check_terminal_generation(claimed_generation) {
            GenerationCheck::Published(installed) => {
                return self.abort_superseded_install_locked(installed, record_dir.clone());
            }
            GenerationCheck::Superseded => {
                return self.install_uncertain_takeover_locked(
                    "terminal install superseded by a takeover before the terminal commit",
                );
            }
            GenerationCheck::Current => {}
        }
        // Deadline check, under the lock and before the append:
        // a clean disposition may not be committed past its
        // commit budget — the dispatch deadline for a
        // never-spawned attempt, the teardown window for one
        // whose terminal proof legitimately ran past the
        // dispatch deadline (FR12; see
        // `remaining_commit_budget`). The commit appends the
        // Uncertain record, never a clean one followed by a
        // correction.
        if self.remaining_commit_budget(spawned).is_zero()
            && !matches!(disp, AttemptDisposition::Uncertain { .. })
        {
            disp = self.uncertain("dispatch deadline expired before terminal commit");
        }
        // The commit generation: the claimed generation, raised
        // to at least the store's max for this attempt, so a
        // terminal record always supersedes records a previous
        // process left (which the in-memory counter never saw).
        // In the normal same-process case the store max is at
        // most the claimed generation, so this is the claimed
        // generation unchanged. But the commit must never CREATE
        // a conflicting tie: when the store's latest terminal
        // record for this identity disagrees with the disposition
        // being committed (an earlier attempt reusing this id, or
        // an already-conflicted store), the commit claims a
        // fresh generation above it instead of tying with it.
        // The in-memory counter is raised to the commit
        // generation, so a later takeover claims above it.
        // FR7 P1.3: on ambiguous history — a conflicting tie, an
        // uncertain write, an unreadable file — the commit
        // REFUSES instead of minting a higher generation: it
        // publishes Uncertain in-memory, appends nothing, and
        // preserves the cleanup-pending record (the key stays
        // blocked). The old `Err(_) => bump` supersede is gone.
        let mut commit_generation = claimed_generation;
        // FR13 — the latest terminal record, retained for the
        // pre-append deadline re-check below: if that re-check
        // flips the disposition, the generation tie-break must
        // be re-applied against the flipped disposition.
        let mut latest_terminal: Option<AttemptRecord> = None;
        if let Some(dir) = record_dir {
            let (records, warnings) = load_attempt_records_locked(dir);
            if store_history_ambiguous_for_attempt(&warnings, &self.identity.attempt_id) {
                return self.publish_uncertain_refusal(
                    format!(
                        "terminal commit refused: ambiguous record history for attempt {}: {}",
                        self.identity.attempt_id,
                        warnings.join("; ")
                    ),
                    prior_record_error,
                );
            }
            if let Some(max) = records
                .iter()
                .filter(|r| {
                    r.project_id == self.identity.project_id
                        && r.step_id == self.identity.step_id
                        && r.attempt_id == self.identity.attempt_id
                })
                .map(|r| r.generation)
                .max()
            {
                commit_generation = commit_generation.max(max);
                let latest = match latest_record_for_identity(&records, &self.identity) {
                    Ok(latest) => latest,
                    Err(e) => {
                        return self.publish_uncertain_refusal(
                            format!(
                                "terminal commit refused: conflicting terminal records for attempt {}: {e}",
                                self.identity.attempt_id
                            ),
                            prior_record_error,
                        );
                    }
                };
                if let Some(latest) = latest {
                    latest_terminal = Some(latest.clone());
                    if latest.generation == commit_generation
                        && is_terminal_disposition(&latest.disposition)
                        && !record_matches_disposition(latest, &disp)
                    {
                        commit_generation += 1;
                    }
                }
            }
        }
        {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if commit_generation > st.terminal_generation {
                st.terminal_generation = commit_generation;
            }
        }
        // FR13 — re-check the commit budget immediately before
        // the durable append. The 7405 check precedes the
        // history load above, and slow I/O in that load can
        // cross the teardown deadline: a clean disposition
        // decided in-budget must not be appended after the
        // window expired. The append itself is uninterruptible
        // I/O, so this bounds the *decision* to append clean,
        // not the wall clock of the write — no hard wall-clock
        // bound for uninterruptible I/O is claimed. If the
        // re-check flips the disposition, the generation
        // tie-break is re-applied: the flipped disposition may
        // no longer match the latest record the first tie-break
        // evaluated, and appending it at the same generation
        // would create the conflicting tie FR7 P1.3 forbids.
        // The generation/takeover fail-closed rules above are
        // untouched: this re-check only ever flips clean to
        // `Uncertain`, never the reverse.
        if self.remaining_commit_budget(spawned).is_zero()
            && !matches!(disp, AttemptDisposition::Uncertain { .. })
        {
            disp = self.uncertain("dispatch deadline expired before terminal commit");
            if let Some(latest) = &latest_terminal {
                if latest.generation == commit_generation
                    && is_terminal_disposition(&latest.disposition)
                    && !record_matches_disposition(latest, &disp)
                {
                    commit_generation += 1;
                }
            }
        }
        // The durable append, under the lock. A failure turns
        // the disposition Uncertain (the pending record already
        // blocks the key); the Uncertain record is appended too,
        // and if that also fails the failure is recorded and the
        // in-memory Uncertain stands with the pending record
        // blocking the key — fail-closed, never clean without a
        // durable record.
        match self.append_terminal_record_locked(record_dir, &disp, commit_generation) {
            Ok(path) => record_path = path,
            Err(e) => {
                record_error = Some(e);
                disp = self.uncertain("terminal record could not be written durably");
                match self.append_terminal_record_locked(record_dir, &disp, commit_generation) {
                    Ok(path) => record_path = path,
                    Err(e) => {
                        record_error = Some(e);
                    }
                }
            }
        }
        // Publish under the state lock. A takeover cannot have
        // published while this commit held the store lock (a
        // takeover claim needs the same lock), so a published
        // disposition here is unreachable — but if one is found,
        // the installed disposition stands and the durable
        // latest is repaired to name it.
        let phase = match &disp {
            AttemptDisposition::Uncertain { .. } => AttemptPhase::UncertainCleanup,
            _ => AttemptPhase::Reconciled,
        };
        {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(installed) = &st.disposition {
                let installed = installed.clone();
                let dir = st.record_dir.clone();
                drop(st);
                return self.abort_superseded_install_locked(installed, dir);
            }
            st.disposition = Some(disp.clone());
            st.phase = phase;
            st.terminal_installing = false;
            st.terminal_reconciled = reconciled;
            st.finalizing = false;
            st.completion_decided = true;
            if let Some(path) = record_path {
                st.last_record_path = Some(path);
            }
            // The pre-commit record failure (if any) is recorded
            // first; a commit failure is recorded when there was
            // no earlier one.
            if let Some(e) = prior_record_error.or(record_error) {
                st.last_record_error = Some(e);
            }
            self.changed.notify_all();
        }
        disp
    }

    /// The bounded takeover (FR7 P1.2): pure in-memory, zero
    /// filesystem operations, zero store-lock acquisition. The
    /// caller only wants the disposition already published by the
    /// worker (the installer thread, which owns the durable
    /// terminal work) — or [`AttemptDisposition::Pending`] when
    /// nothing is published yet. A bounded in-memory wait (100 ms
    /// of `try_lock` spins on the state lock) absorbs a publish
    /// that lands concurrently; it never touches the store, so a
    /// stalled lock-file open or a stalled append can never make
    /// the caller wait, and no competing takeover can be claimed
    /// on a caller timeout. The worker retains authority and
    /// completes the durable commit when its I/O finishes.
    /// `install_uncertain_takeover_locked` (the durable claim)
    /// stays for the worker paths that already hold the store
    /// guard. `finalize`/`set_terminal` treat `Pending` as
    /// return-only (never written).
    ///
    /// History: FR5/F6 made this a durable claim (generation
    /// bump + uncertain append + publish, serialized under the
    /// store guard, bounded by a 250 ms try-lock). That still
    /// performed synchronous I/O after the lock acquisition — a
    /// stalled open or append could stall the caller past its
    /// deadline. FR7 moves the durable claim to the worker
    /// (the installer thread) and leaves this path in-memory
    /// only.
    fn install_uncertain_takeover(&self, _reason: &str) -> AttemptDisposition {
        let deadline = std::time::Instant::now() + Duration::from_millis(100);
        loop {
            match self.inner.try_lock() {
                Ok(st) => {
                    return st
                        .disposition
                        .clone()
                        .unwrap_or(AttemptDisposition::Pending);
                }
                Err(std::sync::TryLockError::Poisoned(e)) => {
                    let st = e.into_inner();
                    return st
                        .disposition
                        .clone()
                        .unwrap_or(AttemptDisposition::Pending);
                }
                Err(std::sync::TryLockError::WouldBlock) => {
                    if std::time::Instant::now() >= deadline {
                        return AttemptDisposition::Pending;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(1));
                }
            }
        }
    }

    /// The locked takeover claim (FR5 P1.3): the caller holds
    /// the shared record-store lock. The generation bump, the
    /// uncertain append, and the publish are one atomic step
    /// under it.
    fn install_uncertain_takeover_locked(&self, reason: &str) -> AttemptDisposition {
        let disp = self.uncertain(reason);
        let record_dir = {
            self.inner
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .record_dir
                .clone()
        };
        // A disposition already published stands: repair-append
        // it with a fresh generation so the durable latest names
        // it (a stale higher-generation uncertain record may
        // already be in the file from an earlier takeover
        // attempt), then return it. No uncertain record is
        // written for a disposition that already stands.
        if let Some(installed) = self.published_disposition() {
            return self.abort_superseded_install_locked(installed, record_dir);
        }
        // Bump the generation BEFORE appending: the uncertain
        // record is the durable latest whatever a stale
        // installer appends afterwards. The generation is one
        // above the highest already in the store, so it
        // supersedes records written by a previous process too.
        // The bump is under the store lock, so even a failed
        // append fences the installer: the installer's
        // pre-append check sees the bumped generation and
        // defers. FR7 P1.3: an ambiguous store history refuses
        // the claim — the takeover publishes Uncertain
        // in-memory, appends nothing, and the key stays blocked.
        let generation = match self.claim_terminal_generation_locked(&record_dir) {
            Some(g) => g,
            None => {
                return self.publish_uncertain_refusal(
                    format!(
                        "takeover refused: ambiguous record history for attempt {}",
                        self.identity.attempt_id
                    ),
                    None,
                );
            }
        };
        // Durable record FIRST: the blocking state must survive a
        // crash between here and the publish.
        let record_result = self.append_terminal_record_locked(&record_dir, &disp, generation);
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(installed) = &st.disposition {
            // A disposition was published while the record was
            // appended: the installed one stands. Repair-append
            // a record for it with a fresh generation, so the
            // durable latest names the installed disposition,
            // not this takeover's record.
            let installed = installed.clone();
            let dir = st.record_dir.clone();
            drop(st);
            return self.abort_superseded_install_locked(installed, dir);
        }
        if let Err(e) = record_result {
            st.last_record_error = Some(e);
        }
        st.disposition = Some(disp.clone());
        st.phase = AttemptPhase::UncertainCleanup;
        st.terminal_installing = false;
        st.terminal_reconciled = false;
        st.finalizing = false;
        st.completion_decided = true;
        self.changed.notify_all();
        disp
    }

    /// Abort an install superseded by a published disposition
    /// (a takeover, or a concurrent installer that won the
    /// claim). Repair-appends a record for the installed
    /// disposition with a fresh generation — so the durable
    /// latest names it even when the takeover's own uncertain
    /// record never landed (its append failed) and a stale
    /// clean record of this installer is the latest in the file
    /// — then clears the terminal-install claim and returns the
    /// installed disposition. A failed repair is recorded and
    /// the installed disposition is still returned: the durable
    /// state then stays blocking (fail-closed) until an operator
    /// reconciles it. The generation ordering makes the repair
    /// redundant when the takeover's record did land; it is
    /// kept for the failed-append case, where it is the only
    /// thing that keeps durable and in-memory in agreement.
    /// The caller must hold no state guard when calling this
    /// (it locks). FR5 P1.3: the repair is serialized under the
    /// shared record-store guard. FR6 P1.3: bounded — when the
    /// guard cannot be acquired within [`TAKEOVER_LOCK_BOUND`],
    /// the repair append is SKIPPED (never forced on a stalled
    /// store), the skip is recorded in `last_record_error`, and
    /// the installed disposition is still returned. The durable
    /// latest may lag the installed disposition until the worker
    /// holding the lock completes its commit or an operator
    /// reconciles it — fail-closed, never a write on stalled I/O.
    fn abort_superseded_install(
        &self,
        installed: AttemptDisposition,
        record_dir: Option<PathBuf>,
    ) -> AttemptDisposition {
        match try_record_store_lock_for(record_dir.as_deref(), TAKEOVER_LOCK_BOUND) {
            Ok(Some(_guard)) => self.abort_superseded_install_locked(installed, record_dir),
            Ok(None) => {
                let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                st.last_record_error = Some(
                    "repair append skipped: record store guard unavailable within the takeover bound; durable latest may lag the installed disposition"
                        .to_string(),
                );
                st.terminal_installing = false;
                self.changed.notify_all();
                installed
            }
            Err(e) => {
                // FR7 P1.1: a lock failure is a typed error — the
                // repair append is skipped (never forced on a
                // failed lock), the failure is recorded, and the
                // installed disposition is still returned.
                let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                st.last_record_error = Some(format!(
                    "repair append skipped: record store lock failed ({e}); durable latest may lag the installed disposition"
                ));
                st.terminal_installing = false;
                self.changed.notify_all();
                installed
            }
        }
    }

    /// The locked repair-append (FR5 P1.3): the caller holds
    /// the shared record-store lock. The repair record is
    /// appended only when the durable latest does not already
    /// name the installed disposition — a redundant repair
    /// would create a same-generation duplicate that the tie
    /// rule must then resolve.
    fn abort_superseded_install_locked(
        &self,
        installed: AttemptDisposition,
        record_dir: Option<PathBuf>,
    ) -> AttemptDisposition {
        // One above the highest generation already in the
        // store, so the repair supersedes every record already
        // in the file — including a takeover's uncertain record
        // and records written by a previous process. Skip the
        // append when the durable latest already names the
        // installed disposition (same disposition, reason,
        // proof, and late-commit flag): a redundant repair
        // would only add a duplicate. FR7 P1.3: on ambiguous
        // history, skip the repair (never decide from untrusted
        // history); the installed disposition is still returned.
        let mut repair_skipped: Option<String> = None;
        let needs_repair = match &record_dir {
            None => false,
            Some(dir) => {
                let (records, warnings) = load_attempt_records_locked(dir);
                if store_history_ambiguous_for_attempt(&warnings, &self.identity.attempt_id) {
                    repair_skipped = Some(format!(
                        "repair append skipped: ambiguous record history for attempt {}; durable latest may lag the installed disposition",
                        self.identity.attempt_id
                    ));
                    false
                } else {
                    match latest_record_for_attempt(
                        &records,
                        &self.identity.project_id,
                        &self.identity.step_id,
                        &self.identity.attempt_id,
                    ) {
                        None => true,
                        Some(latest) => !record_matches_disposition(latest, &installed),
                    }
                }
            }
        };
        if needs_repair {
            match self.claim_terminal_generation_locked(&record_dir) {
                Some(generation) => {
                    if let Err(e) =
                        self.append_terminal_record_locked(&record_dir, &installed, generation)
                    {
                        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                        st.last_record_error = Some(e);
                    }
                }
                None => {
                    repair_skipped = Some(format!(
                        "repair append skipped: ambiguous record history for attempt {}; durable latest may lag the installed disposition",
                        self.identity.attempt_id
                    ));
                }
            }
        }
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        st.terminal_installing = false;
        if let Some(e) = repair_skipped {
            st.last_record_error = Some(e);
        }
        self.changed.notify_all();
        installed
    }

    /// Replace an installed terminal disposition that was produced
    /// WITHOUT reconciliation, when a later `finalize` supplies an
    /// expected output. Only applies while the attempt never spawned
    /// (launch failure, prelaunch cancel, invalid identity,
    /// never-spawned): a spawned attempt's disposition was produced
    /// by `finish` with whatever expected was supplied then, and is
    /// not rewritten. A denial keeps the stored disposition; a
    /// confirmation becomes a late success; anything unresolved
    /// becomes `Uncertain`. Returns the disposition in force after
    /// the call.
    fn replace_terminal_if_unreconciled(
        &self,
        reconciler: &Arc<dyn PublicationReconciler>,
        expected: &ExpectedOutput,
    ) -> AttemptDisposition {
        let (current, spawned, reconciled) = {
            let st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            (
                st.disposition.clone(),
                st.spawned,
                st.terminal_reconciled,
            )
        };
        let Some(current) = current else {
            return self.uncertain("attempt has no terminal disposition to reconcile");
        };
        if spawned || reconciled {
            return current;
        }
        // A stored Uncertain disposition is never upgraded: no
        // late commit may turn unproved tree/reader cleanup into
        // a clean success. A confirmation against an Uncertain
        // base stays Uncertain — the attempt must be reconciled
        // by an operator, not by a later reconciler vote. (A
        // stored Failed is different: the failure was proved, so
        // a confirmation may still become a late success.)
        if matches!(current, AttemptDisposition::Uncertain { .. }) {
            return current;
        }
        // Reconcile before claiming: the reconciler is slow, and
        // the claim must not be held across it.
        let replacement = match self.reconcile_bounded(reconciler, expected) {
            ReconcileOutcome::Confirmed { publication_proof } => AttemptDisposition::Succeeded {
                exit_code: -1,
                result_frame: String::new(),
                publication_proof,
                late_commit: true,
            },
            ReconcileOutcome::Denied { .. } => return current,
            ReconcileOutcome::Uncertain { reason } => self.uncertain(&reason),
            ReconcileOutcome::Orphan { reason } => self.uncertain(&reason),
        };
        if matches!(replacement, AttemptDisposition::Uncertain { .. })
            && matches!(current, AttemptDisposition::Uncertain { .. })
        {
            return current;
        }
        // Claim the installer, re-check that the stored disposition
        // is still the one reconciled (a concurrent installer may
        // have replaced it first — the claim blocks that while it
        // is held, but the check is the guard), append the durable
        // record for the replacement, then publish.
        let record_dir = {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if st.disposition.as_ref() != Some(&current) {
                return st.disposition.clone().unwrap_or(current);
            }
            if st.terminal_installing {
                loop {
                    if let Some(d) = &st.disposition {
                        return d.clone();
                    }
                    let remaining = self.remaining_dispatch_budget();
                    if remaining.is_zero() {
                        return current;
                    }
                    let (next, timeout) = self
                        .changed
                        .wait_timeout(st, remaining)
                        .unwrap_or_else(|e| e.into_inner());
                    st = next;
                    if timeout.timed_out() {
                        return st.disposition.clone().unwrap_or(current);
                    }
                }
            }
            st.terminal_installing = true;
            st.record_dir.clone()
        };
        let mut replacement = replacement;
        let mut record_error: Option<String> = None;
        let mut record_path: Option<PathBuf> = None;
        if let Some(dir) = &record_dir {
            let phase = match &replacement {
                AttemptDisposition::Uncertain { .. } => AttemptPhase::UncertainCleanup,
                _ => AttemptPhase::Reconciled,
            };
            // FR6 P1.1: the generation claim and the append are one
            // atomic step under a single store guard — the FR5
            // split (claim under one acquisition, append under
            // another) let a concurrent writer allocate the same
            // generation between them. The replacement is stamped
            // one generation above the highest already in the
            // store — never the same generation as the record it
            // replaces. A same-generation replacement would be a
            // conflicting terminal tie, and the restart fails
            // closed on those.
            // FR7 P1.1: a lock failure is a typed error — the
            // replacement is NOT written and the current
            // disposition is returned unwritten (the install
            // claim is released, the failure recorded).
            let _store_guard = match record_store_lock_for(Some(dir)) {
                Ok(guard) => guard,
                Err(e) => {
                    let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    st.terminal_installing = false;
                    st.last_record_error = Some(format!(
                        "reconciled replacement refused: record store lock failed ({e})"
                    ));
                    self.changed.notify_all();
                    return current;
                }
            };
            let replacement_generation = match self.claim_terminal_generation_locked(&record_dir) {
                Some(g) => g,
                None => {
                    // FR7 P1.3: ambiguous history — the
                    // replacement is not written; return the
                    // current disposition unwritten.
                    let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    st.terminal_installing = false;
                    st.last_record_error = Some(format!(
                        "reconciled replacement refused: ambiguous record history for attempt {}",
                        self.identity.attempt_id
                    ));
                    self.changed.notify_all();
                    return current;
                }
            };
            let record = AttemptRecord::from_disposition(&self.identity, phase, &replacement)
                .with_generation(replacement_generation);
            match append_attempt_record_locked(dir, &record) {
                Ok(path) => record_path = Some(path),
                Err(e) => {
                    eprintln!("owned_process: cannot write reconciled attempt record: {e}");
                    record_error = Some(e);
                    replacement = self.uncertain(
                        "reconciled terminal record could not be written durably",
                    );
                }
            }
        }
        let phase = match &replacement {
            AttemptDisposition::Uncertain { .. } => AttemptPhase::UncertainCleanup,
            _ => AttemptPhase::Reconciled,
        };
        {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            // A concurrent installer cannot have replaced the
            // disposition while the claim was held; if it somehow
            // did, keep the installed one and drop the replacement.
            // The replacement's record may already be durable, so
            // repair-append a record for the disposition that
            // actually stands (FR4 P1.3: fresh generation, so the
            // durable latest names the installed disposition, not
            // the dropped replacement).
            if st.disposition.as_ref() != Some(&current) {
                let installed = st.disposition.clone().unwrap_or(current);
                let dir = st.record_dir.clone();
                drop(st);
                return self.abort_superseded_install(installed, dir);
            }
            st.disposition = Some(replacement.clone());
            st.phase = phase;
            st.terminal_installing = false;
            st.terminal_reconciled = true;
            st.finalizing = false;
            st.completion_decided = true;
            if let Some(path) = record_path {
                st.last_record_path = Some(path);
            }
            if let Some(e) = record_error {
                st.last_record_error = Some(e);
            }
            self.changed.notify_all();
        }
        replacement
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
    /// Blocking worker path: wait for the direct child to exit, a
    /// cancel, or the attempt deadline, then drive the attempt to a
    /// terminal disposition. Always returns a disposition; a second
    /// concurrent `finalize` waits for the first — bounded by the
    /// remaining dispatch budget, never unbounded — and returns the
    /// same disposition (or installs `Uncertain` when that wait
    /// expires, so the attempt is blocked rather than left without
    /// a terminal state). The dispatch deadline runs from
    /// reservation, not from this call: the launch, the run, and
    /// the terminal work all draw from the same monotonic budget.
    ///
    /// Ownership while a launch is outstanding: `finalize` never
    /// certifies a tree-zero proof while the phase is `Launching`
    /// (the child may already exist — suspended, or resumed but
    /// not yet installed). It waits for the install (or a verified
    /// launch failure), bounded by the dispatch deadline; on expiry
    /// it installs durable blocking `Uncertain`, so no later
    /// install can run a child behind it.
    ///
    /// The reconciler is held in an `Arc` because reconciliation
    /// runs on a worker thread bounded by the reconcile budget (see
    /// [`OwnedAttempt::reconcile_bounded`]): a blocked reconciler
    /// is cut off, never waited on forever, and no detached thread
    /// mutates attempt state after `finalize` returns.
    /// Resolve the expected output for this `finalize` call
    /// against the identity bound at spawn (see
    /// [`AttemptState::expected_output`]). Returns
    /// `(effective, mismatch)`:
    ///
    /// * stored `Some` + caller `Some` + equal → the stored
    ///   identity is used (the caller merely restates it);
    /// * stored `Some` + caller `Some` + different → no effective
    ///   identity, and a mismatch reason: the caller's identity is
    ///   refused, never reconciled against;
    /// * stored `Some` + caller `None` → no effective identity: a
    ///   synthesis attempt finalized without its expected output
    ///   holds `Uncertain` (the FR2 rule, preserved) — except a
    ///   `Cancelled` disposition, which `finish` exempts (FR10:
    ///   a proved kill claims no publication, so there is
    ///   nothing unreconciled to hold);
    /// * stored `None` + caller `Some` → the caller's identity
    ///   (a non-synthesis attempt, or a prelaunch-cancelled one
    ///   whose identity was never bound — the late-commit path);
    /// * stored `None` + caller `None` → nothing to reconcile.
    fn resolve_expected(
        &self,
        caller: Option<&ExpectedOutput>,
    ) -> (Option<ExpectedOutput>, Option<String>) {
        let stored = self
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .expected_output
            .clone();
        match (stored, caller) {
            (Some(stored), Some(caller)) if stored == *caller => (Some(stored), None),
            (Some(stored), Some(caller)) => (
                None,
                Some(format!(
                    "finalize expected output does not match the identity bound at spawn (bound output_path {:?}, caller output_path {:?}); refusing reconciliation",
                    stored.output_path, caller.output_path
                )),
            ),
            (Some(_), None) => (None, None),
            (None, Some(caller)) => (Some(caller.clone()), None),
            (None, None) => (None, None),
        }
    }

    pub fn finalize(
        &self,
        reconciler: Arc<dyn PublicationReconciler>,
        expected: Option<&ExpectedOutput>,
    ) -> AttemptDisposition {
        // The expected identity for this call is resolved once,
        // against the identity bound at spawn. A mismatch refuses
        // the caller's identity outright (see `resolve_expected`).
        let (effective, mismatch) = self.resolve_expected(expected);
        // Claim the finalize, or wait for the claim holder.
        {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(d) = &st.disposition {
                let d = d.clone();
                let spawned = st.spawned;
                let reconciled = st.terminal_reconciled;
                let shutdown_timeout = st.shutdown_timeout_uncertain;
                let cancel = st.cancel_requested;
                let record_dir = st.record_dir.clone();
                drop(st);
                // A mismatch is moot once terminal: the installed
                // disposition stands and is returned, never
                // re-reconciled against the caller's identity.
                if mismatch.is_some() {
                    return d;
                }
                // FR10/W09 — a shutdown-timeout Uncertain is an
                // observation limit, not a proved outcome: when
                // the attempt spawned, was never reconciled, and
                // a cancel is requested, a later finalize that
                // can prove the kill supersedes it with the real
                // Cancelled. The cancel gate matters: with cancel
                // requested the finalize loop can only produce
                // Cancelled (or Uncertain on a failed kill) —
                // never a success or failure that would rewrite
                // history. Any other stored Uncertain stands: the
                // marker is set only by `shutdown`'s timeout
                // install (see `replace_terminal_if_unreconciled`
                // for why a reconciler vote never upgrades one).
                if shutdown_timeout
                    && matches!(d, AttemptDisposition::Uncertain { .. })
                    && spawned
                    && !reconciled
                    && cancel
                {
                    // Claim a fresh generation WITHOUT the state
                    // lock held (it reads the record store): the
                    // Cancelled record lands one generation above
                    // the store max, so it never ties with the
                    // Uncertain record it supersedes at the same
                    // generation. Ambiguous history fails closed:
                    // no fresh generation, no supersede.
                    let Some(fresh) = self.claim_terminal_generation_locked(&record_dir) else {
                        return d;
                    };
                    // Re-acquire and re-verify: another installer
                    // may have moved first, or one may be in
                    // flight — then the installed disposition
                    // stands and no supersede runs.
                    st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    let still = matches!(&st.disposition, Some(installed) if installed == &d)
                        && st.shutdown_timeout_uncertain
                        && !st.terminal_installing;
                    if still {
                        st.terminal_generation = fresh;
                        st.disposition = None;
                        st.shutdown_timeout_uncertain = false;
                        // Back to running-with-cancel: the loop
                        // below takes the Cancelled outcome and
                        // the normal install publishes it.
                        st.phase = AttemptPhase::Running;
                    } else {
                        return st.disposition.clone().unwrap_or(d);
                    }
                } else {
                    // An already-terminal disposition is returned as
                    // installed — unless the caller now supplies an
                    // expected output for an attempt that never spawned
                    // and was never reconciled, in which case the
                    // stored disposition is reconciled (and possibly
                    // replaced) before it is returned.
                    if let Some(exp) = effective.as_ref() {
                        if !spawned && !reconciled {
                            return self.replace_terminal_if_unreconciled(&reconciler, exp);
                        }
                    }
                    return d;
                }
            }
            if st.finalizing {
                loop {
                    if let Some(d) = &st.disposition {
                        return d.clone();
                    }
                    let remaining = self.remaining_dispatch_budget();
                    if remaining.is_zero() {
                        // Drop the guard BEFORE the terminal claim:
                        // `set_terminal` locks the same mutex, and
                        // holding the guard here deadlocks it.
                        drop(st);
                        return self.set_terminal(self.uncertain(
                            "concurrent finalize did not complete within the dispatch deadline",
                        ));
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
                        // Drop the guard BEFORE the terminal claim
                        // (see the zero-budget branch above).
                        drop(st);
                        return self.set_terminal(self.uncertain(
                            "concurrent finalize did not complete within the dispatch deadline",
                        ));
                    }
                }
            }
            st.finalizing = true;
        }

        // The dispatch deadline: reservation + attempt budget. The
        // launch already consumed part of it; finalize does not get
        // a fresh clock.
        let deadline = self.dispatch_deadline();
        let (outcome, process) = loop {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(d) = &st.disposition {
                // Already terminal (e.g. the launch failed while
                // this finalize was polling). Reconcile it first
                // when the caller supplies an expected output for
                // an attempt that never spawned and was never
                // reconciled; otherwise return it without touching
                // it again. A mismatch is moot once terminal: the
                // installed disposition stands.
                let d = d.clone();
                let spawned = st.spawned;
                let reconciled = st.terminal_reconciled;
                drop(st);
                if mismatch.is_none() {
                    if let Some(exp) = effective.as_ref() {
                        if !spawned && !reconciled {
                            let replaced =
                                self.replace_terminal_if_unreconciled(&reconciler, exp);
                            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                            st.finalizing = false;
                            self.changed.notify_all();
                            return replaced;
                        }
                    }
                }
                let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                st.finalizing = false;
                self.changed.notify_all();
                return d;
            }
            if st.phase == AttemptPhase::Reserved {
                // Never spawned: no child can exist. Claim the
                // terminal transition under this lock (phase +
                // completion_decided together) so no spawn can
                // interleave between the check and the install;
                // a later `spawn` call sees a non-Reserved phase
                // and no-ops, so no child can run after this.
                // FR4 P1.1 — the pre-spawn finalize uses the
                // identity BOUND at permit issuance, not a later
                // caller's: a mismatch refuses the caller's
                // identity (Uncertain); the effective (bound)
                // expected output reconciles the Failed base (a
                // confirming reconciler reports a late success, a
                // denial keeps the Failed, an unresolved intent
                // holds Uncertain); a bound synthesis attempt
                // finalized without its expected output holds
                // Uncertain (the FR2 rule); a non-synthesis
                // attempt with nothing bound keeps the bare Failed.
                let stored_expected = st.expected_output.clone();
                st.phase = AttemptPhase::Terminating;
                st.completion_decided = true;
                drop(st);
                let disp = if let Some(reason) = mismatch {
                    self.uncertain(&reason)
                } else if let Some(exp) = effective.as_ref() {
                    self.reconcile_expected(
                        &reconciler,
                        Some(exp),
                        AttemptDisposition::Failed {
                            reason: "attempt was reserved but never spawned".to_string(),
                        },
                    )
                } else if stored_expected.is_some() {
                    self.uncertain(
                        "synthesis attempt finalized without an expected output identity; holding for reconciliation",
                    )
                } else {
                    AttemptDisposition::Failed {
                        reason: "attempt was reserved but never spawned".to_string(),
                    }
                };
                return self.set_terminal(disp);
            }
            if st.phase == AttemptPhase::Launching {
                // A launch is outstanding: the child may already
                // exist (suspended, or resumed but not yet
                // installed). Never certify a tree-zero proof
                // while launch is in flight — wait for the install
                // (or a verified launch failure), bounded by the
                // dispatch deadline.
                let remaining = self.remaining_dispatch_budget();
                if remaining.is_zero() {
                    drop(st);
                    return self.set_terminal(self.uncertain(
                        "launch did not complete within the dispatch deadline",
                    ));
                }
                let (next, timeout) = self
                    .changed
                    .wait_timeout(st, remaining)
                    .unwrap_or_else(|e| e.into_inner());
                st = next;
                if timeout.timed_out() {
                    if let Some(d) = &st.disposition {
                        let d = d.clone();
                        let spawned = st.spawned;
                        let reconciled = st.terminal_reconciled;
                        drop(st);
                        if mismatch.is_none() {
                            if let Some(exp) = effective.as_ref() {
                                if !spawned && !reconciled {
                                    let replaced = self
                                        .replace_terminal_if_unreconciled(&reconciler, exp);
                                    let mut st =
                                        self.inner.lock().unwrap_or_else(|e| e.into_inner());
                                    st.finalizing = false;
                                    self.changed.notify_all();
                                    return replaced;
                                }
                            }
                        }
                        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                        st.finalizing = false;
                        self.changed.notify_all();
                        return d;
                    }
                    drop(st);
                    return self.set_terminal(self.uncertain(
                        "launch did not complete within the dispatch deadline",
                    ));
                }
                continue;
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

        let disp = self.finish(outcome, &reconciler, effective.as_ref(), mismatch, process);
        if effective.is_some() {
            self.set_terminal_reconciled(disp)
        } else {
            self.set_terminal(disp)
        }
    }

    /// Take the (already transferred) process and do the blocking
    /// terminal work without holding the state lock. The process
    /// is marked finalized only when the returned disposition is
    /// not `Uncertain` — in the uncertain case the `Drop` backstop
    /// is deliberately left armed so it still tries to kill the
    /// tree when this handle drops.
    ///
    /// `mismatch` carries the refusal from
    /// [`OwnedAttempt::resolve_expected`]: when it is `Some`, no
    /// reconciliation ran against the caller's identity (the
    /// `expected` passed here is already `None` in that case) —
    /// the tree work above still ran, so the child is properly
    /// handled, but the disposition is `Uncertain` carrying the
    /// mismatch reason, never a success for the wrong identity.
    fn finish(
        &self,
        outcome: FinalizeOutcome,
        reconciler: &Arc<dyn PublicationReconciler>,
        expected: Option<&ExpectedOutput>,
        mismatch: Option<String>,
        mut process: Option<OwnedProcess>,
    ) -> AttemptDisposition {
        let mut disp = self.finish_with_process(outcome, reconciler, expected, process.as_mut());
        if let Some(reason) = &mismatch {
            disp = self.uncertain(reason);
        } else {
            // A synthesis attempt finalized without its expected
            // output holds Uncertain: the terminal work above
            // (terminate, reap, reader join) still ran, so the
            // tree is properly handled — but no disposition that
            // was never reconciled is returned.
            //
            // FR10: `Cancelled` is exempt. A cancel claims only
            // that the tree was killed on request — proved by the
            // `TreeZeroProof` from `terminate_and_reap` — never
            // that the expected output was published, so there is
            // nothing unreconciled to hold. The FR9 battery's
            // diagnosis ("the two fr5 call sites were never
            // updated to `launch_expected`") misattributes the
            // mechanism: those children never exit and print no
            // frame at all, so binding an identity to the spawn
            // cannot change the outcome — the failure is this
            // override converting the proved cancel into
            // `Uncertain`. A synthesis cancel finalizes exactly
            // like the non-synthesis w02/w03 cancels, and exactly
            // like a cancel whose reconciler denies publication
            // (`late_publish_or`: Denied + Cancelled → Cancelled).
            // `Succeeded`/`Failed` still hold `Uncertain` when
            // finalized without the expected output: a success or
            // failure claim about a synthesis attempt without its
            // publication proof is unproved.
            let expects_publication = self
                .inner
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .expects_publication;
            if expects_publication
                && expected.is_none()
                && !matches!(disp, AttemptDisposition::Cancelled { .. })
            {
                disp = self.uncertain(
                    "synthesis attempt finalized without an expected output identity; holding for reconciliation",
                );
            }
        }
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
        reconciler: &Arc<dyn PublicationReconciler>,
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
                    Some(proc) => match proc
                        .terminate_and_reap(self.teardown_budget(self.deadlines.terminate))
                    {
                        Ok(proof) => {
                            // Readers join on this path too: a
                            // cancel/timeout must not report a clean
                            // terminal result with a reader still
                            // blocked on the pipe.
                            match proc
                                .join_readers(self.teardown_budget(self.deadlines.reader_join))
                            {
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
                // the tree and prove it dead. Each stage budget is
                // recomputed immediately before its stage from
                // the remaining shared teardown window (FR13 —
                // the FR12 verdict's P1: FR11 precomputed all
                // three budgets up front, so a stage that ran
                // after a prior stage consumed the window could
                // still spend past it). A direct child that exits
                // at or near the dispatch deadline would
                // otherwise leave the drain, the reap, and the
                // reader join with a 0ns budget — the same root
                // defect W05 demonstrated. The dispatch deadline
                // still decided whether the run timed out; this
                // allowance exists only to establish tree/reader
                // terminal proof.
                let tree_proof = match proc
                    .wait_tree_empty(self.teardown_budget(self.deadlines.drain))
                {
                    Ok(proof) => proof,
                    Err(_) => match proc
                        .terminate_and_reap(self.teardown_budget(self.deadlines.terminate))
                    {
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
                let (stdout, stderr) =
                    match proc.join_readers(self.teardown_budget(self.deadlines.reader_join)) {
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
                            Some(exp) => {
                                // The frame is the success claim:
                                // its identity must match the
                                // expected output before any
                                // reconciliation. A frame claiming a
                                // different output is a failure, never
                                // a success the registry can confirm
                                // into.
                                if let Err(mismatch) =
                                    Self::frame_identity_matches(&parsed, exp)
                                {
                                    return AttemptDisposition::Failed {
                                        reason: format!(
                                            "RESULT frame identity does not match the expected output: {mismatch}"
                                        ),
                                    };
                                }
                                match self.reconcile_bounded_teardown(reconciler, exp) {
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

    /// Compare a RESULT frame's identity claims against the
    /// expected output. Every field the expected output claims
    /// non-empty must be claimed, non-empty, and equal by the
    /// frame: a frame that omits a required field is not a match
    /// (an absent claim is not an unconstrained one). Only fields
    /// the expected output leaves empty are unconstrained. The
    /// output path is compared case-insensitively on Windows with
    /// a `\\?\` prefix stripped. Returns an error naming the first
    /// mismatched field, or `Ok(())` when the frame matches. This
    /// is the in-module identity binding: the reconcile trait
    /// itself carries only (attempt, expected), so the frame is
    /// checked here, before any reconciliation can confirm it.
    fn frame_identity_matches(
        parsed: &serde_json::Value,
        expected: &ExpectedOutput,
    ) -> Result<(), String> {
        let frame_path = parsed
            .get("output_path")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let frame_sha = parsed
            .get("sha256")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let frame_presenter = parsed
            .get("presenter_id")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let frame_kind = parsed
            .get("kind")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !expected.output_path.as_os_str().is_empty() {
            if frame_path.is_empty() {
                return Err(
                    "output_path missing: frame does not claim the expected output_path"
                        .to_string(),
                );
            }
            let mut a = frame_path.to_string();
            let mut b = expected.output_path.to_string_lossy().to_string();
            #[cfg(windows)]
            {
                if let Some(stripped) = a.strip_prefix(r"\\?\") {
                    a = stripped.to_string();
                }
                if let Some(stripped) = b.strip_prefix(r"\\?\") {
                    b = stripped.to_string();
                }
                if !a.eq_ignore_ascii_case(&b) {
                    return Err(format!(
                        "output_path mismatch: frame claims {frame_path:?}, expected {:?}",
                        expected.output_path.display()
                    ));
                }
            }
            #[cfg(not(windows))]
            {
                if a != b {
                    return Err(format!(
                        "output_path mismatch: frame claims {frame_path:?}, expected {:?}",
                        expected.output_path.display()
                    ));
                }
            }
        }
        if !expected.sha256.is_empty() {
            if frame_sha.is_empty() {
                return Err(
                    "sha256 missing: frame does not claim the expected sha256".to_string(),
                );
            }
            if frame_sha != expected.sha256 {
                return Err(format!(
                    "sha256 mismatch: frame claims {frame_sha:?}, expected {:?}",
                    expected.sha256
                ));
            }
        }
        if !expected.presenter_id.is_empty() {
            if frame_presenter.is_empty() {
                return Err(
                    "presenter_id missing: frame does not claim the expected presenter_id"
                        .to_string(),
                );
            }
            if frame_presenter != expected.presenter_id {
                return Err(format!(
                    "presenter_id mismatch: frame claims {frame_presenter:?}, expected {:?}",
                    expected.presenter_id
                ));
            }
        }
        if !expected.kind.is_empty() {
            if frame_kind.is_empty() {
                return Err(
                    "kind missing: frame does not claim the expected kind".to_string(),
                );
            }
            if frame_kind != expected.kind {
                return Err(format!(
                    "kind mismatch: frame claims {frame_kind:?}, expected {:?}",
                    expected.kind
                ));
            }
        }
        Ok(())
    }

    /// Time one reconcile call, bounded by the smaller of
    /// [`RECONCILE_BUDGET`] and the remaining dispatch budget. The
    /// reconciler runs on a worker thread (it is held in an `Arc`,
    /// and the call takes clones of the identity and the expected
    /// output): a reconciler that blocks past the budget is cut off
    /// and the outcome is `Uncertain`, never a wait for the
    /// reconciler's own schedule. The detached worker is sound: it
    /// owns only the `Arc` and the clones, and the reconciler
    /// contract is read-only, so no detached thread mutates attempt
    /// state after this function returns. A `Confirmed` that arrives
    /// after the budget is likewise downgraded to `Uncertain` — the
    /// confirmation is too late to trust for this dispatch.
    ///
    /// This is the dispatch-budget form, for reconciles that run
    /// without terminal proof (pre-spawn finalize, terminal
    /// replacement): those paths earned no teardown allowance, so
    /// the dispatch deadline still bounds them. The terminal-proof
    /// paths use [`Self::reconcile_bounded_teardown`] instead.
    fn reconcile_bounded(
        &self,
        reconciler: &Arc<dyn PublicationReconciler>,
        expected: &ExpectedOutput,
    ) -> ReconcileOutcome {
        self.reconcile_bounded_with_budget(
            reconciler,
            expected,
            RECONCILE_BUDGET.min(self.remaining_dispatch_budget()),
        )
    }

    /// Time one reconcile call inside the bounded post-run
    /// teardown window (FR12, FR14): the budget is the shared
    /// [`Self::teardown_budget`] of [`RECONCILE_BUDGET`] —
    /// capped by the dispatch budget that remains, floored by
    /// the teardown window, zero once the window is exhausted.
    /// The reconcile is terminal-proof work — it establishes
    /// whether the expected output published — so it draws
    /// from the same shared window as the drain, the reap,
    /// and the reader join. FR11 floored those three but left
    /// this call on the dispatch budget: at zero dispatch
    /// budget it got 0ns and answered "reconciler did not
    /// answer within 0ns" before the reconciler could run, so
    /// both FR11 DirectExit tests went `Uncertain` on real
    /// Windows despite the tree/reader proof succeeding. The
    /// FR12 fix went too far the other way — it took the
    /// budget from the teardown window alone
    /// (`RECONCILE_BUDGET.min(remaining_teardown)`), so a
    /// finalize that starts late in the dispatch let the
    /// reconciler run the full 10 s even when only ~5 s of
    /// dispatch budget remained, and the delayed finalize took
    /// ~37 s against its 33 s ceiling (FR13-battery
    /// regression, FR14). The dispatch cap is restored here
    /// without losing the floor: a late finalize is cut off by
    /// the dispatch budget that remains, a zero-dispatch
    /// DirectExit still gets its floor from the window, and a
    /// stage that starts after the window expired gets ZERO.
    /// The absolute trust bound is unchanged: a `Confirmed`
    /// that arrives after [`RECONCILE_BUDGET`] is still
    /// downgraded to `Uncertain`.
    fn reconcile_bounded_teardown(
        &self,
        reconciler: &Arc<dyn PublicationReconciler>,
        expected: &ExpectedOutput,
    ) -> ReconcileOutcome {
        self.reconcile_bounded_with_budget(
            reconciler,
            expected,
            self.teardown_budget(RECONCILE_BUDGET),
        )
    }

    /// The shared reconcile worker: one timed call on a named
    /// thread, cut off at `budget` (see [`Self::reconcile_bounded`]).
    fn reconcile_bounded_with_budget(
        &self,
        reconciler: &Arc<dyn PublicationReconciler>,
        expected: &ExpectedOutput,
        budget: Duration,
    ) -> ReconcileOutcome {
        let start = Instant::now();
        let (tx, rx) = std::sync::mpsc::channel();
        {
            let reconciler = Arc::clone(reconciler);
            let identity = self.identity.clone();
            let expected = expected.clone();
            // A named thread (not a scoped thread): the caller must
            // be able to return on the budget even when the
            // reconciler never returns. The worker owns only the
            // Arc and the clones; see the doc above.
            let _ = std::thread::Builder::new()
                .name("owned-reconcile".to_string())
                .spawn(move || {
                    let outcome = reconciler.reconcile(&identity, &expected);
                    let _ = tx.send(outcome);
                });
        }
        match rx.recv_timeout(budget) {
            Ok(outcome) => {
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
            Err(_) => ReconcileOutcome::Uncertain {
                reason: format!(
                    "reconciler did not answer within {:?}; publication unresolved",
                    budget
                ),
            },
        }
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
        reconciler: &Arc<dyn PublicationReconciler>,
        expected: Option<&ExpectedOutput>,
        code: i32,
        frame: Option<String>,
        normal: AttemptDisposition,
    ) -> AttemptDisposition {
        let Some(exp) = expected else {
            return normal;
        };
        match self.reconcile_bounded_teardown(reconciler, exp) {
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
        reconciler: &Arc<dyn PublicationReconciler>,
        expected: Option<&ExpectedOutput>,
        reason: &str,
        proof: TreeZeroProof,
        exit_code: Option<i32>,
    ) -> AttemptDisposition {
        match expected {
            Some(exp) => match self.reconcile_bounded_teardown(reconciler, exp) {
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

    /// The exact control instance (FR4 P1.1): the unique id
    /// assigned at reservation, so a launch permit can be bound
    /// to this control and no other.
    fn instance_id(&self) -> u64 {
        self.instance_id
    }

    /// Bind the expected output into this control at permit
    /// issuance (FR4 P1.1): the expected output, request token
    /// and canonical durable store must be bound before the
    /// reservation becomes visible, so a later caller cannot
    /// substitute a different identity. Idempotent while the
    /// attempt is still Reserved and already bound to the equal
    /// expected; an error otherwise (a different expected is
    /// already bound, or the attempt already spawned).
    fn bind_expected(&self, expected: &ExpectedOutput) -> Result<(), String> {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if st.phase != AttemptPhase::Reserved {
            return Err(format!(
                "cannot bind an expected output to an attempt in phase {:?}; bind it before spawning",
                st.phase
            ));
        }
        if let Some(bound) = &st.expected_output {
            if bound == expected {
                return Ok(());
            }
            return Err(format!(
                "attempt {} is already bound to a different expected output; the bound identity is the authority",
                self.identity.attempt_id
            ));
        }
        st.expected_output = Some(expected.clone());
        st.expects_publication = true;
        Ok(())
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

    /// Settled means the disposition is final AND no terminal
    /// installer is still in flight AND no launch or finalizer
    /// worker is still active: a disposition that is merely
    /// installed while `terminal_installing` is still true (or
    /// while a `finalize` still owns the transition, or while
    /// the phase is still Launching/Running) can still be
    /// superseded by the worker in flight, so a release or a
    /// retry must wait. The default (a zero-budget wait) would
    /// report settled the moment any disposition appears, even
    /// while the installer that published it is still running.
    /// FR4 P1.2: a terminal-installer flag alone is not proof
    /// the workers settled — the phase must be terminal too.
    fn is_settled(&self) -> bool {
        let st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        st.disposition.is_some()
            && !st.terminal_installing
            && !st.finalizing
            && st.phase.is_terminal()
    }

    fn shutdown(&self, budget: Duration) -> AttemptDisposition {
        self.request_cancel();
        // A reserved-never-spawned attempt cancels immediately:
        // no child exists, so there is nothing to wait for. The
        // check and the claim happen under one lock (phase +
        // completion_decided together) so no spawn can interleave
        // between them.
        let is_reserved = {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if st.phase == AttemptPhase::Reserved {
                st.phase = AttemptPhase::Terminating;
                st.completion_decided = true;
                true
            } else {
                false
            }
        };
        if is_reserved {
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
            // A shutdown that times out installs durable blocking
            // uncertainty, never a bare value: the attempt stays
            // blocked for retry and the record survives a restart.
            None => {
                let reason = format!("attempt did not reach a terminal state within {budget:?}");
                let disp = self.set_terminal(self.uncertain(&reason));
                // FR10/W09: mark this Uncertain as supersedeable
                // — but only when THIS shutdown's Uncertain is
                // the installed disposition (a concurrent
                // installer may have won the race, in which case
                // its disposition stands and no marker is set).
                // A later `finalize` that proves the
                // (cancel-requested) kill may replace it with the
                // real `Cancelled`; see `finalize`.
                if matches!(&disp, AttemptDisposition::Uncertain { reason: r, .. } if r == &reason)
                {
                    let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    if st.disposition.as_ref() == Some(&disp) {
                        st.shutdown_timeout_uncertain = true;
                    }
                }
                disp
            }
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

    /// A fresh registry with startup restore already run against a
    /// unique nonexistent temp dir (the fresh-store case): no
    /// warnings, `restore_done` set, so `reserve` may proceed.
    /// Every test that reserves must use this — a registry that
    /// never ran restore refuses every reservation (FR3 P1.2:
    /// startup restore is mandatory before reservation).
    fn restored_registry(tag: &str) -> AttemptRegistry {
        let registry = AttemptRegistry::new();
        let dir = std::env::temp_dir().join(format!("owned_process_fr3_{tag}"));
        let _ = std::fs::remove_dir_all(&dir);
        let (restored, warnings) = registry.restore_blocked(&dir);
        assert!(
            warnings.is_empty(),
            "fresh store must restore cleanly: {warnings:?}"
        );
        assert_eq!(restored, 0, "fresh store must restore nothing");
        registry
    }

    /// A fresh registry with startup restore already run against
    /// the given directory (FR4 P1.2: the directory IS the
    /// registry's canonical store — the same directory the
    /// attempt's records go to, so permit, reconcile and release
    /// all read the one store). No warnings, `restore_done` set,
    /// so `reserve` may proceed.
    fn restored_registry_for_store(dir: &Path) -> AttemptRegistry {
        let registry = AttemptRegistry::new();
        let (restored, warnings) = registry.restore_blocked(dir);
        assert!(
            warnings.is_empty(),
            "fresh store must restore cleanly: {warnings:?}"
        );
        assert_eq!(restored, 0, "fresh store must restore nothing");
        registry
    }

    /// Reserve an attempt in a fresh restored registry,
    /// configure its durable record dir, and issue its launch
    /// permit: the synthesis spawn flow, for tests that need the
    /// attempt handle first (the same steps
    /// [`OwnedAttempt::launch_with`] performs). Returns
    /// `(registry, permit)`; the record dir is a fresh temp dir
    /// named by `tag`. The registry must be kept alive while the
    /// attempt runs (it governs the key). FR4 P1.1: the permit
    /// is issued with `expected`, binding it into the attempt;
    /// FR4 P1.2: the registry is bound to the record dir, the
    /// one canonical store.
    fn synthesis_spawn_setup(
        attempt: &Arc<OwnedAttempt>,
        tag: &str,
        expected: &ExpectedOutput,
    ) -> (AttemptRegistry, LaunchPermit) {
        let dir = std::env::temp_dir().join(format!("owned_process_fr3_records_{tag}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let registry = restored_registry_for_store(&dir);
        attempt.set_record_dir(dir);
        registry
            .reserve(Arc::clone(attempt) as Arc<dyn AttemptControl>)
            .expect("reserve synthesis attempt");
        let permit = registry
            .issue_launch_permit(attempt.identity(), expected)
            .expect("issue launch permit");
        (registry, permit)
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
        let registry = restored_registry("round_trip");
        let control = FakeControl::new(test_identity(), AttemptPhase::Reserved);
        registry
            .reserve(Arc::clone(&control) as Arc<dyn AttemptControl>)
            .expect("first reserve");
        // A reserved control becomes live only after it spawns.
        *control.phase.lock().unwrap() = AttemptPhase::Running;
        assert_eq!(registry.len(), 1);
        // Second reserve of the same key is rejected, never replacing.
        let dup = FakeControl::new(test_identity(), AttemptPhase::Reserved);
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
        let registry = restored_registry("uncertain_blocks");
        let control = FakeControl::new(test_identity(), AttemptPhase::Reserved);
        registry.reserve(control.clone()).expect("reserve uncertain");
        *control.phase.lock().unwrap() = AttemptPhase::UncertainCleanup;
        assert!(registry.is_blocked("proj-test", "step-test"));
        let dup = FakeControl::new(test_identity(), AttemptPhase::Reserved);
        assert!(matches!(
            registry.reserve(dup),
            Err(ReserveError::BlockedUncertain { .. })
        ));
    }

    #[test]
    fn registry_shutdown_all_reports_dispositions() {
        let registry = restored_registry("shutdown_all");
        let c1 = FakeControl::new(
            AttemptIdentity::new("p", "s1", "a1", "t1"),
            AttemptPhase::Reserved,
        );
        let c2 = FakeControl::new(
            AttemptIdentity::new("p", "s2", "a2", "t2"),
            AttemptPhase::Reserved,
        );
        registry.reserve(c1.clone()).unwrap();
        registry.reserve(c2.clone()).unwrap();
        *c1.phase.lock().unwrap() = AttemptPhase::Running;
        *c2.phase.lock().unwrap() = AttemptPhase::Running;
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
        attempt.spawn(LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![])).expect("spawn proceeds");
        // On this platform the launch is refused (no Windows job);
        // the attempt is terminal Failed, and a second spawn is a
        // typed refusal (FR5 P1.1) that changes nothing.
        assert_eq!(attempt.phase(), AttemptPhase::Reconciled);
        assert!(matches!(
            attempt.disposition(),
            Some(AttemptDisposition::Failed { .. })
        ));
        let second = attempt.spawn(LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]));
        assert!(
            matches!(
                second,
                Err(SpawnRefusal::NotSpawnable {
                    phase: AttemptPhase::Reconciled
                })
            ),
            "a second spawn of a terminal attempt must refuse without mutating it, got {second:?}"
        );
        assert!(matches!(
            attempt.disposition(),
            Some(AttemptDisposition::Failed { .. })
        ));
    }

    #[test]
    fn prelaunch_cancel_never_spawns() {
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        assert_eq!(attempt.request_cancel(), CancelRequest::Accepted);
        attempt.spawn(LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![])).expect("spawn proceeds");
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
        let registry = restored_registry("closing_gate");
        let control = FakeControl::new(test_identity(), AttemptPhase::Reserved);
        registry.reserve(control.clone()).expect("first reserve");
        *control.phase.lock().unwrap() = AttemptPhase::Running;
        // Shutdown closes the gate even with a live attempt.
        let _ = registry.request_shutdown_all(Duration::from_secs(5));
        let dup = FakeControl::new(
            AttemptIdentity::new("p", "s9", "a9", "t9"),
            AttemptPhase::Reserved,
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
        phase: Mutex<AttemptPhase>,
        log: Arc<Mutex<Vec<String>>>,
    }

    impl AttemptControl for OrderFake {
        fn identity(&self) -> &AttemptIdentity {
            &self.identity
        }

        fn phase(&self) -> AttemptPhase {
            *self.phase.lock().unwrap()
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
        let registry = restored_registry("shutdown_order");
        let log = Arc::new(Mutex::new(Vec::<String>::new()));
        for (step, att) in [("s1", "a1"), ("s2", "a2"), ("s3", "a3")] {
            let fake = Arc::new(OrderFake {
                identity: AttemptIdentity::new("p", step, att, "t"),
                phase: Mutex::new(AttemptPhase::Reserved),
                log: Arc::clone(&log),
            });
            registry.reserve(fake.clone()).unwrap();
            *fake.phase.lock().unwrap() = AttemptPhase::Running;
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
        attempt.spawn(LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![])).expect("spawn proceeds");
        let path = attempt
            .last_record_path()
            .expect("record must be written by set_terminal");
        assert!(path.exists(), "record file must exist: {path:?}");
        let (records, warnings) = load_attempt_records(&dir);
        assert!(warnings.is_empty(), "no warnings expected: {warnings:?}");
        assert_eq!(
            records.len(),
            2,
            "prelaunch 'reserved' plus terminal 'failed': {records:?}"
        );
        assert_eq!(records[0].disposition, "reserved");
        assert_eq!(records[0].phase, "Reserved");
        assert_eq!(records[1].disposition, "failed");
        assert_eq!(records[1].attempt_id, "att-test-001");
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
        // FR5 P1.3: the second record is a later write, so it
        // carries a higher generation — two terminal records for
        // the same identity at the same generation with different
        // content are a conflicting tie, not a round-trip.
        let rec2 = AttemptRecord::from_disposition(
            &test_identity(),
            AttemptPhase::UncertainCleanup,
            &unc,
        )
        .with_generation(1);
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

    // ---- FR2 phase 1 (verdict drop 91743bfc, PR #874 NEEDS CHANGES at
    // 0e24e25). Behavior changes testable through the existing public
    // API (these compile against the unfixed head, so they are the
    // red-before evidence on Linux). Phase 2 (new APIs: spawn_with /
    // launch_with, release_blocked / restore_blocked, record-store
    // poison) is added with the implementation.
    // ---------------------------------------------------------------------------

    // FR2 P1.2 — an uncertain attempt must stay blocked: terminal
    // cleanup removes only Reconciled entries, never UncertainCleanup.
    #[test]
    fn fr2_remove_if_terminal_never_removes_uncertain() {
        let registry = restored_registry("remove_uncertain");
        let control = FakeControl::new(test_identity(), AttemptPhase::Reserved);
        registry.reserve(control.clone()).expect("reserve");
        *control.phase.lock().unwrap() = AttemptPhase::UncertainCleanup;
        assert!(
            !registry.remove_if_terminal("proj-test", "step-test", "att-test-001"),
            "uncertain cleanup must not be removable by normal terminal cleanup"
        );
        assert!(
            registry.is_blocked("proj-test", "step-test"),
            "uncertain attempt must still block its key"
        );
        // A reconciled attempt is the only one terminal cleanup
        // removes.
        let registry = restored_registry("remove_reconciled");
        let control = FakeControl::new(test_identity(), AttemptPhase::Reserved);
        registry
            .reserve(control.clone())
            .expect("reserve reconciled");
        *control.phase.lock().unwrap() = AttemptPhase::Reconciled;
        assert!(registry.remove_if_terminal("proj-test", "step-test", "att-test-001"));
    }

    // FR2 P1.1 — reserve is the permit to spawn: an already-spawned
    // (non-Reserved) control cannot be registered.
    #[test]
    fn fr2_reserve_rejects_already_spawned_control() {
        let registry = restored_registry("reject_spawned");
        let control = FakeControl::new(test_identity(), AttemptPhase::Running);
        assert!(
            registry.reserve(control).is_err(),
            "reserve must reject a control that already spawned"
        );
        assert!(registry.is_empty(), "rejected reserve must not register");
    }

    // FR2 P1.1/P1.2 — identity components are validated before
    // launch: a path separator or a dot-dot component is not a valid
    // identity, and a dotted name that is not exactly "." or ".." is.
    #[test]
    fn fr2_reserve_rejects_aliased_identity() {
        let slash = OwnedAttempt::reserve(
            AttemptIdentity::new("a/b", "step-test", "att-test-001", "tok-test-001"),
            Deadlines::for_tests(),
        );
        assert_eq!(
            slash.phase(),
            AttemptPhase::Reconciled,
            "a project id containing '/' must be rejected at reserve"
        );
        assert!(
            matches!(slash.disposition(), Some(AttemptDisposition::Failed { .. })),
            "aliased identity must terminalize as Failed: {:?}",
            slash.disposition()
        );
        let dotdot = OwnedAttempt::reserve(
            AttemptIdentity::new("proj-test", "step-test", "..", "tok-test-001"),
            Deadlines::for_tests(),
        );
        assert_eq!(
            dotdot.phase(),
            AttemptPhase::Reconciled,
            "an attempt id of '..' must be rejected at reserve"
        );
        let dotted = OwnedAttempt::reserve(
            AttemptIdentity::new("proj-test", "step-test", "a..b", "tok-test-001"),
            Deadlines::for_tests(),
        );
        assert_eq!(
            dotted.phase(),
            AttemptPhase::Reserved,
            "a dotted name that is not exactly '.' or '..' is a valid identity"
        );
    }

    // FR2 P1.2 — an unreadable record directory is a warning, never
    // a silent empty inventory; a missing directory is still the
    // fresh-store case (no warning).
    #[test]
    fn fr2_load_records_warns_on_unreadable_dir() {
        let file = std::env::temp_dir().join("owned_process_fr2_unreadable_dir");
        std::fs::write(&file, b"not a directory").unwrap();
        let (records, warnings) = load_attempt_records(&file);
        assert!(records.is_empty());
        assert!(
            !warnings.is_empty(),
            "an unreadable record dir must warn, not silently return empty"
        );
        let _ = std::fs::remove_file(&file);
        let missing = std::env::temp_dir().join("owned_process_fr2_missing_dir_xyz");
        let _ = std::fs::remove_dir_all(&missing);
        let (records, warnings) = load_attempt_records(&missing);
        assert!(records.is_empty() && warnings.is_empty());
    }

    // FR2 P1.2 — a record whose attempt id does not match its file
    // name is not loaded: the filename is the identity.
    #[test]
    fn fr2_load_records_rejects_mismatched_id() {
        let dir = std::env::temp_dir().join("owned_process_fr2_mismatch_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let good = AttemptRecord::from_disposition(
            &test_identity(),
            AttemptPhase::Reconciled,
            &AttemptDisposition::Succeeded {
                exit_code: 0,
                result_frame: "{}".to_string(),
                publication_proof: "registry:row-1".to_string(),
                late_commit: false,
            },
        );
        append_attempt_record(&dir, &good).unwrap();
        let mismatched = AttemptRecord::from_disposition(
            &AttemptIdentity::new("proj-test", "step-test", "att-other", "tok-other"),
            AttemptPhase::UncertainCleanup,
            &AttemptDisposition::Uncertain {
                reason: "mismatch".to_string(),
                proof_reference: "attempt:att-other".to_string(),
            },
        );
        // Written under the wrong file name on purpose.
        let path = dir.join("att-c.jsonl");
        let line = serde_json::to_string(&mismatched).unwrap();
        std::fs::write(&path, format!("{line}\n")).unwrap();
        let (records, warnings) = load_attempt_records(&dir);
        assert_eq!(
            records.len(),
            1,
            "only the record matching its filename loads: {records:?}"
        );
        assert_eq!(records[0].attempt_id, "att-test-001");
        assert_eq!(
            warnings.len(),
            1,
            "the mismatched record must warn: {warnings:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR2 P1.2 — a symlink inside the record directory is not
    // followed: the store is a flat directory of real files.
    #[cfg(unix)]
    #[test]
    fn fr2_load_records_skips_symlink() {
        let dir = std::env::temp_dir().join("owned_process_fr2_symlink_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let good = AttemptRecord::from_disposition(
            &test_identity(),
            AttemptPhase::Reconciled,
            &AttemptDisposition::Succeeded {
                exit_code: 0,
                result_frame: "{}".to_string(),
                publication_proof: "registry:row-1".to_string(),
                late_commit: false,
            },
        );
        append_attempt_record(&dir, &good).unwrap();
        std::os::unix::fs::symlink(dir.join("att-test-001.jsonl"), dir.join("att-b.jsonl"))
            .unwrap();
        let (records, warnings) = load_attempt_records(&dir);
        assert_eq!(
            records.len(),
            1,
            "a symlinked record must not load twice: {records:?}"
        );
        assert_eq!(warnings.len(), 1, "the symlink must warn: {warnings:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR2 P1.2 — a record filename is a single path component: an
    // attempt id containing a separator must not escape the store.
    #[test]
    fn fr2_append_record_validates_identity() {
        let dir = std::env::temp_dir().join("owned_process_fr2_append_validate_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("a")).unwrap();
        let rec = AttemptRecord::from_disposition(
            &AttemptIdentity::new("p", "s", "a/b", "t"),
            AttemptPhase::Reconciled,
            &AttemptDisposition::Failed {
                reason: "test".to_string(),
            },
        );
        assert!(
            append_attempt_record(&dir, &rec).is_err(),
            "an attempt id containing '/' must be rejected, not written under a subpath"
        );
        assert!(
            !dir.join("a").join("b.jsonl").exists(),
            "no record may be written outside its own file"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR2 P1.2 — the prelaunch record is written durably before
    // launch, so a crash before terminal still leaves attempt
    // evidence: reserved first, then the terminal record.
    #[test]
    fn fr2_prelaunch_record_written_before_launch() {
        let dir = std::env::temp_dir().join("owned_process_fr2_records_test");
        let _ = std::fs::remove_dir_all(&dir);
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        attempt.set_record_dir(dir.clone());
        attempt.set_cache_root(std::env::temp_dir().join("owned_process_fr2_cache_test"));
        attempt.spawn(LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![])).expect("spawn proceeds");
        let (records, warnings) = load_attempt_records(&dir);
        assert!(warnings.is_empty(), "no warnings expected: {warnings:?}");
        assert_eq!(
            records.len(),
            2,
            "prelaunch 'reserved' plus terminal 'failed': {records:?}"
        );
        assert_eq!(records[0].disposition, "reserved");
        assert_eq!(records[0].phase, "Reserved");
        assert_eq!(records[1].disposition, "failed");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR2 P1.2 — a record write that cannot be made durable refuses
    // the launch: fail-closed, no child, Uncertain — never a Failed
    // that looks like a launch verdict.
    #[test]
    fn fr2_failed_record_write_refuses_launch() {
        let file = std::env::temp_dir().join("owned_process_fr2_record_file");
        std::fs::write(&file, b"not a directory").unwrap();
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        attempt.set_record_dir(file.clone());
        attempt.set_cache_root(std::env::temp_dir().join("owned_process_fr2_cache_test2"));
        attempt.spawn(LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![])).expect("spawn proceeds");
        assert!(
            matches!(
                attempt.disposition(),
                Some(AttemptDisposition::Uncertain { .. })
            ),
            "an unwritable record store must refuse the launch as Uncertain: {:?}",
            attempt.disposition()
        );
        assert_eq!(attempt.phase(), AttemptPhase::UncertainCleanup);
        let _ = std::fs::remove_file(&file);
    }

    // FR2 P1.2 — a terminal record that cannot be written durably is
    // Uncertain, not the clean disposition it could not prove.
    #[test]
    fn fr2_shutdown_with_unwritable_record_dir_is_uncertain() {
        let file = std::env::temp_dir().join("owned_process_fr2_shutdown_record_file");
        std::fs::write(&file, b"not a directory").unwrap();
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        attempt.set_record_dir(file.clone());
        let disp = attempt.shutdown(Duration::from_secs(5));
        assert!(
            matches!(disp, AttemptDisposition::Uncertain { .. }),
            "shutdown with an unwritable record store must be Uncertain, got {disp:?}"
        );
        assert_eq!(attempt.phase(), AttemptPhase::UncertainCleanup);
        assert!(
            attempt.last_record_error().is_some(),
            "the record failure must be recorded"
        );
        let _ = std::fs::remove_file(&file);
    }

    // FR10 (d) — a cleanup failure is recorded in `last_cleanup`,
    // not just reported on stderr: the cache root is a file, so
    // the step dir never resolves ("cannot resolve step dir") and
    // the cleanup errors before any outcome exists. White-box:
    // the attempt is staged as spawned with a cache root so the
    // terminal install runs the cleanup.
    #[test]
    fn fr10_failed_cleanup_is_recorded_in_last_cleanup() {
        let file = std::env::temp_dir().join("owned_process_fr10_failed_cleanup_file");
        std::fs::write(&file, b"not a directory").unwrap();
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        attempt.set_cache_root(file.clone());
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.spawned = true;
            st.phase = AttemptPhase::Running;
        }
        let disp = attempt.set_terminal(AttemptDisposition::Succeeded {
            exit_code: 0,
            result_frame: String::new(),
            publication_proof: "test:clean".to_string(),
            late_commit: false,
        });
        assert!(
            matches!(disp, AttemptDisposition::Uncertain { .. }),
            "a cleanup failure must be Uncertain, got {disp:?}"
        );
        assert_eq!(attempt.phase(), AttemptPhase::UncertainCleanup);
        let cleanup = attempt
            .last_cleanup()
            .expect("the failed cleanup must be recorded");
        assert!(
            !cleanup.failed.is_empty(),
            "the recorded cleanup must carry the failure: {cleanup:?}"
        );
        assert!(
            cleanup.failed[0].1.contains("cannot resolve step dir"),
            "the recorded failure must name the step-dir resolution: {cleanup:?}"
        );
        let _ = std::fs::remove_file(&file);
    }

    // FR10 (e/W09) — a shutdown-timeout Uncertain is superseded
    // by a later finalize that proves the cancel: the shutdown
    // only reported that the tree could not be proved dead within
    // 1ms. White-box: no child can spawn on Linux, so the attempt
    // is staged as Running; `shutdown` installs the timeout
    // Uncertain for real, then `finalize` proves the (vacuous)
    // kill and returns the real Cancelled.
    #[test]
    fn fr10_shutdown_timeout_uncertain_superseded_by_finalize_cancel() {
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.spawned = true;
            st.phase = AttemptPhase::Running;
        }
        let shutdown_disp = attempt.shutdown(Duration::from_millis(1));
        assert!(
            matches!(shutdown_disp, AttemptDisposition::Uncertain { .. }),
            "shutdown with a 1ms budget must report Uncertain, got {shutdown_disp:?}"
        );
        assert_eq!(attempt.phase(), AttemptPhase::UncertainCleanup);
        let disp = attempt.finalize(Arc::new(NoRegistryProof), None);
        assert!(
            matches!(disp, AttemptDisposition::Cancelled { .. }),
            "finalize after the shutdown race must still Cancel, got {disp:?}"
        );
        assert_eq!(attempt.phase(), AttemptPhase::Reconciled);
    }

    // FR10 (e/W09) — only a shutdown-timeout Uncertain is
    // supersedeable: an Uncertain installed any other way stands,
    // and a later finalize returns it as installed.
    #[test]
    fn fr10_non_shutdown_uncertain_is_not_superseded() {
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.spawned = true;
            st.phase = AttemptPhase::Running;
            st.cancel_requested = true;
        }
        let installed = attempt.set_terminal(attempt.uncertain("test: unproved cleanup"));
        assert!(
            matches!(installed, AttemptDisposition::Uncertain { .. }),
            "the staged Uncertain must install, got {installed:?}"
        );
        let disp = attempt.finalize(Arc::new(NoRegistryProof), None);
        assert!(
            matches!(disp, AttemptDisposition::Uncertain { .. }),
            "a non-shutdown Uncertain must stand, got {disp:?}"
        );
        assert_eq!(attempt.phase(), AttemptPhase::UncertainCleanup);
    }

    // ---- FR2 phase 2 (new APIs) -------------------------------------------
    //
    // A reconciler that positively verifies the claim is not
    // committed.
    struct Fr2DenyReconciler;
    impl PublicationReconciler for Fr2DenyReconciler {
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

    /// A reconciler that confirms publication immediately.
    struct Fr2ConfirmReconciler;
    impl PublicationReconciler for Fr2ConfirmReconciler {
        fn reconcile(
            &self,
            _attempt: &AttemptIdentity,
            _expected: &ExpectedOutput,
        ) -> ReconcileOutcome {
            ReconcileOutcome::Confirmed {
                publication_proof: "test:confirmed".to_string(),
            }
        }
    }

    /// A reconciler that never answers within the test's patience.
    struct Fr2BlockedReconciler;
    impl PublicationReconciler for Fr2BlockedReconciler {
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

    fn fr2_expected() -> ExpectedOutput {
        ExpectedOutput {
            output_path: PathBuf::from("/tmp/fr2-expected.bin"),
            sha256: String::new(),
            presenter_id: "tyler".to_string(),
            kind: "pptx_step".to_string(),
        }
    }

    // FR3 P1.2 — an uncertain attempt is released only by a
    // proof-bound durable reconciliation successor: an arbitrary
    // string is never accepted (there is no string parameter any
    // more). A successor must be verified against the durable
    // store — the latest record for the exact identity must be a
    // `reconciled` record with the exact reference — and it is
    // re-verified at release. A live attempt is never released
    // this way, and a missing key releases nothing.
    #[test]
    fn fr3_release_blocked_requires_proof_bound_successor() {
        let dir = std::env::temp_dir().join("owned_process_fr3_release_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        // A blocked attempt restored from an uncertain record.
        append_attempt_record(
            &dir,
            &AttemptRecord::from_disposition(
                &id,
                AttemptPhase::UncertainCleanup,
                &AttemptDisposition::Uncertain {
                    reason: "tree unproved".to_string(),
                    proof_reference: "attempt:att-test-001".to_string(),
                },
            ),
        )
        .unwrap();
        let registry = AttemptRegistry::new();
        let (restored, warnings) = registry.restore_blocked(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert_eq!(restored, 1);
        assert!(registry.is_blocked("proj-test", "step-test"));
        // No reconciled record yet: verification fails, for any
        // reference — including an empty one.
        assert!(registry.verify_reconciliation_successor(&id, "").is_err());
        assert!(registry
            .verify_reconciliation_successor(&id, "op: reconciled, proof row-9")
            .is_err());
        // The operator writes the reconciled successor record
        // (one generation above the current maximum, so it is
        // the durable latest).
        append_reconciled_record(&dir, &id, &ReconciliationEvidence::verified("op: reconciled, proof row-9"))
            .expect("append reconciled record");
        // A different reference does not verify.
        assert!(registry
            .verify_reconciliation_successor(&id, "op: a different reference")
            .is_err());
        let successor = registry
            .verify_reconciliation_successor(&id, "op: reconciled, proof row-9")
            .expect("verify successor");
        // A successor bound to another attempt does not release
        // this one.
        let other = AttemptIdentity::new("proj-test", "step-test", "att-other", "tok-other");
        append_reconciled_record(&dir, &other, &ReconciliationEvidence::verified("op: reconciled, proof row-9"))
            .expect("append other reconciled record");
        let other_successor = registry
            .verify_reconciliation_successor(&other, "op: reconciled, proof row-9")
            .expect("verify other successor");
        assert!(registry
            .release_blocked("proj-test", "step-test", "att-test-001", &other_successor)
            .is_err());
        assert!(registry.is_blocked("proj-test", "step-test"));
        // The bound successor releases exactly the key it names.
        assert_eq!(
            registry
                .release_blocked("proj-test", "step-test", "att-test-001", &successor)
                .expect("proof-bound release"),
            true
        );
        assert!(!registry.is_blocked("proj-test", "step-test"));
        // The key is free again.
        let again = FakeControl::new(test_identity(), AttemptPhase::Reserved);
        registry.reserve(again.clone()).expect("reserve after release");
        // Free the key again before reserving the live attempt:
        // a second reservation for the same key is refused while
        // the first still holds it.
        *again.phase.lock().unwrap() = AttemptPhase::Reconciled;
        assert!(registry.remove_if_terminal("proj-test", "step-test", "att-test-001"));
        // A live attempt is never released this way, even with a
        // valid successor for its identity (same store, so the
        // refusal is the live phase, not a store mismatch).
        let live = FakeControl::new(test_identity(), AttemptPhase::Reserved);
        registry.reserve(live.clone()).expect("reserve live");
        *live.phase.lock().unwrap() = AttemptPhase::Running;
        assert!(registry
            .release_blocked("proj-test", "step-test", "att-test-001", &successor)
            .is_err());
        assert!(registry.is_blocked("proj-test", "step-test") == false,
            "a live (Running) attempt does not block its key by phase; the release is refused because it is not blocked");
        // The live attempt leaves the registry so the missing-key
        // case below reads a fresh key.
        *live.phase.lock().unwrap() = AttemptPhase::Reconciled;
        assert!(registry.remove_if_terminal("proj-test", "step-test", "att-test-001"));
        // A missing key releases nothing (with a successor bound
        // to that missing key).
        let missing = AttemptIdentity::new("proj-test", "step-nope", "att-test-001", "tok-test-001");
        append_reconciled_record(&dir, &missing, &ReconciliationEvidence::verified("op: reconciled, proof row-9"))
            .expect("append missing reconciled record");
        let missing_successor = registry
            .verify_reconciliation_successor(&missing, "op: reconciled, proof row-9")
            .expect("verify missing successor");
        assert_eq!(
            registry
                .release_blocked("proj-test", "step-nope", "att-test-001", &missing_successor)
                .expect("missing key"),
            false
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR2 P1.2 — the restart loader blocks uncertain and reserved
    // (crash-before-terminal) keys, and an authorized release frees
    // exactly the key it names.
    #[test]
    fn fr2_restore_blocked_blocks_uncertain_and_reserved() {
        let dir = std::env::temp_dir().join("owned_process_fr2_restore_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id_a = AttemptIdentity::new("proj-a", "step-a", "att-a", "tok-a");
        let unc = AttemptRecord::from_disposition(
            &id_a,
            AttemptPhase::UncertainCleanup,
            &AttemptDisposition::Uncertain {
                reason: "tree unproved".to_string(),
                proof_reference: "attempt:att-a".to_string(),
            },
        );
        append_attempt_record(&dir, &unc).unwrap();
        let id_b = AttemptIdentity::new("proj-b", "step-b", "att-b", "tok-b");
        append_attempt_record(&dir, &AttemptRecord::prelaunch(&id_b)).unwrap();
        let registry = AttemptRegistry::new();
        let (restored, warnings) = registry.restore_blocked(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert_eq!(restored, 2, "both unresolved keys must block");
        assert!(registry.is_blocked("proj-a", "step-a"));
        assert!(registry.is_blocked("proj-b", "step-b"));
        assert!(registry.record_store_unavailable().is_none());
        let dup = FakeControl::new(id_a.clone(), AttemptPhase::Reserved);
        assert!(matches!(
            registry.reserve(dup),
            Err(ReserveError::BlockedUncertain { .. })
        ));
        // An unrelated key is free.
        let free = FakeControl::new(
            AttemptIdentity::new("proj-c", "step-c", "att-c", "tok-c"),
            AttemptPhase::Reserved,
        );
        registry.reserve(free).expect("unrelated key is free");
        // Authorized release frees exactly the key it names: the
        // operator writes the reconciled successor record,
        // verifies it, and releases with the bound proof.
        append_reconciled_record(&dir, &id_a, &ReconciliationEvidence::verified("op: reconciled, proof row-1"))
            .expect("append reconciled record");
        let successor = registry
            .verify_reconciliation_successor(&id_a, "op: reconciled, proof row-1")
            .expect("verify successor");
        assert_eq!(
            registry
                .release_blocked("proj-a", "step-a", "att-a", &successor)
                .expect("release a"),
            true
        );
        assert!(!registry.is_blocked("proj-a", "step-a"));
        assert!(registry.is_blocked("proj-b", "step-b"));
        let again = FakeControl::new(id_a, AttemptPhase::Reserved);
        registry.reserve(again).expect("reserve after release");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR2 P1.2 — a malformed record poisons the registry: no new
    // reservation may proceed until an operator reconciles the
    // store explicitly. The poison is cleared only by an explicit
    // authorized call, never by re-running the restore.
    #[test]
    fn fr2_restore_blocked_poison_on_malformed_line() {
        let dir = std::env::temp_dir().join("owned_process_fr2_poison_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("att-x.jsonl"), "{not json\n").unwrap();
        let registry = AttemptRegistry::new();
        let (restored, warnings) = registry.restore_blocked(&dir);
        assert_eq!(restored, 0);
        assert_eq!(warnings.len(), 1, "one malformed line warned: {warnings:?}");
        assert!(
            registry.record_store_unavailable().is_some(),
            "a malformed store must poison the registry"
        );
        let control = FakeControl::new(
            AttemptIdentity::new("proj-c", "step-c", "att-c", "tok-c"),
            AttemptPhase::Reserved,
        );
        assert!(matches!(
            registry.reserve(control),
            Err(ReserveError::RecordStoreUnavailable { .. })
        ));
        assert!(registry.clear_record_store_unavailable(&dir, "").is_err());
        // Re-running the restore does not clear the poison.
        let (_, _) = registry.restore_blocked(&dir);
        assert!(registry.record_store_unavailable().is_some());
        // A clear is refused while the corrupt line remains: the
        // store is re-read, and the reconciliation is not complete.
        assert!(registry
            .clear_record_store_unavailable(
                &dir,
                "op: removed the corrupt line; store re-verified"
            )
            .is_err());
        // Remove the corrupt line, then the clear succeeds.
        std::fs::remove_file(dir.join("att-x.jsonl")).unwrap();
        registry
            .clear_record_store_unavailable(&dir, "op: removed the corrupt line; store re-verified")
            .expect("authorized clear");
        assert!(registry.record_store_unavailable().is_none());
        let control = FakeControl::new(
            AttemptIdentity::new("proj-c", "step-c", "att-c", "tok-c"),
            AttemptPhase::Reserved,
        );
        registry.reserve(control).expect("reserve after clear");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR2 P1.3 — a stored launch failure is reconciled when a later
    // finalize supplies an expected output: unresolved intent
    // becomes Uncertain, a denial keeps the Failed, and a
    // confirmation becomes a late success.
    #[test]
    fn fr2_finalize_reconciles_stored_failure() {
        let expected = fr2_expected();
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        attempt.spawn(LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![])).expect("spawn proceeds");
        assert!(matches!(
            attempt.disposition(),
            Some(AttemptDisposition::Failed { .. })
        ));
        let disp = attempt.finalize(Arc::new(NoRegistryProof), Some(&expected));
        assert!(
            matches!(disp, AttemptDisposition::Uncertain { .. }),
            "a stored failure reconciled as unresolved must be Uncertain, got {disp:?}"
        );

        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        attempt.spawn(LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![])).expect("spawn proceeds");
        let disp = attempt.finalize(Arc::new(Fr2DenyReconciler), Some(&expected));
        assert!(
            matches!(disp, AttemptDisposition::Failed { .. }),
            "a stored failure with a denial keeps the Failed, got {disp:?}"
        );

        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        attempt.spawn(LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![])).expect("spawn proceeds");
        let disp = attempt.finalize(Arc::new(Fr2ConfirmReconciler), Some(&expected));
        assert!(
            matches!(
                disp,
                AttemptDisposition::Succeeded {
                    late_commit: true,
                    ..
                }
            ),
            "a stored failure with a confirmation becomes a late success, got {disp:?}"
        );
    }

    // FR2 P1.3 — a launch failure with an expected output is
    // reconciled at spawn: unresolved intent holds Uncertain, a
    // denial keeps the Failed.
    #[test]
    fn fr2_spawn_with_launch_failure_reconciles() {
        let expected = fr2_expected();
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        let (_registry, permit) = synthesis_spawn_setup(&attempt, "launch_fail_noproof", &expected);
        attempt.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit,
            Arc::new(NoRegistryProof),
            Some(&expected),
        ).expect("spawn proceeds");
        assert!(
            matches!(
                attempt.disposition(),
                Some(AttemptDisposition::Uncertain { .. })
            ),
            "a launch failure with unresolved intent must be Uncertain: {:?}",
            attempt.disposition()
        );

        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        let (_registry, permit) = synthesis_spawn_setup(&attempt, "launch_fail_deny", &expected);
        attempt.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit,
            Arc::new(Fr2DenyReconciler),
            Some(&expected),
        ).expect("spawn proceeds");
        assert!(
            matches!(
                attempt.disposition(),
                Some(AttemptDisposition::Failed { .. })
            ),
            "a launch failure with a denial keeps the Failed: {:?}",
            attempt.disposition()
        );
    }

    // FR2 P1.3 — a prelaunch cancel with an expected output is
    // reconciled: unresolved intent holds Uncertain, a denial keeps
    // the Cancelled.
    #[test]
    fn fr2_prelaunch_cancel_with_expected_reconciles() {
        let expected = fr2_expected();
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        assert_eq!(attempt.request_cancel(), CancelRequest::Accepted);
        let (_registry, permit) = synthesis_spawn_setup(&attempt, "prelaunch_cancel_noproof", &expected);
        attempt.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit,
            Arc::new(NoRegistryProof),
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

        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        assert_eq!(attempt.request_cancel(), CancelRequest::Accepted);
        let (_registry, permit) = synthesis_spawn_setup(&attempt, "prelaunch_cancel_deny", &expected);
        attempt.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit,
            Arc::new(Fr2DenyReconciler),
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
    }

    // FR2 P1.3 — a reconciler that blocks past the budget is cut
    // off: the spawn returns Uncertain within the reconcile budget,
    // not after the reconciler's 30s sleep.
    #[test]
    fn fr2_blocked_reconciler_is_bounded_linux() {
        let expected = fr2_expected();
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        let (_registry, permit) = synthesis_spawn_setup(&attempt, "blocked_reconciler", &expected);
        let started = std::time::Instant::now();
        attempt.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit,
            Arc::new(Fr2BlockedReconciler),
            Some(&expected),
        ).expect("spawn proceeds");
        let elapsed = started.elapsed();
        assert!(
            matches!(
                attempt.disposition(),
                Some(AttemptDisposition::Uncertain { .. })
            ),
            "a blocked reconciler must resolve to Uncertain: {:?}",
            attempt.disposition()
        );
        assert!(
            elapsed < Duration::from_secs(20),
            "a blocked reconciler must be bounded, took {elapsed:?}"
        );
    }

    // ---- FR3 phase 1 (verdict drop bc5591bd, PR #874 NEEDS CHANGES at
    // 6885fe42). Behavior changes testable through the existing
    // public API (these compile against the unfixed head, so they
    // are the red-before evidence on Linux). Phase 2 (new APIs:
    // registry-issued launch permits, proof-bound release, per-key
    // poison, mandatory restore) is added with the implementation.
    // ---------------------------------------------------------------------------

    // FR3 P1.1 — a concurrent finalize whose wait for the claim
    // holder expires must install blocking uncertainty, never
    // self-deadlock: `finalize` called `set_terminal` while still
    // holding the state-mutex guard, and `install_terminal` locks
    // the same (non-reentrant) mutex. White-box simulation: claim
    // `finalizing` directly, as a finalize worker stuck in terminal
    // I/O past the dispatch deadline would. The second finalize
    // must return Uncertain within its budget, not hang.
    #[test]
    fn fr3_concurrent_finalize_timeout_does_not_deadlock() {
        let deadlines = Deadlines {
            attempt: Duration::from_secs(2),
            launch: Duration::from_secs(1),
            terminate: Duration::from_secs(1),
            drain: Duration::from_secs(1),
            reader_join: Duration::from_secs(1),
        };
        let attempt = OwnedAttempt::reserve(test_identity(), deadlines);
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.finalizing = true;
        }
        let started = std::time::Instant::now();
        let disp = attempt.finalize(Arc::new(NoRegistryProof), None);
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_secs(10),
            "a timed-out concurrent finalize must return, not deadlock: took {elapsed:?}"
        );
        assert!(
            matches!(disp, AttemptDisposition::Uncertain { .. }),
            "a timed-out concurrent finalize must be Uncertain, got {disp:?}"
        );
        assert_eq!(
            attempt.phase(),
            AttemptPhase::UncertainCleanup,
            "the timed-out finalize must install blocking uncertainty"
        );
    }

    // FR3 P1.3 — a RESULT frame must claim every identity field the
    // expected output claims: a frame that omits a field the
    // expected output requires is not a match. Only fields the
    // expected output leaves empty are unconstrained.
    #[test]
    fn fr3_frame_identity_requires_all_claimed_fields() {
        let expected = ExpectedOutput {
            output_path: PathBuf::from("/tmp/fr3-frame.bin"),
            sha256: "sha-abc".to_string(),
            presenter_id: "tyler".to_string(),
            kind: "pptx_step".to_string(),
        };
        // A frame that omits the sha the expected output requires.
        let frame = serde_json::json!({
            "status": "ok",
            "output_path": "/tmp/fr3-frame.bin",
            "presenter_id": "tyler",
            "kind": "pptx_step",
        });
        assert!(
            OwnedAttempt::frame_identity_matches(&frame, &expected).is_err(),
            "a frame omitting a required sha256 must not match"
        );
        // A frame that omits the presenter the expected output requires.
        let frame = serde_json::json!({
            "status": "ok",
            "output_path": "/tmp/fr3-frame.bin",
            "sha256": "sha-abc",
            "kind": "pptx_step",
        });
        assert!(
            OwnedAttempt::frame_identity_matches(&frame, &expected).is_err(),
            "a frame omitting a required presenter_id must not match"
        );
        // A frame that omits the kind the expected output requires.
        let frame = serde_json::json!({
            "status": "ok",
            "output_path": "/tmp/fr3-frame.bin",
            "sha256": "sha-abc",
            "presenter_id": "tyler",
        });
        assert!(
            OwnedAttempt::frame_identity_matches(&frame, &expected).is_err(),
            "a frame omitting a required kind must not match"
        );
        // A frame that omits the path the expected output requires.
        let frame = serde_json::json!({
            "status": "ok",
            "sha256": "sha-abc",
            "presenter_id": "tyler",
            "kind": "pptx_step",
        });
        assert!(
            OwnedAttempt::frame_identity_matches(&frame, &expected).is_err(),
            "a frame omitting a required output_path must not match"
        );
        // A frame that claims every required field matches.
        let frame = serde_json::json!({
            "status": "ok",
            "output_path": "/tmp/fr3-frame.bin",
            "sha256": "sha-abc",
            "presenter_id": "tyler",
            "kind": "pptx_step",
        });
        assert!(
            OwnedAttempt::frame_identity_matches(&frame, &expected).is_ok(),
            "a frame claiming every required field must match"
        );
        // An expected output that claims nothing constrains nothing.
        let unconstrained = ExpectedOutput {
            output_path: PathBuf::new(),
            sha256: String::new(),
            presenter_id: String::new(),
            kind: String::new(),
        };
        let frame = serde_json::json!({
            "status": "ok",
            "output_path": "/tmp/anything.bin",
            "sha256": "sha-zzz",
            "presenter_id": "anyone",
            "kind": "other",
        });
        assert!(
            OwnedAttempt::frame_identity_matches(&frame, &unconstrained).is_ok(),
            "an expected output with no claimed fields constrains nothing"
        );
    }

    // FR3 P1.2 — a cleanup-pending record is unresolved: the
    // restart loader must block its key, exactly like an uncertain
    // or reserved record. A crash between the cleanup-pending
    // record and the final clean record must never leave the key
    // retryable with staging uncleaned.
    #[test]
    fn fr3_cleanup_pending_blocks_on_restart() {
        let dir = std::env::temp_dir().join("owned_process_fr3_pending_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let record_json = r#"{"project_id":"proj-x","step_id":"step-x","attempt_id":"att-x","request_token":"tok-x","phase":"CleanupPending","disposition":"cleanup_pending","reason":"","publication_proof":null,"late_commit":false,"recorded_unix_secs":1700000000}"#;
        fr7_write_framed_record_json(&dir, record_json);
        let registry = AttemptRegistry::new();
        let (restored, warnings) = registry.restore_blocked(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert_eq!(
            restored, 1,
            "a cleanup-pending record must block its key"
        );
        assert!(registry.is_blocked("proj-x", "step-x"));
        let dup = FakeControl::new(
            AttemptIdentity::new("proj-x", "step-x", "att-x2", "tok-x2"),
            AttemptPhase::Reserved,
        );
        assert!(
            matches!(
                registry.reserve(dup),
                Err(ReserveError::BlockedUncertain { .. })
            ),
            "a retry after a cleanup-pending crash must be blocked until reconciled"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR3 P1.2 — two unresolved attempts for the same key must not
    // collapse to one restored entry (the old loader kept whichever
    // HashMap iteration visited first and silently dropped the
    // other, so releasing the survivor permitted a retry despite
    // the other unresolved attempt). The key is poisoned instead:
    // nothing is restored for it, and no reservation may proceed
    // until an operator reconciles the store.
    #[test]
    fn fr3_conflicting_attempts_do_not_collapse() {
        let dir = std::env::temp_dir().join("owned_process_fr3_conflict_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for (att, tok) in [("att-a", "tok-a"), ("att-b", "tok-b")] {
            let id = AttemptIdentity::new("proj-c", "step-c", att, tok);
            let unc = AttemptRecord::from_disposition(
                &id,
                AttemptPhase::UncertainCleanup,
                &AttemptDisposition::Uncertain {
                    reason: "tree unproved".to_string(),
                    proof_reference: format!("attempt:{att}"),
                },
            );
            append_attempt_record(&dir, &unc).unwrap();
        }
        let registry = AttemptRegistry::new();
        let (restored, warnings) = registry.restore_blocked(&dir);
        assert_eq!(
            restored, 0,
            "conflicting unresolved attempts must restore nothing for their key, got {restored}"
        );
        assert!(
            warnings.iter().any(|w| w.contains("conflict")),
            "the conflict must be reported, not silent: {warnings:?}"
        );
        assert!(
            registry.is_blocked("proj-c", "step-c"),
            "a conflicted key must stay blocked"
        );
        let dup = FakeControl::new(
            AttemptIdentity::new("proj-c", "step-c", "att-c", "tok-c"),
            AttemptPhase::Reserved,
        );
        assert!(
            matches!(
                registry.reserve(dup),
                Err(ReserveError::RecordStoreUnavailable { .. })
            ),
            "a reservation for a conflicted key must fail as store-unavailable (poisoned), not merely blocked"
        );
        // An unrelated key is unaffected: only the conflicting key
        // is poisoned, not the whole store.
        assert!(registry.record_store_unavailable().is_none());
        let free = FakeControl::new(
            AttemptIdentity::new("proj-d", "step-d", "att-d", "tok-d"),
            AttemptPhase::Reserved,
        );
        registry.reserve(free).expect("unrelated key is free");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---- FR3 phase 2 (new APIs; cannot compile against the
    // unfixed head) ------------------------------------------------

    // FR3 P1.1 — a launch permit is idempotent for the same key
    // and attempt: re-issuing returns an equivalent permit for
    // the same identity, never a second permit for the same
    // attempt.
    #[test]
    fn fr3_launch_permit_is_idempotent_for_same_attempt() {
        let registry = restored_registry("permit_idempotent");
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        registry
            .reserve(Arc::clone(&attempt) as Arc<dyn AttemptControl>)
            .expect("reserve");
        let expected = fr2_expected();
        let first = registry
            .issue_launch_permit(attempt.identity(), &expected)
            .expect("first issue");
        let second = registry
            .issue_launch_permit(attempt.identity(), &expected)
            .expect("second issue");
        assert_eq!(
            first.key, second.key,
            "re-issuing a permit for the same attempt must return the same key"
        );
        assert_eq!(
            first.attempt_id, second.attempt_id,
            "re-issuing a permit for the same attempt must return the same attempt"
        );
    }

    // FR3 P1.1 — no permit for a never-registered attempt: the
    // registry has no reservation for this identity, so nothing
    // may spawn under it.
    #[test]
    fn fr3_launch_permit_refused_for_never_registered_attempt() {
        let registry = restored_registry("permit_never_registered");
        assert!(matches!(
            registry.issue_launch_permit(&test_identity(), &fr2_expected()),
            Err(ReserveError::NotRegistered { .. })
        ));
    }

    // FR3 P1.1 — no permit for a different attempt on the same
    // key: the key is governed by another attempt.
    #[test]
    fn fr3_launch_permit_refused_for_different_attempt() {
        let registry = restored_registry("permit_different_attempt");
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        registry
            .reserve(Arc::clone(&attempt) as Arc<dyn AttemptControl>)
            .expect("reserve");
        let other = AttemptIdentity::new("proj-test", "step-test", "att-other", "tok-other");
        assert!(matches!(
            registry.issue_launch_permit(&other, &fr2_expected()),
            Err(ReserveError::AlreadyRunning { .. })
        ));
    }

    // FR3 P1.1 — a spawn with a foreign permit fails closed:
    // FR5: the refusal is typed and non-mutating — the second
    // attempt keeps its Reserved phase and no disposition, and
    // the first attempt's permit stays live so its own launch
    // still works.
    #[test]
    fn fr3_spawn_with_wrong_permit_fails_closed() {
        let expected = fr2_expected();
        let dir = std::env::temp_dir().join("owned_process_fr3_wrong_permit_records");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let registry = restored_registry_for_store(&dir);
        let first = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        first.set_record_dir(dir.clone());
        registry
            .reserve(Arc::clone(&first) as Arc<dyn AttemptControl>)
            .expect("reserve first");
        let permit = registry
            .issue_launch_permit(first.identity(), &expected)
            .expect("issue permit");
        // A second permit for the first attempt, issued upfront
        // (a duplicate issuance shares the gate): it proves the
        // refused spawn did not spend the gate.
        let permit_first_again = registry
            .issue_launch_permit(first.identity(), &expected)
            .expect("re-issue permit for first");
        let second = OwnedAttempt::reserve(
            AttemptIdentity::new("proj-test", "step-other", "att-other", "tok-other"),
            Deadlines::for_tests(),
        );
        let result = second.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit,
            Arc::new(NoRegistryProof),
            Some(&expected),
        );
        assert!(
            matches!(result, Err(SpawnRefusal::WrongIdentity)),
            "refused spawn must return the typed refusal, got {result:?}"
        );
        assert!(
            second.disposition().is_none(),
            "a spawn with a foreign permit must refuse without installing a disposition: {:?}",
            second.disposition()
        );
        assert_eq!(
            second.phase(),
            AttemptPhase::Reserved,
            "the refused attempt must stay Reserved"
        );
        assert!(!second.spawned(), "the refused attempt must never have spawned");
        // The first attempt's own launch still works: the refused
        // spawn never spent its gate (the prelaunch record is the
        // evidence the authorization passed).
        first.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit_first_again,
            Arc::new(NoRegistryProof),
            Some(&expected),
        ).expect("spawn proceeds");
        assert!(
            first.last_record_path().is_some(),
            "the legitimate launch must still proceed after a refused foreign permit: {:?}",
            first.disposition()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR3 P1.1 — a synthesis spawn without a durable record
    // directory refuses the launch: Uncertain, no child, no
    // record path.
    #[test]
    fn fr3_synthesis_spawn_without_record_dir_is_uncertain() {
        let registry = restored_registry("no_record_dir");
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        registry
            .reserve(Arc::clone(&attempt) as Arc<dyn AttemptControl>)
            .expect("reserve");
        let permit = registry
            .issue_launch_permit(attempt.identity(), &fr2_expected())
            .expect("issue permit");
        attempt.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit,
            Arc::new(NoRegistryProof),
            Some(&fr2_expected()),
        ).expect("spawn proceeds");
        assert!(
            matches!(
                attempt.disposition(),
                Some(AttemptDisposition::Uncertain { .. })
            ),
            "a synthesis spawn without a record dir must be Uncertain: {:?}",
            attempt.disposition()
        );
        assert!(
            matches!(
                attempt.disposition(),
                Some(AttemptDisposition::Uncertain { reason, .. })
                if reason.contains("durable record directory")
            ),
            "the refusal must name the missing record dir: {:?}",
            attempt.disposition()
        );
        assert!(
            attempt.last_record_path().is_none(),
            "no record may exist for a refused launch"
        );
    }

    // FR3 P1.2 — startup restore is mandatory: a registry that
    // never ran restore refuses every reservation.
    #[test]
    fn fr3_reserve_before_restore_is_refused() {
        let registry = AttemptRegistry::new();
        let control = FakeControl::new(test_identity(), AttemptPhase::Reserved);
        assert!(matches!(
            registry.reserve(control),
            Err(ReserveError::RecordStoreUnavailable { reason })
                if reason.contains("startup restore has not run")
        ));
        assert!(matches!(
            registry.issue_launch_permit(&test_identity(), &fr2_expected()),
            Err(ReserveError::RecordStoreUnavailable { .. })
        ));
    }

    // FR3 P1.2 — a release re-verifies its successor: a successor
    // that is no longer the latest record is refused, even when
    // it verified moments before.
    #[test]
    fn fr3_release_reverifies_successor_at_release() {
        let dir = std::env::temp_dir().join("owned_process_fr3_reverify_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        append_attempt_record(
            &dir,
            &AttemptRecord::from_disposition(
                &id,
                AttemptPhase::UncertainCleanup,
                &AttemptDisposition::Uncertain {
                    reason: "tree unproved".to_string(),
                    proof_reference: "attempt:att-test-001".to_string(),
                },
            ),
        )
        .unwrap();
        let registry = AttemptRegistry::new();
        let (restored, warnings) = registry.restore_blocked(&dir);
        assert!(warnings.is_empty());
        assert_eq!(restored, 1);
        append_reconciled_record(&dir, &id, &ReconciliationEvidence::verified("op: first reconciliation"))
            .expect("append first reconciled record");
        let successor = registry
            .verify_reconciliation_successor(&id, "op: first reconciliation")
            .expect("verify first successor");
        // A newer record supersedes the verified successor: the
        // release must refuse it until it is re-verified.
        append_reconciled_record(&dir, &id, &ReconciliationEvidence::verified("op: second reconciliation"))
            .expect("append second reconciled record");
        assert!(registry
            .release_blocked("proj-test", "step-test", "att-test-001", &successor)
            .is_err());
        assert!(registry.is_blocked("proj-test", "step-test"));
        // Re-verifying against the latest record releases it.
        let fresh = registry
            .verify_reconciliation_successor(&id, "op: second reconciliation")
            .expect("verify fresh successor");
        assert_eq!(
            registry
                .release_blocked("proj-test", "step-test", "att-test-001", &fresh)
                .expect("release with fresh successor"),
            true
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR3 P1.2 — clearing a poisoned key refuses while the
    // conflict persists, and restores the single remaining
    // attempt once the store holds exactly one.
    #[test]
    fn fr3_clear_poisoned_key_restores_single_attempt() {
        let dir = std::env::temp_dir().join("owned_process_fr3_clear_poison_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for (att, tok) in [("att-a", "tok-a"), ("att-b", "tok-b")] {
            let id = AttemptIdentity::new("proj-c", "step-c", att, tok);
            append_attempt_record(
                &dir,
                &AttemptRecord::from_disposition(
                    &id,
                    AttemptPhase::UncertainCleanup,
                    &AttemptDisposition::Uncertain {
                        reason: "tree unproved".to_string(),
                        proof_reference: format!("attempt:{att}"),
                    },
                ),
            )
            .unwrap();
        }
        let registry = AttemptRegistry::new();
        let (restored, warnings) = registry.restore_blocked(&dir);
        assert_eq!(restored, 0);
        assert!(warnings.iter().any(|w| w.contains("conflict")));
        assert!(registry.is_blocked("proj-c", "step-c"));
        // The conflict persists: the clear is refused.
        assert!(registry
            .clear_poisoned_key(&dir, "proj-c", "step-c", "op: reconciled att-b")
            .is_err());
        assert!(registry.is_blocked("proj-c", "step-c"));
        // Reconcile the store to exactly one unresolved attempt,
        // then the clear restores it as the blocking record.
        std::fs::remove_file(dir.join("att-b.jsonl")).unwrap();
        registry
            .clear_poisoned_key(&dir, "proj-c", "step-c", "op: reconciled att-b")
            .expect("clear after reconciling the store");
        assert!(registry.poisoned_key_reason("proj-c", "step-c").is_none());
        assert!(
            registry.is_blocked("proj-c", "step-c"),
            "clearing the poison must not itself permit a retry: the single attempt stays blocked"
        );
        let dup = FakeControl::new(
            AttemptIdentity::new("proj-c", "step-c", "att-c", "tok-c"),
            AttemptPhase::Reserved,
        );
        assert!(matches!(
            registry.reserve(dup),
            Err(ReserveError::BlockedUncertain { .. })
        ));
        // Clearing an unpoisoned key is a no-op success.
        registry
            .clear_poisoned_key(&dir, "proj-c", "step-c", "op: already clear")
            .expect("idempotent clear");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR3 P1.3 — the bound expected identity is the authority:
    // `resolve_expected` uses the stored identity when the caller
    // restates it, refuses a different caller identity, and
    // yields nothing when the caller supplies none.
    #[test]
    fn fr3_resolve_expected_uses_bound_identity() {
        let expected = fr2_expected();
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.expected_output = Some(expected.clone());
            st.expects_publication = true;
        }
        let (effective, mismatch) = attempt.resolve_expected(Some(&expected));
        assert!(mismatch.is_none(), "restating the bound identity must not mismatch");
        assert_eq!(effective, Some(expected.clone()));
        let other = ExpectedOutput {
            output_path: PathBuf::from("/tmp/fr3-other.bin"),
            sha256: String::new(),
            presenter_id: "tyler".to_string(),
            kind: "pptx_step".to_string(),
        };
        let (effective, mismatch) = attempt.resolve_expected(Some(&other));
        assert!(effective.is_none(), "a different caller identity must yield nothing");
        assert!(
            mismatch
                .as_ref()
                .is_some_and(|m| m.contains("does not match the identity bound at spawn")),
            "a mismatch must be reported, got {mismatch:?}"
        );
        let (effective, mismatch) = attempt.resolve_expected(None);
        assert!(effective.is_none());
        assert!(mismatch.is_none());
    }

    // FR3 P1.2 — settled means terminal AND no installer in
    // flight: a disposition installed while `terminal_installing`
    // is still true is not settled, so a release must wait.
    #[test]
    fn fr3_is_settled_requires_no_installer_in_flight() {
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        assert!(!attempt.is_settled(), "a reserved attempt is not settled");
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.disposition = Some(AttemptDisposition::Uncertain {
                reason: "test".to_string(),
                proof_reference: "attempt:att-test-001".to_string(),
            });
            st.terminal_installing = true;
        }
        assert!(
            !attempt.is_settled(),
            "a disposition with an installer still in flight is not settled"
        );
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.terminal_installing = false;
            // Settled also needs a terminal phase (FR4 P1.2):
            // a disposition installed while the phase is still
            // Reserved (a launch worker may still be active) is
            // not settled.
            st.phase = AttemptPhase::UncertainCleanup;
        }
        assert!(attempt.is_settled(), "a published disposition with no installer in flight is settled");
    }

    // ---- FR4 phase 1 (verdict drop f7bb27fc, PR #874 NEEDS CHANGES
    // at e83a43fe). Behavior changes testable through the existing
    // public API (these compile against the unfixed head, so they
    // are the red-before evidence on Linux). Phase 2 (new APIs:
    // bound launch permits, canonical-store binding,
    // generation-ordered terminal records) is added with the
    // implementation.
    // ---------------------------------------------------------------------------

    // FR4 P1.1 — a pre-spawn finalize must use the identity bound
    // at reservation, not a later caller's: the Reserved branch
    // currently returns a bare Failed without reconciling, so an
    // unresolved intent is hidden as a failure and a confirmed
    // publication is never reported as a late success. The bound
    // identity is set white-box here (the production path binds
    // it at permit issuance — phase 2); the finalize must
    // reconcile against it.
    #[test]
    fn fr4_prespawn_finalize_uses_bound_expected() {
        let expected = fr2_expected();
        // A confirming reconciler: the never-spawned attempt
        // becomes a late success, not a bare Failed.
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.expected_output = Some(expected.clone());
            st.expects_publication = true;
        }
        let disp = attempt.finalize(Arc::new(Fr2ConfirmReconciler), Some(&expected));
        assert!(
            matches!(
                disp,
                AttemptDisposition::Succeeded {
                    late_commit: true,
                    ..
                }
            ),
            "a pre-spawn finalize with a confirming reconciler must be a late success, got {disp:?}"
        );
        // A denying reconciler keeps the Failed.
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.expected_output = Some(expected.clone());
            st.expects_publication = true;
        }
        let disp = attempt.finalize(Arc::new(Fr2DenyReconciler), Some(&expected));
        assert!(
            matches!(disp, AttemptDisposition::Failed { .. }),
            "a pre-spawn finalize with a denial keeps the Failed, got {disp:?}"
        );
        // An unresolved reconciler holds Uncertain, never a Failed
        // that hides the intent.
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.expected_output = Some(expected.clone());
            st.expects_publication = true;
        }
        let disp = attempt.finalize(Arc::new(NoRegistryProof), Some(&expected));
        assert!(
            matches!(disp, AttemptDisposition::Uncertain { .. }),
            "a pre-spawn finalize with unresolved intent must hold Uncertain, got {disp:?}"
        );
        // A different caller identity is refused, never reconciled
        // against: the bound identity is the authority.
        let other = ExpectedOutput {
            output_path: PathBuf::from("/tmp/fr4-other.bin"),
            sha256: String::new(),
            presenter_id: "tyler".to_string(),
            kind: "pptx_step".to_string(),
        };
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.expected_output = Some(expected.clone());
            st.expects_publication = true;
        }
        let disp = attempt.finalize(Arc::new(Fr2ConfirmReconciler), Some(&other));
        assert!(
            matches!(disp, AttemptDisposition::Uncertain { ref reason, .. }
                if reason.contains("does not match the identity bound at spawn")),
            "a pre-spawn finalize with a mismatched caller identity must be Uncertain, got {disp:?}"
        );
        // A caller that supplies no expected output for a bound
        // synthesis attempt holds Uncertain (the FR2 rule), never
        // a bare Failed.
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.expected_output = Some(expected.clone());
            st.expects_publication = true;
        }
        let disp = attempt.finalize(Arc::new(Fr2ConfirmReconciler), None);
        assert!(
            matches!(disp, AttemptDisposition::Uncertain { .. }),
            "a pre-spawn finalize without an expected output must hold Uncertain, got {disp:?}"
        );
    }

    // FR10 (a) — a synthesis attempt whose running child is
    // cancelled finalizes Cancelled, not Uncertain: the cancel
    // claims only the proved kill, never a publication, so the
    // FR2 override in `finish` exempts it. White-box: no child
    // can spawn on Linux, so the attempt is staged as Running
    // with a cancel requested and no process — the finalize loop
    // takes the Cancelled outcome with the vacuous tree-zero
    // proof, exactly as the Windows path does after
    // `terminate_and_reap` proves the real tree dead. (The two
    // fr5 W tests are the same case with a real never-exit child
    // on Windows; `launch_expected` cannot fix them — the child
    // prints no frame at all — the failure is this override.)
    #[test]
    fn fr10_synthesis_cancel_finalizes_cancelled_without_expected() {
        let expected = fr2_expected();
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.expected_output = Some(expected);
            st.expects_publication = true;
            st.spawned = true;
            st.phase = AttemptPhase::Running;
            st.cancel_requested = true;
        }
        let disp = attempt.finalize(Arc::new(NoRegistryProof), None);
        assert!(
            matches!(disp, AttemptDisposition::Cancelled { .. }),
            "a cancelled synthesis attempt must end Cancelled, got {disp:?}"
        );
        assert_eq!(attempt.phase(), AttemptPhase::Reconciled);
    }

    // FR10 (a) — the Cancelled exemption is narrow: a synthesis
    // attempt that TIMES OUT and finalizes without its expected
    // output still holds Uncertain. A timeout is a failure
    // certification about the attempt, not an operator kill, so
    // the FR2 rule still applies.
    #[test]
    fn fr10_synthesis_timeout_without_expected_stays_uncertain() {
        let expected = fr2_expected();
        let deadlines = Deadlines {
            attempt: Duration::from_millis(1),
            ..Deadlines::for_tests()
        };
        let attempt = OwnedAttempt::reserve(test_identity(), deadlines);
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.expected_output = Some(expected);
            st.expects_publication = true;
            st.spawned = true;
            st.phase = AttemptPhase::Running;
        }
        std::thread::sleep(Duration::from_millis(5));
        let disp = attempt.finalize(Arc::new(NoRegistryProof), None);
        assert!(
            matches!(disp, AttemptDisposition::Uncertain { .. }),
            "a timed-out synthesis attempt finalized without its expected output must hold Uncertain, got {disp:?}"
        );
    }

    // FR10 (e/W05) — the teardown floor: once the dispatch
    // deadline has fired, `capped` is zero, but the kill still
    // gets a real budget — at least the smaller of the configured
    // stage budget and 5s. With budget left, the floor never
    // exceeds the configured budget.
    #[test]
    fn fr10_teardown_budget_floors_past_dispatch_deadline() {
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        // Fresh: the full configured budgets apply.
        assert_eq!(
            attempt.teardown_budget(attempt.deadlines.terminate),
            Duration::from_secs(10)
        );
        assert_eq!(
            attempt.teardown_budget(attempt.deadlines.reader_join),
            Duration::from_secs(2)
        );
        // Past the dispatch deadline: `capped` is zero, but the
        // teardown keeps its floor.
        let deadlines = Deadlines {
            attempt: Duration::from_millis(1),
            ..Deadlines::for_tests()
        };
        let expired = OwnedAttempt::reserve(test_identity(), deadlines);
        std::thread::sleep(Duration::from_millis(5));
        assert_eq!(expired.remaining_dispatch_budget(), Duration::ZERO);
        assert_eq!(expired.capped(expired.deadlines.terminate), Duration::ZERO);
        assert_eq!(
            expired.teardown_budget(expired.deadlines.terminate),
            Duration::from_secs(5)
        );
        assert_eq!(
            expired.teardown_budget(expired.deadlines.reader_join),
            Duration::from_secs(2)
        );
    }

    // FR11 — the DirectExit arm consumes the same teardown
    // allowance: at the exact boundary (dispatch budget zero)
    // the drain, the reap, and the reader join each keep a
    // real budget instead of the 0ns `capped` would hand them.
    // With budget left, the budgets are the configured ones —
    // the floor never grants time the run did not already have.
    // The allowance grants no execution time either: the
    // dispatch deadline itself is still past, so the outcome
    // decision (DirectExit vs TimedOut in `finalize`) is
    // unaffected — only the terminal-proof work gets a budget.
    // FR13 — each stage budget is computed immediately before
    // its stage runs (the old `direct_exit_teardown_budgets`
    // tuple precomputed all three up front, so a later stage
    // could spend past the shared window); the values pinned
    // here are the same.
    #[test]
    fn fr11_direct_exit_stage_budgets_floored_at_zero_dispatch_budget() {
        let fresh = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        assert_eq!(
            (
                fresh.teardown_budget(fresh.deadlines.drain),
                fresh.teardown_budget(fresh.deadlines.terminate),
                fresh.teardown_budget(fresh.deadlines.reader_join),
            ),
            (
                Duration::from_secs(2),
                Duration::from_secs(10),
                Duration::from_secs(2),
            ),
            "with dispatch budget left, the DirectExit budgets are the configured drain/terminate/reader-join"
        );
        // Exact boundary: the dispatch budget has reached zero.
        let deadlines = Deadlines {
            attempt: Duration::from_millis(1),
            ..Deadlines::for_tests()
        };
        let expired = OwnedAttempt::reserve(test_identity(), deadlines);
        std::thread::sleep(Duration::from_millis(5));
        assert_eq!(expired.remaining_dispatch_budget(), Duration::ZERO);
        assert_eq!(expired.capped(expired.deadlines.drain), Duration::ZERO);
        assert_eq!(expired.capped(expired.deadlines.terminate), Duration::ZERO);
        assert_eq!(
            expired.capped(expired.deadlines.reader_join),
            Duration::ZERO
        );
        assert_eq!(
            (
                expired.teardown_budget(expired.deadlines.drain),
                expired.teardown_budget(expired.deadlines.terminate),
                expired.teardown_budget(expired.deadlines.reader_join),
            ),
            (
                Duration::from_secs(2),
                Duration::from_secs(5),
                Duration::from_secs(2),
            ),
            "at zero dispatch budget the DirectExit drain/reap/reader-join keep their floors (min(configured, 5s))"
        );
        // The deadline itself has not moved: the allowance is
        // terminal-proof time only, never more run time.
        assert!(
            expired.dispatch_deadline() <= std::time::Instant::now(),
            "the dispatch deadline must still be past at the boundary"
        );
    }

    // FR12 — the teardown allowance is one shared window: the
    // sum of the per-stage floors (drain, terminate, reader
    // join, reconcile), each capped at 5 s. Test deadlines:
    // 2 + 5 + 2 + 5 = 14 s; production defaults: 5 + 5 + 5 + 5
    // = 20 s. The documented total upper bound is the dispatch
    // deadline plus the allowance.
    #[test]
    fn fr12_teardown_allowance_is_sum_of_stage_floors() {
        assert_eq!(
            Deadlines::for_tests().teardown_allowance(),
            Duration::from_secs(14),
            "test deadlines: drain 2 + terminate 5 + reader-join 2 + reconcile 5"
        );
        assert_eq!(
            Deadlines::default().teardown_allowance(),
            Duration::from_secs(20),
            "production defaults: every stage floor is 5 s"
        );
        assert_eq!(
            Deadlines::for_tests().total_upper_bound(),
            Duration::from_secs(30) + Duration::from_secs(14),
            "total upper bound is the dispatch deadline plus the allowance"
        );
    }

    // FR12 — the reconcile draws from the teardown window, not
    // the dispatch budget: at zero dispatch budget the
    // dispatch-bounded call still answers "did not answer
    // within 0ns" (the FR11 failure mode, pinned here), while
    // the teardown-bounded call gives an immediately-answering
    // reconciler its (bounded) time and confirms.
    #[test]
    fn fr12_reconcile_teardown_answers_after_dispatch_deadline() {
        let deadlines = Deadlines {
            attempt: Duration::from_millis(1),
            ..Deadlines::for_tests()
        };
        let expired = OwnedAttempt::reserve(test_identity(), deadlines);
        std::thread::sleep(Duration::from_millis(5));
        assert_eq!(expired.remaining_dispatch_budget(), Duration::ZERO);
        assert!(
            expired.remaining_teardown_budget() > Duration::ZERO,
            "the teardown window must still be open just past the dispatch deadline"
        );
        // Control: the dispatch-bounded reconcile gets 0ns.
        let blocked_reconciler: Arc<dyn PublicationReconciler> = Arc::new(Fr2BlockedReconciler);
        let blocked = expired.reconcile_bounded(&blocked_reconciler, &fr2_expected());
        assert!(
            matches!(&blocked, ReconcileOutcome::Uncertain { reason } if reason.contains("did not answer within 0ns")),
            "at zero dispatch budget the dispatch-bounded reconcile must time out at 0ns: {blocked:?}"
        );
        // The teardown-bounded reconcile confirms.
        let confirm_reconciler: Arc<dyn PublicationReconciler> = Arc::new(Fr2ConfirmReconciler);
        let confirmed = expired.reconcile_bounded_teardown(&confirm_reconciler, &fr2_expected());
        assert!(
            matches!(&confirmed, ReconcileOutcome::Confirmed { .. }),
            "inside the teardown window an answering reconciler must confirm: {confirmed:?}"
        );
        if let ReconcileOutcome::Confirmed { publication_proof } = &confirmed {
            assert_eq!(publication_proof, "test:confirmed");
        }
    }

    // FR12 — the commit gate honors the teardown window for a
    // spawned attempt: at zero dispatch budget a spawned
    // attempt's proved clean disposition still commits (w05 /
    // FR11: the terminal proof ran inside the allowance), with
    // the verified cleanup and the durable clean record behind
    // it.
    #[test]
    fn fr12_commit_gate_allows_spawned_clean_after_deadline_within_allowance() {
        let dir = std::env::temp_dir().join("owned_process_fr12_commit_spawned_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cache_root = std::env::temp_dir().join("owned_process_fr12_commit_spawned_cache");
        let _ = std::fs::remove_dir_all(&cache_root);
        let staging = fr6_staging_file(&cache_root);
        let deadlines = Deadlines {
            attempt: Duration::from_millis(1),
            ..Deadlines::for_tests()
        };
        let attempt = OwnedAttempt::reserve(test_identity(), deadlines);
        attempt.set_record_dir(dir.clone());
        attempt.set_cache_root(cache_root.clone());
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.spawned = true;
            st.phase = AttemptPhase::Terminating;
        }
        std::thread::sleep(Duration::from_millis(5));
        assert_eq!(attempt.remaining_dispatch_budget(), Duration::ZERO);
        let installed = attempt.set_terminal(AttemptDisposition::Succeeded {
            exit_code: 0,
            result_frame: String::new(),
            publication_proof: "test:clean".to_string(),
            late_commit: false,
        });
        assert!(
            matches!(installed, AttemptDisposition::Succeeded { .. }),
            "a spawned attempt's clean disposition must commit inside the teardown window: {installed:?}"
        );
        assert_eq!(attempt.phase(), AttemptPhase::Reconciled);
        assert!(
            !staging.exists(),
            "the verified cleanup must remove staging"
        );
        let (records, warnings) = load_attempt_records(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        let latest = records
            .iter()
            .max_by_key(|r| r.generation)
            .expect("records exist");
        assert_eq!(
            latest.disposition, "succeeded",
            "the durable latest must be the clean record: {records:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&cache_root);
    }

    // FR12 — control for the commit gate: a never-spawned
    // attempt earns no teardown allowance, so the same clean
    // disposition past the dispatch deadline flips to Uncertain
    // exactly as FR4/FR5 specified.
    #[test]
    fn fr12_commit_gate_refuses_unspawned_clean_after_deadline() {
        let dir = std::env::temp_dir().join("owned_process_fr12_commit_unspawned_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let deadlines = Deadlines {
            attempt: Duration::from_millis(1),
            ..Deadlines::for_tests()
        };
        let attempt = OwnedAttempt::reserve(test_identity(), deadlines);
        attempt.set_record_dir(dir.clone());
        std::thread::sleep(Duration::from_millis(5));
        assert_eq!(attempt.remaining_dispatch_budget(), Duration::ZERO);
        let installed = attempt.set_terminal(AttemptDisposition::Succeeded {
            exit_code: 0,
            result_frame: String::new(),
            publication_proof: "test:clean".to_string(),
            late_commit: false,
        });
        assert!(
            matches!(&installed, AttemptDisposition::Uncertain { reason, .. } if reason.contains("dispatch deadline expired before terminal commit")),
            "a never-spawned attempt's clean disposition must flip to Uncertain past the deadline: {installed:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR13 — the FR12 verdict's P1: a stage that starts after
    // the teardown window expired must get ZERO, not its floor.
    // Tiny stage budgets (10 ms each) make the whole window
    // ~5 s (10 + 10 + 10 ms + the 5 s reconcile share); sleeping
    // past it exhausts the window. Red-before: the old
    // `teardown_budget` returned the floor with no
    // `min(remaining_teardown_budget())`, so every assertion
    // below failed.
    #[test]
    fn fr13_teardown_budget_zero_after_teardown_expiry() {
        let deadlines = Deadlines {
            attempt: Duration::from_millis(1),
            drain: Duration::from_millis(10),
            terminate: Duration::from_millis(10),
            reader_join: Duration::from_millis(10),
            ..Deadlines::for_tests()
        };
        let expired = OwnedAttempt::reserve(test_identity(), deadlines);
        // Sleep past the whole teardown window (1 ms dispatch +
        // ~5.03 s allowance).
        std::thread::sleep(Duration::from_millis(5500));
        assert_eq!(expired.remaining_dispatch_budget(), Duration::ZERO);
        assert_eq!(
            expired.remaining_teardown_budget(),
            Duration::ZERO,
            "the teardown window must be exhausted after the sleep"
        );
        assert_eq!(
            expired.teardown_budget(expired.deadlines.drain),
            Duration::ZERO,
            "a drain starting after teardown expiry gets zero, not its floor"
        );
        assert_eq!(
            expired.teardown_budget(expired.deadlines.terminate),
            Duration::ZERO,
            "a reap starting after teardown expiry gets zero, not its floor"
        );
        assert_eq!(
            expired.teardown_budget(expired.deadlines.reader_join),
            Duration::ZERO,
            "a reader join starting after teardown expiry gets zero, not its floor"
        );
        assert_eq!(
            expired.remaining_commit_budget(true),
            Duration::ZERO,
            "a spawned attempt's commit budget is zero past the window"
        );
        assert_eq!(
            expired.remaining_commit_budget(false),
            Duration::ZERO,
            "a never-spawned attempt's commit budget is zero past the window"
        );
        // The reconcile fails closed at zero: it cannot confirm
        // a publication it had no time to ask about.
        let confirm_reconciler: Arc<dyn PublicationReconciler> = Arc::new(Fr2ConfirmReconciler);
        let reconciled = expired.reconcile_bounded_teardown(&confirm_reconciler, &fr2_expected());
        assert!(
            matches!(&reconciled, ReconcileOutcome::Uncertain { reason } if reason.contains("did not answer within 0ns")),
            "a reconcile with no window left must time out at 0ns even for an answering reconciler: {reconciled:?}"
        );
    }

    // FR13 — sequential stages consume the shared window: a
    // stage budget is recomputed from what is left of the
    // window immediately before the stage runs, never
    // precomputed. Sleep to just inside the window end, let a
    // simulated prior stage consume most of what is left, and
    // the next stage's budget must drop below its floor. The
    // sleeps only ever overshoot (never undershoot), so the
    // remaining window at the second budget can only be
    // smaller than the ~6 ms aimed at — the capped assertion
    // holds under any scheduling delay.
    #[test]
    fn fr13_stage_budgets_cap_by_remaining_window() {
        let deadlines = Deadlines {
            attempt: Duration::from_millis(1),
            drain: Duration::from_millis(10),
            terminate: Duration::from_millis(10),
            reader_join: Duration::from_millis(10),
            ..Deadlines::for_tests()
        };
        let attempt = OwnedAttempt::reserve(test_identity(), deadlines);
        // Sleep to just inside the window end (~31 ms left of
        // the ~5.03 s window).
        std::thread::sleep(Duration::from_millis(5000));
        // A prior stage consumes ~25 ms of the window.
        std::thread::sleep(Duration::from_millis(25));
        let remaining_before = attempt.remaining_teardown_budget();
        let capped = attempt.teardown_budget(attempt.deadlines.reader_join);
        assert!(
            capped < Duration::from_millis(10),
            "the next stage's budget must be capped below its 10 ms floor by the remaining window: got {capped:?}, remaining {remaining_before:?}"
        );
        assert!(
            capped <= remaining_before,
            "no stage budget may exceed the remaining window: got {capped:?}, remaining {remaining_before:?}"
        );
    }

    // FR13 — no late clean certification: a spawned attempt's
    // clean disposition decided after the teardown window
    // expired must flip to Uncertain — the commit gate (FR12)
    // already enforced this, and the FR13 pre-append re-check
    // holds it even if slow I/O crossed the deadline after the
    // first check. Regression guard: this passed on FR12 code
    // too; it pins the outcome the enforcement exists for.
    // Tiny stage budgets make the window ~5 s; sleeping past
    // it exhausts the window.
    #[test]
    fn fr13_commit_gate_refuses_clean_after_teardown_expiry() {
        let dir = std::env::temp_dir().join("owned_process_fr13_commit_expired_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cache_root = std::env::temp_dir().join("owned_process_fr13_commit_expired_cache");
        let _ = std::fs::remove_dir_all(&cache_root);
        let staging = fr6_staging_file(&cache_root);
        let deadlines = Deadlines {
            attempt: Duration::from_millis(1),
            drain: Duration::from_millis(10),
            terminate: Duration::from_millis(10),
            reader_join: Duration::from_millis(10),
            ..Deadlines::for_tests()
        };
        let attempt = OwnedAttempt::reserve(test_identity(), deadlines);
        attempt.set_record_dir(dir.clone());
        attempt.set_cache_root(cache_root.clone());
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.spawned = true;
            st.phase = AttemptPhase::Terminating;
        }
        std::thread::sleep(Duration::from_millis(5500));
        assert_eq!(attempt.remaining_teardown_budget(), Duration::ZERO);
        let installed = attempt.set_terminal(AttemptDisposition::Succeeded {
            exit_code: 0,
            result_frame: String::new(),
            publication_proof: "test:clean".to_string(),
            late_commit: false,
        });
        assert!(
            matches!(&installed, AttemptDisposition::Uncertain { reason, .. } if reason.contains("dispatch deadline expired before terminal commit")),
            "a spawned attempt's clean disposition must flip to Uncertain past the teardown window: {installed:?}"
        );
        assert_eq!(attempt.phase(), AttemptPhase::UncertainCleanup);
        assert!(
            staging.exists(),
            "the cleanup must be skipped for an Uncertain install — the staging evidence is preserved"
        );
        let (records, warnings) = load_attempt_records(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        let dispositions: Vec<&str> = records.iter().map(|r| r.disposition.as_str()).collect();
        assert_eq!(
            dispositions,
            vec!["cleanup_pending", "uncertain"],
            "the durable sequence must never certify clean past the window: {records:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&cache_root);
    }

    /// A reconciler that answers only after a fixed delay — for
    /// the FR13 delayed-reconciliation test.
    struct Fr13SlowReconciler;
    impl PublicationReconciler for Fr13SlowReconciler {
        fn reconcile(
            &self,
            _attempt: &AttemptIdentity,
            _expected: &ExpectedOutput,
        ) -> ReconcileOutcome {
            std::thread::sleep(Duration::from_secs(6));
            ReconcileOutcome::Confirmed {
                publication_proof: "test:late".to_string(),
            }
        }
    }

    // FR13 — delayed reconciliation shares the one absolute
    // teardown deadline: a reconciler that answers inside the
    // remaining window confirms; one that answers only after
    // the window ends goes Uncertain, and its timeout budget
    // is the remaining window — never a fresh relative budget.
    #[test]
    fn fr13_reconcile_delayed_shares_teardown_deadline() {
        let deadlines = Deadlines {
            attempt: Duration::from_millis(1),
            drain: Duration::from_millis(10),
            terminate: Duration::from_millis(10),
            reader_join: Duration::from_millis(10),
            ..Deadlines::for_tests()
        };
        let expired = OwnedAttempt::reserve(test_identity(), deadlines);
        std::thread::sleep(Duration::from_millis(5));
        assert_eq!(expired.remaining_dispatch_budget(), Duration::ZERO);
        assert!(
            expired.remaining_teardown_budget() > Duration::ZERO,
            "the teardown window must still be open just past the dispatch deadline"
        );
        // A reconciler that answers at once confirms: the
        // remaining window (~5 s) is ample.
        let confirm_reconciler: Arc<dyn PublicationReconciler> = Arc::new(Fr2ConfirmReconciler);
        let confirmed = expired.reconcile_bounded_teardown(&confirm_reconciler, &fr2_expected());
        assert!(
            matches!(&confirmed, ReconcileOutcome::Confirmed { .. }),
            "a reconciler answering inside the remaining window must confirm: {confirmed:?}"
        );
        // A reconciler that answers only after the window ends
        // goes Uncertain, and its timeout names the remaining
        // window — not a fresh 10 s reconcile budget.
        let slow_reconciler: Arc<dyn PublicationReconciler> = Arc::new(Fr13SlowReconciler);
        let delayed = expired.reconcile_bounded_teardown(&slow_reconciler, &fr2_expected());
        assert!(
            matches!(&delayed, ReconcileOutcome::Uncertain { reason } if reason.contains("did not answer within") && !reason.contains("10s")),
            "a reconciler answering after the window must time out on the remaining window, not a fresh budget: {delayed:?}"
        );
    }

    /// A reconciler that answers only after a fixed 11 s delay —
    /// for the FR14 delayed-finalize regression test: mirrors
    /// the Windows integration test's `SlowReconciler`.
    struct Fr14SlowReconciler;
    impl PublicationReconciler for Fr14SlowReconciler {
        fn reconcile(
            &self,
            _attempt: &AttemptIdentity,
            _expected: &ExpectedOutput,
        ) -> ReconcileOutcome {
            std::thread::sleep(Duration::from_secs(11));
            ReconcileOutcome::Confirmed {
                publication_proof: "test:late".to_string(),
            }
        }
    }

    // FR14 — the FR13-battery regression: a reconcile that
    // starts late in the dispatch (25 s into a 30 s deadline,
    // as in `fr2_delayed_finalize_uses_remaining_budget`)
    // must be cut off by the ~5 s of dispatch budget that
    // remain, not by the 10 s `RECONCILE_BUDGET` the teardown
    // window alone would allow. The FR12 formula
    // (`RECONCILE_BUDGET.min(remaining_teardown)`) gave 10 s
    // here, so the delayed finalize took ~37 s against the
    // test's 33 s ceiling; the shared `teardown_budget`
    // formula caps it at the remaining dispatch budget (with
    // the teardown floor preserved for the zero-dispatch
    // DirectExit case). Red-before: on FR13 code this test
    // times out at 10 s, not 5 s.
    #[test]
    fn fr14_delayed_reconcile_uses_remaining_dispatch_budget() {
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        // Simulate the child run: the finalize (and its
        // reconcile) starts 25 s into the 30 s dispatch.
        std::thread::sleep(Duration::from_secs(25));
        assert!(
            attempt.remaining_dispatch_budget() < Duration::from_secs(6),
            "the reconcile must start with ~5 s of dispatch budget left"
        );
        let start = Instant::now();
        let slow_reconciler: Arc<dyn PublicationReconciler> = Arc::new(Fr14SlowReconciler);
        let outcome = attempt.reconcile_bounded_teardown(&slow_reconciler, &fr2_expected());
        let elapsed = start.elapsed();
        assert!(
            matches!(&outcome, ReconcileOutcome::Uncertain { .. }),
            "a reconciler that cannot answer inside the remaining dispatch budget must go Uncertain: {outcome:?}"
        );
        assert!(
            elapsed < Duration::from_secs(8),
            "the delayed reconcile must be cut off by the remaining dispatch budget (~5 s), not the 10 s reconcile budget: took {elapsed:?}"
        );
    }

    // FR4 P1.2 — settled means the launch/finalizer workers have
    // actually settled, not just that no terminal installer is in
    // flight: a disposition installed while the phase is still
    // Launching or Running (a launch worker is still active) is
    // not settled, so a release must wait for it.
    #[test]
    fn fr4_is_settled_requires_terminal_phase() {
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        assert!(!attempt.is_settled(), "a reserved attempt is not settled");
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.disposition = Some(AttemptDisposition::Uncertain {
                reason: "test".to_string(),
                proof_reference: "attempt:att-test-001".to_string(),
            });
            st.terminal_installing = false;
            st.finalizing = false;
            st.phase = AttemptPhase::Launching;
        }
        assert!(
            !attempt.is_settled(),
            "a disposition installed while a launch is still in flight is not settled"
        );
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.phase = AttemptPhase::Running;
        }
        assert!(
            !attempt.is_settled(),
            "a disposition installed while the attempt is still Running is not settled"
        );
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.phase = AttemptPhase::UncertainCleanup;
        }
        assert!(
            attempt.is_settled(),
            "a published Uncertain disposition in a terminal phase with no worker in flight is settled"
        );
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.finalizing = true;
        }
        assert!(
            !attempt.is_settled(),
            "a finalize still owning the transition is not settled"
        );
    }

    // FR4 P1.3 — the dispatch deadline is decided BEFORE the final
    // terminal record is appended, never after it: with an already
    // expired dispatch budget, the durable sequence must be
    // [reserved, uncertain] — a Failed record must never be
    // written first and then "corrected" by a second append. The
    // zero budget makes the expiry deterministic (the launch fails
    // at once on Linux, so the terminal install runs with no
    // budget left).
    #[test]
    fn fr4_deadline_expired_before_final_append_is_uncertain() {
        let dir = std::env::temp_dir().join("owned_process_fr4_deadline_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let deadlines = Deadlines {
            attempt: Duration::ZERO,
            launch: Duration::from_secs(5),
            terminate: Duration::from_secs(10),
            drain: Duration::from_secs(2),
            reader_join: Duration::from_secs(2),
        };
        let attempt = OwnedAttempt::reserve(test_identity(), deadlines);
        attempt.set_record_dir(dir.clone());
        attempt.spawn(LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![])).expect("spawn proceeds");
        assert!(
            matches!(
                attempt.disposition(),
                Some(AttemptDisposition::Uncertain { .. })
            ),
            "a terminal install past the dispatch deadline must be Uncertain: {:?}",
            attempt.disposition()
        );
        assert_eq!(attempt.phase(), AttemptPhase::UncertainCleanup);
        let (records, warnings) = load_attempt_records(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        let dispositions: Vec<&str> = records.iter().map(|r| r.disposition.as_str()).collect();
        assert_eq!(
            dispositions,
            ["reserved", "uncertain"],
            "no Failed record may be written before the deadline decision: {dispositions:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR4 P1.3 — a stale clean record must never supersede a
    // blocking takeover: the terminal record generation is the
    // authority, not the file order. The store is written as raw
    // JSON (the generation field is new in FR4; the unfixed head
    // ignores the unknown field, so this compiles against it).
    // Case 1: the takeover's uncertain record (generation 1) was
    // appended first, then the stale installer appended its clean
    // record (generation 0) after it — file order says clean,
    // generation says uncertain, and the key must stay blocked.
    // Case 2 (control): the takeover appended after the clean
    // record — blocked on every head. Case 3 (control): a clean
    // record alone, no takeover — the key is free on every head.
    #[test]
    fn fr4_stale_clean_record_cannot_supersede_blocking_takeover() {
        // Case 1: stale clean appended AFTER the takeover's record.
        let dir = std::env::temp_dir().join("owned_process_fr4_stale_clean_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let uncertain = r#"{"project_id":"proj-x","step_id":"step-x","attempt_id":"att-x","request_token":"tok-x","phase":"UncertainCleanup","disposition":"uncertain","reason":"takeover","publication_proof":"attempt:att-x","late_commit":false,"recorded_unix_secs":1700000000,"generation":1}"#;
        let clean = r#"{"project_id":"proj-x","step_id":"step-x","attempt_id":"att-x","request_token":"tok-x","phase":"Reconciled","disposition":"succeeded","reason":"","publication_proof":"registry:row-1","late_commit":false,"recorded_unix_secs":1700000001,"generation":0}"#;
        fr7_write_framed_record_json(&dir, uncertain);
        fr7_write_framed_record_json(&dir, clean);
        let registry = AttemptRegistry::new();
        let (restored, warnings) = registry.restore_blocked(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert_eq!(
            restored, 1,
            "a stale clean record (generation 0) after a takeover's uncertain record (generation 1) must still block its key"
        );
        assert!(registry.is_blocked("proj-x", "step-x"));
        let dup = FakeControl::new(
            AttemptIdentity::new("proj-x", "step-x", "att-x2", "tok-x2"),
            AttemptPhase::Reserved,
        );
        assert!(
            matches!(
                registry.reserve(dup),
                Err(ReserveError::BlockedUncertain { .. })
            ),
            "a retry after a stale clean record must be blocked until reconciled"
        );
        let _ = std::fs::remove_dir_all(&dir);
        // Case 2 (control): takeover appended after the clean record.
        let dir = std::env::temp_dir().join("owned_process_fr4_takeover_after_clean_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        fr7_write_framed_record_json(&dir, clean);
        fr7_write_framed_record_json(&dir, uncertain);
        let registry = AttemptRegistry::new();
        let (restored, warnings) = registry.restore_blocked(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert_eq!(restored, 1, "a takeover after a clean record must block its key");
        assert!(registry.is_blocked("proj-x", "step-x"));
        let _ = std::fs::remove_dir_all(&dir);
        // Case 3 (control): a clean record alone, no takeover.
        let dir = std::env::temp_dir().join("owned_process_fr4_clean_alone_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        fr7_write_framed_record_json(&dir, clean);
        let registry = AttemptRegistry::new();
        let (restored, warnings) = registry.restore_blocked(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert_eq!(
            restored, 0,
            "a clean record with no takeover must not block its key"
        );
        assert!(!registry.is_blocked("proj-x", "step-x"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR4 P1.3 — a failed repair leaves the key blocked on
    // restart (fail-closed): the takeover appended its uncertain
    // record and then crashed (or its repair-append failed)
    // before any clean record could supersede it, so the durable
    // latest is uncertain and the restart must block the key.
    // This is the restart half of the failed-repair case; the
    // repair-append mechanism itself is covered by the takeover
    // tests (phase 2).
    #[test]
    fn fr4_failed_repair_leaves_key_blocked_on_restart() {
        let dir = std::env::temp_dir().join("owned_process_fr4_failed_repair_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let uncertain = r#"{"project_id":"proj-x","step_id":"step-x","attempt_id":"att-x","request_token":"tok-x","phase":"UncertainCleanup","disposition":"uncertain","reason":"takeover","publication_proof":"attempt:att-x","late_commit":false,"recorded_unix_secs":1700000000,"generation":1}"#;
        fr7_write_framed_record_json(&dir, uncertain);
        let registry = AttemptRegistry::new();
        let (restored, warnings) = registry.restore_blocked(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert_eq!(
            restored, 1,
            "an uncertain record left by a failed repair must block its key"
        );
        assert!(registry.is_blocked("proj-x", "step-x"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR4 P1.2 — a release is bound to the EXACT identity,
    // including the request token: a successor verified for one
    // token must not release a blocked attempt carrying another.
    // The successor is built by hand here (its fields are
    // private to the module, which the tests share); the store
    // holds an uncertain record for token T1 (the restored
    // blocked attempt) and a reconciled record for token T2.
    #[test]
    fn fr4_release_wrong_token_is_refused() {
        let dir = std::env::temp_dir().join("owned_process_fr4_wrong_token_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id_t1 = AttemptIdentity::new("proj-test", "step-test", "att-test-001", "tok-test-001");
        let id_t2 = AttemptIdentity::new("proj-test", "step-test", "att-test-001", "tok-other");
        // The reconciled record for T2 first, then the uncertain
        // record for T1: the latest for the attempt id is the
        // uncertain T1 record, so the key restores blocked as T1.
        append_attempt_record(
            &dir,
            &AttemptRecord::reconciled(&id_t2, &ReconciliationEvidence::verified("op: reconciled, proof row-9")),
        )
        .unwrap();
        append_attempt_record(
            &dir,
            &AttemptRecord::from_disposition(
                &id_t1,
                AttemptPhase::UncertainCleanup,
                &AttemptDisposition::Uncertain {
                    reason: "tree unproved".to_string(),
                    proof_reference: "attempt:att-test-001".to_string(),
                },
            ),
        )
        .unwrap();
        let (records, warnings) = load_attempt_records(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        let reconciled_record = records
            .iter()
            .find(|r| r.disposition == "reconciled")
            .expect("a reconciled record for T2");
        let reconciled_secs = reconciled_record.recorded_unix_secs;
        // FR5 P1.2: bind the successor to T2's exact record
        // (generation + digest), so the release reaches the
        // token check — the proof itself is valid, only the
        // token is wrong for the blocked T1 attempt.
        let reconciled_generation = reconciled_record.generation;
        let reconciled_digest = record_digest(reconciled_record);
        let registry = AttemptRegistry::new();
        let (restored, warnings) = registry.restore_blocked(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert_eq!(restored, 1, "the uncertain T1 record must block its key");
        assert!(registry.is_blocked("proj-test", "step-test"));
        // A successor bound to T2 (verified against its own
        // reconciled record) must not release the T1 attempt.
        let successor_t2 = ReconciliationSuccessor {
            project_id: "proj-test".to_string(),
            step_id: "step-test".to_string(),
            attempt_id: "att-test-001".to_string(),
            request_token: "tok-other".to_string(),
            reference: "op: reconciled, proof row-9".to_string(),
            record_path: dir.join("att-test-001.jsonl"),
            recorded_unix_secs: reconciled_secs,
            generation: reconciled_generation,
            record_digest: reconciled_digest,
            // FR6 P1.1: the successor binds the record's exact
            // typed evidence (the T2 record was written with
            // verified evidence); the proof itself is valid, only
            // the token is wrong for the blocked T1 attempt.
            evidence: ReconciliationEvidence::verified("op: reconciled, proof row-9"),
        };
        assert!(registry
            .release_blocked("proj-test", "step-test", "att-test-001", &successor_t2)
            .is_err());
        assert!(
            registry.is_blocked("proj-test", "step-test"),
            "a wrong-token release must leave the key blocked"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR4 P1.2 — a reconciliation successor is bound to the
    // registry's ONE canonical store: a successor verified
    // against a different directory must not release a blocked
    // attempt, even when that directory holds a matching
    // reconciled record for the exact identity. The successor is
    // built by hand (its fields are private to the module).
    #[test]
    fn fr4_release_from_wrong_store_is_refused() {
        let dir_a = std::env::temp_dir().join("owned_process_fr4_wrong_store_a");
        let dir_b = std::env::temp_dir().join("owned_process_fr4_wrong_store_b");
        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();
        let id = test_identity();
        // Store A: the uncertain record that blocks the key.
        append_attempt_record(
            &dir_a,
            &AttemptRecord::from_disposition(
                &id,
                AttemptPhase::UncertainCleanup,
                &AttemptDisposition::Uncertain {
                    reason: "tree unproved".to_string(),
                    proof_reference: "attempt:att-test-001".to_string(),
                },
            ),
        )
        .unwrap();
        // Store B: a matching reconciled record for the exact
        // identity — the trap a caller-selected directory sets.
        append_attempt_record(
            &dir_b,
            &AttemptRecord::reconciled(&id, &ReconciliationEvidence::verified("op: reconciled, proof row-9")),
        )
        .unwrap();
        let (records_b, _) = load_attempt_records(&dir_b);
        let reconciled_secs = records_b[0].recorded_unix_secs;
        // FR5 P1.2: bind the successor to B's exact record
        // (generation + digest), so the release reaches the
        // store check — the proof itself is valid, only the
        // store is wrong.
        let reconciled_generation = records_b[0].generation;
        let reconciled_digest = record_digest(&records_b[0]);
        let registry = AttemptRegistry::new();
        let (restored, warnings) = registry.restore_blocked(&dir_a);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert_eq!(restored, 1, "store A must block its key");
        assert!(registry.is_blocked("proj-test", "step-test"));
        let successor_b = ReconciliationSuccessor {
            project_id: "proj-test".to_string(),
            step_id: "step-test".to_string(),
            attempt_id: "att-test-001".to_string(),
            request_token: "tok-test-001".to_string(),
            reference: "op: reconciled, proof row-9".to_string(),
            record_path: dir_b.join("att-test-001.jsonl"),
            recorded_unix_secs: reconciled_secs,
            generation: reconciled_generation,
            record_digest: reconciled_digest,
            // FR6 P1.1: the successor binds the record's exact
            // typed evidence (the store-B record was written with
            // verified evidence); the proof itself is valid, only
            // the store is wrong.
            evidence: ReconciliationEvidence::verified("op: reconciled, proof row-9"),
        };
        assert!(registry
            .release_blocked("proj-test", "step-test", "att-test-001", &successor_b)
            .is_err());
        assert!(
            registry.is_blocked("proj-test", "step-test"),
            "a release from the wrong store must leave the key blocked"
        );
        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }

    // FR4 P1.2 — restore is bound to the registry's ONE canonical
    // store: once restored from store A, a restore from a
    // different store B is refused outright, and B's unresolved
    // records never block anything in this registry.
    #[test]
    fn fr4_restore_from_wrong_store_is_refused() {
        let dir_a = std::env::temp_dir().join("owned_process_fr4_restore_wrong_a");
        let dir_b = std::env::temp_dir().join("owned_process_fr4_restore_wrong_b");
        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();
        let id_a = AttemptIdentity::new("proj-a", "step-a", "att-a", "tok-a");
        append_attempt_record(
            &dir_a,
            &AttemptRecord::from_disposition(
                &id_a,
                AttemptPhase::UncertainCleanup,
                &AttemptDisposition::Uncertain {
                    reason: "tree unproved".to_string(),
                    proof_reference: "attempt:att-a".to_string(),
                },
            ),
        )
        .unwrap();
        let id_b = AttemptIdentity::new("proj-b", "step-b", "att-b", "tok-b");
        append_attempt_record(
            &dir_b,
            &AttemptRecord::from_disposition(
                &id_b,
                AttemptPhase::UncertainCleanup,
                &AttemptDisposition::Uncertain {
                    reason: "tree unproved".to_string(),
                    proof_reference: "attempt:att-b".to_string(),
                },
            ),
        )
        .unwrap();
        let registry = AttemptRegistry::new();
        let (restored, warnings) = registry.restore_blocked(&dir_a);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert_eq!(restored, 1, "store A must restore its key");
        assert!(registry.is_blocked("proj-a", "step-a"));
        // A restore from a different store is refused, not
        // applied: B's key stays unblocked in this registry.
        let (restored_b, warnings_b) = registry.restore_blocked(&dir_b);
        assert_eq!(
            restored_b, 0,
            "a restore from a different store must restore nothing"
        );
        assert!(
            warnings_b.iter().any(|w| w.contains("canonical store")),
            "the refusal must name the canonical store: {warnings_b:?}"
        );
        assert!(
            !registry.is_blocked("proj-b", "step-b"),
            "store B's records must never block anything in a registry bound to store A"
        );
        assert!(
            registry.is_blocked("proj-a", "step-a"),
            "the refusal must leave store A's block intact"
        );
        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }

    // ---- FR4 phase 2 (new APIs; cannot compile against the
    // unfixed head) ------------------------------------------------
    // These were written before the implementation (they name the
    // new APIs: bound launch permits, canonical-store binding,
    // generation-ordered terminal records) and are added with it;
    // the phase-1 evidence in
    // ~/workspace/fr4-874-red-before-evidence.md is their
    // red-before. The final battery verifies them green at the
    // fixed head.
    // ---------------------------------------------------------------------------

    // FR4 P1.1 — a permit is bound to the exact control
    // instance: B spawning with A's permit refuses, and FR5 the
    // refusal is typed and non-mutating — B keeps its Reserved
    // phase and no disposition, and A's own launch still works.
    #[test]
    fn fr4_two_distinct_controls_same_identity_permit_is_bound() {
        let expected = fr2_expected();
        let dir = std::env::temp_dir().join("owned_process_fr4_two_controls_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let registry = restored_registry_for_store(&dir);
        let a = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        a.set_record_dir(dir.clone());
        registry
            .reserve(Arc::clone(&a) as Arc<dyn AttemptControl>)
            .expect("reserve A");
        let permit = registry
            .issue_launch_permit(a.identity(), &expected)
            .expect("issue permit for A");
        // A second permit for A, issued upfront (a duplicate
        // issuance shares the gate): it proves the refused spawn
        // did not spend A's gate.
        let permit_a_again = registry
            .issue_launch_permit(a.identity(), &expected)
            .expect("re-issue permit for A");
        // B: a distinct control with the same identity.
        let b = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        assert_ne!(a.instance_id(), b.instance_id(), "two controls must differ");
        b.set_record_dir(dir.clone());
        let result = b.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit,
            Arc::new(NoRegistryProof),
            Some(&expected),
        );
        assert!(
            matches!(result, Err(SpawnRefusal::WrongInstance)),
            "refused spawn must return the typed refusal, got {result:?}"
        );
        assert!(
            b.disposition().is_none(),
            "B spawning with A's permit must refuse without installing a disposition: {:?}",
            b.disposition()
        );
        assert_eq!(
            b.phase(),
            AttemptPhase::Reserved,
            "the refused attempt must stay Reserved"
        );
        assert!(!b.spawned(), "B must never have spawned");
        // A's own launch still works (the prelaunch record is the
        // evidence the authorization passed).
        a.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit_a_again,
            Arc::new(NoRegistryProof),
            Some(&expected),
        ).expect("spawn proceeds");
        assert!(
            a.last_record_path().is_some(),
            "A's own launch must still proceed after B's refusal: {:?}",
            a.disposition()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR4 P1.1 — duplicate issuance shares one single-use gate:
    // the first consumption spends it, and a second permit (or a
    // replay of the first) cannot launch again.
    #[test]
    fn fr4_permit_replay_is_rejected() {
        let expected = fr2_expected();
        let registry = restored_registry("permit_replay");
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        registry
            .reserve(Arc::clone(&attempt) as Arc<dyn AttemptControl>)
            .expect("reserve");
        let first = registry
            .issue_launch_permit(attempt.identity(), &expected)
            .expect("first issue");
        let second = registry
            .issue_launch_permit(attempt.identity(), &expected)
            .expect("second issue");
        assert!(
            std::sync::Arc::ptr_eq(&first.gate, &second.gate),
            "a duplicate issuance must share the same single-use gate"
        );
        assert_eq!(
            first.gate.generation, second.gate.generation,
            "both permits carry the same reservation generation"
        );
        assert!(first.gate.try_consume(), "the first consumption must succeed");
        assert!(
            !second.gate.try_consume(),
            "a second permit for the same reservation must not consume the gate again"
        );
        assert!(
            !first.gate.try_consume(),
            "a replay of the first permit must not consume the gate again"
        );
    }

    // FR4 P1.1 — a stale permit after removal/re-registration:
    // removing A invalidates its permit, so it can never launch
    // B (the new reservation for the same identity). FR5: the
    // refusal is typed and non-mutating — B keeps its Reserved
    // phase and no disposition, and B's own permit still launches
    // it. The operative refusal here is WrongInstance (B is a
    // distinct control from A); the invalidated gate is a second,
    // redundant reason the permit cannot launch B.
    #[test]
    fn fr4_stale_permit_after_removal_is_rejected() {
        let expected = fr2_expected();
        let dir = std::env::temp_dir().join("owned_process_fr4_stale_permit_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let registry = restored_registry_for_store(&dir);
        let a = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        a.set_record_dir(dir.clone());
        registry
            .reserve(Arc::clone(&a) as Arc<dyn AttemptControl>)
            .expect("reserve A");
        let permit = registry
            .issue_launch_permit(a.identity(), &expected)
            .expect("issue permit for A");
        // A terminalizes and is removed: the permit is invalidated.
        {
            let mut st = a.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.phase = AttemptPhase::Reconciled;
        }
        assert!(registry.remove_if_terminal("proj-test", "step-test", "att-test-001"));
        assert!(
            !permit.gate.try_consume(),
            "a permit invalidated by removal must not consume"
        );
        // B re-registers the same identity (a new generation).
        let b = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        b.set_record_dir(dir.clone());
        registry
            .reserve(Arc::clone(&b) as Arc<dyn AttemptControl>)
            .expect("reserve B");
        // B's own permit, issued upfront (a fresh gate for the new
        // generation): it proves the refused stale permit did not
        // spend B's launch.
        let permit_b = registry
            .issue_launch_permit(b.identity(), &expected)
            .expect("issue permit for B");
        let result = b.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit,
            Arc::new(NoRegistryProof),
            Some(&expected),
        );
        assert!(
            matches!(result, Err(SpawnRefusal::WrongInstance)),
            "refused spawn must return the typed refusal, got {result:?}"
        );
        assert!(
            b.disposition().is_none(),
            "B spawning with A's stale permit must refuse without installing a disposition: {:?}",
            b.disposition()
        );
        assert_eq!(
            b.phase(),
            AttemptPhase::Reserved,
            "the refused attempt must stay Reserved"
        );
        assert!(!b.spawned(), "B must never have spawned");
        // B's own launch still works (the prelaunch record is the
        // evidence the authorization passed).
        b.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit_b,
            Arc::new(NoRegistryProof),
            Some(&expected),
        ).expect("spawn proceeds");
        assert!(
            b.last_record_path().is_some(),
            "B's own launch must still proceed after the refused stale permit: {:?}",
            b.disposition()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR4 P1.1 — a permit issued for one request token never
    // launches an attempt carrying another token, even when the
    // project/step/attempt all match. FR5: the refusal is typed
    // and non-mutating — B keeps its Reserved phase and no
    // disposition, and A's own launch still works.
    #[test]
    fn fr4_permit_wrong_request_token_is_rejected() {
        let expected = fr2_expected();
        let dir = std::env::temp_dir().join("owned_process_fr4_wrong_token_permit_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let registry = restored_registry_for_store(&dir);
        let a = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        a.set_record_dir(dir.clone());
        registry
            .reserve(Arc::clone(&a) as Arc<dyn AttemptControl>)
            .expect("reserve A");
        let permit = registry
            .issue_launch_permit(a.identity(), &expected)
            .expect("issue permit for A");
        // A second permit for A, issued upfront (a duplicate
        // issuance shares the gate): it proves the refused spawn
        // did not spend A's gate.
        let permit_a_again = registry
            .issue_launch_permit(a.identity(), &expected)
            .expect("re-issue permit for A");
        let b = OwnedAttempt::reserve(
            AttemptIdentity::new("proj-test", "step-test", "att-test-001", "tok-other"),
            Deadlines::for_tests(),
        );
        b.set_record_dir(dir.clone());
        let result = b.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit,
            Arc::new(NoRegistryProof),
            Some(&expected),
        );
        assert!(
            matches!(result, Err(SpawnRefusal::WrongIdentity)),
            "refused spawn must return the typed refusal, got {result:?}"
        );
        assert!(
            b.disposition().is_none(),
            "a spawn with a permit for another request token must refuse without installing a disposition: {:?}",
            b.disposition()
        );
        assert_eq!(
            b.phase(),
            AttemptPhase::Reserved,
            "the refused attempt must stay Reserved"
        );
        assert!(!b.spawned(), "B must never have spawned");
        // A's own launch still works (the prelaunch record is the
        // evidence the authorization passed).
        a.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit_a_again,
            Arc::new(NoRegistryProof),
            Some(&expected),
        ).expect("spawn proceeds");
        assert!(
            a.last_record_path().is_some(),
            "A's own launch must still proceed after the refused wrong-token permit: {:?}",
            a.disposition()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR4 P1.1 — a permit issued for one durable store never
    // launches an attempt whose record dir is another store.
    // FR5: the refusal is typed and non-mutating — the attempt
    // keeps its Reserved phase and no disposition, and the gate
    // is never spent by the refused spawn, so pointing the record
    // dir at the permit's store and spawning again works.
    #[test]
    fn fr4_permit_wrong_store_is_rejected() {
        let expected = fr2_expected();
        let dir_a = std::env::temp_dir().join("owned_process_fr4_permit_store_a");
        let dir_b = std::env::temp_dir().join("owned_process_fr4_permit_store_b");
        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();
        let registry = restored_registry_for_store(&dir_a);
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        attempt.set_record_dir(dir_b.clone());
        registry
            .reserve(Arc::clone(&attempt) as Arc<dyn AttemptControl>)
            .expect("reserve");
        let permit = registry
            .issue_launch_permit(attempt.identity(), &expected)
            .expect("issue permit");
        // A second permit, issued upfront (a duplicate issuance
        // shares the gate): it proves the refused spawn did not
        // spend the gate.
        let permit_again = registry
            .issue_launch_permit(attempt.identity(), &expected)
            .expect("re-issue permit");
        let result = attempt.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit,
            Arc::new(NoRegistryProof),
            Some(&expected),
        );
        assert!(
            matches!(result, Err(SpawnRefusal::WrongStore)),
            "refused spawn must return the typed refusal, got {result:?}"
        );
        assert!(
            attempt.disposition().is_none(),
            "a spawn whose record dir is not the permit's store must refuse without installing a disposition: {:?}",
            attempt.disposition()
        );
        assert_eq!(
            attempt.phase(),
            AttemptPhase::Reserved,
            "the refused attempt must stay Reserved"
        );
        assert!(!attempt.spawned(), "the attempt must never have spawned");
        // Pointing the record dir at the permit's store and
        // spawning with the unspent gate works (the prelaunch
        // record is the evidence the authorization passed).
        attempt.set_record_dir(dir_a.clone());
        attempt.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit_again,
            Arc::new(NoRegistryProof),
            Some(&expected),
        ).expect("spawn proceeds");
        assert!(
            attempt.last_record_path().is_some(),
            "the launch must proceed once the record dir matches the permit's store: {:?}",
            attempt.disposition()
        );
        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }

    // FR4 P1.1 — a permit with an expected output cannot be
    // spent without one: `spawn_with` with `expected: None`
    // refuses, so the synthesis storage gate cannot be bypassed.
    // FR5: the refusal is typed and non-mutating — the attempt
    // keeps its Reserved phase and no disposition, and the gate
    // is never spent by the refused spawn, so spawning with the
    // expected output still works.
    #[test]
    fn fr4_spawn_with_missing_expected_is_rejected() {
        let expected = fr2_expected();
        let dir = std::env::temp_dir().join("owned_process_fr4_missing_expected_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let registry = restored_registry_for_store(&dir);
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        attempt.set_record_dir(dir.clone());
        registry
            .reserve(Arc::clone(&attempt) as Arc<dyn AttemptControl>)
            .expect("reserve");
        let permit = registry
            .issue_launch_permit(attempt.identity(), &expected)
            .expect("issue permit");
        // A second permit, issued upfront (a duplicate issuance
        // shares the gate): it proves the refused spawn did not
        // spend the gate.
        let permit_again = registry
            .issue_launch_permit(attempt.identity(), &expected)
            .expect("re-issue permit");
        let result = attempt.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit,
            Arc::new(NoRegistryProof),
            None,
        );
        assert!(
            matches!(result, Err(SpawnRefusal::MissingExpected)),
            "refused spawn must return the typed refusal, got {result:?}"
        );
        assert!(
            attempt.disposition().is_none(),
            "a permit spawn without an expected output must refuse without installing a disposition: {:?}",
            attempt.disposition()
        );
        assert_eq!(
            attempt.phase(),
            AttemptPhase::Reserved,
            "the refused attempt must stay Reserved"
        );
        assert!(!attempt.spawned(), "the attempt must never have spawned");
        // Spawning with the expected output still works (the
        // prelaunch record is the evidence the authorization
        // passed).
        attempt.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit_again,
            Arc::new(NoRegistryProof),
            Some(&expected),
        ).expect("spawn proceeds");
        assert!(
            attempt.last_record_path().is_some(),
            "the launch must proceed once the expected output is supplied: {:?}",
            attempt.disposition()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR4 P1.1 — a permit bound to one expected output never
    // launches with a different one. FR5: the refusal is typed
    // and non-mutating — the attempt keeps its Reserved phase
    // and no disposition, and the gate is never spent by the
    // refused spawn, so spawning with the bound expected output
    // still works.
    #[test]
    fn fr4_spawn_with_mismatched_expected_is_rejected() {
        let expected = fr2_expected();
        let other = ExpectedOutput {
            output_path: PathBuf::from("/tmp/fr4-other.bin"),
            sha256: String::new(),
            presenter_id: "tyler".to_string(),
            kind: "pptx_step".to_string(),
        };
        let dir = std::env::temp_dir().join("owned_process_fr4_mismatch_expected_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let registry = restored_registry_for_store(&dir);
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        attempt.set_record_dir(dir.clone());
        registry
            .reserve(Arc::clone(&attempt) as Arc<dyn AttemptControl>)
            .expect("reserve");
        let permit = registry
            .issue_launch_permit(attempt.identity(), &expected)
            .expect("issue permit");
        // A second permit, issued upfront (a duplicate issuance
        // shares the gate): it proves the refused spawn did not
        // spend the gate.
        let permit_again = registry
            .issue_launch_permit(attempt.identity(), &expected)
            .expect("re-issue permit");
        let result = attempt.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit,
            Arc::new(NoRegistryProof),
            Some(&other),
        );
        assert!(
            matches!(result, Err(SpawnRefusal::WrongExpected)),
            "refused spawn must return the typed refusal, got {result:?}"
        );
        assert!(
            attempt.disposition().is_none(),
            "a permit spawn with a mismatched expected output must refuse without installing a disposition: {:?}",
            attempt.disposition()
        );
        assert_eq!(
            attempt.phase(),
            AttemptPhase::Reserved,
            "the refused attempt must stay Reserved"
        );
        assert!(!attempt.spawned(), "the attempt must never have spawned");
        // Spawning with the bound expected output still works
        // (the prelaunch record is the evidence the authorization
        // passed).
        attempt.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit_again,
            Arc::new(NoRegistryProof),
            Some(&expected),
        ).expect("spawn proceeds");
        assert!(
            attempt.last_record_path().is_some(),
            "the launch must proceed with the bound expected output: {:?}",
            attempt.disposition()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR4 P1.1 — the non-synthesis convenience is not an actual
    // synthesis path: once an expected output is bound at permit
    // issuance, the attempt must spawn through its permit. FR5:
    // the refusal is typed and non-mutating — the attempt keeps
    // its Reserved phase and no disposition, and spawning through
    // the permit still works.
    #[test]
    fn fr4_convenience_spawn_refuses_permit_issued_attempt() {
        let expected = fr2_expected();
        let dir = std::env::temp_dir().join("owned_process_fr4_convenience_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let registry = restored_registry_for_store(&dir);
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        attempt.set_record_dir(dir.clone());
        registry
            .reserve(Arc::clone(&attempt) as Arc<dyn AttemptControl>)
            .expect("reserve");
        let permit = registry
            .issue_launch_permit(attempt.identity(), &expected)
            .expect("issue permit");
        let result = attempt.spawn(LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]));
        assert!(
            matches!(result, Err(SpawnRefusal::PermitRequired)),
            "refused spawn must return the typed refusal, got {result:?}"
        );
        assert!(
            attempt.disposition().is_none(),
            "a convenience spawn of a permit-issued attempt must refuse without installing a disposition: {:?}",
            attempt.disposition()
        );
        assert_eq!(
            attempt.phase(),
            AttemptPhase::Reserved,
            "the refused attempt must stay Reserved"
        );
        assert!(!attempt.spawned(), "the attempt must never have spawned");
        // Spawning through the permit still works (the prelaunch
        // record is the evidence the authorization passed).
        attempt.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit,
            Arc::new(NoRegistryProof),
            Some(&expected),
        ).expect("spawn proceeds");
        assert!(
            attempt.last_record_path().is_some(),
            "the launch must proceed through the permit after the refused convenience spawn: {:?}",
            attempt.disposition()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR4 P1.1 — shutdown invalidates outstanding permits: a
    // permit issued before the shutdown can never launch after
    // it, and no new permit is issued for a closing registry.
    #[test]
    fn fr4_shutdown_invalidates_outstanding_permits() {
        let expected = fr2_expected();
        let registry = restored_registry("shutdown_permits");
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        registry
            .reserve(Arc::clone(&attempt) as Arc<dyn AttemptControl>)
            .expect("reserve");
        let permit = registry
            .issue_launch_permit(attempt.identity(), &expected)
            .expect("issue permit");
        let out = registry.request_shutdown_all(Duration::from_secs(5));
        assert_eq!(out.len(), 1, "shutdown must report the attempt");
        assert!(
            !permit.gate.try_consume(),
            "a permit invalidated by shutdown must not consume"
        );
        assert!(matches!(
            registry.issue_launch_permit(attempt.identity(), &expected),
            Err(ReserveError::ShutdownInProgress)
        ));
    }

    // FR4 P1.1 — the production path for a pre-spawn finalize:
    // the expected output bound at permit issuance is the
    // authority, so a never-spawned attempt reconciles against
    // it (late success on confirmation, Failed on denial,
    // Uncertain on unresolved intent).
    #[test]
    fn fr4_prespawn_finalize_via_issued_permit() {
        let expected = fr2_expected();
        let dir = std::env::temp_dir().join("owned_process_fr4_prespawn_permit_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for (reconciler, want) in [
            (
                Arc::new(Fr2ConfirmReconciler) as Arc<dyn PublicationReconciler>,
                "Succeeded",
            ),
            (
                Arc::new(Fr2DenyReconciler) as Arc<dyn PublicationReconciler>,
                "Failed",
            ),
            (
                Arc::new(NoRegistryProof) as Arc<dyn PublicationReconciler>,
                "Uncertain",
            ),
        ] {
            let registry = restored_registry_for_store(&dir);
            let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
            attempt.set_record_dir(dir.clone());
            registry
                .reserve(Arc::clone(&attempt) as Arc<dyn AttemptControl>)
                .expect("reserve");
            let _permit = registry
                .issue_launch_permit(attempt.identity(), &expected)
                .expect("issue permit");
            let disp = attempt.finalize(Arc::clone(&reconciler), Some(&expected));
            match want {
                "Succeeded" => assert!(
                    matches!(
                        disp,
                        AttemptDisposition::Succeeded {
                            late_commit: true,
                            ..
                        }
                    ),
                    "a pre-spawn finalize with a confirming reconciler must be a late success, got {disp:?}"
                ),
                "Failed" => assert!(
                    matches!(disp, AttemptDisposition::Failed { .. }),
                    "a pre-spawn finalize with a denial keeps the Failed, got {disp:?}"
                ),
                _ => assert!(
                    matches!(disp, AttemptDisposition::Uncertain { .. }),
                    "a pre-spawn finalize with unresolved intent must hold Uncertain, got {disp:?}"
                ),
            }
            // The key is free again after the finalize — except
            // for the unresolved-intent case, which correctly
            // stays blocked in UncertainCleanup (its key is NOT
            // free; remove_if_terminal only accepts Reconciled).
            // Remove the terminal attempt so the next iteration
            // can reserve the same key.
            if want == "Uncertain" {
                assert!(
                    registry.is_blocked("proj-test", "step-test"),
                    "an unresolved pre-spawn finalize must leave its key blocked"
                );
            } else {
                assert!(registry.remove_if_terminal("proj-test", "step-test", "att-test-001"));
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR4 P1.2 — verification reads the registry's ONE canonical
    // store: a reconciled record in another directory never
    // verifies, even for the exact identity and reference.
    #[test]
    fn fr4_verify_uses_canonical_store() {
        let dir_a = std::env::temp_dir().join("owned_process_fr4_verify_store_a");
        let dir_b = std::env::temp_dir().join("owned_process_fr4_verify_store_b");
        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();
        let id = test_identity();
        append_attempt_record(
            &dir_a,
            &AttemptRecord::from_disposition(
                &id,
                AttemptPhase::UncertainCleanup,
                &AttemptDisposition::Uncertain {
                    reason: "tree unproved".to_string(),
                    proof_reference: "attempt:att-test-001".to_string(),
                },
            ),
        )
        .unwrap();
        append_reconciled_record(&dir_b, &id, &ReconciliationEvidence::verified("op: reconciled, proof row-9"))
            .expect("append reconciled record in store B");
        let registry = AttemptRegistry::new();
        let (restored, warnings) = registry.restore_blocked(&dir_a);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert_eq!(restored, 1, "store A must block its key");
        assert!(registry
            .verify_reconciliation_successor(&id, "op: reconciled, proof row-9")
            .is_err());
        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }

    // FR4 P1.2 — a release waits for the launch/finalizer
    // workers to settle, not just for the terminal-installer
    // flag: an attempt whose disposition is installed but whose
    // finalize still owns the transition is not settled.
    #[test]
    fn fr4_release_requires_settled_workers() {
        let dir = std::env::temp_dir().join("owned_process_fr4_settled_workers_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let registry = restored_registry_for_store(&dir);
        let attempt = OwnedAttempt::reserve(id.clone(), Deadlines::for_tests());
        attempt.set_record_dir(dir.clone());
        registry
            .reserve(Arc::clone(&attempt) as Arc<dyn AttemptControl>)
            .expect("reserve");
        // A blocked attempt whose finalize still owns the
        // transition: disposition installed, terminal phase, but
        // not settled.
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.disposition = Some(AttemptDisposition::Uncertain {
                reason: "tree unproved".to_string(),
                proof_reference: "attempt:att-test-001".to_string(),
            });
            st.phase = AttemptPhase::UncertainCleanup;
            st.terminal_installing = false;
            st.finalizing = true;
        }
        append_reconciled_record(&dir, &id, &ReconciliationEvidence::verified("op: reconciled, proof row-9"))
            .expect("append reconciled record");
        let successor = registry
            .verify_reconciliation_successor(&id, "op: reconciled, proof row-9")
            .expect("verify successor");
        assert!(registry
            .release_blocked("proj-test", "step-test", "att-test-001", &successor)
            .is_err());
        // Once the finalize releases the transition, the same
        // successor releases it.
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.finalizing = false;
        }
        assert_eq!(
            registry
                .release_blocked("proj-test", "step-test", "att-test-001", &successor)
                .expect("release once settled"),
            true
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR4 P1.3 — the generation orders a takeover over a stale
    // clean record, whatever the file order: both orders block
    // the key on restart (phase-2 version, using the record
    // builder; the phase-1 raw-JSON test covers the same
    // behavior through the public API).
    #[test]
    fn fr4_generation_orders_takeover_over_stale_clean() {
        for (tag, order) in [
            ("stale-first", true),
            ("takeover-first", false),
        ] {
            let dir = std::env::temp_dir()
                .join(format!("owned_process_fr4_gen_order_{tag}"));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let id = AttemptIdentity::new("proj-x", "step-x", "att-x", "tok-x");
            let uncertain = AttemptRecord::from_disposition(
                &id,
                AttemptPhase::UncertainCleanup,
                &AttemptDisposition::Uncertain {
                    reason: "takeover".to_string(),
                    proof_reference: "attempt:att-x".to_string(),
                },
            )
            .with_generation(1);
            let clean = AttemptRecord::from_disposition(
                &id,
                AttemptPhase::Reconciled,
                &AttemptDisposition::Succeeded {
                    exit_code: 0,
                    result_frame: String::new(),
                    publication_proof: "registry:row-1".to_string(),
                    late_commit: false,
                },
            )
            .with_generation(0);
            let (first, second) = if order {
                (uncertain, clean)
            } else {
                (clean, uncertain)
            };
            append_attempt_record(&dir, &first).unwrap();
            append_attempt_record(&dir, &second).unwrap();
            let registry = AttemptRegistry::new();
            let (restored, warnings) = registry.restore_blocked(&dir);
            assert!(warnings.is_empty(), "no warnings: {warnings:?}");
            assert_eq!(
                restored, 1,
                "{tag}: the takeover's generation-1 record must block its key"
            );
            assert!(registry.is_blocked("proj-x", "step-x"));
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    // FR4 P1.3 — the takeover's repair restores the durable
    // latest to the installed disposition: a clean disposition
    // already published, with a higher-generation uncertain
    // record already in the file (a takeover that appended but
    // never published), is repair-appended with a generation
    // above the store's maximum, so the restart loader reads
    // the installed disposition.
    #[test]
    fn fr4_takeover_repair_restores_clean_latest() {
        let dir = std::env::temp_dir().join("owned_process_fr4_takeover_repair_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let clean = AttemptDisposition::Succeeded {
            exit_code: 0,
            result_frame: String::new(),
            publication_proof: "registry:row-1".to_string(),
            late_commit: false,
        };
        append_attempt_record(
            &dir,
            &AttemptRecord::from_disposition(&id, AttemptPhase::Reconciled, &clean)
                .with_generation(0),
        )
        .unwrap();
        append_attempt_record(
            &dir,
            &AttemptRecord::from_disposition(
                &id,
                AttemptPhase::UncertainCleanup,
                &AttemptDisposition::Uncertain {
                    reason: "takeover".to_string(),
                    proof_reference: "attempt:att-test-001".to_string(),
                },
            )
            .with_generation(1),
        )
        .unwrap();
        let attempt = OwnedAttempt::reserve(id.clone(), Deadlines::for_tests());
        attempt.set_record_dir(dir.clone());
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.disposition = Some(clean.clone());
            st.phase = AttemptPhase::Reconciled;
        }
        let returned = takeover_blocking(&attempt, "test repair");
        assert!(
            matches!(returned, AttemptDisposition::Succeeded { .. }),
            "the takeover must return the installed clean disposition, got {returned:?}"
        );
        let (records, warnings) = load_attempt_records(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        let latest = records
            .iter()
            .max_by_key(|r| r.generation)
            .expect("records exist");
        assert_eq!(
            latest.disposition, "succeeded",
            "the repair must make the durable latest the installed clean disposition: {records:?}"
        );
        assert!(
            latest.generation > 1,
            "the repair generation must exceed the takeover's generation 1, got {}",
            latest.generation
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR4 P1.3 — a failed repair is recorded and the installed
    // disposition is still returned: the record directory is a
    // file (every append fails), so the takeover cannot repair
    // the durable state, but it must not lose the installed
    // disposition — and the failure must be visible for
    // inspection.
    #[test]
    fn fr4_takeover_failed_repair_is_recorded() {
        let file = std::env::temp_dir().join("owned_process_fr4_failed_repair_file");
        let _ = std::fs::remove_file(&file);
        std::fs::write(&file, b"not a directory").unwrap();
        let id = test_identity();
        let clean = AttemptDisposition::Succeeded {
            exit_code: 0,
            result_frame: String::new(),
            publication_proof: "registry:row-1".to_string(),
            late_commit: false,
        };
        let attempt = OwnedAttempt::reserve(id.clone(), Deadlines::for_tests());
        attempt.set_record_dir(file.clone());
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.disposition = Some(clean.clone());
            st.phase = AttemptPhase::Reconciled;
        }
        let returned = takeover_blocking(&attempt, "test failed repair");
        assert!(
            matches!(returned, AttemptDisposition::Succeeded { .. }),
            "the takeover must return the installed clean disposition, got {returned:?}"
        );
        assert!(
            attempt.last_record_error().is_some(),
            "a failed repair must be recorded, got {:?}",
            attempt.last_record_error()
        );
        let _ = std::fs::remove_file(&file);
    }

    // ------------------------------------------------------------------
    // FR5 helpers
    // ------------------------------------------------------------------

    /// Write one framed + committed record directly to a store
    /// file (FR7 P1.3): the test-side equivalent of a durable
    /// append, for tests that place history without running the
    /// installer. The frame carries the record's digest; the
    /// commit line certifies it.
    fn fr7_write_framed_record(dir: &Path, record: &AttemptRecord) {
        let digest = record_digest(record);
        let frame = FramedRecord {
            v: 1,
            sha256: digest.clone(),
            record: record.clone(),
        };
        let frame_line = serde_json::to_string(&frame).unwrap();
        let commit_line = serde_json::to_string(&FramedCommit {
            v: 1,
            commit: digest,
        })
        .unwrap();
        let path = dir.join(format!("{}.jsonl", record.attempt_id));
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .unwrap();
        writeln!(file, "{frame_line}").unwrap();
        writeln!(file, "{commit_line}").unwrap();
        file.sync_all().unwrap();
    }

    /// Write one record parsed from its raw JSON (FR7 P1.3):
    /// for the FR3/FR4 tests that place history as literal JSON.
    /// The record is framed + committed, so it loads as a
    /// certified record.
    fn fr7_write_framed_record_json(dir: &Path, record_json: &str) {
        let record: AttemptRecord = serde_json::from_str(record_json).unwrap();
        fr7_write_framed_record(dir, &record);
    }

    /// A test-only record-append fault for one store, cleared on
    /// drop. `set_fault` replaces the fault mid-test: an append
    /// that already read its copy is unaffected, so changing it
    /// only affects appends that start after the change.
    struct AppendFaultGuard {
        dir: PathBuf,
    }

    impl AppendFaultGuard {
        fn set(dir: &Path, delay_ms: u64, fail: bool) -> Self {
            test_append_fault_set(dir, delay_ms, fail);
            Self {
                dir: dir.to_path_buf(),
            }
        }

        fn set_fault(&self, delay_ms: u64, fail: bool) {
            test_append_fault_set(&self.dir, delay_ms, fail);
        }

        /// Wait until an append for this store is inside its
        /// delay (the barrier). Panics on timeout instead of
        /// hanging the suite. The bound is generous on purpose:
        /// under the full parallel workspace run on real
        /// hardware the installer thread can be starved of CPU
        /// for seconds before it reaches the append (the FR11
        /// battery lost fr6_timeout this way at 5 s) — the
        /// test's real bound is the takeover's 1000 ms budget
        /// below, not this entry wait.
        fn wait_entered(&self) {
            let start = std::time::Instant::now();
            loop {
                if test_append_fault_entered(&self.dir) {
                    return;
                }
                if start.elapsed() > std::time::Duration::from_secs(30) {
                    panic!(
                        "timed out waiting for the record append to enter its delay for {}",
                        self.dir.display()
                    );
                }
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        }
    }

    impl Drop for AppendFaultGuard {
        fn drop(&mut self) {
            test_append_fault_clear(&self.dir);
        }
    }

    /// Claim the takeover while holding the store guard (test-only):
    /// acquires the guard BLOCKING (waits out any stalled append),
    /// then runs the locked claim. For direct-takeover tests that
    /// need the claim to land (not the bounded Pending return):
    /// the bounded public takeover can starve under the parallel
    /// suite when the lock is hot, because its 250 ms window keeps
    /// expiring inside another test's stall while the gaps between
    /// stalls are only milliseconds. The claim behavior itself is
    /// identical — this only changes the acquisition, which the
    /// FR6 Pending tests cover separately.
    fn takeover_blocking(attempt: &OwnedAttempt, reason: &str) -> AttemptDisposition {
        let record_dir = {
            attempt
                .inner
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .record_dir
                .clone()
        };
        // FR7 P1.1: a lock failure is a typed error — the claim
        // cannot run without the store guard. Record the failure
        // and return the installed disposition (the repair is
        // skipped, as in `abort_superseded_install`'s error arm);
        // with nothing installed, return an unpublished
        // Uncertain (return-only, never written).
        let _guard = match record_store_lock_for(record_dir.as_deref()) {
            Ok(guard) => guard,
            Err(e) => {
                let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
                st.last_record_error = Some(format!("takeover lock failed: {e}"));
                return st
                    .disposition
                    .clone()
                    .unwrap_or_else(|| attempt.uncertain(&format!("takeover lock failed: {e}")));
            }
        };
        attempt.install_uncertain_takeover_locked(reason)
    }

    /// A blocked attempt in a fresh registry bound to `dir`:
    /// reserved, record dir set, disposition installed as
    /// `UncertainCleanup` (the state a waiter leaves behind).
    /// Returns `(registry, attempt)`.
    fn blocked_attempt_in_store(dir: &Path) -> (AttemptRegistry, Arc<OwnedAttempt>) {
        let registry = restored_registry_for_store(dir);
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        attempt.set_record_dir(dir.to_path_buf());
        registry
            .reserve(Arc::clone(&attempt) as Arc<dyn AttemptControl>)
            .expect("reserve blocked attempt");
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.disposition = Some(AttemptDisposition::Uncertain {
                reason: "tree unproved".to_string(),
                proof_reference: "attempt:att-test-001".to_string(),
            });
            st.phase = AttemptPhase::UncertainCleanup;
            st.terminal_installing = false;
            st.finalizing = false;
        }
        (registry, attempt)
    }

    // FR5 P1.1 — a duplicate permit while the first child is
    // running must be a refusal, not a mutation: the running
    // attempt keeps its phase and disposition, and the refusal
    // never installs a terminal failure over the legitimate
    // child. State-level: this platform cannot launch a real
    // child, so the Running phase is set directly and the gate
    // is pre-consumed to simulate the first spawn. The real-child
    // case is covered by the W11 battery on Windows.
    #[test]
    fn fr5_duplicate_permit_while_child_running_refuses_without_mutation() {
        let expected = fr2_expected();
        let dir = std::env::temp_dir().join("owned_process_fr5_dup_running_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let registry = restored_registry_for_store(&dir);
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        attempt.set_record_dir(dir.clone());
        registry
            .reserve(Arc::clone(&attempt) as Arc<dyn AttemptControl>)
            .expect("reserve");
        let first = registry
            .issue_launch_permit(attempt.identity(), &expected)
            .expect("issue first permit");
        let second = registry
            .issue_launch_permit(attempt.identity(), &expected)
            .expect("issue second permit");
        assert!(
            std::sync::Arc::ptr_eq(&first.gate, &second.gate),
            "a duplicate issuance must share the same single-use gate"
        );
        // Simulate the first spawn: the gate is consumed and the
        // child is running.
        assert!(first.gate.try_consume(), "the first consumption must succeed");
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.phase = AttemptPhase::Running;
        }
        let result = attempt.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            second,
            Arc::new(NoRegistryProof),
            Some(&expected),
        );
        assert!(
            matches!(result, Err(SpawnRefusal::NotSpawnable { phase: AttemptPhase::Running })),
            "refused spawn must return the typed refusal, got {result:?}"
        );
        assert!(
            attempt.disposition().is_none(),
            "a refused duplicate permit must not install any disposition: {:?}",
            attempt.disposition()
        );
        assert_eq!(
            attempt.phase(),
            AttemptPhase::Running,
            "the running attempt must stay Running after a refused duplicate permit"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR5 P1.1 — the same refusal during Launching: a second
    // invocation while the first launch is still in flight must
    // not terminalize the attempt.
    #[test]
    fn fr5_duplicate_permit_during_launching_refuses_without_mutation() {
        let expected = fr2_expected();
        let dir = std::env::temp_dir().join("owned_process_fr5_dup_launching_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let registry = restored_registry_for_store(&dir);
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        attempt.set_record_dir(dir.clone());
        registry
            .reserve(Arc::clone(&attempt) as Arc<dyn AttemptControl>)
            .expect("reserve");
        let first = registry
            .issue_launch_permit(attempt.identity(), &expected)
            .expect("issue first permit");
        let second = registry
            .issue_launch_permit(attempt.identity(), &expected)
            .expect("issue second permit");
        assert!(first.gate.try_consume(), "the first consumption must succeed");
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.phase = AttemptPhase::Launching;
        }
        let result = attempt.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            second,
            Arc::new(NoRegistryProof),
            Some(&expected),
        );
        assert!(
            matches!(result, Err(SpawnRefusal::NotSpawnable { phase: AttemptPhase::Launching })),
            "refused spawn must return the typed refusal, got {result:?}"
        );
        assert!(
            attempt.disposition().is_none(),
            "a refused duplicate permit must not install any disposition: {:?}",
            attempt.disposition()
        );
        assert_eq!(
            attempt.phase(),
            AttemptPhase::Launching,
            "the launching attempt must stay Launching after a refused duplicate permit"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR5 P1.1 — a wrong permit against an active control must
    // be a refusal, not a mutation: the running control keeps
    // its phase and disposition, and the other attempt's permit
    // stays live so its own launch still works.
    #[test]
    fn fr5_wrong_permit_against_running_control_refuses_without_mutation() {
        let expected = fr2_expected();
        let dir = std::env::temp_dir().join("owned_process_fr5_wrong_running_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let registry = restored_registry_for_store(&dir);
        let a = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        a.set_record_dir(dir.clone());
        registry
            .reserve(Arc::clone(&a) as Arc<dyn AttemptControl>)
            .expect("reserve A");
        let _permit_a = registry
            .issue_launch_permit(a.identity(), &expected)
            .expect("issue permit for A");
        // B: a distinct attempt (a different key) with its own
        // permit.
        let b = OwnedAttempt::reserve(
            AttemptIdentity::new("proj-test", "step-other", "att-other", "tok-other"),
            Deadlines::for_tests(),
        );
        b.set_record_dir(dir.clone());
        registry
            .reserve(Arc::clone(&b) as Arc<dyn AttemptControl>)
            .expect("reserve B");
        let permit_b = registry
            .issue_launch_permit(b.identity(), &expected)
            .expect("issue permit for B");
        // A is running (state-level: no real child on this
        // platform).
        {
            let mut st = a.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.phase = AttemptPhase::Running;
        }
        let result = a.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit_b,
            Arc::new(NoRegistryProof),
            Some(&expected),
        );
        assert!(
            matches!(result, Err(SpawnRefusal::NotSpawnable { phase: AttemptPhase::Running })),
            "refused spawn must return the typed refusal, got {result:?}"
        );
        assert!(
            a.disposition().is_none(),
            "a refused wrong permit must not install any disposition on the running control: {:?}",
            a.disposition()
        );
        assert_eq!(
            a.phase(),
            AttemptPhase::Running,
            "the running control must stay Running after a refused wrong permit"
        );
        // B's permit was never spent by A's refusal: a duplicate
        // issuance for B still launches it (the prelaunch record
        // is the evidence the authorization passed).
        let permit_b2 = registry
            .issue_launch_permit(b.identity(), &expected)
            .expect("re-issue permit for B");
        b.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit_b2,
            Arc::new(NoRegistryProof),
            Some(&expected),
        ).expect("spawn proceeds");
        assert!(
            b.last_record_path().is_some(),
            "B's own launch must still proceed after A's refusal: {:?}",
            b.disposition()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR5 P1.1 — shutdown after consumption, before launch: a
    // spawn with the invalidated permit must refuse without
    // overwriting the Cancelled disposition the shutdown
    // installed. (Guard: the old code's `set_terminal` is already
    // a no-op on a terminal attempt, so this passes before the
    // fix too; it pins the contract.)
    #[test]
    fn fr5_shutdown_after_consumption_before_launch_refuses_without_mutation() {
        let expected = fr2_expected();
        let registry = restored_registry("shutdown_refusal_fr5");
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        registry
            .reserve(Arc::clone(&attempt) as Arc<dyn AttemptControl>)
            .expect("reserve");
        let permit = registry
            .issue_launch_permit(attempt.identity(), &expected)
            .expect("issue permit");
        let out = registry.request_shutdown_all(Duration::from_secs(5));
        assert_eq!(out.len(), 1, "shutdown must report the attempt");
        assert!(
            matches!(
                attempt.disposition(),
                Some(AttemptDisposition::Cancelled { .. })
            ),
            "the shutdown must have installed Cancelled: {:?}",
            attempt.disposition()
        );
        let result = attempt.spawn_with(
            LaunchSpec::new(PathBuf::from("/abs/helper.exe"), vec![]),
            permit,
            Arc::new(NoRegistryProof),
            Some(&expected),
        );
        assert!(
            matches!(result, Err(SpawnRefusal::NotSpawnable { phase: AttemptPhase::Reconciled })),
            "refused spawn must return the typed refusal, got {result:?}"
        );
        assert!(
            matches!(
                attempt.disposition(),
                Some(AttemptDisposition::Cancelled { .. })
            ),
            "a refused spawn after shutdown must leave Cancelled alone: {:?}",
            attempt.disposition()
        );
        assert!(!attempt.spawned(), "the attempt must never have spawned");
    }

    // FR5 P1.2 — a same-second, same-reference replacement binds
    // to the latest generation: two reconciled records with the
    // same reference and the same second, at different
    // generations, are distinguished only by generation and
    // record digest. A successor verified against the older one
    // must fail the release once the newer one lands.
    #[test]
    fn fr5_same_second_same_reference_replacement_binds_latest() {
        let dir = std::env::temp_dir().join("owned_process_fr5_same_second_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let (registry, _attempt) = blocked_attempt_in_store(&dir);
        // The first reconciled record, generation 0, second 1000000.
        let mut first = AttemptRecord::reconciled(&id, &ReconciliationEvidence::verified("op: reconciled, proof row-9"));
        first.recorded_unix_secs = 1_000_000;
        first.generation = 0;
        append_attempt_record(&dir, &first).unwrap();
        let successor = registry
            .verify_reconciliation_successor(&id, "op: reconciled, proof row-9")
            .expect("verify first successor");
        // The replacement: same reference, same second, higher
        // generation (a re-reconciliation).
        let mut second = AttemptRecord::reconciled(&id, &ReconciliationEvidence::verified("op: reconciled, proof row-9"));
        second.recorded_unix_secs = 1_000_000;
        second.generation = 1;
        append_attempt_record(&dir, &second).unwrap();
        assert!(
            registry
                .release_blocked("proj-test", "step-test", "att-test-001", &successor)
                .is_err(),
            "a successor bound to the older same-second record must fail once the replacement lands"
        );
        assert!(
            registry.is_blocked("proj-test", "step-test"),
            "the key must stay blocked after a refused stale release"
        );
        // A fresh verify against the latest releases it.
        let fresh = registry
            .verify_reconciliation_successor(&id, "op: reconciled, proof row-9")
            .expect("re-verify against the latest");
        assert_eq!(
            registry
                .release_blocked("proj-test", "step-test", "att-test-001", &fresh)
                .expect("release with the fresh successor"),
            true
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR5 P1.2 — a concurrent direct append and release are
    // serialized by the shared store lock: the release runs
    // while an operator append is in flight (stalled by the
    // delay seam) and must fail, because the successor is no
    // longer the latest once the append lands.
    #[test]
    fn fr5_concurrent_direct_append_and_release_is_serialized() {
        let dir = std::env::temp_dir().join("owned_process_fr5_concurrent_release_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let (registry, _attempt) = blocked_attempt_in_store(&dir);
        append_reconciled_record(&dir, &id, &ReconciliationEvidence::verified("op: reconciled, proof row-9"))
            .expect("append reconciled record");
        let successor = registry
            .verify_reconciliation_successor(&id, "op: reconciled, proof row-9")
            .expect("verify successor");
        // A newer reconciled record is appended concurrently; its
        // append is stalled by the delay seam, so the release runs
        // strictly while the append is in flight.
        let guard = AppendFaultGuard::set(&dir, 500, false);
        let dir2 = dir.clone();
        let id2 = id.clone();
        let appender = std::thread::spawn(move || {
            append_reconciled_record(&dir2, &id2, &ReconciliationEvidence::verified("op: reconciled, proof row-9"))
        });
        guard.wait_entered();
        let released = registry.release_blocked(
            "proj-test",
            "step-test",
            "att-test-001",
            &successor,
        );
        assert!(
            released.is_err(),
            "a release racing a newer record must fail: {released:?}"
        );
        assert!(
            registry.is_blocked("proj-test", "step-test"),
            "the key must stay blocked after a refused racing release"
        );
        let appended = appender.join().expect("appender joins");
        assert!(
            appended.is_ok(),
            "the concurrent append must land: {appended:?}"
        );
        drop(guard);
        // A fresh verify against the new latest releases it.
        let fresh = registry
            .verify_reconciliation_successor(&id, "op: reconciled, proof row-9")
            .expect("re-verify against the latest");
        assert_eq!(
            registry
                .release_blocked("proj-test", "step-test", "att-test-001", &fresh)
                .expect("release with the fresh successor"),
            true
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR5 P1.2 — the same release, with no append in flight,
    // stays valid: a release that verified and released before
    // the newer record lands is not retroactively wrong, and the
    // store's latest is still a reconciled record.
    #[test]
    fn fr5_release_before_concurrent_append_stays_valid() {
        let dir = std::env::temp_dir().join("owned_process_fr5_release_first_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let (registry, _attempt) = blocked_attempt_in_store(&dir);
        append_reconciled_record(&dir, &id, &ReconciliationEvidence::verified("op: reconciled, proof row-9"))
            .expect("append reconciled record");
        let successor = registry
            .verify_reconciliation_successor(&id, "op: reconciled, proof row-9")
            .expect("verify successor");
        assert_eq!(
            registry
                .release_blocked("proj-test", "step-test", "att-test-001", &successor)
                .expect("release before the newer append"),
            true
        );
        append_reconciled_record(&dir, &id, &ReconciliationEvidence::verified("op: reconciled, proof row-9"))
            .expect("append the newer record after the release");
        assert!(
            !registry.is_blocked("proj-test", "step-test"),
            "the key stays released after a later reconciled record"
        );
        let (records, warnings) = load_attempt_records(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        let latest = records
            .iter()
            .max_by_key(|r| r.generation)
            .expect("records exist");
        assert_eq!(
            latest.disposition, "reconciled",
            "the durable latest after a valid release is reconciled: {records:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR5 P1.2 — a successor built by hand, with a plausible
    // reference, second and path but never verified against the
    // store's latest record, carries no proof binding and must
    // not release anything.
    #[test]
    fn fr5_hand_built_successor_without_proof_binding_cannot_release() {
        let dir = std::env::temp_dir().join("owned_process_fr5_forged_successor_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let (registry, _attempt) = blocked_attempt_in_store(&dir);
        append_reconciled_record(&dir, &id, &ReconciliationEvidence::verified("op: reconciled, proof row-9"))
            .expect("append reconciled record");
        let (records, _) = load_attempt_records(&dir);
        let secs = records
            .iter()
            .find(|r| r.disposition == "reconciled")
            .expect("a reconciled record exists")
            .recorded_unix_secs;
        // FR5 P1.2: the forged successor carries a plausible
        // reference, second and path, but a WRONG generation and
        // a WRONG digest — it was never verified against the
        // store's latest record, so the proof binding fails and
        // the release is refused.
        let forged = ReconciliationSuccessor {
            project_id: "proj-test".to_string(),
            step_id: "step-test".to_string(),
            attempt_id: "att-test-001".to_string(),
            request_token: "tok-test-001".to_string(),
            reference: "op: reconciled, proof row-9".to_string(),
            record_path: dir.join("att-test-001.jsonl"),
            recorded_unix_secs: secs,
            generation: u64::MAX,
            record_digest: "0000000000000000".to_string(),
            // FR6 P1.1: the forged successor carries the record's
            // verified evidence (the binding failure here is the
            // wrong generation + wrong digest, not the evidence).
            evidence: ReconciliationEvidence::verified("op: reconciled, proof row-9"),
        };
        assert!(
            registry
                .release_blocked("proj-test", "step-test", "att-test-001", &forged)
                .is_err(),
            "a hand-built successor with no proof binding must not release"
        );
        assert!(
            registry.is_blocked("proj-test", "step-test"),
            "the key must stay blocked after a refused forged release"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR5 P1.3 — the deadline expiring DURING the final sync
    // does not flip a serialized commit: the installer checked
    // the deadline before the append (it had budget left), the
    // append stalled past the deadline, and the commit stands.
    // No compensating correction record may be appended.
    #[test]
    fn fr5_deadline_during_final_sync_commit_stands() {
        let dir = std::env::temp_dir().join("owned_process_fr5_deadline_sync_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        // A short total budget with a wide margin: the deadline
        // expires DURING the final append (the delay seam stalls
        // it for 2000ms), not before it. The 1000ms budget leaves
        // ample slack for the reserve-to-commit setup even when
        // the suite runs in parallel on a loaded machine, and
        // the 2000ms stall leaves a wide window for the deadline
        // to fall inside it — the test pins the protocol (the
        // commit stands), not a race.
        let deadlines = Deadlines {
            attempt: Duration::from_millis(1000),
            launch: Duration::from_secs(5),
            terminate: Duration::from_secs(10),
            drain: Duration::from_secs(2),
            reader_join: Duration::from_secs(2),
        };
        let attempt = OwnedAttempt::reserve(id.clone(), deadlines);
        attempt.set_record_dir(dir.clone());
        let guard = AppendFaultGuard::set(&dir, 2000, false);
        let returned = attempt.set_terminal(AttemptDisposition::Succeeded {
            exit_code: 0,
            result_frame: String::new(),
            publication_proof: "test:clean".to_string(),
            late_commit: false,
        });
        drop(guard);
        assert!(
            matches!(returned, AttemptDisposition::Succeeded { .. }),
            "the serialized commit stands when the deadline expires during the sync: {returned:?}"
        );
        assert!(
            matches!(
                attempt.disposition(),
                Some(AttemptDisposition::Succeeded { .. })
            ),
            "the installed disposition must be the clean one: {:?}",
            attempt.disposition()
        );
        let (records, warnings) = load_attempt_records(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert_eq!(
            records.len(),
            1,
            "no correction record may be appended after a standing commit: {records:?}"
        );
        assert_eq!(
            records[0].disposition, "succeeded",
            "the durable latest must be the clean record: {records:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }


    // FR5 P1.3 — a takeover defers to a durable clean
    // disposition: when the clean record is already installed,
    // the takeover returns it and writes no uncertain record.
    // (Guard: the old code already defers here; it pins the
    // contract.)
    #[test]
    fn fr5_takeover_defers_to_durable_clean() {
        let dir = std::env::temp_dir().join("owned_process_fr5_defer_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let attempt = OwnedAttempt::reserve(id.clone(), Deadlines::for_tests());
        attempt.set_record_dir(dir.clone());
        let returned = attempt.set_terminal(AttemptDisposition::Succeeded {
            exit_code: 0,
            result_frame: String::new(),
            publication_proof: "registry:row-1".to_string(),
            late_commit: false,
        });
        assert!(
            matches!(returned, AttemptDisposition::Succeeded { .. }),
            "the clean install must return Succeeded: {returned:?}"
        );
        let takeover = takeover_blocking(&attempt, "test deferral");
        assert!(
            matches!(takeover, AttemptDisposition::Succeeded { .. }),
            "a takeover must defer to the installed clean disposition: {takeover:?}"
        );
        let (records, warnings) = load_attempt_records(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert!(
            records.iter().all(|r| r.disposition == "succeeded"),
            "no uncertain record may be written for a clean disposition: {records:?}"
        );
        let latest = records
            .iter()
            .max_by_key(|r| r.generation)
            .expect("records exist");
        assert_eq!(latest.disposition, "succeeded");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR5 P1.3 — a failed takeover write still fences the
    // installer in-process, and a restart still blocks on the
    // prelaunch record: no clean record may be written after
    // the takeover published uncertainty. (Guard: the old code
    // already fences in-process via the published disposition;
    // it pins the contract and the restart semantics.)
    #[test]
    fn fr5_takeover_write_failure_fences_installer_and_restart_blocks() {
        let dir = std::env::temp_dir().join("owned_process_fr5_failed_takeover_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        append_attempt_record(&dir, &AttemptRecord::prelaunch(&id).with_generation(0))
            .unwrap();
        let attempt = OwnedAttempt::reserve(id.clone(), Deadlines::for_tests());
        attempt.set_record_dir(dir.clone());
        let guard = AppendFaultGuard::set(&dir, 0, true);
        let takeover = takeover_blocking(&attempt, "test failed takeover write");
        assert!(
            matches!(takeover, AttemptDisposition::Uncertain { .. }),
            "a failed takeover must still publish uncertainty: {takeover:?}"
        );
        assert!(
            attempt.last_record_error().is_some(),
            "a failed takeover write must be recorded, got {:?}",
            attempt.last_record_error()
        );
        drop(guard);
        let installed = attempt.set_terminal(AttemptDisposition::Succeeded {
            exit_code: 0,
            result_frame: String::new(),
            publication_proof: "test:clean".to_string(),
            late_commit: false,
        });
        assert!(
            matches!(installed, AttemptDisposition::Uncertain { .. }),
            "the installer must return the published uncertainty, never a clean record: {installed:?}"
        );
        let (records, warnings) = load_attempt_records(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert!(
            records.iter().all(|r| r.disposition != "succeeded"),
            "no clean record may be written after a failed takeover: {records:?}"
        );
        // Restart: the prelaunch record blocks the key.
        let fresh = AttemptRegistry::new();
        let (restored, warnings) = fresh.restore_blocked(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert_eq!(restored, 1, "the prelaunch record must block its key");
        assert!(fresh.is_blocked("proj-test", "step-test"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR5 P1.3 — conflicting same-generation terminal records
    // fail closed: two terminal records for one attempt at the
    // same generation with different content cannot both be
    // authoritative, so the loader warns, the restore poisons
    // the key, and no release is possible until an operator
    // reconciles the store.
    #[test]
    fn fr5_same_generation_conflicting_terminal_records_fail_closed() {
        let dir = std::env::temp_dir().join("owned_process_fr5_tie_conflict_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let clean = AttemptRecord::from_disposition(
            &id,
            AttemptPhase::Reconciled,
            &AttemptDisposition::Succeeded {
                exit_code: 0,
                result_frame: String::new(),
                publication_proof: "registry:row-1".to_string(),
                late_commit: false,
            },
        )
        .with_generation(0);
        let failed = AttemptRecord::from_disposition(
            &id,
            AttemptPhase::Reconciled,
            &AttemptDisposition::Failed {
                reason: "operator says otherwise".to_string(),
            },
        )
        .with_generation(0);
        append_attempt_record(&dir, &clean).unwrap();
        append_attempt_record(&dir, &failed).unwrap();
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            !warnings.is_empty(),
            "conflicting same-generation terminal records must warn: {records:?}"
        );
        assert!(
            warnings.iter().any(|w| w.contains("conflict")),
            "the warning must name the conflict: {warnings:?}"
        );
        let registry = AttemptRegistry::new();
        let (restored, warnings) = registry.restore_blocked(&dir);
        assert!(
            warnings.iter().any(|w| w.contains("conflict")),
            "restore must surface the conflict: {warnings:?}"
        );
        assert_eq!(
            restored, 0,
            "a conflicted attempt must not be restored as a clean record"
        );
        assert!(
            registry.is_blocked("proj-test", "step-test"),
            "a conflicted key must stay blocked until an operator reconciles it"
        );
        assert!(
            registry
                .verify_reconciliation_successor(&id, "op: reconciled, proof row-9")
                .is_err(),
            "a conflicted store must refuse verification"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR5 P1.3 — agreeing duplicates at the same generation are
    // NOT a conflict: a repair-append duplicating the installed
    // disposition names the same outcome twice.
    #[test]
    fn fr5_same_generation_agreeing_terminal_records_are_not_a_conflict() {
        let dir = std::env::temp_dir().join("owned_process_fr5_tie_agree_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let clean = AttemptRecord::from_disposition(
            &id,
            AttemptPhase::Reconciled,
            &AttemptDisposition::Succeeded {
                exit_code: 0,
                result_frame: String::new(),
                publication_proof: "registry:row-1".to_string(),
                late_commit: false,
            },
        )
        .with_generation(0);
        append_attempt_record(&dir, &clean).unwrap();
        append_attempt_record(&dir, &clean).unwrap();
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            warnings.is_empty(),
            "agreeing duplicates must not warn: {warnings:?} {records:?}"
        );
        let registry = AttemptRegistry::new();
        let (restored, warnings) = registry.restore_blocked(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert_eq!(restored, 0, "a clean record restores nothing");
        assert!(!registry.is_blocked("proj-test", "step-test"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ------------------------------------------------------------------
    // FR6 red-before tests (written against the PRE-fix API; they fail
    // for the intended defects on the unfixed head)
    // ------------------------------------------------------------------

    /// A spawned, settled attempt ready for terminal cleanup: phase
    /// Terminating, no live process handle in state (finalize took
    /// it), record dir + cache root configured.
    fn fr6_terminal_ready_attempt(record_dir: &Path, cache_root: &Path) -> Arc<OwnedAttempt> {
        let attempt = OwnedAttempt::reserve(test_identity(), Deadlines::for_tests());
        attempt.set_record_dir(record_dir.to_path_buf());
        attempt.set_cache_root(cache_root.to_path_buf());
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.spawned = true;
            st.phase = AttemptPhase::Terminating;
        }
        attempt
    }

    /// The step dir for the test identity under a cache root, with a
    /// staging file for this attempt. Returns the staging path.
    fn fr6_staging_file(cache_root: &Path) -> PathBuf {
        let step_dir = cache_root.join("proj-test").join("step-test");
        std::fs::create_dir_all(&step_dir).unwrap();
        let staging = step_dir.join("att-test-001.partial");
        std::fs::write(&staging, b"partial").unwrap();
        staging
    }

    // FR6 P1.1 — the record digest must be SHA-256 (64 hex chars),
    // not FNV-1a (16 hex chars).
    #[test]
    fn fr6_record_digest_is_sha256() {
        let record = AttemptRecord::from_disposition(
            &test_identity(),
            AttemptPhase::Reconciled,
            &AttemptDisposition::Succeeded {
                exit_code: 0,
                result_frame: String::new(),
                publication_proof: "registry:row-1".to_string(),
                late_commit: false,
            },
        );
        let digest = record_digest(&record);
        assert_eq!(
            digest.len(),
            64,
            "a SHA-256 hex digest is 64 chars, got {digest:?}"
        );
        let expected = {
            use sha2::Digest;
            let json = serde_json::to_string(&record).unwrap();
            sha2::Sha256::digest(json.as_bytes())
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        };
        assert_eq!(digest, expected, "the digest must be the SHA-256 of the canonical record");
    }

    // FR6 P1.1 — a reconciled record carrying only unproved evidence
    // (an arbitrary reference string, no typed verified proof) must
    // not verify. Written directly: the operator helper refuses
    // unproved evidence at write time, so a record like this can
    // only reach the store from an older writer or a direct write —
    // and the verifier must still refuse it.
    #[test]
    fn fr6_unproved_reference_is_rejected_at_verify() {
        let dir = std::env::temp_dir().join("owned_process_fr6_unproved_ref_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let (_registry, _attempt) = blocked_attempt_in_store(&dir);
        append_attempt_record(
            &dir,
            &AttemptRecord::reconciled(
                &id,
                &ReconciliationEvidence::unproved("op: arbitrary reference, nothing verified"),
            ),
        )
        .unwrap();
        let registry = restored_registry_for_store(&dir);
        assert!(
            registry
                .verify_reconciliation_successor(&id, "op: arbitrary reference, nothing verified")
                .is_err(),
            "a successor for a record with no typed verified evidence must be refused"
        );
        // And the operator helper refuses to WRITE unproved evidence.
        assert!(
            append_reconciled_record(
                &dir,
                &id,
                &ReconciliationEvidence::unproved("op: another unproved reference"),
            )
            .is_err(),
            "the operator helper must refuse unproved evidence at write time"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR6 P1.1 — same refusal when the record carries no evidence
    // at all (e.g. written before FR6, or stripped): an arbitrary
    // reference is not proof of tree/reader/publication/cleanup
    // reconciliation.
    #[test]
    fn fr6_reconciled_record_without_evidence_is_rejected_at_verify() {
        let dir = std::env::temp_dir().join("owned_process_fr6_no_evidence_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let (_registry, _attempt) = blocked_attempt_in_store(&dir);
        let mut record = AttemptRecord::reconciled(
            &id,
            &ReconciliationEvidence::verified("op: verified but stripped"),
        );
        record.reconciliation_evidence = None;
        append_attempt_record(&dir, &record).unwrap();
        let registry = restored_registry_for_store(&dir);
        assert!(
            registry
                .verify_reconciliation_successor(&id, "op: verified but stripped")
                .is_err(),
            "a reconciled record with no typed verified evidence must not verify"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR6 P1.2 — a cleanup failure must leave [cleanup_pending,
    // uncertain], never a clean record: the cleanup runs BEFORE the
    // commit, and a failed cleanup converts the disposition.
    #[test]
    fn fr6_cleanup_failure_before_commit_leaves_pending_then_uncertain() {
        let dir = std::env::temp_dir().join("owned_process_fr6_cleanfail_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cache_file = std::env::temp_dir().join("owned_process_fr6_cleanfail_file");
        std::fs::write(&cache_file, b"not a directory").unwrap();
        let attempt = fr6_terminal_ready_attempt(&dir, &cache_file);
        let returned = attempt.set_terminal(AttemptDisposition::Succeeded {
            exit_code: 0,
            result_frame: String::new(),
            publication_proof: "test:clean".to_string(),
            late_commit: false,
        });
        assert!(
            matches!(returned, AttemptDisposition::Uncertain { .. }),
            "a cleanup failure must be Uncertain, never clean: {returned:?}"
        );
        assert_eq!(attempt.phase(), AttemptPhase::UncertainCleanup);
        let (records, warnings) = load_attempt_records(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        let dispositions: Vec<&str> = records.iter().map(|r| r.disposition.as_str()).collect();
        assert_eq!(
            dispositions,
            ["cleanup_pending", "uncertain"],
            "the durable sequence must never claim clean before verified cleanup: {dispositions:?}"
        );
        // Restart: the pending/uncertain records block the key.
        let fresh = AttemptRegistry::new();
        let (restored, warnings) = fresh.restore_blocked(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert_eq!(restored, 1, "the blocked attempt must restore");
        assert!(fresh.is_blocked("proj-test", "step-test"));
        let _ = std::fs::remove_file(&cache_file);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR6 P1.2 — the cleanup runs BEFORE the commit, not after it:
    // the pending append is stalled by the delay seam, the fault is
    // flipped to fail for the commit append, and the staging file
    // must already be gone when the commit fails.
    #[test]
    fn fr6_clean_terminal_cleans_before_commit() {
        let dir = std::env::temp_dir().join("owned_process_fr6_clean_before_commit_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cache_root = std::env::temp_dir().join("owned_process_fr6_clean_before_cache");
        let _ = std::fs::remove_dir_all(&cache_root);
        let staging = fr6_staging_file(&cache_root);
        let attempt = fr6_terminal_ready_attempt(&dir, &cache_root);
        let guard = AppendFaultGuard::set(&dir, 2000, false);
        let attempt2 = Arc::clone(&attempt);
        let installer = std::thread::spawn(move || {
            attempt2.set_terminal(AttemptDisposition::Succeeded {
                exit_code: 0,
                result_frame: String::new(),
                publication_proof: "test:clean".to_string(),
                late_commit: false,
            })
        });
        // The pending append is inside its delay: flip the fault so
        // the COMMIT append fails. (The pending append already read
        // its fault copy, so it still lands.)
        guard.wait_entered();
        guard.set_fault(0, true);
        let returned = installer.join().expect("installer joins");
        drop(guard);
        assert!(
            matches!(returned, AttemptDisposition::Uncertain { .. }),
            "the failed commit must be Uncertain: {returned:?}"
        );
        assert!(
            !staging.exists(),
            "the cleanup must have run BEFORE the failed commit (staging still present)"
        );
        let (records, warnings) = load_attempt_records(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        let dispositions: Vec<&str> = records.iter().map(|r| r.disposition.as_str()).collect();
        assert_eq!(
            dispositions,
            ["cleanup_pending"],
            "only the pending record may be durable after a failed commit: {dispositions:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&cache_root);
    }

    // FR6 P1.2 — a cleanup that returns Ok with failed entries is
    // NOT verified cleanup: the disposition must be Uncertain.
    #[test]
    fn fr6_cleanup_with_failed_entries_is_not_verified() {
        let dir = std::env::temp_dir().join("owned_process_fr6_clean_failed_entries_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cache_root =
            std::env::temp_dir().join("owned_process_fr6_clean_failed_entries_cache");
        let _ = std::fs::remove_dir_all(&cache_root);
        // The staging entry is a DIRECTORY, so remove_file fails
        // and the cleanup reports it in `failed`.
        let step_dir = cache_root.join("proj-test").join("step-test");
        std::fs::create_dir_all(step_dir.join("att-test-001.partial")).unwrap();
        let attempt = fr6_terminal_ready_attempt(&dir, &cache_root);
        let returned = attempt.set_terminal(AttemptDisposition::Succeeded {
            exit_code: 0,
            result_frame: String::new(),
            publication_proof: "test:clean".to_string(),
            late_commit: false,
        });
        assert!(
            matches!(returned, AttemptDisposition::Uncertain { .. }),
            "a cleanup with failed entries must be Uncertain, never clean: {returned:?}"
        );
        let (records, warnings) = load_attempt_records(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        let dispositions: Vec<&str> = records.iter().map(|r| r.disposition.as_str()).collect();
        assert_eq!(
            dispositions,
            ["cleanup_pending", "uncertain"],
            "no clean record may follow an unverified cleanup: {dispositions:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&cache_root);
    }

    // FR6 P1.2 — crash after the cleanup-pending record, before the
    // commit: the key stays blocked on restart. (Guard: the loader
    // already treats cleanup_pending as unresolved.)
    #[test]
    fn fr6_crash_after_cleanup_pending_blocks_restart() {
        let dir = std::env::temp_dir().join("owned_process_fr6_crash_pending_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        append_attempt_record(&dir, &AttemptRecord::prelaunch(&id).with_generation(0)).unwrap();
        append_attempt_record(
            &dir,
            &AttemptRecord::cleanup_pending(&id).with_generation(0),
        )
        .unwrap();
        let fresh = AttemptRegistry::new();
        let (restored, warnings) = fresh.restore_blocked(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert_eq!(restored, 1, "the pending attempt must block its key");
        assert!(fresh.is_blocked("proj-test", "step-test"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR6 P1.2 — while a terminal install is in flight, removal and
    // retry are both refused; after the install + removal, retry works.
    #[test]
    fn fr6_concurrent_removal_retry_during_terminal_install() {
        let dir = std::env::temp_dir().join("owned_process_fr6_concurrent_remove_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cache_root = std::env::temp_dir().join("owned_process_fr6_concurrent_remove_cache");
        let _ = std::fs::remove_dir_all(&cache_root);
        let staging = fr6_staging_file(&cache_root);
        let registry = std::sync::Arc::new(restored_registry_for_store(&dir));
        let id = test_identity();
        let attempt = OwnedAttempt::reserve(id.clone(), Deadlines::for_tests());
        attempt.set_record_dir(dir.clone());
        attempt.set_cache_root(cache_root.clone());
        registry
            .reserve(Arc::clone(&attempt) as Arc<dyn AttemptControl>)
            .expect("reserve");
        {
            let mut st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.spawned = true;
            st.phase = AttemptPhase::Terminating;
        }
        append_reconciled_record(
            &dir,
            &id,
            &ReconciliationEvidence::verified("op: reconciled, proof row-9"),
        )
        .expect("append reconciled record");
        let successor = registry
            .verify_reconciliation_successor(&id, "op: reconciled, proof row-9")
            .expect("verify successor");
        // Stall the installer's pending append: the install is in
        // flight, holding the store lock.
        let guard = AppendFaultGuard::set(&dir, 2000, false);
        let attempt2 = Arc::clone(&attempt);
        let installer = std::thread::spawn(move || {
            attempt2.set_terminal(AttemptDisposition::Succeeded {
                exit_code: 0,
                result_frame: String::new(),
                publication_proof: "test:clean".to_string(),
                late_commit: false,
            })
        });
        guard.wait_entered();
        // Retry is refused while the key is owned.
        let retry = OwnedAttempt::reserve(id.clone(), Deadlines::for_tests());
        assert!(
            registry
                .reserve(Arc::clone(&retry) as Arc<dyn AttemptControl>)
                .is_err(),
            "a retry must be refused while the install is in flight"
        );
        // Removal is refused: the successor is stale once the clean
        // commit lands (the release blocks on the store lock first,
        // then re-reads and fails).
        let (tx, rx) = std::sync::mpsc::channel();
        let registry2 = Arc::clone(&registry);
        std::thread::spawn(move || {
            let released = registry2.release_blocked(
                "proj-test",
                "step-test",
                "att-test-001",
                &successor,
            );
            let _ = tx.send(released);
        });
        drop(guard);
        let installed = installer.join().expect("installer joins");
        assert!(
            matches!(installed, AttemptDisposition::Succeeded { .. }),
            "the install must complete clean: {installed:?}"
        );
        assert!(!staging.exists(), "the verified cleanup must remove staging");
        let released = rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("the release thread must answer");
        assert!(
            released.is_err(),
            "a release racing the clean commit must fail: {released:?}"
        );
        // After removal of the terminal attempt, the key is free.
        assert!(
            registry.remove_if_terminal("proj-test", "step-test", "att-test-001"),
            "the terminal attempt must be removable"
        );
        let retry2 = OwnedAttempt::reserve(id.clone(), Deadlines::for_tests());
        registry
            .reserve(Arc::clone(&retry2) as Arc<dyn AttemptControl>)
            .expect("retry works after removal");
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&cache_root);
    }

    // FR6 P1.3 — a timeout waiter must return within its bound when
    // the store lock is stalled, never wait on the same I/O. The
    // takeover returns Pending with zero mutation: the worker
    // retains authority.
    #[test]
    fn fr6_takeover_returns_pending_within_bound_when_store_lock_stalled() {
        let dir = std::env::temp_dir().join("owned_process_fr6_stalled_lock_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let attempt = OwnedAttempt::reserve(id.clone(), Deadlines::for_tests());
        attempt.set_record_dir(dir.clone());
        // A holder thread owns the store lock for 1500ms.
        let holder = std::thread::spawn(move || {
            let _guard = record_store_lock();
            std::thread::sleep(std::time::Duration::from_millis(1500));
        });
        std::thread::sleep(std::time::Duration::from_millis(100));
        let (tx, rx) = std::sync::mpsc::channel();
        let attempt2 = Arc::clone(&attempt);
        std::thread::spawn(move || {
            let d = attempt2.install_uncertain_takeover("test bounded takeover");
            let _ = tx.send(d);
        });
        let returned = rx
            .recv_timeout(std::time::Duration::from_millis(1000))
            .expect("the takeover must return within its bound while the store lock is stalled");
        assert!(
            matches!(returned, AttemptDisposition::Pending),
            "the takeover must return Pending, not block or claim: {returned:?}"
        );
        holder.join().expect("holder joins");
        // Zero mutation: a Pending takeover writes nothing.
        let (records, warnings) = load_attempt_records(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert!(
            records.is_empty(),
            "a Pending takeover must write no record: {records:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR6 P1.3 — REPLACES fr5_takeover_claim_before_clean_fences_installer
    // (that test pinned the old waiter behavior: the takeover waits on
    // the store lock and fences synchronously; the verdict rules the
    // waiter must NOT wait on the same I/O). The takeover returns
    // Pending within its bound while the installer's append is
    // stalled, and the installer completes clean afterwards — the
    // worker retains authority, so the late clean stands.
    #[test]
    fn fr6_timeout_response_within_bound_when_append_stalled() {
        let dir = std::env::temp_dir().join("owned_process_fr6_timeout_append_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let attempt = OwnedAttempt::reserve(id.clone(), Deadlines::for_tests());
        attempt.set_record_dir(dir.clone());
        let guard = AppendFaultGuard::set(&dir, 2000, false);
        let attempt2 = Arc::clone(&attempt);
        let installer = std::thread::spawn(move || {
            attempt2.set_terminal(AttemptDisposition::Succeeded {
                exit_code: 0,
                result_frame: String::new(),
                publication_proof: "test:clean".to_string(),
                late_commit: false,
            })
        });
        guard.wait_entered();
        let (tx, rx) = std::sync::mpsc::channel();
        let attempt3 = Arc::clone(&attempt);
        std::thread::spawn(move || {
            let d = attempt3.install_uncertain_takeover("test fence: waiter timed out");
            let _ = tx.send(d);
        });
        let takeover = rx
            .recv_timeout(std::time::Duration::from_millis(1000))
            .expect("the takeover must return within its bound while the commit append is stalled");
        assert!(
            matches!(takeover, AttemptDisposition::Pending),
            "the takeover must return Pending, not block or claim: {takeover:?}"
        );
        drop(guard);
        let installed = installer.join().expect("installer joins");
        assert!(
            matches!(installed, AttemptDisposition::Succeeded { .. }),
            "the installer must complete clean after the stall clears: {installed:?}"
        );
        let (records, warnings) = load_attempt_records(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        let latest = records
            .iter()
            .max_by_key(|r| r.generation)
            .expect("records exist");
        assert_eq!(
            latest.disposition, "succeeded",
            "the durable latest must be the clean record: {records:?}"
        );
        // Restart: the clean record unblocks the key.
        let fresh = AttemptRegistry::new();
        let (restored, warnings) = fresh.restore_blocked(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert_eq!(restored, 0, "a clean record restores nothing");
        assert!(!fresh.is_blocked("proj-test", "step-test"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR6 P1.3 — after a bounded timeout, a restart still sees the
    // attempt as pending (blocked), not clean; the late clean
    // completion unblocks it. The pending proof is read from the
    // durable file bytes directly while the commit append is
    // stalled: a store load would block on the store lock until
    // the stalled append finishes (which is correct — a restart
    // must never read a half-written store), so the test reads
    // the bytes a restart would read once the lock is free.
    #[test]
    fn fr6_restart_pending_after_timeout() {
        let dir = std::env::temp_dir().join("owned_process_fr6_restart_pending_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cache_root = std::env::temp_dir().join("owned_process_fr6_restart_pending_cache");
        let _ = std::fs::remove_dir_all(&cache_root);
        let staging = fr6_staging_file(&cache_root);
        let attempt = fr6_terminal_ready_attempt(&dir, &cache_root);
        let guard = AppendFaultGuard::set(&dir, 2000, false);
        let attempt2 = Arc::clone(&attempt);
        let installer = std::thread::spawn(move || {
            attempt2.set_terminal(AttemptDisposition::Succeeded {
                exit_code: 0,
                result_frame: String::new(),
                publication_proof: "test:clean".to_string(),
                late_commit: false,
            })
        });
        guard.wait_entered();
        let (tx, rx) = std::sync::mpsc::channel();
        let attempt3 = Arc::clone(&attempt);
        std::thread::spawn(move || {
            let d = attempt3.install_uncertain_takeover("test restart pending");
            let _ = tx.send(d);
        });
        let takeover = rx
            .recv_timeout(std::time::Duration::from_millis(1000))
            .expect("the takeover must return within its bound while the commit is stalled");
        assert!(
            matches!(takeover, AttemptDisposition::Pending),
            "the takeover must return Pending, not block or claim: {takeover:?}"
        );
        // The durable bytes a restart reads still say pending:
        // the cleanup_pending record landed, the clean record has
        // not. Poll the file directly (a store load would block on
        // the stalled append's lock).
        let record_file = dir.join("att-test-001.jsonl");
        let start = std::time::Instant::now();
        let last_disposition = loop {
            if let Ok(text) = std::fs::read_to_string(&record_file) {
                // FR7 P1.3: each record is a frame line (carrying
                // the disposition) followed by a commit line (no
                // disposition) — the last FRAME line is the
                // durable latest.
                if let Some(last) = text
                    .lines()
                    .filter(|l| l.contains("\"disposition\""))
                    .last()
                {
                    if last.contains("\"disposition\":\"cleanup_pending\"") {
                        break "cleanup_pending";
                    }
                    if last.contains("\"disposition\":\"succeeded\"") {
                        break "succeeded";
                    }
                }
            }
            if start.elapsed() > std::time::Duration::from_secs(5) {
                break "timeout";
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        };
        assert_eq!(
            last_disposition, "cleanup_pending",
            "after the timeout the durable store must still say pending, not clean"
        );
        drop(guard);
        let installed = installer.join().expect("installer joins");
        assert!(
            matches!(installed, AttemptDisposition::Succeeded { .. }),
            "the late clean completion must stand: {installed:?}"
        );
        assert!(!staging.exists(), "the verified cleanup must remove staging");
        // A fresh restart after the late clean sees a resolved key.
        let fresh2 = AttemptRegistry::new();
        let (restored, warnings) = fresh2.restore_blocked(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert_eq!(restored, 0, "the late clean record unblocks the key");
        assert!(!fresh2.is_blocked("proj-test", "step-test"));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&cache_root);
    }

    // FR6 P1.1 — concurrent reconciliation generation allocation is
    // serialized: N threads appending reconciled records with distinct
    // references must land distinct generations, with no loader
    // warnings. (Stress: the race window on the old code is the
    // load-then-append gap; repeated rounds make it likely.)
    #[test]
    fn fr6_concurrent_reconciliation_generation_allocation_is_serialized() {
        for round in 0..5 {
            let dir = std::env::temp_dir()
                .join(format!("owned_process_fr6_gen_alloc_test_{round}"));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let id = test_identity();
            let mut handles = Vec::new();
            for i in 0..8 {
                let dir2 = dir.clone();
                let id2 = id.clone();
                handles.push(std::thread::spawn(move || {
                    let reference = format!("op: reconciled round {round} writer {i}");
                    append_reconciled_record(
                        &dir2,
                        &id2,
                        &ReconciliationEvidence::verified(&reference),
                    )
                }));
            }
            for h in handles {
                h.join().expect("appender joins").expect("append succeeds");
            }
            let (records, warnings) = load_attempt_records(&dir);
            assert!(
                warnings.is_empty(),
                "round {round}: no loader warnings (same-generation conflict?): {warnings:?} {records:?}"
            );
            let mut generations: Vec<u64> = records.iter().map(|r| r.generation).collect();
            generations.sort_unstable();
            generations.dedup();
            assert_eq!(
                generations.len(),
                8,
                "round {round}: all 8 concurrent reconciliations must land distinct generations: {records:?}"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    // FR6 P1.3 — a failed sync cannot certify: the commit append
    // writes the clean bytes, the sync is reported failed, and
    // the locked append truncates them back off, so no clean
    // record is readable afterwards. The attempt is Uncertain and
    // the key stays blocked on the cleanup-pending record.
    #[test]
    fn fr6_failed_sync_cannot_certify() {
        let dir = std::env::temp_dir().join("owned_process_fr6_fail_sync_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cache_root = std::env::temp_dir().join("owned_process_fr6_fail_sync_cache");
        let _ = std::fs::remove_dir_all(&cache_root);
        let staging = fr6_staging_file(&cache_root);
        let attempt = fr6_terminal_ready_attempt(&dir, &cache_root);
        // Stall both appends (1000ms each) so the fault can be
        // flipped to fail_sync while the COMMIT append is stalled
        // — after the pending record has landed.
        let guard = AppendFaultGuard::set(&dir, 1000, false);
        let attempt2 = Arc::clone(&attempt);
        let installer = std::thread::spawn(move || {
            attempt2.set_terminal(AttemptDisposition::Succeeded {
                exit_code: 0,
                result_frame: String::new(),
                publication_proof: "test:clean".to_string(),
                late_commit: false,
            })
        });
        // Wait until the COMMIT append is inside its delay (the
        // second delay entry: the pending record has landed and
        // the cleanup has run).
        let start = std::time::Instant::now();
        loop {
            if test_append_fault_entered_count(&dir) >= 2 {
                break;
            }
            if start.elapsed() > std::time::Duration::from_secs(10) {
                panic!("timed out waiting for the commit append to enter its delay");
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        // The commit append already read its delay; flip only the
        // sync fault, so its write lands and its sync fails.
        test_append_fault_set_sync(&dir, true);
        let returned = installer.join().expect("installer joins");
        test_append_fault_set_sync(&dir, false);
        drop(guard);
        assert!(
            matches!(returned, AttemptDisposition::Uncertain { .. }),
            "a failed sync must be Uncertain, never clean: {returned:?}"
        );
        assert!(!staging.exists(), "the verified cleanup ran before the commit");
        // The unproven clean bytes must not survive: no
        // "succeeded" line may be readable in the file.
        let text = std::fs::read_to_string(dir.join("att-test-001.jsonl"))
            .expect("record file must exist");
        assert!(
            !text.contains("\"disposition\":\"succeeded\""),
            "a failed sync must leave no readable clean record: {text}"
        );
        let (records, warnings) = load_attempt_records(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        let dispositions: Vec<&str> = records.iter().map(|r| r.disposition.as_str()).collect();
        assert_eq!(
            dispositions,
            ["cleanup_pending"],
            "only the pending record may be durable after a failed sync: {dispositions:?}"
        );
        // Restart: the pending record blocks the key.
        let fresh = AttemptRegistry::new();
        let (restored, warnings) = fresh.restore_blocked(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        assert_eq!(restored, 1, "the pending attempt must block its key");
        assert!(fresh.is_blocked("proj-test", "step-test"));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&cache_root);
    }

    // FR6 P1.1 — the interprocess file lock actually excludes: a
    // second open of the same store's lock file cannot take the
    // exclusive lock while the guard holds it (the fs2 primitive
    // the compound guard relies on for cross-process exclusion),
    // and can once the guard drops.
    #[test]
    fn fr6_store_file_lock_excludes() {
        use fs2::FileExt;
        let dir = std::env::temp_dir().join("owned_process_fr6_file_lock_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let guard = record_store_lock_for(Some(&dir));
        let file2 = open_store_lock_file(&dir).expect("open lock file");
        assert!(
            file2.try_lock_exclusive().is_err(),
            "the second lock attempt must fail while the guard holds the file lock"
        );
        drop(guard);
        assert!(
            file2.try_lock_exclusive().is_ok(),
            "the lock must be acquirable after the guard drops"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR6 P1.1 — a hand-built successor with the right generation
    // and digest but the WRONG evidence must not release: the
    // release re-verifies the stored evidence exactly, so a
    // successor bound to a different reconciliation cannot free
    // the key.
    #[test]
    fn fr6_release_wrong_evidence_is_refused() {
        let dir = std::env::temp_dir().join("owned_process_fr6_wrong_evidence_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let (registry, _attempt) = blocked_attempt_in_store(&dir);
        append_reconciled_record(
            &dir,
            &id,
            &ReconciliationEvidence::verified("op: reconciled, proof row-9"),
        )
        .unwrap();
        let (records, warnings) = load_attempt_records(&dir);
        assert!(warnings.is_empty(), "no warnings: {warnings:?}");
        let record = records
            .iter()
            .find(|r| r.disposition == "reconciled")
            .expect("a reconciled record exists");
        // Correct generation, digest, second, and reference —
        // but evidence for a different reconciliation.
        let forged = ReconciliationSuccessor {
            project_id: "proj-test".to_string(),
            step_id: "step-test".to_string(),
            attempt_id: "att-test-001".to_string(),
            request_token: id.request_token.clone(),
            reference: "op: reconciled, proof row-9".to_string(),
            record_path: dir.join("att-test-001.jsonl"),
            recorded_unix_secs: record.recorded_unix_secs,
            generation: record.generation,
            record_digest: record_digest(record),
            evidence: ReconciliationEvidence::verified("op: a different reconciliation"),
        };
        assert!(
            registry
                .release_blocked("proj-test", "step-test", "att-test-001", &forged)
                .is_err(),
            "a successor with the wrong evidence must not release"
        );
        assert!(
            registry.is_blocked("proj-test", "step-test"),
            "the key must stay blocked after a refused wrong-evidence release"
        );
        // A fresh verify against the latest releases it.
        let successor = registry
            .verify_reconciliation_successor(&id, "op: reconciled, proof row-9")
            .expect("verify successor");
        assert!(
            registry
                .release_blocked("proj-test", "step-test", "att-test-001", &successor)
                .expect("release succeeds"),
            "a successor with the exact evidence must release"
        );
        assert!(!registry.is_blocked("proj-test", "step-test"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ------------------------------------------------------------------
    // FR7
    // ------------------------------------------------------------------

    /// A test-only record-store lock fault for one store, cleared on
    /// drop (mirrors `AppendFaultGuard`).
    struct StoreLockFaultGuard {
        dir: PathBuf,
    }

    impl StoreLockFaultGuard {
        fn set(dir: &Path, fault: TestStoreLockFault) -> Self {
            test_store_lock_fault_set(dir, fault);
            Self {
                dir: dir.to_path_buf(),
            }
        }

        fn stall_open(dir: &Path, stall_ms: u64) -> Self {
            Self::set(
                dir,
                TestStoreLockFault {
                    stall_open_ms: stall_ms,
                    ..Default::default()
                },
            )
        }

        fn fail_lock(dir: &Path) -> Self {
            Self::set(
                dir,
                TestStoreLockFault {
                    fail_lock: true,
                    ..Default::default()
                },
            )
        }
    }

    impl Drop for StoreLockFaultGuard {
        fn drop(&mut self) {
            test_store_lock_fault_clear(&self.dir);
        }
    }

    /// A succeeded record for the test identity, for direct-append
    /// tests that do not run the installer.
    fn fr7_clean_record() -> AttemptRecord {
        AttemptRecord::from_disposition(
            &test_identity(),
            AttemptPhase::Reconciled,
            &AttemptDisposition::Succeeded {
                exit_code: 0,
                result_frame: String::new(),
                publication_proof: "test:clean".to_string(),
                late_commit: false,
            },
        )
    }

    // FR7 P1.1 — a lock file that cannot be opened must fail
    // closed: the append errors, nothing is written, the load
    // warns, and verify/release refuse. (FR6: the acquisition
    // degrades to process-mutex-only and the append lands.)
    #[test]
    fn fr7_lock_open_failure_fails_closed() {
        let dir = std::env::temp_dir().join("owned_process_fr7_lock_open_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // The lock file path is a directory, so the lock file
        // cannot be opened.
        std::fs::create_dir(dir.join(".store.lock")).unwrap();
        assert!(
            append_attempt_record(&dir, &fr7_clean_record()).is_err(),
            "an append must fail when the store lock cannot be opened"
        );
        assert!(
            !dir.join("att-test-001.jsonl").exists(),
            "a failed lock must write nothing"
        );
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            records.is_empty(),
            "an unopenable lock must load no history: {records:?}"
        );
        assert!(
            !warnings.is_empty(),
            "a load with an unopenable lock must warn: {warnings:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR7 P1.1 — verify/release must refuse when the store lock
    // cannot be opened, even when the successor record is already
    // durable. The record is placed first (lock working), then the
    // lock is broken.
    #[test]
    fn fr7_lock_open_failure_refuses_verify_and_release() {
        let dir = std::env::temp_dir().join("owned_process_fr7_lock_open_verify_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let (registry, _attempt) = blocked_attempt_in_store(&dir);
        append_reconciled_record(
            &dir,
            &id,
            &ReconciliationEvidence::verified("op: reconciled, proof row-9"),
        )
        .expect("place the reconciled record while the lock works");
        let successor = registry
            .verify_reconciliation_successor(&id, "op: reconciled, proof row-9")
            .expect("verify while the lock works");
        // Break the lock: remove the lock FILE the earlier
        // acquisition created, then make the lock path a directory.
        let _ = std::fs::remove_file(dir.join(".store.lock"));
        std::fs::create_dir(dir.join(".store.lock")).unwrap();
        assert!(
            registry
                .verify_reconciliation_successor(&id, "op: reconciled, proof row-9")
                .is_err(),
            "verify must fail when the store lock cannot be opened"
        );
        assert!(
            registry
                .release_blocked("proj-test", "step-test", "att-test-001", &successor)
                .is_err(),
            "release must fail when the store lock cannot be opened"
        );
        assert!(
            registry.is_blocked("proj-test", "step-test"),
            "the key must stay blocked after a refused release"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR7 P1.1 — a non-`WouldBlock` OS lock error must fail
    // closed, not degrade to a process-mutex-only guard: the append
    // errors and nothing is written, and the bounded takeover
    // returns Pending with zero mutation instead of claiming.
    #[test]
    fn fr7_lock_os_error_fails_closed() {
        let dir = std::env::temp_dir().join("owned_process_fr7_lock_os_error_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let _fault = StoreLockFaultGuard::fail_lock(&dir);
        assert!(
            append_attempt_record(&dir, &fr7_clean_record()).is_err(),
            "an append must fail on a non-contention OS lock error, never degrade"
        );
        assert!(
            !dir.join("att-test-001.jsonl").exists(),
            "a failed lock must write nothing"
        );
        let id = test_identity();
        let attempt = OwnedAttempt::reserve(id.clone(), Deadlines::for_tests());
        attempt.set_record_dir(dir.clone());
        let returned = attempt.install_uncertain_takeover("test lock error");
        assert!(
            matches!(returned, AttemptDisposition::Pending),
            "a takeover on a lock error must return Pending, not claim: {returned:?}"
        );
        let (records, _) = load_attempt_records(&dir);
        assert!(
            records.is_empty(),
            "a Pending takeover must write no record: {records:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR7 P1.2 — the bounded takeover must return Pending within
    // its bound when the lock-file OPEN stalls: it must not open
    // the lock file at all. (FR6: the try-lock opens the file
    // synchronously and stalls ~2000 ms.)
    #[test]
    fn fr7_takeover_returns_pending_when_lock_file_open_stalls() {
        let dir = std::env::temp_dir().join("owned_process_fr7_takeover_lock_open_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let attempt = OwnedAttempt::reserve(id.clone(), Deadlines::for_tests());
        attempt.set_record_dir(dir.clone());
        let _fault = StoreLockFaultGuard::stall_open(&dir, 2000);
        let (tx, rx) = std::sync::mpsc::channel();
        let attempt2 = Arc::clone(&attempt);
        let takeover = std::thread::spawn(move || {
            let d = attempt2.install_uncertain_takeover("test stalled lock open");
            let _ = tx.send(d);
        });
        // Join FIRST: the record-store lock is a single global
        // mutex, so an unjoined takeover thread still stalled on
        // I/O would hold it and pollute the next test's try-lock.
        // The recv_timeout result (kept) is what proves the bound.
        let received = rx.recv_timeout(std::time::Duration::from_millis(1000));
        takeover.join().expect("takeover joins");
        let returned = match received {
            Ok(d) => d,
            Err(_) => rx
                .recv()
                .expect("the joined takeover must have sent its disposition"),
        };
        assert!(
            matches!(returned, AttemptDisposition::Pending),
            "the takeover must return Pending, not block or claim: {returned:?}"
        );
        assert!(
            !test_store_lock_fault_entered_open(&dir),
            "the bounded takeover must never open the lock file"
        );
        let (records, _) = load_attempt_records(&dir);
        assert!(
            records.is_empty(),
            "a Pending takeover must write no record: {records:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR7 P1.2 — the bounded takeover must return Pending within
    // its bound when its OWN append would stall (lock uncontended):
    // a successful try-lock must not lead to synchronous I/O on
    // the caller path. (FR6: the locked takeover stalls on its own
    // append.)
    #[test]
    fn fr7_takeover_returns_pending_when_append_would_stall() {
        let dir = std::env::temp_dir().join("owned_process_fr7_takeover_append_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let attempt = OwnedAttempt::reserve(id.clone(), Deadlines::for_tests());
        attempt.set_record_dir(dir.clone());
        let guard = AppendFaultGuard::set(&dir, 2000, false);
        let (tx, rx) = std::sync::mpsc::channel();
        let attempt2 = Arc::clone(&attempt);
        let takeover = std::thread::spawn(move || {
            let d = attempt2.install_uncertain_takeover("test stalled append");
            let _ = tx.send(d);
        });
        // Join FIRST: the record-store lock is a single global
        // mutex — see the lock-open test above.
        let received = rx.recv_timeout(std::time::Duration::from_millis(1000));
        takeover.join().expect("takeover joins");
        let returned = match received {
            Ok(d) => d,
            Err(_) => rx
                .recv()
                .expect("the joined takeover must have sent its disposition"),
        };
        assert!(
            matches!(returned, AttemptDisposition::Pending),
            "the takeover must return Pending, not block or claim: {returned:?}"
        );
        drop(guard);
        let (records, _) = load_attempt_records(&dir);
        assert!(
            records.is_empty(),
            "a Pending takeover must write no record: {records:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR7 P1.2 — a caller deadline performs no mutation at all:
    // no record, no published disposition, no generation bump.
    // (FR6: the takeover bumps the generation, appends, and
    // publishes uncertainty.)
    #[test]
    fn fr7_takeover_caller_deadline_no_mutation() {
        let dir = std::env::temp_dir().join("owned_process_fr7_takeover_no_mutation_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let attempt = OwnedAttempt::reserve(id.clone(), Deadlines::for_tests());
        attempt.set_record_dir(dir.clone());
        let generation_before = attempt
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .terminal_generation;
        let guard = AppendFaultGuard::set(&dir, 2000, false);
        let (tx, rx) = std::sync::mpsc::channel();
        let attempt2 = Arc::clone(&attempt);
        let takeover = std::thread::spawn(move || {
            let d = attempt2.install_uncertain_takeover("test deadline no mutation");
            let _ = tx.send(d);
        });
        // Join FIRST: the record-store lock is a single global
        // mutex — see the lock-open test above.
        let received = rx.recv_timeout(std::time::Duration::from_millis(1000));
        takeover.join().expect("takeover joins");
        let returned = match received {
            Ok(d) => d,
            Err(_) => rx
                .recv()
                .expect("the joined takeover must have sent its disposition"),
        };
        assert!(
            matches!(returned, AttemptDisposition::Pending),
            "the takeover must return Pending: {returned:?}"
        );
        drop(guard);
        let (records, _) = load_attempt_records(&dir);
        assert!(
            records.is_empty(),
            "a Pending takeover must write no record: {records:?}"
        );
        let st = attempt.inner.lock().unwrap_or_else(|e| e.into_inner());
        assert!(
            st.disposition.is_none(),
            "a Pending takeover must publish no disposition: {:?}",
            st.disposition
        );
        assert_eq!(
            st.terminal_generation, generation_before,
            "a Pending takeover must not bump the generation"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR7 P1.3 — a failed sync whose rollback truncation also fails
    // leaves unproven bytes in the file: the load must warn that
    // the history is uncertain, and no decision may certify the
    // record. (FR6: the bytes parse as a valid record with no
    // warning, so a restart would certify them.)
    #[test]
    fn fr7_failed_truncate_poisons_store() {
        let dir = std::env::temp_dir().join("owned_process_fr7_fail_truncate_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        test_append_fault_set_sync(&dir, true);
        test_append_fault_set_truncate(&dir, true);
        assert!(
            append_attempt_record(&dir, &fr7_clean_record()).is_err(),
            "a failed sync must fail the append"
        );
        // The unproven bytes stay in the file (the truncation failed).
        let text = std::fs::read_to_string(dir.join("att-test-001.jsonl"))
            .expect("record file must exist");
        assert!(
            text.contains("\"disposition\":\"succeeded\""),
            "with a failed truncation the unproven bytes stay in the file: {text}"
        );
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            warnings.iter().any(|w| w.contains("uncertain")),
            "the load must warn that the history is uncertain: {warnings:?}"
        );
        // No decision may certify the unproven record: a restart
        // reports the store unavailable until it is reconciled.
        let fresh = AttemptRegistry::new();
        let (restored, warnings) = fresh.restore_blocked(&dir);
        assert_eq!(restored, 0, "an uncertain write must restore nothing");
        assert!(
            warnings.iter().any(|w| w.contains("uncertain")),
            "a restart must see the uncertain write: {warnings:?}"
        );
        assert!(
            fresh.record_store_unavailable().is_some(),
            "the store must be unavailable until the uncertain write is reconciled"
        );
        assert!(
            records.is_empty() || !records.iter().any(|r| r.disposition == "succeeded"),
            "an unproven clean record must never load as certification: {records:?}"
        );
        test_append_fault_set_sync(&dir, false);
        test_append_fault_set_truncate(&dir, false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR7 P1.3 — a partial write must be rolled back (the file
    // returns to its prior length) or the store marked uncertain;
    // a torn record must never load. (FR6: the write error returns
    // early with no rollback, so the torn bytes stay readable.)
    #[test]
    fn fr7_partial_write_rolls_back_or_poisons() {
        let dir = std::env::temp_dir().join("owned_process_fr7_partial_write_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        test_append_fault_set_partial(&dir, true);
        assert!(
            append_attempt_record(&dir, &fr7_clean_record()).is_err(),
            "a partial write must fail the append"
        );
        let len = std::fs::metadata(dir.join("att-test-001.jsonl"))
            .map(|m| m.len())
            .unwrap_or(0);
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            len == 0 || warnings.iter().any(|w| w.contains("uncertain")),
            "a partial write must be rolled back (empty file) or marked uncertain: len={len}, warnings={warnings:?}"
        );
        assert!(
            records.is_empty(),
            "a torn record must never load: {records:?}"
        );
        test_append_fault_set_partial(&dir, false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR7 P1.3 — crash/restart: an unproven clean write (failed
    // sync, failed truncation) must not be treated as a decision
    // by a fresh registry. (FR6: the bytes parse cleanly with no
    // warning, so the restart certifies them.)
    #[test]
    fn fr7_crash_restart_keeps_uncertain_pending() {
        let dir = std::env::temp_dir().join("owned_process_fr7_crash_restart_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        test_append_fault_set_sync(&dir, true);
        test_append_fault_set_truncate(&dir, true);
        assert!(
            append_attempt_record(&dir, &fr7_clean_record()).is_err(),
            "the unproven append must fail"
        );
        let fresh = AttemptRegistry::new();
        let (restored, warnings) = fresh.restore_blocked(&dir);
        assert_eq!(restored, 0, "an uncertain write must restore nothing");
        assert!(
            warnings.iter().any(|w| w.contains("uncertain")),
            "a restart must see the uncertain write: {warnings:?}"
        );
        assert!(
            fresh.record_store_unavailable().is_some(),
            "the store must be unavailable until the uncertain write is reconciled"
        );
        assert!(
            !fresh.is_blocked("proj-test", "step-test"),
            "no clean decision may be certified from an unproven write"
        );
        test_append_fault_set_sync(&dir, false);
        test_append_fault_set_truncate(&dir, false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR7 P1.3 — a failed directory sync must fail the append: the
    // directory sync is required, not best-effort. (FR6: the
    // failure is ignored and the append succeeds.)
    #[test]
    fn fr7_failed_dir_sync_fails_append() {
        let dir = std::env::temp_dir().join("owned_process_fr7_dir_sync_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        test_append_fault_set_dir_sync(&dir, true);
        assert!(
            append_attempt_record(&dir, &fr7_clean_record()).is_err(),
            "a failed directory sync must fail the append"
        );
        test_append_fault_set_dir_sync(&dir, false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR7 P1.3 — a conflicting tie must refuse the terminal commit
    // instead of minting a higher generation: the commit returns
    // Uncertain, mints no generation, appends no terminal record,
    // and the cleanup-pending record stays (the key stays blocked).
    // (FR6: the commit supersedes the tie with a fresh generation
    // and publishes clean.)
    #[test]
    fn fr7_conflicting_tie_refuses_commit() {
        let dir = std::env::temp_dir().join("owned_process_fr7_tie_refuses_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cache_root = std::env::temp_dir().join("owned_process_fr7_tie_refuses_cache");
        let _ = std::fs::remove_dir_all(&cache_root);
        let staging = fr6_staging_file(&cache_root);
        // A conflicting tie for the test identity: same generation,
        // disagreeing terminal records.
        let id = test_identity();
        let clean = AttemptRecord::from_disposition(
            &id,
            AttemptPhase::Reconciled,
            &AttemptDisposition::Succeeded {
                exit_code: 0,
                result_frame: String::new(),
                publication_proof: "test:clean".to_string(),
                late_commit: false,
            },
        )
        .with_generation(5);
        let failed = AttemptRecord::from_disposition(
            &id,
            AttemptPhase::Reconciled,
            &AttemptDisposition::Failed {
                reason: "boom".to_string(),
            },
        )
        .with_generation(5);
        append_attempt_record(&dir, &clean).expect("place the clean tie record");
        append_attempt_record(&dir, &failed).expect("place the failed tie record");
        let attempt = fr6_terminal_ready_attempt(&dir, &cache_root);
        let returned = attempt.set_terminal(AttemptDisposition::Succeeded {
            exit_code: 0,
            result_frame: String::new(),
            publication_proof: "test:clean".to_string(),
            late_commit: false,
        });
        assert!(
            matches!(returned, AttemptDisposition::Uncertain { .. }),
            "a commit over a conflicting tie must be Uncertain, never clean: {returned:?}"
        );
        assert!(
            !staging.exists(),
            "the verified cleanup ran before the refused commit"
        );
        assert!(
            attempt.last_record_error().is_some(),
            "the refusal must be recorded: {:?}",
            attempt.last_record_error()
        );
        let (records, _) = load_attempt_records(&dir);
        assert_eq!(
            records.iter().map(|r| r.generation).max(),
            Some(5),
            "the refused commit must mint no higher generation: {records:?}"
        );
        assert!(
            !records
                .iter()
                .any(|r| r.disposition == "succeeded" && r.generation > 5),
            "no clean record may supersede the tie: {records:?}"
        );
        assert!(
            records.iter().any(|r| r.disposition == "cleanup_pending"),
            "the cleanup-pending record must stay: the key stays blocked: {records:?}"
        );
        // Restart: the tie poisons the key (never a single outcome).
        let fresh = AttemptRegistry::new();
        let (restored, warnings) = fresh.restore_blocked(&dir);
        assert_eq!(restored, 0, "a conflicting tie must restore nothing");
        assert!(
            warnings.iter().any(|w| w.contains("conflict")),
            "a restart must see the conflict: {warnings:?}"
        );
        assert!(fresh.is_blocked("proj-test", "step-test"));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&cache_root);
    }

    // FR7 P1.1 — an arbitrary reference cannot certify: a
    // reconciled record carrying unproved evidence, placed by a
    // direct write, must not verify — and the operator helper must
    // still refuse to write it. (FR6 already pins the verify
    // refusal; FR7 pins it again under the new regime where no
    // production code can manufacture the evidence at all.)
    #[test]
    fn fr7_arbitrary_reference_cannot_certify() {
        let dir = std::env::temp_dir().join("owned_process_fr7_arbitrary_ref_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let (_registry, _attempt) = blocked_attempt_in_store(&dir);
        append_attempt_record(
            &dir,
            &AttemptRecord::reconciled(
                &id,
                &ReconciliationEvidence::unproved("op: arbitrary reference, nothing verified"),
            ),
        )
        .unwrap();
        let registry = restored_registry_for_store(&dir);
        assert!(
            registry
                .verify_reconciliation_successor(&id, "op: arbitrary reference, nothing verified")
                .is_err(),
            "a successor for a record with no typed verified evidence must be refused"
        );
        assert!(
            append_reconciled_record(
                &dir,
                &id,
                &ReconciliationEvidence::unproved("op: another unproved reference"),
            )
            .is_err(),
            "the operator helper must refuse unproved evidence at write time"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR7 P1.3 — a persistent sync failure never certifies clean:
    // every append fails, the terminal install is Uncertain, the
    // failure is recorded, and no `succeeded` record exists.
    #[test]
    fn fr7_persistent_sync_failure_never_certifies_clean() {
        let dir = std::env::temp_dir().join("owned_process_fr7_persistent_sync_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cache_root = std::env::temp_dir().join("owned_process_fr7_persistent_sync_cache");
        let _ = std::fs::remove_dir_all(&cache_root);
        let attempt = fr6_terminal_ready_attempt(&dir, &cache_root);
        test_append_fault_set_sync(&dir, true);
        let returned = attempt.set_terminal(AttemptDisposition::Succeeded {
            exit_code: 0,
            result_frame: String::new(),
            publication_proof: "test:clean".to_string(),
            late_commit: false,
        });
        assert!(
            matches!(returned, AttemptDisposition::Uncertain { .. }),
            "a persistent sync failure must be Uncertain, never clean: {returned:?}"
        );
        assert!(
            attempt.last_record_error().is_some(),
            "the sync failure must be recorded"
        );
        let (records, _) = load_attempt_records(&dir);
        assert!(
            !records.iter().any(|r| r.disposition == "succeeded"),
            "no clean record may be certified under a persistent sync failure: {records:?}"
        );
        test_append_fault_set_sync(&dir, false);
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&cache_root);
    }

    // FR7 P1.3 — a metadata error fails the append before any
    // write: the prior history is untouched. (Guard: the failure
    // mode is the same on the old code — the ordering is what is
    // pinned.)
    #[cfg(unix)]
    #[test]
    fn fr7_metadata_error_fails_before_write() {
        let dir = std::env::temp_dir().join("owned_process_fr7_metadata_error_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // A symlink loop: metadata fails with ELOOP.
        let target = dir.join("att-test-001.jsonl");
        std::os::unix::fs::symlink(&target, &target).unwrap();
        assert!(
            append_attempt_record(&dir, &fr7_clean_record()).is_err(),
            "an append must fail when the prior length cannot be established"
        );
        // The loop is untouched: still a symlink, no regular file
        // replaced it.
        assert!(
            std::fs::symlink_metadata(&target)
                .unwrap()
                .file_type()
                .is_symlink(),
            "a failed append must not replace the prior history"
        );
        let (records, _) = load_attempt_records(&dir);
        assert!(
            records.is_empty(),
            "no record may load from an unreadable history: {records:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR7 P1.1 — the lock file identity is stable across
    // acquisitions: the file is never unlinked/recreated, so the
    // OS lock always names the same file. (Guard: already true on
    // the old code.)
    #[cfg(unix)]
    #[test]
    fn fr7_lock_identity_stable() {
        use std::os::unix::fs::MetadataExt;
        let dir = std::env::temp_dir().join("owned_process_fr7_lock_identity_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let first = {
            let _guard = record_store_lock_for(Some(&dir))
                .expect("the lock must acquire for the identity check");
            std::fs::metadata(dir.join(".store.lock")).unwrap()
        };
        let second = {
            let _guard = record_store_lock_for(Some(&dir))
                .expect("the lock must acquire for the identity check");
            std::fs::metadata(dir.join(".store.lock")).unwrap()
        };
        assert_eq!(
            (first.dev(), first.ino()),
            (second.dev(), second.ino()),
            "the lock file identity must be stable across acquisitions"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR7 P1.1 — hidden child-process helper: when
    // FR7_LOCK_HOLDER_DIR is set, hold the store lock for
    // FR7_LOCK_HOLDER_SECS and signal readiness via
    // FR7_LOCK_HOLDER_READY. Otherwise a no-op pass (normal suite
    // runs execute it trivially).
    #[test]
    fn fr7_lock_holder_child_process() {
        let Ok(dir) = std::env::var("FR7_LOCK_HOLDER_DIR") else {
            return;
        };
        let ready = std::env::var("FR7_LOCK_HOLDER_READY").expect("FR7_LOCK_HOLDER_READY");
        let secs: u64 = std::env::var("FR7_LOCK_HOLDER_SECS")
            .unwrap_or_else(|_| "2".into())
            .parse()
            .expect("FR7_LOCK_HOLDER_SECS parses");
        let dir = PathBuf::from(dir);
        let _guard = record_store_lock_for(Some(&dir))
            .expect("the lock-holder child must acquire the store lock");
        std::fs::write(&ready, b"ready").expect("signal readiness");
        std::thread::sleep(std::time::Duration::from_secs(secs));
    }

    // FR7 P1.3 — the ambiguous-history helper: a warning names
    // the attempt's own file, or is a dir-level read failure, or
    // is a `conflict:` for that attempt. Warnings about other
    // attempts, or clean loads, are not ambiguous for this one.
    #[test]
    fn fr7_store_history_ambiguous_for_attempt() {
        let attempt = "att-test-001";
        let own_uncertain = "uncertain write /tmp/store/att-test-001.jsonl:1: record has no commit line; skipped"
            .to_string();
        let own_malformed = "uncertain record /tmp/store/att-test-001.jsonl:1: malformed line; skipped"
            .to_string();
        let dir_read = "cannot read record dir /tmp/store: No such file or directory (os error 2)"
            .to_string();
        let dir_entry =
            "cannot read record dir entry in /tmp/store: Permission denied (os error 13)"
                .to_string();
        let own_conflict = "conflict: attempt proj-test/step-test/att-test-001 (token tok-test-001) has conflicting terminal records at generation 5: succeeded vs failed"
            .to_string();
        let other_uncertain = "uncertain write /tmp/store/att-other.jsonl:1: record has no commit line; skipped"
            .to_string();
        let other_conflict = "conflict: attempt proj-test/step-test/att-other (token tok-other) has conflicting terminal records at generation 5: succeeded vs failed"
            .to_string();
        let unavailable = "record store unavailable: record store lock open failed: File exists (os error 17); no records loaded"
            .to_string();
        // Own file, by path.
        assert!(store_history_ambiguous_for_attempt(
            &[own_uncertain],
            attempt
        ));
        // Own file, malformed line.
        assert!(store_history_ambiguous_for_attempt(
            &[own_malformed],
            attempt
        ));
        // Dir-level read failure (the whole store is unreadable).
        assert!(store_history_ambiguous_for_attempt(&[dir_read], attempt));
        assert!(store_history_ambiguous_for_attempt(
            &[dir_entry],
            attempt
        ));
        // A conflict for this attempt.
        assert!(store_history_ambiguous_for_attempt(
            &[own_conflict],
            attempt
        ));
        // A clean load is not ambiguous.
        assert!(!store_history_ambiguous_for_attempt(&[], attempt));
        // Another attempt's file is not ambiguous for this one.
        assert!(!store_history_ambiguous_for_attempt(
            &[other_uncertain],
            attempt
        ));
        // A conflict for another attempt is not ambiguous here.
        assert!(!store_history_ambiguous_for_attempt(
            &[other_conflict],
            attempt
        ));
        // An unavailable-store warning names no file: not
        // ambiguous by itself (the caller that sees it already
        // refuses on the load failure).
        assert!(!store_history_ambiguous_for_attempt(
            &[unavailable],
            attempt
        ));
    }

    // FR7 P1.1 — the interprocess lock actually excludes a
    // separate process: while the child holds the OS lock, the
    // try-lock times out (never degrades); after the child exits,
    // the OS releases the lock (no stale lock).
    #[test]
    fn fr7_interprocess_lock_excludes_separate_process() {
        let dir = std::env::temp_dir().join("owned_process_fr7_separate_process_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let ready = std::env::temp_dir().join("owned_process_fr7_lock_holder_ready");
        let _ = std::fs::remove_file(&ready);
        let exe = std::env::current_exe().expect("current test exe");
        let mut child = std::process::Command::new(exe)
            .args([
                "--exact",
                "owned_process::tests::fr7_lock_holder_child_process",
                "--nocapture",
            ])
            .env("FR7_LOCK_HOLDER_DIR", &dir)
            .env("FR7_LOCK_HOLDER_READY", &ready)
            .env("FR7_LOCK_HOLDER_SECS", "3")
            .spawn()
            .expect("spawn the lock-holder child");
        let start = std::time::Instant::now();
        loop {
            if ready.exists() {
                break;
            }
            if start.elapsed() > std::time::Duration::from_secs(10) {
                panic!("the lock-holder child never signalled readiness");
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let tried = try_record_store_lock_for(Some(&dir), std::time::Duration::from_millis(250))
            .expect("the try-lock must not error while another process holds the OS lock");
        assert!(
            tried.is_none(),
            "the try-lock must not acquire while another process holds the OS lock"
        );
        let status = child.wait().expect("the lock-holder child joins");
        assert!(status.success(), "the lock-holder child must exit cleanly");
        let _guard =
            record_store_lock_for(Some(&dir)).expect("the lock must acquire after the child exits");
        let _ = std::fs::remove_file(&ready);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Fix round 19, P1.2: the nonblocking contention probe is
    // the evidence the deterministic reservation race rests on,
    // so its semantics are proved here in the lib suite (which
    // runs in this VM), not only in the un-runnable app-crate
    // real-process tests. A probe acquires the free lock; a
    // second probe while the first file is held observes
    // `Contended`; a guard built from the probed file keeps the
    // lock held (dropping the guard frees it); and with the
    // bypass fault armed the probe reports `Acquired` without
    // any OS exclusion, so a second probe also acquires.
    #[test]
    fn fr19_store_lock_probe_reports_observed_contention() {
        let dir = std::env::temp_dir().join("owned_process_fr19_probe_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // Free lock: the probe acquires.
        let StoreLockProbe::Acquired(probed_file) =
            probe_store_lock(&dir).expect("a probe of a free lock must not error")
        else {
            panic!("a probe of a free lock must acquire, not report contention");
        };
        // While the probed file is held, a second probe observes
        // contention — the OS reports WouldBlock.
        assert!(
            matches!(
                probe_store_lock(&dir).expect("a contended probe must not error"),
                StoreLockProbe::Contended
            ),
            "a second probe must observe contention while the first file is held"
        );
        // A guard built from the probed file keeps the lock held
        // across the handoff (the probe and the acquisition are
        // one atomic step — no free-lock window in between).
        let guard = acquire_record_store_guard_with_file(probed_file)
            .expect("a guard around a probed file must build");
        assert!(
            matches!(
                probe_store_lock(&dir).expect("a contended probe must not error"),
                StoreLockProbe::Contended
            ),
            "a probe must still observe contention while the guard holds the probed file"
        );
        drop(guard);
        // Dropping the guard releases the lock: the next probe
        // acquires again.
        assert!(
            matches!(
                probe_store_lock(&dir).expect("a probe after release must not error"),
                StoreLockProbe::Acquired(_)
            ),
            "a probe must acquire again once the guard is dropped"
        );
        // With the bypass fault armed there is no OS exclusion:
        // both probes acquire.
        let _bypass = StoreLockFaultGuard::set(
            &dir,
            TestStoreLockFault {
                bypass_lock: true,
                ..Default::default()
            },
        );
        assert!(
            matches!(
                probe_store_lock(&dir).expect("a bypassed probe must not error"),
                StoreLockProbe::Acquired(_)
            ),
            "a bypassed probe must acquire"
        );
        assert!(
            matches!(
                probe_store_lock(&dir).expect("a second bypassed probe must not error"),
                StoreLockProbe::Acquired(_)
            ),
            "a second bypassed probe must also acquire — there is no exclusion to contend with"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR23 — the Windows lock-contention classification: on real
    // Windows a contended `fs2` lock surfaces as raw OS error 33
    // (`ERROR_LOCK_VIOLATION`), which stdlib does NOT map to
    // `WouldBlock` — so the classifier must accept the raw code,
    // not only the kind. A synthetic error carrying raw 33 must
    // classify as contention on every platform (the raw code is
    // stored as given), and a non-contention error must not.
    #[test]
    fn fr23_lock_contention_accepts_raw_os_error_33() {
        let win = std::io::Error::from_raw_os_error(33);
        assert!(
            is_lock_contention(&win),
            "raw OS error 33 (Windows ERROR_LOCK_VIOLATION) must classify as contention"
        );
        let would_block = std::io::Error::from(std::io::ErrorKind::WouldBlock);
        assert!(
            is_lock_contention(&would_block),
            "WouldBlock must still classify as contention"
        );
        let other = std::io::Error::from_raw_os_error(2);
        assert!(
            !is_lock_contention(&other),
            "a non-contention error (raw 2) must not classify as contention"
        );
    }

    // ------------------------------------------------------------------
    // FR8 red-before tests (verdict drop e84d5deea, PR #874 NEEDS
    // CHANGES at 1fb87ee7). Tests-first: the seams (fail_second_sync,
    // fail_recovery_*) exist on the unfixed head, so these compile
    // there and fail for the intended defects; the implementation
    // makes them pass. Guards are marked as such.
    // ------------------------------------------------------------------

    /// Serialize one framed pair for `record` (frame line +
    /// commit line, each newline-terminated), as the append
    /// writes them.
    fn fr8_pair_text(record: &AttemptRecord) -> String {
        let digest = record_digest(record);
        let frame = serde_json::to_string(&FramedRecord {
            v: 1,
            sha256: digest.clone(),
            record: record.clone(),
        })
        .expect("frame serializes");
        let commit = serde_json::to_string(&FramedCommit {
            v: 1,
            commit: digest,
        })
        .expect("commit serializes");
        format!("{frame}\n{commit}\n")
    }

    /// Just the frame line for `record` (no commit line).
    fn fr8_frame_text(record: &AttemptRecord) -> String {
        let digest = record_digest(record);
        let frame = serde_json::to_string(&FramedRecord {
            v: 1,
            sha256: digest,
            record: record.clone(),
        })
        .expect("frame serializes");
        format!("{frame}\n")
    }

    /// Just the commit line for `record` (no frame line).
    fn fr8_commit_text(record: &AttemptRecord) -> String {
        let commit = serde_json::to_string(&FramedCommit {
            v: 1,
            commit: record_digest(record),
        })
        .expect("commit serializes");
        format!("{commit}\n")
    }

    // FR8 P1 — a second-sync-only failure must fail the append:
    // the frame sync succeeds, the commit line is written, then
    // its sync fails. The existing fail_sync seam fails the FIRST
    // sync and never exercises this. (FR7: no seam for the second
    // sync at all, so the append succeeds.)
    #[test]
    fn fr8_second_sync_failure_is_caller_uncertain_but_recoverable() {
        let dir = std::env::temp_dir().join("owned_process_fr8_second_sync_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        test_append_fault_set_second_sync(&dir, true);
        test_append_fault_set_truncate(&dir, true);
        assert!(
            append_attempt_record(&dir, &fr7_clean_record()).is_err(),
            "a failed commit sync must fail the append"
        );
        // The complete pair stays readable (the rollback failed).
        let text = std::fs::read_to_string(dir.join("att-test-001.jsonl"))
            .expect("record file must exist");
        assert!(
            text.contains("\"disposition\":\"succeeded\""),
            "with a failed truncation the complete pair stays in the file: {text}"
        );
        // The caller's response is pending/uncertain — the append
        // could not prove durability — but the pair is complete,
        // so a later load recovers it as a committed outcome once
        // the compound guard passes. The two are explicitly
        // distinct: the Err above is not a claim the record is
        // absent, and the recovery below is not a claim the
        // append succeeded.
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            warnings.is_empty(),
            "a complete pair that passes the guard recovers with no warning: {warnings:?}"
        );
        assert_eq!(
            records.len(),
            1,
            "a complete pair that passes the compound guard recovers as committed: {records:?}"
        );
        assert_eq!(records[0].disposition, "succeeded");
        test_append_fault_set_second_sync(&dir, false);
        test_append_fault_set_truncate(&dir, false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR8 P1 — a persistent recovery file-sync failure HOLDs: a
    // structurally complete pair must not certify when its
    // durability cannot be re-proven on recovery. (FR7: the
    // loader has no recovery sync and certifies by digest
    // membership alone.)
    #[test]
    fn fr8_persistent_recovery_sync_failure_holds() {
        let dir = std::env::temp_dir().join("owned_process_fr8_recovery_sync_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("att-test-001.jsonl"),
            fr8_pair_text(&fr7_clean_record()),
        )
        .unwrap();
        test_append_fault_set_recovery_sync(&dir, true);
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            records.is_empty(),
            "a pair whose recovery sync fails must not certify: {records:?}"
        );
        assert!(
            warnings
                .iter()
                .any(|w| w.contains("uncertain") && w.contains("att-test-001.jsonl")),
            "the load must warn that recovery failed: {warnings:?}"
        );
        test_append_fault_set_recovery_sync(&dir, false);
        let (records, warnings) = load_attempt_records(&dir);
        assert_eq!(
            records.len(),
            1,
            "clearing the fault recovers the pair: {records:?}"
        );
        assert!(
            warnings.is_empty(),
            "a recovered pair warns nothing: {warnings:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR8 P1 — a persistent recovery directory-sync failure
    // HOLDs, same as the file sync. (FR7: no recovery sync at
    // all.)
    #[test]
    fn fr8_persistent_recovery_dir_sync_failure_holds() {
        let dir = std::env::temp_dir().join("owned_process_fr8_recovery_dir_sync_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("att-test-001.jsonl"),
            fr8_pair_text(&fr7_clean_record()),
        )
        .unwrap();
        test_append_fault_set_recovery_dir_sync(&dir, true);
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            records.is_empty(),
            "a pair whose recovery directory sync fails must not certify: {records:?}"
        );
        assert!(
            warnings
                .iter()
                .any(|w| w.contains("uncertain") && w.contains("att-test-001.jsonl")),
            "the load must warn that recovery failed: {warnings:?}"
        );
        test_append_fault_set_recovery_dir_sync(&dir, false);
        let (records, warnings) = load_attempt_records(&dir);
        assert_eq!(
            records.len(),
            1,
            "clearing the fault recovers the pair: {records:?}"
        );
        assert!(
            warnings.is_empty(),
            "a recovered pair warns nothing: {warnings:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR8 P1 — a failed exact readback on recovery HOLDs: the
    // bytes re-read differ from the first read, so the pair is
    // not proven durable. (FR7: no readback on recovery.)
    #[test]
    fn fr8_recovery_readback_failure_holds() {
        let dir = std::env::temp_dir().join("owned_process_fr8_recovery_readback_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("att-test-001.jsonl"),
            fr8_pair_text(&fr7_clean_record()),
        )
        .unwrap();
        test_append_fault_set_recovery_readback(&dir, true);
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            records.is_empty(),
            "a pair whose recovery readback fails must not certify: {records:?}"
        );
        assert!(
            warnings
                .iter()
                .any(|w| w.contains("uncertain") && w.contains("att-test-001.jsonl")),
            "the load must warn that recovery failed: {warnings:?}"
        );
        test_append_fault_set_recovery_readback(&dir, false);
        let (records, warnings) = load_attempt_records(&dir);
        assert_eq!(
            records.len(),
            1,
            "clearing the fault recovers the pair: {records:?}"
        );
        assert!(
            warnings.is_empty(),
            "a recovered pair warns nothing: {warnings:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR8 P1 — directory sync failure with a failed rollback:
    // the append fails, the complete pair stays readable, and
    // the loader HOLDs while its own recovery directory sync
    // also fails — then recovers once the recovery sync passes.
    // (FR7: the guarded load does not exist, so the pair
    // certifies immediately.)
    #[test]
    fn fr8_dir_sync_failure_with_failed_rollback_holds_until_recovery() {
        let dir = std::env::temp_dir().join("owned_process_fr8_dir_sync_rollback_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        test_append_fault_set_dir_sync(&dir, true);
        test_append_fault_set_truncate(&dir, true);
        assert!(
            append_attempt_record(&dir, &fr7_clean_record()).is_err(),
            "a failed directory sync must fail the append"
        );
        let text = std::fs::read_to_string(dir.join("att-test-001.jsonl"))
            .expect("record file must exist");
        assert!(
            text.contains("\"disposition\":\"succeeded\""),
            "with a failed truncation the complete pair stays in the file: {text}"
        );
        test_append_fault_set_recovery_dir_sync(&dir, true);
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            records.is_empty(),
            "the pair must not certify while recovery directory sync fails: {records:?}"
        );
        assert!(
            warnings
                .iter()
                .any(|w| w.contains("uncertain") && w.contains("att-test-001.jsonl")),
            "the load must warn that recovery failed: {warnings:?}"
        );
        test_append_fault_set_recovery_dir_sync(&dir, false);
        let (records, warnings) = load_attempt_records(&dir);
        assert_eq!(
            records.len(),
            1,
            "the pair recovers once the guard passes: {records:?}"
        );
        assert!(
            warnings.is_empty(),
            "a recovered pair warns nothing: {warnings:?}"
        );
        test_append_fault_set_dir_sync(&dir, false);
        test_append_fault_set_truncate(&dir, false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR8 P1 — crash before rollback: the commit line was
    // written, then the process died before any rollback. The
    // pair recovers ONLY under the compound guard — never by
    // digest membership alone. (FR7: the unguarded loader
    // certifies it immediately.)
    #[test]
    fn fr8_crash_before_rollback_recovers_only_under_guard() {
        let dir = std::env::temp_dir().join("owned_process_fr8_crash_rollback_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // The bytes as a crash would leave them: a complete
        // pair, written directly, no append call.
        std::fs::write(
            dir.join("att-test-001.jsonl"),
            fr8_pair_text(&fr7_clean_record()),
        )
        .unwrap();
        test_append_fault_set_recovery_sync(&dir, true);
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            records.is_empty(),
            "a crash-leftover pair must not certify while its recovery sync fails: {records:?}"
        );
        assert!(
            warnings
                .iter()
                .any(|w| w.contains("uncertain") && w.contains("att-test-001.jsonl")),
            "the load must warn that recovery failed: {warnings:?}"
        );
        test_append_fault_set_recovery_sync(&dir, false);
        let (records, warnings) = load_attempt_records(&dir);
        assert_eq!(
            records.len(),
            1,
            "a complete pair recovers once its durability is re-proven: {records:?}"
        );
        assert!(
            warnings.is_empty(),
            "a recovered pair warns nothing: {warnings:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR8 P1 — a commit before its frame is rejected: the commit
    // is an orphan, the frame has no commit, nothing certifies.
    // (FR7: the HashSet matches the digest anywhere, so the
    // frame certifies.)
    #[test]
    fn fr8_commit_before_frame_is_rejected() {
        let dir = std::env::temp_dir().join("owned_process_fr8_commit_first_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let record = fr7_clean_record();
        let text = format!(
            "{}{}",
            fr8_commit_text(&record),
            fr8_frame_text(&record)
        );
        std::fs::write(dir.join("att-test-001.jsonl"), text).unwrap();
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            records.is_empty(),
            "a commit before its frame must certify nothing: {records:?}"
        );
        assert!(
            warnings.iter().any(|w| w.contains("orphan")),
            "an orphan commit must warn: {warnings:?}"
        );
        assert!(
            warnings.iter().any(|w| w.contains("no commit")),
            "the frame without its commit must warn: {warnings:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR8 P1 — an orphan commit (no frame at all) is rejected
    // with a warning, not silently collected. (FR7: the digest
    // is inserted into the set with no warning.)
    #[test]
    fn fr8_orphan_commit_is_rejected() {
        let dir = std::env::temp_dir().join("owned_process_fr8_orphan_commit_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("att-test-001.jsonl"),
            fr8_commit_text(&fr7_clean_record()),
        )
        .unwrap();
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            records.is_empty(),
            "an orphan commit certifies nothing: {records:?}"
        );
        assert!(
            warnings.iter().any(|w| w.contains("orphan")),
            "an orphan commit must warn: {warnings:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR8 P1 — a duplicate commit line (a second commit with no
    // pending frame) is rejected with a warning; the first pair
    // still certifies. (FR7: the HashSet dedupes silently, no
    // warning.)
    #[test]
    fn fr8_duplicate_commit_line_is_rejected() {
        let dir = std::env::temp_dir().join("owned_process_fr8_dup_commit_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let record = fr7_clean_record();
        let text = format!(
            "{}{}{}",
            fr8_frame_text(&record),
            fr8_commit_text(&record),
            fr8_commit_text(&record)
        );
        std::fs::write(dir.join("att-test-001.jsonl"), text).unwrap();
        let (records, warnings) = load_attempt_records(&dir);
        assert_eq!(
            records.len(),
            1,
            "the first pair still certifies: {records:?}"
        );
        assert!(
            warnings.iter().any(|w| w.contains("orphan")),
            "the extra commit line must warn: {warnings:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR8 P1 — one old commit must not certify a later identical
    // uncommitted frame: the second frame has no commit of its
    // own, so only the first pair certifies. (FR7: the HashSet
    // matches the digest anywhere, so BOTH frames certify.)
    #[test]
    fn fr8_old_commit_cannot_certify_later_identical_frame() {
        let dir = std::env::temp_dir().join("owned_process_fr8_old_commit_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let record = fr7_clean_record();
        let text = format!(
            "{}{}{}",
            fr8_frame_text(&record),
            fr8_commit_text(&record),
            fr8_frame_text(&record)
        );
        std::fs::write(dir.join("att-test-001.jsonl"), text).unwrap();
        let (records, warnings) = load_attempt_records(&dir);
        assert_eq!(
            records.len(),
            1,
            "only the pair with its own commit certifies: {records:?}"
        );
        assert!(
            warnings.iter().any(|w| w.contains("no commit")),
            "the later frame without its own commit must warn: {warnings:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR8 P1 — a final JSON line without its newline terminator
    // is a torn/interrupted append and is never certified, even
    // when it parses. (FR7: `text.lines()` yields it and the
    // commit certifies.)
    #[test]
    fn fr8_final_line_without_newline_is_torn() {
        let dir = std::env::temp_dir().join("owned_process_fr8_no_newline_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut text = fr8_pair_text(&fr7_clean_record());
        text.pop();
        assert!(!text.ends_with('\n'), "the test must drop the final newline");
        std::fs::write(dir.join("att-test-001.jsonl"), text).unwrap();
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            records.is_empty(),
            "a commit line without its newline terminator is torn, never certified: {records:?}"
        );
        assert!(
            warnings.iter().any(|w| w.contains("no newline")),
            "the torn line must warn: {warnings:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR8 P1 — recovery warnings HOLD every authority path:
    // verify and release refuse while the recovery sync fails,
    // and the key stays blocked. (FR7: verify succeeds, because
    // the loader certifies without a guard.)
    #[test]
    fn fr8_recovery_warnings_hold_authority_paths() {
        let dir = std::env::temp_dir().join("owned_process_fr8_recovery_holds_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = test_identity();
        let (registry, _attempt) = blocked_attempt_in_store(&dir);
        append_reconciled_record(
            &dir,
            &id,
            &ReconciliationEvidence::verified("op: reconciled, proof row-9"),
        )
        .expect("place the reconciled record while recovery works");
        let successor = registry
            .verify_reconciliation_successor(&id, "op: reconciled, proof row-9")
            .expect("verify while recovery works");
        test_append_fault_set_recovery_sync(&dir, true);
        assert!(
            registry
                .verify_reconciliation_successor(&id, "op: reconciled, proof row-9")
                .is_err(),
            "verify must refuse when recovery cannot re-prove durability"
        );
        assert!(
            registry
                .release_blocked("proj-test", "step-test", "att-test-001", &successor)
                .is_err(),
            "release must refuse when recovery cannot re-prove durability"
        );
        assert!(
            registry.is_blocked("proj-test", "step-test"),
            "the key must stay blocked after a refused release"
        );
        test_append_fault_set_recovery_sync(&dir, false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR8 guard — two different pairs load with zero warnings,
    // and a trailing interrupted frame warns once and adds no
    // record. (Passes on the old head as designed.)
    #[test]
    fn fr8_valid_multiple_pairs_and_interrupted_append() {
        let dir = std::env::temp_dir().join("owned_process_fr8_multi_pair_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let rec1 = fr7_clean_record();
        let rec2 = AttemptRecord::from_disposition(
            &test_identity(),
            AttemptPhase::UncertainCleanup,
            &AttemptDisposition::Uncertain {
                reason: "tree unproved".to_string(),
                proof_reference: "attempt:att-test-001".to_string(),
            },
        )
        .with_generation(1);
        append_attempt_record(&dir, &rec1).unwrap();
        append_attempt_record(&dir, &rec2).unwrap();
        let (records, warnings) = load_attempt_records(&dir);
        assert_eq!(records.len(), 2, "both valid pairs load: {records:?}");
        assert!(
            warnings.is_empty(),
            "no warnings for valid pairs: {warnings:?}"
        );
        // An interrupted append after them: a frame with no commit.
        let mut text =
            std::fs::read_to_string(dir.join("att-test-001.jsonl")).unwrap();
        text.push_str(&fr8_frame_text(&fr7_clean_record()));
        std::fs::write(dir.join("att-test-001.jsonl"), text).unwrap();
        let (records, warnings) = load_attempt_records(&dir);
        assert_eq!(
            records.len(),
            2,
            "the interrupted frame adds no record: {records:?}"
        );
        assert_eq!(
            warnings.len(),
            1,
            "one no-commit warning for the interrupted frame: {warnings:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR8 guard — successful recovery and exact retry: a
    // complete pair recovers, and retrying the exact same append
    // lands a second agreeing pair — the outcome is unchanged
    // and no warning appears (FR5 agreeing-duplicates rule).
    // (Passes on the old head as designed.)
    #[test]
    fn fr8_successful_recovery_and_exact_retry() {
        let dir = std::env::temp_dir().join("owned_process_fr8_exact_retry_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let record = fr7_clean_record();
        append_attempt_record(&dir, &record).expect("append the record");
        let (records, warnings) = load_attempt_records(&dir);
        assert_eq!(records.len(), 1, "the pair recovers: {records:?}");
        assert!(
            warnings.is_empty(),
            "a recovered pair warns nothing: {warnings:?}"
        );
        append_attempt_record(&dir, &record).expect("exact retry appends");
        let (records, warnings) = load_attempt_records(&dir);
        assert!(
            warnings.is_empty(),
            "an exact retry must not warn: {warnings:?}"
        );
        assert!(
            records.iter().all(|r| r.disposition == "succeeded"),
            "the outcome is unchanged after an exact retry: {records:?}"
        );
        assert_eq!(
            records.len(),
            2,
            "two agreeing pairs after an exact retry: {records:?}"
        );
        let registry = AttemptRegistry::new();
        let (restored, warnings) = registry.restore_blocked(&dir);
        assert!(
            warnings.is_empty(),
            "an exact retry must not poison a restart: {warnings:?}"
        );
        assert_eq!(restored, 0, "a clean record restores nothing");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // FR8 guard — an unknown record shape warns and is skipped,
    // while the valid pair beside it still certifies. (Passes on
    // the old head as designed: the old code already rejects bad
    // versions and malformed lines.)
    #[test]
    fn fr8_unknown_record_shape_is_rejected() {
        let dir = std::env::temp_dir().join("owned_process_fr8_unknown_shape_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let record = fr7_clean_record();
        let mut text = fr8_pair_text(&record);
        let bad_version = fr8_frame_text(&record).replacen("\"v\":1", "\"v\":2", 1);
        text.push_str(&bad_version);
        text.push_str("{not json\n");
        std::fs::write(dir.join("att-test-001.jsonl"), text).unwrap();
        let (records, warnings) = load_attempt_records(&dir);
        assert_eq!(
            records.len(),
            1,
            "the valid pair still certifies: {records:?}"
        );
        assert_eq!(
            warnings.len(),
            2,
            "one bad-version warning and one malformed warning: {warnings:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // --- fix round 17, P1.3: tri-state process liveness --------
    // Only a positively observed non-STILL_ACTIVE exit state (or
    // an open failure that positively means "no such process") is
    // Dead. Any inconclusive query is Unknown and every release
    // path must refuse on it — a transient query failure must
    // never release a live claimant. The real Windows query
    // failures (OpenProcess access denial, GetExitCodeProcess
    // failure) cannot be triggered deterministically, so they are
    // frozen through the test-only override: the override drives
    // exactly the decision the real query would drive. The
    // override is keyed by PID and the tests below use PIDs no
    // other test uses, so parallel tests cannot observe them.

    /// A live process is `Alive` — the test process itself, and a
    /// spawned child while it runs; once the child exits it is
    /// `Dead`. This is the real query path on both platforms
    /// (OpenProcess + GetExitCodeProcess on Windows, /proc
    /// elsewhere), not the override.
    #[test]
    fn process_liveness_reports_live_and_exited_processes() {
        assert_eq!(
            process_liveness(std::process::id()),
            ProcessLiveness::Alive,
            "this test process must be Alive"
        );
        #[cfg(windows)]
        let mut cmd = std::process::Command::new("cmd");
        #[cfg(windows)]
        cmd.args(["/C", "ping", "-n", "30", "127.0.0.1", ">", "nul"]);
        #[cfg(not(windows))]
        let mut cmd = std::process::Command::new("/bin/sleep");
        #[cfg(not(windows))]
        cmd.arg("30");
        let mut child = cmd.spawn().expect("a sleeper child must spawn");
        let pid = child.id();
        assert_eq!(
            process_liveness(pid),
            ProcessLiveness::Alive,
            "a running child must be Alive"
        );
        assert!(
            is_process_alive(pid),
            "is_process_alive must be true for a running child"
        );
        child.kill().expect("the sleeper child must be killable");
        child.wait().expect("the sleeper child must be reaped");
        assert_eq!(
            process_liveness(pid),
            ProcessLiveness::Dead,
            "a reaped child must be Dead"
        );
        assert!(
            !is_process_alive(pid),
            "is_process_alive must be false for a reaped child"
        );
    }

    /// A trivial child that exits at once is `Dead` once reaped.
    #[test]
    fn process_liveness_reports_an_exited_process_dead() {
        #[cfg(windows)]
        let mut cmd = std::process::Command::new("cmd");
        #[cfg(windows)]
        cmd.args(["/C", "exit", "0"]);
        #[cfg(not(windows))]
        let mut cmd = std::process::Command::new("/bin/true");
        let mut child = cmd.spawn().expect("a trivial child must spawn");
        let pid = child.id();
        child.wait().expect("the trivial child must exit");
        assert_eq!(
            process_liveness(pid),
            ProcessLiveness::Dead,
            "an exited child must be Dead"
        );
        assert!(
            !is_process_alive(pid),
            "is_process_alive must be false for an exited child"
        );
    }

    /// The test-only override freezes `Unknown` and `Dead`
    /// deterministically — the stand-in for the Windows query
    /// failures that cannot be triggered on demand (OpenProcess
    /// access denial, GetExitCodeProcess failure). Clearing the
    /// override restores the real query. The fake PIDs used here
    /// name no real process, so no other test can observe them.
    #[test]
    fn process_liveness_override_freezes_unknown_and_dead() {
        let fake_pid = 424242u32;
        test_process_liveness_override_set(fake_pid, ProcessLiveness::Unknown);
        assert_eq!(
            process_liveness(fake_pid),
            ProcessLiveness::Unknown,
            "an override to Unknown must win over the real query"
        );
        assert!(
            is_process_alive(fake_pid),
            "is_process_alive must fail closed (true) on Unknown"
        );
        test_process_liveness_override_set(fake_pid, ProcessLiveness::Dead);
        assert_eq!(
            process_liveness(fake_pid),
            ProcessLiveness::Dead,
            "an override to Dead must win over the real query"
        );
        assert!(
            !is_process_alive(fake_pid),
            "is_process_alive must be false on a positively Dead override"
        );
        test_process_liveness_override_clear(fake_pid);
        // Clearing restores the real query: prove it on a pid
        // certainly dead — a trivial child just reaped (modulo
        // immediate PID reuse, vanishingly unlikely in a test).
        #[cfg(windows)]
        let mut cmd = std::process::Command::new("cmd");
        #[cfg(windows)]
        cmd.args(["/C", "exit", "0"]);
        #[cfg(not(windows))]
        let mut cmd = std::process::Command::new("/bin/true");
        let mut child = cmd.spawn().expect("a trivial child must spawn");
        let dead_pid = child.id();
        child.wait().expect("the trivial child must exit");
        test_process_liveness_override_set(dead_pid, ProcessLiveness::Unknown);
        assert_eq!(
            process_liveness(dead_pid),
            ProcessLiveness::Unknown,
            "an override to Unknown must win even for a dead pid"
        );
        test_process_liveness_override_clear(dead_pid);
        assert_eq!(
            process_liveness(dead_pid),
            ProcessLiveness::Dead,
            "clearing the override must restore the real query"
        );
    }
}
