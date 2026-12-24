import { describe, expect, it } from "vitest";
import {
  commitmentConsistencyError,
  computeCostVarianceEac,
  computeVarianceByCostCode,
  remainingExposure,
  validateCostCommitmentInput,
} from "./costCommitments";

const valid = { projectId: "p1", costCodeId: "cc1", committedAmount: 10000 };

describe("validateCostCommitmentInput", () => {
  it("normalizes a create payload with defaults (PO, open, invoiced 0)", () => {
    const { ok, value } = validateCostCommitmentInput({
      ...valid, vendor: " Acme ", reference: "PO-9", commitmentDate: "2026-12-24",
      description: "Steel",
    });
    expect(ok).toBe(true);
    expect(value).toMatchObject({
      project_id: "p1", cost_code_id: "cc1", work_package_id: null,
      commitment_type: "po", vendor: "Acme", commitment_ref: "PO-9",
      committed_amount: 10000, invoiced_amount: 0, status: "open",
      commitment_date: "2026-12-24", description: "Steel",
    });
  });

  it("accepts snake_case and po_ref/comment aliases", () => {
    const { ok, value } = validateCostCommitmentInput({
      project_id: "p1", cost_code_id: "cc1", commitment_type: "subcontract",
      committed_amount: "5000", invoiced_amount: 1000, status: "partially_invoiced",
      po_ref: "SUB-1", comment: "Erection",
    });
    expect(ok).toBe(true);
    expect(value).toMatchObject({
      commitment_type: "subcontract", commitment_ref: "SUB-1",
      description: "Erection", status: "partially_invoiced",
    });
  });

  it("derives status from amounts when none is given", () => {
    expect(validateCostCommitmentInput({ ...valid, invoicedAmount: 250 }).value.status)
      .toBe("partially_invoiced");
    expect(validateCostCommitmentInput({ ...valid, invoicedAmount: 10000 }).value.status)
      .toBe("closed");
  });

  it("refuses over-invoicing in plain words (negative control)", () => {
    const result = validateCostCommitmentInput({
      ...valid, invoicedAmount: 10001, status: "closed",
    });
    expect(result.ok).toBe(false);
    expect(result.errors.status).toMatch(/change order/);
  });

  it("refuses status/amount mismatches (negative controls)", () => {
    for (const patch of [
      { invoicedAmount: 100, status: "open" },
      { invoicedAmount: 0, status: "partially_invoiced" },
      { invoicedAmount: 10000, status: "partially_invoiced" },
      { status: "pending" },
      { commitmentType: "handshake" },
      { committedAmount: -1 },
      { invoicedAmount: "lots" },
      { commitmentDate: "2026-02-30" },
      { projectId: "" },
    ]) {
      expect(validateCostCommitmentInput({ ...valid, ...patch }).ok).toBe(false);
    }
  });

  it("closed early (invoiced < committed) and reopened shapes are valid", () => {
    expect(validateCostCommitmentInput({
      ...valid, invoicedAmount: 4000, status: "closed",
    }).ok).toBe(true);
    expect(validateCostCommitmentInput({
      ...valid, invoicedAmount: 4000, status: "partially_invoiced",
    }).ok).toBe(true);
  });

  it("partial mode returns only present fields; consistency checked when full picture present", () => {
    expect(validateCostCommitmentInput({ vendor: "Acme" }, { partial: true }).value)
      .toEqual({ vendor: "Acme" });
    const bad = validateCostCommitmentInput(
      { committedAmount: 100, invoicedAmount: 200, status: "closed" }, { partial: true },
    );
    expect(bad.ok).toBe(false);
  });
});

describe("commitmentConsistencyError / remainingExposure", () => {
  it("transition table: open->partially/closed, partially->closed, closed->reopen", () => {
    // open -> partially_invoiced once invoicing starts
    expect(commitmentConsistencyError({ status: "partially_invoiced", committedAmount: 100, invoicedAmount: 40 })).toBeNull();
    // open -> closed with nothing invoiced (cancelled PO)
    expect(commitmentConsistencyError({ status: "closed", committedAmount: 100, invoicedAmount: 0 })).toBeNull();
    // partially -> closed early
    expect(commitmentConsistencyError({ status: "closed", committedAmount: 100, invoicedAmount: 40 })).toBeNull();
    // closed -> open only when nothing was ever invoiced
    expect(commitmentConsistencyError({ status: "open", committedAmount: 100, invoicedAmount: 0 })).toBeNull();
    expect(commitmentConsistencyError({ status: "open", committedAmount: 100, invoicedAmount: 40 })).toMatch(/Partially invoiced/);
    // closed -> partially_invoiced reopen
    expect(commitmentConsistencyError({ status: "partially_invoiced", committedAmount: 100, invoicedAmount: 40 })).toBeNull();
  });

  it("remaining exposure releases on close", () => {
    expect(remainingExposure({ status: "open", committed_amount: 100, invoiced_amount: 0 })).toBe(100);
    expect(remainingExposure({ status: "partially_invoiced", committed_amount: "100.00", invoiced_amount: "40.00" })).toBe(60);
    expect(remainingExposure({ status: "closed", committed_amount: 100, invoiced_amount: 40 })).toBe(0);
  });
});

describe("computeCostVarianceEac", () => {
  const line = (patch = {}) => ({
    id: "b1", project_id: "p1", cost_code_id: "cc1", work_package_id: null,
    budget_amount: 10000, ...patch,
  });
  const txn = (patch = {}) => ({
    project_id: "p1", cost_code_id: "cc1", work_package_id: null, amount: 1000, ...patch,
  });
  const commitment = (patch = {}) => ({
    project_id: "p1", cost_code_id: "cc1", work_package_id: null,
    committed_amount: 6000, invoiced_amount: 1000, status: "partially_invoiced", ...patch,
  });

  it("EAC = actual + remaining commitment + ETC 0; variance vs forecast and vs actual", () => {
    const { lines, totals } = computeCostVarianceEac([line()], [txn()], [commitment()]);
    expect(lines[0]).toMatchObject({
      budget_amount: 10000, actualAmount: 1000, committedAmount: 6000,
      invoicedAmount: 1000, remainingCommitment: 5000, etcManual: 0,
      forecastEac: 6000, varianceAmount: 4000, variancePct: 40,
      budgetVsActualVarianceAmount: 9000, budgetVsActualVariancePct: 90,
      commitmentCount: 1,
    });
    expect(totals).toMatchObject({
      budgetAmount: 10000, forecastEac: 6000, varianceAmount: 4000,
      variancePct: 40, mayDoubleCount: false, lineCount: 1,
    });
  });

  it("closed commitments count in committed total but add no remaining exposure", () => {
    const closed = commitment({ committed_amount: 2000, invoiced_amount: 1500, status: "closed" });
    const { lines } = computeCostVarianceEac([line()], [txn()], [closed]);
    expect(lines[0].committedAmount).toBe(2000);
    expect(lines[0].remainingCommitment).toBe(0);
    expect(lines[0].forecastEac).toBe(1000);
  });

  it("scope rule: whole-code line covers packaged commitments; packaged line only its package", () => {
    const packaged = commitment({ work_package_id: "wp1" });
    const unpackaged = commitment({ committed_amount: 500, invoiced_amount: 0, status: "open" });
    const whole = computeCostVarianceEac([line()], [], [packaged, unpackaged]);
    expect(whole.lines[0].committedAmount).toBe(6500);
    const narrow = computeCostVarianceEac([line({ work_package_id: "wp1" })], [], [packaged, unpackaged]);
    expect(narrow.lines[0].committedAmount).toBe(6000);
    // The unpackaged commitment has no covering budget line here.
    expect(narrow.unbudgetedScopes).toHaveLength(1);
    expect(narrow.unbudgetedScopes[0]).toMatchObject({
      work_package_id: null, budget_amount: 0, committedAmount: 500,
      forecastEac: 500, varianceAmount: -500, variancePct: null,
    });
  });

  it("other projects/codes never count; they surface as unbudgeted (negative control)", () => {
    const { lines, unbudgetedScopes } = computeCostVarianceEac(
      [line()],
      [txn({ cost_code_id: "cc2", amount: 700 })],
      [commitment({ project_id: "p2" })],
    );
    expect(lines[0].actualAmount).toBe(0);
    expect(lines[0].committedAmount).toBe(0);
    expect(unbudgetedScopes).toHaveLength(2);
  });

  it("rollup flags whole-code + packaged overlap as mayDoubleCount", () => {
    const { totals } = computeCostVarianceEac(
      [line(), line({ id: "b2", work_package_id: "wp1", budget_amount: 4000 })],
      [txn({ work_package_id: "wp1" })],
      [],
    );
    expect(totals.mayDoubleCount).toBe(true);
    expect(totals.budgetAmount).toBe(14000);
  });

  it("zero budget yields null variance % (never Infinity)", () => {
    const { lines, totals } = computeCostVarianceEac([line({ budget_amount: 0 })], [txn()], []);
    expect(lines[0].varianceAmount).toBe(-1000);
    expect(lines[0].variancePct).toBeNull();
    expect(totals.variancePct).toBeNull();
  });
});

describe("computeVarianceByCostCode", () => {
  it("groups by project+code ignoring package, incl. unbudgeted codes", () => {
    const rows = computeVarianceByCostCode(
      [{ project_id: "p1", cost_code_id: "cc1", work_package_id: "wp1", budget_amount: 5000 }],
      [
        { project_id: "p1", cost_code_id: "cc1", work_package_id: null, amount: 1000 },
        { project_id: "p1", cost_code_id: "cc2", work_package_id: null, amount: 300 },
      ],
      [{
        project_id: "p1", cost_code_id: "cc1", work_package_id: null,
        committed_amount: 2000, invoiced_amount: 500, status: "partially_invoiced",
      }],
    );
    expect(rows).toHaveLength(2);
    const cc1 = rows.find((row) => row.cost_code_id === "cc1");
    expect(cc1).toMatchObject({
      budget_amount: 5000, actualAmount: 1000, committedAmount: 2000,
      remainingCommitment: 1500, forecastEac: 2500, varianceAmount: 2500,
      variancePct: 50, mayDoubleCount: false,
    });
    const cc2 = rows.find((row) => row.cost_code_id === "cc2");
    expect(cc2).toMatchObject({ budget_amount: 0, forecastEac: 300, variancePct: null });
  });
});
