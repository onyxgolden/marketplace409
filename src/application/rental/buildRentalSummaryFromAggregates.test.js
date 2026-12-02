// Adapter unit tests for the Slice 2B aggregate contract.
//
// These tests exercise the JS adapter against hand-built aggregate fixtures
// (no database): validation/fail-closed behaviour, chart derivation, and the
// property merge. The real-PG parity suite
// (buildRentalSummaryFromAggregates.parity.test.js) proves the RPC and the
// oracle builders agree on a synthetic snapshot; these tests prove the
// adapter's own rules (aliases, unassigned, date mismatch, overflow) hold
// even before any SQL runs.
//
// Fixture coherence: the Decker house's groups are a subset of the chart
// months (2013-12 income 100000 + 2026 income 230000 = allTime 330000; YTD
// income 230000 equals the chart's allTime collected, which excludes the
// pre-2014 month; the 2027-01 chart income 70000 is the unmatched slug's
// future event). The fixture is a merge/validation fixture, not a
// cross-consistent aggregate — the parity suite proves cross-consistency
// against the real SQL.
import { describe, expect, it } from "vitest";
import {
  AggregateDateMismatchError,
  AggregateValidationError,
  FINANCIAL_AGGREGATE_SCHEMA_VERSION,
  buildFinancialPerformanceFromAggregates,
  buildPropertyPerformanceFromAggregates,
  validateFinancialAggregates,
} from "./buildRentalSummaryFromAggregates";
import { buildRentalFinancialPerformance } from "./buildRentalFinancialPerformance";

const REFERENCE_DATE = "2026-12-02";

// Provenance: groups 7 + 2 + 1 + 2 = 12, diagnostics 5 + 1 + 1 = 7, total 19.
function validAggregate(overrides = {}) {
  return {
    schemaVersion: 1,
    referenceDate: REFERENCE_DATE,
    totalEventCount: 19,
    portfolioMonths: [
      { monthKey: "2013-12", collectedCents: 100000, expensesCents: 20000, eligibleEventCount: 2 },
      { monthKey: "2026-02", collectedCents: 50000, expensesCents: 10000, eligibleEventCount: 1 },
      { monthKey: "2026-11", collectedCents: 150000, expensesCents: 40000, eligibleEventCount: 2 },
      { monthKey: "2026-12", collectedCents: 30000, expensesCents: 5000, eligibleEventCount: 1 },
      { monthKey: "2027-01", collectedCents: 70000, expensesCents: 0, eligibleEventCount: 1 },
    ],
    propertyGroups: [
      {
        rawPropertyId: "1900-west-decker",
        eventCount: 7,
        capitalImprovementsCents: 120000,
        periods: {
          monthToDate: { incomeCents: 30000, operatingExpensesCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 },
          yearToDate: { incomeCents: 230000, operatingExpensesCents: 50000, propertyTaxCents: 5000, capitalImprovementsCents: 120000 },
          allTime: { incomeCents: 330000, operatingExpensesCents: 70000, propertyTaxCents: 5000, capitalImprovementsCents: 120000 },
        },
        expenseCategories: {
          monthToDate: [],
          yearToDate: [
            { category: "repairs_maintenance", cents: 45000, firstSeen: "evt-cat-01" },
            { category: "property_tax", cents: 5000, firstSeen: "evt-cat-02" },
          ],
          allTime: [
            { category: "repairs_maintenance", cents: 65000, firstSeen: "evt-cat-01" },
            { category: "property_tax", cents: 5000, firstSeen: "evt-cat-02" },
          ],
        },
        capitalCategories: {
          monthToDate: [],
          yearToDate: [{ category: "capital_improvement", cents: 120000, firstSeen: "evt-cat-03" }],
          allTime: [{ category: "capital_improvement", cents: 120000, firstSeen: "evt-cat-03" }],
        },
      },
      {
        rawPropertyId: "1900-w-decker",
        eventCount: 2,
        capitalImprovementsCents: 0,
        periods: {
          monthToDate: { incomeCents: 0, operatingExpensesCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 },
          yearToDate: { incomeCents: 0, operatingExpensesCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 },
          allTime: { incomeCents: 0, operatingExpensesCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 },
        },
        expenseCategories: { monthToDate: [], yearToDate: [], allTime: [] },
        capitalCategories: { monthToDate: [], yearToDate: [], allTime: [] },
      },
      {
        rawPropertyId: "some-unknown-slug",
        eventCount: 1,
        capitalImprovementsCents: 0,
        periods: {
          monthToDate: { incomeCents: 0, operatingExpensesCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 },
          yearToDate: { incomeCents: 0, operatingExpensesCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 },
          allTime: { incomeCents: 70000, operatingExpensesCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 },
        },
        expenseCategories: { monthToDate: [], yearToDate: [], allTime: [] },
        capitalCategories: { monthToDate: [], yearToDate: [], allTime: [] },
      },
      {
        rawPropertyId: null,
        eventCount: 2,
        capitalImprovementsCents: 0,
        periods: {
          monthToDate: { incomeCents: 0, operatingExpensesCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 },
          yearToDate: { incomeCents: 0, operatingExpensesCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 },
          allTime: { incomeCents: 0, operatingExpensesCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 },
        },
        expenseCategories: { monthToDate: [], yearToDate: [], allTime: [] },
        capitalCategories: { monthToDate: [], yearToDate: [], allTime: [] },
      },
    ],
    pre2014: { eventCount: 2, incomeCents: 100000, operatingExpensesCents: 20000, propertyTaxCents: 0, capitalImprovementsCents: 0 },
    diagnostics: {
      ineligibleEventCount: 5,
      setupEchoEventCount: 1,
      excludedAcquisitionEventCount: 1,
      excludedAcquisitionCents: 250000,
    },
    ...overrides,
  };
}

function units() {
  return [
    { id: "unit_1", property_id: "1900-w-decker", label: "1900 W Decker", status: "occupied" },
    { id: "unit_2", property_id: "1218-wagner", label: "1218 Wagner", status: "occupied" },
  ];
}

describe("validateFinancialAggregates", () => {
  it("accepts a well-formed v1 aggregate and returns it unchanged", () => {
    const aggregate = validAggregate();
    expect(validateFinancialAggregates(aggregate)).toBe(aggregate);
    expect(FINANCIAL_AGGREGATE_SCHEMA_VERSION).toBe(1);
  });

  it("rejects non-objects, unknown versions, and missing fields — never reads a missing field as zero", () => {
    expect(() => validateFinancialAggregates(null)).toThrow(AggregateValidationError);
    expect(() => validateFinancialAggregates("nope")).toThrow(AggregateValidationError);
    expect(() => validateFinancialAggregates(validAggregate({ schemaVersion: 2 }))).toThrow(AggregateValidationError);
    expect(() => validateFinancialAggregates(validAggregate({ schemaVersion: "1" }))).toThrow(AggregateValidationError);
    const missing = validAggregate();
    delete missing.diagnostics;
    expect(() => validateFinancialAggregates(missing)).toThrow(AggregateValidationError);
    const missingMonths = validAggregate();
    delete missingMonths.portfolioMonths;
    expect(() => validateFinancialAggregates(missingMonths)).toThrow(AggregateValidationError);
  });

  it("rejects a broken provenance invariant instead of silently dropping events", () => {
    // 7 + 2 + 1 + 2 group events + 5 ineligible + 1 echo + 1 excluded = 19.
    expect(() => validateFinancialAggregates(validAggregate({ totalEventCount: 18 }))).toThrow(AggregateValidationError);
    expect(() => validateFinancialAggregates(validAggregate({ totalEventCount: 20 }))).toThrow(AggregateValidationError);
    expect(validateFinancialAggregates(validAggregate()).totalEventCount).toBe(19);
  });

  it("rejects non-integer, negative, or unsafe-integer cents (fail closed on overflow)", () => {
    const bad = validAggregate();
    bad.portfolioMonths[0].collectedCents = 9007199254740992; // 2^53 — not a safe integer
    expect(() => validateFinancialAggregates(bad)).toThrow(AggregateValidationError);
    const fractional = validAggregate();
    fractional.portfolioMonths[0].collectedCents = 100.5;
    expect(() => validateFinancialAggregates(fractional)).toThrow(AggregateValidationError);
    const negative = validAggregate();
    negative.portfolioMonths[0].collectedCents = -1;
    expect(() => validateFinancialAggregates(negative)).toThrow(AggregateValidationError);
  });

  it("rejects a malformed reference date and a bad month key", () => {
    expect(() => validateFinancialAggregates(validAggregate({ referenceDate: "2026/12/02" }))).toThrow(AggregateValidationError);
    const bad = validAggregate();
    bad.portfolioMonths[0].monthKey = "2026-13";
    expect(() => validateFinancialAggregates(bad)).toThrow(AggregateValidationError);
  });
});

describe("buildFinancialPerformanceFromAggregates — chart derivation", () => {
  // The equivalent raw events for the oracle: one income + one expense per
  // month carrying that month's totals (the chart builder only ever sees
  // monthly buckets, so this is the exact oracle input for the same series).
  const oracleEvents = [
    { status: "active", is_deleted: false, business_scope: "business", event_date: "2013-12-15", amount: "1000.00", transaction_kind: "income", source_system: "rentec", property_id: "1900-w-decker" },
    { status: "active", is_deleted: false, business_scope: "business", event_date: "2013-12-15", amount: "200.00", transaction_kind: "expense", source_system: "rentec", property_id: "1900-w-decker" },
    { status: "active", is_deleted: false, business_scope: "business", event_date: "2026-02-10", amount: "500.00", transaction_kind: "income", source_system: "rentec", property_id: "1900-w-decker" },
    { status: "active", is_deleted: false, business_scope: "business", event_date: "2026-02-10", amount: "100.00", transaction_kind: "expense", source_system: "rentec", property_id: "1900-w-decker" },
    { status: "active", is_deleted: false, business_scope: "business", event_date: "2026-11-05", amount: "1500.00", transaction_kind: "income", source_system: "rentec", property_id: "1900-w-decker" },
    { status: "active", is_deleted: false, business_scope: "business", event_date: "2026-11-05", amount: "400.00", transaction_kind: "expense", source_system: "rentec", property_id: "1900-w-decker" },
    { status: "active", is_deleted: false, business_scope: "business", event_date: "2026-12-01", amount: "300.00", transaction_kind: "income", source_system: "rentec", property_id: "1900-w-decker" },
    { status: "active", is_deleted: false, business_scope: "business", event_date: "2026-12-01", amount: "50.00", transaction_kind: "expense", source_system: "rentec", property_id: "1900-w-decker" },
    { status: "active", is_deleted: false, business_scope: "business", event_date: "2027-01-10", amount: "700.00", transaction_kind: "income", source_system: "rentec", property_id: "1900-w-decker" },
  ];

  it("matches the oracle exactly for every period type and every year, including pre-2014 and future years", () => {
    const aggregate = validAggregate();
    const periods = [
      { type: "oneMonth" },
      { type: "sixMonths" },
      { type: "ytd" },
      { type: "year", year: 2026 },
      { type: "year", year: 2013 },
      { type: "year", year: 2027 },
      { type: "year", year: 2020 }, // a year with no data — all zeros
      { type: "allTime" },
    ];
    for (const period of periods) {
      const fromAggregate = buildFinancialPerformanceFromAggregates(aggregate, { period });
      const fromOracle = buildRentalFinancialPerformance(oracleEvents, { today: REFERENCE_DATE, period });
      expect(fromAggregate).toEqual(fromOracle);
    }
  });

  it("retains the period keys, zero-fills gaps, and exposes availableYears for period switching without a network round trip", () => {
    const aggregate = validAggregate();
    const six = buildFinancialPerformanceFromAggregates(aggregate, { period: { type: "sixMonths" } });
    expect(six.series.map((point) => point.key)).toEqual(["2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"]);
    expect(six.series[0]).toEqual({ key: "2026-07", collectedCents: 0, expensesCents: 0, netCents: 0 });
    expect(six.availableYears).toEqual([2013, 2026, 2027]);
    expect(six.totals).toEqual({ collectedCents: 180000, expensesCents: 45000, netCents: 135000 });
    // allTime excludes the pre-2014 month from its totals (the oracle's
    // yearly series starts at 2014) and the future year from its series
    // (keys run to todayYear only).
    const allTime = buildFinancialPerformanceFromAggregates(aggregate, { period: { type: "allTime" } });
    expect(allTime.series.map((point) => point.key)).toEqual(["2014", "2015", "2016", "2017", "2018", "2019", "2020", "2021", "2022", "2023", "2024", "2025", "2026"]);
    expect(allTime.totals).toEqual({ collectedCents: 230000, expensesCents: 55000, netCents: 175000 });
  });

  it("needs no date check: the monthly series is complete for any reference date", () => {
    const aggregate = validAggregate();
    expect(() => buildFinancialPerformanceFromAggregates(aggregate, { period: { type: "sixMonths" } })).not.toThrow();
  });
});

describe("buildPropertyPerformanceFromAggregates — property merge", () => {
  it("merges alias raw slugs into the first unit of the canonical house, in label order", () => {
    const result = buildPropertyPerformanceFromAggregates(validAggregate(), {
      units: units(),
      propertyFinancialSetups: [],
      today: REFERENCE_DATE,
    });
    expect(result.properties).toHaveLength(2);
    const decker = result.properties.find((row) => row.propertyId === "1900-w-decker");
    expect(decker.unitId).toBe("unit_1");
    expect(decker.eventCount).toBe(9); // 7 + 2 zero-amount events under the alias slug
    expect(decker.allTime).toEqual({
      incomeCents: 330000,
      operatingExpensesCents: 70000,
      profitCents: 260000,
      propertyTaxCents: 5000,
      capitalImprovementsCents: 120000,
    });
    expect(decker.expenseCategories.allTime).toEqual([
      { category: "repairs_maintenance", label: "Repairs Maintenance", cents: 65000 },
      { category: "property_tax", label: "Property Tax", cents: 5000 },
    ]);
    expect(decker.capitalCategories.allTime).toEqual([
      { category: "capital_improvement", label: "Capital Improvement", cents: 120000 },
    ]);
    // The second house has no events: $0 rows, still listed.
    const wagner = result.properties.find((row) => row.propertyId === "1218-wagner");
    expect(wagner.allTime.incomeCents).toBe(0);
    expect(wagner.eventCount).toBe(0);
  });

  it("puts unmatched raw slugs and null slugs in the Unassigned bucket, separately from house-only portfolio totals", () => {
    const result = buildPropertyPerformanceFromAggregates(validAggregate(), {
      units: units(),
      propertyFinancialSetups: [],
      today: REFERENCE_DATE,
    });
    expect(result.unassigned.eventCount).toBe(3);
    expect(result.unassigned.unmatchedSlugs).toEqual(["some-unknown-slug"]);
    // The null slug counts in unassigned but is never listed as unmatched.
    expect(result.unassigned.unmatchedSlugs).not.toContain(null);
    expect(result.unassigned.allTime.incomeCents).toBe(70000);
    // Portfolio totals are house-only (unassigned excluded): the houses'
    // event counts sum to 9 and their allTime income to 330000.
    expect(result.properties.reduce((sum, row) => sum + row.eventCount, 0)).toBe(9);
    expect(result.portfolioTotals.allTime.incomeCents).toBe(330000);
  });

  it("sums setup down payment + closing costs and preserves setupIncomplete", () => {
    const result = buildPropertyPerformanceFromAggregates(validAggregate(), {
      units: units(),
      propertyFinancialSetups: [
        { property_id: "1900-west-decker", purchase_date: "2020-01-15", purchase_price_cents: 10000000, down_payment_cents: 2000000, closing_costs_cents: 150000 },
        { property_id: "1900-w-decker", purchase_date: "2020-01-15", purchase_price_cents: 10000000, down_payment_cents: 500000, closing_costs_cents: 50000 },
      ],
      today: REFERENCE_DATE,
    });
    const decker = result.properties.find((row) => row.propertyId === "1900-w-decker");
    expect(decker.setupCashCents).toBe(2700000);
    expect(decker.setupIncomplete).toBe(false);
    expect(decker.investmentCents).toBe(2700000 + 120000);
  });

  it("throws AggregateDateMismatchError when today is not the aggregate's reference date", () => {
    expect(() =>
      buildPropertyPerformanceFromAggregates(validAggregate(), {
        units: units(),
        propertyFinancialSetups: [],
        today: "2026-12-03",
      }),
    ).toThrow(AggregateDateMismatchError);
  });

  it("orders properties by label with localeCompare and reports the aggregate's diagnostics + pre2014", () => {
    const result = buildPropertyPerformanceFromAggregates(validAggregate(), {
      units: units(),
      propertyFinancialSetups: [],
      today: REFERENCE_DATE,
    });
    expect(result.properties.map((row) => row.label)).toEqual(["1218 Wagner", "1900 W Decker"]);
    expect(result.pre2014).toEqual({
      eventCount: 2,
      incomeCents: 100000,
      operatingExpensesCents: 20000,
      propertyTaxCents: 0,
      capitalImprovementsCents: 0,
      profitCents: 80000,
    });
    expect(result.diagnostics).toEqual({
      ineligibleEventCount: 5,
      setupEchoEventCount: 1,
      excludedAcquisitionEventCount: 1,
      excludedAcquisitionCents: 250000,
    });
  });
});

// FR1 (P1.1 + P1.2) — checked arithmetic, strict validation, deterministic
// category ordering. These tests prove the adapter fails closed on
// overflow instead of silently rounding, even when a later subtraction
// would have hidden the loss.
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

function emptyPeriods(incomeCents = 0) {
  const period = { incomeCents, operatingExpensesCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 };
  return {
    monthToDate: { ...period },
    yearToDate: { ...period },
    allTime: { ...period },
  };
}

function emptyCategories() {
  return { monthToDate: [], yearToDate: [], allTime: [] };
}

function boundaryGroup(rawPropertyId, eventCount, periods) {
  return {
    rawPropertyId,
    eventCount,
    capitalImprovementsCents: 0,
    periods,
    expenseCategories: emptyCategories(),
    capitalCategories: emptyCategories(),
  };
}

// A minimal valid aggregate: groups carry the event counts, months carry
// the chart series; diagnostics are zero so the provenance invariant is
// total == sum(group eventCounts).
function boundaryAggregate({ months = [], groups = [] }) {
  return {
    schemaVersion: 1,
    referenceDate: REFERENCE_DATE,
    totalEventCount: groups.reduce((sum, group) => sum + group.eventCount, 0),
    portfolioMonths: months,
    propertyGroups: groups,
    pre2014: { eventCount: 0, incomeCents: 0, operatingExpensesCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 },
    diagnostics: { ineligibleEventCount: 0, setupEchoEventCount: 0, excludedAcquisitionEventCount: 0, excludedAcquisitionCents: 0 },
  };
}

describe("validateFinancialAggregates — FR1 checked arithmetic and validation", () => {
  it("accepts exactly MAX_SAFE_INTEGER cents and rejects MAX_SAFE_INTEGER + 1 (boundary exact max / max+1)", () => {
    const atMax = validAggregate();
    atMax.portfolioMonths[0].collectedCents = MAX_SAFE;
    expect(() => validateFinancialAggregates(atMax)).not.toThrow();
    const overMax = validAggregate();
    overMax.portfolioMonths[0].collectedCents = MAX_SAFE + 1;
    expect(() => validateFinancialAggregates(overMax)).toThrow(AggregateValidationError);
  });

  it("rejects duplicate rawPropertyId, including a second null group", () => {
    const duplicate = validAggregate();
    duplicate.propertyGroups.push(boundaryGroup("1900-west-decker", 1, emptyPeriods()));
    duplicate.totalEventCount += 1;
    expect(() => validateFinancialAggregates(duplicate)).toThrow(/duplicate rawPropertyId/);
    const duplicateNull = validAggregate();
    duplicateNull.propertyGroups.push(boundaryGroup(null, 1, emptyPeriods()));
    duplicateNull.totalEventCount += 1;
    expect(() => validateFinancialAggregates(duplicateNull)).toThrow(/duplicate rawPropertyId/);
  });

  it("rejects a zero-event property group and a zero-eligible month (groups are emitted only with >= 1 event)", () => {
    const zeroGroup = validAggregate();
    zeroGroup.propertyGroups[0].eventCount = 0;
    zeroGroup.totalEventCount -= 7;
    expect(() => validateFinancialAggregates(zeroGroup)).toThrow(/must be positive/);
    const zeroMonth = validAggregate();
    zeroMonth.portfolioMonths[0].eligibleEventCount = 0;
    expect(() => validateFinancialAggregates(zeroMonth)).toThrow(/must be positive/);
  });

  it("rejects non-calendar dates (2026-02-30 rolls over in Date.parse; 2026-02-29 is not a leap day) and accepts real leap days", () => {
    expect(() => validateFinancialAggregates(validAggregate({ referenceDate: "2026-02-30" }))).toThrow(/valid calendar date/);
    expect(() => validateFinancialAggregates(validAggregate({ referenceDate: "2026-02-29" }))).toThrow(/valid calendar date/);
    expect(() => validateFinancialAggregates(validAggregate({ referenceDate: "2024-02-29" }))).not.toThrow();
    expect(() => validateFinancialAggregates(validAggregate({ referenceDate: "2026-02-28" }))).not.toThrow();
  });

  it("rejects a group-count sum that overflows the safe range during reconciliation", () => {
    const overflow = boundaryAggregate({
      groups: [
        boundaryGroup("a-slug", MAX_SAFE, emptyPeriods()),
        boundaryGroup("b-slug", MAX_SAFE, emptyPeriods()),
      ],
    });
    // The grouped-eventCount sum itself overflows before reconciliation.
    expect(() => validateFinancialAggregates(overflow)).toThrow(AggregateValidationError);
  });
});

describe("checked accumulation — FR1 P1.1", () => {
  it("chart: two months summing past MAX_SAFE_INTEGER throw instead of rounding (cross-month, same year)", () => {
    const aggregate = boundaryAggregate({
      months: [
        { monthKey: "2026-01", collectedCents: MAX_SAFE, expensesCents: 0, eligibleEventCount: 1 },
        { monthKey: "2026-02", collectedCents: 2, expensesCents: 0, eligibleEventCount: 1 },
      ],
      groups: [boundaryGroup("a-slug", 2, emptyPeriods())],
    });
    expect(() =>
      buildFinancialPerformanceFromAggregates(aggregate, { period: { type: "year", year: 2026 } }),
    ).toThrow(AggregateValidationError);
  });

  it("chart: a later subtraction must not hide the loss — MAX_SAFE + 2 collected, 2 expenses still throws", () => {
    const aggregate = boundaryAggregate({
      months: [
        { monthKey: "2026-01", collectedCents: MAX_SAFE, expensesCents: 0, eligibleEventCount: 1 },
        { monthKey: "2026-02", collectedCents: 2, expensesCents: 2, eligibleEventCount: 1 },
      ],
      groups: [boundaryGroup("a-slug", 2, emptyPeriods())],
    });
    // Without checked addition the collected sum would round to 2^53 and
    // the net would come out 2 cents wrong (9007199254740990 instead of
    // 9007199254740991) while looking safe. The sum throws first.
    expect(() =>
      buildFinancialPerformanceFromAggregates(aggregate, { period: { type: "year", year: 2026 } }),
    ).toThrow(AggregateValidationError);
  });

  it("chart: two months in different years summing to exactly MAX_SAFE_INTEGER are accepted, exact (cross-year totals)", () => {
    const aggregate = boundaryAggregate({
      months: [
        { monthKey: "2025-06", collectedCents: MAX_SAFE - 2, expensesCents: 0, eligibleEventCount: 1 },
        { monthKey: "2026-06", collectedCents: 2, expensesCents: 0, eligibleEventCount: 1 },
      ],
      groups: [boundaryGroup("a-slug", 2, emptyPeriods())],
    });
    // allTime sums the yearly buckets (2025 + 2026) into the totals.
    const result = buildFinancialPerformanceFromAggregates(aggregate, { period: { type: "allTime" } });
    expect(result.totals.collectedCents).toBe(MAX_SAFE);
  });

  it("property: alias groups summing past MAX_SAFE_INTEGER throw (alias merge, cross-month windows)", () => {
    const periodsMax = emptyPeriods(MAX_SAFE);
    const periodsTwo = emptyPeriods(2);
    const aggregate = boundaryAggregate({
      months: [
        { monthKey: "2026-12", collectedCents: MAX_SAFE, expensesCents: 0, eligibleEventCount: 1 },
      ],
      groups: [
        boundaryGroup("1900-west-decker", 1, periodsMax),
        boundaryGroup("1900-w-decker", 1, periodsTwo),
      ],
    });
    expect(() =>
      buildPropertyPerformanceFromAggregates(aggregate, { units: units(), propertyFinancialSetups: [], today: REFERENCE_DATE }),
    ).toThrow(AggregateValidationError);
  });

  it("property: unassigned and category sums are checked too", () => {
    const aggregate = boundaryAggregate({
      months: [
        { monthKey: "2026-12", collectedCents: MAX_SAFE, expensesCents: 0, eligibleEventCount: 1 },
      ],
      groups: [
        boundaryGroup(null, 1, emptyPeriods(MAX_SAFE)),
        boundaryGroup("unknown-slug", 1, emptyPeriods(2)),
      ],
    });
    // Both groups land in Unassigned: the merge sum overflows.
    expect(() =>
      buildPropertyPerformanceFromAggregates(aggregate, { units: units(), propertyFinancialSetups: [], today: REFERENCE_DATE }),
    ).toThrow(AggregateValidationError);
  });

  it("property: two setups for one house summing past MAX_SAFE_INTEGER throw; fractional, negative, unsafe, or non-numeric setup values throw", () => {
    const aggregate = validAggregate();
    expect(() =>
      buildPropertyPerformanceFromAggregates(aggregate, {
        units: units(),
        propertyFinancialSetups: [
          { property_id: "1900-w-decker", down_payment_cents: MAX_SAFE, closing_costs_cents: 0 },
          { property_id: "1900-west-decker", down_payment_cents: 2, closing_costs_cents: 0 },
        ],
        today: REFERENCE_DATE,
      }),
    ).toThrow(AggregateValidationError);
    for (const bad of [100.5, -1, MAX_SAFE + 1, "100"]) {
      expect(() =>
        buildPropertyPerformanceFromAggregates(aggregate, {
          units: units(),
          propertyFinancialSetups: [{ property_id: "1900-w-decker", down_payment_cents: bad, closing_costs_cents: 0 }],
          today: REFERENCE_DATE,
        }),
      ).toThrow(AggregateValidationError);
    }
  });

  it("property: null setup values read as 0, as in the oracle", () => {
    const result = buildPropertyPerformanceFromAggregates(validAggregate(), {
      units: units(),
      propertyFinancialSetups: [{ property_id: "1900-w-decker", down_payment_cents: null, closing_costs_cents: undefined }],
      today: REFERENCE_DATE,
    });
    const decker = result.properties.find((row) => row.propertyId === "1900-w-decker");
    expect(decker.setupCashCents).toBe(0);
    expect(decker.hasSetup).toBe(true);
  });

  it("property: portfolio totals are checked across houses", () => {
    const aggregate = boundaryAggregate({
      months: [
        { monthKey: "2026-12", collectedCents: MAX_SAFE, expensesCents: 0, eligibleEventCount: 1 },
      ],
      groups: [
        boundaryGroup("1900-w-decker", 1, emptyPeriods(MAX_SAFE)),
        boundaryGroup("1218-wagner", 1, emptyPeriods(2)),
      ],
    });
    expect(() =>
      buildPropertyPerformanceFromAggregates(aggregate, { units: units(), propertyFinancialSetups: [], today: REFERENCE_DATE }),
    ).toThrow(AggregateValidationError);
  });

  it("property: investmentCents (setup cash + capital improvements) past MAX_SAFE_INTEGER throws at the house, never a rounded total — FR2 P1.1", () => {
    // The house setup is MAX_SAFE; its capital improvements are 2.
    // Without the checked addition the house's investmentCents would
    // round to 2^53 (9007199254740992) and ship as a successful total.
    const group = boundaryGroup("1900-w-decker", 1, emptyPeriods());
    group.capitalImprovementsCents = 2;
    const aggregate = boundaryAggregate({ groups: [group] });
    expect(() =>
      buildPropertyPerformanceFromAggregates(aggregate, {
        units: units(),
        propertyFinancialSetups: [{ property_id: "1900-w-decker", down_payment_cents: MAX_SAFE, closing_costs_cents: 0 }],
        today: REFERENCE_DATE,
      }),
    ).toThrow(/investmentCents exceeds/);
  });

  it("property: investmentCents exactly MAX_SAFE_INTEGER is accepted, exact — FR2 P1.1", () => {
    const group = boundaryGroup("1900-w-decker", 1, emptyPeriods());
    const aggregate = boundaryAggregate({ groups: [group] });
    const result = buildPropertyPerformanceFromAggregates(aggregate, {
      units: units(),
      propertyFinancialSetups: [{ property_id: "1900-w-decker", down_payment_cents: MAX_SAFE, closing_costs_cents: 0 }],
      today: REFERENCE_DATE,
    });
    const decker = result.properties.find((row) => row.propertyId === "1900-w-decker");
    expect(decker.investmentCents).toBe(MAX_SAFE);
    expect(decker.setupCashCents).toBe(MAX_SAFE);
  });

  it("property: investmentCents (MAX_SAFE - 2) + 2 is accepted, exact — FR2 P1.1", () => {
    const group = boundaryGroup("1900-w-decker", 1, emptyPeriods());
    group.capitalImprovementsCents = 2;
    const aggregate = boundaryAggregate({ groups: [group] });
    const result = buildPropertyPerformanceFromAggregates(aggregate, {
      units: units(),
      propertyFinancialSetups: [{ property_id: "1900-w-decker", down_payment_cents: MAX_SAFE - 2, closing_costs_cents: 0 }],
      today: REFERENCE_DATE,
    });
    const decker = result.properties.find((row) => row.propertyId === "1900-w-decker");
    expect(decker.investmentCents).toBe(MAX_SAFE);
  });

  it("property: a two-house portfolio whose investment totals overflow throws — FR2 P1.1", () => {
    // Each house is individually safe (setup MAX_SAFE, no capital on
    // house one; setup 2, no capital on house two) but the portfolio
    // investment sum is MAX_SAFE + 2 — the portfolio guard must throw
    // rather than ship a rounded total.
    const first = boundaryGroup("1900-w-decker", 1, emptyPeriods());
    const second = boundaryGroup("1218-wagner", 1, emptyPeriods());
    const aggregate = boundaryAggregate({ groups: [first, second] });
    expect(() =>
      buildPropertyPerformanceFromAggregates(aggregate, {
        units: units(),
        propertyFinancialSetups: [
          { property_id: "1900-w-decker", down_payment_cents: MAX_SAFE, closing_costs_cents: 0 },
          { property_id: "1218-wagner", down_payment_cents: 2, closing_costs_cents: 0 },
        ],
        today: REFERENCE_DATE,
      }),
    ).toThrow(/investmentCents exceeds/);
  });
});

describe("category ordering — FR2 P1.2 (firstSeen provenance)", () => {
  it("orders same-cents, same-label categories by firstSeen, regardless of input order or raw category", () => {
    const group = boundaryGroup("1900-w-decker", 1, emptyPeriods());
    // "repair" and "Repair" both display as "Repair"; same cents, so the
    // tie is broken by firstSeen — the id of the first event in exact
    // legacy order — never by the raw category and never by the input
    // array order. Here "repair" was first seen (evt-001 < evt-002), so
    // it sorts first even though "Repair" < "repair" as raw strings.
    const categories = [
      { category: "repair", cents: 5000, firstSeen: "evt-001" },
      { category: "Repair", cents: 5000, firstSeen: "evt-002" },
    ];
    const withCategories = (list) => {
      const aggregate = boundaryAggregate({ groups: [{ ...group, expenseCategories: { monthToDate: [], yearToDate: list, allTime: list } }] });
      // Provenance: the group has 1 event; the categories ride on it.
      return buildPropertyPerformanceFromAggregates(aggregate, { units: units(), propertyFinancialSetups: [], today: REFERENCE_DATE });
    };
    const forward = withCategories(categories);
    const reversed = withCategories([...categories].reverse());
    const expected = [
      { category: "repair", label: "Repair", cents: 5000 },
      { category: "Repair", label: "Repair", cents: 5000 },
    ];
    const deckerForward = forward.properties.find((row) => row.propertyId === "1900-w-decker");
    const deckerReversed = reversed.properties.find((row) => row.propertyId === "1900-w-decker");
    expect(deckerForward.expenseCategories.yearToDate).toEqual(expected);
    expect(deckerReversed.expenseCategories.yearToDate).toEqual(expected);
  });

  it("a swapped firstSeen swaps the order: the order follows the first event, not the raw category", () => {
    const group = boundaryGroup("1900-w-decker", 1, emptyPeriods());
    // Same pair, opposite provenance: "Repair" was first seen this time.
    const categories = [
      { category: "repair", cents: 5000, firstSeen: "evt-002" },
      { category: "Repair", cents: 5000, firstSeen: "evt-001" },
    ];
    const aggregate = boundaryAggregate({ groups: [{ ...group, expenseCategories: { monthToDate: [], yearToDate: categories, allTime: categories } }] });
    const result = buildPropertyPerformanceFromAggregates(aggregate, { units: units(), propertyFinancialSetups: [], today: REFERENCE_DATE });
    const decker = result.properties.find((row) => row.propertyId === "1900-w-decker");
    expect(decker.expenseCategories.yearToDate).toEqual([
      { category: "Repair", label: "Repair", cents: 5000 },
      { category: "repair", label: "Repair", cents: 5000 },
    ]);
  });

  it("an alias merge orders a same-label tie by the minimum firstSeen across groups", () => {
    const periods = emptyPeriods();
    // "repairs__maintenance" under the alias slug was first seen at
    // evt-001; "repairs_maintenance" under the canonical slug at evt-002.
    // Both display as "Repairs Maintenance" with the same cents, so the
    // merged house must list the alias group's category first — the raw
    // category order would list it first too here, so also prove the
    // reverse: swap the firstSeen values and the order must swap.
    const aliasGroup = {
      ...boundaryGroup("1900-west-decker", 1, periods),
      expenseCategories: {
        monthToDate: [],
        yearToDate: [{ category: "repairs__maintenance", cents: 5000, firstSeen: "evt-001" }],
        allTime: [{ category: "repairs__maintenance", cents: 5000, firstSeen: "evt-001" }],
      },
    };
    const canonicalGroup = {
      ...boundaryGroup("1900-w-decker", 1, periods),
      expenseCategories: {
        monthToDate: [],
        yearToDate: [{ category: "repairs_maintenance", cents: 5000, firstSeen: "evt-002" }],
        allTime: [{ category: "repairs_maintenance", cents: 5000, firstSeen: "evt-002" }],
      },
    };
    const build = (groups) => buildPropertyPerformanceFromAggregates(
      boundaryAggregate({ groups }),
      { units: units(), propertyFinancialSetups: [], today: REFERENCE_DATE },
    ).properties.find((row) => row.propertyId === "1900-w-decker");
    expect(build([aliasGroup, canonicalGroup]).expenseCategories.yearToDate.map((entry) => entry.category)).toEqual([
      "repairs__maintenance",
      "repairs_maintenance",
    ]);
    // Reverse the provenance: the canonical group's category was first.
    const aliasSwapped = { ...aliasGroup, expenseCategories: { monthToDate: [], yearToDate: [{ category: "repairs__maintenance", cents: 5000, firstSeen: "evt-002" }], allTime: [{ category: "repairs__maintenance", cents: 5000, firstSeen: "evt-002" }] } };
    const canonicalSwapped = { ...canonicalGroup, expenseCategories: { monthToDate: [], yearToDate: [{ category: "repairs_maintenance", cents: 5000, firstSeen: "evt-001" }], allTime: [{ category: "repairs_maintenance", cents: 5000, firstSeen: "evt-001" }] } };
    expect(build([aliasSwapped, canonicalSwapped]).expenseCategories.yearToDate.map((entry) => entry.category)).toEqual([
      "repairs_maintenance",
      "repairs__maintenance",
    ]);
  });

  it("rejects a category entry missing firstSeen, with a non-string firstSeen, or with an unexpected key", () => {
    const group = boundaryGroup("1900-w-decker", 1, emptyPeriods());
    const buildWith = (list) => () => buildPropertyPerformanceFromAggregates(
      boundaryAggregate({ groups: [{ ...group, expenseCategories: { monthToDate: [], yearToDate: list, allTime: list } }] }),
      { units: units(), propertyFinancialSetups: [], today: REFERENCE_DATE },
    );
    expect(buildWith([{ category: "repairs_maintenance", cents: 5000 }])).toThrow(/firstSeen/);
    expect(buildWith([{ category: "repairs_maintenance", cents: 5000, firstSeen: 42 }])).toThrow(/firstSeen/);
    expect(buildWith([{ category: "repairs_maintenance", cents: 5000, firstSeen: "" }])).toThrow(/firstSeen/);
    expect(buildWith([{ category: "repairs_maintenance", cents: 5000, firstSeen: "evt-001", extra: 1 }])).toThrow(/unexpected keys/);
  });
});
