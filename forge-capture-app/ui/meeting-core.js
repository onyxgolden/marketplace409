// FORGE Capture — Meeting mode core (ui/meeting-core.js).
//
// Framework-neutral, DOM-free logic for Meeting mode. Runs unmodified
// under vitest (node) and in the Tauri webview; the DOM (tab panel,
// timer, transcript view) lives in meeting.js. This module owns:
//   - transcript helpers (timestamps, text, search) — mirrors of
//     core/src/meeting.rs, pinned by tests on both sides
//   - audio mime selection
//   - the MeetingSession state machine:
//     idle → starting → recording → stopping → queued → processing →
//     importing → imported (or failed / cancelled)
//
// Transport is the same LOCAL spool contract as AI Edit (see
// forge-capture-app/docs/meeting-mode.md): the backend writes the audio
// file and a `transcribe` job.json into the ai-spool; an external runner
// (local Whisper, Koe Jr's lane) drops result.json back. Capture itself
// never touches the network and never transcribes.
//
// Crash safety: chunks stream to the backend AS THEY ARE RECORDED
// (meeting_upload_begin at record start, meeting_upload_append per
// MediaRecorder timeslice), so a crash mid-recording leaves a
// recoverable `.meeting.part` file that `meeting_recover` finalizes on
// the next launch.

export const MEETING_POLL_MS = 2000;
// How long a job may sit queued/processing before we tell the user the
// honest truth: no runner has picked it up yet.
export const MEETING_RUNNER_HINT_MS = 10000;
// MediaRecorder timeslice: one chunk per second streams to the backend.
export const MEETING_RECORD_TIMESLICE_MS = 1000;
// Declared capacity for a streaming upload (8 h at 128 kbit/s ≈ 460 MB,
// rounded up). The true byte count is reported at finish; the backend
// validates it against the bytes actually received.
export const MEETING_STREAM_CAP_BYTES = 512 * 1024 * 1024;
// Never hang the UI waiting for a misbehaving MediaRecorder.
export const MEETING_STOP_TIMEOUT_MS = 5000;

// --- level measurement ------------------------------------------------------
//
// Moved here from test-audio-core.js (which re-exports these) because the
// 2026-12-13 hardening defect lives in the recording path these same
// primitives now also drive: a quiet desk meeting recorded fine, streamed
// fine, and STILL came back with an empty transcript (2026-11-06) because
// nothing ever measured what actually reached the encoder. Linear
// amplitude thresholds (samples are in [-1, 1]); chosen so normal room
// noise / mic self-noise reads as silence while speech at a normal
// distance from the mic reads as captured.

export const SILENCE_PEAK_AMPLITUDE = 0.02; // ~ -34 dBFS
export const SILENCE_RMS_AMPLITUDE = 0.006; // ~ -44 dBFS

/// Floor used when clamping dB for display/transport — true silence is
/// -Infinity dBFS, which neither JSON nor a human needs to see.
const DB_FLOOR = -120;

/// Peak (max absolute sample) and RMS (root-mean-square) of one sample
/// window. The only inputs this function trusts are the samples themselves.
export function computeLevels(samples) {
  let peak = 0;
  let sumSquares = 0;
  const n = samples.length;
  for (let i = 0; i < n; i += 1) {
    const v = samples[i];
    const abs = Math.abs(v);
    if (abs > peak) peak = abs;
    sumSquares += v * v;
  }
  const rms = n > 0 ? Math.sqrt(sumSquares / n) : 0;
  return { peak, rms };
}

/// Combine every tick's { peak, rms } into one clip-level verdict: the max
/// peak seen (catches a short burst of speech) and the power-average RMS
/// across ticks (a fair "how loud overall" figure that isn't skewed by one
/// tick's window size).
export function aggregateLevels(ticks) {
  if (!ticks || ticks.length === 0) return { peak: 0, rms: 0 };
  let peak = 0;
  let sumSquares = 0;
  for (const t of ticks) {
    if (t.peak > peak) peak = t.peak;
    sumSquares += t.rms * t.rms;
  }
  return { peak, rms: Math.sqrt(sumSquares / ticks.length) };
}

/// Linear amplitude -> dBFS. 0 amplitude is -Infinity, not clamped here —
/// callers that need a finite number for display or transport clamp it
/// themselves (see `formatDbfs` / `finiteDbfs`), so the raw math stays
/// honest about true silence.
export function amplitudeToDbfs(amplitude) {
  const a = Math.abs(amplitude);
  if (a <= 0) return -Infinity;
  return 20 * Math.log10(a);
}

/// Clamp to a finite floor for JSON transport (JSON has no Infinity/NaN).
export function finiteDbfs(amplitude) {
  const db = amplitudeToDbfs(amplitude);
  return Number.isFinite(db) ? Math.max(db, DB_FLOOR) : DB_FLOOR;
}

function formatDbfs(amplitude) {
  const db = finiteDbfs(amplitude);
  return `${db.toFixed(1)} dBFS`;
}

/// Plain-words verdict from measured levels. A silent clip (both peak and
/// RMS under their thresholds) FAILS — this is the one function that
/// decides pass/fail, and it never special-cases "well it was probably
/// fine": the levels are what they measured, nothing more.
export function audioVerdict({ peak, rms }) {
  const captured = peak >= SILENCE_PEAK_AMPLITUDE || rms >= SILENCE_RMS_AMPLITUDE;
  const peakText = formatDbfs(peak);
  const rmsText = formatDbfs(rms);
  if (captured) {
    return {
      captured: true,
      text: `Audio captured — peak ${peakText}, average ${rmsText}.`,
    };
  }
  return {
    captured: false,
    text: `No audio detected — this looks like silence (peak ${peakText}, average ${rmsText}). Check the selected microphone and try again.`,
  };
}

// --- live level quality + automatic gain (speech-level normalization) ------
//
// The 2026-11-06 defect recording (`meeting-2026-11-06t20-48-51z.webm`,
// 121.38s) measured peak 0.22 but RMS only 0.0012 — a single transient
// spike (a click/bump) made `audioVerdict`'s OR-based peak-or-rms check
// above call it "captured," while the actual sustained speech energy was
// far too quiet for Whisper to recognize as speech at all (confirmed:
// empty transcript). That is exactly why `classifyLevel` below is RMS-only
// for the "is this going to transcribe" question — peak alone is fooled by
// one loud moment in an otherwise inaudible recording. `audioVerdict`
// itself is left untouched (same thresholds, same text) since it answers a
// different, narrower question for the ~5s test-audio clip: "did anything
// at all reach the recorder."

/// Upper boundary of the "quiet" tier - above the silence floor but still
/// below where Whisper reliably hears speech. RMS-only, see above.
export const QUIET_RMS_AMPLITUDE = 0.02; // ~ -34 dBFS

export function classifyLevel({ rms }) {
  if (rms < SILENCE_RMS_AMPLITUDE) return "silent";
  if (rms < QUIET_RMS_AMPLITUDE) return "quiet";
  return "good";
}

/// Plain-words, always-has-something-to-say live verdict shown while a
/// meeting is recording. Unlike `audioVerdict` there is no pass/fail here,
/// only an honest description of what the raw (pre-gain) mic is giving the
/// gain stage to work with.
export function liveLevelText(levels) {
  const quality = classifyLevel(levels);
  if (quality === "silent") {
    return "No audio detected — check the selected microphone.";
  }
  if (quality === "quiet") {
    return "Too quiet — move closer to the mic or raise its input volume. Boosting automatically, but louder at the source transcribes better.";
  }
  return "Level looks good.";
}

/// Target RMS amplitude after gain - inside Whisper's usable range for
/// speech (~-16.5 dBFS), comfortably above the quiet tier, short of 0 dBFS
/// so normal pitch/volume variation during speech doesn't push the
/// compressor hard.
export const AGC_TARGET_RMS_AMPLITUDE = 0.15;
/// Never attenuate — a desk mic that's already loud enough doesn't need
/// "fixing," and the DynamicsCompressor in the signal path (see
/// `MeetingSession.startRecording`) is the safety net against clipping,
/// not a lower gain bound.
export const AGC_MIN_GAIN = 1;
/// +26 dB ceiling. The 2026-11-06 defect's RMS (0.0012, ~ -58.4 dBFS) is
/// extreme; the per-tick window during actual speech moments reads
/// louder than that whole-clip average (long silent stretches pull the
/// average down), but rescuing even the worst real case seen on this
/// machine needs a wide ceiling. Higher would start amplifying mic
/// self-noise/room hiss into something louder than the speech it's meant
/// to rescue.
export const AGC_MAX_GAIN = 20;
/// How far gain moves toward a HIGHER target each tick (the signal got
/// quieter). Deliberately slow: proven against a real 130-second loud
/// recording on this machine with natural pauses between sentences - a
/// symmetric 0.25 let gain climb far enough during a pause that the next
/// spoken word clipped (1.76% of samples in that file). Climbing slowly
/// means a brief pause barely moves gain before real speech resumes.
export const AGC_RISE_SMOOTHING = 0.05;
/// How far gain moves toward a LOWER target each tick (the signal got
/// louder). Fast, on purpose - the moment real speech returns after a
/// quiet stretch, gain must come back down before encoding that word, not
/// several ticks later. Asymmetric attack/release is standard AGC/limiter
/// design; here it's phrased in terms of gain (inverse of signal level),
/// so "signal got louder" is "gain falls fast."
export const AGC_FALL_SMOOTHING = 0.9;
/// How often the gain is retuned and the live level verdict recalculated.
export const MEETING_METER_TICK_MS = 200;
/// AnalyserNode window size - same reasoning as test-audio-core.js.
export const MEETING_METER_FFT_SIZE = 1024;
/// Never target a gain that would push this tick's own peak past this
/// ceiling - real speech carries far more peak than RMS (RMS is always
/// well under peak for anything with pauses/consonants), so chasing the
/// RMS target alone would keep "fixing" an already-loud recording whose
/// peak has no headroom left. Proven against a real 130s loud recording on
/// this machine (peak 1.02, rms 0.04): RMS-only targeting wanted ~3.75x
/// gain, which would have driven that already-hot signal straight into
/// hard clipping. Leaves 10% headroom for the DynamicsCompressor
/// downstream to shape transients without hard-clipping them.
export const AGC_PEAK_CEILING = 0.9;

/// The gain that would land the given RAW (pre-gain) rms exactly on
/// target, clamped to [AGC_MIN_GAIN, AGC_MAX_GAIN] and never past
/// `AGC_PEAK_CEILING` for THIS tick's own peak (see AGC_PEAK_CEILING).
/// True digital silence (rms === 0) has no signal to distort, so it's
/// clamped to the ceiling — ready the instant real but quiet signal
/// appears, rather than leaving the mic unboosted through an entire
/// silent stretch.
export function computeTargetGain(rms, peak) {
  if (!(rms > 0)) return AGC_MAX_GAIN;
  const rmsGain = AGC_TARGET_RMS_AMPLITUDE / rms;
  const peakSafeGain = peak > 0 ? AGC_PEAK_CEILING / peak : AGC_MAX_GAIN;
  const ideal = Math.min(rmsGain, peakSafeGain);
  return Math.min(AGC_MAX_GAIN, Math.max(AGC_MIN_GAIN, ideal));
}

/// Move partway from the currently-applied gain toward the target gain -
/// slowly if the target is higher (see AGC_RISE_SMOOTHING), fast if it's
/// lower (see AGC_FALL_SMOOTHING).
export function smoothGain(currentGain, targetGain) {
  const smoothing = targetGain < currentGain ? AGC_FALL_SMOOTHING : AGC_RISE_SMOOTHING;
  return currentGain + (targetGain - currentGain) * smoothing;
}

/// Decide whether a PRIOR test-audio result should block or warn before a
/// real meeting recording starts. `lastTestAudio` is the TestAudioSession
/// result shape (`{ peak, rms, captured, text }`) or null/undefined when
/// no test has been run yet this session. Deliberately stricter than
/// `audioVerdict.captured`: a test clip can pass the "did anything reach
/// the recorder" bar (peak-or-rms) and still be too quiet, by sustained
/// RMS, for a real meeting to transcribe reliably — see the defect note
/// above `classifyLevel`.
export function preflightLevelCheck(lastTestAudio) {
  if (!lastTestAudio) {
    return { block: false, text: null };
  }
  const quality = classifyLevel(lastTestAudio);
  if (quality === "silent") {
    return {
      block: true,
      text: "Your last audio test detected no audio at all — the selected microphone looks silent. Fix the input (check device/volume) and run Test audio again before recording a real meeting.",
    };
  }
  if (quality === "quiet") {
    return {
      block: false,
      text: "Your last audio test was quiet — recording will boost it automatically, but speaking closer to the mic or raising its input volume transcribes more reliably.",
    };
  }
  return { block: false, text: null };
}

// --- preflight device binding (PR #884 fix round 1) -------------------------
//
// preflightLevelCheck alone answers "was the last test loud enough" — it
// cannot answer "was that test run on the microphone about to record".
// The P1 this closes: test microphone A (good), select silent microphone
// B (or let the system default move to B), click Record, and A's good
// result silently authorized B. A test result is therefore BOUND to the
// device identity it was measured on, and Record re-proves that identity
// against the current selection before the level verdict is consulted:
//
//   - An explicit selection is a concrete deviceId. The test ran with an
//     exact-device constraint, and the saved result carries the actual
//     device the test stream's track reported (getSettings), so identity
//     is proven by concrete-device equality (falling back to the exact
//     selection string only when track settings were unavailable).
//   - A "system default" selection ("" in the picker, or the enumerated
//     "default" entry) names no physical device — the OS can move it
//     underneath the app without the selection string changing. Default
//     identity is therefore proven physically: the test track's actual
//     device (id, else groupId) must equal the device the CURRENT
//     enumeration resolves the default to. Anything unprovable fails
//     closed: Record blocks and demands a fresh test of the selected
//     microphone, instead of recording on a stale authorization.
//
// A session that never ran a test keeps the pre-existing behavior
// (record, with live metering as the backstop). Once a result exists
// and is invalidated (device change, a new test beginning/failing/
// being cancelled, a devicechange proof failure), the fail-closed
// state persists until a fresh test saves for the selected device —
// switching back to the original device does not resurrect it.

/// Picker selections that mean "whatever the system default is right
/// now" rather than one physical microphone: the picker's own "" entry
/// and the enumerated "default" deviceId entry.
export function isDefaultDeviceSelection(selection) {
  return selection === "" || selection === "default";
}

/// PR #884 FR4: `default` and `communications` are alias device IDs
/// real hardware/drivers expose for the system-default and
/// system-communications-default ROLES — neither names one physical
/// endpoint (see verifyAcquiredTrackIdentity's hardware note below).
/// Treating either as if it were a concrete id anywhere in the
/// identity-proof chain — an expected/pinned id passed into
/// verifyAcquiredTrackIdentity, a bound result's own recorded physical
/// id, or a resolver's candidate siblings — can authorize or bind a
/// wrong/ambiguous endpoint exactly like trusting an alias-reporting
/// acquisition readback would. Returns null for either alias (treated
/// as "no concrete evidence"), the id unchanged otherwise.
export function normalizeConcreteDeviceId(id) {
  return id === "default" || id === "communications" ? null : id || null;
}

/// Resolve the enumerated device list to the physical microphone the
/// system default currently points at. Browsers list the default input
/// twice: once with deviceId "default" and once under its concrete
/// deviceId, both sharing one groupId — the concrete entry is the
/// physical identity. Returns { deviceId, groupId, label } (deviceId
/// null when only the group could be resolved) or null when the list
/// carries no default entry at all.
///
/// PR #884 FR2: a groupId can carry MORE than one concrete entry (a
/// device with multiple logical capture endpoints, or two physical
/// mics a driver groups together) — picking the first match with
/// `find`, as this used to, silently treats an arbitrary one of them as
/// "the default," which is exactly the alias-as-concrete guess the P1
/// residual forbids. `ambiguous: true` (deviceId left null) marks that
/// case so callers reject it outright instead of guessing; omitted
/// (not even `false`) when resolution was unambiguous, so existing
/// shape-pinned callers/tests are unaffected.
export function resolveDefaultInputDevice(devices) {
  const list = devices || [];
  const def = list.find((d) => d && d.deviceId === "default");
  if (!def) return null;
  // PR #884 FR4: `communications` is just as much an alias role as
  // `default` is — excluding only the latter let a `communications`
  // entry sharing the default's groupId count as "the" concrete
  // sibling, the same alias-as-concrete guess FR2's ambiguous-default
  // rejection exists to forbid.
  const concreteMatches = def.groupId
    ? list.filter((d) => d && normalizeConcreteDeviceId(d.deviceId) && d.groupId === def.groupId)
    : [];
  if (concreteMatches.length > 1) {
    return { deviceId: null, groupId: def.groupId || null, label: def.label || "", ambiguous: true };
  }
  const concrete = concreteMatches[0] || null;
  return {
    deviceId: concrete ? concrete.deviceId : null,
    groupId: def.groupId || null,
    label: def.label || (concrete && concrete.label) || "",
  };
}

/// Bind a saved Test-audio result to the device identity it was
/// measured on. `selection` is the picker value captured when the test
/// started; the result's own requested/actual device fields (recorded
/// by TestAudioSession from the test stream's track) are authoritative
/// for the physical identity. Returns null for a missing result.
export function bindTestAudioResult(result, selection) {
  if (!result) return null;
  return {
    result,
    selection:
      typeof result.requestedDeviceId === "string"
        ? result.requestedDeviceId
        : selection || "",
    actualDeviceId: result.actualDeviceId || null,
    actualGroupId: result.actualGroupId || null,
  };
}

const REQUIRE_FRESH_TEST_TEXT =
  "The selected microphone has not been tested since it changed — run Test audio for the selected microphone before recording a real meeting.";

/// PR #884 FR2, closure point 5: when the system default's identity
/// cannot be resolved at all (no default entry, or — the ambiguous
/// case below — more than one concrete endpoint sharing its group),
/// no amount of retesting the SAME "System default" selection fixes
/// that; it is the alias itself that is unprovable on this hardware.
/// Telling the user to pick their microphone by name, not retest the
/// alias again, is what actually ends the loop.
const REQUIRE_EXPLICIT_DEVICE_TEXT =
  "The system default microphone's identity can't be verified on this hardware — select your microphone by name from the list (not \"System default\") and run Test audio before recording a real meeting.";

/// Prove the bound result was measured on the device `selection` names
/// NOW. `devices` is the current input enumeration, or null when
/// enumeration itself failed (presence then goes unchecked for an
/// explicit selection whose identity already matches — the recording
/// attempt fails honestly if the device is really gone — while a
/// default selection, whose identity only enumeration can resolve,
/// fails closed). Returns { proven, reason, physicalId, groupId } —
/// `physicalId`/`groupId` (present only when proven) are the CURRENT
/// resolved identity, handed back so the caller can pin the record
/// attempt's own acquisition to it (PR #884 FR2) instead of re-asking
/// for "default" a second time at getUserMedia and risking a second,
/// unsynchronized resolution of a default that moved in between.
function proveBoundDevice(bound, selection, devices) {
  const boundDefaultClass = isDefaultDeviceSelection(bound.selection);
  // The physical device the test measured: the track-reported id when
  // available; for an explicit test without track settings, the exact
  // selection itself (a saved exact-constraint test ran on that id).
  // PR #884 FR4: `actualDeviceId` is a track getSettings() readback —
  // the same hardware can report the literal alias string
  // "default"/"communications" there as an unpinned acquisition's
  // readback does (see verifyAcquiredTrackIdentity's note below);
  // normalize it the same way so a bound alias readback is never
  // trusted as a concrete physical id either.
  // PR #884 FR5: the fallback used to be raw `bound.selection` —
  // `isDefaultDeviceSelection` only excludes "" and "default", so an
  // explicit "communications" selection (also an alias ROLE, not a
  // concrete endpoint — same as `default`) fell through unnormalized
  // here. Normalizing it the same way the acquired-readback fallback
  // already is closes that gap.
  const boundPhysicalId =
    normalizeConcreteDeviceId(bound.actualDeviceId) ||
    (boundDefaultClass ? null : normalizeConcreteDeviceId(bound.selection));

  let currentPhysicalId = null;
  let currentGroupId = null;
  if (isDefaultDeviceSelection(selection)) {
    const resolved = resolveDefaultInputDevice(devices);
    if (!resolved) return { proven: false, reason: "default-unproven" };
    // A groupId shared by more than one concrete endpoint names a
    // physical group, not one microphone — picking one of them (the
    // pre-FR2 bug: a bare `find`) could authorize recording on a
    // DIFFERENT endpoint in that group than the one actually measured.
    // Reject outright; never treat the alias as concrete by guessing.
    if (resolved.ambiguous) return { proven: false, reason: "default-ambiguous" };
    currentPhysicalId = resolved.deviceId;
    currentGroupId = resolved.groupId;
  } else {
    // PR #884 FR5: the residual P1 — this used to be the raw
    // `selection` string, so an explicit "communications" selection
    // compared equal to a bound result's own (also unnormalized)
    // "communications" fallback above: two alias strings matching each
    // other is a self-match, not proof of a physical endpoint. The
    // lookup just below still uses the raw `selection` — the enumerated
    // list can legitimately carry an entry whose literal deviceId IS
    // "communications", and finding it (for presence / groupId) is not
    // the same as trusting that string as concrete evidence.
    currentPhysicalId = normalizeConcreteDeviceId(selection);
    if (devices && devices.length > 0) {
      const entry = devices.find((d) => d && d.deviceId === selection);
      if (!entry) return { proven: false, reason: "device-missing" };
      currentGroupId = entry.groupId || null;
    }
  }

  if (boundPhysicalId && currentPhysicalId) {
    return boundPhysicalId === currentPhysicalId
      ? { proven: true, reason: "device-match", physicalId: currentPhysicalId, groupId: currentGroupId }
      : { proven: false, reason: "device-mismatch" };
  }
  // PR #884 FR3: no concrete id on at least one side means the only
  // remaining evidence is a groupId — and a groupId names the physical
  // GROUP, not the one endpoint that was actually measured or is about
  // to be acquired. A group can carry more than one concrete capture
  // endpoint (see resolveDefaultInputDevice's ambiguous case above), so
  // a matching bare groupId never establishes which endpoint answered,
  // and a mismatching one is no more informative than "unproven" — in
  // neither case is the endpoint uniquely established. This used to
  // return proven on a bare groupId match alone (boundGroupId &&
  // currentGroupId); that was the P1 residual: a same-group wrong
  // endpoint with no concrete id could still pass. Fail closed exactly
  // like the ambiguous-default case and demand a named mic + fresh test.
  return { proven: false, reason: "group-only-unproven" };
}

/// The Record-time preflight decision: device-identity proof first,
/// level verdict second. `bound` is a bindTestAudioResult() value or
/// null; `invalidated` records that a prior result was invalidated
/// (device change / test begin / test failure / test cancel) and no
/// fresh test has saved since. Returns { block, text, reason,
/// resolvedDeviceId, resolvedGroupId } — reason distinguishes a proof
/// failure (the binding is stale) from a level block (the binding
/// holds; the bound test was silent); the two resolved* fields carry
/// the CURRENT concrete identity the proof actually matched (null when
/// blocked; always concrete when proven, since PR #884 FR3 — a bare
/// groupId alone no longer proves — see proveBoundDevice) — the record
/// attempt pins its own acquisition constraint to this, not to the
/// selection string, per FR2.
export function evaluateBoundPreflight(bound, { selection = "", devices = null, invalidated = false } = {}) {
  if (!bound || !bound.result) {
    if (invalidated) return { block: true, reason: "invalidated", text: REQUIRE_FRESH_TEST_TEXT };
    return { block: false, reason: "no-test", text: null };
  }
  // A bound result without measured levels proves nothing about the
  // input — never let a malformed result classify as "good" by
  // falling through the RMS comparisons.
  if (!Number.isFinite(bound.result.rms) || !Number.isFinite(bound.result.peak)) {
    return { block: true, reason: "result-unproven", text: REQUIRE_FRESH_TEST_TEXT };
  }
  const proof = proveBoundDevice(bound, selection, devices);
  if (!proof.proven) {
    // PR #884 FR3: a group-only proof gets the same "pick a named mic"
    // guidance as an ambiguous/unresolvable default — retesting the
    // same alias can't fix an endpoint a groupId was never able to
    // name in the first place.
    const text =
      proof.reason === "default-unproven" ||
      proof.reason === "default-ambiguous" ||
      proof.reason === "group-only-unproven"
        ? REQUIRE_EXPLICIT_DEVICE_TEXT
        : REQUIRE_FRESH_TEST_TEXT;
    return { block: true, reason: proof.reason, text };
  }
  const level = preflightLevelCheck(bound.result);
  return {
    block: level.block,
    reason: level.block ? "silent" : level.text ? "quiet" : "good",
    text: level.text,
    resolvedDeviceId: proof.physicalId || null,
    resolvedGroupId: proof.groupId || null,
  };
}

/// PR #884 FR2/FR3: verify the stream an attempt actually ACQUIRED
/// against the identity the preflight proof above authorized it
/// against, before that stream is allowed anywhere near
/// `meeting_upload_begin` or `recorder.start`. The proof resolves
/// identity from an enumeration snapshot; acquisition (`getUserMedia`)
/// is a second, separate, unsynchronized async step, and the OS
/// default can move in the gap between them even when the request
/// pinned a concrete deviceId (a device can vanish/get remapped at
/// exactly the wrong moment) — this is the actual backstop, not just
/// the pin. `expected` is `{ deviceId, groupId }` (both possibly
/// null); when both are null/absent there is nothing to enforce — the
/// pre-existing, never-tested path, unauthenticated by design and left
/// that way here. `actual` is the acquired track's own `getSettings()`
/// readback shape.
///
/// PR #884 FR3 closes the residual P1: a groupId names the physical
/// GROUP, never the one endpoint that actually answered — this used
/// to fall back to a bare groupId match as sufficient proof even when
/// `expected.deviceId` named a concrete endpoint, which let a
/// same-group WRONG endpoint pass whenever its reported deviceId was
/// missing or an alias. Authorization now requires one of:
///   (a) the acquired track's own concrete deviceId matches the
///       expected concrete deviceId directly — the strongest evidence;
///   (b) a documented successful exact-constraint acquisition: the
///       caller pins `pinnedDeviceId` to the SAME concrete id the
///       request's own `{ deviceId: { exact } }` constraint used (see
///       MeetingSession.startRecording) — the browser's `exact`
///       contract (throw `OverconstrainedError` or grant exactly that
///       device) is itself the proof, which is what lets a hardware
///       readback that aliases to "default"/"communications" (see the
///       note below) still authorize, as long as nothing concrete in
///       the readback actively contradicts it.
/// A bare groupId match alone — pinned or not — is never sufficient;
/// neither is an unpinned, alias-reporting acquisition. Both are
/// exactly the "unpinned group-only or alias acquisition" the P1
/// review forbids authorizing a tested recording.
export function verifyAcquiredTrackIdentity(expected, actual, { pinnedDeviceId = null } = {}) {
  // PR #884 FR4: normalize EVERY id this function compares — expected,
  // pinned, and the acquired readback — the same way, not just the
  // readback. `expected.deviceId`/`pinnedDeviceId` ultimately trace back
  // to a resolver result or a bound test's own track readback; either
  // could itself be the literal alias string "default"/"communications"
  // (see the hardware note below for why that string shows up at all)
  // if some upstream caller ever let one through unnormalized. An alias
  // on either side of a comparison is "no concrete evidence," never a
  // concrete id, so normalize before any equality check runs.
  const rawExpectedDeviceId = (expected && expected.deviceId) || null;
  const expectedDeviceId = normalizeConcreteDeviceId(rawExpectedDeviceId);
  const expectedGroupId = (expected && expected.groupId) || null;
  if (!expected || (!rawExpectedDeviceId && !expectedGroupId)) {
    return { proven: true, reason: "unenforced" };
  }
  // PR #884 FR5: `rawExpectedDeviceId` being nonempty but normalizing
  // to null means a caller DID ask for something to be enforced — it
  // was an alias string ("default"/"communications"), not the
  // genuinely absent expectation the "unenforced" shortcut above exists
  // for (that case has `rawExpectedDeviceId === null`). Collapsing an
  // alias-only expectation into "nothing to enforce" is exactly the
  // tested-flow bypass this closes: a self-matched alias resolver
  // result (see proveBoundDevice) must fail closed here, not fall
  // through as if it were the pristine never-tested path.
  if (rawExpectedDeviceId && !expectedDeviceId && !expectedGroupId) {
    return { proven: false, reason: "device-unproven" };
  }
  // Real WebView2 hardware (PR #884 FR2 hardware proof, 2026-12-14): an
  // unpinned `getUserMedia({audio:true})` grant's OWN getSettings() can
  // report the literal alias string "default" (or "communications") as
  // its deviceId — not a resolved concrete id, even though enumeration
  // resolves "default" to a real device. Treating that alias as if it
  // were a concrete id compared it against the preflight's real
  // resolved id and always "mismatched," even on hardware where nothing
  // actually changed (confirmed via this exact scenario: groupId
  // matched, deviceId did not, purely because of the alias). Normalize
  // it to "no concrete evidence" rather than treating it as concrete —
  // the pinned-exact-constraint path below, not a groupId fallback, is
  // what actually authorizes this case now (see FR3 doc above).
  const actualDeviceId = normalizeConcreteDeviceId(actual && actual.deviceId);
  const actualGroupId = (actual && actual.groupId) || null;
  const normalizedPinnedDeviceId = normalizeConcreteDeviceId(pinnedDeviceId);

  // (a) concrete acquired-ID match.
  if (expectedDeviceId && actualDeviceId) {
    return expectedDeviceId === actualDeviceId
      ? { proven: true, reason: "device-match" }
      : { proven: false, reason: "device-mismatch" };
  }

  // (b) a documented successful exact concrete constraint: the request
  // itself pinned getUserMedia to expected.deviceId and it succeeded.
  // A concrete groupId readback that actively contradicts the expected
  // group is still rejected — the pin proves the deviceId path, not
  // immunity to a readback that actually disagrees.
  if (expectedDeviceId && normalizedPinnedDeviceId && normalizedPinnedDeviceId === expectedDeviceId) {
    if (expectedGroupId && actualGroupId && actualGroupId !== expectedGroupId) {
      return { proven: false, reason: "device-mismatch" };
    }
    return { proven: true, reason: "pinned-exact-constraint" };
  }

  if (expectedDeviceId) {
    // A concrete endpoint was expected and neither (a) nor (b) proved
    // it — an unpinned or alias-only acquisition (including a bare
    // groupId match) never stands in for a concrete expectation.
    return { proven: false, reason: "device-unproven" };
  }
  // No concrete identity was ever expected (a group-only preflight
  // result) — a bare groupId match still never establishes one
  // physical endpoint; same rule as proveBoundDevice's own
  // group-only-unproven rejection.
  return { proven: false, reason: "group-only-unproven" };
}

export const MEETING_STATES = Object.freeze([
  "idle",
  "starting",
  "recording",
  "stopping",
  "queued",
  "processing",
  "importing",
  "imported",
  "failed",
  "cancelled",
]);

/// Format seconds as m:ss (h:mm:ss past an hour). Mirror of
/// core/src/meeting.rs `format_timestamp` — pinned by tests here AND
/// there; keep them in lockstep.
export function formatTimestamp(totalSec) {
  const s = Math.max(0, Math.floor(Number(totalSec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = s % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  const ss = String(rest).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

/// Assemble "[m:ss] text" lines, one per segment. Mirror of
/// core/src/meeting.rs `transcript_text`.
export function transcriptText(segments) {
  return (segments || [])
    .map((seg) => `[${formatTimestamp(seg.start)}] ${String(seg.text).trim()}`)
    .join("\n");
}

/// Case-insensitive substring search over segments. Returns matching
/// indices; an empty query matches everything. Mirror of
/// core/src/meeting.rs `search_segments`.
export function searchSegments(segments, query) {
  const q = String(query == null ? "" : query)
    .trim()
    .toLowerCase();
  const list = segments || [];
  if (!q) return list.map((_, i) => i);
  const out = [];
  list.forEach((seg, i) => {
    if (String(seg.text).toLowerCase().includes(q)) out.push(i);
  });
  return out;
}

/// Assemble the summary's plain text for copy-to-clipboard. Owner/due
/// are labeled model-extracted here too, so a pasted summary never
/// presents them as verified assignments. Mirror of core/src/meeting.rs
/// `summary_text` — keep them in lockstep.
export function summaryText(summary) {
  if (!summary) return "";
  let out = `Summary (local model: ${String(summary.model || "").trim()})\n${String(summary.summary || "").trim()}`;
  const decisions = summary.decisions || [];
  if (decisions.length > 0) {
    out += "\n\nDecisions:";
    for (const decision of decisions) out += `\n- ${String(decision).trim()}`;
  }
  const items = summary.actionItems || [];
  if (items.length > 0) {
    out += "\n\nAction items (owner/due model-extracted, not verified):";
    for (const item of items) {
      out += `\n- ${String(item.text || "").trim()}`;
      const extras = [];
      if (item.owner) extras.push(`owner: ${String(item.owner).trim()}`);
      if (item.due) extras.push(`due: ${String(item.due).trim()}`);
      if (extras.length > 0) out += ` (${extras.join("; ")})`;
    }
  }
  return out;
}

/// Normalize a `meeting_summarize_import` response into the shape the
/// UI renders. The backend already validated the runner result
/// strictly (core/src/meeting.rs `parse_summary_result`); this only
/// pins defaults so rendering never trips on a missing list.
export function normalizeSummaryResult(res) {
  const r = res || {};
  return {
    summary: typeof r.summary === "string" ? r.summary : "",
    actionItems: Array.isArray(r.actionItems)
      ? r.actionItems.map((item) => ({
          text: String((item && item.text) || ""),
          owner: item && item.owner ? String(item.owner) : null,
          due: item && item.due ? String(item.due) : null,
        }))
      : [],
    decisions: Array.isArray(r.decisions) ? r.decisions.map((d) => String(d)) : [],
    model: typeof r.model === "string" ? r.model : "",
    summaryPath: r.summaryPath || null,
  };
}

/// Mirror of core/src/meeting.rs `validate_language_hint`.
export function validateLanguageHint(hint) {
  if (hint === "auto") return { ok: true };
  if (typeof hint === "string" && /^[a-z]{2,3}$/.test(hint)) return { ok: true };
  return {
    ok: false,
    error: 'Language hint must be "auto" or a 2-3 letter code like "en".',
  };
}

/// Pick the best audio mime the browser's MediaRecorder supports.
/// Returns null when audio recording is unsupported.
export function pickAudioMime(isTypeSupported) {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
  for (const mime of candidates) {
    try {
      if (isTypeSupported(mime)) return mime;
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

/// Map a recording failure to honest, actionable UI text.
export function describeRecordingError(err) {
  const name = err && err.name;
  const message = (err && err.message) || String(err);
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone access was denied. Allow microphone access for FORGE Capture and try again.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return "No microphone was found. Check that a microphone is connected and try again.";
  }
  if (name === "NotReadableError") {
    return "The microphone is busy in another app. Close the other app and try again.";
  }
  if (name === "MicrophoneIdentityMismatchError") {
    return "The microphone that actually started recording did not match the one Test audio verified — stopped before anything was uploaded. Run Test audio again for the selected microphone and try again.";
  }
  return message || "Recording failed.";
}

export class MeetingSession {
  /**
   * @param {object} deps
   * @param {(cmd: string, args: object) => Promise<any>} deps.invoke - Tauri invoke bridge
   * @param {object} [deps.mediaDevices] - navigator.mediaDevices (injectable for tests)
   * @param {Function} [deps.MediaRecorderImpl] - MediaRecorder constructor (injectable for tests)
   * @param {Function} [deps.AudioContextImpl] - AudioContext constructor (injectable for tests)
   * @param {(evt: object) => void} [deps.onEvent] - state-change sink
   */
  constructor({ invoke, mediaDevices, MediaRecorderImpl, AudioContextImpl, onEvent }) {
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
    // PR #884 FR4: set once, outside reset() — reset() runs again at
    // the top of every startRecording() call, and a disposed session
    // must never be revived by that. dispose() is the only thing that
    // ever sets this true.
    this.disposed = false;
    this.summaryPollTimer = null;
    this.reset();
  }

  reset() {
    this.stopPolling();
    this.stopMeter();
    this.state = "idle";
    this.jobId = null;
    this.fileName = null;
    this.audioPath = null;
    this.reason = null;
    this.transcript = null; // { segments, durationSec, transcriptPath }
    // Summary sub-state (Slice 1): independent of the recording state
    // machine above — a summary job queues/polls/imports while the
    // session itself stays "imported" with its transcript on screen.
    this.summary = null; // normalizeSummaryResult() shape
    this.summaryState = "idle"; // idle|queued|processing|importing|imported|failed
    this.summaryJobId = null;
    this.summaryReason = null;
    this.summarySubmittedAt = 0;
    this.summaryRunnerHint = false;
    this.stopSummaryPolling();
    this.devices = [];
    this.deviceId = ""; // "" = system default
    this.deviceLabel = "";
    this.languageHint = "auto";
    this.startedAt = 0;
    this.uploadId = null;
    this.receivedBytes = 0;
    this.mime = null;
    this.stream = null;
    this.recorder = null;
    this.appendChain = Promise.resolve();
    this.submittedAt = 0;
    this.runnerHint = false;
    this.audioCtx = null;
    this.analyser = null;
    this.gainNode = null;
    this.compressor = null;
    this.destNode = null;
    this.currentGain = AGC_MIN_GAIN;
    this.tickLevels = [];
    this.levelQuality = null;
    this.levelText = "";
    this.lastLevelSummary = null;
  }

  get active() {
    return ["starting", "recording", "stopping", "queued", "processing", "importing"].includes(
      this.state
    );
  }

  statusText() {
    switch (this.state) {
      case "starting":
        return "Starting the microphone…";
      case "recording":
        return "Recording…";
      case "stopping":
        return "Saving the recording…";
      case "queued":
        return this.runnerHint
          ? "Still queued — no transcription runner has picked up the job yet. See Help → Meeting mode for the runner setup."
          : "Queued — waiting for the transcription runner…";
      case "processing":
        return this.runnerHint
          ? "Still transcribing — the runner is taking a while. See Help → Meeting mode for the runner setup."
          : "Transcribing…";
      case "importing":
        return "Importing the transcript…";
      case "imported":
        return "Transcript ready — the original audio is untouched in the library.";
      case "failed":
        return `Meeting failed: ${this.reason || "unknown error"}`;
      case "cancelled":
        return "Recording cancelled.";
      default:
        return "";
    }
  }

  emit(extra = {}) {
    this.onEvent({
      state: this.state,
      text: this.statusText(),
      reason: this.reason,
      jobId: this.jobId,
      fileName: this.fileName,
      elapsedMs: this.startedAt ? Date.now() - this.startedAt : 0,
      receivedBytes: this.receivedBytes,
      runnerHint: this.runnerHint,
      summaryState: this.summaryState,
      summaryText: this.summaryStatusText(),
      ...extra,
    });
  }

  /** One AnalyserNode read from the RAW (pre-gain) signal: retunes the
   * gain stage toward the AGC target and reports the live plain-words
   * verdict. The recorder itself never sees this tap - it records
   * `destNode.stream`, downstream of the gain/compressor this retunes. */
  meterTick() {
    if (!this.analyser || !this.gainNode) return;
    const buf = new Float32Array(this.analyser.fftSize);
    this.analyser.getFloatTimeDomainData(buf);
    const levels = computeLevels(buf);
    this.tickLevels.push(levels);
    const target = computeTargetGain(levels.rms, levels.peak);
    this.currentGain = smoothGain(this.currentGain, target);
    this.gainNode.gain.value = this.currentGain;
    this.levelQuality = classifyLevel(levels);
    this.levelText = liveLevelText(levels);
    this.emit({ levelQuality: this.levelQuality, levelText: this.levelText, appliedGain: this.currentGain });
  }

  startMeter() {
    this.stopMeter();
    this.meterTimer = setInterval(() => this.meterTick(), MEETING_METER_TICK_MS);
  }

  stopMeter() {
    if (this.meterTimer !== null && this.meterTimer !== undefined) {
      clearInterval(this.meterTimer);
      this.meterTimer = null;
    }
  }

  /** Tear down the Web Audio graph (analyser/gain/compressor/destination)
   * built by `startRecording()`. Never touches `this.stream` - the raw mic
   * tracks are `stopTracks()`'s job, same as before this graph existed. */
  closeAudioCtx() {
    const ctx = this.audioCtx;
    this.audioCtx = null;
    this.analyser = null;
    this.gainNode = null;
    this.compressor = null;
    this.destNode = null;
    if (ctx && typeof ctx.close === "function") {
      try {
        ctx.close();
      } catch {
        /* best effort */
      }
    }
  }

  /** Refresh the microphone list. Labels are empty until the user has granted permission. */
  async listInputDevices() {
    if (!this.mediaDevices || typeof this.mediaDevices.enumerateDevices !== "function") {
      this.devices = [];
      return this.devices;
    }
    const all = await this.mediaDevices.enumerateDevices();
    this.devices = (all || [])
      .filter((d) => d && d.kind === "audioinput")
      // groupId rides along: it is what ties the enumerated "default"
      // entry to its concrete device entry when the preflight proof
      // resolves which physical microphone the default names now.
      .map((d) => ({ deviceId: d.deviceId || "", label: d.label || "", groupId: d.groupId || "" }));
    return this.devices;
  }

  async startRecording({ deviceId = "", languageHint = "auto", expectedIdentity = null } = {}) {
    // #884 advisory: a disposed session is permanently dead — refuse
    // BEFORE reset()/state checks, so reuse after dispose() can never
    // revive it into acquiring the microphone again. (The in-flight
    // fences below cover dispose() landing mid-attempt; this covers
    // dispose() having already landed before the attempt starts.)
    if (this.disposed) throw new Error("cannot record: session disposed");
    if (this.state !== "idle" && this.state !== "cancelled" && this.state !== "failed") {
      throw new Error(`cannot record from state ${this.state}`);
    }
    const v = validateLanguageHint(languageHint);
    if (!v.ok) throw new Error(v.error);
    if (!this.MediaRecorderImpl) throw new Error("audio recording is not supported here");
    if (!this.mediaDevices || typeof this.mediaDevices.getUserMedia !== "function") {
      throw new Error("microphone access is not available");
    }
    if (!this.AudioContextImpl) throw new Error("live level metering is not supported here");
    this.reset();
    this.state = "starting";
    this.emit();
    this.deviceId = deviceId;
    this.languageHint = languageHint;
    try {
      this.mime = pickAudioMime((m) => this.MediaRecorderImpl.isTypeSupported(m));
      if (!this.mime) throw new Error("this browser cannot record audio in a supported format");
      // `deviceId` here is already the caller's best concrete pin (the
      // preflight proof's resolved physical device when one was bound
      // and provable, not the bare "default" alias) — see meeting.js.
      // Even so, this acquisition is its own unsynchronized async step:
      // the OS default (or the device itself) can still move in the
      // gap between the proof's enumeration snapshot and this call
      // actually granting a stream. The constraint narrows the request;
      // the verification right below is what actually closes the P1.
      const constraints = deviceId
        ? { audio: { deviceId: { exact: deviceId } } }
        : { audio: true };
      this.stream = await this.mediaDevices.getUserMedia(constraints);
      // PR #884 FR4: dispose() can run while this exact await was in
      // flight — it stops whatever tracks were already held at that
      // moment, but `this.stream` was still null then (the attempt
      // hadn't acquired anything yet), so stopTracks() was a no-op and
      // the late-resolving stream this line just assigned would
      // otherwise sail on to identity verification, upload, and the
      // recorder on a session nobody owns anymore. Release it here and
      // abort before any of that — the fence is checked again after
      // every further await below, for the same reason.
      if (this.disposed) {
        await this.cleanupAfterFailedStart();
        return;
      }
      // PR #884 FR2: verify the ACQUIRED track's identity against the
      // preflight proof BEFORE any upload begins or the recorder
      // starts — never trust the request alone. `expectedIdentity` is
      // null/empty for the pre-existing never-tested path (nothing to
      // enforce there); when it carries a device/group identity, a
      // mismatch or an acquired track that reports no identity at all
      // fails closed: stop the just-acquired tracks and require a
      // fresh test, instead of uploading/recording on an unproven or
      // wrong microphone.
      const idTrack =
        (typeof this.stream.getAudioTracks === "function" ? this.stream.getAudioTracks()[0] : null) ||
        this.stream.getTracks()[0] ||
        null;
      let idSettings = {};
      try {
        idSettings =
          (idTrack && typeof idTrack.getSettings === "function" && idTrack.getSettings()) || {};
      } catch {
        idSettings = {};
      }
      const identityProof = verifyAcquiredTrackIdentity(
        expectedIdentity,
        {
          deviceId: idSettings.deviceId || null,
          groupId: idSettings.groupId || null,
        },
        // `deviceId` (this function's own param) is exactly what the
        // constraint above pinned via `{ exact }`, when truthy — the
        // "documented successful exact concrete constraint" FR3
        // requires before an alias/missing readback can still
        // authorize (see verifyAcquiredTrackIdentity's own doc).
        { pinnedDeviceId: deviceId || null }
      );
      if (!identityProof.proven) {
        const err = new Error(
          `acquired track identity (${identityProof.reason}) did not match the bound preflight proof`
        );
        err.name = "MicrophoneIdentityMismatchError";
        throw err;
      }
      // Permission unlocks device labels: refresh so the picker and the
      // sidecar can name the real microphone.
      await this.listInputDevices();
      if (this.disposed) {
        // Same fence, same reason, one await later: dispose() landed
        // while this attempt was re-enumerating for a display label.
        await this.cleanupAfterFailedStart();
        return;
      }
      const dev = this.devices.find((d) => d.deviceId === deviceId);
      this.deviceLabel = dev && dev.label ? dev.label : deviceId ? "Selected microphone" : "System default";
      this.uploadId = await this.invoke("meeting_upload_begin", {
        dto: {
          totalBytes: MEETING_STREAM_CAP_BYTES,
          mime: this.mime,
          nameHint: null,
        },
      });
      if (this.disposed) {
        // One await later still: the upload may have genuinely begun
        // server-side by now — cleanupAfterFailedStart cancels it (it
        // checks this.uploadId itself) rather than leaving it dangling,
        // and nothing below (the audio graph, recorder.start) ever runs.
        await this.cleanupAfterFailedStart();
        return;
      }
      if (!this.uploadId || typeof this.uploadId !== "string") {
        throw new Error("backend returned no upload id");
      }
      // Normalize the SAME samples that get recorded, not just the ones a
      // meter shows: `source` feeds both the raw-signal analyser tap (for
      // metering/AGC targeting) and the gain/compressor chain the recorder
      // actually encodes, so a quiet desk meeting is boosted before it is
      // ever written to disk - not just flagged after the fact.
      this.audioCtx = new this.AudioContextImpl();
      const source = this.audioCtx.createMediaStreamSource(this.stream);
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = MEETING_METER_FFT_SIZE;
      source.connect(this.analyser);
      this.gainNode = this.audioCtx.createGain();
      this.currentGain = AGC_MIN_GAIN;
      this.gainNode.gain.value = this.currentGain;
      source.connect(this.gainNode);
      // Safety net against clipping from the gain boost above - a loud
      // source that was already fine stays untouched (gain stays near 1),
      // a rescued quiet one gets its peaks tamed instead of hard-clipped.
      this.compressor = this.audioCtx.createDynamicsCompressor();
      this.gainNode.connect(this.compressor);
      this.destNode = this.audioCtx.createMediaStreamDestination();
      this.compressor.connect(this.destNode);
      this.recorder = new this.MediaRecorderImpl(this.destNode.stream, { mimeType: this.mime });
      this.recorder.ondataavailable = (e) => this.onChunk(e && e.data);
      this.recorder.onerror = (e) => this.onRecorderError(e);
      this.receivedBytes = 0;
      this.appendChain = Promise.resolve();
      this.recorder.start(MEETING_RECORD_TIMESLICE_MS);
      this.startedAt = Date.now();
      this.state = "recording";
      this.emit();
      this.startMeter();
    } catch (err) {
      await this.cleanupAfterFailedStart();
      // PR #884 FR4: the checkpoints above catch a SUCCESSFUL late
      // resolution after dispose(); a late REJECTION (e.g. getUserMedia
      // or meeting_upload_begin itself rejecting after dispose() already
      // ran) lands here instead, past every checkpoint. Same rule: no
      // state flip, no emit, on a session nobody owns anymore — just
      // finish the cleanup dispose() couldn't do itself and stop.
      if (this.disposed) return;
      this.state = "failed";
      this.reason = describeRecordingError(err);
      this.emit();
      throw err;
    }
  }

  /** One MediaRecorder timeslice: stream it to the backend in order. */
  onChunk(blob) {
    if (!blob || blob.size === 0) return;
    if (this.state !== "recording" && this.state !== "stopping") return;
    const offset = this.receivedBytes;
    this.receivedBytes += blob.size;
    const uploadId = this.uploadId;
    this.appendChain = this.appendChain
      .then(async () => {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        await this.invoke("meeting_upload_append", {
          dto: { uploadId, offset, bytes: Array.from(bytes) },
        });
      })
      .catch((err) => {
        // A failed append poisons the upload: stop honestly rather than
        // finishing a recording with a hole in it.
        this.onUploadError(err);
      });
  }

  onRecorderError(e) {
    if (this.state !== "recording") return;
    this.fail(new Error(describeRecordingError((e && e.error) || e)));
  }

  onUploadError(err) {
    if (this.state !== "recording" && this.state !== "stopping") return;
    this.fail(err instanceof Error ? err : new Error(String(err)));
  }

  async fail(err) {
    this.stopMeter();
    try {
      this.stopRecorder();
    } catch {
      /* best effort */
    }
    if (this.uploadId) {
      try {
        await this.invoke("meeting_upload_cancel", { id: this.uploadId });
      } catch {
        /* best effort */
      }
      this.uploadId = null;
    }
    this.stopTracks();
    this.closeAudioCtx();
    this.state = "failed";
    this.reason = describeRecordingError(err);
    this.emit();
  }

  async cleanupAfterFailedStart() {
    this.stopMeter();
    try {
      this.stopRecorder();
    } catch {
      /* best effort */
    }
    if (this.uploadId) {
      try {
        await this.invoke("meeting_upload_cancel", { id: this.uploadId });
      } catch {
        /* best effort */
      }
      this.uploadId = null;
    }
    this.stopTracks();
    this.closeAudioCtx();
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

  /** Stop the recorder, wait for the final chunk, flush the append chain. */
  stopRecorderAndFlush() {
    const rec = this.recorder;
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          resolve();
        }
      };
      if (!rec) {
        finish();
        return;
      }
      const prevOnStop = rec.onstop;
      rec.onstop = (e) => {
        try {
          if (typeof prevOnStop === "function") prevOnStop.call(rec, e);
        } finally {
          finish();
        }
      };
      // Never hang the UI on a misbehaving MediaRecorder.
      setTimeout(finish, MEETING_STOP_TIMEOUT_MS);
      try {
        this.stopRecorder();
      } catch {
        finish();
      }
    }).then(() => this.appendChain);
  }

  async stopRecording() {
    if (this.state !== "recording") throw new Error(`cannot stop from state ${this.state}`);
    this.state = "stopping";
    this.emit();
    this.stopMeter();
    // Computed from the RAW (pre-gain) samples captured across the whole
    // recording, before tickLevels is cleared by the next reset() - the
    // honest "what did the mic actually give us" verdict, independent of
    // whatever the AGC boosted it to.
    const aggregate = aggregateLevels(this.tickLevels);
    this.lastLevelSummary = { ...aggregate, quality: classifyLevel(aggregate) };
    const uploadId = this.uploadId;
    await this.stopRecorderAndFlush();
    if (this.state === "failed") {
      // An append failed mid-flush: fail() already reported it and
      // cancelled the upload. Do not call finish on a poisoned upload.
      return;
    }
    try {
      const res = await this.invoke("meeting_upload_finish", {
        dto: {
          uploadId,
          deviceLabel: this.deviceLabel,
          languageHint: this.languageHint,
          actualBytes: this.receivedBytes,
        },
      });
      if (!res || !res.jobId) throw new Error("backend returned no transcription job id");
      this.uploadId = null;
      this.audioPath = res.audioPath;
      this.fileName = res.fileName;
      this.jobId = res.jobId;
      this.stopTracks();
      this.closeAudioCtx();
      this.submittedAt = Date.now();
      this.state = "queued";
      this.emit();
      this.startPolling();
      return res;
    } catch (err) {
      this.stopTracks();
      this.closeAudioCtx();
      this.state = "failed";
      this.reason = String((err && err.message) || err);
      this.emit();
      throw err;
    }
  }

  /**
   * Adopt a job spooled by crash recovery (`meeting_recover`): skip
   * recording and go straight to polling.
   */
  adoptJob(jobId, fileName) {
    if (this.disposed) throw new Error("cannot adopt a job: session disposed");
    if (this.state !== "idle") throw new Error(`cannot adopt a job from state ${this.state}`);
    this.reset();
    this.jobId = jobId;
    this.fileName = fileName || null;
    this.submittedAt = Date.now();
    this.state = "queued";
    this.emit();
    this.startPolling();
  }

  startPolling() {
    this.stopPolling();
    const timer = setInterval(() => {
      this.pollOnce().catch(() => {
        /* pollOnce reports failures through onEvent itself */
      });
    }, MEETING_POLL_MS);
    this.pollTimer = timer;
  }

  stopPolling() {
    if (this.pollTimer !== null && this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** Single poll round; returns the new state. Safe to call directly in tests. */
  async pollOnce(now = Date.now()) {
    if (!["queued", "processing"].includes(this.state) || !this.jobId) return this.state;
    let res;
    try {
      res = await this.invoke("meeting_poll", { jobId: this.jobId });
    } catch (err) {
      // A backend error here (e.g. job vanished) will not heal by
      // retrying: fail honestly and stop polling.
      this.stopPolling();
      this.state = "failed";
      this.reason = String((err && err.message) || err);
      this.emit();
      return this.state;
    }
    const status = res && res.status;
    if (status === "done") {
      this.stopPolling();
      await this.importResult();
    } else if (status === "failed") {
      this.stopPolling();
      this.state = "failed";
      this.reason = (res && res.reason) || "the transcription runner reported a failure";
      this.emit();
    } else if (status === "queued" || status === "processing") {
      this.state = status;
      if (["queued", "processing"].includes(this.state)) {
        this.runnerHint = now - this.submittedAt > MEETING_RUNNER_HINT_MS;
      }
      this.emit();
    }
    // Unknown status strings are ignored: the job keeps its last known
    // state rather than jumping somewhere invented.
    return this.state;
  }

  /** Import the finished transcript. The backend refuses a second import. */
  async importResult() {
    if (this.state !== "done" && this.state !== "queued" && this.state !== "processing") {
      throw new Error(`nothing to import from state ${this.state}`);
    }
    this.state = "importing";
    this.emit();
    const res = await this.invoke("meeting_import", { jobId: this.jobId });
    this.transcript = {
      segments: (res && res.segments) || [],
      durationSec: res && res.durationSec != null ? res.durationSec : null,
      transcriptPath: (res && res.transcriptPath) || null,
    };
    this.state = "imported";
    this.emit();
    return this.transcript;
  }

  // --- summary (Slice 1) -----------------------------------------------------
  // A `summarize` job on the same local spool as transcription: the
  // backend spools the stored transcript's segments, an external
  // runner summarizes with a LOCAL model, and the validated result
  // imports as `<stem>.summary.json`. No cloud, no auto-created
  // tasks — action-item owner/due stay labeled model-extracted.

  summaryStatusText() {
    switch (this.summaryState) {
      case "queued":
        return this.summaryRunnerHint
          ? "Still queued — no local summary runner has picked up the job yet. See Help → Meeting mode for the runner setup."
          : "Queued — waiting for the local summary runner…";
      case "processing":
        return this.summaryRunnerHint
          ? "Still summarizing — the local runner is taking a while. See Help → Meeting mode for the runner setup."
          : "Summarizing locally…";
      case "importing":
        return "Importing the summary…";
      case "imported":
        return "Summary ready.";
      case "failed":
        return `Summary failed: ${this.summaryReason || "unknown error"}`;
      default:
        return "";
    }
  }

  emitSummary() {
    this.emit({ kind: "summary" });
  }

  /**
   * Enqueue a summarize job for this session's imported transcript.
   * The backend reads the segments from the stored transcript file
   * (keyed by audio file name), never from the webview.
   */
  async summarize() {
    if (this.disposed) throw new Error("cannot summarize: session disposed");
    if (!this.transcript || !this.fileName) {
      throw new Error("no transcript to summarize yet");
    }
    if (!this.transcript.segments || this.transcript.segments.length === 0) {
      throw new Error("nothing to summarize: the transcript has no speech segments");
    }
    if (["queued", "processing", "importing"].includes(this.summaryState)) {
      throw new Error("a summary job is already in progress");
    }
    this.summaryState = "queued";
    this.summaryReason = null;
    this.summaryRunnerHint = false;
    this.emitSummary();
    try {
      const res = await this.invoke("meeting_summarize_submit", {
        audioFile: this.fileName,
      });
      if (!res || !res.jobId) throw new Error("backend returned no summary job id");
      if (this.disposed) return null;
      this.summaryJobId = res.jobId;
      this.summarySubmittedAt = Date.now();
      this.emitSummary();
      this.startSummaryPolling();
      return res.jobId;
    } catch (err) {
      if (this.disposed) return null;
      this.summaryState = "failed";
      this.summaryReason = String((err && err.message) || err);
      this.emitSummary();
      throw err;
    }
  }

  startSummaryPolling() {
    this.stopSummaryPolling();
    const timer = setInterval(() => {
      this.pollSummaryOnce().catch(() => {
        /* pollSummaryOnce reports failures through onEvent itself */
      });
    }, MEETING_POLL_MS);
    this.summaryPollTimer = timer;
  }

  stopSummaryPolling() {
    if (this.summaryPollTimer !== null && this.summaryPollTimer !== undefined) {
      clearInterval(this.summaryPollTimer);
      this.summaryPollTimer = null;
    }
  }

  /** Single summary poll round; returns the new summary state. */
  async pollSummaryOnce(now = Date.now()) {
    if (!["queued", "processing"].includes(this.summaryState) || !this.summaryJobId) {
      return this.summaryState;
    }
    let res;
    try {
      res = await this.invoke("meeting_summarize_poll", { jobId: this.summaryJobId });
    } catch (err) {
      this.stopSummaryPolling();
      this.summaryState = "failed";
      this.summaryReason = String((err && err.message) || err);
      this.emitSummary();
      return this.summaryState;
    }
    if (this.disposed) return this.summaryState;
    const status = res && res.status;
    if (status === "done") {
      this.stopSummaryPolling();
      await this.importSummary();
    } else if (status === "failed") {
      this.stopSummaryPolling();
      this.summaryState = "failed";
      this.summaryReason =
        (res && res.reason) || "the local summary runner reported a failure";
      this.emitSummary();
    } else if (status === "imported") {
      // Claimed by another importer (or a crash mid-import): this
      // session will never receive the summary, so say so instead
      // of polling forever. Summarize can be run again.
      this.stopSummaryPolling();
      this.summaryState = "failed";
      this.summaryReason =
        "the summary job was already imported elsewhere — run Summarize again";
      this.emitSummary();
    } else if (status === "queued" || status === "processing") {
      this.summaryState = status;
      this.summaryRunnerHint = now - this.summarySubmittedAt > MEETING_RUNNER_HINT_MS;
      this.emitSummary();
    }
    // Unknown status strings are ignored, same as transcript polling.
    return this.summaryState;
  }

  /** Import the finished summary. The backend claims the job
   * atomically and refuses a second import. */
  async importSummary() {
    this.summaryState = "importing";
    this.emitSummary();
    try {
      const res = await this.invoke("meeting_summarize_import", {
        jobId: this.summaryJobId,
      });
      if (this.disposed) return null;
      this.summary = normalizeSummaryResult(res);
      this.summaryState = "imported";
      this.summaryReason = null;
      this.emitSummary();
      return this.summary;
    } catch (err) {
      if (this.disposed) return null;
      // Honest failure: the backend rolled the claim back to done/
      // (validation) or named where the job sits; the reason shows
      // verbatim and Summarize can be run again.
      this.summaryState = "failed";
      this.summaryReason = String((err && err.message) || err);
      this.emitSummary();
      return null;
    }
  }

  cancel() {
    if (!this.active) return;
    if (this.state === "recording" || this.state === "starting" || this.state === "stopping") {
      // Cancelling a live recording discards it: stop the hardware and
      // the upload directly (fail() would land on "failed", not
      // "cancelled").
      const uploadId = this.uploadId;
      this.stopMeter();
      try {
        this.stopRecorder();
      } catch {
        /* best effort */
      }
      this.stopTracks();
      this.closeAudioCtx();
      if (uploadId) {
        this.invoke("meeting_upload_cancel", { id: uploadId }).catch(() => {});
        this.uploadId = null;
      }
    }
    this.stopPolling();
    this.state = "cancelled";
    this.reason = null;
    this.emit();
  }

  dispose() {
    // PR #884 FR4: marks the session permanently dead BEFORE the rest
    // of this method's own (synchronous) cleanup runs, so any
    // in-flight startRecording() attempt's own fence checks (above)
    // see it the instant their next await resumes — including a
    // pending getUserMedia whose stream hadn't been assigned to
    // this.stream yet when the cleanup below ran, and which this
    // method therefore could not have stopped itself.
    this.disposed = true;
    this.stopPolling();
    this.stopSummaryPolling();
    this.stopMeter();
    try {
      this.stopRecorder();
    } catch {
      /* best effort */
    }
    this.stopTracks();
    this.closeAudioCtx();
  }
}
