import { describe, expect, it } from "vitest";
import {
  manpowerBillingRates,
  rateIdentity,
  selectRateTable,
  validateEquipmentRateInput,
  validateManpowerRateInput,
  validateMaterialRateInput,
  validateRateTableInput,
} from "./costRates";

describe("validateRateTableInput", () => {
  it("accepts a company version and trims", () => {
    const { ok, value } = validateRateTableInput({
      companyName: " ETS ", name: "2027 rates", effectiveDate: "2027-01-01",
    });
    expect(ok).toBe(true);
    expect(value).toMatchObject({
      company_name: "ETS", name: "2027 rates", effective_date: "2027-01-01", notes: null,
    });
  });

  it("refuses blank company/name and impossible dates (negative controls)", () => {
    expect(validateRateTableInput({ name: "x", effectiveDate: "2027-01-01" }).ok).toBe(false);
    expect(validateRateTableInput({ companyName: "ETS", effectiveDate: "2027-01-01" }).ok).toBe(false);
    expect(validateRateTableInput({ companyName: "ETS", name: "x", effectiveDate: "2027-02-30" }).ok).toBe(false);
    expect(validateRateTableInput({ companyName: "ETS", name: "x", effectiveDate: "01/01/2027" }).ok).toBe(false);
  });
});

describe("rate validators", () => {
  it("manpower: ST required, OT/DT optional, negatives refused", () => {
    expect(validateManpowerRateInput({ craft: "Fitter", stRate: 80 }).ok).toBe(true);
    expect(validateManpowerRateInput({ craft: "Fitter" }).ok).toBe(false);
    expect(validateManpowerRateInput({ craft: "Fitter", stRate: -1 }).ok).toBe(false);
    expect(validateManpowerRateInput({ craft: "Fitter", stRate: 80, burdenPct: "abc" }).ok).toBe(false);
    const { value } = validateManpowerRateInput({ craft: "Fitter", stRate: "80.50" });
    expect(value).toMatchObject({ st_rate: 80.5, ot_rate: null, per_diem_per_day: 0 });
  });

  it("equipment: at least one tier, whole minimum days", () => {
    expect(validateEquipmentRateInput({ equipmentType: "Crane" }).ok).toBe(false);
    expect(validateEquipmentRateInput({ equipmentType: "Crane", dailyRate: 500 }).ok).toBe(true);
    expect(validateEquipmentRateInput({ equipmentType: "Crane", dailyRate: 500, minRentalDays: 1.5 }).ok).toBe(false);
    // PATCH clearing the last tier is refused against the merged row.
    const cleared = validateEquipmentRateInput(
      { dailyRate: null },
      { partial: true, existing: { daily_rate: 500, weekly_rate: null } },
    );
    expect(cleared.ok).toBe(false);
    const kept = validateEquipmentRateInput(
      { dailyRate: null },
      { partial: true, existing: { daily_rate: 500, weekly_rate: 2000 } },
    );
    expect(kept.ok).toBe(true);
  });

  it("material: unit price required, percents default 0", () => {
    expect(validateMaterialRateInput({ materialName: "Pipe" }).ok).toBe(false);
    const { ok, value } = validateMaterialRateInput({ materialName: "Pipe", unitPrice: 12 });
    expect(ok).toBe(true);
    expect(value).toMatchObject({ unit_price: 12, markup_pct: 0, tax_pct: 0, freight_per_unit: 0 });
  });

  it("identity is case-insensitive; operated and bare are distinct", () => {
    expect(rateIdentity("manpower", { craft: " Fitter " })).toBe(rateIdentity("manpower", { craft: "FITTER" }));
    expect(rateIdentity("equipment", { equipment_type: "Crane", operated: true }))
      .not.toBe(rateIdentity("equipment", { equipment_type: "crane", operated: false }));
  });
});

describe("selectRateTable (effective-date selection)", () => {
  const tables = [
    { id: "t2026", company_name: "ETS", name: "2026", effective_date: "2026-01-01", created_at: "2026-01-01" },
    { id: "t2027", company_name: "ETS", name: "2027", effective_date: "2027-01-01", created_at: "2026-12-01" },
    { id: "tOther", company_name: "Acme", name: "2027", effective_date: "2027-01-01", created_at: "2026-12-01" },
  ];

  it("picks the latest version effective on/before the as-of date", () => {
    expect(selectRateTable(tables, "ETS", "2026-12-24").id).toBe("t2026");
    expect(selectRateTable(tables, "ets", "2027-01-01").id).toBe("t2027");
    expect(selectRateTable(tables, "ETS", "2028-06-01").id).toBe("t2027");
  });

  it("future-only or unknown company prices nothing (negative controls)", () => {
    expect(selectRateTable(tables, "ETS", "2025-12-31")).toBeNull();
    expect(selectRateTable(tables, "Nobody", "2027-06-01")).toBeNull();
    expect(selectRateTable([], "ETS", "2027-06-01")).toBeNull();
  });
});

describe("manpowerBillingRates", () => {
  it("burden then markup, sequential; blank OT/DT derive 1.5x/2x", () => {
    const billing = manpowerBillingRates({
      st_rate: 100, ot_rate: null, dt_rate: null, burden_pct: 10, markup_pct: 10,
    });
    // 100 * 1.10 * 1.10 = 121 (not 120 additive).
    expect(billing.st).toBe(121);
    expect(billing.ot).toBe(181.5);
    expect(billing.dt).toBe(242);
    expect(billing.otDerived).toBe(true);
  });

  it("explicit OT/DT win over derivation", () => {
    const billing = manpowerBillingRates({
      st_rate: 100, ot_rate: 140, dt_rate: 190, burden_pct: 0, markup_pct: 0,
    });
    expect(billing).toMatchObject({ st: 100, ot: 140, dt: 190, otDerived: false, dtDerived: false });
  });
});
