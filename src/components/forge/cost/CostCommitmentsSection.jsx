"use client";

// FORGE Cost Tracking -- commitments section of /forge/cost.
// Purchase orders and subcontracts: committed, invoiced-to-date, status,
// and remaining exposure (server-computed; closed releases the remainder).
// Status must agree with the amounts -- the API refuses in plain words,
// shown verbatim. One column, 360px-usable, 44px touch targets.

import { useState } from "react";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import {
  COMMITMENT_STATUSES,
  COMMITMENT_STATUS_LABELS,
  COMMITMENT_TYPES,
  COMMITMENT_TYPE_LABELS,
} from "@/domains/cost-tracking/costCommitments";
import { money } from "./CostTransactionsSection";

const TOUCH_TARGET_PX = 44;
const EMPTY_FORM = {
  projectId: "", costCodeId: "", workPackageId: "", commitmentType: "po",
  vendor: "", reference: "", committedAmount: "", invoicedAmount: "0",
  status: "open", commitmentDate: "", description: "",
};

async function api(path, options = {}) {
  const response = await fetch(path, { headers: { "Content-Type": "application/json" }, ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "Something went wrong. Try again.");
  return body;
}

export default function CostCommitmentsSection({ costCodes, projects }) {
  const [form, setForm] = useState(EMPTY_FORM);
  const [editingId, setEditingId] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const { data, error, isLoading, refresh } = useStaleWhileRevalidate(
    "cost:commitments",
    () => api("/api/forge/cost/commitments"),
    { ttlMs: 10_000 },
  );
  const commitments = data ? data.commitments || [] : null;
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

  function startEdit(commitment) {
    setEditingId(commitment.id);
    setForm({
      projectId: commitment.project_id, costCodeId: commitment.cost_code_id,
      workPackageId: commitment.work_package_id || "",
      commitmentType: commitment.commitment_type || "po",
      vendor: commitment.vendor || "", reference: commitment.commitment_ref || "",
      committedAmount: String(commitment.committed_amount),
      invoicedAmount: String(commitment.invoiced_amount ?? 0),
      status: commitment.status || "open",
      commitmentDate: commitment.commitment_date || "",
      description: commitment.description || "",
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
        commitmentType: form.commitmentType,
        vendor: form.vendor || null,
        reference: form.reference || null,
        committedAmount: form.committedAmount,
        invoicedAmount: form.invoicedAmount === "" ? 0 : form.invoicedAmount,
        status: form.status,
        commitmentDate: form.commitmentDate || null,
        description: form.description || null,
      };
      const body = editingId
        ? await api(`/api/forge/cost/commitments/${editingId}`, { method: "PATCH", body: JSON.stringify(payload) })
        : await api("/api/forge/cost/commitments", { method: "POST", body: JSON.stringify(payload) });
      setNotice(body.message || "Saved.");
      resetForm();
      await refresh();
    } catch (submitError) {
      setNotice(submitError.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(commitment) {
    if (!window.confirm(`Delete the ${money(commitment.committed_amount)} commitment for ${codeLabel(commitment.cost_code_id)}?`)) return;
    setBusy(true);
    setNotice(null);
    try {
      const body = await api(`/api/forge/cost/commitments/${commitment.id}`, { method: "DELETE" });
      setNotice(body.message || "Deleted.");
      if (editingId === commitment.id) resetForm();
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
    <section className="flex flex-col gap-4" data-cost-commitments-section>
      <div>
        <h2 className="text-lg font-bold text-slate-950">Commitments</h2>
        <p className="text-sm text-slate-600">
          Purchase orders and subcontracts: what is committed, what has been invoiced, and what
          remains. Closing a commitment releases its unspent remainder. Invoiced cannot pass
          committed — raise the committed amount first for a change order.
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
        <h3 className="text-base font-bold text-slate-950">{editingId ? "Edit commitment" : "Add a commitment"}</h3>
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
            Type
            <select className={inputClass} value={form.commitmentType}
              onChange={(event) => setForm({ ...form, commitmentType: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }}>
              {COMMITMENT_TYPES.map((type) => (
                <option key={type} value={type}>{COMMITMENT_TYPE_LABELS[type]}</option>
              ))}
            </select>
          </label>
          <label className={labelClass}>
            Status
            <select className={inputClass} value={form.status}
              onChange={(event) => setForm({ ...form, status: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }}>
              {COMMITMENT_STATUSES.map((status) => (
                <option key={status} value={status}>{COMMITMENT_STATUS_LABELS[status]}</option>
              ))}
            </select>
          </label>
          <label className={labelClass}>
            Committed amount ($)
            <input type="number" step="0.01" min="0" className={inputClass} value={form.committedAmount} required
              onChange={(event) => setForm({ ...form, committedAmount: event.target.value })}
              placeholder="25000.00" style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Invoiced to date ($)
            <input type="number" step="0.01" min="0" className={inputClass} value={form.invoicedAmount}
              onChange={(event) => setForm({ ...form, invoicedAmount: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Vendor (optional)
            <input className={inputClass} value={form.vendor}
              onChange={(event) => setForm({ ...form, vendor: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Reference — PO / subcontract no. (optional)
            <input className={inputClass} value={form.reference}
              onChange={(event) => setForm({ ...form, reference: event.target.value })}
              placeholder="PO-1042" style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Commitment date (optional)
            <input type="date" className={inputClass} value={form.commitmentDate}
              onChange={(event) => setForm({ ...form, commitmentDate: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Work package ID (optional)
            <input className={inputClass} value={form.workPackageId}
              onChange={(event) => setForm({ ...form, workPackageId: event.target.value })}
              placeholder="Leave blank for whole cost code" style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Description (optional)
            <input className={inputClass} value={form.description}
              onChange={(event) => setForm({ ...form, description: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="submit" disabled={busy}
            className="rounded-lg bg-slate-950 px-4 font-bold text-white disabled:opacity-50"
            style={{ minHeight: TOUCH_TARGET_PX }}>
            {editingId ? "Save changes" : "Add commitment"}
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
        <h3 className="mb-2 text-base font-bold text-slate-950">Open and closed commitments</h3>
        {(commitments === null || isLoading) && !loadError && (
          <p className="text-sm text-slate-600">Loading commitments…</p>
        )}
        {commitments !== null && commitments.length === 0 && (
          <p className="text-sm text-slate-600">No commitments yet. Add a PO or subcontract above.</p>
        )}
        <ul className="flex flex-col">
          {(commitments || []).map((commitment) => (
            <li key={commitment.id} className="border-b border-slate-100 py-2 last:border-b-0">
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1">
                  <div className="break-words font-bold text-slate-950">
                    {codeLabel(commitment.cost_code_id)}
                    {commitment.vendor ? ` · ${commitment.vendor}` : ""}
                  </div>
                  <div className="break-words text-xs text-slate-500">
                    {projectLabel(commitment.project_id)}
                    {` · ${COMMITMENT_TYPE_LABELS[commitment.commitment_type] || commitment.commitment_type}`}
                    {commitment.commitment_ref ? ` ${commitment.commitment_ref}` : ""}
                    {` · ${COMMITMENT_STATUS_LABELS[commitment.status] || commitment.status}`}
                    {commitment.work_package_id ? ` · package ${commitment.work_package_id}` : ""}
                    {commitment.commitment_date ? ` · ${commitment.commitment_date}` : ""}
                  </div>
                  <div className="break-words text-sm text-slate-700">
                    Committed {money(commitment.committed_amount)} · Invoiced {money(commitment.invoiced_amount)} ·{" "}
                    <span className="font-bold text-slate-950">
                      Remaining {money(commitment.remainingExposure)}
                    </span>
                  </div>
                  {commitment.description ? (
                    <div className="break-words text-xs text-slate-500">{commitment.description}</div>
                  ) : null}
                </div>
                <button type="button" onClick={() => startEdit(commitment)} disabled={busy}
                  className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  Edit
                </button>
                <button type="button" onClick={() => handleDelete(commitment)} disabled={busy}
                  className="rounded-lg border border-red-300 px-3 text-sm font-bold text-red-700"
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
