// Expense renegotiation audit for the retirement card (Slice F).
//
// Facts only, no advice: what recurring charges cost per year (biggest
// first — the renegotiation targets), when insurance policies renew, and
// what past renegotiations actually saved per year. Pure: no DB, no
// network. The UI feeds it (a) patterns from the existing read-only
// recurring detector endpoint, mapped by chargesFromRecurringPatterns,
// and (b) manual entries kept on-device like Slices D/E. The detector
// groups by account + category, so ledger rows carry no vendor name and
// no last-increase date — those fields stay null for ledger rows and the
// UI labels them as not detected instead of inventing them.

export const CADENCE_PERIODS_PER_YEAR = Object.freeze({
  weekly: 52,
  biweekly: 26,
  semimonthly: 24,
  monthly: 12,
  quarterly: 4,
  semiannual: 2,
  yearly: 1,
  annual: 1,
});

export const CADENCE_OPTIONS = Object.freeze([
  { value: "weekly", label: "Weekly" },
  { value: "biweekly", label: "Every 2 weeks" },
  { value: "semimonthly", label: "Twice a month" },
  { value: "monthly", label: "Monthly" },
  { value: "quarterly", label: "Quarterly" },
  { value: "semiannual", label: "Twice a year" },
  { value: "yearly", label: "Yearly" },
]);

const DAY_MS = 86_400_000;
// A renewal this close (or past) is the one to act on before it auto-renews.
export const RENEWAL_DUE_SOON_DAYS = 60;

function roundCents(value) {
  return Math.round(value * 100) / 100;
}

// Annual cost of one occurrence amount at a cadence. Named cadences use
// exact periods-per-year; the detector's "every N days" cadence (or any
// unknown label) falls back to the median interval when one is known,
// otherwise the amount counts once a year — never silently monthly.
export function annualizeAmount(amount, cadence, medianIntervalDays = null) {
  const value = Number(amount);
  if (!Number.isFinite(value)) return 0;
  const periods = CADENCE_PERIODS_PER_YEAR[String(cadence ?? "").toLowerCase()];
  if (periods) return roundCents(value * periods);
  const interval = Number(medianIntervalDays);
  if (Number.isFinite(interval) && interval > 0) return roundCents((value * 365) / interval);
  return roundCents(value);
}

// Strict YYYY-MM-DD -> UTC ms, or null. Rejects rollovers like 2026-02-31.
export function parseDateOnly(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? "").trim());
  if (!match) return null;
  const [, year, month, day] = match.map(Number);
  const ms = Date.UTC(year, month - 1, day);
  const date = new Date(ms);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return ms;
}

function todayMs(today) {
  const parsed = parseDateOnly(today);
  if (parsed != null) return parsed;
  const now = today instanceof Date && !Number.isNaN(today.getTime()) ? today : new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

function normalizeCharge(charge, index) {
  const amount = Number(charge?.amount);
  // Zero / negative / non-numeric amounts are not charges — dropped, so a
  // half-typed manual row never distorts the totals.
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const cadence = String(charge?.cadence ?? "monthly").toLowerCase();
  const previousAmount = Number(charge?.previousAmount);
  const lastIncreaseDate = parseDateOnly(charge?.lastIncreaseDate) != null ? charge.lastIncreaseDate : null;
  return {
    id: charge?.id ?? `charge-${index}`,
    vendor: String(charge?.vendor ?? "").trim() || "Unnamed charge",
    amount,
    cadence,
    annualCost: annualizeAmount(amount, cadence, charge?.medianIntervalDays),
    source: charge?.source === "ledger" ? "ledger" : "manual",
    lastSeenDate: parseDateOnly(charge?.lastSeenDate) != null ? charge.lastSeenDate : null,
    occurrences: Number.isFinite(Number(charge?.occurrences)) ? Number(charge.occurrences) : null,
    lastIncreaseDate,
    // Only when both amounts are real and the price actually rose.
    lastIncreasePct:
      lastIncreaseDate && Number.isFinite(previousAmount) && previousAmount > 0 && amount > previousAmount
        ? roundCents(((amount - previousAmount) / previousAmount) * 100)
        : null,
  };
}

function normalizePolicy(policy, index, nowMs) {
  const premium = Number(policy?.premium);
  const premiumCadence = String(policy?.premiumCadence ?? "yearly").toLowerCase();
  const renewalMs = parseDateOnly(policy?.renewalDate);
  const daysUntilRenewal = renewalMs == null ? null : Math.round((renewalMs - nowMs) / DAY_MS);
  return {
    id: policy?.id ?? `policy-${index}`,
    policy: String(policy?.policy ?? "").trim() || "Unnamed policy",
    propertyOrEntity: String(policy?.propertyOrEntity ?? "").trim(),
    renewalDate: renewalMs == null ? null : policy.renewalDate,
    daysUntilRenewal,
    status:
      daysUntilRenewal == null
        ? "unknown"
        : daysUntilRenewal < 0
          ? "overdue"
          : daysUntilRenewal <= RENEWAL_DUE_SOON_DAYS
            ? "due-soon"
            : "upcoming",
    premium: Number.isFinite(premium) && premium > 0 ? premium : 0,
    premiumCadence,
    premiumAnnual:
      Number.isFinite(premium) && premium > 0 ? annualizeAmount(premium, premiumCadence) : 0,
  };
}

function normalizeRenegotiation(entry, index) {
  const oldAmount = Number(entry?.oldAmount);
  const newAmount = Number(entry?.newAmount);
  const cadence = String(entry?.cadence ?? "monthly").toLowerCase();
  // Blank is not zero: a half-typed entry must not read as "cancelled to $0".
  const present = (value) => value !== null && value !== undefined && String(value).trim() !== "";
  const valid =
    present(entry?.oldAmount) &&
    present(entry?.newAmount) &&
    Number.isFinite(oldAmount) &&
    oldAmount >= 0 &&
    Number.isFinite(newAmount) &&
    newAmount >= 0;
  return {
    id: entry?.id ?? `renegotiation-${index}`,
    label: String(entry?.label ?? "").trim() || "Unnamed renegotiation",
    date: parseDateOnly(entry?.date) != null ? entry.date : null,
    oldAmount: valid ? oldAmount : null,
    newAmount: valid ? newAmount : null,
    cadence,
    // Signed on purpose: a "renegotiation" that raised the price shows as
    // negative savings and drags the total down — the log stays honest.
    annualSavings: valid
      ? roundCents(annualizeAmount(oldAmount, cadence) - annualizeAmount(newAmount, cadence))
      : 0,
    valid,
  };
}

/**
 * @param {object} [input]
 * @param {Array} [input.charges] {vendor, amount, cadence, source?,
 *   lastIncreaseDate?, previousAmount?, lastSeenDate?, occurrences?,
 *   medianIntervalDays?}
 * @param {Array} [input.policies] {policy, propertyOrEntity, renewalDate,
 *   premium, premiumCadence?}
 * @param {Array} [input.renegotiations] {label, date, oldAmount, newAmount, cadence?}
 * @param {string|Date} [input.today] injectable for tests.
 */
export default function auditExpenses({ charges = [], policies = [], renegotiations = [], today } = {}) {
  const nowMs = todayMs(today);

  const normalizedCharges = (Array.isArray(charges) ? charges : [])
    .map(normalizeCharge)
    .filter(Boolean)
    .sort((a, b) => b.annualCost - a.annualCost || a.vendor.localeCompare(b.vendor));

  const normalizedPolicies = (Array.isArray(policies) ? policies : [])
    .map((policy, index) => normalizePolicy(policy, index, nowMs))
    .sort((a, b) => {
      if (a.daysUntilRenewal == null && b.daysUntilRenewal == null) return a.policy.localeCompare(b.policy);
      if (a.daysUntilRenewal == null) return 1;
      if (b.daysUntilRenewal == null) return -1;
      return a.daysUntilRenewal - b.daysUntilRenewal || a.policy.localeCompare(b.policy);
    });

  const normalizedRenegotiations = (Array.isArray(renegotiations) ? renegotiations : [])
    .map(normalizeRenegotiation)
    .sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")));

  return {
    charges: normalizedCharges,
    totalAnnualCharges: roundCents(normalizedCharges.reduce((sum, c) => sum + c.annualCost, 0)),
    policies: normalizedPolicies,
    totalAnnualPremiums: roundCents(normalizedPolicies.reduce((sum, p) => sum + p.premiumAnnual, 0)),
    renegotiations: normalizedRenegotiations,
    totalAnnualSavings: roundCents(
      normalizedRenegotiations.reduce((sum, r) => sum + r.annualSavings, 0),
    ),
  };
}

// Map the existing detector's patterns (GET /api/financial/recurring) to
// audit charges. Outbound only — paychecks are not expenses to renegotiate.
// The detector keys on account + category, not vendor, so the label says
// exactly that; last increase is not detected and stays null.
export function chargesFromRecurringPatterns(patterns) {
  return (Array.isArray(patterns) ? patterns : [])
    .filter((pattern) => pattern?.direction === "outbound")
    .map((pattern, index) => {
      const category = String(pattern.category ?? "").replace(/_/g, " ").trim();
      const account = String(pattern.accountName ?? "").trim();
      const vendor =
        [category, account].filter(Boolean).join(" · ") || "Recurring charge (account not named)";
      return {
        id: `ledger-${index}-${pattern.accountId ?? "account"}-${pattern.category ?? "other"}`,
        vendor,
        amount: Math.abs(Number(pattern.medianAmount)),
        cadence: pattern.cadence ?? "monthly",
        medianIntervalDays: pattern.medianIntervalDays ?? null,
        source: "ledger",
        lastSeenDate: pattern.lastDate ?? null,
        occurrences: pattern.occurrences ?? null,
        lastIncreaseDate: null,
        previousAmount: null,
      };
    });
}
