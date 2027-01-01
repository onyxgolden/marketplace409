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
//      latest cached estimate ONLY when that estimate was made
//      for the property's current address. (Net-worth inclusion
//      is held, see above -- override does not feed net worth
//      yet either.)
//   8. Address provenance is immutable per value: the provider
//      estimate keeps the exact address it was queried for
//      (estimateAddress) and a manual value keeps the address it
//      was set for (manualAddress), separate from the current /
//      correction address. A material address change excludes
//      the old estimate from the effective value and total until
//      a new estimate (or an applicable manual value) exists --
//      an explicit needs-refresh state, never a price silently
//      re-attached to a different address. Old records whose
//      estimate provenance cannot be verified are excluded the
//      same way (conservative).
//   9. Property identity is canonical: raw roster IDs resolve
//      through src/domains/property/propertyAliases.js (explicit
//      alias map, no fuzzy matching, owner-scoped) at read,
//      reserve, manual, provider, and storage boundaries, so a
//      physical property under two known aliases is one
//      property, one count, one override/refresh path. Existing
//      alias collisions with incompatible values are excluded
//      and flagged, never silently summed or selected. Units
//      disagreeing on the complete address are ambiguous: no
//      quota is spent until the property address is confirmed.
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

import {
  canonicalPropertySlug,
  propertySlugsResolvingTo,
} from "../property/propertyAliases";

export { propertySlugsResolvingTo };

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

// Canonical property identity for value records. Returns null
// for missing/blank/'unassigned' IDs (never a real property);
// otherwise the explicit alias map's canonical slug. Owner
// scoping is the caller's job: canonicalization never crosses
// owners and never fuzzy-matches.
export function canonicalPropertyValueId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "unassigned") return null;
  return canonicalPropertySlug(trimmed);
}

export function addressesMatch(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = normalizeAddress(a);
  return left !== "" && left === normalizeAddress(b);
}

function recordSignature(record) {
  return JSON.stringify([
    centsOrNull(record.manualValueCents),
    record.manualAddress ? normalizeAddress(record.manualAddress) : null,
    centsOrNull(record.estimateValueCents),
    record.estimateAddress ? normalizeAddress(record.estimateAddress) : null,
    record.estimateSource ?? null,
    record.estimateRetrievedAt ?? null,
  ]);
}

function recordHasValue(record) {
  return (
    centsOrNull(record?.manualValueCents) !== null ||
    centsOrNull(record?.estimateValueCents) !== null
  );
}

// Reconcile every stored record resolving to one canonical
// property. Empty rows never compete with a valued row; identical
// valued duplicates collapse to one; incompatible valued rows
// (different manual/estimate value or bound address) are a
// conflict -- flagged and excluded by callers, never summed and
// never silently selected. Deterministic representative:
// canonical-ID row first, then raw ID order.
export function reconcilePropertyValueRecords(records, canonicalId) {
  const group = (records ?? [])
    .filter(
      (record) =>
        record && canonicalPropertyValueId(record.propertyId) === canonicalId,
    )
    .sort((a, b) => {
      const aCanon = a.propertyId === canonicalId ? 0 : 1;
      const bCanon = b.propertyId === canonicalId ? 0 : 1;
      return aCanon - bCanon || String(a.propertyId).localeCompare(String(b.propertyId));
    });
  if (group.length === 0) {
    return Object.freeze({
      record: null,
      valueConflict: false,
      sourcePropertyIds: Object.freeze([]),
    });
  }
  const valued = group.filter(recordHasValue);
  const signatures = new Set(valued.map(recordSignature));
  const valueConflict = valued.length > 1 && signatures.size > 1;
  const base = valued[0] ?? group[0];
  const addressFallback =
    group.find((record) => record.address)?.address ?? null;
  const record = Object.freeze({
    ...base,
    propertyId: canonicalId,
    canonicalPropertyId: canonicalId,
    // Fence witness for an in-flight refresh: the newest
    // confirmed-state revision anywhere in the canonical group.
    // A manual set/clear or a completed estimate save bumps it,
    // so a provider response dispatched before that edit can be
    // recognised as superseded at persistence.
    addressRevision: Math.max(
      0,
      ...group.map((entry) =>
        Number.isSafeInteger(entry.addressRevision)
          ? entry.addressRevision
          : 0,
      ),
    ),
    address: base.address ?? addressFallback,
    estimateAddress: base.estimateAddress ?? null,
    manualAddress: base.manualAddress ?? null,
    valueConflict,
    sourcePropertyIds: Object.freeze(
      [...new Set(group.map((entry) => entry.propertyId))].sort(),
    ),
  });
  return Object.freeze({
    record,
    valueConflict,
    sourcePropertyIds: record.sourcePropertyIds,
  });
}

// Assess one (reconciled) record against the property's current
// address state. The estimate is effective only when its
// immutable provenance address matches the current address; a
// manual value only when its bound address (if any) matches --
// or, under unit-address ambiguity, when the manual value was
// explicitly confirmed for one of the conflicting addresses.
// Legacy estimates with no provenance address are unverified and
// excluded (needs-refresh), however plausible the stored
// address looks: the shared legacy column may have been
// overwritten by a later manual correction.
export function assessPropertyValue(record, context = {}) {
  const canonicalAddress = context.canonicalAddress ?? null;
  const addressAmbiguous = context.addressAmbiguous === true;
  const conflictingAddresses = context.conflictingAddresses ?? [];
  const valueConflict =
    context.valueConflict === true || record?.valueConflict === true;
  const currentAddress = addressAmbiguous
    ? null
    : canonicalAddress ??
      record?.manualAddress ??
      record?.address ??
      record?.estimateAddress ??
      null;
  const manual = record ? centsOrNull(record.manualValueCents) : null;
  const estimate = record ? centsOrNull(record.estimateValueCents) : null;
  const manualApplicable =
    !valueConflict &&
    manual !== null &&
    (!record.manualAddress ||
      (addressAmbiguous
        ? conflictingAddresses.some((address) =>
            addressesMatch(address, record.manualAddress),
          )
        : currentAddress !== null &&
          addressesMatch(record.manualAddress, currentAddress)));
  const estimateApplicable =
    !valueConflict &&
    estimate !== null &&
    Boolean(record.estimateAddress) &&
    !addressAmbiguous &&
    currentAddress !== null &&
    addressesMatch(record.estimateAddress, currentAddress);
  let effective = null;
  if (manualApplicable) {
    effective = Object.freeze({
      propertyId: record.propertyId,
      valueCents: manual,
      source: "manual",
      retrievedAt: record.manualSetAt ?? null,
      rangeLowCents: null,
      rangeHighCents: null,
      isOverride: true,
      address: record.manualAddress ?? currentAddress,
    });
  } else if (estimateApplicable) {
    effective = Object.freeze({
      propertyId: record.propertyId,
      valueCents: estimate,
      source: record.estimateSource || "rentcast",
      retrievedAt: record.estimateRetrievedAt ?? null,
      rangeLowCents: centsOrNull(record.estimateRangeLowCents),
      rangeHighCents: centsOrNull(record.estimateRangeHighCents),
      isOverride: false,
      address: record.estimateAddress,
    });
  }
  return Object.freeze({
    effective,
    currentAddress,
    canonicalAddress,
    addressAmbiguous,
    conflictingAddresses: Object.freeze([...conflictingAddresses]),
    valueConflict,
    manualApplicable,
    estimateApplicable,
    // An estimate exists but cannot be shown for the current
    // address (changed, ambiguous, conflicted, or unverified
    // legacy provenance) and no applicable manual value covers
    // it: explicit needs-refresh, excluded from totals.
    needsRefresh: estimate !== null && !estimateApplicable && !manualApplicable,
    estimateAddress: record?.estimateAddress ?? null,
    manualAddress: record?.manualAddress ?? null,
  });
}

// Resolve the one effective value for a shared record. Manual
// override wins over any applicable estimate; clearing the
// override falls back to the estimate only when the estimate's
// provenance address is the current address. Without roster
// context the current address is the record's own current /
// manual / stored address, so an A-estimate + B-manual record
// cleared back to B yields null (needs-refresh), never the
// A price at B. Returns null when nothing applicable exists.
export function effectivePropertyValue(record, context = {}) {
  if (!record || typeof record !== "object") return null;
  return assessPropertyValue(record, context).effective;
}

// Merge roster entries (raw IDs allowed) into canonical
// properties. Distinct complete addresses across a canonical
// property's units make it ambiguous (canonicalAddress null,
// conflictingAddresses listed) instead of silently taking the
// first; equal labels / input order never change the outcome.
export function mergePropertyRoster(entries) {
  const byCanonical = new Map();
  for (const entry of entries ?? []) {
    const canonicalId = canonicalPropertyValueId(entry?.propertyId);
    if (!canonicalId) continue;
    const group = byCanonical.get(canonicalId) ?? [];
    group.push(entry);
    byCanonical.set(canonicalId, group);
  }
  const roster = [];
  for (const [canonicalId, group] of byCanonical) {
    const addressByNormalized = new Map();
    for (const entry of group) {
      const candidates = [
        entry.canonicalAddress,
        ...(entry.conflictingAddresses ?? []),
      ];
      for (const candidate of candidates) {
        if (typeof candidate !== "string" || !candidate.trim()) continue;
        const normalized = normalizeAddress(candidate);
        const existing = addressByNormalized.get(normalized);
        if (!existing || candidate < existing) {
          addressByNormalized.set(normalized, candidate);
        }
      }
    }
    const distinctAddresses = [...addressByNormalized.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, address]) => address);
    const addressAmbiguous =
      distinctAddresses.length > 1 ||
      group.some((entry) => entry.addressAmbiguous === true);
    const nameEntry = [...group].sort((a, b) => {
      const aCanon = a.propertyId === canonicalId ? 0 : 1;
      const bCanon = b.propertyId === canonicalId ? 0 : 1;
      return (
        aCanon - bCanon ||
        String(a.name || a.propertyId).localeCompare(
          String(b.name || b.propertyId),
        ) ||
        String(a.propertyId).localeCompare(String(b.propertyId))
      );
    })[0];
    roster.push(
      Object.freeze({
        propertyId: canonicalId,
        name: nameEntry.name || canonicalId,
        canonicalAddress:
          !addressAmbiguous && distinctAddresses.length === 1
            ? distinctAddresses[0]
            : null,
        addressAmbiguous,
        conflictingAddresses: Object.freeze(
          addressAmbiguous ? distinctAddresses : [],
        ),
        sourcePropertyIds: Object.freeze(
          [
            ...new Set(
              group.flatMap((entry) => [
                entry.propertyId,
                ...(entry.sourcePropertyIds ?? []),
              ]),
            ),
          ].sort(),
        ),
      }),
    );
  }
  return roster.sort((a, b) => a.propertyId.localeCompare(b.propertyId));
}

// Roster-based coverage: left-join value records onto the
// authoritative owner roster, canonicalizing both sides. Every
// canonical roster property appears exactly once (value null
// when unknown / needs-refresh / conflicted -- never $0 and
// never a price for a different address). Records for
// properties not on the roster are excluded from the total and
// counted separately. totalCents is null when nothing is
// valued; an explicit zero counts as valued.
export function buildPropertyValueCoverage(roster, records) {
  const mergedRoster = mergePropertyRoster(roster);
  const rosterIds = new Set(mergedRoster.map((property) => property.propertyId));
  const rows = [];
  let totalCents = 0;
  let valuedCount = 0;
  let needsRefreshCount = 0;
  let conflictCount = 0;
  let ambiguousCount = 0;
  for (const property of mergedRoster) {
    const { record, valueConflict } = reconcilePropertyValueRecords(
      records,
      property.propertyId,
    );
    const assessment = assessPropertyValue(record, {
      canonicalAddress: property.canonicalAddress,
      addressAmbiguous: property.addressAmbiguous,
      conflictingAddresses: property.conflictingAddresses,
      valueConflict,
    });
    if (assessment.effective) {
      totalCents += assessment.effective.valueCents;
      valuedCount += 1;
    }
    if (assessment.needsRefresh) needsRefreshCount += 1;
    if (valueConflict) conflictCount += 1;
    if (property.addressAmbiguous) ambiguousCount += 1;
    rows.push(
      Object.freeze({
        propertyId: property.propertyId,
        name: property.name,
        canonicalAddress: property.canonicalAddress,
        addressAmbiguous: property.addressAmbiguous,
        conflictingAddresses: property.conflictingAddresses,
        sourcePropertyIds: property.sourcePropertyIds,
        storedAddress: record?.address ?? null,
        currentAddress: assessment.currentAddress,
        estimateAddress: assessment.estimateAddress,
        manualAddress: assessment.manualAddress,
        address:
          assessment.currentAddress ??
          property.canonicalAddress ??
          record?.address ??
          null,
        needsRefresh: assessment.needsRefresh,
        hasManualValue: centsOrNull(record?.manualValueCents) !== null,
        valueConflict,
        value: assessment.effective,
      }),
    );
  }
  const eligibleCount = rows.length;
  const unknownGroups = new Set();
  let unknownRowCount = 0;
  for (const record of records ?? []) {
    const canonicalId = canonicalPropertyValueId(record?.propertyId);
    if (!canonicalId) {
      unknownRowCount += 1;
    } else if (!rosterIds.has(canonicalId) && !unknownGroups.has(canonicalId)) {
      unknownGroups.add(canonicalId);
      unknownRowCount += 1;
    }
  }
  const missingCount = eligibleCount - valuedCount;
  return Object.freeze({
    rows: Object.freeze(rows),
    total: Object.freeze({
      totalCents: valuedCount > 0 ? totalCents : null,
      valuedCount,
      eligibleCount,
      missingCount,
      unknownRowCount,
      needsRefreshCount,
      conflictCount,
      ambiguousCount,
      complete: eligibleCount > 0 && missingCount === 0,
    }),
  });
}

// Legacy record-only total, kept for callers that already hold a
// roster-filtered record set. Canonicalizes and reconciles
// alias records (one physical property counted once, conflicts
// and wrong-address estimates excluded). New surfaces use
// buildPropertyValueCoverage so missing roster properties count.
export function totalEffectivePropertyValueCents(records) {
  const canonicalIds = [
    ...new Set(
      (records ?? [])
        .map((record) => canonicalPropertyValueId(record?.propertyId))
        .filter(Boolean),
    ),
  ].sort();
  let totalCents = 0;
  let valuedCount = 0;
  let missingCount = 0;
  for (const canonicalId of canonicalIds) {
    const { record, valueConflict } = reconcilePropertyValueRecords(
      records,
      canonicalId,
    );
    const effective = record
      ? effectivePropertyValue(record, { valueConflict })
      : null;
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
  addressAmbiguous = false,
  conflictingAddresses = [],
  allowAmbiguousCorrection = false,
} = {}) {
  const supplied =
    typeof suppliedAddress === "string" && suppliedAddress.trim() !== ""
      ? suppliedAddress.trim()
      : null;
  if (supplied && supplied.length > 300) {
    throw new Error("Property address is too long.");
  }
  if (addressAmbiguous) {
    // Units disagree on the complete address: never pick one
    // silently and never spend quota on a guess. A manual value
    // may explicitly confirm one full address; a provider
    // refresh may not proceed until the property record agrees.
    if (
      allowAmbiguousCorrection &&
      supplied &&
      isValidatedAddressCorrection(supplied)
    ) {
      if (
        conflictingAddresses.length > 0 &&
        !conflictingAddresses.some((address) =>
          addressesMatch(address, supplied),
        )
      ) {
        throw new Error(
          "That address does not match any address on file for this " +
            "property. Confirm one of the addresses on the property " +
            "record, or fix the property record first.",
        );
      }
      return Object.freeze({ address: supplied, isCorrection: true });
    }
    const listed = conflictingAddresses.length
      ? ` (${conflictingAddresses.join(" vs ")})`
      : "";
    throw new Error(
      `This property's units show different addresses on file${listed}. ` +
        "Confirm the property address on the property record first, then refresh.",
    );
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
  if (remaining == null || !Number.isFinite(remaining)) {
    return "Free RentCast requests left this month is unknown right now.";
  }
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
  conflicts = 0,
  superseded = 0,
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
  if (conflicts > 0) {
    parts.push(
      `${conflicts} ${conflicts === 1 ? "has" : "have"} conflicting saved values to resolve first`,
    );
  }
  if (superseded > 0) {
    parts.push(
      `${superseded} ${superseded === 1 ? "was" : "were"} not applied because a newer confirmed value or address was saved while refreshing (the request still counts)`,
    );
  }
  if (failed > 0) parts.push(`${failed} could not be updated`);
  if (remaining == null || !Number.isFinite(remaining)) {
    parts.push("free requests left this month is unknown right now");
  } else {
    parts.push(
      `${remaining} of ${RENTCAST_MONTHLY_QUOTA} free requests left this month`,
    );
  }
  return `${parts.join(", ")}.`;
}
