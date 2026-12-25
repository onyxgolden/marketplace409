"use client";

// FORGE Cost Tracking -- remaining work + pinned projection section of
// /forge/cost. Remaining man-hours (ST/OT/DT + per-diem man-days),
// equipment time (planned rental length, operating hours), and material
// quantities per project + cost code (+ work package), priced from a
// company rate table into a pinned ETC snapshot. A manual ETC override
// is labeled manual everywhere. One column, 360px, 44px targets.

import { useState } from "react";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import { money } from "./CostTransactionsSection";

const TOUCH_TARGET_PX = 44;
const EMPTY_MANPOWER = { craft: "", stHours: "0", otHours: "0", dtHours: "0", perDiemDays: "0" };
const EMPTY_EQUIPMENT = {
  equipmentType: "", operated: false, units: "1", plannedRentalDays: "",
  plannedRentalHours: "", operatingHoursPerUnit: "0", operatorInManpower: false,
  includeDeliveryPickup: true, includeUnloadReload: true, includeFuel: true,
};
const EMPTY_MATERIAL = { materialName: "", quantity: "0" };
const EMPTY_FORM = {
  projectId: "", costCodeId: "", workPackageId: "", rateTableId: "",
  companyName: "", asOfDate: "", remainingQuantity: "", quantityUnit: "",
  etcOverrideAmount: "", notes: "",
  manpowerLines: [{ ...EMPTY_MANPOWER }],
  equipmentLines: [],
  materialLines: [],
};

async function api(path, options = {}) {
  const response = await fetch(path, { headers: { "Content-Type": "application/json" }, ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "Something went wrong. Try again.");
  return body;
}

function projectionLabel(projection) {
  if (!projection) return "No projection pinned yet — run one to price the ETC.";
  const basis = projection.etc_source === "manual_override"
    ? "manual ETC override"
    : `priced from "${projection.rate_table_name}" (${projection.rate_table_company}, effective ${projection.rate_table_effective_date})`;
  return `ETC ${money(projection.etc_amount)} — ${basis}, pinned as of ${projection.as_of_date}.`;
}

export default function CostProjectionSection({ costCodes, projects }) {
  const [form, setForm] = useState(EMPTY_FORM);
  const [editingId, setEditingId] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const { data, error, isLoading, refresh } = useStaleWhileRevalidate(
    "cost:remaining-work",
    () => api("/api/forge/cost/remaining-work"),
    { ttlMs: 10_000 },
  );
  const remainingWork = data ? data.remainingWork || [] : null;
  const { data: tablesData } = useStaleWhileRevalidate(
    "cost:rate-tables",
    () => api("/api/forge/cost/rate-tables"),
    { ttlMs: 10_000 },
  );
  const rateTables = tablesData ? tablesData.rateTables || [] : [];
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
  const tableLabel = (id) => {
    const table = rateTables.find((entry) => entry.id === id);
    return table ? `${table.company_name} — ${table.name} (eff. ${table.effective_date})` : id;
  };

  const inputClass = "w-full rounded-lg border border-slate-300 px-3 py-2 text-base";
  const labelClass = "block text-sm font-bold text-slate-700";
  const projectOptions = [...(projects || [])];
  if (form.projectId && !projectOptions.some((project) => project.id === form.projectId)) {
    projectOptions.push({ id: form.projectId, label: form.projectId });
  }

  function updateLine(kind, index, patch) {
    const key = `${kind}Lines`;
    setForm({
      ...form,
      [key]: form[key].map((line, i) => (i === index ? { ...line, ...patch } : line)),
    });
  }
  function addLine(kind, empty) {
    const key = `${kind}Lines`;
    setForm({ ...form, [key]: [...form[key], { ...empty }] });
  }
  function removeLine(kind, index) {
    const key = `${kind}Lines`;
    setForm({ ...form, [key]: form[key].filter((line, i) => i !== index) });
  }

  function startEdit(entry) {
    setEditingId(entry.id);
    setForm({
      projectId: entry.project_id, costCodeId: entry.cost_code_id,
      workPackageId: entry.work_package_id || "",
      rateTableId: entry.rate_table_id || "",
      companyName: entry.company_name || "",
      asOfDate: entry.as_of_date || "",
      remainingQuantity: entry.remaining_quantity ?? "",
      quantityUnit: entry.quantity_unit || "",
      etcOverrideAmount: entry.etc_override_amount ?? "",
      notes: entry.notes || "",
      manpowerLines: (entry.lines?.manpower || []).map((line) => ({
        craft: line.craft, stHours: String(line.st_hours ?? 0),
        otHours: String(line.ot_hours ?? 0), dtHours: String(line.dt_hours ?? 0),
        perDiemDays: String(line.per_diem_days ?? 0),
      })),
      equipmentLines: (entry.lines?.equipment || []).map((line) => ({
        equipmentType: line.equipment_type, operated: Boolean(line.operated),
        units: String(line.units ?? 1),
        plannedRentalDays: String(line.planned_rental_days ?? ""),
        plannedRentalHours: line.planned_rental_hours ?? "",
        operatingHoursPerUnit: String(line.operating_hours_per_unit ?? 0),
        operatorInManpower: Boolean(line.operator_in_manpower),
        includeDeliveryPickup: line.include_delivery_pickup !== false,
        includeUnloadReload: line.include_unload_reload !== false,
        includeFuel: line.include_fuel !== false,
      })),
      materialLines: (entry.lines?.material || []).map((line) => ({
        materialName: line.material_name, quantity: String(line.quantity ?? 0),
      })),
    });
    setNotice(null);
  }

  function payload() {
    const cleanLines = (lines, nameKey) => lines
      .filter((line) => String(line[nameKey] || "").trim())
      .map((line) => {
        const out = { ...line };
        for (const key of Object.keys(out)) if (out[key] === "") out[key] = null;
        return out;
      });
    return {
      projectId: form.projectId,
      costCodeId: form.costCodeId,
      workPackageId: form.workPackageId.trim() || null,
      rateTableId: form.rateTableId || null,
      companyName: form.companyName.trim() || null,
      asOfDate: form.asOfDate || null,
      remainingQuantity: form.remainingQuantity === "" ? null : form.remainingQuantity,
      quantityUnit: form.quantityUnit.trim() || null,
      etcOverrideAmount: form.etcOverrideAmount === "" ? null : form.etcOverrideAmount,
      notes: form.notes.trim() || null,
      manpowerLines: cleanLines(form.manpowerLines, "craft"),
      equipmentLines: cleanLines(form.equipmentLines, "equipmentType"),
      materialLines: cleanLines(form.materialLines, "materialName"),
    };
  }

  async function handleSubmit(event) {
    event.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const body = editingId
        ? await api(`/api/forge/cost/remaining-work/${editingId}`, { method: "PATCH", body: JSON.stringify(payload()) })
        : await api("/api/forge/cost/remaining-work", { method: "POST", body: JSON.stringify(payload()) });
      setNotice(body.message || "Saved.");
      setEditingId(null);
      setForm(EMPTY_FORM);
      await refresh();
    } catch (submitError) {
      setNotice(submitError.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleRunProjection(entry) {
    setBusy(true);
    setNotice(null);
    try {
      const body = await api("/api/forge/cost/projections", {
        method: "POST",
        body: JSON.stringify({ remainingWorkId: entry.id }),
      });
      setNotice(body.message || "Projection pinned.");
      await refresh();
    } catch (runError) {
      setNotice(runError.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(entry) {
    if (!window.confirm(`Delete this remaining work for ${codeLabel(entry.cost_code_id)} and its lines?`)) return;
    setBusy(true);
    setNotice(null);
    try {
      const body = await api(`/api/forge/cost/remaining-work/${entry.id}`, { method: "DELETE" });
      setNotice(body.message || "Deleted.");
      if (editingId === entry.id) { setEditingId(null); setForm(EMPTY_FORM); }
      await refresh();
    } catch (deleteError) {
      setNotice(deleteError.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteProjection(entry) {
    const projection = entry.latestProjection;
    if (!projection) return;
    if (!window.confirm(`Delete the pinned projection (${projectionLabel(projection)})?`)) return;
    setBusy(true);
    setNotice(null);
    try {
      const body = await api(`/api/forge/cost/projections/${projection.id}`, { method: "DELETE" });
      setNotice(body.message || "Deleted.");
      await refresh();
    } catch (deleteError) {
      setNotice(deleteError.message);
    } finally {
      setBusy(false);
    }
  }

  const lineNumber = (kind, index, label, key) => (
    <label className={labelClass}>
      {label}
      <input type="number" step="any" min="0" className={inputClass}
        value={form[`${kind}Lines`][index][key] ?? ""}
        onChange={(event) => updateLine(kind, index, { [key]: event.target.value })}
        style={{ minHeight: TOUCH_TARGET_PX }} />
    </label>
  );
  const lineText = (kind, index, label, key, placeholder = "") => (
    <label className={labelClass}>
      {label}
      <input className={inputClass} placeholder={placeholder}
        value={form[`${kind}Lines`][index][key] ?? ""}
        onChange={(event) => updateLine(kind, index, { [key]: event.target.value })}
        style={{ minHeight: TOUCH_TARGET_PX }} />
    </label>
  );
  const lineCheck = (kind, index, label, key) => (
    <label className="flex items-center gap-2 text-sm font-bold text-slate-700"
      style={{ minHeight: TOUCH_TARGET_PX }}>
      <input type="checkbox" checked={Boolean(form[`${kind}Lines`][index][key])}
        onChange={(event) => updateLine(kind, index, { [key]: event.target.checked })} />
      {label}
    </label>
  );

  return (
    <section className="flex flex-col gap-4" data-cost-projection-section>
      <div>
        <h2 className="text-lg font-bold text-slate-950">Remaining work &amp; projection (ETC)</h2>
        <p className="text-sm text-slate-600">
          Remaining man-hours, equipment time, and material quantities priced from the company
          rate table into a pinned ETC. Forecast EAC is actual + ETC where a projection covers
          the budget line. A manual ETC override is always labeled manual.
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
        <h3 className="text-base font-bold text-slate-950">{editingId ? "Edit remaining work" : "Add remaining work"}</h3>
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
            Rate table (optional — or name the company)
            <select className={inputClass} value={form.rateTableId}
              onChange={(event) => setForm({ ...form, rateTableId: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }}>
              <option value="">Pick by company + as-of date…</option>
              {rateTables.map((table) => (
                <option key={table.id} value={table.id}>
                  {table.company_name} — {table.name} (eff. {table.effective_date})
                </option>
              ))}
            </select>
          </label>
          <label className={labelClass}>
            Company (for effective-date pick)
            <input className={inputClass} value={form.companyName}
              onChange={(event) => setForm({ ...form, companyName: event.target.value })}
              placeholder="ETS / contractor name" style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            As-of date (optional)
            <input type="date" className={inputClass} value={form.asOfDate}
              onChange={(event) => setForm({ ...form, asOfDate: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Work package ID (optional)
            <input className={inputClass} value={form.workPackageId}
              onChange={(event) => setForm({ ...form, workPackageId: event.target.value })}
              placeholder="Leave blank for whole cost code" style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Remaining quantity (optional, for reference)
            <input type="number" step="any" min="0" className={inputClass} value={form.remainingQuantity}
              onChange={(event) => setForm({ ...form, remainingQuantity: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Quantity unit (optional)
            <input className={inputClass} value={form.quantityUnit}
              onChange={(event) => setForm({ ...form, quantityUnit: event.target.value })}
              placeholder="LF, CY, EA…" style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Manual ETC override ($, optional — labeled manual)
            <input type="number" step="0.01" min="0" className={inputClass} value={form.etcOverrideAmount}
              onChange={(event) => setForm({ ...form, etcOverrideAmount: event.target.value })}
              placeholder="Blank = price from rates" style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Notes (optional)
            <input className={inputClass} value={form.notes}
              onChange={(event) => setForm({ ...form, notes: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
        </div>

        <h4 className="text-sm font-bold text-slate-950">Remaining manpower by craft</h4>
        {form.manpowerLines.map((line, index) => (
          <div key={index} className="grid grid-cols-1 gap-3 rounded-lg bg-slate-50 p-3 sm:grid-cols-2">
            {lineText("manpower", index, "Craft", "craft", "Pipefitter")}
            {lineNumber("manpower", index, "Straight-time hours left", "stHours")}
            {lineNumber("manpower", index, "Overtime hours left", "otHours")}
            {lineNumber("manpower", index, "Doubletime hours left", "dtHours")}
            {lineNumber("manpower", index, "Per-diem man-days left", "perDiemDays")}
            <button type="button" disabled={busy} onClick={() => removeLine("manpower", index)}
              className="rounded-lg border border-red-300 px-3 text-sm font-bold text-red-700"
              style={{ minHeight: TOUCH_TARGET_PX }}>
              Remove craft line
            </button>
          </div>
        ))}
        <button type="button" disabled={busy} onClick={() => addLine("manpower", EMPTY_MANPOWER)}
          className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
          style={{ minHeight: TOUCH_TARGET_PX }}>
          Add craft line
        </button>

        <h4 className="text-sm font-bold text-slate-950">Remaining equipment</h4>
        {form.equipmentLines.map((line, index) => (
          <div key={index} className="grid grid-cols-1 gap-3 rounded-lg bg-slate-50 p-3 sm:grid-cols-2">
            {lineText("equipment", index, "Equipment type", "equipmentType", "50-ton crane")}
            <label className={labelClass}>
              Operated or bare
              <select className={inputClass} value={line.operated ? "operated" : "bare"}
                onChange={(event) => updateLine("equipment", index, { operated: event.target.value === "operated" })}
                style={{ minHeight: TOUCH_TARGET_PX }}>
                <option value="bare">Bare (no operator)</option>
                <option value="operated">Operated (with operator)</option>
              </select>
            </label>
            {lineNumber("equipment", index, "Units", "units")}
            {lineNumber("equipment", index, "Planned rental days left", "plannedRentalDays")}
            {lineNumber("equipment", index, "Planned rental hours (hourly tier, optional)", "plannedRentalHours")}
            {lineNumber("equipment", index, "Operating hours per unit (fuel/operator)", "operatingHoursPerUnit")}
            {lineCheck("equipment", index, "Operator hours already in manpower (no double count)", "operatorInManpower")}
            {lineCheck("equipment", index, "Include delivery + pickup", "includeDeliveryPickup")}
            {lineCheck("equipment", index, "Include unload + reload", "includeUnloadReload")}
            {lineCheck("equipment", index, "Include fuel", "includeFuel")}
            <button type="button" disabled={busy} onClick={() => removeLine("equipment", index)}
              className="rounded-lg border border-red-300 px-3 text-sm font-bold text-red-700"
              style={{ minHeight: TOUCH_TARGET_PX }}>
              Remove equipment line
            </button>
          </div>
        ))}
        <button type="button" disabled={busy} onClick={() => addLine("equipment", EMPTY_EQUIPMENT)}
          className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
          style={{ minHeight: TOUCH_TARGET_PX }}>
          Add equipment line
        </button>

        <h4 className="text-sm font-bold text-slate-950">Remaining material</h4>
        {form.materialLines.map((line, index) => (
          <div key={index} className="grid grid-cols-1 gap-3 rounded-lg bg-slate-50 p-3 sm:grid-cols-2">
            {lineText("material", index, "Material name", "materialName", "6in pipe, sch 40")}
            {lineNumber("material", index, "Quantity left", "quantity")}
            <button type="button" disabled={busy} onClick={() => removeLine("material", index)}
              className="rounded-lg border border-red-300 px-3 text-sm font-bold text-red-700"
              style={{ minHeight: TOUCH_TARGET_PX }}>
              Remove material line
            </button>
          </div>
        ))}
        <button type="button" disabled={busy} onClick={() => addLine("material", EMPTY_MATERIAL)}
          className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
          style={{ minHeight: TOUCH_TARGET_PX }}>
          Add material line
        </button>

        <div className="flex flex-wrap gap-2">
          <button type="submit" disabled={busy}
            className="rounded-lg bg-slate-950 px-4 font-bold text-white disabled:opacity-50"
            style={{ minHeight: TOUCH_TARGET_PX }}>
            {editingId ? "Save changes" : "Add remaining work"}
          </button>
          {editingId && (
            <button type="button" disabled={busy}
              onClick={() => { setEditingId(null); setForm(EMPTY_FORM); }}
              className="rounded-lg border border-slate-300 px-4 font-bold"
              style={{ minHeight: TOUCH_TARGET_PX }}>
              Cancel edit
            </button>
          )}
        </div>
      </form>

      <div className="rounded-xl border border-slate-200 bg-white p-4">
        <h3 className="mb-2 text-base font-bold text-slate-950">Remaining work and pinned ETC</h3>
        {(remainingWork === null || isLoading) && !loadError && (
          <p className="text-sm text-slate-600">Loading remaining work…</p>
        )}
        {remainingWork !== null && remainingWork.length === 0 && (
          <p className="text-sm text-slate-600">
            No remaining work yet. Add what is left to do above, then run a projection to price it.
          </p>
        )}
        <ul className="flex flex-col">
          {(remainingWork || []).map((entry) => (
            <li key={entry.id} className="border-b border-slate-100 py-2 last:border-b-0">
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1">
                  <div className="break-words font-bold text-slate-950">{codeLabel(entry.cost_code_id)}</div>
                  <div className="break-words text-xs text-slate-500">
                    {projectLabel(entry.project_id)}
                    {entry.work_package_id ? ` · package ${entry.work_package_id}` : ""}
                    {entry.rate_table_id ? ` · ${tableLabel(entry.rate_table_id)}` : ""}
                    {entry.company_name ? ` · ${entry.company_name}` : ""}
                    {entry.as_of_date ? ` · as of ${entry.as_of_date}` : ""}
                    {entry.remaining_quantity != null
                      ? ` · ${entry.remaining_quantity} ${entry.quantity_unit || ""} left` : ""}
                    {entry.etc_override_amount != null
                      ? ` · manual ETC override ${money(entry.etc_override_amount)}` : ""}
                  </div>
                  <div className="break-words text-sm text-slate-700">
                    {(entry.lines?.manpower || []).map((line) => (
                      `${line.craft}: ${line.st_hours} ST / ${line.ot_hours} OT / ${line.dt_hours} DT hrs`
                      + `${Number(line.per_diem_days) ? `, ${line.per_diem_days} per-diem days` : ""}`
                    )).join(" · ")}
                    {(entry.lines?.equipment || []).length
                      ? ` ${(entry.lines.equipment).map((line) => (
                        `${line.units}× ${line.equipment_type} (${line.operated ? "operated" : "bare"}, ${line.planned_rental_days} days left)`
                      )).join(" · ")}` : ""}
                    {(entry.lines?.material || []).length
                      ? ` ${(entry.lines.material).map((line) => `${line.quantity}× ${line.material_name}`).join(" · ")}`
                      : ""}
                  </div>
                  <div className="break-words text-sm font-bold text-slate-950">
                    {projectionLabel(entry.latestProjection)}
                  </div>
                  {entry.latestProjection?.breakdown && (
                    <div className="break-words text-xs text-slate-500">
                      Manpower {money(entry.latestProjection.breakdown.manpowerTotal || 0)}
                      {` · per diem ${money(entry.latestProjection.breakdown.perDiemTotal || 0)}`}
                      {` · equipment ${money(entry.latestProjection.breakdown.equipmentTotal || 0)}`}
                      {` · material ${money(entry.latestProjection.breakdown.materialTotal || 0)}`}
                      {(entry.latestProjection.breakdown.equipment || []).map((line) => (
                        ` · ${line.equipmentType}: ${line.tierLabel}`
                        + `${line.minimumApplied ? ` (${line.minRentalDays}-day minimum applied)` : ""}`
                      )).join("")}
                    </div>
                  )}
                </div>
                <button type="button" disabled={busy} onClick={() => handleRunProjection(entry)}
                  className="rounded-lg bg-slate-950 px-3 text-sm font-bold text-white disabled:opacity-50"
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  Run projection
                </button>
                <button type="button" disabled={busy} onClick={() => startEdit(entry)}
                  className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  Edit
                </button>
                {entry.latestProjection && (
                  <button type="button" disabled={busy} onClick={() => handleDeleteProjection(entry)}
                    className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
                    style={{ minHeight: TOUCH_TARGET_PX }}>
                    Delete projection
                  </button>
                )}
                <button type="button" disabled={busy} onClick={() => handleDelete(entry)}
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
