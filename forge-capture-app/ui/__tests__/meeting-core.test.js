// Tests for forge-capture-app/ui/meeting-core.js — Meeting mode logic.
// Pure logic + the MeetingSession state machine with faked browser APIs.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  MeetingSession,
  formatTimestamp,
  transcriptText,
  searchSegments,
  validateLanguageHint,
  pickAudioMime,
  describeRecordingError,
  computeLevels,
  aggregateLevels,
  classifyLevel,
  liveLevelText,
  computeTargetGain,
  smoothGain,
  preflightLevelCheck,
  isDefaultDeviceSelection,
  resolveDefaultInputDevice,
  bindTestAudioResult,
  evaluateBoundPreflight,
  AGC_MIN_GAIN,
  AGC_MAX_GAIN,
  AGC_TARGET_RMS_AMPLITUDE,
  AGC_RISE_SMOOTHING,
  AGC_FALL_SMOOTHING,
  SILENCE_RMS_AMPLITUDE,
  QUIET_RMS_AMPLITUDE,
  MEETING_STREAM_CAP_BYTES,
  MEETING_STATES,
} from "../meeting-core.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// --- pure helpers -----------------------------------------------------------

describe("formatTimestamp (mirrors core/src/meeting.rs)", () => {
  it("formats m:ss", () => {
    expect(formatTimestamp(0)).toBe("0:00");
    expect(formatTimestamp(4.2)).toBe("0:04");
    expect(formatTimestamp(65)).toBe("1:05");
  });
  it("formats h:mm:ss past an hour", () => {
    expect(formatTimestamp(3723)).toBe("1:02:03");
  });
  it("clamps negatives to zero", () => {
    expect(formatTimestamp(-3)).toBe("0:00");
  });
});

describe("transcriptText", () => {
  it("renders one [m:ss] line per segment", () => {
    const text = transcriptText([
      { start: 0, end: 4.2, text: "Hello everyone" },
      { start: 4.2, end: 12.5, text: "  Let's review.  " },
    ]);
    expect(text).toBe("[0:00] Hello everyone\n[0:04] Let's review.");
  });
  it("is empty for a silent meeting", () => {
    expect(transcriptText([])).toBe("");
  });
});

describe("searchSegments", () => {
  const segs = [
    { start: 0, end: 1, text: "Hello everyone" },
    { start: 1, end: 2, text: "Let's review the budget" },
  ];
  it("matches case-insensitively", () => {
    expect(searchSegments(segs, "hello")).toEqual([0]);
    expect(searchSegments(segs, "REVIEW")).toEqual([1]);
  });
  it("matches everything on an empty query", () => {
    expect(searchSegments(segs, "")).toEqual([0, 1]);
    expect(searchSegments(segs, "   ")).toEqual([0, 1]);
  });
  it("returns no indices when nothing matches", () => {
    expect(searchSegments(segs, "nothing here")).toEqual([]);
  });
});

describe("validateLanguageHint (mirrors core/src/meeting.rs)", () => {
  it("accepts auto and 2-3 letter codes", () => {
    expect(validateLanguageHint("auto").ok).toBe(true);
    expect(validateLanguageHint("en").ok).toBe(true);
    expect(validateLanguageHint("eng").ok).toBe(true);
  });
  it("rejects the rest", () => {
    for (const bad of ["", "e", "engl", "EN", "en-US", null, 42]) {
      expect(validateLanguageHint(bad).ok).toBe(false);
    }
  });
});

describe("pickAudioMime", () => {
  it("prefers opus webm, then webm, then mp4", () => {
    expect(pickAudioMime(() => true)).toBe("audio/webm;codecs=opus");
    expect(pickAudioMime((m) => m === "audio/mp4")).toBe("audio/mp4");
  });
  it("returns null when nothing is supported", () => {
    expect(pickAudioMime(() => false)).toBe(null);
    expect(
      pickAudioMime(() => {
        throw new Error("nope");
      })
    ).toBe(null);
  });
});

describe("describeRecordingError", () => {
  it("maps denial to an actionable message", () => {
    const text = describeRecordingError({ name: "NotAllowedError" });
    expect(text).toMatch(/denied/i);
    expect(text).toMatch(/microphone/i);
  });
  it("maps missing hardware", () => {
    expect(describeRecordingError({ name: "NotFoundError" })).toMatch(/no microphone/i);
  });
  it("falls back to the raw message", () => {
    expect(describeRecordingError(new Error("boom"))).toBe("boom");
  });
});

// --- session fakes ----------------------------------------------------------

function makeBlob(size, fill = 7) {
  return {
    size,
    arrayBuffer: async () => new Uint8Array(new Array(size).fill(fill)).buffer,
  };
}

class FakeRecorder {
  constructor(stream, opts) {
    this.stream = stream;
    this.opts = opts;
    this.state = "inactive";
    this.ondataavailable = null;
    this.onstop = null;
    this.onerror = null;
    FakeRecorder.instances.push(this);
  }
  static isTypeSupported(mime) {
    return mime.startsWith("audio/webm");
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    if (this.ondataavailable) this.ondataavailable({ data: makeBlob(16) });
    if (this.onstop) this.onstop({});
  }
  emitChunk(size) {
    if (this.ondataavailable) this.ondataavailable({ data: makeBlob(size) });
  }
}
FakeRecorder.instances = [];

function makeMediaDevices(overrides = {}) {
  return {
    enumerateDevices: async () => [
      { kind: "audioinput", deviceId: "mic1", label: "Fake Mic" },
      { kind: "videoinput", deviceId: "cam1", label: "Fake Cam" },
    ],
    getUserMedia: async () => ({ getTracks: () => [{ stop: vi.fn() }] }),
    ...overrides,
  };
}

// --- fake Web Audio graph ---------------------------------------------------
// Mirrors the real API shape MeetingSession.startRecording() builds
// (source -> analyser, source -> gain -> compressor -> destination) so the
// AGC wiring is exercised for real, not bypassed. Default samples are
// silence - existing tests that don't care about levels see no behavior
// change; tests that DO care pass their own samplesFn.

class FakeAnalyser {
  constructor(samplesFn) {
    this.fftSize = 1024;
    this._samplesFn = samplesFn;
  }
  getFloatTimeDomainData(buf) {
    const samples = this._samplesFn();
    for (let i = 0; i < buf.length; i += 1) buf[i] = samples[i % samples.length];
  }
}

class FakeGainNode {
  constructor() {
    this.gain = { value: 1 };
  }
  connect() {}
}

class FakeAudioContext {
  constructor(samplesFn) {
    this._samplesFn = samplesFn || (() => new Float32Array(1024));
    this.closed = false;
  }
  createMediaStreamSource() {
    return { connect: () => {} };
  }
  createAnalyser() {
    return new FakeAnalyser(this._samplesFn);
  }
  createGain() {
    return new FakeGainNode();
  }
  createDynamicsCompressor() {
    return { connect: () => {} };
  }
  createMediaStreamDestination() {
    return { stream: { kind: "fake-dest-stream" } };
  }
  close() {
    this.closed = true;
    return Promise.resolve();
  }
}

function makeSession({ invokeImpl, mediaDevices, MediaRecorderImpl, AudioContextImpl, samplesFn } = {}) {
  const events = [];
  const fn = samplesFn || (() => new Float32Array(1024));
  const session = new MeetingSession({
    invoke: invokeImpl || vi.fn(),
    mediaDevices: mediaDevices || makeMediaDevices(),
    MediaRecorderImpl: MediaRecorderImpl || FakeRecorder,
    AudioContextImpl: AudioContextImpl || function (...args) { return new FakeAudioContext(fn, ...args); },
    onEvent: (e) => events.push(e),
  });
  FakeRecorder.instances = [];
  return { session, events };
}

function flushMicrotasks() {
  // With fake timers, a raw setTimeout(0) never fires: advance the mocked
  // clock instead so chained promises and 0-ms timers flush.
  return vi.advanceTimersByTimeAsync(0);
}

// --- session lifecycle ------------------------------------------------------

describe("MeetingSession recording", () => {
  it("streams chunks to the backend while recording, then finishes", async () => {
    const calls = [];
    const invoke = vi.fn(async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === "meeting_upload_begin") return "mu-1";
      if (cmd === "meeting_upload_finish")
        return { audioPath: "/lib/meeting-x.webm", fileName: "meeting-x.webm", jobId: "tr-1" };
      return null;
    });
    const { session } = makeSession({ invokeImpl: invoke });

    await session.startRecording({ deviceId: "", languageHint: "en" });
    expect(session.state).toBe("recording");

    // begin declared the streaming capacity cap with the picked mime
    const begin = calls.find(([c]) => c === "meeting_upload_begin");
    expect(begin[1].dto.totalBytes).toBe(MEETING_STREAM_CAP_BYTES);
    expect(begin[1].dto.mime).toBe("audio/webm;codecs=opus");

    // timeslice chunks stream in order with strict offsets
    const rec = FakeRecorder.instances[0];
    rec.emitChunk(100);
    rec.emitChunk(50);
    await session.stopRecording();
    await flushMicrotasks();

    const appends = calls.filter(([c]) => c === "meeting_upload_append");
    expect(appends.map(([, a]) => a.dto.offset)).toEqual([0, 100, 150]);
    const finish = calls.find(([c]) => c === "meeting_upload_finish");
    expect(finish[1].dto.actualBytes).toBe(166); // 100 + 50 + 16 (final stop chunk)
    expect(finish[1].dto.languageHint).toBe("en");
    expect(session.state).toBe("queued");
    expect(session.jobId).toBe("tr-1");
  });

  it("lists only audio inputs and names the chosen microphone", async () => {
    const { session } = makeSession({});
    const devices = await session.listInputDevices();
    // groupId rides along ("" when the platform reports none): the
    // preflight proof uses it to tie the "default" entry to its
    // concrete device.
    expect(devices).toEqual([{ deviceId: "mic1", label: "Fake Mic", groupId: "" }]);
    const invoke = vi.fn(async (cmd) => (cmd === "meeting_upload_begin" ? "mu-9" : null));
    session.invoke = invoke;
    await session.startRecording({ deviceId: "mic1" });
    expect(session.deviceLabel).toBe("Fake Mic");
  });

  it("fails honestly when microphone permission is denied", async () => {
    const denied = makeMediaDevices({
      getUserMedia: async () => {
        const e = new Error("Permission denied");
        e.name = "NotAllowedError";
        throw e;
      },
    });
    const { session, events } = makeSession({ mediaDevices: denied });
    await expect(session.startRecording()).rejects.toThrow();
    expect(session.state).toBe("failed");
    expect(session.reason).toMatch(/denied/i);
    expect(events[events.length - 1].state).toBe("failed");
  });

  it("rejects a bad language hint before touching the microphone", async () => {
    const getUserMedia = vi.fn();
    const { session } = makeSession({ mediaDevices: makeMediaDevices({ getUserMedia }) });
    await expect(session.startRecording({ languageHint: "EN" })).rejects.toThrow(/language hint/i);
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("a failed append poisons the upload and fails the session", async () => {
    const invoke = vi.fn(async (cmd) => {
      if (cmd === "meeting_upload_begin") return "mu-2";
      if (cmd === "meeting_upload_append") throw new Error("disk full");
      return null;
    });
    const { session } = makeSession({ invokeImpl: invoke });
    await session.startRecording();
    FakeRecorder.instances[0].emitChunk(64);
    await flushMicrotasks();
    await flushMicrotasks();
    expect(session.state).toBe("failed");
    // the poisoned upload was cancelled, never finished
    expect(invoke).toHaveBeenCalledWith("meeting_upload_cancel", { id: "mu-2" });
    expect(invoke).not.toHaveBeenCalledWith(
      "meeting_upload_finish",
      expect.anything()
    );
  });
});

// --- level quality + AGC pure functions -------------------------------------

describe("classifyLevel (RMS-only, per the 2026-11-06 defect)", () => {
  it("is silent under the silence RMS threshold even with a loud transient peak", () => {
    // Mirrors the actual defect recording: peak 0.22 (a transient), RMS
    // 0.0012 (real sustained level) - RMS alone must call this silent/
    // unusable, the way peak-or-rms logic (audioVerdict) would not.
    expect(classifyLevel({ peak: 0.22, rms: 0.0012 })).toBe("silent");
  });
  it("is quiet between the silence and quiet RMS thresholds", () => {
    expect(classifyLevel({ peak: 0.1, rms: (SILENCE_RMS_AMPLITUDE + QUIET_RMS_AMPLITUDE) / 2 })).toBe("quiet");
  });
  it("is good at or above the quiet RMS threshold", () => {
    expect(classifyLevel({ peak: 0.3, rms: 0.15 })).toBe("good");
  });
});

describe("liveLevelText", () => {
  it("has plain words for every tier", () => {
    expect(liveLevelText({ peak: 0, rms: 0 })).toMatch(/no audio detected/i);
    expect(liveLevelText({ peak: 0.01, rms: 0.01 })).toMatch(/too quiet/i);
    expect(liveLevelText({ peak: 0.3, rms: 0.15 })).toMatch(/looks good/i);
  });
});

describe("computeTargetGain / smoothGain", () => {
  it("never attenuates - clamps at AGC_MIN_GAIN for an already-loud signal", () => {
    expect(computeTargetGain(0.5, 0.9)).toBe(AGC_MIN_GAIN);
  });
  it("boosts a quiet signal toward the target RMS, clamped at the ceiling", () => {
    // The real defect's RMS (0.0012) with a plausible small peak for that
    // tick: target gain is clamped at the ceiling, not the (absurd) ~125x
    // that would land exactly on the RMS target.
    expect(computeTargetGain(0.0012, 0.002)).toBe(AGC_MAX_GAIN);
    // A moderately quiet signal within the ceiling's reach, with enough
    // peak headroom that the RMS target is the binding constraint, lands
    // near that target.
    const rms = 0.03;
    const gain = computeTargetGain(rms, 0.08);
    expect(gain * rms).toBeCloseTo(AGC_TARGET_RMS_AMPLITUDE, 5);
  });
  it("never targets a gain that would push THIS tick's peak past the peak ceiling", () => {
    // Real 130s recording measured on this machine: peak 1.02, rms 0.04.
    // RMS-only targeting would want ~3.75x (0.15 / 0.04) and clip this
    // already-hot signal hard. The peak gate must win.
    // Gain never exceeds AGC_MIN_GAIN here (no additional boost on top of
    // an already-hot source - AGC_MIN_GAIN never attenuates, by design, so
    // a source already over 0 dBFS before the gain stage is a pre-existing
    // condition this fix doesn't touch, only one it must not make worse).
    expect(computeTargetGain(0.04, 1.02)).toBe(AGC_MIN_GAIN);
  });
  it("clamps true digital silence to the ceiling, ready for the instant real signal appears", () => {
    expect(computeTargetGain(0, 0)).toBe(AGC_MAX_GAIN);
  });
  it("smoothGain rises slowly toward a higher target, not all the way", () => {
    const next = smoothGain(1, AGC_MAX_GAIN);
    expect(next).toBeGreaterThan(1);
    expect(next).toBeLessThan(AGC_MAX_GAIN);
    expect(next).toBeCloseTo(1 + (AGC_MAX_GAIN - 1) * AGC_RISE_SMOOTHING, 6);
  });
  it("smoothGain falls fast toward a lower target - most of the way in one tick", () => {
    const next = smoothGain(AGC_MAX_GAIN, AGC_MIN_GAIN);
    expect(next).toBeLessThan(AGC_MAX_GAIN);
    expect(next).toBeGreaterThan(AGC_MIN_GAIN);
    expect(next).toBeCloseTo(AGC_MAX_GAIN + (AGC_MIN_GAIN - AGC_MAX_GAIN) * AGC_FALL_SMOOTHING, 6);
    // The whole point: falling covers far more ground per tick than rising.
    const rise = smoothGain(1, AGC_MAX_GAIN) - 1;
    const fall = AGC_MAX_GAIN - next;
    expect(fall).toBeGreaterThan(rise);
  });
});

describe("preflightLevelCheck", () => {
  it("does not block or warn with no prior test", () => {
    expect(preflightLevelCheck(null)).toEqual({ block: false, text: null });
  });
  it("blocks on a silent prior test (mirrors the real defect's RMS)", () => {
    const res = preflightLevelCheck({ peak: 0.22, rms: 0.0012 });
    expect(res.block).toBe(true);
    expect(res.text).toMatch(/no audio at all/i);
  });
  it("warns but does not block on a quiet prior test", () => {
    const res = preflightLevelCheck({ peak: 0.1, rms: 0.01 });
    expect(res.block).toBe(false);
    expect(res.text).toMatch(/quiet/i);
  });
  it("neither blocks nor warns on a good prior test", () => {
    expect(preflightLevelCheck({ peak: 0.3, rms: 0.15 })).toEqual({ block: false, text: null });
  });
});

// --- preflight device binding (PR #884 fix round 1) ---------------------------
// Pure proof matrix for evaluateBoundPreflight. The wiring that feeds
// it (picker changes, test lifecycle, Record) is covered by the
// jsdom fixtures in meeting-preflight-binding.test.js; these pin the
// identity rules themselves.

describe("isDefaultDeviceSelection / resolveDefaultInputDevice", () => {
  it("treats the picker default and the enumerated default entry as default-class", () => {
    expect(isDefaultDeviceSelection("")).toBe(true);
    expect(isDefaultDeviceSelection("default")).toBe(true);
    expect(isDefaultDeviceSelection("mic-a")).toBe(false);
  });

  it("resolves the default to its concrete device through the shared groupId", () => {
    const devices = [
      { deviceId: "default", groupId: "grp-b", label: "Default - Mic B" },
      { deviceId: "mic-a", groupId: "grp-a", label: "Mic A" },
      { deviceId: "mic-b", groupId: "grp-b", label: "Mic B" },
    ];
    expect(resolveDefaultInputDevice(devices)).toEqual({
      deviceId: "mic-b",
      groupId: "grp-b",
      label: "Default - Mic B",
    });
  });

  it("returns null when the enumeration carries no default entry", () => {
    expect(resolveDefaultInputDevice([{ deviceId: "mic-a", groupId: "grp-a" }])).toBeNull();
    expect(resolveDefaultInputDevice([])).toBeNull();
    expect(resolveDefaultInputDevice(null)).toBeNull();
  });

  it("keeps the groupId when no concrete entry shares it", () => {
    const resolved = resolveDefaultInputDevice([
      { deviceId: "default", groupId: "grp-b", label: "Default" },
    ]);
    expect(resolved).toEqual({ deviceId: null, groupId: "grp-b", label: "Default" });
  });
});

describe("evaluateBoundPreflight (device-identity proof before level)", () => {
  const DEVICES_A_DEFAULT = [
    { deviceId: "default", groupId: "grp-a", label: "Default - Mic A" },
    { deviceId: "mic-a", groupId: "grp-a", label: "Mic A" },
    { deviceId: "mic-b", groupId: "grp-b", label: "Mic B" },
  ];
  const DEVICES_B_DEFAULT = [
    { deviceId: "default", groupId: "grp-b", label: "Default - Mic B" },
    { deviceId: "mic-a", groupId: "grp-a", label: "Mic A" },
    { deviceId: "mic-b", groupId: "grp-b", label: "Mic B" },
  ];
  const GOOD = { peak: 0.3, rms: 0.15, captured: true };
  const QUIET = { peak: 0.1, rms: 0.01, captured: true };
  const SILENT = { peak: 0.22, rms: 0.0012, captured: true };

  function boundOn(result, { requested, actual, group } = {}) {
    return bindTestAudioResult(
      { ...result, requestedDeviceId: requested, actualDeviceId: actual ?? null, actualGroupId: group ?? null },
      requested
    );
  }

  it("allows recording with no test ever run (pristine path)", () => {
    expect(evaluateBoundPreflight(null, { selection: "mic-b", devices: DEVICES_A_DEFAULT })).toEqual({
      block: false,
      reason: "no-test",
      text: null,
    });
  });

  it("fails closed on a bound result without measured levels", () => {
    const bound = bindTestAudioResult(
      { requestedDeviceId: "mic-a", actualDeviceId: "mic-a" },
      "mic-a"
    );
    const res = evaluateBoundPreflight(bound, { selection: "mic-a", devices: DEVICES_A_DEFAULT });
    expect(res.block).toBe(true);
    expect(res.reason).toBe("result-unproven");
  });

  it("fails closed once a result was invalidated and no fresh test saved", () => {
    const res = evaluateBoundPreflight(null, { selection: "mic-a", devices: DEVICES_A_DEFAULT, invalidated: true });
    expect(res.block).toBe(true);
    expect(res.reason).toBe("invalidated");
    expect(res.text).toMatch(/run Test audio/i);
  });

  it("applies the level verdict when the explicit device matches", () => {
    const bound = boundOn(GOOD, { requested: "mic-a", actual: "mic-a", group: "grp-a" });
    expect(evaluateBoundPreflight(bound, { selection: "mic-a", devices: DEVICES_A_DEFAULT })).toEqual({
      block: false,
      reason: "good",
      text: null,
    });
    const quiet = evaluateBoundPreflight(boundOn(QUIET, { requested: "mic-a", actual: "mic-a" }), {
      selection: "mic-a",
      devices: DEVICES_A_DEFAULT,
    });
    expect(quiet.block).toBe(false);
    expect(quiet.reason).toBe("quiet");
    const silent = evaluateBoundPreflight(boundOn(SILENT, { requested: "mic-a", actual: "mic-a" }), {
      selection: "mic-a",
      devices: DEVICES_A_DEFAULT,
    });
    expect(silent.block).toBe(true);
    expect(silent.reason).toBe("silent");
    expect(silent.text).toMatch(/no audio at all/i);
  });

  it("blocks a good-A result from authorizing explicit B", () => {
    const bound = boundOn(GOOD, { requested: "mic-a", actual: "mic-a", group: "grp-a" });
    const res = evaluateBoundPreflight(bound, { selection: "mic-b", devices: DEVICES_A_DEFAULT });
    expect(res.block).toBe(true);
    expect(res.reason).toBe("device-mismatch");
    expect(res.text).toMatch(/run Test audio/i);
  });

  it("proves an explicit test from its exact selection when track settings were unavailable", () => {
    const bound = boundOn(GOOD, { requested: "mic-a", actual: null });
    expect(evaluateBoundPreflight(bound, { selection: "mic-a", devices: DEVICES_A_DEFAULT }).block).toBe(false);
    expect(evaluateBoundPreflight(bound, { selection: "mic-b", devices: DEVICES_A_DEFAULT }).block).toBe(true);
  });

  it("blocks when the tested explicit device has vanished from the enumeration", () => {
    const bound = boundOn(GOOD, { requested: "mic-a", actual: "mic-a" });
    const res = evaluateBoundPreflight(bound, {
      selection: "mic-a",
      devices: [{ deviceId: "mic-b", groupId: "grp-b", label: "Mic B" }],
    });
    expect(res.block).toBe(true);
    expect(res.reason).toBe("device-missing");
  });

  it("proves a system-default test while the default still resolves to the tested device", () => {
    const bound = boundOn(GOOD, { requested: "", actual: "mic-a", group: "grp-a" });
    expect(evaluateBoundPreflight(bound, { selection: "", devices: DEVICES_A_DEFAULT }).block).toBe(false);
    expect(evaluateBoundPreflight(bound, { selection: "default", devices: DEVICES_A_DEFAULT }).block).toBe(false);
  });

  it("blocks a system-default test after the default moves to another device", () => {
    const bound = boundOn(GOOD, { requested: "", actual: "mic-a", group: "grp-a" });
    const res = evaluateBoundPreflight(bound, { selection: "", devices: DEVICES_B_DEFAULT });
    expect(res.block).toBe(true);
    expect(res.reason).toBe("device-mismatch");
  });

  it("fails closed for a default selection when enumeration cannot resolve it", () => {
    const bound = boundOn(GOOD, { requested: "", actual: "mic-a", group: "grp-a" });
    expect(evaluateBoundPreflight(bound, { selection: "", devices: null }).block).toBe(true);
    expect(evaluateBoundPreflight(bound, { selection: "", devices: [] }).block).toBe(true);
  });

  it("fails closed for a default test that captured no track identity", () => {
    const bound = boundOn(GOOD, { requested: "", actual: null, group: null });
    const res = evaluateBoundPreflight(bound, { selection: "", devices: DEVICES_A_DEFAULT });
    expect(res.block).toBe(true);
    expect(res.reason).toBe("device-unproven");
  });

  it("proves identity across default/explicit spellings of the same physical device", () => {
    // Tested via system default (actual mic-a); mic-a then picked explicitly.
    const viaDefault = boundOn(GOOD, { requested: "", actual: "mic-a", group: "grp-a" });
    expect(evaluateBoundPreflight(viaDefault, { selection: "mic-a", devices: DEVICES_A_DEFAULT }).block).toBe(false);
    // Tested explicitly on mic-a; system default still resolves to mic-a.
    const viaExplicit = boundOn(GOOD, { requested: "mic-a", actual: "mic-a", group: "grp-a" });
    expect(evaluateBoundPreflight(viaExplicit, { selection: "", devices: DEVICES_A_DEFAULT }).block).toBe(false);
    expect(evaluateBoundPreflight(viaExplicit, { selection: "", devices: DEVICES_B_DEFAULT }).block).toBe(true);
  });

  it("falls back to groupId identity when no concrete id is available", () => {
    const bound = boundOn(GOOD, { requested: "", actual: null, group: "grp-a" });
    const groupOnlyDevices = [{ deviceId: "default", groupId: "grp-a", label: "Default" }];
    expect(evaluateBoundPreflight(bound, { selection: "", devices: groupOnlyDevices }).block).toBe(false);
    const movedDevices = [{ deviceId: "default", groupId: "grp-b", label: "Default" }];
    expect(evaluateBoundPreflight(bound, { selection: "", devices: movedDevices }).block).toBe(true);
  });
});

// --- MeetingSession AGC integration -----------------------------------------

describe("MeetingSession — automatic gain during recording", () => {
  function quietSamples(n = 1024) {
    // Flat RMS ~0.0012, matching the real 2026-11-06 defect recording's
    // measured sustained level (see classifyLevel's test above for the
    // transient-spike case - a one-off click in ~5700 ticks of a real
    // 121s clip barely moves the power-averaged aggregate, unlike cramming
    // it into every single tick here would).
    return new Float32Array(n).fill(0.0012);
  }
  function loudSamples(n = 1024) {
    // A real speech-level tone, RMS well inside the "good" tier.
    const out = new Float32Array(n);
    for (let i = 0; i < n; i += 1) out[i] = 0.3 * Math.sin((2 * Math.PI * 20 * i) / n);
    return out;
  }

  it("records from the processed (post-gain) stream, not the raw mic stream", async () => {
    const invoke = vi.fn(async (cmd) => (cmd === "meeting_upload_begin" ? "mu-agc-1" : null));
    const { session } = makeSession({ invokeImpl: invoke, samplesFn: quietSamples });
    await session.startRecording({});
    const rec = FakeRecorder.instances[0];
    expect(rec.stream).toEqual({ kind: "fake-dest-stream" });
  });

  it("boosts gain over time for a quiet (defect-like) input and reports it as quiet/silent", async () => {
    const invoke = vi.fn(async (cmd) => (cmd === "meeting_upload_begin" ? "mu-agc-2" : null));
    const { session, events } = makeSession({ invokeImpl: invoke, samplesFn: quietSamples });
    await session.startRecording({});
    expect(session.currentGain).toBe(AGC_MIN_GAIN);

    await vi.advanceTimersByTimeAsync(2000); // 10 meter ticks at 200ms

    expect(session.currentGain).toBeGreaterThan(AGC_MIN_GAIN);
    expect(session.levelQuality).toBe("silent"); // RMS 0.0012 is below SILENCE_RMS_AMPLITUDE
    const levelEvents = events.filter((e) => e.levelText);
    expect(levelEvents.length).toBeGreaterThan(0);
    expect(levelEvents[levelEvents.length - 1].levelText).toMatch(/no audio detected/i);
  });

  it("leaves gain near 1x for an already-good input - no boost, no distortion risk", async () => {
    const invoke = vi.fn(async (cmd) => (cmd === "meeting_upload_begin" ? "mu-agc-3" : null));
    const { session, events } = makeSession({ invokeImpl: invoke, samplesFn: loudSamples });
    await session.startRecording({});

    await vi.advanceTimersByTimeAsync(2000);

    expect(session.currentGain).toBeCloseTo(AGC_MIN_GAIN, 1);
    expect(session.levelQuality).toBe("good");
    const levelEvents = events.filter((e) => e.levelText);
    expect(levelEvents[levelEvents.length - 1].levelText).toMatch(/looks good/i);
  });

  it("computes a final lastLevelSummary from the raw ticks when recording stops", async () => {
    const invoke = vi.fn(async (cmd) => {
      if (cmd === "meeting_upload_begin") return "mu-agc-4";
      if (cmd === "meeting_upload_finish") return { audioPath: "/lib/m.webm", fileName: "m.webm", jobId: "tr-agc-4" };
      return null;
    });
    const { session } = makeSession({ invokeImpl: invoke, samplesFn: quietSamples });
    await session.startRecording({});
    await vi.advanceTimersByTimeAsync(1000);
    FakeRecorder.instances[0].emitChunk(32);
    await session.stopRecording();
    await flushMicrotasks();

    expect(session.lastLevelSummary).not.toBeNull();
    expect(session.lastLevelSummary.quality).toBe("silent");
    expect(session.lastLevelSummary.rms).toBeCloseTo(0.0012, 2);
  });

  it("stops retuning gain once the meter stops (cancel mid-recording)", async () => {
    const invoke = vi.fn(async (cmd) => (cmd === "meeting_upload_begin" ? "mu-agc-5" : null));
    const { session, events } = makeSession({ invokeImpl: invoke, samplesFn: quietSamples });
    await session.startRecording({});
    await vi.advanceTimersByTimeAsync(600);
    session.cancel();
    const countAtCancel = events.length;

    await vi.advanceTimersByTimeAsync(2000);
    expect(events.length).toBe(countAtCancel); // no further meter ticks after cancel
  });
});

describe("MeetingSession polling + import", () => {
  function pollingInvoke(statuses, transcript) {
    let polls = 0;
    return vi.fn(async (cmd, args) => {
      if (cmd === "meeting_poll") return { jobId: args.jobId, status: statuses[Math.min(polls++, statuses.length - 1)] };
      if (cmd === "meeting_import") return transcript;
      throw new Error(`unexpected ${cmd}`);
    });
  }

  it("polls to done and auto-imports the transcript", async () => {
    const transcript = {
      transcriptPath: "/lib/t.transcript.json",
      segments: [{ start: 0, end: 1.5, text: "Hi" }],
      durationSec: 1.5,
    };
    const invoke = pollingInvoke(["queued", "processing", "done"], transcript);
    const { session, events } = makeSession({ invokeImpl: invoke });
    session.adoptJob("tr-7", "meeting-x.webm");
    expect(session.state).toBe("queued");

    await session.pollOnce(Date.now());
    expect(session.state).toBe("queued");
    await session.pollOnce(Date.now());
    expect(session.state).toBe("processing");
    await session.pollOnce(Date.now());
    expect(session.state).toBe("imported");
    expect(session.transcript.segments).toEqual(transcript.segments);
    expect(events[events.length - 1].state).toBe("imported");
  });

  it("says the honest runner-missing truth after the hint timeout", async () => {
    const invoke = pollingInvoke(["queued"], null);
    const { session, events } = makeSession({ invokeImpl: invoke });
    session.adoptJob("tr-8", "meeting-y.webm");
    const late = session.submittedAt + 11_000;
    await session.pollOnce(late);
    expect(session.runnerHint).toBe(true);
    expect(events[events.length - 1].text).toMatch(/no transcription runner/i);
  });

  it("fails honestly when the runner reports failure", async () => {
    const invoke = vi.fn(async (cmd) => {
      if (cmd === "meeting_poll") return { jobId: "tr-9", status: "failed", reason: "whisper crashed" };
      throw new Error(`unexpected ${cmd}`);
    });
    const { session } = makeSession({ invokeImpl: invoke });
    session.adoptJob("tr-9", "meeting-z.webm");
    await session.pollOnce();
    expect(session.state).toBe("failed");
    expect(session.reason).toBe("whisper crashed");
  });

  it("cancelling while queued stops polling", async () => {
    const invoke = pollingInvoke(["queued"], null);
    const { session } = makeSession({ invokeImpl: invoke });
    session.adoptJob("tr-10", "meeting-w.webm");
    session.cancel();
    expect(session.state).toBe("cancelled");
    expect(session.pollTimer).toBe(null);
  });
});

describe("MEETING_STATES", () => {
  it("is a frozen list", () => {
    expect(MEETING_STATES).toContain("recording");
    expect(MEETING_STATES).toContain("imported");
    expect(Object.isFrozen(MEETING_STATES)).toBe(true);
  });
});
