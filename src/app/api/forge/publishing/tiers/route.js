import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  SUBSCRIPTION_STATUS_LABELS, formatTierPrice, isPaidGateEnabled,
  validateTierInput,
} from "@/domains/publishing/paidTiers";
import { isMissing, notAppliedResponse } from "../publishingRouteShared";
import { loadPaidState } from "../paidRouteShared";

// FORGE Publishing slice 5 -- paid tiers admin. Owner-scoped like
// members (auth + RLS). Creating a tier charges nobody: Stripe
// product/price ids are pasted in after Jason creates them in
// Stripe (test mode first), and checkout stays gated OFF until
// FORGE_PUBLISHING_PAID_ENABLED is exactly "true".

export async function GET() {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const state = await loadPaidState(authenticated.supabaseClient, ownerId);
    if (!state) return notAppliedResponse();
    const memberById = new Map(state.members.map((member) => [member.id, member]));
    const tiers = [...state.tiers]
      .sort((a, b) => (a.sort_order - b.sort_order)
        || String(a.created_at).localeCompare(String(b.created_at)))
      .map((tier) => {
        const subs = state.subscriptions.filter((row) => row.tier_id === tier.id);
        return {
          ...tier,
          price_label: formatTierPrice(tier),
          subscriber_count: subs.length,
          live_subscriber_count: subs.filter(
            (row) => ["active", "past_due", "incomplete"].includes(row.status),
          ).length,
          checkout_ready: Boolean(
            tier.active && tier.stripe_monthly_price_id),
        };
      });
    const subscriptions = [...state.subscriptions]
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
      .map((row) => ({
        ...row,
        status_label: SUBSCRIPTION_STATUS_LABELS[row.status] || row.status,
        member_email: memberById.get(row.member_id)?.email || null,
        member_name: memberById.get(row.member_id)?.name || null,
        member_status: memberById.get(row.member_id)?.status || null,
        tier_name: state.tiers.find((tier) => tier.id === row.tier_id)?.name || null,
      }));
    return NextResponse.json({
      success: true,
      paidGateEnabled: isPaidGateEnabled(),
      tiers,
      subscriptions,
      counts: {
        tiers: tiers.length,
        paying: subscriptions.filter((row) => row.status === "active").length,
        pastDue: subscriptions.filter((row) => row.status === "past_due").length,
      },
    });
  } catch (error) {
    console.error("Publishing tier list error", error);
    return NextResponse.json({ error: "Unable to load tiers." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateTierInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    const now = new Date().toISOString();
    const tier = {
      owner_id: ownerId,
      id: `publishing_tier_${crypto.randomUUID()}`,
      ...value,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient
      .from("publishing_tiers").insert(tier);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      tierId: tier.id,
      message: `Saved tier "${value.name}" (${formatTierPrice(value)}). `
        + "Nobody is charged until checkout is turned on and a member pays.",
    });
  } catch (error) {
    console.error("Publishing tier create error", error);
    return NextResponse.json({ error: "Unable to create this tier." }, { status: 500 });
  }
}
