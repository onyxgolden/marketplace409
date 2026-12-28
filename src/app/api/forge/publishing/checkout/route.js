import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  checkoutExpiryTooSoon, classifyCheckoutSessionSettlement,
  isPaidGateEnabled, isStripeCheckoutUrl, mapStripeSubscriptionStatus,
  providerMetadataBound,
} from "@/domains/publishing/paidTiers";
import { isMissing, notAppliedResponse } from "../publishingRouteShared";
import {
  publishingServiceClient, publishingSiteUrl, publishingStripeClient,
} from "../paidRouteShared";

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

    // ONE-SUBSCRIPTION GUARD (#917 P1 + #920): reserve/reuse the
    // member's single durable checkout intent BEFORE any Stripe
    // create. Lost responses and parallel POSTs reuse the same
    // intent and idempotency key; already-subscribed members are
    // refused here and at the persistence boundary. An intent whose
    // local expiry passed is NOT released on the timestamp alone
    // (#920: session A may have completed just before expiry with
    // the webhook delayed) -- reserve parks it settlement_unknown
    // and only an authoritative Stripe read below can release it.
    const reserveIntent = async () => {
      const { data, error } = await authenticated.supabaseClient.rpc(
        "publishing_reserve_checkout_intent", {
          p_owner_id: ownerId,
          p_member_id: member.id,
          p_tier_id: tier.id,
          p_interval: interval,
        });
      if (error) {
        if (isMissing(error) || ["PGRST202", "42883"].includes(error.code)) {
          return { response: notAppliedResponse() };
        }
        throw error;
      }
      return { reserve: data };
    };
    const settlementUnknownResponse = () => NextResponse.json(
      {
        error: `${member.email} has a previous checkout whose payment `
          + "state is not settled yet — no second checkout link was "
          + "created. Try again once Stripe confirms the first one.",
        settlementUnknown: true,
      },
      { status: 409 });
    const settlementPaidResponse = () => NextResponse.json(
      {
        error: `${member.email} already paid through the previous `
          + "checkout — no second checkout link was created.",
        settlementPaid: true,
        alreadySubscribed: true,
      },
      { status: 409 });
    // #956: a stored session association without verified
    // provenance (e.g. recorded pre-migration through the old
    // authenticated RPC) is unknown, however Stripe-hosted its
    // URL looks. It may be handed out only after a provider
    // reverify of the EXACT session id, positive metadata binding
    // to this owner/member/tier/intent, and payable (open) state;
    // the URL handed out is the provider's, never the stored one.
    const reverifyStoredSession = async (sessionId, intentId) => {
      if (!sessionId || !intentId) return null;
      let providerSession = null;
      try {
        providerSession = await publishingStripeClient()
          .checkout.sessions.retrieve(sessionId);
      } catch {
        return null;
      }
      if (!providerSession || providerSession.id !== sessionId
        || classifyCheckoutSessionSettlement(providerSession) !== "open"
        || !isStripeCheckoutUrl(providerSession.url)
        || !providerMetadataBound(providerSession.metadata, {
          ownerId, memberId: member.id,
          tierId: tier.id, intentId,
        })) {
        return null;
      }
      return providerSession;
    };
    const reusedCheckoutResponse = (checkoutUrl) => NextResponse.json({
      success: true,
      reused: true,
      checkoutUrl,
      message: `Existing checkout link reused for ${member.email} `
        + `(${tier.name}, ${interval}) — no second link was created.`,
    });

    let { reserve, response: reserveResponse } = await reserveIntent();
    if (reserveResponse) return reserveResponse;

    if (reserve?.outcome === "settlement_unknown") {
      if (reserve.reconciliation_outcome === "paid") {
        return settlementPaidResponse();
      }
      if (!reserve.intent_id || !reserve.stripe_session_id) {
        // No recorded session to reconcile against: ambiguous.
        // Minting B here is exactly the duplicate window.
        return settlementUnknownResponse();
      }
      const stripe = publishingStripeClient();
      let priorSession = null;
      try {
        priorSession = await stripe.checkout.sessions.retrieve(
          reserve.stripe_session_id);
      } catch {
        return settlementUnknownResponse();
      }
      // #936 positive exact binding: owner+member+tier+intent must
      // ALL be present and equal. Missing metadata (legacy/unbound
      // or an unrelated planted session) stays unknown -- a genuine
      // read of someone else's expired session never releases A.
      if (!priorSession || priorSession.id !== reserve.stripe_session_id
        || !providerMetadataBound(priorSession.metadata, {
          ownerId, memberId: member.id,
          tierId: reserve.tier_id, intentId: reserve.intent_id,
        })) {
        return settlementUnknownResponse();
      }
      const settlement = classifyCheckoutSessionSettlement(priorSession);
      if (settlement === "open") {
        // A is still payable: hand back A itself (same tier/interval
        // only), never mint B beside it.
        if (isStripeCheckoutUrl(priorSession.url)
          && reserve.tier_id === tier.id
          && reserve.billing_interval === interval) {
          return NextResponse.json({
            success: true,
            reused: true,
            checkoutUrl: priorSession.url,
            message: `Existing checkout link reused for ${member.email} `
              + `(${tier.name}, ${interval}) — no second link was created.`,
          });
        }
        return settlementUnknownResponse();
      }
      if (settlement !== "paid" && settlement !== "expired_unpaid") {
        return settlementUnknownResponse();
      }
      // Authoritative outcome: record it through the service-role
      // reconcile RPC (owner-authenticated callers cannot forge a
      // release through PostgREST). Paid also projects the
      // subscription so reserve stays blocked on the projection,
      // not just on the parked intent.
      let subscriptionPayload = null;
      if (settlement === "paid") {
        // Snapshot fence (#936): stamp BEFORE the provider read so
        // SQL can refuse to overwrite a signed projection whose
        // event was created at/after this snapshot was taken.
        const snapshotAt = Math.floor(Date.now() / 1000);
        let subscription = priorSession.subscription;
        if (typeof subscription === "string" && subscription) {
          try {
            subscription = await stripe.subscriptions.retrieve(subscription);
          } catch {
            subscription = null;
          }
        }
        // Exact subscription identity: project only a subscription
        // positively bound to this owner/member/tier/intent.
        if (subscription?.id && providerMetadataBound(
          subscription.metadata, {
            ownerId, memberId: member.id,
            tierId: reserve.tier_id, intentId: reserve.intent_id,
          })) {
          const periodEnd = subscription.current_period_end
            || subscription.items?.data?.[0]?.current_period_end;
          subscriptionPayload = {
            stripeSubscriptionId: subscription.id,
            stripeCustomerId: typeof subscription.customer === "string"
              ? subscription.customer : subscription.customer?.id || null,
            status: mapStripeSubscriptionStatus(subscription.status),
            currentPeriodEnd: Number.isFinite(periodEnd)
              ? new Date(periodEnd * 1000).toISOString() : null,
            cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end),
            canceledAt: Number.isFinite(subscription.canceled_at)
              ? new Date(subscription.canceled_at * 1000).toISOString()
              : null,
            snapshotAt,
          };
        }
      }
      const service = publishingServiceClient();
      if (!service) return settlementUnknownResponse();
      const { data: reconciled, error: reconcileError } = await service.rpc(
        "publishing_reconcile_checkout_intent", {
          p_owner_id: ownerId,
          p_intent_id: reserve.intent_id,
          p_session_id: reserve.stripe_session_id,
          p_outcome: settlement,
          p_subscription: subscriptionPayload,
          p_session_metadata: priorSession.metadata,
        });
      if (reconcileError) {
        if (isMissing(reconcileError)
          || ["PGRST202", "42883"].includes(reconcileError.code)) {
          return notAppliedResponse();
        }
        return settlementUnknownResponse();
      }
      if (settlement === "paid") {
        return reconciled?.outcome === "settlement_paid"
          ? settlementPaidResponse()
          : settlementUnknownResponse();
      }
      if (reconciled?.outcome !== "released") {
        return settlementUnknownResponse();
      }
      // Slot authoritatively released: reserve fresh exactly once.
      ({ reserve, response: reserveResponse } = await reserveIntent());
      if (reserveResponse) return reserveResponse;
      if (reserve?.outcome === "settlement_unknown") {
        return settlementUnknownResponse();
      }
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
    if (reserve.checkout_url || reserve.stripe_session_id
      || reserve.stored_checkout_unverified === true) {
      // #956: verified provenance (stamped only by the service-role,
      // metadata-bound record path) may reuse the stored link.
      // Anything else -- including a pre-migration Stripe-hosted
      // URL recorded through the old authenticated RPC, or a
      // reserve response from before the provenance migration --
      // must reverify at the provider first. Unknown associations
      // quarantine: no stored link handed out, no replacement
      // minted beside a session that may still be payable.
      if (reserve.session_verified === true
        && isStripeCheckoutUrl(reserve.checkout_url)) {
        return reusedCheckoutResponse(reserve.checkout_url);
      }
      const providerSession = await reverifyStoredSession(
        reserve.stripe_session_id, reserve.intent_id);
      if (!providerSession) return settlementUnknownResponse();
      // Stamp verified provenance through the trusted record path
      // before handing anything out; only an exact recorded match
      // for this provider session may report success.
      const stampService = publishingServiceClient();
      if (!stampService) return settlementUnknownResponse();
      const { data: stamped, error: stampError } = await stampService
        .rpc("publishing_record_checkout_session", {
          p_owner_id: ownerId,
          p_intent_id: reserve.intent_id,
          p_member_id: member.id,
          p_tier_id: tier.id,
          p_session_id: providerSession.id,
          p_checkout_url: providerSession.url,
          p_session_metadata: providerSession.metadata,
        });
      if (stampError) {
        if (isMissing(stampError)
          || ["PGRST202", "42883"].includes(stampError.code)) {
          return notAppliedResponse();
        }
        return settlementUnknownResponse();
      }
      if (!["recorded", "reuse"].includes(stamped?.outcome)
        || stamped.checkout_url !== providerSession.url
        || (stamped.stripe_session_id
          && stamped.stripe_session_id !== providerSession.id)) {
        return settlementUnknownResponse();
      }
      return reusedCheckoutResponse(providerSession.url);
    }
    // No recorded URL: minting needs the reservation expiry to stay
    // at/above Stripe's expires_at minimum. A late retry below it
    // is ambiguous (#920) -- refuse, do not mint at a made-up expiry
    // and do not hand out a link the intent never recorded.
    if (checkoutExpiryTooSoon(reserve.expires_at)) {
      return NextResponse.json(
        {
          error: `${member.email} has a checkout link too close to `
            + "expiry to safely recreate — no new checkout link was "
            + "created. Try again after it settles.",
          ambiguousCheckout: true,
        },
        { status: 409 });
    }

    const stripe = publishingStripeClient();
    const metadata = {
      forge_owner_id: ownerId,
      forge_member_id: member.id,
      forge_tier_id: tier.id,
      forge_intent_id: reserve.intent_id,
    };
    const siteUrl = publishingSiteUrl();
    const expiresAt = Math.floor(
      new Date(reserve.expires_at).getTime() / 1000);
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      line_items: [{ price: priceId, quantity: 1 }],
      customer_email: member.email,
      metadata,
      subscription_data: { metadata },
      expires_at: expiresAt,
      success_url: `${siteUrl}/blog?checkout=success`,
      cancel_url: `${siteUrl}/blog?checkout=canceled`,
    }, { idempotencyKey: reserve.idempotency_key });
    if (!session?.url || !isStripeCheckoutUrl(session.url)
      || !providerMetadataBound(session.metadata, {
        ownerId, memberId: member.id,
        tierId: tier.id, intentId: reserve.intent_id,
      })) {
      // Provider result not positively bound to this intent (or URL
      // without Stripe provenance): record nothing, hand out
      // nothing. A retry reuses the same idempotency key.
      return NextResponse.json(
        {
          error: `${member.email}'s checkout could not be verified `
            + "against the reserved link — no checkout link was "
            + "handed out. Try again once it settles.",
          ambiguousCheckout: true,
        },
        { status: 409 });
    }
    // #936 service-only, identity-bound record path: authenticated
    // callers have no EXECUTE on this RPC (SQL), so a workspace
    // caller cannot plant an unrelated session/URL. No service
    // client = no record = no URL handed out.
    const recordService = publishingServiceClient();
    if (!recordService) return settlementUnknownResponse();
    const { data: recorded, error: recordError } = await recordService
      .rpc("publishing_record_checkout_session", {
        p_owner_id: ownerId,
        p_intent_id: reserve.intent_id,
        p_member_id: member.id,
        p_tier_id: tier.id,
        p_session_id: session.id,
        p_checkout_url: session.url,
        p_session_metadata: session.metadata,
      });
    if (recordError) {
      if (isMissing(recordError) || ["PGRST202", "42883"].includes(recordError.code)) return notAppliedResponse();
      throw recordError;
    }
    // #920: intent_closed/unknown_intent come back WITHOUT a SQL
    // error. Only recorded/reuse carrying the recorded URL may
    // report success -- never fall back to the unrecorded
    // session.url, which would hand out a link outside the durable
    // one-intent guard.
    // #956 reuse-on-record: a recorded URL that is not the exact
    // session just created/verified above is an older association
    // (pre-migration "reuse", or post-migration
    // "unverified_association" with the stored URL withheld).
    // Hand it out only with verified provenance, or after the same
    // provider reverify (exact id + metadata + open) -- and then
    // hand out the provider URL, never the stored string. Unknown
    // associations quarantine; neither link is handed out.
    let recordedUrl = null;
    if (["recorded", "reuse"].includes(recorded?.outcome)
      && isStripeCheckoutUrl(recorded.checkout_url)
      && (recorded.checkout_url === session.url
        || recorded.session_verified === true)) {
      recordedUrl = recorded.checkout_url;
    } else if (["reuse", "unverified_association"]
      .includes(recorded?.outcome) && recorded.stripe_session_id) {
      const providerSession = await reverifyStoredSession(
        recorded.stripe_session_id, reserve.intent_id);
      if (!providerSession) return settlementUnknownResponse();
      recordedUrl = providerSession.url;
    }
    if (!recordedUrl) {
      return NextResponse.json(
        {
          error: `${member.email}'s checkout could not be recorded `
            + "against the reserved link — no checkout link was "
            + "handed out. Try again once it settles.",
          ambiguousCheckout: true,
        },
        { status: 409 });
    }
    return NextResponse.json({
      success: true,
      reused: reserve.outcome === "reuse" || recorded.outcome === "reuse",
      checkoutUrl: recordedUrl,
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
