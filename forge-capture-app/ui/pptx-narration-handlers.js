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
//
// Fix round 9 (FR8 review, P1 disposal-during-readiness-wait):
// `synthesize` distinguishes a request still PENDING DISPATCH (minted,
// awaiting `listenerReady`) from one already DISPATCHED (the backend
// invoke has started). The readiness wait is a real suspension point
// — the panel can dispose this handler (narration-back) or open
// another project while registration is pending — so after the wait,
// `synthesize` re-checks disposal, project identity, and token
// currency immediately before invoking, and never dispatches after
// disposal. An abandoned pre-dispatch request is settled in its OWNING
// manifest (the one it was minted in, captured at dispatch time) via
// the token-conditional `markSynthesisFailed`: when the owning project
// is still live the settlement goes through the normal `onManifest`
// path; when the panel has moved on it goes to `onAbandonedManifest`
// so the panel can persist it without adopting it as live.
// Already-dispatched work keeps its existing semantics: disposal after
// the invoke does not stop it — the promise still settles and its
// outcome is still applied through the token-conditional helpers (a
// result whose start was never bound still fails closed through the
// core's missing-binding rule).
//
// Fix round 10 (FR9 review, P2 never-resolving readiness): `dispose()`
// itself settles every request still PENDING DISPATCH — the listener
// registration promise may never resolve, and a request left unsettled
// would strand its token as pending/in-flight indefinitely with its
// `synthesize()` promise unresolved. The pending-dispatch bookkeeping
// therefore retains the OWNING manifest per entry (captured at mint
// time), so disposal can settle token-conditionally through the same
// live/abandoned path as the post-readiness gate, which is retained as
// a second line of defense: a later resolution/rejection of the
// registration promise re-runs the gate, and the token-conditional
// settlement no-ops there, so it can never double-settle or touch a
// newer token minted after the panel re-opens.
//
// Fix round 11 (FR10 review, P2 suspended synthesize promise): the
// FR10 settlement fixed the manifest but NOT the suspended caller —
// `synthesize()` still awaited `listenerReady` with nothing to wake
// it, so the original promise stayed pending forever when registration
// never settled, contradicting the documented contract that the
// promise resolves once its terminal outcome has been applied.
// `dispose()` therefore also resolves a per-request abandonment
// signal (`pendingAbandonment`) that each `synthesize()` races
// against the registration promise. The signal is tracked per
// synthesize CALL, not per step: a superseded request shares its
// stepId with the request that replaced it, so the stepId-keyed
// `pendingDispatch` map holds only the newest entry — a per-call set
// is what lets disposal unblock every suspended caller, including a
// superseded one whose manifest settlement is already a no-op on the
// stale token. The post-readiness gate is retained unchanged: when
// the signal wins the race it re-runs and returns without invoking,
// and when registration wins it runs as before.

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
 * @param {function} [options.onAbandonedManifest] — `(settledManifest)
 *   => void`; called (instead of `onManifest`) when a request that
 *   never reached the backend is settled AND its owning project is no
 *   longer the panel's live manifest — the panel must persist the
 *   settled manifest without adopting it as live, so the abandoned
 *   token is cleared in the project it belongs to and never clobbers
 *   the project now open. When the owning project is still live the
 *   settlement goes through `onManifest` as usual.
 * @returns {{ synthesize(stepId, presenterId, options?): Promise<void>,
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
  const onAbandonedManifest =
    typeof options.onAbandonedManifest === "function" ? options.onAbandonedManifest : null;

  // stepId -> requestToken for requests whose invoke promise is still
  // pending. The manifest is the authority for currency (the token may
  // have been superseded since dispatch); this map only tells `cancel`
  // whether a request is in flight at all.
  const inFlight = new Map();
  // stepId -> { requestToken, owningManifest } for requests minted
  // but NOT yet invoked — still pending dispatch, awaiting
  // `listenerReady`. Fix round 9 (FR8 review, P1
  // disposal-during-readiness-wait): this is the distinction the
  // pre-dispatch gate needs — a request in this map has started no
  // backend job, so abandoning it costs nothing and must never invoke;
  // once the entry is deleted and the invoke has started, the request
  // is dispatched and disposal no longer stops it (see `dispose`).
  // Fix round 10 (FR9 review, P2 never-resolving readiness): the entry
  // retains the OWNING manifest (captured at mint time), because
  // `dispose()` itself must be able to settle the request without
  // waiting for listener registration — the registration promise may
  // never resolve, and the settlement needs the manifest the request
  // was minted in, not just its token.
  const pendingDispatch = new Map();
  // stepId -> requestToken for cancels requested before any attemptId
  // was bound (no started event yet). Fired with the bound attemptId as
  // soon as the started event for THAT request arrives — keyed by token
  // so a superseding request never inherits a cancel meant for the
  // request it replaced.
  const pendingCancel = new Map();
  // Per-synthesize-CALL abandonment resolvers for requests currently
  // awaiting `listenerReady`. Fix round 11 (FR10 review, P2 suspended
  // synthesize promise): `dispose()` resolves every resolver in this
  // set, so each suspended `synthesize()` returns without waiting for
  // listener registration. Tracked per call — NOT keyed by stepId —
  // because a superseded request shares its stepId with the request
  // that replaced it and the stepId-keyed `pendingDispatch` map holds
  // only the newest entry; a per-call set is the only way disposal
  // unblocks a superseded caller too. Each resolver is removed when
  // its call leaves the readiness wait (dispatch, abandonment, or
  // registration failure), so the set holds exactly the calls that
  // are still suspended on the wait.
  const pendingAbandonment = new Set();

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

  /** True when a dispatch for `stepId`/`requestToken` is still valid
   * RIGHT NOW: the handler has not been disposed, the panel's live
   * manifest is still this handler's project, and the token is still
   * the step's current request there. Fix round 9: checked
   * immediately before every invoke, because the readiness wait is a
   * suspension point across which the panel may have disposed this
   * handler or opened another project. A missing step (foreign step,
   * or a live manifest that is not this project at all) is "not
   * current", never an error. */
  function isDispatchCurrent(stepId, requestToken) {
    if (disposeRequested) return false;
    const live = getManifest();
    if (!live || live.id !== projectId) return false;
    try {
      return findStep(live, stepId).synthesisRequestToken === requestToken;
    } catch {
      return false;
    }
  }

  /**
   * Settles a request that never reached the backend — listener
   * registration failed, or the request was abandoned after disposal /
   * project switch / token supersede (fix round 9). The settlement is
   * token-conditional (`markSynthesisFailed` no-ops on a superseded
   * token) and is applied to the manifest that OWNS the request:
   * when the owning project is still the panel's live one, the CURRENT
   * live revision is settled (the live manifest may be a newer object
   * than the captured one — an edit while waiting creates a new
   * revision — and settling the stale capture would overwrite it);
   * when the panel has moved on, the CAPTURED owning manifest is
   * settled and handed to `onAbandonedManifest` so the panel can
   * persist it without adopting it as live. Never routes a settled
   * old-project manifest through `onManifest` — that would clobber
   * the project now open.
   */
  function settlePreDispatch(stepId, requestToken, owningManifest, message) {
    const live = getManifest();
    if (live && live.id === projectId) {
      const settled = markSynthesisFailed(live, stepId, message, requestToken);
      if (settled !== live) publish(live, settled);
      return;
    }
    const settled = markSynthesisFailed(owningManifest, stepId, message, requestToken);
    if (settled !== owningManifest && onAbandonedManifest) {
      onAbandonedManifest(settled);
    }
  }

  /**
   * Drops a pre-dispatch request's handler-side records — fix round 9.
   * Every delete is token-conditional: a newer request for the same
   * step (a supersede) must never lose its in-flight / pending /
   * queued-cancel record to the abandoned request's cleanup.
   */
  function cleanupPreDispatch(stepId, requestToken) {
    if (inFlight.get(stepId) === requestToken) inFlight.delete(stepId);
    if (pendingDispatch.get(stepId)?.requestToken === requestToken) {
      pendingDispatch.delete(stepId);
    }
    if (pendingCancel.get(stepId) === requestToken) pendingCancel.delete(stepId);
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
   *
   * Disposal-during-wait (fix round 9): the readiness wait is a
   * suspension point — after it, disposal, project identity, and
   * token currency are re-checked immediately before the invoke, and
   * a request abandoned there is settled in its owning manifest
   * (token-conditional) with no invoke at all. Fix round 10: disposal
   * itself settles a still-pending request first (see `dispose`), so
   * this gate is the second line of defense for a registration
   * promise that resolves or rejects only after disposal — its
   * settlement then no-ops on the already-cleared token. Fix round
   * 11: the wait itself races the registration promise against a
   * per-request abandonment signal resolved by `dispose()`, so the
   * suspended call RETURNS at disposal even when registration never
   * settles — the promise no longer stays pending forever. Once the
   * invoke has started, the request is dispatched and disposal no
   * longer stops it; its outcome still settles through the
   * token-conditional helpers.
   */
  async function synthesize(stepId, presenterId, options = {}) {
    // Dec 20 staged-audio guard: `options.confirmOverwrite` is threaded
    // to `requestSynthesis`, which refuses (throwing before any token
    // is minted, any manifest published, or any backend invoke) when
    // the step already has a take and confirmation was not given. The
    // refusal surfaces as this promise's rejection — a dispatch-time
    // validation failure, same class as unknown step / missing voice.
    const dispatched = requestSynthesis(getManifest(), stepId, presenterId, options);
    const requestToken = dispatched.requestToken;
    // The owning manifest — the one this request was minted in. The
    // panel's live manifest may move on (another project) while this
    // request waits for registration; the abandonment settlement must
    // still land in THIS manifest (fix round 9).
    const owningManifest = dispatched.manifest;
    publish(getManifest(), owningManifest);
    inFlight.set(stepId, requestToken);
    pendingDispatch.set(stepId, { requestToken, owningManifest });
    // Fix round 11 (FR10 review, P2 suspended synthesize promise):
    // the per-call abandonment signal this request races against
    // listener registration. `dispose()` resolves it when it settles
    // this request, so the suspended call returns even when the
    // registration promise never settles. The resolver is tracked in
    // `pendingAbandonment` (per call, not per step) and removed when
    // this call leaves the wait.
    let resolveAbandoned;
    const abandoned = new Promise((resolve) => {
      resolveAbandoned = resolve;
    });
    const snapshot = findStep(owningManifest, stepId).synthesisRequestSnapshot;
    if (!listenerEstablished) {
      pendingAbandonment.add(resolveAbandoned);
      try {
        // Fix round 11: race registration against this request's
        // abandonment signal. When disposal wins, the post-readiness
        // gate below re-runs and returns without invoking (disposal
        // already settled the manifest); when registration wins, the
        // gate runs as before. A registration rejection still rejects
        // the race and fails the step closed through the catch below.
        // A superseded request's signal is resolved by disposal too,
        // so it returns rather than staying suspended on a wait its
        // replacement no longer needs.
        await Promise.race([listenerReady, abandoned]);
      } catch {
        settlePreDispatch(
          stepId,
          requestToken,
          owningManifest,
          "Narration event listener could not be registered, so synthesis was not started.",
        );
        cleanupPreDispatch(stepId, requestToken);
        return;
      } finally {
        pendingAbandonment.delete(resolveAbandoned);
      }
    }
    // Pre-dispatch gate (fix round 9, FR8 review P1
    // disposal-during-readiness-wait): the readiness wait above is a
    // real suspension point — the panel may have disposed this handler
    // (narration-back) or opened another project while registration
    // was pending, and `adoptUnlisten` resolves readiness even when
    // disposal already unlistened. Check disposal, project identity,
    // and token currency immediately before invoking, and never
    // dispatch after disposal: a backend job started here would have
    // no listener to bind its started event and no queued cancel to
    // stop it, and could only fail closed after a wasted
    // synthesis/publication. An abandoned request is settled in its
    // owning manifest (token-conditional) instead.
    if (!isDispatchCurrent(stepId, requestToken)) {
      settlePreDispatch(
        stepId,
        requestToken,
        owningManifest,
        "Narration synthesis was not started: the narration view was closed (or the project changed) before the event listener was ready.",
      );
      cleanupPreDispatch(stepId, requestToken);
      return;
    }
    // Dispatched from here on: the invoke below starts the backend
    // job, and disposal after this point no longer stops it — its
    // outcome still settles through the token-conditional helpers.
    if (pendingDispatch.get(stepId)?.requestToken === requestToken) {
      pendingDispatch.delete(stepId);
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
   * its result through `onManifest` (see the module header). A request
   * still PENDING DISPATCH (minted, awaiting `listenerReady`) is
   * settled HERE, by disposal itself — fix round 10 (FR9 review, P2
   * never-resolving readiness): the registration promise may never
   * resolve, and waiting for it would strand the token as
   * pending/in-flight indefinitely with the `synthesize()` promise
   * unresolved. Each settlement is token-conditional in its owning
   * manifest (live path when this project is still live, abandoned
   * path when the panel moved on), so it persists through the panel's
   * normal save queue and the step is not stuck "in flight" when the
   * view re-opens. Fix round 11 (FR10 review, P2 suspended synthesize
   * promise): disposal ALSO resolves every pending abandonment
   * signal, so each suspended `synthesize()` call returns at dispose
   * time instead of staying pending forever on a registration promise
   * that never settles — including a superseded request, whose
   * manifest settlement is already a no-op on the stale token but
   * whose promise must still return. The post-readiness gate in
   * `synthesize` is retained as a second line of defense: when the
   * registration promise later resolves or rejects, the gate re-runs
   * and its settlement no-ops on the already-cleared token, so it can
   * never double-settle or touch a newer token. A request already
   * DISPATCHED keeps its existing semantics — disposal after the
   * invoke does not stop it. */
  function dispose() {
    disposeRequested = true;
    pendingCancel.clear();
    // Settle every request still pending dispatch, without waiting for
    // listener registration. Snapshot the entries first: settlement
    // mutates this map (via cleanupPreDispatch). A settlement that
    // cannot be applied (the step no longer exists in the owning
    // manifest — not reachable in production, where the step was
    // minted there) must neither stop the remaining requests from
    // settling nor throw out of a synchronous dispose into the
    // panel's navigation handler; the cleanup still runs for it.
    for (const [stepId, entry] of [...pendingDispatch.entries()]) {
      try {
        settlePreDispatch(
          stepId,
          entry.requestToken,
          entry.owningManifest,
          "Narration synthesis was not started: the narration view was closed before the event listener was ready.",
        );
      } catch {
        /* the token stays unsettled only if the step is gone; keep going */
      }
      cleanupPreDispatch(stepId, entry.requestToken);
    }
    // Fix round 11: unblock every suspended `synthesize()` — each call
    // is racing its own abandonment signal against the registration
    // promise, which may never settle. Resolving after the settlements
    // above (and while this synchronous dispose still runs) means a
    // woken continuation can only re-run the post-readiness gate once
    // disposal has finished, so the manifest outcome is already
    // applied when it returns. A superseded request's signal is
    // resolved too: its gate settlement no-ops on the stale token,
    // but its promise must still return.
    for (const resolveAbandoned of [...pendingAbandonment]) {
      resolveAbandoned();
    }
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
