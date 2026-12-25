import { NextResponse } from "next/server";
import { validateMappingInput } from "@/domains/cost-tracking/costImport";
import {
  FK_VIOLATION,
  UNIQUE_VIOLATION,
  authenticatedContext,
  checkReferences,
  isMissingTable,
  notAppliedResponse,
} from "../costRouteShared";

// FORGE Cost Tracking -- saved import mapping presets (route
// /forge/cost). One preset per company/source: name, company,
// optional default project, field -> file-header column map, defaults.
// GET lists, POST saves. Edit/delete live in [mappingId]/route.js.

export async function GET() {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { data, error } = await authenticated.supabaseClient
      .from("cost_import_mappings")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .order("name", { ascending: true });
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({ success: true, mappings: data || [] });
  } catch (error) {
    console.error("Cost import mapping list error", error);
    return NextResponse.json({ error: "Unable to load saved import mappings." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateMappingInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });

    const reference = await checkReferences(authenticated, value);
    if (reference.missingTable) return notAppliedResponse();
    if (reference.error) return NextResponse.json({ error: reference.error }, { status: 400 });

    const now = new Date().toISOString();
    const mapping = {
      owner_id: authenticated.effectiveOwnerId,
      id: `cost_import_mapping_${crypto.randomUUID()}`,
      ...value,
      target: "transactions",
      created_by: authenticated.user.id,
      updated_by: authenticated.user.id,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient.from("cost_import_mappings").insert(mapping);
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: `A saved mapping named "${value.name}" already exists — edit that one or pick another name.` },
          { status: 409 },
        );
      }
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That project was not found." }, { status: 400 });
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      mappingId: mapping.id,
      message: `Saved import mapping "${value.name}" — pick it next time this file arrives and the columns match themselves.`,
    });
  } catch (error) {
    console.error("Cost import mapping create error", error);
    return NextResponse.json({ error: "Unable to save this import mapping." }, { status: 500 });
  }
}
