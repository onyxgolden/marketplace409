// FORGE Cost Tracking -- commitments + full variance / forecast EAC
// (pure, no I/O).
//
// A commitment is a PO or subcontract against a project + cost code
// (+ optional work package): committed amount, invoiced-to-date, status
// open / partially_invoiced / closed. Rules, mirrored by DB checks in
// 20261224140000_forge_cost_commitments.sql:
//
//   * No over-invoicing: invoiced <= committed. A change order raises the
//     committed amount first.
//   * Status agrees with the amounts: open => invoiced = 0;
//     partially_invoiced => 0 < invoiced < committed; closed => any
//     invoiced <= committed (closing early releases the remainder).
//     Reopening a closed commitment is allowed when amounts agree.
//   * Remaining exposure = committed - invoiced while open/partially
//     invoiced, and 0 once closed (remainder released, not forecast).
//
// Forecast EAC per budget line: when a pinned rate-table (or manual
// override) projection covers the line, EAC = actual + ETC -- the ETC is
// the full remaining-work estimate, so adding remaining commitment on top
// would double-count the committed remainder. With no projection in
// scope, EAC = actual + remaining commitment and ETC is 0, labeled
// etcSource "none" in the UI (never a silent placeholder). This assumes
// invoiced amounts are also recorded as actual transactions -- remaining
// exposure excludes invoiced precisely so invoiced cost is counted once,
// through actuals. Decision flagged for cross-review.
//
// Scope rule is the budget scope rule (costBudgets.js): a budget line with
// no work package covers every transaction/commitment for that project +
// cost code; a packaged line counts only its package. That means a
// whole-code line plus packaged lines for the same code overlap, so
// rollup totals (a plain sum of the lines as presented) can double-count;
// totals.mayDoubleCount flags exactly that shape instead of hiding it.
//
// Variance semantics: varianceAmount/variancePct = budget - forecast EAC
// (positive = forecast under budget). The older budget-vs-actual figures
// are kept as budgetVsActualVarianceAmount/Pct. Variance % is null at
// zero budget, never Infinity.

import { computeBudgetVariance, transactionInBudgetScope } from "./costBudgets";

export const COMMITMENT_TYPES = ["po", "subcontract"];
export const COMMITMENT_TYPE_LABELS = { po: "Purchase order", subcontract: "Subcontract" };
export const COMMITMENT_STATUSES = ["open", "partially_invoiced", "closed"];
export const COMMITMENT_STATUS_LABELS = {
  open: "Open",
  partially_invoiced: "Partially invoiced",
  closed: "Closed",
};

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

function pick(body, ...names) {
  for (const name of names) {
    if (name in body) return { present: true, value: body[name] };
  }
  return { present: false, value: undefined };
}

function finiteNumber(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const number = Number(raw);
  return Number.isFinite(number) ? number : NaN;
}

function round2(number) {
  return Math.round((number + Number.EPSILON) * 100) / 100;
}

function num(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

// Plain-words refusal when status/amounts disagree, or null when they
// agree. Used by full validation and by PATCH (merged with the stored row).
export function commitmentConsistencyError({ status, committedAmount, invoicedAmount }) {
  const committed = num(committedAmount);
  const invoiced = num(invoicedAmount);
  if (invoiced > committed) {
    return "Invoiced amount cannot be more than the committed amount. "
      + "Increase the committed amount first (change order) or lower the invoiced amount.";
  }
  if (status === "open" && invoiced > 0) {
    return "This commitment already has invoicing, so it cannot stay Open. "
      + "Use Partially invoiced (or Closed if it is finished).";
  }
  if (status === "partially_invoiced" && invoiced === 0) {
    return "Partially invoiced needs an invoiced amount above zero. "
      + "Use Open until the first invoice lands.";
  }
  if (status === "partially_invoiced" && invoiced >= committed) {
    return "This commitment is invoiced in full, so it cannot be Partially invoiced. "
      + "Use Closed, or increase the committed amount (change order).";
  }
  return null;
}

function deriveStatus(committed, invoiced) {
  if (invoiced === 0) return "open";
  if (invoiced < committed) return "partially_invoiced";
  return "closed";
}

export function validateCostCommitmentInput(input, { partial = false } = {}) {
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

  const type = pick(body, "commitmentType", "commitment_type");
  if (type.present) {
    const text = trimmed(type.value).toLowerCase();
    if (!COMMITMENT_TYPES.includes(text)) {
      errors.commitmentType = "Commitment type must be a purchase order or a subcontract.";
    } else value.commitment_type = text;
  } else if (!partial) {
    value.commitment_type = "po";
  }

  for (const [camel, snake, label, max, aliases] of [
    ["vendor", "vendor", "Vendor", 200, []],
    ["reference", "commitment_ref", "Reference", 200, ["commitmentRef", "poRef", "po_ref", "commitment_ref"]],
    ["description", "description", "Description", 2000, ["comment"]],
  ]) {
    const field = pick(body, camel, snake, ...aliases);
    if (!field.present) {
      if (!partial) value[snake] = null;
      continue;
    }
    if (field.value === null || field.value === "") {
      value[snake] = null;
      continue;
    }
    const text = trimmed(field.value);
    if (!text) errors[camel] = `${label} must be text or blank.`;
    else if (text.length > max) errors[camel] = `${label} is too long (${max} characters max).`;
    else value[snake] = text;
  }

  for (const [camel, snake, label, required] of [
    ["committedAmount", "committed_amount", "Committed amount", true],
    ["invoicedAmount", "invoiced_amount", "Invoiced amount", false],
  ]) {
    const field = pick(body, camel, snake);
    if (!field.present) {
      if (!partial) {
        if (required) errors[camel] = `A ${label.toLowerCase()} is required.`;
        else value[snake] = 0;
      }
      continue;
    }
    const amount = finiteNumber(field.value);
    if (amount === null) {
      if (required) errors[camel] = `A ${label.toLowerCase()} is required.`;
      else value[snake] = 0;
    } else if (Number.isNaN(amount) || amount < 0) {
      errors[camel] = `${label} must be zero or more.`;
    } else value[snake] = round2(amount);
  }

  const status = pick(body, "status");
  if (status.present) {
    const text = trimmed(status.value).toLowerCase();
    if (!COMMITMENT_STATUSES.includes(text)) {
      errors.status = "Status must be Open, Partially invoiced, or Closed.";
    } else value.status = text;
  }

  const date = pick(body, "commitmentDate", "commitment_date");
  if (date.present) {
    if (date.value === null || date.value === "") value.commitment_date = null;
    else {
      const text = trimmed(date.value);
      const parsed = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T00:00:00Z`) : null;
      if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
        errors.commitmentDate = "Commitment date must be a real date (YYYY-MM-DD) or blank.";
      } else value.commitment_date = text;
    }
  } else if (!partial) {
    value.commitment_date = null;
  }

  // Cross-field consistency whenever this payload carries the full picture
  // (always on create; on PATCH only if all three came along -- the route
  // merges with the stored row and re-checks otherwise).
  const hasAmounts = "committed_amount" in value && "invoiced_amount" in value;
  if (!partial && hasAmounts && !errors.status) {
    if (!("status" in value)) {
      value.status = deriveStatus(value.committed_amount, value.invoiced_amount);
    }
    const consistency = commitmentConsistencyError({
      status: value.status,
      committedAmount: value.committed_amount,
      invoicedAmount: value.invoiced_amount,
    });
    if (consistency) errors.status = consistency;
  } else if (partial && hasAmounts && "status" in value && !errors.status) {
    const consistency = commitmentConsistencyError({
      status: value.status,
      committedAmount: value.committed_amount,
      invoicedAmount: value.invoiced_amount,
    });
    if (consistency) errors.status = consistency;
  }

  return { ok: Object.keys(errors).length === 0, errors, value };
}

// Remaining exposure: what is still expected to be spent under this
// commitment. Closed releases the unspent remainder => 0.
export function remainingExposure(commitment) {
  if (!commitment || commitment.status === "closed") return 0;
  return round2(Math.max(num(commitment.committed_amount) - num(commitment.invoiced_amount), 0));
}

export function enrichCommitment(commitment) {
  return { ...commitment, remainingExposure: remainingExposure(commitment) };
}

// Commitments share the budget scope shape (project/code/package).
export const commitmentInBudgetScope = transactionInBudgetScope;

function commitmentTotals(commitments) {
  return {
    committedAmount: round2(commitments.reduce((sum, c) => sum + num(c.committed_amount), 0)),
    invoicedAmount: round2(commitments.reduce((sum, c) => sum + num(c.invoiced_amount), 0)),
    remainingCommitment: round2(commitments.reduce((sum, c) => sum + remainingExposure(c), 0)),
    commitmentCount: commitments.length,
  };
}

// ETC in scope from pinned projections (latest per remaining-work header,
// scope-matched like transactions/commitments). etcManual is the manual-
// override portion; etcSource: none | rate_table | manual_override | mixed.
function etcTotals(projections) {
  const etcAmount = round2((projections || []).reduce((sum, p) => sum + num(p.etc_amount), 0));
  const etcManual = round2((projections || [])
    .filter((p) => p.etc_source === "manual_override")
    .reduce((sum, p) => sum + num(p.etc_amount), 0));
  const sources = new Set((projections || []).map((p) => p.etc_source));
  return {
    etcAmount,
    etcManual,
    etcSource: !projections || projections.length === 0
      ? "none"
      : sources.size > 1 ? "mixed" : [...sources][0],
    projectionCount: (projections || []).length,
  };
}

function forecastFields({ budgetAmount, actualAmount, remainingCommitment, projections = [] }) {
  const etc = etcTotals(projections);
  const forecastEac = etc.projectionCount > 0
    ? round2(actualAmount + etc.etcAmount)
    : round2(actualAmount + remainingCommitment);
  const varianceAmount = round2(budgetAmount - forecastEac);
  const budgetVsActualVarianceAmount = round2(budgetAmount - actualAmount);
  return {
    ...etc,
    forecastEac,
    varianceAmount,
    variancePct: budgetAmount === 0 ? null : round2((varianceAmount / budgetAmount) * 100),
    budgetVsActualVarianceAmount,
    budgetVsActualVariancePct: budgetAmount === 0
      ? null
      : round2((budgetVsActualVarianceAmount / budgetAmount) * 100),
  };
}

// True when some project+code has both a whole-code (no package) budget
// line and packaged lines: those lines overlap, so summing them
// double-counts the packaged scope.
function hasOverlappingBudgetLines(budgetLines) {
  const byScope = new Map();
  for (const line of budgetLines || []) {
    const key = `${line.project_id}\u0001${line.cost_code_id}`;
    const entry = byScope.get(key) || { whole: false, packaged: false };
    if (line.work_package_id) entry.packaged = true;
    else entry.whole = true;
    byScope.set(key, entry);
  }
  return [...byScope.values()].some((entry) => entry.whole && entry.packaged);
}

// Full variance per budget line + rollup totals + scopes that carry
// actuals/commitments but no covering budget line (budget 0, so spend
// there is never hidden). Lines keep every computeBudgetVariance field;
// varianceAmount/Pct now mean budget - forecast EAC, with the old
// budget-vs-actual figures preserved under budgetVsActual*.
export function computeCostVarianceEac(budgetLines, transactions, commitments, projections = []) {
  const lines = computeBudgetVariance(budgetLines, transactions).map((line) => {
    const scoped = (commitments || []).filter((c) => commitmentInBudgetScope(line, c));
    const totals = commitmentTotals(scoped);
    return {
      ...line,
      ...totals,
      ...forecastFields({
        budgetAmount: line.budget_amount,
        actualAmount: line.actualAmount,
        remainingCommitment: totals.remainingCommitment,
        projections: (projections || []).filter((p) => commitmentInBudgetScope(line, p)),
      }),
    };
  });

  const sum = (field) => round2(lines.reduce((total, line) => total + num(line[field]), 0));
  const totals = {
    lineCount: lines.length,
    budgetAmount: sum("budget_amount"),
    actualAmount: sum("actualAmount"),
    committedAmount: sum("committedAmount"),
    invoicedAmount: sum("invoicedAmount"),
    remainingCommitment: sum("remainingCommitment"),
    etcAmount: sum("etcAmount"),
    etcManual: sum("etcManual"),
    etcSource: lines.some((line) => line.etcSource === "mixed")
      || new Set(lines.filter((line) => line.projectionCount > 0).map((line) => line.etcSource)).size > 1
      ? "mixed"
      : (lines.find((line) => line.projectionCount > 0)?.etcSource || "none"),
    projectionCount: lines.reduce((total, line) => total + num(line.projectionCount), 0),
    forecastEac: sum("forecastEac"),
    mayDoubleCount: hasOverlappingBudgetLines(budgetLines),
  };
  totals.varianceAmount = round2(totals.budgetAmount - totals.forecastEac);
  totals.variancePct = totals.budgetAmount === 0
    ? null
    : round2((totals.varianceAmount / totals.budgetAmount) * 100);
  totals.budgetVsActualVarianceAmount = round2(totals.budgetAmount - totals.actualAmount);
  totals.budgetVsActualVariancePct = totals.budgetAmount === 0
    ? null
    : round2((totals.budgetVsActualVarianceAmount / totals.budgetAmount) * 100);

  // Unbudgeted scopes: grouped by project+code+package, kept only when no
  // budget line covers them (whole-code line covers all; packaged line
  // covers only its package).
  const covered = (row) => (budgetLines || []).some((line) => transactionInBudgetScope(line, row));
  const scopes = new Map();
  const scopeFor = (row) => {
    const key = `${row.project_id}\u0001${row.cost_code_id}\u0001${row.work_package_id || ""}`;
    if (!scopes.has(key)) {
      scopes.set(key, {
        project_id: row.project_id,
        cost_code_id: row.cost_code_id,
        work_package_id: row.work_package_id || null,
        budget_amount: 0,
        actualAmount: 0,
        transactionCount: 0,
        commitments: [],
        projections: [],
      });
    }
    return scopes.get(key);
  };
  for (const txn of transactions || []) {
    if (covered(txn)) continue;
    const scope = scopeFor(txn);
    scope.actualAmount = round2(scope.actualAmount + num(txn.amount));
    scope.transactionCount += 1;
  }
  for (const commitment of commitments || []) {
    if (covered(commitment)) continue;
    scopeFor(commitment).commitments.push(commitment);
  }
  for (const projection of projections || []) {
    if (covered(projection)) continue;
    scopeFor(projection).projections.push(projection);
  }
  const unbudgetedScopes = [...scopes.values()].map(({ commitments: scoped, projections: scopedProjections, ...scope }) => {
    const commitmentSums = commitmentTotals(scoped);
    return {
      ...scope,
      ...commitmentSums,
      ...forecastFields({
        budgetAmount: 0,
        actualAmount: scope.actualAmount,
        remainingCommitment: commitmentSums.remainingCommitment,
        projections: scopedProjections,
      }),
    };
  });

  return { lines, totals, unbudgetedScopes };
}

// Per cost code (project + code, work package ignored for grouping):
// budget is the sum of that code's budget lines, actuals/commitments are
// every row for the code. mayDoubleCount flags the whole-code + packaged
// budget overlap, where the budget sum counts packaged scope twice.
export function computeVarianceByCostCode(budgetLines, transactions, commitments, projections = []) {
  const groups = new Map();
  const groupFor = (projectId, costCodeId) => {
    const key = `${projectId}\u0001${costCodeId}`;
    if (!groups.has(key)) {
      groups.set(key, {
        project_id: projectId,
        cost_code_id: costCodeId,
        budget_amount: 0,
        budgetLineCount: 0,
        actualAmount: 0,
        transactionCount: 0,
        commitments: [],
        projections: [],
        lines: [],
      });
    }
    return groups.get(key);
  };
  for (const line of budgetLines || []) {
    const group = groupFor(line.project_id, line.cost_code_id);
    group.budget_amount = round2(group.budget_amount + num(line.budget_amount));
    group.budgetLineCount += 1;
    group.lines.push(line);
  }
  for (const txn of transactions || []) {
    const group = groupFor(txn.project_id, txn.cost_code_id);
    group.actualAmount = round2(group.actualAmount + num(txn.amount));
    group.transactionCount += 1;
  }
  for (const commitment of commitments || []) {
    groupFor(commitment.project_id, commitment.cost_code_id).commitments.push(commitment);
  }
  for (const projection of projections || []) {
    groupFor(projection.project_id, projection.cost_code_id).projections.push(projection);
  }
  return [...groups.values()].map(({ commitments: scoped, projections: scopedProjections, lines, ...group }) => {
    const commitmentSums = commitmentTotals(scoped);
    return {
      ...group,
      ...commitmentSums,
      mayDoubleCount: hasOverlappingBudgetLines(lines),
      ...forecastFields({
        budgetAmount: group.budget_amount,
        actualAmount: group.actualAmount,
        remainingCommitment: commitmentSums.remainingCommitment,
        projections: scopedProjections,
      }),
    };
  });
}
