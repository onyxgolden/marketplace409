import { NextResponse } from "next/server";
import { validateCostBudgetInput } from "@/domains/cost-tracking/costBudgets";
import {
  FK_VIOLATION,
  UNIQUE_VIOLATION,
  authenticatedContext,
  checkReferences,
  isMissingTable,
  money,
  notAppliedResponse,
} from "../../costRouteShared";

// PATCH edits a budget line; the DB trigger appends the revision history
// row (old/new values, actor from trusted auth.uid() -- 20261228140000,
// never the caller-writable updated_by column -- reason from
// revision_reason). Revisions are trigger-only inserts; there is no
// direct-write path into the history.
// A PATCH with no reason clears revision_reason so a stale reason never
// attaches to this change. DELETE removes the line and, by cascade, its
// revision history.

export async function PATCH(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { budgetId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateCostBudgetInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }

    const reference = await checkReferences(authenticated, value);
    if (reference.missingTable) return notAppliedResponse();
    if (reference.error) return NextResponse.json({ error: reference.error }, { status: 400 });

    const patch = {
      ...value,
      revision_reason: value.revision_reason ?? null,
      updated_by: authenticated.user.id,
      updated_at: new Date().toISOString(),
    };
    const { data, error } = await authenticated.supabaseClient
      .from("cost_budget_lines")
      .update(patch)
      .eq("id", budgetId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, budget_amount")
      .maybeSingle();
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: "A budget already exists for that project, cost code, and work package. Edit that one instead." },
          { status: 409 },
        );
      }
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That project, cost code, or work package was not found." }, { status: 400 });
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Budget not found." }, { status: 404 });
    return NextResponse.json({ success: true, message: `Saved budget of ${money(data.budget_amount)}.` });
  } catch (error) {
    console.error("Cost budget update error", error);
    return NextResponse.json({ error: "Unable to update this budget." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { budgetId } = await params;
    const { data, error } = await authenticated.supabaseClient
      .from("cost_budget_lines")
      .delete()
      .eq("id", budgetId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, budget_amount")
      .maybeSingle();
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Budget not found." }, { status: 404 });
    return NextResponse.json({ success: true, message: `Deleted the ${money(data.budget_amount)} budget.` });
  } catch (error) {
    console.error("Cost budget delete error", error);
    return NextResponse.json({ error: "Unable to delete this budget." }, { status: 500 });
  }
}
