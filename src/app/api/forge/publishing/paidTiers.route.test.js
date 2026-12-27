import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({
  createAuthenticatedForgeApplication: vi.fn(),
}));
vi.mock("@supabase/supabase-js", () => ({ createClient: vi.fn() }));

const stripeState = vi.hoisted(() => ({
  constructed: 0,
  checkoutCreate: vi.fn(),
  constructEvent: vi.fn(),
}));
vi.mock("stripe", () => ({
  default: class FakeStripe {
    constructor() {
      stripeState.constructed += 1;
      this.checkout = { sessions: { create: stripeState.checkoutCreate } };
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
  return {
    from, state, rpcCalls,
    rpc: vi.fn(async (name, args) => {
      rpcCalls.push([name, args]);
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
}

beforeEach(() => {
  stripeState.constructed = 0;
  stripeState.checkoutCreate.mockReset();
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
    });
    expect(sessionParams.subscription_data.metadata).toEqual(sessionParams.metadata);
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
    id: "evt_test_1", type: "checkout.session.completed", created: 1798000000,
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
