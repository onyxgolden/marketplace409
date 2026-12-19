// Tests for the real narration take playback controller
// (forge-capture-app/ui/pptx-playback-controller.js).
//
// These drive createTakePlaybackController directly with a controllable
// fake invoke and a fake Audio implementation -- no mirrored logic, no
// DOM. They cover the fix round 31 (P2, FR30 review) findings on
// `pptx-create-video.js`'s `onPlayPauseStep`: out-of-order/stale
// responses at every await point, repeated-click supersession,
// navigation away while a request is pending or playing, errors,
// natural end, project-scoped cache keys, and reset()/stop()
// invalidation.

import { describe, it, expect } from "vitest";
import { createTakePlaybackController } from "../pptx-playback-controller.js";

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

function makeFakeAudio(url, registry) {
  const listeners = {};
  let playResolve = null;
  let playReject = null;
  const audio = {
    url,
    paused: true,
    playCount: 0,
    addEventListener(type, fn) {
      (listeners[type] || (listeners[type] = [])).push(fn);
    },
    fire(type) {
      for (const fn of listeners[type] || []) fn();
    },
    play() {
      audio.playCount++;
      return new Promise((resolve, reject) => {
        playResolve = () => {
          audio.paused = false;
          audio.fire("play");
          resolve();
        };
        playReject = (e) => reject(e);
      });
    },
    pause() {
      if (audio.paused) return;
      audio.paused = true;
      audio.fire("pause");
    },
    resolvePlay() {
      const r = playResolve;
      playResolve = null;
      r();
    },
    rejectPlay(e) {
      const r = playReject;
      playReject = null;
      r(e);
    },
    end() {
      audio.paused = true;
      audio.fire("ended");
    },
    emitError() {
      audio.fire("error");
    },
  };
  registry.push(audio);
  return audio;
}

function makeHarness() {
  const invokeCalls = [];
  const pending = [];
  const invoke = (projectId, stepId, attemptId) => {
    invokeCalls.push({ projectId, stepId, attemptId });
    return new Promise((resolve, reject) => {
      pending.push({ projectId, stepId, attemptId, resolve, reject });
    });
  };
  const audios = [];
  const revoked = [];
  const controller = createTakePlaybackController({
    invoke,
    createAudio: (url) => makeFakeAudio(url, audios),
    revokeObjectURL: (url) => revoked.push(url),
  });
  return { invoke, invokeCalls, pending, audios, revoked, controller };
}

function events(step) {
  const calls = { play: 0, pause: 0, ended: 0, error: [] };
  return {
    calls,
    onPlay: () => calls.play++,
    onPause: () => calls.pause++,
    onEnded: () => calls.ended++,
    onError: (e) => calls.error.push(e),
  };
}

const alwaysOpen = () => true;

describe("fresh play / cache / toggle", () => {
  it("a fresh play fetches once, plays, and caches the URL", async () => {
    const h = makeHarness();
    const e = events();
    const p = h.controller.playOrPause({
      projectId: "p1",
      stepId: "s1",
      attemptId: "a1",
      isProjectStillOpen: alwaysOpen,
      ...e,
    });
    await flush();
    expect(h.invokeCalls).toHaveLength(1);
    h.pending[0].resolve("blob:take-1");
    await flush();
    h.audios[0].resolvePlay();
    const outcome = await p;
    expect(outcome).toBe("played");
    expect(e.calls.play).toBe(1);
    expect(h.controller.isPlaying("p1", "s1", "a1")).toBe(true);
  });

  it("a second play for the SAME key reuses the cached URL (no second invoke)", async () => {
    const h = makeHarness();
    const p1 = h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...events(),
    });
    await flush();
    h.pending[0].resolve("blob:take-1");
    await flush();
    h.audios[0].resolvePlay();
    await p1;
    h.controller.stop(); // simulate it finished/was paused by something else

    const p2 = h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...events(),
    });
    await flush();
    expect(h.invokeCalls).toHaveLength(1); // still just the one fetch
    h.audios[1].resolvePlay();
    await p2;
    expect(h.audios[1].url).toBe("blob:take-1");
  });

  it("clicking play on the currently-playing key pauses it via its OWN original callbacks", async () => {
    const h = makeHarness();
    const first = events();
    const p1 = h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...first,
    });
    await flush();
    h.pending[0].resolve("blob:take-1");
    await flush();
    h.audios[0].resolvePlay();
    await p1;

    // A second call for the exact same key, with a DIFFERENT callback
    // set, must toggle pause via the FIRST call's listeners (the live
    // button is looked up by key at the call site in production, not
    // by which closure happened to register it) -- the second call's
    // own callbacks must never fire.
    const second = events();
    const outcome = await h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...second,
    });
    expect(outcome).toBe("paused");
    expect(first.calls.pause).toBe(1);
    expect(second.calls.pause).toBe(0);
    expect(h.audios[0].paused).toBe(true);
  });
});

describe("out-of-order / stale responses", () => {
  it("starting a second step while the first's fetch is still pending: the late first response is ignored, never overrides the second", async () => {
    const h = makeHarness();
    const eA = events();
    const pA = h.controller.playOrPause({
      projectId: "p1", stepId: "step-A", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...eA,
    });
    await flush();

    const eB = events();
    const pB = h.controller.playOrPause({
      projectId: "p1", stepId: "step-B", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...eB,
    });
    await flush();
    expect(h.invokeCalls).toHaveLength(2);

    // Resolve B fully first.
    h.pending[1].resolve("blob:take-B");
    await flush();
    h.audios[0].resolvePlay(); // B's audio is the second created (index 1)... see below
    await pB;

    // Now release A's stale fetch.
    const audiosBefore = h.audios.length;
    h.pending[0].resolve("blob:take-A");
    await pA;
    await flush();

    // A's response must never have created an Audio or installed itself.
    expect(h.audios.length).toBe(audiosBefore);
    expect(eA.calls.play).toBe(0);
    expect(h.controller.isPlaying("p1", "step-B", "a1")).toBe(true);
    expect(h.controller.isPlaying("p1", "step-A", "a1")).toBe(false);
  });

  it("a repeated click on the same step supersedes the first in-flight request; the first's late response is ignored-stale and never cached", async () => {
    const h = makeHarness();
    const e1 = events();
    const p1 = h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...e1,
    });
    await flush();
    const e2 = events();
    const p2 = h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...e2,
    });
    await flush();
    expect(h.invokeCalls).toHaveLength(2);

    // Resolve the SECOND (superseding) request fully.
    h.pending[1].resolve("blob:take-1-v2");
    await flush();
    h.audios[0].resolvePlay();
    expect(await p2).toBe("played");

    // Now the FIRST (stale) request resolves: must be dropped, must not
    // revoke the second's now-cached URL, must not touch play state.
    const outcome1 = await (async () => {
      h.pending[0].resolve("blob:take-1-v1");
      return p1;
    })();
    await flush();
    expect(outcome1).toBe("ignored-stale");
    expect(h.revoked).not.toContain("blob:take-1-v2");
    expect(h.controller.isPlaying("p1", "s1", "a1")).toBe(true);
  });

  it("navigating away (project closed) while the fetch is pending: the response is ignored and its URL is revoked, never cached", async () => {
    const h = makeHarness();
    let open = true;
    const e = events();
    const p = h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: () => open, ...e,
    });
    await flush();
    open = false; // user left the project while the IPC read was in flight
    h.pending[0].resolve("blob:take-1");
    const outcome = await p;
    await flush();
    expect(outcome).toBe("ignored-stale");
    expect(h.audios).toHaveLength(0); // never got far enough to create an Audio
    expect(h.revoked).toContain("blob:take-1");
    expect(h.controller.isPlaying("p1", "s1", "a1")).toBe(false);
  });

  it("navigating away while playback itself is starting: the late play() resolution is paused and dropped, never left audible", async () => {
    const h = makeHarness();
    let open = true;
    const e = events();
    const p = h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: () => open, ...e,
    });
    await flush();
    h.pending[0].resolve("blob:take-1");
    await flush();
    open = false; // left while `audio.play()` itself was still pending
    h.audios[0].resolvePlay();
    const outcome = await p;
    await flush();
    expect(outcome).toBe("ignored-stale");
    expect(h.audios[0].paused).toBe(true); // paused right back
    expect(h.controller.isPlaying("p1", "s1", "a1")).toBe(false);
    expect(e.calls.ended).toBe(0);
  });
});

describe("errors and natural end", () => {
  it("an IPC read failure reports onError and never caches", async () => {
    const h = makeHarness();
    const e = events();
    const p = h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...e,
    });
    await flush();
    h.pending[0].reject(new Error("ipc failed"));
    const outcome = await p;
    expect(outcome).toBe("error");
    expect(e.calls.error).toHaveLength(1);
    expect(h.controller.isPlaying("p1", "s1", "a1")).toBe(false);

    // A later retry for the same key must fetch again -- nothing cached.
    h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...events(),
    });
    await flush();
    expect(h.invokeCalls).toHaveLength(2);
  });

  it("audio.play() rejecting reports onError and clears the current player", async () => {
    const h = makeHarness();
    const e = events();
    const p = h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...e,
    });
    await flush();
    h.pending[0].resolve("blob:take-1");
    await flush();
    h.audios[0].rejectPlay(new Error("decode failed"));
    const outcome = await p;
    expect(outcome).toBe("error");
    expect(e.calls.error).toHaveLength(1);
    expect(h.controller.isPlaying("p1", "s1", "a1")).toBe(false);
  });

  it("the 'error' event firing mid-playback invokes onError without changing the outcome already returned", async () => {
    const h = makeHarness();
    const e = events();
    const p = h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...e,
    });
    await flush();
    h.pending[0].resolve("blob:take-1");
    await flush();
    h.audios[0].resolvePlay();
    await p;
    h.audios[0].emitError();
    expect(e.calls.error).toHaveLength(1);
  });

  it("the take ending naturally invokes onEnded", async () => {
    const h = makeHarness();
    const e = events();
    const p = h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...e,
    });
    await flush();
    h.pending[0].resolve("blob:take-1");
    await flush();
    h.audios[0].resolvePlay();
    await p;
    h.audios[0].end();
    expect(e.calls.ended).toBe(1);
    // Ended is not the same as pausing-to-start-another: isPlaying must
    // reflect the real `paused` state, not a stale "is current" flag.
    expect(h.controller.isPlaying("p1", "s1", "a1")).toBe(false);
  });
});

describe("FR32 P1-1: view-exit stop() invalidates in-flight playback", () => {
  // The Back/view-exit handler calls stop() while the PROJECT stays
  // open (isProjectStillOpen keeps returning true) -- only the
  // generation guard can invalidate a request already in flight when
  // that happens. Before the fix, stop() touched only `current`, never
  // `generation`, so a pending IPC read or a pending audio.play() that
  // started before the exit could still complete, pass isCurrent(),
  // and install/play audio after the view was gone.

  it("stop() during a pending IPC read: the later response is ignored-stale, never creates an Audio, never caches", async () => {
    const h = makeHarness();
    const e = events();
    const p = h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...e,
    });
    await flush();
    expect(h.invokeCalls).toHaveLength(1);

    h.controller.stop(); // simulated view-exit; project stays open

    h.pending[0].resolve("blob:take-1");
    const outcome = await p;
    await flush();
    expect(outcome).toBe("ignored-stale");
    expect(h.audios).toHaveLength(0); // no audio ever becomes current/audible
    expect(h.revoked).toContain("blob:take-1");
    expect(e.calls.play).toBe(0);
    expect(h.controller.isPlaying("p1", "s1", "a1")).toBe(false);
  });

  it("stop() during a pending audio.play(): the later resolution is paused and dropped, never audible", async () => {
    const h = makeHarness();
    const e = events();
    const p = h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...e,
    });
    await flush();
    h.pending[0].resolve("blob:take-1");
    await flush(); // Audio created, audio.play() now pending

    h.controller.stop(); // simulated view-exit; project stays open

    h.audios[0].resolvePlay();
    const outcome = await p;
    await flush();
    expect(outcome).toBe("ignored-stale");
    expect(h.audios[0].paused).toBe(true); // never left audible
    expect(e.calls.play).toBe(0);
    expect(h.controller.isPlaying("p1", "s1", "a1")).toBe(false);
  });
});

describe("FR32 P2: stale media events are gated on live audio identity", () => {
  // play/pause/ended/error listeners must not mutate UI state for an
  // Audio object that is no longer `current` -- a superseded or
  // stopped player can still fire a delayed native event.

  it("a delayed 'play' event from a superseded player must not fire onPlay", async () => {
    const h = makeHarness();
    const eOld = events();
    const pOld = h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...eOld,
    });
    await flush();
    h.pending[0].resolve("blob:take-1");
    await flush();
    h.audios[0].resolvePlay();
    await pOld;

    // Start a different take -- this pauses+drops the old player.
    const pNew = h.controller.playOrPause({
      projectId: "p1", stepId: "s2", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...events(),
    });
    await flush();
    h.pending[1].resolve("blob:take-2");
    await flush();
    h.audios[1].resolvePlay();
    await pNew;

    const oldPlayCountBefore = eOld.calls.play;
    h.audios[0].fire("play"); // old, no-longer-current player fires a delayed native event
    expect(eOld.calls.play).toBe(oldPlayCountBefore); // unchanged
  });

  it("a delayed 'error'/'ended' event after stop() must not fire the stale callbacks", async () => {
    const h = makeHarness();
    const e = events();
    const p = h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...e,
    });
    await flush();
    h.pending[0].resolve("blob:take-1");
    await flush();
    h.audios[0].resolvePlay();
    await p;

    h.controller.stop();
    h.audios[0].fire("error");
    h.audios[0].fire("ended");
    expect(e.calls.error).toHaveLength(0);
    expect(e.calls.ended).toBe(0);
  });

  it("a delayed 'ended' event after a newer request supersedes it must not fire the old onEnded", async () => {
    const h = makeHarness();
    const eOld = events();
    const pOld = h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...eOld,
    });
    await flush();
    h.pending[0].resolve("blob:take-1");
    await flush();
    h.audios[0].resolvePlay();
    await pOld;

    const pNew = h.controller.playOrPause({
      projectId: "p1", stepId: "s2", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...events(),
    });
    await flush();
    h.pending[1].resolve("blob:take-2");
    await flush();
    h.audios[1].resolvePlay();
    await pNew;

    h.audios[0].fire("ended"); // the superseded player's own delayed natural end
    expect(eOld.calls.ended).toBe(0);
  });
});

describe("project-scoped cache keys and reset()/stop()", () => {
  it("the same stepId/attemptId under two different projects never collide", async () => {
    const h = makeHarness();
    const p1 = h.controller.playOrPause({
      projectId: "proj-A", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...events(),
    });
    await flush();
    h.pending[0].resolve("blob:proj-A-take");
    await flush();
    h.audios[0].resolvePlay();
    await p1;

    const p2 = h.controller.playOrPause({
      projectId: "proj-B", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...events(),
    });
    await flush();
    // A fresh fetch happens for proj-B even though stepId/attemptId are
    // identical to proj-A's -- cache keys carry project identity.
    expect(h.invokeCalls).toHaveLength(2);
    h.pending[1].resolve("blob:proj-B-take");
    await flush();
    h.audios[1].resolvePlay();
    await p2;

    // Starting proj-B's take paused proj-A's (only one player at a time)
    // -- but proj-A's own take is still a DISTINCT, still-cached key.
    expect(h.controller.isPlaying("proj-A", "s1", "a1")).toBe(false);
    expect(h.controller.isPlaying("proj-B", "s1", "a1")).toBe(true);
    expect(h.audios[0].paused).toBe(true);
  });

  it("stop() pauses the current player without touching the cache", async () => {
    const h = makeHarness();
    const p = h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...events(),
    });
    await flush();
    h.pending[0].resolve("blob:take-1");
    await flush();
    h.audios[0].resolvePlay();
    await p;

    h.controller.stop();
    expect(h.audios[0].paused).toBe(true);
    expect(h.revoked).toHaveLength(0);

    // The cache is intact: replaying the same key fetches nothing new.
    h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...events(),
    });
    await flush();
    expect(h.invokeCalls).toHaveLength(1);
  });

  it("reset() stops, revokes every cached URL, and invalidates any still-pending request", async () => {
    const h = makeHarness();
    const p1 = h.controller.playOrPause({
      projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...events(),
    });
    await flush();
    h.pending[0].resolve("blob:take-1");
    await flush();
    h.audios[0].resolvePlay();
    await p1;

    // A second, still-pending request for a DIFFERENT key, in flight
    // when reset() happens (e.g. the user closed the project mid-fetch).
    const e2 = events();
    const p2 = h.controller.playOrPause({
      projectId: "p1", stepId: "s2", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...e2,
    });
    await flush();

    h.controller.reset();
    expect(h.audios[0].paused).toBe(true);
    expect(h.revoked).toContain("blob:take-1");

    h.pending[1].resolve("blob:take-2");
    const outcome2 = await p2;
    await flush();
    expect(outcome2).toBe("ignored-stale");
    expect(e2.calls.play).toBe(0);
    expect(h.revoked).toContain("blob:take-2");
  });

  it("cached bytes are never served without going through invoke at least once per key", async () => {
    const h = makeHarness();
    for (let i = 0; i < 3; i++) {
      const p = h.controller.playOrPause({
        projectId: "p1", stepId: "s1", attemptId: "a1", isProjectStillOpen: alwaysOpen, ...events(),
      });
      await flush();
      if (i === 0) h.pending[0].resolve("blob:take-1");
      await flush();
      h.audios[i].resolvePlay();
      await p;
      h.controller.stop();
    }
    expect(h.invokeCalls).toHaveLength(1);
  });
});
