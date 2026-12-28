import { describe, expect, it, vi } from "vitest";
import {
  dispatchNewsletterSend, hashUnsubscribeToken, queueNewsletterSend,
} from "./newsletterSend";

function makeClient(seed = {}, options = {}) {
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
  // Faithful fake of the #938 claim RPCs (+ #955 closed-unknown guard): single-statement semantics,
  // lease computed from the DATABASE clock (options.dbNow) at the
  // per-row claim/renew/handoff instant, never dispatch start.
  const rpcCalls = [];
  async function rpc(name, args) {
    rpcCalls.push({ name, args });
    const nowMs = options.dbNow ? options.dbNow() : Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + 600000).toISOString();
    const row = state.publishing_newsletter_deliveries.find(
      (r) => r.owner_id === args.p_owner_id && r.id === args.p_delivery_id);
    let data = [];
    if (row && name === "publishing_newsletter_claim_delivery") {
      if (["queued", "failed", "unknown"].includes(row.status)
        && (row.attempts || 0) === args.p_expected_attempts
        && (row.attempts || 0) < 3
        && !row.no_further_attempt_reason
        && (!row.claim_token
          || new Date(row.claim_expires_at).getTime() <= nowMs)) {
        Object.assign(row, {
          claim_token: args.p_claim_token, claimed_at: nowIso,
          claim_expires_at: expiresIso, updated_at: nowIso,
        });
        data = [{ ...row }];
      }
    } else if (row && name === "publishing_newsletter_renew_delivery_claim") {
      if (row.claim_token === args.p_claim_token
        && new Date(row.claim_expires_at).getTime() > nowMs) {
        Object.assign(row, { claim_expires_at: expiresIso, updated_at: nowIso });
        data = [{ ...row }];
      }
    } else if (row && name === "publishing_newsletter_handoff_delivery") {
      if (row.claim_token === args.p_claim_token
        && new Date(row.claim_expires_at).getTime() > nowMs
        && ["queued", "failed", "unknown"].includes(row.status)
        && (row.attempts || 0) < 3
        && !row.no_further_attempt_reason
        && row.provider_handoff_token !== args.p_claim_token) {
        Object.assign(row, {
          status: "unknown", attempts: (row.attempts || 0) + 1,
          provider_handoff_at: nowIso,
          provider_handoff_token: args.p_claim_token,
          claim_expires_at: expiresIso, updated_at: nowIso,
          detail: "Handed to the mail provider — outcome not recorded yet.",
        });
        data = [{ ...row }];
      }
    } else {
      return { data: null, error: new Error(`fake rpc: unknown ${name}`) };
    }
    if (options.afterRpc) options.afterRpc(name, args, state);
    return { data, error: null };
  }
  return { from, state, rpc, rpcCalls };
}

const OWNER = "owner-1";
const GATE_ON = { FORGE_PUBLISHING_EMAIL_ENABLED: "true" };
const POST = {
  owner_id: OWNER, id: "p1", kind: "post", title: "Hello", slug: "hello",
  excerpt: "Intro", status: "published", visibility: "public",
  published_at: "2026-12-26T12:00:00Z",
};
const TEMPLATE = {
  owner_id: OWNER, id: "t1", name: "Main", subject: "{{post_title}}",
  body: "Read {{post_url}}",
  physical_address: "1 Main St, Orange, TX", is_default: true,
};
const SETTINGS = {
  owner_id: OWNER, provider: "resend", sender_name: "FORGE News",
  sender_email: "news@example.com", status: "active",
};
const member = (id, extra = {}) => ({
  owner_id: OWNER, id, email: `${id}@example.com`, name: id,
  status: "free", unsubscribed_at: null, suppressed_at: null,
  suppression_reason: null, ...extra,
});
let seq = 0;
const ids = () => `id-${++seq}`;

async function setup({ members, templates = [TEMPLATE], settings = [SETTINGS] } = {}) {
  const client = makeClient({
    publishing_posts: [POST], publishing_members: members,
    rental_email_settings: settings,
  });
  const queued = await queueNewsletterSend({
    client, ownerId: OWNER, post: POST, members, templates,
    makeId: ids, makeToken: () => `tok-${ids()}`,
  });
  return { client, ...queued };
}

describe("queueNewsletterSend", () => {
  it("queues eligible, logs suppressed for unsubscribed/suppressed, snapshots template", async () => {
    const members = [
      member("a"), member("b", { status: "comped" }),
      member("c", { unsubscribed_at: "2026-12-01T00:00:00Z" }),
      member("d", { suppressed_at: "2026-12-01T00:00:00Z", suppression_reason: "spam complaint" }),
    ];
    const { client, send, counts } = await setup({ members });
    expect(counts).toMatchObject({ total: 4, queued: 2, suppressed: 2 });
    expect(send.subject_template).toBe("{{post_title}}");
    expect(send.post_excerpt).toBe("Intro");
    expect(send.post_snapshot_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(send.physical_address).toBe("1 Main St, Orange, TX");
    const rows = client.state.publishing_newsletter_deliveries;
    const queuedRows = rows.filter((row) => row.status === "queued");
    expect(queuedRows.every((row) => row.unsubscribe_token
      && row.unsubscribe_token_hash === hashUnsubscribeToken(row.unsubscribe_token)))
      .toBe(true);
    expect(rows.find((row) => row.member_id === "d").detail)
      .toMatch(/Suppressed: spam complaint/);
  });

  it("refuses draft and paid posts before writing anything", async () => {
    const client = makeClient({});
    await expect(queueNewsletterSend({
      client, ownerId: OWNER,
      post: { ...POST, status: "draft", published_at: null },
      members: [], templates: [],
    })).rejects.toMatchObject({ refusal: expect.stringMatching(/Publish/) });
    await expect(queueNewsletterSend({
      client, ownerId: OWNER,
      post: { ...POST, visibility: "paid" },
      members: [], templates: [],
    })).rejects.toMatchObject({ refusal: expect.stringMatching(/Paid-only/) });
    expect(client.state.publishing_newsletter_sends).toHaveLength(0);
  });

  it("falls back to the built-in template when none is saved", async () => {
    const { send } = await setup({ members: [member("a")], templates: [] });
    expect(send.template_id).toBeNull();
    expect(send.body_template).toContain("{{unsubscribe_url}}");
    expect(send.physical_address).toBeNull();
  });
});

describe("dispatchNewsletterSend (gate on)", () => {
  it("sends via the provider with per-owner identity, footer, and unsubscribe link", async () => {
    const { client, send } = await setup({ members: [member("a")] });
    const provider = { send: vi.fn(async () => ({ messageId: "msg-1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
    });
    expect(result.providerCalls).toBe(1);
    const message = provider.send.mock.calls[0][0];
    expect(message.senderName).toBe("FORGE News");
    expect(message.senderEmail).toBe("news@example.com");
    expect(message.recipient).toBe("a@example.com");
    expect(message.subject).toBe("Hello");
    expect(message.bodyText).toContain("/blog/hello");
    expect(message.bodyText).toContain("/api/blog/unsubscribe?token=tok-");
    expect(message.bodyText).toContain("1 Main St, Orange, TX");
    const row = client.state.publishing_newsletter_deliveries[0];
    expect(row).toMatchObject({
      status: "delivered", attempts: 1, provider_message_id: "msg-1",
    });
  });

  it("refuses with zero provider calls when the physical address is missing", async () => {
    const { client, send } = await setup({ members: [member("a")], templates: [] });
    const provider = { send: vi.fn(async () => ({ messageId: "m" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
    });
    expect(result.refused).toBe(true);
    expect(provider.send).not.toHaveBeenCalled();
    expect(client.state.publishing_newsletter_deliveries[0].status).toBe("queued");
  });

  it("fails loud in the log when no active sender identity exists", async () => {
    const { client, send } = await setup({ members: [member("a")], settings: [] });
    const provider = { send: vi.fn(async () => ({ messageId: "m" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
    });
    expect(provider.send).not.toHaveBeenCalled();
    expect(result.message).toMatch(/No active sender/);
    const row = client.state.publishing_newsletter_deliveries[0];
    expect(row.status).toBe("failed");
    expect(row.attempts).toBe(0);
  });

  it("bounds retries at 3 attempts, then stays failed", async () => {
    const { client, send } = await setup({ members: [member("a")] });
    const provider = {
      send: vi.fn(async () => { throw new Error("Resend rejected email delivery (500)."); }),
    };
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const result = await dispatchNewsletterSend({
        client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
      });
      expect(result.providerCalls).toBe(1);
      // #938: a provider error leaves the explicit unknown state
      // under the held claim; the next attempt waits for lease expiry.
      const held = client.state.publishing_newsletter_deliveries[0];
      expect(held.status).toBe("unknown");
      held.claim_expires_at = new Date(Date.now() - 1000).toISOString();
    }
    const row = client.state.publishing_newsletter_deliveries[0];
    expect(row).toMatchObject({ status: "unknown", attempts: 3 });
    expect(row.detail).toMatch(/no more automatic retries/);
    const fourth = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
    });
    expect(fourth.providerCalls).toBe(0);
    expect(provider.send).toHaveBeenCalledTimes(3);
  });

  it("an unknown delivery can succeed on retry within the cap", async () => {
    const { client, send } = await setup({ members: [member("a")] });
    let calls = 0;
    const provider = {
      send: vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw new Error("temporary");
        return { messageId: "msg-2" };
      }),
    };
    await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
    });
    // Unknown under the held claim until the lease expires (#938).
    client.state.publishing_newsletter_deliveries[0].claim_expires_at =
      new Date(Date.now() - 1000).toISOString();
    const retry = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id,
      deliveryId: client.state.publishing_newsletter_deliveries[0].id,
      provider, env: GATE_ON,
    });
    expect(retry.counts).toMatchObject({ delivered: 1 });
    expect(client.state.publishing_newsletter_deliveries[0].attempts).toBe(2);
  });

  it("other-owner send id is not found (owner filter holds)", async () => {
    const { client, send } = await setup({ members: [member("a")] });
    await expect(dispatchNewsletterSend({
      client, ownerId: "owner-2", sendId: send.id,
      provider: { send: vi.fn() }, env: GATE_ON,
    })).rejects.toMatchObject({ status: 404 });
  });
});
