"use client";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { getCacheIdentity, getIdentityEpoch, subscribeCacheIdentity } from "./swrCache.js";
import {
  loadRetirementState,
  retirementStorageKey,
  saveRetirementState,
} from "@/lib/retirement/retirementStorage.js";

function getServerIdentity() {
  return null;
}

function getServerEpoch() {
  return 0;
}

/**
 * Persisted planner state bound to the signed-in identity (#930/#931
 * fix-forward, identity lifecycle hardened in the #943 fix-forward).
 * Replaces the old global-localStorage load/save in the retirement sections:
 *
 * - No pre-auth hydration: until SWRIdentityBridge sets an identity, the
 *   state is the defaults and nothing is read from or written to disk.
 * - Identity switch: state is keyed by identity AND session epoch (the
 *   epoch bumps on every identity change, including A -> null -> A and
 *   A -> B -> A). When either moves, the previous state is dropped and
 *   committed as replaced during render -- not merely derived for display
 *   while the old value stays in state. The old derivation-only approach
 *   resurrected purged inputs when the same account returned with no
 *   intervening edit, and its persist effect wrote them back to disk.
 * - Writes happen only on edit, synchronously, only to the current
 *   identity's namespaced key. Mounting or switching never writes, so a
 *   purge can never be undone by a write-back of loaded state. `update`
 *   returns the actual write result: true only when storage accepted the
 *   value, false when pre-auth or storage-denied (in-memory only), so
 *   callers announce "Saved" only after a real save.
 * - Cross-tab purge: a storage event removing this identity's key (or a
 *   whole-storage clear) in another tab -- e.g. sign-out there -- drops
 *   the mounted state here too, so a stale tab cannot resurrect it with
 *   its next edit. Another tab's ordinary edit (new value present) is
 *   ignored so it cannot clobber typing in this tab.
 *
 * `sanitize(parsedOrNull)` maps stored JSON (or null) onto the planner's
 * shape with defaults merged. Pass a module-level function so its identity
 * is stable across renders.
 *
 * Returns [value, update, boundary] where update(patch) shallow-merges a
 * patch object and returns whether it was actually persisted, and
 * boundary = { identity, epoch, token } identifies the current
 * identity/session generation. Consumers holding other per-identity
 * mounted state (fetched ledger rows, save announcements) must key that
 * state to boundary.token and drop it when the token changes.
 */
export function useIdentityBoundPersistedState(baseKey, sanitize) {
  const identity = useSyncExternalStore(subscribeCacheIdentity, getCacheIdentity, getServerIdentity);
  const epoch = useSyncExternalStore(subscribeCacheIdentity, getIdentityEpoch, getServerEpoch);
  const [state, setState] = useState(() => ({
    identity,
    epoch,
    generation: 0,
    value: loadRetirementState(baseKey, identity, sanitize),
  }));

  // Identity or session epoch changed since this state was loaded
  // (sign-in, sign-out, account switch, session expiry, same account
  // returning): replace the state itself during render (React's
  // adjust-state-during-render pattern) so the old value is gone from
  // state, not just hidden for one render. Epoch keying is what makes
  // A -> null -> A safe: identity matches again, epoch does not.
  let current = state;
  if (state.identity !== identity || state.epoch !== epoch) {
    current = {
      identity,
      epoch,
      generation: state.generation + 1,
      value: loadRetirementState(baseKey, identity, sanitize),
    };
    setState(current);
  }

  // Latest committed state for update(), so back-to-back edits before a
  // re-render merge onto each other instead of the render-time value.
  const currentRef = useRef(current);
  useEffect(() => {
    currentRef.current = current;
  }, [current]);

  // Cross-tab purge fence (see header). Keyed to the identity/epoch this
  // listener was installed for; a stale listener can never reset a newer
  // session's state.
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const key = retirementStorageKey(baseKey, identity);
    const onStorage = (event) => {
      const isClear = event.key == null;
      const isOurKeyRemoved = key != null && event.key === key && event.newValue == null;
      if (!isClear && !isOurKeyRemoved) return;
      setState((previous) => {
        if (previous.identity !== identity || previous.epoch !== epoch) return previous;
        return {
          identity,
          epoch,
          generation: previous.generation + 1,
          value: sanitize(null),
        };
      });
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [baseKey, identity, epoch, sanitize]);

  const update = useCallback(
    (patch) => {
      const latest = currentRef.current;
      const base =
        latest.identity === identity &&
        latest.epoch === epoch &&
        latest.generation === current.generation
          ? latest
          : current;
      const next = {
        identity,
        epoch,
        generation: base.generation,
        value: { ...base.value, ...patch },
      };
      // Synchronous write, result returned to the caller. No identity or
      // denied storage -> false, edit stays in memory only.
      const saved = saveRetirementState(baseKey, identity, next.value);
      currentRef.current = next;
      setState(next);
      return saved;
    },
    [baseKey, identity, epoch, current],
  );

  return [
    current.value,
    update,
    { identity, epoch, token: `${epoch}:${current.generation}` },
  ];
}
