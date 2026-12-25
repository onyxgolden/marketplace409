// FORGE CRM slice 1 -- contacts + companies domain logic (pure, no I/O).
//
// Design reference: Atomic CRM (Marmelab, MIT) entity shape; no code copied.
// Rows come from crm_companies / crm_contacts (owner-scoped by RLS); the API
// routes and the screen share these definitions of validity, display names,
// ordering, and search so they can never drift apart.

export const COMPANY_KINDS = [
  "cpa_firm",
  "law_firm",
  "lender",
  "brokerage",
  "vendor",
  "contractor",
  "owner",
  "prospect",
  "other",
];

export const COMPANY_KIND_LABELS = {
  cpa_firm: "CPA firm",
  law_firm: "Law firm",
  lender: "Lender",
  brokerage: "Brokerage",
  vendor: "Vendor",
  contractor: "Contractor",
  owner: "Owner",
  prospect: "Prospect",
  other: "Other",
};

export const CONTACT_RELATIONSHIPS = [
  "cpa",
  "attorney",
  "lender",
  "broker",
  "vendor",
  "contractor",
  "tenant",
  "owner",
  "prospect",
  "other",
];

export const CONTACT_RELATIONSHIP_LABELS = {
  cpa: "CPA",
  attorney: "Attorney",
  lender: "Lender",
  broker: "Broker / agent",
  vendor: "Vendor",
  contractor: "Contractor",
  tenant: "Tenant",
  owner: "Owner",
  prospect: "Prospect",
  other: "Other",
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

// Optional text field: present in input -> trimmed value or null when blank.
function optionalText(body, camel, snake, maxLength, label, errors, value) {
  if (!(camel in body) && !(snake in body)) return;
  const text = trimmed(body[camel] ?? body[snake]);
  if (text.length > maxLength) {
    errors[camel] = `${label} is too long (${maxLength} characters max).`;
  } else {
    value[snake] = text || null;
  }
}

// Slice 4 linkage id: present -> trimmed id or null when blank/cleared.
// Absent stays absent (PATCH leaves the link alone); create defaults null
// at the API layer only when the slice-4 columns exist.
function optionalLinkId(body, camel, snake, label, errors, value) {
  if (!(camel in body) && !(snake in body)) return;
  const id = body[camel] ?? body[snake] ?? null;
  if (id !== null && id !== "" && (typeof id !== "string" || !id.trim())) {
    errors[camel] = `${label} must be a ${label.toLowerCase()} or none.`;
  } else {
    value[snake] = id === null || id === "" ? null : id.trim();
  }
}

// Slice 4 tag assignment: tagIds present -> the full desired set (replace
// semantics; [] unassigns all). Absent -> undefined (leave assignments).
// Returns the deduped id list, or undefined; records an error on bad input.
function validateTagIds(body, errors) {
  if (!("tagIds" in body) && !("tag_ids" in body)) return undefined;
  const raw = body.tagIds ?? body.tag_ids;
  if (!Array.isArray(raw) || raw.some((id) => typeof id !== "string" || !id.trim())) {
    errors.tagIds = "Tags must be a list of tags.";
    return undefined;
  }
  return [...new Set(raw.map((id) => id.trim()))];
}

function optionalEmail(body, errors, value) {
  if (!("email" in body)) return;
  const email = trimmed(body.email).toLowerCase();
  if (email && !EMAIL_PATTERN.test(email)) {
    errors.email = "That email address does not look right.";
  } else {
    value.email = email || null;
  }
}

// Bare domains ("acmecpa.com") become https://acmecpa.com; anything that is
// not http(s) after that is refused so a javascript: URL can never be stored
// and later rendered as a link.
export function normalizeWebsite(raw) {
  const text = trimmed(raw);
  if (!text) return { ok: true, value: null };
  const candidate = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false, value: null };
  }
  if (!["http:", "https:"].includes(url.protocol) || !url.hostname.includes(".")) {
    return { ok: false, value: null };
  }
  return { ok: true, value: url.toString() };
}

// Validate a company create/edit payload. Returns { ok, errors, value };
// value holds only fields present in the input when partial=true (PATCH).
// Unknown fields are ignored, never passed through.
export function validateCompanyInput(input, { partial = false } = {}) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};

  if (!partial || "name" in body) {
    const name = trimmed(body.name);
    if (!name) errors.name = "A company name is required.";
    else if (name.length > 200) errors.name = "Company name is too long (200 characters max).";
    else value.name = name;
  }
  if (!partial || "kind" in body) {
    const kind = body.kind ?? "other";
    if (!COMPANY_KINDS.includes(kind)) {
      errors.kind = `Kind must be one of: ${COMPANY_KINDS.join(", ")}.`;
    } else {
      value.kind = kind;
    }
  }
  if ("website" in body) {
    const website = normalizeWebsite(body.website);
    if (!website.ok) errors.website = "That website does not look right.";
    else value.website = website.value;
  }
  optionalEmail(body, errors, value);
  optionalText(body, "phone", "phone", 40, "Phone", errors, value);
  optionalText(body, "city", "city", 100, "City", errors, value);
  optionalText(body, "state", "state", 50, "State", errors, value);
  optionalText(body, "notes", "notes", 4000, "Notes", errors, value);
  // Slice 4 linkage: Rental vendor/contractor ids (nullable, clearable)
  // and the Cost Tracking company name (text link -- see slice 4 notes).
  optionalLinkId(body, "rentalVendorId", "rental_vendor_id", "Rental vendor", errors, value);
  optionalLinkId(body, "rentalContractorId", "rental_contractor_id", "Rental contractor", errors, value);
  optionalText(body, "costCompanyName", "cost_company_name", 200, "Cost company name", errors, value);

  const tagIds = validateTagIds(body, errors);
  return { ok: Object.keys(errors).length === 0, errors, value, tagIds };
}

export function validateContactInput(input, { partial = false } = {}) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};

  if (!partial || "firstName" in body || "first_name" in body) {
    const firstName = trimmed(body.firstName ?? body.first_name);
    if (!firstName) errors.firstName = "A first name is required.";
    else if (firstName.length > 100) errors.firstName = "First name is too long (100 characters max).";
    else value.first_name = firstName;
  }
  optionalText(body, "lastName", "last_name", 100, "Last name", errors, value);
  optionalText(body, "title", "title", 150, "Title", errors, value);
  optionalEmail(body, errors, value);
  optionalText(body, "phone", "phone", 40, "Phone", errors, value);
  optionalText(body, "notes", "notes", 4000, "Notes", errors, value);

  if (!partial || "relationship" in body) {
    const relationship = body.relationship ?? "other";
    if (!CONTACT_RELATIONSHIPS.includes(relationship)) {
      errors.relationship = `Relationship must be one of: ${CONTACT_RELATIONSHIPS.join(", ")}.`;
    } else {
      value.relationship = relationship;
    }
  }
  if ("companyId" in body || "company_id" in body) {
    const companyId = body.companyId ?? body.company_id ?? null;
    if (companyId !== null && (typeof companyId !== "string" || !companyId.trim())) {
      errors.companyId = "Company must be a company or none.";
    } else {
      value.company_id = companyId === null ? null : companyId.trim();
    }
  } else if (!partial) {
    value.company_id = null;
  }
  // Slice 4 linkage: Rental tenant/vendor/contractor ids (nullable,
  // clearable). Absent stays absent so pre-slice-4 payloads still work.
  optionalLinkId(body, "rentalTenantId", "rental_tenant_id", "Rental tenant", errors, value);
  optionalLinkId(body, "rentalVendorId", "rental_vendor_id", "Rental vendor", errors, value);
  optionalLinkId(body, "rentalContractorId", "rental_contractor_id", "Rental contractor", errors, value);

  const tagIds = validateTagIds(body, errors);
  return { ok: Object.keys(errors).length === 0, errors, value, tagIds };
}

export function contactDisplayName(contact) {
  return [contact.first_name, contact.last_name].filter(Boolean).join(" ").trim();
}

function byName(a, b) {
  return String(a).localeCompare(String(b), undefined, { sensitivity: "base" });
}

// Companies sorted by name, each carrying how many contacts point at it.
export function withContactCounts(companies, contacts) {
  const counts = new Map();
  for (const contact of contacts) {
    if (!contact.company_id) continue;
    counts.set(contact.company_id, (counts.get(contact.company_id) || 0) + 1);
  }
  return [...companies]
    .sort((a, b) => byName(a.name, b.name))
    .map((company) => ({ ...company, contactCount: counts.get(company.id) || 0 }));
}

// Contacts sorted by last-then-first name, each carrying its company name
// (null when unassigned or the company is not in the set -- never invented).
export function withCompanyNames(contacts, companies) {
  const nameById = new Map(companies.map((company) => [company.id, company.name]));
  return [...contacts]
    .sort(
      (a, b) =>
        byName(a.last_name || a.first_name, b.last_name || b.first_name) ||
        byName(a.first_name, b.first_name),
    )
    .map((contact) => ({
      ...contact,
      companyName: contact.company_id ? nameById.get(contact.company_id) || null : null,
    }));
}

// Case-insensitive substring search over the fields a person would type.
// Empty query returns everything. Applied server-side over the owner's rows;
// pagination/indexed search is a later slice if lists outgrow this.
export function filterCompanies(companies, query) {
  const q = trimmed(query).toLowerCase();
  if (!q) return companies;
  return companies.filter((company) =>
    [company.name, company.city, company.state, company.email, COMPANY_KIND_LABELS[company.kind]]
      .filter(Boolean)
      .some((field) => String(field).toLowerCase().includes(q)),
  );
}

export function filterContacts(contacts, query) {
  const q = trimmed(query).toLowerCase();
  if (!q) return contacts;
  return contacts.filter((contact) =>
    [
      contactDisplayName(contact),
      contact.companyName,
      contact.title,
      contact.email,
      contact.phone,
      CONTACT_RELATIONSHIP_LABELS[contact.relationship],
    ]
      .filter(Boolean)
      .some((field) => String(field).toLowerCase().includes(q)),
  );
}

// ---------------------------------------------------------------------------
// Slice 2 -- deals / pipeline.
//
// Fixed validated stages (editable-stages-table is a cross-review flag).
// Won/lost are terminal: closed_at is set exactly then, cleared on reopen;
// the DB check enforces the same pairing. Probability defaults by stage; a
// stage move resets it to the new default unless the caller supplies one.
// Weighted value = value * probability / 100; a deal with no value weighs 0
// in totals (never invented).

export const DEAL_STAGES = [
  "lead",
  "contacted",
  "meeting",
  "proposal",
  "negotiation",
  "won",
  "lost",
];

export const DEAL_STAGE_LABELS = {
  lead: "Lead",
  contacted: "Contacted",
  meeting: "Meeting",
  proposal: "Proposal",
  negotiation: "Negotiation",
  won: "Won",
  lost: "Lost",
};

export const DEAL_STAGE_DEFAULT_PROBABILITY = {
  lead: 10,
  contacted: 25,
  meeting: 50,
  proposal: 65,
  negotiation: 80,
  won: 100,
  lost: 0,
};

export const OPEN_DEAL_STAGES = DEAL_STAGES.filter(
  (stage) => stage !== "won" && stage !== "lost",
);

export function isTerminalStage(stage) {
  return stage === "won" || stage === "lost";
}

// closed_at for a deal entering `stage`: stamp now when closing (keeping an
// existing stamp if it was already closed, e.g. won -> lost correction),
// clear when reopening into an open stage.
export function closedAtForStage(stage, currentClosedAt, nowIso) {
  if (!isTerminalStage(stage)) return null;
  return currentClosedAt || nowIso;
}

function optionalId(body, camel, snake, label, errors, value, partial) {
  if (camel in body || snake in body) {
    const id = body[camel] ?? body[snake] ?? null;
    if (id !== null && (typeof id !== "string" || !id.trim())) {
      errors[camel] = `${label} must be a ${label.toLowerCase()} or none.`;
    } else {
      value[snake] = id === null ? null : id.trim();
    }
  } else if (!partial) {
    value[snake] = null;
  }
}

export function validateDealInput(input, { partial = false } = {}) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};

  if (!partial || "title" in body) {
    const title = trimmed(body.title);
    if (!title) errors.title = "A deal title is required.";
    else if (title.length > 200) errors.title = "Deal title is too long (200 characters max).";
    else value.title = title;
  }
  if (!partial || "stage" in body) {
    const stage = body.stage ?? "lead";
    if (!DEAL_STAGES.includes(stage)) {
      errors.stage = `Stage must be one of: ${DEAL_STAGES.join(", ")}.`;
    } else {
      value.stage = stage;
    }
  }
  if ("value" in body) {
    const raw = body.value;
    if (raw === null || raw === "") {
      value.value = null;
    } else {
      const amount = typeof raw === "number" ? raw : Number(String(raw).replace(/[$,]/g, ""));
      if (!Number.isFinite(amount) || amount < 0) {
        errors.value = "Value must be a dollar amount of zero or more, or blank.";
      } else {
        value.value = Math.round(amount * 100) / 100;
      }
    }
  } else if (!partial) {
    value.value = null;
  }
  if ("probability" in body && body.probability !== null && body.probability !== "") {
    const probability = Number(body.probability);
    if (!Number.isInteger(probability) || probability < 0 || probability > 100) {
      errors.probability = "Probability must be a whole percent from 0 to 100.";
    } else {
      value.probability = probability;
    }
  }
  if ("expectedClose" in body || "expected_close" in body) {
    const raw = trimmed(body.expectedClose ?? body.expected_close);
    if (!raw) {
      value.expected_close = null;
    } else if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(Date.parse(`${raw}T00:00:00Z`))) {
      errors.expectedClose = "Expected close must be a date like 2027-01-15, or blank.";
    } else {
      value.expected_close = raw;
    }
  } else if (!partial) {
    value.expected_close = null;
  }
  optionalId(body, "companyId", "company_id", "Company", errors, value, partial);
  optionalId(body, "contactId", "contact_id", "Contact", errors, value, partial);
  optionalText(body, "notes", "notes", 4000, "Notes", errors, value);

  return { ok: Object.keys(errors).length === 0, errors, value };
}

export function dealWeightedValue(deal) {
  const amount = Number(deal.value);
  if (!Number.isFinite(amount)) return 0;
  return Math.round(amount * (Number(deal.probability) || 0)) / 100;
}

// Deals sorted for the board: stage order, then soonest expected close
// (undated last), then title. Each carries company/contact names (null when
// unassigned or not in the set -- never invented) and its weighted value.
export function withDealLinks(deals, companies, contacts) {
  const companyById = new Map(companies.map((company) => [company.id, company.name]));
  const contactById = new Map(
    contacts.map((contact) => [contact.id, contactDisplayName(contact)]),
  );
  const stageRank = (stage) => {
    const rank = DEAL_STAGES.indexOf(stage);
    return rank === -1 ? DEAL_STAGES.length : rank;
  };
  return [...deals]
    .sort(
      (a, b) =>
        stageRank(a.stage) - stageRank(b.stage) ||
        String(a.expected_close || "9999-12-31").localeCompare(
          String(b.expected_close || "9999-12-31"),
        ) ||
        byName(a.title, b.title),
    )
    .map((deal) => ({
      ...deal,
      value: deal.value === null || deal.value === undefined ? null : Number(deal.value),
      weightedValue: dealWeightedValue(deal),
      companyName: deal.company_id ? companyById.get(deal.company_id) || null : null,
      contactName: deal.contact_id ? contactById.get(deal.contact_id) || null : null,
    }));
}

export function filterDeals(deals, query) {
  const q = trimmed(query).toLowerCase();
  if (!q) return deals;
  return deals.filter((deal) =>
    [deal.title, deal.companyName, deal.contactName, DEAL_STAGE_LABELS[deal.stage]]
      .filter(Boolean)
      .some((field) => String(field).toLowerCase().includes(q)),
  );
}

// Per-stage count / total / weighted totals in stage order, plus the open
// pipeline (won/lost excluded -- closed money is not pipeline).
export function pipelineTotals(deals) {
  const stages = DEAL_STAGES.map((stage) => {
    const inStage = deals.filter((deal) => deal.stage === stage);
    return {
      stage,
      label: DEAL_STAGE_LABELS[stage],
      count: inStage.length,
      total: inStage.reduce((sum, deal) => sum + (Number(deal.value) || 0), 0),
      weighted: inStage.reduce((sum, deal) => sum + dealWeightedValue(deal), 0),
    };
  });
  const open = stages.filter((entry) => OPEN_DEAL_STAGES.includes(entry.stage));
  return {
    stages,
    openCount: open.reduce((sum, entry) => sum + entry.count, 0),
    openTotal: open.reduce((sum, entry) => sum + entry.total, 0),
    openWeighted: open.reduce((sum, entry) => sum + entry.weighted, 0),
  };
}

export function formatMoney(amount) {
  if (amount === null || amount === undefined || amount === "") return "—";
  const value = Number(amount);
  if (!Number.isFinite(value)) return "—";
  return value.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: value % 1 === 0 ? 0 : 2,
  });
}

// ---------------------------------------------------------------------------
// Slice 3 -- activities / tasks / one timeline.
//
// One table, five types. Logged activities (call/email/meeting/note) carry
// occurred_at; a task carries due_at + completed_at (null = open) instead.
// The DB checks enforce the same pairing. Links to contact/company/deal are
// all optional and an activity may be unlinked; deleting a linked record
// clears the link, history survives (SET NULL, flagged for cross-review).
//
// Last contacted = latest call/email/meeting occurred_at. Notes are not
// contact and tasks are intentions, so neither counts (flagged).
//
// Task buckets, by the caller's local calendar: overdue = open and
// due_at < now; today = open, due later today; upcoming = open, due after
// today; completed = completed_at set (any due date).

export const ACTIVITY_TYPES = ["call", "email", "meeting", "note", "task"];

export const ACTIVITY_TYPE_LABELS = {
  call: "Call",
  email: "Email",
  meeting: "Meeting",
  note: "Note",
  task: "Task",
};

export const CONTACT_ACTIVITY_TYPES = ["call", "email", "meeting"];

function optionalDateTime(body, camel, snake, label, errors, value) {
  if (!(camel in body) && !(snake in body)) return;
  const raw = body[camel] ?? body[snake] ?? null;
  if (raw === null || raw === "") {
    value[snake] = null;
    return;
  }
  const parsed = typeof raw === "string" ? Date.parse(raw) : NaN;
  if (Number.isNaN(parsed)) {
    errors[camel] = `${label} must be a date and time, or blank.`;
  } else {
    value[snake] = new Date(parsed).toISOString();
  }
}

export function validateActivityInput(input, { partial = false } = {}) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};

  if (!partial || "type" in body) {
    const type = body.type ?? "note";
    if (!ACTIVITY_TYPES.includes(type)) {
      errors.type = `Type must be one of: ${ACTIVITY_TYPES.join(", ")}.`;
    } else {
      value.type = type;
    }
  }
  if (!partial || "subject" in body) {
    const subject = trimmed(body.subject);
    if (!subject) errors.subject = "A subject is required.";
    else if (subject.length > 200) errors.subject = "Subject is too long (200 characters max).";
    else value.subject = subject;
  }
  optionalText(body, "body", "body", 4000, "Details", errors, value);
  optionalId(body, "contactId", "contact_id", "Contact", errors, value, partial);
  optionalId(body, "companyId", "company_id", "Company", errors, value, partial);
  optionalId(body, "dealId", "deal_id", "Deal", errors, value, partial);
  optionalDateTime(body, "occurredAt", "occurred_at", "When it happened", errors, value);
  optionalDateTime(body, "dueAt", "due_at", "Due", errors, value);
  if ("completed" in body) {
    if (typeof body.completed !== "boolean") {
      errors.completed = "Completed must be true or false.";
    } else {
      value.completed = body.completed;
    }
  }

  // Cross-field pairing, enforced here when the type is known from the
  // payload (create, or a PATCH that names a type). A PATCH that only moves
  // a date is merged against the stored row by the API, which re-checks.
  const type = value.type;
  if (type === "task") {
    if (value.occurred_at) errors.occurredAt = "A task has a due date, not a happened date.";
    if (!partial && !value.due_at) errors.dueAt = "A task needs a due date.";
  } else if (type) {
    if (value.due_at) errors.dueAt = "Only a task has a due date.";
    if (value.completed) errors.completed = "Only a task can be completed.";
  }

  return { ok: Object.keys(errors).length === 0, errors, value };
}

// The instant a timeline row sorts by: when it happened, else when the
// task is/was due.
export function activityTime(activity) {
  return activity.occurred_at || activity.due_at || activity.created_at || null;
}

// Newest first; ties broken by created_at then id so ordering is stable
// and never depends on input order.
export function sortTimeline(activities) {
  return [...activities].sort((a, b) => {
    const byTime = String(activityTime(b) || "").localeCompare(String(activityTime(a) || ""));
    if (byTime) return byTime;
    const byCreated = String(b.created_at || "").localeCompare(String(a.created_at || ""));
    if (byCreated) return byCreated;
    return String(b.id).localeCompare(String(a.id));
  });
}

// Activities carrying company/contact/deal names (null when unlinked or not
// in the set -- never invented), in timeline order.
export function withActivityLinks(activities, companies, contacts, deals) {
  const companyById = new Map(companies.map((company) => [company.id, company.name]));
  const contactById = new Map(
    contacts.map((contact) => [contact.id, contactDisplayName(contact)]),
  );
  const dealById = new Map(deals.map((deal) => [deal.id, deal.title]));
  return sortTimeline(activities).map((activity) => ({
    ...activity,
    companyName: activity.company_id ? companyById.get(activity.company_id) || null : null,
    contactName: activity.contact_id ? contactById.get(activity.contact_id) || null : null,
    dealTitle: activity.deal_id ? dealById.get(activity.deal_id) || null : null,
  }));
}

export function filterActivities(activities, { contactId, companyId, dealId, query } = {}) {
  let result = activities;
  if (contactId) result = result.filter((activity) => activity.contact_id === contactId);
  if (companyId) result = result.filter((activity) => activity.company_id === companyId);
  if (dealId) result = result.filter((activity) => activity.deal_id === dealId);
  const q = trimmed(query).toLowerCase();
  if (q) {
    result = result.filter((activity) =>
      [
        activity.subject,
        activity.body,
        activity.companyName,
        activity.contactName,
        activity.dealTitle,
        ACTIVITY_TYPE_LABELS[activity.type],
      ]
        .filter(Boolean)
        .some((field) => String(field).toLowerCase().includes(q)),
    );
  }
  return result;
}

// Latest call/email/meeting per linked id, keyed by that id. keyField is
// "contact_id" or "company_id". Notes/tasks never count as contact.
export function lastContactedBy(activities, keyField) {
  const latest = new Map();
  for (const activity of activities) {
    if (!CONTACT_ACTIVITY_TYPES.includes(activity.type)) continue;
    const key = activity[keyField];
    if (!key || !activity.occurred_at) continue;
    const current = latest.get(key);
    if (!current || activity.occurred_at > current) latest.set(key, activity.occurred_at);
  }
  return latest;
}

export function isOpenTask(activity) {
  return activity.type === "task" && !activity.completed_at;
}

export function isOverdueTask(activity, now) {
  return isOpenTask(activity) && activity.due_at && new Date(activity.due_at) < new Date(now);
}

// Overdue / today / upcoming / completed buckets. "Today" is the local
// calendar day of `now` in the caller's timezone; a task due earlier today
// is overdue (due_at < now), not today. Open buckets sort soonest due
// first; completed sorts most recently completed first.
export function taskBuckets(activities, now = new Date()) {
  const nowDate = new Date(now);
  const endOfToday = new Date(nowDate);
  endOfToday.setHours(23, 59, 59, 999);
  const buckets = { overdue: [], today: [], upcoming: [], completed: [] };
  for (const activity of activities) {
    if (activity.type !== "task") continue;
    if (activity.completed_at) {
      buckets.completed.push(activity);
      continue;
    }
    const due = activity.due_at ? new Date(activity.due_at) : null;
    if (!due || Number.isNaN(due.getTime())) continue;
    if (due < nowDate) buckets.overdue.push(activity);
    else if (due <= endOfToday) buckets.today.push(activity);
    else buckets.upcoming.push(activity);
  }
  const byDueAsc = (a, b) => String(a.due_at).localeCompare(String(b.due_at));
  buckets.overdue.sort(byDueAsc);
  buckets.today.sort(byDueAsc);
  buckets.upcoming.sort(byDueAsc);
  buckets.completed.sort((a, b) =>
    String(b.completed_at).localeCompare(String(a.completed_at)));
  return buckets;
}

// ---------------------------------------------------------------------------
// Slice 4 -- tags / CSV import / linkage.
//
// Tags label contacts and companies (scope; not deals). A tag name is
// unique case-insensitively per workspace (DB index + API plain-words
// refusal) -- the one CRM uniqueness, because "CPA" vs "cpa" as separate
// tags is a trap; company names and contact emails stay non-unique.
// Assign/unassign rides the contact/company save: tagIds present = the
// full desired set (replace), absent = leave assignments alone.
//
// Linkage: contact -> rental tenant/vendor/contractor, company -> rental
// vendor/contractor (composite FKs, SET NULL on Rental delete) and company
// -> Cost Tracking company BY NAME (cost rate tables key on company_name
// text and PR #897 is not in this branch; flagged). Jumps use only real
// Rental routes; there is no /forge/cost on this branch, so no cost jump.
//
// CSV import follows the Cost Tracking pattern: inspect (headers +
// suggested mapping, writes nothing) -> mapped preview (every row
// validated, errors/duplicates/warnings in plain words, writes nothing)
// -> confirm (server re-parses and re-validates; client rows never
// trusted). Partial by default: good rows import, error/duplicate rows
// skip and are counted; allOrNothing refuses the whole file on any row
// error (duplicates still skip). Duplicate guard = content fingerprint
// (canonical fields + occurrence index among identical rows in the file,
// SHA-256 by the caller) stored on the row under a partial unique index:
// re-importing the same file/rows skips, two identical rows in one file
// both post, hand-entered rows never collide. A preview row whose email
// (or company name) matches an existing record also carries a "possible
// duplicate" warning -- a warning, not a skip, because two people can
// share an inbox and two firms can share a name.
//
// Unknown company on a contact row: CREATE ON CONFIRM (picked over row
// error; flagged). The preview lists every company that will be created,
// in plain words, before anything writes; created companies get kind
// "other" (or the mapping default kind). Two existing companies sharing
// the name case-insensitively = row error (ambiguous, never guessed).
// A tags column (";" or "|" separated) creates missing tags on confirm
// and assigns them; the preview names them too.

export function validateTagInput(input, { partial = false } = {}) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};
  if (!partial || "name" in body) {
    const name = trimmed(body.name);
    if (!name) errors.name = "A tag name is required.";
    else if (name.length > 60) errors.name = "Tag name is too long (60 characters max).";
    else value.name = name;
  }
  if ("color" in body) {
    const color = trimmed(body.color).toLowerCase();
    if (!color) value.color = null;
    else if (!/^#[0-9a-f]{6}$/.test(color)) {
      errors.color = "Tag color must look like #2563eb, or blank.";
    } else value.color = color;
  }
  return { ok: Object.keys(errors).length === 0, errors, value };
}

// Tags sorted by name, each with contact/company/total assignment counts
// (the delete confirmation states the total).
export function withTagCounts(tags, links) {
  const counts = new Map();
  for (const link of links || []) {
    const entry = counts.get(link.tag_id) || { contactCount: 0, companyCount: 0 };
    if (link.contact_id) entry.contactCount += 1;
    if (link.company_id) entry.companyCount += 1;
    counts.set(link.tag_id, entry);
  }
  return [...(tags || [])]
    .sort((a, b) => byName(a.name, b.name))
    .map((tag) => {
      const entry = counts.get(tag.id) || { contactCount: 0, companyCount: 0 };
      return {
        ...tag,
        contactCount: entry.contactCount,
        companyCount: entry.companyCount,
        assignmentCount: entry.contactCount + entry.companyCount,
      };
    });
}

// Each record carrying its tags [{id, name, color}] sorted by tag name.
// keyField is "contact_id" or "company_id" on the link rows.
export function withTags(records, tags, links, keyField) {
  const tagById = new Map((tags || []).map((tag) => [tag.id, tag]));
  const byRecord = new Map();
  for (const link of links || []) {
    const recordId = link[keyField];
    const tag = tagById.get(link.tag_id);
    if (!recordId || !tag) continue;
    const list = byRecord.get(recordId) || [];
    list.push({ id: tag.id, name: tag.name, color: tag.color || null });
    byRecord.set(recordId, list);
  }
  return (records || []).map((record) => ({
    ...record,
    tags: (byRecord.get(record.id) || []).sort((a, b) => byName(a.name, b.name)),
  }));
}

export function filterByTag(records, tagId) {
  if (!tagId) return records;
  return (records || []).filter((record) =>
    (record.tags || []).some((tag) => tag.id === tagId));
}

// Linkage display names joined from Rental option lists; a link whose
// target is not in the set keeps its id and a null name (never invented).
export function withLinkNames(records, { tenants = [], vendors = [], contractors = [] } = {}) {
  const tenantById = new Map(tenants.map((row) => [row.id, row.display_name || row.name]));
  const vendorById = new Map(vendors.map((row) => [row.id, row.name]));
  const contractorById = new Map(
    contractors.map((row) => [row.id, row.business_name || row.name]));
  return (records || []).map((record) => ({
    ...record,
    rentalTenantName: record.rental_tenant_id
      ? tenantById.get(record.rental_tenant_id) || null : null,
    rentalVendorName: record.rental_vendor_id
      ? vendorById.get(record.rental_vendor_id) || null : null,
    rentalContractorName: record.rental_contractor_id
      ? contractorById.get(record.rental_contractor_id) || null : null,
  }));
}

// Real Rental routes only (RentalApplicationShell sections + the tenant
// record param rentalRecordParam actually resolves). Vendor/contractor
// have no record param, so the jump lands on their section.
export function rentalTenantUrl(tenantId) {
  return tenantId
    ? `/forge/rental?section=tenants&recordType=tenant&recordId=${encodeURIComponent(tenantId)}`
    : null;
}
export function rentalVendorUrl(vendorId) {
  return vendorId ? "/forge/rental?section=vendors" : null;
}
export function rentalContractorUrl(contractorId) {
  return contractorId ? "/forge/rental?section=maintenance" : null;
}

// ---- CSV parsing (RFC 4180) ----------------------------------------------
// Same parser shape as Cost Tracking import (quoted fields, embedded
// commas/newlines, "" escapes, CRLF, BOM, comma/semicolon/tab detected
// from the header line). Duplicated until #897 merges and the two can
// share one module -- flagged for cross-review.

export function detectCsvDelimiter(text) {
  const firstLine = String(text || "").replace(/^﻿/, "").split(/\r\n|\r|\n/, 1)[0] || "";
  const counts = { ",": 0, ";": 0, "\t": 0 };
  let inQuotes = false;
  for (const char of firstLine) {
    if (char === '"') inQuotes = !inQuotes;
    else if (!inQuotes && char in counts) counts[char] += 1;
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
}

export function parseCsv(text) {
  const source = String(text ?? "").replace(/^﻿/, "");
  const delimiter = detectCsvDelimiter(source);
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (inQuotes) {
      if (char === '"') {
        if (source[i + 1] === '"') { field += '"'; i += 1; }
        else inQuotes = false;
      } else field += char;
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === delimiter) {
      row.push(field); field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[i + 1] === "\n") i += 1;
      row.push(field); field = "";
      rows.push(row); row = [];
    } else field += char;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return csvRowsToTable(rows);
}

// First non-blank row is the header; blank rows drop; duplicate/blank
// headers get a positional suffix so mapping stays unambiguous.
export function csvRowsToTable(rawRows) {
  const nonBlank = (rawRows || []).filter(
    (row) => Array.isArray(row)
      && row.some((cell) => cell !== null && cell !== undefined && String(cell).trim() !== ""),
  );
  if (!nonBlank.length) return { headers: [], rows: [] };
  const seen = new Map();
  const headers = nonBlank[0].map((cell, index) => {
    let header = trimmed(String(cell ?? "")) || `Column ${index + 1}`;
    const count = (seen.get(header.toLowerCase()) || 0) + 1;
    seen.set(header.toLowerCase(), count);
    if (count > 1) header = `${header} (${count})`;
    return header;
  });
  const rows = nonBlank.slice(1).map((cells) => {
    const row = {};
    headers.forEach((header, index) => { row[header] = cells[index] ?? null; });
    return row;
  });
  return { headers, rows };
}

export function parseImportTagNames(raw) {
  const seen = new Map();
  for (const part of String(raw ?? "").split(/[;|]/)) {
    const name = part.trim();
    if (name && !seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name);
  }
  return [...seen.values()];
}

// ---- Import fields / mapping ----------------------------------------------

export const CRM_IMPORT_TARGETS = ["contacts", "companies"];

export const CRM_IMPORT_FIELDS = {
  contacts: [
    { key: "firstName", label: "First name", required: true, aliases: ["first name", "firstname", "first", "given name"] },
    { key: "lastName", label: "Last name", required: false, aliases: ["last name", "lastname", "last", "surname", "family name"] },
    { key: "fullName", label: "Full name (split into first/last)", required: false, aliases: ["name", "full name", "contact", "contact name", "person"] },
    { key: "title", label: "Title", required: false, aliases: ["title", "job title", "role", "position"] },
    { key: "email", label: "Email", required: false, aliases: ["email", "e mail", "email address", "mail"] },
    { key: "phone", label: "Phone", required: false, aliases: ["phone", "phone number", "mobile", "cell", "telephone"] },
    { key: "relationship", label: "Relationship", required: false, aliases: ["relationship", "type", "category", "contact type"] },
    { key: "company", label: "Company", required: false, aliases: ["company", "company name", "firm", "organization", "organisation", "business", "employer"] },
    { key: "tags", label: "Tags (; separated)", required: false, aliases: ["tags", "tag", "labels", "label"] },
    { key: "notes", label: "Notes", required: false, aliases: ["notes", "note", "comment", "comments", "details"] },
  ],
  companies: [
    { key: "name", label: "Company name", required: true, aliases: ["name", "company", "company name", "firm", "organization", "organisation", "business"] },
    { key: "kind", label: "Kind", required: false, aliases: ["kind", "type", "category", "company type"] },
    { key: "website", label: "Website", required: false, aliases: ["website", "web", "url", "site", "homepage"] },
    { key: "email", label: "Email", required: false, aliases: ["email", "e mail", "email address", "mail"] },
    { key: "phone", label: "Phone", required: false, aliases: ["phone", "phone number", "mobile", "telephone"] },
    { key: "city", label: "City", required: false, aliases: ["city", "town"] },
    { key: "state", label: "State", required: false, aliases: ["state", "province", "st"] },
    { key: "tags", label: "Tags (; separated)", required: false, aliases: ["tags", "tag", "labels", "label"] },
    { key: "notes", label: "Notes", required: false, aliases: ["notes", "note", "comment", "comments", "details"] },
  ],
};

function normalizeHeader(value) {
  return trimmed(String(value ?? "")).toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
}

// Auto-suggested column map from common address-book headers. Each file
// header is claimed by at most one field; firstName/fullName never both
// claim (a lone "Name" column goes to fullName for contacts).
export function suggestCrmColumnMap(target, headers) {
  const fields = CRM_IMPORT_FIELDS[target] || [];
  const byNormalized = new Map((headers || []).map((header) => [normalizeHeader(header), header]));
  const claimed = new Set();
  const map = {};
  for (const field of fields) {
    for (const alias of field.aliases) {
      const header = byNormalized.get(alias);
      if (header && !claimed.has(header)) {
        map[field.key] = header;
        claimed.add(header);
        break;
      }
    }
  }
  return map;
}

export function validateCrmColumnMap(target, columnMap, headers) {
  const errors = {};
  const fields = CRM_IMPORT_FIELDS[target];
  if (!fields) return { ok: false, errors: { target: "Import target must be contacts or companies." } };
  const fieldKeys = new Set(fields.map((field) => field.key));
  const headerSet = new Set(headers || []);
  const map = columnMap && typeof columnMap === "object" ? columnMap : {};
  for (const [field, header] of Object.entries(map)) {
    if (!fieldKeys.has(field)) errors[field] = `Unknown import field "${field}".`;
    else if (header && !headerSet.has(header)) {
      errors[field] = `Column "${header}" is not in this file.`;
    }
  }
  if (target === "contacts") {
    if (!map.firstName && !map.fullName) {
      errors.firstName = "Map a file column to First name (or Full name) before importing.";
    }
  } else if (!map.name) {
    errors.name = "Map a file column to Company name before importing.";
  }
  return { ok: Object.keys(errors).length === 0, errors };
}

// Enum cell -> value: accepts the stored value or its label, any case,
// spaces/underscores interchangeable ("CPA firm", "cpa_firm", "CPA Firm").
function parseEnumCell(raw, values, labels) {
  const text = normalizeHeader(raw).replace(/\s+/g, "_");
  if (!text) return { ok: true, value: null };
  for (const value of values) {
    if (text === value) return { ok: true, value };
    if (normalizeHeader(labels[value]).replace(/\s+/g, "_") === text) {
      return { ok: true, value };
    }
  }
  return { ok: false, value: null };
}

function cellText(row, columnMap, key) {
  const header = columnMap ? columnMap[key] : null;
  if (!header) return "";
  return trimmed(String(row[header] ?? ""));
}

// Canonical fingerprint content for one validated row. The caller appends
// the occurrence index among identical rows and hashes (SHA-256). Company
// participates by normalized NAME, not id, so a company created on the
// first import and found on the second still reproduces the fingerprint.
export function crmImportFingerprintContent(target, value) {
  const norm = (field) => trimmed(String(value[field] ?? "")).toLowerCase();
  if (target === "companies") {
    return ["companies", norm("name"), norm("kind"), norm("website"), norm("email"),
      norm("phone"), norm("city"), norm("state"), norm("notes")].join("|");
  }
  return ["contacts", norm("first_name"), norm("last_name"), norm("title"),
    norm("email"), norm("phone"), norm("relationship"),
    norm("company_name"), norm("notes")].join("|");
}

// Validate every row of a mapped table. Pure: existing records, companies,
// tags, and already-imported fingerprints come in as data.
//   existing:        contacts or companies already in the workspace
//   companies:       all companies (contact target: company resolution)
//   existingTags:    all tags (names that will not need creating)
//   importedFingerprints: Set of stored fingerprint hashes
//   hashContent:     (content, occurrence) -> fingerprint string
//   defaults:        { relationship } contacts / { kind } companies /
//                    { companyKind } for companies created on confirm
// Returns rows [{rowNumber, value, tagNames, errors, warnings, duplicate,
// fingerprint, companyName, createsCompany}], companiesToCreate,
// tagsToCreate, and counts. value is insert-shaped (snake_case) minus
// company_id, which confirm resolves (existing id or newly created).
export function previewCrmImport(target, table, columnMap, {
  existing = [],
  companies = [],
  existingTags = [],
  importedFingerprints = new Set(),
  hashContent = (content, occurrence) => `${content}#${occurrence}`,
  defaults = {},
} = {}) {
  const rows = [];
  const companiesByName = new Map();
  for (const company of companies) {
    const key = trimmed(company.name).toLowerCase();
    const list = companiesByName.get(key) || [];
    list.push(company);
    companiesByName.set(key, list);
  }
  const existingTagNames = new Set(
    existingTags.map((tag) => trimmed(tag.name).toLowerCase()));
  const existingEmails = new Set(
    existing.map((row) => trimmed(row.email).toLowerCase()).filter(Boolean));
  const existingCompanyNames = new Set(
    existing.map((row) => trimmed(row.name).toLowerCase()).filter(Boolean));
  const companiesToCreate = new Map();
  const tagsToCreate = new Map();
  const occurrenceByContent = new Map();

  (table.rows || []).forEach((row, index) => {
    const errors = [];
    const warnings = [];
    let value = null;
    let companyName = null;
    let createsCompany = false;

    if (target === "companies") {
      const kindCell = parseEnumCell(cellText(row, columnMap, "kind"), COMPANY_KINDS, COMPANY_KIND_LABELS);
      if (!kindCell.ok) {
        errors.push(`Kind "${cellText(row, columnMap, "kind")}" is not one of: ${Object.values(COMPANY_KIND_LABELS).join(", ")}.`);
      }
      const checked = validateCompanyInput({
        name: cellText(row, columnMap, "name"),
        kind: kindCell.value || defaults.kind || "other",
        website: cellText(row, columnMap, "website"),
        email: cellText(row, columnMap, "email"),
        phone: cellText(row, columnMap, "phone"),
        city: cellText(row, columnMap, "city"),
        state: cellText(row, columnMap, "state"),
        notes: cellText(row, columnMap, "notes"),
      });
      if (!checked.ok) errors.push(...Object.values(checked.errors));
      else value = checked.value;
      if (value && value.email && existingEmails.has(value.email)) {
        warnings.push("Possible duplicate: a company with this email already exists.");
      }
      if (value && existingCompanyNames.has(value.name.toLowerCase())) {
        warnings.push("Possible duplicate: a company with this name already exists.");
      }
    } else {
      let firstName = cellText(row, columnMap, "firstName");
      let lastName = cellText(row, columnMap, "lastName");
      if (!firstName && columnMap.fullName) {
        const parts = cellText(row, columnMap, "fullName").split(/\s+/).filter(Boolean);
        firstName = parts[0] || "";
        if (!lastName) lastName = parts.slice(1).join(" ");
      }
      const relationshipCell = parseEnumCell(
        cellText(row, columnMap, "relationship"), CONTACT_RELATIONSHIPS, CONTACT_RELATIONSHIP_LABELS);
      if (!relationshipCell.ok) {
        errors.push(`Relationship "${cellText(row, columnMap, "relationship")}" is not one of: ${Object.values(CONTACT_RELATIONSHIP_LABELS).join(", ")}.`);
      }
      const checked = validateContactInput({
        firstName,
        lastName,
        title: cellText(row, columnMap, "title"),
        email: cellText(row, columnMap, "email"),
        phone: cellText(row, columnMap, "phone"),
        relationship: relationshipCell.value || defaults.relationship || "other",
        notes: cellText(row, columnMap, "notes"),
      });
      if (!checked.ok) errors.push(...Object.values(checked.errors));
      else value = checked.value;

      companyName = cellText(row, columnMap, "company") || null;
      if (value && companyName) {
        const matches = companiesByName.get(companyName.toLowerCase()) || [];
        if (matches.length > 1) {
          errors.push(`Company "${companyName}" matches ${matches.length} existing companies; rename one or import without the company column.`);
          value = null;
        } else if (matches.length === 0) {
          createsCompany = true;
          if (!companiesToCreate.has(companyName.toLowerCase())) {
            companiesToCreate.set(companyName.toLowerCase(), companyName);
          }
        }
      }
      if (value && value.email && existingEmails.has(value.email)) {
        warnings.push("Possible duplicate: a contact with this email already exists.");
      }
    }

    const tagNames = parseImportTagNames(cellText(row, columnMap, "tags"));
    for (const tagName of tagNames) {
      if (tagName.length > 60) {
        errors.push(`Tag "${tagName}" is too long (60 characters max).`);
      } else if (!existingTagNames.has(tagName.toLowerCase())
        && !tagsToCreate.has(tagName.toLowerCase())) {
        tagsToCreate.set(tagName.toLowerCase(), tagName);
      }
    }
    if (errors.length) value = null;

    let fingerprint = null;
    let duplicate = false;
    if (value) {
      const content = crmImportFingerprintContent(target, { ...value, company_name: companyName });
      const occurrence = occurrenceByContent.get(content) || 0;
      occurrenceByContent.set(content, occurrence + 1);
      fingerprint = hashContent(content, occurrence);
      duplicate = importedFingerprints.has(fingerprint);
    }

    rows.push({
      rowNumber: index + 2, // header is row 1
      value,
      tagNames,
      errors,
      warnings,
      duplicate,
      fingerprint,
      companyName,
      createsCompany,
    });
  });

  // Only rows that will actually post create companies/tags -- an error
  // or duplicate row must not leave an empty company/tag behind.
  const posting = rows.filter((row) => row.value && !row.duplicate);
  const postingCompanyKeys = new Set(
    posting.filter((row) => row.createsCompany)
      .map((row) => row.companyName.toLowerCase()));
  const postingTagKeys = new Set(
    posting.flatMap((row) => row.tagNames.map((name) => name.toLowerCase())));
  return {
    rows,
    companiesToCreate: [...companiesToCreate.entries()]
      .filter(([key]) => postingCompanyKeys.has(key))
      .map(([, name]) => name),
    tagsToCreate: [...tagsToCreate.entries()]
      .filter(([key]) => postingTagKeys.has(key))
      .map(([, name]) => name),
    counts: {
      rowCount: rows.length,
      importable: rows.filter((row) => row.value && !row.duplicate).length,
      errors: rows.filter((row) => row.errors.length).length,
      duplicates: rows.filter((row) => row.duplicate).length,
      warnings: rows.filter((row) => row.warnings.length).length,
    },
  };
}
