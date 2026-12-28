// FORGE Capture — PPTX-to-video Slice 2 narration-draft manifest logic
// (ui/pptx-narration-core.js).
//
// DOM-free pure logic, runs unmodified under vitest and in the Tauri
// webview. Builds and edits the `steps`/`narration` sections of the
// PptxVideoProjectV1 manifest that Slice 1 reserved as empty placeholders.
// Calling the local model lives in the Rust backend
// (`pptx_video_generate_narration_draft`); this module only decides WHICH
// steps need a draft and HOW a step's text changes over editing, undo,
// revert and regenerate — never runs the model itself.

export const STEP_KIND = { COVER: "cover", SLIDE: "slide", ENDING: "ending" };

export const NARRATION_SOURCE = {
  SPEAKER_NOTES: "speaker_notes",
  LOCAL_MODEL_DRAFT: "local_model_draft",
  MANUAL: "manual",
};

/** Where a step's current audio take came from (Dec 20 staged-audio
 * overwrite: a take staged outside the app was replaced by in-app
 * synthesis with no confirmation, preservation pointer, or provenance).
 * Every take this module applies is stamped: `applySynthesizedAudio`
 * stamps SYNTHESIZED, `applyExternallyStagedAudio` stamps
 * EXTERNALLY_STAGED. UNKNOWN is only for takes already sitting in a
 * manifest with no stamp (written before this guard, or by external
 * tooling that bypassed `applyExternallyStagedAudio`) — their source is
 * honestly not recorded, and the overwrite guard treats them with the
 * same caution as a staged take rather than assuming the app made
 * them. */
export const AUDIO_PROVENANCE = {
  SYNTHESIZED: "synthesized",
  EXTERNALLY_STAGED: "externally_staged",
  UNKNOWN: "unknown",
};

/** The provenance of an audio record, or null when there is no take.
 * Only an explicit stamp counts as known — a legacy record that merely
 * LOOKS synthesized (presenterId/synthesizedText present) is UNKNOWN,
 * because externally staged takes can carry those same fields. */
export function audioProvenance(audio) {
  if (!audio) return null;
  if (audio.provenance === AUDIO_PROVENANCE.SYNTHESIZED) return AUDIO_PROVENANCE.SYNTHESIZED;
  if (audio.provenance === AUDIO_PROVENANCE.EXTERNALLY_STAGED) return AUDIO_PROVENANCE.EXTERNALLY_STAGED;
  return AUDIO_PROVENANCE.UNKNOWN;
}

/** Plain-words provenance for confirmations and the Play row. */
export function audioProvenanceLabel(audio) {
  switch (audioProvenance(audio)) {
    case AUDIO_PROVENANCE.SYNTHESIZED:
      return "Synthesized in app";
    case AUDIO_PROVENANCE.EXTERNALLY_STAGED:
      return "Externally staged";
    case AUDIO_PROVENANCE.UNKNOWN:
      return "Source not recorded";
    default:
      return "";
  }
}

const DEFAULT_OUTRO_TEXT = "Thanks for watching.";

/** Whitespace-only cleanup of speaker notes — brief §2.3: "cleaned only
 * for obvious whitespace and line breaks. Do not silently rewrite them."
 * Collapses runs of 3+ blank lines to one blank line, trims trailing
 * whitespace from each line, and trims the whole string. Never changes
 * wording. */
export function cleanSpeakerNotes(notes) {
  if (typeof notes !== "string") return "";
  return notes
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** True when a slide's extracted text array has any non-empty, non-
 * whitespace paragraph — the "usable slide text exists" test in brief
 * §2.3 precedence rule 2. */
export function hasUsableSlideText(slide) {
  return Array.isArray(slide?.text) && slide.text.some((p) => typeof p === "string" && p.trim().length > 0);
}

/** One slide's narration precedence, per brief §2.3:
 * 1. speaker notes present -> speaker_notes, text = cleaned notes.
 * 2. no notes, usable text -> local_model_draft, pending generation.
 * 3. neither -> manual, user must write it; never a hallucinated guess. */
export function determineSlideNarrationSource(slide) {
  const cleanedNotes = cleanSpeakerNotes(slide?.speakerNotes);
  if (cleanedNotes.length > 0) {
    return { sourceKind: NARRATION_SOURCE.SPEAKER_NOTES, initialText: cleanedNotes, needsGeneration: false };
  }
  if (hasUsableSlideText(slide)) {
    return { sourceKind: NARRATION_SOURCE.LOCAL_MODEL_DRAFT, initialText: "", needsGeneration: true };
  }
  return { sourceKind: NARRATION_SOURCE.MANUAL, initialText: "", needsGeneration: false };
}

function makeStep({ id, kind, slideId, title, sourceKind, currentText, needsGeneration }) {
  return {
    id,
    kind,
    slideId: slideId ?? null,
    title,
    sourceKind,
    // The immutable suggestion as first produced (speaker notes after
    // only whitespace cleanup, or the model's first draft). Never
    // rewritten by later edits — brief §2.6: "immutable generated
    // suggestion, current editable text" are separate fields.
    generatedSuggestion: currentText || null,
    currentText: currentText || "",
    needsGeneration: !!needsGeneration,
    // Single-level undo: the text immediately before the last edit.
    // Scope note: the brief asks for "undo"; this is one step of undo,
    // not a full history stack — revision history below is the durable
    // audit trail, not an unbounded undo buffer.
    previousText: null,
    revisionHistory: [],
    // Slice 3 (OpenVoice synthesis): no audio yet, nothing requested.
    // `audio` holds the most recent successful synthesis result once one
    // exists; `audioHistory` keeps every prior one (mirrors
    // `revisionHistory` for text) so a regenerate is never a silent,
    // unrecoverable overwrite.
    audio: null,
    audioHistory: [],
    // Dec 20 staged-audio guard: the take most recently displaced from
    // `audio` (by a confirmed regenerate or a staged apply), kept as a
    // one-click-restorable pointer mirroring `previousText`. It is the
    // same full audio record (attemptId included), so restoring is a
    // manifest pointer swap only — playback/export still resolve the
    // attempt through the managed-outputs registry's existing
    // COMMITTED-row authorization, unchanged.
    previousAudio: null,
    needsSynthesis: false,
    synthesisVoicePresenterId: null,
    synthesisError: null,
    // Fix round 1 (safety review, P1 ownership): a unique token minted
    // by `requestSynthesis` for THIS specific request. The caller
    // threads it through to `applySynthesizedAudio` / `markSynthesisFailed`
    // / `markSynthesisCancelled`, which compare it against the step's
    // CURRENT token before applying anything — a response for a request
    // that has since been superseded by a newer regenerate/retry is
    // stale and is silently ignored rather than overwriting a result
    // from a request the user issued later. `null` until the first
    // `requestSynthesis` call, and cleared back to `null` on every
    // terminal outcome (fix round 2, P1.1 residual) so a duplicate
    // delivery of the same completion, or a late failure/cancel arriving
    // after an already-accepted success, can no longer match and get
    // applied a second time.
    synthesisRequestToken: null,
    // Fix round 2 (P1.1 residual): the immutable (text, voice, token)
    // snapshot taken the instant `requestSynthesis` was called — never
    // re-read from `currentText` at response time, which is what let an
    // edit made between request and response silently relabel the audio
    // as matching text it was never actually synthesized from. Cleared
    // alongside `synthesisRequestToken` on every terminal outcome.
    synthesisRequestSnapshot: null,
  };
}

/**
 * Builds the initial six-or-more-step list for a project's currently
 * selected slides: cover, one step per selected slide in deck order,
 * ending. Pure — never calls the model. Steps needing a local draft are
 * marked `needsGeneration: true`; the caller generates them afterward
 * (brief §4 Slice 2 acceptance: "A 4-slide fixture yields exactly 6
 * ordered steps: cover + four slide steps + ending").
 */
export function buildInitialSteps(manifest) {
  const selected = manifest.slides.filter((s) => s.selected);
  const steps = [];
  steps.push(
    makeStep({
      id: "step-cover",
      kind: STEP_KIND.COVER,
      title: manifest.title || "Cover",
      sourceKind: NARRATION_SOURCE.MANUAL,
      currentText: manifest.title ? `Welcome to “${manifest.title}.”` : "",
      needsGeneration: false,
    })
  );
  for (const slide of selected) {
    const { sourceKind, initialText, needsGeneration } = determineSlideNarrationSource(slide);
    steps.push(
      makeStep({
        id: `step-${slide.id}`,
        kind: STEP_KIND.SLIDE,
        slideId: slide.id,
        title: slide.title || `Slide ${slide.index + 1}`,
        sourceKind,
        currentText: initialText,
        needsGeneration,
      })
    );
  }
  steps.push(
    makeStep({
      id: "step-ending",
      kind: STEP_KIND.ENDING,
      title: "Ending",
      sourceKind: NARRATION_SOURCE.MANUAL,
      currentText: DEFAULT_OUTRO_TEXT,
      needsGeneration: false,
    })
  );
  return steps;
}

/** Steps whose local-model draft has not been generated yet — what the
 * caller should send to `pptx_video_generate_narration_draft`, one at a
 * time, in order. */
export function stepsPendingGeneration(manifest) {
  return (manifest.steps || []).filter((s) => s.needsGeneration);
}

function touchManifest(manifest, eventType, detail) {
  const now = new Date().toISOString();
  return {
    ...manifest,
    updatedAt: now,
    revision: (manifest.revision || 0) + 1,
    events: [...(manifest.events || []), { at: now, type: eventType, detail }],
  };
}

function updateStep(manifest, stepId, updater) {
  const steps = manifest.steps || [];
  const idx = steps.findIndex((s) => s.id === stepId);
  if (idx === -1) throw new Error(`There is no narration step called ${stepId} in this project.`);
  const nextSteps = steps.slice();
  nextSteps[idx] = updater(steps[idx]);
  return { ...manifest, steps: nextSteps };
}

/** Records the initial steps onto the manifest (call once, right after
 * `buildInitialSteps`, before any generation has run). */
export function setInitialSteps(manifest, steps) {
  const next = { ...manifest, steps, narration: { status: "drafting" } };
  return touchManifest(next, "narration-steps-built", `Built ${steps.length} narration steps.`);
}

/** Applies a freshly generated local-model draft to a step that was
 * pending generation. Sets BOTH the immutable suggestion and the current
 * editable text (brief §4 Slice 2: "Generated suggestions remain
 * separately recoverable" — recoverable via `generatedSuggestion`, never
 * silently merged away by a later edit).
 *
 * Fix round 1 (non-blocking observation): a REGENERATION (the step
 * already had a `generatedSuggestion` from a prior draft) pushes that
 * prior suggestion into `revisionHistory` before it's overwritten, so
 * every past generation stays recoverable, not just the most recent
 * one. The first draft for a step (no prior suggestion) has nothing to
 * archive yet. */
export function applyGeneratedDraft(manifest, stepId, draftText) {
  const trimmed = (draftText || "").trim();
  const next = updateStep(manifest, stepId, (step) => ({
    ...step,
    generatedSuggestion: trimmed,
    currentText: trimmed,
    needsGeneration: false,
    previousText: step.currentText,
    revisionHistory:
      step.generatedSuggestion !== null
        ? [...step.revisionHistory, { at: new Date().toISOString(), generatedSuggestion: step.generatedSuggestion }]
        : step.revisionHistory,
  }));
  return touchManifest(next, "narration-drafted", `Generated a narration draft for “${findStep(next, stepId).title}.”`);
}

/** Records that generation failed for a step — the step stays
 * `needsGeneration: false` (no retry loop) but visibly empty/manual, per
 * the brief's "Model absent, OOM, timeout, or invalid output yields a
 * clear local-only error/manual path, never a cloud call." The plain-
 * words error message itself is supplied by the Rust command's
 * `user_message()`; this function only records that manual writing is
 * now required and why. */
export function markGenerationFailed(manifest, stepId, plainErrorMessage) {
  const next = updateStep(manifest, stepId, (step) => ({
    ...step,
    sourceKind: NARRATION_SOURCE.MANUAL,
    needsGeneration: false,
    generationError: plainErrorMessage || "The local narration helper could not draft this slide.",
  }));
  return touchManifest(next, "narration-draft-failed", `Could not draft “${findStep(next, stepId).title}”; needs manual narration.`);
}

/** User edits a step's current text. Keeps one level of undo. */
export function setStepText(manifest, stepId, text) {
  const next = updateStep(manifest, stepId, (step) => ({
    ...step,
    previousText: step.currentText,
    currentText: text,
  }));
  return touchManifest(next, "narration-edited", `Edited “${findStep(next, stepId).title}.”`);
}

/** Undoes the single most recent edit to a step (back to its
 * `previousText`). A second consecutive undo is a no-op (one level, by
 * design — see `makeStep`'s `previousText` note). */
export function undoStepEdit(manifest, stepId) {
  const step = findStep(manifest, stepId);
  if (step.previousText === null) return manifest;
  const next = updateStep(manifest, stepId, (s) => ({
    ...s,
    currentText: s.previousText,
    previousText: null,
  }));
  return touchManifest(next, "narration-undo", `Undid the last edit to “${step.title}.”`);
}

/** Reverts a step's current text back to its original generated
 * suggestion (speaker notes as cleaned, or the model's first draft).
 * A manual-only step (no suggestion was ever generated) has nothing to
 * revert to and throws, so the UI never offers a dead "Revert" button
 * for it without checking first — see `canRevertStep`. */
export function revertStepToOriginal(manifest, stepId) {
  const step = findStep(manifest, stepId);
  if (step.generatedSuggestion === null) {
    throw new Error(`“${step.title}” has no original draft to revert to.`);
  }
  const next = updateStep(manifest, stepId, (s) => ({
    ...s,
    previousText: s.currentText,
    currentText: s.generatedSuggestion,
  }));
  return touchManifest(next, "narration-reverted", `Reverted “${step.title}” to its original draft.`);
}

export function canRevertStep(step) {
  return step.generatedSuggestion !== null && step.currentText !== step.generatedSuggestion;
}

/** True when a step has unsaved edits relative to its generated
 * suggestion — the UI must confirm before regenerating over this (brief
 * §3: "Never regenerate over user edits without confirmation"). A step
 * that was never generated (manual) or whose text still matches the
 * original suggestion can regenerate without asking. */
export function hasUnsavedEditsSinceGeneration(step) {
  return step.generatedSuggestion !== null && step.currentText !== step.generatedSuggestion;
}

/** Marks a step for regeneration — the caller still must get user
 * confirmation first when `hasUnsavedEditsSinceGeneration` is true; this
 * function only flips the manifest state once that's settled, and only
 * for a step whose source is actually model-generated (asking to
 * "regenerate" a speaker-notes or manual step is not a valid action). */
export function requestRegenerate(manifest, stepId) {
  const step = findStep(manifest, stepId);
  if (step.sourceKind !== NARRATION_SOURCE.LOCAL_MODEL_DRAFT) {
    throw new Error(`“${step.title}” is not a model-drafted step and cannot be regenerated.`);
  }
  const next = updateStep(manifest, stepId, (s) => ({ ...s, needsGeneration: true, generationError: null }));
  return touchManifest(next, "narration-regenerate-requested", `Requested a new draft for “${step.title}.”`);
}

// ---------------------------------------------------------------------------
// Slice 3: per-step OpenVoice narration synthesis (pure manifest helpers).
//
// These mirror the text-generation functions above exactly: pure,
// immutable updates via `updateStep`/`touchManifest`, one call per
// request/response, no Tauri `invoke` here — the caller (the event-
// handler layer) does the actual `pptx_video_synthesize_step` call and
// feeds this module the result. The Rust side (`pptx_narration_synthesis.rs`)
// is the only place that talks to the OpenVoice sidecar; this module only
// ever records what it was told.
// ---------------------------------------------------------------------------

// Fix round 1 (safety review, P1 ownership): a process-local monotonic
// counter mints a unique, never-reused request token per `requestSynthesis`
// call. Combined with `Date.now()` so tokens stay distinguishable across a
// page reload too, though uniqueness within one session's lifetime (the
// only case that matters for stale-result detection) is already
// guaranteed by the counter alone.
let _synthesisRequestCounter = 0;
function mintSynthesisRequestToken() {
  _synthesisRequestCounter += 1;
  return `req-${Date.now()}-${_synthesisRequestCounter}`;
}

/** Marks a step as queued for synthesis with the given voice — the
 * caller still owns deciding WHEN to actually call
 * `pptx_video_synthesize_step` (first synthesis, an explicit "Regenerate",
 * or a "Retry" after `synthesisError`); this function only records the
 * request and clears any prior error, the same mechanical action in all
 * three cases, so there is one function instead of three near-duplicates
 * for "first time", "again", and "again after failing". Mints a fresh
 * `synthesisRequestToken` every call (fix round 1, P1 ownership): the
 * caller must pass this exact token back into `applySynthesizedAudio` /
 * `markSynthesisFailed` / `markSynthesisCancelled` so a response for an
 * earlier, now-superseded request can be told apart from the current
 * one. Returns `{ manifest, requestToken }` rather than just the
 * manifest, since the caller needs the minted token to make that later
 * call — unlike every other function in this module, the caller cannot
 * re-derive this value by reading the step back out of the manifest. */
export function requestSynthesis(manifest, stepId, presenterId, options = {}) {
  const step = findStep(manifest, stepId);
  if (!presenterId) {
    throw new Error(`Choose a voice for “${step.title}” before synthesizing.`);
  }
  // Dec 20 staged-audio overwrite guard: a step that ALREADY has a take
  // may only be re-synthesized with explicit confirmation
  // (`confirmOverwrite: true`, which the UI sets only after the user
  // confirms a dialog naming the consequence). Without it this refuses
  // BEFORE minting a token or touching the manifest, so an unconfirmed
  // regenerate is a true no-op — including during flight, where the
  // in-flight request's token is left exactly as it was. The displaced
  // take is preserved as `previousAudio` when the confirmed result
  // lands (see `applySynthesizedAudio`), never silently dropped.
  if (step.audio && options?.confirmOverwrite !== true) {
    const provenance = audioProvenance(step.audio);
    const source =
      provenance === AUDIO_PROVENANCE.EXTERNALLY_STAGED
        ? " Its current take was externally staged (made outside this app), so regenerating replaces that staged take with in-app synthesis."
        : provenance === AUDIO_PROVENANCE.UNKNOWN
          ? " Its current take's source is not recorded — it may have been staged outside this app — so regenerating may replace an externally staged take with in-app synthesis."
          : "";
    throw new Error(
      `“${step.title}” already has narration audio.${source} Confirm the overwrite before regenerating; the current take will be kept as the previous take and can be restored in one click.`,
    );
  }
  const requestToken = mintSynthesisRequestToken();
  // Fix round 2 (P1.1 residual): snapshot the exact text this request is
  // FOR, right now, at dispatch time — not at whatever `currentText`
  // happens to be when the response eventually arrives. Without this, an
  // edit made while synthesis is in flight (with no new request issued)
  // got the finished audio mislabeled as matching the NEW text, and
  // `isAudioStale` then wrongly reported it as fresh.
  const requestSnapshot = { text: step.currentText, presenterId, requestToken };
  const next = updateStep(manifest, stepId, (s) => ({
    ...s,
    needsSynthesis: true,
    synthesisVoicePresenterId: presenterId,
    synthesisError: null,
    synthesisRequestToken: requestToken,
    synthesisRequestSnapshot: requestSnapshot,
  }));
  return {
    manifest: touchManifest(next, "narration-synthesis-requested", `Requested narration audio for “${step.title}.”`),
    requestToken,
  };
}

/** Fix round 5 (P1.1 residual #4): binds the backend-minted `attemptId`
 * into the step's dispatch-time snapshot, as soon as it is known — the
 * Rust side (`pptx_video_synthesize_step`) emits a `pptx-synthesis-started`
 * event carrying the real `attempt_id` SYNCHRONOUSLY, before it ever
 * spawns the model-work child process (see
 * `app/src/pptx_narration_synthesis.rs`'s `pptx_video_synthesize_step`) —
 * fix round 4's comment claiming "the Tauri command never returns that id
 * synchronously at dispatch time" was wrong about this specific event;
 * the handler layer just was not yet listening for it to feed it here.
 * `requestSynthesis` cannot set this itself (it runs before the Tauri
 * call exists at all), so the eventual event-handler layer calls this
 * once the started event for this request arrives, then
 * `applySynthesizedAudio` can require EXACT equality against it rather
 * than merely checking the completion result's `attemptId` is a
 * non-empty string. Only applies if `requestToken` still matches the
 * step's CURRENT request — a started-event for an already-superseded
 * request is silently ignored, same discipline as every other handler
 * in this module. */
export function applySynthesisStarted(manifest, stepId, requestToken, attemptId) {
  const step = findStep(manifest, stepId);
  if (!isCurrentSynthesisRequest(step, requestToken)) {
    return manifest;
  }
  if (typeof attemptId !== "string" || attemptId.length === 0) {
    return manifest;
  }
  // Fix round 6 (P1.1 residual #3): a binding, once made for this request
  // token, is immutable -- a SECOND started event for the SAME token must
  // either be the identical attemptId (a duplicated/retried event: a true
  // no-op, not a fresh write) or it is a genuine conflict (two different
  // backend attempts somehow both claiming to be the start of this one
  // request) and must be rejected as a failure, never silently allowed to
  // overwrite the first binding -- the exact gap that let a stale or
  // foreign attemptId quietly replace the real one.
  const existingAttemptId = step.synthesisRequestSnapshot?.attemptId;
  if (existingAttemptId === attemptId) {
    return manifest;
  }
  if (existingAttemptId) {
    const next = updateStep(manifest, stepId, (s) => ({
      ...clearSynthesisRequest(s),
      needsSynthesis: false,
      synthesisError: `Synthesis start rejected: a conflicting start (attemptId “${attemptId}”) arrived for a request already bound to attemptId “${existingAttemptId}”.`,
    }));
    return touchManifest(next, "narration-synthesis-failed", `Could not synthesize narration audio for “${step.title}.”`);
  }
  const next = updateStep(manifest, stepId, (s) => ({
    ...s,
    synthesisRequestSnapshot: { ...s.synthesisRequestSnapshot, attemptId },
  }));
  return touchManifest(next, "narration-synthesis-started", `Narration audio synthesis started for “${step.title}.”`);
}

/** True when `requestToken` matches the step's CURRENT
 * `synthesisRequestToken` — the step has not since been superseded by a
 * newer `requestSynthesis` call (a regenerate, a retry, or a second
 * request issued before this one's response arrived). Fix round 1 (P1
 * ownership): every completion/failure/cancel handler must check this
 * before applying anything, so a late-arriving response for a request
 * the user has already moved past can never silently overwrite (or
 * silently fail to cancel) the one they are actually waiting on now. A
 * missing/`null`/`undefined` token never matches — fail safe (ignored
 * as stale) rather than fail open (always applied). */
function isCurrentSynthesisRequest(step, requestToken) {
  return !!requestToken && step.synthesisRequestToken === requestToken;
}

/** Clears a step's request token and dispatch-time snapshot together —
 * every terminal handler (success, failure, cancel) calls this exactly
 * once it has decided to act on a response, so a SECOND delivery of that
 * same terminal outcome (a duplicated event, a retried IPC message, or a
 * late failure/cancel arriving after a success already landed) finds
 * `synthesisRequestToken` already `null` and is correctly treated as
 * stale by `isCurrentSynthesisRequest` (fix round 2, P1.1 residual). */
function clearSynthesisRequest(step) {
  return { ...step, synthesisRequestToken: null, synthesisRequestSnapshot: null };
}

/** Applies a successful synthesis result from
 * `pptx_video_synthesize_step` to a step, but ONLY if `requestToken`
 * still matches the step's current request (fix round 1, P1 ownership —
 * see `isCurrentSynthesisRequest`); a stale result is silently ignored
 * and the manifest is returned unchanged, never applied over whatever
 * the current, newer request is waiting for. A prior successful result
 * (a regenerate) is archived into `audioHistory` first — every past take
 * stays recoverable, never silently replaced, same discipline as
 * `applyGeneratedDraft`'s `revisionHistory`. The applied `audio` entry
 * also records the exact `synthesizedText`/voice it was produced from,
 * so `isAudioStale` can later tell whether an edit or voice change has
 * invalidated it. */
export function applySynthesizedAudio(manifest, stepId, result, requestToken) {
  const step = findStep(manifest, stepId);
  // Fix round 4 (P1.1 residual): staleness is checked BEFORE any payload
  // validation. The previous order ran the payload-shape check first, so
  // a stale, malformed late result THREW instead of silently no-op'ing —
  // worse, a stale result rejected before the staleness check could
  // never reach `clearSynthesisRequest`, leaving a dangling token behind
  // for whatever request actually IS current. A superseded response is
  // uninteresting no matter what it contains.
  if (!isCurrentSynthesisRequest(step, requestToken)) {
    return manifest;
  }
  // The dispatch-time snapshot is the exact pending request this result
  // claims to answer. `requestSynthesis` always writes one before minting
  // a token (see above), so by the time `isCurrentSynthesisRequest` just
  // matched, `snapshot` is never missing/falsy in practice — this check
  // exists so a genuinely missing snapshot is an explicit protocol
  // failure instead of `synthesizedText` silently falling back to
  // whatever `currentText` happens to be right now (the exact mislabeling
  // bug fix round 2 closed on the request side).
  const snapshot = step.synthesisRequestSnapshot;
  const { presenterId, attemptId, audioPath, audioSha256, durationSec, realTimeFactor } = result || {};
  // Fix round 4 (P1.1 residual): the current request's own result is now
  // held to the full contract — a nonempty expected presenter (from the
  // snapshot `requestSynthesis` always sets), a PRESENT presenter_id in
  // the result (previously optional: a missing presenter silently
  // passed), and it must match. A current-but-invalid result is an
  // explicit failure that still consumes the token (mirrors
  // `markSynthesisFailed`), never an uncaught throw that could leave the
  // token dangling.
  // Fix round 4 (P1.1 residual): tightened from "truthy"/"is a number" to
  // actually typed, non-empty checks -- `attemptId ?? null` previously let
  // a missing/empty attempt id through silently (it was only ever read
  // back out, never required), and `typeof durationSec !== "number"` alone
  // accepted `NaN`, `Infinity`, `0`, or a negative value, none of which is
  // a real recorded take's duration.
  //
  // Fix round 5 (P1.1 residual #4): exact attemptId binding IS available
  // now via `applySynthesisStarted` (see above) -- round 4's claim that
  // nothing exists to compare against was about a different, real gap
  // (the Tauri `invoke` call itself is still deferred UI wiring, per the
  // file-header comment), not about the backend-minted id itself, which
  // the Rust side already emits synchronously before spawning the model
  // work. Once a snapshot has a bound `attemptId`, the completion result
  // MUST match it exactly -- a mismatch (not merely "missing") is now a
  // rejected, token-consuming failure, the same way a voice mismatch
  // already was.
  const invalidReason =
    !snapshot || !snapshot.presenterId
      ? "the pending request has no dispatch-time snapshot to verify against"
      : !presenterId
        ? "the synthesis result is missing presenterId"
        : presenterId !== snapshot.presenterId
          ? `the synthesis result's voice “${presenterId}” does not match the requested voice “${snapshot.presenterId}”`
          : typeof attemptId !== "string" || attemptId.length === 0
            ? "the synthesis result is missing a valid attemptId"
            // Fix round 6 (P1.1 residual #3): `snapshot.attemptId && ...`
            // previously short-circuited to "no mismatch" whenever NO
            // started event had ever bound an attemptId at all -- letting
            // a completion with an arbitrary nonempty attemptId through
            // with no prior start to answer for it. A completion can only
            // ever be authorized by a matching start; a missing binding is
            // now itself a rejection, not a free pass.
            : !snapshot.attemptId
              ? "the synthesis result arrived with no matching dispatched attemptId (no synthesis-started event was ever recorded for this request)"
              : attemptId !== snapshot.attemptId
                ? `the synthesis result's attemptId “${attemptId}” does not match the dispatched attemptId “${snapshot.attemptId}”`
                : typeof audioPath !== "string" || audioPath.length === 0
                  ? "the synthesis result is missing a valid audioPath"
                  : typeof audioSha256 !== "string" || audioSha256.length === 0
                    ? "the synthesis result is missing a valid audioSha256"
                    : typeof durationSec !== "number" || !Number.isFinite(durationSec) || durationSec <= 0
                      ? "the synthesis result's durationSec is not a finite positive number"
                      : null;
  if (invalidReason) {
    const next = updateStep(manifest, stepId, (s) => ({
      ...clearSynthesisRequest(s),
      needsSynthesis: false,
      synthesisError: `Synthesis result rejected: ${invalidReason}.`,
    }));
    return touchManifest(next, "narration-synthesis-failed", `Could not synthesize narration audio for “${step.title}.”`);
  }
  const next = updateStep(manifest, stepId, (s) => ({
    ...clearSynthesisRequest(s),
    needsSynthesis: false,
    synthesisError: null,
    audio: {
      presenterId,
      // Fix round 4 (P1.1 residual): the attempt that actually produced
      // this audio, persisted as real provenance rather than discarded —
      // the Rust result's `attemptId` is the only provenance identity
      // currently carried over the wire (no model-identity field exists
      // in `SynthesizeStepResult` yet; that remains a real gap, not
      // fabricated here). Guaranteed a non-empty string by the
      // `invalidReason` check above; no more silent `?? null` fallback.
      attemptId,
      audioPath,
      audioSha256,
      durationSec,
      realTimeFactor: realTimeFactor ?? null,
      // Fix round 2 (P1.1 residual): the text this audio was actually
      // synthesized from is the DISPATCH-TIME snapshot, never
      // `s.currentText` read now — see `requestSynthesis`.
      synthesizedText: snapshot.text,
      // Dec 20 guard: provenance stamp — this take was synthesized in
      // app, as opposed to externally staged (see AUDIO_PROVENANCE).
      provenance: AUDIO_PROVENANCE.SYNTHESIZED,
      at: new Date().toISOString(),
    },
    audioHistory: s.audio ? [...s.audioHistory, s.audio] : s.audioHistory,
    // Dec 20 guard: the displaced take stays one-click restorable.
    // (`audioHistory` above remains the full audit archive; this is
    // the single-level undo pointer, mirroring `previousText`.)
    previousAudio: s.audio ? s.audio : (s.previousAudio ?? null),
  }));
  return touchManifest(next, "narration-audio-synthesized", `Synthesized narration audio for “${step.title}.”`);
}

/** Applies a take that was produced OUTSIDE the app and staged into
 * this project (the Dec 20 case: narration synthesized externally,
 * then placed on a step). This is the manifest-layer contract external
 * staging tooling must go through so the take is stamped
 * EXTERNALLY_STAGED — the stamp is what lets the UI label it beside
 * Play and lets `requestSynthesis` warn specifically before an in-app
 * regenerate replaces it. The record is held to the same identity
 * contract as a synthesis result (attemptId/audioPath/audioSha256 and
 * a finite positive durationSec — playback and export resolve the
 * attempt through the managed-outputs registry, so a staged take
 * without a registered attempt identity could never be served), and
 * a displaced current take is preserved exactly as on a regenerate
 * (`audioHistory` + one-click `previousAudio`). Refused while a
 * synthesis is in flight for the step: the in-flight completion would
 * land on top of the staged take, which is the Dec 20 overwrite in
 * reverse. */
export function applyExternallyStagedAudio(manifest, stepId, staged) {
  const step = findStep(manifest, stepId);
  if (step.synthesisRequestToken) {
    throw new Error(
      `“${step.title}” is synthesizing right now (a synthesis is in flight); wait for it to finish or cancel it before staging external audio.`,
    );
  }
  const { attemptId, audioPath, audioSha256, durationSec, presenterId, synthesizedText } = staged || {};
  const invalidReason =
    typeof attemptId !== "string" || attemptId.length === 0
      ? "the staged take is missing a valid attemptId"
      : typeof audioPath !== "string" || audioPath.length === 0
        ? "the staged take is missing a valid audioPath"
        : typeof audioSha256 !== "string" || audioSha256.length === 0
          ? "the staged take is missing a valid audioSha256"
          : typeof durationSec !== "number" || !Number.isFinite(durationSec) || durationSec <= 0
            ? "the staged take's durationSec is not a finite positive number"
            : presenterId != null && typeof presenterId !== "string"
              ? "the staged take's presenterId is not a string"
              : synthesizedText != null && typeof synthesizedText !== "string"
                ? "the staged take's synthesizedText is not a string"
                : null;
  if (invalidReason) {
    throw new Error(`Externally staged audio rejected for “${step.title}”: ${invalidReason}.`);
  }
  const next = updateStep(manifest, stepId, (s) => ({
    ...s,
    synthesisError: null,
    audio: {
      presenterId: presenterId ?? null,
      attemptId,
      audioPath,
      audioSha256,
      durationSec,
      realTimeFactor: null,
      synthesizedText: synthesizedText ?? null,
      provenance: AUDIO_PROVENANCE.EXTERNALLY_STAGED,
      at: new Date().toISOString(),
    },
    audioHistory: s.audio ? [...(s.audioHistory || []), s.audio] : s.audioHistory || [],
    previousAudio: s.audio ? s.audio : (s.previousAudio ?? null),
  }));
  return touchManifest(next, "narration-audio-staged", `Staged external narration audio for “${step.title}.”`);
}

/** True when the step has a displaced take waiting as `previousAudio`
 * that the UI can offer to restore in one click. */
export function canRestorePreviousAudio(step) {
  return !!step?.previousAudio;
}

/** One-click restore of the take a confirmed regenerate (or a staged
 * apply) displaced: swaps `audio` and `previousAudio`, so the restore
 * itself is reversible in one click too — neither take is ever
 * dropped, and both stay resolvable through the managed-outputs
 * registry by their existing attemptIds (no registry or authorization
 * change; this is a manifest pointer swap only). No previous take is
 * a no-op returning the same manifest. Refused while a synthesis is
 * in flight, whose completion would otherwise land on top of the
 * just-restored take. */
export function restorePreviousAudio(manifest, stepId) {
  const step = findStep(manifest, stepId);
  if (!step.previousAudio) return manifest;
  if (step.synthesisRequestToken) {
    throw new Error(
      `“${step.title}” is synthesizing right now (a synthesis is in flight); wait for it to finish or cancel it before restoring the previous take.`,
    );
  }
  const next = updateStep(manifest, stepId, (s) => ({
    ...s,
    audio: s.previousAudio,
    previousAudio: s.audio ?? null,
    synthesisError: null,
  }));
  return touchManifest(next, "narration-audio-restored", `Restored the previous narration take for “${step.title}.”`);
}

/** Records that synthesis failed (or was refused — a revoked/unavailable
 * voice, a sidecar error) for a step, ONLY if `requestToken` still
 * matches the step's current request (see `isCurrentSynthesisRequest`) —
 * a stale failure is ignored exactly like a stale success, since the
 * user has already moved on to a newer request this old one must not
 * clobber. No auto-retry: `needsSynthesis` drops back to false, exactly
 * like `markGenerationFailed` for text — the user explicitly retries via
 * `requestSynthesis` once they've seen why. */
export function markSynthesisFailed(manifest, stepId, plainErrorMessage, requestToken) {
  const step = findStep(manifest, stepId);
  if (!isCurrentSynthesisRequest(step, requestToken)) {
    return manifest;
  }
  const next = updateStep(manifest, stepId, (s) => ({
    ...clearSynthesisRequest(s),
    needsSynthesis: false,
    synthesisError: plainErrorMessage || "Narration audio could not be synthesized.",
  }));
  return touchManifest(next, "narration-synthesis-failed", `Could not synthesize narration audio for “${step.title}.”`);
}

/** Records that an in-flight synthesis was cancelled by the user (via
 * `pptx_video_cancel_synthesis_step`), ONLY if `requestToken` still
 * matches the step's current request — a cancel confirmation arriving
 * for a request the user has already superseded with a new one must
 * never clear THAT new request's `needsSynthesis` flag. This is NOT a
 * failure — any existing prior `audio` is left exactly as it was
 * (cancelling a regenerate must never lose the take it was about to
 * replace), and no `synthesisError` is set. */
export function markSynthesisCancelled(manifest, stepId, requestToken) {
  const step = findStep(manifest, stepId);
  if (!isCurrentSynthesisRequest(step, requestToken)) {
    return manifest;
  }
  const next = updateStep(manifest, stepId, (s) => ({ ...clearSynthesisRequest(s), needsSynthesis: false }));
  return touchManifest(next, "narration-synthesis-cancelled", `Cancelled narration audio synthesis for “${step.title}.”`);
}

/** True when a step's current `audio` take no longer matches the text it
 * was synthesized from, or the voice the step is currently set to use —
 * an edit or a voice change since the last successful synthesis has
 * invalidated it (fix round 1, P1 ownership: "invalidate stale audio on
 * edit/voice change"). A step with no audio yet is never "stale" (there
 * is nothing to invalidate) — callers should check `step.audio` first. */
export function isAudioStale(step) {
  if (!step.audio) return false;
  if (step.audio.synthesizedText !== step.currentText) return true;
  if (step.synthesisVoicePresenterId && step.audio.presenterId !== step.synthesisVoicePresenterId) return true;
  return false;
}

/** Steps whose synthesis has been requested but not yet run — what the
 * caller should send to `pptx_video_synthesize_step`, one at a time (the
 * sidecar is a fresh process per call; running several in parallel would
 * just contend for the same GPU with no benefit). */
export function stepsPendingSynthesis(manifest) {
  return (manifest.steps || []).filter((s) => s.needsSynthesis);
}

export function findStep(manifest, stepId) {
  const step = (manifest.steps || []).find((s) => s.id === stepId);
  if (!step) throw new Error(`There is no narration step called ${stepId} in this project.`);
  return step;
}

/** True once every step has non-empty current text — later slices gate
 * on this before voice/video work begins. */
export function allStepsHaveText(manifest) {
  return (manifest.steps || []).length > 0 && (manifest.steps || []).every((s) => s.currentText.trim().length > 0);
}
