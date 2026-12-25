import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import {
  COMPANY_KINDS,
  CONTACT_RELATIONSHIPS,
  CRM_IMPORT_FIELDS,
  CRM_IMPORT_TARGETS,
  parseCsv,
  previewCrmImport,
  suggestCrmColumnMap,
  validateCrmColumnMap,
} from "@/domains/crm/crm";
import { isMissing, notAppliedResponse } from "./crmRouteShared";

// Shared plumbing for CRM CSV import (slice 4), Cost Tracking pattern:
// inspect -> mapped preview -> confirm. The file is parsed server-side
// on BOTH preview and confirm (client rows never trusted); preview
// writes nothing. Caps match Cost Tracking import.

export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 5000;

export function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function hashImportContent(content, occurrence) {
  return sha256Hex(`${content}#${occurrence}`);
}

// Multipart payload: file, target (contacts|companies), optional
// mappingId / columnMap / defaults JSON, allOrNothing flag.
export async function readCrmImportRequest(request) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return { error: "Upload the file to import.", status: 400 };
  }
  const target = String(form.get("target") || "");
  if (!CRM_IMPORT_TARGETS.includes(target)) {
    return { error: "Choose whether this file imports contacts or companies.", status: 400 };
  }
  const file = form.get("file");
  if (!file || typeof file.arrayBuffer !== "function") {
    return { error: "Choose a .csv file to import.", status: 400 };
  }
  const name = String(file.name || "");
  if (!/\.(csv|tsv|txt)$/i.test(name)) {
    return {
      error: "CRM import reads .csv files. Save the file as CSV and try again.",
      status: 400,
    };
  }
  const bytes = Buffer.from(await file.arrayBuffer());
  if (!bytes.length) return { error: "That file is empty.", status: 400 };
  if (bytes.length > MAX_IMPORT_BYTES) {
    return {
      error: "That file is too big to import (10 MB max). Split it and import in parts.",
      status: 400,
    };
  }
  const table = parseCsv(bytes.toString("utf8"));
  if (!table.headers.length) return { error: "No header row found in that file.", status: 400 };
  if (table.rows.length > MAX_IMPORT_ROWS) {
    return {
      error: `That file has ${table.rows.length} rows — import ${MAX_IMPORT_ROWS} rows at a time or fewer.`,
      status: 400,
    };
  }
  const jsonField = (key) => {
    const raw = form.get(key);
    if (!raw) return null;
    try { return JSON.parse(String(raw)); } catch { return undefined; }
  };
  const columnMap = jsonField("columnMap");
  const defaults = jsonField("defaults");
  if (columnMap === undefined || defaults === undefined) {
    return { error: "The column mapping could not be read. Try again.", status: 400 };
  }
  return {
    target,
    table,
    fileName: name,
    fileFingerprint: createHash("sha256").update(bytes).digest("hex"),
    mappingId: String(form.get("mappingId") || "") || null,
    columnMap,
    defaults: defaults || {},
    allOrNothing: String(form.get("allOrNothing") || "") === "true",
  };
}

export function validateImportDefaults(target, defaults) {
  const clean = {};
  const body = defaults && typeof defaults === "object" ? defaults : {};
  if (target === "contacts" && body.relationship) {
    if (!CONTACT_RELATIONSHIPS.includes(body.relationship)) {
      return { error: "Default relationship is not a known relationship." };
    }
    clean.relationship = body.relationship;
  }
  if (target === "companies" && body.kind) {
    if (!COMPANY_KINDS.includes(body.kind)) {
      return { error: "Default kind is not a known kind." };
    }
    clean.kind = body.kind;
  }
  if (body.companyKind) {
    if (!COMPANY_KINDS.includes(body.companyKind)) {
      return { error: "Default kind for created companies is not a known kind." };
    }
    clean.companyKind = body.companyKind;
  }
  return { defaults: clean };
}

// Resolve the effective column map + defaults: explicit columnMap wins,
// else the saved mapping, else null (= inspect step). Returns
// { columnMap, defaults, mapping } or { response }.
export async function resolveImportMapping(supabaseClient, ownerId, parsed) {
  let mapping = null;
  let columnMap = parsed.columnMap;
  let defaults = parsed.defaults;
  if (parsed.mappingId) {
    const { data, error } = await supabaseClient
      .from("crm_import_mappings")
      .select("*")
      .eq("owner_id", ownerId)
      .eq("id", parsed.mappingId)
      .maybeSingle();
    if (error) {
      if (isMissing(error)) return { response: notAppliedResponse() };
      throw error;
    }
    if (!data) {
      return {
        response: NextResponse.json(
          { error: "That saved mapping was not found." }, { status: 400 }),
      };
    }
    if (data.target !== parsed.target) {
      return {
        response: NextResponse.json(
          { error: "That saved mapping is for a different import type." }, { status: 400 }),
      };
    }
    mapping = data;
    if (!columnMap) columnMap = data.column_map || {};
    if (!defaults || !Object.keys(defaults).length) defaults = data.defaults || {};
  }
  const checkedDefaults = validateImportDefaults(parsed.target, defaults);
  if (checkedDefaults.error) {
    return {
      response: NextResponse.json({ error: checkedDefaults.error }, { status: 400 }),
    };
  }
  return { columnMap, defaults: checkedDefaults.defaults, mapping };
}

// Everything preview needs from the workspace. A missing slice-4 table
// (fingerprints/tags) means import is not applied yet -> 503 response.
export async function loadImportContext(supabaseClient, ownerId, target) {
  const load = async (table, columns) => {
    const { data, error } = await supabaseClient
      .from(table)
      .select(columns)
      .eq("owner_id", ownerId);
    if (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    return data || [];
  };
  const [contacts, companies, tags] = await Promise.all([
    load("crm_contacts", "id, email, import_row_fingerprint"),
    load("crm_companies", "id, name, email, import_row_fingerprint"),
    load("crm_tags", "id, name"),
  ]);
  if (!contacts || !companies || !tags) return { response: notAppliedResponse() };
  const existing = target === "contacts" ? contacts : companies;
  return {
    existing,
    companies,
    existingTags: tags,
    importedFingerprints: new Set(
      existing.map((row) => row.import_row_fingerprint).filter(Boolean)),
  };
}

export function buildCrmImportPreview(parsed, columnMap, defaults, context) {
  const checked = validateCrmColumnMap(parsed.target, columnMap, parsed.table.headers);
  if (!checked.ok) {
    return {
      response: NextResponse.json(
        { error: Object.values(checked.errors)[0], errors: checked.errors },
        { status: 400 }),
    };
  }
  const preview = previewCrmImport(parsed.target, parsed.table, columnMap, {
    existing: context.existing,
    companies: context.companies,
    existingTags: context.existingTags,
    importedFingerprints: context.importedFingerprints,
    hashContent: hashImportContent,
    defaults,
  });
  return { preview };
}

export function inspectPayload(parsed) {
  return {
    success: true,
    inspect: true,
    target: parsed.target,
    fileName: parsed.fileName,
    headers: parsed.table.headers,
    rowCount: parsed.table.rows.length,
    fields: CRM_IMPORT_FIELDS[parsed.target],
    suggestedColumnMap: suggestCrmColumnMap(parsed.target, parsed.table.headers),
    sampleRows: parsed.table.rows.slice(0, 5),
  };
}

export function previewPayload(parsed, preview) {
  return {
    success: true,
    inspect: false,
    target: parsed.target,
    fileName: parsed.fileName,
    counts: preview.counts,
    companiesToCreate: preview.companiesToCreate,
    tagsToCreate: preview.tagsToCreate,
    rows: preview.rows.map((row) => ({
      rowNumber: row.rowNumber,
      label: row.value
        ? (parsed.target === "companies"
          ? row.value.name
          : [row.value.first_name, row.value.last_name].filter(Boolean).join(" "))
        : null,
      companyName: row.companyName,
      createsCompany: row.createsCompany,
      tagNames: row.tagNames,
      errors: row.errors,
      warnings: row.warnings,
      duplicate: row.duplicate,
    })),
  };
}
