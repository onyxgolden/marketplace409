import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { CRM_IMPORT_TARGETS } from "@/domains/crm/crm";
import { validateImportDefaults } from "../crmImportShared";
import { UNIQUE_VIOLATION, isMissing, notAppliedResponse } from "../crmRouteShared";

// FORGE CRM slice 4 -- saved CSV import mappings (presets per target).
// Name unique case-insensitively per workspace+target; editable incl.
// delete. Deleting a mapping keeps import history (batch mapping_id
// SET NULL, name copied onto the batch).

export function validateMappingInput(body, { partial = false } = {}) {
  const errors = {};
  const value = {};
  const input = body && typeof body === "object" ? body : {};
  if (!partial || "name" in input) {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) errors.name = "A mapping name is required.";
    else if (name.length > 100) errors.name = "Mapping name is too long (100 characters max).";
    else value.name = name;
  }
  if (!partial || "target" in input) {
    if (!CRM_IMPORT_TARGETS.includes(input.target)) {
      errors.target = "Mapping target must be contacts or companies.";
    } else value.target = input.target;
  }
  if ("columnMap" in input || "column_map" in input) {
    const columnMap = input.columnMap ?? input.column_map;
    if (!columnMap || typeof columnMap !== "object" || Array.isArray(columnMap)
      || Object.values(columnMap).some((header) => header !== null && typeof header !== "string")) {
      errors.columnMap = "Column mapping must match fields to file columns.";
    } else value.column_map = columnMap;
  } else if (!partial) {
    value.column_map = {};
  }
  if ("defaults" in input) {
    const target = value.target || input.target;
    const checked = validateImportDefaults(target, input.defaults);
    if (checked.error) errors.defaults = checked.error;
    else value.defaults = checked.defaults;
  } else if (!partial) {
    value.defaults = {};
  }
  return { ok: Object.keys(errors).length === 0, errors, value };
}

export async function GET(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const target = new URL(request.url).searchParams.get("target") || "";
    let query = authenticated.supabaseClient
      .from("crm_import_mappings")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (CRM_IMPORT_TARGETS.includes(target)) query = query.eq("target", target);
    const { data, error } = await query;
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    const mappings = [...(data || [])]
      .sort((a, b) => a.name.localeCompare(b.name));
    return NextResponse.json({ success: true, mappings });
  } catch (error) {
    console.error("CRM import mapping list error", error);
    return NextResponse.json({ error: "Unable to load saved mappings." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateMappingInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    const now = new Date().toISOString();
    const mapping = {
      owner_id: authenticated.effectiveOwnerId,
      id: `crm_import_mapping_${crypto.randomUUID()}`,
      ...value,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient
      .from("crm_import_mappings").insert(mapping);
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: `A ${value.target} mapping named "${value.name}" already exists.` },
          { status: 409 });
      }
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      mappingId: mapping.id,
      message: `Saved mapping ${value.name}.`,
    });
  } catch (error) {
    console.error("CRM import mapping create error", error);
    return NextResponse.json({ error: "Unable to save this mapping." }, { status: 500 });
  }
}
