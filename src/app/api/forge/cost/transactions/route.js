import { NextResponse } from "next/server";
import { validateCostTransactionInput } from "@/domains/cost-tracking/costTransactions";
import {
  FK_VIOLATION,
  authenticatedContext,
  checkReferences,
  isMissingTable,
  money,
  notAppliedResponse,
} from "../costRouteShared";

// FORGE Cost Tracking -- actual-cost transactions (route /forge/cost).
// GET lists the workspace's transactions, optionally filtered by
// ?projectId= and/or ?costCodeId=. POST records one.

export async function GET(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const url = new URL(request.url);
    let query = authenticated.supabaseClient
      .from("cost_transactions")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId);
    const projectId = url.searchParams.get("projectId");
    const costCodeId = url.searchParams.get("costCodeId");
    if (projectId) query = query.eq("project_id", projectId);
    if (costCodeId) query = query.eq("cost_code_id", costCodeId);
    const { data, error } = await query.order("txn_date", { ascending: false }).order("created_at", { ascending: false });
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({ success: true, transactions: data || [] });
  } catch (error) {
    console.error("Cost transaction list error", error);
    return NextResponse.json({ error: "Unable to load cost transactions." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateCostTransactionInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });

    const reference = await checkReferences(authenticated, value);
    if (reference.missingTable) return notAppliedResponse();
    if (reference.error) return NextResponse.json({ error: reference.error }, { status: 400 });

    const now = new Date().toISOString();
    const transaction = {
      owner_id: authenticated.effectiveOwnerId,
      id: `cost_transaction_${crypto.randomUUID()}`,
      ...value,
      created_by: authenticated.user.id,
      updated_by: authenticated.user.id,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient.from("cost_transactions").insert(transaction);
    if (error) {
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That project, cost code, or work package was not found." }, { status: 400 });
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      transactionId: transaction.id,
      message: `Saved ${money(value.amount)} cost transaction for ${value.txn_date}.`,
    });
  } catch (error) {
    console.error("Cost transaction create error", error);
    return NextResponse.json({ error: "Unable to save this cost transaction." }, { status: 500 });
  }
}
