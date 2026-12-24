import { describe, expect, it } from "vitest";
import { computeBudgetVariance, validateCostBudgetInput } from "./costBudgets";

const valid = { projectId: "p1", costCodeId: "cc1", budgetAmount: 10000 };

describe("validateCostBudgetInput", () => {
  it("normalizes a create payload with optional quantity/hours/reason", () => {
    const { ok, value } = validateCostBudgetInput({
      ...valid, budgetQuantity: "500", budgetHours: 800, revisionReason: "Original budget",
    });
    expect(ok).toBe(true);
    expect(value).toMatchObject({
      project_id: "p1", cost_code_id: "cc1", work_package_id: null,
      budget_amount: 10000, budget_quantity: 500, budget_hours: 800,
      revision_reason: "Original budget",
    });
  });

  it("rejects missing scope and negative budget figures (negative controls)", () => {
    for (const patch of [
      { projectId: "" }, { costCodeId: null }, { budgetAmount: "" },
      { budgetAmount: -1 }, { budgetQuantity: -5 }, { budgetHours: "many" },
    ]) {
      expect(validateCostBudgetInput({ ...valid, ...patch }).ok).toBe(false);
    }
  });

  it("partial mode returns only present fields", () => {
    const { ok, value } = validateCostBudgetInput({ budgetAmount: 12000 }, { partial: true });
    expect(ok).toBe(true);
    expect(value).toEqual({ budget_amount: 12000 });
  });
});

describe("computeBudgetVariance", () => {
  const line = (patch = {}) => ({
    id: "b1", project_id: "p1", cost_code_id: "cc1", work_package_id: null,
    budget_amount: 10000, ...patch,
  });
  const txn = (patch = {}) => ({
    project_id: "p1", cost_code_id: "cc1", work_package_id: null,
    amount: 100, quantity: 2, man_hours: 8, ...patch,
  });

  it("sums actuals and computes variance $ and %", () => {
    const [result] = computeBudgetVariance([line()], [txn(), txn({ amount: 250.25 })]);
    expect(result.actualAmount).toBe(350.25);
    expect(result.actualQuantity).toBe(4);
    expect(result.actualHours).toBe(16);
    expect(result.varianceAmount).toBe(9649.75);
    expect(result.variancePct).toBe(96.5);
    expect(result.transactionCount).toBe(2);
  });

  it("no-work-package budget covers packaged transactions; packaged budget counts only its package", () => {
    const txns = [txn({ work_package_id: "wp1", amount: 300 }), txn({ amount: 200 })];
    const [whole] = computeBudgetVariance([line()], txns);
    expect(whole.actualAmount).toBe(500);
    const [packaged] = computeBudgetVariance([line({ work_package_id: "wp1" })], txns);
    expect(packaged.actualAmount).toBe(300);
  });

  it("other projects/codes never count (negative control)", () => {
    const [result] = computeBudgetVariance([line()], [
      txn({ project_id: "p2", amount: 999 }),
      txn({ cost_code_id: "cc2", amount: 888 }),
    ]);
    expect(result.actualAmount).toBe(0);
    expect(result.transactionCount).toBe(0);
  });

  it("zero budget yields null variance % (never Infinity), over-budget goes negative", () => {
    const [zero] = computeBudgetVariance([line({ budget_amount: 0 })], [txn({ amount: 50 })]);
    expect(zero.varianceAmount).toBe(-50);
    expect(zero.variancePct).toBeNull();
    const [over] = computeBudgetVariance([line({ budget_amount: 100 })], [txn({ amount: 150 })]);
    expect(over.varianceAmount).toBe(-50);
    expect(over.variancePct).toBe(-50);
  });

  it("coerces string numerics from PostgREST and credits reduce actuals", () => {
    const [result] = computeBudgetVariance(
      [line({ budget_amount: "1000.00" })],
      [txn({ amount: "400.00" }), txn({ amount: "-100.00" })],
    );
    expect(result.budget_amount).toBe(1000);
    expect(result.actualAmount).toBe(300);
    expect(result.varianceAmount).toBe(700);
  });
});
