/**
 * Build ownership — PR #850 fix round 4 (ChatGPT FR3 verdict P2).
 *
 * The async scene rebuild constructs a content group off-scene and swaps
 * it in only at the end. Before this round, disposal was wired to the
 * staleness exits only (stale yield, final stale guard): a construction
 * throw after partial allocation propagated to the outer rejection
 * handler, which reported the error but never disposed the partial
 * group — and a superseded build's rejection returned early there too,
 * leaking the same way. Subgroups built locally (a furniture group, a
 * stair group) were populated before being attached to the root, so a
 * throw mid-population leaked their allocations even where the root
 * itself was disposed.
 *
 * The discipline here is explicit ownership with a finally:
 *
 * - one ownership record per build, created with the root group;
 * - subgroups attach to the root BEFORE they are populated (or are
 *   tracked as loose allocations until attached), so no allocation
 *   escapes the record;
 * - ownership transfers to the scene at the successful swap — from
 *   that moment the finally must not dispose;
 * - every other exit (construction throw, stale abort, superseded
 *   rejection, early return) disposes the root and any loose
 *   allocations exactly once;
 * - disposal goes through the caller's disposeGroup (the viewport's
 *   disposeContentGroup), which preserves shared caches — cache-owned
 *   materials, shared-asset geometry, and reference-counted tag
 *   sprites are never freed per-build.
 *
 * runOwnedBuild owns the run contract around that record: it runs the
 * build, reports a failure through onError unless the build was
 * superseded (a stale rejection stays silent — the newer build owns
 * the error surface), and disposes in a finally unless ownership
 * transferred. It resolves "committed" | "aborted" | "failed" and
 * never rejects, so the caller's in-flight flag clears in its own
 * finally exactly as before.
 */

export function createBuildOwnership({ root, disposeGroup }) {
  let state = "owned"; // "owned" -> "transferred" | "disposed"
  const loose = new Set();

  return {
    root,

    /**
     * Record an allocation that exists before it can be attached under
     * the root. Tracked allocations are disposed with the root unless
     * attach() moves them under it first. Returns the allocation.
     */
    track(disposable) {
      if (state === "owned") loose.add(disposable);
      return disposable;
    },

    /**
     * Attach a child under its parent now — before populating it — so
     * root disposal covers everything added to it later. Untracks the
     * child if it was tracked loose (it is disposed via the root, once).
     */
    attach(parent, child) {
      parent.add(child);
      loose.delete(child);
      return child;
    },

    /**
     * Hand ownership to the scene at the successful swap. After this,
     * dispose() is a no-op: the group is live and its resources must
     * survive.
     */
    transfer() {
      if (state !== "owned") return;
      state = "transferred";
      loose.clear();
    },

    /**
     * Dispose loose allocations and the root, exactly once. A no-op
     * after transfer (the scene owns the group) and after a previous
     * dispose (no double disposal).
     */
    dispose() {
      if (state !== "owned") return;
      state = "disposed";
      for (const disposable of loose) disposeGroup(disposable);
      loose.clear();
      disposeGroup(root);
    },

    get transferred() {
      return state === "transferred";
    },

    get disposed() {
      return state === "disposed";
    },
  };
}

/**
 * Run one owned build. `build(ownership)` constructs into
 * ownership.root and calls ownership.transfer() at the successful
 * swap; returning without transferring is an abort (stale, deferred,
 * early return). A throw or rejection is a failure: onError(err) runs
 * unless isStale() says a newer build superseded this one. The
 * finally disposes unless ownership transferred, so every
 * unsuccessful exit — including a superseded rejection — frees the
 * partial allocations.
 */
export async function runOwnedBuild({ createRoot, disposeGroup, isStale, onError, build }) {
  const ownership = createBuildOwnership({ root: createRoot(), disposeGroup });
  try {
    await build(ownership);
    return ownership.transferred ? "committed" : "aborted";
  } catch (err) {
    if (!isStale()) onError?.(err);
    return "failed";
  } finally {
    ownership.dispose();
  }
}
