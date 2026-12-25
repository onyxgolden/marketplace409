// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CostRatesSection from "./CostRatesSection";
import CostProjectionSection from "./CostProjectionSection";
import { clearSWRCache } from "@/hooks/swrCache";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const CODES = [{ id: "cc1", parent_id: null, code: "01-100", name: "Supervision", depth: 0 }];
const PROJECTS = [{ id: "p1", label: "TA-27 — Turnaround (Acme / Plant 1)" }];
const RATE_TABLES = [
  {
    id: "rt1", company_name: "ETS", name: "2027 rates", effective_date: "2027-01-01",
    rateCounts: { manpower: 1, equipment: 1, material: 1 },
  },
];
const RATES = {
  manpower: [{
    id: "m1", craft: "Pipefitter", st_rate: 80, ot_rate: 120, dt_rate: null,
    per_diem_per_day: 100, burden_pct: 0, markup_pct: 0,
  }],
  equipment: [{
    id: "e1", equipment_type: "50-ton crane", operated: true,
    hourly_rate: null, daily_rate: 1000, weekly_rate: 4000, monthly_rate: 12000,
    min_rental_days: 7, fuel_burn_gph: 5, fuel_price_per_gal: 4, operator_craft: "Crane operator",
  }],
  material: [{
    id: "mat1", material_name: "6in pipe", unit_of_measure: "LF",
    unit_price: 10, markup_pct: 10, tax_pct: 10, freight_per_unit: 1,
  }],
};
const REMAINING = [
  {
    id: "rw1", project_id: "p1", cost_code_id: "cc1", work_package_id: null,
    rate_table_id: "rt1", company_name: "ETS", as_of_date: "2026-12-24",
    remaining_quantity: null, etc_override_amount: null,
    lines: {
      manpower: [{ craft: "Pipefitter", st_hours: 100, ot_hours: 20, dt_hours: 0, per_diem_days: 15 }],
      equipment: [{
        equipment_type: "50-ton crane", operated: true, units: 2, planned_rental_days: 6,
      }],
      material: [{ material_name: "6in pipe", quantity: 100 }],
    },
    latestProjection: {
      id: "proj1", etc_amount: 34810, etc_source: "rate_table",
      rate_table_name: "2027 rates", rate_table_company: "ETS",
      rate_table_effective_date: "2027-01-01", as_of_date: "2026-12-24",
      breakdown: {
        manpowerTotal: 10400, perDiemTotal: 1500, equipmentTotal: 21600, materialTotal: 1310,
        equipment: [{ equipmentType: "50-ton crane", tierLabel: "1 week", minimumApplied: true, minRentalDays: 7 }],
      },
    },
  },
  {
    id: "rw2", project_id: "p1", cost_code_id: "cc1", work_package_id: null,
    rate_table_id: null, company_name: null, as_of_date: null,
    etc_override_amount: 5000,
    lines: { manpower: [], equipment: [], material: [] },
    latestProjection: {
      id: "proj2", etc_amount: 5000, etc_source: "manual_override", as_of_date: "2026-12-24",
      breakdown: { manpowerTotal: 0, perDiemTotal: 0, equipmentTotal: 0, materialTotal: 0, equipment: [] },
    },
  },
];

function mount(element) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(element));
  return { container, root };
}
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("CostRatesSection + CostProjectionSection", () => {
  let mounted;
  beforeEach(() => {
    clearSWRCache();
    vi.stubGlobal("fetch", vi.fn(async (path) => ({
      ok: true,
      json: async () => {
        const url = String(path);
        if (url.includes("/rates")) return { success: true, rateTable: RATE_TABLES[0], rates: RATES };
        if (url.includes("rate-tables")) return { success: true, rateTables: RATE_TABLES };
        if (url.includes("remaining-work")) return { success: true, remainingWork: REMAINING };
        return { success: true };
      },
    })));
  });
  afterEach(() => {
    if (mounted) {
      act(() => mounted.root.unmount());
      mounted.container.remove();
      mounted = null;
    }
    vi.unstubAllGlobals();
  });

  it("renders company versions and manpower rates with edit/delete", async () => {
    mounted = mount(<CostRatesSection />);
    await flush();
    const text = mounted.container.textContent;
    expect(text).toContain("ETS — 2027 rates");
    expect(text).toContain("Effective 2027-01-01");
    expect(text).toContain("Pipefitter");
    expect(text).toContain("ST $80.00/hr");
    expect(text).toContain("per diem $100.00/day");
    expect(text).toContain("Add rate table");
    const buttons = [...mounted.container.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toContain("Manpower");
    expect(buttons).toContain("Equipment");
    expect(buttons).toContain("Material");
    expect(buttons).toContain("Edit");
    expect(buttons).toContain("Delete");
  });

  it("renders remaining work with pinned ETC, tier/minimum, and manual label", async () => {
    mounted = mount(<CostProjectionSection costCodes={CODES} projects={PROJECTS} />);
    await flush();
    const text = mounted.container.textContent;
    expect(text).toContain("01-100 Supervision");
    expect(text).toContain("Pipefitter: 100 ST / 20 OT / 0 DT hrs");
    expect(text).toContain("ETC $34,810.00");
    expect(text).toContain('priced from "2027 rates" (ETS, effective 2027-01-01)');
    expect(text).toContain("50-ton crane: 1 week (7-day minimum applied)");
    expect(text).toContain("manual ETC override $5,000.00");
    expect(text).toContain("ETC $5,000.00 — manual ETC override");
    const buttons = [...mounted.container.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toContain("Run projection");
    expect(buttons).toContain("Add remaining work");
    expect(buttons).toContain("Delete projection");
  });

  it("shows the not-applied banner instead of broken sections (negative control)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      json: async () => ({
        error: "Cost Tracking is not available yet — the database change for this feature has not been applied.",
        notApplied: true,
      }),
    })));
    mounted = mount(<CostProjectionSection costCodes={CODES} projects={PROJECTS} />);
    await flush();
    expect(mounted.container.textContent).toContain("has not been applied");
  });
});
