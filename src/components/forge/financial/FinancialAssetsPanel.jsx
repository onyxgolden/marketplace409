"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Building2, Car, Coins, Gem, Pencil, Plus, Tractor, Trash2, Truck } from "lucide-react";
import { goldControlClassName } from "@/components/forge/forgeMetallicTheme";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import { ForgeEmptyState, ForgeErrorState, ForgeLoadingState } from "@/components/forge/ForgeStates";

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const CLASS_PRESENTATION = {
  real_estate: { label: "Real estate", icon: Building2 },
  vehicle: { label: "Vehicles", icon: Car },
  equipment: { label: "Equipment", icon: Tractor },
  trailer: { label: "Trailers", icon: Truck },
  collectible: { label: "Collectibles", icon: Gem },
  crypto: { label: "Crypto", icon: Coins },
  other: { label: "Other assets", icon: Gem },
};

const today = () => new Date().toISOString().slice(0, 10);
const emptyForm = () => ({ name: "", assetClass: "vehicle", ownershipScope: "business", value: "", valueDate: today(), purchaseCost: "", purchaseDate: "", linkedPropertyId: "", notes: "" });

async function fetchAssetsPayload() {
  const response = await fetch("/api/financial/assets");
  const body = await response.json();
  if (!response.ok) throw new Error(body?.error || "Unable to load assets.");
  return body;
}

export default function FinancialAssetsPanel() {
  // Stale-while-revalidate: the cached registry renders instantly on return visits; a
  // refresh keeps the old rows on screen with only the subtle indicator flipping.
  const { data, error: loadError, isLoading, isRefreshing, refresh } = useStaleWhileRevalidate(
    "financial:assets",
    fetchAssetsPayload,
    { ttlMs: 60_000 },
  );
  const assets = data?.assets ?? null;
  const properties = data?.properties ?? [];
  const [showForm, setShowForm] = useState(false);
  const formRef = useRef(null);
  const [editingAssetId, setEditingAssetId] = useState(null);
  const [form, setForm] = useState(emptyForm);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  // Bumped on every explicit Add/Edit click so the scroll effect below fires
  // even when the form is already open and only the selected row changes
  // (or the same row is tapped again) -- showForm alone does not change then,
  // and the tap read as inert below the fold (#929 fix-forward).
  const [formOpenCount, setFormOpenCount] = useState(0);
  // The form renders at the top of the panel, far above the asset rows on a
  // phone: tapping Edit down the list opened it off-screen and read as a dead
  // button (Jason, Dec 27). Bring it into view whenever it opens or the
  // editing identity changes.
  useEffect(() => {
    if (showForm) formRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }, [showForm, editingAssetId, formOpenCount]);

  const totals = useMemo(() => {
    const rows = assets || [];
    return {
      all: rows.reduce((sum, asset) => sum + Number(asset.latestValuation?.amountCents || 0), 0),
      business: rows.filter((asset) => asset.ownershipScope === "business").reduce((sum, asset) => sum + Number(asset.latestValuation?.amountCents || 0), 0),
      personal: rows.filter((asset) => asset.ownershipScope === "personal").reduce((sum, asset) => sum + Number(asset.latestValuation?.amountCents || 0), 0),
    };
  }, [assets]);

  async function submit(event) {
    event.preventDefault();
    setSaving(true); setError("");
    try {
      const response = await fetch("/api/financial/assets", {
        method: editingAssetId ? "PATCH" : "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...form, assetId: editingAssetId, valueCents: Math.round(Number(form.value) * 100), purchaseCostCents: form.purchaseCost === "" ? null : Math.round(Number(form.purchaseCost) * 100) }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body?.error || "Unable to create asset.");
      setForm(emptyForm()); setEditingAssetId(null); setShowForm(false); await refresh();
    } catch (thrown) { setError(thrown.message); } finally { setSaving(false); }
  }

  function beginCreate() {
    if (saving) return;
    setEditingAssetId(null);
    setForm(emptyForm());
    setError("");
    setFormOpenCount((count) => count + 1);
    setShowForm(true);
  }

  // Cancel discards: clear the form and any save error so canceled values
  // cannot reappear on reopen, and never dismiss mid-save (#929 fix-forward).
  function cancelForm() {
    if (saving) return;
    setShowForm(false);
    setEditingAssetId(null);
    setForm(emptyForm());
    setError("");
  }

  function beginEdit(asset) {
    if (saving) return;
    setEditingAssetId(asset.id);
    setForm({
      name: asset.name,
      assetClass: asset.assetClass,
      ownershipScope: asset.ownershipScope,
      value: Number(asset.latestValuation?.amountCents || 0) / 100,
      valueDate: today(),
      purchaseCost: asset.purchaseCostCents === null ? "" : Number(asset.purchaseCostCents) / 100,
      purchaseDate: asset.purchaseDate || "",
      linkedPropertyId: asset.linkedPropertyId || "",
      notes: asset.notes || "",
    });
    setError("");
    setFormOpenCount((count) => count + 1);
    setShowForm(true);
  }

  async function retire(asset) {
    if (!window.confirm(`Retire ${asset.name}? Its history will be preserved, but it will leave active Net Worth.`)) return;
    setError("");
    const response = await fetch("/api/financial/assets", {
      method: "DELETE", headers: { "content-type": "application/json" },
      body: JSON.stringify({ assetId: asset.id }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body?.error || "Unable to retire asset.");
    await refresh();
  }

  const grouped = Object.entries(CLASS_PRESENTATION).map(([key, presentation]) => ({
    key, ...presentation, assets: (assets || []).filter((asset) => asset.assetClass === key),
  })).filter((group) => group.assets.length > 0);

  return (
    <section data-financial-assets className="space-y-5">
      {!assets && isLoading ? <ForgeLoadingState label="Loading assets…" /> : null}
      {!assets && !isLoading && loadError ? (
        <ForgeErrorState
          title="Could not load your assets."
          detail={loadError}
          onRetry={refresh}
        />
      ) : null}
      {assets ? (
        <>
      <div className="rounded-3xl border border-slate-700 bg-[linear-gradient(135deg,#111b31_0%,#0b1325_55%,#17233c_100%)] p-6 text-white shadow-xl">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div><p className="text-xs font-black uppercase tracking-[0.22em] text-cyan-400">FORGE Assets</p><h2 className="mt-2 text-3xl font-black">Net worth building blocks</h2><p className="mt-2 max-w-2xl text-sm text-slate-300">Track property, vehicles, equipment, trailers, collectibles, and crypto separately from income and expenses.</p></div>
          <button type="button" onClick={beginCreate} disabled={saving} className={`inline-flex items-center gap-2 rounded-full px-5 py-2 text-sm font-black disabled:opacity-60 ${goldControlClassName}`}><Plus size={17} /> Add asset</button>
        </div>
        {isRefreshing ? <p role="status" className="mt-4 text-xs font-bold text-slate-400">Updating…</p> : null}
        {loadError ? <p role="status" className="mt-4 text-xs font-bold text-slate-400">Could not refresh — showing the last saved assets.</p> : null}
        <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-3">
          {[["Total assets", totals.all], ["Business", totals.business], ["Personal", totals.personal]].map(([label, cents]) => <div key={label} className="rounded-2xl border border-white/10 bg-white/5 p-4"><p className="text-xs font-black uppercase tracking-wide text-slate-400">{label}</p><p className="mt-1 text-2xl font-black tabular-nums">{money.format(cents / 100)}</p></div>)}
        </div>
      </div>

      {showForm && <form ref={formRef} onSubmit={submit} className="grid grid-cols-1 gap-4 rounded-3xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-700 dark:bg-slate-900 md:grid-cols-2">
        <h3 className="md:col-span-2 text-xl font-black text-slate-950 dark:text-white">{editingAssetId ? "Update asset and record a new valuation" : "Add a physical or digital asset"}</h3>
        <label className="text-sm font-bold">Name<input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="mt-1 w-full rounded-xl border px-3 py-2 dark:bg-slate-800" /></label>
        <label className="text-sm font-bold">Class<select value={form.assetClass} onChange={(e) => setForm({ ...form, assetClass: e.target.value })} className="mt-1 w-full rounded-xl border px-3 py-2 dark:bg-slate-800">{Object.entries(CLASS_PRESENTATION).map(([value, item]) => <option key={value} value={value}>{item.label}</option>)}</select></label>
        <label className="text-sm font-bold">Ownership<select value={form.ownershipScope} onChange={(e) => setForm({ ...form, ownershipScope: e.target.value })} className="mt-1 w-full rounded-xl border px-3 py-2 dark:bg-slate-800"><option value="business">Business</option><option value="personal">Personal</option><option value="mixed">Mixed</option></select></label>
        <label className="text-sm font-bold">Current value<input required type="number" min="0" step="0.01" value={form.value} onChange={(e) => setForm({ ...form, value: e.target.value })} className="mt-1 w-full rounded-xl border px-3 py-2 dark:bg-slate-800" /></label>
        <label className="text-sm font-bold">Value as of<input required type="date" value={form.valueDate} onChange={(e) => setForm({ ...form, valueDate: e.target.value })} className="mt-1 w-full rounded-xl border px-3 py-2 dark:bg-slate-800" /></label>
        <label className="text-sm font-bold">Purchase cost (optional)<input type="number" min="0" step="0.01" value={form.purchaseCost} onChange={(e) => setForm({ ...form, purchaseCost: e.target.value })} className="mt-1 w-full rounded-xl border px-3 py-2 dark:bg-slate-800" /></label>
        <label className="text-sm font-bold">Purchase date (optional)<input type="date" value={form.purchaseDate} onChange={(e) => setForm({ ...form, purchaseDate: e.target.value })} className="mt-1 w-full rounded-xl border px-3 py-2 dark:bg-slate-800" /></label>
        <label className="text-sm font-bold md:col-span-2">Linked rental property (optional)<select value={form.linkedPropertyId} onChange={(e) => setForm({ ...form, linkedPropertyId: e.target.value })} className="mt-1 w-full rounded-xl border px-3 py-2 dark:bg-slate-800"><option value="">Portfolio-wide / not property-specific</option>{properties.map((property) => <option key={property.id} value={property.id}>{property.label}</option>)}</select></label>
        <label className="text-sm font-bold md:col-span-2">Notes<textarea value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} className="mt-1 min-h-20 w-full rounded-xl border px-3 py-2 dark:bg-slate-800" /></label>
        <div className="md:col-span-2 flex gap-3"><button disabled={saving} className={`rounded-full px-5 py-2 text-sm font-black ${goldControlClassName}`}>{saving ? "Saving…" : editingAssetId ? "Save new valuation" : "Save asset"}</button><button type="button" onClick={cancelForm} disabled={saving} className="rounded-full bg-slate-100 px-5 py-2 text-sm font-black disabled:opacity-60 dark:bg-slate-800">Cancel</button></div>
      </form>}

      {error && <p role="alert" className="rounded-2xl bg-rose-50 p-4 font-bold text-rose-800 dark:bg-rose-950/30 dark:text-rose-300">{error}</p>}
      {assets.length === 0 ? (
        <ForgeEmptyState
          headline="Your asset registry is ready"
          guidance="Add the vehicles, equipment, trailers, collectibles, crypto, and property values that belong in Net Worth."
          actionLabel="Add asset"
          onAction={beginCreate}
        />
      ) : null}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">{grouped.map((group) => <section key={group.key} className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-900"><div className="flex items-center gap-3"><span className="rounded-xl bg-slate-100 p-2 dark:bg-slate-800"><group.icon size={20} /></span><h3 className="text-lg font-black">{group.label}</h3><span className="ml-auto text-sm font-black text-slate-500">{money.format(group.assets.reduce((sum, asset) => sum + Number(asset.latestValuation?.amountCents || 0), 0) / 100)}</span></div><div className="mt-4 divide-y divide-slate-200 dark:divide-slate-700">{group.assets.map((asset) => { const property = properties.find((item) => item.id === asset.linkedPropertyId); return <div key={asset.id} className="flex items-center justify-between gap-4 py-3"><div><p className="font-black">{asset.name}</p><p className="text-xs font-bold uppercase tracking-wide text-slate-500">{asset.ownershipScope} · {asset.latestValuation?.source || "no valuation"}{property ? ` · ${property.label}` : ""}</p></div><div className="flex items-center gap-3"><div className="text-right"><p className="font-black tabular-nums">{money.format(Number(asset.latestValuation?.amountCents || 0) / 100)}</p><p className="text-xs text-slate-500">as of {asset.latestValuation?.effectiveDate || "—"}</p></div><button type="button" onClick={() => beginEdit(asset)} disabled={saving} aria-label={`Edit ${asset.name}`} className="min-h-[44px] min-w-[44px] rounded-xl bg-slate-100 p-2 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 lg:min-h-0 lg:min-w-0"><Pencil size={16} /></button><button type="button" onClick={() => retire(asset).catch((thrown) => setError(thrown.message))} aria-label={`Retire ${asset.name}`} className="min-h-[44px] min-w-[44px] rounded-xl bg-rose-50 p-2 text-rose-700 hover:bg-rose-100 dark:bg-rose-950/30 dark:text-rose-300 lg:min-h-0 lg:min-w-0"><Trash2 size={16} /></button></div></div>; })}</div></section>)}</div>
        </>
      ) : null}
    </section>
  );
}
