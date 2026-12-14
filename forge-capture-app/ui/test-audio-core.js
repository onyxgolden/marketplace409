// FORGE Capture — Test audio core (ui/test-audio-core.js).
//
// Framework-neutral, DOM-free logic for the "Test audio" confirmation
// action: record ~5 seconds through the EXACT same getUserMedia path
// meeting mode uses (same selected microphone), measure real peak/RMS
// levels from the live samples, and refuse to call a silent clip a pass.
// Runs unmodified under vitest (node) and in the Tauri webview, same split
// as meeting-core.js / record-core.js.
//
// Why this exists: meeting mode's MediaRecorder bytes are opus-encoded —
// decoding compressed audio back into samples just to prove "is anything
// coming in" would be a second codec path to trust. Instead this module taps
// the SAME MediaStream with a Web Audio AnalyserNode running alongside the
// recorder, so the levels and the live waveform are both read straight off
// the hardware, sample by sample, while MediaRecorder independently encodes
// the bytes that get saved to disk. Nothing here assumes a level — every
// number comes from a `getFloatTimeDomainData` read.
//
// The waveform shown to the user and the pass/fail verdict are computed
// from the exact same per-tick sample buffers (see `tick()` in
// TestAudioSession and `aggregateLevels` below) — there is no separate
// "decorative" animation path.

import {
  pickAudioMime,
  describeRecordingError,
  computeLevels,
  aggregateLevels,
  amplitudeToDbfs,
  finiteDbfs,
  audioVerdict,
  SILENCE_PEAK_AMPLITUDE,
  SILENCE_RMS_AMPLITUDE,
} from "./meeting-core.js";

// Level-measurement primitives moved to meeting-core.js (2026-12-13
// hardening) since meeting recording now needs them too, for the same
// reason test audio always did: never guess a level, measure it. Re-
// exported here unchanged so every existing caller/test keeps working.
export {
  pickAudioMime,
  describeRecordingError,
  computeLevels,
  aggregateLevels,
  amplitudeToDbfs,
  finiteDbfs,
  audioVerdict,
  SILENCE_PEAK_AMPLITUDE,
  SILENCE_RMS_AMPLITUDE,
};

/// Target clip length. "About 5 seconds" per the brief — long enough to
/// catch a word or two, short enough to never feel like a real recording.
export const TEST_AUDIO_DURATION_MS = 5000;
/// How often the live level/waveform sample is read. 100ms gives a visibly
/// smooth wave without flooding onEvent.
export const TEST_AUDIO_TICK_MS = 100;
/// AnalyserNode window size (samples). Small enough to stay responsive,
/// large enough to give `computeLevels` a real window to measure.
export const TEST_AUDIO_FFT_SIZE = 1024;
/// Never hang the UI waiting for a misbehaving MediaRecorder to flush.
export const TEST_AUDIO_STOP_TIMEOUT_MS = 5000;

export const TEST_AUDIO_STATES = Object.freeze([
  "idle",
  "starting",
  "recording",
  "stopping",
  "saved",
  "failed",
  "cancelled",
]);

function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

// --- session state machine ---------------------------------------------

export class TestAudioSession {
  /**
   * @param {object} deps
   * @param {(cmd: string, args: object) => Promise<any>} deps.invoke
   * @param {object} [deps.mediaDevices]
   * @param {Function} [deps.MediaRecorderImpl]
   * @param {Function} [deps.AudioContextImpl]
   * @param {(evt: object) => void} [deps.onEvent]
   * @param {number} [deps.durationMs]
   * @param {number} [deps.tickMs]
   * @param {number} [deps.fftSize]
   */
  constructor({
    invoke,
    mediaDevices,
    MediaRecorderImpl,
    AudioContextImpl,
    onEvent,
    durationMs,
    tickMs,
    fftSize,
  } = {}) {
    if (typeof invoke !== "function") throw new Error("invoke is required");
    this.invoke = invoke;
    this.mediaDevices =
      mediaDevices ||
      (typeof navigator !== "undefined" ? navigator.mediaDevices : null) ||
      null;
    this.MediaRecorderImpl =
      MediaRecorderImpl ||
      (typeof MediaRecorder !== "undefined" ? MediaRecorder : null) ||
      null;
    this.AudioContextImpl =
      AudioContextImpl ||
      (typeof AudioContext !== "undefined" ? AudioContext : null) ||
      null;
    this.onEvent = onEvent || (() => {});
    this.durationMs = durationMs || TEST_AUDIO_DURATION_MS;
    this.tickMs = tickMs || TEST_AUDIO_TICK_MS;
    this.fftSize = fftSize || TEST_AUDIO_FFT_SIZE;
    this.reset();
  }

  reset() {
    this.stopTick();
    this.stopDeadline();
    // Bumped here and by cancel()/dispose() - every async continuation
    // (start()'s getUserMedia await, stop()'s flush/save awaits) captures
    // its own generation at the point it began and checks it against
    // this.generation after every await, so a cancel/dispose/new-start
    // that happens while one is in flight makes it a no-op on resume
    // instead of mutating state (or saving a clip) out from under a
    // session the caller already considers over.
    this.generation = (this.generation ?? 0) + 1;
    this.state = "idle";
    this.reason = null;
    this.mime = null;
    this.stream = null;
    this.recorder = null;
    this.audioCtx = null;
    this.analyser = null;
    this.chunks = [];
    this.appendChain = Promise.resolve();
    this.appendError = null;
    this.tickLevels = [];
    this.lastWaveform = null;
    this.deviceLabel = "";
    // Device identity of the current attempt (PR #884 fix round 1):
    // `deviceId` is the selection the caller asked for ("" = system
    // default); `actualDeviceId`/`actualGroupId` are read back from
    // the acquired stream's track, so a saved result can be bound to
    // the physical microphone it measured even when the selection was
    // the movable system default. Null when the track reports no
    // settings — the preflight proof treats that as unprovable for a
    // default selection and fails closed.
    this.deviceId = "";
    this.actualDeviceId = null;
    this.actualGroupId = null;
    this.actualDeviceLabel = "";
    this.startedAt = 0;
    this.result = null; // { path, fileName, peak, rms, captured, text, requestedDeviceId, actualDeviceId, actualGroupId, deviceLabel }
  }

  get active() {
    return ["starting", "recording", "stopping"].includes(this.state);
  }

  emit(extra = {}) {
    this.onEvent({
      state: this.state,
      reason: this.reason,
      elapsedMs: this.startedAt ? Date.now() - this.startedAt : 0,
      waveform: this.lastWaveform,
      result: this.result,
      ...extra,
    });
  }

  /** Start recording + metering from the selected microphone; auto-stops and saves after durationMs. */
  async start({ deviceId = "", deviceLabel = "" } = {}) {
    if (!["idle", "failed", "cancelled", "saved"].includes(this.state)) {
      throw new Error(`cannot start from state ${this.state}`);
    }
    if (!this.MediaRecorderImpl) throw new Error("audio recording is not supported here");
    if (!this.mediaDevices || typeof this.mediaDevices.getUserMedia !== "function") {
      throw new Error("microphone access is not available");
    }
    if (!this.AudioContextImpl) throw new Error("live level metering is not supported here");
    this.reset();
    const gen = this.generation;
    this.state = "starting";
    this.deviceId = deviceId;
    this.deviceLabel = deviceLabel || (deviceId ? "Selected microphone" : "System default");
    this.emit();
    try {
      this.mime = pickAudioMime((m) => this.MediaRecorderImpl.isTypeSupported(m));
      if (!this.mime) throw new Error("this browser cannot record audio in a supported format");
      // Same constraint shape as meeting mode: the exact selected device,
      // not a hint — the test must exercise the identical input path.
      const constraints = deviceId
        ? { audio: { deviceId: { exact: deviceId } } }
        : { audio: true };
      // The only await in start() - the permission prompt can sit open for
      // an arbitrarily long time, during which cancel()/dispose() (or a
      // fresh start()) may already have ended this attempt. Resolve into a
      // LOCAL variable first, never straight into this.stream: if the
      // generation has moved on, this.stream may already belong to a
      // different attempt (or have been nulled by cancel/dispose/reset),
      // and assigning the late stream there would hand an unmanaged,
      // never-stopped microphone stream to whatever runs next.
      const stream = await this.mediaDevices.getUserMedia(constraints);
      if (gen !== this.generation) {
        for (const track of stream.getTracks()) {
          try {
            track.stop();
          } catch {
            /* best effort */
          }
        }
        return;
      }
      this.stream = stream;
      // Bind this attempt to the physical device the stream actually
      // came from. For an exact-device constraint this confirms the
      // selection; for "system default" it is the ONLY record of which
      // microphone the default named at test time — the preflight
      // proof compares it against what the default names at Record
      // time, so a default that moved underneath the app cannot ride
      // this test's verdict.
      const track =
        (typeof stream.getAudioTracks === "function" ? stream.getAudioTracks()[0] : null) ||
        stream.getTracks()[0] ||
        null;
      let settings = {};
      try {
        settings =
          (track && typeof track.getSettings === "function" && track.getSettings()) || {};
      } catch {
        settings = {};
      }
      this.actualDeviceId = settings.deviceId || null;
      this.actualGroupId = settings.groupId || null;
      this.actualDeviceLabel = (track && track.label) || "";
      this.audioCtx = new this.AudioContextImpl();
      const source = this.audioCtx.createMediaStreamSource(this.stream);
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = this.fftSize;
      source.connect(this.analyser);
      this.recorder = new this.MediaRecorderImpl(this.stream, { mimeType: this.mime });
      // ChatGPT re-review P1: these callbacks are registered once per
      // recorder and fire on the browser's own schedule, not this
      // session's - a cancelled attempt's recorder can still deliver a
      // late dataavailable/error event after a brand-new attempt has
      // already started (reset() gave it a fresh chunks/appendChain).
      // Closing over `gen` here and checking it inside onChunk/
      // onRecorderError is what actually stops a stale attempt's bytes
      // or error from landing in a newer attempt's buffer/state - the
      // start()/stop() continuation guards alone don't reach these,
      // since they're event callbacks, not awaited continuations.
      this.recorder.ondataavailable = (e) => this.onChunk(gen, e && e.data);
      this.recorder.onerror = (e) => this.onRecorderError(gen, e);
      this.recorder.start();
      this.startedAt = Date.now();
      this.state = "recording";
      this.emit();
      this.startTick();
      this.deadline = setTimeout(() => {
        this.stop().catch((err) => this.fail(err));
      }, this.durationMs);
    } catch (err) {
      if (gen !== this.generation) return; // a stale attempt's own failure must never overwrite newer state
      await this.cleanupAfterFailedStart();
      this.state = "failed";
      this.reason = describeRecordingError(err);
      this.emit();
      throw err;
    }
  }

  /** One AnalyserNode read: feeds both the live waveform and the final verdict. */
  tick() {
    if (!this.analyser) return;
    const buf = new Float32Array(this.analyser.fftSize);
    this.analyser.getFloatTimeDomainData(buf);
    const levels = computeLevels(buf);
    this.tickLevels.push(levels);
    this.lastWaveform = Array.from(buf);
    this.emit({ tickLevels: levels });
  }

  startTick() {
    this.stopTick();
    this.tickTimer = setInterval(() => this.tick(), this.tickMs);
  }

  stopTick() {
    if (this.tickTimer !== null && this.tickTimer !== undefined) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  stopDeadline() {
    if (this.deadline !== null && this.deadline !== undefined) {
      clearTimeout(this.deadline);
      this.deadline = null;
    }
  }

  onChunk(gen, blob) {
    // A stale attempt's recorder firing this after cancel()/dispose()/a
    // new start() must never touch the CURRENT attempt's chunks/chain -
    // see the comment where this handler is installed in start().
    if (gen !== this.generation) return;
    if (!blob || blob.size === 0) return;
    this.appendChain = this.appendChain.then(async () => {
      try {
        const buf = await blob.arrayBuffer();
        if (gen !== this.generation) return; // generation could move on while this await was in flight too
        this.chunks.push(new Uint8Array(buf));
      } catch (err) {
        if (gen !== this.generation) return;
        // A rejected arrayBuffer() must never propagate out through
        // appendChain - stopRecorderAndFlush()/stop() await this chain,
        // and an unhandled rejection there would escape stop() entirely
        // (no catch around that await) instead of failing the test
        // cleanly. Record it; stop() checks appendError and fails the
        // test for a known reason instead of saving a partial clip.
        this.appendError = this.appendError || err;
      }
    });
  }

  onRecorderError(gen, e) {
    if (gen !== this.generation) return; // see onChunk's comment
    if (this.state !== "recording") return;
    this.fail(new Error(describeRecordingError((e && e.error) || e)));
  }

  stopRecorder() {
    const rec = this.recorder;
    this.recorder = null;
    if (rec && rec.state && rec.state !== "inactive") {
      rec.stop();
    }
  }

  stopTracks() {
    const stream = this.stream;
    this.stream = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          /* best effort */
        }
      }
    }
  }

  closeAudioCtx() {
    const ctx = this.audioCtx;
    this.audioCtx = null;
    this.analyser = null;
    if (ctx && typeof ctx.close === "function") {
      try {
        ctx.close();
      } catch {
        /* best effort */
      }
    }
  }

  /** Stop the recorder, wait for the final chunk, flush the append chain.
   * Resolves { timedOut } - timedOut distinguishes "the recorder never
   * confirmed onstop" from a clean stop, so the caller can treat a timeout
   * as a failed/truncated test instead of a complete one (MediaRecorder
   * commonly emits its last dataavailable right on stop, so a clip whose
   * stop was never actually observed cannot be trusted as complete). */
  stopRecorderAndFlush() {
    const rec = this.recorder;
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      const finish = (timedOut) => {
        if (done) return;
        done = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        resolve(timedOut);
      };
      if (!rec) {
        finish(false);
        return;
      }
      const prevOnStop = rec.onstop;
      rec.onstop = (e) => {
        try {
          if (typeof prevOnStop === "function") prevOnStop.call(rec, e);
        } finally {
          finish(false);
        }
      };
      timer = setTimeout(() => finish(true), TEST_AUDIO_STOP_TIMEOUT_MS);
      try {
        this.stopRecorder();
      } catch {
        finish(false);
      }
    }).then(async (timedOut) => {
      await this.appendChain;
      return timedOut;
    });
  }

  async cleanupAfterFailedStart() {
    try {
      this.stopRecorder();
    } catch {
      /* best effort */
    }
    this.stopTracks();
    this.closeAudioCtx();
  }

  async fail(err) {
    this.stopTick();
    this.stopDeadline();
    try {
      this.stopRecorder();
    } catch {
      /* best effort */
    }
    this.stopTracks();
    this.closeAudioCtx();
    this.state = "failed";
    this.reason = describeRecordingError(err);
    this.emit();
  }

  /** Stop recording, measure the whole clip, save it, and report the verdict. */
  async stop() {
    if (this.state !== "recording") return;
    const gen = this.generation;
    this.stopTick();
    this.stopDeadline();
    this.state = "stopping";
    this.emit();
    const timedOut = await this.stopRecorderAndFlush();
    // A cancel()/dispose() (or a brand-new start()) that landed while the
    // line above was in flight already owns this session's state - this
    // continuation must never save a clip, overwrite "cancelled", or emit
    // a stale result on top of it.
    if (gen !== this.generation) return;
    this.stopTracks();
    this.closeAudioCtx();
    if (timedOut) {
      // The recorder's own onstop never fired - MediaRecorder commonly
      // emits its last chunk right on stop, so a clip whose stop was
      // never actually confirmed cannot be trusted as complete. Fail
      // rather than save a possibly-truncated clip as if it were a
      // passing test.
      this.state = "failed";
      this.reason = "the recorder did not confirm stopping in time";
      this.emit();
      return;
    }
    if (this.appendError) {
      this.state = "failed";
      this.reason = String((this.appendError && this.appendError.message) || this.appendError);
      this.emit();
      return;
    }
    const bytes = concatBytes(this.chunks);
    const aggregate = aggregateLevels(this.tickLevels);
    const verdict = audioVerdict(aggregate);
    if (bytes.length === 0) {
      this.state = "failed";
      this.reason = "no audio bytes were recorded";
      this.emit();
      return;
    }
    try {
      const res = await this.invoke("test_audio_save", {
        dto: {
          bytes: Array.from(bytes),
          mime: this.mime,
          deviceLabel: this.deviceLabel,
          peakDbfs: finiteDbfs(aggregate.peak),
          rmsDbfs: finiteDbfs(aggregate.rms),
          captured: verdict.captured,
        },
      });
      // Defined semantics for "can an already-started save be cancelled":
      // the write to disk, once invoke() has fired, runs to completion -
      // there is no cheap abort for the Tauri IPC call. What cancel()/
      // dispose() guarantees is narrower and sufficient: this session
      // never reports that save as a success (or failure) once the user
      // has already moved on. A stale generation here means exactly
      // that happened, so the result is discarded rather than applied.
      if (gen !== this.generation) return;
      this.result = {
        path: res && res.path,
        fileName: res && res.fileName,
        peak: aggregate.peak,
        rms: aggregate.rms,
        captured: verdict.captured,
        text: verdict.text,
        // Device identity this verdict was measured on (see start()):
        // the requested selection plus the track-reported physical
        // device. The meeting preflight binds on these and refuses to
        // let the verdict authorize any other input.
        requestedDeviceId: this.deviceId,
        actualDeviceId: this.actualDeviceId,
        actualGroupId: this.actualGroupId,
        deviceLabel: this.deviceLabel,
      };
      this.state = "saved";
      this.emit();
    } catch (err) {
      if (gen !== this.generation) return;
      this.state = "failed";
      this.reason = String((err && err.message) || err);
      this.emit();
    }
  }

  /** Abort a live test without saving anything. */
  cancel() {
    if (!this.active) return;
    // Invalidates any in-flight start()/stop() continuation immediately -
    // see reset()'s comment. Done BEFORE touching tick/deadline/recorder
    // so a continuation that checks generation right after this call
    // (e.g. one already past its own await, about to run) sees the bump.
    this.generation = (this.generation ?? 0) + 1;
    this.stopTick();
    this.stopDeadline();
    try {
      this.stopRecorder();
    } catch {
      /* best effort */
    }
    this.stopTracks();
    this.closeAudioCtx();
    this.state = "cancelled";
    this.reason = null;
    this.emit();
  }

  /** Tear down for good (e.g. component unmount). No further event is ever
   * emitted by this instance after this call - any async work already in
   * flight becomes a no-op on resume via the generation check. */
  dispose() {
    this.generation = (this.generation ?? 0) + 1;
    this.onEvent = () => {}; // belt-and-suspenders: even a same-generation straggler emits nowhere
    this.stopTick();
    this.stopDeadline();
    try {
      this.stopRecorder();
    } catch {
      /* best effort */
    }
    this.stopTracks();
    this.closeAudioCtx();
  }
}
