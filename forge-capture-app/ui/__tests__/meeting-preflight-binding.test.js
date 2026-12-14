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
    // PR #884 FR3 attempt-fence fixtures only (null by default, so
    // every pre-existing fixture above is unaffected): the NEXT
    // enumerateDevices() call awaits this once, then clears it — lets
    // a test hold a devicechange/selection-change revalidation open
    // long enough to queue a SECOND one behind it before either
    // resolves, exercising the actual `pendingDeviceProof` reassignment
    // race (not a stand-in).
    enumGateOnce: null,
    enumCalls: 0,
    // PR #884 FR5 communications-alias fixtures only (false/"mic-a" by
    // default, so every pre-existing fixture above is unaffected): when
    // true, enumerateDevices() also lists a "communications" alias
    // entry sharing commsDeviceId's physical groupId — modeling the
    // OS/driver communications-role endpoint. getUserMedia's exact
    // constraint "communications" resolves to whichever physical device
    // commsDeviceId names right now (can be moved underneath the app,
    // same as defaultDeviceId), but the acquired track's own
    // getSettings() readback reports the literal alias string itself
    // with no groupId — the real WebView2 hardware quirk documented in
    // meeting-core.js (verifyAcquiredTrackIdentity's hardware note):
    // alias readback, no concrete evidence, no group either.
    includeCommunicationsAlias: false,
    commsDeviceId: "mic-a",
    // When non-empty, each enumerateDevices() call (after any gate)
    // shifts one override and reports THAT as the resolved default,
    // regardless of world.defaultDeviceId — lets a test pin exactly
    // which of several in-flight, chained enumeration calls sees which
    // default, independent of real microtask interleaving.
    defaultDeviceIdSequence: [],
  };

  world.mediaDevices = {
    enumerateDevices: async () => {
      world.enumCalls += 1;
      if (world.enumGateOnce) {
        const gate = world.enumGateOnce;
        world.enumGateOnce = null;
        await gate;
      }
      const effectiveDefault =
        world.defaultDeviceIdSequence.length > 0
          ? world.defaultDeviceIdSequence.shift()
          : world.defaultDeviceId;
      const list = [
        {
          kind: "audioinput",
          deviceId: "default",
          groupId: DEVICE_META[effectiveDefault].groupId,
          label: `Default - ${DEVICE_META[effectiveDefault].label}`,
        },
        { kind: "audioinput", deviceId: "mic-a", groupId: "grp-a", label: "Mic A" },
        { kind: "audioinput", deviceId: "mic-b", groupId: "grp-b", label: "Mic B" },
        { kind: "videoinput", deviceId: "cam-1", groupId: "grp-cam", label: "Fake Cam" },
      ];
      if (world.ambiguousGroupExtra) {
        list.push({
          kind: "audioinput",
          deviceId: "mic-a-dup",
          groupId: DEVICE_META[effectiveDefault].groupId,
          label: "Mic A (duplicate endpoint)",
        });
      }
      if (world.includeCommunicationsAlias) {
        list.push({
          kind: "audioinput",
          deviceId: "communications",
          groupId: DEVICE_META[world.commsDeviceId].groupId,
          label: `Communications - ${DEVICE_META[world.commsDeviceId].label}`,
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
        world.acquiredDeviceOverride ||
        (exact === "communications"
          ? world.commsDeviceId
          : !exact || exact === "default"
            ? world.defaultDeviceId
            : exact);
      world.gumCalls.push({ requested: exact, resolved });
      if (exact && world.failDevices.has(exact)) {
        const err = new Error("device not found");
        err.name = "NotFoundError";
        throw err;
      }
      world.currentSamples = world.samplesByDevice[resolved] || SILENCE;
      // PR #884 FR5: a "communications"-exact acquisition reports the
      // alias string ITSELF back via getSettings(), with no groupId —
      // the real hardware quirk meeting-core.js documents, modeled here
      // instead of asserted. Every other constraint keeps the concrete
      // readback the pre-existing fixtures above depend on.
      const settings =
        exact === "communications"
          ? { deviceId: "communications", groupId: null }
          : { deviceId: resolved, groupId: DEVICE_META[resolved].groupId };
      const track = {
        label: DEVICE_META[resolved].label,
        stop: vi.fn(),
        getSettings: () => settings,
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

// --- the attempt fence: a single await does not follow a reassigned ---------
// promise (PR #884 FR3, the attempt-fence tail of the P1 residual)
//
// Record's click handler used to do a single `await pendingDeviceProof`,
// with a comment claiming a devicechange landing during that wait is
// "still awaited since this reads pendingDeviceProof fresh." That claim
// is false: `await` captures the PROMISE the variable holds at that
// moment, not a live binding — a devicechange/selection-change queued
// WHILE already awaiting it reassigns the variable to a freshly chained
// promise the original await never sees. The fix loops until the
// variable stops changing out from under it. These fixtures hold a
// queued revalidation open (via world.enumGateOnce) long enough to
// queue a SECOND one behind it before either settles — the actual
// deferred paths, not a stand-in for them.
//
// All three were run against the single-await code directly (reverting
// just the loop below, before filing FR3): the "devicechange queued
// during the wait" timing fixture and the "disposal during the wait"
// fixture BOTH still pass on the single-await version too — Record's
// own pre-existing, unrelated Record-time re-enumeration (the same
// fresh-devices re-check evaluateBoundPreflight always does right
// before deciding) happens to also block on the same leftover gate in
// this exact construction, so they are regression/mechanism pins for
// FR3, not negative controls — labeled as such here rather than
// overclaimed (same practice as the FR2 file's own labeling above).
// The "deferred A -> B -> A" fixture IS a genuine negative control: it
// FAILS on the single-await code (confirmed directly) because the B
// step's invalidation is real and the single await resolves before
// that invalidation's own chained continuation runs, so the stale,
// still-good snapshot rides through to a wrongful recording. It was
// also run against FR2 head 77af9bf0 itself before filing — see
// results/claude/capture-meeting-audio-hardening-fixround3-2026-12-14.md.

describe("attempt fence — a reassigned pendingDeviceProof is followed until stable (PR #884 FR3)", () => {
  it("a devicechange queued WHILE Record is already waiting on an earlier one is still followed before it proceeds", async () => {
    await mount();
    selectDevice("mic-a");
    await runTestAudioToCompletion();
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i);

    // Both devicechanges report the UNCHANGED default (mic-a) — they
    // exist purely to prove the timing of the wait, not to test any
    // particular invalidation outcome (that's covered elsewhere).
    world.defaultDeviceIdSequence = ["mic-a", "mic-a"];

    let release1;
    world.enumGateOnce = new Promise((r) => { release1 = r; });
    world.fireDeviceChange(); // queues P1; its own enumeration blocks on the gate

    el("meeting-record-btn").click();
    await flush(2); // past the click handler's synchronous prelude, into `await waitedOn` (= P1)

    expect(el("meeting-record-btn").disabled).toBe(true); // still mid-attempt
    expect(uploadBegun()).toBe(false);

    // A SECOND devicechange lands while Record is still awaiting the
    // first — reassigns pendingDeviceProof to a freshly chained promise
    // Record's original (captured) reference never sees.
    let release2;
    world.enumGateOnce = new Promise((r) => { release2 = r; });
    world.fireDeviceChange(); // queues P2 = P1.then(...); pendingDeviceProof is now P2

    release1();
    await flush(5); // P1 settles; the fixed code notices the reassignment and starts awaiting P2

    // P2's own enumeration is gated and has not been released yet: if
    // Record had only awaited P1 (the bug), it would already have
    // moved on by now (either recording or blocked on ITS OWN
    // unguarded re-check) — it has not, because it is still following
    // P2.
    expect(el("meeting-record-btn").disabled).toBe(true);
    expect(uploadBegun()).toBe(false);

    release2();
    await flush(10);

    // Nothing ever actually changed: the attempt completes normally.
    expect(uploadBegun()).toBe(true);
    await stopIfRecording();
  });

  it("a deferred A -> B -> A selection flick during the wait still latches the invalidation, not the picker's final value", async () => {
    await mount();
    selectDevice("mic-a");
    await runTestAudioToCompletion();
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i);

    let release1;
    world.enumGateOnce = new Promise((r) => { release1 = r; });
    world.fireDeviceChange(); // queues P1 (a no-op: default is unchanged), opens the window

    el("meeting-record-btn").click();
    await flush(2); // Record is now awaiting P1

    // Forced programmatically (the picker is frozen, same as the
    // existing "does not retarget its acquisition" fixture above) — a
    // deferred A -> B -> A: both flicks queue their own revalidation,
    // chained behind P1, BEFORE either Record or P1 has settled.
    const sel = el("meeting-device");
    sel.value = "mic-b";
    sel.dispatchEvent(new Event("change", { bubbles: true })); // queues revalidate("mic-b")
    sel.value = "mic-a";
    sel.dispatchEvent(new Event("change", { bubbles: true })); // queues revalidate("mic-a"), chained after it

    release1();
    await flush(15); // P1, then revalidate("mic-b"), then revalidate("mic-a") all settle

    expectRecordBlocked();
    // Blocked via the latched invalidation (the B step), not a level
    // block — a fresh test is required even though the picker is back
    // on A and A's own original result was good.
    expect(el("meeting-status").textContent).toMatch(/test audio/i);
    await stopIfRecording();
  });

  it("dispose() during the pendingDeviceProof wait leaves no trace: no upload, no recorder, quiet cleanup", async () => {
    await mount();
    selectDevice("mic-a");
    await runTestAudioToCompletion();

    let release;
    world.enumGateOnce = new Promise((r) => { release = r; });
    world.fireDeviceChange(); // queues a proof that will not settle until released

    const recordersBefore = FakeRecorder.instances.length;
    const gumCallsBefore = world.gumCalls.length; // Test audio above already made its own call
    el("meeting-record-btn").click();
    await flush(2); // Record is now awaiting the gated proof, before any getUserMedia call

    handle.dispose(); // torn down mid-wait, same as a tab switch away from Meeting mode
    release();
    await flush(10);

    expect(uploadBegun()).toBe(false);
    expect(FakeRecorder.instances.length).toBe(recordersBefore); // no recorder was ever created
    expect(world.gumCalls.length).toBe(gumCallsBefore); // this attempt never reached getUserMedia
    handle = null; // already disposed; afterEach must not dispose it again
  });
});

// --- the second-await window: the snapshot can still go stale (PR #884 FR4) -
//
// FR3 closed the FIRST await's reassignment race (pendingDeviceProof
// followed until stable). The residual: after that wait, Record
// snapshots attemptBound/attemptInvalidated ONCE and then awaits its OWN
// listCurrentDevices() enumeration — a SECOND await the snapshot does
// not survive. A devicechange that invalidates the binding and then
// (per the product's own "switching back does not resurrect it" rule)
// reverts to looking fine, entirely during that second await, latches
// testResultInvalidated live while this attempt's stale snapshot still
// says "not invalidated." The freshly-fetched `devices` list alone does
// not carry that latched state — it just reports whatever the default
// currently resolves to, which by the time Record's own gated
// enumeration is released looks exactly as it did before anything
// happened.
//
// Negative control: run directly against FR3 head `fd615356` (reverting
// just the new boundTestResult/testResultInvalidated re-check below) —
// FAILS there (uploadBegun() is true; Record proceeds on the stale
// snapshot) — verified before filing FR4; see
// results/claude/capture-meeting-audio-hardening-fixround4-2026-12-14.md.

describe("attempt fence — the second-await window does not ride a snapshot the live binding has since invalidated (PR #884 FR4)", () => {
  it("a devicechange that invalidates and then reverts WHILE Record's own enumeration is gated is not ignored by the stale snapshot", async () => {
    await mount();
    // Selection stays "System default"; proof resolves to mic-a (good tone).
    await runTestAudioToCompletion();
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i);

    let release;
    world.enumGateOnce = new Promise((r) => { release = r; });
    el("meeting-record-btn").click();
    await flush(2); // past the (already-resolved) first wait and the snapshot, into Record's OWN listCurrentDevices() — now gated, before any getUserMedia call

    expect(uploadBegun()).toBe(false);

    // The default moves to mic-b AND a devicechange fires WHILE Record's
    // own enumeration sits gated open. That devicechange's own
    // revalidation runs its OWN, separate (ungated — enumGateOnce was
    // already consumed by Record's call) enumeration, sees the real
    // mismatch, and invalidates the live binding.
    world.defaultDeviceId = "mic-b";
    world.fireDeviceChange();
    await flush(5); // the devicechange's own revalidation settles and invalidates

    // Revert before Record's gate is released: the default moves back to
    // mic-a and a second devicechange fires. onDeviceChange short-
    // circuits on the now-null boundTestResult (switching back does not
    // resurrect an invalidated result) — the live state stays latched.
    world.defaultDeviceId = "mic-a";
    world.fireDeviceChange();
    await flush(5);

    // Release Record's own gated enumeration: the devices list it gets
    // back reflects the REVERTED, fine-looking state (default is mic-a
    // again) — no sign of a problem in the fresh data itself. Only the
    // live, latched testResultInvalidated flag (not the stale snapshot
    // this attempt took before any of this happened) carries the truth.
    release();
    await flush(10);

    expect(uploadBegun()).toBe(false);
    expectRecordBlocked();
    expect(el("meeting-status").textContent).toMatch(/microphone|test audio/i);
  });

  // The required positive control: an attempt with no racing
  // invalidation at all must still complete normally — the new
  // boundTestResult/testResultInvalidated re-check above must not block
  // (or otherwise interfere with) a clean run.
  it("a clean Record click with no racing devicechange is not blocked by the new second-await check", async () => {
    await mount();
    await runTestAudioToCompletion();
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i);

    await clickRecord();

    expect(uploadBegun()).toBe(true);
    await stopIfRecording();
  });
});

// --- the queued-proof identity window: a second-await re-check alone --------
// is not enough (PR #884 FR5)
//
// FR4 added a re-check of boundTestResult/testResultInvalidated AFTER
// Record's own listCurrentDevices() enumeration — but a devicechange can
// QUEUE a new revalidation onto pendingDeviceProof during that very
// enumeration without SETTLING it before the enumeration resolves:
// queueDeviceProof reassigns the module's pendingDeviceProof variable to
// a freshly chained promise the instant it is called, synchronously,
// regardless of whether the chained function has run yet. Until that
// queued revalidation actually settles, boundTestResult/
// testResultInvalidated are untouched, so FR4's re-check sees no
// difference and lets the stale snapshot ride through. The fix: also
// compare pendingDeviceProof's own identity against the value this
// attempt stably waited on — a change there means a proof is in flight
// whose outcome this snapshot cannot reflect, so abort on that alone.
//
// Negative control: run directly against FR4 head `5aa28253` (reverting
// just the `pendingDeviceProof !== waitedOn` clause below) — FAILS there
// (uploadBegun() is true; Record proceeds on the stale snapshot while the
// queued proof is still unresolved) — verified before filing FR5; see
// results/claude/capture-meeting-audio-hardening-fixround5-2026-12-14.md.

describe("attempt fence — a queued-but-unresolved proof aborts the attempt even though the snapshot itself is unchanged (PR #884 FR5)", () => {
  it("a devicechange that QUEUES a new revalidation while Record's own enumeration is gated aborts, even though neither has resolved and nothing actually changed", async () => {
    await mount();
    // Selection stays "System default"; proof resolves to mic-a (good tone).
    await runTestAudioToCompletion();
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i);

    let releaseRecordEnum;
    world.enumGateOnce = new Promise((r) => { releaseRecordEnum = r; });
    el("meeting-record-btn").click();
    await flush(2); // past the (already-resolved) first wait and the snapshot, into Record's OWN listCurrentDevices() — now gated, before any getUserMedia call

    expect(uploadBegun()).toBe(false);

    // A devicechange fires WHILE Record's own enumeration sits gated
    // open. queueDeviceProof reassigns `pendingDeviceProof` to a freshly
    // chained promise SYNCHRONOUSLY, the instant this call runs — gate
    // its own (separate) enumeration too, so that reassignment lands
    // without the devicechange's own revalidation ever resolving before
    // Record's own gate below is released: boundTestResult and
    // testResultInvalidated genuinely never change in this fixture.
    let releaseDeviceChangeEnum;
    world.enumGateOnce = new Promise((r) => { releaseDeviceChangeEnum = r; });
    world.fireDeviceChange();
    await flush(2); // the devicechange's own revalidation starts and sits on its own gate, unresolved

    // Release ONLY Record's own gated enumeration: it resolves with a
    // fresh, unchanged-looking devices list, and boundTestResult /
    // testResultInvalidated are still exactly what they were at the
    // snapshot — the FR4 re-check alone would see no difference here.
    releaseRecordEnum();
    await flush(5);

    // The promise-identity check catches it anyway.
    expect(uploadBegun()).toBe(false);
    expectRecordBlocked();

    releaseDeviceChangeEnum(); // let the queued revalidation finish before afterEach tears down
    await flush(10);
  });
});

// --- communications-alias self-match: an alias role is never provable -------
// as a concrete physical endpoint (PR #884 FR5)
//
// proveBoundDevice's non-default-class branch used to compare the bound
// result's selection against the current selection as RAW strings — an
// explicit "communications" selection (a role alias, same category as
// "default", but not excluded by isDefaultDeviceSelection) therefore
// self-matched against itself ("communications" === "communications")
// with no concrete evidence on either side, and the acquired-identity
// check downstream degraded that alias-only resolved identity to
// "unenforced" rather than failing closed. Either bug alone reopens the
// P1 this whole fix round exists to close: a tested-looking recording
// that is not actually tied to any physical microphone.
//
// Negative control: run directly against FR4 head `5aa28253` (reverting
// the proveBoundDevice normalization and the verifyAcquiredTrackIdentity
// alias-only fail-closed clause) — FAILS there (Record proceeds: an
// acquisition is attempted and the upload begins) — verified before
// filing FR5; see
// results/claude/capture-meeting-audio-hardening-fixround5-2026-12-14.md.

describe("communications-alias self-match — the FR5 P1 residual", () => {
  it("a tested 'communications' selection with alias readback and absent group never authorizes recording, even across a silent role remap", async () => {
    world.includeCommunicationsAlias = true;
    await mount();

    selectDevice("communications");
    await runTestAudioToCompletion();
    // The test itself still reports success: it measured real samples
    // off the physical device the role currently maps to. The bug is
    // entirely in what that result is allowed to authorize afterward.
    expect(el("test-audio-status").textContent).toMatch(/audio captured/i);

    const gumBefore = world.gumCalls.length;
    await clickRecord();
    // Never provable: the alias readback carries no concrete evidence
    // and the role carries no groupId either — Record must refuse to
    // treat "communications" == "communications" as proof of anything,
    // not ride it through as an unenforced, pristine-path acquisition.
    expect(world.gumCalls.length).toBe(gumBefore); // never even attempted acquisition
    expectRecordBlocked();
    expect(el("meeting-status").textContent).toMatch(/select your microphone by name/i);

    // The role silently remaps to a different physical endpoint — the
    // same alias-only test result must still refuse to authorize it.
    // This was never a question of WHICH device answers underneath the
    // role; an alias role can never stand in for a provable physical
    // identity in the first place.
    world.commsDeviceId = "mic-b";
    await clickRecord();
    expect(world.gumCalls.length).toBe(gumBefore);
    expectRecordBlocked();
    expect(el("meeting-status").textContent).toMatch(/select your microphone by name/i);
  });
});
