import { createHash } from "node:crypto";
import {
  buildImportPreview,
  parseCsv,
  rowsToTable,
  suggestColumnMap,
} from "@/domains/cost-tracking/costImport";
import { isMissingTable } from "./costRouteShared";

// Shared plumbing for Cost Tracking CSV/Excel import routes. The file
// is parsed server-side on BOTH preview and confirm (client rows are
// never trusted), nothing writes on preview, and confirm inserts one
// batch row + the importable transactions in a single array insert
// (atomic statement; the partial unique fingerprint index is the
// duplicate guarantee behind the preview check).

export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 5000;

export function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

function cellText(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object") {
    // ExcelJS rich text / formula / hyperlink cell shapes.
    if (Array.isArray(value.richText)) return value.richText.map((part) => part.text || "").join("");
    if ("result" in value) return cellText(value.result);
    if ("text" in value) return cellText(value.text);
    return null;
  }
  return value;
}

// Parse an uploaded file into { headers, rows } or { error } plain
// words. .csv/.tsv/.txt parse as delimited text; .xlsx via ExcelJS
// (lazily loaded, first worksheet, header row 1). Legacy .xls is
// refused with instructions instead of a cryptic parse failure.
export async function parseImportFile(file) {
  const name = String(file?.name || "");
  const lower = name.toLowerCase();
  const bytes = Buffer.from(await file.arrayBuffer());
  if (!bytes.length) return { error: "That file is empty." };
  if (bytes.length > MAX_IMPORT_BYTES) {
    return { error: "That file is too big to import (10 MB max). Split it and import in parts." };
  }
  const fileFingerprint = createHash("sha256").update(bytes).digest("hex");
  let table;
  if (lower.endsWith(".csv") || lower.endsWith(".tsv") || lower.endsWith(".txt")) {
    table = parseCsv(bytes.toString("utf8"));
  } else if (lower.endsWith(".xlsx")) {
    const exceljsModule = await import("exceljs");
    const ExcelJS = exceljsModule.default ?? exceljsModule;
    const workbook = new ExcelJS.Workbook();
    try {
      await workbook.xlsx.load(bytes);
    } catch {
      return { error: "That file could not be read as an .xlsx workbook." };
    }
    const worksheet = workbook.worksheets[0];
    if (!worksheet) return { error: "The workbook has no worksheet." };
    const rawRows = [];
    worksheet.eachRow({ includeEmpty: false }, (row) => {
      const values = [];
      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        values[colNumber - 1] = cellText(cell.value);
      });
      rawRows.push(values);
    });
    table = rowsToTable(rawRows);
  } else if (lower.endsWith(".xls")) {
    return { error: "Old .xls files can't be read — save the file as .xlsx or .csv and try again." };
  } else {
    return { error: "Import a .csv or .xlsx file." };
  }
  if (!table.headers.length) return { error: "No header row found in that file." };
  if (table.rows.length > MAX_IMPORT_ROWS) {
    return { error: `That file has ${table.rows.length} rows — import ${MAX_IMPORT_ROWS} rows at a time or fewer.` };
  }
  return { ...table, fileName: name, fileFingerprint };
}

// Read the multipart payload shared by preview and confirm: file,
// optional mappingId, optional columnMap/defaults JSON, projectId.
// Returns { error, status } or the parsed pieces.
export async function readImportRequest(request) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return { error: "Upload the file to import.", status: 400 };
  }
  const file = form.get("file");
  if (!file || typeof file.arrayBuffer !== "function") {
    return { error: "Choose a .csv or .xlsx file to import.", status: 400 };
  }
  const parsed = await parseImportFile(file);
  if (parsed.error) return { error: parsed.error, status: 400 };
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
    ...parsed,
    mappingId: String(form.get("mappingId") || "") || null,
    columnMap,
    defaults: defaults || {},
    projectId: String(form.get("projectId") || "") || null,
    allOrNothing: String(form.get("allOrNothing") || "") === "true",
  };
}

// Resolve the effective mapping: explicit columnMap wins, else the
// saved preset. Returns { columnMap, defaults, mapping } or
// { error, status } / { missingTable: true } / { inspect: true }
// when neither was given (preview's header/suggest mode).
export async function resolveImportMapping(authenticated, input) {
  let mapping = null;
  if (input.mappingId) {
    const { data, error } = await authenticated.supabaseClient
      .from("cost_import_mappings")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("id", input.mappingId)
      .maybeSingle();
    if (error) {
      if (isMissingTable(error)) return { missingTable: true };
      throw error;
    }
    if (!data) return { error: "That saved mapping was not found.", status: 404 };
    mapping = data;
  }
  const columnMap = input.columnMap || mapping?.column_map || null;
  if (!columnMap) return { inspect: true, mapping };
  const defaults = {
    ...(mapping?.defaults || {}),
    ...input.defaults,
    projectId: input.projectId || input.defaults.projectId || mapping?.project_id || null,
  };
  return { columnMap, defaults, mapping };
}

// Load resolution data + existing fingerprints and build the preview.
export async function buildPreviewFor(authenticated, input, resolved) {
  const owner = authenticated.effectiveOwnerId;
  const client = authenticated.supabaseClient;
  const [codes, projects, packages] = await Promise.all([
    client.from("cost_codes").select("id, parent_id, code, name").eq("owner_id", owner),
    client.from("forge_projects").select("id, name, project_code").eq("owner_id", owner),
    client.from("forge_work_packages").select("id, code, title").eq("owner_id", owner),
  ]);
  for (const result of [codes, projects, packages]) {
    if (result.error) {
      if (isMissingTable(result.error)) return { missingTable: true };
      throw result.error;
    }
  }
  const firstPass = buildImportPreview({
    headers: input.headers,
    rows: input.rows,
    columnMap: resolved.columnMap,
    defaults: resolved.defaults,
    costCodes: codes.data || [],
    projects: projects.data || [],
    workPackages: packages.data || [],
    existingFingerprints: new Set(),
    hashFn: sha256Hex,
  });
  if (!firstPass.ok) return firstPass;
  const fingerprints = firstPass.rows.map((row) => row.fingerprint).filter(Boolean);
  let existing = new Set();
  if (fingerprints.length) {
    const { data, error } = await client
      .from("cost_transactions")
      .select("import_row_fingerprint")
      .eq("owner_id", owner)
      .in("import_row_fingerprint", fingerprints);
    if (error) {
      if (isMissingTable(error)) return { missingTable: true };
      throw error;
    }
    existing = new Set((data || []).map((row) => row.import_row_fingerprint));
  }
  if (!existing.size) return firstPass;
  return buildImportPreview({
    headers: input.headers,
    rows: input.rows,
    columnMap: resolved.columnMap,
    defaults: resolved.defaults,
    costCodes: codes.data || [],
    projects: projects.data || [],
    workPackages: packages.data || [],
    existingFingerprints: existing,
    hashFn: sha256Hex,
  });
}

export function inspectPayload(input) {
  return {
    success: true,
    inspect: true,
    fileName: input.fileName,
    headers: input.headers,
    rowCount: input.rows.length,
    suggestedColumnMap: suggestColumnMap(input.headers),
    sampleRows: input.rows.slice(0, 5),
    message: `Read ${input.rows.length} rows from ${input.fileName}. Match the columns, then preview.`,
  };
}
