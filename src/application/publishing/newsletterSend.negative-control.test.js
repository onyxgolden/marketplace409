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
    const filters = [];
    let op = "select";
    let payload = null;
    const matches = (row) => filters.every(([f, v]) => row[f] === v);
    const builder = {
      select() { return builder; },
      eq(field, value) { filters.push([field, value]); return builder; },
      insert(rows) { op = "insert"; payload = Array.isArray(rows) ? rows : [rows]; return builder; },
      update(patch) { op = "update"; payload = patch; return builder; },
      delete() { op = "delete"; return builder; },
      then(resolve) {
        if (op === "insert") {
          state[table].push(...payload.map((row) => ({ ...row })));
          return resolve({ data: null, error: null });
        }
        if (op === "update") {
          for (const row of state[table].filter(matches)) Object.assign(row, payload);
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
  body: "Read {{post_url}} Unsubscribe: {{unsubscribe_url}} {{physical_address}}",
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
