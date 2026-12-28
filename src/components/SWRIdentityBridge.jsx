"use client";

import { useEffect, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { setCacheIdentity } from "@/hooks/swrCache.js";
import { markSWRHydrated } from "@/hooks/swrHydration.js";
import { clearRetirementStorage } from "@/lib/retirement/retirementStorage.js";

/**
 * Application-wide SWR cache identity boundary. Mounted once in the root layout,
 * above every page, so every authenticated SWR consumer gets disk persistence --
 * not just pages that happen to mount an account panel.
 *
 * The server layout resolves the signed-in user from cookies and passes
 * `initialUserId`; it is applied synchronously during the first render (ref-guarded,
 * so it runs before any child's disk hydration), then the auth subscription keeps
 * it current across sign-in/out, session expiration, and account switches.
 * setCacheIdentity() propagates identity changes to existing consumers through
 * subscriber notification; until an identity is set, the disk stays fail-closed
 * and the cache works memory-only.
 */
export default function SWRIdentityBridge({ initialUserId = null }) {
  const [supabase] = useState(() => createClient());
  // Runs before children mount/hydrate: the first paint can already read disk.
  // No subscribers exist yet on first mount, so the notify inside is a no-op.
  const appliedInitialIdentity = useRef(null);
  if (appliedInitialIdentity.current == null) {
    appliedInitialIdentity.current = initialUserId ?? null;
    setCacheIdentity(initialUserId ?? null);
  }

  useEffect(() => {
    setCacheIdentity(initialUserId ?? null);
  }, [initialUserId]);

  // Hydration boundary (React #418): mark the shared SWR cache readable only
  // after the root has committed. The first client render must match the
  // server's loading state, so no persisted entry becomes visible during
  // hydration. Idempotent, so Strict Mode's double-effect invocation is
  // harmless; once marked, client-side navigation keeps serving warm cache
  // synchronously.
  useEffect(() => {
    markSWRHydrated();
  }, []);

  // Last identity the auth subscription reported, seeded with the server's.
  // Used to tell a genuine switch/sign-out (previous identity existed and is
  // now gone or different) from a first sign-in (null -> user), which must
  // not wipe that user's own stored retirement inputs.
  const lastAuthIdentity = useRef(initialUserId ?? null);

  useEffect(() => {
    // INITIAL_SESSION fires immediately on subscribe, covering sessions the
    // server didn't see; later events cover sign-in/out, expiry, and switches.
    const { data: subscription } = supabase.auth.onAuthStateChange((_event, session) => {
      const nextIdentity = session?.user?.id ?? null;
      if (lastAuthIdentity.current != null && nextIdentity !== lastAuthIdentity.current) {
        // Identity switch or session end without signOutSafely (expiry,
        // replaced session): wipe the retirement planners' identity-bound
        // localStorage inputs before the new identity can render, so a
        // shared browser never carries one account's financial inputs into
        // another's session. signOutSafely clears them too; this covers the
        // paths that never go through it.
        clearRetirementStorage();
      }
      lastAuthIdentity.current = nextIdentity;
      setCacheIdentity(nextIdentity);
    });
    return () => subscription.subscription.unsubscribe();
  }, [supabase]);

  return null;
}
