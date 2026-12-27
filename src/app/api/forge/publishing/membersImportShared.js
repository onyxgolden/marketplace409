import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { parseCsv } from "@/domains/crm/crm";
import {
  MEMBER_IMPORT_FIELDS, previewMemberImport, suggestMemberColumnMap,
  validateMemberColumnMap,
} from "@/domains/publishing/members";
import { loadTable, notAppliedResponse } from "./publishingRouteShared";

// Shared plumbing for CSV member import (slice 3), CRM import pattern:
// inspect -> mapped preview -> confirm. The file is parsed server-side
// on BOTH preview and confirm (client rows never trusted); preview
// writes nothing. Caps match CRM import.

export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 5000;

export function hashImportContent(content, occurrence) {
  return createHash("sha256").update(`${content}#${occurrence}`).digest("hex");
}

// Multipart payload: file, optional columnMap JSON, allOrNothing flag.
export async function readMemberImportRequest(request) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return { error: "Upload the file to import.", status: 400 };
  }
  const file = form.get("file");
  if (!file || typeof file.arrayBuffer !== "function") {
    return { error: "Choose a .csv file to import.", status: 400 };
  }
  const name = String(file.name || "");
  if (!/\.(csv|tsv|txt)$/i.test(name)) {
    return {
      error: "Member import reads .csv files. Save the file as CSV and try again.",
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
  let columnMap = null;
  const rawMap = form.get("columnMap");
  if (rawMap) {
    try { columnMap = JSON.parse(String(rawMap)); } catch {
      return { error: "The column mapping could not be read. Try again.", status: 400 };
    }
  }
  return {
    table,
    fileName: name,
    fileFingerprint: createHash("sha256").update(bytes).digest("hex"),
    columnMap,
    allOrNothing: String(form.get("allOrNothing") || "") === "true",
  };
}

export async function loadMemberImportContext(supabaseClient, ownerId) {
  const members = await loadTable(supabaseClient, ownerId, "publishing_members");
  if (!members) return { response: notAppliedResponse() };
  return {
    existing: members,
    importedFingerprints: new Set(
      members.map((row) => row.import_row_fingerprint).filter(Boolean)),
  };
}

export function buildMemberImportPreview(parsed, context) {
  const checked = validateMemberColumnMap(parsed.columnMap, parsed.table.headers);
  if (!checked.ok) {
    return {
      response: NextResponse.json(
        { error: Object.values(checked.errors)[0], errors: checked.errors },
        { status: 400 }),
    };
  }
  return {
    preview: previewMemberImport(parsed.table, parsed.columnMap, {
      existing: context.existing,
      importedFingerprints: context.importedFingerprints,
      hashContent: hashImportContent,
    }),
  };
}

export function inspectPayload(parsed) {
  return {
    success: true,
    inspect: true,
    fileName: parsed.fileName,
    headers: parsed.table.headers,
    rowCount: parsed.table.rows.length,
    fields: MEMBER_IMPORT_FIELDS,
    suggestedColumnMap: suggestMemberColumnMap(parsed.table.headers),
    sampleRows: parsed.table.rows.slice(0, 5),
  };
}

export function previewPayload(parsed, preview) {
  return {
    success: true,
    inspect: false,
    fileName: parsed.fileName,
    counts: preview.counts,
    rows: preview.rows.map((row) => ({
      rowNumber: row.rowNumber,
      label: row.value ? row.value.name || row.value.email : null,
      email: row.value ? row.value.email : null,
      errors: row.errors,
      warnings: row.warnings,
      duplicate: row.duplicate,
    })),
  };
}

