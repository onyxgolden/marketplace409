import { NextResponse } from "next/server";
import { validateMappingInput } from "@/domains/cost-tracking/costImport";
import {
  FK_VIOLATION,
  UNIQUE_VIOLATION,
  authenticatedContext,
  checkReferences,
  isMissingTable,
  notAppliedResponse,
} from "../../costRouteShared";

// Saved import mapping edit/delete. Deleting a preset never deletes
// imported history: batches keep the copied mapping name and their
// mapping link nulls out (migration 20261224170000).

export async function PATCH(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { mappingId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateMappingInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }
    const reference = await checkReferences(authenticated, value);
    if (reference.missingTable) return notAppliedResponse();
    if (reference.error) return NextResponse.json({ error: reference.error }, { status: 400 });

    const patch = { ...value, updated_by: authenticated.user.id, updated_at: new Date().toISOString() };
    const { data, error } = await authenticated.supabaseClient
      .from("cost_import_mappings")
      .update(patch)
      .eq("id", mappingId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, name")
      .maybeSingle();
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: "A saved mapping with that name already exists — pick another name." },
          { status: 409 },
        );
      }
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That project was not found." }, { status: 400 });
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Saved mapping not found." }, { status: 404 });
    return NextResponse.json({ success: true, message: `Saved import mapping "${data.name}".` });
  } catch (error) {
    console.error("Cost import mapping update error", error);
    return NextResponse.json({ error: "Unable to update this import mapping." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { mappingId } = await params;
    const { data, error } = await authenticated.supabaseClient
      .from("cost_import_mappings")
      .delete()
      .eq("id", mappingId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, name")
      .maybeSingle();
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Saved mapping not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Deleted saved mapping "${data.name}". Transactions already imported with it stay put.`,
    });
  } catch (error) {
    console.error("Cost import mapping delete error", error);
    return NextResponse.json({ error: "Unable to delete this import mapping." }, { status: 500 });
  }
}
