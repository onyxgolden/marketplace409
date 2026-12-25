// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CostDailyLogsSection from "./CostDailyLogsSection";
import { clearSWRCache } from "@/hooks/swrCache";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const CODES = [{ id: "cc1", parent_id: null, code: "01-100", name: "Supervision", depth: 0 }];
const PROJECTS = [{ id: "p1", label: "TA-27 — Turnaround (Acme / Plant 1)" }];
const LOGS = [
  {
    id: "log1", project_id: "p1", cost_code_id: "cc1", company_name: "ETS",
    log_date: "2026-12-21", rate_table_name: "2026 rates",
    rate_table_effective_date: "2026-01-01",
    totals: { effectiveTotal: 6512, estimatedOpenAmount: 1452 },
    lines: [
      {
        id: "l1", kind: "manpower", label: "Pipefitter", status: "billed",
        estimate_source: "rate_table", estimated_amount: 4560,
        billed_amount: 5000, varianceAmount: 440, variancePct: 9.65,
        estimate_breakdown: {},
      },
      {
        id: "l2", kind: "equipment", label: "50-ton crane", status: "estimated",
        estimate_source: "rate_table", estimated_amount: 1452,
        billed_amount: null, varianceAmount: null, variancePct: null,
        estimate_breakdown: { tierLabel: "1 month", operatorNote: null },
      },
    ],
  },
];
const SUMMARY = {
  totals: {
    estimatedOpenAmount: 1452, billedAmount: 5000, reconciledAmount: 0,
    varianceAmount: 440, variancePct: 9.65,
  },
  aged: [{
    id: "l9", label: "Welder", estimated_amount: 900,
    agedReason: "still estimated 20 days after the log date — no billing yet",
  }],
};
const RENTALS = [
  {
    id: "r1", equipment_type: "50-ton crane", operated: true, status: "estimated",
    estimate_source: "rate_table", estimated_amount: 13600, billed_amount: null,
    varianceAmount: null, variancePct: null,
    on_rent_date: "2026-12-01", planned_off_rent_date: "2026-12-25",
    actual_off_rent_date: "2026-12-08", expected_billed_amount: 5600,
    estimate_breakdown: {
      tierBoundaryCrossed: true, plannedTierLabel: "1 month", actualTierLabel: "1 week",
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
  for (let i = 0; i < 6; i += 1) {
    // Two SWR queries (logs + rentals) settle over several microtasks.
    await act(async () => { await Promise.resolve(); });
  }
}

describe("CostDailyLogsSection", () => {
  let mounted;
  beforeEach(() => {
    clearSWRCache();
    vi.stubGlobal("fetch", vi.fn(async (path) => ({
      ok: true,
      json: async () => {
        const url = String(path);
        if (url.includes("daily-logs")) return { success: true, dailyLogs: LOGS, summary: SUMMARY };
        if (url.includes("rentals")) return { success: true, rentals: RENTALS };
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

  it("renders logs with status, variance, pinned basis, aged items, and actions", async () => {
    mounted = mount(<CostDailyLogsSection costCodes={CODES} projects={PROJECTS} />);
    await flush();
    const text = mounted.container.textContent;
    expect(text).toContain("ETS — 2026-12-21");
    expect(text).toContain('priced from "2026 rates" (effective 2026-01-01, pinned)');
    expect(text).toContain("Pipefitter");
    expect(text).toContain("Billed");
    expect(text).toContain("variance $440.00 (9.65%)");
    expect(text).toContain("tier 1 month");
    expect(text).toContain("Aged unreconciled (1)");
    expect(text).toContain("still estimated 20 days");
    const buttons = [...mounted.container.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toContain("Mark billed");
    expect(buttons).toContain("Mark reconciled");
    expect(buttons).toContain("Back to estimated");
    expect(buttons).toContain("Save daily log (estimated)");
    expect(buttons).toContain("Generate report");
    expect(buttons).toContain("Pin snapshot");
  });

  it("renders rentals with expected billed and the tier-boundary change", async () => {
    mounted = mount(<CostDailyLogsSection costCodes={CODES} projects={PROJECTS} />);
    await flush();
    const text = mounted.container.textContent;
    expect(text).toContain("50-ton crane (operated)");
    expect(text).toContain("expected billed $5,600.00");
    expect(text).toContain("tier changed 1 month → 1 week");
    expect(text).toContain("Save rental (estimated)");
  });

  it("shows the not-applied banner instead of a broken section (negative control)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      json: async () => ({
        error: "Cost Tracking is not available yet — the database change for this feature has not been applied.",
        notApplied: true,
      }),
    })));
    mounted = mount(<CostDailyLogsSection costCodes={CODES} projects={PROJECTS} />);
    await flush();
    expect(mounted.container.textContent).toContain("has not been applied");
  });
});
