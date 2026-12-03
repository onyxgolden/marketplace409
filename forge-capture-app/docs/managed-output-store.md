# Shared managed-output publication / consent / revocation store — design

Date: 2026-12-01. Base: marketplace409 main `bce5405b`. Parent: PR #872 FR3
verdict `ce4b44ab7`; scope brief `capture-pptx-shared-registry-scope-2026-12-01.md`.
One local managed-output authority for existing job renders and PPTX takes.
Implemented in two languages against ONE on-disk contract so the Python sidecar
and the Rust core genuinely cooperate: `narration-sidecar/managed_output_store.py`
and `core/src/managed_output_store.rs`. Wire format, lock file, schema, state
machine and recovery rules are identical; neither language keeps a parallel
registry.

## 1. On-disk layout (under the narration root `<root>`)

| Path | Contents |
|---|---|
| `managed-outputs.json` | The authoritative registry. Strict versioned typed schema (§3). |
| `.managed-outputs-lock` | The registry lock file. Created once, never deleted or recreated. OS advisory lock on this file (flock / LockFileEx) — the same mechanism as the presenter lock. |
| `publication-intents/<txid>.json` | Write-ahead intent records (§4), one per transaction, create-exclusive. |
| `project-fences/<project_id>.json` | Project deletion fences (§6), one per fenced project, create-exclusive. |
| `audit/audit-log.jsonl` | Append-only audit log (format unchanged). Publication audit events are written under the registry lock; all other existing events are routed through the same coordinated writer. |
| `presenters/<id>/.narration-lock` | The existing presenter lock (unchanged). |

No other files are owned by the store. The store never writes outside `<root>`
except the destination file itself, which must be a validated owned path
inside `<root>` (§5).

## 2. Locking and lock order

- **Registry lock**: one cross-process OS-backed lock at the narration root,
  file `.managed-outputs-lock`. Bounded acquisition (30 s, same as the
  presenter lock), timeout fails closed. Owner death releases the OS lock.
  The file identity is stable: it is opened with create-if-missing and never
  unlinked or recreated — deleting/recreating it would break the lock.
- **Lock order (mandatory, both languages):**
  `project lifecycle fence (when required) → presenter lock → registry lock`.
  A presenter/project lock is NEVER acquired while the registry lock is held.
  Recovery enumerates intents under the registry lock, releases it, then
  acquires ordered locks and revalidates before applying any effect — one
  identity at a time: the snapshot lists `(transaction_id, kind, id,
  presenter_id)`; for each identity the recovery takes THAT presenter's
  lock, then the registry lock, reloads the intent and revalidates its
  identity (kind/id/presenter/destination/hash) before recovering only
  that identity. A presenter-lock failure is per-identity (that identity
  is reported uncertain, the others still recover); a registry-lock or
  recovery error is SYSTEMIC — it propagates and fails the whole
  recovery (the runner exits 2) instead of letting jobs be processed
  against a broken inventory. There is NO all-presenter recovery while
  holding one presenter lock: acceptance and publication recover only
  the locked identity, and a foreign presenter's unresolved intent for
  the same identity is a conflicting unresolved ownership (HOLD), never
  recovered under the wrong lock.
- **Revocation**: closes consent under the presenter lock BEFORE taking the
  inventory, then takes the registry lock. No model work and no long waits
  while the registry lock is held.
- **Audit coordination**: every audit append goes through the registry lock
  (short critical section). This is what makes R01's "no audit corruption"
  hold across processes. Callers that already hold the presenter lock
  acquire the registry lock after it (legal order); callers holding no lock
  acquire it directly.
- No claim of protection against arbitrary noncooperating OS access: a
  process that bypasses the store can still corrupt the files. The store
  detects it (strict validation + HOLD) instead of silently adopting it.

## 3. Registry schema (strict, versioned, lossless)

Document: `{"version": 2, "outputs": [...]}`. Version 1 documents (the
current on-disk shape) are accepted and preserved losslessly: valid legacy
rows keep every field verbatim, including unknown fields; unknown fields on
any row are preserved on write-back. Anything else is a HOLD, never a
filter or reset:

- doc must be a JSON object; `version` must be the integer 1 or 2
  (any other version → HOLD — mixed-version writer coexistence is prohibited);
- `outputs` must be a list (missing / non-list → HOLD);
- every row must be an object; required fields per version (v1:
  `job_id, presenter_id, output_file, output_sha256, status`; v2:
  `kind, id, presenter_id, destination, content_sha256, status,
  transaction_id, authorization`);
- `status` must be `"active"` or `"consent_revoked"`;
- SHA fields must be 64 lowercase hex;
- duplicate identity `(kind, id)` → HOLD; two active rows for the same
  identity with different content hashes → HOLD (conflicting state);
- malformed JSON, unreadable file, or a directory in place of the file →
  HOLD, original bytes untouched, no new visible final.

Row identity: `(kind, id)` with `kind` in `{"job", "pptx"}`. Legacy v1 rows
infer `kind="job"`, `id=job_id`. New rows additionally bind:
`presenter_id`, `project_id`/`step_id` (PPTX only), `destination` (normalized
root-relative owned path), `content_sha256`, `content_bytes`,
`authorization` (exact consent receipt identity/version/digest/scope and
enrollment/embedding/validated model receipt digests — see §7),
`transaction_id`, `publication_state` (`"committed"`), plus unknown fields
preserved. No raw narration text and no voice samples are stored in the
registry or the audit log.

## 4. Durable transaction contract (write-ahead intents)

Intent record (`publication-intents/<txid>.json`, create-exclusive, versioned
typed):

```
{version: 1, transaction_id, kind, id, presenter_id, project_id, step_id,
 destination, content_sha256, content_bytes,
 authorization: {consent_receipt_version, consent_artifact_sha256,
   consent_scope, enrollment_reference_audio_sha256, enrollment_weights_sha256,
   model_id, model_version, model_code_commit, enrollment_status},
 state, created_at, updated_at,
 history: [{state, at, note}]}
```

State sequence (names fixed, semantics mandatory):

```
PREPARED -> FILES_PUBLISHED -> REGISTERED -> AUDITED -> COMMITTED
```

- `PREPARED`: intent persisted BEFORE any final file becomes visible. Carries
  all owned derivative paths/hashes and the exact authorization snapshot.
- `FILES_PUBLISHED`: the final files exist at their owned destinations with
  verified hashes (exclusive staging, no-replace final publication — never a
  check-then-`os.replace` on an existing final).
- `REGISTERED`: the registry row is durably written.
- `AUDITED`: the publication audit event is durably appended (stable
  transaction id, exactly-once logical effect; a torn append is handled by
  retrying the append without deleting prior audit lines).
- `COMMITTED`: the visibility marker is flipped (job `.done`, PPTX success
  reply). Only now may any consumer treat the output as published.

Each transition is idempotent and recoverable: the intent file is updated by
atomic temp+replace (+fsync of file and directory where the platform
supports it). No public success is reported before COMMITTED. A transaction
may also end in `ABORTED` (failed publication, owned finals deleted),
`REVOKED` (authorization revoked/replaced while unresolved, owned finals
deleted/unpublished), or `UNCERTAIN` (ambiguity/read/permission error:
quarantined logically — access denied, evidence retained, explicit HOLD;
never pretended success). A transition INTO `UNCERTAIN` records durable
provenance on the intent — `last_forward_state` (the furthest forward
state reached: PREPARED / FILES_PUBLISHED / REGISTERED / AUDITED) and
`quarantine_reason` — cleared when the intent leaves UNCERTAIN. UNCERTAIN
is never treated as "never published" on incomplete evidence: an intent
that reached REGISTERED or AUDITED may hold published bytes, so an
UNCERTAIN intent may auto-abort ONLY when its `last_forward_state` is
`PREPARED` (provably never got past PREPARED); UNCERTAIN from
FILES_PUBLISHED / REGISTERED / AUDITED, or with no recorded last forward
state (pre-FR2 quarantine), stays UNCERTAIN. `UNCERTAIN` resolves only to
`ABORTED` or `REVOKED` with a recorded reason; re-publication always uses
a NEW transaction id — an old intent is never resurrected.

Crash guarantees (documented, not overstated): each intent transition is a
single atomic file replace on the local filesystem; the registry write and
the audit append are each single durable writes; there is NO claim of atomic
multi-file rename. Recovery (§5) is what makes multi-file crashes safe: it
re-derives the true state from the intent + live bytes + registry + markers
and finishes or aborts idempotently.

## 5. Recovery (on restart, before affected access)

`recover_unresolved_intents` runs at runner startup, before revocation
inventory, and before acceptance access. It enumerates the unresolved
intents under the registry lock, releases it, then recovers each identity
under that identity's presenter lock + the registry lock (see §2). For each
non-terminal intent, in order:

0. **Conflict first.** Before ANY destructive branch (including the
   authorization-failure, failed-job, and incomplete branches, and
   including revocation cleanup): check all overlapping
   destinations/derivatives and row/intent ownership. A committed row or a
   COMMITTED intent for another transaction overlapping the destination or
   any derivative is a conflicting prior publication — quarantine this
   intent (UNCERTAIN) without touching the prior bytes. The intent's own
   transaction is excluded; a legacy active row counts as a conflict; a
   dead-intent row is stale, not a conflict; an unreadable intent list
   fails closed (unknown, not "no conflict").
1. Validate the intent record and the destination path/ownership/hash.
   Malformed intent → leave the file, report UNCERTAIN, deny access.
2. Authorization is checked TYPED (`ok` / `mismatch` / `unavailable`):
   a **mismatch** (consent revoked, consent scope, consent hash mismatch,
   enrollment not active) is a durable authorization failure — the
   intent's owned derivatives are deleted and it transitions to `REVOKED`.
   An **unavailable** authorization (unreadable / corrupt / transient —
   the consent artifact cannot be read, or the authorization snapshot
   cannot be verified) is uncertainty, not failure: the intent is
   quarantined (UNCERTAIN), access is denied, and NO evidence is
   destroyed. Uncertainty denies access but must not destroy evidence.
3. Else if the live bytes, registry row, markers and authorization all agree
   the publication actually completed (e.g. crash after COMMITTED marker but
   before the intent transition) → finish idempotently, transition to
   `COMMITTED`. Exact logical output/audit exactly once.
4. Else if the job is terminally failed (`.failed` + failed `result.json`) or
   the publication can be proven not to have completed → delete owned finals,
   transition to `ABORTED`. The failed-job and incomplete branches apply
   only from PREPARED, or from UNCERTAIN whose `last_forward_state` is
   `PREPARED` (see §4) — never on incomplete evidence from a later state.
5. Else (ambiguity, read/permission error) → `UNCERTAIN`, deny access,
   retain evidence, explicit HOLD.

Durable intent presence is TYPED (`present` / `absent` / `unknown`):
a lock failure or a malformed intent file is `unknown`, and `unknown`
never authorizes ordinary cleanup — the caller preserves the state for
recovery. `has_durable_intent` fails closed (true on `present` OR
`unknown`). A malformed intent list is `unknown`, not an empty list.

A registry entry alone — especially a stale active entry — never proves a
successful publication: access requires the committed intent + live bytes +
current authorization (§8). Legacy untracked files are inventoried separately,
never adopted as published, and require evidence or manual disposition.
Existing revoked outputs cannot resurrect on retry. No automatic
re-enrollment or regrant.

## 6. Project deletion fencing

No project-delete command exists at this base, so the fence is the primitive
the future delete command and in-flight attempts will use — implemented and
tested here, not just documented:

- `fence_project(root, project_id, reason)`: create-exclusive fence record.
  While fenced, no new publication for that project may start, and no new
  attempt may be created for it.
- Publication checks the fence before creating an intent (PPTX intents carry
  `project_id`; job intents carry none and are unaffected).
- `reconcile_project(root, project_id)`: enumerates the project's registry
  rows and intents, verifies each committed row's file exists with matching
  hash, lists unresolved intents, and proves no other project's data was
  touched (the function only ever names the given project).
- `unfence_project(root, project_id)`: allowed only after reconciliation
  shows no in-flight intent for the project; otherwise HOLD.
- Reopen/delete isolation is verified by tests (fence → publish refused;
  in-flight intent listed by reconcile; unfence → publish allowed;
  other-project rows untouched).
- **Fail closed.** An existing fence path that is not a regular file
  (directory, symlink, or otherwise non-regular) or that cannot be read
  is NOT treated as "no fence": `_fence_state` reports it as present +
  locked with a malformed HOLD, `fence_project` refuses to overwrite it,
  and `is_project_fenced` treats any existing path (lexists) as fenced.
  Canonical aliases are rejected the same way (see §8: no alias /
  reparse / junction escape).

## 7. Consent and revocation

- **Dispatch/start**: capture the exact qualified receipt and
  enrollment/embedding/model identity (`capture_authorization`): consent
  receipt version + artifact SHA-256 + typed scope, enrollment status +
  consent receipt version + consent artifact SHA-256 + model id/version/code
  commit + weights SHA-256 + reference-audio SHA-256 + preprocessing
  version. Typed scope, matching presenter, approved artifact digest, active
  enrollment.
- **Publication**: re-check the SAME identities under the presenter lock
  (`verify_authorization`), not merely active status. Revoke/regrant or
  enrollment/embedding/receipt replacement during generation invalidates the
  work — publication is refused and the job fails closed.
- **Revocation**: the durable pending transaction's inventory now includes
  registered outputs AND unresolved intents for the presenter (including
  final-without-registry and stage-only cases). Gate closes first, pending /
  in-flight publication is blocked, exact owned files are enumerated,
  unpublished, and the existing explicit deletion policy is performed
  (derived voice assets deleted; source capture, consent artifact and
  immutable audit preserved; exported/unmanaged user files and cross-project
  paths never deleted). Each effect is confirmed before success; a failed
  delete remains a restartable HOLD.
- **Access after revoke** fails regardless of any stale UI manifest: the
  access check (§8) reads the registry row status + committed intent +
  current authorization, never a cached manifest.

## 8. Access check (the committed-proof consumer)

`check_access(root, kind, id)` returns allowed/denied with a reason.
Allowed only when ALL hold:

1. a registry row exists for `(kind, id)` with status `"active"`;
2. the row's `transaction_id` names an intent in state `COMMITTED`
   (legacy v1 rows have no transaction id: they are allowed only when the
   live file exists, its hash equals the row, and the presenter's consent is
   currently active — the best provable statement for pre-store rows, and
   the limitation is documented, not hidden);
3. the destination file exists, is the canonical owned path (no alias /
   reparse / junction escape, no case-alias on case-insensitive filesystems,
   no external destination), and its live SHA-256 equals the row;
4. the presenter's current consent is active (a revoked receipt denies,
   even with a stale active row — the row would already have been
   unpublished by revocation, and this is the second line of defence).

Wrong digest / presenter / model / attempt, a duplicate active row, or a
stale revoked entry all deny. The previous take is preserved: a new attempt
uses a new identity, so the old committed row is untouched until the new
publication commits.

**Acceptance (the real boundary).** `accept_managed_output` takes the
presenter id only as the LOCK HINT (which presenter lock to take). Under
the held presenter lock + registry lock it: (a) recovers only the locked
identity (a foreign presenter's unresolved intent is HOLD, never recovered
under the wrong lock); (b) runs the access check; (c) requires
`row.presenter_id` to equal the locked presenter; (d) reloads job.json
(job_id + presenter_id binding), result.json, and render-manifest.json
under the locks and validates the digest and identity through
`verify_acceptance_output` (manifest job_id must equal the row id; the
live hash must equal the row hash) — nothing is read outside the locks,
so a stale manifest or row can never reach the receipt. The callback
receives an `AcceptanceContext` (verified row, job manifest, typed result,
verified render manifest, output hash, job dir) and returns the receipt
value — it is pure construction and writes nothing; the STORE owns every
write (the production callback in `main.rs` writes no file at all). FR3
binds the audit to the ACTUAL decision,
not to a (job, transaction) key: the acceptance is identified by an
immutable `AcceptanceIdentity` (kind, row id, transaction id, output
hash) plus a SHA-256 `acceptance_decision_digest` over the decision
fields only (verdict, reviewer, notes — timestamps excluded, so an exact
retry has the same digest). Before the callback the store snapshots the
receipt + manifest; on a pre-commit refusal (receipt binding, gate
re-verification, changed decision) it restores the snapshot, so a
partial acceptance is never visible. FR5 narrows that restore: an
audit-append failure NEVER rolls back — the error is not proof the
event is absent (an append can write the complete event and then fail
the flush/sync/readback), so the store re-reads the strict audit log
under the lock and reconciles: exact event present AND its durability
proven (log file sync + audit-directory and registry-root syncs, see
FR6 below) → the acceptance committed, verify the committed
receipt/manifest (healing from the intent) and return them; a matching
readable event whose durability cannot be proven → HOLD (Unknown),
never certified; log clean and event absent → the append never
landed, preserve the intent and the partial state for the retry; log
unreadable or history ambiguous → HOLD with no rollback. An unreadable
audit log also never supersedes an existing intent: when an intent
already exists the command HOLDs before writing anything; when none
exists the fresh intent is still written first (the recovery record)
and the command HOLDs before any receipt/manifest write. The post-gate
re-verification compares the post-gate identity to the ORIGINAL
identity (job, presenter, manifest job_id, output hash) — not merely
to "allowed". FR4 splits construction
from effects completely: the immutable identity + decision digest are
compared BEFORE any write; an exact retry reads the verified original
with zero writes; a changed decision (verdict, reviewer, or notes, in
either direction) is REFUSED with zero writes. A first acceptance
persists a recoverable acceptance intent
(`acceptance-intents/<kind>__<row-id>.json`, holding the exact
receipt/manifest bytes + decision digest + byte hashes) BEFORE any
receipt or manifest write, so a kill after any write is recoverable to
the exact bytes; the audit event binds the exact committed receipt bytes
(`receipt_sha256`) and the manifest bytes (`manifest_sha256`) separately
from the decision digest, and the store verifies the actual persisted
receipt/attachment before commit. The snapshot is checked, not
collapsed: an unreadable receipt/manifest is a HOLD, and a restore
writes verified bytes (tmp + fsync + rename + read-back) or fails loud.
`accepted_decision_locked` verifies the receipt file's bytes hash to the
audit's `receipt_sha256`, the receipt authorization equals the row's, and
the manifest attachment (`acceptance_receipt`, `acceptance_receipt_path`)
plus manifest bytes hash to the event — digest alone never certifies.
Audit reads are strict and fail closed: a torn log, conflicting digests,
or a legacy event without `receipt_digest`/`receipt_sha256` is a HOLD;
legacy audit rows are never certified by verdict/names alone, and a
legacy row is never migrated by inventing a decision. The audit is
appended inside the same locks and deduped on (identity, digest): an exact retry
returns the recorded receipt byte-identical without overwriting it; a
changed decision (verdict, reviewer, or notes, in either direction) is
REFUSED and the previous receipt + manifest are restored — never silently
overwritten. A legacy empty transaction id still binds: the digest then
covers the output hash (and the audit records the empty id), so a
different file cannot reuse the legacy identity. The receipt is never
read alone as acceptance: `accepted_decision` returns the audit event
only when it agrees with the receipt file's digest (for `pptx`, the
audit alone). A receipt without an audit event is healed by a retry
(the retry completes the audit, it does not overwrite the receipt); an
audit event without a receipt is never completed by inventing one — the
next accept re-runs the callback and writes a fresh receipt. No success
on partial, ever.

**Preview gate.** The in-app preview is a managed-output consumer, not
exempt: the UI never feeds a result record's path to `convertFileSrc`
(the record's `output_file` is a bare file name). It calls
`narration_preview_output`, which resolves the destination from the
verified row under the presenter lock then the registry lock and
revalidates the row, the presenter binding, the destination, and the
live file under BOTH locks — returning the absolute path only when
access is allowed (active row, COMMITTED intent, live authorization,
live bytes). A denial, an error, or a non-string return pauses +
removes any video already in the container and shows a note — and never
directs the user to open the file in an external player: a denial
means "not authorized", not "the bridge could not do it". FR3 binds
every preview to the generation that asked for it: the controls pass an
`isCurrent` guard (job, transaction, render generation) and a gate
response that resolves after a job switch, a revocation, a new render,
or disposal is discarded, never appended. Revocation invalidates
synchronously, BEFORE the backend answers — a revoke that fails
halfway still leaves no stale preview. A denial pauses + removes the
existing video. FR4 play authorization happens BEFORE playback, not
after: the native `play` event is a notification, not a cancellable
pre-play authorization, so the `play` handler pauses synchronously,
then gates, and resumes only on a one-shot authorization bound to the
exact path the preview was issued for — a changed path denies, and
nothing plays while authorization is pending. While the video plays, a
bounded recheck (PLAY_RECHECK_MS, 10 s) re-gates; a
denial clears the source (`removeAttribute("src")` + `load()`) and
removes the video. FR6 closes the two holes the FR5 lease left.
(1) ACTIVE LEASE: the FR5 lease covered the pending gate only
and read the wall clock, so active expiry depended entirely on
`timeupdate` and `Date.now` — a suppressed timeupdate or a
backward clock adjustment extended authorization indefinitely,
and a delayed lease timer could still admit a late answer. Now
the lease runs on a monotonic clock (`performance.now`; the wall
clock is never read for a lease decision), with explicit absolute
pending and active deadlines: an independent active-expiry timer
pauses and re-gates at the active deadline even when no
`timeupdate` ever arrives, and the deadline is checked at the IPC
response and again at the resume, so a late answer is discarded
even when the timer itself fired late. A backgrounded page
pauses, and returning to view with an expired lease re-gates.
(2) DURABLE AUDIT: a matching readable audit event is not a
commitment — a write whose sync failed is still readable from the
page cache but may vanish on power loss. Before any caller
certifies an event (exact retry, resume, fresh acceptance,
`accepted_decision`, or failed-append reconcile), the store
reopens the exact log under the registry lock and proves the full
event AND a successful file sync AND the audit-directory and
registry-root syncs; a persistent failure HOLDs, preserving
intent and artifacts. The strict reader also requires complete
framing (a final line with no terminating newline is torn, never
an event), the writer repairs a missing newline under the lock,
and a job event matches only when its manifest hash is present
and equal (pptx carries none, so the both-present rule stays
there). FR5 closes the two holes the FR4 gate left.
(1) REENTRY: every unauthorized play pauses synchronously FIRST,
including reentrant presses while a gate is already pending — the
old handler returned before pausing while `revalidating` was set,
so a second press played unauthorized. (2) UNBOUNDED PENDING
AUTHORIZATION: every gate runs under a bounded lease
(PLAY_AUTH_LEASE_MS, 10 s, on an injectable timer) — on expiry the
video is cleared and the gate's sequence is invalidated, so a late
answer is discarded, never applied; the recheck pauses at
authorization expiry until fresh proof and stamps the lease only
on a successful gate, never before it answers; the one-shot resume
is bound to the gate sequence that issued it and to a still-current
preview, so a stale resume (newer gate started, or revoked) clears
the video instead of playing it. Revocation clears the source as
well as pausing: `invalidatePreview` removes `src` (+ `load()`) on
every video before detaching it, so a revoked file has no playable
source left behind. Playback revalidates the gate on every play; a
denial pauses + removes the video. Revocation invalidates BOTH
generations — the preview AND the polls: pending polls are discarded,
a poll started during a revoke is blocked, and `pollJobOnce` /
`refreshJobs` never enable acceptance after an awaited render unless
the result is still current; `renderJobResult` pauses the old media
before clearing it and appends no metadata after a stale await.
There is no cross-process push for revocation: the supported mechanism
is this bounded recheck (on render, on play, and while playing), and
a revocation in another process is observed at the next recheck. No
claim is made to recall files already exported outside managed storage
or arbitrary OS access.

## 9. What this PR does NOT do

- No PPTX production path: the store implements the `pptx` kind and its
  tests, but no caller publishes PPTX takes yet. The production PPTX path
  stays disabled until the combined review with #872 (which re-bases onto
  this store at the reviewed head).
- No new enrollment, no model weights, no paid services, no network
  inference, no rendering rewrite. Existing job-render behavior and lock
  ordering are preserved; the completion block's observable effects
  (result.json → registry → .done → audit) keep their order and content.
- No process-lifecycle work (Windows Job Object / process-tree ownership):
  that is the separate dependency the FR3 verdict calls for.
- No live migration or test in this scope. Mixed-version writers are
  prohibited by the strict version check, not migrated.
- Deployment: quiesce all writers before first running the new store,
  preserve existing data, roll back only to a compatible safe implementation
  or to disabled access (never to the old uncoordinated writers while new
  intents exist). Rollback rehearsal is R10.

## 10. Acceptance battery (R01–R10) — where each is proven

- R01 concurrent distinct presenters (PPTX/PPTX, job/job, job/PPTX): Python
  multiprocessing test with real subprocess writers + Rust thread test +
  a cross-language test (Python subprocess publishes, Rust test consumes
  and verifies). No lost entries, no audit corruption; same
  identity/destination duplicate refused without clobber.
- R02 lock contention, timeout, process death while held, recovery,
  lock-order stress: subprocess killed while holding the registry lock →
  OS releases it, next acquire succeeds; timeout fails closed; no deadlock
  or unowned lock deletion (the lock file is never unlinked).
- R03 fault/kill at every persisted state and between intent/rename/
  registry/audit/done/reply; restart twice; exact logical output/audit once
  or explicit denied recovery; no invisible orphan, no duplicate final.
- R04 malformed JSON and valid-JSON wrong schema/version/missing
  outputs/non-object rows/duplicate/conflicting entries, unreadable file:
  original bytes unchanged, no new visible final.
- R05 revoke during model work, before rename, after rename before
  registry, after registry before audit, after committed publication;
  revoke/regrant and embedding/enrollment/receipt replacement; old attempt
  never published as current.
- R06 actual Rust `execute_revocation` on Python-created legacy job +
  PPTX registered/unregistered intent-owned output; deletion/unpublish
  confirmed; permission failure restartable; source/consent/audit and
  unrelated project preserved.
- R07 canonical owned paths, case alias, symlink/junction, wrong
  project/step, duplicate attempt across paths, final appeared before
  publish; real Windows test for junctions (`#[cfg(windows)]`, fails loudly
  if the junction cannot be created — a privilege skip is not proof);
  in-flight project deletion/reopen.
- R08 normal result, nonzero exit, timeout/cancel after publish and poll
  error consume the same committed proof (`check_access`); wrong
  digest/presenter/model/attempt, duplicate active row, stale revoked entry
  deny; previous take preserved. FR2 acceptance proofs: a mismatched
  presenter with the same hash is refused; a concurrent manifest
  replacement is caught by the under-lock reload; a receipt/attachment
  failure writes no audit and returns no success; a revocation between
  gate and callback is caught by the post-gate re-verification; the
  preview gate returns a path only for committed authorized output and
  the UI clears it on revocation (see §8). FR3 acceptance proofs: a
  changed decision (verdict either direction, reviewer, notes) is
  refused and the previous receipt is restored; an exact retry returns
  the recorded receipt byte-identical; an audit failure after the
  callback restores the receipt + manifest and fails the command; a
  legacy empty transaction id binds by output hash; a receipt without
  an audit event is healed by a retry; a stale manifest is caught.
  FR3 preview proofs: a deferred gate response after revoke or job
  switch appends no video; an out-of-order poll is discarded; a
  partial revoke failure still clears the preview; a denied preview
  pauses + removes the existing video and never sends the user to an
  external player; playback revalidates the gate on every play.
  FR4 acceptance proofs: a changed decision is refused with zero
  writes and the original receipt/manifest untouched; an exact retry
  returns the recorded receipt with zero writes; a kill after the
  intent write (before the receipt) recovers the exact bytes; an
  intent for a different decision is superseded before commit; an
  audit event without a receipt is healed from the intent's exact
  bytes (and HOLDs without an intent); legacy, conflicting, and torn
  audit histories all HOLD; a locked decision denies a missing
  manifest attachment, a changed receipt authorization, and a
  changed receipt bytes; an unreadable partial receipt HOLDs; a
  corrupt intent HOLDs when the receipt is missing and never blocks
  an intact retry; an audit failure after the intent keeps the intent
  for retry; a PPTX first acceptance persists intent + audit and an
  exact retry returns the original; a manifest-only partial heals.
  FR4 preview proofs: a play pauses synchronously and a denied gate
  never resumes playback; a resume requires the exact returned path
  (a changed path denies); continuous playback rechecks after the
  window and revokes, and keeps the video while still authorized; a
  pending poll is discarded after revocation and acceptance stays
  disabled; a stale render during revoke appends no metadata and
  enables nothing; a job switch during render appends no stale
  metadata; a poll-button refresh pauses old media on re-render and
  is stale after revoke; a new poll during revoke is blocked.
  FR5 acceptance proofs: a failed audit append with the event proven
  absent preserves the intent and the written receipt/manifest, and
  the retry completes with exactly one event; a failed append with an
  unreadable audit HOLDs without superseding an existing intent or
  writing a receipt; an unreadable audit with a prior different
  intent leaves the prior intent and the committed receipt
  byte-identical; a PPTX append failure keeps the intent and the
  retry completes with exactly one event; the reconcile helper reports
  Committed for a seeded exact event, Absent for a clean log, and
  Unknown for a torn tail, an unreadable log, and a different
  committed decision. FR5 preview proofs: a repeated play during a
  deferred gate stays paused and starts only one gate; a hung recheck
  clears the video at the lease deadline and a late allow never
  resumes; a stale authorized resume after revoke never plays; a
  resume during a pending recheck plays once the recheck allows; a
  background pause then resume re-gates and a denied gate never
  resumes; a revocation clears the video source, not just the
  element.
- R09 existing job-render completion, result/manifest/acceptance/markers,
  legacy registry read, revoked output handling, no lazy enrollment; full
  regression Rust core/app, Python and Capture JS. Clean-base Python
  failures established in the identical environment before the change
  (122 passed, 0 failed).
- R10 documented recovery/rollback rehearsal with synthetic historical data,
  exact hashes, no reset/delete to fix tests.

## Implementation notes (as built, 2026-12-01)

- **Cross-language proof.** `core/tests/managed_output_store_crosslang.rs`
  (R01/R06): real Python publisher subprocesses publish job + PPTX rows;
  the Rust store reads them, `check_access` allows them, and the actual
  Rust `execute_revocation` consumes them (unpublishes the job + PPTX
  rows, revokes the unresolved intent and deletes its finals, leaves the
  unrelated presenter's job active). The fixture/publisher helpers live in
  `narration-sidecar/managed_output_test_support.py` — stdlib only, no
  pytest import — so the Rust tests can drive them with a plain `python3`
  on any machine that runs the app (the pytest battery imports from it).
- **Canonical job ids.** `narration::scan_jobs` only inventories valid
  job ids (`narr-` + 16 hex chars); a registry row with a non-canonical
  job id is still unpublished by revocation through the registry path
  (step f), but the `.queued`-blocking path (step e) cannot see it.
  Production job ids are always canonical (the app generates them), so
  this is a fixture rule, not a production gap; the cross-language test
  uses canonical ids for job rows.
- **App crate on Linux.** `cargo check -p forge-capture-app` fails on
  this VM at the `gdk-sys` system build script — a pre-existing
  Linux/GTK platform limitation, unrelated to this change. App-crate
  tests and the Windows junction test (`#[cfg(windows)]`) are Windows-side
  evidence, owed on the iBUYPOWER inside the Norton window (disabled
  ~09:55–14:55 CST Dec 1) or documented as owed after it.
- **Error wording.** The store's not-a-file error says "managed outputs
  registry … is not a file (HOLD)" — the wording is load-bearing: the
  existing revocation test asserts the failure names "managed outputs".
