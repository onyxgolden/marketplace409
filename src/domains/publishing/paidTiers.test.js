import { describe, expect, it } from "vitest";
import {
  applyStripeEvent, centsToDollarsInput, checkoutExpiryTooSoon,
  classifyCheckoutSessionSettlement, dollarsToCents, formatTierPrice,
  isStripeCheckoutUrl, providerMetadataBound,
  isPaidGateEnabled, memberHasPaidAccess, memberStatusForSubscription,
  projectStripeEvent, tierDeleteDecision, validateTierInput,
} from "./paidTiers";

const NOW = new Date("2026-12-26T12:00:00Z");
const FUTURE = "2027-01-26T12:00:00Z";
const PAST = "2026-12-20T12:00:00Z";
const META = {
  forge_owner_id: "owner-1", forge_member_id: "m1", forge_tier_id: "t1",
};
const unix = (iso) => Math.floor(new Date(iso).getTime() / 1000);

describe("paid gate", () => {
  it("OFF unless exactly true", () => {
    expect(isPaidGateEnabled({})).toBe(false);
    expect(isPaidGateEnabled({ FORGE_PUBLISHING_PAID_ENABLED: "yes" })).toBe(false);
    expect(isPaidGateEnabled({ FORGE_PUBLISHING_PAID_ENABLED: "TRUE" })).toBe(false);
    expect(isPaidGateEnabled({ FORGE_PUBLISHING_PAID_ENABLED: "true" })).toBe(true);
  });
});

describe("validateTierInput", () => {
  it("accepts cents, defaults currency/active/sort, nulls optionals", () => {
    const { ok, value } = validateTierInput({ name: "Supporter", monthlyCents: 1000 });
    expect(ok).toBe(true);
    expect(value).toMatchObject({
      name: "Supporter", monthly_cents: 1000, yearly_cents: null,
      currency: "usd", active: true, sort_order: 0,
      stripe_product_id: null, stripe_monthly_price_id: null,
    });
  });

  it("converts dollar strings to integer cents without floats", () => {
    const { ok, value } = validateTierInput({
      name: "Supporter", monthlyDollars: "10.50", yearlyDollars: "$100",
    });
    expect(ok).toBe(true);
    expect(value.monthly_cents).toBe(1050);
    expect(value.yearly_cents).toBe(10000);
  });

  it("refuses zero/negative/fractional cents and missing name plainly", () => {
    expect(validateTierInput({ name: "x", monthlyCents: 0 }).errors.monthlyCents)
      .toMatch(/more than \$0/);
    expect(validateTierInput({ name: "x", monthlyCents: -5 }).ok).toBe(false);
    expect(validateTierInput({ name: "x", monthlyCents: 10.5 }).ok).toBe(false);
    expect(validateTierInput({ monthlyCents: 1000 }).errors.name)
      .toMatch(/Give the tier a name/);
    expect(validateTierInput({ name: "x", monthlyCents: 1000, yearlyCents: 0 }).ok)
      .toBe(false);
  });

  it("validates Stripe id prefixes and currency, partial PATCH skips rest", () => {
    expect(validateTierInput({
      name: "x", monthlyCents: 1000, stripeMonthlyPriceId: "prod_123",
    }).errors.stripeMonthlyPriceId).toMatch(/price_/);
    const patched = validateTierInput(
      { stripeMonthlyPriceId: "price_test123", active: false }, { partial: true });
    expect(patched.ok).toBe(true);
    expect(patched.value).toEqual({
      stripe_monthly_price_id: "price_test123", active: false,
    });
    expect(validateTierInput({ currency: "US" }, { partial: true }).ok).toBe(false);
  });
});

describe("price words", () => {
  it("formats plain-words prices and dollar inputs", () => {
    expect(formatTierPrice({ monthly_cents: 1000, yearly_cents: null, currency: "usd" }))
      .toBe("$10/month");
    expect(formatTierPrice({ monthly_cents: 1050, yearly_cents: 10000, currency: "usd" }))
      .toBe("$10.50/month · $100/year");
    expect(dollarsToCents("0")).toBeNull();
    expect(dollarsToCents("10.999")).toBeNull();
    expect(dollarsToCents("abc")).toBeNull();
    expect(centsToDollarsInput(1050)).toBe("10.50");
    expect(centsToDollarsInput(1000)).toBe("10");
  });
});

describe("memberHasPaidAccess", () => {
  const sub = (status, current_period_end) => ({ status, current_period_end });

  it("comped always, free never, unsubscribed/suppressed never", () => {
    expect(memberHasPaidAccess({ status: "comped" }, null, NOW)).toBe(true);
    expect(memberHasPaidAccess({ status: "free" }, sub("active", FUTURE), NOW)).toBe(false);
    expect(memberHasPaidAccess(
      { status: "comped", unsubscribed_at: PAST }, null, NOW)).toBe(false);
    expect(memberHasPaidAccess(
      { status: "paid", suppressed_at: PAST }, sub("active", FUTURE), NOW)).toBe(false);
    expect(memberHasPaidAccess(null, sub("active", FUTURE), NOW)).toBe(false);
  });

  it("paid needs a live subscription; stale active does not open", () => {
    expect(memberHasPaidAccess({ status: "paid" }, null, NOW)).toBe(false);
    expect(memberHasPaidAccess({ status: "paid" }, sub("active", FUTURE), NOW)).toBe(true);
    // #917 P1: null period alone never grants; only the bounded
    // provisional window stamped at checkout completion does.
    expect(memberHasPaidAccess({ status: "paid" }, sub("active", null), NOW)).toBe(false);
    expect(memberHasPaidAccess({ status: "paid" },
      { status: "active", current_period_end: null, provisional_until: FUTURE },
      NOW)).toBe(true);
    expect(memberHasPaidAccess({ status: "paid" },
      { status: "active", current_period_end: null, provisional_until: PAST },
      NOW)).toBe(false);
    expect(memberHasPaidAccess({ status: "paid" }, sub("active", PAST), NOW)).toBe(false);
  });

  it("past_due and canceled keep access until period end, then lose it", () => {
    expect(memberHasPaidAccess({ status: "paid" }, sub("past_due", FUTURE), NOW)).toBe(true);
    expect(memberHasPaidAccess({ status: "paid" }, sub("past_due", PAST), NOW)).toBe(false);
    expect(memberHasPaidAccess({ status: "paid" }, sub("canceled", FUTURE), NOW)).toBe(true);
    expect(memberHasPaidAccess({ status: "paid" }, sub("canceled", PAST), NOW)).toBe(false);
    expect(memberHasPaidAccess({ status: "paid" }, sub("expired", FUTURE), NOW)).toBe(false);
    expect(memberHasPaidAccess({ status: "paid" }, sub("incomplete", FUTURE), NOW)).toBe(false);
  });

  it("memberStatusForSubscription mirrors the access rule", () => {
    expect(memberStatusForSubscription(sub("active", FUTURE), NOW)).toBe("paid");
    expect(memberStatusForSubscription(sub("canceled", FUTURE), NOW)).toBe("paid");
    expect(memberStatusForSubscription(sub("canceled", PAST), NOW)).toBe("free");
    expect(memberStatusForSubscription(null, NOW)).toBe("free");
  });
});

describe("projectStripeEvent (real Stripe shapes, test mode)", () => {
  it("checkout.session.completed paid -> active, unpaid -> incomplete", () => {
    const event = {
      id: "evt_1", type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_1", customer: "cus_test_1", subscription: "sub_test_1",
          payment_status: "paid", metadata: META,
        },
      },
    };
    expect(projectStripeEvent(event, null, NOW)).toMatchObject({
      ownerId: "owner-1", memberId: "m1", tierId: "t1",
      stripeCustomerId: "cus_test_1", stripeSubscriptionId: "sub_test_1",
      status: "active", memberStatus: "paid",
    });
    const unpaid = structuredClone(event);
    unpaid.data.object.payment_status = "unpaid";
    expect(projectStripeEvent(unpaid, null, NOW)).toMatchObject({
      status: "incomplete", memberStatus: "free",
    });
    const noMeta = structuredClone(event);
    noMeta.data.object.metadata = {};
    expect(projectStripeEvent(noMeta, null, NOW)).toBeNull();
  });

  it("subscription created/updated/deleted map status and period end", () => {
    const created = {
      id: "evt_2", type: "customer.subscription.created",
      data: {
        object: {
          id: "sub_test_1", customer: "cus_test_1", status: "active",
          current_period_end: unix(FUTURE), cancel_at_period_end: false,
          canceled_at: null, metadata: META,
        },
      },
    };
    expect(projectStripeEvent(created, null, NOW)).toMatchObject({
      status: "active", currentPeriodEnd: FUTURE, memberStatus: "paid",
    });
    const cancelScheduled = structuredClone(created);
    cancelScheduled.type = "customer.subscription.updated";
    cancelScheduled.data.object.cancel_at_period_end = true;
    expect(projectStripeEvent(cancelScheduled, null, NOW)).toMatchObject({
      status: "active", cancelAtPeriodEnd: true, memberStatus: "paid",
    });
    const deleted = structuredClone(created);
    deleted.type = "customer.subscription.deleted";
    deleted.data.object.status = "canceled";
    deleted.data.object.current_period_end = unix(PAST);
    deleted.data.object.ended_at = unix(PAST);
    expect(projectStripeEvent(deleted, null, NOW)).toMatchObject({
      status: "canceled", canceledAt: PAST, memberStatus: "free",
    });
  });

  it("invoice payment_failed -> past_due grace; invoice.paid -> active", () => {
    const existing = {
      owner_id: "owner-1", member_id: "m1", tier_id: "t1",
      stripe_customer_id: "cus_test_1", stripe_subscription_id: "sub_test_1",
      status: "active", current_period_end: FUTURE,
      cancel_at_period_end: false, canceled_at: null,
    };
    const failed = {
      id: "evt_3", type: "invoice.payment_failed",
      data: {
        object: {
          id: "in_test_1", customer: "cus_test_1", subscription: "sub_test_1",
        },
      },
    };
    expect(projectStripeEvent(failed, existing, NOW)).toMatchObject({
      status: "past_due", currentPeriodEnd: FUTURE, memberStatus: "paid",
    });
    const paid = {
      id: "evt_4", type: "invoice.paid",
      data: {
        object: {
          id: "in_test_2", customer: "cus_test_1",
          parent: {
            subscription_details: { subscription: "sub_test_1", metadata: META },
          },
          lines: { data: [{ period: { end: unix(FUTURE) } }] },
        },
      },
    };
    expect(projectStripeEvent(paid, existing, NOW)).toMatchObject({
      status: "active", currentPeriodEnd: FUTURE, memberStatus: "paid",
    });
    expect(projectStripeEvent(
      { id: "evt_5", type: "charge.refunded", data: { object: {} } },
      existing, NOW)).toBeNull();
  });
});

describe("applyStripeEvent idempotency + comped protection", () => {
  const checkout = {
    id: "evt_1", type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_test_1", customer: "cus_test_1", subscription: "sub_test_1",
        payment_status: "paid", metadata: META,
      },
    },
  };

  it("cancel after period end flips member back to free", () => {
    const first = applyStripeEvent(
      { member: { id: "m1", status: "free" }, subscription: null, processedEventIds: [] },
      checkout, NOW);
    expect(first.state.member.status).toBe("paid");
    const deleted = {
      id: "evt_9", type: "customer.subscription.deleted",
      data: {
        object: {
          id: "sub_test_1", customer: "cus_test_1", status: "canceled",
          current_period_end: unix(PAST), ended_at: unix(PAST), metadata: META,
        },
      },
    };
    const after = applyStripeEvent(first.state, deleted, NOW);
    expect(after.state.member.status).toBe("free");
    expect(after.state.subscription.status).toBe("canceled");
  });

  it("comped member is never downgraded by Stripe events", () => {
    const result = applyStripeEvent(
      { member: { id: "m1", status: "comped" }, subscription: null, processedEventIds: [] },
      {
        id: "evt_10", type: "customer.subscription.deleted",
        data: {
          object: {
            id: "sub_test_1", customer: "cus_test_1", status: "canceled",
            current_period_end: unix(PAST), ended_at: unix(PAST), metadata: META,
          },
        },
      }, NOW);
    expect(result.state.member.status).toBe("comped");
  });
});

describe("tierDeleteDecision", () => {
  it("archives with live subscribers, deletes otherwise with counts", () => {
    const tier = { id: "t1", name: "Supporter" };
    const archive = tierDeleteDecision(tier, [
      { tier_id: "t1", status: "active" },
      { tier_id: "t1", status: "canceled" },
      { tier_id: "t2", status: "active" },
    ]);
    expect(archive.action).toBe("archive");
    expect(archive.message).toMatch(/Archived tier "Supporter".*1 subscriber is/);
    const del = tierDeleteDecision(tier, [{ tier_id: "t1", status: "canceled" }]);
    expect(del.action).toBe("delete");
    expect(del.message).toMatch(/Deleted tier "Supporter"\. 1 past subscription/);
    expect(tierDeleteDecision(tier, []).message).toMatch(/no subscribers/);
  });
});

// Fix-forward #920: local expiry is NOT proof the prior session did
// not pay (completion just before expiry + delayed webhook). Only an
// authoritative provider read classifies settlement; anything else
// stays unknown and must block a second payable link.
describe("classifyCheckoutSessionSettlement (#920)", () => {
  it("paid wins over every status; expired+unpaid is the only release", () => {
    expect(classifyCheckoutSessionSettlement(
      { status: "complete", payment_status: "paid" })).toBe("paid");
    expect(classifyCheckoutSessionSettlement(
      { status: "expired", payment_status: "paid" })).toBe("paid");
    expect(classifyCheckoutSessionSettlement(
      { status: "complete", payment_status: "no_payment_required" }))
      .toBe("paid");
    expect(classifyCheckoutSessionSettlement(
      { status: "expired", payment_status: "unpaid" }))
      .toBe("expired_unpaid");
  });

  it("open, complete-unpaid (async pending), and junk stay unreleased", () => {
    expect(classifyCheckoutSessionSettlement(
      { status: "open", payment_status: "unpaid" })).toBe("open");
    expect(classifyCheckoutSessionSettlement(
      { status: "complete", payment_status: "unpaid" })).toBe("unknown");
    expect(classifyCheckoutSessionSettlement(
      { status: "expired", payment_status: "no_payment_required" }))
      .toBe("paid");
    expect(classifyCheckoutSessionSettlement(null)).toBe("unknown");
    expect(classifyCheckoutSessionSettlement({})).toBe("unknown");
    expect(classifyCheckoutSessionSettlement(
      { status: "weird", payment_status: "unpaid" })).toBe("unknown");
  });
});

describe("checkoutExpiryTooSoon (#920 provider minimum)", () => {
  it("refuses missing/invalid/past/near expiry, allows a fresh window", () => {
    const now = new Date("2026-12-28T12:00:00Z");
    expect(checkoutExpiryTooSoon(null, now)).toBe(true);
    expect(checkoutExpiryTooSoon("not-a-date", now)).toBe(true);
    expect(checkoutExpiryTooSoon("2026-12-28T11:59:00Z", now)).toBe(true);
    // Stripe requires expires_at >= 30 minutes out; a late retry
    // inside that window must not mint (ambiguous, not a new link).
    expect(checkoutExpiryTooSoon("2026-12-28T12:10:00Z", now)).toBe(true);
    expect(checkoutExpiryTooSoon("2026-12-28T12:30:00Z", now)).toBe(true);
    expect(checkoutExpiryTooSoon("2026-12-29T12:00:00Z", now)).toBe(false);
  });
});

// Fix-forward #936: positive exact metadata binding + URL provenance.
describe("providerMetadataBound / isStripeCheckoutUrl (#936)", () => {
  const expected = {
    ownerId: "owner-1", memberId: "m1", tierId: "tier-1",
    intentId: "intent-A",
  };
  const bound = {
    forge_owner_id: "owner-1", forge_member_id: "m1",
    forge_tier_id: "tier-1", forge_intent_id: "intent-A",
  };
  it("exact four-field match binds; anything missing/wrong does not", () => {
    expect(providerMetadataBound(bound, expected)).toBe(true);
    expect(providerMetadataBound({}, expected)).toBe(false);
    expect(providerMetadataBound(null, expected)).toBe(false);
    expect(providerMetadataBound(undefined, expected)).toBe(false);
    // Legacy intent-only metadata is unbound, never a release.
    expect(providerMetadataBound(
      { forge_intent_id: "intent-A" }, expected)).toBe(false);
    for (const field of Object.keys(bound)) {
      expect(providerMetadataBound(
        { ...bound, [field]: "other" }, expected)).toBe(false);
      const missing = { ...bound };
      delete missing[field];
      expect(providerMetadataBound(missing, expected)).toBe(false);
      expect(providerMetadataBound(
        { ...bound, [field]: "  " }, expected)).toBe(false);
    }
  });
  it("only Stripe-hosted checkout URLs have provenance", () => {
    expect(isStripeCheckoutUrl(
      "https://checkout.stripe.com/c/pay/cs_A#fidkdWxOYHwn")).toBe(true);
    expect(isStripeCheckoutUrl(
      "http://checkout.stripe.com/c/pay/cs_A")).toBe(false);
    expect(isStripeCheckoutUrl(
      "https://checkout.stripe.com.evil.example.com/c/pay/cs_A")).toBe(false);
    expect(isStripeCheckoutUrl(
      "https://evil.example.com/c/pay/cs_A")).toBe(false);
    expect(isStripeCheckoutUrl("https://checkout.stripe.com/")).toBe(false);
    expect(isStripeCheckoutUrl(null)).toBe(false);
    expect(isStripeCheckoutUrl("not a url")).toBe(false);
  });
});
