"use client";

// FORGE CRM slices 1-2 -- contacts + companies + deals/pipeline (/forge/crm).
// 360px-usable, 44px touch targets, plain-words save/delete confirmations.
// Everything is editable incl. delete; deleting a company keeps its people
// and deals (links cleared). Pipeline: stage columns on wide screens, stage
// picker + grouped list at 360px; move via select/buttons. Activities/tasks
// and tags/import/linkage are later slices.

import { useState } from "react";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import {
  COMPANY_KINDS,
  COMPANY_KIND_LABELS,
  CONTACT_RELATIONSHIPS,
  CONTACT_RELATIONSHIP_LABELS,
  DEAL_STAGES,
  DEAL_STAGE_LABELS,
  contactDisplayName,
  filterCompanies,
  filterContacts,
  filterDeals,
  formatMoney,
  pipelineTotals,
} from "@/domains/crm/crm";

const TOUCH_TARGET_PX = 44;
const EMPTY_COMPANY = { name: "", kind: "other", website: "", email: "", phone: "", city: "", state: "", notes: "" };
const EMPTY_CONTACT = {
  firstName: "", lastName: "", title: "", email: "", phone: "",
  relationship: "other", companyId: "", notes: "",
};
const EMPTY_DEAL = {
  title: "", stage: "lead", value: "", probability: "", expectedClose: "",
  companyId: "", contactId: "", notes: "",
};

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "Something went wrong. Try again.");
  return body;
}

export default function CrmScreen() {
  const [tab, setTab] = useState("contacts");
  const [search, setSearch] = useState("");
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [companyForm, setCompanyForm] = useState(EMPTY_COMPANY);
  const [editingCompanyId, setEditingCompanyId] = useState(null);
  const [contactForm, setContactForm] = useState(EMPTY_CONTACT);
  const [editingContactId, setEditingContactId] = useState(null);
  const [dealForm, setDealForm] = useState(EMPTY_DEAL);
  const [editingDealId, setEditingDealId] = useState(null);
  const [stageFilter, setStageFilter] = useState("all");

  const companiesQuery = useStaleWhileRevalidate(
    "crm:companies",
    () => api("/api/forge/crm/companies"),
    { ttlMs: 10_000 },
  );
  const contactsQuery = useStaleWhileRevalidate(
    "crm:contacts",
    () => api("/api/forge/crm/contacts"),
    { ttlMs: 10_000 },
  );
  const dealsQuery = useStaleWhileRevalidate(
    "crm:deals",
    () => api("/api/forge/crm/deals"),
    { ttlMs: 10_000 },
  );
  const companies = companiesQuery.data ? companiesQuery.data.companies || [] : null;
  const contacts = contactsQuery.data ? contactsQuery.data.contacts || [] : null;
  const deals = dealsQuery.data ? dealsQuery.data.deals || [] : null;
  const loadError =
    (companiesQuery.error && (companiesQuery.error.message || String(companiesQuery.error))) ||
    (contactsQuery.error && (contactsQuery.error.message || String(contactsQuery.error))) ||
    (dealsQuery.error && (dealsQuery.error.message || String(dealsQuery.error))) ||
    null;
  const notApplied = Boolean(loadError && /not been applied/.test(loadError));

  async function reload() {
    await Promise.all([companiesQuery.refresh(), contactsQuery.refresh(), dealsQuery.refresh()]);
  }

  function resetCompanyForm() {
    setEditingCompanyId(null);
    setCompanyForm(EMPTY_COMPANY);
  }
  function resetContactForm() {
    setEditingContactId(null);
    setContactForm(EMPTY_CONTACT);
  }
  function resetDealForm() {
    setEditingDealId(null);
    setDealForm(EMPTY_DEAL);
  }

  function startEditCompany(company) {
    setEditingCompanyId(company.id);
    setCompanyForm({
      name: company.name, kind: company.kind, website: company.website || "",
      email: company.email || "", phone: company.phone || "",
      city: company.city || "", state: company.state || "", notes: company.notes || "",
    });
    setNotice(null);
  }
  function startEditContact(contact) {
    setEditingContactId(contact.id);
    setContactForm({
      firstName: contact.first_name, lastName: contact.last_name || "",
      title: contact.title || "", email: contact.email || "", phone: contact.phone || "",
      relationship: contact.relationship, companyId: contact.company_id || "",
      notes: contact.notes || "",
    });
    setNotice(null);
  }

  async function submitCompany(event) {
    event.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const body = editingCompanyId
        ? await api(`/api/forge/crm/companies/${editingCompanyId}`, {
            method: "PATCH", body: JSON.stringify(companyForm),
          })
        : await api("/api/forge/crm/companies", {
            method: "POST", body: JSON.stringify(companyForm),
          });
      setNotice(body.message || "Saved.");
      resetCompanyForm();
      await reload();
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function submitContact(event) {
    event.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const payload = { ...contactForm, companyId: contactForm.companyId || null };
      const body = editingContactId
        ? await api(`/api/forge/crm/contacts/${editingContactId}`, {
            method: "PATCH", body: JSON.stringify(payload),
          })
        : await api("/api/forge/crm/contacts", {
            method: "POST", body: JSON.stringify(payload),
          });
      setNotice(body.message || "Saved.");
      resetContactForm();
      await reload();
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  function startEditDeal(deal) {
    setEditingDealId(deal.id);
    setDealForm({
      title: deal.title, stage: deal.stage,
      value: deal.value === null || deal.value === undefined ? "" : String(deal.value),
      probability: deal.probability === null || deal.probability === undefined ? "" : String(deal.probability),
      expectedClose: deal.expected_close || "",
      companyId: deal.company_id || "", contactId: deal.contact_id || "",
      notes: deal.notes || "",
    });
    setNotice(null);
  }

  async function submitDeal(event) {
    event.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const payload = {
        ...dealForm,
        companyId: dealForm.companyId || null,
        contactId: dealForm.contactId || null,
      };
      const body = editingDealId
        ? await api(`/api/forge/crm/deals/${editingDealId}`, {
            method: "PATCH", body: JSON.stringify(payload),
          })
        : await api("/api/forge/crm/deals", {
            method: "POST", body: JSON.stringify(payload),
          });
      setNotice(body.message || "Saved.");
      resetDealForm();
      await reload();
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function moveDeal(deal, stage) {
    if (stage === deal.stage) return;
    setBusy(true);
    setNotice(null);
    try {
      const body = await api(`/api/forge/crm/deals/${deal.id}`, {
        method: "PATCH", body: JSON.stringify({ stage }),
      });
      setNotice(body.message || "Moved.");
      await reload();
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function deleteDeal(deal) {
    if (!window.confirm(`Delete deal ${deal.title}?`)) return;
    setBusy(true);
    setNotice(null);
    try {
      const body = await api(`/api/forge/crm/deals/${deal.id}`, { method: "DELETE" });
      setNotice(body.message || "Deleted.");
      if (editingDealId === deal.id) resetDealForm();
      await reload();
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function deleteCompany(company) {
    const people = company.contactCount
      ? ` Its ${company.contactCount} contact${company.contactCount === 1 ? "" : "s"} will be kept, with no company.`
      : "";
    if (!window.confirm(`Delete company ${company.name}?${people}`)) return;
    setBusy(true);
    setNotice(null);
    try {
      const body = await api(`/api/forge/crm/companies/${company.id}`, { method: "DELETE" });
      setNotice(body.message || "Deleted.");
      if (editingCompanyId === company.id) resetCompanyForm();
      await reload();
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function deleteContact(contact) {
    if (!window.confirm(`Delete contact ${contactDisplayName(contact)}?`)) return;
    setBusy(true);
    setNotice(null);
    try {
      const body = await api(`/api/forge/crm/contacts/${contact.id}`, { method: "DELETE" });
      setNotice(body.message || "Deleted.");
      if (editingContactId === contact.id) resetContactForm();
      await reload();
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  const inputClass = "w-full rounded-lg border border-slate-300 px-3 py-2 text-base";
  const labelClass = "block text-sm font-bold text-slate-700";
  function renderDealCard(deal) {
    return (
      <li key={deal.id} className="flex flex-col gap-1 rounded-lg border border-slate-200 bg-white p-3">
        <div className="break-words font-bold text-slate-950">{deal.title}</div>
        <div className="break-words text-xs text-slate-500">
          {deal.companyName || "No company"}
          {deal.contactName ? ` · ${deal.contactName}` : ""}
          {deal.expected_close ? ` · closes ${deal.expected_close}` : ""}
        </div>
        <div className="text-sm text-slate-700">
          {deal.value === null || deal.value === undefined
            ? "No value set"
            : `${formatMoney(deal.value)} · ${deal.probability}% · weighted ${formatMoney(deal.weightedValue)}`}
        </div>
        <label className="text-xs font-bold text-slate-700">
          Stage
          <select
            className={inputClass}
            value={deal.stage}
            disabled={busy}
            aria-label={`Move ${deal.title} to stage`}
            onChange={(event) => moveDeal(deal, event.target.value)}
            style={{ minHeight: TOUCH_TARGET_PX }}
          >
            {DEAL_STAGES.map((stage) => (
              <option key={stage} value={stage}>{DEAL_STAGE_LABELS[stage]}</option>
            ))}
          </select>
        </label>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => startEditDeal(deal)} disabled={busy}
            className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
            style={{ minHeight: TOUCH_TARGET_PX }}>
            Edit
          </button>
          <button type="button" onClick={() => deleteDeal(deal)} disabled={busy}
            className="rounded-lg border border-red-300 px-3 text-sm font-bold text-red-700"
            style={{ minHeight: TOUCH_TARGET_PX }}>
            Delete
          </button>
        </div>
      </li>
    );
  }

  const visibleCompanies = filterCompanies(companies || [], search);
  const visibleContacts = filterContacts(contacts || [], search);
  const visibleDeals = filterDeals(deals || [], search);
  const totals = pipelineTotals(deals || []);

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 p-3 sm:p-4" data-crm-screen>
      <div>
        <h1 className="text-xl font-bold text-slate-950">CRM</h1>
        <p className="text-sm text-slate-600">
          Your people, companies, and deals — CPAs and professionals first, plus
          tenants, owners, vendors, and prospects.
        </p>
      </div>

      {notApplied && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm font-bold text-amber-900">
          CRM is not available yet — the database change for this feature has not been applied.
        </div>
      )}
      {loadError && !notApplied && (
        <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm font-bold text-red-900">
          {loadError}{" "}
          <button type="button" onClick={reload} className="underline" style={{ minHeight: TOUCH_TARGET_PX }}>
            Try again
          </button>
        </div>
      )}
      {notice && (
        <div className="rounded-lg border border-slate-300 bg-slate-50 p-3 text-sm font-bold text-slate-900" role="status">
          {notice}
        </div>
      )}

      <div className="flex flex-wrap gap-2" role="tablist" aria-label="CRM sections">
        {[
          ["contacts", "Contacts"],
          ["companies", "Companies"],
          ["deals", "Deals"],
        ].map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={tab === value}
            onClick={() => setTab(value)}
            className={
              tab === value
                ? "rounded-lg bg-slate-950 px-4 font-bold text-white"
                : "rounded-lg border border-slate-300 px-4 font-bold"
            }
            style={{ minHeight: TOUCH_TARGET_PX }}
          >
            {label}
          </button>
        ))}
        <label className="min-w-40 flex-1">
          <span className="sr-only">Search</span>
          <input
            className={inputClass}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search name, company, email…"
            style={{ minHeight: TOUCH_TARGET_PX }}
          />
        </label>
      </div>

      {tab === "companies" && (
        <>
          <form onSubmit={submitCompany} className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4">
            <h2 className="text-base font-bold text-slate-950">
              {editingCompanyId ? "Edit company" : "Add a company"}
            </h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className={labelClass}>
                Company name
                <input className={inputClass} value={companyForm.name} required maxLength={200}
                  onChange={(event) => setCompanyForm({ ...companyForm, name: event.target.value })}
                  placeholder="Acme CPA Group" style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
              <label className={labelClass}>
                Kind
                <select className={inputClass} value={companyForm.kind}
                  onChange={(event) => setCompanyForm({ ...companyForm, kind: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  {COMPANY_KINDS.map((kind) => (
                    <option key={kind} value={kind}>{COMPANY_KIND_LABELS[kind]}</option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                Website (optional)
                <input className={inputClass} value={companyForm.website}
                  onChange={(event) => setCompanyForm({ ...companyForm, website: event.target.value })}
                  placeholder="acmecpa.com" style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
              <label className={labelClass}>
                Email (optional)
                <input className={inputClass} value={companyForm.email} type="email"
                  onChange={(event) => setCompanyForm({ ...companyForm, email: event.target.value })}
                  placeholder="info@acmecpa.com" style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
              <label className={labelClass}>
                Phone (optional)
                <input className={inputClass} value={companyForm.phone}
                  onChange={(event) => setCompanyForm({ ...companyForm, phone: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
              <label className={labelClass}>
                City (optional)
                <input className={inputClass} value={companyForm.city}
                  onChange={(event) => setCompanyForm({ ...companyForm, city: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
              <label className={labelClass}>
                State (optional)
                <input className={inputClass} value={companyForm.state}
                  onChange={(event) => setCompanyForm({ ...companyForm, state: event.target.value })}
                  placeholder="TX" style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
              <label className={labelClass}>
                Notes (optional)
                <input className={inputClass} value={companyForm.notes}
                  onChange={(event) => setCompanyForm({ ...companyForm, notes: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="submit" disabled={busy}
                className="rounded-lg bg-slate-950 px-4 font-bold text-white disabled:opacity-50"
                style={{ minHeight: TOUCH_TARGET_PX }}>
                {editingCompanyId ? "Save changes" : "Add company"}
              </button>
              {editingCompanyId && (
                <button type="button" onClick={resetCompanyForm} disabled={busy}
                  className="rounded-lg border border-slate-300 px-4 font-bold"
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  Cancel edit
                </button>
              )}
            </div>
          </form>

          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <h2 className="mb-2 text-base font-bold text-slate-950">Companies</h2>
            {companies === null && !loadError && <p className="text-sm text-slate-600">Loading companies…</p>}
            {companies !== null && visibleCompanies.length === 0 && (
              <p className="text-sm text-slate-600">
                {search
                  ? "No companies match that search."
                  : "No companies yet. Add your first one above — for example your CPA firm."}
              </p>
            )}
            <ul className="flex flex-col">
              {visibleCompanies.map((company) => (
                <li key={company.id} className="flex flex-wrap items-center gap-2 border-b border-slate-100 py-2 last:border-b-0">
                  <div className="min-w-0 flex-1">
                    <div className="break-words font-bold text-slate-950">{company.name}</div>
                    <div className="break-words text-xs text-slate-500">
                      {COMPANY_KIND_LABELS[company.kind] || company.kind}
                      {company.city ? ` · ${company.city}${company.state ? `, ${company.state}` : ""}` : ""}
                      {company.contactCount ? ` · ${company.contactCount} contact${company.contactCount === 1 ? "" : "s"}` : ""}
                      {company.email ? ` · ${company.email}` : ""}
                      {company.phone ? ` · ${company.phone}` : ""}
                    </div>
                  </div>
                  <button type="button" onClick={() => startEditCompany(company)} disabled={busy}
                    className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
                    style={{ minHeight: TOUCH_TARGET_PX }}>
                    Edit
                  </button>
                  <button type="button" onClick={() => deleteCompany(company)} disabled={busy}
                    className="rounded-lg border border-red-300 px-3 text-sm font-bold text-red-700"
                    style={{ minHeight: TOUCH_TARGET_PX }}>
                    Delete
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </>
      )}

      {tab === "contacts" && (
        <>
          <form onSubmit={submitContact} className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4">
            <h2 className="text-base font-bold text-slate-950">
              {editingContactId ? "Edit contact" : "Add a contact"}
            </h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className={labelClass}>
                First name
                <input className={inputClass} value={contactForm.firstName} required maxLength={100}
                  onChange={(event) => setContactForm({ ...contactForm, firstName: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
              <label className={labelClass}>
                Last name (optional)
                <input className={inputClass} value={contactForm.lastName} maxLength={100}
                  onChange={(event) => setContactForm({ ...contactForm, lastName: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
              <label className={labelClass}>
                Relationship
                <select className={inputClass} value={contactForm.relationship}
                  onChange={(event) => setContactForm({ ...contactForm, relationship: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  {CONTACT_RELATIONSHIPS.map((relationship) => (
                    <option key={relationship} value={relationship}>
                      {CONTACT_RELATIONSHIP_LABELS[relationship]}
                    </option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                Company (optional)
                <select className={inputClass} value={contactForm.companyId}
                  onChange={(event) => setContactForm({ ...contactForm, companyId: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  <option value="">No company</option>
                  {(companies || []).map((company) => (
                    <option key={company.id} value={company.id}>{company.name}</option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                Title (optional)
                <input className={inputClass} value={contactForm.title}
                  onChange={(event) => setContactForm({ ...contactForm, title: event.target.value })}
                  placeholder="Partner, CPA" style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
              <label className={labelClass}>
                Email (optional)
                <input className={inputClass} value={contactForm.email} type="email"
                  onChange={(event) => setContactForm({ ...contactForm, email: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
              <label className={labelClass}>
                Phone (optional)
                <input className={inputClass} value={contactForm.phone}
                  onChange={(event) => setContactForm({ ...contactForm, phone: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
              <label className={labelClass}>
                Notes (optional)
                <input className={inputClass} value={contactForm.notes}
                  onChange={(event) => setContactForm({ ...contactForm, notes: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="submit" disabled={busy}
                className="rounded-lg bg-slate-950 px-4 font-bold text-white disabled:opacity-50"
                style={{ minHeight: TOUCH_TARGET_PX }}>
                {editingContactId ? "Save changes" : "Add contact"}
              </button>
              {editingContactId && (
                <button type="button" onClick={resetContactForm} disabled={busy}
                  className="rounded-lg border border-slate-300 px-4 font-bold"
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  Cancel edit
                </button>
              )}
            </div>
          </form>

          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <h2 className="mb-2 text-base font-bold text-slate-950">Contacts</h2>
            {contacts === null && !loadError && <p className="text-sm text-slate-600">Loading contacts…</p>}
            {contacts !== null && visibleContacts.length === 0 && (
              <p className="text-sm text-slate-600">
                {search
                  ? "No contacts match that search."
                  : "No contacts yet. Add your first one above — for example your CPA."}
              </p>
            )}
            <ul className="flex flex-col">
              {visibleContacts.map((contact) => (
                <li key={contact.id} className="flex flex-wrap items-center gap-2 border-b border-slate-100 py-2 last:border-b-0">
                  <div className="min-w-0 flex-1">
                    <div className="break-words font-bold text-slate-950">{contactDisplayName(contact)}</div>
                    <div className="break-words text-xs text-slate-500">
                      {CONTACT_RELATIONSHIP_LABELS[contact.relationship] || contact.relationship}
                      {contact.companyName ? ` · ${contact.companyName}` : ""}
                      {contact.title ? ` · ${contact.title}` : ""}
                      {contact.email ? ` · ${contact.email}` : ""}
                      {contact.phone ? ` · ${contact.phone}` : ""}
                    </div>
                  </div>
                  <button type="button" onClick={() => startEditContact(contact)} disabled={busy}
                    className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
                    style={{ minHeight: TOUCH_TARGET_PX }}>
                    Edit
                  </button>
                  <button type="button" onClick={() => deleteContact(contact)} disabled={busy}
                    className="rounded-lg border border-red-300 px-3 text-sm font-bold text-red-700"
                    style={{ minHeight: TOUCH_TARGET_PX }}>
                    Delete
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
      {tab === "deals" && (
        <>
          <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-700">
            Open pipeline: <strong>{totals.openCount} deal{totals.openCount === 1 ? "" : "s"}</strong>
            {" · "}{formatMoney(totals.openTotal)} total
            {" · "}{formatMoney(totals.openWeighted)} weighted
            <span className="text-slate-500"> (won/lost not counted)</span>
          </div>

          <form onSubmit={submitDeal} className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4">
            <h2 className="text-base font-bold text-slate-950">
              {editingDealId ? "Edit deal" : "Add a deal"}
            </h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className={labelClass}>
                Deal title
                <input className={inputClass} value={dealForm.title} required maxLength={200}
                  onChange={(event) => setDealForm({ ...dealForm, title: event.target.value })}
                  placeholder="Acme CPA — annual engagement" style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
              <label className={labelClass}>
                Stage
                <select className={inputClass} value={dealForm.stage}
                  onChange={(event) => setDealForm({ ...dealForm, stage: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  {DEAL_STAGES.map((stage) => (
                    <option key={stage} value={stage}>{DEAL_STAGE_LABELS[stage]}</option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                Company (optional)
                <select className={inputClass} value={dealForm.companyId}
                  onChange={(event) => setDealForm({ ...dealForm, companyId: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  <option value="">No company</option>
                  {(companies || []).map((company) => (
                    <option key={company.id} value={company.id}>{company.name}</option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                Contact (optional)
                <select className={inputClass} value={dealForm.contactId}
                  onChange={(event) => setDealForm({ ...dealForm, contactId: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  <option value="">No contact</option>
                  {(contacts || []).map((contact) => (
                    <option key={contact.id} value={contact.id}>{contactDisplayName(contact)}</option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                Value $ (optional)
                <input className={inputClass} value={dealForm.value} inputMode="decimal"
                  onChange={(event) => setDealForm({ ...dealForm, value: event.target.value })}
                  placeholder="12000" style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
              <label className={labelClass}>
                Probability % (blank = stage default)
                <input className={inputClass} value={dealForm.probability} inputMode="numeric"
                  onChange={(event) => setDealForm({ ...dealForm, probability: event.target.value })}
                  placeholder="50" style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
              <label className={labelClass}>
                Expected close (optional)
                <input className={inputClass} value={dealForm.expectedClose} type="date"
                  onChange={(event) => setDealForm({ ...dealForm, expectedClose: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
              <label className={labelClass}>
                Notes (optional)
                <input className={inputClass} value={dealForm.notes}
                  onChange={(event) => setDealForm({ ...dealForm, notes: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="submit" disabled={busy}
                className="rounded-lg bg-slate-950 px-4 font-bold text-white disabled:opacity-50"
                style={{ minHeight: TOUCH_TARGET_PX }}>
                {editingDealId ? "Save changes" : "Add deal"}
              </button>
              {editingDealId && (
                <button type="button" onClick={resetDealForm} disabled={busy}
                  className="rounded-lg border border-slate-300 px-4 font-bold"
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  Cancel edit
                </button>
              )}
            </div>
          </form>

          {deals === null && !loadError && <p className="text-sm text-slate-600">Loading deals…</p>}
          {deals !== null && visibleDeals.length === 0 && (
            <p className="rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-600">
              {search
                ? "No deals match that search."
                : "No deals yet. Add your first one above — for example a CPA firm you are courting."}
            </p>
          )}

          <div className="flex flex-col gap-3 lg:hidden">
            <label className={labelClass}>
              Show stage
              <select className={inputClass} value={stageFilter}
                onChange={(event) => setStageFilter(event.target.value)}
                style={{ minHeight: TOUCH_TARGET_PX }}>
                <option value="all">All stages</option>
                {DEAL_STAGES.map((stage) => (
                  <option key={stage} value={stage}>{DEAL_STAGE_LABELS[stage]}</option>
                ))}
              </select>
            </label>
            {DEAL_STAGES.filter((stage) => stageFilter === "all" || stageFilter === stage).map((stage) => {
              const inStage = visibleDeals.filter((deal) => deal.stage === stage);
              const stageTotals = totals.stages.find((entry) => entry.stage === stage);
              return (
                <div key={stage} className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                  <h3 className="mb-2 text-sm font-bold text-slate-950">
                    {DEAL_STAGE_LABELS[stage]} · {inStage.length}
                    {stageTotals && stageTotals.total ? ` · ${formatMoney(stageTotals.total)}` : ""}
                  </h3>
                  {inStage.length === 0
                    ? <p className="text-sm text-slate-500">No deals here.</p>
                    : <ul className="flex flex-col gap-2">{inStage.map(renderDealCard)}</ul>}
                </div>
              );
            })}
          </div>

          <div className="hidden gap-3 lg:grid lg:grid-cols-7">
            {DEAL_STAGES.map((stage) => {
              const inStage = visibleDeals.filter((deal) => deal.stage === stage);
              const stageTotals = totals.stages.find((entry) => entry.stage === stage);
              return (
                <div key={stage} className="rounded-xl border border-slate-200 bg-slate-50 p-2">
                  <h3 className="mb-1 text-sm font-bold text-slate-950">
                    {DEAL_STAGE_LABELS[stage]} · {inStage.length}
                  </h3>
                  <p className="mb-2 text-xs text-slate-500">
                    {stageTotals && stageTotals.total
                      ? `${formatMoney(stageTotals.total)} · weighted ${formatMoney(stageTotals.weighted)}`
                      : "—"}
                  </p>
                  {inStage.length === 0
                    ? <p className="text-sm text-slate-500">No deals here.</p>
                    : <ul className="flex flex-col gap-2">{inStage.map(renderDealCard)}</ul>}
                </div>
              );
            })}
          </div>
        </>
      )}

    </div>
  );
}
