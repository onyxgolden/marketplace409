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
