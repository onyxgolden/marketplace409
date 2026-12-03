// FORGE Capture — Narration mode UI driver (ui/narration.js).
//
// ES module (no bundler): loaded via <script type="module"> in index.html.
// Owns the Narration tab DOM: presenter + consent registry, script table,
// narration job create/poll/result, human acceptance, and the jobs list.
//
// All pure logic lives in narration-core.js (script validation, WebVTT,
// status labels — unit-tested under vitest); the Rust backend owns the
// consent registry, enrollment store, and job spool; the local runner
// owns TTS + FFmpeg assembly. Capture itself never touches the network
// and never uploads.
//
// Narration only: no face/avatar UI anywhere in this tab. A consent
// receipt is required before any job is created — the backend enforces
// the preflight; this tab surfaces its errors honestly.
//
// Save to FORGE: the existing opt-in upload (ui/forge-upload.js) has no
// file-path entry point — it uploads in-memory PNG/JPEG/WebM bytes
// (<=25 MB) and rejects MP4 — and there is no Tauri command to read the
// finished render's bytes back. So the finished output is shown with its
// local path and a plain note instead of a pretend upload button. Do not
// invent an upload path here.

import {
  NARRATION_POLL_MS,
  validateScriptSegments,
  formatSec,
  consentStatusLabel,
  enrollmentStatusLabel,
  acceptanceVerdictLabel,
} from "./narration-core.js";

/**
 * Bounded active-play recheck window (FR4/P1.2): while a preview
 * video plays, the gate is re-invoked at most once per this long
 * (on `timeupdate`). A revocation in another process is observed at
 * the next recheck at the latest.
 */
export const PLAY_RECHECK_MS = 10_000;

// FR5/P1.1 — bounded authorization lease: a play authorization
// must be proven within one recheck window. A gate that has not
// answered by the deadline is treated as a denial (the video is
// cleared); a late answer is discarded, never applied.
export const PLAY_AUTH_LEASE_MS = 10_000;

// FR7/P1.3 — one visibility listener per preview container at a
// time. A replacement render detaches the previous render's
// listener (a stale handler must never act on a newer video),
// and denial/disposal detaches the current one. Keyed by
// container (WeakMap, so a discarded container releases its
// entry).
// FR8/P1 — the entry is OWNER-SPECIFIC: it stores the owning
// preview's disposal closure and a unique owner token. A stale
// preview's late denial/timeout must never detach a newer
// preview's listener, and replacing/disposing a preview must
// synchronously invalidate the old preview (its gate sequence,
// timers, and media source) — not merely remove its handler.
const previewVisibilityListeners = new WeakMap();

// Real-WebView evidence (2026-12-03) confirmed `visibilitychange`
// never fires on this platform for a real minimize/restore or
// Alt+Tab away-and-back — WebView2 does not forward OS visibility
// to the DOM here, so this gate was never actually reachable by
// those real actions. The Rust side now forwards the real
// `Focused(false)` window event as this DOM custom event; it is
// listened for alongside `visibilitychange` through the exact same
// owner-tracked attach/detach/dispose so a stale owner can never
// react to either one after replacement or disposal.
const FOCUS_LOST_EVENT = "forge-window-focus-changed";

function attachVisibilityListener(container, doc, handler, dispose) {
  // Replacing a preview first synchronously disposes the previous
  // owner: its pending gate is invalidated (so late answers are
  // discarded by generation), its timers are cleared, and its
  // media source is removed — before the new guard is installed.
  disposePreviewVisibility(container);
  const owner = {};
  previewVisibilityListeners.set(container, { doc, handler, dispose, owner });
  doc.addEventListener("visibilitychange", handler);
  doc.addEventListener(FOCUS_LOST_EVENT, handler);
  return owner;
}

function detachVisibilityListener(container, owner) {
  const current = previewVisibilityListeners.get(container);
  if (!current) return;
  // Detach only when the caller still owns the entry: a stale
  // preview's denial must never remove a newer preview's
  // listener. A null owner (no preview ever attached) matches
  // any entry, for callers without an owner token.
  if (owner != null && current.owner !== owner) return;
  // The stored document is used: a stale caller must not supply
  // a document that detaches someone else's handler.
  if (current.doc && typeof current.doc.removeEventListener === "function") {
    current.doc.removeEventListener("visibilitychange", current.handler);
    current.doc.removeEventListener(FOCUS_LOST_EVENT, current.handler);
  }
  previewVisibilityListeners.delete(container);
}

// Synchronously dispose whichever preview currently owns the
// container's visibility guard: invoke its owner-specific
// disposal (invalidate its pending gate, clear its timers and
// media source), then remove its handler. Used on replacement
// (before the new guard is installed) and on disposal/
// invalidation. A throwing disposal must not break the detach.
function disposePreviewVisibility(container) {
  const current = previewVisibilityListeners.get(container);
  if (!current) return;
  if (typeof current.dispose === "function") {
    try {
      current.dispose();
    } catch {
      /* disposal is best-effort; the detach below still runs */
    }
  }
  if (current.doc && typeof current.doc.removeEventListener === "function") {
    current.doc.removeEventListener("visibilitychange", current.handler);
    current.doc.removeEventListener(FOCUS_LOST_EVENT, current.handler);
  }
  previewVisibilityListeners.delete(container);
}

function defaultInvoke(cmd, args) {
  return window.__TAURI_INTERNALS__.invoke(cmd, args);
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let v = n;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u += 1;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[u]}`;
}

function errText(err) {
  return (err && err.message) || String(err);
}

/** File name portion of a path (either separator). */
export function fileNameOf(path) {
  const p = String(path || "");
  const parts = p.split(/[/\\]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : p;
}

/**
 * Turn a local file path into a <video> src the Tauri webview can load.
 * Tauri v2 exposes convertFileSrc on __TAURI_INTERNALS__ (no
 * @tauri-apps/api dependency in this app). Returns null when the bridge
 * cannot do it — the caller then shows the path as text instead.
 */
function previewSrcForPath(path) {
  try {
    const internals = window.__TAURI_INTERNALS__;
    if (internals && typeof internals.convertFileSrc === "function") {
      return internals.convertFileSrc(path);
    }
  } catch {
    /* fall through to the text-only fallback */
  }
  return null;
}

/** Every <video> under an element, by tree walk (no querySelectorAll
 * dependency, so fake DOMs work too). */
function videosIn(el) {
  const out = [];
  const walk = (node) => {
    if (!node) return;
    if (node.tagName === "VIDEO") out.push(node);
    for (const child of node.children || []) walk(child);
  };
  walk(el);
  return out;
}

/** Pause a video element if it can be paused; never throws. */
function pauseVideo(video) {
  if (video && typeof video.pause === "function") {
    try {
      video.pause();
    } catch {
      /* a detached or already-paused element */
    }
  }
}

/**
 * Render one job's preview, gated on the managed-output store.
 *
 * The local convertFileSrc preview is a managed-output consumer, not
 * exempt (FR2/P1.3): the path comes from the backend gate
 * (`narration_preview_output`), which returns the absolute path only
 * when the row is active, the intent COMMITTED, the authorization
 * live, and the bytes live — resolved under the presenter lock then
 * the registry lock. The result record's `output_file` is a bare
 * file name and is NEVER fed to convertFileSrc: it is shown as text
 * only. A denial, an error, or a non-string gate return pauses +
 * removes any video already in the container and shows a note — and
 * never directs the user to open the file in an external player:
 * a denial means "not authorized", not "the bridge could not do it".
 *
 * FR3/P1.2 — the preview is bound to the generation that asked for
 * it. `deps.isCurrent` (supplied by the controls) must stay true
 * from the gate call until the video is appended; a request that
 * resolves after a job switch, a revocation, a new render, or
 * disposal is discarded, never appended. Playback revalidates the
 * gate on every play: a denial pauses + removes the video and shows
 * a note. There is no cross-process push for revocation — the
 * supported mechanism is this bounded recheck (on render and on
 * play); a revocation in another process is observed at the next
 * recheck, and files already exported outside managed storage
 * cannot be recalled. `deps` is { invoke, createElement,
 * previewSrcForPath, isCurrent, monotonicNow, now, setTimeout,
 * clearTimeout, document } for tests; production defaults are the
 * Tauri invoke, document.createElement, the module's
 * previewSrcForPath, always-current, performance.now (monotonic),
 * and the global timers and document. `now` (Date.now) is kept
 * only as a fallback clock for tests that inject it; the lease
 * never reads the wall clock (see FR6 below).
 *
 * FR4/P1.2 — play authorization happens BEFORE playback, not after:
 * the `play` handler pauses synchronously, then gates, and resumes
 * only on a one-shot authorization bound to the exact path this
 * preview was issued for (a changed path denies). While the video
 * plays, a bounded recheck (PLAY_RECHECK_MS, on `timeupdate`)
 * re-gates; a denial clears the source and removes the video.
 *
 * FR5/P1.1 — the FR4 gate had two holes, both closed here. (1)
 * REENTRY: the handler returned before pausing while a gate was
 * already pending, so a second press played unauthorized — now
 * EVERY unauthorized play pauses synchronously FIRST, including
 * reentrant presses, before any early return. (2) UNBOUNDED
 * PENDING AUTHORIZATION: a hung gate left the video paused forever
 * with no deadline, and the recheck stamped the lease before the
 * gate succeeded — now every gate runs under a bounded lease
 * (PLAY_AUTH_LEASE_MS, on `deps.setTimeout`, injectable for
 * tests): on expiry the video is cleared and the gate's sequence
 * is invalidated, so a late answer is discarded; the lease is
 * stamped only on a successful gate; the one-shot resume is bound
 * to the gate sequence that issued it and to a still-current
 * preview, so a stale resume (newer gate started, or revoked)
 * clears the video instead of playing it. The native `play`
 * notification alone cannot guarantee zero initial frames; the
 * source is assigned only after the render-time gate succeeds,
 * and it is cleared on every denial, expiry, and invalidation.
 *
 * FR6/P1.1 — the FR5 lease was a pending-gate lease only, and it
 * read the wall clock. Two holes, both closed here. (1) ACTIVE
 * LEASE: on a successful gate the timer was cleared, so active
 * playback expiry depended entirely on timeupdate events and
 * Date.now — a suppressed/delayed timeupdate or a backward clock
 * adjustment extended authorization indefinitely. Now the lease
 * is enforced on a MONOTONIC clock (performance.now in
 * production; `deps.monotonicNow` in tests, falling back to the
 * injected `deps.now` fake), with explicit absolute pending and
 * active deadlines: an independent active-expiry timer pauses and
 * re-gates at the active deadline even when no timeupdate ever
 * arrives, and the deadline is checked at the IPC response and
 * again at the resume, so a late answer is discarded even when
 * the lease timer itself fired late. (2) VISIBILITY: a
 * backgrounded page pauses (never play unseen), and returning to
 * view with an expired lease re-gates immediately. A stale
 * one-shot resume past the active deadline clears the video
 * instead of playing. Every staleness path fails closed.
 */
export async function renderNarrationPreview(jobResultEl, result, deps = {}) {
  const invoke = deps.invoke || defaultInvoke;
  const createEl = deps.createElement || ((tag) => document.createElement(tag));
  const toSrc = deps.previewSrcForPath || previewSrcForPath;
  const isCurrent = deps.isCurrent || (() => true);
  const render = (result && result.render) || {};
  if (!render.output_file) return;

  const outLabel = createEl("p");
  outLabel.textContent = `Narrated output: ${render.output_file}`;
  jobResultEl.appendChild(outLabel);

  // A denial must not leave a stale video playing: pause + remove
  // every video in the container, then show the note — but only
  // when this request is still current, so a late denial never
  // clears a newer render's video.
  function denyNote(text) {
    if (!isCurrent()) return;
    for (const video of videosIn(jobResultEl)) {
      pauseVideo(video);
      if (typeof video.remove === "function") {
        try {
          video.remove();
        } catch {
          /* already detached */
        }
      }
    }
    const note = createEl("p");
    note.className = "hint";
    note.textContent = text;
    jobResultEl.appendChild(note);
  }

  // Preview mirrors record.js: a <video> element fed from the local
  // file. No blob exists here (the render lives on disk), so the path
  // goes through Tauri's file-URL conversion — but only for the path
  // the backend gate just returned for THIS job; when the gate denies
  // or the bridge cannot do that, the path above is the honest
  // fallback.
  let gatedPath = null;
  try {
    gatedPath = await invoke("narration_preview_output", { jobId: result.job_id });
  } catch (err) {
    denyNote(
      `In-app preview is unavailable for this output: ${errText(err)}`,
    );
    return;
  }
  if (!isCurrent()) return;
  if (!gatedPath || typeof gatedPath !== "string") {
    denyNote("In-app preview is unavailable for this output.");
    return;
  }
  const src = toSrc(gatedPath);
  if (!src) {
    denyNote(
      "In-app preview is unavailable for this file path in this build.",
    );
    return;
  }
  const video = createEl("video");
  video.controls = true;
  video.preload = "metadata";
  video.style.maxWidth = "100%";
  video.src = src;
  // Clear a video completely: pause, drop the source so no further
  // frame can play, and detach it. Used on every denial and
  // revocation, including partial failure — a denied video must
  // never keep its source around for a later play.
  function clearVideo(video) {
    pauseVideo(video);
    try {
      video.removeAttribute("src");
    } catch {
      /* no src to drop */
    }
    try {
      if (typeof video.load === "function") video.load();
    } catch {
      /* already detached */
    }
    if (typeof video.remove === "function") {
      try {
        video.remove();
      } catch {
        /* already detached */
      }
    }
  }

  // Playback authorization (FR4/P1.2): the native `play` event is a
  // notification, not a cancellable pre-play authorization — by the
  // time it fires the media is already starting. So the handler
  // PAUSES synchronously first, then gates, and only resumes (via
  // one authorized play() call) when the gate returns the exact path
  // this preview was issued for. A denial, a changed path, or a
  // stale request clears the video — nothing plays while
  // authorization is pending. While the video plays, a bounded
  // recheck (PLAY_RECHECK_MS, on `timeupdate`) re-gates; a denial
  // then clears the media the same way. There is no cross-process
  // push for revocation — the supported mechanism is this bounded
  // recheck (on render, on play, and while playing); a revocation
  // in another process is observed at the next recheck, and files
  // already exported outside managed storage cannot be recalled.
  // FR6/P1.1 — the lease clock is MONOTONIC: performance.now in
  // production (immune to wall-clock adjustment), `deps.monotonicNow`
  // in tests, falling back to the injected `deps.now` fake (the
  // pre-FR6 tests inject their fake clock as `now`). The wall
  // clock is never read for a lease decision: a backward jump
  // must not extend authorization.
  const monoNow =
    deps.monotonicNow ||
    deps.now ||
    (() =>
      typeof performance !== "undefined" &&
      typeof performance.now === "function"
        ? performance.now()
        : Date.now());
  const setTimeoutFn = deps.setTimeout || setTimeout;
  const clearTimeoutFn = deps.clearTimeout || clearTimeout;
  // FR7/P1.3 — the document is resolved up here, before any gate
  // helper, so no helper can ever run before it initializes (the
  // hidden guards in gateAndResume/resumeAuthorized read it).
  const doc =
    deps.document || (typeof document !== "undefined" ? document : null);
  // FR5/P1.1 — gate sequence: every gate start bumps `gateSeq`, so
  // a late answer (superseded by a newer gate, or by a lease
  // expiry) is discarded, never applied. The one-shot resume is
  // bound to the sequence that issued it.
  let gateSeq = 0;
  let revalidating = false;
  let authorizedResume = false;
  let authorizedResumeGeneration = -1;
  let lastAuthorizedAt = 0;
  let leaseTimer = null;
  // FR6/P1.1 — absolute deadlines on the monotonic clock (ms):
  // `pendingDeadline` bounds the gate now in flight;
  // `activeDeadline` bounds the playback the last successful gate
  // authorized. 0 means "no deadline armed" and reads as expired.
  let pendingDeadline = 0;
  let activeDeadline = 0;
  let activeTimer = null;
  // FR8/P1 — the owner token for this preview's visibility
  // listener, returned by attachVisibilityListener. Only this
  // preview may detach its own entry; a stale preview's denial
  // passes a token that no longer matches and detaches nothing.
  let visibilityOwner = null;

  function clearLease() {
    if (leaseTimer !== null) {
      try {
        clearTimeoutFn(leaseTimer);
      } catch {
        /* timer already gone */
      }
      leaseTimer = null;
    }
  }

  // FR6/P1.1 — disarm the independent active-expiry timer.
  function clearActiveTimer() {
    if (activeTimer !== null) {
      try {
        clearTimeoutFn(activeTimer);
      } catch {
        /* timer already gone */
      }
      activeTimer = null;
    }
  }

  // FR7/P1.3 — invalidate the pending authorization: bump the
  // gate sequence so any late answer is discarded, drop the
  // revalidating flag and the one-shot resume, clear the lease
  // and the active timer, and expire both deadlines. Hiding the
  // page invalidates the gate instead of merely pausing: a gate
  // that answers while hidden must never resume playback unseen.
  // The video itself is left in place (paused by the caller) so
  // a later user press can gate fresh — only the authorization
  // is withdrawn.
  function invalidatePendingGate() {
    gateSeq += 1;
    revalidating = false;
    authorizedResume = false;
    clearLease();
    clearActiveTimer();
    pendingDeadline = 0;
    activeDeadline = 0;
  }

  // FR8/P1 — this preview's owner-specific disposal, stored in
  // the container's visibility entry and invoked synchronously
  // when the preview is replaced or disposed: invalidate its
  // pending gate (a late answer is then discarded by generation),
  // clear its timers, and remove its media source, so no stale
  // callback or timer from this preview can act after a newer
  // preview owns the container.
  function disposePreview() {
    invalidatePendingGate();
    clearVideo(video);
  }

  // FR6/P1.1 — arm the independent active-expiry timer: it fires
  // at the active deadline even when no timeupdate arrives
  // (suppressed or throttled media events must not extend
  // authorization). On fire it pauses and re-gates; a pending
  // gate or a paused video needs nothing from it.
  function armActiveTimer() {
    clearActiveTimer();
    const delay = Math.max(0, activeDeadline - monoNow());
    activeTimer = setTimeoutFn(() => {
      activeTimer = null;
      if (revalidating) return; // the pending gate's lease governs
      if (video.paused) return; // nothing playing to expire
      if (!isCurrent()) return; // a newer render owns the video now
      if (monoNow() < activeDeadline) return; // not expired yet
      startRecheckGate();
    }, delay);
  }

  // Deny the current preview: clear the video and, when this
  // request is still current, show a note. A late denial never
  // clears a newer render's video.
  function denyCurrent(text) {
    // FR7/P1.3 — denial removes the visibility listener: a
    // denied preview has no gate left to guard.
    // FR8/P1 — ownership-checked: a stale preview's denial
    // passes a token that no longer matches the entry (a newer
    // preview owns it) and detaches nothing.
    detachVisibilityListener(jobResultEl, visibilityOwner);
    clearLease();
    clearActiveTimer();
    activeDeadline = 0;
    pendingDeadline = 0;
    clearVideo(video);
    if (isCurrent()) {
      const note = createEl("p");
      note.className = "hint";
      note.textContent = text;
      jobResultEl.appendChild(note);
    }
  }

  // Arm the bounded lease for the gate with sequence `seq`: if the
  // gate has not answered by the deadline, the video is cleared
  // and the gate's sequence is invalidated, so a late answer can
  // never resume it.
  function armLease(seq) {
    clearLease();
    pendingDeadline = monoNow() + PLAY_AUTH_LEASE_MS;
    leaseTimer = setTimeoutFn(() => {
      leaseTimer = null;
      if (seq !== gateSeq || !revalidating) return;
      // Invalidate the pending gate FIRST: its late answer must be
      // discarded, never applied.
      gateSeq += 1;
      revalidating = false;
      authorizedResume = false;
      denyCurrent("In-app preview is no longer available for this output.");
    }, PLAY_AUTH_LEASE_MS);
  }

  // Resume playback through the one-shot authorization issued by
  // the gate with sequence `seq`: the play event the resume itself
  // causes consumes the token. The lease is stamped only here, on
  // a successful gate — never before the gate answers. The active
  // deadline is checked again here, at the resume itself: a token
  // whose deadline passed between the response and the play must
  // never play.
  function resumeAuthorized(seq) {
    // FR7/P1.3 — never resume while hidden, even if the gate
    // answered before the page hid (defense in depth: the gate
    // itself already refuses to resume while hidden).
    if (doc && doc.hidden) return;
    if (monoNow() >= pendingDeadline) {
      // The gate answered after its deadline (the lease timer
      // itself may be delayed): the authorization is stale.
      denyCurrent("In-app preview is no longer available for this output.");
      return;
    }
    authorizedResume = true;
    authorizedResumeGeneration = seq;
    lastAuthorizedAt = monoNow();
    activeDeadline = lastAuthorizedAt + PLAY_RECHECK_MS;
    armActiveTimer();
    try {
      const playPromise = video.play();
      if (playPromise && typeof playPromise.catch === "function") {
        playPromise.catch(() => {
          authorizedResume = false;
        });
      }
    } catch {
      authorizedResume = false;
    }
  }

  // One gate round: ask the backend whether this preview is still
  // authorized, and resume only on an exact-path allow for the
  // current generation. Returns nothing; the outcome is applied
  // inside. `seq` is the gate's sequence; a stale (superseded or
  // lease-expired) round applies nothing.
  async function gateAndResume(seq) {
    try {
      const fresh = await invoke("narration_preview_output", {
        jobId: result.job_id,
      });
      if (seq !== gateSeq) return; // a newer gate owns the answer
      // FR7/P1.3 — never resume while hidden: the page hid after
      // this gate started, so the answer is discarded even when
      // the sequence is still current (a gate started while the
      // page was hidden must not play either). Visible return
      // plays nothing on its own — the next user press gates
      // fresh.
      if (doc && doc.hidden) return;
      if (monoNow() >= pendingDeadline) {
        // The answer arrived after its deadline (the lease timer
        // itself may have fired late): it is stale, never applied.
        denyCurrent("In-app preview is no longer available for this output.");
        return;
      }
      if (!fresh || typeof fresh !== "string") {
        throw new Error("preview denied");
      }
      // One-shot authorization, bound to the exact path this
      // preview was issued for: a gate that returns a different
      // path (another job's output, a re-published file) is a
      // denial, never a resume.
      if (fresh !== gatedPath) {
        throw new Error("preview path changed");
      }
      if (!isCurrent()) {
        clearActiveTimer();
        clearVideo(video);
        return;
      }
      resumeAuthorized(seq);
    } catch (err) {
      if (seq !== gateSeq) return; // superseded; the newer gate owns the outcome
      denyCurrent("In-app preview is no longer available for this output.");
    } finally {
      if (seq === gateSeq) {
        revalidating = false;
        clearLease();
      }
    }
  }

  // Start one recheck gate: pause first (never leave the video
  // playing while a recheck is pending), disarm the active timer
  // (the pending gate's lease governs now), and gate. A second
  // call while a gate is pending is a no-op — one gate at a time.
  function startRecheckGate() {
    pauseVideo(video);
    clearActiveTimer();
    if (revalidating) return;
    revalidating = true;
    const seq = ++gateSeq;
    armLease(seq);
    void gateAndResume(seq);
  }

  video.addEventListener("play", () => {
    // A resume this handler itself authorized, for the CURRENT
    // generation: let it through once. A stale token (a newer gate
    // started, a revocation landed, or the active deadline
    // passed) clears the video instead — never play on it.
    if (authorizedResume) {
      if (
        authorizedResumeGeneration !== gateSeq ||
        !isCurrent() ||
        monoNow() >= activeDeadline
      ) {
        authorizedResume = false;
        clearActiveTimer();
        clearVideo(video);
        return;
      }
      authorizedResume = false;
      return;
    }
    // EVERY unauthorized play pauses synchronously FIRST —
    // including reentrant presses while a gate is already pending.
    // The native play event cannot cancel playback, so the pause
    // is the only thing standing between a revoked file and the
    // speakers.
    pauseVideo(video);
    startRecheckGate();
  });
  video.addEventListener("timeupdate", () => {
    if (revalidating) return;
    if (video.paused) return;
    if (monoNow() < activeDeadline) return;
    // Authorization EXPIRED: pause until fresh proof. Never leave
    // the video playing while a recheck is pending, and never stamp
    // the lease before the gate succeeds — a hung gate must not
    // extend its own window.
    startRecheckGate();
  });
  // FR6/P1.1 — visibility/resume handling: a backgrounded page
  // must not keep playing a possibly-revoked file unseen, and a
  // return to view with an expired lease must re-prove before any
  // more playback. The active timer is the primary enforcement;
  // this is the backstop for throttled timers.
  // FR7/P1.3 — hiding invalidates the pending gate (sequence,
  // timers, deadlines), not just the playback: a gate that
  // answers while hidden is discarded, never applied. Returning
  // to view plays nothing on its own — the next user press gates
  // fresh. The listener is render-local: it is detached on
  // denial, on replacement (a newer render for the same
  // container), and on disposal.
  function onVisibilityChange(evt) {
    if (!isCurrent()) return;
    // `evt` is present and real for the forwarded focus-lost signal
    // (CustomEvent, detail.focused === false means hidden-equivalent);
    // absent for the native `visibilitychange` call, which still reads
    // `doc.hidden` as before. Either real signal is treated the same.
    const hiddenNow =
      evt && evt.type === FOCUS_LOST_EVENT
        ? evt.detail && evt.detail.focused === false
        : doc.hidden;
    if (hiddenNow) {
      pauseVideo(video);
      invalidatePendingGate();
      return;
    }
    if (!video.paused && monoNow() >= activeDeadline) {
      startRecheckGate();
    }
  }
  if (doc && typeof doc.addEventListener === "function") {
    // FR8/P1 — the preview's owner-specific disposal is stored
    // with its listener: replacing this preview later invokes it
    // synchronously (gate invalidated, timers cleared, source
    // removed) before the new guard is installed.
    visibilityOwner = attachVisibilityListener(
      jobResultEl,
      doc,
      onVisibilityChange,
      disposePreview,
    );
  }
  jobResultEl.appendChild(video);
}

export function renderNarrationControls(container, deps = {}) {
  const invoke = deps.invoke || defaultInvoke;

  container.innerHTML = `
    <div class="palette narration">
      <p id="narration-root" class="hint"></p>

      <section aria-label="Presenter">
        <h2>Presenter</h2>
        <div class="row">
          <label class="field">Presenter
            <select id="narration-presenter"><option value="">Loading presenters…</option></select>
          </label>
          <button id="narration-refresh-presenters" class="ghost-btn small" type="button">Refresh</button>
        </div>
        <div id="narration-presenter-status" class="status" role="status"></div>
        <div id="narration-consent-detail" class="status" role="status"></div>
        <div class="row">
          <button id="narration-revoke" class="ghost-btn small" type="button">Revoke consent</button>
        </div>
        <div id="narration-revoke-status" class="status" role="status"></div>

        <h3>Register consent</h3>
        <p class="hint">Consent is a self-recorded statement from the presenter — a
        filename or checkbox is not consent. The artifact path must point at
        the recording itself; the backend hashes it and files the receipt.</p>
        <div class="row">
          <label class="field">Presenter id
            <input id="narration-consent-id" type="text" placeholder="e.g. tyler-welch" autocomplete="off" />
          </label>
          <label class="field">Display name
            <input id="narration-consent-name" type="text" placeholder="e.g. Tyler Welch" autocomplete="off" />
          </label>
        </div>
        <div class="row">
          <label class="field">Consent artifact path
            <input id="narration-consent-artifact" type="text" placeholder="Full path to the self-recorded consent video" autocomplete="off" />
          </label>
        </div>
        <div class="row">
          <label class="field">Recorded at
            <input id="narration-consent-recorded-at" type="datetime-local" />
          </label>
          <label class="field">Reviewed by
            <input id="narration-consent-reviewed-by" type="text" placeholder="Who checked the artifact" autocomplete="off" />
          </label>
        </div>
        <div class="row">
          <button id="narration-register-consent" class="ghost-btn" type="button">Register consent</button>
        </div>
        <div id="narration-consent-status" class="status" role="status"></div>
      </section>

      <section aria-label="Script">
        <h2>Script</h2>
        <div class="row">
          <label class="field">Capture path
            <input id="narration-capture-path" type="text" placeholder="Full path to the recorded capture (video)" autocomplete="off" />
          </label>
          <label class="field">Capture duration (seconds)
            <input id="narration-capture-duration" type="number" min="0" step="0.1" value="0" />
          </label>
        </div>
        <table id="narration-segments-table">
          <thead>
            <tr><th>Step id</th><th>Text</th><th>Start (s)</th><th>End (s)</th><th></th></tr>
          </thead>
          <tbody id="narration-segments-body"></tbody>
        </table>
        <div class="row">
          <button id="narration-add-step" class="ghost-btn small" type="button">Add step</button>
        </div>
        <div id="narration-script-status" class="status" role="status"></div>
      </section>

      <section aria-label="Narration job">
        <h2>Job</h2>
        <div class="row">
          <button id="narration-create-job" class="capture-btn" type="button">Create narration job</button>
        </div>
        <div id="narration-job-status" class="status" role="status"></div>
        <div id="narration-job-result"></div>
      </section>

      <section aria-label="Acceptance">
        <h2>Acceptance</h2>
        <p class="hint">The presenter and an independent reviewer both sign off on the
        exact finished output. No evidence, no PASS — the verdict comes from
        the receipt the backend returns, not from this form.</p>
        <div class="row">
          <label class="field">Presenter decision
            <select id="narration-presenter-decision">
              <option value="approved">Approved</option>
              <option value="rejected">Rejected</option>
            </select>
          </label>
          <label class="field">Presenter name
            <input id="narration-presenter-by" type="text" placeholder="Presenter who reviewed the output" autocomplete="off" />
          </label>
        </div>
        <div class="row">
          <label class="field">Reviewer decision
            <select id="narration-reviewer-decision">
              <option value="approved">Approved</option>
              <option value="rejected">Rejected</option>
            </select>
          </label>
          <label class="field">Reviewer name
            <input id="narration-reviewer-by" type="text" placeholder="Reviewer who checked the output" autocomplete="off" />
          </label>
        </div>
        <div class="row">
          <label class="field">Notes
            <input id="narration-acceptance-notes" type="text" placeholder="What was checked, any mismatch" autocomplete="off" />
          </label>
        </div>
        <div class="row">
          <button id="narration-record-acceptance" class="ghost-btn" type="button" disabled>Record acceptance</button>
        </div>
        <div id="narration-acceptance-status" class="status" role="status"></div>
      </section>

      <section aria-label="Jobs">
        <h2>Jobs</h2>
        <div class="row">
          <button id="narration-refresh-jobs" class="ghost-btn small" type="button">Refresh jobs</button>
        </div>
        <div id="narration-jobs-status" class="status" role="status"></div>
        <ul id="narration-jobs" class="captures"></ul>
      </section>
    </div>`;

  const $ = (id) => container.querySelector("#" + id);
  const rootEl = $("narration-root");
  const presenterSel = $("narration-presenter");
  const presenterStatusEl = $("narration-presenter-status");
  const consentDetailEl = $("narration-consent-detail");
  const revokeBtn = $("narration-revoke");
  const revokeStatusEl = $("narration-revoke-status");
  const consentStatusEl = $("narration-consent-status");
  const capturePathInput = $("narration-capture-path");
  const captureDurationInput = $("narration-capture-duration");
  const segmentsBody = $("narration-segments-body");
  const scriptStatusEl = $("narration-script-status");
  const createJobBtn = $("narration-create-job");
  const jobStatusEl = $("narration-job-status");
  const jobResultEl = $("narration-job-result");
  const acceptanceBtn = $("narration-record-acceptance");
  const acceptanceStatusEl = $("narration-acceptance-status");
  const jobsListEl = $("narration-jobs");
  const jobsStatusEl = $("narration-jobs-status");

  // --- state ---------------------------------------------------------------
  let segments = [
    { stepId: "step-1", text: "", captureStartSec: 0, captureEndSec: 5 },
  ];
  let currentJobId = null;
  let currentResult = null;
  let pollTimer = null;
  // FR3/P1.2 generations: previewEpoch invalidates in-flight
  // preview gate responses (bumped by every render, revocation,
  // job change, and disposal); pollEpoch invalidates in-flight poll
  // responses (bumped by every stopPolling). A response that
  // resolves after its generation moved is discarded, never rendered.
  let previewEpoch = 0;
  let pollEpoch = 0;
  // FR4/P1.2: a revocation in flight. Set synchronously when the
  // revoke starts (with the preview invalidation + stopPolling)
  // and cleared when the backend answers: a poll started during
  // the revoke must be discarded even though its epoch still
  // matches, because the backend has not confirmed the revocation
  // yet and the poll's render would land on a revoked presenter.
  let revokeInFlight = false;

  function setStatus(el, text, kind) {
    el.textContent = text || "";
    el.className = "status" + (kind ? " " + kind : "");
  }

  function stopPolling() {
    pollEpoch++;
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  // Synchronously invalidate the rendered preview: bump the preview
  // generation so in-flight gate responses are discarded, pause any
  // playing video, clear the result area, and drop the result +
  // acceptance. Called BEFORE the revoke backend call (a revoke
  // that fails halfway must not leave a stale preview), on job
  // change, and on disposal. Never restores a preview.
  function invalidatePreview() {
    previewEpoch++;
    // FR7/P1.3 — disposal removes the preview's visibility
    // listener (the stored document is used: this closure has no
    // `doc` of its own).
    // FR8/P1 — disposal synchronously invokes the owning
    // preview's disposal first: its pending gate is invalidated,
    // its timers cleared, and its media source removed, so no
    // stale callback from the old preview can act after this.
    disposePreviewVisibility(jobResultEl);
    for (const video of videosIn(jobResultEl)) {
      // Clear the source as well as pausing: a revoked file must
      // have no playable source left behind (FR5/P1.1). A paused
      // video with its src intact can be resumed by any later
      // play event; an empty src cannot play anything.
      pauseVideo(video);
      try {
        video.removeAttribute("src");
      } catch {
        /* no src to drop */
      }
      try {
        if (typeof video.load === "function") video.load();
      } catch {
        /* already detached */
      }
    }
    jobResultEl.innerHTML = "";
    currentResult = null;
    acceptanceBtn.disabled = true;
  }

  function captureDurationSec() {
    const v = Number(captureDurationInput.value);
    return Number.isFinite(v) ? v : 0;
  }

  // --- presenter -----------------------------------------------------------

  async function loadPresenters() {
    try {
      const list = await invoke("narration_list_presenters");
      const prev = presenterSel.value;
      presenterSel.innerHTML = "";
      const rows = Array.isArray(list) ? list : [];
      if (rows.length === 0) {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "No presenters yet — register consent below.";
        presenterSel.appendChild(opt);
        setStatus(presenterStatusEl, "", "");
        setStatus(consentDetailEl, "", "");
        return;
      }
      for (const p of rows) {
        const opt = document.createElement("option");
        opt.value = p.presenter_id;
        opt.textContent = `${p.display_name} (${p.presenter_id})`;
        presenterSel.appendChild(opt);
      }
      if ([...presenterSel.options].some((o) => o.value === prev)) {
        presenterSel.value = prev;
      }
      setStatus(presenterStatusEl, "", "");
      await loadPresenterDetail();
    } catch (err) {
      setStatus(presenterStatusEl, `Could not list presenters: ${errText(err)}`, "error");
    }
  }

  async function loadPresenterDetail() {
    const presenterId = presenterSel.value;
    if (!presenterId) {
      setStatus(consentDetailEl, "", "");
      return;
    }
    try {
      const detail = await invoke("narration_get_presenter", { presenterId });
      const receipt = detail && detail.receipt;
      const enrollment = detail && detail.enrollment;
      const consent = consentStatusLabel(receipt);
      const enrolled = enrollmentStatusLabel(enrollment);
      setStatus(
        consentDetailEl,
        `Consent: ${consent} · Voice enrollment: ${enrolled}` +
          (receipt && receipt.consent_artifact_path ? ` · Consent artifact: ${receipt.consent_artifact_path}` : ""),
        consent === "Active" && enrolled === "Active" ? "ok" : "",
      );
    } catch (err) {
      setStatus(consentDetailEl, `Could not load presenter: ${errText(err)}`, "error");
    }
  }

  presenterSel.addEventListener("change", () => void loadPresenterDetail());
  $("narration-refresh-presenters").addEventListener("click", () => void loadPresenters());

  $("narration-register-consent").addEventListener("click", async () => {
    const presenterId = $("narration-consent-id").value.trim();
    const displayName = $("narration-consent-name").value.trim();
    const artifactPath = $("narration-consent-artifact").value.trim();
    const recordedAtRaw = $("narration-consent-recorded-at").value;
    const reviewedBy = $("narration-consent-reviewed-by").value.trim();
    if (!presenterId || !displayName || !artifactPath || !recordedAtRaw || !reviewedBy) {
      setStatus(consentStatusEl, "Fill in every consent field — presenter id, display name, artifact path, recorded-at, and reviewed-by.", "error");
      return;
    }
    const recordedAt = new Date(recordedAtRaw);
    if (Number.isNaN(recordedAt.getTime())) {
      setStatus(consentStatusEl, "Recorded-at is not a valid date and time.", "error");
      return;
    }
    try {
      const receipt = await invoke("narration_register_consent", {
        presenterId,
        displayName,
        artifactPath,
        recordedAt: recordedAt.toISOString(),
        reviewedBy,
      });
      setStatus(
        consentStatusEl,
        `Consent registered — status: ${receipt.status}, artifact SHA-256: ${receipt.artifact_sha256}.`,
        "ok",
      );
      await loadPresenters();
      presenterSel.value = presenterId;
      await loadPresenterDetail();
    } catch (err) {
      setStatus(consentStatusEl, `Could not register consent: ${errText(err)}`, "error");
    }
  });

  revokeBtn.addEventListener("click", async () => {
    const presenterId = presenterSel.value;
    if (!presenterId) {
      setStatus(revokeStatusEl, "Pick a presenter first.", "error");
      return;
    }
    if (
      !window.confirm(
        `Revoke consent for ${presenterId}? This deletes their derived voice assets, ` +
          `blocks their queued jobs, and unpublishes their managed outputs. ` +
          `Files already exported outside managed storage cannot be recalled.`,
      )
    ) {
      return;
    }
    const reason = window.prompt("Reason for revoking consent:");
    if (reason === null || !reason.trim()) {
      setStatus(revokeStatusEl, "Revocation cancelled — a reason is required.", "");
      return;
    }
    // Invalidate synchronously, BEFORE the backend answers:
    // revocation unpublishes this presenter's outputs, so a preview
    // rendered from the old result would be a stale path bypass —
    // and a revoke that fails halfway must not leave it behind
    // either. The preview stays cleared on failure; a re-poll
    // re-validates through the gate.
    // FR4/P1.2: a revocation invalidates BOTH generations — the
    // preview (above) AND the polls. stopPolling() bumps pollEpoch
    // so a pending poll is discarded, and revokeInFlight blocks
    // any poll STARTED during the revoke (its epoch still matches)
    // until the backend answers.
    invalidatePreview();
    revokeInFlight = true;
    stopPolling();
    try {
      const receipt = await invoke("narration_revoke_consent", {
        presenterId,
        reason: reason.trim(),
      });
      const deleted = Array.isArray(receipt.deleted_assets) ? receipt.deleted_assets.length : 0;
      const blocked = Array.isArray(receipt.blocked_jobs) ? receipt.blocked_jobs.length : 0;
      const unpublished = Array.isArray(receipt.unpublished_outputs) ? receipt.unpublished_outputs.length : 0;
      setStatus(
        revokeStatusEl,
        `Consent revoked for ${presenterId} at ${receipt.revoked_at}. ` +
          `Deleted ${deleted} derived asset(s), blocked ${blocked} job(s), unpublished ${unpublished} output(s). ` +
          `Note: files already exported outside managed storage cannot be recalled.`,
        "ok",
      );
      await loadPresenterDetail();
    } catch (err) {
      setStatus(revokeStatusEl, `Could not revoke consent: ${errText(err)}`, "error");
    } finally {
      revokeInFlight = false;
    }
  });

  // --- script ---------------------------------------------------------------

  function readSegmentsFromTable() {
    // State is the source of truth; inputs write into it on every change.
    return segments;
  }

  function validateScript() {
    const errors = validateScriptSegments(readSegmentsFromTable(), captureDurationSec());
    if (errors.length === 0) {
      setStatus(scriptStatusEl, "Script looks valid.", "ok");
    } else {
      setStatus(scriptStatusEl, errors.join(" "), "error");
    }
    createJobBtn.disabled = errors.length > 0;
    return errors;
  }

  function renderSegmentsTable() {
    segmentsBody.innerHTML = "";
    segments.forEach((seg, i) => {
      const tr = document.createElement("tr");

      const stepCell = document.createElement("td");
      const stepInput = document.createElement("input");
      stepInput.type = "text";
      stepInput.value = seg.stepId;
      stepInput.setAttribute("aria-label", `Step ${i + 1} id`);
      stepInput.addEventListener("input", () => {
        seg.stepId = stepInput.value;
        validateScript();
      });
      stepCell.appendChild(stepInput);
      tr.appendChild(stepCell);

      const textCell = document.createElement("td");
      const textInput = document.createElement("input");
      textInput.type = "text";
      textInput.value = seg.text;
      textInput.placeholder = "What the presenter says for this step";
      textInput.setAttribute("aria-label", `Step ${i + 1} text`);
      textInput.addEventListener("input", () => {
        seg.text = textInput.value;
        validateScript();
      });
      textCell.appendChild(textInput);
      tr.appendChild(textCell);

      const startCell = document.createElement("td");
      const startInput = document.createElement("input");
      startInput.type = "number";
      startInput.min = "0";
      startInput.step = "0.1";
      startInput.value = String(seg.captureStartSec);
      startInput.setAttribute("aria-label", `Step ${i + 1} start seconds`);
      startInput.addEventListener("input", () => {
        seg.captureStartSec = Number(startInput.value);
        validateScript();
      });
      startCell.appendChild(startInput);
      tr.appendChild(startCell);

      const endCell = document.createElement("td");
      const endInput = document.createElement("input");
      endInput.type = "number";
      endInput.min = "0";
      endInput.step = "0.1";
      endInput.value = String(seg.captureEndSec);
      endInput.setAttribute("aria-label", `Step ${i + 1} end seconds`);
      endInput.addEventListener("input", () => {
        seg.captureEndSec = Number(endInput.value);
        validateScript();
      });
      endCell.appendChild(endInput);
      tr.appendChild(endCell);

      const removeCell = document.createElement("td");
      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "ghost-btn small";
      removeBtn.textContent = "Remove";
      removeBtn.addEventListener("click", () => {
        segments.splice(i, 1);
        renderSegmentsTable();
        validateScript();
      });
      removeCell.appendChild(removeBtn);
      tr.appendChild(removeCell);

      segmentsBody.appendChild(tr);
    });
  }

  $("narration-add-step").addEventListener("click", () => {
    const last = segments[segments.length - 1];
    const start = last && Number.isFinite(Number(last.captureEndSec)) ? Number(last.captureEndSec) : 0;
    segments.push({
      stepId: `step-${segments.length + 1}`,
      text: "",
      captureStartSec: start,
      captureEndSec: start + 5,
    });
    renderSegmentsTable();
    validateScript();
  });

  capturePathInput.addEventListener("input", validateScript);
  captureDurationInput.addEventListener("input", validateScript);

  // --- job --------------------------------------------------------------------

  async function renderJobResult(result) {
    // A new render invalidates any in-flight preview gate response
    // from an earlier render of this (or another) result: the guard
    // below binds the preview to this render's generation.
    const epoch = ++previewEpoch;
    // Pause the old media BEFORE clearing it: a render must never
    // detach a playing video and leave it playing off-screen.
    for (const video of videosIn(jobResultEl)) pauseVideo(video);
    jobResultEl.innerHTML = "";
    if (!result) return;

    const heading = document.createElement("h3");
    heading.textContent = "Result";
    jobResultEl.appendChild(heading);

    const segList = document.createElement("ul");
    for (const seg of result.segments || []) {
      const li = document.createElement("li");
      li.textContent =
        `${seg.step_id}: ${formatSec(seg.duration_sec)} audio` +
        (seg.real_time_factor != null ? ` · ${Number(seg.real_time_factor).toFixed(2)}× real-time` : "") +
        (seg.audio_file ? ` · ${seg.audio_file}` : "");
      segList.appendChild(li);
    }
    jobResultEl.appendChild(segList);

    const render = result.render || {};
    const resources = result.resources || {};
    const summary = document.createElement("p");
    summary.textContent =
      `Output: ${formatBytes(render.output_bytes)}` +
      (render.render_sec != null ? ` · rendered in ${formatSec(render.render_sec)}` : "") +
      (resources.peak_vram_mib != null ? ` · peak VRAM ${resources.peak_vram_mib} MiB` : "") +
      (resources.peak_ram_mib != null ? ` · peak RAM ${resources.peak_ram_mib} MiB` : "") +
      (resources.gpu ? ` · GPU: ${resources.gpu}` : "");
    jobResultEl.appendChild(summary);

    if (render.ffmpeg_command) {
      const cmdLabel = document.createElement("p");
      cmdLabel.textContent = "FFmpeg command:";
      jobResultEl.appendChild(cmdLabel);
      const code = document.createElement("code");
      code.textContent = render.ffmpeg_command;
      jobResultEl.appendChild(code);
    }

    if (render.output_file) {
      // Gated preview: the backend returns the absolute path only
      // for committed authorized output (see renderNarrationPreview);
      // the result's bare file name is never fed to convertFileSrc.
      // The guard binds the preview to this render's generation:
      // a gate response that resolves after a newer render, a
      // revocation, or a job switch is discarded.
      await renderNarrationPreview(jobResultEl, result, {
        invoke,
        isCurrent: () => previewEpoch === epoch && currentResult === result,
      });

      // Post-await currency: a revocation, job switch, or dispose
      // that landed while the preview gate was in flight must not
      // leave this render's metadata (or an acceptance enable)
      // behind. The preview itself is already generation-guarded;
      // this guards everything appended after it.
      if (previewEpoch !== epoch || currentResult !== result) return;

      // Save to FORGE does not fit the finished render: the existing
      // opt-in upload takes in-memory PNG/JPEG/WebM bytes (<=25 MB) and
      // rejects MP4, and no command reads the render's bytes back. Plain
      // note, no pretend button.
      const forgeNote = document.createElement("p");
      forgeNote.className = "hint";
      forgeNote.textContent =
        "Save to FORGE is not available for narrated output yet — the FORGE upload only accepts " +
        "PNG/JPEG/WebM captures, not a finished MP4 file on disk. The narrated file stays at the path above.";
      jobResultEl.appendChild(forgeNote);
    }

    if (render.captions_file) {
      const cap = document.createElement("p");
      cap.textContent = `Captions: ${render.captions_file}`;
      jobResultEl.appendChild(cap);
    }
    if (result.outbound_requests != null) {
      const outbound = document.createElement("p");
      outbound.textContent = `Outbound model/voice requests during the job: ${result.outbound_requests} (local-first: expect 0).`;
      jobResultEl.appendChild(outbound);
    }
  }

  async function pollJobOnce(jobId) {
    const epoch = pollEpoch;
    let res;
    try {
      res = await invoke("narration_poll_job", { jobId });
    } catch (err) {
      if (epoch !== pollEpoch || currentJobId !== jobId) return null;
      stopPolling();
      setStatus(jobStatusEl, `Could not poll job ${jobId}: ${errText(err)}`, "error");
      return null;
    }
    // A poll that resolves after a job switch, a disposal, or a
    // revocation is stale: never render it, never overwrite the
    // current job's status. A revocation in flight blocks it too —
    // the poll started during the revoke, so its epoch still
    // matches, but the presenter is being revoked.
    if (epoch !== pollEpoch || currentJobId !== jobId || revokeInFlight) return null;
    const status = res && res.status;
    if (status === "done") {
      stopPolling();
      // The epoch AFTER our own stop: a later stopPolling (job
      // switch, revoke, dispose) during the render is the signal
      // that this result is no longer current.
      const renderEpoch = pollEpoch;
      currentResult = res.result || null;
      setStatus(jobStatusEl, `Job ${jobId} done.`, "ok");
      await renderJobResult(currentResult);
      // Post-await currency: a revocation, job switch, or dispose
      // that landed while the render was in flight must not enable
      // acceptance for a result that is no longer current. The
      // render itself is generation-guarded; this guards the
      // acceptance state that follows it.
      if (renderEpoch !== pollEpoch || currentJobId !== jobId || revokeInFlight) return res;
      acceptanceBtn.disabled = false;
      void refreshJobs();
    } else if (status === "failed") {
      stopPolling();
      const reason =
        (res.result && res.result.failure_reason) || (res.result && res.result.status) || "the runner reported a failure";
      setStatus(jobStatusEl, `Job ${jobId} failed: ${reason}`, "error");
    } else {
      setStatus(jobStatusEl, `Job ${jobId}: ${status || "working"}…`, "");
    }
    return res;
  }

  createJobBtn.addEventListener("click", async () => {
    const errors = validateScript();
    if (errors.length > 0) return;
    const presenterId = presenterSel.value;
    if (!presenterId) {
      setStatus(jobStatusEl, "Pick a presenter first.", "error");
      return;
    }
    const capturePath = capturePathInput.value.trim();
    if (!capturePath) {
      setStatus(jobStatusEl, "Enter the capture path first.", "error");
      return;
    }
    stopPolling();
    invalidatePreview();
    setStatus(acceptanceStatusEl, "", "");
    setStatus(jobStatusEl, "Creating narration job…", "");
    try {
      const job = await invoke("narration_create_job", {
        presenterId,
        capturePath,
        captureFile: fileNameOf(capturePath),
        captureDurationSec: captureDurationSec(),
        segments: segments.map((seg) => ({
          stepId: seg.stepId,
          text: seg.text,
          sourceEvidence: "manual",
          captureStartSec: Number(seg.captureStartSec),
          captureEndSec: Number(seg.captureEndSec),
        })),
      });
      currentJobId = job.jobId;
      setStatus(jobStatusEl, `Job ${currentJobId} ${job.status || "created"} — polling every 2 s…`, "");
      pollTimer = setInterval(() => void pollJobOnce(currentJobId), NARRATION_POLL_MS);
      await pollJobOnce(currentJobId);
      void refreshJobs();
    } catch (err) {
      setStatus(jobStatusEl, `Could not create the narration job: ${errText(err)}`, "error");
    }
  });

  // --- acceptance ---------------------------------------------------------------

  acceptanceBtn.addEventListener("click", async () => {
    if (!currentJobId || !currentResult) {
      setStatus(acceptanceStatusEl, "Finish a narration job first — there is no output to accept yet.", "error");
      return;
    }
    const presenterDecision = $("narration-presenter-decision").value;
    const presenterBy = $("narration-presenter-by").value.trim();
    const reviewerDecision = $("narration-reviewer-decision").value;
    const reviewerBy = $("narration-reviewer-by").value.trim();
    const notes = $("narration-acceptance-notes").value.trim();
    if (!presenterBy || !reviewerBy) {
      setStatus(acceptanceStatusEl, "Enter both the presenter name and the reviewer name.", "error");
      return;
    }
    try {
      const receipt = await invoke("narration_accept_output", {
        jobId: currentJobId,
        presenterDecision,
        presenterBy,
        reviewerDecision,
        reviewerBy,
        notes,
      });
      // The verdict is computed from the returned receipt, never assumed.
      const verdict = acceptanceVerdictLabel(receipt);
      setStatus(
        acceptanceStatusEl,
        `Acceptance recorded for job ${currentJobId} — verdict: ${verdict} ` +
          `(presenter: ${receipt.presenter_decision}, reviewer: ${receipt.reviewer_decision}).`,
        verdict === "PASS" ? "ok" : "error",
      );
    } catch (err) {
      setStatus(acceptanceStatusEl, `Could not record acceptance: ${errText(err)}`, "error");
    }
  });

  // --- jobs list ------------------------------------------------------------------

  async function refreshJobs() {
    try {
      const jobs = await invoke("narration_list_jobs");
      jobsListEl.innerHTML = "";
      const rows = Array.isArray(jobs) ? jobs : [];
      if (rows.length === 0) {
        const li = document.createElement("li");
        li.className = "empty";
        li.textContent = "No narration jobs yet.";
        jobsListEl.appendChild(li);
        setStatus(jobsStatusEl, "", "");
        return;
      }
      for (const job of rows) {
        const li = document.createElement("li");
        li.className = "capture-item";
        const name = document.createElement("span");
        name.className = "capture-name";
        name.textContent = job.jobId;
        li.appendChild(name);
        const state = document.createElement("span");
        state.className = "capture-state";
        state.textContent = `${job.presenterId} · ${job.status}`;
        li.appendChild(state);
        const pollBtn = document.createElement("button");
        pollBtn.type = "button";
        pollBtn.className = "ghost-btn small";
        pollBtn.textContent = "Poll";
        pollBtn.addEventListener("click", async () => {
          // FR4/P1.2: capture the poll generation before the await —
          // a revoke, job switch, or dispose that lands while the
          // poll is in flight discards it, and a poll started
          // during a revoke is blocked even though its epoch still
          // matches.
          const epoch = pollEpoch;
          try {
            const res = await invoke("narration_poll_job", { jobId: job.jobId });
            if (revokeInFlight || epoch !== pollEpoch) return;
            state.textContent = `${job.presenterId} · ${res.status}`;
            if (res.status === "done" && job.jobId === currentJobId) {
              currentResult = res.result || null;
              await renderJobResult(currentResult);
              // Post-await currency, as in pollJobOnce: the render
              // may have been superseded while it was in flight.
              if (revokeInFlight || epoch !== pollEpoch) return;
              acceptanceBtn.disabled = false;
            }
            if (res.status === "done" || res.status === "failed") {
              setStatus(jobsStatusEl, `Job ${job.jobId}: ${res.status}.`, res.status === "done" ? "ok" : "error");
            } else {
              setStatus(jobsStatusEl, `Job ${job.jobId}: ${res.status}…`, "");
            }
          } catch (err) {
            setStatus(jobsStatusEl, `Could not poll job ${job.jobId}: ${errText(err)}`, "error");
          }
        });
        li.appendChild(pollBtn);
        jobsListEl.appendChild(li);
      }
      setStatus(jobsStatusEl, "", "");
    } catch (err) {
      setStatus(jobsStatusEl, `Could not list jobs: ${errText(err)}`, "error");
    }
  }

  $("narration-refresh-jobs").addEventListener("click", () => void refreshJobs());

  // --- init -------------------------------------------------------------------------

  async function init() {
    try {
      const root = await invoke("narration_root_path");
      rootEl.textContent = root ? `Narration files live under: ${root}` : "";
    } catch (err) {
      rootEl.textContent = `Could not read the narration root path: ${errText(err)}`;
    }
    renderSegmentsTable();
    validateScript();
    await loadPresenters();
    await refreshJobs();
  }

  void init();

  return {
    get jobId() {
      return currentJobId;
    },
    dispose() {
      stopPolling();
      invalidatePreview();
    },
  };
}

// Auto-mount when loaded as a page script next to index.html.
if (typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", () => {
    const mount = document.getElementById("narration-mount");
    if (mount && !mount.dataset.mounted) {
      mount.dataset.mounted = "1";
      try {
        renderNarrationControls(mount, {});
      } catch (e) {
        mount.textContent = `Narration could not start: ${e.message || e}`;
      }
    }
  });
}
