"use client";

// FORGE Cost Tracking slice 1 -- cost code tree screen (/forge/cost).
// One column, 360px-usable, 44px touch targets, plain-words save/delete
// confirmations. Everything is editable incl. delete; a code with codes
// under it cannot be deleted until they are moved or deleted (the API
// refuses with that message, shown verbatim).

import { useState } from "react";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import { COST_TYPES, COST_TYPE_LABELS, descendantIds } from "@/domains/cost-tracking/costCodes";
import CostTransactionsSection from "./CostTransactionsSection";
import CostBudgetsSection from "./CostBudgetsSection";
import CostCommitmentsSection from "./CostCommitmentsSection";
import CostRatesSection from "./CostRatesSection";
import CostProjectionSection from "./CostProjectionSection";
import CostDailyLogsSection from "./CostDailyLogsSection";
import CostImportSection from "./CostImportSection";

const TOUCH_TARGET_PX = 44;
const EMPTY_FORM = { code: "", name: "", costType: "other", parentId: "", unitOfMeasure: "" };

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "Something went wrong. Try again.");
  return body;
}

export default function CostCodesScreen() {
  const [form, setForm] = useState(EMPTY_FORM);
  const [editingId, setEditingId] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const { data, error, isLoading, refresh } = useStaleWhileRevalidate(
    "cost:codes",
    () => api("/api/forge/cost/codes"),
    { ttlMs: 10_000 },
  );
  const costCodes = data ? data.costCodes || [] : null;
  // Project picker source: the shared client -> site -> project selector.
  // If it fails, the sections still render (project labels fall back to ids).
  const { data: hierarchyData } = useStaleWhileRevalidate(
    "cost:projects",
    () => api("/api/forge/hierarchy"),
    { ttlMs: 60_000 },
  );
  const projects = [];
  for (const client of hierarchyData?.selector?.clients || []) {
    for (const site of client.sites || []) {
      for (const project of site.projects || []) {
        projects.push({
          id: project.id,
          label: `${project.projectCode ? `${project.projectCode} — ` : ""}${project.name} (${client.name} / ${site.name})`,
        });
      }
    }
  }
  const loadError = error ? error.message || String(error) : null;
  const notApplied = Boolean(loadError && /not been applied/.test(loadError));
  const load = refresh;

  function startEdit(entry) {
    setEditingId(entry.id);
    setForm({
      code: entry.code,
      name: entry.name,
      costType: entry.cost_type,
      parentId: entry.parent_id || "",
      unitOfMeasure: entry.unit_of_measure || "",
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
      const payload = { ...form, parentId: form.parentId || null };
      const body = editingId
        ? await api(`/api/forge/cost/codes/${editingId}`, { method: "PATCH", body: JSON.stringify(payload) })
        : await api("/api/forge/cost/codes", { method: "POST", body: JSON.stringify(payload) });
      setNotice(body.message || "Saved.");
      resetForm();
      await load();
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(entry) {
    if (!window.confirm(`Delete cost code ${entry.code} — ${entry.name}?`)) return;
    setBusy(true);
    setNotice(null);
    try {
      const body = await api(`/api/forge/cost/codes/${entry.id}`, { method: "DELETE" });
      setNotice(body.message || "Deleted.");
      if (editingId === entry.id) resetForm();
      await load();
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  const parentOptions = (costCodes || []).filter((entry) => {
    if (!editingId) return true;
    if (entry.id === editingId) return false;
    return !descendantIds(costCodes || [], editingId).includes(entry.id);
  });

  const inputClass = "w-full rounded-lg border border-slate-300 px-3 py-2 text-base";
  const labelClass = "block text-sm font-bold text-slate-700";

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 p-3 sm:p-4" data-cost-codes-screen>
      <div>
        <h1 className="text-xl font-bold text-slate-950">Cost Tracking</h1>
        <p className="text-sm text-slate-600">
          Your cost code tree, actual transactions, commitments, budgets with forecast
          variance, company rate tables, remaining-work projections (ETC/EAC), daily
          logs with estimate-vs-billed reconciliation, rentals, and the weekly report. Add codes
          under codes to build the breakdown — labor, material, equipment, subcontract.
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
          <button type="button" onClick={load} className="underline" style={{ minHeight: TOUCH_TARGET_PX }}>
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
        <h2 className="text-base font-bold text-slate-950">
          {editingId ? "Edit cost code" : "Add a cost code"}
        </h2>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className={labelClass}>
            Code
            <input className={inputClass} value={form.code} required maxLength={64}
              onChange={(event) => setForm({ ...form, code: event.target.value })}
              placeholder="01-100" style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Name
            <input className={inputClass} value={form.name} required maxLength={200}
              onChange={(event) => setForm({ ...form, name: event.target.value })}
              placeholder="Supervision" style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Type
            <select className={inputClass} value={form.costType}
              onChange={(event) => setForm({ ...form, costType: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }}>
              {COST_TYPES.map((type) => (
                <option key={type} value={type}>{COST_TYPE_LABELS[type]}</option>
              ))}
            </select>
          </label>
          <label className={labelClass}>
            Under (parent code)
            <select className={inputClass} value={form.parentId}
              onChange={(event) => setForm({ ...form, parentId: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }}>
              <option value="">Top level — no parent</option>
              {parentOptions.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {"— ".repeat(entry.depth)}{entry.code} {entry.name}
                </option>
              ))}
            </select>
          </label>
          <label className={labelClass}>
            Unit of measure (optional)
            <input className={inputClass} value={form.unitOfMeasure}
              onChange={(event) => setForm({ ...form, unitOfMeasure: event.target.value })}
              placeholder="MH, CY, EA…" style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="submit" disabled={busy}
            className="rounded-lg bg-slate-950 px-4 font-bold text-white disabled:opacity-50"
            style={{ minHeight: TOUCH_TARGET_PX }}>
            {editingId ? "Save changes" : "Add cost code"}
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
        <h2 className="mb-2 text-base font-bold text-slate-950">Cost codes</h2>
        {(costCodes === null || isLoading) && !loadError && <p className="text-sm text-slate-600">Loading cost codes…</p>}
        {costCodes !== null && costCodes.length === 0 && (
          <p className="text-sm text-slate-600">
            No cost codes yet. Add your first one above — for example 01 General, then 01-100 under it.
          </p>
        )}
        <ul className="flex flex-col">
          {(costCodes || []).map((entry) => (
            <li key={entry.id}
              className="flex flex-wrap items-center gap-2 border-b border-slate-100 py-2 last:border-b-0"
              style={{ paddingLeft: `${Math.min(entry.depth, 10) * 16}px` }}>
              <div className="min-w-0 flex-1">
                <div className="break-words font-bold text-slate-950">{entry.code} — {entry.name}</div>
                <div className="text-xs text-slate-500">
                  {COST_TYPE_LABELS[entry.cost_type] || entry.cost_type}
                  {entry.unit_of_measure ? ` · ${entry.unit_of_measure}` : ""}
                  {entry.childCount ? ` · ${entry.childCount} under it` : ""}
                  {entry.is_active === false ? " · inactive" : ""}
                </div>
              </div>
              <button type="button" onClick={() => startEdit(entry)} disabled={busy}
                className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
                style={{ minHeight: TOUCH_TARGET_PX }}>
                Edit
              </button>
              <button type="button" onClick={() => handleDelete(entry)} disabled={busy}
                className="rounded-lg border border-red-300 px-3 text-sm font-bold text-red-700"
                style={{ minHeight: TOUCH_TARGET_PX }}>
                Delete
              </button>
            </li>
          ))}
        </ul>
      </div>

      <CostTransactionsSection costCodes={costCodes || []} projects={projects} />
      <CostCommitmentsSection costCodes={costCodes || []} projects={projects} />
      <CostBudgetsSection costCodes={costCodes || []} projects={projects} />
      <CostRatesSection />
      <CostProjectionSection costCodes={costCodes || []} projects={projects} />
      <CostDailyLogsSection costCodes={costCodes || []} projects={projects} />
      <CostImportSection projects={projects} />
    </div>
  );
}
