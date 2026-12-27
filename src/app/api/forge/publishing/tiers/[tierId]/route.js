import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  formatTierPrice, tierDeleteDecision, validateTierInput,
} from "@/domains/publishing/paidTiers";
import {
  isMissing, loadTable, notAppliedResponse,
} from "../../publishingRouteShared";

// Edit + delete one tier. Delete never strands a paying subscriber:
// with live subscribers the tier is archived instead (new checkouts
// closed, existing access untouched) and the message says so with
// counts. Price edits here change our record only -- the amount a
// member actually pays is the Stripe price id, so changing cents
// without a matching new Stripe price would mislabel checkout;
// the UI states that beside the price fields.

async function loadTier(supabaseClient, ownerId, tierId) {
  const { data, error } = await supabaseClient
    .from("publishing_tiers")
    .select("*")
    .eq("id", tierId)
    .eq("owner_id", ownerId)
    .maybeSingle();
  if (error) {
    if (isMissing(error)) return { response: notAppliedResponse() };
    throw error;
  }
  if (!data) {
    return { response: NextResponse.json({ error: "Tier not found." }, { status: 404 }) };
  }
  return { tier: data };
}

export async function PATCH(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const { tierId } = await params;
    const loaded = await loadTier(authenticated.supabaseClient, ownerId, tierId);
    if (loaded.response) return loaded.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateTierInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }
    const { data, error } = await authenticated.supabaseClient
      .from("publishing_tiers")
      .update({ ...value, updated_at: new Date().toISOString() })
      .eq("id", tierId)
      .eq("owner_id", ownerId)
      .select("*")
      .maybeSingle();
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Tier not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Saved tier "${data.name}" (${formatTierPrice(data)}).`,
    });
  } catch (error) {
    console.error("Publishing tier update error", error);
    return NextResponse.json({ error: "Unable to update this tier." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const { tierId } = await params;
    const loaded = await loadTier(authenticated.supabaseClient, ownerId, tierId);
    if (loaded.response) return loaded.response;
    const subscriptions = await loadTable(
      authenticated.supabaseClient, ownerId, "publishing_subscriptions");
    if (!subscriptions) return notAppliedResponse();
    const decision = tierDeleteDecision(loaded.tier, subscriptions);
    if (decision.action === "archive") {
      const { error } = await authenticated.supabaseClient
        .from("publishing_tiers")
        .update({ active: false, updated_at: new Date().toISOString() })
        .eq("id", tierId)
        .eq("owner_id", ownerId);
      if (error) {
        if (isMissing(error)) return notAppliedResponse();
        throw error;
      }
      return NextResponse.json({
        success: true, archived: true, message: decision.message,
      });
    }
    const { data, error } = await authenticated.supabaseClient
      .from("publishing_tiers")
      .delete()
      .eq("id", tierId)
      .eq("owner_id", ownerId)
      .select("id, name")
      .maybeSingle();
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Tier not found." }, { status: 404 });
    return NextResponse.json({
      success: true, archived: false, message: decision.message,
    });
  } catch (error) {
    console.error("Publishing tier delete error", error);
    return NextResponse.json({ error: "Unable to delete this tier." }, { status: 500 });
  }
}
