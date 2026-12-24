import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateCostCodeInput, wouldCreateCycle } from "@/domains/cost-tracking/costCodes";

const UNIQUE_VIOLATION = "23505";
const FK_VIOLATION = "23503";
const CHECK_VIOLATION = "23514";
const MISSING_TABLE = "42P01";

async function authenticatedContext() {
  return createAuthenticatedForgeApplication();
}

function notAppliedResponse() {
  return NextResponse.json(
    { error: "Cost Tracking is not available yet — the database change for this feature has not been applied.", notApplied: true },
    { status: 503 },
  );
}

export async function PATCH(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { codeId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateCostCodeInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }

    if ("parent_id" in value && value.parent_id) {
      // Plain-words cycle refusal before writing; the DB trigger is the
      // guarantee behind this check.
      const { data: rows, error: rowsError } = await authenticated.supabaseClient
        .from("cost_codes")
        .select("id, parent_id")
        .eq("owner_id", authenticated.effectiveOwnerId);
      if (rowsError) {
        if (rowsError.code === MISSING_TABLE) return notAppliedResponse();
        throw rowsError;
      }
      if (!(rows || []).some((row) => row.id === value.parent_id)) {
        return NextResponse.json({ error: "That parent cost code was not found." }, { status: 400 });
      }
      if (wouldCreateCycle(rows || [], codeId, value.parent_id)) {
        return NextResponse.json(
          { error: "That would put this cost code underneath itself. Pick a different parent." },
          { status: 400 },
        );
      }
    }

    const patch = { ...value, updated_at: new Date().toISOString() };
    const { data, error } = await authenticated.supabaseClient
      .from("cost_codes")
      .update(patch)
      .eq("id", codeId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, code, name")
      .maybeSingle();
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json({ error: "A cost code with that code already exists." }, { status: 409 });
      }
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That parent cost code was not found." }, { status: 400 });
      }
      if (error.code === CHECK_VIOLATION) {
        return NextResponse.json(
          { error: "That would put this cost code underneath itself. Pick a different parent." },
          { status: 400 },
        );
      }
      if (error.code === MISSING_TABLE) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Cost code not found." }, { status: 404 });
    return NextResponse.json({ success: true, message: `Saved cost code ${data.code} — ${data.name}.` });
  } catch (error) {
    console.error("Cost code update error", error);
    return NextResponse.json({ error: "Unable to update this cost code." }, { status: 500 });
  }
}

// parent_id is ON DELETE RESTRICT: a code with children cannot be deleted
// until its children are moved or deleted. That refusal is deliberate --
// deleting a branch must never silently destroy or reparent the subtree.
export async function DELETE(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { codeId } = await params;

    const { data: children, error: childrenError } = await authenticated.supabaseClient
      .from("cost_codes")
      .select("id")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("parent_id", codeId)
      .limit(1);
    if (childrenError) {
      if (childrenError.code === MISSING_TABLE) return notAppliedResponse();
      throw childrenError;
    }
    if ((children || []).length > 0) {
      return NextResponse.json(
        { error: "This cost code still has codes under it. Move or delete those first, then delete this one." },
        { status: 409 },
      );
    }

    const { data, error } = await authenticated.supabaseClient
      .from("cost_codes")
      .delete()
      .eq("id", codeId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, code, name")
      .maybeSingle();
    if (error) {
      if (error.code === FK_VIOLATION) {
        return NextResponse.json(
          { error: "This cost code still has codes under it. Move or delete those first, then delete this one." },
          { status: 409 },
        );
      }
      if (error.code === MISSING_TABLE) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Cost code not found." }, { status: 404 });
    return NextResponse.json({ success: true, message: `Deleted cost code ${data.code} — ${data.name}.` });
  } catch (error) {
    console.error("Cost code delete error", error);
    return NextResponse.json({ error: "Unable to delete this cost code." }, { status: 500 });
  }
}
