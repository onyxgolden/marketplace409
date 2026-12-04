# ChatGPT re-review — marketplace409 PR #872 FR16 (PPTX-to-video Slice 3)

## Verdict

**NEEDS CHANGES** at exact head `870349fd6267596f41d067d1ebd26987f97d04fe`.

FR16 closes the normal-path cross-process check/append races: reservation, proof-claim, terminal commit, and release all acquire the shared #874 record-store guard before reloading records and retain it through validation and append. The terminal `Ok(None)` rule also correctly prevents a second terminal append when another decision already won (with the documented `cancelled` exception).

One P1 remains: failure to persist the new proof-owner claim falls through to an in-memory transition that is invisible to other processes, leaving the exact FR15 operator-release race open on the error path.

## P1 — A failed durable proof-claim append permits another process to operator-release while the live owner still holds the tree

**File:** `forge-capture-app/app/src/pptx_narration_synthesis.rs`, approximately lines 3269–3310 (`transition_marker_to_uncertain`); related release logic approximately lines 1250–1315 (`release_durable_record_inner`).

In `transition_marker_to_uncertain`, `persist_proof_claim_record` is called before the marker is converted. However, on `Err(e)`, the code only logs the failure and deliberately continues into the block that replaces the slot with `UncertainCleanup` (`proof_owner_live: true`). The comment says the prelaunch record still blocks the key durably.

That is insufficient for the cross-process operator fence. If the claim append fails, the durable latest record remains the earlier `reserved` (or other unresolved non-`proof_claimed`) record. In a second Capture process, `release_durable_record_inner(..., refuse_live_owner = true)` only checks claimant PID liveness when the latest disposition is exactly `proof_claimed`. Its next arm accepts any other unresolved disposition. The second process has no local `jobs` slot / `proof_owner_live` state for the first process, so a typed operator release can append `operator_released` and free the key while the first process still owns and is proving the process tree.

This is the same safety violation FR15 identified: an operator release must never free the reservation while a live proof owner is outside the slot. A failed claim write must not silently downgrade the cross-process guarantee to a process-local flag plus a generic prelaunch record.

**Required fix:**
- Fail closed on proof-claim persistence failure: do not convert/remove the marker or relinquish the owner in a way that makes the live owner invisible cross-process. Retain the owner/slot in a state that prevents release and retry the durable claim, or introduce another durable, cross-process exclusion mechanism that is already established before the owner leaves the slot.
- Do not treat the older `reserved` record as sufficient proof that no live owner exists. The operator-release path must be unable to release during this failure window.
- Add a deterministic multiprocess fault test: force the proof-claim append to fail after a prelaunch record exists; hold the first process's proof owner live outside the slot / during the transition; attempt typed operator release from an independent second store/jobs instance; assert release is refused, no terminal release record is appended, and the key remains blocked. Then prove the safe retry/recovery path.

## FR16 areas reviewed

- **Reservation transaction:** `persist_prelaunch_record` acquires `acquire_record_store_guard`, reloads with `load_attempt_records_locked`, evaluates unresolved attempts for the same project/step, and appends with `append_attempt_record_locked` while retaining the guard. This closes the described two-process same-key admission race on the successful path.
- **Proof-claim transaction:** the successful path reloads and appends under the shared guard, records the claimant PID, and the operator-release path checks PID liveness while holding that same guard. The failed-append path is the P1 above.
- **Terminal decision:** `persist_terminal_record` reloads, validates, and appends under the shared guard. `Ok(None)` is returned when a non-`cancelled` terminal decision already exists, so the caller must stand down; the documented `cancelled` supersession remains explicit.
- **Operator release:** token validation and latest-record decision occur under the shared guard. The `proof_claimed` live-PID case refuses correctly; the unresolved non-`proof_claimed` fallback is unsafe specifically when proof-claim persistence failed, as described above.
- **PID liveness:** Windows `OpenProcess` / `GetExitCodeProcess` treats access denied as alive (fail closed); the Linux `/proc` implementation is test-only for the non-Windows app path. PID reuse may cause a conservative false-live refusal, not an unsafe release.

## Evidence and limitations

- Reviewed the FR16 request at drop commit `c3de2e699`, the PR #872 changed-file list, the exact-head `pptx_narration_synthesis.rs` source, and the `owned_process.rs` patch.
- Exact reviewed head: `870349fd6267596f41d067d1ebd26987f97d04fe`; requested base: `36a0f9150999740300f599d6b036256339898c5a`.
- Reported suites: Python 270 passed / 1 skipped; Rust core 944 passed / 0 failed; JS 1423 passed / 0 failed; typecheck success. I have not independently executed these suites.
- The app crate and its 32 fault tests remain uncompiled/unexecuted in this VM because `gdk-3.0` is unavailable. Real-Windows execution remains mandatory after code correction; no Windows proof, path-separator baseline/exception, or human narration playback is claimed.
- E2E Smoke at FR15 and FR16 is documented as a provisioning guard failure due to missing `E2E_*` variables, with no test run; it is not counted as a code failure or a passing test.

## Re-review gate

Fix the P1 and add the deterministic cross-process failed-claim test, then request re-review at the new exact head. The 32 app-crate fault tests, six-point Windows proof, path-separator baseline or reviewed exception, and human playback review remain outstanding gates. No merge, deployment, enrollment, or activation is authorized by this verdict.
