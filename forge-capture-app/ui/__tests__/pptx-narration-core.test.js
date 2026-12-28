// Slice 2 acceptance: narration drafts and review/edit (pptx-narration-core.js).
import { describe, it, expect } from "vitest";
import { createProjectManifest, slideIdForIndex } from "../pptx-project-core.js";
import {
  AUDIO_PROVENANCE,
  NARRATION_SOURCE,
  STEP_KIND,
  allStepsHaveText,
  applyExternallyStagedAudio,
  applyGeneratedDraft,
  applySynthesisStarted,
  applySynthesizedAudio,
  audioProvenance,
  buildInitialSteps,
  canRestorePreviousAudio,
  canRevertStep,
  cleanSpeakerNotes,
  determineSlideNarrationSource,
  findStep,
  hasUnsavedEditsSinceGeneration,
  hasUsableSlideText,
  isAudioStale,
  markGenerationFailed,
  markSynthesisCancelled,
  markSynthesisFailed,
  requestRegenerate,
  requestSynthesis,
  restorePreviousAudio,
  revertStepToOriginal,
  setInitialSteps,
  setStepText,
  stepsPendingGeneration,
  stepsPendingSynthesis,
  undoStepEdit,
} from "../pptx-narration-core.js";

function slide({ index, title, text, speakerNotes, selected = true }) {
  return {
    id: slideIdForIndex(index),
    index,
    partPath: `ppt/slides/slide${index + 1}.xml`,
    title: title || "",
    text: text || [],
    speakerNotes: speakerNotes || "",
    selected,
    render: null,
    warnings: [],
  };
}

function fourSlideManifest() {
  const slides = [
    slide({ index: 0, title: "Cover slide", text: ["Welcome"], speakerNotes: "Say hello warmly." }),
    slide({ index: 1, title: "Numbers", text: ["Revenue up 10%", "Costs flat"] }), // no notes, usable text
    slide({ index: 2, title: "Just a photo", text: [] }), // no notes, no text — manual
    slide({ index: 3, title: "Thanks", text: ["Questions?"], speakerNotes: "  \n\n  " }), // whitespace-only notes
  ];
  return createProjectManifest({
    id: "pptx-1",
    title: "Q3 Deck",
    source: { fileName: "q3.pptx", sha256: "a".repeat(64), sizeBytes: 100, slideCount: 4 },
    slides,
  });
}

describe("cleanSpeakerNotes", () => {
  it("trims and collapses excess blank lines without rewriting wording", () => {
    expect(cleanSpeakerNotes("  Hello there.  \n\n\n\nSecond line.  \n")).toBe("Hello there.\n\nSecond line.");
  });
  it("treats whitespace-only notes as empty", () => {
    expect(cleanSpeakerNotes("  \n\n  ")).toBe("");
  });
  it("is defensive against a non-string value", () => {
    expect(cleanSpeakerNotes(null)).toBe("");
    expect(cleanSpeakerNotes(undefined)).toBe("");
  });
});

describe("hasUsableSlideText", () => {
  it("is true when at least one paragraph is non-empty", () => {
    expect(hasUsableSlideText({ text: ["", "  ", "Real text"] })).toBe(true);
  });
  it("is false for an empty or whitespace-only array", () => {
    expect(hasUsableSlideText({ text: [] })).toBe(false);
    expect(hasUsableSlideText({ text: ["", "   "] })).toBe(false);
  });
  it("is false when text is missing entirely", () => {
    expect(hasUsableSlideText({})).toBe(false);
  });
});

describe("determineSlideNarrationSource — brief §2.3 precedence", () => {
  it("prefers speaker notes over everything else", () => {
    const r = determineSlideNarrationSource({ speakerNotes: "Use this exact wording.", text: ["also has text"] });
    expect(r.sourceKind).toBe(NARRATION_SOURCE.SPEAKER_NOTES);
    expect(r.initialText).toBe("Use this exact wording.");
    expect(r.needsGeneration).toBe(false);
  });
  it("falls back to a local model draft when there are no notes but usable text exists", () => {
    const r = determineSlideNarrationSource({ speakerNotes: "", text: ["Revenue up 10%"] });
    expect(r.sourceKind).toBe(NARRATION_SOURCE.LOCAL_MODEL_DRAFT);
    expect(r.initialText).toBe("");
    expect(r.needsGeneration).toBe(true);
  });
  it("requires manual narration when neither notes nor usable text exist", () => {
    const r = determineSlideNarrationSource({ speakerNotes: "", text: [] });
    expect(r.sourceKind).toBe(NARRATION_SOURCE.MANUAL);
    expect(r.needsGeneration).toBe(false);
  });
  it("treats whitespace-only notes as absent notes, not as the chosen source", () => {
    const r = determineSlideNarrationSource({ speakerNotes: "   \n  ", text: ["Questions?"] });
    expect(r.sourceKind).toBe(NARRATION_SOURCE.LOCAL_MODEL_DRAFT);
  });
});

describe("buildInitialSteps — the four-slide fixture yields exactly six ordered steps", () => {
  it("builds cover + one step per selected slide + ending, in deck order", () => {
    const manifest = fourSlideManifest();
    const steps = buildInitialSteps(manifest);
    expect(steps).toHaveLength(6);
    expect(steps.map((s) => s.kind)).toEqual([
      STEP_KIND.COVER,
      STEP_KIND.SLIDE,
      STEP_KIND.SLIDE,
      STEP_KIND.SLIDE,
      STEP_KIND.SLIDE,
      STEP_KIND.ENDING,
    ]);
    // Each slide step maps to the correct slide id, in order.
    expect(steps.slice(1, 5).map((s) => s.slideId)).toEqual(["slide-1", "slide-2", "slide-3", "slide-4"]);
  });

  it("picks the right narration source per slide, matching brief §2.3", () => {
    const manifest = fourSlideManifest();
    const steps = buildInitialSteps(manifest);
    const [, s1, s2, s3, s4] = steps;
    expect(s1.sourceKind).toBe(NARRATION_SOURCE.SPEAKER_NOTES);
    expect(s1.currentText).toBe("Say hello warmly.");
    expect(s2.sourceKind).toBe(NARRATION_SOURCE.LOCAL_MODEL_DRAFT);
    expect(s2.needsGeneration).toBe(true);
    expect(s3.sourceKind).toBe(NARRATION_SOURCE.MANUAL); // "Just a photo", no text, no notes
    expect(s3.needsGeneration).toBe(false);
    expect(s4.sourceKind).toBe(NARRATION_SOURCE.LOCAL_MODEL_DRAFT); // whitespace-only notes -> treated as absent
  });

  it("only includes currently-selected slides", () => {
    const manifest = fourSlideManifest();
    manifest.slides[2].selected = false; // deselect "Just a photo"
    const steps = buildInitialSteps(manifest);
    expect(steps).toHaveLength(5);
    expect(steps.map((s) => s.slideId)).not.toContain("slide-3");
  });

  it("never fabricates a description for an image-only slide", () => {
    const manifest = fourSlideManifest();
    const steps = buildInitialSteps(manifest);
    const imageOnlyStep = steps.find((s) => s.slideId === "slide-3");
    expect(imageOnlyStep.currentText).toBe("");
    expect(imageOnlyStep.sourceKind).toBe(NARRATION_SOURCE.MANUAL);
  });
});

describe("stepsPendingGeneration", () => {
  it("lists exactly the steps needing a local draft", () => {
    const manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const pending = stepsPendingGeneration(manifest);
    expect(pending.map((s) => s.slideId)).toEqual(["slide-2", "slide-4"]);
  });
});

describe("applyGeneratedDraft", () => {
  it("sets both the immutable suggestion and the editable current text", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    manifest = applyGeneratedDraft(manifest, "step-slide-2", "  Revenue grew ten percent this quarter.  ");
    const step = findStep(manifest, "step-slide-2");
    expect(step.generatedSuggestion).toBe("Revenue grew ten percent this quarter.");
    expect(step.currentText).toBe("Revenue grew ten percent this quarter.");
    expect(step.needsGeneration).toBe(false);
  });

  it("keeps the original suggestion recoverable after the user edits the text", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    manifest = applyGeneratedDraft(manifest, "step-slide-2", "Original draft.");
    manifest = setStepText(manifest, "step-slide-2", "User's rewritten version.");
    const step = findStep(manifest, "step-slide-2");
    expect(step.generatedSuggestion).toBe("Original draft."); // unchanged by the edit
    expect(step.currentText).toBe("User's rewritten version.");
  });

  it("fix round 1: archives the prior generated suggestion into revisionHistory on regeneration", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    manifest = applyGeneratedDraft(manifest, "step-slide-2", "First generated draft.");
    expect(findStep(manifest, "step-slide-2").revisionHistory).toEqual([]);
    manifest = applyGeneratedDraft(manifest, "step-slide-2", "Second generated draft.");
    const step = findStep(manifest, "step-slide-2");
    expect(step.generatedSuggestion).toBe("Second generated draft.");
    expect(step.revisionHistory).toHaveLength(1);
    expect(step.revisionHistory[0].generatedSuggestion).toBe("First generated draft.");
    // A third regeneration archives the second, keeping both prior ones.
    manifest = applyGeneratedDraft(manifest, "step-slide-2", "Third generated draft.");
    const step2 = findStep(manifest, "step-slide-2");
    expect(step2.revisionHistory.map((r) => r.generatedSuggestion)).toEqual([
      "First generated draft.",
      "Second generated draft.",
    ]);
  });

  it("the first draft for a step has nothing to archive yet", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    manifest = applyGeneratedDraft(manifest, "step-slide-2", "Only draft so far.");
    expect(findStep(manifest, "step-slide-2").revisionHistory).toEqual([]);
  });
});

describe("markGenerationFailed — model absent/timeout/invalid output never falls back to a cloud call", () => {
  it("routes the step to manual with a plain error, and clears needsGeneration so there is no retry loop", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    manifest = markGenerationFailed(manifest, "step-slide-2", "The local narration helper took too long to respond.");
    const step = findStep(manifest, "step-slide-2");
    expect(step.sourceKind).toBe(NARRATION_SOURCE.MANUAL);
    expect(step.needsGeneration).toBe(false);
    expect(step.generationError).toMatch(/took too long/);
  });
});

describe("undo / revert", () => {
  it("undoStepEdit restores the text from immediately before the last edit, once", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    manifest = setStepText(manifest, "step-slide-3", "First manual draft.");
    manifest = setStepText(manifest, "step-slide-3", "Second manual draft.");
    manifest = undoStepEdit(manifest, "step-slide-3");
    expect(findStep(manifest, "step-slide-3").currentText).toBe("First manual draft.");
  });

  it("a second consecutive undo is a no-op (single-level undo)", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    manifest = setStepText(manifest, "step-slide-3", "Only draft.");
    manifest = undoStepEdit(manifest, "step-slide-3");
    const once = findStep(manifest, "step-slide-3").currentText;
    manifest = undoStepEdit(manifest, "step-slide-3");
    expect(findStep(manifest, "step-slide-3").currentText).toBe(once);
  });

  it("revertStepToOriginal restores the original generated suggestion, not just the last edit", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    manifest = applyGeneratedDraft(manifest, "step-slide-2", "Original model draft.");
    manifest = setStepText(manifest, "step-slide-2", "Edit one.");
    manifest = setStepText(manifest, "step-slide-2", "Edit two.");
    manifest = revertStepToOriginal(manifest, "step-slide-2");
    expect(findStep(manifest, "step-slide-2").currentText).toBe("Original model draft.");
  });

  it("revertStepToOriginal throws for a step that was never generated (nothing to revert to)", () => {
    const manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    expect(() => revertStepToOriginal(manifest, "step-slide-3")).toThrow(/no original draft/);
  });

  it("canRevertStep is false once current text already equals the suggestion", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    manifest = applyGeneratedDraft(manifest, "step-slide-2", "Draft.");
    expect(canRevertStep(findStep(manifest, "step-slide-2"))).toBe(false);
    manifest = setStepText(manifest, "step-slide-2", "Changed.");
    expect(canRevertStep(findStep(manifest, "step-slide-2"))).toBe(true);
  });
});

describe("requestRegenerate — never silently overwrites edits", () => {
  it("flags unsaved edits so the caller can confirm before regenerating", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    manifest = applyGeneratedDraft(manifest, "step-slide-2", "Draft.");
    manifest = setStepText(manifest, "step-slide-2", "User changed this.");
    expect(hasUnsavedEditsSinceGeneration(findStep(manifest, "step-slide-2"))).toBe(true);
  });

  it("marks a model-drafted step as needing generation again once confirmed", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    manifest = applyGeneratedDraft(manifest, "step-slide-2", "Draft.");
    manifest = requestRegenerate(manifest, "step-slide-2");
    expect(findStep(manifest, "step-slide-2").needsGeneration).toBe(true);
  });

  it("refuses to regenerate a speaker-notes or manual step", () => {
    const manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    expect(() => requestRegenerate(manifest, "step-slide-1")).toThrow(/cannot be regenerated/);
    expect(() => requestRegenerate(manifest, "step-slide-3")).toThrow(/cannot be regenerated/);
  });
});

describe("allStepsHaveText", () => {
  it("is false while a pending or manual step is still empty", () => {
    const manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    expect(allStepsHaveText(manifest)).toBe(false); // slide-2/4 pending, slide-3 manual-empty
  });

  it("is true once every step has text", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    manifest = applyGeneratedDraft(manifest, "step-slide-2", "Draft 2.");
    manifest = applyGeneratedDraft(manifest, "step-slide-4", "Draft 4.");
    manifest = setStepText(manifest, "step-slide-3", "Manual narration for the photo.");
    expect(allStepsHaveText(manifest)).toBe(true);
  });
});

describe("persistence round trip (save/close/reopen)", () => {
  it("steps survive a JSON round trip exactly", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    manifest = applyGeneratedDraft(manifest, "step-slide-2", "Draft 2.");
    const roundTripped = JSON.parse(JSON.stringify(manifest));
    expect(roundTripped.steps).toEqual(manifest.steps);
  });
});

// --- Slice 3: OpenVoice narration synthesis ---------------------------------

describe("requestSynthesis", () => {
  it("marks a step pending synthesis with the chosen voice, clears any prior error, and mints a fresh request token", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    ({ manifest } = requestSynthesis(manifest, "step-slide-2", "tyler-welch"));
    manifest = markSynthesisFailed(manifest, "step-slide-2", "sidecar unreachable", findStep(manifest, "step-slide-2").synthesisRequestToken);
    const { manifest: m2, requestToken } = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    const step = findStep(m2, "step-slide-2");
    expect(step.needsSynthesis).toBe(true);
    expect(step.synthesisVoicePresenterId).toBe("tyler-welch");
    expect(step.synthesisError).toBeNull();
    expect(step.synthesisRequestToken).toBe(requestToken);
  });

  it("refuses to queue synthesis with no voice chosen", () => {
    const manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    expect(() => requestSynthesis(manifest, "step-slide-2", null)).toThrow(/Choose a voice/);
  });

  it("fix round 1: mints a different token on every call, so a later request can never be mistaken for an earlier one", () => {
    const manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const first = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    const second = requestSynthesis(first.manifest, "step-slide-2", "tyler-welch");
    expect(second.requestToken).not.toBe(first.requestToken);
  });
});

describe("stepsPendingSynthesis", () => {
  it("returns only steps whose synthesis was requested", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    ({ manifest } = requestSynthesis(manifest, "step-slide-2", "tyler-welch"));
    expect(stepsPendingSynthesis(manifest).map((s) => s.id)).toEqual(["step-slide-2"]);
  });
});

describe("applySynthesizedAudio", () => {
  it("records the synthesis result and clears the pending/error state when the request token matches", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    req.manifest = applySynthesisStarted(req.manifest, "step-slide-2", req.requestToken, "att-1");
    manifest = applySynthesizedAudio(req.manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      attemptId: "att-1",
      audioPath: "C:\\audio\\step-slide-2.wav",
      audioSha256: "a".repeat(64),
      durationSec: 3.4,
      realTimeFactor: 5.7,
    }, req.requestToken);
    const step = findStep(manifest, "step-slide-2");
    expect(step.needsSynthesis).toBe(false);
    expect(step.synthesisError).toBeNull();
    expect(step.audio).toMatchObject({ presenterId: "tyler-welch", durationSec: 3.4 });
    expect(step.audioHistory).toEqual([]);
  });

  it("fix round 1: ignores a result whose request token has been superseded by a newer request", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const firstReq = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    // The user clicks regenerate again before the first call's response
    // arrives -- this mints a NEW token and supersedes the first.
    const secondReq = requestSynthesis(firstReq.manifest, "step-slide-2", "tyler-welch");
    // The stale first response now arrives.
    const result = applySynthesizedAudio(secondReq.manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      audioPath: "stale-take.wav",
      audioSha256: "a".repeat(64),
      durationSec: 1.0,
    }, firstReq.requestToken);
    expect(result).toBe(secondReq.manifest); // unchanged -- stale result ignored
    const step = findStep(result, "step-slide-2");
    expect(step.audio).toBeNull();
    expect(step.needsSynthesis).toBe(true); // the second (current) request is still pending
  });

  it("fix round 1: ignores a result with no request token at all (fail safe, not fail open)", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    const result = applySynthesizedAudio(req.manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      audioPath: "no-token.wav",
      audioSha256: "a".repeat(64),
      durationSec: 1.0,
    } /* no requestToken passed */);
    expect(result).toBe(req.manifest);
    expect(findStep(result, "step-slide-2").audio).toBeNull();
  });

  it("archives the previous take into audioHistory on a regenerate, never dropping it silently", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req1 = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    req1.manifest = applySynthesisStarted(req1.manifest, "step-slide-2", req1.requestToken, "att-1");
    manifest = applySynthesizedAudio(req1.manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      attemptId: "att-1",
      audioPath: "take-1.wav",
      audioSha256: "a".repeat(64),
      durationSec: 3.0,
    }, req1.requestToken);
    const req2 = requestSynthesis(manifest, "step-slide-2", "tyler-welch", { confirmOverwrite: true });
    req2.manifest = applySynthesisStarted(req2.manifest, "step-slide-2", req2.requestToken, "att-2");
    manifest = applySynthesizedAudio(req2.manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      attemptId: "att-2",
      audioPath: "take-2.wav",
      audioSha256: "b".repeat(64),
      durationSec: 3.2,
    }, req2.requestToken);
    const step = findStep(manifest, "step-slide-2");
    expect(step.audio.audioPath).toBe("take-2.wav");
    expect(step.audioHistory).toHaveLength(1);
    expect(step.audioHistory[0].audioPath).toBe("take-1.wav");
  });

  it("fix round 4 (P1.1 residual): a current but invalid result (missing fields) is an explicit failure that consumes the token, not an uncaught throw", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    manifest = applySynthesizedAudio(req.manifest, "step-slide-2", { presenterId: "tyler-welch" }, req.requestToken);
    const step = findStep(manifest, "step-slide-2");
    expect(step.needsSynthesis).toBe(false);
    expect(step.synthesisError).toMatch(/attemptId|audioPath|audioSha256|durationSec/);
    expect(step.synthesisRequestToken).toBeNull(); // the token was consumed, not left dangling
    expect(step.audio).toBeNull();
  });

  it("fix round 4 (P1.1 residual): rejects a result missing presenterId entirely (previously silently permitted)", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    manifest = applySynthesizedAudio(req.manifest, "step-slide-2", {
      audioPath: "take.wav",
      audioSha256: "a".repeat(64),
      durationSec: 2.0,
    }, req.requestToken);
    const step = findStep(manifest, "step-slide-2");
    expect(step.synthesisError).toMatch(/missing presenterId/);
    expect(step.audio).toBeNull();
  });

  it("fix round 2 (P1.1 residual): labels the audio with the text as it was AT DISPATCH TIME, not text edited afterward, so it is correctly stale immediately", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    manifest = applyGeneratedDraft(manifest, "step-slide-2", "Revenue is up.");
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    // The user edits the text AFTER dispatching the request, WITHOUT issuing a new one.
    manifest = setStepText(req.manifest, "step-slide-2", "Revenue is up a lot.");
    manifest = applySynthesisStarted(manifest, "step-slide-2", req.requestToken, "att-1");
    manifest = applySynthesizedAudio(manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      attemptId: "att-1",
      audioPath: "take.wav",
      audioSha256: "a".repeat(64),
      durationSec: 2.0,
    }, req.requestToken);
    const step = findStep(manifest, "step-slide-2");
    expect(step.audio.synthesizedText).toBe("Revenue is up."); // what it was ACTUALLY synthesized from
    expect(isAudioStale(step)).toBe(true); // currentText has since moved on
  });

  it("fix round 2 (P1.1 residual): a duplicate completion for an already-accepted request is ignored, not re-applied", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    req.manifest = applySynthesisStarted(req.manifest, "step-slide-2", req.requestToken, "att-1");
    const resultPayload = {
      presenterId: "tyler-welch",
      attemptId: "att-1",
      audioPath: "take-1.wav",
      audioSha256: "a".repeat(64),
      durationSec: 3.0,
    };
    manifest = applySynthesizedAudio(req.manifest, "step-slide-2", resultPayload, req.requestToken);
    const afterFirst = manifest;
    // The exact same completion is delivered a second time (a duplicated
    // event or a retried IPC message) with the SAME token.
    manifest = applySynthesizedAudio(manifest, "step-slide-2", { ...resultPayload, audioPath: "duplicate.wav" }, req.requestToken);
    expect(manifest).toBe(afterFirst);
    expect(findStep(manifest, "step-slide-2").audio.audioPath).toBe("take-1.wav");
  });

  it("fix round 2 (P1.1 residual): a late failure arriving after an already-accepted success for the same token is ignored", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    req.manifest = applySynthesisStarted(req.manifest, "step-slide-2", req.requestToken, "att-1");
    manifest = applySynthesizedAudio(req.manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      attemptId: "att-1",
      audioPath: "take-1.wav",
      audioSha256: "a".repeat(64),
      durationSec: 3.0,
    }, req.requestToken);
    const afterSuccess = manifest;
    manifest = markSynthesisFailed(manifest, "step-slide-2", "late failure after success", req.requestToken);
    expect(manifest).toBe(afterSuccess);
    expect(findStep(manifest, "step-slide-2").audio.audioPath).toBe("take-1.wav");
    expect(findStep(manifest, "step-slide-2").synthesisError).toBeNull();
  });

  it("fix round 2 (P1.1 residual): a late cancellation confirmation arriving after an already-accepted success is ignored", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    req.manifest = applySynthesisStarted(req.manifest, "step-slide-2", req.requestToken, "att-1");
    manifest = applySynthesizedAudio(req.manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      attemptId: "att-1",
      audioPath: "take-1.wav",
      audioSha256: "a".repeat(64),
      durationSec: 3.0,
    }, req.requestToken);
    const afterSuccess = manifest;
    manifest = markSynthesisCancelled(manifest, "step-slide-2", req.requestToken);
    expect(manifest).toBe(afterSuccess);
  });

  it("fix round 2 (P1.1 residual): rejects a result whose voice does not match the one actually requested", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    manifest = applySynthesizedAudio(req.manifest, "step-slide-2", {
      presenterId: "someone-else",
      audioPath: "take.wav",
      audioSha256: "a".repeat(64),
      durationSec: 2.0,
    }, req.requestToken);
    const step = findStep(manifest, "step-slide-2");
    // Fix round 4 (P1.1 residual): this is now a current-but-invalid
    // result, consumed as an explicit failure rather than thrown.
    expect(step.synthesisError).toMatch(/does not match the requested voice/);
    expect(step.audio).toBeNull();
    expect(step.synthesisRequestToken).toBeNull();
  });

  it("fix round 4 (P1.1 residual): a stale, malformed result is silently ignored, never thrown, and never clears the current request's token", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const firstReq = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    const secondReq = requestSynthesis(firstReq.manifest, "step-slide-2", "tyler-welch");
    // The stale response is missing every required field -- under the
    // OLD ordering this threw before the staleness check ever ran.
    expect(() =>
      applySynthesizedAudio(secondReq.manifest, "step-slide-2", {}, firstReq.requestToken)
    ).not.toThrow();
    const result = applySynthesizedAudio(secondReq.manifest, "step-slide-2", {}, firstReq.requestToken);
    expect(result).toBe(secondReq.manifest);
    const step = findStep(result, "step-slide-2");
    expect(step.needsSynthesis).toBe(true); // the second (current) request is still pending, untouched
    expect(step.synthesisRequestToken).toBe(secondReq.requestToken);
  });

  it("fix round 4 (P1.1 residual): persists the attemptId from the result as provenance on the audio record", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    req.manifest = applySynthesisStarted(req.manifest, "step-slide-2", req.requestToken, "att-xyz-123");
    manifest = applySynthesizedAudio(req.manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      attemptId: "att-xyz-123",
      audioPath: "take.wav",
      audioSha256: "a".repeat(64),
      durationSec: 2.0,
    }, req.requestToken);
    expect(findStep(manifest, "step-slide-2").audio.attemptId).toBe("att-xyz-123");
  });

  it("fix round 4 (P1.1 residual): rejects a result with no attemptId at all (previously silently stored as null)", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    manifest = applySynthesizedAudio(req.manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      audioPath: "take.wav",
      audioSha256: "a".repeat(64),
      durationSec: 2.0,
    }, req.requestToken);
    const step = findStep(manifest, "step-slide-2");
    expect(step.synthesisError).toMatch(/attemptId/);
    expect(step.audio).toBeNull();
  });

  it("fix round 4 (P1.1 residual): rejects a non-finite durationSec", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    req.manifest = applySynthesisStarted(req.manifest, "step-slide-2", req.requestToken, "att-1");
    manifest = applySynthesizedAudio(req.manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      attemptId: "att-1",
      audioPath: "take.wav",
      audioSha256: "a".repeat(64),
      durationSec: Infinity,
    }, req.requestToken);
    const step = findStep(manifest, "step-slide-2");
    expect(step.synthesisError).toMatch(/durationSec/);
    expect(step.audio).toBeNull();
  });

  it("fix round 4 (P1.1 residual): rejects a zero or negative durationSec", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    req.manifest = applySynthesisStarted(req.manifest, "step-slide-2", req.requestToken, "att-1");
    manifest = applySynthesizedAudio(req.manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      attemptId: "att-1",
      audioPath: "take.wav",
      audioSha256: "a".repeat(64),
      durationSec: 0,
    }, req.requestToken);
    const step = findStep(manifest, "step-slide-2");
    expect(step.synthesisError).toMatch(/durationSec/);
    expect(step.audio).toBeNull();
  });

  it("fix round 4 (P1.1 residual): rejects a non-string audioSha256", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    req.manifest = applySynthesisStarted(req.manifest, "step-slide-2", req.requestToken, "att-1");
    manifest = applySynthesizedAudio(req.manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      attemptId: "att-1",
      audioPath: "take.wav",
      audioSha256: 12345,
      durationSec: 2.0,
    }, req.requestToken);
    const step = findStep(manifest, "step-slide-2");
    expect(step.synthesisError).toMatch(/audioSha256/);
    expect(step.audio).toBeNull();
  });
});

// --- applySynthesisStarted / completion attemptId binding: fix round 5,
// P1.1 residual #4 -- the FR4 verdict's own words: "Carry the backend-
// minted attempt identity into the dispatch snapshot/wire receipt and
// require equality." The Rust side emits a real attempt_id synchronously
// (pptx-synthesis-started), BEFORE this dispatch snapshot's own
// completion ever arrives -- applySynthesisStarted is how that id gets
// bound into the snapshot once the event-handler layer receives it.

describe("applySynthesisStarted", () => {
  it("binds the backend-minted attemptId into the current request's dispatch snapshot", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    manifest = applySynthesisStarted(req.manifest, "step-slide-2", req.requestToken, "att-real-1");
    const step = findStep(manifest, "step-slide-2");
    expect(step.synthesisRequestSnapshot.attemptId).toBe("att-real-1");
    // The rest of the snapshot (minted at dispatch time) must survive untouched.
    expect(step.synthesisRequestSnapshot.presenterId).toBe("tyler-welch");
  });

  it("ignores a started event for a request that has since been superseded", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const firstReq = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    const secondReq = requestSynthesis(firstReq.manifest, "step-slide-2", "tyler-welch");
    const result = applySynthesisStarted(secondReq.manifest, "step-slide-2", firstReq.requestToken, "att-stale");
    expect(result).toBe(secondReq.manifest);
    expect(findStep(result, "step-slide-2").synthesisRequestSnapshot.attemptId).toBeUndefined();
  });

  it("a completion whose attemptId matches the bound dispatch-time id is accepted", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    manifest = applySynthesisStarted(req.manifest, "step-slide-2", req.requestToken, "att-real-1");
    manifest = applySynthesizedAudio(manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      attemptId: "att-real-1",
      audioPath: "take.wav",
      audioSha256: "a".repeat(64),
      durationSec: 2.0,
    }, req.requestToken);
    const step = findStep(manifest, "step-slide-2");
    expect(step.synthesisError).toBeNull();
    expect(step.audio.attemptId).toBe("att-real-1");
  });

  it("fix round 5 (P1.1 residual #4): rejects a completion whose attemptId does NOT match the bound dispatch-time id", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    manifest = applySynthesisStarted(req.manifest, "step-slide-2", req.requestToken, "att-real-1");
    // A completion claiming a DIFFERENT attemptId than the one this
    // dispatch was actually bound to -- round 4 accepted this as long as
    // attemptId was merely a nonempty string; round 5 requires equality.
    manifest = applySynthesizedAudio(manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      attemptId: "att-wrong-attempt",
      audioPath: "take.wav",
      audioSha256: "a".repeat(64),
      durationSec: 2.0,
    }, req.requestToken);
    const step = findStep(manifest, "step-slide-2");
    expect(step.synthesisError).toMatch(/does not match the dispatched attemptId/);
    expect(step.audio).toBeNull();
    expect(step.synthesisRequestToken).toBeNull(); // consumed, not left dangling
  });

  it("fix round 6 (P1.1 residual #3): rejects a completion that arrives with NO prior started event at all, even with a syntactically valid attemptId", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    // No applySynthesisStarted call at all -- round 5's
    // `snapshot.attemptId && mismatch` check previously short-circuited to
    // "no mismatch" in exactly this case, letting an arbitrary nonempty
    // attemptId through with nothing to answer for it.
    manifest = applySynthesizedAudio(req.manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      attemptId: "att-arbitrary-unstarted",
      audioPath: "take.wav",
      audioSha256: "a".repeat(64),
      durationSec: 2.0,
    }, req.requestToken);
    const step = findStep(manifest, "step-slide-2");
    expect(step.synthesisError).toMatch(/no matching dispatched attemptId/);
    expect(step.audio).toBeNull();
    expect(step.synthesisRequestToken).toBeNull(); // consumed, not left dangling
  });

  it("fix round 6 (P1.1 residual #3): a second started event with an IDENTICAL attemptId is an idempotent no-op", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    manifest = applySynthesisStarted(req.manifest, "step-slide-2", req.requestToken, "att-real-1");
    const afterFirstStart = manifest;
    // A duplicated/retried started event for the exact same attempt.
    manifest = applySynthesisStarted(manifest, "step-slide-2", req.requestToken, "att-real-1");
    expect(manifest).toBe(afterFirstStart);
    expect(findStep(manifest, "step-slide-2").synthesisRequestSnapshot.attemptId).toBe("att-real-1");
    expect(findStep(manifest, "step-slide-2").synthesisRequestToken).toBe(req.requestToken); // still pending, not consumed
  });

  it("fix round 6 (P1.1 residual #3): a second started event with a CONFLICTING attemptId for the same token is rejected as a failure, never silently overwritten", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    manifest = applySynthesisStarted(req.manifest, "step-slide-2", req.requestToken, "att-real-1");
    // A second, genuinely different attempt somehow claims to be the
    // start of this SAME request -- must be refused outright, not
    // allowed to clobber the first (real) binding.
    manifest = applySynthesisStarted(manifest, "step-slide-2", req.requestToken, "att-conflicting-2");
    const step = findStep(manifest, "step-slide-2");
    expect(step.synthesisError).toMatch(/conflicting start/);
    expect(step.needsSynthesis).toBe(false);
    expect(step.synthesisRequestToken).toBeNull(); // consumed, not left dangling
    // The original binding must never have been exposed to a legitimate
    // completion for the wrong attempt either -- the step is simply
    // failed, not left in a state where either id could still succeed.
  });

  it("fix round 6 (P1.1 residual #3): a started event for a stale/foreign (superseded) request+step is ignored, not merely tolerated", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const firstReq = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    const secondReq = requestSynthesis(firstReq.manifest, "step-slide-2", "tyler-welch");
    // The first (now-superseded) request's OWN started event, carrying a
    // real-looking attemptId, arrives after a second request has already
    // taken over the same step -- must not bind onto the second request's
    // snapshot merely because the step matches.
    const result = applySynthesisStarted(secondReq.manifest, "step-slide-2", firstReq.requestToken, "att-foreign");
    expect(result).toBe(secondReq.manifest);
    expect(findStep(result, "step-slide-2").synthesisRequestSnapshot.attemptId).toBeUndefined();
    expect(findStep(result, "step-slide-2").synthesisRequestToken).toBe(secondReq.requestToken);
  });
});

describe("markSynthesisFailed", () => {
  it("records the error and clears the pending flag without touching existing audio", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req1 = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    req1.manifest = applySynthesisStarted(req1.manifest, "step-slide-2", req1.requestToken, "att-1");
    manifest = applySynthesizedAudio(req1.manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      attemptId: "att-1",
      audioPath: "take-1.wav",
      audioSha256: "a".repeat(64),
      durationSec: 3.0,
    }, req1.requestToken);
    const req2 = requestSynthesis(manifest, "step-slide-2", "tyler-welch", { confirmOverwrite: true });
    manifest = markSynthesisFailed(req2.manifest, "step-slide-2", "consent_revoked", req2.requestToken);
    const step = findStep(manifest, "step-slide-2");
    expect(step.needsSynthesis).toBe(false);
    expect(step.synthesisError).toBe("consent_revoked");
    expect(step.audio.audioPath).toBe("take-1.wav");
  });

  it("fix round 1: ignores a failure report for a superseded request", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const firstReq = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    const secondReq = requestSynthesis(firstReq.manifest, "step-slide-2", "tyler-welch");
    const result = markSynthesisFailed(secondReq.manifest, "step-slide-2", "stale failure", firstReq.requestToken);
    expect(result).toBe(secondReq.manifest);
    expect(findStep(result, "step-slide-2").needsSynthesis).toBe(true);
    expect(findStep(result, "step-slide-2").synthesisError).toBeNull();
  });
});

describe("markSynthesisCancelled", () => {
  it("clears the pending flag, sets no error, and never touches existing audio", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const req1 = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    req1.manifest = applySynthesisStarted(req1.manifest, "step-slide-2", req1.requestToken, "att-1");
    manifest = applySynthesizedAudio(req1.manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      attemptId: "att-1",
      audioPath: "take-1.wav",
      audioSha256: "a".repeat(64),
      durationSec: 3.0,
    }, req1.requestToken);
    const req2 = requestSynthesis(manifest, "step-slide-2", "tyler-welch", { confirmOverwrite: true });
    manifest = markSynthesisCancelled(req2.manifest, "step-slide-2", req2.requestToken);
    const step = findStep(manifest, "step-slide-2");
    expect(step.needsSynthesis).toBe(false);
    expect(step.synthesisError).toBeNull();
    expect(step.audio.audioPath).toBe("take-1.wav");
  });

  it("fix round 1: ignores a cancellation confirmation for a superseded request", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    const firstReq = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    const secondReq = requestSynthesis(firstReq.manifest, "step-slide-2", "tyler-welch");
    const result = markSynthesisCancelled(secondReq.manifest, "step-slide-2", firstReq.requestToken);
    expect(result).toBe(secondReq.manifest);
    expect(findStep(result, "step-slide-2").needsSynthesis).toBe(true);
  });
});

describe("isAudioStale", () => {
  it("is false when there is no audio yet", () => {
    const manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    expect(isAudioStale(findStep(manifest, "step-slide-2"))).toBe(false);
  });

  it("is false immediately after a matching synthesis", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    manifest = applyGeneratedDraft(manifest, "step-slide-2", "Revenue is up.");
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    req.manifest = applySynthesisStarted(req.manifest, "step-slide-2", req.requestToken, "att-1");
    manifest = applySynthesizedAudio(req.manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      attemptId: "att-1",
      audioPath: "take.wav",
      audioSha256: "a".repeat(64),
      durationSec: 2.0,
    }, req.requestToken);
    expect(isAudioStale(findStep(manifest, "step-slide-2"))).toBe(false);
  });

  it("fix round 1: is true once the text is edited after synthesis", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    manifest = applyGeneratedDraft(manifest, "step-slide-2", "Revenue is up.");
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    req.manifest = applySynthesisStarted(req.manifest, "step-slide-2", req.requestToken, "att-1");
    manifest = applySynthesizedAudio(req.manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      attemptId: "att-1",
      audioPath: "take.wav",
      audioSha256: "a".repeat(64),
      durationSec: 2.0,
    }, req.requestToken);
    manifest = setStepText(manifest, "step-slide-2", "Revenue is up even more.");
    expect(isAudioStale(findStep(manifest, "step-slide-2"))).toBe(true);
  });

  it("fix round 1: is true once a different voice is chosen for the step", () => {
    let manifest = setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
    manifest = applyGeneratedDraft(manifest, "step-slide-2", "Revenue is up.");
    const req = requestSynthesis(manifest, "step-slide-2", "tyler-welch");
    req.manifest = applySynthesisStarted(req.manifest, "step-slide-2", req.requestToken, "att-1");
    manifest = applySynthesizedAudio(req.manifest, "step-slide-2", {
      presenterId: "tyler-welch",
      attemptId: "att-1",
      audioPath: "take.wav",
      audioSha256: "a".repeat(64),
      durationSec: 2.0,
    }, req.requestToken);
    const req2 = requestSynthesis(manifest, "step-slide-2", "someone-else", { confirmOverwrite: true });
    expect(isAudioStale(findStep(req2.manifest, "step-slide-2"))).toBe(true);
  });
});

describe("staged-audio overwrite guard (Dec 20: externally staged take replaced with no confirmation)", () => {
  const STEP = "step-slide-2";
  function baseManifest() {
    return setInitialSteps(fourSlideManifest(), buildInitialSteps(fourSlideManifest()));
  }
  function stagedManifest() {
    return applyExternallyStagedAudio(baseManifest(), STEP, {
      attemptId: "att-staged-1",
      audioPath: "staged-take.wav",
      audioSha256: "c".repeat(64),
      durationSec: 4.2,
      presenterId: "tyler-welch",
      synthesizedText: "Revenue is up.",
    });
  }
  function synthesizeTake(manifest, attemptId, { confirmOverwrite = false } = {}) {
    const req = requestSynthesis(manifest, STEP, "tyler-welch", { confirmOverwrite });
    const started = applySynthesisStarted(req.manifest, STEP, req.requestToken, attemptId);
    return applySynthesizedAudio(started, STEP, {
      presenterId: "tyler-welch",
      attemptId,
      audioPath: `${attemptId}.wav`,
      audioSha256: "d".repeat(64),
      durationSec: 3.0,
    }, req.requestToken);
  }

  it("stamps externally staged provenance and round-trips it through manifest JSON", () => {
    const manifest = stagedManifest();
    const step = findStep(manifest, STEP);
    expect(step.audio.provenance).toBe(AUDIO_PROVENANCE.EXTERNALLY_STAGED);
    expect(audioProvenance(step.audio)).toBe(AUDIO_PROVENANCE.EXTERNALLY_STAGED);
    const roundTripped = JSON.parse(JSON.stringify(manifest));
    const rtStep = findStep(roundTripped, STEP);
    expect(rtStep.audio.provenance).toBe("externally_staged");
    expect(rtStep.audio.attemptId).toBe("att-staged-1");
    expect(rtStep.previousAudio).toBeNull();
  });

  it("refuses to regenerate over an externally staged take without explicit confirmation (no-op)", () => {
    const manifest = stagedManifest();
    expect(() => requestSynthesis(manifest, STEP, "tyler-welch")).toThrow(/externally staged/i);
    expect(() => requestSynthesis(manifest, STEP, "tyler-welch", { confirmOverwrite: false })).toThrow(
      /confirm/i,
    );
    const step = findStep(manifest, STEP);
    expect(step.audio.attemptId).toBe("att-staged-1");
    expect(step.synthesisRequestToken).toBeNull();
    expect(step.needsSynthesis).toBe(false);
  });

  it("refuses to regenerate over a synthesized take without confirmation too", () => {
    const manifest = synthesizeTake(baseManifest(), "att-1");
    expect(findStep(manifest, STEP).audio.provenance).toBe(AUDIO_PROVENANCE.SYNTHESIZED);
    expect(() => requestSynthesis(manifest, STEP, "tyler-welch")).toThrow(/already has narration audio/i);
    expect(findStep(manifest, STEP).audio.attemptId).toBe("att-1");
  });

  it("treats a legacy unstamped take as unknown provenance and still requires confirmation", () => {
    const manifest = baseManifest();
    const step = findStep(manifest, STEP);
    step.audio = {
      presenterId: "tyler-welch",
      attemptId: "att-legacy",
      audioPath: "legacy.wav",
      audioSha256: "e".repeat(64),
      durationSec: 2.0,
      synthesizedText: "Revenue is up.",
    };
    expect(audioProvenance(step.audio)).toBe(AUDIO_PROVENANCE.UNKNOWN);
    expect(() => requestSynthesis(manifest, STEP, "tyler-welch")).toThrow(/source is not recorded/i);
  });

  it("confirmed regenerate replaces the staged take, preserves it as previousAudio, and one-click restore swaps back (and forth)", () => {
    let manifest = synthesizeTake(stagedManifest(), "att-new", { confirmOverwrite: true });
    let step = findStep(manifest, STEP);
    expect(step.audio.attemptId).toBe("att-new");
    expect(step.audio.provenance).toBe(AUDIO_PROVENANCE.SYNTHESIZED);
    expect(step.previousAudio.attemptId).toBe("att-staged-1");
    expect(step.previousAudio.provenance).toBe(AUDIO_PROVENANCE.EXTERNALLY_STAGED);
    expect(step.audioHistory.map((a) => a.attemptId)).toContain("att-staged-1");
    expect(canRestorePreviousAudio(step)).toBe(true);

    manifest = restorePreviousAudio(manifest, STEP);
    step = findStep(manifest, STEP);
    expect(step.audio.attemptId).toBe("att-staged-1");
    expect(step.previousAudio.attemptId).toBe("att-new");

    manifest = restorePreviousAudio(manifest, STEP);
    step = findStep(manifest, STEP);
    expect(step.audio.attemptId).toBe("att-new");
    expect(step.previousAudio.attemptId).toBe("att-staged-1");
  });

  it("restore with no previous take is a no-op returning the same manifest", () => {
    const manifest = stagedManifest();
    expect(canRestorePreviousAudio(findStep(manifest, STEP))).toBe(false);
    expect(restorePreviousAudio(manifest, STEP)).toBe(manifest);
  });

  it("an unconfirmed regenerate attempt during flight leaves the in-flight token unchanged", () => {
    const manifest = stagedManifest();
    const req = requestSynthesis(manifest, STEP, "tyler-welch", { confirmOverwrite: true });
    expect(() => requestSynthesis(req.manifest, STEP, "tyler-welch")).toThrow(/confirm/i);
    expect(findStep(req.manifest, STEP).synthesisRequestToken).toBe(req.requestToken);
  });

  it("restore during flight is refused and leaves the in-flight token and audio unchanged", () => {
    let manifest = synthesizeTake(stagedManifest(), "att-new", { confirmOverwrite: true });
    const req = requestSynthesis(manifest, STEP, "tyler-welch", { confirmOverwrite: true });
    manifest = req.manifest;
    expect(() => restorePreviousAudio(manifest, STEP)).toThrow(/in flight|synthesizing/i);
    const step = findStep(manifest, STEP);
    expect(step.synthesisRequestToken).toBe(req.requestToken);
    expect(step.audio.attemptId).toBe("att-new");
    expect(step.previousAudio.attemptId).toBe("att-staged-1");
  });

  it("externally staged apply validates the take record and refuses during flight", () => {
    const manifest = baseManifest();
    for (const bad of [
      { audioPath: "x.wav", audioSha256: "c".repeat(64), durationSec: 1 },
      { attemptId: "a", audioSha256: "c".repeat(64), durationSec: 1 },
      { attemptId: "a", audioPath: "x.wav", durationSec: 1 },
      { attemptId: "a", audioPath: "x.wav", audioSha256: "c".repeat(64), durationSec: 0 },
      { attemptId: "a", audioPath: "x.wav", audioSha256: "c".repeat(64), durationSec: NaN },
    ]) {
      expect(() => applyExternallyStagedAudio(manifest, STEP, bad)).toThrow(/staged/i);
    }
    expect(findStep(manifest, STEP).audio).toBeNull();

    const req = requestSynthesis(stagedManifest(), STEP, "tyler-welch", { confirmOverwrite: true });
    expect(() =>
      applyExternallyStagedAudio(req.manifest, STEP, {
        attemptId: "att-staged-2",
        audioPath: "staged-2.wav",
        audioSha256: "f".repeat(64),
        durationSec: 1.5,
      }),
    ).toThrow(/in flight|synthesizing/i);
    expect(findStep(req.manifest, STEP).synthesisRequestToken).toBe(req.requestToken);
  });

  it("staging over an existing take preserves the displaced take as previousAudio", () => {
    const manifest = applyExternallyStagedAudio(synthesizeTake(baseManifest(), "att-1"), STEP, {
      attemptId: "att-staged-9",
      audioPath: "staged-9.wav",
      audioSha256: "c".repeat(64),
      durationSec: 2.2,
    });
    const step = findStep(manifest, STEP);
    expect(step.audio.attemptId).toBe("att-staged-9");
    expect(step.previousAudio.attemptId).toBe("att-1");
    expect(step.previousAudio.provenance).toBe(AUDIO_PROVENANCE.SYNTHESIZED);
  });
});
