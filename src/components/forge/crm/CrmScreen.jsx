"use client";

// FORGE CRM slices 1-4 -- contacts + companies + deals + activities/tasks
// + tags/import/linkage (/forge/crm; CRM scope complete). 360px-usable,
// 44px touch targets, plain-words confirmations. Everything is editable
// incl. delete; deleting a company keeps its people, deals, and history
// (links cleared); deleting a tag removes only its assignments (count
// stated). Pipeline: stage columns wide, stage picker + grouped list at
// 360px. One activity timeline with per-record history, tasks buckets,
// last-contacted. Slice 4: tag chips + filter + checkboxes on the
// contact/company forms, Rental linkage pickers with real "open in
// Rental" jumps, Cost company name, and CSV import (inspect -> mapped
// preview -> confirm, saved mappings, duplicate guard, history).

import { useState } from "react";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import {
  ACTIVITY_TYPES,
  ACTIVITY_TYPE_LABELS,
  COMPANY_KINDS,
  COMPANY_KIND_LABELS,
  CONTACT_RELATIONSHIPS,
  CONTACT_RELATIONSHIP_LABELS,
  DEAL_STAGES,
  DEAL_STAGE_LABELS,
  contactDisplayName,
  filterActivities,
  filterByTag,
  filterCompanies,
  filterContacts,
  filterDeals,
  formatMoney,
  pipelineTotals,
  rentalContractorUrl,
  rentalTenantUrl,
  rentalVendorUrl,
  taskBuckets,
} from "@/domains/crm/crm";

const TOUCH_TARGET_PX = 44;
const EMPTY_COMPANY = {
  name: "", kind: "other", website: "", email: "", phone: "", city: "",
  state: "", notes: "", rentalVendorId: "", rentalContractorId: "",
  costCompanyName: "", tagIds: [],
};
const EMPTY_CONTACT = {
  firstName: "", lastName: "", title: "", email: "", phone: "",
  relationship: "other", companyId: "", notes: "",
  rentalTenantId: "", rentalVendorId: "", rentalContractorId: "", tagIds: [],
};
const EMPTY_TAG = { name: "", color: "" };
const EMPTY_DEAL = {
  title: "", stage: "lead", value: "", probability: "", expectedClose: "",
  companyId: "", contactId: "", notes: "",
};
const EMPTY_ACTIVITY = {
  type: "note", subject: "", body: "", contactId: "", companyId: "",
  dealId: "", occurredAt: "", dueAt: "",
};

function toLocalInput(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
function formatWhen(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("en-US", {
    month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit",
  });
}
function formatDay(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-US", {
    month: "short", day: "numeric", year: "numeric",
  });
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "Something went wrong. Try again.");
  return body;
}

async function apiForm(path, formData) {
  const response = await fetch(path, { method: "POST", body: formData });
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
  const [activityForm, setActivityForm] = useState(EMPTY_ACTIVITY);
  const [editingActivityId, setEditingActivityId] = useState(null);
  const [historyKey, setHistoryKey] = useState(null);
  const [tagFilter, setTagFilter] = useState("");
  const [tagForm, setTagForm] = useState(EMPTY_TAG);
  const [editingTagId, setEditingTagId] = useState(null);
  const [importTarget, setImportTarget] = useState("contacts");
  const [importFile, setImportFile] = useState(null);
  const [importInspect, setImportInspect] = useState(null);
  const [importColumnMap, setImportColumnMap] = useState({});
  const [importDefault, setImportDefault] = useState("");
  const [importMappingId, setImportMappingId] = useState("");
  const [importMappingName, setImportMappingName] = useState("");
  const [importPreview, setImportPreview] = useState(null);
  const [importAllOrNothing, setImportAllOrNothing] = useState(false);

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
  const activitiesQuery = useStaleWhileRevalidate(
    "crm:activities",
    () => api("/api/forge/crm/activities"),
    { ttlMs: 10_000 },
  );
  const tagsQuery = useStaleWhileRevalidate(
    "crm:tags",
    () => api("/api/forge/crm/tags"),
    { ttlMs: 10_000 },
  );
  const linkOptionsQuery = useStaleWhileRevalidate(
    "crm:link-options",
    () => api("/api/forge/crm/link-options"),
    { ttlMs: 10_000 },
  );
  const mappingsQuery = useStaleWhileRevalidate(
    "crm:import-mappings",
    () => api("/api/forge/crm/import-mappings"),
    { ttlMs: 10_000 },
  );
  const batchesQuery = useStaleWhileRevalidate(
    "crm:import-batches",
    () => api("/api/forge/crm/import-batches"),
    { ttlMs: 10_000 },
  );
  const companies = companiesQuery.data ? companiesQuery.data.companies || [] : null;
  const contacts = contactsQuery.data ? contactsQuery.data.contacts || [] : null;
  const deals = dealsQuery.data ? dealsQuery.data.deals || [] : null;
  const activities = activitiesQuery.data ? activitiesQuery.data.activities || [] : null;
  const tags = tagsQuery.data ? tagsQuery.data.tags || [] : null;
  const linkOptions = linkOptionsQuery.data || {
    tenants: [], vendors: [], contractors: [], costCompanyNames: [],
  };
  const importMappings = mappingsQuery.data ? mappingsQuery.data.mappings || [] : [];
  const importBatches = batchesQuery.data ? batchesQuery.data.batches || [] : [];
  // Slice-4 surfaces failing (migration pending) report in their own tabs.
  const tagError = tagsQuery.error
    ? (tagsQuery.error.message || String(tagsQuery.error)) : null;
  const importError = (mappingsQuery.error
    && (mappingsQuery.error.message || String(mappingsQuery.error)))
    || (batchesQuery.error
      && (batchesQuery.error.message || String(batchesQuery.error)))
    || null;
  // Activities failing (e.g. slice 3 migration not applied yet) must not
  // break contacts/companies/deals -- it is reported in its own tabs.
  const activityError = activitiesQuery.error
    ? (activitiesQuery.error.message || String(activitiesQuery.error))
    : null;
  const loadError =
    (companiesQuery.error && (companiesQuery.error.message || String(companiesQuery.error))) ||
    (contactsQuery.error && (contactsQuery.error.message || String(contactsQuery.error))) ||
    (dealsQuery.error && (dealsQuery.error.message || String(dealsQuery.error))) ||
    null;
  const notApplied = Boolean(loadError && /not been applied/.test(loadError));

  async function reload() {
    await Promise.all([
      companiesQuery.refresh(), contactsQuery.refresh(),
      dealsQuery.refresh(), activitiesQuery.refresh(),
      tagsQuery.refresh(), linkOptionsQuery.refresh(),
      mappingsQuery.refresh(), batchesQuery.refresh(),
    ]);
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
  function resetActivityForm() {
    setEditingActivityId(null);
    setActivityForm(EMPTY_ACTIVITY);
  }

  function startEditCompany(company) {
    setEditingCompanyId(company.id);
    setCompanyForm({
      name: company.name, kind: company.kind, website: company.website || "",
      email: company.email || "", phone: company.phone || "",
      city: company.city || "", state: company.state || "", notes: company.notes || "",
      rentalVendorId: company.rental_vendor_id || "",
      rentalContractorId: company.rental_contractor_id || "",
      costCompanyName: company.cost_company_name || "",
      tagIds: (company.tags || []).map((tag) => tag.id),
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
      rentalTenantId: contact.rental_tenant_id || "",
      rentalVendorId: contact.rental_vendor_id || "",
      rentalContractorId: contact.rental_contractor_id || "",
      tagIds: (contact.tags || []).map((tag) => tag.id),
    });
    setNotice(null);
  }

  async function submitCompany(event) {
    event.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const payload = {
        ...companyForm,
        rentalVendorId: companyForm.rentalVendorId || null,
        rentalContractorId: companyForm.rentalContractorId || null,
      };
      const body = editingCompanyId
        ? await api(`/api/forge/crm/companies/${editingCompanyId}`, {
            method: "PATCH", body: JSON.stringify(payload),
          })
        : await api("/api/forge/crm/companies", {
            method: "POST", body: JSON.stringify(payload),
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
      const payload = {
        ...contactForm,
        companyId: contactForm.companyId || null,
        rentalTenantId: contactForm.rentalTenantId || null,
        rentalVendorId: contactForm.rentalVendorId || null,
        rentalContractorId: contactForm.rentalContractorId || null,
      };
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

  function startEditActivity(activity) {
    setEditingActivityId(activity.id);
    setActivityForm({
      type: activity.type, subject: activity.subject, body: activity.body || "",
      contactId: activity.contact_id || "", companyId: activity.company_id || "",
      dealId: activity.deal_id || "",
      occurredAt: toLocalInput(activity.occurred_at),
      dueAt: toLocalInput(activity.due_at),
    });
    setNotice(null);
    setTab("activity");
  }

  function logFor(links) {
    setEditingActivityId(null);
    setActivityForm({ ...EMPTY_ACTIVITY, ...links });
    setNotice(null);
    setTab("activity");
  }

  async function submitActivity(event) {
    event.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const isTask = activityForm.type === "task";
      const payload = {
        type: activityForm.type,
        subject: activityForm.subject,
        body: activityForm.body,
        contactId: activityForm.contactId || null,
        companyId: activityForm.companyId || null,
        dealId: activityForm.dealId || null,
        occurredAt: !isTask && activityForm.occurredAt
          ? new Date(activityForm.occurredAt).toISOString() : undefined,
        dueAt: isTask && activityForm.dueAt
          ? new Date(activityForm.dueAt).toISOString() : undefined,
      };
      const body = editingActivityId
        ? await api(`/api/forge/crm/activities/${editingActivityId}`, {
            method: "PATCH", body: JSON.stringify(payload),
          })
        : await api("/api/forge/crm/activities", {
            method: "POST", body: JSON.stringify(payload),
          });
      setNotice(body.message || "Saved.");
      resetActivityForm();
      await reload();
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function toggleTaskComplete(activity) {
    setBusy(true);
    setNotice(null);
    try {
      const body = await api(`/api/forge/crm/activities/${activity.id}`, {
        method: "PATCH",
        body: JSON.stringify({ completed: !activity.completed_at }),
      });
      setNotice(body.message || "Saved.");
      await reload();
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function deleteActivity(activity) {
    if (!window.confirm(
      `Delete ${ACTIVITY_TYPE_LABELS[activity.type].toLowerCase()} ${activity.subject}?`,
    )) return;
    setBusy(true);
    setNotice(null);
    try {
      const body = await api(`/api/forge/crm/activities/${activity.id}`, { method: "DELETE" });
      setNotice(body.message || "Deleted.");
      if (editingActivityId === activity.id) resetActivityForm();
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
          {historyButtons(`deal:${deal.id}`, {
            dealId: deal.id, companyId: deal.company_id || "",
            contactId: deal.contact_id || "",
          })}
        </div>
        {renderHistory(`deal:${deal.id}`, { dealId: deal.id })}
      </li>
    );
  }

  function renderActivityCard(activity) {
    const isTask = activity.type === "task";
    const links = [activity.contactName, activity.companyName, activity.dealTitle]
      .filter(Boolean).join(" · ");
    return (
      <li key={activity.id} className="flex flex-col gap-1 rounded-lg border border-slate-200 bg-white p-3">
        <div className="break-words font-bold text-slate-950">
          {ACTIVITY_TYPE_LABELS[activity.type]}: {activity.subject}
          {isTask && activity.completed_at ? " (done)" : ""}
        </div>
        <div className="break-words text-xs text-slate-500">
          {isTask
            ? `Due ${formatWhen(activity.due_at)}${activity.completed_at ? ` · done ${formatWhen(activity.completed_at)}` : ""}`
            : formatWhen(activity.occurred_at)}
          {links ? ` · ${links}` : ""}
        </div>
        {activity.body && (
          <div className="break-words text-sm text-slate-700">{activity.body}</div>
        )}
        <div className="flex flex-wrap gap-2">
          {isTask && (
            <button type="button" onClick={() => toggleTaskComplete(activity)} disabled={busy}
              className="rounded-lg bg-slate-950 px-3 text-sm font-bold text-white"
              style={{ minHeight: TOUCH_TARGET_PX }}>
              {activity.completed_at ? "Reopen" : "Complete"}
            </button>
          )}
          <button type="button" onClick={() => startEditActivity(activity)} disabled={busy}
            className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
            style={{ minHeight: TOUCH_TARGET_PX }}>
            Edit
          </button>
          <button type="button" onClick={() => deleteActivity(activity)} disabled={busy}
            className="rounded-lg border border-red-300 px-3 text-sm font-bold text-red-700"
            style={{ minHeight: TOUCH_TARGET_PX }}>
            Delete
          </button>
        </div>
      </li>
    );
  }

  function renderHistory(key, filter) {
    if (historyKey !== key) return null;
    const rows = filterActivities(activities || [], filter);
    return (
      <div className="w-full rounded-lg bg-slate-50 p-2">
        {activityError
          ? <p className="text-sm text-slate-600">{activityError}</p>
          : rows.length === 0
            ? <p className="text-sm text-slate-600">No history yet.</p>
            : <ul className="flex flex-col gap-2">{rows.map(renderActivityCard)}</ul>}
      </div>
    );
  }

  function historyButtons(key, links) {
    return (
      <>
        <button type="button" disabled={busy}
          onClick={() => setHistoryKey(historyKey === key ? null : key)}
          className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
          style={{ minHeight: TOUCH_TARGET_PX }}>
          History
        </button>
        <button type="button" disabled={busy} onClick={() => logFor(links)}
          className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
          style={{ minHeight: TOUCH_TARGET_PX }}>
          Log activity
        </button>
      </>
    );
  }

  function toggleFormTag(form, setForm, tagId) {
    const tagIds = form.tagIds.includes(tagId)
      ? form.tagIds.filter((id) => id !== tagId)
      : [...form.tagIds, tagId];
    setForm({ ...form, tagIds });
  }

  function renderTagCheckboxes(form, setForm) {
    if (!tags || tags.length === 0) return null;
    return (
      <fieldset className="sm:col-span-2">
        <legend className={labelClass}>Tags (optional)</legend>
        <div className="flex flex-wrap gap-2">
          {tags.map((tag) => (
            <label key={tag.id}
              className="flex items-center gap-2 rounded-lg border border-slate-300 px-3 text-sm font-bold"
              style={{ minHeight: TOUCH_TARGET_PX }}>
              <input type="checkbox" checked={form.tagIds.includes(tag.id)}
                onChange={() => toggleFormTag(form, setForm, tag.id)} />
              {tag.name}
            </label>
          ))}
        </div>
      </fieldset>
    );
  }

  function renderTagChips(record) {
    if (!record.tags || record.tags.length === 0) return null;
    return (
      <span className="flex flex-wrap gap-1">
        {record.tags.map((tag) => (
          <button key={tag.id} type="button" disabled={busy}
            onClick={() => setTagFilter(tagFilter === tag.id ? "" : tag.id)}
            className="rounded-full border border-slate-300 px-2 text-xs font-bold"
            style={{
              minHeight: 32,
              ...(tag.color ? { borderColor: tag.color, color: tag.color } : {}),
            }}
            aria-label={`Filter by tag ${tag.name}`}>
            {tag.name}
          </button>
        ))}
      </span>
    );
  }

  function renderRentalLinks(record) {
    const links = [
      [rentalTenantUrl(record.rental_tenant_id),
        record.rentalTenantName ? `Tenant: ${record.rentalTenantName}` : "Open tenant in Rental"],
      [rentalVendorUrl(record.rental_vendor_id),
        record.rentalVendorName ? `Vendor: ${record.rentalVendorName}` : "Open vendors in Rental"],
      [rentalContractorUrl(record.rental_contractor_id),
        record.rentalContractorName
          ? `Contractor: ${record.rentalContractorName}` : "Open contractors in Rental"],
    ].filter(([href]) => href);
    if (!links.length && !record.cost_company_name) return null;
    return (
      <span className="flex flex-wrap items-center gap-2 text-xs">
        {links.map(([href, label]) => (
          <a key={href + label} href={href}
            className="font-bold text-blue-700 underline"
            style={{ minHeight: 32, display: "inline-flex", alignItems: "center" }}>
            {label}
          </a>
        ))}
        {record.cost_company_name && (
          <span className="text-slate-500">Cost company: {record.cost_company_name}</span>
        )}
      </span>
    );
  }

  function renderTagFilter() {
    if (!tags || tags.length === 0) return null;
    return (
      <label className={labelClass}>
        Show tag
        <select className={inputClass} value={tagFilter}
          onChange={(event) => setTagFilter(event.target.value)}
          style={{ minHeight: TOUCH_TARGET_PX }}>
          <option value="">All tags</option>
          {tags.map((tag) => (
            <option key={tag.id} value={tag.id}>
              {tag.name} ({tag.assignmentCount})
            </option>
          ))}
        </select>
      </label>
    );
  }

  async function submitTag(event) {
    event.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const body = editingTagId
        ? await api(`/api/forge/crm/tags/${editingTagId}`, {
            method: "PATCH", body: JSON.stringify(tagForm),
          })
        : await api("/api/forge/crm/tags", {
            method: "POST", body: JSON.stringify(tagForm),
          });
      setNotice(body.message || "Saved.");
      setEditingTagId(null);
      setTagForm(EMPTY_TAG);
      await reload();
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function deleteTag(tag) {
    const assignments = tag.assignmentCount
      ? ` It will be removed from ${tag.contactCount} contact${tag.contactCount === 1 ? "" : "s"} and ${tag.companyCount} compan${tag.companyCount === 1 ? "y" : "ies"}; they will be kept.`
      : " It is not assigned to anyone.";
    if (!window.confirm(`Delete tag ${tag.name}?${assignments}`)) return;
    setBusy(true);
    setNotice(null);
    try {
      const body = await api(`/api/forge/crm/tags/${tag.id}`, { method: "DELETE" });
      setNotice(body.message || "Deleted.");
      if (editingTagId === tag.id) { setEditingTagId(null); setTagForm(EMPTY_TAG); }
      if (tagFilter === tag.id) setTagFilter("");
      await reload();
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  function importFormData(withMapping) {
    const formData = new FormData();
    formData.set("target", importTarget);
    formData.set("file", importFile);
    if (withMapping) {
      if (importMappingId) formData.set("mappingId", importMappingId);
      formData.set("columnMap", JSON.stringify(importColumnMap));
      const defaults = importDefault
        ? (importTarget === "contacts"
          ? { relationship: importDefault }
          : { kind: importDefault })
        : {};
      formData.set("defaults", JSON.stringify(defaults));
      formData.set("allOrNothing", importAllOrNothing ? "true" : "false");
    }
    return formData;
  }

  async function inspectImport() {
    if (!importFile) { setNotice("Choose a .csv file first."); return; }
    setBusy(true);
    setNotice(null);
    setImportPreview(null);
    try {
      const body = await apiForm("/api/forge/crm/import/preview", importFormData(false));
      setImportInspect(body);
      setImportColumnMap(body.suggestedColumnMap || {});
      setNotice(
        `Read ${body.fileName}: ${body.rowCount} row${body.rowCount === 1 ? "" : "s"}. `
        + "Match the columns below, then preview — nothing is imported yet.");
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function previewImport() {
    if (!importFile) { setNotice("Choose a .csv file first."); return; }
    setBusy(true);
    setNotice(null);
    try {
      const body = await apiForm("/api/forge/crm/import/preview", importFormData(true));
      setImportPreview(body);
      const { counts } = body;
      setNotice(
        `Preview: ${counts.importable} to import, ${counts.duplicates} already imported, `
        + `${counts.errors} with errors. Nothing is imported yet.`);
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function confirmImport() {
    if (!importFile || !importPreview) return;
    const { counts } = importPreview;
    const creates = [
      importPreview.companiesToCreate.length
        ? `create ${importPreview.companiesToCreate.length} compan${importPreview.companiesToCreate.length === 1 ? "y" : "ies"} (${importPreview.companiesToCreate.join(", ")})`
        : "",
      importPreview.tagsToCreate.length
        ? `create ${importPreview.tagsToCreate.length} tag${importPreview.tagsToCreate.length === 1 ? "" : "s"} (${importPreview.tagsToCreate.join(", ")})`
        : "",
    ].filter(Boolean).join(" and ");
    if (!window.confirm(
      `Import ${counts.importable} ${importTarget} from ${importPreview.fileName}?`
      + (creates ? ` This will also ${creates}.` : "")
      + (counts.duplicates ? ` ${counts.duplicates} already-imported rows will skip.` : "")
      + (counts.errors ? ` ${counts.errors} rows with errors will skip.` : ""),
    )) return;
    setBusy(true);
    setNotice(null);
    try {
      const body = await apiForm("/api/forge/crm/import", importFormData(true));
      setNotice(body.message || "Imported.");
      setImportPreview(null);
      setImportInspect(null);
      setImportFile(null);
      await reload();
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveImportMapping() {
    if (!importMappingName.trim()) { setNotice("Name the mapping first."); return; }
    setBusy(true);
    setNotice(null);
    try {
      const defaults = importDefault
        ? (importTarget === "contacts"
          ? { relationship: importDefault }
          : { kind: importDefault })
        : {};
      const payload = {
        name: importMappingName.trim(),
        target: importTarget,
        columnMap: importColumnMap,
        defaults,
      };
      const body = importMappingId
        ? await api(`/api/forge/crm/import-mappings/${importMappingId}`, {
            method: "PATCH", body: JSON.stringify(payload),
          })
        : await api("/api/forge/crm/import-mappings", {
            method: "POST", body: JSON.stringify(payload),
          });
      setNotice(body.message || "Saved.");
      if (body.mappingId) setImportMappingId(body.mappingId);
      await reload();
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function deleteImportMapping() {
    const mapping = importMappings.find((entry) => entry.id === importMappingId);
    if (!mapping) return;
    if (!window.confirm(
      `Delete mapping ${mapping.name}? Past imports keep their history.`)) return;
    setBusy(true);
    setNotice(null);
    try {
      const body = await api(`/api/forge/crm/import-mappings/${mapping.id}`,
        { method: "DELETE" });
      setNotice(body.message || "Deleted.");
      setImportMappingId("");
      setImportMappingName("");
      await reload();
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function deleteImportBatch(batch) {
    const noun = batch.target === "contacts" ? "contacts" : "companies";
    if (!window.confirm(
      `Delete the import record for ${batch.file_name || "that file"}? `
      + `Its ${batch.imported_count} imported ${noun} will be kept.`)) return;
    setBusy(true);
    setNotice(null);
    try {
      const body = await api(`/api/forge/crm/import-batches/${batch.id}`,
        { method: "DELETE" });
      setNotice(body.message || "Deleted.");
      await reload();
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  }

  const visibleCompanies = filterByTag(filterCompanies(companies || [], search), tagFilter);
  const visibleContacts = filterByTag(filterContacts(contacts || [], search), tagFilter);
  const visibleDeals = filterDeals(deals || [], search);
  const totals = pipelineTotals(deals || []);
  const visibleActivities = filterActivities(activities || [], { query: search });
  const buckets = taskBuckets(visibleActivities);

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 p-3 sm:p-4" data-crm-screen>
      <div>
        <h1 className="text-xl font-bold text-slate-950">CRM</h1>
        <p className="text-sm text-slate-600">
          Your people, companies, deals, and follow-ups — CPAs and professionals
          first, plus tenants, owners, vendors, and prospects.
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
          ["activity", "Activity"],
          ["tasks", "Tasks"],
          ["tags", "Tags"],
          ["import", "Import"],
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
              <label className={labelClass}>
                Rental vendor (optional)
                <select className={inputClass} value={companyForm.rentalVendorId}
                  onChange={(event) => setCompanyForm({ ...companyForm, rentalVendorId: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  <option value="">Not linked</option>
                  {linkOptions.vendors.map((vendor) => (
                    <option key={vendor.id} value={vendor.id}>{vendor.name}</option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                Rental contractor (optional)
                <select className={inputClass} value={companyForm.rentalContractorId}
                  onChange={(event) => setCompanyForm({ ...companyForm, rentalContractorId: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  <option value="">Not linked</option>
                  {linkOptions.contractors.map((contractor) => (
                    <option key={contractor.id} value={contractor.id}>{contractor.name}</option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                Cost Tracking company name (optional)
                <input className={inputClass} value={companyForm.costCompanyName}
                  list="crm-cost-company-names"
                  onChange={(event) => setCompanyForm({ ...companyForm, costCompanyName: event.target.value })}
                  placeholder="Name as it appears on rate tables"
                  style={{ minHeight: TOUCH_TARGET_PX }} />
                <datalist id="crm-cost-company-names">
                  {linkOptions.costCompanyNames.map((name) => (
                    <option key={name} value={name} />
                  ))}
                </datalist>
              </label>
              {renderTagCheckboxes(companyForm, setCompanyForm)}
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
            {renderTagFilter()}
            {companies === null && !loadError && <p className="text-sm text-slate-600">Loading companies…</p>}
            {companies !== null && visibleCompanies.length === 0 && (
              <p className="text-sm text-slate-600">
                {search || tagFilter
                  ? "No companies match that search/tag."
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
                      {company.lastContactedAt
                        ? ` · last contacted ${formatDay(company.lastContactedAt)}` : ""}
                    </div>
                    {renderTagChips(company)}
                    {renderRentalLinks(company)}
                  </div>
                  {historyButtons(`company:${company.id}`, { companyId: company.id })}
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
                  {renderHistory(`company:${company.id}`, { companyId: company.id })}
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
              <label className={labelClass}>
                Rental tenant (optional)
                <select className={inputClass} value={contactForm.rentalTenantId}
                  onChange={(event) => setContactForm({ ...contactForm, rentalTenantId: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  <option value="">Not linked</option>
                  {linkOptions.tenants.map((tenant) => (
                    <option key={tenant.id} value={tenant.id}>
                      {tenant.name}{tenant.email ? ` (${tenant.email})` : ""}
                    </option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                Rental vendor (optional)
                <select className={inputClass} value={contactForm.rentalVendorId}
                  onChange={(event) => setContactForm({ ...contactForm, rentalVendorId: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  <option value="">Not linked</option>
                  {linkOptions.vendors.map((vendor) => (
                    <option key={vendor.id} value={vendor.id}>{vendor.name}</option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                Rental contractor (optional)
                <select className={inputClass} value={contactForm.rentalContractorId}
                  onChange={(event) => setContactForm({ ...contactForm, rentalContractorId: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  <option value="">Not linked</option>
                  {linkOptions.contractors.map((contractor) => (
                    <option key={contractor.id} value={contractor.id}>{contractor.name}</option>
                  ))}
                </select>
              </label>
              {renderTagCheckboxes(contactForm, setContactForm)}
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
            {renderTagFilter()}
            {contacts === null && !loadError && <p className="text-sm text-slate-600">Loading contacts…</p>}
            {contacts !== null && visibleContacts.length === 0 && (
              <p className="text-sm text-slate-600">
                {search || tagFilter
                  ? "No contacts match that search/tag."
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
                      {contact.lastContactedAt
                        ? ` · last contacted ${formatDay(contact.lastContactedAt)}` : ""}
                    </div>
                    {renderTagChips(contact)}
                    {renderRentalLinks(contact)}
                  </div>
                  {historyButtons(`contact:${contact.id}`, {
                    contactId: contact.id, companyId: contact.company_id || "",
                  })}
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
                  {renderHistory(`contact:${contact.id}`, { contactId: contact.id })}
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

      {tab === "activity" && (
        <>
          {activityError && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm font-bold text-amber-900">
              {activityError}
            </div>
          )}
          <form onSubmit={submitActivity} className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4">
            <h2 className="text-base font-bold text-slate-950">
              {editingActivityId ? "Edit activity" : "Log an activity or task"}
            </h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className={labelClass}>
                Type
                <select className={inputClass} value={activityForm.type}
                  onChange={(event) => setActivityForm({ ...activityForm, type: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  {ACTIVITY_TYPES.map((type) => (
                    <option key={type} value={type}>{ACTIVITY_TYPE_LABELS[type]}</option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                Subject
                <input className={inputClass} value={activityForm.subject} required maxLength={200}
                  onChange={(event) => setActivityForm({ ...activityForm, subject: event.target.value })}
                  placeholder={activityForm.type === "task" ? "Call Jane about Q1 taxes" : "Intro call"}
                  style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
              {activityForm.type === "task" ? (
                <label className={labelClass}>
                  Due
                  <input className={inputClass} value={activityForm.dueAt} type="datetime-local" required
                    onChange={(event) => setActivityForm({ ...activityForm, dueAt: event.target.value })}
                    style={{ minHeight: TOUCH_TARGET_PX }} />
                </label>
              ) : (
                <label className={labelClass}>
                  When (blank = now)
                  <input className={inputClass} value={activityForm.occurredAt} type="datetime-local"
                    onChange={(event) => setActivityForm({ ...activityForm, occurredAt: event.target.value })}
                    style={{ minHeight: TOUCH_TARGET_PX }} />
                </label>
              )}
              <label className={labelClass}>
                Contact (optional)
                <select className={inputClass} value={activityForm.contactId}
                  onChange={(event) => setActivityForm({ ...activityForm, contactId: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  <option value="">No contact</option>
                  {(contacts || []).map((contact) => (
                    <option key={contact.id} value={contact.id}>{contactDisplayName(contact)}</option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                Company (optional)
                <select className={inputClass} value={activityForm.companyId}
                  onChange={(event) => setActivityForm({ ...activityForm, companyId: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  <option value="">No company</option>
                  {(companies || []).map((company) => (
                    <option key={company.id} value={company.id}>{company.name}</option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                Deal (optional)
                <select className={inputClass} value={activityForm.dealId}
                  onChange={(event) => setActivityForm({ ...activityForm, dealId: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  <option value="">No deal</option>
                  {(deals || []).map((deal) => (
                    <option key={deal.id} value={deal.id}>{deal.title}</option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                Details (optional)
                <input className={inputClass} value={activityForm.body}
                  onChange={(event) => setActivityForm({ ...activityForm, body: event.target.value })}
                  style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="submit" disabled={busy}
                className="rounded-lg bg-slate-950 px-4 font-bold text-white disabled:opacity-50"
                style={{ minHeight: TOUCH_TARGET_PX }}>
                {editingActivityId ? "Save changes" : activityForm.type === "task" ? "Add task" : "Log activity"}
              </button>
              {editingActivityId && (
                <button type="button" onClick={resetActivityForm} disabled={busy}
                  className="rounded-lg border border-slate-300 px-4 font-bold"
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  Cancel edit
                </button>
              )}
            </div>
          </form>

          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <h2 className="mb-2 text-base font-bold text-slate-950">Timeline</h2>
            {activities === null && !activityError && (
              <p className="text-sm text-slate-600">Loading activity…</p>
            )}
            {activities !== null && visibleActivities.length === 0 && (
              <p className="text-sm text-slate-600">
                {search
                  ? "No activity matches that search."
                  : "No activity yet. Log your first call, note, or follow-up task above."}
              </p>
            )}
            <ul className="flex flex-col gap-2">
              {visibleActivities.map(renderActivityCard)}
            </ul>
          </div>
        </>
      )}

      {tab === "tasks" && (
        <>
          {activityError && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm font-bold text-amber-900">
              {activityError}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-700">
            <span>
              <strong>{buckets.overdue.length} overdue</strong>
              {" · "}{buckets.today.length} today
              {" · "}{buckets.upcoming.length} upcoming
            </span>
            <button type="button" disabled={busy}
              onClick={() => logFor({ type: "task" })}
              className="rounded-lg bg-slate-950 px-4 font-bold text-white"
              style={{ minHeight: TOUCH_TARGET_PX }}>
              Add task
            </button>
          </div>
          {[
            ["overdue", "Overdue"],
            ["today", "Today"],
            ["upcoming", "Upcoming"],
            ["completed", "Completed"],
          ].map(([key, label]) => (
            <div key={key} className="rounded-xl border border-slate-200 bg-slate-50 p-3">
              <h3 className="mb-2 text-sm font-bold text-slate-950">
                {label} · {buckets[key].length}
              </h3>
              {buckets[key].length === 0
                ? <p className="text-sm text-slate-500">No tasks here.</p>
                : <ul className="flex flex-col gap-2">{buckets[key].map(renderActivityCard)}</ul>}
            </div>
          ))}
        </>
      )}

      {tab === "tags" && (
        <>
          {tagError && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm font-bold text-amber-900">
              {tagError}
            </div>
          )}
          <form onSubmit={submitTag} className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4">
            <h2 className="text-base font-bold text-slate-950">
              {editingTagId ? "Edit tag" : "Add a tag"}
            </h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className={labelClass}>
                Tag name
                <input className={inputClass} value={tagForm.name} required maxLength={60}
                  onChange={(event) => setTagForm({ ...tagForm, name: event.target.value })}
                  placeholder="CPA network" style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
              <label className={labelClass}>
                Color (optional, like #2563eb)
                <input className={inputClass} value={tagForm.color}
                  onChange={(event) => setTagForm({ ...tagForm, color: event.target.value })}
                  placeholder="#2563eb" style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="submit" disabled={busy}
                className="rounded-lg bg-slate-950 px-4 font-bold text-white disabled:opacity-50"
                style={{ minHeight: TOUCH_TARGET_PX }}>
                {editingTagId ? "Save changes" : "Add tag"}
              </button>
              {editingTagId && (
                <button type="button" disabled={busy}
                  onClick={() => { setEditingTagId(null); setTagForm(EMPTY_TAG); }}
                  className="rounded-lg border border-slate-300 px-4 font-bold"
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  Cancel edit
                </button>
              )}
            </div>
          </form>

          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <h2 className="mb-2 text-base font-bold text-slate-950">Tags</h2>
            {tags === null && !tagError && <p className="text-sm text-slate-600">Loading tags…</p>}
            {tags !== null && tags.length === 0 && (
              <p className="text-sm text-slate-600">
                No tags yet. Add one above, then tick it on a contact or company.
              </p>
            )}
            <ul className="flex flex-col">
              {(tags || []).map((tag) => (
                <li key={tag.id} className="flex flex-wrap items-center gap-2 border-b border-slate-100 py-2 last:border-b-0">
                  <div className="min-w-0 flex-1">
                    <div className="break-words font-bold text-slate-950"
                      style={tag.color ? { color: tag.color } : undefined}>
                      {tag.name}
                    </div>
                    <div className="text-xs text-slate-500">
                      {tag.contactCount} contact{tag.contactCount === 1 ? "" : "s"}
                      {" · "}{tag.companyCount} compan{tag.companyCount === 1 ? "y" : "ies"}
                    </div>
                  </div>
                  <button type="button" disabled={busy}
                    onClick={() => {
                      setTagFilter(tagFilter === tag.id ? "" : tag.id);
                      setTab("contacts");
                    }}
                    className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
                    style={{ minHeight: TOUCH_TARGET_PX }}>
                    {tagFilter === tag.id ? "Clear filter" : "Show tagged"}
                  </button>
                  <button type="button" disabled={busy}
                    onClick={() => {
                      setEditingTagId(tag.id);
                      setTagForm({ name: tag.name, color: tag.color || "" });
                      setNotice(null);
                    }}
                    className="rounded-lg border border-slate-300 px-3 text-sm font-bold"
                    style={{ minHeight: TOUCH_TARGET_PX }}>
                    Edit
                  </button>
                  <button type="button" onClick={() => deleteTag(tag)} disabled={busy}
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

      {tab === "import" && (
        <>
          {importError && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm font-bold text-amber-900">
              {importError}
            </div>
          )}
          <div className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4">
            <h2 className="text-base font-bold text-slate-950">Import contacts or companies from CSV</h2>
            <p className="text-sm text-slate-600">
              Pick a file, match its columns, preview every row, then confirm.
              Rows already imported before skip instead of duplicating.
              A company named on a contact row is created on confirm if it
              does not exist yet — the preview lists them first.
            </p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className={labelClass}>
                Import
                <select className={inputClass} value={importTarget}
                  onChange={(event) => {
                    setImportTarget(event.target.value);
                    setImportInspect(null);
                    setImportPreview(null);
                    setImportMappingId("");
                    setImportDefault("");
                  }}
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  <option value="contacts">Contacts</option>
                  <option value="companies">Companies</option>
                </select>
              </label>
              <label className={labelClass}>
                CSV file
                <input className={inputClass} type="file" accept=".csv,.tsv,.txt"
                  onChange={(event) => {
                    setImportFile(event.target.files[0] || null);
                    setImportInspect(null);
                    setImportPreview(null);
                  }}
                  style={{ minHeight: TOUCH_TARGET_PX }} />
              </label>
              <label className={labelClass}>
                Saved mapping (optional)
                <select className={inputClass} value={importMappingId}
                  onChange={(event) => {
                    const mapping = importMappings.find(
                      (entry) => entry.id === event.target.value);
                    setImportMappingId(event.target.value);
                    if (mapping) {
                      setImportColumnMap(mapping.column_map || {});
                      setImportMappingName(mapping.name);
                      setImportDefault(
                        (mapping.defaults || {}).relationship
                        || (mapping.defaults || {}).kind || "");
                    }
                  }}
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  <option value="">No saved mapping</option>
                  {importMappings
                    .filter((mapping) => mapping.target === importTarget)
                    .map((mapping) => (
                      <option key={mapping.id} value={mapping.id}>{mapping.name}</option>
                    ))}
                </select>
              </label>
              <label className={labelClass}>
                {importTarget === "contacts"
                  ? "Default relationship (optional)"
                  : "Default kind (optional)"}
                <select className={inputClass} value={importDefault}
                  onChange={(event) => setImportDefault(event.target.value)}
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  <option value="">Other</option>
                  {(importTarget === "contacts" ? CONTACT_RELATIONSHIPS : COMPANY_KINDS)
                    .map((value) => (
                      <option key={value} value={value}>
                        {importTarget === "contacts"
                          ? CONTACT_RELATIONSHIP_LABELS[value]
                          : COMPANY_KIND_LABELS[value]}
                      </option>
                    ))}
                </select>
              </label>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={inspectImport} disabled={busy || !importFile}
                className="rounded-lg bg-slate-950 px-4 font-bold text-white disabled:opacity-50"
                style={{ minHeight: TOUCH_TARGET_PX }}>
                Read file
              </button>
              {importMappingId && (
                <button type="button" onClick={deleteImportMapping} disabled={busy}
                  className="rounded-lg border border-red-300 px-4 font-bold text-red-700"
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  Delete mapping
                </button>
              )}
            </div>

            {importInspect && (
              <>
                <h3 className="text-sm font-bold text-slate-950">
                  Match columns ({importInspect.rowCount} rows in {importInspect.fileName})
                </h3>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {importInspect.fields.map((field) => (
                    <label key={field.key} className={labelClass}>
                      {field.label}{field.required ? " (required)" : ""}
                      <select className={inputClass}
                        value={importColumnMap[field.key] || ""}
                        onChange={(event) => setImportColumnMap({
                          ...importColumnMap,
                          [field.key]: event.target.value || undefined,
                        })}
                        style={{ minHeight: TOUCH_TARGET_PX }}>
                        <option value="">Not in file</option>
                        {importInspect.headers.map((header) => (
                          <option key={header} value={header}>{header}</option>
                        ))}
                      </select>
                    </label>
                  ))}
                </div>
                <div className="flex flex-wrap items-end gap-2">
                  <label className={`${labelClass} min-w-40 flex-1`}>
                    Save this mapping as (optional)
                    <input className={inputClass} value={importMappingName}
                      onChange={(event) => setImportMappingName(event.target.value)}
                      placeholder="Google Contacts export"
                      style={{ minHeight: TOUCH_TARGET_PX }} />
                  </label>
                  <button type="button" onClick={saveImportMapping} disabled={busy}
                    className="rounded-lg border border-slate-300 px-4 font-bold"
                    style={{ minHeight: TOUCH_TARGET_PX }}>
                    {importMappingId ? "Update mapping" : "Save mapping"}
                  </button>
                  <button type="button" onClick={previewImport} disabled={busy}
                    className="rounded-lg bg-slate-950 px-4 font-bold text-white disabled:opacity-50"
                    style={{ minHeight: TOUCH_TARGET_PX }}>
                    Preview import
                  </button>
                </div>
              </>
            )}

            {importPreview && (
              <>
                <h3 className="text-sm font-bold text-slate-950">
                  Preview — {importPreview.counts.importable} to import
                  {" · "}{importPreview.counts.duplicates} already imported
                  {" · "}{importPreview.counts.errors} with errors
                  {importPreview.counts.warnings
                    ? ` · ${importPreview.counts.warnings} possible duplicates` : ""}
                </h3>
                {importPreview.companiesToCreate.length > 0 && (
                  <p className="text-sm text-slate-700">
                    Will create compan{importPreview.companiesToCreate.length === 1 ? "y" : "ies"}:{" "}
                    {importPreview.companiesToCreate.join(", ")}
                  </p>
                )}
                {importPreview.tagsToCreate.length > 0 && (
                  <p className="text-sm text-slate-700">
                    Will create tag{importPreview.tagsToCreate.length === 1 ? "" : "s"}:{" "}
                    {importPreview.tagsToCreate.join(", ")}
                  </p>
                )}
                <ul className="flex max-h-96 flex-col gap-1 overflow-y-auto">
                  {importPreview.rows.map((row) => (
                    <li key={row.rowNumber}
                      className="rounded-lg border border-slate-100 px-3 py-2 text-sm">
                      <span className="font-bold">
                        Row {row.rowNumber}: {row.label || "(cannot import)"}
                      </span>
                      {row.companyName
                        ? ` · ${row.companyName}${row.createsCompany ? " (new company)" : ""}`
                        : ""}
                      {row.tagNames.length ? ` · tags: ${row.tagNames.join(", ")}` : ""}
                      {row.duplicate && (
                        <span className="block text-slate-500">
                          Already imported before — will skip.
                        </span>
                      )}
                      {row.warnings.map((warning) => (
                        <span key={warning} className="block text-amber-800">{warning}</span>
                      ))}
                      {row.errors.map((error) => (
                        <span key={error} className="block font-bold text-red-700">{error}</span>
                      ))}
                    </li>
                  ))}
                </ul>
                <label className="flex items-center gap-2 text-sm font-bold"
                  style={{ minHeight: TOUCH_TARGET_PX }}>
                  <input type="checkbox" checked={importAllOrNothing}
                    onChange={(event) => setImportAllOrNothing(event.target.checked)} />
                  All or nothing (refuse the whole file if any row has an error)
                </label>
                <div className="flex flex-wrap gap-2">
                  <button type="button" onClick={confirmImport}
                    disabled={busy || importPreview.counts.importable === 0}
                    className="rounded-lg bg-slate-950 px-4 font-bold text-white disabled:opacity-50"
                    style={{ minHeight: TOUCH_TARGET_PX }}>
                    Import {importPreview.counts.importable} {importTarget}
                  </button>
                </div>
              </>
            )}
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <h2 className="mb-2 text-base font-bold text-slate-950">Import history</h2>
            {importBatches.length === 0 && (
              <p className="text-sm text-slate-600">No imports yet.</p>
            )}
            <ul className="flex flex-col">
              {importBatches.map((batch) => (
                <li key={batch.id} className="flex flex-wrap items-center gap-2 border-b border-slate-100 py-2 last:border-b-0">
                  <div className="min-w-0 flex-1">
                    <div className="break-words font-bold text-slate-950">
                      {batch.file_name || "Imported file"} · {batch.target}
                    </div>
                    <div className="text-xs text-slate-500">
                      {formatWhen(batch.created_at)}
                      {" · "}{batch.imported_count} imported
                      {batch.duplicate_count ? ` · ${batch.duplicate_count} duplicates skipped` : ""}
                      {batch.error_count ? ` · ${batch.error_count} errors skipped` : ""}
                      {batch.companies_created ? ` · ${batch.companies_created} companies created` : ""}
                      {batch.mapping_name ? ` · mapping ${batch.mapping_name}` : ""}
                    </div>
                  </div>
                  <button type="button" onClick={() => deleteImportBatch(batch)} disabled={busy}
                    className="rounded-lg border border-red-300 px-3 text-sm font-bold text-red-700"
                    style={{ minHeight: TOUCH_TARGET_PX }}>
                    Delete record
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </>
      )}

    </div>
  );
}
