// @vitest-environment jsdom
//
// UI-level fixtures for the PR #884 fix round 1 P1: the Test-audio
// preflight result must be bound to the microphone it was measured on.
// These mount the REAL meeting.js wiring (renderMeetingControls) with
// faked browser APIs at the global boundary (navigator.mediaDevices,
// MediaRecorder, AudioContext) — the same fake shapes the core suites
// use — and drive the actual picker / Test audio / Record buttons.
// Pure preflightLevelCheck tests cannot see this wiring; these can.
//
// Negative control (2026-12-13, head 8c0c85b3): every fixture in the
// "stale test result" describe block FAILS on the pre-fix code (a good
// result for microphone A silently authorizes recording on B). The
// "unchanged-device" block pins behavior that was already correct and
// must pass before and after the fix.
//
// PR #884 fix round 2 (2026-12-13/14, FR1 head 2b27c8f1): the "acquisition
// race + control freeze" describe block below closes the FR1 residual —
// FR1 bound/re-proved identity from the enumeration SNAPSHOT, but never
// verified what getUserMedia actually handed back, and never froze the
// picker/Test-audio controls across a Record attempt's own async window.
//
// Negative control (head 2b27c8f1), verified by running this exact file
// against that head before filing (see
// results/claude/capture-meeting-audio-hardening-fixround2-2026-12-13.md):
// the first two fixtures in that block — "default switches during
// acquisition" and "shared-group ambiguity discovered at Record time" —
// FAIL on FR1 code, because FR1 has no acquired-track verification and no
// ambiguous-groupId rejection at all. The last two — "freezes the picker…"
// and "a selection change landing during an in-flight attempt…" — PASS on
// FR1 code too: FR1 already disables deviceSel while MeetingSession.state
// is "starting" (a different, state-driven mechanism, not the
// recordAttemptPending/snapshot one FR2 adds), and FR1's single
// synchronous deviceId read already closed that particular narrow gap.
// They are kept as direct regression pins for the FR2 mechanism, not as
// negative controls, and are labeled as such here rather than overclaimed.
// The pre-existing "pending A -> B -> A" race (picker flicks before a
// Record click lands) is already covered by "good-A -> switch to B ->
// switch back to A" above and by "test starts/cancels during proof" via
// the cancel/fail fixtures in the same block; both still pass unmodified
// on FR2 code and are not duplicated here.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderMeetingControls } from "../meeting.js";

// --- sample fixtures --------------------------------------------------------

function toneSamples(amplitude = 0.5, n = 1024) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) out[i] = amplitude * Math.sin((2 * Math.PI * 20 * i) / n);
  return out;
}
function silenceSamples(n = 1024) {
  return new Float32Array(n);
}
// RMS ~0.0099: above the silence floor, below the quiet ceiling.
const QUIET_TONE = toneSamples(0.014);
const GOOD_TONE = toneSamples(0.5);
const SILENCE = silenceSamples();

// --- fake browser world -------------------------------------------------------
// Two physical microphones. "System default" resolves to whichever one
// world.defaultDeviceId names, and tests can flip it underneath the app
// exactly the way plugging in a headset does.

const DEVICE_META = {
  "mic-a": { groupId: "grp-a", label: "Mic A" },
  "mic-b": { groupId: "grp-b", label: "Mic B" },
};

function makeWorld() {
  const world = {
    defaultDeviceId: "mic-a",
    samplesByDevice: { "mic-a": GOOD_TONE, "mic-b": SILENCE },
    failDevices: new Set(), // exact-device getUserMedia rejects NotFoundError
    failTestSave: false, // test_audio_save invoke rejects
    gumCalls: [], // { requested, resolved }
    invokeCalls: [],
    currentSamples: SILENCE,
    deviceChangeListeners: new Set(),
    // PR #884 FR2 acquisition-race fixtures only (null/false by default,
    // so every pre-existing fixture above is unaffected):
    gumGate: null, // when set, getUserMedia awaits this before resolving
    // forces the ACQUIRED track's reported identity regardless of what
    // was requested — models a hardware/driver remap defeating even an
    // exact deviceId pin in the acquisition gap.
    acquiredDeviceOverride: null,
    ambiguousGroupExtra: false, // injects a second concrete entry sharing the default's groupId
    lastTrack: null,
  };

  world.mediaDevices = {
    enumerateDevices: async () => {
      const list = [
        {
          kind: "audioinput",
          deviceId: "default",
          groupId: DEVICE_META[world.defaultDeviceId].groupId,
          label: `Default - ${DEVICE_META[world.defaultDeviceId].label}`,
        },
        { kind: "audioinput", deviceId: "mic-a", groupId: "grp-a", label: "Mic A" },
        { kind: "audioinput", deviceId: "mic-b", groupId: "grp-b", label: "Mic B" },
        { kind: "videoinput", deviceId: "cam-1", groupId: "grp-cam", label: "Fake Cam" },
      ];
      if (world.ambiguousGroupExtra) {
        list.push({
          kind: "audioinput",
          deviceId: "mic-a-dup",
          groupId: DEVICE_META[world.defaultDeviceId].groupId,
          label: "Mic A (duplicate endpoint)",
        });
      }
      return list;
    },
    getUserMedia: async (constraints) => {
      const exact =
        constraints && constraints.audio && constraints.audio.deviceId
          ? constraints.audio.deviceId.exact
          : null;
      if (world.gumGate) await world.gumGate;
      const resolved =
        world.acquiredDeviceOverride || (!exact || exact === "default" ? world.defaultDeviceId : exact);
      world.gumCalls.push({ requested: exact, resolved });
      if (exact && world.failDevices.has(exact)) {
        const err = new Error("device not found");
        err.name = "NotFoundError";
        throw err;
      }
      world.currentSamples = world.samplesByDevice[resolved] || SILENCE;
      const track = {
        label: DEVICE_META[resolved].label,
        stop: vi.fn(),
        getSettings: () => ({ deviceId: resolved, groupId: DEVICE_META[resolved].groupId }),
      };
      world.lastTrack = track;
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    },
    addEventListener: (type, fn) => {
      if (type === "devicechange") world.deviceChangeListeners.add(fn);
    },
    removeEventListener: (type, fn) => {
      if (type === "devicechange") world.deviceChangeListeners.delete(fn);
    },
  };

  world.fireDeviceChange = () => {
    for (const fn of [...world.deviceChangeListeners]) fn();
  };

  world.invoke = vi.fn(async (cmd) => {
    world.invokeCalls.push(cmd);
    switch (cmd) {
      case "meeting_recover":
        return [];
      case "test_audio_save":
        if (world.failTestSave) throw new Error("disk full");
        return { path: "/lib/test-audio.webm", fileName: "test-audio.webm" };
      case "meeting_upload_begin":
        return "mu-1";
      case "meeting_upload_append":
        return null;
      case "meeting_upload_finish":
        return { audioPath: "/lib/meeting.webm", fileName: "meeting.webm", jobId: "tr-1" };
      case "meeting_upload_cancel":
        return null;
      case "meeting_poll":
        return { status: "queued" };
      default:
        throw new Error(`unexpected invoke: ${cmd}`);
    }
  });

  return world;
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
    if (this.ondataavailable) {
      this.ondataavailable({
        data: { size: 16, arrayBuffer: async () => new Uint8Array(16).buffer },
      });
    }
    if (this.onstop) this.onstop({});
  }
}
FakeRecorder.instances = [];

function makeAudioContextClass(world) {
  class FakeAnalyser {
    constructor() {
      this.fftSize = 1024;
    }
    getFloatTimeDomainData(buf) {
      const samples = world.currentSamples;
      for (let i = 0; i < buf.length; i += 1) buf[i] = samples[i % samples.length];
    }
  }
  return class FakeAudioContext {
    createMediaStreamSource() {
      return { connect: () => {} };
    }
    createAnalyser() {
      return new FakeAnalyser();
    }
    createGain() {
      return { gain: { value: 1 }, connect: () => {} };
    }
    createDynamicsCompressor() {
      return { connect: () => {} };
    }
    createMediaStreamDestination() {
      return { stream: { kind: "fake-dest-stream" } };
    }
    close() {
      return Promise.resolve();
    }
  };
}

// --- mount + interaction helpers ---------------------------------------------

let world;
let handle;
let container;
let savedGlobals;

async function flush(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) await vi.advanceTimersByTimeAsync(0);
}

function el(id) {
  return container.querySelector("#" + id);
}

async function mount() {
  container = document.createElement("div");
  document.body.append(container);
  handle = renderMeetingControls(container, { invoke: world.invoke });
  await flush(10); // refreshDevices + recover settle, picker populated
}

function selectDevice(value) {
  const sel = el("meeting-device");
  sel.value = value;
  sel.dispatchEvent(new Event("change", { bubbles: true }));
}

async function runTestAudioToCompletion() {
  el("test-audio-btn").click();
  await flush();
  await vi.advanceTimersByTimeAsync(5200);
  await flush();
}

async function clickRecord() {
  el("meeting-record-btn").click();
  await flush(10);
}

function uploadBegun() {
  return world.invokeCalls.includes("meeting_upload_begin");
}

function expectRecordBlocked() {
  expect(uploadBegun()).toBe(false);
  expect(el("meeting-record-btn").textContent).toMatch(/Record/);
  expect(el("meeting-record-btn").textContent).not.toMatch(/Stop/);
}

async function stopIfRecording() {
  if (/Stop/.test(el("meeting-record-btn").textContent)) {
    el("meeting-record-btn").click();
    await flush(10);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeRecorder.instances = [];
  world = makeWorld();
  savedGlobals = {
    mediaDevices: Object.getOwnPropertyDescriptor(navigator, "mediaDevices"),
    MediaRecorder: globalThis.MediaRecorder,
    AudioContext: globalThis.AudioContext,
    CSS: globalThis.CSS,
  };
  Object.defineProperty(navigator, "mediaDevices", { value: world.mediaDevices, configurable: true });
  globalThis.MediaRecorder = FakeRecorder;
  globalThis.AudioContext = makeAudioContextClass(world);
  if (!globalThis.CSS || typeof globalThis.CSS.escape !== "function") {
    globalThis.CSS = { ...(globalThis.CSS || {}), escape: (s) => String(s).replace(/["\\]/g, "\\$&") };
  }
});

afterEach(() => {
  if (handle) handle.dispose();
  handle = null;
  document.body.innerHTML = "";
  if (savedGlobals.mediaDevices) {
    Object.defineProperty(navigator, "mediaDevices", savedGlobals.mediaDevices);
  } else {
    delete navigator.mediaDevices;
  }
  globalThis.MediaRecorder = savedGlobals.MediaRecorder;
  globalThis.AudioContext = savedGlobals.AudioContext;
  globalThis.CSS = savedGlobals.CSS;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// --- the P1: a stale result must never authorize another microphone -----------

describe("preflight binding — a stale test result cannot authorize a different microphone", () => {
  it("good-A -> silent-B: Record is blocked and demands a fresh test", async () => {
    await mount();
    selectDevice("mic-a");
    await runTestAudioToCompletion();
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i);

    selectDevice("mic-b");
    await clickRecord();

    expectRecordBlocked();
    expect(el("meeting-status").textContent).toMatch(/test audio/i);
    await stopIfRecording();
  });

  it("good-A -> B test fails to save: Record is blocked, A's result does not carry over", async () => {
    await mount();
    selectDevice("mic-a");
    await runTestAudioToCompletion();
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i);

    selectDevice("mic-b");
    world.samplesByDevice["mic-b"] = GOOD_TONE;
    world.failTestSave = true;
    await runTestAudioToCompletion();
    expect(el("test-audio-status").textContent).toMatch(/test audio failed/i);
    world.failTestSave = false;

    await clickRecord();
    expectRecordBlocked();
    expect(el("meeting-status").textContent).toMatch(/test audio/i);
    await stopIfRecording();
  });

  it("good-A -> B test cannot acquire the microphone: Record does not even attempt B on A's authorization", async () => {
    await mount();
    selectDevice("mic-a");
    await runTestAudioToCompletion();
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i);

    selectDevice("mic-b");
    world.failDevices.add("mic-b");
    await runTestAudioToCompletion();
    expect(el("test-audio-status").textContent).toMatch(/test audio failed/i);

    const gumBefore = world.gumCalls.length;
    await clickRecord();
    // Blocked by preflight: no meeting getUserMedia attempt at all, and
    // the guidance is to re-test — not a recording failure after the fact.
    expect(world.gumCalls.length).toBe(gumBefore);
    expectRecordBlocked();
    expect(el("meeting-status").textContent).toMatch(/test audio/i);
    await stopIfRecording();
  });

  it("good-A -> B test cancelled: Record is blocked, the cancelled test leaves no authorization", async () => {
    await mount();
    selectDevice("mic-a");
    await runTestAudioToCompletion();
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i);

    selectDevice("mic-b");
    world.samplesByDevice["mic-b"] = GOOD_TONE;
    el("test-audio-btn").click(); // start B's test
    await flush();
    await vi.advanceTimersByTimeAsync(300);
    el("test-audio-btn").click(); // cancel it mid-test
    await flush();
    await vi.advanceTimersByTimeAsync(5200); // a non-cancelled test would have saved by now
    await flush();
    expect(el("test-audio-status").textContent).toMatch(/cancelled/i);

    await clickRecord();
    expectRecordBlocked();
    expect(el("meeting-status").textContent).toMatch(/test audio/i);
    await stopIfRecording();
  });

  it("device changed mid-test: the saved result binds to the tested device, not the newly selected one", async () => {
    await mount();
    selectDevice("mic-b");
    world.samplesByDevice["mic-b"] = GOOD_TONE;
    el("test-audio-btn").click(); // test B
    await flush();
    await vi.advanceTimersByTimeAsync(300);
    selectDevice("mic-a"); // user switches to A while B's test is running
    await vi.advanceTimersByTimeAsync(5200);
    await flush();
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i); // B's test saved fine

    await clickRecord();
    // B's good result must not authorize recording on A.
    expectRecordBlocked();
    expect(el("meeting-status").textContent).toMatch(/test audio/i);
    await stopIfRecording();
  });

  it("good-A -> switch to B -> switch back to A: the invalidated result is not resurrected", async () => {
    await mount();
    selectDevice("mic-a");
    await runTestAudioToCompletion();
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i);

    selectDevice("mic-b");
    selectDevice("mic-a");
    await clickRecord();

    expectRecordBlocked();
    expect(el("meeting-status").textContent).toMatch(/test audio/i);
    await stopIfRecording();
  });

  it("system default changes underneath (devicechange fires): Record is blocked", async () => {
    await mount();
    // Selection stays "System default"; default is mic-a (good tone).
    await runTestAudioToCompletion();
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i);

    world.defaultDeviceId = "mic-b"; // headset unplugged: default is now silent B
    world.fireDeviceChange();
    await flush();

    await clickRecord();
    expectRecordBlocked();
    expect(el("meeting-status").textContent).toMatch(/test audio/i);
    await stopIfRecording();
  });

  it("system default changes silently (no devicechange): Record-time proof still blocks", async () => {
    await mount();
    await runTestAudioToCompletion();
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i);

    world.defaultDeviceId = "mic-b"; // no event: only the Record-time re-resolution can catch this

    await clickRecord();
    expectRecordBlocked();
    expect(el("meeting-status").textContent).toMatch(/test audio/i);
    await stopIfRecording();
  });
});

// --- unchanged-device paths: behavior that was already correct ----------------

describe("preflight binding — unchanged-device paths keep their semantics", () => {
  it("good test on the selected device: Record starts", async () => {
    await mount();
    selectDevice("mic-a");
    await runTestAudioToCompletion();
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i);

    await clickRecord();
    expect(uploadBegun()).toBe(true);
    expect(el("meeting-record-btn").textContent).toMatch(/Stop/);
    await stopIfRecording();
  });

  it("quiet test on the selected device: Record starts with the quiet warning", async () => {
    await mount();
    world.samplesByDevice["mic-a"] = QUIET_TONE;
    selectDevice("mic-a");
    await runTestAudioToCompletion();
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i);

    await clickRecord();
    expect(uploadBegun()).toBe(true);
    expect(el("meeting-record-btn").textContent).toMatch(/Stop/);
    expect(el("meeting-status").textContent).toMatch(/quiet/i);
    await stopIfRecording();
  });

  it("silent test on the selected device: Record is blocked as silent", async () => {
    await mount();
    world.samplesByDevice["mic-a"] = SILENCE;
    selectDevice("mic-a");
    await runTestAudioToCompletion();
    expect(el("test-audio-status").textContent).toMatch(/no audio detected/i);

    await clickRecord();
    expectRecordBlocked();
    expect(el("meeting-status").textContent).toMatch(/no audio at all/i);
    await stopIfRecording();
  });

  it("switch then test silent-B: Record is blocked as silent on B's own result", async () => {
    await mount();
    selectDevice("mic-a");
    await runTestAudioToCompletion();
    selectDevice("mic-b"); // B is silent in the default world
    await runTestAudioToCompletion();
    expect(el("test-audio-status").textContent).toMatch(/no audio detected/i);

    await clickRecord();
    expectRecordBlocked();
    expect(el("meeting-status").textContent).toMatch(/no audio at all/i);
    await stopIfRecording();
  });

  it("no test ever run: Record still starts (pristine path preserved)", async () => {
    await mount();
    selectDevice("mic-b"); // picker touched, but nothing was ever tested
    await clickRecord();
    expect(uploadBegun()).toBe(true);
    expect(el("meeting-record-btn").textContent).toMatch(/Stop/);
    await stopIfRecording();
  });

  it("system default tested and unchanged: Record starts", async () => {
    await mount();
    await runTestAudioToCompletion(); // default = mic-a, good tone
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i);

    await clickRecord();
    expect(uploadBegun()).toBe(true);
    expect(el("meeting-record-btn").textContent).toMatch(/Stop/);
    await stopIfRecording();
  });

  it("tested via system default, then the same physical mic picked explicitly: Record starts", async () => {
    await mount();
    await runTestAudioToCompletion(); // default resolves to mic-a
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i);

    selectDevice("mic-a"); // same physical device, now named explicitly
    await clickRecord();
    expect(uploadBegun()).toBe(true);
    expect(el("meeting-record-btn").textContent).toMatch(/Stop/);
    await stopIfRecording();
  });
});

// --- cancel affordance ---------------------------------------------------------

describe("test-audio cancel affordance", () => {
  it("the Test audio button becomes Cancel test while a test runs, then reverts", async () => {
    await mount();
    selectDevice("mic-a");
    el("test-audio-btn").click();
    await flush();
    await vi.advanceTimersByTimeAsync(300);
    expect(el("test-audio-btn").textContent).toMatch(/cancel test/i);

    el("test-audio-btn").click();
    await flush();
    expect(el("test-audio-btn").textContent).toMatch(/test audio/i);
    expect(el("test-audio-status").textContent).toMatch(/cancelled/i);
  });
});

// --- acquisition race + control freeze (PR #884 FR2) --------------------------
// FR1 proved identity from an ENUMERATION snapshot and stopped there.
// getUserMedia is a second, separate, unsynchronized async step — the OS
// default can move in the gap between the proof and the actual grant, and
// nothing before FR2 verified what was actually acquired, or froze the
// picker/Test-audio controls across that gap. These fixtures mount the
// real wiring and drive it through that gap via world.gumGate (a promise
// the fake getUserMedia awaits before resolving).

describe("acquisition race + control freeze — the FR2 P1 residual", () => {
  it("default switches during acquisition: Record fails closed, releases the track, never uploads", async () => {
    await mount();
    // Selection stays "System default"; proof resolves it to mic-a (good tone).
    await runTestAudioToCompletion();
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i);

    const recordersBefore = FakeRecorder.instances.length; // Test audio's own session already used one

    let release;
    world.gumGate = new Promise((r) => { release = r; });
    el("meeting-record-btn").click();
    await flush(3); // past the preflight proof + exact-pin getUserMedia call, into the gate

    // The OS default moves AND the acquired track reports the new
    // device's identity — a remap landing in the acquisition gap, the
    // exact scenario the P1 review named: "B records under A authorization."
    world.defaultDeviceId = "mic-b";
    world.acquiredDeviceOverride = "mic-b";
    release();
    await flush(10);

    expect(uploadBegun()).toBe(false);
    expect(FakeRecorder.instances.length).toBe(recordersBefore); // no MEETING recorder started
    expect(world.lastTrack.stop).toHaveBeenCalled(); // acquired track released, not left open
    expectRecordBlocked();
    expect(el("meeting-status").textContent).toMatch(/did not match/i);

    // The mismatch latches fail-closed: riding the same (now-unreliable)
    // binding again must not be possible without a fresh test.
    world.acquiredDeviceOverride = null;
    await clickRecord();
    expectRecordBlocked();
    expect(el("meeting-status").textContent).toMatch(/test audio/i);
  });

  it("shared-group ambiguity discovered at Record time: blocked, told to pick a named microphone", async () => {
    await mount();
    await runTestAudioToCompletion(); // default (mic-a) proven good
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i);

    // A second concrete endpoint now shares the default's groupId —
    // groupId alone no longer names one physical microphone.
    world.ambiguousGroupExtra = true;

    const gumBefore = world.gumCalls.length;
    await clickRecord();
    expect(world.gumCalls.length).toBe(gumBefore); // never even attempted acquisition
    expectRecordBlocked();
    expect(el("meeting-status").textContent).toMatch(/select your microphone by name/i);
  });

  it("freezes the picker, Test audio, and Record for the duration of an in-flight attempt", async () => {
    await mount();
    selectDevice("mic-a");
    await runTestAudioToCompletion();

    let release;
    world.gumGate = new Promise((r) => { release = r; });
    el("meeting-record-btn").click();
    await flush(3); // mid-preflight/acquisition, gate not yet released

    expect(el("meeting-device").disabled).toBe(true);
    expect(el("test-audio-btn").disabled).toBe(true);
    expect(el("meeting-record-btn").disabled).toBe(true);

    release();
    await flush(10);
    // The attempt succeeded and is now recording: the picker/Test-audio
    // freeze correctly continues (you cannot switch mics mid-recording)
    // until the recording itself stops.
    expect(uploadBegun()).toBe(true);
    await stopIfRecording();
    expect(el("meeting-device").disabled).toBe(false);
    expect(el("test-audio-btn").disabled).toBe(false);
  });

  it("a selection change landing during an in-flight attempt does not retarget its acquisition", async () => {
    await mount();
    selectDevice("mic-a");
    await runTestAudioToCompletion();

    let release;
    world.gumGate = new Promise((r) => { release = r; });
    el("meeting-record-btn").click();
    await flush(3);

    // Forced programmatically — the control is disabled, so no real user
    // interaction can do this; this proves the in-flight attempt is
    // immune to it even if something else manages to.
    const sel = el("meeting-device");
    sel.value = "mic-b";
    sel.dispatchEvent(new Event("change", { bubbles: true }));

    release();
    await flush(10);

    expect(uploadBegun()).toBe(true);
    const lastGum = world.gumCalls[world.gumCalls.length - 1];
    expect(lastGum.requested).toBe("mic-a"); // the attempt's own snapshot, unaffected by the late flick
    await stopIfRecording();
  });
});
