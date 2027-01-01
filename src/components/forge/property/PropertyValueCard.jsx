"use client";

// Shared RentCast property values card (Jason Jan 1, 2027). One
// value record per property, read by Rental Manager, the property
// screen, and FORGE Financial. Gate OFF (the default): renders
// nothing and fetches nothing. Visibility reads the NEXT_PUBLIC
// mirror flag; the server gate (FORGE_RENTCAST_PROPERTY_VALUES_
// ENABLED + key) stays authoritative -- Jason's flip sets both,
// and any divergence fails safe (API enabled:false/404, card
// hidden). Estimates are labeled with
// source + date + range, never as live or as an appraisal; a
// manual value always wins, including in net worth.

import { useState } from "react";

import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";

import { propertyValueLabel, quotaWarning } from "@/domains/property-values/propertyValues";

function formatCents(cents) {
  if (cents == null) return "—";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(Number(cents) / 100);
}

async function readJson(response) {
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || "Property value request failed.");
  }
  return payload;
}

export function isPropertyValueCardVisible(env = process.env) {
  return env?.NEXT_PUBLIC_FORGE_RENTCAST_PROPERTY_VALUES_ENABLED === "true";
}

export default function PropertyValueCard({ properties = [], title = "Property values" }) {
  const visible = isPropertyValueCardVisible();
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busyId, setBusyId] = useState("");
  const [addresses, setAddresses] = useState({});
  const [manualValues, setManualValues] = useState({});
  // Null SWR key = no fetch at all while the gate is off; the three
  // mounts (Rental, property, Financial) share one cached request.
  const { data, refresh: load } = useStaleWhileRevalidate(
    visible ? "property-values:shared" : null,
    async () => readJson(await fetch("/api/property-values")),
    { ttlMs: 60_000 },
  );

  if (!visible || !data?.enabled) return null;

  const valuesByProperty = new Map(
    (data.values ?? []).map((value) => [value.propertyId, value]),
  );
  const rows =
    properties.length > 0
      ? properties.map((property) => ({
          id: property.id,
          name: property.name || property.address || property.id,
          address: property.address || "",
        }))
      : (data.values ?? []).map((value) => ({
          id: value.propertyId,
          name: value.address || value.propertyId,
          address: value.address || "",
        }));
  const warning = data.quotaWarning ?? quotaWarning(data.quotaRemaining ?? 50);

  async function act(propertyId, operation, extra) {
    setBusyId(propertyId);
    setError("");
    setMessage("");
    try {
      const payload = await readJson(
        await fetch("/api/property-values", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ operation, propertyId, ...extra }),
        }),
      );
      setMessage(payload.message || "Saved.");
      await load();
    } catch (actError) {
      setError(actError.message);
    } finally {
      setBusyId("");
    }
  }

  return (
    <section
      data-property-value-card
      className="min-w-0 rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900 sm:p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-lg font-black text-slate-950 dark:text-slate-50">{title}</h3>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Monthly RentCast estimates. A manual value you set always wins,
            including in net worth.
          </p>
        </div>
        <div className="text-right">
          <div className="text-[11px] font-black uppercase tracking-wide text-slate-500 dark:text-slate-400">
            Total property value
          </div>
          <div className="text-xl font-black tabular-nums text-slate-950 dark:text-slate-50">
            {formatCents(data.total?.totalCents ?? 0)}
          </div>
          {data.total?.missingCount > 0 ? (
            <div className="text-xs font-bold text-slate-500 dark:text-slate-400">
              {data.total.missingCount} without a value yet
            </div>
          ) : null}
        </div>
      </div>

      {warning ? (
        <p role="status" className="mt-3 rounded-xl bg-amber-50 px-3 py-2 text-sm font-bold text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
          {warning}
        </p>
      ) : null}
      {message ? (
        <p role="status" className="mt-3 rounded-xl bg-emerald-50 px-3 py-2 text-sm font-bold text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-200">
          {message}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="mt-3 rounded-xl bg-rose-50 px-3 py-2 text-sm font-bold text-rose-800 dark:bg-rose-950/30 dark:text-rose-200">
          {error}
        </p>
      ) : null}

      <ul className="mt-4 space-y-3">
        {rows.map((row) => {
          const value = valuesByProperty.get(row.id);
          const address = addresses[row.id] ?? value?.address ?? row.address;
          const busy = busyId === row.id;
          return (
            <li
              key={row.id}
              className="min-w-0 rounded-xl border border-slate-200 p-3 dark:border-slate-800"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 break-words font-bold text-slate-900 dark:text-slate-100">
                  {row.name}
                </div>
                <div className="text-right">
                  <div className="font-black tabular-nums text-slate-950 dark:text-slate-50">
                    {value ? formatCents(value.valueCents) : "No value yet"}
                  </div>
                  <div className="text-xs font-bold text-slate-500 dark:text-slate-400">
                    {propertyValueLabel(value ?? null)}
                  </div>
                  {value?.rangeLowCents != null && value?.rangeHighCents != null ? (
                    <div className="text-xs tabular-nums text-slate-500 dark:text-slate-400">
                      Range {formatCents(value.rangeLowCents)} – {formatCents(value.rangeHighCents)}
                    </div>
                  ) : null}
                </div>
              </div>

              <label className="mt-3 block text-sm font-bold text-slate-700 dark:text-slate-300">
                Full address for the estimate
                <input
                  value={address}
                  onChange={(event) =>
                    setAddresses((current) => ({ ...current, [row.id]: event.target.value }))
                  }
                  placeholder="Street, City, TX ZIP"
                  className="mt-1 min-h-11 w-full min-w-0 rounded-xl border border-slate-300 px-3 py-2 font-normal dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy || !address.trim()}
                  onClick={() => act(row.id, "refresh", { address })}
                  className="min-h-11 rounded-xl bg-slate-950 px-4 py-2 text-sm font-black text-white disabled:opacity-50 dark:bg-slate-50 dark:text-slate-950"
                >
                  {busy ? "Working…" : "Refresh estimate (uses 1 of 50)"}
                </button>
              </div>

              <label className="mt-3 block text-sm font-bold text-slate-700 dark:text-slate-300">
                Manual value (wins over the estimate)
                <input
                  inputMode="decimal"
                  value={manualValues[row.id] ?? ""}
                  onChange={(event) =>
                    setManualValues((current) => ({ ...current, [row.id]: event.target.value }))
                  }
                  placeholder="e.g. 250000"
                  className="mt-1 min-h-11 w-full min-w-0 rounded-xl border border-slate-300 px-3 py-2 font-normal dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy || !(manualValues[row.id] ?? "").trim()}
                  onClick={() =>
                    act(row.id, "set-override", {
                      valueDollars: manualValues[row.id],
                      address: address || undefined,
                    })
                  }
                  className="min-h-11 rounded-xl border border-slate-300 px-4 py-2 text-sm font-black text-slate-800 disabled:opacity-50 dark:border-slate-700 dark:text-slate-100"
                >
                  Save manual value
                </button>
                {value?.isOverride ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => act(row.id, "clear-override", {})}
                    className="min-h-11 rounded-xl border border-slate-300 px-4 py-2 text-sm font-black text-slate-800 disabled:opacity-50 dark:border-slate-700 dark:text-slate-100"
                  >
                    Clear manual value
                  </button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      {rows.length === 0 ? (
        <p className="mt-3 text-sm text-slate-600 dark:text-slate-400">
          No properties yet. Values appear here after the first monthly refresh.
        </p>
      ) : null}
    </section>
  );
}
