"use client";

// FORGE Cost Tracking -- daily logs, equipment rentals, reconciliation,
// and weekly report section of /forge/cost (addenda Dec 23 23:40 /
// 23:44 / 23:46). Daily lines are ESTIMATES priced from the company's
// pinned rate-table version; when billing arrives each line moves
// estimated -> billed -> reconciled and the variance shows. Rentals
// estimate at the planned duration and reprice expected billed at the
// actual duration. The weekly report is generated from the logs and
// can be pinned as a snapshot. One column, 360px, 44px targets,
// plain-words confirmations from the API shown verbatim.

import { useState } from "react";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import { RECONCILIATION_STATUS_LABELS } from "@/domains/cost-tracking/costDailyLogs";
import { money } from "./CostTransactionsSection";

const TOUCH_TARGET_PX = 44;
const EMPTY_MANPOWER = { craft: "", headcount: "", stHours: "", otHours: "", dtHours: "" };
const EMPTY_EQUIPMENT = {
  equipmentType: "", operated: true, units: "1", rentalDays: "1",
  plannedRentalDays: "", operatingHoursPerUnit: "", fuelGallonsPerUnit: "",
  operatorInManpower: false,
};
const EMPTY_MATERIAL = { materialName: "", quantity: "" };
const EMPTY_LOG = { projectId: "", costCodeId: "", companyName: "", logDate: "" };
const EMPTY_RENTAL = {
  projectId: "", costCodeId: "", companyName: "", vendorName: "",
  equipmentType: "", operated: true, units: "1",
  onRentDate: "", plannedOffRentDate: "", actualOffRentDate: "",
};

async function api(path, options = {}) {
  const response = await fetch(path, { headers: { "Content-Type": "application/json" }, ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "Something went wrong. Try again.");
  return body;
}

function numberOrBlank(value) {
  return value === "" || value === null || value === undefined ? undefined : Number(value);
}

export default function CostDailyLogsSection({ costCodes, projects }) {
  const [form, setForm] = useState(EMPTY_LOG);
  const [manpowerLines, setManpowerLines] = useState([{ ...EMPTY_MANPOWER }]);
  const [equipmentLines, setEquipmentLines] = useState([]);
  const [materialLines, setMaterialLines] = useState([]);
  const [rentalForm, setRentalForm] = useState(EMPTY_RENTAL);
  const [weekStartDate, setWeekStartDate] = useState("");
  const [weeklyReport, setWeeklyReport] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);

  const logsQuery = useStaleWhileRevalidate(
    "cost:daily-logs", () => api("/api/forge/cost/daily-logs"), { ttlMs: 10_000 },
  );
  const rentalsQuery = useStaleWhileRevalidate(
    "cost:rentals", () => api("/api/forge/cost/rentals"), { ttlMs: 10_000 },
  );
  const dailyLogs = logsQuery.data ? logsQuery.data.dailyLogs || [] : null;
  const summary = logsQuery.data ? logsQuery.data.summary : null;
  const rentals = rentalsQuery.data ? rentalsQuery.data.rentals || [] : null;
  const rawError = logsQuery.error || rentalsQuery.error;
  const loadError = rawError ? rawError.message || String(rawError) : null;
  const notApplied = Boolean(loadError && /not been applied/.test(loadError));

  const codeLabel = (id) => {
    const code = (costCodes || []).find((entry) => entry.id === id);
    return code ? `${code.code} ${code.name}` : id;
  };
  const projectLabel = (id) => {
    const project = (projects || []).find((entry) => entry.id === id);
    return project ? project.label : id;
  };

  async function run(action, refreshers = [logsQuery.refresh, rentalsQuery.refresh]) {
    setBusy(true);
    setNotice(null);
    try {
      const body = await action();
      if (body?.message) setNotice(body.message);
      for (const refresh of refreshers) await refresh();
      return body;
    } catch (error) {
      setNotice(error.message);
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function handleLogSubmit(event) {
    event.preventDefault();
    const payload = {
      ...form,
      manpowerLines: manpowerLines.filter((line) => line.craft.trim()).map((line) => ({
        craft: line.craft,
        headcount: numberOrBlank(line.headcount),
        stHours: numberOrBlank(line.stHours),
        otHours: numberOrBlank(line.otHours),
        dtHours: numberOrBlank(line.dtHours),
      })),
      equipmentLines: equipmentLines.filter((line) => line.equipmentType.trim()).map((line) => ({
        equipmentType: line.equipmentType,
        operated: line.operated,
        units: numberOrBlank(line.units),
        rentalDays: numberOrBlank(line.rentalDays),
        plannedRentalDays: numberOrBlank(line.plannedRentalDays),
        operatingHoursPerUnit: numberOrBlank(line.operatingHoursPerUnit),
        fuelGallonsPerUnit: numberOrBlank(line.fuelGallonsPerUnit),
        operatorInManpower: line.operatorInManpower,
      })),
      materialLines: materialLines.filter((line) => line.materialName.trim()).map((line) => ({
        materialName: line.materialName,
        quantity: numberOrBlank(line.quantity),
      })),
    };
    const body = await run(() => api("/api/forge/cost/daily-logs", {
      method: "POST", body: JSON.stringify(payload),
    }));
    if (body) {
      setForm(EMPTY_LOG);
      setManpowerLines([{ ...EMPTY_MANPOWER }]);
      setEquipmentLines([]);
      setMaterialLines([]);
    }
  }

  async function handleRentalSubmit(event) {
    event.preventDefault();
    const payload = {
      ...rentalForm,
      units: numberOrBlank(rentalForm.units),
      actualOffRentDate: rentalForm.actualOffRentDate || undefined,
      vendorName: rentalForm.vendorName || undefined,
    };
    const body = await run(() => api("/api/forge/cost/rentals", {
      method: "POST", body: JSON.stringify(payload),
    }));
    if (body) setRentalForm(EMPTY_RENTAL);
  }

  function markBilled(path, label, estimatedAmount) {
    const amount = window.prompt(
      `Billed amount for "${label}" (estimated ${money(estimatedAmount)}):`, "",
    );
    if (amount === null || amount.trim() === "") return;
    const invoiceRef = window.prompt("Invoice reference (optional):", "") || undefined;
    const billedDate = new Date().toISOString().slice(0, 10);
    run(() => api(path, {
      method: "PATCH",
      body: JSON.stringify({ status: "billed", billedAmount: Number(amount), billedDate, invoiceRef }),
    }));
  }

  const inputClass = "w-full rounded-lg border border-slate-300 px-3 py-2 text-base";
  const labelClass = "block text-sm font-bold text-slate-700";
  const buttonClass = "rounded-lg border border-slate-300 px-3 text-sm font-bold disabled:opacity-50";
  const primaryClass = "rounded-lg bg-slate-950 px-4 font-bold text-white disabled:opacity-50";

  function lineRow(line, actions) {
    return (
      <li key={line.id} className="flex flex-wrap items-center gap-2 border-b border-slate-100 py-2 last:border-b-0">
        <div className="min-w-0 flex-1">
          <div className="break-words font-bold text-slate-950">
            {line.label} <span className="text-xs font-bold text-slate-500">
              {RECONCILIATION_STATUS_LABELS[line.status] || line.status}
              {line.estimate_source === "manual_override" ? " · manual estimate" : ""}
            </span>
          </div>
          <div className="text-xs text-slate-500">
            estimated {money(line.estimated_amount)}
            {line.billed_amount !== null && line.billed_amount !== undefined
              ? ` · billed ${money(line.billed_amount)} · variance ${money(line.varianceAmount)}${line.variancePct === null || line.variancePct === undefined ? "" : ` (${line.variancePct}%)`}`
              : ""}
            {line.estimate_breakdown?.operatorNote ? ` · ${line.estimate_breakdown.operatorNote}` : ""}
            {line.estimate_breakdown?.tierLabel ? ` · tier ${line.estimate_breakdown.tierLabel}` : ""}
          </div>
        </div>
        {actions}
      </li>
    );
  }

  function statusActions(path, item) {
    return (
      <>
        {item.status === "estimated" && (
          <button type="button" disabled={busy} className={buttonClass} style={{ minHeight: TOUCH_TARGET_PX }}
            onClick={() => markBilled(path, item.label || item.equipment_type, item.estimated_amount)}>
            Mark billed
          </button>
        )}
        {item.status === "billed" && (
          <button type="button" disabled={busy} className={buttonClass} style={{ minHeight: TOUCH_TARGET_PX }}
            onClick={() => run(() => api(path, { method: "PATCH", body: JSON.stringify({ status: "reconciled" }) }))}>
            Mark reconciled
          </button>
        )}
        {item.status !== "estimated" && (
          <button type="button" disabled={busy} className={buttonClass} style={{ minHeight: TOUCH_TARGET_PX }}
            onClick={() => run(() => api(path, { method: "PATCH", body: JSON.stringify({ status: "estimated" }) }))}>
            Back to estimated
          </button>
        )}
      </>
    );
  }

  return (
    <div className="flex flex-col gap-4" data-cost-daily-logs-section>
      <div className="rounded-xl border border-slate-200 bg-white p-4">
        <h2 className="text-base font-bold text-slate-950">Daily logs, rentals &amp; reconciliation</h2>
        <p className="text-sm text-slate-600">
          Log each day&apos;s manpower and equipment per company — lines are estimates priced
          from the company&apos;s pinned rate table. When billing arrives, mark each line
          billed, then reconciled; variance (billed − estimated) tracks estimating accuracy.
        </p>
        {notApplied && (
          <div className="mt-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm font-bold text-amber-900">
            Daily logs are not available yet — the database change for this feature has not been applied.
          </div>
        )}
        {loadError && !notApplied && (
          <div className="mt-2 rounded-lg border border-red-300 bg-red-50 p-3 text-sm font-bold text-red-900">
            {loadError}
          </div>
        )}
        {notice && (
          <div className="mt-2 rounded-lg border border-slate-300 bg-slate-50 p-3 text-sm font-bold text-slate-900" role="status">
            {notice}
          </div>
        )}
        {summary && (
          <p className="mt-2 text-sm text-slate-700">
            Still estimated <strong>{money(summary.totals.estimatedOpenAmount)}</strong>
            {" · "}billed awaiting reconciliation <strong>{money(summary.totals.billedAmount)}</strong>
            {" · "}reconciled <strong>{money(summary.totals.reconciledAmount)}</strong>
            {" · "}estimate-vs-billed variance <strong>{money(summary.totals.varianceAmount)}</strong>
            {summary.totals.variancePct === null ? "" : ` (${summary.totals.variancePct}%)`}
          </p>
        )}
        {summary?.aged?.length > 0 && (
          <div className="mt-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            <strong>Aged unreconciled ({summary.aged.length}):</strong>
            <ul className="mt-1 flex flex-col gap-1">
              {summary.aged.slice(0, 10).map((item) => (
                <li key={item.id}>{item.label} — {item.agedReason} (estimated {money(item.estimated_amount)})</li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <form onSubmit={handleLogSubmit} className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4">
        <h3 className="text-base font-bold text-slate-950">Add a daily log</h3>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className={labelClass}>Project
            <select className={inputClass} required value={form.projectId} style={{ minHeight: TOUCH_TARGET_PX }}
              onChange={(event) => setForm({ ...form, projectId: event.target.value })}>
              <option value="">Pick a project</option>
              {(projects || []).map((project) => (
                <option key={project.id} value={project.id}>{project.label}</option>
              ))}
            </select>
          </label>
          <label className={labelClass}>Cost code
            <select className={inputClass} required value={form.costCodeId} style={{ minHeight: TOUCH_TARGET_PX }}
              onChange={(event) => setForm({ ...form, costCodeId: event.target.value })}>
              <option value="">Pick a cost code</option>
              {(costCodes || []).map((code) => (
                <option key={code.id} value={code.id}>{code.code} {code.name}</option>
              ))}
            </select>
          </label>
          <label className={labelClass}>Company
            <input className={inputClass} required value={form.companyName} style={{ minHeight: TOUCH_TARGET_PX }}
              placeholder="ETS" onChange={(event) => setForm({ ...form, companyName: event.target.value })} />
          </label>
          <label className={labelClass}>Log date
            <input className={inputClass} required type="date" value={form.logDate} style={{ minHeight: TOUCH_TARGET_PX }}
              onChange={(event) => setForm({ ...form, logDate: event.target.value })} />
          </label>
        </div>

        <fieldset className="flex flex-col gap-2">
          <legend className="text-sm font-bold text-slate-700">Manpower (total craft hours for the day)</legend>
          {manpowerLines.map((line, index) => (
            <div key={index} className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              <input className={inputClass} placeholder="Craft" value={line.craft} style={{ minHeight: TOUCH_TARGET_PX }}
                onChange={(event) => setManpowerLines(manpowerLines.map((row, i) => (i === index ? { ...row, craft: event.target.value } : row)))} />
              <input className={inputClass} placeholder="Headcount" inputMode="numeric" value={line.headcount} style={{ minHeight: TOUCH_TARGET_PX }}
                onChange={(event) => setManpowerLines(manpowerLines.map((row, i) => (i === index ? { ...row, headcount: event.target.value } : row)))} />
              <input className={inputClass} placeholder="ST hours" inputMode="decimal" value={line.stHours} style={{ minHeight: TOUCH_TARGET_PX }}
                onChange={(event) => setManpowerLines(manpowerLines.map((row, i) => (i === index ? { ...row, stHours: event.target.value } : row)))} />
              <input className={inputClass} placeholder="OT hours" inputMode="decimal" value={line.otHours} style={{ minHeight: TOUCH_TARGET_PX }}
                onChange={(event) => setManpowerLines(manpowerLines.map((row, i) => (i === index ? { ...row, otHours: event.target.value } : row)))} />
              <input className={inputClass} placeholder="DT hours" inputMode="decimal" value={line.dtHours} style={{ minHeight: TOUCH_TARGET_PX }}
                onChange={(event) => setManpowerLines(manpowerLines.map((row, i) => (i === index ? { ...row, dtHours: event.target.value } : row)))} />
            </div>
          ))}
          <button type="button" className={buttonClass} style={{ minHeight: TOUCH_TARGET_PX }}
            onClick={() => setManpowerLines([...manpowerLines, { ...EMPTY_MANPOWER }])}>
            Add craft
          </button>
        </fieldset>

        <fieldset className="flex flex-col gap-2">
          <legend className="text-sm font-bold text-slate-700">Equipment</legend>
          {equipmentLines.map((line, index) => (
            <div key={index} className="flex flex-col gap-2 rounded-lg border border-slate-100 p-2">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <input className={inputClass} placeholder="Equipment type" value={line.equipmentType} style={{ minHeight: TOUCH_TARGET_PX }}
                  onChange={(event) => setEquipmentLines(equipmentLines.map((row, i) => (i === index ? { ...row, equipmentType: event.target.value } : row)))} />
                <input className={inputClass} placeholder="Units" inputMode="numeric" value={line.units} style={{ minHeight: TOUCH_TARGET_PX }}
                  onChange={(event) => setEquipmentLines(equipmentLines.map((row, i) => (i === index ? { ...row, units: event.target.value } : row)))} />
                <input className={inputClass} placeholder="Planned total days" inputMode="decimal" value={line.plannedRentalDays} style={{ minHeight: TOUCH_TARGET_PX }}
                  onChange={(event) => setEquipmentLines(equipmentLines.map((row, i) => (i === index ? { ...row, plannedRentalDays: event.target.value } : row)))} />
                <input className={inputClass} placeholder="Operating hrs/unit" inputMode="decimal" value={line.operatingHoursPerUnit} style={{ minHeight: TOUCH_TARGET_PX }}
                  onChange={(event) => setEquipmentLines(equipmentLines.map((row, i) => (i === index ? { ...row, operatingHoursPerUnit: event.target.value } : row)))} />
              </div>
              <div className="flex flex-wrap gap-4 text-sm font-bold text-slate-700">
                <label className="flex items-center gap-2" style={{ minHeight: TOUCH_TARGET_PX }}>
                  <input type="checkbox" checked={line.operated}
                    onChange={(event) => setEquipmentLines(equipmentLines.map((row, i) => (i === index ? { ...row, operated: event.target.checked } : row)))} />
                  Operated
                </label>
                <label className="flex items-center gap-2" style={{ minHeight: TOUCH_TARGET_PX }}>
                  <input type="checkbox" checked={line.operatorInManpower}
                    onChange={(event) => setEquipmentLines(equipmentLines.map((row, i) => (i === index ? { ...row, operatorInManpower: event.target.checked } : row)))} />
                  Operator already in manpower
                </label>
              </div>
            </div>
          ))}
          <button type="button" className={buttonClass} style={{ minHeight: TOUCH_TARGET_PX }}
            onClick={() => setEquipmentLines([...equipmentLines, { ...EMPTY_EQUIPMENT }])}>
            Add equipment
          </button>
        </fieldset>

        <fieldset className="flex flex-col gap-2">
          <legend className="text-sm font-bold text-slate-700">Material receipts</legend>
          {materialLines.map((line, index) => (
            <div key={index} className="grid grid-cols-2 gap-2">
              <input className={inputClass} placeholder="Material" value={line.materialName} style={{ minHeight: TOUCH_TARGET_PX }}
                onChange={(event) => setMaterialLines(materialLines.map((row, i) => (i === index ? { ...row, materialName: event.target.value } : row)))} />
              <input className={inputClass} placeholder="Quantity" inputMode="decimal" value={line.quantity} style={{ minHeight: TOUCH_TARGET_PX }}
                onChange={(event) => setMaterialLines(materialLines.map((row, i) => (i === index ? { ...row, quantity: event.target.value } : row)))} />
            </div>
          ))}
          <button type="button" className={buttonClass} style={{ minHeight: TOUCH_TARGET_PX }}
            onClick={() => setMaterialLines([...materialLines, { ...EMPTY_MATERIAL }])}>
            Add material
          </button>
        </fieldset>

        <button type="submit" disabled={busy} className={primaryClass} style={{ minHeight: TOUCH_TARGET_PX }}>
          Save daily log (estimated)
        </button>
      </form>

      <div className="rounded-xl border border-slate-200 bg-white p-4">
        <h3 className="mb-2 text-base font-bold text-slate-950">Daily logs</h3>
        {(dailyLogs === null || logsQuery.isLoading) && !loadError && (
          <p className="text-sm text-slate-600">Loading daily logs…</p>
        )}
        {dailyLogs !== null && dailyLogs.length === 0 && (
          <p className="text-sm text-slate-600">No daily logs yet. Add today&apos;s manpower and equipment above.</p>
        )}
        {(dailyLogs || []).map((log) => (
          <div key={log.id} className="border-b border-slate-100 py-3 last:border-b-0">
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-0 flex-1">
                <div className="break-words font-bold text-slate-950">
                  {log.company_name} — {log.log_date}
                </div>
                <div className="text-xs text-slate-500">
                  {projectLabel(log.project_id)} · {codeLabel(log.cost_code_id)}
                  {log.rate_table_name ? ` · priced from "${log.rate_table_name}" (effective ${log.rate_table_effective_date}, pinned)` : " · manual estimates"}
                  {" · "}effective {money(log.totals.effectiveTotal)}
                  {log.totals.estimatedOpenAmount > 0 ? ` (${money(log.totals.estimatedOpenAmount)} still estimated)` : ""}
                </div>
              </div>
              <button type="button" disabled={busy}
                className="rounded-lg border border-red-300 px-3 text-sm font-bold text-red-700 disabled:opacity-50"
                style={{ minHeight: TOUCH_TARGET_PX }}
                onClick={() => {
                  if (window.confirm(`Delete the ${log.company_name} daily log for ${log.log_date} and its lines?`)) {
                    run(() => api(`/api/forge/cost/daily-logs/${log.id}`, { method: "DELETE" }));
                  }
                }}>
                Delete log
              </button>
            </div>
            <ul className="flex flex-col">
              {log.lines.map((line) => lineRow(line, (
                <>
                  {statusActions(`/api/forge/cost/daily-logs/${log.id}/lines/${line.id}`, line)}
                  <button type="button" disabled={busy}
                    className="rounded-lg border border-red-300 px-3 text-sm font-bold text-red-700 disabled:opacity-50"
                    style={{ minHeight: TOUCH_TARGET_PX }}
                    onClick={() => {
                      if (window.confirm(`Delete ${line.kind} line "${line.label}"?`)) {
                        run(() => api(`/api/forge/cost/daily-logs/${log.id}/lines/${line.id}`, { method: "DELETE" }));
                      }
                    }}>
                    Delete
                  </button>
                </>
              )))}
            </ul>
          </div>
        ))}
      </div>

      <form onSubmit={handleRentalSubmit} className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4">
        <h3 className="text-base font-bold text-slate-950">Add an equipment rental</h3>
        <p className="text-sm text-slate-600">
          Estimated at the planned length (cheapest daily/weekly/monthly tier, minimums,
          delivery/pickup, unload/reload). When the actual off-rent date lands, the expected
          billed amount reprices at the actual length.
        </p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className={labelClass}>Project
            <select className={inputClass} required value={rentalForm.projectId} style={{ minHeight: TOUCH_TARGET_PX }}
              onChange={(event) => setRentalForm({ ...rentalForm, projectId: event.target.value })}>
              <option value="">Pick a project</option>
              {(projects || []).map((project) => (
                <option key={project.id} value={project.id}>{project.label}</option>
              ))}
            </select>
          </label>
          <label className={labelClass}>Cost code
            <select className={inputClass} required value={rentalForm.costCodeId} style={{ minHeight: TOUCH_TARGET_PX }}
              onChange={(event) => setRentalForm({ ...rentalForm, costCodeId: event.target.value })}>
              <option value="">Pick a cost code</option>
              {(costCodes || []).map((code) => (
                <option key={code.id} value={code.id}>{code.code} {code.name}</option>
              ))}
            </select>
          </label>
          <label className={labelClass}>Company (rate table)
            <input className={inputClass} required value={rentalForm.companyName} style={{ minHeight: TOUCH_TARGET_PX }}
              placeholder="ETS" onChange={(event) => setRentalForm({ ...rentalForm, companyName: event.target.value })} />
          </label>
          <label className={labelClass}>Vendor
            <input className={inputClass} value={rentalForm.vendorName} style={{ minHeight: TOUCH_TARGET_PX }}
              onChange={(event) => setRentalForm({ ...rentalForm, vendorName: event.target.value })} />
          </label>
          <label className={labelClass}>Equipment type
            <input className={inputClass} required value={rentalForm.equipmentType} style={{ minHeight: TOUCH_TARGET_PX }}
              placeholder="50-ton crane" onChange={(event) => setRentalForm({ ...rentalForm, equipmentType: event.target.value })} />
          </label>
          <label className={labelClass}>Units
            <input className={inputClass} inputMode="numeric" value={rentalForm.units} style={{ minHeight: TOUCH_TARGET_PX }}
              onChange={(event) => setRentalForm({ ...rentalForm, units: event.target.value })} />
          </label>
          <label className={labelClass}>On-rent date
            <input className={inputClass} required type="date" value={rentalForm.onRentDate} style={{ minHeight: TOUCH_TARGET_PX }}
              onChange={(event) => setRentalForm({ ...rentalForm, onRentDate: event.target.value })} />
          </label>
          <label className={labelClass}>Planned off-rent date
            <input className={inputClass} required type="date" value={rentalForm.plannedOffRentDate} style={{ minHeight: TOUCH_TARGET_PX }}
              onChange={(event) => setRentalForm({ ...rentalForm, plannedOffRentDate: event.target.value })} />
          </label>
          <label className={labelClass}>Actual off-rent date (if known)
            <input className={inputClass} type="date" value={rentalForm.actualOffRentDate} style={{ minHeight: TOUCH_TARGET_PX }}
              onChange={(event) => setRentalForm({ ...rentalForm, actualOffRentDate: event.target.value })} />
          </label>
          <label className="flex items-center gap-2 text-sm font-bold text-slate-700" style={{ minHeight: TOUCH_TARGET_PX }}>
            <input type="checkbox" checked={rentalForm.operated}
              onChange={(event) => setRentalForm({ ...rentalForm, operated: event.target.checked })} />
            Operated
          </label>
        </div>
        <button type="submit" disabled={busy} className={primaryClass} style={{ minHeight: TOUCH_TARGET_PX }}>
          Save rental (estimated)
        </button>
        {(rentals || []).length > 0 && (
          <ul className="flex flex-col">
            {rentals.map((rental) => lineRow(
              { ...rental, label: `${rental.equipment_type} (${rental.operated ? "operated" : "bare"})` },
              (
                <>
                  {!rental.actual_off_rent_date && (
                    <button type="button" disabled={busy} className={buttonClass} style={{ minHeight: TOUCH_TARGET_PX }}
                      onClick={() => {
                        const date = window.prompt("Actual off-rent date (YYYY-MM-DD):", "");
                        if (date) {
                          run(() => api(`/api/forge/cost/rentals/${rental.id}`, {
                            method: "PATCH", body: JSON.stringify({ actualOffRentDate: date }),
                          }));
                        }
                      }}>
                      Set actual off-rent
                    </button>
                  )}
                  {statusActions(`/api/forge/cost/rentals/${rental.id}`, rental)}
                  <button type="button" disabled={busy}
                    className="rounded-lg border border-red-300 px-3 text-sm font-bold text-red-700 disabled:opacity-50"
                    style={{ minHeight: TOUCH_TARGET_PX }}
                    onClick={() => {
                      if (window.confirm(`Delete rental "${rental.equipment_type}"?`)) {
                        run(() => api(`/api/forge/cost/rentals/${rental.id}`, { method: "DELETE" }));
                      }
                    }}>
                    Delete
                  </button>
                </>
              ),
            ))}
          </ul>
        )}
        {(rentals || []).map((rental) => (
          <p key={`rental-note-${rental.id}`} className="text-xs text-slate-500">
            {rental.equipment_type}: on-rent {rental.on_rent_date}, planned off {rental.planned_off_rent_date}
            {rental.actual_off_rent_date ? `, actual off ${rental.actual_off_rent_date}` : ""}
            {rental.expected_billed_amount !== null && rental.expected_billed_amount !== undefined
              ? ` · expected billed ${money(rental.expected_billed_amount)}` : ""}
            {rental.estimate_breakdown?.tierBoundaryCrossed
              ? ` · tier changed ${rental.estimate_breakdown.plannedTierLabel} → ${rental.estimate_breakdown.actualTierLabel}` : ""}
          </p>
        ))}
      </form>

      <div className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4">
        <h3 className="text-base font-bold text-slate-950">Weekly report</h3>
        <div className="flex flex-wrap items-end gap-2">
          <label className={labelClass}>Week start date
            <input className={inputClass} type="date" value={weekStartDate} style={{ minHeight: TOUCH_TARGET_PX }}
              onChange={(event) => setWeekStartDate(event.target.value)} />
          </label>
          <button type="button" disabled={busy || !weekStartDate} className={buttonClass} style={{ minHeight: TOUCH_TARGET_PX }}
            onClick={async () => {
              const body = await run(
                () => api(`/api/forge/cost/weekly-report?weekStartDate=${weekStartDate}`), [],
              );
              if (body) setWeeklyReport(body.report);
            }}>
            Generate report
          </button>
          <button type="button" disabled={busy || !weekStartDate} className={primaryClass} style={{ minHeight: TOUCH_TARGET_PX }}
            onClick={async () => {
              const body = await run(() => api("/api/forge/cost/weekly-report", {
                method: "POST", body: JSON.stringify({ weekStartDate }),
              }), []);
              if (body) setWeeklyReport(body.report);
            }}>
            Pin snapshot
          </button>
        </div>
        {weeklyReport && (
          <div className="text-sm text-slate-700">
            <p>
              <strong>{weeklyReport.weekStartDate} to {weeklyReport.weekEndDate}</strong>
              {" · "}effective actual <strong>{money(weeklyReport.week.effectiveActual)}</strong>
              {" ("}{money(weeklyReport.week.stillEstimatedAmount)} still estimated{")"}
              {" · "}manpower {weeklyReport.week.manpower.totalHours} hrs
              {" · "}equipment {weeklyReport.week.equipment.unitDays} unit-days
            </p>
            <p>
              To date: effective actual <strong>{money(weeklyReport.toDate.effectiveActual)}</strong>
              {" · "}variance {money(weeklyReport.toDate.varianceAmount)}
              {weeklyReport.toDate.variancePct === null ? "" : ` (${weeklyReport.toDate.variancePct}%)`}
              {" · "}aged unreconciled {weeklyReport.aged.length}
            </p>
            {weeklyReport.forecast.projectedFinal !== null && (
              <p>
                Projected final <strong>{money(weeklyReport.forecast.projectedFinal)}</strong>
                {weeklyReport.forecast.budgetTotal !== null
                  ? ` vs budget ${money(weeklyReport.forecast.budgetTotal)} (variance ${money(weeklyReport.forecast.varianceVsBudget)})`
                  : ""}
                {" · "}ETC {money(weeklyReport.forecast.etcTotal)}
              </p>
            )}
            <p className="text-xs text-slate-500">Actual source: {weeklyReport.actualSource}.</p>
          </div>
        )}
      </div>
    </div>
  );
}
