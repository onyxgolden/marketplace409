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
