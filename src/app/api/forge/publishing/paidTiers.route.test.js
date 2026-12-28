import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({
  createAuthenticatedForgeApplication: vi.fn(),
}));
vi.mock("@supabase/supabase-js", () => ({ createClient: vi.fn() }));

const stripeState = vi.hoisted(() => ({
  constructed: 0,
  checkoutCreate: vi.fn(),
  checkoutRetrieve: vi.fn(),
  subscriptionRetrieve: vi.fn(),
  constructEvent: vi.fn(),
}));
vi.mock("stripe", () => ({
  default: class FakeStripe {
    constructor() {
      stripeState.constructed += 1;
      this.checkout = { sessions: {
        create: stripeState.checkoutCreate,
        retrieve: stripeState.checkoutRetrieve,
      } };
      this.subscriptions = { retrieve: stripeState.subscriptionRetrieve };
      this.webhooks = { constructEvent: stripeState.constructEvent };
    }
  },
}));

import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { createClient } from "@supabase/supabase-js";
import { GET as getTiers, POST as postTier } from "./tiers/route";
import {
  PATCH as patchTier, DELETE as deleteTier,
} from "./tiers/[tierId]/route";
import { POST as postCheckout } from "./checkout/route";
import { POST as postWebhook } from "./stripe-webhook/route";

function makeClient(seed = {}, { missingTables = [] } = {}) {
  const state = {
    publishing_tiers: [], publishing_subscriptions: [],
    publishing_members: [],
  };
  for (const [table, rows] of Object.entries(seed)) {
    state[table] = rows.map((row) => ({ ...row }));
  }
  const rpcCalls = [];
  function from(table) {
    const filters = [];
    let op = "select";
    let payload = null;
    const matches = (row) => filters.every(([f, v]) => row[f] === v);
    const missing = () => (missingTables.includes(table)
      ? { code: "PGRST205" } : null);
    const builder = {
      select() { return builder; },
      eq(field, value) { filters.push([field, value]); return builder; },
      limit() { return builder; },
      insert(rows) { op = "insert"; payload = Array.isArray(rows) ? rows : [rows]; return builder; },
      update(patch) { op = "update"; payload = patch; return builder; },
      delete() { op = "delete"; return builder; },
      maybeSingle: async () => {
        const error = missing();
        if (error) return { data: null, error };
        if (op === "update") {
          const rows = state[table].filter(matches);
          rows.forEach((row) => Object.assign(row, payload));
          return { data: rows[0] ? { ...rows[0] } : null, error: null };
        }
        if (op === "delete") {
          const rows = state[table].filter(matches);
          state[table] = state[table].filter((row) => !matches(row));
          return { data: rows[0] ? { ...rows[0] } : null, error: null };
        }
        const rows = state[table].filter(matches);
        return { data: rows[0] ? { ...rows[0] } : null, error: null };
      },
      then(resolve) {
        const error = missing();
        if (error) return resolve({ data: null, error });
        if (op === "insert") {
          state[table].push(...payload.map((row) => ({ ...row })));
          return resolve({ data: null, error: null });
        }
        if (op === "update") {
          state[table].filter(matches)
            .forEach((row) => Object.assign(row, payload));
          return resolve({ data: null, error: null });
        }
        if (op === "delete") {
          state[table] = state[table].filter((row) => !matches(row));
          return resolve({ data: null, error: null });
        }
        return resolve({
          data: state[table].filter(matches).map((row) => ({ ...row })),
          error: null,
        });
      },
    };
    return builder;
  }
  // In-memory stand-in for the #917 intent RPCs (real SQL proof in
  // paidTiers.migration.test.js): one open intent per member.
  const intents = new Map();
  return {
    from, state, rpcCalls, intents,
    rpc: vi.fn(async (name, args) => {
      rpcCalls.push([name, args]);
      if (name === "publishing_reserve_checkout_intent") {
        const member = state.publishing_members
          .find((row) => row.id === args.p_member_id);
        const live = state.publishing_subscriptions.some(
          (row) => row.member_id === args.p_member_id
            && ["active", "past_due", "incomplete"].includes(row.status));
        if (live) return { data: { outcome: "already_subscribed" }, error: null };
        if (member?.status === "comped") {
          return { data: { outcome: "comped" }, error: null };
        }
        const open = intents.get(args.p_member_id);
        if (open) {
          if (open.tier_id !== args.p_tier_id
            || open.billing_interval !== args.p_interval) {
            return {
              data: { outcome: "intent_conflict", expires_at: open.expires_at },
              error: null,
            };
          }
          return { data: { outcome: "reuse", ...open }, error: null };
        }
        const intent = {
          intent_id: `intent-${args.p_member_id}`,
          idempotency_key: `publishing-checkout-key-${args.p_member_id}`,
          checkout_url: null, stripe_session_id: null,
          tier_id: args.p_tier_id, billing_interval: args.p_interval,
          expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        };
        intents.set(args.p_member_id, intent);
        return { data: { outcome: "reserved", ...intent }, error: null };
      }
      if (name === "publishing_record_checkout_session") {
        for (const intent of intents.values()) {
          if (intent.intent_id === args.p_intent_id) {
            intent.checkout_url = args.p_checkout_url;
            intent.stripe_session_id = args.p_session_id;
            // #956: only this service-role, metadata-bound record
            // path stamps verified provenance.
            intent.session_verified = true;
          }
        }
        return {
          data: {
            outcome: "recorded", checkout_url: args.p_checkout_url,
            stripe_session_id: args.p_session_id, session_verified: true,
          },
          error: null,
        };
      }
      return { data: { duplicate: false, applied: true }, error: null };
    }),
  };
}

const OWNER = "owner-1";
const TIER = {
  owner_id: OWNER, id: "tier-1", name: "Supporter", description: null,
  monthly_cents: 1000, yearly_cents: 10000, currency: "usd",
  stripe_product_id: "prod_test1",
  stripe_monthly_price_id: "price_test_monthly",
  stripe_yearly_price_id: "price_test_yearly",
  active: true, sort_order: 0,
  created_at: "2026-12-26T12:00:00Z", updated_at: "2026-12-26T12:00:00Z",
};
const MEMBER = {
  owner_id: OWNER, id: "m1", email: "member@example.com", name: "Member",
  status: "free", unsubscribed_at: null, suppressed_at: null,
};
const req = (body) => ({ json: async () => body });
const params = (value) => ({ params: Promise.resolve(value) });
function auth(client) {
  createAuthenticatedForgeApplication.mockResolvedValue({
    supabaseClient: client, effectiveOwnerId: OWNER,
  });
  // Record/reconcile are service-role only (#936); the in-memory
  // client stands in for the service client unless a test
  // overrides createClient with its own service stub.
  createClient.mockReturnValue(client);
}
const META = (intentId, over = {}) => ({
  forge_owner_id: OWNER, forge_member_id: "m1", forge_tier_id: "tier-1",
  forge_intent_id: intentId, ...over,
});

beforeEach(() => {
  stripeState.constructed = 0;
  stripeState.checkoutCreate.mockReset();
  stripeState.checkoutRetrieve.mockReset();
  stripeState.subscriptionRetrieve.mockReset();
  stripeState.constructEvent.mockReset();
  delete process.env.FORGE_PUBLISHING_PAID_ENABLED;
  delete process.env.FORGE_PUBLISHING_STRIPE_WEBHOOK_SECRET;
  process.env.STRIPE_MODE = "test";
  process.env.STRIPE_SECRET_KEY = "sk_test_fake";
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-fake";
});
afterEach(() => {
  delete process.env.FORGE_PUBLISHING_PAID_ENABLED;
  delete process.env.FORGE_PUBLISHING_STRIPE_WEBHOOK_SECRET;
  vi.clearAllMocks();
});

describe("tiers CRUD", () => {
  it("GET lists tiers with price words, counts, gate state", async () => {
    const client = makeClient({
      publishing_tiers: [TIER],
      publishing_members: [MEMBER],
      publishing_subscriptions: [{
        owner_id: OWNER, id: "s1", member_id: "m1", tier_id: "tier-1",
        status: "active", updated_at: "2026-12-26T12:00:00Z",
      }],
    });
    auth(client);
    const response = await getTiers();
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.paidGateEnabled).toBe(false);
    expect(body.tiers[0].price_label).toBe("$10/month · $100/year");
    expect(body.tiers[0].live_subscriber_count).toBe(1);
    expect(body.subscriptions[0].member_email).toBe("member@example.com");
    expect(body.subscriptions[0].status_label).toBe("Paying");
  });

  it("POST converts dollars to cents; bad price refused plainly", async () => {
    const client = makeClient();
    auth(client);
    const created = await postTier(req({ name: "Supporter", monthlyDollars: "10.50" }));
    expect(created.status).toBe(200);
    expect(client.state.publishing_tiers[0].monthly_cents).toBe(1050);
    const bad = await postTier(req({ name: "Bad", monthlyCents: 0 }));
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/more than \$0/);
  });

  it("PATCH saves; DELETE archives with live subscribers, deletes without", async () => {
    const client = makeClient({
      publishing_tiers: [TIER, { ...TIER, id: "tier-2", name: "Empty" }],
      publishing_subscriptions: [{
        owner_id: OWNER, id: "s1", member_id: "m1", tier_id: "tier-1",
        status: "active",
      }],
    });
    auth(client);
    const patched = await patchTier(
      req({ description: "Thanks!" }), params({ tierId: "tier-1" }));
    expect(patched.status).toBe(200);
    expect(client.state.publishing_tiers[0].description).toBe("Thanks!");

    const archived = await deleteTier(req({}), params({ tierId: "tier-1" }));
    const archivedBody = await archived.json();
    expect(archivedBody.archived).toBe(true);
    expect(archivedBody.message).toMatch(/Archived tier "Supporter".*1 subscriber/);
    expect(client.state.publishing_tiers.find((t) => t.id === "tier-1").active)
      .toBe(false);

    const deleted = await deleteTier(req({}), params({ tierId: "tier-2" }));
    expect((await deleted.json()).archived).toBe(false);
    expect(client.state.publishing_tiers.map((t) => t.id)).toEqual(["tier-1"]);
  });

  it("missing migration -> plain-words 503, not 500", async () => {
    const client = makeClient({}, { missingTables: ["publishing_tiers"] });
    auth(client);
    const response = await getTiers();
    expect(response.status).toBe(503);
    expect((await response.json()).notApplied).toBe(true);
  });
});

describe("checkout gate", () => {
  it("gate OFF (unset/yes/TRUE): 503 plain words, ZERO Stripe construction", async () => {
    auth(makeClient({ publishing_tiers: [TIER], publishing_members: [MEMBER] }));
    for (const value of [undefined, "yes", "TRUE"]) {
      if (value === undefined) delete process.env.FORGE_PUBLISHING_PAID_ENABLED;
      else process.env.FORGE_PUBLISHING_PAID_ENABLED = value;
      const response = await postCheckout(req({ tierId: "tier-1", memberId: "m1" }));
      expect(response.status).toBe(503);
      expect((await response.json()).error).toMatch(/not turned on yet/);
    }
    expect(stripeState.constructed).toBe(0);
    expect(stripeState.checkoutCreate).not.toHaveBeenCalled();
  });

  it("gate ON: creates subscription checkout with metadata + member email", async () => {
    process.env.FORGE_PUBLISHING_PAID_ENABLED = "true";
    auth(makeClient({ publishing_tiers: [TIER], publishing_members: [MEMBER] }));
    stripeState.checkoutCreate.mockResolvedValue({
      id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1",
      metadata: META("intent-m1"),
    });
    const response = await postCheckout(
      req({ tierId: "tier-1", memberId: "m1", interval: "yearly" }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.checkoutUrl).toContain("checkout.stripe.com");
    const [sessionParams] = stripeState.checkoutCreate.mock.calls[0];
    expect(sessionParams.mode).toBe("subscription");
    expect(sessionParams.line_items).toEqual(
      [{ price: "price_test_yearly", quantity: 1 }]);
    expect(sessionParams.customer_email).toBe("member@example.com");
    expect(sessionParams.metadata).toEqual({
      forge_owner_id: OWNER, forge_member_id: "m1", forge_tier_id: "tier-1",
      forge_intent_id: "intent-m1",
    });
    expect(sessionParams.subscription_data.metadata).toEqual(sessionParams.metadata);
    // Durable intent key, not a fresh random key per POST (#917 P1).
    expect(stripeState.checkoutCreate.mock.calls[0][1]).toEqual({
      idempotencyKey: "publishing-checkout-key-m1",
    });
  });

  it("double checkout: retry reuses link, parallel-safe, already-subscribed refused", async () => {
    process.env.FORGE_PUBLISHING_PAID_ENABLED = "true";
    const client = makeClient({
      publishing_tiers: [TIER],
      publishing_members: [MEMBER, { ...MEMBER, id: "m2", email: "sub@example.com", status: "paid" }],
      publishing_subscriptions: [{
        owner_id: OWNER, id: "s2", member_id: "m2", tier_id: "tier-1",
        status: "active", current_period_end: "2027-01-26T12:00:00Z",
      }],
    });
    auth(client);
    stripeState.checkoutCreate.mockResolvedValue({
      id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1",
      metadata: META("intent-m1"),
    });
    const first = await postCheckout(req({ tierId: "tier-1", memberId: "m1" }));
    expect(first.status).toBe(200);
    // Lost-response retry: same link back, NO second Stripe create.
    const retry = await postCheckout(req({ tierId: "tier-1", memberId: "m1" }));
    const retryBody = await retry.json();
    expect(retry.status).toBe(200);
    expect(retryBody.reused).toBe(true);
    expect(retryBody.checkoutUrl).toBe((await first.json()).checkoutUrl);
    expect(stripeState.checkoutCreate).toHaveBeenCalledTimes(1);
    // Different interval while link open: conflict, still one create.
    const conflict = await postCheckout(
      req({ tierId: "tier-1", memberId: "m1", interval: "yearly" }));
    expect(conflict.status).toBe(409);
    expect(stripeState.checkoutCreate).toHaveBeenCalledTimes(1);
    // Already subscribed: refused, no Stripe call.
    const already = await postCheckout(req({ tierId: "tier-1", memberId: "m2" }));
    expect(already.status).toBe(409);
    expect((await already.json()).alreadySubscribed).toBe(true);
    expect(stripeState.checkoutCreate).toHaveBeenCalledTimes(1);
  });

  it("gate ON but no Stripe price id / comped member: refused, no Stripe call", async () => {
    process.env.FORGE_PUBLISHING_PAID_ENABLED = "true";
    auth(makeClient({
      publishing_tiers: [{ ...TIER, stripe_monthly_price_id: null }],
      publishing_members: [MEMBER, { ...MEMBER, id: "m2", status: "comped" }],
    }));
    const noPrice = await postCheckout(req({ tierId: "tier-1", memberId: "m1" }));
    expect(noPrice.status).toBe(400);
    expect((await noPrice.json()).error).toMatch(/no Stripe monthly price id/);
    const comped = await postCheckout(req({ tierId: "tier-1", memberId: "m2" }));
    expect(comped.status).toBe(400);
    expect(stripeState.checkoutCreate).not.toHaveBeenCalled();
  });
});

describe("stripe webhook", () => {
  const webhookReq = (body = "{}") => ({
    headers: { get: (name) => (name === "stripe-signature" ? "t=1,v1=fake" : null) },
    text: async () => body,
  });
  const checkoutEvent = {
    id: "evt_test_1", type: "checkout.session.completed",
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        id: "cs_test_1", customer: "cus_test_1", subscription: "sub_test_1",
        payment_status: "paid",
        metadata: {
          forge_owner_id: OWNER, forge_member_id: "m1", forge_tier_id: "tier-1",
        },
      },
    },
  };

  it("no webhook secret configured: refuses 503, processes nothing", async () => {
    const response = await postWebhook(webhookReq());
    expect(response.status).toBe(503);
    expect(stripeState.constructed).toBe(0);
    expect(createClient).not.toHaveBeenCalled();
  });

  it("bad signature: 400, nothing written", async () => {
    process.env.FORGE_PUBLISHING_STRIPE_WEBHOOK_SECRET = "whsec_fake";
    stripeState.constructEvent.mockImplementation(() => {
      throw new Error("signature mismatch");
    });
    const response = await postWebhook(webhookReq());
    expect(response.status).toBe(400);
    expect(createClient).not.toHaveBeenCalled();
  });

  it("verified event projects via RPC; replay answer passes through", async () => {
    process.env.FORGE_PUBLISHING_STRIPE_WEBHOOK_SECRET = "whsec_fake";
    stripeState.constructEvent.mockReturnValue(checkoutEvent);
    const service = makeClient();
    createClient.mockReturnValue(service);
    const response = await postWebhook(webhookReq(JSON.stringify(checkoutEvent)));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toEqual({ success: true, duplicate: false, applied: true });
    expect(service.rpcCalls).toHaveLength(1);
    const [name, args] = service.rpcCalls[0];
    expect(name).toBe("publishing_apply_stripe_event");
    expect(args.p_event_id).toBe("evt_test_1");
    expect(args.p_projection).toMatchObject({
      ownerId: OWNER, memberId: "m1", tierId: "tier-1",
      status: "active", memberStatus: "paid",
      stripeSubscriptionId: "sub_test_1",
    });
    // Minimal payload: no raw card/session detail beyond ids+metadata.
    expect(args.p_payload.object.id).toBe("cs_test_1");

    service.rpc.mockResolvedValueOnce({
      data: { duplicate: true, applied: false }, error: null,
    });
    const replay = await postWebhook(webhookReq(JSON.stringify(checkoutEvent)));
    expect(await replay.json()).toEqual({
      success: true, duplicate: true, applied: false,
    });
  });

  it("unknown event type: ignored 200, no RPC write", async () => {
    process.env.FORGE_PUBLISHING_STRIPE_WEBHOOK_SECRET = "whsec_fake";
    stripeState.constructEvent.mockReturnValue({
      id: "evt_test_9", type: "charge.refunded", data: { object: { id: "ch_1" } },
    });
    const service = makeClient();
    createClient.mockReturnValue(service);
    const response = await postWebhook(webhookReq());
    expect(await response.json()).toEqual({ success: true, ignored: true });
    expect(service.rpcCalls).toHaveLength(0);
  });
});

// Fix-forward #920 (ChatGPT post-merge NEEDS CHANGES Dec 28):
// local expiry is not proof session A did not pay. Reserve parks an
// expired intent in settlement_unknown; the route must reconcile
// authoritatively with Stripe before any second link can mint.
describe("checkout settlement_unknown (#920 duplicate-payment window)", () => {
  const future = () => new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  function settlementClient(reserveOutcomes) {
    const client = makeClient({
      publishing_tiers: [TIER], publishing_members: [MEMBER],
    });
    const queue = [...reserveOutcomes];
    client.rpc.mockImplementation(async (name, args) => {
      client.rpcCalls.push([name, args]);
      if (name === "publishing_reserve_checkout_intent") {
        return { data: queue.shift(), error: null };
      }
      if (name === "publishing_record_checkout_session") {
        return {
          data: { outcome: "recorded", checkout_url: args.p_checkout_url },
          error: null,
        };
      }
      return { data: { duplicate: false, applied: true }, error: null };
    });
    return client;
  }
  const unknownA = {
    outcome: "settlement_unknown", intent_id: "intent-A",
    stripe_session_id: "cs_A", checkout_url: "https://checkout.stripe.com/c/pay/cs_A",
    tier_id: "tier-1", billing_interval: "monthly",
    expires_at: "2026-12-28T12:00:00Z", reconciliation_outcome: null,
  };
  function serviceClient(reconcileData) {
    const service = {
      rpcCalls: [],
      rpc: vi.fn(async (name, args) => {
        service.rpcCalls.push([name, args]);
        if (name === "publishing_record_checkout_session") {
          return {
            data: { outcome: "recorded", checkout_url: args.p_checkout_url },
            error: null,
          };
        }
        return { data: reconcileData, error: null };
      }),
    };
    createClient.mockReturnValue(service);
    return service;
  }

  it("delayed completion across expiry: A paid at Stripe, B never mints", async () => {
    process.env.FORGE_PUBLISHING_PAID_ENABLED = "true";
    auth(settlementClient([unknownA]));
    const service = serviceClient({ outcome: "settlement_paid" });
    stripeState.checkoutRetrieve.mockResolvedValue({
      id: "cs_A", status: "complete", payment_status: "paid",
      customer: "cus_A",
      subscription: {
        id: "sub_A", customer: "cus_A", status: "active",
        current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
        cancel_at_period_end: false, canceled_at: null,
        metadata: META("intent-A"),
      },
      metadata: META("intent-A"),
    });
    const response = await postCheckout(req({ tierId: "tier-1", memberId: "m1" }));
    const body = await response.json();
    expect(response.status).toBe(409);
    expect(body.settlementPaid).toBe(true);
    expect(body.checkoutUrl).toBeUndefined();
    expect(stripeState.checkoutCreate).not.toHaveBeenCalled();
    expect(stripeState.checkoutRetrieve).toHaveBeenCalledWith("cs_A");
    expect(service.rpcCalls).toHaveLength(1);
    expect(service.rpcCalls[0][0]).toBe("publishing_reconcile_checkout_intent");
    expect(service.rpcCalls[0][1]).toMatchObject({
      p_owner_id: OWNER, p_intent_id: "intent-A", p_session_id: "cs_A",
      p_outcome: "paid",
    });
    expect(service.rpcCalls[0][1].p_subscription.stripeSubscriptionId)
      .toBe("sub_A");
    expect(service.rpcCalls[0][1].p_session_metadata).toEqual(META("intent-A"));
    expect(service.rpcCalls[0][1].p_subscription.snapshotAt)
      .toBeGreaterThan(0);
  });

  it("authoritative expired+unpaid releases the slot, then B mints once", async () => {
    process.env.FORGE_PUBLISHING_PAID_ENABLED = "true";
    auth(settlementClient([unknownA, {
      outcome: "reserved", intent_id: "intent-B",
      idempotency_key: "key-B", checkout_url: null,
      stripe_session_id: null, expires_at: future(),
    }]));
    const service = serviceClient({ outcome: "released" });
    stripeState.checkoutRetrieve.mockResolvedValue({
      id: "cs_A", status: "expired", payment_status: "unpaid",
      customer: "cus_A", subscription: null,
      metadata: META("intent-A"),
    });
    stripeState.checkoutCreate.mockResolvedValue({
      id: "cs_B", url: "https://checkout.stripe.com/c/pay/cs_B",
      metadata: META("intent-B"),
    });
    const response = await postCheckout(req({ tierId: "tier-1", memberId: "m1" }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.checkoutUrl).toContain("cs_B");
    expect(service.rpcCalls[0][1].p_outcome).toBe("expired_unpaid");
    expect(stripeState.checkoutCreate).toHaveBeenCalledTimes(1);
    expect(stripeState.checkoutCreate.mock.calls[0][1])
      .toEqual({ idempotencyKey: "key-B" });
  });

  it("unknown settlement (no session / provider error / pending) never mints", async () => {
    process.env.FORGE_PUBLISHING_PAID_ENABLED = "true";
    const cases = [
      { reserve: { ...unknownA, stripe_session_id: null }, retrieve: null },
      { reserve: unknownA, retrieve: () => Promise.reject(new Error("stripe down")) },
      { reserve: unknownA, retrieve: () => Promise.resolve({
        id: "cs_A", status: "complete", payment_status: "unpaid",
        metadata: META("intent-A") }) },
      { reserve: unknownA, retrieve: () => Promise.resolve({
        id: "cs_A", status: "open", payment_status: "unpaid", url: null,
        metadata: META("intent-A") }) },
      { reserve: unknownA, retrieve: () => Promise.resolve({
        id: "cs_A", status: "expired", payment_status: "unpaid",
        metadata: META("intent-OTHER") }) },
    ];
    for (const testCase of cases) {
      auth(settlementClient([testCase.reserve]));
      serviceClient({ outcome: "released" });
      if (testCase.retrieve) {
        stripeState.checkoutRetrieve.mockImplementation(testCase.retrieve);
      }
      const response = await postCheckout(
        req({ tierId: "tier-1", memberId: "m1" }));
      const body = await response.json();
      expect(response.status).toBe(409);
      expect(body.settlementUnknown).toBe(true);
      expect(body.checkoutUrl).toBeUndefined();
      stripeState.checkoutRetrieve.mockReset();
    }
    expect(stripeState.checkoutCreate).not.toHaveBeenCalled();
  });

  it("still-open A returns the same link, no second mint, no reconcile", async () => {
    process.env.FORGE_PUBLISHING_PAID_ENABLED = "true";
    auth(settlementClient([unknownA]));
    const service = serviceClient({ outcome: "released" });
    stripeState.checkoutRetrieve.mockResolvedValue({
      id: "cs_A", status: "open", payment_status: "unpaid",
      url: "https://checkout.stripe.com/c/pay/cs_A",
      metadata: META("intent-A"),
    });
    const response = await postCheckout(req({ tierId: "tier-1", memberId: "m1" }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.reused).toBe(true);
    expect(body.checkoutUrl).toContain("cs_A");
    expect(stripeState.checkoutCreate).not.toHaveBeenCalled();
    expect(service.rpcCalls).toHaveLength(0);
  });

  it("record intent_closed/unknown_intent refuses session.url success", async () => {
    process.env.FORGE_PUBLISHING_PAID_ENABLED = "true";
    for (const outcome of ["intent_closed", "unknown_intent", "forbidden"]) {
      const client = makeClient({
        publishing_tiers: [TIER], publishing_members: [MEMBER],
      });
      const original = client.rpc.getMockImplementation();
      client.rpc.mockImplementation(async (name, args) => {
        if (name === "publishing_record_checkout_session") {
          return { data: { outcome, status: "completed" }, error: null };
        }
        return original(name, args);
      });
      auth(client);
      stripeState.checkoutCreate.mockResolvedValue({
        id: "cs_B", url: "https://checkout.stripe.com/c/pay/cs_B",
        metadata: META("intent-m1"),
      });
      const response = await postCheckout(
        req({ tierId: "tier-1", memberId: "m1" }));
      const body = await response.json();
      expect(response.status).toBe(409);
      expect(body.success).toBeUndefined();
      expect(body.checkoutUrl).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain("cs_B");
    }
  });

  it("record reuse returns the recorded URL only; reuse without URL refuses", async () => {
    process.env.FORGE_PUBLISHING_PAID_ENABLED = "true";
    const client = makeClient({
      publishing_tiers: [TIER], publishing_members: [MEMBER],
    });
    const original = client.rpc.getMockImplementation();
    let recordData = {
      outcome: "reuse",
      checkout_url: "https://checkout.stripe.com/c/pay/cs_first",
      stripe_session_id: "cs_first",
      session_verified: true,
    };
    client.rpc.mockImplementation(async (name, args) => {
      if (name === "publishing_record_checkout_session") {
        return { data: recordData, error: null };
      }
      return original(name, args);
    });
    auth(client);
    stripeState.checkoutCreate.mockResolvedValue({
      id: "cs_second", url: "https://checkout.stripe.com/c/pay/cs_second",
      metadata: META("intent-m1"),
    });
    const first = await postCheckout(req({ tierId: "tier-1", memberId: "m1" }));
    expect(first.status).toBe(200);
    expect((await first.json()).checkoutUrl).toContain("cs_first");

    const client2 = makeClient({
      publishing_tiers: [TIER], publishing_members: [MEMBER],
    });
    const original2 = client2.rpc.getMockImplementation();
    recordData = { outcome: "reuse", checkout_url: null };
    client2.rpc.mockImplementation(async (name, args) => {
      if (name === "publishing_record_checkout_session") {
        return { data: recordData, error: null };
      }
      return original2(name, args);
    });
    auth(client2);
    const second = await postCheckout(req({ tierId: "tier-1", memberId: "m1" }));
    expect(second.status).toBe(409);
    expect((await second.json()).checkoutUrl).toBeUndefined();
  });

  it("late retry below provider expiry minimum is ambiguous, never mints", async () => {
    process.env.FORGE_PUBLISHING_PAID_ENABLED = "true";
    stripeState.checkoutCreate.mockResolvedValue({
      id: "cs_late", url: "https://checkout.stripe.com/c/pay/cs_late",
      metadata: META("intent-m1"),
    });
    for (const expiresAt of [
      new Date(Date.now() + 10 * 60 * 1000).toISOString(), null, "junk",
    ]) {
      const client = makeClient({
        publishing_tiers: [TIER], publishing_members: [MEMBER],
      });
      client.intents.set("m1", {
        intent_id: "intent-m1",
        idempotency_key: "publishing-checkout-key-m1",
        checkout_url: null, stripe_session_id: null,
        tier_id: "tier-1", billing_interval: "monthly",
        expires_at: expiresAt,
      });
      auth(client);
      const response = await postCheckout(
        req({ tierId: "tier-1", memberId: "m1" }));
      const body = await response.json();
      expect(response.status).toBe(409);
      expect(body.ambiguousCheckout).toBe(true);
      expect(body.checkoutUrl).toBeUndefined();
    }
    expect(stripeState.checkoutCreate).not.toHaveBeenCalled();
  });


  it("#936 lost record: unrelated/missing-metadata session never releases A", async () => {
    process.env.FORGE_PUBLISHING_PAID_ENABLED = "true";
    // Real A was created but its record was lost; the stored id
    // points at an unrelated expired session. Missing metadata,
    // wrong member, wrong tier, wrong owner: all stay unknown,
    // reconcile RPC never called, B never mints.
    const cases = [
      {},
      { forge_intent_id: "intent-A" },
      META("intent-A", { forge_member_id: "m-other" }),
      META("intent-A", { forge_tier_id: "tier-other" }),
      META("intent-A", { forge_owner_id: "owner-other" }),
      undefined,
    ];
    for (const metadata of cases) {
      auth(settlementClient([unknownA]));
      const service = serviceClient({ outcome: "released" });
      stripeState.checkoutRetrieve.mockResolvedValue({
        id: "cs_A", status: "expired", payment_status: "unpaid",
        metadata,
      });
      const response = await postCheckout(
        req({ tierId: "tier-1", memberId: "m1" }));
      const body = await response.json();
      expect(response.status).toBe(409);
      expect(body.settlementUnknown).toBe(true);
      expect(body.checkoutUrl).toBeUndefined();
      expect(service.rpcCalls).toHaveLength(0);
      stripeState.checkoutRetrieve.mockReset();
    }
    expect(stripeState.checkoutCreate).not.toHaveBeenCalled();
  });

  it("#936 record goes through service client only, identity-bound args", async () => {
    process.env.FORGE_PUBLISHING_PAID_ENABLED = "true";
    const client = makeClient({
      publishing_tiers: [TIER], publishing_members: [MEMBER],
    });
    auth(client);
    const service = serviceClient({ outcome: "released" });
    stripeState.checkoutCreate.mockResolvedValue({
      id: "cs_new", url: "https://checkout.stripe.com/c/pay/cs_new",
      metadata: META("intent-m1"),
    });
    const response = await postCheckout(req({ tierId: "tier-1", memberId: "m1" }));
    expect(response.status).toBe(200);
    // Authenticated client never records; service client does, with
    // member/tier/metadata binding arguments.
    expect(client.rpcCalls.map(([name]) => name))
      .not.toContain("publishing_record_checkout_session");
    const record = service.rpcCalls.find(
      ([name]) => name === "publishing_record_checkout_session");
    expect(record[1]).toMatchObject({
      p_owner_id: OWNER, p_intent_id: "intent-m1",
      p_member_id: "m1", p_tier_id: "tier-1",
      p_session_id: "cs_new",
      p_session_metadata: META("intent-m1"),
    });
  });

  it("#936 unbound created session / non-Stripe URL: nothing recorded or handed out", async () => {
    process.env.FORGE_PUBLISHING_PAID_ENABLED = "true";
    const cases = [
      { id: "cs_x", url: "https://checkout.stripe.com/c/pay/cs_x" },
      { id: "cs_x", url: "https://checkout.stripe.com/c/pay/cs_x",
        metadata: META("intent-OTHER") },
      { id: "cs_x", url: "https://evil.example.com/c/pay/cs_x",
        metadata: META("intent-m1") },
      { id: "cs_x", url: "https://checkout.stripe.com.evil.example.com/c/pay/cs_x",
        metadata: META("intent-m1") },
    ];
    for (const session of cases) {
      const client = makeClient({
        publishing_tiers: [TIER], publishing_members: [MEMBER],
      });
      auth(client);
      const service = serviceClient({ outcome: "released" });
      stripeState.checkoutCreate.mockResolvedValue(session);
      const response = await postCheckout(
        req({ tierId: "tier-1", memberId: "m1" }));
      const body = await response.json();
      expect(response.status).toBe(409);
      expect(body.checkoutUrl).toBeUndefined();
      expect(service.rpcCalls).toHaveLength(0);
    }
  });

  it("#936 paid session but unbound subscription: no projection payload", async () => {
    process.env.FORGE_PUBLISHING_PAID_ENABLED = "true";
    auth(settlementClient([unknownA]));
    const service = serviceClient(
      { outcome: "settlement_paid", projected: false });
    stripeState.checkoutRetrieve.mockResolvedValue({
      id: "cs_A", status: "complete", payment_status: "paid",
      subscription: {
        id: "sub_A", customer: "cus_A", status: "active",
        current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
        metadata: { forge_intent_id: "intent-A" },
      },
      metadata: META("intent-A"),
    });
    const response = await postCheckout(req({ tierId: "tier-1", memberId: "m1" }));
    expect(response.status).toBe(409);
    expect((await response.json()).settlementPaid).toBe(true);
    expect(service.rpcCalls[0][1].p_subscription).toBeNull();
  });

  it("gate OFF: settlement path unreachable, zero Stripe construction", async () => {
    auth(makeClient({ publishing_tiers: [TIER], publishing_members: [MEMBER] }));
    const response = await postCheckout(req({ tierId: "tier-1", memberId: "m1" }));
    expect(response.status).toBe(503);
    expect(stripeState.constructed).toBe(0);
    expect(stripeState.checkoutCreate).not.toHaveBeenCalled();
    expect(stripeState.checkoutRetrieve).not.toHaveBeenCalled();
  });
});

// Fix-forward #956 (ChatGPT NEEDS CHANGES Dec 28): a pre-migration
// row recorded through the old authenticated RPC carries a
// Stripe-hosted URL with NO verified provenance. Hosted-ness alone
// must never hand it out: reuse requires verified provenance or a
// provider reverify of the exact session id + metadata + payable
// (open) state; unknown associations quarantine, never mint.
describe("checkout legacy stored link provenance (#956)", () => {
  const future = () => new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const legacyReuse = (over = {}) => ({
    outcome: "reuse", intent_id: "intent-legacy",
    idempotency_key: "key-legacy",
    checkout_url: "https://checkout.stripe.com/c/pay/cs_legacy",
    stripe_session_id: "cs_legacy",
    tier_id: "tier-1", billing_interval: "monthly",
    expires_at: future(), ...over,
  });
  function legacyClient(reserveData, recordData = null) {
    const client = makeClient({
      publishing_tiers: [TIER], publishing_members: [MEMBER],
    });
    client.rpc.mockImplementation(async (name, args) => {
      client.rpcCalls.push([name, args]);
      if (name === "publishing_reserve_checkout_intent") {
        return { data: reserveData, error: null };
      }
      if (name === "publishing_record_checkout_session") {
        return {
          data: recordData || {
            outcome: "recorded", checkout_url: args.p_checkout_url,
            stripe_session_id: args.p_session_id, session_verified: true,
          },
          error: null,
        };
      }
      return { data: { duplicate: false, applied: true }, error: null };
    });
    auth(client);
    const service = {
      rpcCalls: [],
      rpc: vi.fn(async (name, args) => {
        service.rpcCalls.push([name, args]);
        return {
          data: recordData || {
            outcome: "recorded", checkout_url: args.p_checkout_url,
            stripe_session_id: args.p_session_id, session_verified: true,
          },
          error: null,
        };
      }),
    };
    createClient.mockReturnValue(service);
    return { client, service };
  }

  it("pre-migration hosted link, unbound/unpayable at provider: quarantined, no mint", async () => {
    process.env.FORGE_PUBLISHING_PAID_ENABLED = "true";
    const cases = [
      // Different session's metadata, missing metadata, wrong member.
      { id: "cs_legacy", status: "open", payment_status: "unpaid",
        url: "https://checkout.stripe.com/c/pay/cs_legacy",
        metadata: META("intent-OTHER") },
      { id: "cs_legacy", status: "open", payment_status: "unpaid",
        url: "https://checkout.stripe.com/c/pay/cs_legacy" },
      { id: "cs_legacy", status: "open", payment_status: "unpaid",
        url: "https://checkout.stripe.com/c/pay/cs_legacy",
        metadata: META("intent-legacy", { forge_member_id: "m-other" }) },
      // Bound but no longer payable.
      { id: "cs_legacy", status: "complete", payment_status: "paid",
        url: "https://checkout.stripe.com/c/pay/cs_legacy",
        metadata: META("intent-legacy") },
      { id: "cs_legacy", status: "expired", payment_status: "unpaid",
        url: "https://checkout.stripe.com/c/pay/cs_legacy",
        metadata: META("intent-legacy") },
      // Provider read returns a different session id than stored.
      { id: "cs_DIFFERENT", status: "open", payment_status: "unpaid",
        url: "https://checkout.stripe.com/c/pay/cs_DIFFERENT",
        metadata: META("intent-legacy") },
    ];
    for (const session of cases) {
      legacyClient(legacyReuse());
      stripeState.checkoutRetrieve.mockResolvedValue(session);
      const response = await postCheckout(
        req({ tierId: "tier-1", memberId: "m1" }));
      const body = await response.json();
      expect(response.status).toBe(409);
      expect(body.checkoutUrl).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain("cs_legacy");
      stripeState.checkoutRetrieve.mockReset();
    }
    // Provider read failure and url-without-session-id quarantine too.
    legacyClient(legacyReuse());
    stripeState.checkoutRetrieve.mockRejectedValue(new Error("stripe down"));
    expect((await postCheckout(req({ tierId: "tier-1", memberId: "m1" })))
      .status).toBe(409);
    legacyClient(legacyReuse({ stripe_session_id: null }));
    const noId = await postCheckout(req({ tierId: "tier-1", memberId: "m1" }));
    expect(noId.status).toBe(409);
    expect((await noId.json()).checkoutUrl).toBeUndefined();
    // Post-migration reserve shape: stored URL withheld in SQL,
    // unverified association flagged -- still quarantine, no mint.
    legacyClient(legacyReuse({
      checkout_url: null, stripe_session_id: null,
      stored_checkout_unverified: true,
    }));
    const flagged = await postCheckout(
      req({ tierId: "tier-1", memberId: "m1" }));
    expect(flagged.status).toBe(409);
    expect((await flagged.json()).checkoutUrl).toBeUndefined();
    expect(stripeState.checkoutCreate).not.toHaveBeenCalled();
  });

  it("genuinely bound legacy session: provider reverify + stamp, provider URL handed out", async () => {
    process.env.FORGE_PUBLISHING_PAID_ENABLED = "true";
    const { service } = legacyClient(legacyReuse());
    stripeState.checkoutRetrieve.mockResolvedValue({
      id: "cs_legacy", status: "open", payment_status: "unpaid",
      url: "https://checkout.stripe.com/c/pay/cs_legacy#provider",
      metadata: META("intent-legacy"),
    });
    const response = await postCheckout(
      req({ tierId: "tier-1", memberId: "m1" }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.reused).toBe(true);
    expect(body.checkoutUrl)
      .toBe("https://checkout.stripe.com/c/pay/cs_legacy#provider");
    expect(stripeState.checkoutRetrieve).toHaveBeenCalledWith("cs_legacy");
    expect(stripeState.checkoutCreate).not.toHaveBeenCalled();
    // Reverify stamps provenance through the service record path.
    expect(service.rpcCalls).toHaveLength(1);
    expect(service.rpcCalls[0][0]).toBe("publishing_record_checkout_session");
    expect(service.rpcCalls[0][1]).toMatchObject({
      p_intent_id: "intent-legacy", p_session_id: "cs_legacy",
      p_session_metadata: META("intent-legacy"),
    });
  });

  it("verified-provenance stored link: handed out, no provider read, no mint", async () => {
    process.env.FORGE_PUBLISHING_PAID_ENABLED = "true";
    legacyClient(legacyReuse({ session_verified: true }));
    const response = await postCheckout(
      req({ tierId: "tier-1", memberId: "m1" }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.reused).toBe(true);
    expect(body.checkoutUrl)
      .toBe("https://checkout.stripe.com/c/pay/cs_legacy");
    expect(stripeState.checkoutRetrieve).not.toHaveBeenCalled();
    expect(stripeState.checkoutCreate).not.toHaveBeenCalled();
  });

  it("reuse-on-record unverified older association: quarantined unless provider-bound", async () => {
    process.env.FORGE_PUBLISHING_PAID_ENABLED = "true";
    const reserveFresh = {
      outcome: "reserved", intent_id: "intent-legacy",
      idempotency_key: "key-legacy", checkout_url: null,
      stripe_session_id: null, expires_at: future(),
    };
    const reuseRecord = {
      outcome: "reuse",
      checkout_url: "https://checkout.stripe.com/c/pay/cs_first",
      stripe_session_id: "cs_first",
      // no session_verified: pre-migration association
    };
    stripeState.checkoutCreate.mockResolvedValue({
      id: "cs_second", url: "https://checkout.stripe.com/c/pay/cs_second",
      metadata: META("intent-legacy"),
    });
    // Unbound at provider: neither stored nor minted URL handed out.
    legacyClient(reserveFresh, reuseRecord);
    stripeState.checkoutRetrieve.mockResolvedValue({
      id: "cs_first", status: "open", payment_status: "unpaid",
      url: "https://checkout.stripe.com/c/pay/cs_first",
      metadata: META("intent-OTHER"),
    });
    const bad = await postCheckout(req({ tierId: "tier-1", memberId: "m1" }));
    const badBody = await bad.json();
    expect(bad.status).toBe(409);
    expect(badBody.checkoutUrl).toBeUndefined();
    expect(JSON.stringify(badBody)).not.toContain("cs_first");
    expect(JSON.stringify(badBody)).not.toContain("cs_second");
    // Genuinely bound + open at provider: provider URL handed out.
    legacyClient(reserveFresh, reuseRecord);
    stripeState.checkoutRetrieve.mockResolvedValue({
      id: "cs_first", status: "open", payment_status: "unpaid",
      url: "https://checkout.stripe.com/c/pay/cs_first#provider",
      metadata: META("intent-legacy"),
    });
    const good = await postCheckout(req({ tierId: "tier-1", memberId: "m1" }));
    expect(good.status).toBe(200);
    expect((await good.json()).checkoutUrl)
      .toBe("https://checkout.stripe.com/c/pay/cs_first#provider");
    // Post-migration SQL shape: outcome unverified_association,
    // stored URL withheld -- bound+open still hands provider URL.
    legacyClient(reserveFresh, {
      outcome: "unverified_association", checkout_url: null,
      stripe_session_id: "cs_first", session_verified: false,
    });
    const stamped = await postCheckout(
      req({ tierId: "tier-1", memberId: "m1" }));
    expect(stamped.status).toBe(200);
    expect((await stamped.json()).checkoutUrl)
      .toBe("https://checkout.stripe.com/c/pay/cs_first#provider");
  });
});
