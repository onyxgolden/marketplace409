// Medicare IRMAA timing for the retirement card (Slice D).
//
// Facts modeled, no advice: Medicare premiums in year Y are set by MAGI
// (AGI + tax-exempt interest) from year Y-2. So income at age 63 sets the
// first Medicare premiums at 65; income at 62 sets premiums for a year
// before that person's Medicare starts. Each spouse has their own clock:
// an older spouse can be enrolled before the primary turns 63, so the
// same income can land on the spouse's premiums. The surcharge is charged
// per person on Medicare that premium year — a couple both enrolled pays
// twice. Same-year events share one MAGI total and one annual surcharge;
// the per-event rows repeat that shared year total, they do not stack.
//
// Tier table is DATA, labeled by premium year and overridable by the caller
// (thresholds/premiums are republished annually). Defaults are the CMS 2026
// table: standard Part B $202.90/mo; surcharges below are the Part B + Part D
// monthly adjustments per person. Estimates for planning, not a quote.

export const IRMAA_TABLE_YEAR = 2026;

export const IRMAA_TIERS_2026 = [
  { singleMax: 109000, jointMax: 218000, partBSurcharge: 0, partDSurcharge: 0 },
  { singleMax: 137000, jointMax: 274000, partBSurcharge: 81.2, partDSurcharge: 14.5 },
  { singleMax: 171000, jointMax: 342000, partBSurcharge: 202.9, partDSurcharge: 37.5 },
  { singleMax: 205000, jointMax: 410000, partBSurcharge: 324.6, partDSurcharge: 60.4 },
  // Top-but-one tier is "under" the cap in CMS wording; the last tier starts
  // AT the cap, so its max is inclusive and this row ends $1 below it.
  { singleMax: 499999, jointMax: 749999, partBSurcharge: 446.3, partDSurcharge: 83.3 },
  { singleMax: Infinity, jointMax: Infinity, partBSurcharge: 487.0, partDSurcharge: 91.0 },
];

// SSA-44 life-changing-event appeal: work stoppage / retirement qualifies.
// A house sale, Roth conversion, or business sale does not.
const SSA44_APPEALABLE_KINDS = new Set(["work-stoppage", "retirement"]);

export function irmaaTierForMagi(magi, filingStatus, tiers = IRMAA_TIERS_2026) {
  const key = filingStatus === "single" ? "singleMax" : "jointMax";
  const value = Number.isFinite(magi) ? magi : 0;
  for (let i = 0; i < tiers.length; i += 1) {
    if (value <= tiers[i][key]) return { tierIndex: i, ...tiers[i] };
  }
  const last = tiers[tiers.length - 1];
  return { tierIndex: tiers.length - 1, ...last };
}

function validBirthYear(year) {
  return Number.isFinite(year) && year > 1900 && year < 2100 ? Math.trunc(year) : null;
}

/**
 * @param {object} input
 * @param {Array}  input.events planned one-time income events:
 *   { id, label, kind, year, magiImpact } — kind one of property-sale,
 *   roth-conversion, business-sale, work-stoppage, other.
 * @param {number} input.birthYear
 * @param {number} [input.spouseBirthYear]
 * @param {string} [input.filingStatus] "joint" (default) or "single"
 * @param {number} [input.baseMagi] baseline MAGI in the event year before
 *   planned events (same baseline applied to every event year).
 * @param {Array}  [input.tiers] editable tier table override.
 */
export default function projectIrmaaImpact({
  events = [],
  birthYear,
  spouseBirthYear = null,
  filingStatus = "joint",
  baseMagi = 0,
  tiers = IRMAA_TIERS_2026,
} = {}) {
  const you = validBirthYear(birthYear);
  if (you == null) return { markers: [], events: [], tableYear: IRMAA_TABLE_YEAR };
  const spouse = validBirthYear(spouseBirthYear);
  const people = [
    { person: "you", birthYear: you },
    ...(spouse != null ? [{ person: "spouse", birthYear: spouse }] : []),
  ];
  const markers = people.map(({ person, birthYear: born }) => ({
    person,
    lookbackYear: born + 63,
    medicareYear: born + 65,
  }));

  // Baseline may be negative (e.g. rental taxable loss after depreciation
  // in Slice E) — it offsets event income in that year's MAGI.
  const baseline = Number.isFinite(baseMagi) ? baseMagi : 0;
  const clean = (Array.isArray(events) ? events : []).filter(
    (event) => event && Number.isFinite(event.year) && Number.isFinite(event.magiImpact),
  );

  // Same-year events stack into that year's MAGI — one tax return, one tier.
  const impactByYear = new Map();
  for (const event of clean) {
    const year = Math.trunc(event.year);
    impactByYear.set(year, (impactByYear.get(year) ?? 0) + event.magiImpact);
  }

  const projected = clean.map((event) => {
    const year = Math.trunc(event.year);
    const premiumYear = year + 2;
    const totalMagi = baseline + (impactByYear.get(year) ?? 0);
    const tier = irmaaTierForMagi(totalMagi, filingStatus, tiers);
    const tierWithoutEvents = irmaaTierForMagi(baseline, filingStatus, tiers).tierIndex;
    const personsOnMedicare = people.filter(({ birthYear: born }) => premiumYear >= born + 65).length;
    const annualSurcharge =
      personsOnMedicare * 12 * (tier.partBSurcharge + tier.partDSurcharge);
    return {
      id: event.id ?? null,
      label: event.label ?? "",
      kind: event.kind ?? "other",
      year,
      ageAtEvent: year - you,
      premiumYear,
      totalMagi,
      tierIndex: tier.tierIndex,
      tierWithoutEvents,
      partBSurcharge: tier.partBSurcharge,
      partDSurcharge: tier.partDSurcharge,
      personsOnMedicare,
      annualSurcharge,
      ssa44Appealable: SSA44_APPEALABLE_KINDS.has(event.kind),
    };
  });

  return { markers, events: projected, tableYear: IRMAA_TABLE_YEAR };
}
