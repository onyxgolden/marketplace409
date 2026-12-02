// Rental Summary aggregate adapter (Slice 2B).
//
// Turns the rental_summary_financial_aggregates_v1 JSON object into the
// exact read models the Summary builders produce — the chart model from
// buildRentalFinancialPerformance and the property model from
// buildRentalPropertyPerformance — without ever reconstructing fake events.
// The original builders stay intact as the independent oracle and the
// legacy path; this adapter is proven against them by the real-PG parity
// suite (buildRentalSummaryFromAggregates.parity.test.js), exact
// cents/count equality, no tolerance.
//
// The SQL groups by RAW property slug (brief section 1) so
// canonicalPropertySlug remains the sole alias authority: this adapter
// merges raw groups through it, maps to the first unit per canonical slug
// in the existing label order, and keeps the Unassigned / unmatched bucket
// separate from the house-only portfolio totals.
//
// Validation is fail-closed (brief section 1): a missing field is never
// read as zero, an unknown schema version is never treated as an empty
// portfolio, and a cents value outside the safe-integer range fails instead
// of silently overflowing. A date mismatch between the aggregate's
// referenceDate and the requested `today` is a distinct, catchable error
// (AggregateDateMismatchError) — the property periods are baked for the
// RPC's reference date, so building them for another day would be silently
// wrong windows; the caller renders an explicit unavailable state instead.
// The chart adapter needs no date check: the monthly series is complete
// (all months, including future), so any period view derives from it
// exactly, as the oracle does from its own buckets.
import { canonicalPropertySlug } from "@/domains/property/propertyAliases";
import {
  ALL_TIME_START_DATE,
  displayCategory,
} from "./buildRentalPropertyPerformance";
import { EARLIEST_PORTFOLIO_YEAR } from "./buildRentalFinancialPerformance";
import { rentalReferenceDate } from "./rentalReferenceDate";

export const FINANCIAL_AGGREGATE_SCHEMA_VERSION = 1;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const PERIOD_KEYS = ["monthToDate", "yearToDate", "allTime"];
const CHART_PERIOD_TYPES = ["oneMonth", "sixMonths", "ytd", "year", "allTime"];

export class AggregateValidationError extends Error {
  constructor(message) {
    super(`Financial aggregate is invalid: ${message}`);
    this.name = "AggregateValidationError";
  }
}

export class AggregateDateMismatchError extends Error {
  constructor(referenceDate, today) {
    super(
      `Financial aggregate referenceDate ${referenceDate} does not match requested date ${today}; `
      + "the aggregate is stale for this date, refetch it.",
    );
    this.name = "AggregateDateMismatchError";
    this.referenceDate = referenceDate;
    this.today = today;
  }
}

function fail(message) {
  throw new AggregateValidationError(message);
}

// FR1 (P1.1): checked integer addition. Every accumulation in this file
// goes through safeAdd: two individually safe integers can sum past
// MAX_SAFE_INTEGER (MAX_SAFE_INTEGER + 2 rounds to an unsafe integer in a
// double), and a later subtraction can hide the loss (cancellation). A
// plain `+=` would silently keep the rounded value; safeAdd fails closed
// instead. Subtractions of two safe integers are always safe (the result
// stays inside [-MAX_SAFE_INTEGER, MAX_SAFE_INTEGER]), so only additions
// need the check.
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

function safeAdd(a, b, path) {
  const sum = BigInt(a) + BigInt(b);
  if (sum > MAX_SAFE_BIGINT || sum < MIN_SAFE_BIGINT) {
    fail(`${path} exceeds the safe-integer range: ${a} + ${b}`);
  }
  return Number(sum);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireRecord(value, path) {
  if (!isRecord(value)) fail(`${path} must be an object`);
  return value;
}

function requireCents(value, path) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    fail(`${path} must be a non-negative safe integer, got ${String(value)}`);
  }
  return value;
}

function requireCount(value, path) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    fail(`${path} must be a non-negative safe integer, got ${String(value)}`);
  }
  return value;
}

// FR1 (P1.1): setup cash inputs. Missing (null/undefined) reads as 0, as
// the oracle's `Number(...) || 0` does; anything present must be a safe
// non-negative integer — a fractional, negative, unsafe, or non-numeric
// setup value is malformed and fails closed instead of coercing.
function requireSetupCents(value, path) {
  if (value === null || value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    fail(`${path} must be a non-negative safe integer, got ${String(value)}`);
  }
  return value;
}

function requireDateString(value, path) {
  // A real calendar date, not just a YYYY-MM-DD shape: Date.parse rolls
  // "2026-02-30" over to March 2 instead of rejecting it, so verify the
  // components round-trip through UTC.
  if (typeof value !== "string" || !DATE_RE.test(value)) {
    fail(`${path} must be a YYYY-MM-DD date string, got ${String(value)}`);
  }
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year
    || parsed.getUTCMonth() !== month - 1
    || parsed.getUTCDate() !== day
  ) {
    fail(`${path} must be a valid calendar date, got ${String(value)}`);
  }
  return value;
}

function requirePeriod(record, path) {
  requireRecord(record, path);
  return {
    incomeCents: requireCents(record.incomeCents, `${path}.incomeCents`),
    operatingExpensesCents: requireCents(record.operatingExpensesCents, `${path}.operatingExpensesCents`),
    propertyTaxCents: requireCents(record.propertyTaxCents, `${path}.propertyTaxCents`),
    capitalImprovementsCents: requireCents(record.capitalImprovementsCents, `${path}.capitalImprovementsCents`),
  };
}

function requireCategoryList(value, path) {
  if (!Array.isArray(value)) fail(`${path} must be an array`);
  const seen = new Set();
  for (const entry of value) {
    requireRecord(entry, `${path} entry`);
    if (typeof entry.category !== "string" || entry.category.length === 0) {
      fail(`${path} entry.category must be a non-empty string`);
    }
    if (seen.has(entry.category)) fail(`${path} has duplicate category ${entry.category}`);
    seen.add(entry.category);
    requireCents(entry.cents, `${path}[${entry.category}].cents`);
    // FR2 (P1.2): firstSeen is SQL provenance, not decoration — the id of
    // the first event (in exact legacy order) for this (raw slug,
    // category, kind, period). The adapter sorts full ties by it, so a
    // missing or non-string value is a malformed aggregate, never a
    // default: there is no correct default ordering to fall back to.
    if (typeof entry.firstSeen !== "string" || entry.firstSeen.length === 0) {
      fail(`${path}[${entry.category}].firstSeen must be a non-empty string`);
    }
    if (Object.keys(entry).some((key) => key !== "category" && key !== "cents" && key !== "firstSeen")) {
      fail(`${path}[${entry.category}] has unexpected keys`);
    }
  }
  return value;
}

function requireCategoryMap(value, path) {
  requireRecord(value, path);
  for (const key of PERIOD_KEYS) {
    if (!Object.hasOwn(value, key)) fail(`${path} is missing ${key}`);
    requireCategoryList(value[key], `${path}.${key}`);
  }
  return value;
}

// Validates the aggregate contract and returns it unchanged. Throws
// AggregateValidationError on any violation — never a partial result.
export function validateFinancialAggregates(aggregate) {
  requireRecord(aggregate, "aggregate");
  if (aggregate.schemaVersion !== FINANCIAL_AGGREGATE_SCHEMA_VERSION) {
    fail(`schemaVersion must be ${FINANCIAL_AGGREGATE_SCHEMA_VERSION}, got ${String(aggregate.schemaVersion)}`);
  }
  requireDateString(aggregate.referenceDate, "referenceDate");
  requireCount(aggregate.totalEventCount, "totalEventCount");
  if (!Array.isArray(aggregate.portfolioMonths)) fail("portfolioMonths must be an array");
  const monthKeys = new Set();
  for (const month of aggregate.portfolioMonths) {
    requireRecord(month, "portfolioMonths entry");
    if (typeof month.monthKey !== "string" || !MONTH_RE.test(month.monthKey)) {
      fail(`portfolioMonths entry.monthKey must be a YYYY-MM string, got ${String(month.monthKey)}`);
    }
    if (monthKeys.has(month.monthKey)) fail(`portfolioMonths has duplicate month ${month.monthKey}`);
    monthKeys.add(month.monthKey);
    requireCents(month.collectedCents, `portfolioMonths[${month.monthKey}].collectedCents`);
    requireCents(month.expensesCents, `portfolioMonths[${month.monthKey}].expensesCents`);
    requireCount(month.eligibleEventCount, `portfolioMonths[${month.monthKey}].eligibleEventCount`);
    // The RPC emits a month only when it holds >= 1 chart-eligible event.
    if (month.eligibleEventCount < 1) {
      fail(`portfolioMonths[${month.monthKey}].eligibleEventCount must be positive, got ${month.eligibleEventCount}`);
    }
  }
  if (!Array.isArray(aggregate.propertyGroups)) fail("propertyGroups must be an array");
  let groupedEventCount = 0;
  // FR1 (P1.1): rawPropertyId must be unique across groups — including a
  // second null group (the SQL groups by raw_property_id with NULL
  // distinct, so a duplicate can only arrive in a malformed payload, but
  // two null groups would silently double-merge in the adapter).
  const seenRawPropertyIds = new Set();
  for (const group of aggregate.propertyGroups) {
    requireRecord(group, "propertyGroups entry");
    if (!(group.rawPropertyId === null
      || (typeof group.rawPropertyId === "string" && group.rawPropertyId.length > 0))) {
      fail("propertyGroups entry.rawPropertyId must be null or a non-empty string");
    }
    const rawKey = group.rawPropertyId === null ? "\0null" : group.rawPropertyId;
    if (seenRawPropertyIds.has(rawKey)) {
      fail(`propertyGroups has duplicate rawPropertyId ${String(group.rawPropertyId)}`);
    }
    seenRawPropertyIds.add(rawKey);
    groupedEventCount = safeAdd(
      groupedEventCount,
      requireCount(group.eventCount, "propertyGroups entry.eventCount"),
      "propertyGroups eventCount total",
    );
    // The RPC emits a group only when it holds >= 1 eligible event.
    if (group.eventCount < 1) {
      fail(`propertyGroups entry.eventCount must be positive, got ${group.eventCount}`);
    }
    requireCents(group.capitalImprovementsCents, "propertyGroups entry.capitalImprovementsCents");
    requireRecord(group.periods, "propertyGroups entry.periods");
    for (const key of PERIOD_KEYS) {
      if (!Object.hasOwn(group.periods, key)) fail(`propertyGroups entry.periods is missing ${key}`);
      requirePeriod(group.periods[key], `propertyGroups entry.periods.${key}`);
    }
    requireCategoryMap(group.expenseCategories, "propertyGroups entry.expenseCategories");
    requireCategoryMap(group.capitalCategories, "propertyGroups entry.capitalCategories");
  }
  const pre2014 = requireRecord(aggregate.pre2014, "pre2014");
  requireCount(pre2014.eventCount, "pre2014.eventCount");
  requireCents(pre2014.incomeCents, "pre2014.incomeCents");
  requireCents(pre2014.operatingExpensesCents, "pre2014.operatingExpensesCents");
  requireCents(pre2014.propertyTaxCents, "pre2014.propertyTaxCents");
  requireCents(pre2014.capitalImprovementsCents, "pre2014.capitalImprovementsCents");
  const diagnostics = requireRecord(aggregate.diagnostics, "diagnostics");
  requireCount(diagnostics.ineligibleEventCount, "diagnostics.ineligibleEventCount");
  requireCount(diagnostics.setupEchoEventCount, "diagnostics.setupEchoEventCount");
  requireCount(diagnostics.excludedAcquisitionEventCount, "diagnostics.excludedAcquisitionEventCount");
  requireCents(diagnostics.excludedAcquisitionCents, "diagnostics.excludedAcquisitionCents");
  // Provenance: every event is in exactly one disposition (eligible in one
  // raw group, echo, excluded acquisition, or ineligible), so the counts
  // must reconcile exactly with the total. Checked addition (FR1 P1.1):
  // the reconciliation itself is a sum that must not overflow.
  const accounted = safeAdd(
    safeAdd(
      safeAdd(groupedEventCount, diagnostics.ineligibleEventCount, "event count reconciliation"),
      diagnostics.setupEchoEventCount,
      "event count reconciliation",
    ),
    diagnostics.excludedAcquisitionEventCount,
    "event count reconciliation",
  );
  if (accounted !== aggregate.totalEventCount) {
    fail(
      `event counts do not reconcile: grouped ${groupedEventCount} + ineligible `
      + `${diagnostics.ineligibleEventCount} + echo ${diagnostics.setupEchoEventCount} + excluded `
      + `${diagnostics.excludedAcquisitionEventCount} = ${accounted}, totalEventCount ${aggregate.totalEventCount}`,
    );
  }
  return aggregate;
}

function monthsInRange(startYear, startMonth, count) {
  const keys = [];
  for (let offset = 0; offset < count; offset += 1) {
    const date = new Date(Date.UTC(startYear, startMonth - 1 + offset, 1));
    keys.push(`${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  return keys;
}

function emptyBucket() {
  return { collectedCents: 0, expensesCents: 0 };
}

// Chart model from the aggregate's monthly series. Returns the exact shape
// buildRentalFinancialPerformance returns, for any period — period
// switching needs no network, the series is complete.
export function buildFinancialPerformanceFromAggregates(
  aggregate,
  { today = rentalReferenceDate(), period = { type: "sixMonths" } } = {},
) {
  validateFinancialAggregates(aggregate);
  const byMonth = new Map(aggregate.portfolioMonths.map((month) => [
    month.monthKey,
    { collectedCents: month.collectedCents, expensesCents: month.expensesCents },
  ]));
  const availableYears = Object.freeze(
    [...new Set([...byMonth.keys()].map((key) => Number(key.slice(0, 4))))].sort((a, b) => a - b),
  );
  const [todayYear, todayMonth] = String(today).slice(0, 7).split("-").map(Number);
  const periodType = CHART_PERIOD_TYPES.includes(period?.type) ? period.type : "sixMonths";
  let granularity = "monthly";
  let keys = [];
  if (periodType === "oneMonth") {
    keys = monthsInRange(todayYear, todayMonth, 1);
  } else if (periodType === "sixMonths") {
    keys = monthsInRange(todayYear, todayMonth - 5, 6);
  } else if (periodType === "ytd") {
    keys = monthsInRange(todayYear, 1, todayMonth);
  } else if (periodType === "year") {
    const year = Number.isInteger(period.year) ? period.year : todayYear;
    keys = monthsInRange(year, 1, 12);
  } else if (periodType === "allTime") {
    granularity = "yearly";
    const earliestWithData = availableYears.length > 0 ? availableYears[0] : todayYear;
    const earliest = Math.max(EARLIEST_PORTFOLIO_YEAR, earliestWithData);
    for (let year = earliest; year <= todayYear; year += 1) keys.push(String(year));
  }
  const seriesPoint = (key, bucket) => {
    const b = bucket || emptyBucket();
    return Object.freeze({
      key,
      collectedCents: b.collectedCents,
      expensesCents: b.expensesCents,
      netCents: b.collectedCents - b.expensesCents,
    });
  };
  const series = Object.freeze(keys.map((key) => {
    if (granularity === "yearly") {
      const yearBucket = monthsInRange(Number(key), 1, 12).reduce((acc, monthKey) => {
        const b = byMonth.get(monthKey) || emptyBucket();
        return {
          collectedCents: safeAdd(acc.collectedCents, b.collectedCents, `chart year ${key} collectedCents`),
          expensesCents: safeAdd(acc.expensesCents, b.expensesCents, `chart year ${key} expensesCents`),
        };
      }, emptyBucket());
      return seriesPoint(key, yearBucket);
    }
    return seriesPoint(key, byMonth.get(key));
  }));
  const totals = series.reduce((acc, point) => Object.freeze({
    collectedCents: safeAdd(acc.collectedCents, point.collectedCents, "chart totals collectedCents"),
    expensesCents: safeAdd(acc.expensesCents, point.expensesCents, "chart totals expensesCents"),
    netCents: safeAdd(acc.netCents, point.netCents, "chart totals netCents"),
  }), { collectedCents: 0, expensesCents: 0, netCents: 0 });
  return Object.freeze({
    basis: "cash",
    granularity,
    periodType,
    series,
    totals: Object.freeze(totals),
    availableYears,
  });
}

function emptyPeriod() {
  return {
    incomeCents: 0,
    operatingExpensesCents: 0,
    profitCents: 0,
    propertyTaxCents: 0,
    capitalImprovementsCents: 0,
  };
}

function emptyPropertyAccumulator({ propertyId, unitId, label }) {
  return {
    propertyId,
    unitId,
    label,
    hasSetup: false,
    setupCashCents: 0,
    periods: { monthToDate: emptyPeriod(), yearToDate: emptyPeriod(), allTime: emptyPeriod() },
    capitalImprovementsCents: 0,
    expenseCategories: { monthToDate: new Map(), yearToDate: new Map(), allTime: new Map() },
    capitalCategories: { monthToDate: new Map(), yearToDate: new Map(), allTime: new Map() },
    eventCount: 0,
  };
}

function sortedCategories(map) {
  // FR2 (P1.2): the order reproduces the oracle exactly — cents desc,
  // display label asc, then firstSeen asc (the id of the first event in
  // exact legacy order, from the SQL's per-category provenance). The
  // oracle sorts by (cents desc, label) with first-seen order for full
  // ties (stable sort over its insertion order, which is snapshot id
  // order); firstSeen IS that order, as a value. The FR1 raw-category
  // tie-break is removed: it agreed with the oracle only where the
  // fixture's ids happened to be raw-ascending, and reversed id order
  // produced a different list — not zero-tolerance parity. Two
  // categories can never share a firstSeen (one event has one category),
  // so the sort is total. firstSeen is used for ordering only and never
  // appears in the emitted entry: the output shape stays { category,
  // label, cents }, exactly as the oracle emits it.
  return [...map.entries()]
    .map(([category, { cents, firstSeen }]) => Object.freeze({ category, label: displayCategory(category), cents, firstSeen }))
    .sort((a, b) => b.cents - a.cents || a.label.localeCompare(b.label) || (a.firstSeen < b.firstSeen ? -1 : a.firstSeen > b.firstSeen ? 1 : 0))
    .map(({ category, label, cents }) => Object.freeze({ category, label, cents }));
}

function freezePeriod(period) {
  return Object.freeze({
    incomeCents: period.incomeCents,
    operatingExpensesCents: period.operatingExpensesCents,
    profitCents: period.incomeCents - period.operatingExpensesCents,
    propertyTaxCents: period.propertyTaxCents,
    capitalImprovementsCents: period.capitalImprovementsCents,
  });
}

function freezeAccumulator(accumulator) {
  const monthToDate = freezePeriod(accumulator.periods.monthToDate);
  const yearToDate = freezePeriod(accumulator.periods.yearToDate);
  const allTime = freezePeriod(accumulator.periods.allTime);
  return Object.freeze({
    propertyId: accumulator.propertyId,
    unitId: accumulator.unitId,
    label: accumulator.label,
    hasSetup: accumulator.hasSetup,
    setupIncomplete: !accumulator.hasSetup,
    monthToDate,
    yearToDate,
    allTime,
    // FR2 (P1.1): checked addition — setup cash plus capital improvements
    // is a derived sum of two individually safe integers, and it can pass
    // MAX_SAFE_INTEGER (MAX_SAFE_INTEGER + 2 rounds to an unsafe integer
    // in a double) before the portfolio guard ever sees it. safeAdd fails
    // closed instead of shipping a rounded investment total.
    investmentCents: safeAdd(accumulator.setupCashCents, accumulator.capitalImprovementsCents, "investmentCents"),
    setupCashCents: accumulator.setupCashCents,
    capitalImprovementsCents: accumulator.capitalImprovementsCents,
    expenseCategories: Object.freeze({
      monthToDate: Object.freeze(sortedCategories(accumulator.expenseCategories.monthToDate)),
      yearToDate: Object.freeze(sortedCategories(accumulator.expenseCategories.yearToDate)),
      allTime: Object.freeze(sortedCategories(accumulator.expenseCategories.allTime)),
    }),
    capitalCategories: Object.freeze({
      monthToDate: Object.freeze(sortedCategories(accumulator.capitalCategories.monthToDate)),
      yearToDate: Object.freeze(sortedCategories(accumulator.capitalCategories.yearToDate)),
      allTime: Object.freeze(sortedCategories(accumulator.capitalCategories.allTime)),
    }),
    eventCount: accumulator.eventCount,
  });
}

function sumPeriods(accumulators) {
  const total = { monthToDate: emptyPeriod(), yearToDate: emptyPeriod(), allTime: emptyPeriod() };
  for (const accumulator of accumulators) {
    for (const key of ["monthToDate", "yearToDate", "allTime"]) {
      total[key].incomeCents = safeAdd(total[key].incomeCents, accumulator.periods[key].incomeCents, `portfolio totals ${key} incomeCents`);
      total[key].operatingExpensesCents = safeAdd(total[key].operatingExpensesCents, accumulator.periods[key].operatingExpensesCents, `portfolio totals ${key} operatingExpensesCents`);
      total[key].propertyTaxCents = safeAdd(total[key].propertyTaxCents, accumulator.periods[key].propertyTaxCents, `portfolio totals ${key} propertyTaxCents`);
      total[key].capitalImprovementsCents = safeAdd(total[key].capitalImprovementsCents, accumulator.periods[key].capitalImprovementsCents, `portfolio totals ${key} capitalImprovementsCents`);
    }
  }
  return Object.freeze({
    monthToDate: freezePeriod(total.monthToDate),
    yearToDate: freezePeriod(total.yearToDate),
    allTime: freezePeriod(total.allTime),
  });
}

// Property model from the aggregate's raw property groups. Returns the exact
// shape buildRentalPropertyPerformance returns. The reference date is the
// aggregate's own date: the SQL baked the MTD/YTD/all-time windows for it,
// so a different `today` is a stale aggregate, not a re-windowable one.
export function buildPropertyPerformanceFromAggregates(
  aggregate,
  { units = [], propertyFinancialSetups = [], today = rentalReferenceDate() } = {},
) {
  validateFinancialAggregates(aggregate);
  const referenceDate = aggregate.referenceDate;
  if (String(today || "").slice(0, 10) !== referenceDate) {
    throw new AggregateDateMismatchError(referenceDate, String(today || "").slice(0, 10));
  }

  // Canonical property inventory: one accumulator per unit, keyed by the
  // canonical slug, first unit in array order wins — the same rule the
  // oracle uses (the projection returns units in label order).
  const unitByCanonicalSlug = new Map();
  const propertyAccumulators = new Map();
  for (const unit of Array.isArray(units) ? units : []) {
    if (!unit || !unit.property_id) continue;
    const canonical = canonicalPropertySlug(unit.property_id);
    if (!unitByCanonicalSlug.has(canonical)) unitByCanonicalSlug.set(canonical, unit);
    if (!propertyAccumulators.has(canonical)) {
      propertyAccumulators.set(canonical, emptyPropertyAccumulator({
        propertyId: canonical,
        unitId: unit.id || null,
        label: unit.label || canonical,
      }));
    }
  }

  // Setup cash, matched by canonical slug. A setup with no unit is ignored,
  // exactly as the oracle ignores it. FR1 (P1.1): setup inputs are validated
  // as safe non-negative integers and summed with checked addition — the
  // oracle's `Number(...) || 0` coercion is preserved untouched in the
  // oracle, but the adapter fails closed on a malformed setup row instead
  // of coercing it. Missing (null/undefined) values read as 0, as in the
  // oracle; a present non-integer, negative, or unsafe value throws.
  for (const setup of Array.isArray(propertyFinancialSetups) ? propertyFinancialSetups : []) {
    if (!setup || !setup.property_id) continue;
    const accumulator = propertyAccumulators.get(canonicalPropertySlug(setup.property_id));
    if (!accumulator) continue;
    const downPayment = requireSetupCents(setup.down_payment_cents, "setup down_payment_cents");
    const closingCosts = requireSetupCents(setup.closing_costs_cents, "setup closing_costs_cents");
    accumulator.hasSetup = true;
    accumulator.setupCashCents = safeAdd(
      safeAdd(accumulator.setupCashCents, downPayment, "setup cash"),
      closingCosts,
      "setup cash",
    );
  }

  const unassigned = emptyPropertyAccumulator({ propertyId: null, unitId: null, label: "Unassigned / unmatched" });
  const unmatchedSlugs = new Set();

  // Merge raw groups into house or unassigned accumulators. A raw group
  // whose canonical slug matches no unit lands in unassigned; its raw slug
  // (when non-null) is recorded as unmatched.
  for (const group of aggregate.propertyGroups) {
    const rawSlug = group.rawPropertyId ?? null;
    const canonical = rawSlug ? canonicalPropertySlug(rawSlug) : null;
    const accumulator = canonical && propertyAccumulators.get(canonical)
      ? propertyAccumulators.get(canonical)
      : unassigned;
    if (accumulator === unassigned && rawSlug) unmatchedSlugs.add(rawSlug);
    accumulator.eventCount = safeAdd(accumulator.eventCount, group.eventCount, "property eventCount");
    accumulator.capitalImprovementsCents = safeAdd(
      accumulator.capitalImprovementsCents,
      group.capitalImprovementsCents,
      "property capitalImprovementsCents",
    );
    for (const key of PERIOD_KEYS) {
      const period = group.periods[key];
      const target = accumulator.periods[key];
      target.incomeCents = safeAdd(target.incomeCents, period.incomeCents, `property ${key} incomeCents`);
      target.operatingExpensesCents = safeAdd(target.operatingExpensesCents, period.operatingExpensesCents, `property ${key} operatingExpensesCents`);
      target.propertyTaxCents = safeAdd(target.propertyTaxCents, period.propertyTaxCents, `property ${key} propertyTaxCents`);
      target.capitalImprovementsCents = safeAdd(target.capitalImprovementsCents, period.capitalImprovementsCents, `property ${key} capitalImprovementsCents`);
    }
    for (const key of PERIOD_KEYS) {
      for (const entry of group.expenseCategories[key]) {
        const map = accumulator.expenseCategories[key];
        // FR2 (P1.2): the merged firstSeen is the minimum across the
        // merged raw groups (alias slugs merge into one house, so the
        // first event for a category may live under either slug). A
        // category's firstSeen is the id of its first event in exact
        // legacy order; the minimum across groups is the house's first.
        const prev = map.get(entry.category);
        map.set(entry.category, {
          cents: safeAdd(prev?.cents ?? 0, entry.cents, `expense category ${entry.category}`),
          firstSeen: prev && prev.firstSeen < entry.firstSeen ? prev.firstSeen : entry.firstSeen,
        });
      }
      for (const entry of group.capitalCategories[key]) {
        const map = accumulator.capitalCategories[key];
        const prev = map.get(entry.category);
        map.set(entry.category, {
          cents: safeAdd(prev?.cents ?? 0, entry.cents, `capital category ${entry.category}`),
          firstSeen: prev && prev.firstSeen < entry.firstSeen ? prev.firstSeen : entry.firstSeen,
        });
      }
    }
  }

  const properties = [...propertyAccumulators.values()]
    .map((accumulator) => freezeAccumulator(accumulator))
    .sort((a, b) => a.label.localeCompare(b.label, "en-US"));
  const frozenUnassigned = freezeAccumulator(unassigned);
  const houseAccumulators = [...propertyAccumulators.values()];
  const portfolioTotals = sumPeriods(houseAccumulators);
  const portfolioInvestmentCents = houseAccumulators.reduce(
    (sum, accumulator) => safeAdd(
      safeAdd(sum, accumulator.setupCashCents, "portfolio investmentCents"),
      accumulator.capitalImprovementsCents,
      "portfolio investmentCents",
    ),
    0,
  );
  const pre2014 = aggregate.pre2014;

  return Object.freeze({
    referenceDate,
    allTimeStart: ALL_TIME_START_DATE,
    properties: Object.freeze(properties),
    portfolioTotals: Object.freeze({
      ...portfolioTotals,
      investmentCents: portfolioInvestmentCents,
    }),
    unassigned: Object.freeze({
      ...frozenUnassigned,
      unmatchedSlugs: Object.freeze([...unmatchedSlugs].sort((a, b) => a.localeCompare(b, "en-US"))),
    }),
    pre2014: Object.freeze({
      eventCount: pre2014.eventCount,
      incomeCents: pre2014.incomeCents,
      operatingExpensesCents: pre2014.operatingExpensesCents,
      propertyTaxCents: pre2014.propertyTaxCents,
      capitalImprovementsCents: pre2014.capitalImprovementsCents,
      profitCents: pre2014.incomeCents - pre2014.operatingExpensesCents,
    }),
    diagnostics: Object.freeze({
      ineligibleEventCount: aggregate.diagnostics.ineligibleEventCount,
      setupEchoEventCount: aggregate.diagnostics.setupEchoEventCount,
      excludedAcquisitionEventCount: aggregate.diagnostics.excludedAcquisitionEventCount,
      excludedAcquisitionCents: aggregate.diagnostics.excludedAcquisitionCents,
    }),
  });
}
