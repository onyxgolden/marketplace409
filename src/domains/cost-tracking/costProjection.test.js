import { describe, expect, it } from "vitest";
import {
  cheapestTierCombination,
  computeProjection,
  equipmentRentalPrice,
  latestProjectionsByRemaining,
  validateRemainingWorkInput,
} from "./costProjection";
import { computeCostVarianceEac } from "./costCommitments";

const CRANE = {
  equipment_type: "50-ton crane", operated: true,
  hourly_rate: 200, daily_rate: 1000, weekly_rate: 4000, monthly_rate: 12000,
  min_rental_days: 0, delivery_cost: 500, pickup_cost: 500,
  unload_cost: 300, reload_cost: 300,
  fuel_type: "Diesel", fuel_burn_gph: 5, fuel_price_per_gal: 4,
  operator_craft: "Crane operator", operator_rate_per_hour: null,
};
const FITTER = {
  craft: "Pipefitter", st_rate: 80, ot_rate: 120, dt_rate: 160,
  per_diem_per_day: 100, burden_pct: 0, markup_pct: 0,
};
const OPERATOR = {
  craft: "Crane operator", st_rate: 90, ot_rate: null, dt_rate: null,
  per_diem_per_day: 0, burden_pct: 0, markup_pct: 0,
};
const PIPE = {
  material_name: "6in pipe", unit_of_measure: "LF", unit_price: 10,
  markup_pct: 10, tax_pct: 10, freight_per_unit: 1,
};
const RATES = { manpower: [FITTER, OPERATOR], equipment: [CRANE], material: [PIPE] };
const noLines = { manpower: [], equipment: [], material: [] };

describe("cheapestTierCombination (tier boundaries)", () => {
  it("6 days bills as 1 week when weekly is cheaper than 6 dailies", () => {
    const tier = cheapestTierCombination(6, CRANE);
    expect(tier).toMatchObject({ weeks: 1, days: 0, cost: 4000, coveredDays: 7 });
  });

  it("4 days stays daily (4x1000 ties weekly; fewer units wins the tie)", () => {
    const tier = cheapestTierCombination(4, CRANE);
    expect(tier.cost).toBe(4000);
    expect(tier.weeks).toBe(1); // tie: 1 unit beats 4 units
    const cheaperDaily = cheapestTierCombination(3, CRANE);
    expect(cheaperDaily).toMatchObject({ days: 3, cost: 3000 });
  });

  it("27 days: monthly beats 3wk+6d; 30 days monthly; 24 days compares honestly", () => {
    // 27d: 3wk+6d = 12000+6000=18000, 4wk=16000, 1mo=12000.
    expect(cheapestTierCombination(27, CRANE)).toMatchObject({ months: 1, cost: 12000 });
    expect(cheapestTierCombination(30, CRANE)).toMatchObject({ months: 1, cost: 12000 });
    // 24d: 3wk+3d = 15000, 1mo = 12000 -> monthly.
    expect(cheapestTierCombination(24, CRANE)).toMatchObject({ months: 1, cost: 12000 });
    // With a pricier month, 24d = 3wk+3d wins.
    const pricey = { ...CRANE, monthly_rate: 20000 };
    expect(cheapestTierCombination(24, pricey)).toMatchObject({ months: 0, weeks: 3, days: 3, cost: 15000 });
  });

  it("37 days mixes month + week; missing tiers constrain the combo", () => {
    expect(cheapestTierCombination(37, CRANE)).toMatchObject({ months: 1, weeks: 1, cost: 16000 });
    const dailyOnly = { daily_rate: 100, weekly_rate: null, monthly_rate: null };
    expect(cheapestTierCombination(10, dailyOnly)).toMatchObject({ days: 10, cost: 1000 });
    const weeklyOnly = { daily_rate: null, weekly_rate: 400, monthly_rate: null };
    expect(cheapestTierCombination(10, weeklyOnly)).toMatchObject({ weeks: 2, cost: 800, coveredDays: 14 });
    expect(cheapestTierCombination(0, CRANE).cost).toBe(0);
  });
});

describe("equipmentRentalPrice (minimums + hourly)", () => {
  it("minimum rental period floors billable days and is flagged", () => {
    const rate = { ...CRANE, min_rental_days: 7 };
    const priced = equipmentRentalPrice({ planned_rental_days: 2 }, rate);
    expect(priced.billableDays).toBe(7);
    expect(priced.minimumApplied).toBe(true);
    expect(priced.rentalCost).toBe(4000); // 1 week
  });

  it("planned days round up to whole billable days", () => {
    const priced = equipmentRentalPrice({ planned_rental_days: 2.2 }, CRANE);
    expect(priced.billableDays).toBe(3);
    expect(priced.rentalCost).toBe(3000);
  });

  it("hourly competes for short rentals; minimum > 1 day blocks hourly", () => {
    const short = equipmentRentalPrice(
      { planned_rental_days: 1, planned_rental_hours: 3 }, CRANE,
    );
    expect(short.hourlyApplied).toBe(true);
    expect(short.rentalCost).toBe(600); // 3 x 200 beats 1000/day
    const long = equipmentRentalPrice(
      { planned_rental_days: 1, planned_rental_hours: 9 }, CRANE,
    );
    expect(long.hourlyApplied).toBe(false);
    expect(long.rentalCost).toBe(1000);
    const minimum = equipmentRentalPrice(
      { planned_rental_days: 1, planned_rental_hours: 3 },
      { ...CRANE, min_rental_days: 7 },
    );
    expect(minimum.hourlyApplied).toBe(false);
    expect(minimum.rentalCost).toBe(4000);
  });
});

describe("computeProjection", () => {
  it("prices manpower ST/OT/DT + per diem, equipment tiers+extras+fuel+operator, material markup/tax/freight", () => {
    const result = computeProjection({}, {
      manpower: [{ craft: "pipefitter", st_hours: 100, ot_hours: 20, dt_hours: 10, per_diem_days: 15 }],
      equipment: [{
        equipment_type: "50-ton crane", operated: true, units: 2,
        planned_rental_days: 6, operating_hours_per_unit: 40,
        operator_in_manpower: false,
        include_delivery_pickup: true, include_unload_reload: true, include_fuel: true,
      }],
      material: [{ material_name: "6in pipe", quantity: 100 }],
    }, RATES);
    expect(result.ok).toBe(true);
    // Manpower: 100*80 + 20*120 + 10*160 = 12000; per diem 15*100 = 1500.
    expect(result.breakdown.manpowerTotal).toBe(12000);
    expect(result.breakdown.perDiemTotal).toBe(1500);
    // Equipment per unit: 1wk 4000 + delivery/pickup 1000 + unload/reload 600
    // + fuel 40*5*4=800 + operator 40*90=3600 => 10000; x2 units = 20000.
    expect(result.breakdown.equipment[0]).toMatchObject({
      tierLabel: "1 week", rentalCostPerUnit: 4000, fuelCostPerUnit: 800,
      operatorCostPerUnit: 3600, operatorRatePerHour: 90, total: 20000,
    });
    // Material: base 1000 + markup 100 + freight 100 + tax 10% of 1100=110 => 1310.
    expect(result.breakdown.materialTotal).toBe(1310);
    expect(result.etc).toBe(12000 + 1500 + 20000 + 1310);
    expect(result.etcSource).toBe("rate_table");
  });

  it("operator already in manpower adds $0 operator (no double count)", () => {
    const result = computeProjection({}, {
      ...noLines,
      equipment: [{
        equipment_type: "50-ton crane", operated: true, units: 1,
        planned_rental_days: 6, operating_hours_per_unit: 40,
        operator_in_manpower: true,
        include_delivery_pickup: true, include_unload_reload: true, include_fuel: true,
      }],
    }, RATES);
    expect(result.ok).toBe(true);
    expect(result.breakdown.equipment[0].operatorCostPerUnit).toBe(0);
    expect(result.breakdown.equipment[0].operatorNote).toMatch(/not double-counted/);
    expect(result.etc).toBe(4000 + 1000 + 600 + 800);
  });

  it("bare rental adds no operator even with operating hours; include flags drop extras", () => {
    const bare = { ...CRANE, operated: false };
    const result = computeProjection({}, {
      ...noLines,
      equipment: [{
        equipment_type: "50-ton crane", operated: false, units: 1,
        planned_rental_days: 3, operating_hours_per_unit: 24,
        operator_in_manpower: false,
        include_delivery_pickup: false, include_unload_reload: false, include_fuel: false,
      }],
    }, { ...RATES, equipment: [bare] });
    expect(result.ok).toBe(true);
    expect(result.breakdown.equipment[0].operatorCostPerUnit).toBe(0);
    expect(result.etc).toBe(3000);
  });

  it("explicit operator $/hr beats the craft lookup", () => {
    const rate = { ...CRANE, operator_rate_per_hour: 75 };
    const result = computeProjection({}, {
      ...noLines,
      equipment: [{
        equipment_type: "50-ton crane", operated: true, units: 1,
        planned_rental_days: 1, operating_hours_per_unit: 10,
        include_delivery_pickup: false, include_unload_reload: false, include_fuel: false,
      }],
    }, { ...RATES, equipment: [rate] });
    expect(result.breakdown.equipment[0].operatorCostPerUnit).toBe(750);
  });

  it("unpriced craft/type/material and operator-less operated units are errors, never $0 (negative controls)", () => {
    const missingCraft = computeProjection({}, {
      ...noLines, manpower: [{ craft: "Welder", st_hours: 10, ot_hours: 0, dt_hours: 0, per_diem_days: 0 }],
    }, RATES);
    expect(missingCraft.ok).toBe(false);
    expect(missingCraft.etc).toBeNull();
    expect(missingCraft.errors[0]).toMatch(/Welder/);

    const missingType = computeProjection({}, {
      ...noLines,
      equipment: [{ equipment_type: "Forklift", operated: false, units: 1, planned_rental_days: 2, operating_hours_per_unit: 0 }],
    }, RATES);
    expect(missingType.ok).toBe(false);

    const noOperator = computeProjection({}, {
      ...noLines,
      equipment: [{
        equipment_type: "50-ton crane", operated: true, units: 1,
        planned_rental_days: 2, operating_hours_per_unit: 16, operator_in_manpower: false,
      }],
    }, { manpower: [FITTER], equipment: [{ ...CRANE, operator_craft: "Ghost" }], material: [] });
    expect(noOperator.ok).toBe(false);
    expect(noOperator.errors[0]).toMatch(/no operator rate/);
  });

  it("manual override wins, is labeled manual, computed kept alongside; override stands unpriced", () => {
    const priced = computeProjection({ etc_override_amount: 5000 }, {
      ...noLines, manpower: [{ craft: "Pipefitter", st_hours: 100, ot_hours: 0, dt_hours: 0, per_diem_days: 0 }],
    }, RATES);
    expect(priced).toMatchObject({ ok: true, etc: 5000, etcComputed: 8000, etcSource: "manual_override" });

    const unpriced = computeProjection({ etc_override_amount: 5000 }, {
      ...noLines, manpower: [{ craft: "Welder", st_hours: 10, ot_hours: 0, dt_hours: 0, per_diem_days: 0 }],
    }, RATES);
    expect(unpriced.ok).toBe(true);
    expect(unpriced.etc).toBe(5000);
    expect(unpriced.etcComputed).toBeNull();
    expect(unpriced.errors.length).toBe(1); // warning still reported
  });

  it("burden+markup flow into manpower ETC", () => {
    const rate = { ...FITTER, burden_pct: 10, markup_pct: 10 };
    const result = computeProjection({}, {
      ...noLines, manpower: [{ craft: "Pipefitter", st_hours: 100, ot_hours: 0, dt_hours: 0, per_diem_days: 0 }],
    }, { ...RATES, manpower: [rate, OPERATOR] });
    expect(result.etc).toBe(9680); // 100 * 80 * 1.21
  });
});

describe("version pinning (snapshot semantics)", () => {
  it("a pinned projection's ETC is unchanged after the rate table is edited", () => {
    const lines = {
      ...noLines,
      manpower: [{ craft: "Pipefitter", st_hours: 100, ot_hours: 0, dt_hours: 0, per_diem_days: 0 }],
    };
    const pinned = computeProjection({}, lines, RATES);
    const snapshot = JSON.parse(JSON.stringify({
      etc_amount: pinned.etc, breakdown: pinned.breakdown, rate_snapshot: RATES,
    }));
    // Rate edit after pinning: ST 80 -> 200.
    const edited = computeProjection({}, lines, {
      ...RATES, manpower: [{ ...FITTER, st_rate: 200 }, OPERATOR],
    });
    expect(edited.etc).toBe(20000);
    expect(snapshot.etc_amount).toBe(8000);
    expect(snapshot.rate_snapshot.manpower[0].st_rate).toBe(80);
    expect(snapshot.breakdown.manpower[0].stRate).toBe(80);
  });

  it("latest projection per remaining work wins by created_at", () => {
    const rows = [
      { id: "p1", remaining_work_id: "r1", created_at: "2026-12-24T10:00:00Z", etc_amount: 1 },
      { id: "p2", remaining_work_id: "r1", created_at: "2026-12-24T11:00:00Z", etc_amount: 2 },
      { id: "p3", remaining_work_id: "r2", created_at: "2026-12-24T09:00:00Z", etc_amount: 3 },
    ];
    expect(latestProjectionsByRemaining(rows).map((p) => p.id).sort()).toEqual(["p2", "p3"]);
  });
});

describe("validateRemainingWorkInput", () => {
  it("accepts header + lines, defaults include flags", () => {
    const { ok, value, lines } = validateRemainingWorkInput({
      projectId: "p1", costCodeId: "cc1", companyName: "ETS",
      manpowerLines: [{ craft: "Pipefitter", stHours: 10 }],
      equipmentLines: [{ equipmentType: "Crane", plannedRentalDays: 6 }],
      materialLines: [{ materialName: "Pipe", quantity: 5 }],
    });
    expect(ok).toBe(true);
    expect(value).toMatchObject({ project_id: "p1", company_name: "ETS", etc_override_amount: null });
    expect(lines.equipment[0]).toMatchObject({
      operated: false, units: 1, include_delivery_pickup: true, operator_in_manpower: false,
    });
  });

  it("refuses missing scope, negative hours, rental with no length (negative controls)", () => {
    expect(validateRemainingWorkInput({ costCodeId: "cc1" }).ok).toBe(false);
    expect(validateRemainingWorkInput({
      projectId: "p1", costCodeId: "cc1",
      manpowerLines: [{ craft: "Fitter", stHours: -5 }],
    }).ok).toBe(false);
    expect(validateRemainingWorkInput({
      projectId: "p1", costCodeId: "cc1",
      equipmentLines: [{ equipmentType: "Crane" }],
    }).ok).toBe(false);
    expect(validateRemainingWorkInput({
      projectId: "p1", costCodeId: "cc1", etcOverrideAmount: -1,
    }).ok).toBe(false);
  });
});

describe("forecast EAC with pinned ETC", () => {
  const line = { id: "b1", project_id: "p1", cost_code_id: "cc1", work_package_id: null, budget_amount: 50000 };
  const txn = { project_id: "p1", cost_code_id: "cc1", work_package_id: null, amount: 10000 };
  const commitment = {
    project_id: "p1", cost_code_id: "cc1", work_package_id: null,
    committed_amount: 8000, invoiced_amount: 0, status: "open",
  };

  it("with a projection in scope EAC = actual + ETC (remaining commitment not double-counted)", () => {
    const projection = {
      project_id: "p1", cost_code_id: "cc1", work_package_id: null,
      etc_amount: 20000, etc_source: "rate_table",
    };
    const { lines, totals } = computeCostVarianceEac([line], [txn], [commitment], [projection]);
    expect(lines[0]).toMatchObject({
      etcAmount: 20000, etcSource: "rate_table", forecastEac: 30000,
      remainingCommitment: 8000, varianceAmount: 20000,
    });
    expect(totals).toMatchObject({ etcAmount: 20000, etcSource: "rate_table", forecastEac: 30000 });
  });

  it("without a projection EAC = actual + remaining commitment, ETC labeled none", () => {
    const { lines } = computeCostVarianceEac([line], [txn], [commitment], []);
    expect(lines[0]).toMatchObject({ etcAmount: 0, etcSource: "none", forecastEac: 18000 });
  });

  it("manual override ETC is labeled; packaged projection only hits its package line", () => {
    const packaged = {
      project_id: "p1", cost_code_id: "cc1", work_package_id: "wp1",
      etc_amount: 5000, etc_source: "manual_override",
    };
    const whole = computeCostVarianceEac([line], [txn], [], [packaged]);
    expect(whole.lines[0]).toMatchObject({ etcManual: 5000, etcSource: "manual_override", forecastEac: 15000 });
    const narrow = computeCostVarianceEac(
      [{ ...line, work_package_id: "wp2" }], [], [], [packaged],
    );
    expect(narrow.lines[0]).toMatchObject({ etcAmount: 0, etcSource: "none", forecastEac: 0 });
  });
});
