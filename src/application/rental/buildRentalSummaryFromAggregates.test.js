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
            { category: "repairs_maintenance", cents: 45000 },
            { category: "property_tax", cents: 5000 },
          ],
          allTime: [
            { category: "repairs_maintenance", cents: 65000 },
            { category: "property_tax", cents: 5000 },
          ],
        },
        capitalCategories: {
          monthToDate: [],
          yearToDate: [{ category: "capital_improvement", cents: 120000 }],
          allTime: [{ category: "capital_improvement", cents: 120000 }],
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
