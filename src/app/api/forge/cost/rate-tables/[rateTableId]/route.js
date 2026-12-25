import { NextResponse } from "next/server";
import { validateRateTableInput } from "@/domains/cost-tracking/costRates";
import {
  FK_VIOLATION,
  UNIQUE_VIOLATION,
  authenticatedContext,
  isMissingTable,
  notAppliedResponse,
} from "../../costRouteShared";

// PATCH edits a rate-table version (company/name/effective date/notes).
// Editing rates never reprices a pinned projection -- the projection
// carries its own snapshot. DELETE removes the version and its rates
// (cascade), refused while remaining work or a pinned projection still
// references it (RESTRICT -> plain-words 409).

export async function PATCH(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { rateTableId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateRateTableInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }
    const patch = { ...value, updated_by: authenticated.user.id, updated_at: new Date().toISOString() };
    const { data, error } = await authenticated.supabaseClient
      .from("cost_rate_tables")
      .update(patch)
      .eq("id", rateTableId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, company_name, name, effective_date")
      .maybeSingle();
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: "That company already has a rate table with that effective date. Pick a different date." },
          { status: 409 },
        );
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Rate table not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Saved rate table "${data.name}" for ${data.company_name}, effective ${data.effective_date}. Pinned projections keep the rates they were priced with.`,
    });
  } catch (error) {
    console.error("Cost rate table update error", error);
    return NextResponse.json({ error: "Unable to update this rate table." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { rateTableId } = await params;
    const { data, error } = await authenticated.supabaseClient
      .from("cost_rate_tables")
      .delete()
      .eq("id", rateTableId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, company_name, name")
      .maybeSingle();
    if (error) {
      if (error.code === FK_VIOLATION) {
        return NextResponse.json(
          { error: "This rate table is still used by remaining work or a pinned projection. Delete those first, then delete the table." },
          { status: 409 },
        );
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Rate table not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Deleted rate table "${data.name}" for ${data.company_name} and its rates.`,
    });
  } catch (error) {
    console.error("Cost rate table delete error", error);
    return NextResponse.json({ error: "Unable to delete this rate table." }, { status: 500 });
  }
}

