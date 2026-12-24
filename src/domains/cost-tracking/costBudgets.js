// FORGE Cost Tracking -- budget line domain logic + variance (pure, no I/O).
//
// A budget line is the budget for one project + cost code (+ optional work
// package): budget amount, optional budget quantity/hours. One line per
// scope (unique index in the migration); every change appends a revision row
// by DB trigger. Variance is computed here, not in SQL, so the scope rule
// has one tested definition:
//
//   A budget line WITH a work package counts only transactions on that
//   package. A budget line with NO work package covers every transaction
//   for that project + cost code, packaged or not.
//
// Variance $ = budget - actual (positive = under budget / money remaining).
// Variance % = variance / budget * 100, null when the budget is zero (never
// divide by zero, never show Infinity%).

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

function pick(body, camel, snake) {
  if (camel in body) return { present: true, value: body[camel] };
  if (snake in body) return { present: true, value: body[snake] };
  return { present: false, value: undefined };
}

function finiteNumber(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const number = Number(raw);
  return Number.isFinite(number) ? number : NaN;
}

export function validateCostBudgetInput(input, { partial = false } = {}) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};

  for (const [camel, snake, label] of [
    ["projectId", "project_id", "A project"],
    ["costCodeId", "cost_code_id", "A cost code"],
  ]) {
    if (!partial || camel in body || snake in body) {
      const id = trimmed(pick(body, camel, snake).value);
      if (!id) errors[camel] = `${label} is required.`;
      else value[snake] = id;
    }
  }

  const workPackage = pick(body, "workPackageId", "work_package_id");
  if (workPackage.present) {
    if (workPackage.value === null || workPackage.value === "") value.work_package_id = null;
    else if (!trimmed(workPackage.value)) errors.workPackageId = "Work package must be a record or none.";
    else value.work_package_id = trimmed(workPackage.value);
  } else if (!partial) {
    value.work_package_id = null;
  }

  if (!partial || "budgetAmount" in body || "budget_amount" in body) {
    const amount = finiteNumber(pick(body, "budgetAmount", "budget_amount").value);
    if (amount === null) errors.budgetAmount = "A budget amount is required.";
    else if (Number.isNaN(amount) || amount < 0) errors.budgetAmount = "Budget amount must be zero or more.";
    else value.budget_amount = amount;
  }

  for (const [camel, snake, label] of [
    ["budgetQuantity", "budget_quantity", "Budget quantity"],
    ["budgetHours", "budget_hours", "Budget hours"],
  ]) {
    const { present, value: raw } = pick(body, camel, snake);
    if (!present) {
      if (!partial) value[snake] = null;
      continue;
    }
    const number = finiteNumber(raw);
    if (number === null) value[snake] = null;
    else if (Number.isNaN(number) || number < 0) errors[camel] = `${label} must be zero or more.`;
    else value[snake] = number;
  }

  const reason = pick(body, "revisionReason", "revision_reason");
  if (reason.present) {
    const text = trimmed(reason.value);
    if (text.length > 500) errors.revisionReason = "Reason is too long (500 characters max).";
    else value.revision_reason = text || null;
  } else if (!partial) {
    value.revision_reason = null;
  }

  return { ok: Object.keys(errors).length === 0, errors, value };
}

function round2(number) {
  return Math.round((number + Number.EPSILON) * 100) / 100;
}

function num(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

export function transactionInBudgetScope(budgetLine, transaction) {
  if (transaction.project_id !== budgetLine.project_id) return false;
  if (transaction.cost_code_id !== budgetLine.cost_code_id) return false;
  if (budgetLine.work_package_id) return transaction.work_package_id === budgetLine.work_package_id;
  return true;
}

// Enrich each budget line with actuals from transactions and the variance.
// Input rows are plain DB-shaped objects; numeric columns may arrive as
// strings from PostgREST, so everything is coerced.
export function computeBudgetVariance(budgetLines, transactions) {
  return (budgetLines || []).map((line) => {
    const scoped = (transactions || []).filter((txn) => transactionInBudgetScope(line, txn));
    const actualAmount = round2(scoped.reduce((sum, txn) => sum + num(txn.amount), 0));
    const actualQuantity = round2(scoped.reduce((sum, txn) => sum + num(txn.quantity), 0));
    const actualHours = round2(scoped.reduce((sum, txn) => sum + num(txn.man_hours), 0));
    const budgetAmount = round2(num(line.budget_amount));
    const varianceAmount = round2(budgetAmount - actualAmount);
    const variancePct = budgetAmount === 0 ? null : round2((varianceAmount / budgetAmount) * 100);
    return {
      ...line,
      budget_amount: budgetAmount,
      actualAmount,
      actualQuantity,
      actualHours,
      varianceAmount,
      variancePct,
      transactionCount: scoped.length,
    };
  });
}
