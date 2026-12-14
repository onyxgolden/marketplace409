/**
 * Hidden-pane rebuild deferral — the phone scroll-freeze fix (FCCU
 * Designer, Jason's live report 2026-11-21: scrolling to the 3D picker
 * froze four times, 10-15s each).
 *
 * The 3D viewport is always mounted, so while the user works in 2D the
 * 3D pane is hidden. Two pieces of main-thread work used to run against
 * it with no visibility guard: the render loop (since subsumed by the
 * D2 hidden-pane render skip and PR #850's paint gate, which keep their
 * proven ordering) and scene rebuilds. A rebuild is the remaining hog:
 * every design change ran buildThreeScene (120ms debounce) on the main
 * thread even while hidden — a multi-second block per rebuild on a big
 * FCCU design, paid during the 2D scroll.
 *
 * createDeferredRebuild is that decision in testable form: a rebuild
 * requested while the pane is hidden defers; becoming visible makes
 * exactly one rebuild due, however many requests piled up; a visible
 * request clears any stale deferred flag. The component wires it into
 * the rebuild effect (visibility judged at build-fire time) and the
 * ResizeObserver's hidden->visible transition (which owns the
 * visibility truth: a hidden pane reports 0x0).
 *
 * Composition with PR #850: the first-frame signal still gets
 * noteBuildRequested() on every rebuild-effect run — deferred or not —
 * so the loading overlay can never clear on the stale scene while a
 * deferred build is owed; the deferred build commits after the show
 * and only then does a render signal. The pending-build marker also
 * stays unresolved while deferred, so the FR12/FR13 entry-framing
 * obligation carries to the deferred commit unchanged.
 */

/**
 * Deferred rebuilds: a rebuild requested while the pane is hidden must
 * not run — it would block scrolling for seconds. It waits, and
 * becoming visible makes exactly one rebuild due, however many
 * requests piled up while hidden.
 */
export function createDeferredRebuild() {
  let deferred = false;

  return {
    /**
     * A rebuild is due. Returns "run" when it may run now, "defer"
     * when the pane is hidden and the build must wait for visibility.
     */
    requestRebuild(isVisible) {
      if (isVisible) {
        deferred = false;
        return "run";
      }
      deferred = true;
      return "defer";
    },

    /**
     * The pane became visible. Returns true when a deferred rebuild
     * is now due (consumed — a second call without a new request is
     * false).
     */
    noteBecameVisible() {
      if (!deferred) return false;
      deferred = false;
      return true;
    },

    /** Whether a rebuild is currently waiting for visibility. */
    isDeferred() {
      return deferred;
    },
  };
}
