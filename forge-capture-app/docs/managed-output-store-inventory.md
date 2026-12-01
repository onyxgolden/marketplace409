# Managed-output publication / consent / revocation — callsite inventory

Date: 2026-12-01. Base: marketplace409 main `bce5405ba7483842255cca930a510774095575c0`.
Parent: PR #872 FR3 verdict `ce4b44ab7` (head `5549f52e`); scope brief
`results/chatgpt/capture-pptx-shared-registry-scope-2026-12-01.md` (forge-ai-drop).
This is the first deliverable of the shared-registry dependency build: the exact
path/callsite inventory. Search absence was NOT taken as proof of no callers:
every hit below was verified by reading the callsite, and the absence claims
(no UI registry reader, no project-delete command, no in-app playback/export
command) were verified by grepping the whole `forge-capture-app` tree
(`managed-outputs`, `managed_output`, `saved_to_forge`, `audit-log`,
`pptx_video_delete`, `delete_project`) and reading the surrounding code.

## 1. The managed-outputs registry (`<root>/managed-outputs.json`)

Single file, schema `{"version": 1, "outputs": [...]}`. One row per `job_id`
(replaced on re-render). Row fields (Python writer):
`job_id, presenter_id, output_file, output_sha256, status ("active" /
"consent_revoked"), published_at (always null — never set by any writer),
saved_to_forge (always false — read nowhere in production code)`.

### Writers

| Callsite | File:line | Lock held | Notes |
|---|---|---|---|
| `upsert_managed_output` | `narration-sidecar/narration_runner.py:1621` | presenter lock only (caller: `process_job` completion block) | Read-modify-write with NO registry lock: two presenters publishing concurrently can lose each other's row. On malformed JSON it silently resets to `{"version": 1, "outputs": []}` — data loss, no HOLD. Called only from `process_job` (line ~1505). |
| `write_managed_outputs` | `core/src/narration.rs:994` | presenter lock only (caller: `execute_revocation`) | Two-phase write. Used only by revocation step (f) + verification. No registry lock. |

### Readers

| Callsite | File:line | Lock held | Notes |
|---|---|---|---|
| `read_managed_outputs` | `core/src/narration.rs:975` | presenter lock only (caller: `execute_revocation`) | Missing file = empty. Present-but-corrupt = hard error. Valid JSON with missing `outputs` key = hard error, but non-dict rows / duplicate `job_id` / conflicting statuses are NOT rejected — they deserialize-or-fail as a group. Read at plan (line 1264), unpublish (1483), verify (1504), final sweep (1561). |
| `read_managed_outputs_doc` | `core/src/narration.rs:2536` | tests only | Test helper; parses the doc as `serde_json::Value`. |
| (none) | — | — | **No UI/JS reader exists.** `ui/narration.js` never reads `managed-outputs.json`; playback is "open the file path in your video player" and acceptance goes through `narration_accept_output`. The registry is therefore not currently an access gate for playback — that is a gap this build closes at the acceptance callsite (see §5). |

### Gaps (why the shared store is needed)

1. No cross-process registry lock: the Python writer and the Rust revocation
   writer share one file with no common lock (presenter lock is per-presenter
   and does not cover a second presenter's concurrent publish).
2. Silent reset on malformed JSON (Python writer) — violates strict-schema.
3. No intent / transaction record: rename-before-registry orphan window
   (Python: `result.json` → registry → `.done`; a crash between leaves a
   done-looking job with no registry row, or a registry row with no `.done`).
4. No identity binding at publication: the completion block re-checks only
   `check_consent` (status active + scope contains "voice" + artifact hash).
   It does NOT re-check the exact enrollment/embedding/model identity captured
   at dispatch — a revoke/regrant or enrollment replacement during generation
   is not detected at publication.
5. `published_at` is never set; `saved_to_forge` is never read — dead fields,
   preserved for legacy compatibility, not relied on.

## 2. The audit log (`<root>/audit/audit-log.jsonl`)

Append-only JSONL, one object per line, `at` + event fields. Never rewritten
or deleted, not even by revocation.

### Writers (all uncoordinated plain appends, no lock, no fsync)

| Callsite | File:line | Events |
|---|---|---|
| `append_audit` (Python) | `narration-sidecar/narration_runner.py:357` | `enrolled` (1179), `job_failed` (1281), `job_started` (1331), `job_completed` (1513) |
| `append_audit` (Rust core) | `core/src/narration.rs:874` | `consent_revoked` (1615, inside `execute_revocation`) |
| `narration_append_audit` (Rust app) | `app/src/main.rs:5329` | `consent_granted` (6048), `job_created` (6169), `output_accepted` (6340) |

No reader parses the audit log in production code (only Rust tests read it back
at `narration.rs:2604, 2777`). Torn-append handling: none — a crash mid-append
leaves a partial last line that no production reader ever sees.

## 3. Presenter lock (the existing interoperable primitive)

One OS advisory lock per presenter, on the same file both languages lock:

- Python: `presenter_lock` in `narration-sidecar/narration_lib.py` (flock on
  POSIX, `msvcrt.locking` on Windows), file
  `<root>/presenters/<presenter_id>/.narration-lock`, 30 s timeout, fail
  closed. Tests at `test_narration_lib.py:807–887, 1135`.
- Rust: `acquire_presenter_lock[_with_timeout]` in
  `core/src/narration.rs:757–811` (`fs2`: flock / LockFileEx), same path,
  same 30 s timeout, RAII `PresenterLock` guard. Constant
  `NARRATION_LOCK_FILE = ".narration-lock"`.

Holders: job creation (`narration_create_job`, `app/src/main.rs:6074`, holds
the lock across consent preflight + job writes), completion publication
(Python `process_job`, `narration_runner.py:1488`), revocation
(`execute_revocation`, whole transaction), consent registration
(`narration_register_consent`, `app/src/main.rs:5978`), enrollment reuse
refresh (`enroll_presenter`, `narration_runner.py:1091`) and fresh-enrollment
write (`narration_runner.py:1168`). The OS releases the lock when a holder
dies; the file is never deleted.

The shared registry lock reuses this exact primitive on a new stable file at
the narration root (see the design doc), so Python and Rust genuinely exclude
each other the same way.

## 4. Consent / enrollment identity (what "exact binding" must capture)

- Consent receipt: `presenters/<id>/consent.json`, struct `ConsentReceipt`
  (`core/src/narration.rs`, `version, presenter_id, display_name,
  consent_artifact_path, artifact_sha256, recorded_at, reviewed_by, scope,
  status, granted_at, revoked_at, revoke_reason, audit_events`).
  Validated by `validate_consent_receipt` (version 1, voice in scope, active
  vs revoked invariants, non-empty audit events). Preflight
  (`consent_preflight`, line 382) recomputes the artifact hash from the
  stored file.
- Python preflight `check_consent` (`narration_runner.py:945`): status active,
  `"voice"` in scope, artifact present and hash matches. Returns
  `(ok, reason, consent_dict)`; reasons `consent_missing /
  consent_revoked / consent_hash_mismatch`.
- Enrollment: `presenters/<id>/enrollment.json`, struct `VoiceEnrollment`
  (`version, presenter_id, consent_receipt_version, consent_artifact_sha256,
  model_id, model_version, model_code_commit, weights_sha256,
  reference_audio_sha256, preprocessing_version, speaker_embedding_path,
  reference_clip_path, created_at, last_used_at, status`).
  Python enrollment also records Silero VAD provenance (`silero_repo,
  silero_revision, silero_onnx, silero_files_sha256`) and the speaker
  embedding file `speaker_embedding.json` (`se`, `model`,
  `reference_audio_sha256`).
- Model provenance pinned in code: OpenVoice V2 (`MODEL_ID_OPENVOICE_V2`,
  `MODEL_VERSION_V2`, `OPENVOICE_CODE_COMMIT`, `CHECKPOINTS_ZIP_SHA256`),
  MeloTTS commit, BERT/Silero pins validated by
  `validate_weights_receipt` / `validate_melotts_model` /
  `validate_bert_model` / `validate_silero_model` before any model work.
- Canonical job identity: `canonical_job_id` (both languages) binds
  presenter_id + consent_receipt_version + model_id + model_version +
  weights_sha256 + capture_sha256 + script_sha256; verified by
  `verify_job_binding` before generation.

## 5. Acceptance, playback, export (access paths)

- **Acceptance (the in-app access gate):** `narration_accept_output`
  (`app/src/main.rs:6282`) → `narr::verify_acceptance_output`
  (`core/src/narration.rs:1664`): hashes the live output and requires it to
  equal BOTH `result.render.output_sha256` and the render manifest's
  `output_hash`; writes `acceptance.json` + manifest linkage + audit event.
  It does NOT consult the managed-outputs registry — a revoked output can
  still be "accepted" today. This build adds the registry check here.
- **Playback:** there is NO in-app playback command at this base. The UI
  (`ui/narration.js:593–640`, `renderJobResult`) shows the output file path
  and tells the user to open it in their video player ("In-app preview is
  unavailable for this file path in this build"). Any future playback command
  must consult the shared store's access check; the store exposes it, the UI
  does not need a new preview UX in this PR.
- **Export ("Save to FORGE"):** NOT available for narrated MP4 at this base
  (UI note at `ui/narration.js:567–575`: the FORGE upload accepts only
  PNG/JPEG/WebM in-memory bytes, not a finished MP4 on disk). The
  `saved_to_forge` registry field is therefore dead in production. No export
  integration is built here; the store's access check is the contract any
  future export path must call.
- **Job listing / polling:** `narration_list_jobs` (`main.rs:6216`) and
  `narration_poll_job` (`main.rs:6189`) read `job.json` + markers +
  `result.json` only — they never consult the registry. Poll is a status
  read, not an access grant; the acceptance gate is the enforcement point.

## 6. Revocation (the existing transaction)

`execute_revocation` (`core/src/narration.rs:1107`), thin wrapper
`narration_revoke_consent` (`app/src/main.rs:6266`). Order: presenter lock →
pending state (`revocation-pending.json`, two-phase, `plan_ready` flag) →
consent gate closes first → plan from final inventory (jobs spool via
`scan_jobs`, managed outputs, enrollment) → enrollment revoked → derived
assets deleted + verified (reference clip + speaker embedding, canonicalized
containment check) → queued jobs blocked (`.queued` removed, failed
`result.json`, `.failed` marker, all verified) → managed outputs unpublished
+ re-read + verified → final sweep (no queued job, no active output) →
receipt from CONFIRMED effects only + audit event → pending state removed.
Resume reuses stored `revoked_at`/reason/confirmed lists; `receipt_published`
prevents double audit. Consent artifact, source capture, audit log never
deleted. Processing jobs are recorded, not blocked (the runner's completion
re-check fails them).

**Gaps this build closes:** the inventory covers registered outputs only —
unresolved publication intents (a final renamed but never registered, or a
registry write interrupted) are invisible to it, so a crash-orphaned final can
survive revocation as an unregistered file. The shared store adds intent
enumeration to the revocation inventory.

## 7. Project / PPTX paths (deletion fence integration points)

- Project store: `app/src/pptx_video.rs` — `data_root()` (LOCALAPPDATA /
  `FORGE Capture/pptx-videos`), `pptx_videos_root()`, `is_valid_project_id`,
  `project_dir`, `project_path` (containment), `read_manifest`,
  `check_manifest_shape` (schema/id/slides), `pptx_video_list_projects`,
  `pptx_video_get_project`, `pptx_video_save_project` (validates shape +
  claimed deck SHA, atomic write), `pptx_video_save_thumb`. Upload
  begin/append/cancel/finish chunked commands.
- **No project-delete command exists at this base** (verified: no
  `pptx_video_delete*`, no `delete_project`, no `remove_dir_all` on a
  project dir anywhere in `app/src` or `ui/`). Project deletion fencing is
  therefore implemented in the shared store as the fence primitive +
  publication check + reconciliation API, with the actual delete command as a
  future integration point (documented in the design doc). The PPTX
  synthesis path itself is NOT in this base at all — no
  `pptx_narration_synthesis.rs`, no `synthesize_text`, no
  `upsert_pptx_managed_output` — so the PPTX kind is implemented in the
  store + tests only, with the production PPTX path remaining disabled until
  the combined review with #872.
- `pptx-narration-core.js` (UI) and `pptx-project-core.js` exist but contain
  no registry/managed-output calls.

## 8. Job lifecycle files (the transaction's owned derivatives)

- `jobs/<job_id>/`: `job.json` (manifest), `script.json`, `result.json`,
  `render-manifest.json`, `output.mp4` (FFmpeg render), `captions.vtt`,
  `segments/*.wav`, markers `.queued` / `.processing` / `.done` / `.failed`.
- Runner claim: atomic rename `.queued` → `.processing` (`main(): `--once` /
  `--loop`). Completion publication (inside presenter lock): consent re-check
  → `result.json` → `upsert_managed_output` → `.done` → audit
  `job_completed`. Failure path `fail_job`: `result.json` failed + `.failed`
  marker + audit `job_failed`. Consent failure at completion deletes
  `output.mp4`, `captions.vtt`, `segments/` before failing.
- `find_queued_job` skips `.done` dirs (idempotency gate 9).

## 9. Test inventory (where the R01–R10 battery lands)

- Python: `narration-sidecar/test_narration_lib.py` (pure helpers + stdlib-only
  runner behavior; `pytest`), `test_build_checkpoints_zip.py`. Baseline at
  this head, same environment: **122 passed**.
- Rust core: `core/src/narration.rs` `#[cfg(test)]` (53 narration tests;
  full core suite **829 passed**). Runs on Linux via
  `cargo test -p forge-capture-core`.
- Rust app: `app/src/main.rs` `narration_ipc_tests` + Tauri commands — the
  app crate does NOT compile/test on this Linux VM (Tauri/Windows shell;
  documented in `docs/pptx-video-slice1.md:181` and `docs/packaging.md:113`).
  App-crate verification is Windows-side (iBUYPOWER) work.
- JS: `ui/__tests__/narration-core.test.js` (31), `pptx-narration-core.test.js`
  (31), `pptx-project-core.test.js` (18) via repo-root `vitest`. Baseline for
  the three files at this head: **80 passed** (62 + 18).
