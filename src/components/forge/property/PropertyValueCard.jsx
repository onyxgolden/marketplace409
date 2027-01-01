"use client";

// Shared RentCast property values card (Jason Jan 1, 2027). One
// value record per property, read by Rental Manager, the property
// screen, and FORGE Financial -- all three render the same
// authoritative owner roster left-joined with values by the API,
// so first use and partial coverage look identical everywhere and
// unknown is never shown as $0. Gate OFF (the default): renders
// nothing and fetches nothing. Visibility reads the NEXT_PUBLIC
// mirror flag via a STATIC process.env access (Next only inlines
// static NEXT_PUBLIC references into browser JS); the server gate
// (flag + key + trusted path) stays authoritative -- Jason's flip
// sets both, and any divergence fails safe (API enabled:false/404,
// card hidden). Estimates are labeled with source + date + range,
// never as live or as an appraisal; a manual value wins over the
// estimate on property value screens. Property values are NOT
// included in net worth yet (double-count audit hold).

import { useState } from "react";

import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";

import {
  parsePropertyValueDollars,
  propertyValueLabel,
  quotaWarning,
} from "@/domains/property-values/propertyValues";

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

export function isPropertyValueCardVisible() {
  // Static member access only: Next inlines this exact reference
  // at build time. An env alias / dynamic key would not inline
  // and the enabled card would never render in the browser.
  return (
    process.env.NEXT_PUBLIC_FORGE_RENTCAST_PROPERTY_VALUES_ENABLED === "true"
  );
}

export default function PropertyValueCard({ title = "Property values" }) {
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

  const rows = data.properties ?? [];
  const total = data.total ?? {};
  const warning = data.quotaWarning ?? quotaWarning(data.quotaRemaining ?? null);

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
            Monthly RentCast estimates. A manual value you set wins over
            the estimate here. Property values are not included in net
            worth yet.
          </p>
        </div>
        <div className="text-right">
          <div className="text-[11px] font-black uppercase tracking-wide text-slate-500 dark:text-slate-400">
            {total.complete ? "Total property value" : "Known property value (partial)"}
          </div>
          <div className="text-xl font-black tabular-nums text-slate-950 dark:text-slate-50">
            {total.totalCents == null ? "—" : formatCents(total.totalCents)}
          </div>
          <div className="text-xs font-bold text-slate-500 dark:text-slate-400">
            {total.eligibleCount > 0
              ? `${total.valuedCount ?? 0} of ${total.eligibleCount} properties valued`
              : "No properties on the roster yet"}
            {total.missingCount > 0
              ? ` · ${total.missingCount} without a value yet (unknown, not $0)`
              : ""}
          </div>
          {total.needsRefreshCount > 0 ? (
            <div className="text-xs font-bold text-amber-700 dark:text-amber-300">
              {total.needsRefreshCount} estimate
              {total.needsRefreshCount === 1 ? "" : "s"} for a previous
              address {total.needsRefreshCount === 1 ? "is" : "are"} not
              counted — refresh needed.
            </div>
          ) : null}
          {total.conflictCount > 0 ? (
            <div className="text-xs font-bold text-amber-700 dark:text-amber-300">
              {total.conflictCount} propert
              {total.conflictCount === 1 ? "y has" : "ies have"} conflicting
              saved values under property aliases — not counted.
            </div>
          ) : null}
          {total.unknownRowCount > 0 ? (
            <div className="text-xs font-bold text-amber-700 dark:text-amber-300">
              {total.unknownRowCount} saved value
              {total.unknownRowCount === 1 ? "" : "s"} for properties no
              longer on the roster are not counted.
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
          const value = row.value ?? null;
          const hasCanonical = Boolean(row.canonicalAddress);
          const address =
            addresses[row.propertyId] ?? row.address ?? "";
          const busy = busyId === row.propertyId;
          const manualValid =
            parsePropertyValueDollars(manualValues[row.propertyId] ?? "") !==
            null;
          return (
            <li
              key={row.propertyId}
              className="min-w-0 rounded-xl border border-slate-200 p-3 dark:border-slate-800"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 break-words font-bold text-slate-900 dark:text-slate-100">
                  {row.name}
                </div>
                <div className="text-right">
                  <div className="font-black tabular-nums text-slate-950 dark:text-slate-50">
                    {value
                      ? formatCents(value.valueCents)
                      : row.valueConflict
                        ? "Conflicting values"
                        : row.needsRefresh
                          ? "Needs refresh"
                          : "No value yet"}
                  </div>
                  <div className="text-xs font-bold text-slate-500 dark:text-slate-400">
                    {value
                      ? propertyValueLabel(value)
                      : row.valueConflict
                        ? "Saved values conflict under this property's aliases — not counted. Set a manual value or refresh to resolve."
                        : row.needsRefresh
                          ? `Estimate was for ${row.estimateAddress || "a previous address"}; current address is ${row.currentAddress || row.address || "changed"}, so it is not counted. Refresh for the current address.`
                          : propertyValueLabel(value)}
                  </div>
                  {value?.rangeLowCents != null && value?.rangeHighCents != null ? (
                    <div className="text-xs tabular-nums text-slate-500 dark:text-slate-400">
                      Range {formatCents(value.rangeLowCents)} – {formatCents(value.rangeHighCents)}
                    </div>
                  ) : null}
                </div>
              </div>

              {row.addressAmbiguous ? (
                <p role="status" className="mt-3 rounded-xl bg-amber-50 px-3 py-2 text-sm font-bold text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
                  Units show different addresses on file
                  {row.conflictingAddresses?.length
                    ? `: ${row.conflictingAddresses.join(" vs ")}`
                    : ""}
                  . Confirm the property address on the property record
                  before refreshing — no request is sent until then. A
                  manual value needs the confirmed full address below.
                </p>
              ) : null}
              {hasCanonical ? (
                <p className="mt-3 text-sm text-slate-600 dark:text-slate-400">
                  Address on file:{" "}
                  <span className="font-bold text-slate-800 dark:text-slate-100">
                    {row.canonicalAddress}
                  </span>
                </p>
              ) : (
                <label className="mt-3 block text-sm font-bold text-slate-700 dark:text-slate-300">
                  {row.addressAmbiguous
                    ? "Confirmed full address for a manual value"
                    : "Full address for the estimate (no address on file yet)"}
                  <input
                    value={address}
                    onChange={(event) =>
                      setAddresses((current) => ({
                        ...current,
                        [row.propertyId]: event.target.value,
                      }))
                    }
                    placeholder="Street, City, TX ZIP"
                    className="mt-1 min-h-11 w-full min-w-0 rounded-xl border border-slate-300 px-3 py-2 font-normal dark:border-slate-700 dark:bg-slate-950"
                  />
                </label>
              )}
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy || row.addressAmbiguous || (!hasCanonical && !address.trim())}
                  onClick={() =>
                    act(row.propertyId, "refresh", {
                      address: hasCanonical ? undefined : address,
                    })
                  }
                  className="min-h-11 rounded-xl bg-slate-950 px-4 py-2 text-sm font-black text-white disabled:opacity-50 dark:bg-slate-50 dark:text-slate-950"
                >
                  {busy ? "Working…" : "Refresh estimate (uses 1 of 50)"}
                </button>
              </div>

              <label className="mt-3 block text-sm font-bold text-slate-700 dark:text-slate-300">
                Manual value (wins over the estimate)
                <input
                  inputMode="decimal"
                  value={manualValues[row.propertyId] ?? ""}
                  onChange={(event) =>
                    setManualValues((current) => ({
                      ...current,
                      [row.propertyId]: event.target.value,
                    }))
                  }
                  placeholder="e.g. 250000"
                  className="mt-1 min-h-11 w-full min-w-0 rounded-xl border border-slate-300 px-3 py-2 font-normal dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy || !manualValid}
                  onClick={() =>
                    act(row.propertyId, "set-override", {
                      valueDollars: manualValues[row.propertyId],
                      address: hasCanonical ? undefined : address || undefined,
                    })
                  }
                  className="min-h-11 rounded-xl border border-slate-300 px-4 py-2 text-sm font-black text-slate-800 disabled:opacity-50 dark:border-slate-700 dark:text-slate-100"
                >
                  Save manual value
                </button>
                {value?.isOverride || row.hasManualValue ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => act(row.propertyId, "clear-override", {})}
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
          No properties on the roster yet. Add a property in Rental
          Manager and it will appear here with its first value action.
        </p>
      ) : null}
    </section>
  );
}
