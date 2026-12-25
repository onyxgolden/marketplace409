"use client";

// FORGE Cost Tracking -- per-company rate tables section of /forge/cost.
// Each table is one company's effective-dated version; manpower /
// equipment / material rates live inside it. Editing rates prices the
// next projection run only -- pinned projections keep their snapshot.
// One column, 360px-usable, 44px touch targets, plain-words confirmations.

import { useState } from "react";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import { RATE_KINDS, RATE_KIND_LABELS } from "@/domains/cost-tracking/costRates";
import { money } from "./CostTransactionsSection";

const TOUCH_TARGET_PX = 44;
const EMPTY_TABLE_FORM = { companyName: "", name: "", effectiveDate: "", notes: "" };
const EMPTY_RATE_FORMS = {
  manpower: {
    craft: "", stRate: "", otRate: "", dtRate: "", perDiemPerDay: "0",
    burdenPct: "0", markupPct: "0",
  },
  equipment: {
    equipmentType: "", operated: false, hourlyRate: "", dailyRate: "",
    weeklyRate: "", monthlyRate: "", minRentalDays: "0", deliveryCost: "0",
    pickupCost: "0", unloadCost: "0", reloadCost: "0", fuelType: "",
    fuelBurnGph: "0", fuelPricePerGal: "0", operatorCraft: "",
    operatorRatePerHour: "",
  },
  material: {
    materialName: "", unitOfMeasure: "", unitPrice: "", markupPct: "0",
    taxPct: "0", freightPerUnit: "0",
  },
};

async function api(path, options = {}) {
  const response = await fetch(path, { headers: { "Content-Type": "application/json" }, ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "Something went wrong. Try again.");
  return body;
}

function rateSummary(kind, rate) {
  if (kind === "manpower") {
    return `${rate.craft} · ST ${money(rate.st_rate)}/hr`
      + `${rate.ot_rate != null ? ` · OT ${money(rate.ot_rate)}` : " · OT 1.5×ST"}`
      + `${rate.dt_rate != null ? ` · DT ${money(rate.dt_rate)}` : " · DT 2×ST"}`
      + `${Number(rate.per_diem_per_day) ? ` · per diem ${money(rate.per_diem_per_day)}/day` : ""}`
      + `${Number(rate.burden_pct) ? ` · burden ${rate.burden_pct}%` : ""}`
      + `${Number(rate.markup_pct) ? ` · markup ${rate.markup_pct}%` : ""}`;
  }
  if (kind === "equipment") {
    const tiers = [
      rate.hourly_rate != null ? `${money(rate.hourly_rate)}/hr` : null,
      rate.daily_rate != null ? `${money(rate.daily_rate)}/day` : null,
      rate.weekly_rate != null ? `${money(rate.weekly_rate)}/wk` : null,
      rate.monthly_rate != null ? `${money(rate.monthly_rate)}/mo` : null,
    ].filter(Boolean).join(" · ");
    return `${rate.equipment_type} (${rate.operated ? "operated" : "bare"}) · ${tiers}`
      + `${Number(rate.min_rental_days) ? ` · ${rate.min_rental_days}-day minimum` : ""}`
      + `${Number(rate.fuel_burn_gph) ? ` · fuel ${rate.fuel_burn_gph} gal/hr @ ${money(rate.fuel_price_per_gal)}` : ""}`
      + `${rate.operator_craft ? ` · operator ${rate.operator_craft}` : ""}`;
  }
  return `${rate.material_name}${rate.unit_of_measure ? ` (${rate.unit_of_measure})` : ""}`
    + ` · ${money(rate.unit_price)}/unit`
    + `${Number(rate.markup_pct) ? ` · markup ${rate.markup_pct}%` : ""}`
    + `${Number(rate.tax_pct) ? ` · tax ${rate.tax_pct}%` : ""}`
    + `${Number(rate.freight_per_unit) ? ` · freight ${money(rate.freight_per_unit)}/unit` : ""}`;
}

export default function CostRatesSection() {
  const [tableForm, setTableForm] = useState(EMPTY_TABLE_FORM);
  const [editingTableId, setEditingTableId] = useState(null);
  const [selectedTableId, setSelectedTableId] = useState("");
  const [kind, setKind] = useState("manpower");
  const [rateForm, setRateForm] = useState(EMPTY_RATE_FORMS.manpower);
  const [editingRateId, setEditingRateId] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const { data, error, isLoading, refresh } = useStaleWhileRevalidate(
    "cost:rate-tables",
    () => api("/api/forge/cost/rate-tables"),
    { ttlMs: 10_000 },
  );
  const rateTables = data ? data.rateTables || [] : null;
  const activeTableId = selectedTableId
    || (rateTables && rateTables.length ? rateTables[0].id : "");
  const { data: ratesData, error: ratesError, refresh: refreshRates } = useStaleWhileRevalidate(
    activeTableId ? `cost:rates:${activeTableId}` : "cost:rates:none",
    () => (activeTableId
      ? api(`/api/forge/cost/rate-tables/${activeTableId}/rates`)
      : Promise.resolve({ rates: { manpower: [], equipment: [], material: [] } })),
    { ttlMs: 10_000 },
  );
  const rates = ratesData ? ratesData.rates || {} : null;
  const loadError = error ? error.message || String(error)
    : ratesError ? ratesError.message || String(ratesError) : null;
  const notApplied = Boolean(loadError && /not been applied/.test(loadError));

  const inputClass = "w-full rounded-lg border border-slate-300 px-3 py-2 text-base";
  const labelClass = "block text-sm font-bold text-slate-700";

  function switchKind(nextKind) {
    setKind(nextKind);
    setEditingRateId(null);
    setRateForm(EMPTY_RATE_FORMS[nextKind]);
  }

  async function handleTableSubmit(event) {
    event.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const payload = { ...tableForm, notes: tableForm.notes || null };
      const body = editingTableId
        ? await api(`/api/forge/cost/rate-tables/${editingTableId}`, { method: "PATCH", body: JSON.stringify(payload) })
        : await api("/api/forge/cost/rate-tables", { method: "POST", body: JSON.stringify(payload) });
      setNotice(body.message || "Saved.");
      if (body.rateTableId) setSelectedTableId(body.rateTableId);
      setEditingTableId(null);
      setTableForm(EMPTY_TABLE_FORM);
      await refresh();
    } catch (submitError) {
      setNotice(submitError.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleTableDelete(table) {
    if (!window.confirm(`Delete rate table "${table.name}" for ${table.company_name} and all its rates?`)) return;
    setBusy(true);
    setNotice(null);
    try {
      const body = await api(`/api/forge/cost/rate-tables/${table.id}`, { method: "DELETE" });
      setNotice(body.message || "Deleted.");
      if (selectedTableId === table.id) setSelectedTableId("");
      if (editingTableId === table.id) { setEditingTableId(null); setTableForm(EMPTY_TABLE_FORM); }
      await refresh();
    } catch (deleteError) {
      setNotice(deleteError.message);
    } finally {
      setBusy(false);
    }
  }

  function startEditRate(rate) {
    setEditingRateId(rate.id);
    if (kind === "manpower") {
      setRateForm({
        craft: rate.craft, stRate: String(rate.st_rate),
        otRate: rate.ot_rate ?? "", dtRate: rate.dt_rate ?? "",
        perDiemPerDay: String(rate.per_diem_per_day ?? 0),
        burdenPct: String(rate.burden_pct ?? 0), markupPct: String(rate.markup_pct ?? 0),
      });
    } else if (kind === "equipment") {
      setRateForm({
        equipmentType: rate.equipment_type, operated: Boolean(rate.operated),
        hourlyRate: rate.hourly_rate ?? "", dailyRate: rate.daily_rate ?? "",
        weeklyRate: rate.weekly_rate ?? "", monthlyRate: rate.monthly_rate ?? "",
        minRentalDays: String(rate.min_rental_days ?? 0),
        deliveryCost: String(rate.delivery_cost ?? 0), pickupCost: String(rate.pickup_cost ?? 0),
        unloadCost: String(rate.unload_cost ?? 0), reloadCost: String(rate.reload_cost ?? 0),
        fuelType: rate.fuel_type || "", fuelBurnGph: String(rate.fuel_burn_gph ?? 0),
        fuelPricePerGal: String(rate.fuel_price_per_gal ?? 0),
        operatorCraft: rate.operator_craft || "",
        operatorRatePerHour: rate.operator_rate_per_hour ?? "",
      });
    } else {
      setRateForm({
        materialName: rate.material_name, unitOfMeasure: rate.unit_of_measure || "",
        unitPrice: String(rate.unit_price), markupPct: String(rate.markup_pct ?? 0),
        taxPct: String(rate.tax_pct ?? 0), freightPerUnit: String(rate.freight_per_unit ?? 0),
      });
    }
    setNotice(null);
  }

  async function handleRateSubmit(event) {
    event.preventDefault();
    if (!activeTableId) {
      setNotice("Add a rate table first, then add its rates.");
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const payload = { kind, ...rateForm };
      for (const key of Object.keys(payload)) {
        if (payload[key] === "") payload[key] = null;
      }
      const body = editingRateId
        ? await api(`/api/forge/cost/rate-tables/${activeTableId}/rates/${editingRateId}?kind=${kind}`,
          { method: "PATCH", body: JSON.stringify(payload) })
        : await api(`/api/forge/cost/rate-tables/${activeTableId}/rates`,
          { method: "POST", body: JSON.stringify(payload) });
      setNotice(body.message || "Saved.");
      setEditingRateId(null);
      setRateForm(EMPTY_RATE_FORMS[kind]);
      await Promise.all([refreshRates(), refresh()]);
    } catch (submitError) {
      setNotice(submitError.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleRateDelete(rate) {
    if (!window.confirm(`Delete this ${RATE_KIND_LABELS[kind].toLowerCase()} rate — ${rateSummary(kind, rate)}?`)) return;
    setBusy(true);
    setNotice(null);
    try {
      const body = await api(
        `/api/forge/cost/rate-tables/${activeTableId}/rates/${rate.id}?kind=${kind}`,
        { method: "DELETE" },
      );
      setNotice(body.message || "Deleted.");
      if (editingRateId === rate.id) { setEditingRateId(null); setRateForm(EMPTY_RATE_FORMS[kind]); }
      await Promise.all([refreshRates(), refresh()]);
    } catch (deleteError) {
      setNotice(deleteError.message);
    } finally {
      setBusy(false);
    }
  }

  const numberField = (label, key, step = "any") => (
    <label className={labelClass}>
      {label}
      <input type="number" step={step} min="0" className={inputClass} value={rateForm[key] ?? ""}
        onChange={(event) => setRateForm({ ...rateForm, [key]: event.target.value })}
        style={{ minHeight: TOUCH_TARGET_PX }} />
    </label>
  );
  const textField = (label, key, placeholder = "") => (
    <label className={labelClass}>
      {label}
      <input className={inputClass} value={rateForm[key] ?? ""} placeholder={placeholder}
        onChange={(event) => setRateForm({ ...rateForm, [key]: event.target.value })}
        style={{ minHeight: TOUCH_TARGET_PX }} />
    </label>
  );

  return (
    <section className="flex flex-col gap-4" data-cost-rates-section>
      <div>
        <h2 className="text-lg font-bold text-slate-950">Rate tables by company</h2>
        <p className="text-sm text-slate-600">
          One table per company per effective date — manpower by craft, equipment by type
          (operated or bare, hourly/daily/weekly/monthly), and material pricing. Projections
          pin the version they were priced from; editing rates never reprices a pinned projection.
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

      <form onSubmit={handleTableSubmit} className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4">
        <h3 className="text-base font-bold text-slate-950">{editingTableId ? "Edit rate table" : "Add a rate table"}</h3>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className={labelClass}>
            Company
            <input className={inputClass} value={tableForm.companyName} required
              onChange={(event) => setTableForm({ ...tableForm, companyName: event.target.value })}
              placeholder="ETS / contractor name" style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Table name
            <input className={inputClass} value={tableForm.name} required
              onChange={(event) => setTableForm({ ...tableForm, name: event.target.value })}
              placeholder="2027 billing rates" style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Effective date
            <input type="date" className={inputClass} value={tableForm.effectiveDate} required
              onChange={(event) => setTableForm({ ...tableForm, effectiveDate: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
          <label className={labelClass}>
            Notes (optional)
            <input className={inputClass} value={tableForm.notes}
              onChange={(event) => setTableForm({ ...tableForm, notes: event.target.value })}
              style={{ minHeight: TOUCH_TARGET_PX }} />
          </label>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="submit" disabled={busy}
            className="rounded-lg bg-slate-950 px-4 font-bold text-white disabled:opacity-50"
            style={{ minHeight: TOUCH_TARGET_PX }}>
            {editingTableId ? "Save changes" : "Add rate table"}
          </button>
          {editingTableId && (
            <button type="button" disabled={busy}
              onClick={() => { setEditingTableId(null); setTableForm(EMPTY_TABLE_FORM); }}
              className="rounded-lg border border-slate-300 px-4 font-bold"
              style={{ minHeight: TOUCH_TARGET_PX }}>
              Cancel edit
            </button>
          )}
        </div>
      </form>

      <div className="rounded-xl border border-slate-200 bg-white p-4">
        <h3 className="mb-2 text-base font-bold text-slate-950">Rate table versions</h3>
        {(rateTables === null || isLoading) && !loadError && (
          <p className="text-sm text-slate-600">Loading rate tables…</p>
        )}
        {rateTables !== null && rateTables.length === 0 && (
          <p className="text-sm text-slate-600">No rate tables yet. Add a company table above, then its rates below.</p>
        )}
        <ul className="flex flex-col">
          {(rateTables || []).map((table) => (
            <li key={table.id} className="flex flex-wrap items-center gap-2 border-b border-slate-100 py-2 last:border-b-0">
              <div className="min-w-0 flex-1">
                <div className="break-words font-bold text-slate-950">
                  {table.company_name} — {table.name}
                  {activeTableId === table.id ? " · showing rates" : ""}
                </div>
                <div className="break-words text-xs text-slate-500">
                  Effective {table.effective_date}
                  {` · ${table.rateCounts?.manpower || 0} manpower · ${table.rateCounts?.equipment || 0} equipment · ${table.rateCounts?.material || 0} material`}
                  {table.notes ? ` · ${table.notes}` : ""}
                </div>
              </div>
              <button type="button" disabled={busy} onClick={() => setSelectedTableId(table.id)}
                className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
                style={{ minHeight: TOUCH_TARGET_PX }}>
                Rates
              </button>
              <button type="button" disabled={busy}
                onClick={() => {
                  setEditingTableId(table.id);
                  setTableForm({
                    companyName: table.company_name, name: table.name,
                    effectiveDate: table.effective_date, notes: table.notes || "",
                  });
                }}
                className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
                style={{ minHeight: TOUCH_TARGET_PX }}>
                Edit
              </button>
              <button type="button" disabled={busy} onClick={() => handleTableDelete(table)}
                className="rounded-lg border border-red-300 px-3 text-sm font-bold text-red-700"
                style={{ minHeight: TOUCH_TARGET_PX }}>
                Delete
              </button>
            </li>
          ))}
        </ul>
      </div>

      {activeTableId && (
        <form onSubmit={handleRateSubmit} className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4">
          <h3 className="text-base font-bold text-slate-950">
            {editingRateId ? "Edit" : "Add"} {RATE_KIND_LABELS[kind].toLowerCase()} rate
          </h3>
          <div className="flex flex-wrap gap-2" role="group" aria-label="Rate kind">
            {RATE_KINDS.map((option) => (
              <button key={option} type="button" disabled={busy} onClick={() => switchKind(option)}
                className={option === kind
                  ? "rounded-lg bg-slate-950 px-3 text-sm font-bold text-white"
                  : "rounded-lg border border-slate-300 px-3 text-sm font-bold"}
                style={{ minHeight: TOUCH_TARGET_PX }}>
                {RATE_KIND_LABELS[option]}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {kind === "manpower" && (
              <>
                {textField("Craft", "craft", "Pipefitter")}
                {numberField("Straight-time rate ($/hr)", "stRate", "0.01")}
                {numberField("Overtime rate ($/hr, blank = 1.5×ST)", "otRate", "0.01")}
                {numberField("Doubletime rate ($/hr, blank = 2×ST)", "dtRate", "0.01")}
                {numberField("Per diem ($/day)", "perDiemPerDay", "0.01")}
                {numberField("Burden %", "burdenPct")}
                {numberField("Markup %", "markupPct")}
              </>
            )}
            {kind === "equipment" && (
              <>
                {textField("Equipment type", "equipmentType", "50-ton crane")}
                <label className={labelClass}>
                  Operated or bare
                  <select className={inputClass} value={rateForm.operated ? "operated" : "bare"}
                    onChange={(event) => setRateForm({ ...rateForm, operated: event.target.value === "operated" })}
                    style={{ minHeight: TOUCH_TARGET_PX }}>
                    <option value="bare">Bare (no operator)</option>
                    <option value="operated">Operated (with operator)</option>
                  </select>
                </label>
                {numberField("Hourly rate ($, blank if none)", "hourlyRate", "0.01")}
                {numberField("Daily rate ($, blank if none)", "dailyRate", "0.01")}
                {numberField("Weekly rate ($, blank if none)", "weeklyRate", "0.01")}
                {numberField("Monthly rate ($, blank if none)", "monthlyRate", "0.01")}
                {numberField("Minimum rental days", "minRentalDays", "1")}
                {numberField("Delivery cost ($)", "deliveryCost", "0.01")}
                {numberField("Pickup cost ($)", "pickupCost", "0.01")}
                {numberField("Unload cost ($, crane/forklift + operator)", "unloadCost", "0.01")}
                {numberField("Reload cost ($)", "reloadCost", "0.01")}
                {textField("Fuel type (optional)", "fuelType", "Diesel")}
                {numberField("Fuel burn (gal/hr)", "fuelBurnGph")}
                {numberField("Fuel price ($/gal)", "fuelPricePerGal", "0.01")}
                {textField("Operator craft (optional)", "operatorCraft", "Crane operator")}
                {numberField("Operator rate ($/hr, blank = craft ST rate)", "operatorRatePerHour", "0.01")}
              </>
            )}
            {kind === "material" && (
              <>
                {textField("Material name", "materialName", "6in pipe, sch 40")}
                {textField("Unit of measure (optional)", "unitOfMeasure", "LF, EA, CY…")}
                {numberField("Unit price ($)", "unitPrice", "0.01")}
                {numberField("Markup %", "markupPct")}
                {numberField("Tax %", "taxPct")}
                {numberField("Freight ($/unit)", "freightPerUnit", "0.01")}
              </>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={busy}
              className="rounded-lg bg-slate-950 px-4 font-bold text-white disabled:opacity-50"
              style={{ minHeight: TOUCH_TARGET_PX }}>
              {editingRateId ? "Save changes" : `Add ${RATE_KIND_LABELS[kind].toLowerCase()} rate`}
            </button>
            {editingRateId && (
              <button type="button" disabled={busy}
                onClick={() => { setEditingRateId(null); setRateForm(EMPTY_RATE_FORMS[kind]); }}
                className="rounded-lg border border-slate-300 px-4 font-bold"
                style={{ minHeight: TOUCH_TARGET_PX }}>
                Cancel edit
              </button>
            )}
          </div>
          <ul className="flex flex-col">
            {(rates?.[kind] || []).length === 0 && (
              <li className="py-2 text-sm text-slate-600">
                No {RATE_KIND_LABELS[kind].toLowerCase()} rates in this table yet.
              </li>
            )}
            {(rates?.[kind] || []).map((rate) => (
              <li key={rate.id} className="flex flex-wrap items-center gap-2 border-b border-slate-100 py-2 last:border-b-0">
                <div className="min-w-0 flex-1 break-words text-sm font-bold text-slate-950">
                  {rateSummary(kind, rate)}
                </div>
                <button type="button" disabled={busy} onClick={() => startEditRate(rate)}
                  className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  Edit
                </button>
                <button type="button" disabled={busy} onClick={() => handleRateDelete(rate)}
                  className="rounded-lg border border-red-300 px-3 text-sm font-bold text-red-700"
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  Delete
                </button>
              </li>
            ))}
          </ul>
        </form>
      )}
    </section>
  );
}
