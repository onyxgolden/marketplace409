// FORGE Publishing slice 3 -- free members domain (pure, no I/O).
//
// Design reference: Ghost (MIT) member shape; no code copied. A member is
// an email on one workspace's list. Reading members-only posts needs a
// signed-in FORGE account whose CONFIRMED email matches the member row
// (or a member row already bound to that auth user) -- the database RPC
// publishing_member_bundle enforces it, and filterMemberPosts re-checks
// here so either layer alone stops a leak. Paid visibility stays hidden
// for everyone until slice 5 (money lane, Jason's word). No email is
// sent in this slice; unsubscribed_at / suppression fields are stored
// ready for slice 4 and already revoke members-only reading.

// Statuses an owner may set by hand. "paid" exists from slice 5 but
// is set only by the Stripe webhook projection -- hand-setting it
// would grant paid access with no subscription behind it.
export const MEMBER_STATUSES = ["free", "comped"];
export const MEMBER_STATUS_LABELS = {
  free: "Free member",
  comped: "Comped member",
  paid: "Paid member",
};
export const MEMBER_SOURCES = ["manual", "signup", "import"];
export const MEMBER_SOURCE_LABELS = {
  manual: "Added by hand",
  signup: "Signed up",
  import: "Imported",
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function normalizeMemberEmail(value) {
  return trimmed(value).toLowerCase();
}

export function isSignupGateEnabled(env = process.env) {
  return env?.FORGE_PUBLISHING_SIGNUP_ENABLED === "true";
}

// Validate a member create (partial=false) or PATCH (partial=true).
// Email is stored lowercased (unique per workspace). Suppression pairing
// is resolved here against `existing`: a reason stamps suppressed_at,
// clearing the reason clears suppressed_at, so the DB check
// (reason requires suppressed_at) can never be tripped by the API.
export function validateMemberInput(body = {}, { partial = false, existing = null, now = new Date() } = {}) {
  const errors = {};
  const value = {};

  if (!partial || "email" in body) {
    const email = normalizeMemberEmail(body.email);
    if (!email) errors.email = "Give the member an email address.";
    else if (!EMAIL_PATTERN.test(email) || email.length > 254) {
      errors.email = "That email does not look right.";
    } else value.email = email;
  }
  if ("name" in body) {
    const name = trimmed(body.name);
    if (name.length > 120) errors.name = "Name is too long (120 characters max).";
    else value.name = name || null;
  } else if (!partial) value.name = null;

  if (!partial || "status" in body) {
    const status = trimmed(body.status) || "free";
    if (status === "paid") {
      errors.status = "Paid status comes from a Stripe subscription — use free or comped here.";
    } else if (!MEMBER_STATUSES.includes(status)) {
      errors.status = "Status must be free or comped.";
    } else value.status = status;
  }
  if ("source" in body) {
    const source = trimmed(body.source);
    if (!MEMBER_SOURCES.includes(source)) {
      errors.source = "Source must be manual, signup, or import.";
    } else value.source = source;
  } else if (!partial) value.source = "manual";

  if ("notes" in body) {
    const notes = trimmed(body.notes);
    if (notes.length > 1000) errors.notes = "Notes are too long (1,000 characters max).";
    else value.notes = notes || null;
  } else if (!partial) value.notes = null;

  if ("crmContactId" in body || "crm_contact_id" in body) {
    const contactId = trimmed(body.crmContactId ?? body.crm_contact_id);
    if (contactId.length > 200) errors.crmContactId = "That CRM contact link is too long.";
    else value.crm_contact_id = contactId || null;
  } else if (!partial) value.crm_contact_id = null;

  if ("authUserId" in body || "auth_user_id" in body) {
    const authUserId = trimmed(body.authUserId ?? body.auth_user_id);
    if (authUserId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(authUserId)) {
      errors.authUserId = "That sign-in link does not look like a user id.";
    } else value.auth_user_id = authUserId || null;
  }

  for (const [camel, snake, label] of [
    ["subscribedAt", "subscribed_at", "Subscribed date"],
    ["unsubscribedAt", "unsubscribed_at", "Unsubscribed date"],
  ]) {
    if (camel in body || snake in body) {
      const raw = body[camel] ?? body[snake];
      if (!raw) {
        if (snake === "subscribed_at") errors[camel] = "Give the subscribed date, or leave it alone.";
        else value[snake] = null;
      } else {
        const parsed = new Date(raw);
        if (Number.isNaN(parsed.getTime())) errors[camel] = `That ${label.toLowerCase()} is not a real date.`;
        else value[snake] = parsed.toISOString();
      }
    }
  }
  if (!partial && !("subscribed_at" in value) && !errors.subscribedAt) {
    value.subscribed_at = now.toISOString();
  }
  if (!partial && !("unsubscribed_at" in value)) value.unsubscribed_at = null;

  if ("suppressionReason" in body || "suppression_reason" in body) {
    const reason = trimmed(body.suppressionReason ?? body.suppression_reason);
    if (reason.length > 500) {
      errors.suppressionReason = "Suppression reason is too long (500 characters max).";
    } else if (reason) {
      value.suppression_reason = reason;
      value.suppressed_at = existing?.suppressed_at
        ? new Date(existing.suppressed_at).toISOString()
        : now.toISOString();
    } else {
      value.suppression_reason = null;
      value.suppressed_at = null;
    }
  } else if (!partial) {
    value.suppression_reason = null;
    value.suppressed_at = null;
  }

  return { ok: Object.keys(errors).length === 0, errors, value };
}

// Public signup input. `website` is the honeypot: real people never see
// or fill it, bots do. A filled honeypot is not an error the caller
// shows -- the route pretends success and writes nothing.
// Consent is explicit (#914): joining requires consent === true (the
// form checkbox agreeing to member email). Joining does NOT verify
// the inbox -- no verification email is sent by signup, and
// members-only reading still requires a signed-in account whose
// confirmed email matches. The form and the thanks message say so
// in plain words before any mail exists.
export function validateSignupInput(body = {}) {
  const honeypot = trimmed(body.website) !== "" || trimmed(body.company) !== "";
  const errors = {};
  const email = normalizeMemberEmail(body.email);
  if (!email) errors.email = "Give your email address to join.";
  else if (!EMAIL_PATTERN.test(email) || email.length > 254) {
    errors.email = "That email does not look right.";
  }
  const name = trimmed(body.name);
  if (name.length > 120) errors.name = "Name is too long (120 characters max).";
  if (body.consent !== true) {
    errors.consent = "Tick the box to agree to member email before joining.";
  }
  return {
    ok: Object.keys(errors).length === 0,
    errors,
    honeypot,
    value: { email, name: name || null, consent: body.consent === true },
  };
}

// The members visibility rule, mirrored in SQL: published + due, and
// visibility public for anyone, members only for a proven member,
// paid only when memberHasPaidAccess (paidTiers.js) says yes --
// comped, or paid with a live subscription. Draft/scheduled/future
// stay hidden.
export function isMemberVisible(
  post, { isMember = false, hasPaidAccess = false } = {}, now = new Date(),
) {
  if (!post || post.status !== "published" || !post.published_at) return false;
  const publishedAt = new Date(post.published_at).getTime();
  if (!Number.isFinite(publishedAt) || publishedAt > now.getTime()) return false;
  if (post.visibility === "public") return true;
  if (post.visibility === "members") return Boolean(isMember);
  if (post.visibility === "paid") return Boolean(isMember && hasPaidAccess);
  return false;
}

export function filterMemberPosts(
  posts, { isMember = false, hasPaidAccess = false } = {}, now = new Date(),
) {
  return (posts || [])
    .filter((post) => isMemberVisible(post, { isMember, hasPaidAccess }, now))
    .sort((a, b) => String(b.published_at).localeCompare(String(a.published_at)));
}

export function memberStateLabel(member) {
  if (member?.suppressed_at) return "Suppressed — no email, no members-only reading";
  if (member?.unsubscribed_at) return "Unsubscribed — no members-only reading";
  return MEMBER_STATUS_LABELS[member?.status] || "Free member";
}

export function memberCounts(members) {
  const rows = members || [];
  return {
    total: rows.length,
    free: rows.filter((row) => row.status === "free").length,
    comped: rows.filter((row) => row.status === "comped").length,
    paid: rows.filter((row) => row.status === "paid").length,
    unsubscribed: rows.filter((row) => row.unsubscribed_at).length,
    suppressed: rows.filter((row) => row.suppressed_at).length,
    crmLinked: rows.filter((row) => row.crm_contact_id).length,
  };
}

// ---- CSV member import (CRM import pattern) -------------------------------

export const MEMBER_IMPORT_FIELDS = [
  { key: "email", label: "Email", required: true, aliases: ["email", "e mail", "email address", "mail", "member email"] },
  { key: "name", label: "Name", required: false, aliases: ["name", "full name", "member", "member name", "contact"] },
  { key: "status", label: "Status (free/comped)", required: false, aliases: ["status", "tier", "type", "membership"] },
  { key: "notes", label: "Notes", required: false, aliases: ["notes", "note", "comment", "comments", "details"] },
];

function normalizeHeader(value) {
  return trimmed(String(value ?? "")).toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
}

export function suggestMemberColumnMap(headers) {
  const byNormalized = new Map((headers || []).map((header) => [normalizeHeader(header), header]));
  const claimed = new Set();
  const map = {};
  for (const field of MEMBER_IMPORT_FIELDS) {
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

export function validateMemberColumnMap(columnMap, headers) {
  const errors = {};
  const fieldKeys = new Set(MEMBER_IMPORT_FIELDS.map((field) => field.key));
  const headerSet = new Set(headers || []);
  const map = columnMap && typeof columnMap === "object" ? columnMap : {};
  for (const [field, header] of Object.entries(map)) {
    if (!fieldKeys.has(field)) errors[field] = `Unknown import field "${field}".`;
    else if (header && !headerSet.has(header)) {
      errors[field] = `Column "${header}" is not in this file.`;
    }
  }
  if (!map.email) errors.email = "Map a file column to Email before importing.";
  return { ok: Object.keys(errors).length === 0, errors };
}

function cellText(row, columnMap, key) {
  const header = columnMap ? columnMap[key] : null;
  if (!header) return "";
  return trimmed(String(row[header] ?? ""));
}

// Canonical fingerprint content for one validated row; the caller
// appends the occurrence index among identical rows and hashes.
export function memberImportFingerprintContent(value) {
  const norm = (field) => trimmed(String(value[field] ?? "")).toLowerCase();
  return ["members", norm("email"), norm("name"), norm("status"), norm("notes")].join("|");
}

// Validate every row of a mapped table. Pure: existing members and
// already-imported fingerprints come in as data. A row whose email is
// already a member (or repeats earlier in the file) is a duplicate
// skip -- email is unique per workspace, so it could never insert.
// A row whose fingerprint was imported before is also a duplicate skip.
export function previewMemberImport(table, columnMap, {
  existing = [],
  importedFingerprints = new Set(),
  hashContent = (content, occurrence) => `${content}#${occurrence}`,
} = {}) {
  const existingEmails = new Set(
    existing.map((row) => normalizeMemberEmail(row.email)).filter(Boolean));
  const seenInFile = new Set();
  const occurrenceByContent = new Map();
  const rows = (table.rows || []).map((row, index) => {
    const errors = [];
    const warnings = [];
    let value = null;
    const statusCell = normalizeHeader(cellText(row, columnMap, "status"));
    let status = "free";
    if (statusCell) {
      const match = MEMBER_STATUSES.find(
        (candidate) => candidate === statusCell
          || normalizeHeader(MEMBER_STATUS_LABELS[candidate]) === statusCell);
      if (statusCell === "paid" || statusCell === "paid member") {
        errors.push("Paid status comes from a Stripe subscription — import as free or comped.");
      } else if (!match) {
        errors.push(`Status "${cellText(row, columnMap, "status")}" is not free or comped.`);
      } else status = match;
    }
    const checked = validateMemberInput({
      email: cellText(row, columnMap, "email"),
      name: cellText(row, columnMap, "name"),
      status,
      source: "import",
      notes: cellText(row, columnMap, "notes"),
    });
    if (!checked.ok) errors.push(...Object.values(checked.errors));
    else if (!errors.length) {
      const { subscribed_at, unsubscribed_at, suppression_reason, suppressed_at, crm_contact_id, ...rest } = checked.value;
      value = rest;
    }
    let fingerprint = null;
    let duplicate = false;
    if (value) {
      const content = memberImportFingerprintContent(value);
      const occurrence = occurrenceByContent.get(content) || 0;
      occurrenceByContent.set(content, occurrence + 1);
      fingerprint = hashContent(content, occurrence);
      if (importedFingerprints.has(fingerprint)) {
        duplicate = true;
        warnings.push("Already imported before — will skip.");
      } else if (existingEmails.has(value.email)) {
        duplicate = true;
        warnings.push("Already a member with this email — will skip.");
      } else if (seenInFile.has(value.email)) {
        duplicate = true;
        warnings.push("This email appears earlier in the file — will skip.");
      }
      seenInFile.add(value.email);
    }
    return { rowNumber: index + 2, value, errors, warnings, duplicate, fingerprint };
  });
  return {
    rows,
    counts: {
      rowCount: rows.length,
      importable: rows.filter((row) => row.value && !row.duplicate).length,
      errors: rows.filter((row) => row.errors.length).length,
      duplicates: rows.filter((row) => row.duplicate).length,
      warnings: rows.filter((row) => row.warnings.length).length,
    },
  };
}
