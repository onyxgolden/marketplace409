import { describe, expect, it } from "vitest";
import {
  buildWeeklyReport,
  enrichReconcilable,
  priceDailyLogLines,
  priceRentalRecord,
  reconciliationConsistencyError,
  rentalDurationDays,
  summarizeReconciliation,
  validateDailyLogInput,
  validateLogLineInput,
  validateReconciliationPatch,
  validateRentalInput,
} from "./costDailyLogs";

const RATES = {
  manpower: [
    {
      craft: "Pipefitter", st_rate: 80, ot_rate: 120, dt_rate: null,
      per_diem_per_day: 100, burden_pct: 0, markup_pct: 0,
    },
    {
      craft: "Crane operator", st_rate: 90, ot_rate: null, dt_rate: null,
      per_diem_per_day: 0, burden_pct: 10, markup_pct: 0,
    },
  ],
  equipment: [
    {
      equipment_type: "50-ton crane", operated: true,
      hourly_rate: null, daily_rate: 1000, weekly_rate: 4000, monthly_rate: 12000,
      min_rental_days: 7, delivery_cost: 500, pickup_cost: 500,
      unload_cost: 300, reload_cost: 300,
      fuel_type: "diesel", fuel_burn_gph: 5, fuel_price_per_gal: 4,
      operator_craft: "Crane operator", operator_rate_per_hour: null,
    },
    {
      equipment_type: "Welding machine", operated: false,
      hourly_rate: null, daily_rate: 100, weekly_rate: 500, monthly_rate: 1500,
      min_rental_days: 0, delivery_cost: 0, pickup_cost: 0,
      unload_cost: 0, reload_cost: 0,
      fuel_burn_gph: 1, fuel_price_per_gal: 4, operator_craft: null, operator_rate_per_hour: null,
    },
  ],
  material: [
    {
      material_name: "6in pipe", unit_of_measure: "LF", unit_price: 10,
      markup_pct: 10, tax_pct: 10, freight_per_unit: 1,
    },
  ],
};

function manpowerLine(overrides = {}) {
  return validateLogLineInput("manpower", {
    craft: "Pipefitter", headcount: 4, stHours: 40, otHours: 8, ...overrides,
  }).value;
}
function equipmentLine(overrides = {}) {
  return validateLogLineInput("equipment", {
    equipmentType: "50-ton crane", operated: true, units: 1,
    rentalDays: 1, plannedRentalDays: 24, operatingHoursPerUnit: 8, ...overrides,
  }).value;
}

describe("daily log validation", () => {
  it("requires project, cost code, company, date, and at least one line", () => {
    const empty = validateDailyLogInput({});
    expect(empty.ok).toBe(false);
    const noLines = validateDailyLogInput({
      projectId: "p1", costCodeId: "cc1", companyName: "ETS", logDate: "2026-12-24",
    });
    expect(noLines.ok).toBe(false);
    expect(noLines.errors.manpowerLines).toMatch(/at least one/);
    const good = validateDailyLogInput({
      projectId: "p1", costCodeId: "cc1", companyName: "ETS", logDate: "2026-12-24",
      manpowerLines: [{ craft: "Pipefitter", headcount: 2, stHours: 20 }],
    });
    expect(good.ok).toBe(true);
    expect(good.lines.manpower[0].label).toBe("Pipefitter");
  });

  it("refuses empty lines and bad dates in plain words", () => {
    expect(validateLogLineInput("manpower", { craft: "Pipefitter" }).ok).toBe(false);
    expect(validateLogLineInput("material", { materialName: "6in pipe", quantity: 0 }).ok).toBe(false);
    const badDate = validateDailyLogInput({
      projectId: "p1", costCodeId: "cc1", companyName: "ETS", logDate: "2026-02-30",
      manpowerLines: [{ craft: "Pipefitter", headcount: 1 }],
    });
    expect(badDate.ok).toBe(false);
  });
});

describe("daily log pricing (estimates from the pinned snapshot)", () => {
  it("prices manpower ST/OT + per diem defaulting to headcount", () => {
    const result = priceDailyLogLines([manpowerLine()], RATES);
    expect(result.ok).toBe(true);
    // 40x80 + 8x120 = 4160 labor; per diem 4 heads x 100 = 400.
    expect(result.lines[0].estimated_amount).toBe(4560);
    expect(result.lines[0].estimate_breakdown.perDiemDays).toBe(4);
    expect(result.totals.total).toBe(4560);
  });

  it("accrues equipment at the planned tier, not the daily rate", () => {
    const result = priceDailyLogLines([equipmentLine()], RATES);
    expect(result.ok).toBe(true);
    const line = result.lines[0];
    // Planned 24 days: cheapest cover is 1 month 12000 (vs 3wk+3d 15000),
    // amortized 12000/24 = 500/day. Fuel 8h x 5gph x $4 = 160.
    // Operator: Crane operator ST 90 x 1.10 burden = 99 x 8h = 792.
    expect(line.estimate_breakdown.tierLabel).toBe("1 month");
    expect(line.estimate_breakdown.rentalCostPerUnit).toBe(500);
    expect(line.estimate_breakdown.fuelCostPerUnit).toBe(160);
    expect(line.estimate_breakdown.operatorCostPerUnit).toBe(792);
    expect(line.estimated_amount).toBe(1452);
  });

  it("never double-counts the operator: flag and same-log craft both force $0", () => {
    const flagged = priceDailyLogLines([equipmentLine({ operatorInManpower: true })], RATES);
    expect(flagged.lines[0].estimate_breakdown.operatorCostPerUnit).toBe(0);
    expect(flagged.lines[0].estimate_breakdown.operatorNote).toMatch(/not double-counted/);

    const operatorInLog = validateLogLineInput("manpower", {
      craft: "Crane operator", headcount: 1, stHours: 8,
    }).value;
    const guarded = priceDailyLogLines([operatorInLog, equipmentLine()], RATES);
    const crane = guarded.lines.find((line) => line.kind === "equipment");
    expect(crane.estimate_breakdown.operatorCostPerUnit).toBe(0);
    expect(crane.estimate_breakdown.operatorNote).toMatch(/already in today's manpower log/);
  });

  it("bare equipment adds no operator; logged fuel gallons beat the burn estimate", () => {
    const welder = validateLogLineInput("equipment", {
      equipmentType: "Welding machine", operated: false, units: 2,
      rentalDays: 1, operatingHoursPerUnit: 10, fuelGallonsPerUnit: 6,
    }).value;
    const result = priceDailyLogLines([welder], RATES);
    const line = result.lines[0];
    // No planned length: 1 day at daily 100 (minimum 0). Fuel 6 gal x $4 = 24.
    expect(line.estimate_breakdown.rentalCostPerUnit).toBe(100);
    expect(line.estimate_breakdown.fuelSource).toMatch(/gallons issued/);
    expect(line.estimate_breakdown.operatorNote).toMatch(/bare rental/);
    expect(line.estimated_amount).toBe(248);
  });

  it("prices material receipts like the projection (markup, freight, tax)", () => {
    const pipe = validateLogLineInput("material", { materialName: "6in pipe", quantity: 100 }).value;
    const result = priceDailyLogLines([pipe], RATES);
    // 100x10=1000 + 10% markup 100 + freight 100 + 10% tax on 1100 = 110.
    expect(result.lines[0].estimated_amount).toBe(1310);
  });

  it("refuses unpriced lines instead of silent $0; manual override carries them labeled", () => {
    const unknown = validateLogLineInput("manpower", {
      craft: "Insulator", headcount: 2, stHours: 16,
    }).value;
    const refused = priceDailyLogLines([unknown], RATES);
    expect(refused.ok).toBe(false);
    expect(refused.errors[0]).toMatch(/No manpower rate for craft "Insulator"/);

    const overridden = validateLogLineInput("manpower", {
      craft: "Insulator", headcount: 2, stHours: 16, estimatedAmountOverride: 2000,
    }).value;
    const carried = priceDailyLogLines([overridden], RATES);
    expect(carried.ok).toBe(true);
    expect(carried.lines[0].estimated_amount).toBe(2000);
    expect(carried.lines[0].estimate_source).toBe("manual_override");
    expect(carried.warnings[0]).toMatch(/Insulator/);
  });
});

describe("equipment rental records (planned vs actual tier)", () => {
  const rental = {
    project_id: "p1", cost_code_id: "cc1", company_name: "ETS",
    equipment_type: "50-ton crane", operated: true, units: 1,
    on_rent_date: "2026-12-01", planned_off_rent_date: "2026-12-25",
    actual_off_rent_date: null,
    include_delivery_pickup: true, include_unload_reload: true,
  };

  it("estimates from the planned length with minimums, delivery, unload/reload", () => {
    const result = priceRentalRecord(rental, RATES);
    expect(result.ok).toBe(true);
    // 24 planned days -> 1 month 12000 + delivery/pickup 1000 + unload/reload 600.
    expect(result.estimated_amount).toBe(13600);
    expect(result.breakdown.plannedTierLabel).toBe("1 month");
    expect(result.expected_billed_amount).toBeNull();
  });

  it("reprices expected billed at the actual length and flags the tier boundary", () => {
    const result = priceRentalRecord({ ...rental, actual_off_rent_date: "2026-12-08" }, RATES);
    // Actual 7 days -> 1 week 4000 + 1600 ends = 5600.
    expect(result.expected_billed_amount).toBe(5600);
    expect(result.breakdown.actualTierLabel).toBe("1 week");
    expect(result.breakdown.tierBoundaryCrossed).toBe(true);
    expect(result.breakdown.expectedVsEstimate).toBe(-8000);
  });

  it("enforces the minimum rental period in estimate and reconciliation", () => {
    const short = priceRentalRecord({
      ...rental, planned_off_rent_date: "2026-12-03", actual_off_rent_date: "2026-12-02",
    }, RATES);
    // Planned 2 days and actual 1 day both floor at the 7-day minimum:
    // 1 week 4000 + 1600 = 5600 either way.
    expect(short.estimated_amount).toBe(5600);
    expect(short.expected_billed_amount).toBe(5600);
    expect(short.breakdown.plannedMinimumApplied).toBe(true);
    expect(short.breakdown.actualMinimumApplied).toBe(true);
  });

  it("validates dates and duration (off minus on, minimum 1)", () => {
    expect(rentalDurationDays("2026-12-01", "2026-12-01")).toBe(1);
    expect(rentalDurationDays("2026-12-01", "2026-12-25")).toBe(24);
    const bad = validateRentalInput({
      projectId: "p1", costCodeId: "cc1", companyName: "ETS",
      equipmentType: "50-ton crane", onRentDate: "2026-12-10", plannedOffRentDate: "2026-12-01",
    });
    expect(bad.ok).toBe(false);
    expect(bad.errors.plannedOffRentDate).toMatch(/before the on-rent/);
  });
});

describe("reconciliation status flow", () => {
  const estimated = { status: "estimated", billed_amount: null, billed_date: null, reconciled_date: null, invoice_ref: null };

  it("estimated -> billed requires amount + date; variance is billed minus estimated", () => {
    const missing = validateReconciliationPatch(estimated, { status: "billed" }, { today: "2026-12-24" });
    expect(missing.ok).toBe(false);
    const billed = validateReconciliationPatch(estimated, {
      status: "billed", billedAmount: 5000, billedDate: "2026-12-20", invoiceRef: "INV-1",
    }, { today: "2026-12-24" });
    expect(billed.ok).toBe(true);
    const enriched = enrichReconcilable({ status: "billed", estimated_amount: 4560, billed_amount: 5000 });
    expect(enriched.varianceAmount).toBe(440);
    expect(enriched.variancePct).toBe(9.65);
    expect(enriched.effectiveAmount).toBe(5000);
  });

  it("billed -> reconciled defaults the date; backward moves clear later fields", () => {
    const billed = { status: "billed", billed_amount: 5000, billed_date: "2026-12-20", reconciled_date: null, invoice_ref: "INV-1" };
    const reconciled = validateReconciliationPatch(billed, { status: "reconciled" }, { today: "2026-12-24" });
    expect(reconciled.ok).toBe(true);
    expect(reconciled.value.reconciled_date).toBe("2026-12-24");

    const backToBilled = validateReconciliationPatch(reconciled.value, { status: "billed" }, { today: "2026-12-24" });
    expect(backToBilled.ok).toBe(true);
    expect(backToBilled.value.reconciled_date).toBeNull();
    expect(backToBilled.value.billed_amount).toBe(5000);

    const backToEstimated = validateReconciliationPatch(billed, { status: "estimated" }, { today: "2026-12-24" });
    expect(backToEstimated.ok).toBe(true);
    expect(backToEstimated.value.billed_amount).toBeNull();
    expect(backToEstimated.value.invoice_ref).toBeNull();
  });

  it("consistency check mirrors the DB: no billed fields on estimated, no early reconcile", () => {
    expect(reconciliationConsistencyError({
      status: "estimated", billedAmount: 10, billedDate: null, reconciledDate: null,
    })).toMatch(/cannot carry a billed amount/);
    expect(reconciliationConsistencyError({
      status: "reconciled", billedAmount: 10, billedDate: "2026-12-20", reconciledDate: "2026-12-19",
    })).toMatch(/before the billed date/);
    expect(reconciliationConsistencyError({
      status: "billed", billedAmount: 10, billedDate: "2026-12-20", reconciledDate: null,
    })).toBeNull();
  });

  it("summarizes accuracy by company/kind/label and flags aged items", () => {
    const items = [
      {
        kind: "manpower", label: "Pipefitter", company_name: "ETS", log_date: "2026-12-01",
        status: "billed", estimated_amount: 4560, billed_amount: 5000, billed_date: "2026-12-05",
      },
      {
        kind: "equipment", label: "50-ton crane", company_name: "ETS", log_date: "2026-11-20",
        status: "estimated", estimated_amount: 1452, billed_amount: null, billed_date: null,
      },
      {
        kind: "manpower", label: "Pipefitter", company_name: "Acme", log_date: "2026-12-22",
        status: "reconciled", estimated_amount: 1000, billed_amount: 900, billed_date: "2026-12-23",
      },
    ];
    const summary = summarizeReconciliation(items, { asOfDate: "2026-12-24", agedThresholdDays: 14 });
    expect(summary.totals.estimatedOpenAmount).toBe(1452);
    expect(summary.totals.billedAmount).toBe(5000);
    expect(summary.totals.reconciledAmount).toBe(900);
    expect(summary.totals.effectiveTotal).toBe(7352);
    // Variance over billed+reconciled: (5000-4560) + (900-1000) = 340 on 5560.
    expect(summary.totals.varianceAmount).toBe(340);
    expect(summary.totals.variancePct).toBe(6.12);
    const ets = summary.byCompany.find((group) => group.label === "ETS");
    expect(ets.varianceAmount).toBe(440);
    expect(ets.openEstimatedAmount).toBe(1452);
    // Aged: the Nov 20 estimate (34d) and the Dec 5 billed (19d) both flag.
    expect(summary.aged).toHaveLength(2);
    expect(summary.aged[0].label).toBe("50-ton crane");
    expect(summary.aged[0].agedReason).toMatch(/still estimated/);
    expect(summary.aged[1].agedReason).toMatch(/not yet reconciled/);
  });
});

describe("weekly report", () => {
  it("rolls the week, to-date position, variance, aged, rentals, and projected final", () => {
    const logs = [
      { id: "log1", project_id: "p1", cost_code_id: "cc1", company_name: "ETS", log_date: "2026-12-21" },
      { id: "log2", project_id: "p1", cost_code_id: "cc1", company_name: "ETS", log_date: "2026-12-14" },
    ];
    const lines = [
      {
        id: "l1", log_id: "log1", kind: "manpower", label: "Pipefitter", headcount: 4,
        st_hours: 40, ot_hours: 8, dt_hours: 0,
        status: "estimated", estimated_amount: 4560, billed_amount: null, billed_date: null,
      },
      {
        id: "l2", log_id: "log1", kind: "equipment", label: "50-ton crane", operated: true,
        units: 1, rental_days: 1, operating_hours_per_unit: 8,
        estimate_breakdown: { fuelGallonsPerUnit: 40 },
        status: "estimated", estimated_amount: 1452, billed_amount: null, billed_date: null,
      },
      {
        id: "l3", log_id: "log2", kind: "manpower", label: "Pipefitter", headcount: 4,
        st_hours: 40, ot_hours: 0, dt_hours: 0,
        status: "billed", estimated_amount: 3600, billed_amount: 3960, billed_date: "2026-12-18",
      },
    ];
    const rentals = [{
      id: "r1", project_id: "p1", equipment_type: "50-ton crane", operated: true,
      on_rent_date: "2026-12-01", planned_off_rent_date: "2026-12-25", actual_off_rent_date: "2026-12-23",
      status: "estimated", estimated_amount: 13600, billed_amount: null,
      estimate_breakdown: { tierBoundaryCrossed: true, plannedTierLabel: "1 month", actualTierLabel: "1 week" },
    }];
    const report = buildWeeklyReport({
      weekStartDate: "2026-12-21", projectId: "p1", logs, lines, rentals,
      budgetTotal: 50000, etcTotal: 20000, asOfDate: "2026-12-27",
    });
    expect(report.weekEndDate).toBe("2026-12-27");
    expect(report.week.effectiveActual).toBe(6012);
    expect(report.week.stillEstimatedAmount).toBe(6012);
    expect(report.week.manpower.totalHours).toBe(48);
    expect(report.week.manpower.byCraft[0].craft).toBe("Pipefitter");
    expect(report.week.equipment.unitDays).toBe(1);
    expect(report.week.equipment.fuelGallons).toBe(40);
    // To date: week estimates 6012 + prior billed 3960.
    expect(report.toDate.effectiveActual).toBe(9972);
    expect(report.toDate.varianceAmount).toBe(360);
    expect(report.toDate.variancePct).toBe(10);
    expect(report.rentals).toHaveLength(1);
    expect(report.rentals[0].tierBoundaryCrossed).toBe(true);
    // Projected final = effective actual to date + pinned ETC.
    expect(report.forecast.projectedFinal).toBe(29972);
    expect(report.forecast.varianceVsBudget).toBe(20028);
    expect(report.actualSource).toMatch(/daily logs/);
  });
});
