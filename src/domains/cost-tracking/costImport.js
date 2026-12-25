// FORGE Cost Tracking -- CSV/Excel import domain logic (pure, no I/O).
//
// Slice-1 import target is cost transactions (scope Dec 23: "CSV/Excel
// import with column mapping + saved mapping presets"). The flow is
// preview-then-confirm: parse the file, map file columns to transaction
// fields (a saved mapping preset per company/source, editable incl.
// delete), show every row with its validation errors, and write nothing
// until the user confirms. Confirm re-parses server-side; client rows
// are never trusted.
//
// Partial-import rule (flagged for cross-review): by default good rows
// import and bad/duplicate rows are skipped and reported -- one bad
// line in a 500-row billing file should not block the other 499. The
// caller may pass allOrNothing to refuse the whole file when any row
// has an error (duplicates still just skip; they are not errors).
//
// Duplicate protection: every imported row carries a content
// fingerprint (canonical field string + occurrence index among
// identical rows in the same file, hashed by the caller with SHA-256)
// stored on cost_transactions.import_row_fingerprint under a partial
// unique index. Re-importing the same file -- or the same rows in a
// different file -- reproduces the same fingerprints and skips instead
// of double-posting. Two genuinely identical charges in one file both
// import (occurrence 0 and 1). Editing a row's amount/vendor/date
// changes its fingerprint, so a corrected re-import posts as new --
// the old row must be deleted by hand (flagged for cross-review).
//
// Cost codes resolve by code, or by path ("01 > 01-100" / "01/01-100",
// ancestry verified). Unknown codes are row errors, never silently
// created. Projects resolve by id, project code, or exact name;
// work packages by id or code. Ambiguous matches are row errors.

import { isValidTxnDate } from "./costTransactions";

export const IMPORT_TARGET = "transactions";

// Mappable transaction fields. required = must be mapped (or supplied
// by a default) before a preview can run.
export const IMPORT_FIELDS = [
  { key: "txnDate", label: "Date", required: true, aliases: ["date", "txn date", "transaction date", "posting date", "invoice date", "cost date"] },
  { key: "amount", label: "Amount", required: true, aliases: ["amount", "cost", "total", "billed amount", "actual cost", "extended amount", "value"] },
  { key: "costCode", label: "Cost code", required: true, aliases: ["cost code", "code", "costcode", "account", "account code", "wbs", "cost account"] },
  { key: "project", label: "Project", required: false, aliases: ["project", "project code", "job", "job code", "project name"] },
  { key: "workPackage", label: "Work package", required: false, aliases: ["work package", "workpackage", "wp", "package", "work package code"] },
  { key: "vendor", label: "Vendor", required: false, aliases: ["vendor", "supplier", "company", "contractor", "payee"] },
  { key: "poRef", label: "PO / commitment ref", required: false, aliases: ["po", "po ref", "po number", "purchase order", "commitment", "invoice", "invoice number", "invoice ref"] },
  { key: "comment", label: "Comment", required: false, aliases: ["comment", "description", "memo", "notes", "note", "details"] },
  { key: "quantity", label: "Quantity", required: false, aliases: ["quantity", "qty", "units"] },
  { key: "manHours", label: "Man-hours", required: false, aliases: ["man-hours", "man hours", "manhours", "hours", "labor hours"] },
  { key: "tags", label: "Tags", required: false, aliases: ["tags", "tag", "area", "discipline"] },
];
const FIELD_KEYS = new Set(IMPORT_FIELDS.map((field) => field.key));

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeHeader(value) {
  return trimmed(String(value ?? "")).toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
}

// ---- CSV parsing (RFC 4180) ----------------------------------------------
// Handles quoted fields, embedded commas/newlines, "" escapes, CRLF,
// a UTF-8 BOM, and comma/semicolon/tab delimiters (detected from the
// header line; billing exports from European locales use semicolons).
export function detectDelimiter(text) {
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
  const delimiter = detectDelimiter(source);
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
  return rowsToTable(rows);
}

// Shared table shape for CSV and XLSX: first non-blank row is the
// header; fully blank rows drop; duplicate/blank headers get a
// positional suffix so mapping stays unambiguous.
export function rowsToTable(rawRows) {
  const nonBlank = (rawRows || []).filter(
    (row) => Array.isArray(row) && row.some((cell) => cell !== null && cell !== undefined && String(cell).trim() !== ""),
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

// ---- Cell parsing ----------------------------------------------------------
// Money as billing files write it: $1,234.56, (1,234.56) credit,
// 1234.56-, plain numbers, Excel numeric cells.
export function parseImportAmount(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  let text = trimmed(String(raw ?? ""));
  if (!text) return null;
  let negative = false;
  if (/^\(.*\)$/.test(text)) { negative = true; text = text.slice(1, -1); }
  if (text.endsWith("-")) { negative = true; text = text.slice(0, -1); }
  text = text.replace(/[$€£,\s]/g, "");
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(text)) return null;
  const value = Number(text);
  if (!Number.isFinite(value)) return null;
  return negative ? -Math.abs(value) : value;
}

// Dates: ISO, M/D/YYYY, M-D-YYYY, M/D/YY, "24 Dec 2026", Excel Date
// cells (already ISO strings from the XLSX extractor). Ambiguous
// D/M vs M/D resolves as M/D (US billing files) -- flagged.
export function parseImportDate(raw) {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return raw.toISOString().slice(0, 10);
  }
  const text = trimmed(String(raw ?? ""));
  if (!text) return null;
  if (isValidTxnDate(text)) return text;
  const isoTime = text.match(/^(\d{4}-\d{2}-\d{2})[T ]/);
  if (isoTime && isValidTxnDate(isoTime[1])) return isoTime[1];
  const slash = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/);
  if (slash) {
    const [, month, day, yearRaw] = slash;
    const year = yearRaw.length === 2 ? 2000 + Number(yearRaw) : Number(yearRaw);
    const iso = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    return isValidTxnDate(iso) ? iso : null;
  }
  const named = text.match(/^(\d{1,2})[\s-]([A-Za-z]{3,9})[\s-](\d{4})$/)
    || text.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/);
  if (named) {
    const months = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
    const firstIsDay = /^\d/.test(named[1]);
    const day = firstIsDay ? named[1] : named[2];
    const month = months[(firstIsDay ? named[2] : named[1]).slice(0, 3).toLowerCase()];
    if (month) {
      const iso = `${named[3]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      return isValidTxnDate(iso) ? iso : null;
    }
  }
  return null;
}

export function parseImportTags(raw) {
  return [...new Set(String(raw ?? "").split(/[;|]/).map((tag) => tag.trim()).filter(Boolean))];
}

// ---- Mapping ---------------------------------------------------------------
// columnMap: { fieldKey: fileHeader }. defaults: { projectId,
// costCodeId, vendor } applied when a field is unmapped/blank.
export function validateColumnMap(columnMap, headers, defaults = {}) {
  const errors = {};
  const map = columnMap && typeof columnMap === "object" ? columnMap : {};
  const headerSet = new Set(headers || []);
  for (const [field, header] of Object.entries(map)) {
    if (!FIELD_KEYS.has(field)) errors[field] = `Unknown import field "${field}".`;
    else if (header && !headerSet.has(header)) {
      errors[field] = `Column "${header}" is not in this file.`;
    }
  }
  for (const field of IMPORT_FIELDS) {
    if (!field.required || map[field.key]) continue;
    if (field.key === "costCode" && defaults.costCodeId) continue;
    errors[field.key] = `Map a file column to ${field.label} before importing.`;
  }
  if (!map.project && !defaults.projectId) {
    errors.project = "Pick a project for this import (or map a Project column).";
  }
  return { ok: Object.keys(errors).length === 0, errors };
}

export function suggestColumnMap(headers) {
  const map = {};
  const used = new Set();
  for (const field of IMPORT_FIELDS) {
    const match = (headers || []).find(
      (header) => !used.has(header) && field.aliases.includes(normalizeHeader(header)),
    );
    if (match) { map[field.key] = match; used.add(match); }
  }
  return map;
}

export function validateMappingInput(input, { partial = false } = {}) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};
  if (!partial || "name" in body) {
    const name = trimmed(body.name);
    if (!name) errors.name = "Give this mapping a name (for example, the company that sends the file).";
    else if (name.length > 120) errors.name = "Mapping name is too long (120 characters max).";
    else value.name = name;
  }
  if (!partial || "companyName" in body || "company_name" in body) {
    const company = trimmed(body.companyName ?? body.company_name);
    if (company.length > 200) errors.companyName = "Company name is too long (200 characters max).";
    else value.company_name = company || null;
  }
  if (!partial || "projectId" in body || "project_id" in body) {
    const projectId = trimmed(body.projectId ?? body.project_id);
    value.project_id = projectId || null;
  }
  if (!partial || "columnMap" in body || "column_map" in body) {
    const map = body.columnMap ?? body.column_map;
    if (!map || typeof map !== "object" || Array.isArray(map)) {
      errors.columnMap = "Column mapping must be a set of field-to-column choices.";
    } else {
      const cleaned = {};
      for (const [field, header] of Object.entries(map)) {
        if (!FIELD_KEYS.has(field)) { errors.columnMap = `Unknown import field "${field}".`; break; }
        const text = trimmed(header);
        if (text) cleaned[field] = text;
      }
      if (!errors.columnMap) {
        for (const field of IMPORT_FIELDS) {
          if (field.required && !cleaned[field.key]) {
            errors.columnMap = `Map a file column to ${field.label} before saving this mapping.`;
            break;
          }
        }
      }
      if (!errors.columnMap) value.column_map = cleaned;
    }
  }
  if (!partial || "defaults" in body) {
    const defaults = body.defaults;
    if (defaults === null || defaults === undefined) value.defaults = {};
    else if (typeof defaults !== "object" || Array.isArray(defaults)) {
      errors.defaults = "Mapping defaults must be a set of values.";
    } else {
      const cleaned = {};
      if (trimmed(defaults.vendor)) cleaned.vendor = trimmed(defaults.vendor).slice(0, 200);
      if (trimmed(defaults.costCodeId)) cleaned.costCodeId = trimmed(defaults.costCodeId);
      value.defaults = cleaned;
    }
  }
  return { ok: Object.keys(errors).length === 0, errors, value };
}

// ---- Resolution ------------------------------------------------------------
function resolveCostCode(raw, costCodes) {
  const text = trimmed(String(raw ?? ""));
  if (!text) return { error: "Cost code is blank." };
  const segments = text.split(/\s*(?:>|›|\/)\s*/).filter(Boolean);
  const leafCode = segments[segments.length - 1];
  const leaf = (costCodes || []).filter(
    (code) => trimmed(code.code).toLowerCase() === leafCode.toLowerCase(),
  );
  if (!leaf.length) return { error: `Cost code "${text}" was not found — create it first or fix the file.` };
  const match = leaf[0];
  if (segments.length > 1) {
    const byId = new Map((costCodes || []).map((code) => [code.id, code]));
    const chain = [];
    let cursor = match;
    while (cursor) {
      chain.unshift(trimmed(cursor.code).toLowerCase());
      cursor = cursor.parent_id ? byId.get(cursor.parent_id) : null;
    }
    const wanted = segments.map((segment) => segment.toLowerCase());
    if (chain.join(">") !== wanted.join(">")) {
      return { error: `Cost code path "${text}" does not match the code tree (found "${chain.join(" > ")}").` };
    }
  }
  return { id: match.id, code: match.code };
}

function resolveProject(raw, projects) {
  const text = trimmed(String(raw ?? ""));
  if (!text) return { error: "Project is blank." };
  const matches = (projects || []).filter((project) =>
    project.id === text
    || trimmed(project.project_code).toLowerCase() === text.toLowerCase()
    || trimmed(project.name).toLowerCase() === text.toLowerCase());
  if (!matches.length) return { error: `Project "${text}" was not found.` };
  if (matches.length > 1) return { error: `Project "${text}" matches more than one project — use the project code.` };
  return { id: matches[0].id };
}

function resolveWorkPackage(raw, workPackages) {
  const text = trimmed(String(raw ?? ""));
  if (!text) return { id: null };
  const matches = (workPackages || []).filter((wp) =>
    wp.id === text || trimmed(wp.code).toLowerCase() === text.toLowerCase());
  if (!matches.length) return { error: `Work package "${text}" was not found.` };
  if (matches.length > 1) return { error: `Work package "${text}" matches more than one package.` };
  return { id: matches[0].id };
}

// Canonical string hashed (SHA-256 by the caller) into the duplicate
// fingerprint. Amounts fixed to cents so 100, 100.0, $100.00 collide.
export function importRowCanonical(value, occurrence) {
  const cents = Math.round(Number(value.amount) * 100);
  return [
    "cost-import-v1",
    value.project_id,
    value.cost_code_id,
    value.work_package_id || "",
    value.txn_date,
    String(cents),
    value.quantity ?? "",
    value.man_hours ?? "",
    trimmed(value.vendor).toLowerCase(),
    trimmed(value.po_ref).toLowerCase(),
    trimmed(value.comment).toLowerCase(),
    (value.tags || []).map((tag) => tag.toLowerCase()).sort().join(";"),
    String(occurrence),
  ].join("|");
}

// Build the preview: one entry per file row with the normalized
// transaction value (when valid), per-row errors, and duplicate flag.
// hashFn(canonical) -> fingerprint string. existingFingerprints is a
// Set of fingerprints already posted for this owner.
export function buildImportPreview({
  headers, rows, columnMap, defaults = {}, costCodes = [], projects = [],
  workPackages = [], existingFingerprints = new Set(), hashFn,
}) {
  const mapCheck = validateColumnMap(columnMap, headers, defaults);
  if (!mapCheck.ok) return { ok: false, errors: mapCheck.errors, rows: [], summary: null };
  const cell = (row, field) => (columnMap[field] ? row[columnMap[field]] : null);
  const occurrences = new Map();
  const previewRows = (rows || []).map((row, index) => {
    const errors = [];
    const value = { tags: [], attachments: [] };

    const txnDate = parseImportDate(cell(row, "txnDate"));
    if (!txnDate) errors.push(`Date "${trimmed(String(cell(row, "txnDate") ?? ""))}" is not a readable date.`);
    else value.txn_date = txnDate;

    const amount = parseImportAmount(cell(row, "amount"));
    if (amount === null) errors.push(`Amount "${trimmed(String(cell(row, "amount") ?? ""))}" is not a number.`);
    else value.amount = Math.round(amount * 100) / 100;

    if (columnMap.costCode && trimmed(String(cell(row, "costCode") ?? ""))) {
      const resolved = resolveCostCode(cell(row, "costCode"), costCodes);
      if (resolved.error) errors.push(resolved.error);
      else { value.cost_code_id = resolved.id; value.costCodeLabel = resolved.code; }
    } else if (defaults.costCodeId) {
      value.cost_code_id = defaults.costCodeId;
    } else {
      errors.push("Cost code is blank.");
    }

    if (columnMap.project && trimmed(String(cell(row, "project") ?? ""))) {
      const resolved = resolveProject(cell(row, "project"), projects);
      if (resolved.error) errors.push(resolved.error);
      else value.project_id = resolved.id;
    } else if (defaults.projectId) {
      value.project_id = defaults.projectId;
    } else {
      errors.push("Project is blank and no default project is picked.");
    }

    const wp = resolveWorkPackage(cell(row, "workPackage"), workPackages);
    if (wp.error) errors.push(wp.error);
    else value.work_package_id = wp.id;

    for (const [field, snake, label] of [
      ["quantity", "quantity", "Quantity"],
      ["manHours", "man_hours", "Man-hours"],
    ]) {
      const raw = cell(row, field);
      if (raw === null || raw === undefined || trimmed(String(raw)) === "") value[snake] = null;
      else {
        const parsed = parseImportAmount(raw);
        if (parsed === null || parsed < 0) errors.push(`${label} "${trimmed(String(raw))}" must be zero or more.`);
        else value[snake] = parsed;
      }
    }

    value.vendor = trimmed(String(cell(row, "vendor") ?? "")) || trimmed(defaults.vendor) || null;
    if (value.vendor && value.vendor.length > 200) errors.push("Vendor is too long (200 characters max).");
    value.po_ref = trimmed(String(cell(row, "poRef") ?? "")) || null;
    if (value.po_ref && value.po_ref.length > 100) errors.push("PO / commitment ref is too long (100 characters max).");
    value.comment = trimmed(String(cell(row, "comment") ?? "")) || null;
    if (value.comment && value.comment.length > 2000) errors.push("Comment is too long (2000 characters max).");
    value.tags = parseImportTags(cell(row, "tags"));
    if (value.tags.length > 20) errors.push("Too many tags (20 max).");
    else if (value.tags.some((tag) => tag.length > 64)) errors.push("Each tag is 64 characters max.");

    let fingerprint = null;
    let duplicate = false;
    if (!errors.length && hashFn) {
      const base = importRowCanonical(value, 0);
      const occurrence = occurrences.get(base) || 0;
      occurrences.set(base, occurrence + 1);
      fingerprint = hashFn(importRowCanonical(value, occurrence));
      duplicate = existingFingerprints.has(fingerprint);
    }
    return {
      rowNumber: index + 2,
      value: errors.length ? null : value,
      display: {
        txnDate: value.txn_date || trimmed(String(cell(row, "txnDate") ?? "")),
        amount: value.amount ?? null,
        costCode: value.costCodeLabel || trimmed(String(cell(row, "costCode") ?? "")),
        vendor: value.vendor,
        comment: value.comment,
      },
      errors,
      duplicate,
      fingerprint,
    };
  });
  const importable = previewRows.filter((row) => !row.errors.length && !row.duplicate);
  const summary = {
    rowCount: previewRows.length,
    importableCount: importable.length,
    errorCount: previewRows.filter((row) => row.errors.length).length,
    duplicateCount: previewRows.filter((row) => row.duplicate).length,
    importableTotal: Math.round(importable.reduce((sum, row) => sum + row.value.amount, 0) * 100) / 100,
  };
  return { ok: true, errors: {}, rows: previewRows, summary };
}
