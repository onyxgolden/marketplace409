// Identity-bound browser persistence for the retirement planners (fix-forward
// for the #930/#931 post-merge re-review, audited across every retirement
// storage key including Slice F #932's expense audit).
//
// The retirement sections persist genuinely personal financial inputs -- birth
// years, MAGI, planned sale/conversion amounts, pre-tax balances, named
// charges/policies -- in localStorage. The original keys were global
// (forge:retirement-*:v1) with no actor identity, so on a shared browser
// account B signed in after account A signed out and saw A's inputs.
//
// Rules enforced here, fail closed:
// - Data is stored only under a key namespaced by the signed-in user's id
//   (`<base>:user:<id>`). No identity -> nothing is loaded and nothing is
//   written; the planners still work in memory for the session.
// - The legacy global keys are unattributable (they carry no identity), so
//   they are deleted on sight and never adopted into any account -- adopting
//   them would hand one person's inputs to whoever signs in first.
// - clearRetirementStorage() wipes every identity's retirement entries plus
//   the legacy keys; sign-out and identity switches call it so a shared
//   device keeps no one's retirement inputs.

export const RETIREMENT_CARD_KEY = "forge:retirement-card:v1";
export const RETIREMENT_IRMAA_KEY = "forge:retirement-irmaa:v1";
export const RETIREMENT_ROTH_KEY = "forge:retirement-roth:v1";
export const RETIREMENT_EXPENSE_AUDIT_KEY = "forge:retirement-expense-audit:v1";

// Every retirement localStorage base key that exists or ever existed. The
// audit that produced this list: grep for localStorage across
// src/components/forge/budget + src/domains/retirement -- these four are the
// only retirement keys (BudgetPanel's bootstrap-dismissal flag is a UI
// preference with no financial data and stays device-level).
export const RETIREMENT_STORAGE_BASE_KEYS = [
  RETIREMENT_CARD_KEY,
  RETIREMENT_IRMAA_KEY,
  RETIREMENT_ROTH_KEY,
  RETIREMENT_EXPENSE_AUDIT_KEY,
];

const IDENTITY_SEPARATOR = ":user:";

function storage() {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** The localStorage key for one planner under one identity, or null when
 *  there is no identity (fail closed: no key, no persistence). */
export function retirementStorageKey(baseKey, identityId) {
  if (!baseKey || identityId == null || identityId === "") return null;
  return `${baseKey}${IDENTITY_SEPARATOR}${encodeURIComponent(String(identityId))}`;
}

/** Delete the legacy global (identity-less) retirement keys. They cannot be
 *  attributed to any account, so they are removed rather than migrated. */
export function purgeLegacyRetirementStorage() {
  const store = storage();
  if (!store) return;
  try {
    for (const baseKey of RETIREMENT_STORAGE_BASE_KEYS) store.removeItem(baseKey);
  } catch {
    // localStorage unavailable -- nothing to purge.
  }
}

/**
 * Load one planner's persisted inputs for the given identity.
 * `sanitize(parsed)` maps the stored JSON onto the planner's shape (defaults
 * merged, arrays validated); it is only called with parsed JSON for THIS
 * identity's key. No identity, no entry, or corrupt JSON -> sanitize(null)
 * (the planner's defaults). Legacy global keys are purged, never read.
 */
export function loadRetirementState(baseKey, identityId, sanitize) {
  purgeLegacyRetirementStorage();
  const key = retirementStorageKey(baseKey, identityId);
  const store = storage();
  if (!key || !store) return sanitize(null);
  try {
    const raw = store.getItem(key);
    if (!raw) return sanitize(null);
    return sanitize(JSON.parse(raw));
  } catch {
    return sanitize(null);
  }
}

/** Persist one planner's inputs under the given identity. No identity ->
 *  no write (in-memory only), so pre-auth edits can never be attributed to
 *  whoever signs in next.
 *
 *  Returns the actual write result (#943 fix-forward): true only when the
 *  value was written to storage. Callers must not announce "Saved" on a
 *  false result -- a skipped (pre-auth) or denied (private mode / quota)
 *  write leaves the edit in memory only. */
export function saveRetirementState(baseKey, identityId, value) {
  purgeLegacyRetirementStorage();
  const key = retirementStorageKey(baseKey, identityId);
  const store = storage();
  if (!key || !store) return false;
  try {
    store.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    // localStorage unavailable -- the planner still works, it just won't remember.
    return false;
  }
}

/** Wipe every retirement entry for every identity, plus the legacy global
 *  keys. Called on sign-out and on identity switch; unrelated keys
 *  (theme, UI preferences) are left alone. */
export function clearRetirementStorage() {
  const store = storage();
  if (!store) return;
  try {
    const doomed = [];
    for (let i = 0; i < store.length; i += 1) {
      const name = store.key(i);
      if (typeof name !== "string") continue;
      const isRetirement = RETIREMENT_STORAGE_BASE_KEYS.some(
        (baseKey) => name === baseKey || name.startsWith(`${baseKey}${IDENTITY_SEPARATOR}`),
      );
      if (isRetirement) doomed.push(name);
    }
    for (const name of doomed) store.removeItem(name);
  } catch {
    // localStorage unavailable -- nothing persisted to clear.
  }
}
