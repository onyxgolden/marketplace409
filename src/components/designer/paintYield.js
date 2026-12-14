/**
 * Paint-yield helpers — PR #850 fix round 3 (live-check defect, 2026-12-12:
 * switching 2D -> 3D blocked the page 5-8+ seconds with ZERO visible
 * loading feedback, even though the overlay was in the DOM).
 *
 * Why the overlay never painted: a browser rendering update runs
 * ResizeObserver callbacks, then animation-frame callbacks, and only then
 * paints. On a 2D -> 3D switch the viewport's animate loop rendered the
 * full scene (first full-size render: shader compiles, texture/geometry
 * uploads, shadow maps) inside that same frame's animation callback —
 * seconds of synchronous main-thread work BEFORE the paint step — and the
 * first-frame signal then removed the overlay. The overlay existed in the
 * DOM the whole time; no paint ever showed it. The debounced scene rebuild
 * had the same shape: one synchronous multi-second pass with no yield, so
 * even a painted overlay's elapsed-seconds timer could not tick.
 *
 * The fix has two halves, both built on these helpers:
 *
 * - the animate loop skips its first render after a show (the paint gate
 *   in firstFrameSignal.js), so the frame that un-hides the pane reaches
 *   its paint step with the overlay visible;
 * - the rebuild awaits waitForNextPaint() before buildThreeScene and
 *   yields between construction categories, so feedback paints first and
 *   stays alive (spinner + elapsed timer) while the build runs.
 *
 * waitForNextPaint resolves after TWO animation frames: a callback queued
 * with requestAnimationFrame runs before the paint of its frame, so the
 * second callback is proof that at least one paint (the first frame's)
 * has happened. A timeout fallback covers a backgrounded tab, where rAF
 * is paused — the build must not stall forever waiting for a frame that
 * only arrives when the tab is shown again.
 */

const PAINT_FALLBACK_MS = 100;

/**
 * Resolves once the browser has had a paint opportunity — after the
 * second animation frame from now, or after PAINT_FALLBACK_MS if frames
 * are not firing (backgrounded tab). Injectable scheduler/timeout for
 * tests; defaults to the platform rAF/setTimeout.
 */
export function waitForNextPaint({ scheduleFrame, setTimeoutFn } = {}) {
  const raf =
    scheduleFrame === undefined
      ? typeof requestAnimationFrame === "function"
        ? requestAnimationFrame
        : null
      : scheduleFrame;
  if (!raf) return Promise.resolve();
  const timeout = setTimeoutFn ?? ((cb, ms) => setTimeout(cb, ms));
  return new Promise((resolve) => {
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    raf(() => raf(settle));
    timeout(settle, PAINT_FALLBACK_MS);
  });
}

/**
 * Yields the main thread between chunks of synchronous work so timers,
 * input, and paint can run. Prefers scheduler.yield() (keeps the task's
 * priority) where available; falls back to a macrotask.
 */
export function yieldToMainThread() {
  const scheduler = globalThis.scheduler;
  if (scheduler && typeof scheduler.yield === "function") return scheduler.yield();
  return new Promise((resolve) => setTimeout(resolve, 0));
}
