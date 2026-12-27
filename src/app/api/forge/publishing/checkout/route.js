import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { isPaidGateEnabled } from "@/domains/publishing/paidTiers";
import { isMissing, notAppliedResponse } from "../publishingRouteShared";
import { publishingSiteUrl, publishingStripeClient } from "../paidRouteShared";

// FORGE Publishing slice 5 -- create a Stripe Checkout link for one
// member + tier. Owner-authenticated (Jason creates the link and
// sends it; a self-serve member portal is a later slice). MONEY
// GATE FIRST: unless FORGE_PUBLISHING_PAID_ENABLED is exactly
// "true", this refuses 503 in plain words and the Stripe client is
// never constructed -- zero Stripe calls while off. Gate on still
// needs STRIPE_MODE matching the key (test keys until Jason's word
// for live) and a Stripe price id saved on the tier.

export async function POST(request) {
  if (!isPaidGateEnabled()) {
    return NextResponse.json(
      {
        error: "Paid memberships are not turned on yet — no checkout "
          + "was created and nobody was charged.",
        gateOff: true,
      },
      { status: 503 },
    );
  }
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const body = await request.json().catch(() => ({}));
    const tierId = typeof body.tierId === "string" ? body.tierId.trim() : "";
    const memberId = typeof body.memberId === "string" ? body.memberId.trim() : "";
    const interval = body.interval === "yearly" ? "yearly" : "monthly";
    if (!tierId || !memberId) {
      return NextResponse.json(
        { error: "Pick a member and a tier first." }, { status: 400 });
    }
    const loadOne = async (table, id) => {
      const { data, error } = await authenticated.supabaseClient
        .from(table).select("*").eq("id", id).eq("owner_id", ownerId)
        .maybeSingle();
      if (error) {
        if (isMissing(error)) return { response: notAppliedResponse() };
        throw error;
      }
      return { row: data };
    };
    const tierLoaded = await loadOne("publishing_tiers", tierId);
    if (tierLoaded.response) return tierLoaded.response;
    const memberLoaded = await loadOne("publishing_members", memberId);
    if (memberLoaded.response) return memberLoaded.response;
    const tier = tierLoaded.row;
    const member = memberLoaded.row;
    if (!tier) {
      return NextResponse.json({ error: "Tier not found." }, { status: 404 });
    }
    if (!member) {
      return NextResponse.json({ error: "Member not found." }, { status: 404 });
    }
    if (!tier.active) {
      return NextResponse.json(
        { error: `Tier "${tier.name}" is archived — new checkouts are closed.` },
        { status: 400 });
    }
    if (member.status === "comped") {
      return NextResponse.json(
        { error: `${member.email} is comped and already reads paid posts free.` },
        { status: 400 });
    }
    if (member.unsubscribed_at || member.suppressed_at) {
      return NextResponse.json(
        { error: `${member.email} is unsubscribed/suppressed — fix that before checkout.` },
        { status: 400 });
    }
    const priceId = interval === "yearly"
      ? tier.stripe_yearly_price_id
      : tier.stripe_monthly_price_id;
    if (!priceId) {
      return NextResponse.json(
        {
          error: `Tier "${tier.name}" has no Stripe ${interval} price id yet. `
            + "Create the product/price in Stripe (test mode first) and "
            + "paste the price id on the tier.",
        },
        { status: 400 });
    }

    // ONE-SUBSCRIPTION GUARD (#917 P1): reserve/reuse the member's
    // single durable checkout intent BEFORE any Stripe call. Lost
    // responses and parallel POSTs reuse the same intent and the
    // same Stripe idempotency key; already-subscribed members are
    // refused here and at the persistence boundary.
    const { data: reserve, error: reserveError } = await authenticated
      .supabaseClient.rpc("publishing_reserve_checkout_intent", {
        p_owner_id: ownerId,
        p_member_id: member.id,
        p_tier_id: tier.id,
        p_interval: interval,
      });
    if (reserveError) {
      if (isMissing(reserveError) || ["PGRST202", "42883"].includes(reserveError.code)) return notAppliedResponse();
      throw reserveError;
    }
    if (reserve?.outcome === "already_subscribed") {
      return NextResponse.json(
        {
          error: `${member.email} already has a subscription — `
            + "no second checkout link was created.",
          alreadySubscribed: true,
        },
        { status: 409 });
    }
    if (reserve?.outcome === "intent_conflict") {
      return NextResponse.json(
        {
          error: `${member.email} already has an open checkout link `
            + "for a different tier/interval. It expires "
            + `${reserve.expires_at || "soon"}; reuse it or wait for `
            + "expiry before creating another.",
          intentConflict: true,
        },
        { status: 409 });
    }
    if (!["reserved", "reuse"].includes(reserve?.outcome)
      || !reserve.intent_id || !reserve.idempotency_key) {
      return NextResponse.json(
        { error: "Unable to reserve a checkout link. Try again." },
        { status: 502 });
    }
    if (reserve.checkout_url) {
      return NextResponse.json({
        success: true,
        reused: true,
        checkoutUrl: reserve.checkout_url,
        message: `Existing checkout link reused for ${member.email} `
          + `(${tier.name}, ${interval}) — no second link was created.`,
      });
    }

    const stripe = publishingStripeClient();
    const metadata = {
      forge_owner_id: ownerId,
      forge_member_id: member.id,
      forge_tier_id: tier.id,
      forge_intent_id: reserve.intent_id,
    };
    const siteUrl = publishingSiteUrl();
    const expiresAt = reserve.expires_at
      ? Math.floor(new Date(reserve.expires_at).getTime() / 1000)
      : null;
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      line_items: [{ price: priceId, quantity: 1 }],
      customer_email: member.email,
      metadata,
      subscription_data: { metadata },
      ...(expiresAt ? { expires_at: expiresAt } : {}),
      success_url: `${siteUrl}/blog?checkout=success`,
      cancel_url: `${siteUrl}/blog?checkout=canceled`,
    }, { idempotencyKey: reserve.idempotency_key });
    if (!session?.url) {
      return NextResponse.json(
        { error: "Stripe did not return a checkout link. Try again." },
        { status: 502 });
    }
    const { data: recorded, error: recordError } = await authenticated
      .supabaseClient.rpc("publishing_record_checkout_session", {
        p_owner_id: ownerId,
        p_intent_id: reserve.intent_id,
        p_session_id: session.id,
        p_checkout_url: session.url,
      });
    if (recordError) {
      if (isMissing(recordError) || ["PGRST202", "42883"].includes(recordError.code)) return notAppliedResponse();
      throw recordError;
    }
    const checkoutUrl = recorded?.checkout_url || session.url;
    return NextResponse.json({
      success: true,
      reused: reserve.outcome === "reuse",
      checkoutUrl,
      message: `Checkout link created for ${member.email} `
        + `(${tier.name}, ${interval}). They are charged only if they `
        + "complete checkout.",
    });
  } catch (error) {
    console.error("Publishing checkout error", error);
    return NextResponse.json(
      { error: "Unable to create a checkout link." }, { status: 500 });
  }
}
