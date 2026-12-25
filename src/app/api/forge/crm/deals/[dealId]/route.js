import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  DEAL_STAGE_DEFAULT_PROBABILITY,
  DEAL_STAGE_LABELS,
  closedAtForStage,
  validateDealInput,
} from "@/domains/crm/crm";

// PATCH edits a deal; a stage-only PATCH is the board's stage move. Moving
// stage resets probability to the new stage default unless the caller
// supplies one, and stamps/clears closed_at for won/lost vs reopen.

const FK_VIOLATION = "23503";
const MISSING_TABLE = "42P01";

function notAppliedResponse() {
  return NextResponse.json(
    { error: "CRM is not available yet — the database change for this feature has not been applied.", notApplied: true },
    { status: 503 },
  );
}

export async function PATCH(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { dealId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateDealInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }

    if ("company_id" in value && value.company_id) {
      const { data: company, error: companyError } = await authenticated.supabaseClient
        .from("crm_companies")
        .select("id")
        .eq("owner_id", authenticated.effectiveOwnerId)
        .eq("id", value.company_id)
        .maybeSingle();
      if (companyError) {
        if (companyError.code === MISSING_TABLE) return notAppliedResponse();
        throw companyError;
      }
      if (!company) return NextResponse.json({ error: "That company was not found." }, { status: 400 });
    }
    if ("contact_id" in value && value.contact_id) {
      const { data: contact, error: contactError } = await authenticated.supabaseClient
        .from("crm_contacts")
        .select("id")
        .eq("owner_id", authenticated.effectiveOwnerId)
        .eq("id", value.contact_id)
        .maybeSingle();
      if (contactError) {
        if (contactError.code === MISSING_TABLE) return notAppliedResponse();
        throw contactError;
      }
      if (!contact) return NextResponse.json({ error: "That contact was not found." }, { status: 400 });
    }

    const now = new Date().toISOString();
    const patch = { ...value, updated_at: now };
    if ("stage" in value) {
      const { data: current, error: currentError } = await authenticated.supabaseClient
        .from("crm_deals")
        .select("id, closed_at")
        .eq("id", dealId)
        .eq("owner_id", authenticated.effectiveOwnerId)
        .maybeSingle();
      if (currentError) {
        if (currentError.code === MISSING_TABLE) return notAppliedResponse();
        throw currentError;
      }
      if (!current) return NextResponse.json({ error: "Deal not found." }, { status: 404 });
      patch.closed_at = closedAtForStage(value.stage, current.closed_at, now);
      if (!("probability" in value)) {
        patch.probability = DEAL_STAGE_DEFAULT_PROBABILITY[value.stage];
      }
    }

    const { data, error } = await authenticated.supabaseClient
      .from("crm_deals")
      .update(patch)
      .eq("id", dealId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, title, stage")
      .maybeSingle();
    if (error) {
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That company or contact was not found." }, { status: 400 });
      }
      if (error.code === MISSING_TABLE) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Deal not found." }, { status: 404 });
    const moved = "stage" in value && Object.keys(value).length === 1;
    return NextResponse.json({
      success: true,
      message: moved
        ? `Moved deal ${data.title} to ${DEAL_STAGE_LABELS[data.stage]}.`
        : `Saved deal ${data.title} in ${DEAL_STAGE_LABELS[data.stage]}.`,
    });
  } catch (error) {
    console.error("CRM deal update error", error);
    return NextResponse.json({ error: "Unable to update this deal." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { dealId } = await params;

    const { data, error } = await authenticated.supabaseClient
      .from("crm_deals")
      .delete()
      .eq("id", dealId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, title")
      .maybeSingle();
    if (error) {
      if (error.code === MISSING_TABLE) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Deal not found." }, { status: 404 });
    return NextResponse.json({ success: true, message: `Deleted deal ${data.title}.` });
  } catch (error) {
    console.error("CRM deal delete error", error);
    return NextResponse.json({ error: "Unable to delete this deal." }, { status: 500 });
  }
}
