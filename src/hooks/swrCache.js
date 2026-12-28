// Shared stale-while-revalidate cache for client data fetching.
//
// Problem it solves: every panel used `useState(null)` + fetch-on-mount, so switching
// properties/tenants (often with a `key={...}` remount) blanked the screen to
// "Loading…" even for data viewed seconds ago. This module keeps the last good
// payload per key, serves it synchronously on (re)mount, and revalidates in the
// background — the UI never loses old data while refreshing.
//
// The React binding lives in ./useStaleWhileRevalidate.js; the logic here is pure
// module state so it is unit-testable in node without a renderer.

const entries = new Map(); // key -> { data, error, updatedAt }
const inflight = new Map(); // key -> Promise (dedupe concurrent fetches)
const versions = new Map(); // key -> int (drop stale resolutions after invalidate)
const listeners = new Map(); // key -> Set<() => void>

// Disk persistence: the in-memory cache dies with the page, so every full page
// load (bookmark, fresh tab, phone browser discarding the tab) used to flash
// "Loading…" everywhere. Persisted entries hydrate the cache on boot: the UI
// renders the last good data instantly and the hook's normal staleness check
// refreshes it in the background. Data persists, refresh just happens.
const PERSIST_PREFIX = "forge.swr.v1:";
const PERSIST_MAX_AGE_MS = 24 * 60 * 60 * 1000; // disk entries older than this are ignored
const PERSIST_MAX_BYTES = 2_000_000; // per-entry cap; oversized payloads stay memory-only

// Identity isolation: persisted entries are namespaced per signed-in user, so one
// person's cached data can never hydrate another person's session on a shared
// device. The app sets this from the auth state (WorkspaceAccountPanel's
// onAuthStateChange); until it is set, the disk is never touched -- fail closed.
let cacheIdentity = null;

// Bumped on every identity change (and full cache clear). In-flight fetches
// capture the epoch at start; a resolution that arrives after the epoch moved
// is dropped -- otherwise a late response from user A's request could be
// written into user B's cache entry, because the per-key version counters
// restart at 1 after setCacheIdentity() clears the maps.
let identityEpoch = 0;

// Subscribers that care about the identity itself rather than a cache key
// (e.g. identity-bound localStorage planners that must reload/drop the
// previous account's inputs on a switch). Notified on every identity change,
// including clearSWRCache().
const identityListeners = new Set();

function notifyIdentityListeners() {
  for (const fn of [...identityListeners]) {
    try {
      fn();
    } catch {
      // A misbehaving subscriber must not break the cache for everyone else.
    }
  }
}

/** Subscribe to signed-in identity changes. Returns an unsubscribe function.
 *  Pair with getCacheIdentity() as the useSyncExternalStore snapshot. */
export function subscribeCacheIdentity(listener) {
  identityListeners.add(listener);
  return () => {
    identityListeners.delete(listener);
  };
}

/** The signed-in user id persisted entries are namespaced under, or null when unknown/signed out. */
export function getCacheIdentity() {
  return cacheIdentity;
}

/** Monotonic counter bumped by setCacheIdentity()/clearSWRCache(). Lets consumers
 *  detect that the cache was wiped for another identity even when their key is unchanged. */
export function getIdentityEpoch() {
  return identityEpoch;
}

/**
 * Set the identity persisted entries are namespaced under. Call with the
 * signed-in user's id on auth state change; call with null on sign-out or
 * session expiration. When the identity changes, in-memory entries are dropped
 * (they belonged to the previous identity) and subscribers are notified so the
 * UI re-renders into a loading state instead of showing the wrong person's data.
 * Disk entries from the previous identity stay on disk but become unreachable;
 * sign-out wipes them entirely via clearSWRCache().
 */
export function setCacheIdentity(identityId) {
  const next = identityId ?? null;
  if (next === cacheIdentity) return;
  cacheIdentity = next;
  identityEpoch += 1; // orphan every in-flight resolution from the previous identity
  entries.clear();
  inflight.clear();
  versions.clear();
  for (const key of listeners.keys()) notify(key);
  notifyIdentityListeners();
}

function storageAvailable() {
  return typeof window !== "undefined" && typeof window.localStorage !== "undefined";
}

/** Disk namespace for the current identity, or null when there is no identity (fail closed). */
function identityPrefix() {
  return cacheIdentity == null ? null : `${PERSIST_PREFIX}${cacheIdentity}:`;
}

function diskKey(key) {
  const prefix = identityPrefix();
  return prefix == null ? null : prefix + key;
}

function persistEntry(key, entry) {
  if (!storageAvailable() || key == null || entry == null) return;
  const name = diskKey(key);
  if (name == null) return; // no identity: memory-only
  // Never persist error states -- the disk keeps the last good copy, so a cold
  // boot after a failed refresh hydrates good data (then revalidates) instead
  // of a stale error.
  if (entry.error) return;
  try {
    const payload = JSON.stringify({ data: entry.data ?? null, error: "", updatedAt: entry.updatedAt ?? Date.now() });
    if (payload.length > PERSIST_MAX_BYTES) {
      // Oversized payloads stay memory-only AND drop any stale disk copy, so a
      // cold boot doesn't serve outdated data for this key.
      window.localStorage.removeItem(name);
      return;
    }
    window.localStorage.setItem(name, payload);
  } catch {
    // Quota or private-mode failure: the in-memory cache keeps working.
  }
}

function readPersistedEntry(key) {
  if (!storageAvailable() || key == null) return undefined;
  const name = diskKey(key);
  if (name == null) return undefined; // no identity: never hydrate from disk
  try {
    const raw = window.localStorage.getItem(name);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.updatedAt !== "number") return undefined;
    if (Date.now() - parsed.updatedAt > PERSIST_MAX_AGE_MS) {
      window.localStorage.removeItem(name);
      return undefined;
    }
    return { data: parsed.data ?? null, error: parsed.error ?? "", updatedAt: parsed.updatedAt };
  } catch {
    return undefined;
  }
}

function dropPersistedEntry(key) {
  if (!storageAvailable() || key == null) return;
  const name = diskKey(key);
  if (name == null) return;
  try {
    window.localStorage.removeItem(name);
  } catch {
    // ignore
  }
}

/**
 * Remove persisted entries under a data-key prefix -- including entries that
 * live only on disk (never loaded into memory this session), entries namespaced
 * under any identity, and legacy un-namespaced entries (pre-identity format).
 */
function dropPersistedPrefix(prefix) {
  if (!storageAvailable() || prefix == null) return;
  try {
    const doomed = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const name = window.localStorage.key(i);
      if (typeof name !== "string" || !name.startsWith(PERSIST_PREFIX)) continue;
      const rest = name.slice(PERSIST_PREFIX.length);
      const sep = rest.indexOf(":");
      const dataKey = sep === -1 ? rest : rest.slice(sep + 1);
      if (dataKey.startsWith(prefix)) doomed.push(name);
    }
    for (const name of doomed) window.localStorage.removeItem(name);
  } catch {
    // ignore
  }
}

function clearPersistedEntries() {
  if (!storageAvailable()) return;
  try {
    const doomed = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const name = window.localStorage.key(i);
      if (typeof name === "string" && name.startsWith(PERSIST_PREFIX)) doomed.push(name);
    }
    for (const name of doomed) window.localStorage.removeItem(name);
  } catch {
    // ignore
  }
}

function notify(key) {
  const set = listeners.get(key);
  if (!set) return;
  for (const fn of set) {
    try {
      fn();
    } catch {
      // A misbehaving subscriber must not break the cache for everyone else.
    }
  }
}

export function getCacheEntry(key) {
  const live = entries.get(key);
  if (live) return live;
  // Cold boot: hydrate from disk so the first paint already has data.
  const revived = readPersistedEntry(key);
  if (revived) entries.set(key, revived);
  return revived;
}

/**
 * Synchronously seed a cache entry, e.g. from parent-supplied initial data.
 * First writer wins: never clobbers live data. The seeded entry is fresh, so
 * the hook serves it instantly on mount without a refetch, while refresh()
 * keeps working because the key stays live.
 */
export function seedCacheEntry(key, data) {
  if (key == null || entries.has(key)) return;
  entries.set(key, { data: data ?? null, error: "", updatedAt: Date.now() });
}

export function isInflight(key) {
  return inflight.has(key);
}

export function isFresh(key, ttlMs) {
  const entry = entries.get(key);
  if (!entry) return false;
  if (!(ttlMs > 0)) return true;
  return Date.now() - entry.updatedAt < ttlMs;
}

/** Subscribe to cache updates for a key. Returns an unsubscribe function. */
export function subscribe(key, fn) {
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(fn);
  return () => {
    set.delete(fn);
    if (set.size === 0) listeners.delete(key);
  };
}

function setEntry(key, patch) {
  const prev = entries.get(key);
  const next = { data: null, error: "", updatedAt: Date.now(), ...prev, ...patch };
  entries.set(key, next);
  persistEntry(key, next);
  notify(key);
}

/**
 * Fetch for a key, deduping concurrent callers onto one promise. On success the
 * entry is replaced; on failure the previous data is kept and the error is
 * surfaced — callers never lose the last good payload to a failed refresh.
 * A resolution that arrives after invalidate() for the same key is dropped.
 */
export function fetchWithDedupe(key, fetcher) {
  const existing = inflight.get(key);
  if (existing) return existing;
  const version = (versions.get(key) ?? 0) + 1;
  versions.set(key, version);
  const epoch = identityEpoch;
  const promise = Promise.resolve()
    .then(() => fetcher())
    .then(
      (data) => {
        // Identity-aware cleanup: an orphaned request (e.g. one invalidated while
        // a newer request for the same key started) must not delete the newer
        // request's in-flight entry.
        if (inflight.get(key) === promise) inflight.delete(key);
        if (versions.get(key) !== version || epoch !== identityEpoch) return data; // invalidated or identity changed since -- drop
        setEntry(key, { data, error: "", updatedAt: Date.now() });
        return data;
      },
      (error) => {
        if (inflight.get(key) === promise) inflight.delete(key);
        if (versions.get(key) !== version || epoch !== identityEpoch) throw error; // invalidated or identity changed since -- drop
        const prev = entries.get(key);
        setEntry(key, {
          data: prev?.data ?? null,
          error: error?.message || "Unable to load.",
          updatedAt: Date.now(),
        });
        throw error;
      },
    );
  inflight.set(key, promise);
  notify(key); // flip isRefreshing immediately
  return promise;
}

/**
 * Patch a cached entry in place without a network round trip. The updater
 * receives the current data and returns the next data (or undefined to
 * decline the patch — e.g. the row it would touch is not in this cache).
 * Returns false when there is no entry/data to patch, so the caller can
 * fall back to a targeted refetch instead of silently showing stale data.
 * Notifies subscribers and persists like a normal write.
 *
 * Authoritative write barrier (PR #863 fix round 1): a confirmed mutation
 * must win over any read that started before it. A successful patch bumps
 * the key's generation and orphans the in-flight fetch WITHOUT deleting the
 * patched entry, so a late resolution fails the version check in
 * fetchWithDedupe and is dropped instead of overwriting the confirmed
 * state. The identity-checked cleanup there keeps an older promise from
 * untracking a newer request started after this patch.
 */
export function patchCacheEntry(key, updater) {
  const entry = getCacheEntry(key);
  if (!entry || entry.data == null) return false;
  const next = updater(entry.data);
  if (next === undefined) return false;
  versions.set(key, (versions.get(key) ?? 0) + 1);
  inflight.delete(key);
  setEntry(key, { data: next, error: "", updatedAt: Date.now() });
  return true;
}

/** Drop the cached entry so the next read refetches. In-flight work is orphaned. */
export function invalidate(key) {
  versions.set(key, (versions.get(key) ?? 0) + 1);
  inflight.delete(key);
  entries.delete(key);
  dropPersistedEntry(key);
  notify(key);
}

/** Invalidate every key starting with prefix (e.g. "property-expenses:"). */
export function invalidatePrefix(prefix) {
  for (const key of [...entries.keys(), ...inflight.keys(), ...versions.keys()]) {
    if (key.startsWith(prefix)) invalidate(key);
  }
  // Persisted-only keys: entries that live on disk but were never loaded into
  // memory this session would otherwise survive and hydrate stale data.
  dropPersistedPrefix(prefix);
}

/**
 * Warm the cache in the background when the entry is missing or stale
 * (hover prefetch on cards, etc.). Never throws; never notifies on no-op.
 */
export function prefetch(key, fetcher, ttlMs = 0) {
  if (isFresh(key, ttlMs)) return Promise.resolve(getCacheEntry(key)?.data ?? null);
  return fetchWithDedupe(key, fetcher).catch(() => getCacheEntry(key)?.data ?? null);
}

/** Test/utility escape hatch: clear all cached state. */
export function clearSWRCache() {
  entries.clear();
  inflight.clear();
  versions.clear();
  listeners.clear();
  cacheIdentity = null;
  identityEpoch += 1; // orphan every in-flight resolution
  clearPersistedEntries();
  notifyIdentityListeners();
}
