import { NextResponse } from "next/server";
import { validateCostTransactionInput } from "@/domains/cost-tracking/costTransactions";
import {
  FK_VIOLATION,
  authenticatedContext,
  checkReferences,
  isMissingTable,
  money,
  notAppliedResponse,
} from "../../costRouteShared";

export async function PATCH(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { transactionId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateCostTransactionInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }

    const reference = await checkReferences(authenticated, value);
    if (reference.missingTable) return notAppliedResponse();
    if (reference.error) return NextResponse.json({ error: reference.error }, { status: 400 });

    const patch = { ...value, updated_by: authenticated.user.id, updated_at: new Date().toISOString() };
    const { data, error } = await authenticated.supabaseClient
      .from("cost_transactions")
      .update(patch)
      .eq("id", transactionId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, amount, txn_date")
      .maybeSingle();
    if (error) {
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That project, cost code, or work package was not found." }, { status: 400 });
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Cost transaction not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Saved ${money(data.amount)} cost transaction for ${data.txn_date}.`,
    });
  } catch (error) {
    console.error("Cost transaction update error", error);
    return NextResponse.json({ error: "Unable to update this cost transaction." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { transactionId } = await params;
    const { data, error } = await authenticated.supabaseClient
      .from("cost_transactions")
      .delete()
      .eq("id", transactionId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, amount, txn_date")
      .maybeSingle();
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Cost transaction not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Deleted the ${money(data.amount)} cost transaction for ${data.txn_date}.`,
    });
  } catch (error) {
    console.error("Cost transaction delete error", error);
    return NextResponse.json({ error: "Unable to delete this cost transaction." }, { status: 500 });
  }
}
