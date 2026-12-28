// Roth-conversion window for the retirement card (Slice E).
//
// Facts modeled, no advice: between stopping work and Social Security /
// RMDs starting, taxable income often drops, leaving room in a chosen tax
// bracket. Each window year, room left in the target bracket after rental
// taxable income (after depreciation — can be negative) and other income
// is the most that can convert at or below that rate. A conversion is
// ordinary income in the year it happens, so it also lands in MAGI: it
// sets Medicare premiums two years later for whoever is enrolled that
// premium year -- including an older spouse, even in years before the
// primary reaches 63 (Slice D). The IRMAA
// cross-check calls projectIrmaaImpact itself — one MAGI source of truth,
// so the two slices cannot disagree.
//
// Bracket / standard-deduction tables are DATA, labeled by tax year and
// overridable (republished annually). Defaults: IRS Rev. Proc. 2025-32
// for tax year 2026, applied flat to every window year as an estimate.
// RMD age per SECURE 2.0: 73 if born 1951-1959, 75 if born 1960+
// (1959 per IRS proposed regs). No balance growth, no state tax, no
// senior/65+ extra deductions — labeled in the UI as an estimate.

import projectIrmaaImpact, { IRMAA_TIERS_2026 } from "./projectIrmaaImpact";

export const TAX_TABLE_YEAR = 2026;

// Taxable-income ceilings per bracket (2026). Top bracket is unbounded.
export const TAX_BRACKETS_2026 = [
  { ratePct: 10, singleMax: 12400, jointMax: 24800 },
  { ratePct: 12, singleMax: 50400, jointMax: 100800 },
  { ratePct: 22, singleMax: 105700, jointMax: 211400 },
  { ratePct: 24, singleMax: 201775, jointMax: 403550 },
  { ratePct: 32, singleMax: 256225, jointMax: 512450 },
  { ratePct: 35, singleMax: 640600, jointMax: 768700 },
  { ratePct: 37, singleMax: Infinity, jointMax: Infinity },
];

export const STANDARD_DEDUCTION_2026 = { single: 16100, joint: 32200 };

export function rmdAgeForBirthYear(birthYear) {
  if (!Number.isFinite(birthYear)) return null;
  return birthYear >= 1960 ? 75 : 73;
}

function validBirthYear(year) {
  return Number.isFinite(year) && year > 1900 && year < 2100 ? Math.trunc(year) : null;
}

function finiteOr(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

// Progressive federal tax on taxable income under the bracket table.
export function federalTaxOnTaxableIncome(taxableIncome, filingStatus, brackets = TAX_BRACKETS_2026) {
  const key = filingStatus === "single" ? "singleMax" : "jointMax";
  let tax = 0;
  let floor = 0;
  for (const bracket of brackets) {
    const ceiling = bracket[key];
    const inBracket = Math.min(Math.max(taxableIncome, 0), ceiling) - floor;
    if (inBracket > 0) tax += (inBracket * bracket.ratePct) / 100;
    floor = ceiling;
    if (taxableIncome <= ceiling) break;
  }
  return tax;
}

/**
 * @param {object} input
 * @param {number} input.birthYear
 * @param {number} [input.spouseBirthYear] for the IRMAA per-person charge.
 * @param {string} [input.filingStatus] "joint" (default) or "single"
 * @param {number} input.preTaxBalance 401k/IRA balance available to convert.
 * @param {number} [input.currentMarginalRatePct] today's marginal bracket,
 *   echoed with the same conversions priced at that rate for comparison.
 * @param {number} input.targetRatePct bracket to fill (must be in the table).
 * @param {number} input.workStopAge first window year is the year this age
 *   is reached.
 * @param {number} [input.ssClaimAge] window ends before this age (default 70).
 * @param {number} [input.rmdAge] override; default by birth year (73/75).
 * @param {number} [input.rentalTaxableIncomeAnnual] after depreciation;
 *   may be negative.
 * @param {number} [input.otherIncomeAnnual] other ordinary income per year.
 * @param {number} [input.standardDeduction] override.
 * @param {Array}  [input.brackets] editable bracket table override.
 * @param {Array}  [input.irmaaTiers] editable IRMAA tier table override.
 */
export default function planRothConversions({
  birthYear,
  spouseBirthYear = null,
  filingStatus = "joint",
  preTaxBalance,
  currentMarginalRatePct = null,
  targetRatePct,
  workStopAge,
  ssClaimAge = 70,
  rmdAge = null,
  rentalTaxableIncomeAnnual = 0,
  otherIncomeAnnual = 0,
  standardDeduction = null,
  brackets = TAX_BRACKETS_2026,
  irmaaTiers = IRMAA_TIERS_2026,
} = {}) {
  const empty = {
    valid: false,
    years: [],
    rmdAge: null,
    windowEndAge: null,
    cumulativeConvertible: 0,
    totalEstimatedTax: 0,
    remainingPreTaxBalance: 0,
    tableYear: TAX_TABLE_YEAR,
  };
  const born = validBirthYear(birthYear);
  const key = filingStatus === "single" ? "singleMax" : "jointMax";
  const target = (Array.isArray(brackets) ? brackets : []).find((b) => b.ratePct === targetRatePct);
  if (
    born == null ||
    !target ||
    !Number.isFinite(preTaxBalance) ||
    preTaxBalance < 0 ||
    !Number.isFinite(workStopAge) ||
    !Number.isFinite(ssClaimAge)
  ) {
    return empty;
  }

  const resolvedRmdAge = Number.isFinite(rmdAge) ? Math.trunc(rmdAge) : rmdAgeForBirthYear(born);
  const windowStartAge = Math.trunc(workStopAge);
  const windowEndAge = Math.min(Math.trunc(ssClaimAge), resolvedRmdAge);
  const deduction = Number.isFinite(standardDeduction)
    ? Math.max(0, standardDeduction)
    : STANDARD_DEDUCTION_2026[filingStatus === "single" ? "single" : "joint"];
  const baseIncome = finiteOr(rentalTaxableIncomeAnnual, 0) + finiteOr(otherIncomeAnnual, 0);
  const taxableBefore = Math.max(0, baseIncome - deduction);
  // Conversion room: taxable income may rise to the target bracket ceiling.
  // Income under the standard deduction shelters that much conversion at 0%.
  const roomInBracket = Math.max(0, target[key] + deduction - baseIncome);
  const taxBefore = federalTaxOnTaxableIncome(taxableBefore, filingStatus, brackets);

  let remaining = preTaxBalance;
  const years = [];
  for (let age = windowStartAge; age < windowEndAge && years.length < 40; age += 1) {
    const conversion = Math.min(roomInBracket, remaining);
    remaining -= conversion;
    const taxableAfter = Math.max(0, baseIncome + conversion - deduction);
    const estimatedTax = federalTaxOnTaxableIncome(taxableAfter, filingStatus, brackets) - taxBefore;
    years.push({
      year: born + age,
      age,
      roomInBracket,
      conversion,
      taxableIncomeAfter: taxableAfter,
      estimatedTax,
      magi: baseIncome + conversion,
      remainingPreTaxBalance: remaining,
    });
  }

  // IRMAA cross-check through Slice D itself: each conversion is a
  // roth-conversion income event on top of the same baseline income.
  const irmaa = projectIrmaaImpact({
    birthYear: born,
    spouseBirthYear: validBirthYear(spouseBirthYear),
    filingStatus,
    baseMagi: baseIncome,
    tiers: irmaaTiers,
    events: years.map((row) => ({
      id: `roth-${row.year}`,
      label: "Roth conversion",
      kind: "roth-conversion",
      year: row.year,
      magiImpact: row.conversion,
    })),
  });
  const irmaaByYear = new Map(irmaa.events.map((event) => [event.year, event]));
  for (const row of years) {
    const event = irmaaByYear.get(row.year);
    row.irmaa = event
      ? {
          premiumYear: event.premiumYear,
          tierIndex: event.tierIndex,
          tierWithoutConversion: event.tierWithoutEvents,
          personsOnMedicare: event.personsOnMedicare,
          annualSurcharge: event.annualSurcharge,
          // Flag only when the conversion itself raises the tier someone
          // on Medicare will actually pay.
          flagged: event.personsOnMedicare > 0 && event.tierIndex > event.tierWithoutEvents,
        }
      : null;
  }

  const cumulativeConvertible = years.reduce((sum, row) => sum + row.conversion, 0);
  return {
    valid: true,
    years,
    rmdAge: resolvedRmdAge,
    windowStartAge,
    windowEndAge,
    roomInBracketPerYear: roomInBracket,
    cumulativeConvertible,
    totalEstimatedTax: years.reduce((sum, row) => sum + row.estimatedTax, 0),
    remainingPreTaxBalance: remaining,
    currentMarginalRatePct: Number.isFinite(currentMarginalRatePct) ? currentMarginalRatePct : null,
    taxAtCurrentRate: Number.isFinite(currentMarginalRatePct)
      ? (cumulativeConvertible * currentMarginalRatePct) / 100
      : null,
    tableYear: TAX_TABLE_YEAR,
  };
}
