// FORGE Capture — PPTX-to-video Slice 3 synthesis event-handler layer
// (ui/pptx-narration-handlers.js).
//
// DOM-free production wiring between the Tauri backend and the pure
// manifest helpers in pptx-narration-core.js. Fix round 7 (integrated
// review, P1 request correlation): until this module existed, the Rust
// command's `pptx-synthesis-started` event had NO production consumer
// at all — the only callers of `applySynthesisStarted` /
// `applySynthesizedAudio` were the helpers' own unit tests. This module
// is the actual handler: `synthesize` awaits the started-event
// listener's establishment before dispatching (fix round 8 — the
// registration is async in production, so "registered at creation"
// alone never guaranteed listener-before-dispatch), mints the request
// via `requestSynthesis`, invokes `pptx_video_synthesize_step`, binds
// the backend-minted `attemptId` from the started event, applies the
// terminal result (ok / failed / cancelled) to the manifest, and
// supports cancelling — including a cancel issued BEFORE the started
// event arrives (queued, fired on bind). Everything it does to the
// manifest goes through the core helpers, so the token/staleness/binding
// discipline in pptx-narration-core.js (fix rounds 1, 2, 4, 5, 6) is the
// discipline this layer enforces — this module adds no second opinion
// of its own.
//
// The manifest itself is the source of truth: `getManifest` is read
// fresh for every event and every result (a started event may have
// updated it since the dispatch), and `onManifest` is called only when
// a helper actually returned a NEW manifest object (the helpers return
// the same reference for a no-op, e.g. a stale token — no save, no
// re-render for those).
//
// Dependencies are injected (`listen`, `invoke`, `getManifest`,
// `onManifest`) so the whole layer runs under vitest against a fake
// transport — see `__tests__/pptx-narration-handlers.test.js` for the
// synthetic IPC coverage (foreign project, foreign step, stale token,
// reordered/missing started event, cancellation, late result). The
// production defaults use the same raw-`__TAURI_INTERNALS__` approach
// as `main.js`'s `listenEvent` (this app deliberately carries no
// `@tauri-apps/api` dependency): `transformCallback` + the
// `plugin:event|listen` / `plugin:event|unlisten` commands.
//
// Disposal: `dispose()` unlistens and drops any queued cancel. It does
// NOT block a synthesis already in flight — the in-flight promise still
// settles and its result is still applied through `onManifest` (the
// panel re-reads the manifest when it re-opens). A started event that
// arrives after disposal is simply never seen, so a result for a
// request whose start was never bound fails closed through the core's
// missing-binding rule instead of being applied on file existence
// alone. A new handler created when the panel re-opens supersedes the
// old one: `requestSynthesis` mints a fresh token, so the old
// in-flight result is stale-token ignored, never double-applied.

import {
  applySynthesisStarted,
  applySynthesizedAudio,
  findStep,
  markSynthesisCancelled,
  markSynthesisFailed,
  requestSynthesis,
} from "./pptx-narration-core.js";

/** Production `invoke`: the raw Tauri internals call, same as
 * `pptx-create-video.js`'s `defaultInvoke`. Never called under vitest
 * (tests always inject a fake). */
function defaultInvoke(cmd, args) {
  return window.__TAURI_INTERNALS__.invoke(cmd, args);
}

/** Production `listen`: registers `handler` for `event` via the raw
 * internals, mirroring `main.js`'s `listenEvent` and
 * `@tauri-apps/api` v2.9's `event.ts` (which main.js's comment cites):
 * the numeric id from `transformCallback(handler)` is passed as
 * `handler` to `plugin:event|listen`, the backend invokes that callback
 * directly with the full `{ event, id, payload }` object, and
 * `plugin:event|listen` returns the numeric event id that
 * `plugin:event|unlisten` takes as `eventId`. Returns an unlisten
 * function; unlisten failure is best-effort (never throws into
 * `dispose`). A handler throw is caught and logged, never allowed to
 * break the listener itself. When the internals are absent (not a
 * Tauri webview), returns a no-op unlisten rather than throwing, so
 * panel construction never fails on a missing transport. */
async function defaultListen(event, handler) {
  const internals = typeof window !== "undefined" ? window.__TAURI_INTERNALS__ : undefined;
  if (
    !internals ||
    typeof internals.transformCallback !== "function" ||
    typeof internals.invoke !== "function"
  ) {
    return () => {};
  }
  const handlerId = internals.transformCallback((msg) => {
    try {
      handler(msg);
    } catch (e) {
      console.error(`pptx-synthesis listener for ${event} failed:`, e);
    }
  });
  const eventId = await internals.invoke("plugin:event|listen", {
    event,
    target: { kind: "Any" },
    handler: handlerId,
  });
  return () => {
    internals
      .invoke("plugin:event|unlisten", { event, eventId })
      .catch(() => {
        /* best effort: the listener is gone either way */
      });
  };
}

function describeInvokeError(error) {
  if (typeof error === "string" && error.length > 0) return error;
  if (error instanceof Error && error.message) return error.message;
  return "Narration audio could not be synthesized.";
}

/**
 * Creates the synthesis handler for one project.
 *
 * @param {object} options
 * @param {string} options.projectId — the project every event/result is
 *   scoped to; started events for any other project are ignored.
 * @param {function} [options.listen] — `(event, handler) => unlisten |
 *   Promise<unlisten>`; defaults to the raw-internals listener.
 * @param {function} [options.invoke] — `(cmd, args) => Promise<result>`;
 *   defaults to the raw-internals invoke.
 * @param {function} options.getManifest — `() => manifest`, read fresh
 *   for every event and result.
 * @param {function} options.onManifest — `(nextManifest) => void`,
 *   called only when a helper returned a new manifest object.
 * @returns {{ synthesize(stepId, presenterId): Promise<void>,
 *   cancel(stepId): boolean, dispose(): void,
 *   ready: Promise<void> }} — `ready` resolves when the
 *   started-event listener is established and rejects when
 *   registration failed; `synthesize` already awaits it internally,
 *   so the panel may gate the Synthesize controls on it as
 *   belt-and-braces, but the guarantee does not depend on the gate.
 */
export function createPptxSynthesisHandler(options) {
  const { projectId, getManifest, onManifest } = options || {};
  if (!projectId) throw new Error("createPptxSynthesisHandler requires a projectId.");
  if (typeof getManifest !== "function") {
    throw new Error("createPptxSynthesisHandler requires getManifest.");
  }
  if (typeof onManifest !== "function") {
    throw new Error("createPptxSynthesisHandler requires onManifest.");
  }
  const listen = options.listen || defaultListen;
  const invoke = options.invoke || defaultInvoke;

  // stepId -> requestToken for requests whose invoke promise is still
  // pending. The manifest is the authority for currency (the token may
  // have been superseded since dispatch); this map only tells `cancel`
  // whether a request is in flight at all.
  const inFlight = new Map();
  // stepId -> requestToken for cancels requested before any attemptId
  // was bound (no started event yet). Fired with the bound attemptId as
  // soon as the started event for THAT request arrives — keyed by token
  // so a superseding request never inherits a cancel meant for the
  // request it replaced.
  const pendingCancel = new Map();

  let unlisten = null;
  let disposeRequested = false;
  // Fix round 8 (FR7 review, P1 listener-before-dispatch): the real
  // listener registration is ASYNC — production `defaultListen` awaits
  // `plugin:event|listen` — so calling `listen` at creation never by
  // itself guaranteed the listener was established before a dispatch,
  // and `synthesize` used to invoke the backend immediately while the
  // registration promise was still pending. A fast reservation/event
  // could therefore precede `plugin:event|listen` completion, leaving
  // the terminal result unbound and failed closed. `listenerReady` is
  // the guarantee instead: it resolves exactly when the unlisten is
  // adopted, and `synthesize` awaits it before invoking (or fails the
  // step closed when registration rejects). `listenerEstablished` is
  // the synchronous fast path — a synchronously-returned unlisten (the
  // fake transport in tests, and any sync listener) is adopted at
  // creation, so dispatch proceeds without waiting. The returned
  // `ready` is this same promise, so the panel may gate the Synthesize
  // controls on it; `synthesize` already awaits it internally, so the
  // gate is belt-and-braces, not the guarantee.
  let listenerEstablished = false;
  let listenerReady;
  function adoptUnlisten(u) {
    if (typeof u !== "function") return false;
    unlisten = u;
    listenerEstablished = true;
    if (disposeRequested) {
      unlisten = null;
      try {
        u();
      } catch {
        /* best effort */
      }
    }
    return true;
  }
  try {
    const listenResult = listen("pptx-synthesis-started", onStartedEvent);
    if (typeof listenResult === "function") {
      adoptUnlisten(listenResult);
      listenerReady = Promise.resolve();
    } else {
      listenerReady = Promise.resolve(listenResult).then((u) => {
        if (!adoptUnlisten(u)) {
          throw new Error("Narration event listener could not be registered.");
        }
      });
    }
  } catch (e) {
    listenerReady = Promise.reject(e);
  }
  // A rejected registration must not surface as an unhandled rejection
  // when no synthesis is ever attempted; `synthesize` awaits this same
  // promise and fails the step closed when it rejects.
  listenerReady.catch(() => {});

  /** Publish a helper result to the panel, only when it actually
   * changed the manifest (the helpers return the same reference for a
   * no-op). */
  function publish(current, next) {
    if (next !== current) onManifest(next);
  }

  /** Fire the backend cancel for a bound attempt. A rejection (the slot
   * already finished, the child already reaped) is not an error here:
   * the in-flight `synthesize` promise still settles with the attempt's
   * real outcome, which is what updates the manifest. Fix round 8
   * (FR7 review, P1 cancel argument names): the keys are camelCase —
   * Tauri's JS command boundary maps them to the Rust `project_id` /
   * `step_id` / `attempt_id` parameters, exactly like this UI's other
   * command calls (`pptx-create-video.js` sends `projectId` /
   * `slideIndex`). The snake_case keys this used to send were rejected
   * before reaching the kill path, and `fireCancel` swallows that
   * rejection — so the cancel silently never happened. */
  async function fireCancel(stepId, attemptId) {
    try {
      await invoke("pptx_video_cancel_synthesis_step", {
        projectId,
        stepId,
        attemptId,
      });
    } catch {
      /* the synthesize promise settles the outcome either way */
    }
  }

  /** The production `pptx-synthesis-started` consumer. Tolerates both
   * the full Tauri envelope (`{ event, id, payload }`) and a bare
   * payload object. Never throws for foreign or malformed data — those
   * are ignored, never applied. */
  function onStartedEvent(message) {
    const payload =
      message && typeof message === "object" && "payload" in message ? message.payload : message;
    if (!payload || typeof payload !== "object") return;
    // Foreign project: this handler owns exactly one project.
    if (payload.projectId !== projectId) return;
    const manifest = getManifest();
    // Foreign step: the step is not in this project's manifest at all.
    // (`findStep` throws for an unknown step; that is the signal here,
    // not an error.)
    try {
      findStep(manifest, payload.stepId);
    } catch {
      return;
    }
    const next = applySynthesisStarted(manifest, payload.stepId, payload.requestToken, payload.attemptId);
    publish(manifest, next);
    // A cancel queued before the start arrived fires now that the
    // request it was queued for is bound. The bound attemptId is
    // re-read from the (possibly just updated) manifest: it belongs to
    // the current token by construction — a stale event for a superseded
    // token cannot bind (`applySynthesisStarted` no-ops on it), so a
    // stale event can never fire a cancel for the request the user is
    // actually waiting on. A duplicate start for an already-bound
    // request also reaches here with the binding intact, so a cancel
    // queued after the first start is not lost to the duplicate.
    if (pendingCancel.get(payload.stepId) === payload.requestToken) {
      const boundAttemptId = findStep(getManifest(), payload.stepId).synthesisRequestSnapshot?.attemptId;
      if (typeof boundAttemptId === "string" && boundAttemptId.length > 0) {
        pendingCancel.delete(payload.stepId);
        void fireCancel(payload.stepId, boundAttemptId);
      }
    } else if (pendingCancel.has(payload.stepId)) {
      // The queued cancel belongs to a request this event is not for
      // (superseded since the cancel was queued) — drop it rather than
      // letting it fire on a later, unrelated start.
      pendingCancel.delete(payload.stepId);
    }
  }

  /**
   * Synthesizes one step's narration with `presenterId`'s voice.
   * Returns a promise that resolves once the terminal outcome has been
   * applied to the manifest (ok / failed / cancelled), and rejects
   * ONLY for a dispatch-time validation failure (unknown step, missing
   * voice) — an invoke rejection, a `failed` result, or a failed
   * listener registration is recorded in the manifest via
   * `markSynthesisFailed`, not thrown. The caller must not await this
   * to keep the UI responsive; the manifest updates arrive through
   * `onManifest` as the started event and the result land.
   *
   * Listener-before-dispatch (fix round 8): the request is minted and
   * published first — so the panel's in-flight guard
   * (`synthesisRequestToken`) and a `cancel` issued while waiting both
   * work — but the backend is NOT invoked until the started-event
   * listener is established. When registration already completed
   * synchronously, dispatch proceeds immediately; otherwise this
   * awaits `listenerReady`, so no started event can precede the
   * listener. A failed registration fails the step closed here, with
   * no invoke at all.
   */
  async function synthesize(stepId, presenterId) {
    const dispatched = requestSynthesis(getManifest(), stepId, presenterId);
    const requestToken = dispatched.requestToken;
    publish(getManifest(), dispatched.manifest);
    inFlight.set(stepId, requestToken);
    const snapshot = findStep(dispatched.manifest, stepId).synthesisRequestSnapshot;
    if (!listenerEstablished) {
      try {
        await listenerReady;
      } catch {
        const manifest = getManifest();
        publish(
          manifest,
          markSynthesisFailed(
            manifest,
            stepId,
            "Narration event listener could not be registered, so synthesis was not started.",
            requestToken,
          ),
        );
        inFlight.delete(stepId);
        if (pendingCancel.get(stepId) === requestToken) pendingCancel.delete(stepId);
        return;
      }
    }
    let result;
    try {
      result = await invoke("pptx_video_synthesize_step", {
        dto: {
          projectId,
          stepId,
          presenterId,
          text: snapshot.text,
          requestToken,
        },
      });
    } catch (e) {
      const manifest = getManifest();
      publish(
        manifest,
        markSynthesisFailed(manifest, stepId, describeInvokeError(e), requestToken),
      );
      inFlight.delete(stepId);
      if (pendingCancel.get(stepId) === requestToken) pendingCancel.delete(stepId);
      return;
    }
    inFlight.delete(stepId);
    if (pendingCancel.get(stepId) === requestToken) pendingCancel.delete(stepId);
    const manifest = getManifest();
    const status = result && typeof result === "object" ? result.status : undefined;
    if (status === "ok") {
      publish(manifest, applySynthesizedAudio(manifest, stepId, result, requestToken));
    } else if (status === "cancelled") {
      publish(manifest, markSynthesisCancelled(manifest, stepId, requestToken));
    } else if (status === "failed") {
      publish(
        manifest,
        markSynthesisFailed(
          manifest,
          stepId,
          (result && result.failureReason) || "Narration audio could not be synthesized.",
          requestToken,
        ),
      );
    } else {
      publish(
        manifest,
        markSynthesisFailed(
          manifest,
          stepId,
          `Synthesis returned an unknown status “${String(status)}”.`,
          requestToken,
        ),
      );
    }
  }

  /**
   * Cancels the in-flight synthesis for `stepId`, if any. When the
   * attempt is already bound (a started event arrived), the cancel is
   * issued immediately; when the start has not arrived yet, the cancel
   * is queued and fired with the bound attemptId as soon as the
   * started event for the current request arrives. The manifest update
   * itself comes from the in-flight `synthesize` promise settling with
   * status `"cancelled"` — this function only targets the backend
   * attempt. Returns `true` when a cancel was issued or queued,
   * `false` when nothing is in flight for the step.
   */
  function cancel(stepId) {
    if (!inFlight.has(stepId)) return false;
    const manifest = getManifest();
    const step = findStep(manifest, stepId);
    const attemptId = step.synthesisRequestSnapshot?.attemptId;
    if (typeof attemptId === "string" && attemptId.length > 0) {
      void fireCancel(stepId, attemptId);
    } else {
      pendingCancel.set(stepId, inFlight.get(stepId));
    }
    return true;
  }

  /** Unregisters the started-event listener and drops any queued
   * cancel. An in-flight `synthesize` promise still settles and applies
   * its result through `onManifest` (see the module header). */
  function dispose() {
    disposeRequested = true;
    pendingCancel.clear();
    if (unlisten) {
      const u = unlisten;
      unlisten = null;
      try {
        u();
      } catch {
        /* best effort */
      }
    }
  }

  return { synthesize, cancel, dispose, ready: listenerReady };
}
