import { NextResponse } from "next/server";
import {
  COMMITMENT_TYPE_LABELS,
  enrichCommitment,
  validateCostCommitmentInput,
} from "@/domains/cost-tracking/costCommitments";
import {
  CHECK_VIOLATION,
  FK_VIOLATION,
  authenticatedContext,
  checkReferences,
  isMissingTable,
  money,
  notAppliedResponse,
} from "../costRouteShared";

// FORGE Cost Tracking -- commitments (POs/subcontracts, route /forge/cost).
// GET returns each commitment enriched with remainingExposure (closed
// releases the remainder => 0). Optional ?projectId= filter. POST creates
// one; over-invoicing and status/amount mismatches are refused in plain
// words by domain validation, with DB checks behind them.

export const COMMITMENT_CHECK_MESSAGE =
  "That commitment does not add up — invoiced cannot pass committed, and the status has to match the invoicing. Adjust the amounts or status and try again.";

export async function GET(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const url = new URL(request.url);
    const projectId = url.searchParams.get("projectId");

    let query = authenticated.supabaseClient
      .from("cost_commitments")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (projectId) query = query.eq("project_id", projectId);
    const { data, error } = await query.order("created_at");
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      commitments: (data || []).map(enrichCommitment),
    });
  } catch (error) {
    console.error("Cost commitment list error", error);
    return NextResponse.json({ error: "Unable to load commitments." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateCostCommitmentInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });

    const reference = await checkReferences(authenticated, value);
    if (reference.missingTable) return notAppliedResponse();
    if (reference.error) return NextResponse.json({ error: reference.error }, { status: 400 });

    const now = new Date().toISOString();
    const commitment = {
      owner_id: authenticated.effectiveOwnerId,
      id: `cost_commitment_${crypto.randomUUID()}`,
      ...value,
      created_by: authenticated.user.id,
      updated_by: authenticated.user.id,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient.from("cost_commitments").insert(commitment);
    if (error) {
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That project, cost code, or work package was not found." }, { status: 400 });
      }
      if (error.code === CHECK_VIOLATION) {
        return NextResponse.json({ error: COMMITMENT_CHECK_MESSAGE }, { status: 400 });
      }
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    const label = COMMITMENT_TYPE_LABELS[value.commitment_type] || "Commitment";
    return NextResponse.json({
      success: true,
      commitmentId: commitment.id,
      message: `Saved ${label.toLowerCase()} commitment of ${money(value.committed_amount)} — ${money(enrichCommitment(value).remainingExposure)} remaining.`,
    });
  } catch (error) {
    console.error("Cost commitment create error", error);
    return NextResponse.json({ error: "Unable to save this commitment." }, { status: 500 });
  }
}
