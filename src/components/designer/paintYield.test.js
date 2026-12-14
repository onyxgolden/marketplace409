// paintYield — PR #850 fix round 3 (live-check defect, 2026-12-12).
//
// The ordering contract these tests pin: heavy synchronous work scheduled
// through waitForNextPaint runs only AFTER a paint opportunity — never in
// the same frame that committed the loading overlay. A requestAnimationFrame
// callback runs BEFORE its frame's paint, so resolving after two frames is
// what guarantees the first frame actually painted. The fake frame queue
// below models exactly that: runFrame() runs the callbacks queued for one
// frame, and the paint is what happens between runFrame() calls.

import { describe, expect, it, vi } from "vitest";
import { waitForNextPaint, yieldToMainThread } from "./paintYield";

function fakeFrameScheduler() {
  const queue = [];
  const scheduleFrame = (cb) => {
    queue.push(cb);
    return queue.length;
  };
  const runFrame = () => {
    const callbacks = queue.splice(0, queue.length);
    for (const cb of callbacks) cb();
  };
  return { scheduleFrame, runFrame, pending: () => queue.length };
}

describe("waitForNextPaint", () => {
  it("does not resolve in the first frame — that frame has not painted yet", async () => {
    const frames = fakeFrameScheduler();
    const onPainted = vi.fn();
    const painted = waitForNextPaint({ scheduleFrame: frames.scheduleFrame }).then(onPainted);

    frames.runFrame(); // frame 1 callbacks run; its paint has NOT happened yet
    await Promise.resolve();
    expect(onPainted).not.toHaveBeenCalled();

    frames.runFrame(); // frame 2 callbacks run => frame 1's paint happened
    await painted;
    expect(onPainted).toHaveBeenCalledTimes(1);
  });

  it("orders heavy work after the paint: work queued behind it runs only from the second frame on", async () => {
    const frames = fakeFrameScheduler();
    const events = [];
    // Model the switch: the overlay commits, then heavy work is scheduled
    // behind the paint yield. "paint" is recorded between frames.
    const heavyWork = waitForNextPaint({ scheduleFrame: frames.scheduleFrame }).then(() => {
      events.push("heavy-work");
    });
    events.push("overlay-committed");

    frames.runFrame();
    events.push("paint"); // the browser paints frame 1 here
    await Promise.resolve();
    expect(events).toEqual(["overlay-committed", "paint"]);

    frames.runFrame();
    await heavyWork;
    expect(events).toEqual(["overlay-committed", "paint", "heavy-work"]);
  });

  it("falls back to a timeout when frames never fire (backgrounded tab), so a build cannot stall forever", async () => {
    const frames = fakeFrameScheduler();
    let timeoutCallback = null;
    const setTimeoutFn = (cb) => {
      timeoutCallback = cb;
      return 1;
    };
    const onPainted = vi.fn();
    const painted = waitForNextPaint({
      scheduleFrame: frames.scheduleFrame,
      setTimeoutFn,
    }).then(onPainted);

    // No frames run (rAF paused); the fallback timer is the only way out.
    await Promise.resolve();
    expect(onPainted).not.toHaveBeenCalled();
    timeoutCallback();
    await painted;
    expect(onPainted).toHaveBeenCalledTimes(1);

    // Frames arriving after the fallback must not resolve twice.
    frames.runFrame();
    frames.runFrame();
    await Promise.resolve();
    expect(onPainted).toHaveBeenCalledTimes(1);
  });

  it("resolves immediately when no frame scheduler exists (non-browser environment)", async () => {
    await expect(waitForNextPaint({ scheduleFrame: null })).resolves.toBeUndefined();
  });
});

describe("yieldToMainThread", () => {
  it("resolves asynchronously, letting already-queued work run first", async () => {
    const events = [];
    const yielded = yieldToMainThread().then(() => events.push("resumed"));
    events.push("queued-before-yield");
    await yielded;
    expect(events).toEqual(["queued-before-yield", "resumed"]);
  });

  it("lets timers fire between chunks (the overlay's elapsed-seconds ticker keeps ticking)", async () => {
    vi.useFakeTimers();
    try {
      const ticks = [];
      const interval = setInterval(() => ticks.push("tick"), 1000);
      const chunkedWork = (async () => {
        for (let chunk = 0; chunk < 3; chunk += 1) {
          await yieldToMainThread();
        }
      })();
      await vi.advanceTimersByTimeAsync(3000);
      await chunkedWork;
      clearInterval(interval);
      expect(ticks.length).toBeGreaterThanOrEqual(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
