import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateMappingInput } from "../route";
import { UNIQUE_VIOLATION, isMissing, notAppliedResponse } from "../../crmRouteShared";

// Edit/delete one saved import mapping. Delete keeps import history:
// batches keep their copied mapping name, mapping_id clears (SET NULL).

export async function PATCH(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { mappingId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateMappingInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }
    const { data, error } = await authenticated.supabaseClient
      .from("crm_import_mappings")
      .update({ ...value, updated_at: new Date().toISOString() })
      .eq("id", mappingId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, name")
      .maybeSingle();
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: `A mapping named "${value.name}" already exists.` }, { status: 409 });
      }
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Mapping not found." }, { status: 404 });
    return NextResponse.json({ success: true, message: `Saved mapping ${data.name}.` });
  } catch (error) {
    console.error("CRM import mapping update error", error);
    return NextResponse.json({ error: "Unable to update this mapping." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { mappingId } = await params;
    const { data, error } = await authenticated.supabaseClient
      .from("crm_import_mappings")
      .delete()
      .eq("id", mappingId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, name")
      .maybeSingle();
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Mapping not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Deleted mapping ${data.name}. Past imports keep their history.`,
    });
  } catch (error) {
    console.error("CRM import mapping delete error", error);
    return NextResponse.json({ error: "Unable to delete this mapping." }, { status: 500 });
  }
}
