// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CostTransactionsSection from "./CostTransactionsSection";
import CostBudgetsSection from "./CostBudgetsSection";
import CostCommitmentsSection from "./CostCommitmentsSection";
import { clearSWRCache } from "@/hooks/swrCache";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const CODES = [
  { id: "cc1", parent_id: null, code: "01-100", name: "Supervision", depth: 0 },
];
const PROJECTS = [{ id: "p1", label: "TA-27 — Turnaround (Acme / Plant 1)" }];
const TRANSACTIONS = [
  {
    id: "t1", project_id: "p1", cost_code_id: "cc1", work_package_id: null,
    txn_date: "2026-12-24", amount: 500, quantity: null, man_hours: 40,
    vendor: "Acme", po_ref: "PO-9", tags: ["area-1"],
  },
];
const BUDGETS = [
  {
    id: "b1", project_id: "p1", cost_code_id: "cc1", work_package_id: null,
    budget_amount: 1000, budget_hours: 80, actualAmount: 500, actualHours: 40,
    committedAmount: 400, invoicedAmount: 100, remainingCommitment: 300,
    etcAmount: 0, etcManual: 0, etcSource: "none", projectionCount: 0,
    forecastEac: 800, varianceAmount: 200, variancePct: 20,
    budgetVsActualVarianceAmount: 500, budgetVsActualVariancePct: 50,
    transactionCount: 1, commitmentCount: 1,
  },
];
const TOTALS = {
  lineCount: 1, budgetAmount: 1000, actualAmount: 500, committedAmount: 400,
  invoicedAmount: 100, remainingCommitment: 300, etcAmount: 0, etcManual: 0,
  etcSource: "none", projectionCount: 0,
  forecastEac: 800, varianceAmount: 200, variancePct: 20, mayDoubleCount: false,
};
const UNBUDGETED = [
  {
    project_id: "p1", cost_code_id: "cc1", work_package_id: "wp9",
    budget_amount: 0, actualAmount: 50, committedAmount: 250,
    remainingCommitment: 250, forecastEac: 300, variancePct: null,
  },
];
const COMMITMENTS = [
  {
    id: "c1", project_id: "p1", cost_code_id: "cc1", work_package_id: null,
    commitment_type: "po", vendor: "Acme", commitment_ref: "PO-9",
    committed_amount: 400, invoiced_amount: 100, status: "partially_invoiced",
    remainingExposure: 300, commitment_date: "2026-12-24", description: "Steel",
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
  });
}

describe("CostTransactionsSection + CostCommitmentsSection + CostBudgetsSection", () => {
  let mounted;
  beforeEach(() => {
    clearSWRCache();
    vi.stubGlobal("fetch", vi.fn(async (path) => ({
      ok: true,
      json: async () => (String(path).includes("budgets")
        ? { success: true, budgets: BUDGETS, totals: TOTALS, unbudgetedScopes: UNBUDGETED }
        : String(path).includes("commitments")
          ? { success: true, commitments: COMMITMENTS }
          : { success: true, transactions: TRANSACTIONS }),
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

  it("renders transactions with project/code labels and edit/delete", async () => {
    mounted = mount(<CostTransactionsSection costCodes={CODES} projects={PROJECTS} />);
    await flush();
    const text = mounted.container.textContent;
    expect(text).toContain("$500.00");
    expect(text).toContain("01-100 Supervision");
    expect(text).toContain("TA-27");
    expect(text).toContain("Add transaction");
    const buttons = [...mounted.container.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toContain("Edit");
    expect(buttons).toContain("Delete");
  });

  it("renders budget/committed/actual/forecast EAC and variance with history/edit/delete", async () => {
    mounted = mount(<CostBudgetsSection costCodes={CODES} projects={PROJECTS} />);
    await flush();
    const text = mounted.container.textContent;
    expect(text).toContain("Budget $1,000.00");
    expect(text).toContain("Committed $400.00");
    expect(text).toContain("Actual $500.00");
    expect(text).toContain("Remaining commitment $300.00");
    expect(text).toContain("Forecast EAC $800.00");
    expect(text).toContain("no ETC projection yet");
    expect(text).toContain("Variance $200.00 (20%)");
    expect(text).toContain("Budget vs actual variance $500.00 (50%)");
    expect(text).toContain("Totals (1 budget line)");
    expect(text).toContain("Spending with no budget line covering it");
    const buttons = [...mounted.container.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toContain("History");
    expect(buttons).toContain("Add budget");
  });

  it("renders commitments with vendor, status, and remaining exposure", async () => {
    mounted = mount(<CostCommitmentsSection costCodes={CODES} projects={PROJECTS} />);
    await flush();
    const text = mounted.container.textContent;
    expect(text).toContain("01-100 Supervision");
    expect(text).toContain("Acme");
    expect(text).toContain("Purchase order PO-9");
    expect(text).toContain("Partially invoiced");
    expect(text).toContain("Committed $400.00");
    expect(text).toContain("Invoiced $100.00");
    expect(text).toContain("Remaining $300.00");
    const buttons = [...mounted.container.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toContain("Add commitment");
    expect(buttons).toContain("Edit");
    expect(buttons).toContain("Delete");
  });

  it("shows the not-applied banner instead of a broken section (negative control)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      json: async () => ({
        error: "Cost Tracking is not available yet — the database change for this feature has not been applied.",
        notApplied: true,
      }),
    })));
    mounted = mount(<CostBudgetsSection costCodes={CODES} projects={PROJECTS} />);
    await flush();
    expect(mounted.container.textContent).toContain("has not been applied");
  });
});
