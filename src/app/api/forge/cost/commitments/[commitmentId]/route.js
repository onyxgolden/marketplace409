import { NextResponse } from "next/server";
import {
  commitmentConsistencyError,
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
} from "../../costRouteShared";
import { COMMITMENT_CHECK_MESSAGE } from "../route";

// PATCH edits a commitment (everything editable, incl. reopening a closed
// one). The stored row is read first so a partial edit is checked against
// the merged status/amounts -- e.g. raising invoiced alone on an Open
// commitment is refused in plain words instead of by a raw DB check.
// DELETE removes it outright.

export async function PATCH(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { commitmentId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateCostCommitmentInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }

    const { data: existing, error: existingError } = await authenticated.supabaseClient
      .from("cost_commitments")
      .select("id, status, committed_amount, invoiced_amount")
      .eq("id", commitmentId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .maybeSingle();
    if (existingError) {
      if (isMissingTable(existingError)) return notAppliedResponse();
      throw existingError;
    }
    if (!existing) return NextResponse.json({ error: "Commitment not found." }, { status: 404 });

    const merged = { ...existing, ...value };
    const consistency = commitmentConsistencyError({
      status: merged.status,
      committedAmount: merged.committed_amount,
      invoicedAmount: merged.invoiced_amount,
    });
    if (consistency) return NextResponse.json({ error: consistency }, { status: 400 });

    const reference = await checkReferences(authenticated, value);
    if (reference.missingTable) return notAppliedResponse();
    if (reference.error) return NextResponse.json({ error: reference.error }, { status: 400 });

    const patch = {
      ...value,
      updated_by: authenticated.user.id,
      updated_at: new Date().toISOString(),
    };
    const { data, error } = await authenticated.supabaseClient
      .from("cost_commitments")
      .update(patch)
      .eq("id", commitmentId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, status, committed_amount, invoiced_amount")
      .maybeSingle();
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
    if (!data) return NextResponse.json({ error: "Commitment not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Saved commitment of ${money(data.committed_amount)} — ${money(enrichCommitment(data).remainingExposure)} remaining.`,
    });
  } catch (error) {
    console.error("Cost commitment update error", error);
    return NextResponse.json({ error: "Unable to update this commitment." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { commitmentId } = await params;
    const { data, error } = await authenticated.supabaseClient
      .from("cost_commitments")
      .delete()
      .eq("id", commitmentId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, committed_amount")
      .maybeSingle();
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Commitment not found." }, { status: 404 });
    return NextResponse.json({ success: true, message: `Deleted the ${money(data.committed_amount)} commitment.` });
  } catch (error) {
    console.error("Cost commitment delete error", error);
    return NextResponse.json({ error: "Unable to delete this commitment." }, { status: 500 });
  }
}
