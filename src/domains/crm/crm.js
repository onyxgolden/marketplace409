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

  return { ok: Object.keys(errors).length === 0, errors, value };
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

  return { ok: Object.keys(errors).length === 0, errors, value };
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
