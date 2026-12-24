"use client";

// FORGE Cost Tracking -- actual-cost transactions section of /forge/cost.
// One column, 360px-usable, 44px touch targets, plain-words confirmations.
// Project picker comes from the hierarchy selector; work package is an
// optional ID field for now (no owner-wide work-package list endpoint --
// the list route is project-scoped), flagged in docs/cost-tracking/.

import { useState } from "react";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";

const TOUCH_TARGET_PX = 44;
const EMPTY_FORM = {
  projectId: "", costCodeId: "", workPackageId: "", txnDate: "", amount: "",
  quantity: "", manHours: "", vendor: "", poRef: "", comment: "", tags: "",
};

async function api(path, options = {}) {
  const response = await fetch(path, { headers: { "Content-Type": "application/json" }, ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "Something went wrong. Try again.");
  return body;
}

export function money(amount) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(Number(amount) || 0);
}

export default function CostTransactionsSection({ costCodes, projects }) {
  const [form, setForm] = useState(EMPTY_FORM);
  const [editingId, setEditingId] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const { data, error, isLoading, refresh } = useStaleWhileRevalidate(
    "cost:transactions",
    () => api("/api/forge/cost/transactions"),
    { ttlMs: 10_000 },
  );
  const transactions = data ? data.transactions || [] : null;
  const loadError = error ? error.message || String(error) : null;
  const notApplied = Boolean(loadError && /not been applied/.test(loadError));

  const codeLabel = (id) => {
    const code = (costCodes || []).find((entry) => entry.id === id);
    return code ? `${code.code} ${code.name}` : id;
  };
  const projectLabel = (id) => {
    const project = (projects || []).find((entry) => entry.id === id);
    return project ? project.label : id;
  };

  function startEdit(txn) {
    setEditingId(txn.id);
    setForm({
      projectId: txn.project_id, costCodeId: txn.cost_code_id,
      workPackageId: txn.work_package_id || "", txnDate: txn.txn_date,
      amount: String(txn.amount), quantity: txn.quantity ?? "", manHours: txn.man_hours ?? "",
      vendor: txn.vendor || "", poRef: txn.po_ref || "", comment: txn.comment || "",
      tags: (txn.tags || []).join(", "),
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
        txnDate: form.txnDate,
        amount: form.amount,
        quantity: form.quantity === "" ? null : form.quantity,
        manHours: form.manHours === "" ? null : form.manHours,
        vendor: form.vendor, poRef: form.poRef, comment: form.comment,
        tags: form.tags.split(",").map((tag) => tag.trim()).filter(Boolean),
      };
      const body = editingId
        ? await api(`/api/forge/cost/transactions/${editingId}`, { method: "PATCH", body: JSON.stringify(payload) })
        : await api("/api/forge/cost/transactions", { method: "POST", body: JSON.stringify(payload) });
      setNotice(body.message || "Saved.");
      resetForm();
      await refresh();
    } catch (submitError) {
      setNotice(submitError.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(txn) {
    if (!window.confirm(`Delete the ${money(txn.amount)} transaction for ${txn.txn_date}?`)) return;
    setBusy(true);
    setNotice(null);
    try {
      const body = await api(`/api/forge/cost/transactions/${txn.id}`, { method: "DELETE" });
      setNotice(body.message || "Deleted.");
      if (editingId === txn.id) resetForm();
      await refresh();
    } catch (deleteError) {
      setNotice(deleteError.message);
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
    <section className="flex flex-col gap-4" data-cost-transactions-section>
      <div>
        <h2 className="text-lg font-bold text-slate-950">Transactions</h2>
        <p className="text-sm text-slate-600">
          Actual costs as they land — project, cost code, date, amount. Negative amount = credit.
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
        <h3 className="text-base font-bold text-slate-950">{editingId ? "Edit transaction" : "Add a transaction"}</h3>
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
            Date
            <input type="date" className={inputClass} value={form.txnDate} required
              onChange={(event) => setForm({ ...form, txnDate: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Amount ($)
            <input type="number" step="0.01" className={inputClass} value={form.amount} required
              onChange={(event) => setForm({ ...form, amount: event.target.value })}
              placeholder="1250.00" style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Quantity (optional)
            <input type="number" step="any" min="0" className={inputClass} value={form.quantity}
              onChange={(event) => setForm({ ...form, quantity: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Man-hours (optional)
            <input type="number" step="any" min="0" className={inputClass} value={form.manHours}
              onChange={(event) => setForm({ ...form, manHours: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Vendor (optional)
            <input className={inputClass} value={form.vendor}
              onChange={(event) => setForm({ ...form, vendor: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            PO / commitment ref (optional)
            <input className={inputClass} value={form.poRef}
              onChange={(event) => setForm({ ...form, poRef: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Work package ID (optional)
            <input className={inputClass} value={form.workPackageId}
              onChange={(event) => setForm({ ...form, workPackageId: event.target.value })}
              placeholder="Leave blank if none" style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Tags (optional, comma separated)
            <input className={inputClass} value={form.tags}
              onChange={(event) => setForm({ ...form, tags: event.target.value })}
              placeholder="area-1, mechanical" style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Comment (optional)
            <input className={inputClass} value={form.comment}
              onChange={(event) => setForm({ ...form, comment: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="submit" disabled={busy}
            className="rounded-lg bg-slate-950 px-4 font-bold text-white disabled:opacity-50"
            style={{ minHeight: TOUCH_TARGET_PX }}>
            {editingId ? "Save changes" : "Add transaction"}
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
        <h3 className="mb-2 text-base font-bold text-slate-950">Recorded transactions</h3>
        {(transactions === null || isLoading) && !loadError && (
          <p className="text-sm text-slate-600">Loading transactions…</p>
        )}
        {transactions !== null && transactions.length === 0 && (
          <p className="text-sm text-slate-600">No transactions yet. Add your first actual cost above.</p>
        )}
        <ul className="flex flex-col">
          {(transactions || []).map((txn) => (
            <li key={txn.id} className="flex flex-wrap items-center gap-2 border-b border-slate-100 py-2 last:border-b-0">
              <div className="min-w-0 flex-1">
                <div className="break-words font-bold text-slate-950">
                  {money(txn.amount)} · {txn.txn_date}
                </div>
                <div className="break-words text-xs text-slate-500">
                  {projectLabel(txn.project_id)} · {codeLabel(txn.cost_code_id)}
                  {txn.vendor ? ` · ${txn.vendor}` : ""}
                  {txn.po_ref ? ` · ${txn.po_ref}` : ""}
                  {txn.man_hours ? ` · ${txn.man_hours} MH` : ""}
                  {txn.quantity ? ` · qty ${txn.quantity}` : ""}
                  {(txn.tags || []).length ? ` · ${txn.tags.join(", ")}` : ""}
                </div>
              </div>
              <button type="button" onClick={() => startEdit(txn)} disabled={busy}
                className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
                style={{ minHeight: TOUCH_TARGET_PX }}>
                Edit
              </button>
              <button type="button" onClick={() => handleDelete(txn)} disabled={busy}
                className="rounded-lg border border-red-300 px-3 text-sm font-bold text-red-700"
                style={{ minHeight: TOUCH_TARGET_PX }}>
                Delete
              </button>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
