// FORGE Cost Tracking -- cost transaction domain logic (pure, no I/O).
//
// A transaction is one actual-cost entry: project + cost code required, work
// package optional, date, amount (negative = credit/correction), optional
// quantity and man-hours, vendor, PO/commitment ref, comment, tags, and
// attachment metadata. Rows come from cost_transactions (owner-scoped by
// RLS); the API routes share this one definition of validity.

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

function pick(body, camel, snake) {
  if (camel in body) return { present: true, value: body[camel] };
  if (snake in body) return { present: true, value: body[snake] };
  return { present: false, value: undefined };
}

function requiredId(body, camel, snake, label, errors, value) {
  const { value: raw } = pick(body, camel, snake);
  const id = trimmed(raw);
  if (!id) errors[camel] = `${label} is required.`;
  else value[snake] = id;
}

function optionalId(body, camel, snake, label, errors, value, partial) {
  const { present, value: raw } = pick(body, camel, snake);
  if (!present) {
    if (!partial) value[snake] = null;
    return;
  }
  if (raw === null || raw === "") {
    value[snake] = null;
    return;
  }
  const id = trimmed(raw);
  if (!id) errors[camel] = `${label} must be a record or none.`;
  else value[snake] = id;
}

function finiteNumber(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const number = Number(raw);
  return Number.isFinite(number) ? number : NaN;
}

function optionalNonNegative(body, camel, snake, label, errors, value, partial) {
  const { present, value: raw } = pick(body, camel, snake);
  if (!present) {
    if (!partial) value[snake] = null;
    return;
  }
  const number = finiteNumber(raw);
  if (number === null) value[snake] = null;
  else if (Number.isNaN(number) || number < 0) errors[camel] = `${label} must be zero or more.`;
  else value[snake] = number;
}

function optionalText(body, camel, snake, maxLength, label, errors, value, partial) {
  const { present, value: raw } = pick(body, camel, snake);
  if (!present) {
    if (!partial) value[snake] = null;
    return;
  }
  const text = trimmed(raw);
  if (text.length > maxLength) errors[camel] = `${label} is too long (${maxLength} characters max).`;
  else value[snake] = text || null;
}

export function isValidTxnDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

// Validate a create/edit payload. Returns { ok, errors, value } where value
// is the normalized snake_case field set (only fields present in the input
// when partial=true, for PATCH). Unknown fields are ignored.
export function validateCostTransactionInput(input, { partial = false } = {}) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};

  if (!partial || "projectId" in body || "project_id" in body) {
    requiredId(body, "projectId", "project_id", "A project", errors, value);
  }
  if (!partial || "costCodeId" in body || "cost_code_id" in body) {
    requiredId(body, "costCodeId", "cost_code_id", "A cost code", errors, value);
  }
  optionalId(body, "workPackageId", "work_package_id", "Work package", errors, value, partial);

  if (!partial || "txnDate" in body || "txn_date" in body) {
    const { value: raw } = pick(body, "txnDate", "txn_date");
    const date = trimmed(raw);
    if (!date) errors.txnDate = "A date is required.";
    else if (!isValidTxnDate(date)) errors.txnDate = "Date must be a real date (YYYY-MM-DD).";
    else value.txn_date = date;
  }

  if (!partial || "amount" in body) {
    const amount = finiteNumber(body.amount);
    if (amount === null) errors.amount = "An amount is required.";
    else if (Number.isNaN(amount)) errors.amount = "Amount must be a number.";
    else value.amount = amount;
  }

  optionalNonNegative(body, "quantity", "quantity", "Quantity", errors, value, partial);
  optionalNonNegative(body, "manHours", "man_hours", "Man-hours", errors, value, partial);
  optionalText(body, "vendor", "vendor", 200, "Vendor", errors, value, partial);
  optionalText(body, "poRef", "po_ref", 100, "PO / commitment ref", errors, value, partial);
  optionalText(body, "comment", "comment", 2000, "Comment", errors, value, partial);

  if ("tags" in body) {
    if (!Array.isArray(body.tags)) {
      errors.tags = "Tags must be a list.";
    } else {
      const tags = [...new Set(body.tags.map((tag) => trimmed(tag)).filter(Boolean))];
      if (tags.length > 20) errors.tags = "Too many tags (20 max).";
      else if (tags.some((tag) => tag.length > 64)) errors.tags = "Each tag is 64 characters max.";
      else value.tags = tags;
    }
  } else if (!partial) {
    value.tags = [];
  }

  if ("attachments" in body) {
    if (!Array.isArray(body.attachments)) {
      errors.attachments = "Attachments must be a list.";
    } else if (body.attachments.length > 20) {
      errors.attachments = "Too many attachments (20 max).";
    } else {
      const attachments = [];
      for (const entry of body.attachments) {
        const name = trimmed(entry && entry.name);
        if (!name) {
          errors.attachments = "Each attachment needs a name.";
          break;
        }
        const attachment = { name };
        const url = trimmed(entry && entry.url);
        if (url) attachment.url = url;
        attachments.push(attachment);
      }
      if (!errors.attachments) value.attachments = attachments;
    }
  } else if (!partial) {
    value.attachments = [];
  }

  return { ok: Object.keys(errors).length === 0, errors, value };
}
