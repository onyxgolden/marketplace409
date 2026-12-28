// Fix round 7 (integrated review, P1 request correlation): the synthetic
// IPC test for the production handler layer
// (ui/pptx-narration-handlers.js). The Rust command and its
// `pptx-synthesis-started` event are real, but no browser or sidecar
// runs here — the transport is faked (`listen`/`invoke` spies) and the
// test drives the full handler sequence through them: listener
// registration before dispatch, started-event binding, result
// application, and cancellation. Every case asserts on the MANIFEST the
// handler publishes (via `onManifest`), never on a helper called
// directly — a helper-only test is exactly what this fix round closes.
//
// The fake `invoke` is deferred per call (a `{ promise, resolve,
// reject }` triple), so the test controls the exact interleaving of
// started event vs. result — including a result that arrives BEFORE
// any started event, and a started event that arrives AFTER the result
// already settled.
import { describe, it, expect } from "vitest";
import { createPptxSynthesisHandler } from "../pptx-narration-handlers.js";
import { createProjectManifest, slideIdForIndex } from "../pptx-project-core.js";
import {
  applyExternallyStagedAudio,
  buildInitialSteps,
  findStep,
  setInitialSteps,
} from "../pptx-narration-core.js";

const PROJECT_ID = "proj-1";
const PRESENTER = "tyler";

function slide({ index, title, text, speakerNotes, selected = true }) {
  return {
    id: slideIdForIndex(index),
    index,
    partPath: `ppt/slides/slide${index + 1}.xml`,
    title: title || "",
    text: text || [],
    speakerNotes: speakerNotes || "",
    selected,
    render: null,
    warnings: [],
  };
}

function fixtureManifest(projectId = PROJECT_ID) {
  const manifest = createProjectManifest({
    id: projectId,
    title: "Q3 Deck",
    source: { fileName: "q3.pptx", sha256: "a".repeat(64), sizeBytes: 100, slideCount: 1 },
    slides: [slide({ index: 0, title: "Cover slide", text: ["Welcome"], speakerNotes: "Say hello warmly." })],
  });
  return setInitialSteps(manifest, buildInitialSteps(manifest));
}

function okResult(attemptId) {
  return {
    status: "ok",
    attemptId,
    presenterId: PRESENTER,
    audioPath: `C:\\FORGE Capture\\PptxVideos\\${PROJECT_ID}\\takes\\step-x\\${attemptId}.wav`,
    audioSha256: "a".repeat(64),
    durationSec: 2.5,
    realTimeFactor: 0.5,
    failureReason: null,
  };
}

/** A fake Tauri transport: `listen` captures the started-event handler
 * (and a spy unlisten), `invoke` records calls and resolves/rejects
 * them only when the test says so, via `deferInvoke`. */
function makeTransport() {
  const listenCalls = [];
  const unlistenCalls = [];
  const invokeCalls = [];
  const deferred = [];
  let startedHandler = null;
  let invokeImpl = null;
  const listen = (event, handler) => {
    listenCalls.push(event);
    startedHandler = handler;
    return () => {
      unlistenCalls.push(event);
    };
  };
  const invoke = (cmd, args) => {
    invokeCalls.push({ cmd, args });
    if (invokeImpl) return invokeImpl(cmd, args);
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    deferred.push({ cmd, args, resolve, reject });
    return promise;
  };
  const emitStarted = (payload, raw = false) =>
    startedHandler(raw ? payload : { event: "pptx-synthesis-started", id: 1, payload });
  return {
    listen,
    invoke,
    listenCalls,
    unlistenCalls,
    invokeCalls,
    deferred,
    emitStarted,
    setInvokeImpl(fn) {
      invokeImpl = fn;
    },
  };
}

function makeHarness() {
  let manifest = fixtureManifest();
  const stepId = manifest.steps.find((s) => s.kind === "slide").id;
  const transport = makeTransport();
  const handler = createPptxSynthesisHandler({
    projectId: PROJECT_ID,
    listen: transport.listen,
    invoke: transport.invoke,
    getManifest: () => manifest,
    onManifest: (next) => {
      manifest = next;
    },
  });
  return {
    handler,
    transport,
    stepId,
    get manifest() {
      return manifest;
    },
    step() {
      return findStep(manifest, stepId);
    },
  };
}

function synthesizeDeferred(h, presenterId = PRESENTER, options) {
  const promise = h.handler.synthesize(h.stepId, presenterId, options);
  const call = h.transport.invokeCalls.find((c) => c.cmd === "pptx_video_synthesize_step");
  const token = h.step().synthesisRequestToken;
  return { promise, call, token };
}

/** A harness with an ASYNC (deferred) listener registration, for the
 * fix-round-9 disposal-during-wait races: the test holds the
 * registration promise pending while it disposes / switches projects /
 * cancels, then resolves it and asserts on what (didn't) dispatch.
 * `liveManifest` plays the panel's mutable manifest: `switchProject`
 * models the panel opening another project, and `onAbandonedManifest`
 * records settlements for a project that is no longer live. */
function makeDeferredHarness() {
  let liveManifest = fixtureManifest();
  const stepId = liveManifest.steps.find((s) => s.kind === "slide").id;
  let resolveListen;
  let rejectListen;
  let startedHandler = null;
  const invokeCalls = [];
  const deferred = [];
  const abandoned = [];
  const listen = (event, handler) => {
    startedHandler = handler;
    return new Promise((resolve, reject) => {
      resolveListen = resolve;
      rejectListen = reject;
    });
  };
  const invoke = (cmd, args) => {
    invokeCalls.push({ cmd, args });
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    deferred.push({ cmd, args, resolve, reject });
    return promise;
  };
  const handler = createPptxSynthesisHandler({
    projectId: PROJECT_ID,
    listen,
    invoke,
    getManifest: () => liveManifest,
    onManifest: (next) => {
      liveManifest = next;
    },
    onAbandonedManifest: (settled) => {
      abandoned.push(settled);
    },
  });
  return {
    handler,
    stepId,
    invokeCalls,
    deferred,
    abandoned,
    get manifest() {
      return liveManifest;
    },
    resolveListen,
    rejectListen,
    switchProject(nextManifest) {
      liveManifest = nextManifest;
    },
    emitStarted(payload, raw = false) {
      startedHandler(raw ? payload : { event: "pptx-synthesis-started", id: 1, payload });
    },
  };
}

/** Let queued microtasks run (listener-registration continuations,
 * `synthesize`'s post-`await listenerReady` dispatch). The production
 * registration is async, so a test that holds the listener promise
 * pending needs several ticks to prove dispatch has NOT happened yet —
 * one tick is not proof the gate held. */
async function flushTicks(n = 5) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

describe("createPptxSynthesisHandler", () => {
  it("registers the pptx-synthesis-started listener before any dispatch", () => {
    const h = makeHarness();
    expect(h.transport.listenCalls).toEqual(["pptx-synthesis-started"]);
    expect(h.transport.invokeCalls).toEqual([]);
    h.handler.dispose();
  });

  it("does not dispatch while the listener promise is still pending", async () => {
    // Fix round 8 (FR7 review, P1 listener-before-dispatch): the
    // production registration is async, so the proof must hold the
    // listener promise unresolved while dispatch is attempted — a
    // synchronous fake listener cannot prove the production ordering.
    // The request IS minted and published while waiting (so the
    // panel's in-flight guard and an early cancel both work); only the
    // backend invoke waits for the listener.
    let manifest = fixtureManifest();
    const stepId = manifest.steps.find((s) => s.kind === "slide").id;
    let resolveListen;
    let startedHandler = null;
    const invokeCalls = [];
    const deferred = [];
    const listen = (event, handler) => {
      startedHandler = handler;
      return new Promise((resolve) => {
        resolveListen = resolve;
      });
    };
    const invoke = (cmd, args) => {
      invokeCalls.push({ cmd, args });
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      deferred.push({ cmd, args, resolve, reject });
      return promise;
    };
    const handler = createPptxSynthesisHandler({
      projectId: PROJECT_ID,
      listen,
      invoke,
      getManifest: () => manifest,
      onManifest: (next) => {
        manifest = next;
      },
    });
    const promise = handler.synthesize(stepId, PRESENTER);
    const token = findStep(manifest, stepId).synthesisRequestToken;
    expect(token).toBeTruthy();
    // The listener is still pending: several microtask ticks pass and
    // dispatch must not have happened.
    await flushTicks();
    expect(invokeCalls).toEqual([]);
    // Establish the listener: dispatch follows, and the exposed ready
    // promise resolves with it.
    let unlistenCalled = false;
    resolveListen(() => {
      unlistenCalled = true;
    });
    await flushTicks();
    await expect(handler.ready).resolves.toBeUndefined();
    expect(invokeCalls).toHaveLength(1);
    expect(invokeCalls[0]).toEqual({
      cmd: "pptx_video_synthesize_step",
      args: {
        dto: {
          projectId: PROJECT_ID,
          stepId,
          presenterId: PRESENTER,
          text: "Say hello warmly.",
          requestToken: token,
        },
      },
    });
    // Finish the happy path through the now-registered listener.
    startedHandler({
      event: "pptx-synthesis-started",
      id: 1,
      payload: { projectId: PROJECT_ID, stepId, attemptId: "att-1", requestToken: token },
    });
    deferred[0].resolve(okResult("att-1"));
    await promise;
    expect(findStep(manifest, stepId).audio.attemptId).toBe("att-1");
    handler.dispose();
    expect(unlistenCalled).toBe(true);
  });

  it("fails closed without dispatching when listener registration rejects", async () => {
    // Fix round 8: a listener that never establishes must not dispatch
    // into a void (where the started event could never arrive and the
    // result would fail closed only after a wasted backend run) — the
    // step records the registration failure and no invoke happens.
    let manifest = fixtureManifest();
    const stepId = manifest.steps.find((s) => s.kind === "slide").id;
    const invokeCalls = [];
    const handler = createPptxSynthesisHandler({
      projectId: PROJECT_ID,
      listen: () => Promise.reject(new Error("plugin:event|listen boom")),
      invoke: (cmd, args) => {
        invokeCalls.push({ cmd, args });
        return Promise.resolve(okResult("att-1"));
      },
      getManifest: () => manifest,
      onManifest: (next) => {
        manifest = next;
      },
    });
    const promise = handler.synthesize(stepId, PRESENTER);
    await expect(promise).resolves.toBeUndefined();
    await expect(handler.ready).rejects.toThrow(/plugin:event|listen boom/);
    expect(invokeCalls).toEqual([]);
    const step = findStep(manifest, stepId);
    expect(step.audio).toBeNull();
    expect(step.synthesisError).toMatch(/listener could not be registered/);
    expect(step.synthesisRequestToken).toBeNull();
    handler.dispose();
  });

  it("runs the happy path: dispatch, started-event binding, ok result applied", async () => {
    const h = makeHarness();
    const { promise, call, token } = synthesizeDeferred(h);
    expect(call.args).toEqual({
      dto: {
        projectId: PROJECT_ID,
        stepId: h.stepId,
        presenterId: PRESENTER,
        text: "Say hello warmly.",
        requestToken: token,
      },
    });
    // The started event binds the backend-minted attemptId into the
    // dispatch-time snapshot before the result lands.
    h.transport.emitStarted({
      projectId: PROJECT_ID,
      stepId: h.stepId,
      attemptId: "att-1",
      requestToken: token,
    });
    expect(h.step().synthesisRequestSnapshot.attemptId).toBe("att-1");
    h.transport.deferred[0].resolve(okResult("att-1"));
    await promise;
    const step = h.step();
    expect(step.audio).toMatchObject({
      attemptId: "att-1",
      presenterId: PRESENTER,
      audioSha256: "a".repeat(64),
      durationSec: 2.5,
      synthesizedText: "Say hello warmly.",
    });
    expect(step.needsSynthesis).toBe(false);
    expect(step.synthesisRequestToken).toBeNull();
    expect(step.synthesisError).toBeNull();
    h.handler.dispose();
  });

  it("accepts a started event delivered as a bare payload (no envelope)", async () => {
    const h = makeHarness();
    const { promise, token } = synthesizeDeferred(h);
    h.transport.emitStarted(
      { projectId: PROJECT_ID, stepId: h.stepId, attemptId: "att-1", requestToken: token },
      true,
    );
    expect(h.step().synthesisRequestSnapshot.attemptId).toBe("att-1");
    h.transport.deferred[0].resolve(okResult("att-1"));
    await promise;
    expect(h.step().audio.attemptId).toBe("att-1");
    h.handler.dispose();
  });

  it("ignores a started event for a foreign project", async () => {
    const h = makeHarness();
    const before = h.manifest;
    h.transport.emitStarted({
      projectId: "proj-OTHER",
      stepId: h.stepId,
      attemptId: "att-1",
      requestToken: "req-foreign",
    });
    expect(h.manifest).toBe(before);
    h.handler.dispose();
  });

  it("ignores a started event for a foreign step", async () => {
    const h = makeHarness();
    const { promise, token } = synthesizeDeferred(h);
    const before = h.manifest;
    h.transport.emitStarted({
      projectId: PROJECT_ID,
      stepId: "step-nope",
      attemptId: "att-1",
      requestToken: token,
    });
    expect(h.manifest).toBe(before);
    h.transport.deferred[0].resolve(okResult("att-1"));
    // No start was ever bound for this request, so the result must
    // fail closed rather than apply on file existence alone.
    await promise;
    expect(h.step().audio).toBeNull();
    expect(h.step().synthesisError).toMatch(/no synthesis-started event/);
    h.handler.dispose();
  });

  it("ignores a stale token: an old start and an old result never touch the current request", async () => {
    const h = makeHarness();
    const first = synthesizeDeferred(h);
    const firstToken = first.token;
    // A second request supersedes the first before either settles.
    const second = synthesizeDeferred(h);
    expect(second.token).not.toBe(firstToken);
    // The first request's started event arrives late: stale, ignored.
    const beforeStaleStart = h.manifest;
    h.transport.emitStarted({
      projectId: PROJECT_ID,
      stepId: h.stepId,
      attemptId: "att-STALE",
      requestToken: firstToken,
    });
    expect(h.manifest).toBe(beforeStaleStart);
    expect(h.step().synthesisRequestSnapshot.attemptId).toBeUndefined();
    // The current request's own start binds.
    h.transport.emitStarted({
      projectId: PROJECT_ID,
      stepId: h.stepId,
      attemptId: "att-2",
      requestToken: second.token,
    });
    expect(h.step().synthesisRequestSnapshot.attemptId).toBe("att-2");
    // The stale request's ok result arrives: ignored (stale token).
    h.transport.deferred[0].resolve(okResult("att-STALE"));
    await first.promise;
    expect(h.step().audio).toBeNull();
    expect(h.step().synthesisRequestToken).toBe(second.token);
    // The current request's result applies.
    h.transport.deferred[1].resolve(okResult("att-2"));
    await second.promise;
    expect(h.step().audio.attemptId).toBe("att-2");
    h.handler.dispose();
  });

  it("rejects a result that arrives with no started event, and ignores the late start after it", async () => {
    const h = makeHarness();
    const { promise, token } = synthesizeDeferred(h);
    // Reordered: the result arrives BEFORE any started event.
    h.transport.deferred[0].resolve(okResult("att-1"));
    await promise;
    const step = h.step();
    expect(step.audio).toBeNull();
    expect(step.synthesisError).toMatch(/no synthesis-started event/);
    expect(step.synthesisRequestToken).toBeNull();
    // The started event arrives late, after the terminal outcome: the
    // token is already cleared, so it is ignored (no resurrection, no
    // error overwrite).
    const beforeLateStart = h.manifest;
    h.transport.emitStarted({
      projectId: PROJECT_ID,
      stepId: h.stepId,
      attemptId: "att-1",
      requestToken: token,
    });
    expect(h.manifest).toBe(beforeLateStart);
    expect(h.step().synthesisError).toMatch(/no synthesis-started event/);
    h.handler.dispose();
  });

  it("rejects a conflicting second start for the same token", async () => {
    const h = makeHarness();
    const { promise, token } = synthesizeDeferred(h);
    h.transport.emitStarted({
      projectId: PROJECT_ID,
      stepId: h.stepId,
      attemptId: "att-1",
      requestToken: token,
    });
    // A duplicate of the SAME start is a no-op, not a conflict.
    const beforeDuplicate = h.manifest;
    h.transport.emitStarted({
      projectId: PROJECT_ID,
      stepId: h.stepId,
      attemptId: "att-1",
      requestToken: token,
    });
    expect(h.manifest).toBe(beforeDuplicate);
    // A DIFFERENT attemptId for the same token is a conflict: failure,
    // token consumed.
    h.transport.emitStarted({
      projectId: PROJECT_ID,
      stepId: h.stepId,
      attemptId: "att-2",
      requestToken: token,
    });
    expect(h.step().synthesisError).toMatch(/conflicting start/);
    expect(h.step().synthesisRequestToken).toBeNull();
    // The original invoke still settles, but its result is now stale.
    h.transport.deferred[0].resolve(okResult("att-1"));
    await promise;
    expect(h.step().audio).toBeNull();
    h.handler.dispose();
  });

  it("cancels after the start: backend cancel invoked, cancelled result preserves prior audio", async () => {
    const h = makeHarness();
    // A prior take exists; cancelling a regenerate must not lose it.
    const priorAudio = {
      presenterId: PRESENTER,
      attemptId: "att-0",
      audioPath: "C:\\old\\att-0.wav",
      audioSha256: "b".repeat(64),
      durationSec: 1.5,
      realTimeFactor: 0.4,
      synthesizedText: "Say hello warmly.",
      at: new Date().toISOString(),
    };
    h.step().audio = priorAudio;
    // Regenerating over the prior take requires explicit confirmation
    // (Dec 20 staged-audio guard); this test is the confirmed path.
    const { promise, token } = synthesizeDeferred(h, PRESENTER, { confirmOverwrite: true });
    h.transport.emitStarted({
      projectId: PROJECT_ID,
      stepId: h.stepId,
      attemptId: "att-1",
      requestToken: token,
    });
    expect(h.handler.cancel(h.stepId)).toBe(true);
    expect(h.transport.invokeCalls).toContainEqual({
      cmd: "pptx_video_cancel_synthesis_step",
      // Fix round 8 (FR7 review, P1 cancel argument names): the
      // production Tauri boundary expects camelCase — these are the
      // exact keys the Rust `project_id` / `step_id` / `attempt_id`
      // parameters are called with. The snake_case keys this asserted
      // before were rejected before reaching the kill path.
      args: { projectId: PROJECT_ID, stepId: h.stepId, attemptId: "att-1" },
    });
    h.transport.deferred[0].resolve({
      status: "cancelled",
      attemptId: "att-1",
      presenterId: PRESENTER,
      audioPath: null,
      audioSha256: null,
      durationSec: null,
      realTimeFactor: null,
      failureReason: null,
    });
    await promise;
    const step = h.step();
    expect(step.audio).toEqual(priorAudio);
    expect(step.synthesisError).toBeNull();
    expect(step.needsSynthesis).toBe(false);
    expect(step.synthesisRequestToken).toBeNull();
    h.handler.dispose();
  });

  it("queues a cancel issued before the start and fires it on bind", async () => {
    const h = makeHarness();
    const { promise, token } = synthesizeDeferred(h);
    // No started event yet: nothing to target, so no cancel invoke.
    expect(h.handler.cancel(h.stepId)).toBe(true);
    expect(
      h.transport.invokeCalls.filter((c) => c.cmd === "pptx_video_cancel_synthesis_step"),
    ).toEqual([]);
    // The start arrives: the queued cancel fires with the bound id.
    h.transport.emitStarted({
      projectId: PROJECT_ID,
      stepId: h.stepId,
      attemptId: "att-1",
      requestToken: token,
    });
    // fireCancel is async; let its invoke land.
    await Promise.resolve();
    expect(h.transport.invokeCalls).toContainEqual({
      cmd: "pptx_video_cancel_synthesis_step",
      // Fix round 8: camelCase, matching the production Tauri boundary
      // (see the cancel-after-start case above).
      args: { projectId: PROJECT_ID, stepId: h.stepId, attemptId: "att-1" },
    });
    h.transport.deferred[0].resolve({
      status: "cancelled",
      attemptId: "att-1",
      presenterId: PRESENTER,
      audioPath: null,
      audioSha256: null,
      durationSec: null,
      realTimeFactor: null,
      failureReason: null,
    });
    await promise;
    expect(h.step().needsSynthesis).toBe(false);
    h.handler.dispose();
  });

  it("does not fire a queued cancel for a superseded request", async () => {
    const h = makeHarness();
    const first = synthesizeDeferred(h);
    expect(h.handler.cancel(h.stepId)).toBe(true); // queued for first
    const second = synthesizeDeferred(h); // supersedes first
    // The second request's start arrives: the queued cancel belonged
    // to the first request and must not cancel the second.
    h.transport.emitStarted({
      projectId: PROJECT_ID,
      stepId: h.stepId,
      attemptId: "att-2",
      requestToken: second.token,
    });
    await Promise.resolve();
    expect(
      h.transport.invokeCalls.filter((c) => c.cmd === "pptx_video_cancel_synthesis_step"),
    ).toEqual([]);
    // Settle both: first is stale-ignored, second applies.
    h.transport.deferred[0].resolve(okResult("att-STALE"));
    await first.promise;
    expect(h.step().audio).toBeNull();
    h.transport.deferred[1].resolve(okResult("att-2"));
    await second.promise;
    expect(h.step().audio.attemptId).toBe("att-2");
    h.handler.dispose();
  });

  it("returns false from cancel when nothing is in flight", () => {
    const h = makeHarness();
    expect(h.handler.cancel(h.stepId)).toBe(false);
    expect(h.transport.invokeCalls).toEqual([]);
    h.handler.dispose();
  });

  it("records an invoke rejection as a synthesis failure, not a throw", async () => {
    const h = makeHarness();
    const { promise } = synthesizeDeferred(h);
    h.transport.deferred[0].reject(new Error("sidecar crashed"));
    await expect(promise).resolves.toBeUndefined();
    const step = h.step();
    expect(step.audio).toBeNull();
    expect(step.synthesisError).toMatch(/sidecar crashed/);
    expect(step.synthesisRequestToken).toBeNull();
    h.handler.dispose();
  });

  it("records a failed-status result with the backend failure reason", async () => {
    const h = makeHarness();
    const { promise, token } = synthesizeDeferred(h);
    h.transport.emitStarted({
      projectId: PROJECT_ID,
      stepId: h.stepId,
      attemptId: "att-1",
      requestToken: token,
    });
    h.transport.deferred[0].resolve({
      status: "failed",
      attemptId: "att-1",
      presenterId: PRESENTER,
      audioPath: null,
      audioSha256: null,
      durationSec: null,
      realTimeFactor: null,
      failureReason: "consent_revoked_at_publish: tyler",
    });
    await promise;
    expect(h.step().synthesisError).toMatch(/consent_revoked_at_publish: tyler/);
    expect(h.step().synthesisRequestToken).toBeNull();
    h.handler.dispose();
  });

  it("ignores a duplicate started event after the request already completed", async () => {
    const h = makeHarness();
    const { promise, token } = synthesizeDeferred(h);
    h.transport.emitStarted({
      projectId: PROJECT_ID,
      stepId: h.stepId,
      attemptId: "att-1",
      requestToken: token,
    });
    h.transport.deferred[0].resolve(okResult("att-1"));
    await promise;
    expect(h.step().audio.attemptId).toBe("att-1");
    // Late duplicate delivery of the same start: token cleared, ignored.
    const before = h.manifest;
    h.transport.emitStarted({
      projectId: PROJECT_ID,
      stepId: h.stepId,
      attemptId: "att-1",
      requestToken: token,
    });
    expect(h.manifest).toBe(before);
    expect(h.step().audio.attemptId).toBe("att-1");
    h.handler.dispose();
  });

  it("dispose unlistens exactly once", () => {
    const h = makeHarness();
    h.handler.dispose();
    h.handler.dispose();
    expect(h.transport.unlistenCalls).toEqual(["pptx-synthesis-started"]);
  });

  it("dispose before an async listen resolves still unlistens once", async () => {
    let manifest = fixtureManifest();
    const unlistenCalls = [];
    const asyncListen = () =>
      Promise.resolve(() => {
        unlistenCalls.push("pptx-synthesis-started");
      });
    const handler = createPptxSynthesisHandler({
      projectId: PROJECT_ID,
      listen: asyncListen,
      invoke: makeTransport().invoke,
      getManifest: () => manifest,
      onManifest: (next) => {
        manifest = next;
      },
    });
    handler.dispose();
    await Promise.resolve();
    await Promise.resolve();
    expect(unlistenCalls).toEqual(["pptx-synthesis-started"]);
    handler.dispose();
    expect(unlistenCalls).toEqual(["pptx-synthesis-started"]);
  });

  it("does not dispatch after dispose during the readiness wait; the abandoned request settles safely", async () => {
    // Fix round 9 (FR8 review, P1 disposal-during-readiness-wait):
    // synthesize -> dispose -> registration resolves. The suspended
    // synthesize must NOT invoke: the job would start with no listener
    // to bind its started event and no queued cancel to stop it. The
    // abandoned request settles in its owning manifest instead, so the
    // step is not left stuck "in flight" when the view re-opens.
    const h = makeDeferredHarness();
    const promise = h.handler.synthesize(h.stepId, PRESENTER);
    const token = findStep(h.manifest, h.stepId).synthesisRequestToken;
    expect(token).toBeTruthy();
    await flushTicks();
    expect(h.invokeCalls).toEqual([]);
    h.handler.dispose();
    // Registration resolves after disposal: adoptUnlisten unlistens
    // immediately and resolves readiness — the gate must still block.
    h.resolveListen(() => {});
    await promise;
    expect(h.invokeCalls).toEqual([]);
    const step = findStep(h.manifest, h.stepId);
    expect(step.synthesisRequestToken).toBeNull();
    expect(step.needsSynthesis).toBe(false);
    expect(step.synthesisError).toMatch(/not started/);
    expect(step.audio).toBeNull();
    // The owning project was still live, so the settlement went
    // through the normal onManifest path — no abandoned-manifest
    // callback was needed.
    expect(h.abandoned).toEqual([]);
  });

  it("dispose settles a pending-dispatch request even when the listener promise never resolves", async () => {
    // Fix round 10 (FR9 review, P2 never-resolving readiness): the
    // registration promise may stay pending indefinitely. Disposal
    // itself must settle the request — the step must not be left
    // stranded as pending/in-flight when the view re-opens, and the
    // settlement must happen AT dispose time, not when (if ever) the
    // registration resolves. A later resolution re-runs the
    // post-readiness gate as a second line of defense and must not
    // double-settle or overwrite the dispose-time outcome.
    // Fix round 11 (FR10 review, P2 suspended synthesize promise):
    // disposal must ALSO settle the original synthesize() promise
    // itself — the caller must not stay suspended forever when the
    // registration never resolves. The promise is therefore awaited
    // BEFORE the listener is ever resolved, raced against a short
    // timer so a regression fails fast and loudly instead of hanging
    // the suite on a vitest timeout.
    const h = makeDeferredHarness();
    const promise = h.handler.synthesize(h.stepId, PRESENTER);
    const token = findStep(h.manifest, h.stepId).synthesisRequestToken;
    expect(token).toBeTruthy();
    await flushTicks();
    expect(h.invokeCalls).toEqual([]);
    // Dispose while registration is STILL pending — no resolve.
    h.handler.dispose();
    // Settled synchronously at dispose: the token is cleared, the
    // error names the closed view, and nothing was invoked. The
    // owning project was still live, so the settlement went through
    // the normal onManifest path.
    const settled = findStep(h.manifest, h.stepId);
    expect(settled.synthesisRequestToken).toBeNull();
    expect(settled.needsSynthesis).toBe(false);
    expect(settled.synthesisError).toBe(
      "Narration synthesis was not started: the narration view was closed before the event listener was ready.",
    );
    expect(settled.audio).toBeNull();
    expect(h.invokeCalls).toEqual([]);
    expect(h.abandoned).toEqual([]);
    expect(h.handler.cancel(h.stepId)).toBe(false);
    const settledManifest = h.manifest;
    // Fix round 11: the original promise settles at dispose time —
    // WITHOUT the listener ever resolving. If the abandonment signal
    // regressed, this race reports TIMEOUT instead of hanging.
    let timer;
    const settledByDispose = await Promise.race([
      promise.then(() => "settled"),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve("TIMEOUT"), 1000);
      }),
    ]);
    clearTimeout(timer);
    expect(settledByDispose).toBe("settled");
    expect(h.invokeCalls).toEqual([]);
    expect(h.manifest).toBe(settledManifest);
    // The registration resolves only AFTER disposal (and after the
    // promise already settled): the suspended synthesize has already
    // returned, so there is no second wake — same manifest object,
    // same error, still no invoke.
    h.resolveListen(() => {});
    await promise;
    expect(h.invokeCalls).toEqual([]);
    expect(h.manifest).toBe(settledManifest);
    expect(findStep(h.manifest, h.stepId).synthesisError).toBe(
      "Narration synthesis was not started: the narration view was closed before the event listener was ready.",
    );
  });

  it("dispose unblocks a superseded pending request too — no suspended synthesize is left behind", async () => {
    // Fix round 11: two synthesizes for the same step can both be
    // awaiting registration (the second supersedes the first). The
    // stepId-keyed pendingDispatch map holds only the newest entry,
    // so disposal must unblock the superseded call through its own
    // per-call abandonment signal, not through the map — otherwise
    // the first promise stays suspended forever when registration
    // never settles, even though its manifest outcome is already a
    // no-op on the stale token.
    const h = makeDeferredHarness();
    const first = h.handler.synthesize(h.stepId, PRESENTER);
    await flushTicks();
    const second = h.handler.synthesize(h.stepId, PRESENTER);
    await flushTicks();
    expect(h.invokeCalls).toEqual([]);
    const secondToken = findStep(h.manifest, h.stepId).synthesisRequestToken;
    expect(secondToken).toBeTruthy();
    // Dispose while registration is STILL pending — no resolve.
    h.handler.dispose();
    // Both promises settle at dispose time, without the listener ever
    // resolving; nothing was invoked; the step is settled under the
    // current (second) token.
    let timer;
    const bothSettled = await Promise.race([
      Promise.all([first, second]).then(() => "settled"),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve("TIMEOUT"), 1000);
      }),
    ]);
    clearTimeout(timer);
    expect(bothSettled).toBe("settled");
    expect(h.invokeCalls).toEqual([]);
    const step = findStep(h.manifest, h.stepId);
    expect(step.synthesisRequestToken).toBeNull();
    expect(step.needsSynthesis).toBe(false);
    expect(step.synthesisError).toBe(
      "Narration synthesis was not started: the narration view was closed before the event listener was ready.",
    );
    expect(step.audio).toBeNull();
    // A late registration resolution still cannot dispatch anything.
    h.resolveListen(() => {});
    await flushTicks();
    expect(h.invokeCalls).toEqual([]);
  });

  it("a late listener rejection after dispose cannot double-settle", async () => {
    // Fix round 10: the registration promise may REJECT after
    // disposal already settled the request. The rejection path's
    // settlement must no-op on the cleared token — same manifest
    // object, same dispose-time error, no invoke.
    const h = makeDeferredHarness();
    const promise = h.handler.synthesize(h.stepId, PRESENTER);
    await flushTicks();
    expect(h.invokeCalls).toEqual([]);
    h.handler.dispose();
    const settledManifest = h.manifest;
    expect(findStep(settledManifest, h.stepId).synthesisRequestToken).toBeNull();
    h.rejectListen(new Error("plugin:event|listen boom"));
    await promise;
    expect(h.invokeCalls).toEqual([]);
    expect(h.manifest).toBe(settledManifest);
    expect(findStep(h.manifest, h.stepId).synthesisError).toBe(
      "Narration synthesis was not started: the narration view was closed before the event listener was ready.",
    );
  });

  it("a late listener resolution after dispose cannot touch a newer request", async () => {
    // Fix round 10: the panel re-opens the view after disposal and
    // mints a NEW request with a fresh token. When the OLD handler's
    // registration promise finally resolves, its suspended synthesize
    // must not settle, cancel, or otherwise touch the newer request
    // — the token-conditional settlement no-ops on the stale token.
    const h = makeDeferredHarness();
    const first = h.handler.synthesize(h.stepId, PRESENTER);
    const firstToken = findStep(h.manifest, h.stepId).synthesisRequestToken;
    await flushTicks();
    h.handler.dispose();
    expect(findStep(h.manifest, h.stepId).synthesisRequestToken).toBeNull();
    // Reopen: a new handler for the same project, sharing the panel's
    // live manifest, with an immediately-established listener.
    const secondTransport = makeTransport();
    const handler2 = createPptxSynthesisHandler({
      projectId: PROJECT_ID,
      listen: secondTransport.listen,
      invoke: secondTransport.invoke,
      getManifest: () => h.manifest,
      onManifest: (next) => {
        h.switchProject(next);
      },
    });
    const second = handler2.synthesize(h.stepId, PRESENTER);
    const secondToken = findStep(h.manifest, h.stepId).synthesisRequestToken;
    expect(secondToken).toBeTruthy();
    expect(secondToken).not.toBe(firstToken);
    // The new request dispatches immediately (sync listener).
    expect(secondTransport.invokeCalls).toHaveLength(1);
    expect(secondTransport.invokeCalls[0].cmd).toBe("pptx_video_synthesize_step");
    expect(h.invokeCalls).toEqual([]);
    // The OLD registration resolves now: the old synthesize wakes and
    // its gate settlement must no-op on the stale token.
    h.resolveListen(() => {});
    await first;
    expect(h.invokeCalls).toEqual([]);
    const step = findStep(h.manifest, h.stepId);
    expect(step.synthesisRequestToken).toBe(secondToken);
    expect(step.synthesisError).toBeNull();
    // The newer request still completes normally through its own
    // handler: started event binds, ok result applies.
    secondTransport.emitStarted({
      projectId: PROJECT_ID,
      stepId: h.stepId,
      attemptId: "att-2",
      requestToken: secondToken,
    });
    secondTransport.deferred[0].resolve(okResult("att-2"));
    await second;
    expect(findStep(h.manifest, h.stepId).audio.attemptId).toBe("att-2");
    expect(findStep(h.manifest, h.stepId).synthesisRequestToken).toBeNull();
    handler2.dispose();
  });

  it("abandons dispatch on project switch and settles in the owning manifest without touching the new project", async () => {
    // Fix round 9: the panel opens another project while registration
    // is pending. The suspended synthesize must NOT invoke for the old
    // project, and its settlement must land in the OWNING manifest
    // (via onAbandonedManifest) — never adopted as live, never
    // applied to the project now open.
    const h = makeDeferredHarness();
    const promise = h.handler.synthesize(h.stepId, PRESENTER);
    await flushTicks();
    expect(h.invokeCalls).toEqual([]);
    const manifestB = fixtureManifest("proj-2");
    h.switchProject(manifestB);
    h.resolveListen(() => {});
    await promise;
    expect(h.invokeCalls).toEqual([]);
    expect(h.abandoned).toHaveLength(1);
    const settledA = h.abandoned[0];
    expect(settledA.id).toBe(PROJECT_ID);
    const stepA = findStep(settledA, h.stepId);
    expect(stepA.synthesisRequestToken).toBeNull();
    expect(stepA.synthesisError).toMatch(/not started/);
    // The live manifest is still project B, untouched.
    expect(h.manifest).toBe(manifestB);
    const stepB = findStep(manifestB, h.stepId);
    expect(stepB.synthesisRequestToken).toBeNull();
    expect(stepB.synthesisError).toBeNull();
  });

  it("cancel while waiting, then dispose: no dispatch, no cancel invoke, token settles", async () => {
    // Fix round 9: a cancel queued while the request is still pending
    // dispatch must not fire (nothing was ever dispatched to cancel),
    // and the abandonment must drop it rather than let it linger.
    const h = makeDeferredHarness();
    const promise = h.handler.synthesize(h.stepId, PRESENTER);
    await flushTicks();
    expect(h.invokeCalls).toEqual([]);
    expect(h.handler.cancel(h.stepId)).toBe(true);
    expect(h.invokeCalls).toEqual([]);
    h.handler.dispose();
    h.resolveListen(() => {});
    await promise;
    expect(h.invokeCalls).toEqual([]);
    const step = findStep(h.manifest, h.stepId);
    expect(step.synthesisRequestToken).toBeNull();
    expect(step.synthesisError).toMatch(/not started/);
    expect(h.handler.cancel(h.stepId)).toBe(false);
  });

  it("abandoning a superseded request leaves the newer request dispatchable and cancellable", async () => {
    // Fix round 9: cleanup is token-conditional — the abandoned
    // first request must not clear the second request's in-flight /
    // pending / queued-cancel records.
    const h = makeDeferredHarness();
    const first = h.handler.synthesize(h.stepId, PRESENTER);
    const firstToken = findStep(h.manifest, h.stepId).synthesisRequestToken;
    await flushTicks();
    const second = h.handler.synthesize(h.stepId, PRESENTER);
    const secondToken = findStep(h.manifest, h.stepId).synthesisRequestToken;
    expect(secondToken).not.toBe(firstToken);
    h.resolveListen(() => {});
    await flushTicks();
    // Exactly one dispatch — the current request's.
    expect(h.invokeCalls).toHaveLength(1);
    expect(h.invokeCalls[0]).toEqual({
      cmd: "pptx_video_synthesize_step",
      args: {
        dto: {
          projectId: PROJECT_ID,
          stepId: h.stepId,
          presenterId: PRESENTER,
          text: "Say hello warmly.",
          requestToken: secondToken,
        },
      },
    });
    // The newer request is still tracked as in flight, so it can
    // still be cancelled (queued: no attemptId bound yet).
    expect(h.handler.cancel(h.stepId)).toBe(true);
    expect(
      h.invokeCalls.filter((c) => c.cmd === "pptx_video_cancel_synthesis_step"),
    ).toEqual([]);
    // Its start arrives: the queued cancel fires with the bound id.
    h.emitStarted({
      projectId: PROJECT_ID,
      stepId: h.stepId,
      attemptId: "att-2",
      requestToken: secondToken,
    });
    await Promise.resolve();
    expect(h.invokeCalls).toContainEqual({
      cmd: "pptx_video_cancel_synthesis_step",
      args: { projectId: PROJECT_ID, stepId: h.stepId, attemptId: "att-2" },
    });
    h.deferred[0].resolve({
      status: "cancelled",
      attemptId: "att-2",
      presenterId: PRESENTER,
      audioPath: null,
      audioSha256: null,
      durationSec: null,
      realTimeFactor: null,
      failureReason: null,
    });
    await second;
    await first;
    const step = findStep(h.manifest, h.stepId);
    expect(step.needsSynthesis).toBe(false);
    expect(step.synthesisRequestToken).toBeNull();
    expect(step.synthesisError).toBeNull();
  });

  it("already-dispatched work still settles after dispose", async () => {
    // Fix round 9: the gate is pre-dispatch ONLY. A request whose
    // invoke already started keeps its existing semantics when the
    // handler is disposed — its outcome still settles through the
    // token-conditional helpers.
    const h = makeHarness();
    const { promise, token } = synthesizeDeferred(h);
    h.transport.emitStarted({
      projectId: PROJECT_ID,
      stepId: h.stepId,
      attemptId: "att-1",
      requestToken: token,
    });
    expect(h.step().synthesisRequestSnapshot.attemptId).toBe("att-1");
    h.handler.dispose();
    h.transport.deferred[0].resolve(okResult("att-1"));
    await promise;
    expect(h.step().audio.attemptId).toBe("att-1");
    expect(h.step().synthesisRequestToken).toBeNull();
  });

  it("rejects dispatch for an unknown step and a missing voice", async () => {
    const h = makeHarness();
    await expect(h.handler.synthesize("step-nope", PRESENTER)).rejects.toThrow(
      /There is no narration step called step-nope/,
    );
    await expect(h.handler.synthesize(h.stepId, "")).rejects.toThrow(/Choose a voice/);
    expect(h.transport.invokeCalls).toEqual([]);
    h.handler.dispose();
  });
});

describe("staged-audio overwrite guard (handler layer)", () => {
  function stagedHarness() {
    let manifest = fixtureManifest();
    const stepId = manifest.steps.find((s) => s.kind === "slide").id;
    manifest = applyExternallyStagedAudio(manifest, stepId, {
      attemptId: "att-staged-1",
      audioPath: "staged-take.wav",
      audioSha256: "c".repeat(64),
      durationSec: 4.2,
      presenterId: PRESENTER,
      synthesizedText: "Say hello warmly.",
    });
    const transport = makeTransport();
    const published = [];
    const handler = createPptxSynthesisHandler({
      projectId: PROJECT_ID,
      listen: transport.listen,
      invoke: transport.invoke,
      getManifest: () => manifest,
      onManifest: (next) => {
        published.push(next);
        manifest = next;
      },
    });
    return {
      handler,
      transport,
      stepId,
      published,
      get manifest() {
        return manifest;
      },
      step() {
        return findStep(manifest, stepId);
      },
    };
  }

  it("synthesize over an externally staged take without confirmation rejects, never invokes, and publishes nothing", async () => {
    const h = stagedHarness();
    const before = h.manifest;
    await expect(h.handler.synthesize(h.stepId, PRESENTER)).rejects.toThrow(/externally staged/i);
    expect(h.transport.invokeCalls).toEqual([]);
    expect(h.published).toEqual([]);
    expect(h.manifest).toBe(before);
    expect(h.step().audio.attemptId).toBe("att-staged-1");
    expect(h.step().synthesisRequestToken).toBeNull();
    h.handler.dispose();
  });

  it("synthesize with explicit confirmation replaces the staged take and keeps it as previousAudio", async () => {
    const h = stagedHarness();
    const promise = h.handler.synthesize(h.stepId, PRESENTER, { confirmOverwrite: true });
    const token = h.step().synthesisRequestToken;
    expect(token).toBeTruthy();
    h.transport.emitStarted({
      projectId: PROJECT_ID,
      stepId: h.stepId,
      attemptId: "att-new",
      requestToken: token,
    });
    h.transport.deferred[0].resolve(okResult("att-new"));
    await promise;
    expect(h.step().audio.attemptId).toBe("att-new");
    expect(h.step().audio.provenance).toBe("synthesized");
    expect(h.step().previousAudio.attemptId).toBe("att-staged-1");
    expect(h.step().previousAudio.provenance).toBe("externally_staged");
    h.handler.dispose();
  });
});
