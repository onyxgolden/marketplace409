import { NextResponse } from "next/server";
import { projectStripeEvent } from "@/domains/publishing/paidTiers";
import {
  publishingServiceClient, webhookStripeClient,
} from "../paidRouteShared";

// FORGE Publishing slice 5 -- Stripe webhook projection. This route
// never moves money; it only mirrors Stripe's subscription state
// into publishing_subscriptions + member status. Safety rails:
//   * No FORGE_PUBLISHING_STRIPE_WEBHOOK_SECRET configured -> refuse
//     503, process nothing (an unverifiable webhook is not trusted).
//   * Signature verified against the RAW body before anything else;
//     a bad signature is a 400 and writes nothing.
//   * Event-id dedupe lives in the service-role-only
//     publishing_apply_stripe_event RPC (primary key): Stripe
//     retries and replays grant nothing twice.
//   * Runs even when the paid gate is off, so flipping checkout off
//     never strands a cancellation unprojected.
// Test-mode events only until Jason configures live keys/secret.

function minimalPayload(event) {
  const object = event?.data?.object || {};
  return {
    id: event.id,
    type: event.type,
    created: event.created || null,
    object: {
      id: object.id || null,
      status: object.status || null,
      payment_status: object.payment_status || null,
      customer: typeof object.customer === "string" ? object.customer : null,
      subscription: typeof object.subscription === "string"
        ? object.subscription : null,
      metadata: object.metadata || null,
    },
  };
}

function subscriptionIdOf(event) {
  const object = event?.data?.object || {};
  if (typeof object.subscription === "string") return object.subscription;
  const details = object.parent?.subscription_details;
  if (typeof details?.subscription === "string") return details.subscription;
  if (event?.type?.startsWith("customer.subscription.")) return object.id || null;
  return null;
}

export async function POST(request) {
  const verifier = webhookStripeClient();
  if (!verifier) {
    return NextResponse.json(
      { error: "Publishing webhook is not configured." }, { status: 503 });
  }
  const signature = request.headers.get("stripe-signature");
  if (!signature) {
    return NextResponse.json(
      { error: "Missing Stripe signature." }, { status: 400 });
  }
  const rawBody = await request.text();
  let event;
  try {
    event = verifier.stripe.webhooks.constructEvent(
      rawBody, signature, verifier.secret);
  } catch {
    return NextResponse.json(
      { error: "Stripe signature did not verify." }, { status: 400 });
  }

  try {
    const service = publishingServiceClient();
    if (!service) {
      // 500 so Stripe retries once configuration is fixed; nothing
      // was written, so the retry is safe.
      return NextResponse.json(
        { error: "Publishing webhook storage is not configured." },
        { status: 500 });
    }
    // Invoice events may carry no metadata; the existing projection
    // row (by Stripe subscription id) supplies owner/member/tier.
    let existing = null;
    const stripeSubscriptionId = subscriptionIdOf(event);
    if (stripeSubscriptionId) {
      const { data, error } = await service
        .from("publishing_subscriptions")
        .select("*")
        .eq("stripe_subscription_id", stripeSubscriptionId)
        .limit(1);
      if (error) throw error;
      existing = data?.[0] || null;
    }
    const projection = projectStripeEvent(event, existing);
    if (!projection) {
      return NextResponse.json({ success: true, ignored: true });
    }
    const { data, error } = await service.rpc(
      "publishing_apply_stripe_event", {
        p_event_id: event.id,
        p_event_type: event.type,
        p_payload: minimalPayload(event),
        p_projection: projection,
      });
    if (error) throw error;
    return NextResponse.json({
      success: true,
      duplicate: Boolean(data?.duplicate),
      applied: Boolean(data?.applied),
      ...(data?.reason ? { reason: data.reason } : {}),
    });
  } catch (error) {
    console.error("Publishing Stripe webhook error", error);
    return NextResponse.json(
      { error: "Unable to process this webhook." }, { status: 500 });
  }
}
