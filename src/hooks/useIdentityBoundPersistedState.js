"use client";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { getCacheIdentity, subscribeCacheIdentity } from "./swrCache.js";
import { loadRetirementState, saveRetirementState } from "@/lib/retirement/retirementStorage.js";

function getServerIdentity() {
  return null;
}

/**
 * Persisted planner state bound to the signed-in identity (#930/#931
 * fix-forward). Replaces the old global-localStorage load/save in the
 * retirement sections:
 *
 * - No pre-auth hydration: until SWRIdentityBridge sets an identity, the
 *   state is the defaults and nothing is read from or written to disk.
 * - Identity switch: when the signed-in user changes, the previous user's
 *   in-memory inputs are dropped and the new user's own stored inputs (or
 *   defaults) load instead -- account B never sees account A's scenario,
 *   even without a sign-out in between.
 * - Writes go only to the current identity's namespaced key, and only for
 *   state that belongs to that identity, so a switch can never persist one
 *   user's inputs under another user's key.
 *
 * `sanitize(parsedOrNull)` maps stored JSON (or null) onto the planner's
 * shape with defaults merged. Pass a module-level function so its identity
 * is stable across renders.
 *
 * Returns [value, update] where update(patch) shallow-merges a patch object.
 */
export function useIdentityBoundPersistedState(baseKey, sanitize) {
  const identity = useSyncExternalStore(subscribeCacheIdentity, getCacheIdentity, getServerIdentity);
  const [state, setState] = useState(() => ({
    identity,
    value: loadRetirementState(baseKey, identity, sanitize),
  }));

  // Identity changed since this state was loaded (sign-in, sign-out, account
  // switch): reload for the new identity instead of carrying the previous
  // user's inputs across. Derived during render so the wrong user's data
  // never paints, not even for one frame.
  const current =
    state.identity === identity
      ? state
      : { identity, value: loadRetirementState(baseKey, identity, sanitize) };

  useEffect(() => {
    // Persist only state that belongs to the current identity. After a
    // switch, `current` is the new identity's loaded value; writing it back
    // is a no-op. Pre-auth (identity null) edits stay in memory only.
    if (current.identity != null && current.identity === identity) {
      saveRetirementState(baseKey, identity, current.value);
    }
  }, [baseKey, identity, current.identity, current.value]);

  const update = useCallback(
    (patch) => {
      setState((previous) => {
        const base =
          previous.identity === identity
            ? previous.value
            : loadRetirementState(baseKey, identity, sanitize);
        return { identity, value: { ...base, ...patch } };
      });
    },
    [baseKey, identity, sanitize],
  );

  return [current.value, update];
}
