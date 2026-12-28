// Tests for forge-capture-app/ui/meeting-core.js — Meeting mode logic.
// Pure logic + the MeetingSession state machine with faked browser APIs.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  MeetingSession,
  formatTimestamp,
  transcriptText,
  summaryText,
  normalizeSummaryResult,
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
  normalizeConcreteDeviceId,
  bindTestAudioResult,
  evaluateBoundPreflight,
  verifyAcquiredTrackIdentity,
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

  // --- acquired-track identity verification (PR #884 FR2) -------------------
  // meeting.js pins the request to the preflight's resolved concrete
  // device and passes its identity as `expectedIdentity`; these pin
  // what startRecording itself does with that - the actual P1 residual
  // closure, independent of whether the pin alone would have been
  // enough (acquisition is its own unsynchronized async step; a device
  // can still move/get remapped in that exact gap).

  function makeIdentityTrack(settings) {
    const stop = vi.fn();
    const track = { stop, getSettings: () => settings };
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
    return { stream, stop };
  }

  it("proceeds (uploads/records) when the acquired track matches expectedIdentity", async () => {
    const { stream } = makeIdentityTrack({ deviceId: "mic-a", groupId: "grp-a" });
    const getUserMedia = vi.fn(async () => stream);
    const invoke = vi.fn(async (cmd) => (cmd === "meeting_upload_begin" ? "mu-5" : null));
    const { session } = makeSession({ invokeImpl: invoke, mediaDevices: makeMediaDevices({ getUserMedia }) });
    await session.startRecording({
      deviceId: "mic-a",
      expectedIdentity: { deviceId: "mic-a", groupId: "grp-a" },
    });
    expect(session.state).toBe("recording");
    expect(invoke).toHaveBeenCalledWith("meeting_upload_begin", expect.anything());
  });

  it("proceeds unconditionally when expectedIdentity is absent (the never-tested path, unchanged)", async () => {
    const { stream } = makeIdentityTrack({ deviceId: "mic-z", groupId: "grp-z" });
    const getUserMedia = vi.fn(async () => stream);
    const invoke = vi.fn(async (cmd) => (cmd === "meeting_upload_begin" ? "mu-7" : null));
    const { session } = makeSession({ invokeImpl: invoke, mediaDevices: makeMediaDevices({ getUserMedia }) });
    await session.startRecording({ deviceId: "" }); // no expectedIdentity passed at all
    expect(session.state).toBe("recording");
    expect(invoke).toHaveBeenCalledWith("meeting_upload_begin", expect.anything());
  });

  it("fails closed, releases the acquired tracks, and never uploads when the acquired track doesn't match the bound proof — the race this round closes", async () => {
    // Models the default-switched-during-acquisition residual: the
    // preflight pinned/authorized "mic-a", but what getUserMedia
    // actually handed back (a remap, a shared-group quirk, or the
    // unpinnable groupId-only path) reports "mic-b".
    const { stream, stop } = makeIdentityTrack({ deviceId: "mic-b", groupId: "grp-b" });
    const getUserMedia = vi.fn(async () => stream);
    const invoke = vi.fn(async (cmd) => (cmd === "meeting_upload_begin" ? "mu-6" : null));
    const { session, events } = makeSession({ invokeImpl: invoke, mediaDevices: makeMediaDevices({ getUserMedia }) });
    await expect(
      session.startRecording({
        deviceId: "mic-a",
        expectedIdentity: { deviceId: "mic-a", groupId: "grp-a" },
      })
    ).rejects.toThrow();
    expect(session.state).toBe("failed");
    expect(session.reason).toMatch(/did not match/i);
    expect(stop).toHaveBeenCalled(); // the acquired track was released, not left open
    expect(invoke).not.toHaveBeenCalledWith("meeting_upload_begin", expect.anything());
    expect(FakeRecorder.instances.length).toBe(0); // the recorder never started
    expect(events[events.length - 1].state).toBe("failed");
  });

  it("fails closed when the acquired track reports no identity at all against a bound proof", async () => {
    const { stream, stop } = makeIdentityTrack({ deviceId: null, groupId: null });
    const getUserMedia = vi.fn(async () => stream);
    const invoke = vi.fn(async (cmd) => (cmd === "meeting_upload_begin" ? "mu-8" : null));
    const { session } = makeSession({ invokeImpl: invoke, mediaDevices: makeMediaDevices({ getUserMedia }) });
    await expect(
      session.startRecording({
        deviceId: "",
        expectedIdentity: { deviceId: null, groupId: "grp-a" },
      })
    ).rejects.toThrow();
    expect(session.state).toBe("failed");
    expect(stop).toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith("meeting_upload_begin", expect.anything());
  });

  // --- attempt-lifecycle fence: dispose() during acquisition (PR #884 FR4) --
  //
  // The FR3 residual P1: dispose() stops currently HELD tracks, but
  // `this.stream` is still null while getUserMedia is pending — dispose()
  // has nothing to stop yet. If that late acquisition is then allowed to
  // resolve normally, it assigns the stream, passes identity
  // verification, and can reach meeting_upload_begin/recorder.start on a
  // session nobody owns anymore. Negative control: both fixtures below
  // were run against FR3 head `fd615356` directly (reverting just the
  // `this.disposed` checkpoints in startRecording/dispose) before filing
  // FR4 — both FAIL there (the late acquisition reaches
  // meeting_upload_begin and/or the recorder starts); see
  // results/claude/capture-meeting-audio-hardening-fixround4-2026-12-14.md.

  it("dispose() during a pending getUserMedia releases the late-acquired stream, never uploads, never starts the recorder (PR #884 FR4)", async () => {
    const stop = vi.fn();
    const track = { stop, getSettings: () => ({ deviceId: "mic-a", groupId: "grp-a" }) };
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
    let resolveGum;
    const getUserMedia = vi.fn(() => new Promise((r) => { resolveGum = r; }));
    const invoke = vi.fn(async (cmd) => (cmd === "meeting_upload_begin" ? "mu-fr4-1" : null));
    const { session } = makeSession({ invokeImpl: invoke, mediaDevices: makeMediaDevices({ getUserMedia }) });

    const attempt = session.startRecording({
      deviceId: "mic-a",
      expectedIdentity: { deviceId: "mic-a", groupId: "grp-a" },
    });
    await flushMicrotasks(); // reach the getUserMedia await; this.stream is still null here

    session.dispose(); // torn down (e.g. tab switch) WHILE acquisition is still pending

    resolveGum(stream); // the late acquisition finally resolves
    await attempt;
    await flushMicrotasks();

    expect(stop).toHaveBeenCalled(); // the late stream was released, not left open
    expect(invoke).not.toHaveBeenCalledWith("meeting_upload_begin", expect.anything());
    expect(FakeRecorder.instances.length).toBe(0); // no recorder was ever created
    expect(session.state).toBe("starting"); // no disposed UI continuation: no state flip, no emit
  });

  it("dispose() after meeting_upload_begin resolves cancels the late upload and never starts the recorder (PR #884 FR4)", async () => {
    const track = { stop: vi.fn(), getSettings: () => ({ deviceId: "mic-a", groupId: "grp-a" }) };
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
    const getUserMedia = vi.fn(async () => stream);
    let resolveUploadBegin;
    const invoke = vi.fn((cmd) => {
      if (cmd === "meeting_upload_begin") {
        return new Promise((r) => {
          resolveUploadBegin = r;
        });
      }
      return Promise.resolve(null);
    });
    const { session } = makeSession({ invokeImpl: invoke, mediaDevices: makeMediaDevices({ getUserMedia }) });

    const attempt = session.startRecording({
      deviceId: "mic-a",
      expectedIdentity: { deviceId: "mic-a", groupId: "grp-a" },
    });
    await flushMicrotasks(); // getUserMedia + listInputDevices settle
    await flushMicrotasks();

    session.dispose(); // torn down while meeting_upload_begin is still in flight

    resolveUploadBegin("mu-fr4-3"); // the upload genuinely began server-side, just late
    await attempt;
    await flushMicrotasks();

    expect(invoke).toHaveBeenCalledWith("meeting_upload_cancel", { id: "mu-fr4-3" });
    expect(FakeRecorder.instances.length).toBe(0); // no recorder was ever created
    expect(session.state).toBe("starting"); // no disposed UI continuation: no state flip, no emit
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

  // PR #884 FR2: a groupId shared by MORE than one concrete entry names
  // a physical group, not one microphone — the pre-FR2 code picked the
  // first `find` match and silently called it "the default," which is
  // exactly the alias-as-concrete guess the P1 residual forbids.
  it("marks the default ambiguous when the groupId carries more than one concrete entry", () => {
    const resolved = resolveDefaultInputDevice([
      { deviceId: "default", groupId: "grp-shared", label: "Default" },
      { deviceId: "mic-x", groupId: "grp-shared", label: "Mic X" },
      { deviceId: "mic-y", groupId: "grp-shared", label: "Mic Y" },
    ]);
    expect(resolved).toEqual({ deviceId: null, groupId: "grp-shared", label: "Default", ambiguous: true });
  });

  // PR #884 FR4: the resolver excluded only the literal "default" id
  // from counting as a concrete sibling — "communications" is just as
  // much an alias ROLE, not a concrete endpoint, and a driver can
  // expose both roles sharing one physical group. Before this fix, a
  // "communications" entry sharing the default's groupId would be
  // wrongly returned as THE concrete default device. Negative control:
  // on FR3 head `fd615356`, this returns
  // `{ deviceId: "communications", groupId: "grp-shared", label: "Default" }`
  // (wrongly resolved) — verified by running this exact assertion
  // against that head before filing FR4.
  it("never treats a 'communications' alias entry as the concrete default sibling", () => {
    const resolved = resolveDefaultInputDevice([
      { deviceId: "default", groupId: "grp-shared", label: "Default" },
      { deviceId: "communications", groupId: "grp-shared", label: "Communications" },
    ]);
    expect(resolved).toEqual({ deviceId: null, groupId: "grp-shared", label: "Default" });
  });

  it("still resolves the one real concrete sibling when a 'communications' alias shares its group", () => {
    const resolved = resolveDefaultInputDevice([
      { deviceId: "default", groupId: "grp-shared", label: "Default" },
      { deviceId: "communications", groupId: "grp-shared", label: "Communications" },
      { deviceId: "mic-a", groupId: "grp-shared", label: "Mic A" },
    ]);
    expect(resolved).toEqual({ deviceId: "mic-a", groupId: "grp-shared", label: "Default" });
  });
});

describe("normalizeConcreteDeviceId (PR #884 FR4)", () => {
  it("treats default/communications as no concrete evidence", () => {
    expect(normalizeConcreteDeviceId("default")).toBeNull();
    expect(normalizeConcreteDeviceId("communications")).toBeNull();
  });
  it("passes a real concrete id through unchanged", () => {
    expect(normalizeConcreteDeviceId("mic-a")).toBe("mic-a");
  });
  it("normalizes empty/missing to null", () => {
    expect(normalizeConcreteDeviceId("")).toBeNull();
    expect(normalizeConcreteDeviceId(null)).toBeNull();
    expect(normalizeConcreteDeviceId(undefined)).toBeNull();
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
      resolvedDeviceId: "mic-a",
      resolvedGroupId: "grp-a",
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
    expect(res.reason).toBe("group-only-unproven");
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

  // PR #884 FR3 — the residual P1: a groupId names the physical GROUP,
  // never the one endpoint actually measured/selected (a group can
  // carry more than one concrete capture endpoint). Before this fix,
  // a bare groupId match alone (no concrete id on either side) was
  // accepted as proof; that let a same-group WRONG endpoint pass
  // whenever its concrete id was missing. Negative control: on FR2
  // head 77af9bf0, the FIRST assertion below returns `block: false`
  // (wrongly proven) — verified by running this exact test against
  // that head before filing FR3.
  it("rejects a group-only bound proof even when the groupId matches — no concrete id ever establishes the endpoint", () => {
    const bound = boundOn(GOOD, { requested: "", actual: null, group: "grp-a" });
    const groupOnlyDevices = [{ deviceId: "default", groupId: "grp-a", label: "Default" }];
    const matched = evaluateBoundPreflight(bound, { selection: "", devices: groupOnlyDevices });
    expect(matched.block).toBe(true);
    expect(matched.reason).toBe("group-only-unproven");
    expect(matched.text).toMatch(/select your microphone by name/i);
    const movedDevices = [{ deviceId: "default", groupId: "grp-b", label: "Default" }];
    const moved = evaluateBoundPreflight(bound, { selection: "", devices: movedDevices });
    expect(moved.block).toBe(true);
    expect(moved.reason).toBe("group-only-unproven");
  });

  // PR #884 FR2, closure points 3 + 5: an ambiguous default (more than
  // one concrete endpoint sharing the groupId) is rejected outright —
  // never guessed via groupId alone — and told to pick a named mic
  // instead of being sent back into an endless "run Test audio again"
  // loop that can never resolve the SAME ambiguous alias.
  it("rejects an ambiguous default and tells the user to pick a named microphone", () => {
    const bound = boundOn(GOOD, { requested: "", actual: "mic-x", group: "grp-shared" });
    const ambiguousDevices = [
      { deviceId: "default", groupId: "grp-shared", label: "Default" },
      { deviceId: "mic-x", groupId: "grp-shared", label: "Mic X" },
      { deviceId: "mic-y", groupId: "grp-shared", label: "Mic Y" },
    ];
    const res = evaluateBoundPreflight(bound, { selection: "", devices: ambiguousDevices });
    expect(res.block).toBe(true);
    expect(res.reason).toBe("default-ambiguous");
    expect(res.text).toMatch(/select your microphone by name/i);
  });

  it("tells the user to pick a named microphone when the default can't be resolved at all", () => {
    const bound = boundOn(GOOD, { requested: "", actual: "mic-a", group: "grp-a" });
    const res = evaluateBoundPreflight(bound, { selection: "", devices: [] });
    expect(res.block).toBe(true);
    expect(res.reason).toBe("default-unproven");
    expect(res.text).toMatch(/select your microphone by name/i);
  });

  it("hands back the resolved concrete identity only when the proof actually succeeds", () => {
    const bound = boundOn(GOOD, { requested: "", actual: "mic-a", group: "grp-a" });
    const proven = evaluateBoundPreflight(bound, { selection: "", devices: DEVICES_A_DEFAULT });
    expect(proven.resolvedDeviceId).toBe("mic-a");
    expect(proven.resolvedGroupId).toBe("grp-a");
    const blocked = evaluateBoundPreflight(bound, { selection: "", devices: DEVICES_B_DEFAULT });
    expect(blocked.resolvedDeviceId).toBeUndefined();
    expect(blocked.resolvedGroupId).toBeUndefined();
  });

  // PR #884 FR4: a bound result's own `actualDeviceId` is itself a
  // track getSettings() readback — the same hardware alias quirk
  // verifyAcquiredTrackIdentity's hardware note documents for an
  // ACQUIRED track's readback (real WebView2 can report the literal
  // string "default"/"communications" there) applies to a saved TEST
  // result's readback too. Trusting that alias string as the measured
  // physical id, instead of falling back to the real explicit selection
  // the test actually ran against, wrongly treats an alias as concrete
  // — here it manifests as a false block on a genuinely unchanged
  // explicit device, because the alias string never equals a real
  // concrete id. Negative control: on FR3 head `fd615356`, the first
  // assertion below returns `block: true, reason: "device-mismatch"`
  // (wrongly blocked) — verified by running this exact assertion
  // against that head before filing FR4.
  it("falls back to the real explicit selection, not a bound result's own alias-reporting readback", () => {
    const boundAliasReadback = boundOn(GOOD, { requested: "mic-a", actual: "communications", group: "grp-a" });
    const matched = evaluateBoundPreflight(boundAliasReadback, { selection: "mic-a", devices: DEVICES_A_DEFAULT });
    expect(matched.block).toBe(false);
    expect(matched.reason).toBe("good");

    const mismatched = evaluateBoundPreflight(boundAliasReadback, { selection: "mic-b", devices: DEVICES_A_DEFAULT });
    expect(mismatched.block).toBe(true);
    expect(mismatched.reason).toBe("device-mismatch");
  });

  // PR #884 FR5 — the residual P1: `isDefaultDeviceSelection` excludes
  // only "" and "default", so an explicit "communications" selection
  // took the non-default-class branch, where the bound-result fallback
  // and the current-selection comparison both used the RAW,
  // unnormalized string. "communications" == "communications" then
  // self-matched as if it were a concrete physical id, even though
  // neither side carries any real evidence — exactly the alias-as-
  // concrete guess every other branch in this file already forbids.
  // Negative control: on FR4 head `5aa28253`, this returns `block:
  // false, resolvedDeviceId: "communications"` (wrongly proven) —
  // verified by running this exact assertion against that head before
  // filing FR5.
  it("rejects a 'communications' alias selection as an unprovable role, even when bound and current selection strings match", () => {
    const bound = boundOn(GOOD, { requested: "communications", actual: null, group: null });
    const devices = [
      { deviceId: "communications", groupId: "grp-a", label: "Communications" },
      { deviceId: "mic-a", groupId: "grp-a", label: "Mic A" },
    ];
    const res = evaluateBoundPreflight(bound, { selection: "communications", devices });
    expect(res.block).toBe(true);
    expect(res.reason).toBe("group-only-unproven");
    expect(res.resolvedDeviceId).toBeUndefined();
  });
});

// --- acquired-track identity verification (PR #884 FR2) ----------------------
// The proof above resolves identity from an ENUMERATION snapshot;
// getUserMedia is a second, separate, unsynchronized async step. These
// pin the backstop that runs after acquisition, before any upload
// begins or the recorder starts — see MeetingSession.startRecording.

describe("verifyAcquiredTrackIdentity", () => {
  it("is unenforced for the pristine never-tested path (no expected identity)", () => {
    expect(verifyAcquiredTrackIdentity(null, { deviceId: "mic-b", groupId: "grp-b" })).toEqual({
      proven: true,
      reason: "unenforced",
    });
    expect(
      verifyAcquiredTrackIdentity({ deviceId: null, groupId: null }, { deviceId: "mic-b", groupId: "grp-b" })
    ).toEqual({ proven: true, reason: "unenforced" });
  });

  it("proves a matching concrete device", () => {
    expect(
      verifyAcquiredTrackIdentity({ deviceId: "mic-a", groupId: "grp-a" }, { deviceId: "mic-a", groupId: "grp-a" })
    ).toEqual({ proven: true, reason: "device-match" });
  });

  it("fails closed when the acquired track is a different concrete device — the race this round closes", () => {
    // A default switch A -> B landing in the acquisition gap: the
    // preflight proof pinned "mic-a", but what actually got acquired
    // reports "mic-b".
    expect(
      verifyAcquiredTrackIdentity({ deviceId: "mic-a", groupId: "grp-a" }, { deviceId: "mic-b", groupId: "grp-b" })
    ).toEqual({ proven: false, reason: "device-mismatch" });
  });

  // PR #884 FR3 — the residual P1 this closes: a groupId names the
  // physical GROUP, never the one endpoint that actually answered. A
  // bare groupId match (no concrete id on either side, and no pinned
  // exact-constraint evidence) must never authorize by itself — a
  // same-group WRONG endpoint reports exactly this shape. Negative
  // control: on FR2 head 77af9bf0, the first assertion below returns
  // `{ proven: true, reason: "device-match" }` (wrongly proven) —
  // verified by running this exact test against that head before
  // filing FR3.
  it("rejects a bare groupId match with no concrete id and no pinned constraint on either side", () => {
    expect(
      verifyAcquiredTrackIdentity({ deviceId: null, groupId: "grp-a" }, { deviceId: null, groupId: "grp-a" })
    ).toEqual({ proven: false, reason: "group-only-unproven" });
    expect(
      verifyAcquiredTrackIdentity({ deviceId: null, groupId: "grp-a" }, { deviceId: null, groupId: "grp-b" })
    ).toEqual({ proven: false, reason: "group-only-unproven" });
  });

  // Real WebView2 hardware proof (PR #884 FR2, 2026-12-14): an unpinned
  // getUserMedia({audio:true}) grant's own getSettings() reported the
  // literal alias string "default" as its deviceId on real hardware —
  // not a resolved concrete id, even though nothing about the physical
  // device had changed (groupId matched).
  //
  // PR #884 FR3 — the residual P1: before this fix, that alias was
  // rescued by falling back to a bare groupId match, which is exactly
  // the "unpinned group-only or alias acquisition" the P1 review
  // forbids — a same-group WRONG endpoint reporting the same alias
  // would pass identically. The alias can now only be rescued by a
  // DOCUMENTED pinned exact-constraint acquisition (the request itself
  // pinned getUserMedia to this exact concrete id, and it succeeded —
  // see MeetingSession.startRecording), never by groupId alone.
  it("an alias-reporting acquisition fails closed when unpinned, and is rescued only by a documented exact-constraint pin", () => {
    // Unpinned (no pinnedDeviceId evidence): fails closed, alias or not.
    expect(
      verifyAcquiredTrackIdentity({ deviceId: "mic-a", groupId: "grp-a" }, { deviceId: "default", groupId: "grp-a" })
    ).toEqual({ proven: false, reason: "device-unproven" });
    expect(
      verifyAcquiredTrackIdentity(
        { deviceId: "mic-a", groupId: "grp-a" },
        { deviceId: "communications", groupId: "grp-a" }
      )
    ).toEqual({ proven: false, reason: "device-unproven" });
    // Negative control: on FR2 head 77af9bf0, this first assertion
    // returns `{ proven: true, reason: "device-match" }` (wrongly
    // proven via the groupId fallback) — verified against that head.

    // Pinned: the request's own exact constraint named this concrete
    // id and getUserMedia succeeded — that contract is the proof.
    expect(
      verifyAcquiredTrackIdentity(
        { deviceId: "mic-a", groupId: "grp-a" },
        { deviceId: "default", groupId: "grp-a" },
        { pinnedDeviceId: "mic-a" }
      )
    ).toEqual({ proven: true, reason: "pinned-exact-constraint" });

    // Pinned, but the readback's own concrete groupId actively
    // contradicts the expected one — the pin proves the deviceId path,
    // not immunity to a readback that disagrees on the group.
    expect(
      verifyAcquiredTrackIdentity(
        { deviceId: "mic-a", groupId: "grp-a" },
        { deviceId: "default", groupId: "grp-b" },
        { pinnedDeviceId: "mic-a" }
      )
    ).toEqual({ proven: false, reason: "device-mismatch" });

    // Pinned to a DIFFERENT device than expected: never rescues —
    // equality between pinnedDeviceId and expected.deviceId is required.
    expect(
      verifyAcquiredTrackIdentity(
        { deviceId: "mic-a", groupId: "grp-a" },
        { deviceId: "default", groupId: "grp-a" },
        { pinnedDeviceId: "mic-b" }
      )
    ).toEqual({ proven: false, reason: "device-unproven" });
  });

  it("fails closed when the acquired track reports no identity at all", () => {
    expect(
      verifyAcquiredTrackIdentity({ deviceId: "mic-a", groupId: "grp-a" }, { deviceId: null, groupId: null })
    ).toEqual({ proven: false, reason: "device-unproven" });
    expect(verifyAcquiredTrackIdentity({ deviceId: "mic-a", groupId: "grp-a" }, null)).toEqual({
      proven: false,
      reason: "device-unproven",
    });
  });

  // PR #884 FR4: normalize aliases on the EXPECTED/PINNED side too, not
  // just the acquired readback. Two alias strings ("communications" ==
  // "communications") comparing equal to each other proves nothing
  // concrete — before normalizing expected/pinned the same way the
  // readback already was, a pinned alias matching an expected alias
  // wrongly passed via the pinned-exact-constraint path. Negative
  // control: on FR3 head `fd615356`, this returns `{ proven: true,
  // reason: "pinned-exact-constraint" }` (wrongly proven) — verified by
  // running this exact assertion against that head before filing FR4.
  it("never trusts matching alias strings on the expected/pinned side as a concrete identity", () => {
    expect(
      verifyAcquiredTrackIdentity(
        { deviceId: "communications", groupId: "grp-a" },
        { deviceId: null, groupId: "grp-a" },
        { pinnedDeviceId: "communications" }
      )
    ).toEqual({ proven: false, reason: "group-only-unproven" });
  });

  // PR #884 FR5 — the residual P1: an alias-only expected identity (no
  // groupId either) used to be treated as "nothing to enforce," same
  // as the genuinely absent (null/empty) pristine-path expectation.
  // That collapsed exactly the tested-flow bypass this round closes —
  // a self-matched "communications" resolver result (see
  // proveBoundDevice) reaches here as `{ deviceId: "communications",
  // groupId: null }`, which is a caller asking for enforcement, not the
  // pristine path. Negative control: on FR4 head `5aa28253`, this
  // returns `{ proven: true, reason: "unenforced" }` (wrongly
  // authorized, any actual device) — verified by running this exact
  // assertion against that head before filing FR5.
  it("fails closed on an alias-only expected identity (no groupId either), never degrades to unenforced", () => {
    expect(
      verifyAcquiredTrackIdentity({ deviceId: "communications", groupId: null }, { deviceId: "mic-a", groupId: "grp-a" })
    ).toEqual({ proven: false, reason: "device-unproven" });
  });

  // The pristine never-tested path itself (expected is null, or
  // `{ deviceId: null, groupId: null }`) must still degrade to
  // unenforced — only a NONEMPTY alias-only deviceId is rejected by
  // the fixture above; a genuinely absent one is not a caller asking
  // for anything. Same assertions as the first test in this describe
  // block, re-pinned here beside the alias case so the two can't drift
  // apart silently.
  it("keeps the genuinely absent expected identity unenforced, unlike the alias-only case above", () => {
    expect(verifyAcquiredTrackIdentity(null, { deviceId: "mic-a", groupId: "grp-a" })).toEqual({
      proven: true,
      reason: "unenforced",
    });
    expect(
      verifyAcquiredTrackIdentity({ deviceId: null, groupId: null }, { deviceId: "mic-a", groupId: "grp-a" })
    ).toEqual({ proven: true, reason: "unenforced" });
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


describe("summaryText / normalizeSummaryResult (mirror core/src/meeting.rs)", () => {
  it("labels owner/due model-extracted in copied text", () => {
    const text = summaryText({
      summary: "Budget reviewed.",
      decisions: ["Ship Friday"],
      actionItems: [
        { text: "Send the quote", owner: "Jason", due: "Friday" },
        { text: "Book the room", owner: null, due: null },
      ],
      model: "qwen3-30b local",
    });
    expect(text).toContain("Summary (local model: qwen3-30b local)");
    expect(text).toContain("- Ship Friday");
    expect(text).toContain("owner/due model-extracted, not verified");
    expect(text).toContain("- Send the quote (owner: Jason; due: Friday)");
    expect(text).toContain("- Book the room");
  });

  it("normalizes missing lists and owner/due to pinned defaults", () => {
    expect(normalizeSummaryResult({ summary: "s", model: "m" })).toEqual({
      summary: "s",
      actionItems: [],
      decisions: [],
      model: "m",
      summaryPath: null,
    });
    expect(
      normalizeSummaryResult({
        summary: "s",
        model: "m",
        actionItems: [{ text: "t" }],
        decisions: ["d"],
        summaryPath: "/lib/x.summary.json",
      }).actionItems
    ).toEqual([{ text: "t", owner: null, due: null }]);
  });
});

describe("MeetingSession summary (Slice 1)", () => {
  function sessionWithTranscript(invokeImpl) {
    const { session, events } = makeSession({ invokeImpl });
    session.state = "imported";
    session.fileName = "meeting-x.webm";
    session.transcript = {
      segments: [{ start: 0, end: 2, text: "We ship Friday. Jason sends the quote." }],
      durationSec: 2,
      transcriptPath: "/lib/meeting-x.transcript.json",
    };
    return { session, events };
  }

  it("queues, polls to done, and imports without leaving the transcript state", async () => {
    let polls = 0;
    const invoke = vi.fn(async (cmd, args) => {
      if (cmd === "meeting_summarize_submit") {
        expect(args).toEqual({ audioFile: "meeting-x.webm" });
        return { jobId: "sum-1" };
      }
      if (cmd === "meeting_summarize_poll")
        return { jobId: args.jobId, status: ["queued", "processing", "done"][polls++] };
      if (cmd === "meeting_summarize_import")
        return {
          summaryPath: "/lib/meeting-x.summary.json",
          summary: "Ship Friday.",
          actionItems: [{ text: "Send the quote", owner: "Jason" }],
          decisions: ["Ship Friday"],
          model: "qwen3-30b local",
        };
      throw new Error(`unexpected ${cmd}`);
    });
    const { session, events } = sessionWithTranscript(invoke);
    await session.summarize();
    expect(session.summaryState).toBe("queued");
    await session.pollSummaryOnce();
    expect(session.summaryState).toBe("queued");
    await session.pollSummaryOnce();
    expect(session.summaryState).toBe("processing");
    await session.pollSummaryOnce();
    expect(session.summaryState).toBe("imported");
    expect(session.state).toBe("imported"); // transcript state untouched
    expect(session.summary.actionItems[0].owner).toBe("Jason");
    expect(session.summary.actionItems[0].due).toBe(null);
    expect(events.filter((e) => e.kind === "summary").length).toBeGreaterThan(0);
    session.dispose();
  });

  it("says the honest runner-missing truth after the hint timeout", async () => {
    const invoke = vi.fn(async (cmd) => {
      if (cmd === "meeting_summarize_submit") return { jobId: "sum-2" };
      if (cmd === "meeting_summarize_poll") return { jobId: "sum-2", status: "queued" };
      throw new Error(`unexpected ${cmd}`);
    });
    const { session } = sessionWithTranscript(invoke);
    await session.summarize();
    await session.pollSummaryOnce(session.summarySubmittedAt + 11_000);
    expect(session.summaryRunnerHint).toBe(true);
    expect(session.summaryStatusText()).toMatch(/no local summary runner/i);
    session.dispose();
  });

  it("fails honestly with the runner's reason, and Summarize can run again", async () => {
    let submits = 0;
    const invoke = vi.fn(async (cmd) => {
      if (cmd === "meeting_summarize_submit") return { jobId: `sum-${++submits}` };
      if (cmd === "meeting_summarize_poll")
        return { jobId: "sum-1", status: "failed", reason: "local model not loaded" };
      throw new Error(`unexpected ${cmd}`);
    });
    const { session } = sessionWithTranscript(invoke);
    await session.summarize();
    await session.pollSummaryOnce();
    expect(session.summaryState).toBe("failed");
    expect(session.summaryStatusText()).toContain("local model not loaded");
    await session.summarize(); // retry is allowed from failed
    expect(session.summaryState).toBe("queued");
    expect(session.summaryJobId).toBe("sum-2");
    session.dispose();
  });

  it("refuses a second job while one is in progress, and refuses empty transcripts without invoking", async () => {
    const invoke = vi.fn(async (cmd) => {
      if (cmd === "meeting_summarize_submit") return { jobId: "sum-3" };
      throw new Error(`unexpected ${cmd}`);
    });
    const { session } = sessionWithTranscript(invoke);
    await session.summarize();
    await expect(session.summarize()).rejects.toThrow(/already in progress/i);
    session.dispose();

    const invoke2 = vi.fn(async () => { throw new Error("must not invoke"); });
    const empty = sessionWithTranscript(invoke2);
    empty.session.transcript.segments = [];
    await expect(empty.session.summarize()).rejects.toThrow(/no speech segments/i);
    expect(invoke2).not.toHaveBeenCalled();
  });

  it("import validation failure lands in failed with the backend reason verbatim", async () => {
    const invoke = vi.fn(async (cmd) => {
      if (cmd === "meeting_summarize_submit") return { jobId: "sum-4" };
      if (cmd === "meeting_summarize_poll") return { jobId: "sum-4", status: "done" };
      if (cmd === "meeting_summarize_import")
        throw new Error("summary job_id mismatch: expected sum-4, got sum-x");
      throw new Error(`unexpected ${cmd}`);
    });
    const { session } = sessionWithTranscript(invoke);
    await session.summarize();
    await session.pollSummaryOnce();
    expect(session.summaryState).toBe("failed");
    expect(session.summaryReason).toMatch(/job_id mismatch/);
    session.dispose();
  });
});

describe("disposed guard at the top of startRecording (#884 advisory)", () => {
  it("a disposed session refuses before touching the microphone", async () => {
    const getUserMedia = vi.fn(async () => ({ getTracks: () => [] }));
    const { session } = makeSession({
      invokeImpl: vi.fn(async () => null),
      mediaDevices: makeMediaDevices({ getUserMedia }),
    });
    session.dispose();
    await expect(session.startRecording({})).rejects.toThrow(/disposed/i);
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(session.state).toBe("idle");
  });
});

describe("MEETING_STATES", () => {
  it("is a frozen list", () => {
    expect(MEETING_STATES).toContain("recording");
    expect(MEETING_STATES).toContain("imported");
    expect(Object.isFrozen(MEETING_STATES)).toBe(true);
  });
});
