import { describe, expect, it } from "vitest";
import { buildRentalDashboardSummary } from "./buildRentalDashboardSummary";

describe("buildRentalDashboardSummary", () => {
  it("derives actionable exceptions from rental records", () => {
    const summary = buildRentalDashboardSummary({
      units: [{ id: "u1" }, { id: "u2" }],
      leases: [{ id: "l1", unit_id: "u1", status: "active", end_date: "2026-09-01" }],
      maintenanceRequests: [{ status: "open" }, { status: "completed" }],
      workOrders: [{ status: "assigned" }],
      payments: [{ status: "succeeded" }, { status: "failed" }],
      insurancePolicies: [],
      supportCases: [{ status: "open" }, { status: "resolved" }],
    }, { summary: { overdueBalanceCents: 2500, monthlyScheduledCents: 200000, collectedCents: 197500, externallyManagedCents: 1427000, externallyManagedChargeCount: 9 } }, "2026-08-13");
    expect(summary).toMatchObject({ vacancies: 1, expiringLeases: 1, overdueBalanceCents: 2500, externallyManagedCents: 1427000, externallyManagedChargeCount: 9, openMaintenance: 2, awaitingSettlement: 1, missingInsurance: 1, missingDeposits: 1, missingMoveInInspections: 1, openSupportCases: 1, occupiedUnits: 1, totalUnits: 2 });
  });

  it("defaults externally-managed figures to zero when the report has no such data", () => {
    const summary = buildRentalDashboardSummary({ units: [], leases: [] }, null, "2026-08-13");
    expect(summary).toMatchObject({ externallyManagedCents: 0, externallyManagedChargeCount: 0 });
  });

  it("does not flag verified insurance or completed work", () => {
    const summary = buildRentalDashboardSummary({
      units: [{ id: "u1" }], leases: [{ id: "l1", unit_id: "u1", status: "active" }],
      insurancePolicies: [{ lease_id: "l1", status: "verified" }], workOrders: [{ status: "completed" }],
      payments: [{ status: "succeeded", deposit_state: "deposited" }], deposits: [{ lease_id: "l1" }],
      inspections: [{ lease_id: "l1", inspection_type: "move_in", status: "finalized" }],
    }, null, "2026-08-13");
    expect(summary).toMatchObject({ vacancies: 0, openMaintenance: 0, awaitingSettlement: 0, missingInsurance: 0, missingDeposits: 0, missingMoveInInspections: 0 });
  });

  it("sums only this calendar month's succeeded payments, net of refunds, for collectedThisMonthCents", () => {
    const summary = buildRentalDashboardSummary({
      units: [{ id: "u1" }], leases: [{ id: "l1", unit_id: "u1", status: "active" }],
      payments: [
        { status: "succeeded", succeeded_at: "2026-08-05T00:00:00Z", amount_cents: 150000, refunded_amount_cents: 0 },
        { status: "succeeded", succeeded_at: "2026-08-20T00:00:00Z", amount_cents: 50000, refunded_amount_cents: 10000 },
        { status: "succeeded", succeeded_at: "2026-07-05T00:00:00Z", amount_cents: 999999, refunded_amount_cents: 0 },
        { status: "failed", succeeded_at: "2026-08-10T00:00:00Z", amount_cents: 999999, refunded_amount_cents: 0 },
      ],
    }, null, "2026-08-13");
    expect(summary.collectedThisMonthCents).toBe(190000);
  });

  it("passes billingEnabled through as a strict boolean, defaulting to false (paused) when absent", () => {
    expect(buildRentalDashboardSummary({ units: [], leases: [] }, null, "2026-08-13").billingEnabled).toBe(false);
    expect(buildRentalDashboardSummary({ units: [], leases: [], billingEnabled: true }, null, "2026-08-13").billingEnabled).toBe(true);
    expect(buildRentalDashboardSummary({ units: [], leases: [], billingEnabled: "true" }, null, "2026-08-13").billingEnabled).toBe(false);
  });

  it("ranks needsAttention with the largest FORGE-collectible overdue balance first, never conflating it with the externally-managed amount", () => {
    const summary = buildRentalDashboardSummary(
      { units: [{ id: "u1" }], leases: [{ id: "l1", unit_id: "u1", status: "active" }] },
      { summary: { overdueBalanceCents: 20000, externallyManagedCents: 1427000, externallyManagedChargeCount: 9, monthlyScheduledCents: 200000, collectedCents: 0 } },
      "2026-08-13",
    );
    expect(summary.needsAttention[0]).toMatchObject({ id: "overdue-forge", amountCents: 20000 });
    expect(summary.needsAttention.find((item) => item.id === "externally-managed")).toMatchObject({ amountCents: 1427000 });
  });

  it("never lets a large externally-managed dollar amount outrank a critical urgent-maintenance item — severity tier beats raw amount", () => {
    const summary = buildRentalDashboardSummary({
      units: [{ id: "u1" }], leases: [{ id: "l1", unit_id: "u1", status: "active" }],
      maintenanceRequests: [{ id: "m1", status: "open", priority: "urgent", submitted_at: "2026-08-10" }],
    }, { summary: { overdueBalanceCents: 0, externallyManagedCents: 99_000_000, externallyManagedChargeCount: 400, monthlyScheduledCents: 0, collectedCents: 0 } }, "2026-08-13");
    expect(summary.needsAttention[0].id).toBe("urgent-maintenance");
    expect(summary.needsAttention[1].id).toBe("externally-managed");
  });

  it("returns an empty needsAttention queue when nothing is outstanding", () => {
    const summary = buildRentalDashboardSummary({
      units: [{ id: "u1" }], leases: [{ id: "l1", unit_id: "u1", status: "active" }],
      insurancePolicies: [{ lease_id: "l1", status: "verified" }], deposits: [{ lease_id: "l1" }],
      inspections: [{ lease_id: "l1", inspection_type: "move_in", status: "finalized" }],
    }, { summary: { overdueBalanceCents: 0, externallyManagedCents: 0, externallyManagedChargeCount: 0, monthlyScheduledCents: 0, collectedCents: 0 } }, "2026-08-13");
    expect(summary.needsAttention).toEqual([]);
  });

  it("computes the 90-day and 30-day lease-expiration windows as genuinely independent counts, not aliases of each other", () => {
    const summary = buildRentalDashboardSummary({
      units: [{ id: "u1" }, { id: "u2" }, { id: "u3" }],
      leases: [
        { id: "l1", unit_id: "u1", status: "active", end_date: "2026-09-02" }, // 20 days out — within both windows
        { id: "l2", unit_id: "u2", status: "active", end_date: "2026-10-12" }, // 60 days out — 90-day only
        { id: "l3", unit_id: "u3", status: "active", end_date: "2026-11-06" }, // 85 days out — 90-day only
      ],
    }, null, "2026-08-13");
    expect(summary.expiringLeases).toBe(3);
    expect(summary.expiringLeasesWithin30Days).toBe(1);
    const attentionItem = summary.needsAttention.find((item) => item.id === "leases-expiring-soon");
    expect(attentionItem.count).toBe(1);
    expect(attentionItem.detail).toBe("1 of 3 leases expiring within 90 days is due in the next 30 — plan renewals or move-outs now.");
  });

  it("still reports a truthful 'X of Y' relationship when the 90-day and 30-day counts happen to coincide", () => {
    const summary = buildRentalDashboardSummary({
      units: [{ id: "u1" }],
      leases: [{ id: "l1", unit_id: "u1", status: "active", end_date: "2026-08-20" }], // 7 days out
    }, null, "2026-08-13");
    expect(summary.expiringLeases).toBe(1);
    expect(summary.expiringLeasesWithin30Days).toBe(1);
    const attentionItem = summary.needsAttention.find((item) => item.id === "leases-expiring-soon");
    expect(attentionItem.detail).toBe("1 of 1 lease expiring within 90 days is due in the next 30 — plan renewals or move-outs now.");
  });

  it("omits the leases-expiring-soon attention item when leases expire in the 31-90 day range only", () => {
    const summary = buildRentalDashboardSummary({
      units: [{ id: "u1" }],
      leases: [{ id: "l1", unit_id: "u1", status: "active", end_date: "2026-10-20" }], // ~68 days out
    }, null, "2026-08-13");
    expect(summary.expiringLeases).toBe(1);
    expect(summary.expiringLeasesWithin30Days).toBe(0);
    expect(summary.needsAttention.find((item) => item.id === "leases-expiring-soon")).toBeUndefined();
  });

  it("passes financialEvents through untouched for the Portfolio performance chart to derive its own period views from", () => {
    const events = [{ event_date: "2026-08-05", amount: "1500.00", transaction_kind: "income", source_system: "rentec" }];
    const summary = buildRentalDashboardSummary({ units: [], leases: [], financialEvents: events }, null, "2026-08-13");
    expect(summary.financialEvents).toEqual(events);
  });

  it("defaults financialEvents to an empty array rather than throwing when absent", () => {
    const summary = buildRentalDashboardSummary({ units: [], leases: [] }, null, "2026-08-13");
    expect(summary.financialEvents).toEqual([]);
  });

  it("passes the authoritative open-charge balance through for the Outstanding balances card, defaulting to zero", () => {
    const withReport = buildRentalDashboardSummary({ units: [], leases: [] }, { summary: { openBalanceCents: 87550, overdueBalanceCents: 12000 } }, "2026-08-13");
    expect(withReport.openBalanceCents).toBe(87550);
    expect(withReport.overdueBalanceCents).toBe(12000);
    const withoutReport = buildRentalDashboardSummary({ units: [], leases: [] }, null, "2026-08-13");
    expect(withoutReport.openBalanceCents).toBe(0);
  });

  it("returns honest zeros for every dashboard card input on a completely empty portfolio", () => {
    const summary = buildRentalDashboardSummary({}, null, "2026-08-13");
    expect(summary).toMatchObject({
      totalUnits: 0, occupiedUnits: 0, vacancies: 0, collectedThisMonthCents: 0,
      openBalanceCents: 0, overdueBalanceCents: 0, openMaintenance: 0,
      expiringLeases: 0, expiringLeasesWithin30Days: 0, billingEnabled: false,
    });
    expect(summary.needsAttention).toEqual([]);
  });

  it("splits succeeded payments into awaiting-deposit and deposited subtotals, never conflating them", () => {
    const summary = buildRentalDashboardSummary({
      units: [], leases: [],
      payments: [
        { id: "p1", status: "succeeded", amount_cents: 160000, refunded_amount_cents: 0, deposit_state: "received" },
        { id: "p2", status: "succeeded", amount_cents: 160000, refunded_amount_cents: 10000, deposit_state: "received" },
        { id: "p3", status: "succeeded", amount_cents: 160000, refunded_amount_cents: 0, deposit_state: "deposited" },
        { id: "p4", status: "failed", amount_cents: 160000, refunded_amount_cents: 0, deposit_state: "received" },
      ],
    }, null, "2026-08-13");
    // Net of refunds; the failed payment moves no money and is excluded.
    expect(summary.awaitingDepositCents).toBe(310000);
    expect(summary.awaitingDepositCount).toBe(2);
    expect(summary.awaitingSettlement).toBe(2);
    const item = summary.needsAttention.find((entry) => entry.id === "awaiting-settlement");
    expect(item).toMatchObject({ label: "Payments awaiting deposit", count: 2, amountCents: 310000 });
    expect(item.detail).toContain("$3,100.00 collected but not yet deposited");
  });

  it("flags pre-migration succeeded payments as awaiting deposit unless a paid-out settlement proves otherwise", () => {
    const payments = [
      { id: "p1", status: "succeeded", amount_cents: 160000, refunded_amount_cents: 0 },
      { id: "p2", status: "succeeded", amount_cents: 160000, refunded_amount_cents: 0 },
    ];
    const withoutSettlements = buildRentalDashboardSummary({ units: [], leases: [], payments }, null, "2026-08-13");
    expect(withoutSettlements.awaitingDepositCents).toBe(320000);
    const withSettlements = buildRentalDashboardSummary({
      units: [], leases: [], payments,
      settlements: [{ payment_id: "p2", status: "paid_out" }, { payment_id: "p1", status: "pending" }],
    }, null, "2026-08-13");
    expect(withSettlements.awaitingDepositCents).toBe(160000);
    expect(withSettlements.awaitingDepositCount).toBe(1);
  });

  it("keeps the collected-this-month headline unchanged while exposing the deposit split beside it", () => {
    const summary = buildRentalDashboardSummary({
      units: [], leases: [],
      payments: [
        { id: "p1", status: "succeeded", succeeded_at: "2026-08-05T00:00:00Z", amount_cents: 160000, refunded_amount_cents: 0, deposit_state: "received" },
        { id: "p2", status: "succeeded", succeeded_at: "2026-08-05T00:00:00Z", amount_cents: 160000, refunded_amount_cents: 0, deposit_state: "deposited" },
      ],
    }, null, "2026-08-13");
    expect(summary.collectedThisMonthCents).toBe(320000);
    expect(summary.awaitingDepositCents).toBe(160000);
  });
});

// FR1 (P1.3) — aggregate mode is selected by the PRESENCE of the
// financialAggregate key, never by its truthiness. A malformed marker must
// throw instead of falling through to legacy mode with an empty event list
// (which would render an empty portfolio as if it were real).
describe("buildRentalDashboardSummary — aggregate mode boundary", () => {
  const VALID_AGGREGATE = {
    schemaVersion: 1,
    referenceDate: "2026-08-13",
    totalEventCount: 0,
    portfolioMonths: [],
    propertyGroups: [],
    pre2014: { eventCount: 0, incomeCents: 0, operatingExpensesCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 },
    diagnostics: { ineligibleEventCount: 0, setupEchoEventCount: 0, excludedAcquisitionEventCount: 0, excludedAcquisitionCents: 0 },
  };

  it("a valid aggregate selects aggregate mode: empty events, the aggregate rides through, property model builds", () => {
    const summary = buildRentalDashboardSummary(
      { units: [], financialAggregate: VALID_AGGREGATE },
      null, "2026-08-13",
    );
    expect(summary.financialEvents).toEqual([]);
    expect(summary.financialAggregate).toBe(VALID_AGGREGATE);
    expect(summary.propertyPerformance).not.toBeNull();
    expect(summary.propertyPerformance.properties).toEqual([]);
  });

  it("a malformed marker (false, 0, '', null, undefined, schema-invalid object) throws instead of rendering legacy zeros", () => {
    const markers = [false, 0, "", null, undefined, { schemaVersion: 99 }, { ...VALID_AGGREGATE, totalEventCount: 5 }];
    for (const marker of markers) {
      expect(
        () => buildRentalDashboardSummary({ units: [], financialAggregate: marker }, null, "2026-08-13"),
        `marker ${String(marker)}`,
      ).toThrow();
    }
  });

  it("a date-mismatched aggregate renders propertyPerformance null, never stale windows", () => {
    const summary = buildRentalDashboardSummary(
      { units: [], financialAggregate: { ...VALID_AGGREGATE, referenceDate: "2026-08-12" } },
      null, "2026-08-13",
    );
    expect(summary.propertyPerformance).toBeNull();
    expect(summary.financialEvents).toEqual([]);
  });

  it("a missing financialAggregate key is legacy mode (events pass through, no aggregate field)", () => {
    const events = [{ id: "e1" }];
    const summary = buildRentalDashboardSummary({ units: [], financialEvents: events }, null, "2026-08-13");
    expect(summary.financialEvents).toBe(events);
    expect(summary).not.toHaveProperty("financialAggregate");
  });
});
