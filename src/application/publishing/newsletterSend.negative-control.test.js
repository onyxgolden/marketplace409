// FORGE Publishing slice 4 -- newsletter NEGATIVE CONTROLS (written and
// run FIRST, before the shipped dispatcher existed; permanent).
//
// Hazard A: a dispatcher that ignores the email gate sends real email
// while FORGE_PUBLISHING_EMAIL_ENABLED is off. Hazard B: a dispatcher
// that checks unsubscribe/suppression only when QUEUEING still emails a
// member who unsubscribed (or was suppressed) between queue and
// dispatch. Both naive dispatchers below prove the hazard is real; the
// shipped dispatcher must close both: gate OFF = zero provider calls
// and deliveries stay queued honestly; send-time re-check = the
// late-unsubscribed/suppressed member gets a suppressed log row and no
// provider call, even though they queued while subscribed.

import { describe, expect, it, vi } from "vitest";

// Naive dispatcher: no gate check, eligibility frozen at queue time.
async function naiveDispatch({ deliveries, provider }) {
  for (const delivery of deliveries) {
    if (delivery.status !== "queued") continue;
    await provider.send({ recipient: delivery.email });
    delivery.status = "delivered";
  }
}

describe("negative control: naive newsletter dispatch hazards", () => {
  it("hazard A: gate-less dispatch calls the provider while the gate is OFF", async () => {
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const deliveries = [{ email: "a@example.com", status: "queued" }];
    // Gate is OFF in this scenario; the naive dispatcher never asks.
    await naiveDispatch({ deliveries, provider });
    expect(provider.send).toHaveBeenCalledTimes(1);
    expect(deliveries[0].status).toBe("delivered");
  });

  it("hazard B: queue-time-only eligibility emails a member who unsubscribed after queueing", async () => {
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const member = { email: "a@example.com", unsubscribed_at: null };
    const deliveries = [{ email: member.email, status: "queued" }];
    // Member unsubscribes AFTER queueing, BEFORE dispatch.
    member.unsubscribed_at = "2026-12-26T19:00:00Z";
    await naiveDispatch({ deliveries, provider });
    expect(provider.send).toHaveBeenCalledTimes(1);
    expect(deliveries[0].status).toBe("delivered");
  });
});

// ---- Shipped dispatcher closes both hazards -----------------------------

import {
  dispatchNewsletterSend, queueNewsletterSend,
} from "./newsletterSend";

function makeClient(seed = {}) {
  const state = {
    publishing_posts: [], publishing_members: [],
    publishing_newsletter_templates: [], publishing_newsletter_sends: [],
    publishing_newsletter_deliveries: [], rental_email_settings: [],
  };
  for (const [table, rows] of Object.entries(seed)) {
    state[table] = rows.map((row) => ({ ...row }));
  }
  function from(table) {
    const predicates = [];
    let op = "select";
    let payload = null;
    let returning = false;
    const matches = (row) => predicates.every((fn) => fn(row));
    const builder = {
      select() { if (op === "update") returning = true; return builder; },
      eq(field, value) { predicates.push((row) => row[field] === value); return builder; },
      in(field, values) { predicates.push((row) => values.includes(row[field])); return builder; },
      is(field, value) { predicates.push((row) => (row[field] ?? null) === value); return builder; },
      or(expr) {
        const parts = expr.split(",").map((part) => {
          const [field, operator, ...rest] = part.split(".");
          const value = rest.join(".").replace(/^"|"$/g, "");
          return (row) => {
            if (operator === "is") return (row[field] ?? null) === null;
            if (operator === "lt") return row[field] != null && String(row[field]) < value;
            if (operator === "eq") return String(row[field]) === value;
            throw new Error(`fake or(): unsupported ${part}`);
          };
        });
        predicates.push((row) => parts.some((fn) => fn(row)));
        return builder;
      },
      insert(rows) { op = "insert"; payload = Array.isArray(rows) ? rows : [rows]; return builder; },
      update(patch) { op = "update"; payload = patch; return builder; },
      delete() { op = "delete"; return builder; },
      then(resolve) {
        if (op === "insert") {
          state[table].push(...payload.map((row) => ({ ...row })));
          return resolve({ data: null, error: null });
        }
        if (op === "update") {
          const matched = state[table].filter(matches);
          for (const row of matched) Object.assign(row, payload);
          return resolve({
            data: returning ? matched.map((row) => ({ ...row })) : null,
            error: null,
          });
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
  return { from, state };
}

const OWNER = "owner-1";
const POST = {
  owner_id: OWNER, id: "p1", kind: "post", title: "Hello", slug: "hello",
  excerpt: "Intro", status: "published", visibility: "public",
  published_at: "2026-12-26T12:00:00Z",
};
const TEMPLATE = {
  owner_id: OWNER, id: "t1", name: "Main", subject: "{{post_title}}",
  body: "Read {{post_url}} {{post_excerpt}} Unsubscribe: {{unsubscribe_url}} {{physical_address}}",
  physical_address: "1 Main St, Orange, TX", is_default: true,
};
const member = (id, extra = {}) => ({
  owner_id: OWNER, id, email: `${id}@example.com`, name: id,
  status: "free", unsubscribed_at: null, suppressed_at: null,
  suppression_reason: null, ...extra,
});
let seq = 0;
const ids = () => `id-${++seq}`;

async function queuedSend(client, members) {
  return queueNewsletterSend({
    client, ownerId: OWNER, post: POST, members,
    templates: [TEMPLATE], makeId: ids, makeToken: () => `tok-${ids()}`,
  });
}

describe("shipped dispatcher closes the hazards", () => {
  it("gate OFF: dispatch refuses honestly, zero provider calls, rows stay queued", async () => {
    const members = [member("a"), member("b")];
    const client = makeClient({
      publishing_posts: [POST], publishing_members: members,
      rental_email_settings: [{
        owner_id: OWNER, provider: "resend", sender_name: "FORGE",
        sender_email: "news@example.com", status: "active",
      }],
    });
    const { send } = await queuedSend(client, members);
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    for (const env of [{}, { FORGE_PUBLISHING_EMAIL_ENABLED: "yes" },
      { FORGE_PUBLISHING_EMAIL_ENABLED: "TRUE" }]) {
      const result = await dispatchNewsletterSend({
        client, ownerId: OWNER, sendId: send.id, provider, env,
      });
      expect(result.gateOff).toBe(true);
      expect(result.providerCalls).toBe(0);
      expect(result.message).toMatch(/not turned on yet/);
    }
    expect(provider.send).not.toHaveBeenCalled();
    expect(client.state.publishing_newsletter_deliveries
      .every((row) => row.status === "queued")).toBe(true);
  });

  it("queued then unsubscribed/suppressed before dispatch: excluded at send time, suppressed log row", async () => {
    const members = [member("a"), member("b"), member("c")];
    const client = makeClient({
      publishing_posts: [POST], publishing_members: members,
      rental_email_settings: [{
        owner_id: OWNER, provider: "resend", sender_name: "FORGE",
        sender_email: "news@example.com", status: "active",
      }],
    });
    const { send, counts } = await queuedSend(client, members);
    expect(counts).toMatchObject({ queued: 3, suppressed: 0 });
    // b unsubscribes and c is suppressed AFTER queueing.
    client.state.publishing_members.find((row) => row.id === "b")
      .unsubscribed_at = "2026-12-26T19:00:00Z";
    const c = client.state.publishing_members.find((row) => row.id === "c");
    c.suppressed_at = "2026-12-26T19:05:00Z";
    c.suppression_reason = "bounced";
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider,
      env: { FORGE_PUBLISHING_EMAIL_ENABLED: "true" },
    });
    expect(provider.send).toHaveBeenCalledTimes(1);
    expect(provider.send.mock.calls[0][0].recipient).toBe("a@example.com");
    expect(result.counts).toMatchObject({ delivered: 1, suppressed: 2 });
    const byMember = Object.fromEntries(client.state
      .publishing_newsletter_deliveries.map((row) => [row.member_id, row]));
    expect(byMember.b.status).toBe("suppressed");
    expect(byMember.b.detail).toMatch(/Unsubscribed/);
    expect(byMember.c.status).toBe("suppressed");
    expect(byMember.c.detail).toMatch(/Suppressed: bounced/);
    expect(byMember.a.status).toBe("delivered");
    expect(byMember.a.provider_message_id).toBe("m1");
  });
});

// ---- #916 fix-forward hazards (Dec 28 post-merge re-review) ------------
//
// Hazard C: once-loaded member map + stored delivery.email sends to the
// OLD address after the member changed email. Hazard D: rendering the
// LIVE post leaks a now-paid/draft excerpt to free recipients. Hazard
// E: parallel dispatch reads the same pending rows and double-calls
// the provider with stale attempts.

describe("negative control: #916 stale recipient/content/claim hazards", () => {
  it("hazard C: stored delivery email wins over the member's new address", async () => {
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const memberRow = { id: "a", email: "old@example.com" };
    const delivery = { member_id: "a", email: "old@example.com", status: "queued" };
    memberRow.email = "new@example.com"; // changed after queueing
    // Naive: checks the member, then sends to the stored address.
    if (memberRow) await provider.send({ recipient: delivery.email });
    expect(provider.send.mock.calls[0][0].recipient).toBe("old@example.com");
  });

  it("hazard D: live-post rendering leaks the restricted excerpt", async () => {
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const post = { title: "Hello", excerpt: "public intro", visibility: "public", status: "published" };
    post.visibility = "paid";
    post.excerpt = "PAID-ONLY excerpt";
    await provider.send({ recipient: "a@example.com", bodyText: post.excerpt });
    expect(provider.send.mock.calls[0][0].bodyText).toBe("PAID-ONLY excerpt");
  });

  it("hazard E: parallel dispatch double-calls the provider", async () => {
    const provider = {
      send: vi.fn(async () => {
        await new Promise((resolve) => { setTimeout(resolve, 5); });
        return { messageId: "m1" };
      }),
    };
    const deliveries = [{ email: "a@example.com", status: "queued", attempts: 0 }];
    const naive = async () => {
      const pending = deliveries.filter((row) => row.status === "queued")
        .map((row) => ({ ...row }));
      for (const delivery of pending) {
        await provider.send({ recipient: delivery.email });
        delivery.attempts += 1;
      }
    };
    await Promise.all([naive(), naive()]);
    expect(provider.send).toHaveBeenCalledTimes(2);
  });
});

describe("shipped dispatcher closes the #916 hazards", () => {
  const GATE_ON = { FORGE_PUBLISHING_EMAIL_ENABLED: "true" };
  const SETTINGS = [{
    owner_id: OWNER, provider: "resend", sender_name: "FORGE",
    sender_email: "news@example.com", status: "active",
  }];
  async function setup(members) {
    const client = makeClient({
      publishing_posts: [POST], publishing_members: members,
      rental_email_settings: SETTINGS,
    });
    const { send } = await queuedSend(client, members);
    return { client, send };
  }

  it("address changed after queue: zero provider calls, suppressed, member not unsubscribed", async () => {
    const { client, send } = await setup([member("a"), member("b")]);
    client.state.publishing_members.find((row) => row.id === "a").email = "a-new@example.com";
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
    });
    expect(provider.send).toHaveBeenCalledTimes(1);
    expect(provider.send.mock.calls[0][0].recipient).toBe("b@example.com");
    expect(result.counts).toMatchObject({ delivered: 1, suppressed: 1 });
    const rowA = client.state.publishing_newsletter_deliveries
      .find((row) => row.member_id === "a");
    expect(rowA.status).toBe("suppressed");
    expect(rowA.detail).toMatch(/address changed/i);
    expect(client.state.publishing_members.find((row) => row.id === "a")
      .unsubscribed_at).toBeNull();
  });

  it.each([
    ["visibility flips to paid + excerpt edited", (post) => {
      post.visibility = "paid"; post.excerpt = "PAID-ONLY excerpt";
    }],
    ["status flips to draft + excerpt edited", (post) => {
      post.status = "draft"; post.published_at = null; post.excerpt = "draft excerpt";
    }],
  ])("post %s after queue: zero provider calls, rows stay queued", async (_label, mutate) => {
    const { client, send } = await setup([member("a")]);
    mutate(client.state.publishing_posts[0]);
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
    });
    expect(result.refused).toBe(true);
    expect(result.providerCalls).toBe(0);
    expect(provider.send).not.toHaveBeenCalled();
    expect(client.state.publishing_newsletter_deliveries[0].status).toBe("queued");
  });

  it("post deleted after queue (FK set null): zero provider calls, refused", async () => {
    const { client, send } = await setup([member("a")]);
    client.state.publishing_posts = [];
    client.state.publishing_newsletter_sends[0].post_id = null;
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
    });
    expect(result.refused).toBe(true);
    expect(provider.send).not.toHaveBeenCalled();
    expect(client.state.publishing_newsletter_deliveries[0].status).toBe("queued");
  });

  it("title/excerpt edited but still published+public: sends the queued snapshot, not live text", async () => {
    const { client, send } = await setup([member("a")]);
    const post = client.state.publishing_posts[0];
    post.title = "Edited title";
    post.excerpt = "Edited excerpt";
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
    });
    expect(result.providerCalls).toBe(1);
    const message = provider.send.mock.calls[0][0];
    expect(message.subject).toBe("Hello");
    expect(message.bodyText).not.toContain("Edited excerpt");
  });

  it("snapshot tampered after queue: zero provider calls, refused", async () => {
    const { client, send } = await setup([member("a")]);
    client.state.publishing_newsletter_sends[0].post_excerpt = "tampered";
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
    });
    expect(result.refused).toBe(true);
    expect(provider.send).not.toHaveBeenCalled();
  });

  it("parallel dispatch of the same send: one provider call per delivery", async () => {
    const { client, send } = await setup([member("a"), member("b")]);
    const provider = {
      send: vi.fn(async () => {
        await new Promise((resolve) => { setTimeout(resolve, 10); });
        return { messageId: "m1" };
      }),
    };
    const [first, second] = await Promise.all([
      dispatchNewsletterSend({
        client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
      }),
      dispatchNewsletterSend({
        client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
      }),
    ]);
    expect(provider.send).toHaveBeenCalledTimes(2);
    expect(first.providerCalls + second.providerCalls).toBe(2);
    const rows = client.state.publishing_newsletter_deliveries;
    expect(rows.every((row) => row.status === "delivered" && row.attempts === 1))
      .toBe(true);
    expect(rows.every((row) => !row.claim_token)).toBe(true);
  });

  it("unsubscribe after dispatch starts, before that recipient: excluded", async () => {
    const { client, send } = await setup([member("a"), member("b")]);
    const provider = {
      send: vi.fn(async (message) => {
        if (message.recipient === "a@example.com") {
          client.state.publishing_members.find((row) => row.id === "b")
            .unsubscribed_at = "2026-12-28T12:00:00Z";
        }
        return { messageId: "m1" };
      }),
    };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
    });
    expect(provider.send).toHaveBeenCalledTimes(1);
    expect(result.counts).toMatchObject({ delivered: 1, suppressed: 1 });
    const rowB = client.state.publishing_newsletter_deliveries
      .find((row) => row.member_id === "b");
    expect(rowB.detail).toMatch(/Unsubscribed/);
  });

  it("error after provider acceptance: retry reuses the idempotency id, one acceptance", async () => {
    const { client, send } = await setup([member("a")]);
    const accepted = new Map();
    let firstCall = true;
    const provider = {
      send: vi.fn(async (message) => {
        if (!accepted.has(message.id)) {
          accepted.set(message.id, "msg-accepted");
          if (firstCall) {
            firstCall = false;
            throw new Error("connection lost after acceptance");
          }
        }
        return { messageId: accepted.get(message.id) };
      }),
    };
    const first = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
    });
    expect(first.counts).toMatchObject({ failed: 1 });
    const retry = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
    });
    expect(retry.counts).toMatchObject({ delivered: 1 });
    expect(accepted.size).toBe(1);
    const ids = provider.send.mock.calls.map((call) => call[0].id);
    expect(new Set(ids).size).toBe(1);
    const row = client.state.publishing_newsletter_deliveries[0];
    expect(row).toMatchObject({
      status: "delivered", attempts: 2, provider_message_id: "msg-accepted",
    });
    expect(row.claim_token).toBeNull();
  });

  it("unexpired claim held by another dispatcher: zero provider calls, stays queued", async () => {
    const { client, send } = await setup([member("a")]);
    const row = client.state.publishing_newsletter_deliveries[0];
    row.claim_token = "other-dispatcher";
    row.claimed_at = new Date().toISOString();
    row.claim_expires_at = new Date(Date.now() + 600000).toISOString();
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
    });
    expect(result.providerCalls).toBe(0);
    expect(provider.send).not.toHaveBeenCalled();
    expect(row.status).toBe("queued");
    expect(row.claim_token).toBe("other-dispatcher");
  });

  it("expired claim (crashed dispatcher) is reclaimed and sent once", async () => {
    const { client, send } = await setup([member("a")]);
    const row = client.state.publishing_newsletter_deliveries[0];
    row.claim_token = "crashed-dispatcher";
    row.claimed_at = "2026-12-28T00:00:00Z";
    row.claim_expires_at = "2026-12-28T00:10:00Z";
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
      now: new Date("2026-12-28T12:00:00Z"),
    });
    expect(result.providerCalls).toBe(1);
    expect(row).toMatchObject({ status: "delivered", attempts: 1 });
    expect(row.claim_token).toBeNull();
  });
});
