"use client";

// FORGE Cost Tracking -- budget lines + full variance section of
// /forge/cost. Each line shows budget, committed, actual, remaining
// commitment, forecast EAC (actual + pinned ETC where a projection
// covers the line, else actual + remaining commitment), and variance
// budget-vs-actual alongside -- all computed server-side. Rollup totals
// and unbudgeted scopes render below the lines. Every budget change
// records a revision (DB trigger); History reads it back.

import { useState } from "react";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import { money } from "./CostTransactionsSection";

const TOUCH_TARGET_PX = 44;
const EMPTY_FORM = {
  projectId: "", costCodeId: "", workPackageId: "", budgetAmount: "",
  budgetQuantity: "", budgetHours: "", revisionReason: "",
};

async function api(path, options = {}) {
  const response = await fetch(path, { headers: { "Content-Type": "application/json" }, ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "Something went wrong. Try again.");
  return body;
}

export default function CostBudgetsSection({ costCodes, projects }) {
  const [form, setForm] = useState(EMPTY_FORM);
  const [editingId, setEditingId] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState(null); // { budgetId, revisions }
  const { data, error, isLoading, refresh } = useStaleWhileRevalidate(
    "cost:budgets",
    () => api("/api/forge/cost/budgets"),
    { ttlMs: 10_000 },
  );
  const budgets = data ? data.budgets || [] : null;
  const totals = data ? data.totals || null : null;
  const unbudgetedScopes = data ? data.unbudgetedScopes || [] : [];
  const loadError = error ? error.message || String(error) : null;
  const notApplied = Boolean(loadError && /not been applied/.test(loadError));

  const etcLabel = (row) => {
    if (data?.etcNotApplied) return "ETC not available yet — rate-table database change not applied";
    if (!row.projectionCount) return "no ETC projection yet — forecast uses remaining commitment";
    if (row.etcSource === "manual_override") return `ETC ${money(row.etcAmount)} (manual override)`;
    if (row.etcSource === "mixed") return `ETC ${money(row.etcAmount)} (rate-table + manual override)`;
    return `ETC ${money(row.etcAmount)} (rate-table projection)`;
  };
  const codeLabel = (id) => {
    const code = (costCodes || []).find((entry) => entry.id === id);
    return code ? `${code.code} ${code.name}` : id;
  };
  const projectLabel = (id) => {
    const project = (projects || []).find((entry) => entry.id === id);
    return project ? project.label : id;
  };

  function startEdit(budget) {
    setEditingId(budget.id);
    setForm({
      projectId: budget.project_id, costCodeId: budget.cost_code_id,
      workPackageId: budget.work_package_id || "", budgetAmount: String(budget.budget_amount),
      budgetQuantity: budget.budget_quantity ?? "", budgetHours: budget.budget_hours ?? "",
      revisionReason: "",
    });
    setNotice(null);
  }

  function resetForm() {
    setEditingId(null);
    setForm(EMPTY_FORM);
  }

  async function handleSubmit(event) {
    event.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const payload = {
        projectId: form.projectId,
        costCodeId: form.costCodeId,
        workPackageId: form.workPackageId.trim() || null,
        budgetAmount: form.budgetAmount,
        budgetQuantity: form.budgetQuantity === "" ? null : form.budgetQuantity,
        budgetHours: form.budgetHours === "" ? null : form.budgetHours,
        revisionReason: form.revisionReason || null,
      };
      const body = editingId
        ? await api(`/api/forge/cost/budgets/${editingId}`, { method: "PATCH", body: JSON.stringify(payload) })
        : await api("/api/forge/cost/budgets", { method: "POST", body: JSON.stringify(payload) });
      setNotice(body.message || "Saved.");
      resetForm();
      await refresh();
    } catch (submitError) {
      setNotice(submitError.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(budget) {
    if (!window.confirm(`Delete the ${money(budget.budget_amount)} budget for ${codeLabel(budget.cost_code_id)}? Its history goes with it.`)) return;
    setBusy(true);
    setNotice(null);
    try {
      const body = await api(`/api/forge/cost/budgets/${budget.id}`, { method: "DELETE" });
      setNotice(body.message || "Deleted.");
      if (editingId === budget.id) resetForm();
      if (history && history.budgetId === budget.id) setHistory(null);
      await refresh();
    } catch (deleteError) {
      setNotice(deleteError.message);
    } finally {
      setBusy(false);
    }
  }

  async function toggleHistory(budget) {
    if (history && history.budgetId === budget.id) {
      setHistory(null);
      return;
    }
    setBusy(true);
    try {
      const body = await api(`/api/forge/cost/budgets/${budget.id}/revisions`);
      setHistory({ budgetId: budget.id, revisions: body.revisions || [] });
    } catch (historyError) {
      setNotice(historyError.message);
    } finally {
      setBusy(false);
    }
  }

  const inputClass = "w-full rounded-lg border border-slate-300 px-3 py-2 text-base";
  const labelClass = "block text-sm font-bold text-slate-700";
  const projectOptions = [...(projects || [])];
  if (form.projectId && !projectOptions.some((project) => project.id === form.projectId)) {
    projectOptions.push({ id: form.projectId, label: form.projectId });
  }

  return (
    <section className="flex flex-col gap-4" data-cost-budgets-section>
      <div>
        <h2 className="text-lg font-bold text-slate-950">Budgets, forecast &amp; variance</h2>
        <p className="text-sm text-slate-600">
          One budget per project + cost code (add a work package to narrow it). Forecast EAC is
          actual + ETC where a pinned projection covers the line, otherwise actual + remaining
          commitment. Variance is budget minus forecast — positive means forecast under budget.
        </p>
      </div>

      {notApplied && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm font-bold text-amber-900">
          Cost Tracking is not available yet — the database change for this feature has not been applied.
        </div>
      )}
      {loadError && !notApplied && (
        <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm font-bold text-red-900">
          {loadError}{" "}
          <button type="button" onClick={refresh} className="underline" style={{ minHeight: TOUCH_TARGET_PX }}>
            Try again
          </button>
        </div>
      )}
      {notice && (
        <div className="rounded-lg border border-slate-300 bg-slate-50 p-3 text-sm font-bold text-slate-900" role="status">
          {notice}
        </div>
      )}

      <form onSubmit={handleSubmit} className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4">
        <h3 className="text-base font-bold text-slate-950">{editingId ? "Edit budget" : "Add a budget"}</h3>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className={labelClass}>
            Project
            <select className={inputClass} value={form.projectId} required
              onChange={(event) => setForm({ ...form, projectId: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }}>
              <option value="">Pick a project…</option>
              {projectOptions.map((project) => (
                <option key={project.id} value={project.id}>{project.label}</option>
              ))}
            </select>
          </label>
          <label className={labelClass}>
            Cost code
            <select className={inputClass} value={form.costCodeId} required
              onChange={(event) => setForm({ ...form, costCodeId: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }}>
              <option value="">Pick a cost code…</option>
              {(costCodes || []).map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {"— ".repeat(entry.depth || 0)}{entry.code} {entry.name}
                </option>
              ))}
            </select>
          </label>
          <label className={labelClass}>
            Budget amount ($)
            <input type="number" step="0.01" min="0" className={inputClass} value={form.budgetAmount} required
              onChange={(event) => setForm({ ...form, budgetAmount: event.target.value })}
              placeholder="50000.00" style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Budget quantity (optional)
            <input type="number" step="any" min="0" className={inputClass} value={form.budgetQuantity}
              onChange={(event) => setForm({ ...form, budgetQuantity: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Budget man-hours (optional)
            <input type="number" step="any" min="0" className={inputClass} value={form.budgetHours}
              onChange={(event) => setForm({ ...form, budgetHours: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Work package ID (optional)
            <input className={inputClass} value={form.workPackageId}
              onChange={(event) => setForm({ ...form, workPackageId: event.target.value })}
              placeholder="Leave blank for whole cost code" style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Reason for this change (optional, saved to history)
            <input className={inputClass} value={form.revisionReason}
              onChange={(event) => setForm({ ...form, revisionReason: event.target.value })}
              placeholder="Original budget / scope added…" style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="submit" disabled={busy}
            className="rounded-lg bg-slate-950 px-4 font-bold text-white disabled:opacity-50"
            style={{ minHeight: TOUCH_TARGET_PX }}>
            {editingId ? "Save changes" : "Add budget"}
          </button>
          {editingId && (
            <button type="button" onClick={resetForm} disabled={busy}
              className="rounded-lg border border-slate-300 px-4 font-bold"
              style={{ minHeight: TOUCH_TARGET_PX }}>
              Cancel edit
            </button>
          )}
        </div>
      </form>

      <div className="rounded-xl border border-slate-200 bg-white p-4">
        <h3 className="mb-2 text-base font-bold text-slate-950">Budget vs committed vs actual vs forecast</h3>
        {(budgets === null || isLoading) && !loadError && (
          <p className="text-sm text-slate-600">Loading budgets…</p>
        )}
        {budgets !== null && budgets.length === 0 && (
          <p className="text-sm text-slate-600">No budgets yet. Add one above to start tracking variance.</p>
        )}
        <ul className="flex flex-col">
          {(budgets || []).map((budget) => (
            <li key={budget.id} className="border-b border-slate-100 py-2 last:border-b-0">
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1">
                  <div className="break-words font-bold text-slate-950">
                    {codeLabel(budget.cost_code_id)}
                  </div>
                  <div className="break-words text-xs text-slate-500">
                    {projectLabel(budget.project_id)}
                    {budget.work_package_id ? ` · package ${budget.work_package_id}` : ""}
                    {` · ${budget.transactionCount} transaction${budget.transactionCount === 1 ? "" : "s"}`}
                    {budget.commitmentCount ? ` · ${budget.commitmentCount} commitment${budget.commitmentCount === 1 ? "" : "s"}` : ""}
                  </div>
                  <div className="break-words text-sm text-slate-700">
                    Budget {money(budget.budget_amount)} · Committed {money(budget.committedAmount)} ·{" "}
                    Actual {money(budget.actualAmount)} · Remaining commitment {money(budget.remainingCommitment)}
                  </div>
                  <div className="break-words text-sm text-slate-700">
                    Forecast EAC {money(budget.forecastEac)}{" "}
                    <span className="text-xs text-slate-500">
                      ({etcLabel(budget)})
                    </span>{" "}
                    ·{" "}
                    <span className={budget.varianceAmount < 0 ? "font-bold text-red-700" : "font-bold text-slate-950"}>
                      Variance {money(budget.varianceAmount)}
                      {budget.variancePct === null ? "" : ` (${budget.variancePct}%)`}
                    </span>
                  </div>
                  <div className="break-words text-xs text-slate-500">
                    Budget vs actual variance {money(budget.budgetVsActualVarianceAmount)}
                    {budget.budgetVsActualVariancePct === null ? "" : ` (${budget.budgetVsActualVariancePct}%)`}
                    {` · invoiced on commitments ${money(budget.invoicedAmount)}`}
                  </div>
                  {(budget.budget_hours || budget.actualHours) ? (
                    <div className="text-xs text-slate-500">
                      Hours: budget {budget.budget_hours ?? "—"} · actual {budget.actualHours}
                    </div>
                  ) : null}
                </div>
                <button type="button" onClick={() => toggleHistory(budget)} disabled={busy}
                  className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  History
                </button>
                <button type="button" onClick={() => startEdit(budget)} disabled={busy}
                  className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  Edit
                </button>
                <button type="button" onClick={() => handleDelete(budget)} disabled={busy}
                  className="rounded-lg border border-red-300 px-3 text-sm font-bold text-red-700"
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  Delete
                </button>
              </div>
              {history && history.budgetId === budget.id && (
                <ul className="mt-2 flex flex-col gap-1 rounded-lg bg-slate-50 p-3">
                  {history.revisions.length === 0 && (
                    <li className="text-sm text-slate-600">No history recorded yet.</li>
                  )}
                  {history.revisions.map((revision) => (
                    <li key={revision.id} className="break-words text-sm text-slate-700">
                      {new Date(revision.changed_at).toLocaleString()} — budget{" "}
                      {revision.old_values ? `${money(revision.old_values.budget_amount)} → ` : ""}
                      {money(revision.new_values?.budget_amount)}
                      {revision.reason ? ` · ${revision.reason}` : ""}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
        {totals && budgets !== null && budgets.length > 0 && (
          <div className="mt-3 rounded-lg bg-slate-50 p-3 text-sm text-slate-700">
            <div className="font-bold text-slate-950">Totals ({totals.lineCount} budget line{totals.lineCount === 1 ? "" : "s"})</div>
            <div className="break-words">
              Budget {money(totals.budgetAmount)} · Committed {money(totals.committedAmount)} ·{" "}
              Actual {money(totals.actualAmount)} · Remaining commitment {money(totals.remainingCommitment)} ·{" "}
              Forecast EAC {money(totals.forecastEac)} ·{" "}
              <span className={totals.varianceAmount < 0 ? "font-bold text-red-700" : "font-bold text-slate-950"}>
                Variance {money(totals.varianceAmount)}
                {totals.variancePct === null ? "" : ` (${totals.variancePct}%)`}
              </span>
            </div>
            <div className="text-xs text-slate-500">
              {etcLabel(totals)}.
              {totals.mayDoubleCount
                ? " Heads up: a whole-cost-code budget overlaps packaged budget lines, so these totals may double-count the packaged scope."
                : ""}
            </div>
          </div>
        )}
        {unbudgetedScopes.length > 0 && (
          <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3">
            <div className="text-sm font-bold text-amber-900">
              Spending with no budget line covering it
            </div>
            <ul className="flex flex-col">
              {unbudgetedScopes.map((scope) => (
                <li key={`${scope.project_id}-${scope.cost_code_id}-${scope.work_package_id || ""}`}
                  className="break-words py-1 text-sm text-amber-900">
                  {codeLabel(scope.cost_code_id)} · {projectLabel(scope.project_id)}
                  {scope.work_package_id ? ` · package ${scope.work_package_id}` : ""}
                  {` — actual ${money(scope.actualAmount)}, committed ${money(scope.committedAmount)}, `}
                  {`remaining ${money(scope.remainingCommitment)}, forecast EAC ${money(scope.forecastEac)}`}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}
