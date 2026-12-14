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
 *   yields between construction categories, so feedback gets a paint
 *   opportunity first and further chances to update (spinner + elapsed
 *   timer) while the build runs.
 *
 * waitForNextPaint resolves after TWO animation frames: a callback
 * queued with requestAnimationFrame runs before its frame's paint
 * step, so by the second callback the first frame has had its paint
 * OPPORTUNITY. That is not proof a paint reached the screen — whether
 * pixels were composited and displayed is not observable from JS, and
 * the timeout fallback (a backgrounded tab, where rAF is paused) can
 * resolve with no paint at all; the build must not stall forever
 * waiting for a frame that only arrives when the tab is shown again.
 * Whether the overlay is actually seen, and how responsive the switch
 * feels, is live timing evidence (Finding B), never something these
 * yields prove. The same bound applies inside the build:
 * buildThreeScene and each construction-category loop are synchronous
 * and unbounded, so the yields bound only the gaps between chunks.
 */

const PAINT_FALLBACK_MS = 100;

/**
 * Resolves after a paint opportunity — once the second animation
 * frame from now has been reached (the first frame's paint step has
 * had its chance), or after PAINT_FALLBACK_MS if frames are not
 * firing (backgrounded tab), in which case no paint may have happened
 * at all. Injectable scheduler/timeout for tests; defaults to the
 * platform rAF/setTimeout.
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
