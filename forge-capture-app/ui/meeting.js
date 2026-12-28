// FORGE Capture — Meeting mode UI driver (ui/meeting.js).
//
// ES module (no bundler): loaded via <script type="module"> in index.html.
// Owns the Meeting tab DOM: microphone picker, language hint, Record/Stop,
// live timer, status, crash-recovery notices, the session recording list,
// and the transcript view (timestamped segments, search, copy, and a
// disabled Save-to-FORGE stub).
//
// All recording/transcription logic lives in meeting-core.js
// (MeetingSession, unit-tested under vitest); the Rust backend owns the
// audio file writes and the transcription spool (see
// forge-capture-app/docs/meeting-mode.md).

import {
  MeetingSession,
  formatTimestamp,
  transcriptText,
  summaryText,
  searchSegments,
  bindTestAudioResult,
  evaluateBoundPreflight,
  isDefaultDeviceSelection,
} from "./meeting-core.js";
import { TestAudioSession } from "./test-audio-core.js";

function defaultInvoke(cmd, args) {
  return window.__TAURI_INTERNALS__.invoke(cmd, args);
}

const SAVE_FORGE_TITLE = "Coming soon — save transcripts to your FORGE library";

export function renderMeetingControls(container, deps = {}) {
  const invoke = deps.invoke || defaultInvoke;

  container.innerHTML = `
    <div class="palette meeting">
      <div class="row">
        <label class="field">Microphone
          <select id="meeting-device"><option value="">System default</option></select>
        </label>
        <label class="field">Language
          <select id="meeting-language">
            <option value="auto">Auto-detect</option>
            <option value="en">English</option>
            <option value="es">Spanish</option>
            <option value="fr">French</option>
            <option value="de">German</option>
          </select>
        </label>
      </div>
      <div class="row">
        <button id="meeting-record-btn" class="capture-btn" type="button">● Record</button>
        <button id="test-audio-btn" class="ghost-btn" type="button">Test audio</button>
      </div>
      <div id="meeting-timer" class="meeting-timer" hidden>0:00</div>
      <div id="meeting-level" class="status" role="status" hidden></div>
      <div id="meeting-status" class="status" role="status"></div>
      <div id="meeting-recovered" class="meeting-recovered"></div>
      <div class="test-audio">
        <div class="test-audio-row">
          <strong>Test audio</strong>
          <span id="test-audio-status" class="status" role="status"></span>
        </div>
        <canvas id="test-audio-wave" class="test-audio-wave" width="600" height="60" hidden></canvas>
        <div id="test-audio-result" class="test-audio-result"></div>
      </div>
      <section class="library" aria-label="Meeting recordings">
        <h2>Recordings</h2>
        <ul id="meeting-list" class="captures"></ul>
      </section>
      <div id="meeting-transcript" class="meeting-transcript" hidden>
        <h2>Transcript <span id="meeting-transcript-name" class="transcript-name"></span></h2>
        <div class="row transcript-tools">
          <label class="field">Search
            <input id="meeting-search" type="search" placeholder="Search transcript…" autocomplete="off" />
          </label>
          <button id="meeting-summarize" class="ghost-btn small" type="button">Summarize</button>
          <button id="meeting-copy" class="ghost-btn small" type="button">Copy text</button>
          <button id="meeting-save-forge" class="ghost-btn small" type="button" disabled title="${SAVE_FORGE_TITLE}">Save to FORGE</button>
        </div>
        <section id="meeting-summary" class="meeting-summary" aria-label="Meeting summary" hidden>
          <h3>Summary</h3>
          <div id="meeting-summary-status" class="status" role="status"></div>
          <div id="meeting-summary-body"></div>
          <button id="meeting-copy-summary" class="ghost-btn small" type="button" hidden>Copy summary</button>
        </section>
        <ol id="meeting-segments" class="transcript"></ol>
      </div>
    </div>`;

  const $ = (id) => container.querySelector("#" + id);
  const deviceSel = $("meeting-device");
  const languageSel = $("meeting-language");
  const recordBtn = $("meeting-record-btn");
  const timerEl = $("meeting-timer");
  const levelEl = $("meeting-level");
  const statusEl = $("meeting-status");
  const recoveredEl = $("meeting-recovered");
  const listEl = $("meeting-list");
  const transcriptEl = $("meeting-transcript");
  const transcriptNameEl = $("meeting-transcript-name");
  const searchInput = $("meeting-search");
  const segmentsEl = $("meeting-segments");
  const summarizeBtn = $("meeting-summarize");
  const summaryEl = $("meeting-summary");
  const summaryStatusEl = $("meeting-summary-status");
  const summaryBodyEl = $("meeting-summary-body");
  const copySummaryBtn = $("meeting-copy-summary");
  const testAudioBtn = $("test-audio-btn");
  const testAudioStatusEl = $("test-audio-status");
  const testAudioCanvas = $("test-audio-wave");
  const testAudioResultEl = $("test-audio-result");
  const testAudioCtx = testAudioCanvas.getContext && testAudioCanvas.getContext("2d");

  // --- session records -------------------------------------------------------
  // One record per recording this session (live or adopted from recovery).
  const records = new Map(); // jobId -> { fileName, session, transcript }
  let liveSession = null;
  let timerId = null;
  let currentTranscriptKey = null;
  // Preflight binding (PR #884 fix round 1): the most recent saved
  // "Test audio" verdict, BOUND to the device identity it was measured
  // on (bindTestAudioResult). Record re-proves that identity against
  // the current selection before trusting the verdict — a result for
  // microphone A must never authorize recording on microphone B, and
  // a "system default" result must not survive the default moving.
  // `testResultInvalidated` is the fail-closed latch: once a bound
  // result is invalidated (device change, a new test beginning /
  // failing / being cancelled, a devicechange proof failure), Record
  // blocks demanding a fresh test until one saves for the selected
  // device. A session that never tested keeps the original behavior
  // (record; live metering is the backstop).
  let boundTestResult = null;
  let testResultInvalidated = false;
  // Picker value captured when the in-flight test started, so the
  // saved result binds to the tested device even if the picker moves
  // mid-test.
  let pendingTestSelection = null;
  // PR #884 FR2: a Record click's own preflight proof + acquisition is
  // an async window (an enumeration await, then getUserMedia). Until
  // it resolves, the picker/Test-audio/Record controls are frozen
  // (below) and this flag is the single source of truth other event
  // handlers (onTestAudioEvent) consult so they never re-enable Record
  // out from under an attempt that hasn't finished proving itself yet
  // — the FR1 residual was exactly this kind of mid-flight gap, just
  // one step later (selection/default drift between the proof and the
  // actual mic acquisition, not between clicks).
  let recordAttemptPending = false;
  // Bumped by dispose(): an in-flight Record attempt checks this after
  // its only await and bails without touching torn-down state/DOM if
  // the component was disposed while the attempt's preflight was in
  // flight.
  let meetingGeneration = 0;
  // #884 advisory: refreshDevices() is async (enumeration await);
  // only the LATEST call may apply its result, and none may apply
  // after dispose(). Without the post-await fence a slow stale
  // enumeration could rebuild the picker (and invalidate a bound
  // test result) after a newer refresh — or after teardown.
  let refreshDevicesSeq = 0;
  // Chains selection-change / devicechange revalidations
  // (revalidateBindingAfterSelectionChange / onDeviceChange below) so
  // they settle in order rather than racing each other. PR #884 FR2:
  // Record's click handler awaits whatever is already queued here
  // before taking its own snapshot of boundTestResult/
  // testResultInvalidated — without this, a rapid picker flick (A ->
  // B -> A) whose own async re-proof hadn't landed YET at the instant
  // Record was clicked could leave a stale, about-to-be-invalidated
  // result sitting in that snapshot, reopening exactly the latch
  // bypass this fix round closes.
  let pendingDeviceProof = Promise.resolve();
  function queueDeviceProof(fn) {
    const next = pendingDeviceProof.then(fn, fn);
    pendingDeviceProof = next.catch(() => {});
    return next;
  }

  function invalidateTestResult(reason) {
    const hadBound = boundTestResult !== null;
    boundTestResult = null;
    // A device change on a never-tested session invalidates nothing
    // (there is no result to protect); a test beginning/failing/
    // being cancelled always latches fail-closed, because the user
    // has entered the test-then-record flow and the latest evidence
    // about the selected input is "no completed test".
    if (
      hadBound ||
      reason === "test-begin" ||
      reason === "test-failed" ||
      reason === "test-cancelled"
    ) {
      testResultInvalidated = true;
    }
  }

  function bindTestResult(result) {
    boundTestResult = bindTestAudioResult(result, pendingTestSelection);
    testResultInvalidated = false;
    pendingTestSelection = null;
  }

  async function listCurrentDevices() {
    try {
      const probe = newSession();
      const devices = await probe.listInputDevices();
      probe.dispose();
      return devices;
    } catch {
      return null; // enumeration failed: default identity is unprovable
    }
  }

  // Recomputes deviceSel/testAudioBtn/recordBtn availability from
  // current state. Called after a Record attempt ends (any exit path)
  // and whenever a session/test event already calls renderLive /
  // onTestAudioEvent's own busy calc — those still gate on
  // recordAttemptPending too, so nothing re-enables Record mid-attempt.
  function refreshControlAvailability() {
    const recording = !!(liveSession && liveSession.active);
    const busy = recordAttemptPending || testAudioSession.active || recording;
    deviceSel.disabled = busy;
    testAudioBtn.disabled = busy;
    if (!recording) recordBtn.disabled = busy;
  }

  function setStatus(text, kind) {
    statusEl.textContent = text || "";
    statusEl.className = "status" + (kind ? " " + kind : "");
  }

  function newSession() {
    const session = new MeetingSession({
      invoke,
      onEvent: (evt) => onSessionEvent(session, evt),
    });
    return session;
  }

  function onSessionEvent(session, evt) {
    // Route the event to the record owning this session.
    for (const [key, rec] of records) {
      if (rec.session === session) {
        if (session.fileName && rec.fileName !== session.fileName) {
          rec.fileName = session.fileName;
        }
        if (evt.kind === "summary") {
          // Summary sub-state moved; the transcript on screen (and
          // its search/scroll) stays exactly as it is.
          if (key === currentTranscriptKey) renderSummary(rec);
        } else if (evt.state === "imported") {
          rec.transcript = session.transcript;
          renderList();
          showTranscript(key);
        } else {
          renderRecord(key, rec, evt);
        }
        break;
      }
    }
    if (session === liveSession) {
      renderLive(evt);
    }
  }

  function renderLive(evt) {
    const recording = evt.state === "recording";
    const busy = ["starting", "stopping"].includes(evt.state);
    recordBtn.disabled = busy;
    recordBtn.textContent = recording ? "■ Stop" : "● Record";
    recordBtn.classList.toggle("stopping", recording);
    timerEl.hidden = !(recording || evt.state === "stopping");
    if (recording) startTimer();
    else stopTimer();
    if (recording && evt.levelText) {
      levelEl.hidden = false;
      levelEl.textContent = evt.levelText;
      levelEl.className =
        "status" +
        (evt.levelQuality === "good" ? " ok" : evt.levelQuality === "silent" ? " error" : evt.levelQuality === "quiet" ? " warning" : "");
    } else if (!recording) {
      levelEl.hidden = true;
      levelEl.textContent = "";
    }
    if (evt.state === "failed" || evt.state === "cancelled") {
      setStatus(evt.text, evt.state === "failed" ? "error" : "");
    } else if (["queued", "processing", "importing"].includes(evt.state)) {
      setStatus(evt.text, "");
    } else if (evt.state === "imported") {
      setStatus("", "");
    } else if (recording) {
      setStatus("", "");
    }
    deviceSel.disabled = recording || busy;
    languageSel.disabled = recording || busy;
    // Not disabled while a test runs: the button is the test's Cancel
    // affordance then (see the click handler).
    testAudioBtn.disabled = recording || busy;
  }

  function startTimer() {
    stopTimer();
    const tick = () => {
      const ms = liveSession && liveSession.startedAt ? Date.now() - liveSession.startedAt : 0;
      timerEl.textContent = formatTimestamp(ms / 1000);
    };
    tick();
    timerId = setInterval(tick, 250);
  }

  function stopTimer() {
    if (timerId !== null) {
      clearInterval(timerId);
      timerId = null;
    }
  }

  // --- recordings list -------------------------------------------------------

  function addRecord({ jobId, fileName, session, recovered }) {
    const key = jobId || `pending-${Date.now()}`;
    records.set(key, { fileName, session, transcript: null, recovered: !!recovered });
    renderList();
    return key;
  }

  function renderList() {
    listEl.innerHTML = "";
    if (records.size === 0) {
      const li = document.createElement("li");
      li.className = "empty";
      li.textContent = "No recordings yet this session.";
      listEl.appendChild(li);
      return;
    }
    for (const [key, rec] of records) {
      const li = document.createElement("li");
      li.className = "capture-item";
      li.dataset.key = key;
      const name = document.createElement("span");
      name.className = "capture-name";
      name.textContent = rec.fileName || "Recording…";
      li.appendChild(name);
      const state = document.createElement("span");
      state.className = "capture-state";
      state.textContent = rec.transcript
        ? "Transcript ready"
        : rec.session
          ? rec.session.statusText()
          : "…";
      li.appendChild(state);
      if (rec.transcript) {
        const view = document.createElement("button");
        view.type = "button";
        view.className = "ghost-btn small";
        view.textContent = "View transcript";
        view.addEventListener("click", () => showTranscript(key));
        li.appendChild(view);
      }
      listEl.appendChild(li);
    }
  }

  function renderRecord(key, rec, evt) {
    // Targeted per-event refresh: the list row's name + state.
    const li = listEl.querySelector(`[data-key="${CSS.escape(key)}"]`);
    if (!li) {
      renderList();
      return;
    }
    const nameEl = li.querySelector(".capture-name");
    const stateEl = li.querySelector(".capture-state");
    if (nameEl && rec.fileName) nameEl.textContent = rec.fileName;
    if (stateEl) stateEl.textContent = rec.transcript ? "Transcript ready" : evt.text;
  }

  // --- transcript view -------------------------------------------------------

  function showTranscript(key) {
    const rec = records.get(key);
    if (!rec || !rec.transcript) return;
    currentTranscriptKey = key;
    transcriptNameEl.textContent = rec.fileName ? `— ${rec.fileName}` : "";
    searchInput.value = "";
    renderSegments(rec.transcript.segments, searchSegments(rec.transcript.segments, ""));
    renderSummary(rec);
    transcriptEl.hidden = false;
    transcriptEl.scrollIntoView({ block: "nearest" });
  }

  function renderSegments(segments, indices) {
    segmentsEl.innerHTML = "";
    if (indices.length === 0) {
      const li = document.createElement("li");
      li.className = "empty";
      li.textContent = segments.length === 0 ? "No speech detected in this recording." : "No segments match the search.";
      segmentsEl.appendChild(li);
      return;
    }
    for (const i of indices) {
      const seg = segments[i];
      const li = document.createElement("li");
      li.className = "segment";
      const time = document.createElement("button");
      time.type = "button";
      time.className = "segment-time";
      time.textContent = formatTimestamp(seg.start);
      time.title = `Jump to ${formatTimestamp(seg.start)}`;
      li.appendChild(time);
      const text = document.createElement("span");
      text.className = "segment-text";
      text.textContent = seg.text;
      li.appendChild(text);
      segmentsEl.appendChild(li);
    }
  }

  searchInput.addEventListener("input", () => {
    const rec = records.get(currentTranscriptKey);
    if (!rec || !rec.transcript) return;
    renderSegments(
      rec.transcript.segments,
      searchSegments(rec.transcript.segments, searchInput.value)
    );
  });

  $("meeting-copy").addEventListener("click", async () => {
    const rec = records.get(currentTranscriptKey);
    if (!rec || !rec.transcript) return;
    const text = transcriptText(rec.transcript.segments);
    try {
      await navigator.clipboard.writeText(text);
      setStatus("Transcript copied to the clipboard.", "");
    } catch {
      setStatus("Could not copy: clipboard access was denied.", "error");
    }
  });

  // --- summary (Slice 1) -------------------------------------------------------
  // Local-model summary over the imported transcript, via the same
  // spool as transcription. Rendered above the segments; every state
  // (queued with no runner, processing, failed with the runner's
  // reason, imported) is labeled honestly. Model text is rendered
  // with textContent only — never innerHTML.

  function renderSummary(rec) {
    const session = rec && rec.session;
    const segments = (rec && rec.transcript && rec.transcript.segments) || [];
    const busy =
      session && ["queued", "processing", "importing"].includes(session.summaryState);
    summarizeBtn.disabled = !session || segments.length === 0 || !!busy;
    summarizeBtn.title =
      segments.length === 0
        ? "Nothing to summarize: the transcript has no speech segments"
        : "Summarize locally — the transcript stays on this machine";
    summarizeBtn.textContent = busy ? "Summarizing…" : "Summarize";
    if (!session || session.summaryState === "idle") {
      summaryEl.hidden = true;
      summaryStatusEl.textContent = "";
      summaryBodyEl.innerHTML = "";
      copySummaryBtn.hidden = true;
      return;
    }
    summaryEl.hidden = false;
    summaryStatusEl.textContent = session.summaryStatusText();
    summaryStatusEl.className =
      "status" + (session.summaryState === "failed" ? " error" : "");
    summaryBodyEl.innerHTML = "";
    copySummaryBtn.hidden = !(session.summaryState === "imported" && session.summary);
    if (session.summaryState !== "imported" || !session.summary) return;
    const summary = session.summary;
    const provenance = document.createElement("p");
    provenance.className = "summary-provenance";
    provenance.textContent =
      `Local model: ${summary.model}. Action-item owner/due are ` +
      "model-extracted, not verified — nothing was auto-created from them.";
    summaryBodyEl.appendChild(provenance);
    const prose = document.createElement("p");
    prose.className = "summary-text";
    prose.textContent = summary.summary;
    summaryBodyEl.appendChild(prose);
    const decisionsHead = document.createElement("h4");
    decisionsHead.textContent = "Decisions";
    summaryBodyEl.appendChild(decisionsHead);
    if (summary.decisions.length === 0) {
      const none = document.createElement("p");
      none.className = "empty";
      none.textContent = "No decisions extracted.";
      summaryBodyEl.appendChild(none);
    } else {
      const list = document.createElement("ul");
      for (const decision of summary.decisions) {
        const li = document.createElement("li");
        li.textContent = decision;
        list.appendChild(li);
      }
      summaryBodyEl.appendChild(list);
    }
    const actionsHead = document.createElement("h4");
    actionsHead.textContent = "Action items";
    summaryBodyEl.appendChild(actionsHead);
    if (summary.actionItems.length === 0) {
      const none = document.createElement("p");
      none.className = "empty";
      none.textContent = "No action items extracted.";
      summaryBodyEl.appendChild(none);
    } else {
      const list = document.createElement("ul");
      for (const item of summary.actionItems) {
        const li = document.createElement("li");
        li.textContent = item.text;
        const extras = [];
        if (item.owner) extras.push(`owner (model-extracted): ${item.owner}`);
        if (item.due) extras.push(`due (model-extracted): ${item.due}`);
        if (extras.length > 0) {
          const meta = document.createElement("span");
          meta.className = "summary-action-meta";
          meta.textContent = ` (${extras.join("; ")})`;
          li.appendChild(meta);
        }
        list.appendChild(li);
      }
      summaryBodyEl.appendChild(list);
    }
  }

  summarizeBtn.addEventListener("click", async () => {
    const rec = records.get(currentTranscriptKey);
    if (!rec || !rec.session) return;
    try {
      await rec.session.summarize();
    } catch {
      // summarize() already moved the summary sub-state to failed
      // with the backend's reason; renderSummary shows it verbatim.
      renderSummary(rec);
    }
  });

  copySummaryBtn.addEventListener("click", async () => {
    const rec = records.get(currentTranscriptKey);
    if (!rec || !rec.session || !rec.session.summary) return;
    try {
      await navigator.clipboard.writeText(summaryText(rec.session.summary));
      setStatus("Summary copied to the clipboard.", "");
    } catch {
      setStatus("Could not copy: clipboard access was denied.", "error");
    }
  });

  // --- record / stop ----------------------------------------------------------

  recordBtn.addEventListener("click", async () => {
    if (liveSession && liveSession.state === "recording") {
      try {
        await liveSession.stopRecording();
      } catch (err) {
        setStatus(`Could not save the recording: ${(err && err.message) || err}`, "error");
      }
      return;
    }
    // PR #884 FR2: this attempt's selection and bound-result proof are
    // snapshotted ONCE, right here, and never re-read from the live
    // module/DOM state again — the FR1 residual was exactly a gap
    // where the picker (or a devicechange/new-test race) could drift
    // the selection or the binding between the proof and the actual
    // mic acquisition below. Freezing the picker/Test-audio/Record
    // controls for the duration (recordAttemptPending below) closes
    // the UI side of that gap; this snapshot closes the logic side —
    // even a change that slips through some other path cannot alter
    // what THIS attempt was proven against.
    const gen = meetingGeneration;
    recordAttemptPending = true;
    refreshControlAvailability();
    // Let any selection-change/devicechange re-proof already queued
    // (but not yet settled — see pendingDeviceProof) finish BEFORE
    // snapshotting below. Without this, a rapid A -> B -> A picker
    // flick whose own invalidation hadn't landed yet at the instant
    // Record was clicked could hand this attempt a stale,
    // about-to-be-invalidated boundTestResult. The picker is already
    // frozen above, so nothing NEW can queue from a user action after
    // this point; a genuine devicechange landing during the wait
    // legitimately extends the chain and must still be awaited.
    //
    // PR #884 FR3: a single `await pendingDeviceProof` does NOT do
    // that, despite the claim the comment above used to make — `await`
    // captures the promise the VARIABLE holds at the moment this line
    // runs, not a live binding to the variable itself. If a devicechange
    // lands while we're mid-wait and `queueDeviceProof` reassigns
    // `pendingDeviceProof` to a freshly chained promise, our already-
    // in-flight `await` resolves on the OLD promise and never sees the
    // new one — this attempt could then snapshot boundTestResult/
    // testResultInvalidated BEFORE that newer revalidation (which might
    // invalidate them) has actually run. Loop until the variable stops
    // changing out from under us instead — that is "follow the promise
    // until stable."
    let waitedOn = pendingDeviceProof;
    for (;;) {
      try {
        await waitedOn;
      } catch {
        /* a settled proof's own failure is not this attempt's concern */
      }
      if (pendingDeviceProof === waitedOn) break;
      waitedOn = pendingDeviceProof;
    }
    if (gen !== meetingGeneration) {
      recordAttemptPending = false;
      return;
    }
    const attemptSelection = deviceSel.value;
    const attemptBound = boundTestResult;
    const attemptInvalidated = testResultInvalidated;
    // The enumeration is the Record-time re-resolution that catches a
    // system default which moved without any picker change or
    // devicechange event reaching us first — the only await before
    // the mic is actually requested.
    const devices = attemptBound ? await listCurrentDevices() : null;
    if (gen !== meetingGeneration) {
      // Disposed while this attempt's own enumeration was in flight —
      // never mind touching torn-down state/DOM further.
      recordAttemptPending = false;
      return;
    }
    // PR #884 FR4: `devices` above is fetched FRESH, but
    // `attemptBound`/`attemptInvalidated` were snapshotted BEFORE this
    // enumeration await, and a devicechange landing and settling its
    // own revalidation entirely during that await (queued onto
    // pendingDeviceProof, which was already resolved by the time we
    // got here, so it runs and settles on its own, unobserved by
    // anything this attempt is still awaiting) can latch
    // testResultInvalidated / null out boundTestResult without this
    // attempt ever seeing it — the fresh devices list alone does not
    // carry that latched state. Evaluating preflight against the stale
    // snapshot in that case can authorize a binding the live state has
    // already invalidated. Re-check both against what they were at the
    // snapshot; any change during this await means the ground moved
    // and this attempt is no longer trustworthy — abort it rather than
    // reason from stale evidence.
    //
    // PR #884 FR5: that re-check alone still misses a devicechange that
    // QUEUES its own revalidation during this very await without
    // SETTLING it before listCurrentDevices() resolves —
    // `pendingDeviceProof` gets reassigned to a freshly chained promise
    // (see queueDeviceProof), but the revalidation itself is still
    // pending, so `boundTestResult`/`testResultInvalidated` above have
    // not changed YET and the re-check sees no difference. The promise
    // identity itself is the earlier signal: if `pendingDeviceProof` no
    // longer `===` the stable value this attempt waited on, a proof is
    // in flight whose outcome this attempt's snapshot cannot reflect —
    // abort on that alone, before its outcome even matters.
    if (
      pendingDeviceProof !== waitedOn ||
      boundTestResult !== attemptBound ||
      testResultInvalidated !== attemptInvalidated
    ) {
      setStatus(
        "The microphone or test result changed while starting to record — click Record again.",
        "error"
      );
      recordAttemptPending = false;
      refreshControlAvailability();
      return;
    }
    const preflight = evaluateBoundPreflight(attemptBound, {
      selection: attemptSelection,
      devices,
      invalidated: attemptInvalidated,
    });
    if (preflight.block) {
      setStatus(preflight.text, "error");
      recordAttemptPending = false;
      refreshControlAvailability();
      return;
    }
    liveSession = newSession();
    // Register the record early so a fast stop still has somewhere to land.
    const key = addRecord({ jobId: null, fileName: "Recording…", session: liveSession });
    liveSession._recordKey = key;
    // A proven "system default" binding pins acquisition to the
    // CONCRETE physical device the proof just resolved, not to the
    // bare alias again — asking for "default" a second time here would
    // let the OS resolve it independently, reopening the exact race
    // this fix round closes. No bound result (the pristine, never-
    // tested path) keeps asking for whatever the system default is now
    // — unauthenticated by design, unchanged from before this fix.
    const acquireDeviceId =
      isDefaultDeviceSelection(attemptSelection) && preflight.resolvedDeviceId
        ? preflight.resolvedDeviceId
        : attemptSelection;
    const expectedIdentity = {
      deviceId: preflight.resolvedDeviceId || null,
      groupId: preflight.resolvedGroupId || null,
    };
    try {
      await liveSession.startRecording({
        deviceId: acquireDeviceId,
        languageHint: languageSel.value,
        expectedIdentity,
      });
      if (gen !== meetingGeneration) {
        // PR #884 FR4: disposed while startRecording's own acquisition
        // (getUserMedia) or upload-begin await was in flight.
        // MeetingSession's own fence (meeting-core.js) already released
        // the late stream and cancelled any late upload before this
        // resolved — never mind continuing into refreshDevices/
        // setStatus on a torn-down component.
        recordAttemptPending = false;
        return;
      }
      await refreshDevices(false);
      if (preflight.text) setStatus(preflight.text, "warning");
    } catch (err) {
      if (gen !== meetingGeneration) {
        recordAttemptPending = false;
        return;
      }
      // startRecording already moved the session to failed and emitted;
      // the record row shows the error. A verified identity mismatch
      // additionally latches the fail-closed state: the binding that
      // authorized this attempt just proved unreliable, so riding it
      // again must not be possible — only a fresh test of the selected
      // microphone can clear it.
      if (err && err.name === "MicrophoneIdentityMismatchError") {
        invalidateTestResult("device-change");
      }
    } finally {
      if (gen === meetingGeneration) {
        recordAttemptPending = false;
        refreshControlAvailability();
      }
    }
  });

  // --- test audio --------------------------------------------------------
  // Confirms the SELECTED microphone (same deviceSel the recorder above
  // uses) is actually receiving sound: records ~5s, draws a live waveform
  // off the real samples, and refuses to call silence a pass.

  const testAudioSession = new TestAudioSession({
    invoke,
    onEvent: onTestAudioEvent,
  });

  function setTestAudioStatus(text, kind) {
    testAudioStatusEl.textContent = text || "";
    testAudioStatusEl.className = "status" + (kind ? " " + kind : "");
  }

  function drawWaveform(samples) {
    if (!testAudioCtx) return;
    const w = testAudioCanvas.width;
    const h = testAudioCanvas.height;
    testAudioCtx.clearRect(0, 0, w, h);
    if (!samples || samples.length === 0) return;
    testAudioCtx.beginPath();
    const midY = h / 2;
    const step = w / samples.length;
    for (let i = 0; i < samples.length; i += 1) {
      const x = i * step;
      const y = midY - samples[i] * midY;
      if (i === 0) testAudioCtx.moveTo(x, y);
      else testAudioCtx.lineTo(x, y);
    }
    testAudioCtx.strokeStyle = "#4caf50";
    testAudioCtx.lineWidth = 1.5;
    testAudioCtx.stroke();
  }

  function onTestAudioEvent(evt) {
    // PR #884 FR2: never re-enable Record while one of its own attempts
    // is mid-preflight — a test-audio event firing in that window must
    // not relax the freeze the click handler just set.
    recordBtn.disabled = recordAttemptPending || testAudioSession.active || !!(liveSession && liveSession.active);
    if (evt.state === "starting") {
      // A new test beginning invalidates any prior bound result: from
      // here until a fresh save, the selected input has no completed
      // test, and Record must not ride the older verdict.
      invalidateTestResult("test-begin");
      testAudioBtn.textContent = "Cancel test";
      testAudioCanvas.hidden = false;
      testAudioResultEl.textContent = "";
      setTestAudioStatus("Starting the microphone…", "");
    } else if (evt.state === "recording") {
      setTestAudioStatus(`Recording test clip… ${(evt.elapsedMs / 1000).toFixed(1)}s`, "");
      if (evt.waveform) drawWaveform(evt.waveform);
    } else if (evt.state === "stopping") {
      setTestAudioStatus("Measuring the clip…", "");
    } else if (evt.state === "saved") {
      const r = evt.result;
      bindTestResult(r);
      testAudioBtn.textContent = "Test audio";
      setTestAudioStatus(r.text, r.captured ? "ok" : "error");
      testAudioResultEl.textContent = r.path ? `Saved to: ${r.path}` : "";
    } else if (evt.state === "failed") {
      // A failed test leaves no authorization behind: the prior bound
      // result was already invalidated when this test began, and the
      // fail-closed latch stays set until a test saves.
      invalidateTestResult("test-failed");
      pendingTestSelection = null;
      testAudioBtn.textContent = "Test audio";
      setTestAudioStatus(`Test audio failed: ${evt.reason || "unknown error"}`, "error");
      testAudioCanvas.hidden = true;
    } else if (evt.state === "cancelled") {
      invalidateTestResult("test-cancelled");
      pendingTestSelection = null;
      testAudioBtn.textContent = "Test audio";
      setTestAudioStatus("Test audio cancelled.", "");
      testAudioCanvas.hidden = true;
    }
  }

  testAudioBtn.addEventListener("click", async () => {
    if (testAudioSession.active) {
      // The button is the running test's Cancel affordance; cancelling
      // invalidates the binding via the cancelled event above.
      testAudioSession.cancel();
      return;
    }
    // Capture the selection NOW: the saved result binds to this
    // device even if the picker moves while the test runs.
    pendingTestSelection = deviceSel.value;
    invalidateTestResult("test-begin");
    const dev = deviceSel.options[deviceSel.selectedIndex];
    try {
      await testAudioSession.start({
        deviceId: pendingTestSelection,
        deviceLabel: dev ? dev.textContent : "",
      });
    } catch {
      // start() already moved the session to failed and emitted; the
      // status line above shows the error.
    }
  });

  // --- microphone picker -------------------------------------------------------
  // Labels are empty until permission is granted; after a successful
  // getUserMedia the list refreshes with real microphone names.

  async function refreshDevices(announce) {
    const gen = meetingGeneration;
    const seq = ++refreshDevicesSeq;
    try {
      const probe = newSession();
      const devices = await probe.listInputDevices();
      probe.dispose();
      // Post-await fence: disposed, or a newer refreshDevices call
      // has started since — this enumeration is stale; applying it
      // would clobber the picker and could invalidate a bound test
      // result based on out-of-date device evidence.
      if (gen !== meetingGeneration || seq !== refreshDevicesSeq) return;
      const prev = deviceSel.value;
      deviceSel.innerHTML = "";
      const def = document.createElement("option");
      def.value = "";
      def.textContent = devices.length > 0 ? "System default" : "System default";
      deviceSel.appendChild(def);
      for (const d of devices) {
        const opt = document.createElement("option");
        opt.value = d.deviceId;
        opt.textContent = d.label || `Microphone ${deviceSel.length}`;
        deviceSel.appendChild(opt);
      }
      if ([...deviceSel.options].some((o) => o.value === prev)) {
        deviceSel.value = prev;
      }
      // A programmatic selection drift (the previously selected device
      // vanished from the enumeration, so the picker fell back) is a
      // device change like any other: the bound result no longer names
      // the selected input.
      if (boundTestResult && boundTestResult.selection !== deviceSel.value) {
        invalidateTestResult("device-change");
      }
      if (announce && devices.length === 0) {
        setStatus("No microphones listed — the browser will ask for permission when you record.", "");
      }
    } catch {
      /* best effort: the picker keeps its default */
    }
  }

  deviceSel.addEventListener("change", () => {
    // Applied on the next recording. A bound test result survives the
    // change only if the identity proof still holds for the new
    // selection — picking the same physical microphone by name after
    // testing it as the system default is not a device change, while
    // A -> B is, and switching back does not resurrect an invalidated
    // result. The proof here is eager UX; Record re-proves regardless,
    // so a Record click that lands before this enumeration resolves
    // still cannot ride a stale binding.
    const selectionAtChange = deviceSel.value;
    queueDeviceProof(() => revalidateBindingAfterSelectionChange(selectionAtChange));
  });

  async function revalidateBindingAfterSelectionChange(selectionAtChange) {
    const snapshot = boundTestResult;
    if (!snapshot) {
      invalidateTestResult("device-change");
      return;
    }
    const devices = await listCurrentDevices();
    if (boundTestResult !== snapshot) return; // a fresher bind/invalidate won the race
    // Judge the selection captured AT the change, not whatever the
    // picker shows now: a rapid A -> B -> A must still latch the
    // invalidation the B step earned, instead of collapsing into
    // "still A" by the time the enumeration resolves.
    const verdict = evaluateBoundPreflight(snapshot, {
      selection: selectionAtChange,
      devices,
      invalidated: testResultInvalidated,
    });
    if (verdict.block && verdict.reason !== "silent") {
      invalidateTestResult("device-change");
      if (deviceSel.value === selectionAtChange) {
        setStatus(
          "Microphone changed — run Test audio for the selected microphone before recording.",
          "warning"
        );
      }
    }
  }

  // The system default can move without the picker changing (headset
  // plugged/unplugged, OS default switched). A devicechange re-proves
  // the binding eagerly so the user hears about it before Record; the
  // Record-time proof remains the backstop for changes no event
  // announced. Only proof failures invalidate here — a bound result
  // that is merely silent is still bound (Record blocks on level).
  const mediaDevicesRef =
    typeof navigator !== "undefined" ? navigator.mediaDevices : null;
  async function onDeviceChange() {
    const snapshot = boundTestResult;
    if (!snapshot) return;
    const devices = await listCurrentDevices();
    if (boundTestResult !== snapshot) return; // a fresher bind/invalidate won the race
    const verdict = evaluateBoundPreflight(snapshot, {
      selection: deviceSel.value,
      devices,
      invalidated: testResultInvalidated,
    });
    if (verdict.block && verdict.reason !== "silent") {
      invalidateTestResult("devicechange");
      setStatus(
        "Audio devices changed — run Test audio for the selected microphone before recording.",
        "warning"
      );
    }
  }
  function onDeviceChangeEvent() {
    queueDeviceProof(onDeviceChange);
  }
  if (mediaDevicesRef && typeof mediaDevicesRef.addEventListener === "function") {
    mediaDevicesRef.addEventListener("devicechange", onDeviceChangeEvent);
  }

  // --- crash recovery ----------------------------------------------------------
  // Runs once at startup: any `.meeting.part` file left by a crash is
  // finalized by the backend and handed back with a fresh transcription
  // job, which we adopt and poll like a normal recording.

  async function recover() {
    let found = [];
    try {
      found = await invoke("meeting_recover", {});
    } catch (err) {
      setStatus(`Recovery check failed: ${(err && err.message) || err}`, "error");
      return;
    }
    if (!found || found.length === 0) return;
    for (const item of found) {
      const session = newSession();
      const key = addRecord({
        jobId: item.jobId,
        fileName: item.fileName,
        session,
        recovered: true,
      });
      session._recordKey = key;
      const note = document.createElement("div");
      note.className = "recovered-note";
      note.textContent = `Recovered an interrupted recording (${item.fileName}) — transcription queued.`;
      recoveredEl.appendChild(note);
      session.adoptJob(item.jobId, item.fileName);
    }
  }

  refreshDevices(true).finally(() => recover());

  return {
    /** For tests / embedding hosts. */
    get sessions() {
      return [...records.values()].map((r) => r.session);
    },
    dispose() {
      // Fences any Record attempt whose own preflight await is still
      // in flight (see the click handler's `gen` check) — it resumes
      // into a disposed component and bails instead of creating a
      // session or touching torn-down DOM.
      meetingGeneration += 1;
      stopTimer();
      if (mediaDevicesRef && typeof mediaDevicesRef.removeEventListener === "function") {
        mediaDevicesRef.removeEventListener("devicechange", onDeviceChangeEvent);
      }
      for (const rec of records.values()) {
        try {
          rec.session.dispose();
        } catch {
          /* best effort */
        }
      }
      testAudioSession.dispose();
    },
  };
}

// Auto-mount when loaded as a page script next to index.html.
if (typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", () => {
    const mount = document.getElementById("meeting-mount");
    if (mount && !mount.dataset.mounted) {
      mount.dataset.mounted = "1";
      try {
        renderMeetingControls(mount, {});
      } catch (e) {
        mount.textContent = `Meeting mode could not start: ${e.message || e}`;
      }
    }
  });
}
