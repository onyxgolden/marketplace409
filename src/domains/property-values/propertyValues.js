// FORGE RentCast property values (Jason Jan 1, 2027: "Get it scoped
// and built") -- pure domain, gate OFF by default.
//
// One shared value record per property, read by Rental Manager and
// FORGE Financial (net worth). Hard rules from the scope
// (forge-rentcast-property-values-scope-jan1.md):
//   1. Gate OFF unless FORGE_RENTCAST_PROPERTY_VALUES_ENABLED is
//      exactly "true" AND RENTCAST_API_KEY is set server-side. Gate
//      off = no UI, no cron, zero RentCast calls. Signup + key entry
//      + gate flip are Jason's separate steps; no key lives in the
//      client bundle, chat, files, or repo.
//   2. Quota hard stop at 50 requests/month (RentCast free tier).
//      Overage billing must be impossible from FORGE code: quota is
//      reserved atomically BEFORE every request, manual refresh
//      counts against the same cap, and at cap refresh refuses in
//      plain words. A reserved request that reaches RentCast counts
//      even if it fails (conservative; verify RentCast's counting
//      semantics at signup).
//   3. Cache with provenance: source + retrieved date + range on
//      every estimate; stale values show their date, never "live".
//   4. Manual override always wins everywhere (incl. net worth);
//      clearing it falls back to the latest cached estimate.
//   5. Migration is file-only until Jason's separate apply word.

export const RENTCAST_GATE_FLAG = "FORGE_RENTCAST_PROPERTY_VALUES_ENABLED";
export const RENTCAST_MONTHLY_QUOTA = 50;
export const RENTCAST_QUOTA_WARN_REMAINING = 5;
export const PROPERTY_VALUE_STALE_DAYS = 35;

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

// Atomic quota reservation over a synchronous store. The check and
// the increment happen in one synchronous critical section -- no
// await between them -- so two concurrent refreshes at 49/50 cannot
// both pass in this process. Production uses the SQL RPC
// (forge_rentcast_reserve_quota), which enforces the same rule with
// a row lock across processes; the cap is hardcoded in both places
// and never caller-supplied.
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

// Total effective property value in cents -- the figure Financial
// net worth reads. Records with no value contribute nothing and are
// counted so the UI can disclose the gap instead of implying a
// complete total.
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

export function refreshSummary({ updated, skippedManual, failed, remaining }) {
  const parts = [
    `Updated ${updated} ${updated === 1 ? "property" : "properties"}`,
  ];
  if (skippedManual > 0) {
    parts.push(
      `skipped ${skippedManual} with a manual value (saves requests)`,
    );
  }
  if (failed > 0) parts.push(`${failed} could not be updated`);
  parts.push(
    `${remaining} of ${RENTCAST_MONTHLY_QUOTA} free requests left this month`,
  );
  return `${parts.join(", ")}.`;
}
