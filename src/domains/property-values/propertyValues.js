// FORGE RentCast property values (Jason Jan 1, 2027: "Get it scoped
// and built") -- pure domain, gate OFF by default.
//
// One shared value record per property, read by Rental Manager and
// FORGE Financial. Property values are NOT included in net worth
// yet: that wiring is held until a double-count audit proves no
// duplicate real-estate assets (ChatGPT PR #994 post-merge review).
// Hard rules from the scope
// (forge-rentcast-property-values-scope-jan1.md), as corrected by
// the #994 fix-forward:
//   1. Gate OFF unless FORGE_RENTCAST_PROPERTY_VALUES_ENABLED is
//      exactly "true" AND RENTCAST_API_KEY is set server-side AND
//      the server-trusted persistence path is configured
//      (SUPABASE_SERVICE_ROLE_KEY + NEXT_PUBLIC_SUPABASE_URL).
//      Flag-on/key-absent fails closed before any DB, quota, or
//      network work. Gate off = no UI, no cron, zero RentCast
//      calls. Signup + key entry + gate flip are Jason's separate
//      steps; no key lives in the client bundle, chat, files, repo.
//   2. Quota hard stop at 50 requests/month (RentCast free tier)
//      for the SINGLE server-wide API key -- one authoritative
//      billing-scope counter per month, never per owner. Two
//      owners share the same 50; owner attribution is separate and
//      subordinate. Quota is reserved atomically BEFORE every
//      request (manual and batch), and at cap refresh refuses in
//      plain words. A reserved request that reaches RentCast
//      counts even if it fails (conservative; verify RentCast's
//      counting semantics at signup).
//   3. Cache with provenance: source + retrieved date + range on
//      every estimate; stale values show their date, never "live".
//      Provider provenance is server-trusted only: estimate
//      persistence and quota reservation are service-role RPCs,
//      never client-callable.
//   4. Manual override wins over the cached estimate on every
//      property-value surface; clearing it falls back to the
//      latest cached estimate. (Net-worth inclusion is held, see
//      above -- override does not feed net worth yet either.)
//   5. Migration is file-only until Jason's separate apply word.
//   6. Coverage is roster-based: every surface left-joins values
//      onto the same authoritative owner property roster
//      (distinct rental_units.property_id). Unknown is never $0;
//      a partial total is labeled partial with valued/eligible
//      counts. Value rows for properties no longer on the roster
//      are excluded from totals and disclosed as unknown rows.
//   7. Amounts are strict: null / boolean / blank / currency-only
//      input is rejected with no mutation; an explicit valid zero
//      is a real value and is stored as zero.

export const RENTCAST_GATE_FLAG = "FORGE_RENTCAST_PROPERTY_VALUES_ENABLED";
export const RENTCAST_MONTHLY_QUOTA = 50;
export const RENTCAST_QUOTA_WARN_REMAINING = 5;
export const PROPERTY_VALUE_STALE_DAYS = 35;
// The one billing scope for the single server-wide RENTCAST_API_KEY.
// If FORGE ever holds per-owner keys, each key gets its own scope;
// until then every owner draws from this one counter.
export const RENTCAST_BILLING_SCOPE = "rentcast-api-key";
// Explicit write right for manual values and refreshes. Effective
// owner resolution (read_only staff resolve into the workspace) is
// NOT write authorization; this permission is checked at the route
// and again in the DB RPCs.
export const PROPERTY_VALUE_WRITE_PERMISSION = "properties.manage";

export function isRentCastGateEnabled(env = process.env) {
  return env?.[RENTCAST_GATE_FLAG] === "true";
}

// Full config or null (fail-closed): gate on + server key present.
// The key is returned only to server code; never serialize this.
export function rentCastConfig(env = process.env) {
  if (!isRentCastGateEnabled(env)) return null;
  const apiKey =
    typeof env.RENTCAST_API_KEY === "string" ? env.RENTCAST_API_KEY.trim() : "";
  if (!apiKey) return null;
  return { apiKey };
}

// Two-part (plus trusted-path) fail-closed contract: the feature is
// usable only when the flag is on, the RentCast key exists, and the
// service-role persistence path is configured. Anything missing =
// treat as gate off BEFORE auth/DB/quota/network.
export function isPropertyValuesConfigured(env = process.env) {
  if (!rentCastConfig(env)) return false;
  const serviceKey =
    typeof env.SUPABASE_SERVICE_ROLE_KEY === "string"
      ? env.SUPABASE_SERVICE_ROLE_KEY.trim()
      : "";
  const supabaseUrl =
    typeof env.NEXT_PUBLIC_SUPABASE_URL === "string"
      ? env.NEXT_PUBLIC_SUPABASE_URL.trim()
      : "";
  return Boolean(serviceKey && supabaseUrl);
}

// UTC calendar month key, e.g. "2027-01". In production the SQL
// quota RPC derives the month itself (authoritative); this key is
// for the in-memory repository and display.
export function quotaMonthKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) throw new Error("A valid date is required.");
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export class RentCastQuotaExceededError extends Error {
  constructor(used = RENTCAST_MONTHLY_QUOTA) {
    super(
      `Monthly RentCast limit reached (${used} of ${RENTCAST_MONTHLY_QUOTA} free requests used). ` +
        "No request was sent, so there is no overage charge. Values refresh again next month, " +
        "or set a manual value in the meantime.",
    );
    this.name = "RentCastQuotaExceededError";
    this.code = "rentcast_quota_exceeded";
    this.used = used;
    this.remaining = 0;
  }
}

export class RentCastGateOffError extends Error {
  constructor() {
    super("RentCast property values are turned off.");
    this.name = "RentCastGateOffError";
    this.code = "rentcast_gate_off";
  }
}

export class PropertyValueForbiddenError extends Error {
  constructor() {
    super(
      "Your team role does not allow changing property values. " +
        "Missing permission: Can manage properties and owners.",
    );
    this.name = "PropertyValueForbiddenError";
    this.code = "property_value_forbidden";
  }
}

export class PropertyValueNotFoundError extends Error {
  constructor() {
    super("That property is not on this workspace's property roster.");
    this.name = "PropertyValueNotFoundError";
    this.code = "property_value_property_not_found";
  }
}

// Atomic quota reservation over a synchronous store, keyed by
// month ONLY (the single billing scope). The check and the
// increment happen in one synchronous critical section -- no await
// between them -- so two owners competing at 49/50 cannot both
// pass in this process. Production uses the SQL RPC
// (forge_rentcast_reserve_quota), which enforces the same rule
// with a row lock across processes; the cap is hardcoded in both
// places and never caller-supplied.
export class AtomicQuotaCounter {
  constructor(initial = {}) {
    this.counts = new Map(Object.entries(initial));
  }

  used(monthKey) {
    return this.counts.get(monthKey) ?? 0;
  }

  remaining(monthKey) {
    return Math.max(0, RENTCAST_MONTHLY_QUOTA - this.used(monthKey));
  }

  // Returns { used, remaining } after reserving one request, or
  // throws RentCastQuotaExceededError without incrementing.
  reserve(monthKey) {
    const used = this.used(monthKey);
    if (used >= RENTCAST_MONTHLY_QUOTA) {
      throw new RentCastQuotaExceededError(used);
    }
    const next = used + 1;
    this.counts.set(monthKey, next);
    return { month: monthKey, used: next, remaining: RENTCAST_MONTHLY_QUOTA - next };
  }
}

// Strict money parsing. Accepts a finite nonnegative number, or a
// monetary string: optional leading $, digits with optional
// thousands separators, optional 1-2 decimal places. Rejects
// null, booleans, blank/whitespace, currency-only ("$"), signs,
// exponent/hex forms, and anything else Number() would coerce
// (Number(null) === 0 was the #994 null-as-zero defect). An
// explicit 0 / "0" / "$0.00" is a valid zero and returns 0.
const MONEY_STRING = /^\$?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/;

export function parsePropertyValueDollars(value) {
  let amount;
  if (typeof value === "number") {
    amount = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!MONEY_STRING.test(trimmed)) return null;
    amount = Number(trimmed.replace(/[$,]/g, ""));
  } else {
    return null;
  }
  if (!Number.isFinite(amount) || amount < 0) return null;
  const cents = Math.round(amount * 100);
  return Number.isSafeInteger(cents) ? cents : null;
}

function centsOrNull(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// Resolve the one effective value for a shared record. Manual
// override wins over any estimate, however fresh; clearing the
// override (manualValueCents null) falls back to the estimate.
// Returns null when the record carries no value at all.
export function effectivePropertyValue(record) {
  if (!record || typeof record !== "object") return null;
  const manual = centsOrNull(record.manualValueCents);
  if (manual !== null) {
    return Object.freeze({
      propertyId: record.propertyId,
      valueCents: manual,
      source: "manual",
      retrievedAt: record.manualSetAt ?? null,
      rangeLowCents: null,
      rangeHighCents: null,
      isOverride: true,
    });
  }
  const estimate = centsOrNull(record.estimateValueCents);
  if (estimate !== null) {
    return Object.freeze({
      propertyId: record.propertyId,
      valueCents: estimate,
      source: record.estimateSource || "rentcast",
      retrievedAt: record.estimateRetrievedAt ?? null,
      rangeLowCents: centsOrNull(record.estimateRangeLowCents),
      rangeHighCents: centsOrNull(record.estimateRangeHighCents),
      isOverride: false,
    });
  }
  return null;
}

// Roster-based coverage: left-join value records onto the
// authoritative owner roster. Every roster property appears
// exactly once (value null when unknown -- never $0). Records for
// properties not on the roster (removed/unknown rows) are excluded
// from the total and counted separately so they cannot pollute it.
// totalCents is null when nothing is valued (unknown, not zero);
// an explicit zero value counts as valued and can make a real $0.
export function buildPropertyValueCoverage(roster, records) {
  const recordByProperty = new Map(
    (records ?? []).map((record) => [record.propertyId, record]),
  );
  const rosterIds = new Set();
  const rows = [];
  let totalCents = 0;
  let valuedCount = 0;
  for (const property of roster ?? []) {
    if (!property?.propertyId || rosterIds.has(property.propertyId)) continue;
    rosterIds.add(property.propertyId);
    const record = recordByProperty.get(property.propertyId) ?? null;
    const effective = record ? effectivePropertyValue(record) : null;
    if (effective) {
      totalCents += effective.valueCents;
      valuedCount += 1;
    }
    rows.push(
      Object.freeze({
        propertyId: property.propertyId,
        name: property.name || property.propertyId,
        canonicalAddress: property.canonicalAddress ?? null,
        storedAddress: record?.address ?? null,
        address: property.canonicalAddress ?? record?.address ?? null,
        value: effective
          ? Object.freeze({ ...effective, address: record?.address ?? null })
          : null,
      }),
    );
  }
  const eligibleCount = rows.length;
  const unknownRowCount = (records ?? []).filter(
    (record) => !rosterIds.has(record.propertyId),
  ).length;
  const missingCount = eligibleCount - valuedCount;
  return Object.freeze({
    rows: Object.freeze(rows),
    total: Object.freeze({
      totalCents: valuedCount > 0 ? totalCents : null,
      valuedCount,
      eligibleCount,
      missingCount,
      unknownRowCount,
      complete: eligibleCount > 0 && missingCount === 0,
    }),
  });
}

// Legacy record-only total, kept for callers that already hold a
// roster-filtered record set. New surfaces use
// buildPropertyValueCoverage so missing roster properties count.
export function totalEffectivePropertyValueCents(records) {
  let totalCents = 0;
  let valuedCount = 0;
  let missingCount = 0;
  for (const record of records ?? []) {
    const effective = effectivePropertyValue(record);
    if (effective) {
      totalCents += effective.valueCents;
      valuedCount += 1;
    } else {
      missingCount += 1;
    }
  }
  return Object.freeze({ totalCents, valuedCount, missingCount });
}

// Canonical property address from the structured rental_units
// address columns. All four parts are required; a partial address
// is no canonical address (the validated-correction path applies).
export function composeCanonicalAddress(unit) {
  const street = typeof unit?.addressStreet === "string" ? unit.addressStreet.trim() : "";
  const city = typeof unit?.addressCity === "string" ? unit.addressCity.trim() : "";
  const state = typeof unit?.addressState === "string" ? unit.addressState.trim() : "";
  const zip = typeof unit?.addressZip === "string" ? unit.addressZip.trim() : "";
  if (!street || !city || !/^[A-Za-z]{2}$/.test(state) || !/^\d{5}(?:-\d{4})?$/.test(zip)) {
    return null;
  }
  return `${street}, ${city}, ${state.toUpperCase()} ${zip.slice(0, 5)}`;
}

export function normalizeAddress(value) {
  if (typeof value !== "string") return "";
  return value
    .toLowerCase()
    .replace(/(\d{5})-\d{4}\b/g, "$1")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

// A validated explicit correction: full street address with city,
// state, and ZIP. Only usable when the property has no canonical
// address on file; it is stored on the value record and remains
// subordinate to a canonical address added later.
const CORRECTION_ADDRESS =
  /^\d+\s+[^,]{2,},\s*[^,]{2,},\s*[A-Za-z]{2}\s+\d{5}(?:-\d{4})?$/;

export function isValidatedAddressCorrection(value) {
  return typeof value === "string" && CORRECTION_ADDRESS.test(value.trim());
}

// Bind a caller-supplied address to the canonical property.
// - Canonical on file: supplied must be absent or normalize-equal;
//   anything else is rejected (fix the property record instead).
// - No canonical: supplied must be a validated correction, or fall
//   back to the correction already stored on the value record.
// Returns { address, isCorrection } or throws a plain-words error.
export function resolvePropertyAddress({
  canonicalAddress = null,
  storedAddress = null,
  suppliedAddress = null,
} = {}) {
  const supplied =
    typeof suppliedAddress === "string" && suppliedAddress.trim() !== ""
      ? suppliedAddress.trim()
      : null;
  if (supplied && supplied.length > 300) {
    throw new Error("Property address is too long.");
  }
  if (canonicalAddress) {
    if (supplied && normalizeAddress(supplied) !== normalizeAddress(canonicalAddress)) {
      throw new Error(
        "That address does not match the property's address on file. " +
          "Correct the property record first, then refresh.",
      );
    }
    return Object.freeze({ address: canonicalAddress, isCorrection: false });
  }
  if (supplied) {
    if (!isValidatedAddressCorrection(supplied)) {
      throw new Error(
        "Enter the full property address (street, city, state, and ZIP) " +
          "or add the address to the property record first.",
      );
    }
    return Object.freeze({ address: supplied, isCorrection: true });
  }
  if (storedAddress && isValidatedAddressCorrection(storedAddress)) {
    return Object.freeze({ address: storedAddress, isCorrection: true });
  }
  throw new Error(
    "This property has no address on file yet. Add its address to the " +
      "property record, or enter the full address (street, city, state, and ZIP).",
  );
}

export function isStaleEstimate(retrievedAt, now = new Date()) {
  if (!retrievedAt) return true;
  const then = Date.parse(retrievedAt);
  const at = now instanceof Date ? now.getTime() : Date.parse(now);
  if (Number.isNaN(then) || Number.isNaN(at)) return true;
  return at - then > PROPERTY_VALUE_STALE_DAYS * 24 * 60 * 60 * 1000;
}

// Plain-words provenance label. An estimate is labeled an estimate
// with its date -- not an appraisal, not a Zestimate, never "live".
export function propertyValueLabel(effective, now = new Date()) {
  if (!effective) return "No value recorded yet";
  if (effective.source === "manual") return "Manual value (your override)";
  const date = effective.retrievedAt
    ? new Intl.DateTimeFormat("en-US", {
        year: "numeric",
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      }).format(new Date(effective.retrievedAt))
    : "unknown date";
  const stale = isStaleEstimate(effective.retrievedAt, now) ? " — may be stale" : "";
  return `RentCast estimate from ${date}${stale}`;
}

export function quotaWarning(remaining) {
  if (remaining <= 0) {
    return `No free RentCast requests left this month (${RENTCAST_MONTHLY_QUOTA} of ${RENTCAST_MONTHLY_QUOTA} used).`;
  }
  if (remaining <= RENTCAST_QUOTA_WARN_REMAINING) {
    return `Only ${remaining} of ${RENTCAST_MONTHLY_QUOTA} free RentCast requests left this month.`;
  }
  return null;
}

export function refreshSummary({
  updated,
  skippedManual,
  failed,
  needsAddress = 0,
  remaining,
}) {
  const parts = [
    `Updated ${updated} ${updated === 1 ? "property" : "properties"}`,
  ];
  if (skippedManual > 0) {
    parts.push(
      `skipped ${skippedManual} with a manual value (saves requests)`,
    );
  }
  if (needsAddress > 0) {
    parts.push(
      `${needsAddress} need${needsAddress === 1 ? "s" : ""} an address on file first`,
    );
  }
  if (failed > 0) parts.push(`${failed} could not be updated`);
  parts.push(
    `${remaining} of ${RENTCAST_MONTHLY_QUOTA} free requests left this month`,
  );
  return `${parts.join(", ")}.`;
}
