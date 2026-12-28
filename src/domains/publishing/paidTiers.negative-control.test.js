// FORGE Publishing slice 5 -- NEGATIVE CONTROLS (written/run FIRST,
// before the shipped code). Each hazard is the naive shape a quick
// paid-tier build would take; the shipped rule beside it must close
// the hole. Permanent: if someone re-widens visibility, drops the
// subscription status check, or removes event dedupe, these fail.
//
// Hazard A: widening the member bundle filter to include 'paid'
//   visibility for every proven member leaks paid posts to free
//   members.
// Hazard B: checking member.status === 'paid' without the
//   subscription state lets a canceled/expired subscriber keep paid
//   access forever (status flips only when a webhook lands).
// Hazard C: applying a Stripe webhook without event-id dedupe
//   double-grants on replay (Stripe retries deliveries routinely).

import { describe, expect, it } from "vitest";

const NOW = new Date("2026-12-26T12:00:00Z");
const POSTS = [
  { slug: "public-post", visibility: "public", status: "published", published_at: "2026-12-25T12:00:00Z" },
  { slug: "members-post", visibility: "members", status: "published", published_at: "2026-12-25T12:00:00Z" },
  { slug: "SECRET-PAID", visibility: "paid", status: "published", published_at: "2026-12-25T12:00:00Z" },
];
const FREE = { id: "m-free", email: "free@example.com", status: "free" };
const PAID_CANCELED = { id: "m-paid", email: "paid@example.com", status: "paid" };
const CANCELED_SUB = {
  member_id: "m-paid", status: "canceled",
  current_period_end: "2026-12-20T12:00:00Z", // period already ended
  cancel_at_period_end: false, canceled_at: "2026-12-20T12:00:00Z",
};

// --- Naive shapes (the hazards) -------------------------------------------
function naiveVisiblePosts(posts, member) {
  // Slice 3 filter with 'paid' simply added to the visibility list.
  if (!member) return posts.filter((post) => post.visibility === "public");
  return posts.filter(
    (post) => ["public", "members", "paid"].includes(post.visibility));
}
function naiveHasPaidAccess(member) {
  return member?.status === "paid" || member?.status === "comped";
}
function naiveApplyWebhook(state, event) {
  // No dedupe: every delivery grants again.
  return {
    ...state,
    grants: state.grants + 1,
    member: { ...state.member, status: "paid" },
    lastEventId: event.id,
  };
}

describe("negative controls: naive paid-tier shapes leak (pre-fix hazards)", () => {
  it("A: naive widened visibility leaks the paid post to a free member", () => {
    const slugs = naiveVisiblePosts(POSTS, FREE).map((post) => post.slug);
    expect(slugs).toContain("SECRET-PAID");
  });

  it("B: naive status-only check keeps a canceled subscriber paid", () => {
    expect(CANCELED_SUB.status).toBe("canceled");
    expect(naiveHasPaidAccess(PAID_CANCELED)).toBe(true);
  });

  it("C: naive webhook apply double-grants on replay", () => {
    const event = { id: "evt_test_1", type: "checkout.session.completed" };
    let state = { grants: 0, member: { ...FREE }, lastEventId: null };
    state = naiveApplyWebhook(state, event);
    state = naiveApplyWebhook(state, event); // Stripe retry, same event id
    expect(state.grants).toBe(2);
  });
});

// --- Shipped shapes close each hole ---------------------------------------
import { applyStripeEvent, memberHasPaidAccess } from "./paidTiers";
import { filterMemberPosts } from "./members";

describe("shipped paid-tier rules close the hazards", () => {
  it("A: free member gets public+members only; paid post stays hidden", () => {
    const slugs = filterMemberPosts(POSTS, {
      isMember: true,
      hasPaidAccess: memberHasPaidAccess(FREE, null, NOW),
    }, NOW).map((post) => post.slug);
    expect([...slugs].sort()).toEqual(["members-post", "public-post"]);
    expect(slugs).not.toContain("SECRET-PAID");
  });

  it("B: canceled past period end loses paid access despite paid status", () => {
    expect(memberHasPaidAccess(PAID_CANCELED, CANCELED_SUB, NOW)).toBe(false);
  });

  it("C: replayed webhook event is a no-op, never a double grant", () => {
    const event = {
      id: "evt_test_1",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_1", customer: "cus_test_1",
          subscription: "sub_test_1", payment_status: "paid",
          metadata: {
            forge_owner_id: "owner-1", forge_member_id: "m-free",
            forge_tier_id: "tier-1",
          },
        },
      },
    };
    const first = applyStripeEvent(
      { member: { ...FREE }, subscription: null, processedEventIds: [] },
      event, NOW);
    expect(first.applied).toBe(true);
    expect(first.state.member.status).toBe("paid");
    const replay = applyStripeEvent(first.state, event, NOW);
    expect(replay.applied).toBe(false);
    expect(replay.duplicate).toBe(true);
    expect(replay.state).toBe(first.state);
    expect(replay.state.processedEventIds).toEqual(["evt_test_1"]);
  });
});

// --- Fix-forward #917 hazards ---------------------------------------------
// Hazard D: distinct stale webhook (delayed checkout completion)
//   applied after a newer deletion restores revoked access.
// Hazard E: checkout with a fresh random idempotency key per POST
//   mints two payable links (route/RPC proof in migration + route
//   tests; here the ordering half).
describe("fix-forward #917: stale distinct events never re-grant", () => {
  const META917 = {
    forge_owner_id: "owner-1", forge_member_id: "m-free",
    forge_tier_id: "tier-1",
  };
  const JAN1 = Math.floor(Date.parse("2027-01-01T12:00:00Z") / 1000);
  const JAN31 = Math.floor(Date.parse("2027-01-31T12:00:00Z") / 1000);
  const FEB15 = Math.floor(Date.parse("2027-02-15T12:00:00Z") / 1000);
  const checkout917 = (id, created, subId = "sub_917") => ({
    id, type: "checkout.session.completed", created,
    data: { object: {
      id: `cs_${id}`, customer: "cus_917", subscription: subId,
      payment_status: "paid", metadata: META917,
    } },
  });
  const deleted917 = {
    id: "evt_del_917", type: "customer.subscription.deleted", created: JAN31,
    data: { object: {
      id: "sub_917", customer: "cus_917", status: "canceled",
      current_period_end: JAN31, ended_at: JAN31, metadata: META917,
    } },
  };

  it("D: Jan 31 deletion, then delayed distinct Jan 1 checkout = stale, no access", () => {
    const start = {
      member: { ...FREE }, subscription: null, processedEventIds: [],
    };
    const paid = applyStripeEvent(start, checkout917("evt_co_917", JAN1),
      new Date(JAN1 * 1000));
    expect(paid.state.member.status).toBe("paid");
    const revoked = applyStripeEvent(paid.state, deleted917,
      new Date(JAN31 * 1000));
    expect(revoked.state.member.status).toBe("free");
    // Distinct event id, older created: the exact ChatGPT replay.
    const stale = applyStripeEvent(revoked.state,
      checkout917("evt_co_917_delayed", JAN1), new Date(FEB15 * 1000));
    expect(stale.applied).toBe(false);
    expect(stale.stale).toBe(true);
    expect(stale.state.member.status).toBe("free");
    expect(stale.state.subscription.status).toBe("canceled");
    expect(memberHasPaidAccess(
      { status: "paid" }, stale.state.subscription,
      new Date(FEB15 * 1000))).toBe(false);
  });

  it("D2: legitimate re-subscribe (new sub, newer event) applies", () => {
    const start = {
      member: { ...FREE }, subscription: null, processedEventIds: [],
    };
    const paid = applyStripeEvent(start, checkout917("evt_a", JAN1),
      new Date(JAN1 * 1000));
    const revoked = applyStripeEvent(paid.state, deleted917,
      new Date(JAN31 * 1000));
    const again = applyStripeEvent(revoked.state,
      checkout917("evt_b", FEB15, "sub_917_new"), new Date(FEB15 * 1000));
    expect(again.applied).toBe(true);
    expect(again.state.member.status).toBe("paid");
    expect(again.state.subscription.stripe_subscription_id).toBe("sub_917_new");
    // Provisional grant is bounded, not indefinite.
    expect(memberHasPaidAccess({ status: "paid" }, again.state.subscription,
      new Date(FEB15 * 1000 + 25 * 60 * 60 * 1000))).toBe(false);
  });
});

// --- Fix-forward #920 hazards ---------------------------------------------
// Hazard F: reserve treats local expires_at <= now as proof session A
//   never paid. A completed just before expiry, webhook delayed;
//   expiry+1 frees the slot and mints B -- two subscriptions charge.
// Hazard G: record returns intent_closed/unknown_intent (no SQL
//   error) and the route falls back to session.url success, handing
//   out a link the durable intent never recorded.
describe("fix-forward #920: local expiry never releases a paid slot", () => {
  function naiveReserveAfterLocalExpiry(intent, now) {
    // Pre-#920 SQL shape: expired open intent -> 'expired', insert B.
    if (intent.expires_at <= now) {
      return { outcome: "reserved", intent_id: "intent-B",
        idempotency_key: "key-B" };
    }
    return { outcome: "reuse", intent_id: intent.id };
  }

  it("F: naive local-expiry release mints B while A already paid", () => {
    const intentA = {
      id: "intent-A", status: "created", stripe_session_id: "cs_A",
      expires_at: "2026-12-28T12:00:00Z",
      // Provider truth the local row cannot see yet (webhook delayed):
      providerSession: { status: "complete", payment_status: "paid" },
    };
    const naive = naiveReserveAfterLocalExpiry(
      intentA, "2026-12-28T12:00:01Z");
    expect(naive.outcome).toBe("reserved"); // B minted: duplicate window
    expect(naive.intent_id).not.toBe(intentA.id);
  });

  it("F shipped: only authoritative expired+unpaid releases; paid blocks", async () => {
    const { classifyCheckoutSessionSettlement } = await import("./paidTiers");
    expect(classifyCheckoutSessionSettlement(
      { status: "complete", payment_status: "paid" })).toBe("paid");
    expect(classifyCheckoutSessionSettlement(
      { status: "expired", payment_status: "unpaid" }))
      .toBe("expired_unpaid");
    // No provider read / junk read = unknown, never a release.
    expect(classifyCheckoutSessionSettlement(null)).toBe("unknown");
  });

  it("G: naive session.url fallback reports success on intent_closed", () => {
    const recorded = { outcome: "intent_closed", status: "completed" };
    const session = { url: "https://checkout.stripe.com/c/pay/cs_B" };
    const naiveCheckoutUrl = recorded.checkout_url || session.url;
    expect(naiveCheckoutUrl).toBe(session.url); // unrecorded link handed out
  });
});

// --- Fix-forward #936 hazards ---------------------------------------------
// Hazard H: record path open to authenticated callers + reconcile
//   accepting missing metadata. Lost record for real session A; a
//   workspace caller plants unrelated expired session X, reconcile
//   releases the slot, B mints beside a possibly-paid A.
// Hazard I: reconciliation upsert with no ordering fence overwrites
//   a newer signed cancellation with a stale active snapshot.
describe("fix-forward #936: unbound sessions and stale snapshots", () => {
  it("H: naive missing-metadata acceptance releases on unrelated X", () => {
    // Pre-#936 route check: reject only if intent metadata present
    // and mismatched.
    const naiveBound = (session, intentId) => {
      const prior = session?.metadata?.forge_intent_id;
      return !(prior && prior !== intentId);
    };
    const unrelatedExpired = {
      id: "cs_X", status: "expired", payment_status: "unpaid",
      metadata: {},
    };
    expect(naiveBound(unrelatedExpired, "intent-A")).toBe(true); // hazard
  });

  it("H shipped: missing/partial metadata is unbound", async () => {
    const { providerMetadataBound } = await import("./paidTiers");
    const expected = {
      ownerId: "owner-1", memberId: "m1", tierId: "tier-1",
      intentId: "intent-A",
    };
    expect(providerMetadataBound({}, expected)).toBe(false);
    expect(providerMetadataBound(
      { forge_intent_id: "intent-A" }, expected)).toBe(false);
    expect(providerMetadataBound({
      forge_owner_id: "owner-1", forge_member_id: "m1",
      forge_tier_id: "tier-1", forge_intent_id: "intent-A",
    }, expected)).toBe(true);
  });

  it("I: naive reconcile upsert overwrites newer signed cancellation", () => {
    // Signed projection after webhook: canceled, last_event newer.
    const signed = {
      stripe_subscription_id: "sub_A", status: "canceled",
      canceled_at: "2026-12-28T13:00:00Z", last_event_created: 2000,
    };
    // Snapshot retrieved before that webhook: still active.
    const staleSnapshot = { status: "active", canceled_at: null };
    const naive = {
      ...signed, status: staleSnapshot.status,
      canceled_at: staleSnapshot.canceled_at,
    };
    expect(naive.status).toBe("active"); // hazard: access re-granted
    expect(naive.last_event_created).toBe(2000); // stamp preserved, state stale
  });
});
