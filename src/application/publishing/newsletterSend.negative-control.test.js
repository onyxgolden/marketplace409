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
        const execute = () => {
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
        };
        // Hold a bare "completed" parent UPDATE in flight too:
        // that was the pre-fix aggregate write, and the #972
        // rendezvous must fail against it (negative control).
        if (op === "update"
          && table === "publishing_newsletter_sends"
          && payload?.status === "completed"
          && options.beforeAggregateWrite) {
          return Promise.resolve(
            options.beforeAggregateWrite("bare-completed-update", payload, state),
          ).then(execute);
        }
        return execute();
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
    // Test gate: hold a computed RPC write in flight (the #972
    // residual rendezvous holds dispatcher A's finalize here).
    if (name === "publishing_newsletter_finalize_send"
      && options.beforeAggregateWrite) {
      await options.beforeAggregateWrite(name, args, state);
    }
    if (options.beforeRpc) await options.beforeRpc(name, args, state);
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
    } else if (name === "publishing_newsletter_finalize_send") {
      // Faithful fake of the #972-residual finalize RPC: the
      // outstanding predicate is evaluated at WRITE time (when
      // this call executes, after any beforeRpc gate), never at
      // the caller's read time, replicating the SQL/JS predicate
      // exactly -- queued, retryable unknown, or a live claim
      // that is foreign (cap included) or the caller's own under
      // the cap. Desired status must match reality or nothing is
      // written and applied=false comes back for a re-decide.
      if (options.finalizeRpcError) {
        return { data: null, error: options.finalizeRpcError };
      }
      const sendRow = state.publishing_newsletter_sends.find(
        (r) => r.owner_id === args.p_owner_id && r.id === args.p_send_id);
      if (!sendRow) {
        data = [{ applied: false, send_status: null, outstanding: false }];
      } else {
        const ownTokens = new Set(args.p_own_claim_tokens || []);
        // #975 P1-A snapshot fence: parent + delivery set must
        // still match what the caller's detail was computed from.
        const snap = args.p_expected_snapshot;
        const actualRows = state.publishing_newsletter_deliveries
          .filter((r) => r.owner_id === args.p_owner_id
            && r.send_id === args.p_send_id);
        const snapshotMatches = Boolean(snap)
          && (sendRow.status ?? null) === (snap.parent_status ?? null)
          && (sendRow.detail ?? null) === (snap.parent_detail ?? null)
          && (sendRow.updated_at ?? null) === (snap.parent_updated_at ?? null)
          && actualRows.length === (snap.deliveries || []).length
          && (snap.deliveries || []).every((expected) => {
            const actual = actualRows.find((r) => r.id === expected.id);
            return actual
              && actual.status === expected.status
              && (actual.attempts || 0) === expected.attempts
              && (actual.claim_token ?? null) === (expected.claim_token ?? null)
              && Boolean(actual.claim_token
                && (!actual.claim_expires_at
                  || new Date(actual.claim_expires_at).getTime() > nowMs))
                === expected.claim_live
              && Boolean(actual.no_further_attempt_reason) === expected.closed;
          });
        const outstanding = state.publishing_newsletter_deliveries
          .filter((r) => r.owner_id === args.p_owner_id
            && r.send_id === args.p_send_id)
          .some((r) => r.status === "queued"
            || (r.status === "unknown" && (r.attempts || 0) < 3
              && !r.no_further_attempt_reason)
            || (r.claim_token
              && (!r.claim_expires_at
                || new Date(r.claim_expires_at).getTime() > nowMs)
              && ["queued", "failed", "unknown"].includes(r.status)
              && !r.no_further_attempt_reason
              && ((r.attempts || 0) < 3
                || !ownTokens.has(r.claim_token))));
        if (!snapshotMatches
          || (args.p_desired_status === "completed" && outstanding)
          || (args.p_desired_status === "queued" && !outstanding)) {
          data = [{
            applied: false, send_status: sendRow.status, outstanding,
          }];
        } else {
          Object.assign(sendRow, {
            status: args.p_desired_status,
            detail: args.p_detail,
            dispatched_at: args.p_dispatched_at ?? sendRow.dispatched_at,
            updated_at: args.p_updated_at,
          });
          data = [{
            applied: true, send_status: sendRow.status, outstanding,
          }];
        }
      }
    } else {
      return { data: null, error: new Error(`fake rpc: unknown ${name}`) };
    }
    // #975 P1-B: a successful claim/handoff re-opens a completed
    // parent to "sending" in the same transaction.
    if (data.length
      && (name === "publishing_newsletter_claim_delivery"
        || name === "publishing_newsletter_handoff_delivery")) {
      const parentRow = state.publishing_newsletter_sends.find(
        (r) => r.owner_id === args.p_owner_id && r.id === row.send_id);
      if (parentRow && parentRow.status === "completed") {
        Object.assign(parentRow, {
          status: "sending",
          detail: name === "publishing_newsletter_claim_delivery"
            ? "Sending — a delivery was claimed after this send had been marked completed; completion will be re-verified when it settles."
            : "Sending — a delivery was handed to the mail provider after this send had been marked completed; completion will be re-verified when it settles.",
          updated_at: nowIso,
        });
      }
    }
    if (options.afterRpc) options.afterRpc(name, args, state);
    return { data, error: null };
  }
  return { from, state, rpc, rpcCalls };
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
    // #938: explicit unknown (not failed) under the held claim.
    expect(first.counts).toMatchObject({ unknown: 1, failed: 0 });
    client.state.publishing_newsletter_deliveries[0].claim_expires_at =
      new Date(Date.now() - 1000).toISOString();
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

// ---- #938 fix-forward hazards (Dec 28 post-merge re-review) ------------
//
// Hazard F: the per-delivery lease is dated from DISPATCH START. A slow
// batch reaching a later row at T+11 installs an already-expired claim
// (expiry T+10); a competing dispatcher immediately reclaims it while
// the first is in its post-claim reads / provider call. Both call the
// provider. The shipped dispatcher must date the lease from the per-row
// DB claim instant, renew/bind ownership through the provider handoff,
// and persist an explicit unknown state at handoff.

describe("negative control: #938 dispatch-start lease hazard", () => {
  it("hazard F: slow batch installs an expired lease; competitor also sends", async () => {
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const T0 = Date.parse("2026-12-28T12:00:00Z");
    const row = {
      email: "b@example.com", status: "queued", attempts: 0,
      claim_token: null, claim_expires_at: null,
    };
    // Naive first dispatcher: lease from dispatch start (T0 + 10m),
    // but the slow batch only reaches this row at T0 + 11m.
    row.claim_token = "first";
    row.claim_expires_at = new Date(T0 + 600000).toISOString();
    const claimInstant = T0 + 11 * 60000;
    // Competing dispatcher at the claim instant sees an expired lease
    // and reclaims with unchanged attempts.
    if (new Date(row.claim_expires_at).getTime() <= claimInstant) {
      row.claim_token = "second";
      await provider.send({ recipient: row.email });
    }
    // First dispatcher never re-verifies ownership before sending.
    await provider.send({ recipient: row.email });
    expect(provider.send).toHaveBeenCalledTimes(2);
  });
});

describe("shipped dispatcher closes the #938 hazard", () => {
  const GATE_ON = { FORGE_PUBLISHING_EMAIL_ENABLED: "true" };
  const SETTINGS = [{
    owner_id: OWNER, provider: "resend", sender_name: "FORGE",
    sender_email: "news@example.com", status: "active",
  }];

  it("slow batch: later row lease dates from its claim instant; competing claimant gets zero calls", async () => {
    const T0 = Date.parse("2026-12-28T12:00:00Z");
    let dbNowMs = T0;
    const members = [member("a"), member("b")];
    const client = makeClient({
      publishing_posts: [POST], publishing_members: members,
      rental_email_settings: SETTINGS,
    }, { dbNow: () => dbNowMs });
    const { send } = await queuedSend(client, members);
    const clock = () => new Date(dbNowMs);
    let competitor = null;
    let bClaim = null;
    const competitorProvider = {
      send: vi.fn(async () => ({ messageId: "competitor" })),
    };
    const provider = {
      send: vi.fn(async (message) => {
        if (message.recipient === "a@example.com") {
          // Slow batch: 11 minutes pass before row b is reached.
          dbNowMs = T0 + 11 * 60000;
        }
        if (message.recipient === "b@example.com") {
          const rowB = client.state.publishing_newsletter_deliveries
            .find((row) => row.member_id === "b");
          bClaim = {
            claimed_at: rowB.claimed_at,
            claim_expires_at: rowB.claim_expires_at,
            status: rowB.status, attempts: rowB.attempts,
          };
          // Competing claimant fires while the first dispatcher is
          // inside the provider call for row b.
          competitor = await dispatchNewsletterSend({
            client, ownerId: OWNER, sendId: send.id,
            provider: competitorProvider, env: GATE_ON,
            now: new Date(dbNowMs), clock,
          });
        }
        return { messageId: "m1" };
      }),
    };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
      now: new Date(T0), clock,
    });
    // Exactly one authorized call per delivery; competitor got none.
    expect(provider.send).toHaveBeenCalledTimes(2);
    expect(provider.send.mock.calls
      .filter((call) => call[0].recipient === "b@example.com")).toHaveLength(1);
    expect(competitorProvider.send).not.toHaveBeenCalled();
    expect(competitor.providerCalls).toBe(0);
    // Lease dated from the per-row claim instant (T+11), full TTL ahead.
    expect(Date.parse(bClaim.claimed_at)).toBe(T0 + 11 * 60000);
    expect(Date.parse(bClaim.claim_expires_at)
      - Date.parse(bClaim.claimed_at)).toBe(600000);
    // Handoff persisted the explicit unknown state + counted attempt
    // BEFORE the provider call.
    expect(bClaim.status).toBe("unknown");
    expect(bClaim.attempts).toBe(1);
    expect(result.counts).toMatchObject({ delivered: 2, unknown: 0, queued: 0 });
    expect(result.providerCalls).toBe(2);
  });

  it("provider error: explicit unknown state, claim held, idempotent retry after expiry resolves it", async () => {
    const T0 = Date.parse("2026-12-28T12:00:00Z");
    let dbNowMs = T0;
    const members = [member("a")];
    const client = makeClient({
      publishing_posts: [POST], publishing_members: members,
      rental_email_settings: SETTINGS,
    }, { dbNow: () => dbNowMs });
    const { send } = await queuedSend(client, members);
    const clock = () => new Date(dbNowMs);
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
      now: new Date(T0), clock,
    });
    const row = client.state.publishing_newsletter_deliveries[0];
    // Not "failed": acceptance cannot be resolved, so unknown, with
    // the attempt counted at handoff and the claim still held.
    expect(row.status).toBe("unknown");
    expect(row.attempts).toBe(1);
    expect(row.claim_token).toBeTruthy();
    expect(first.counts).toMatchObject({ unknown: 1, delivered: 0, failed: 0 });
    expect(first.message).toMatch(/unknown/i);
    // Immediate competing retry: claim held, zero provider calls.
    const immediate = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
      now: new Date(dbNowMs), clock,
    });
    expect(immediate.providerCalls).toBe(0);
    expect(provider.send).toHaveBeenCalledTimes(1);
    // After the lease expires, retry re-presents the same idempotency
    // id and resolves the unknown to delivered, one acceptance total.
    dbNowMs = T0 + 11 * 60000;
    const retry = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
      now: new Date(dbNowMs), clock,
    });
    expect(retry.counts).toMatchObject({ delivered: 1, unknown: 0 });
    expect(accepted.size).toBe(1);
    expect(new Set(provider.send.mock.calls.map((call) => call[0].id)).size)
      .toBe(1);
    expect(row).toMatchObject({
      status: "delivered", attempts: 2, provider_message_id: "msg-accepted",
    });
    expect(row.claim_token).toBeNull();
  });

  it("ownership stolen between claim and handoff: zero provider calls, attempt not counted", async () => {
    const members = [member("a")];
    const client = makeClient({
      publishing_posts: [POST], publishing_members: members,
      rental_email_settings: SETTINGS,
    }, {
      afterRpc: (name, _args, state) => {
        if (name === "publishing_newsletter_claim_delivery") {
          const row = state.publishing_newsletter_deliveries[0];
          row.claim_token = "thief";
          row.claim_expires_at = new Date(Date.now() + 600000).toISOString();
        }
      },
    });
    const { send } = await queuedSend(client, members);
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
    });
    expect(provider.send).not.toHaveBeenCalled();
    expect(result.providerCalls).toBe(0);
    const row = client.state.publishing_newsletter_deliveries[0];
    expect(row.status).toBe("queued");
    expect(row.attempts).toBe(0);
    expect(row.claim_token).toBe("thief");
  });

  it("claim is renewed while the provider call is in flight", async () => {
    const members = [member("a")];
    const client = makeClient({
      publishing_posts: [POST], publishing_members: members,
      rental_email_settings: SETTINGS,
    });
    const { send } = await queuedSend(client, members);
    const provider = {
      send: vi.fn(async () => {
        await new Promise((resolve) => { setTimeout(resolve, 40); });
        return { messageId: "m1" };
      }),
    };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
      claimRenewIntervalMs: 5,
    });
    expect(result.counts).toMatchObject({ delivered: 1 });
    const renewals = client.rpcCalls.filter(
      (call) => call.name === "publishing_newsletter_renew_delivery_claim");
    expect(renewals.length).toBeGreaterThan(0);
  });
});

// ---- #955 fix-forward hazard (Dec 28 post-merge re-review) -------------
//
// Hazard G: an expired unknown under the cap is retryable; the
// pre-claim (and post-claim) eligibility refusal overwrote it as
// "suppressed -- not emailed". If the provider accepted the first
// email but the ack was lost, and the recipient then unsubscribed or
// changed address, that relabel drops the unresolved acceptance from
// the totals and can mark the send complete-clean. The shipped
// dispatcher must make zero further provider calls while KEEPING
// unknown as the delivery outcome, recording a separate
// no-further-attempt reason, releasing only the current/expired
// claim, and wording the terminal totals honestly.

describe("negative control: #955 unknown-overwritten-as-suppressed hazard", () => {
  it("hazard G: naive refusal relabels a possible acceptance as not emailed", () => {
    const accepted = new Map([["d1", "msg-accepted"]]); // ack was lost
    const row = { id: "d1", status: "unknown", attempts: 1 };
    // Naive next pass: recipient unsubscribed, so suppress the row.
    row.status = "suppressed";
    row.detail = "Unsubscribed — not emailed.";
    expect(accepted.has(row.id)).toBe(true); // provider DID accept it
    expect(row.status).toBe("suppressed"); // ...but the log denies it
  });
});

describe("shipped dispatcher closes the #955 hazard", () => {
  const GATE_ON = { FORGE_PUBLISHING_EMAIL_ENABLED: "true" };
  const SETTINGS = [{
    owner_id: OWNER, provider: "resend", sender_name: "FORGE",
    sender_email: "news@example.com", status: "active",
  }];

  // Provider double: accepts (records the message id) then loses the
  // acknowledgement, so the first dispatch leaves the row unknown.
  function acceptingLostAckProvider() {
    const accepted = new Map();
    const provider = {
      accepted,
      send: vi.fn(async (message) => {
        if (!accepted.has(message.id)) {
          accepted.set(message.id, "msg-accepted");
          throw new Error("connection lost after acceptance");
        }
        return { messageId: accepted.get(message.id) };
      }),
    };
    return provider;
  }

  async function unknownAfterLostAck(options = {}) {
    const members = [member("a")];
    const client = makeClient({
      publishing_posts: [POST], publishing_members: members,
      rental_email_settings: SETTINGS,
    }, options);
    const { send } = await queuedSend(client, members);
    const provider = acceptingLostAckProvider();
    const first = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
    });
    const row = client.state.publishing_newsletter_deliveries[0];
    expect(first.counts).toMatchObject({ unknown: 1, suppressed: 0 });
    expect(row).toMatchObject({ status: "unknown", attempts: 1 });
    expect(row.provider_handoff_at).toBeTruthy();
    expect(row.provider_handoff_token).toBeTruthy();
    // Lease expires: the unknown is now retryable under the cap.
    row.claim_expires_at = new Date(Date.now() - 1000).toISOString();
    return { client, send, provider, row };
  }

  it.each([
    ["unsubscribes", (m) => { m.unsubscribed_at = "2026-12-28T13:00:00Z"; },
      /Unsubscribed/],
    ["is suppressed", (m) => {
      m.suppressed_at = "2026-12-28T13:00:00Z";
      m.suppression_reason = "complained";
    }, /Suppressed: complained/],
    ["changes address", (m) => { m.email = "a-new@example.com"; },
      /address changed/i],
  ])("acceptance + lost ack, recipient %s BEFORE claim: zero second calls, unknown retained",
    async (_label, mutate, reasonPattern) => {
      const { client, send, provider, row } = await unknownAfterLostAck();
      mutate(client.state.publishing_members[0]);
      const handoffAt = row.provider_handoff_at;
      const handoffToken = row.provider_handoff_token;

      const second = await dispatchNewsletterSend({
        client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
      });
      // Zero second provider calls; the one acceptance stands.
      expect(provider.send).toHaveBeenCalledTimes(1);
      expect(provider.accepted.size).toBe(1);
      expect(second.providerCalls).toBe(0);
      // Unknown retained as the delivery outcome, separate reason
      // recorded, expired claim released, handoff history intact.
      expect(row.status).toBe("unknown");
      expect(row.attempts).toBe(1);
      expect(row.no_further_attempt_reason).toMatch(reasonPattern);
      expect(row.no_further_attempt_at).toBeTruthy();
      expect(row.detail).toMatch(/Outcome unknown/);
      expect(row.detail).toMatch(/No further attempt will be made/);
      expect(row.detail).not.toMatch(/not emailed/i);
      expect(row.claim_token).toBeNull();
      expect(row.claimed_at).toBeNull();
      expect(row.claim_expires_at).toBeNull();
      expect(row.provider_handoff_at).toBe(handoffAt);
      expect(row.provider_handoff_token).toBe(handoffToken);
      // Truthful totals + terminal wording, not complete-clean.
      expect(second.counts).toMatchObject({
        total: 1, delivered: 0, suppressed: 0, unknown: 1, unknownClosed: 1,
      });
      expect(second.message).toMatch(/1 unknown/);
      expect(second.message).toMatch(/remains unknown with no further attempt/);
      const sendRow = client.state.publishing_newsletter_sends[0];
      expect(sendRow.status).toBe("completed");
      expect(sendRow.detail).toMatch(/remains unknown with no further attempt/);
      // Terminal: a further dispatch (and a direct claim) cannot
      // resurrect it, and its wording stays unresolved.
      const claim = await client.rpc(
        "publishing_newsletter_claim_delivery", {
          p_owner_id: OWNER, p_delivery_id: row.id,
          p_expected_attempts: 1, p_claim_token: "late-claimant",
        });
      expect(claim.data).toHaveLength(0);
      const third = await dispatchNewsletterSend({
        client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
      });
      expect(provider.send).toHaveBeenCalledTimes(1);
      expect(third.providerCalls).toBe(0);
      expect(third.message).toMatch(/remains unknown/);
      expect(third.counts).toMatchObject({ unknown: 1, unknownClosed: 1 });
      expect(row.status).toBe("unknown");
    });

  it.each([
    ["unsubscribes", (m) => { m.unsubscribed_at = "2026-12-28T13:00:00Z"; },
      /Unsubscribed/],
    ["changes address", (m) => { m.email = "a-new@example.com"; },
      /address changed/i],
  ])("acceptance + lost ack, recipient %s AFTER claim: zero second calls, unknown retained, only current claim released",
    async (_label, mutate, reasonPattern) => {
      let mutateOnClaim = false;
      const { client, send, provider, row } = await unknownAfterLostAck({
        afterRpc: (name, _args, state) => {
          if (mutateOnClaim
            && name === "publishing_newsletter_claim_delivery") {
            // Eligibility flips between the pre-claim read (eligible)
            // and the post-claim re-read (refused).
            mutate(state.publishing_members[0]);
          }
        },
      });
      mutateOnClaim = true;
      const handoffToken = row.provider_handoff_token;

      const second = await dispatchNewsletterSend({
        client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
      });
      expect(provider.send).toHaveBeenCalledTimes(1);
      expect(provider.accepted.size).toBe(1);
      expect(second.providerCalls).toBe(0);
      expect(row.status).toBe("unknown");
      expect(row.attempts).toBe(1); // refusal counted no attempt
      expect(row.no_further_attempt_reason).toMatch(reasonPattern);
      expect(row.no_further_attempt_at).toBeTruthy();
      expect(row.detail).toMatch(/Outcome unknown/);
      expect(row.detail).not.toMatch(/not emailed/i);
      // Only this dispatcher's current claim was released.
      expect(row.claim_token).toBeNull();
      expect(row.claimed_at).toBeNull();
      expect(row.claim_expires_at).toBeNull();
      expect(row.provider_handoff_token).toBe(handoffToken);
      expect(second.counts).toMatchObject({
        total: 1, suppressed: 0, unknown: 1, unknownClosed: 1,
      });
      expect(second.message).toMatch(/remains unknown with no further attempt/);
      const sendRow = client.state.publishing_newsletter_sends[0];
      expect(sendRow.detail).toMatch(/remains unknown with no further attempt/);
    });

  it("still-eligible unknown retry is unaffected: idempotent re-present resolves it", async () => {
    const { client, send, provider, row } = await unknownAfterLostAck();
    const retry = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
    });
    expect(provider.send).toHaveBeenCalledTimes(2);
    expect(provider.accepted.size).toBe(1);
    expect(retry.counts).toMatchObject({ delivered: 1, unknown: 0 });
    expect(row).toMatchObject({ status: "delivered", attempts: 2 });
    expect(row.no_further_attempt_reason).toBeFalsy();
  });
});

// ---- #963 fix-forward hazard (Dec 28 post-merge re-review) -------------
//
// Hazard H: single-delivery retry filters the delivery set to the one
// retried row and reuses that filtered set for the FINAL send-level
// counts/status. Retrying A (unknown, newly opted out -> terminal
// closed unknown, zero provider calls) while sibling B is still
// queued writes the PARENT send "completed" with detail "Sent 0 of
// 1", even though B remains outstanding. Work selection (which rows
// this dispatch may touch) must be separate from authoritative
// whole-send aggregation (counts/detail/completion).

describe("negative control: #963 filtered-retry false-completion hazard", () => {
  it("hazard H: aggregating the filtered retry subset completes the parent while a sibling is queued", () => {
    const all = [
      { id: "a", status: "unknown", no_further_attempt_reason: "opted out" },
      { id: "b", status: "queued" },
    ];
    const filtered = all.filter((row) => row.id === "a"); // retry subset
    const queued = filtered.filter((row) => row.status === "queued").length;
    const retryableUnknown = filtered.some((row) => row.status === "unknown"
      && !row.no_further_attempt_reason);
    const parentStatus = (queued || retryableUnknown) ? "queued" : "completed";
    expect(parentStatus).toBe("completed"); // false: b is still queued
    expect(all.find((row) => row.id === "b").status).toBe("queued");
  });
});

describe("shipped dispatcher closes the #963 hazard", () => {
  const GATE_ON = { FORGE_PUBLISHING_EMAIL_ENABLED: "true" };
  const SETTINGS = [{
    owner_id: OWNER, provider: "resend", sender_name: "FORGE",
    sender_email: "news@example.com", status: "active",
  }];

  async function twoMemberSend(settings = SETTINGS) {
    const members = [member("a"), member("b")];
    const client = makeClient({
      publishing_posts: [POST], publishing_members: members,
      rental_email_settings: settings,
    });
    const { send } = await queuedSend(client, members);
    const byMember = () => Object.fromEntries(client.state
      .publishing_newsletter_deliveries.map((row) => [row.member_id, row]));
    return { client, send, byMember };
  }

  // Exact verdict seed: A unknown under the cap, expired lease, newly
  // opted out -- retrying A closes it terminal with zero provider
  // calls. Whatever state B is in decides parent completion.
  function makeAUnknownOptedOut(client, byMember) {
    const a = byMember().a;
    Object.assign(a, {
      status: "unknown", attempts: 1,
      claim_token: "crashed-dispatcher",
      claimed_at: "2026-12-28T00:00:00Z",
      claim_expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    client.state.publishing_members.find((row) => row.id === "a")
      .unsubscribed_at = "2026-12-28T13:00:00Z";
    return a;
  }

  it("retry A (unknown, opted out) with B queued: parent NOT completed, full counts/detail, B untouched", async () => {
    const { client, send, byMember } = await twoMemberSend();
    const a = makeAUnknownOptedOut(client, byMember);
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, deliveryId: a.id,
      provider, env: GATE_ON,
    });
    expect(provider.send).not.toHaveBeenCalled();
    expect(result.providerCalls).toBe(0);
    // A closed terminal unknown (#955 preserved); B never dispatched.
    expect(byMember().a.status).toBe("unknown");
    expect(byMember().a.no_further_attempt_reason).toMatch(/Unsubscribed/);
    expect(byMember().b).toMatchObject({ status: "queued", attempts: 0 });
    // Whole-send aggregation: B outstanding keeps the parent open.
    expect(result.counts).toMatchObject({
      total: 2, delivered: 0, queued: 1, unknown: 1, unknownClosed: 1,
    });
    expect(result.message).toMatch(/Sent 0 of 2/);
    expect(result.message).toMatch(/1 still queued/);
    const sendRow = client.state.publishing_newsletter_sends[0];
    expect(sendRow.status).not.toBe("completed");
    expect(sendRow.status).toBe("queued");
    expect(sendRow.detail).toMatch(/Sent 0 of 2/);
    expect(sendRow.detail).toMatch(/1 still queued/);
  });

  it("retry A (unknown, opted out) with B retryable unknown: parent NOT completed, B not dispatched", async () => {
    const { client, send, byMember } = await twoMemberSend();
    const a = makeAUnknownOptedOut(client, byMember);
    Object.assign(byMember().b, {
      status: "unknown", attempts: 1,
      claim_token: "crashed-dispatcher",
      claimed_at: "2026-12-28T00:00:00Z",
      claim_expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, deliveryId: a.id,
      provider, env: GATE_ON,
    });
    expect(provider.send).not.toHaveBeenCalled();
    expect(byMember().b).toMatchObject({ status: "unknown", attempts: 1 });
    expect(byMember().b.no_further_attempt_reason).toBeFalsy();
    expect(result.counts).toMatchObject({
      total: 2, queued: 0, unknown: 2, unknownClosed: 1,
    });
    expect(result.message).toMatch(/Sent 0 of 2/);
    expect(client.state.publishing_newsletter_sends[0].status).toBe("queued");
  });

  it("positive control: retry A with every sibling terminal completes the parent with full counts", async () => {
    const { client, send, byMember } = await twoMemberSend();
    const a = makeAUnknownOptedOut(client, byMember);
    Object.assign(byMember().b, {
      status: "delivered", attempts: 1, provider_message_id: "msg-b",
    });
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, deliveryId: a.id,
      provider, env: GATE_ON,
    });
    expect(provider.send).not.toHaveBeenCalled();
    expect(result.counts).toMatchObject({
      total: 2, delivered: 1, queued: 0, unknown: 1, unknownClosed: 1,
    });
    expect(result.message).toMatch(/Sent 1 of 2/);
    const sendRow = client.state.publishing_newsletter_sends[0];
    expect(sendRow.status).toBe("completed");
    expect(sendRow.detail).toMatch(/Sent 1 of 2/);
  });

  it("single retry success dispatches only that delivery; queued sibling keeps parent open", async () => {
    const { client, send, byMember } = await twoMemberSend();
    Object.assign(byMember().a, { status: "failed", attempts: 1 });
    const provider = { send: vi.fn(async () => ({ messageId: "msg-a" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id,
      deliveryId: byMember().a.id, provider, env: GATE_ON,
    });
    expect(provider.send).toHaveBeenCalledTimes(1);
    expect(provider.send.mock.calls[0][0].recipient).toBe("a@example.com");
    expect(byMember().a.status).toBe("delivered");
    expect(byMember().b).toMatchObject({ status: "queued", attempts: 0 });
    expect(result.counts).toMatchObject({
      total: 2, delivered: 1, queued: 1,
    });
    expect(result.message).toMatch(/Sent 1 of 2/);
    expect(result.message).toMatch(/1 still queued/);
    expect(client.state.publishing_newsletter_sends[0].status).toBe("queued");
  });

  it("missing sender on single retry: only retried row fails, queued sibling keeps parent open", async () => {
    const { client, send, byMember } = await twoMemberSend([]);
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id,
      deliveryId: byMember().a.id, provider, env: GATE_ON,
    });
    expect(provider.send).not.toHaveBeenCalled();
    expect(result.message).toMatch(/No active sender/);
    expect(byMember().a.status).toBe("failed");
    expect(byMember().b).toMatchObject({ status: "queued", attempts: 0 });
    expect(result.counts).toMatchObject({
      total: 2, failed: 1, queued: 1,
    });
    expect(client.state.publishing_newsletter_sends[0].status).toBe("queued");
  });

  it("missing sender positive control: all siblings terminal completes with full counts", async () => {
    const { client, send, byMember } = await twoMemberSend([]);
    Object.assign(byMember().b, {
      status: "delivered", attempts: 1, provider_message_id: "msg-b",
    });
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id,
      deliveryId: byMember().a.id, provider, env: GATE_ON,
    });
    expect(byMember().a.status).toBe("failed");
    expect(result.counts).toMatchObject({
      total: 2, delivered: 1, failed: 1, queued: 0,
    });
    expect(client.state.publishing_newsletter_sends[0].status)
      .toBe("completed");
  });

  it("actively claimed sibling preserves claim truth: parent not completed over an in-flight delivery", async () => {
    const { client, send, byMember } = await twoMemberSend();
    const a = makeAUnknownOptedOut(client, byMember);
    Object.assign(byMember().b, {
      status: "failed", attempts: 1,
      claim_token: "other-dispatcher",
      claimed_at: new Date().toISOString(),
      claim_expires_at: new Date(Date.now() + 600000).toISOString(),
    });
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, deliveryId: a.id,
      provider, env: GATE_ON,
    });
    expect(provider.send).not.toHaveBeenCalled();
    expect(byMember().b.claim_token).toBe("other-dispatcher");
    expect(result.counts).toMatchObject({
      total: 2, failed: 1, unknown: 1, unknownClosed: 1,
    });
    expect(client.state.publishing_newsletter_sends[0].status).toBe("queued");
  });
});

// ---- #970 fix-forward hazard (Dec 28 post-merge re-review) -------------
//
// Hazard I: the live-claim outstanding predicate also required
// attempts < MAX (3). But the handoff RPC increments attempts and
// stamps unknown BEFORE the provider call, so a sibling on its final
// allowed attempt sits at attempts=3 under a live foreign claim while
// its provider call is still in flight. A second dispatcher closing
// another row then saw no outstanding work and wrote the parent
// "completed" mid-send. A foreign live claim is in-flight truth even
// at the cap; only a SETTLED capped unknown -- no live claim, an
// expired claim, an explicit no-further-attempt closure, or this
// dispatch's own retained lease after its provider call settled --
// is terminal. No capped/closed row regains retry permission.

describe("negative control: #970 at-cap live-claim false-completion hazard", () => {
  it("hazard I: capped-attempts predicate excludes a live final-attempt claim", () => {
    const MAX = 3;
    const rows = [
      { id: "a", status: "unknown", attempts: 1, no_further_attempt_reason: "opted out" },
      // B handed off to attempt 3, provider promise still held,
      // unexpired foreign claim.
      { id: "b", status: "unknown", attempts: 3, claim_token: "other", claim_live: true },
    ];
    const isOutstanding = (row) => row.status === "queued"
      || (row.status === "unknown" && row.attempts < MAX
        && !row.no_further_attempt_reason)
      || (row.claim_live && ["queued", "failed", "unknown"].includes(row.status)
        && row.attempts < MAX && !row.no_further_attempt_reason);
    const parentStatus = rows.some(isOutstanding) ? "queued" : "completed";
    expect(parentStatus).toBe("completed"); // false: B is still sending
    expect(rows[1].claim_live).toBe(true);
  });
});

describe("shipped dispatcher closes the #970 hazard", () => {
  const GATE_ON = { FORGE_PUBLISHING_EMAIL_ENABLED: "true" };
  const SETTINGS = [{
    owner_id: OWNER, provider: "resend", sender_name: "FORGE",
    sender_email: "news@example.com", status: "active",
  }];

  async function twoMemberSend() {
    const members = [member("a"), member("b")];
    const client = makeClient({
      publishing_posts: [POST], publishing_members: members,
      rental_email_settings: SETTINGS,
    });
    const { send } = await queuedSend(client, members);
    const byMember = () => Object.fromEntries(client.state
      .publishing_newsletter_deliveries.map((row) => [row.member_id, row]));
    return { client, send, byMember };
  }

  // A: retryable unknown, now opted out -- retrying A closes it to
  // further attempts with zero provider calls (#955).
  function makeAUnknownOptedOut(client, byMember) {
    const a = byMember().a;
    Object.assign(a, {
      status: "unknown", attempts: 1,
      claim_token: "crashed-dispatcher",
      claimed_at: "2026-12-28T00:00:00Z",
      claim_expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    client.state.publishing_members.find((row) => row.id === "a")
      .unsubscribed_at = "2026-12-28T13:00:00Z";
    return a;
  }

  it("rendezvous: B held in provider on final attempt, A closes -- parent stays outstanding until B settles", async () => {
    const { client, send, byMember } = await twoMemberSend();
    const a = makeAUnknownOptedOut(client, byMember);
    // B: unknown at attempts=2, lease expired -- one attempt left.
    Object.assign(byMember().b, {
      status: "unknown", attempts: 2,
      claim_token: "crashed-dispatcher",
      claimed_at: "2026-12-28T00:00:00Z",
      claim_expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    let signalBEntered;
    let releaseB;
    const bEntered = new Promise((resolve) => { signalBEntered = resolve; });
    const bGate = new Promise((resolve) => { releaseB = resolve; });
    const provider = {
      send: vi.fn(async (message) => {
        if (message.recipient === "b@example.com") {
          signalBEntered();
          await bGate; // held inside the provider call
          return { messageId: "msg-b" };
        }
        return { messageId: "msg-other" };
      }),
    };
    // B's dispatcher wins the claim and hands off to attempt 3
    // (attempts incremented + unknown stamped BEFORE the provider
    // call), then pauses inside the provider promise.
    const bDispatch = dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id,
      deliveryId: byMember().b.id, provider, env: GATE_ON,
    });
    await bEntered;
    const bHeld = byMember().b;
    expect(bHeld).toMatchObject({ status: "unknown", attempts: 3 });
    expect(bHeld.claim_token).toBeTruthy();
    expect(new Date(bHeld.claim_expires_at).getTime())
      .toBeGreaterThan(Date.now());
    const bClaimToken = bHeld.claim_token;

    // Retry A: closes terminal with zero provider calls while B is
    // still actively sending on its final attempt.
    const aResult = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, deliveryId: a.id,
      provider, env: GATE_ON,
    });
    expect(provider.send).toHaveBeenCalledTimes(1);
    expect(provider.send.mock.calls[0][0].recipient).toBe("b@example.com");
    expect(aResult.providerCalls).toBe(0);
    expect(byMember().a.status).toBe("unknown");
    expect(byMember().a.no_further_attempt_reason).toMatch(/Unsubscribed/);
    expect(aResult.counts).toMatchObject({
      total: 2, delivered: 0, unknown: 2, unknownClosed: 1,
    });
    // The parent must NOT complete over B's live final attempt.
    const sendRow = client.state.publishing_newsletter_sends[0];
    expect(sendRow.status).not.toBe("completed");
    expect(sendRow.status).toBe("queued");
    expect(aResult.message).toMatch(/still being sent by another dispatch/);
    expect(byMember().b.claim_token).toBe(bClaimToken);

    // B settles delivered: now -- and only now -- the parent
    // completes, with whole-send counts.
    releaseB();
    const bResult = await bDispatch;
    expect(bResult.providerCalls).toBe(1);
    expect(byMember().b).toMatchObject({
      status: "delivered", attempts: 3, provider_message_id: "msg-b",
    });
    expect(byMember().b.claim_token).toBeNull();
    expect(bResult.counts).toMatchObject({
      total: 2, delivered: 1, unknown: 1, unknownClosed: 1,
    });
    expect(sendRow.status).toBe("completed");
  });

  it("control: settled capped unknown (expired claim) is terminal -- A closing completes the parent, no retry reopened", async () => {
    const { client, send, byMember } = await twoMemberSend();
    const a = makeAUnknownOptedOut(client, byMember);
    Object.assign(byMember().b, {
      status: "unknown", attempts: 3,
      claim_token: "settled-dispatcher",
      claimed_at: "2026-12-28T00:00:00Z",
      claim_expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, deliveryId: a.id,
      provider, env: GATE_ON,
    });
    expect(provider.send).not.toHaveBeenCalled();
    expect(byMember().b).toMatchObject({ status: "unknown", attempts: 3 });
    expect(result.counts).toMatchObject({
      total: 2, unknown: 2, unknownClosed: 1,
    });
    expect(client.state.publishing_newsletter_sends[0].status)
      .toBe("completed");
    // Genuine terminal-unknown wording, and B never regains a retry.
    const again = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id,
      deliveryId: byMember().b.id, provider, env: GATE_ON,
    });
    expect(provider.send).not.toHaveBeenCalled();
    expect(again.providerCalls).toBe(0);
    expect(again.message).toMatch(/remains unknown|remain unknown/);
  });

  it("control: own settled capped lease does not block completion (A closes, B errors on final attempt, same dispatch)", async () => {
    const { client, send, byMember } = await twoMemberSend();
    makeAUnknownOptedOut(client, byMember);
    Object.assign(byMember().b, {
      status: "unknown", attempts: 2,
      claim_token: "crashed-dispatcher",
      claimed_at: "2026-12-28T00:00:00Z",
      claim_expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    const provider = {
      send: vi.fn(async () => {
        throw new Error("connection lost after acceptance");
      }),
    };
    // Whole-send dispatch: A closes pre-claim (zero calls), B hands
    // off to attempt 3 and the provider errors -- B stays unknown
    // under THIS dispatch's retained live lease.
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, provider, env: GATE_ON,
    });
    expect(provider.send).toHaveBeenCalledTimes(1);
    expect(provider.send.mock.calls[0][0].recipient).toBe("b@example.com");
    const b = byMember().b;
    expect(b).toMatchObject({ status: "unknown", attempts: 3 });
    expect(b.claim_token).toBeTruthy();
    expect(new Date(b.claim_expires_at).getTime())
      .toBeGreaterThan(Date.now());
    expect(result.counts).toMatchObject({
      total: 2, unknown: 2, unknownClosed: 1,
    });
    // Settled: the provider call already returned, so our own
    // retained capped lease is terminal, not outstanding work.
    expect(client.state.publishing_newsletter_sends[0].status)
      .toBe("completed");
  });

  it("control: explicitly closed sibling is terminal -- A closing completes the parent, closed row never re-dispatched", async () => {
    const { client, send, byMember } = await twoMemberSend();
    const a = makeAUnknownOptedOut(client, byMember);
    Object.assign(byMember().b, {
      status: "unknown", attempts: 1,
      no_further_attempt_reason: "Unsubscribed — not emailed.",
      no_further_attempt_at: "2026-12-28T13:00:00Z",
      claim_token: null, claimed_at: null, claim_expires_at: null,
    });
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, deliveryId: a.id,
      provider, env: GATE_ON,
    });
    expect(provider.send).not.toHaveBeenCalled();
    expect(result.counts).toMatchObject({
      total: 2, unknown: 2, unknownClosed: 2,
    });
    expect(client.state.publishing_newsletter_sends[0].status)
      .toBe("completed");
  });

  it("foreign at-cap live claim reconciles a falsely completed parent back to queued on a no-work dispatch", async () => {
    const { client, send, byMember } = await twoMemberSend();
    const a = makeAUnknownOptedOut(client, byMember);
    Object.assign(a, {
      no_further_attempt_reason: "Unsubscribed — not emailed.",
      no_further_attempt_at: "2026-12-28T13:00:00Z",
      claim_token: null, claimed_at: null, claim_expires_at: null,
    });
    Object.assign(byMember().b, {
      status: "unknown", attempts: 3,
      claim_token: "other-dispatcher",
      claimed_at: new Date().toISOString(),
      claim_expires_at: new Date(Date.now() + 600000).toISOString(),
    });
    client.state.publishing_newsletter_sends[0].status = "completed";
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, deliveryId: a.id,
      provider, env: GATE_ON,
    });
    expect(provider.send).not.toHaveBeenCalled();
    expect(result.providerCalls).toBe(0);
    expect(result.message).toMatch(/still queued|being sent/);
    expect(client.state.publishing_newsletter_sends[0].status)
      .toBe("queued");
    expect(byMember().b.claim_token).toBe("other-dispatcher");
    // Once that foreign lease expires with B still capped unknown,
    // B is settled terminal: a no-work dispatch completes the
    // parent instead of stranding it queued, still zero calls.
    byMember().b.claim_expires_at =
      new Date(Date.now() - 1000).toISOString();
    const settled = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, deliveryId: a.id,
      provider, env: GATE_ON,
    });
    expect(provider.send).not.toHaveBeenCalled();
    expect(settled.message).toMatch(/remain unknown/);
    expect(client.state.publishing_newsletter_sends[0].status)
      .toBe("completed");
  });
});

// ---- #972 residual hazard (Dec 28 post-merge re-review) ----------------
//
// Hazard J: the aggregate completion decision and the write that
// persists it have no atomicity between them. Dispatcher A reads
// the full delivery set (B failed, unclaimed -- terminal for
// aggregation), computes "completed", and before that bare UPDATE
// lands, dispatcher B claims + hands off B (attempts to the cap,
// unknown, live claim) and enters the provider. A's stale
// "completed" then clobbers the parent over B's live claim. The
// #970 predicate was correct for every row it was given; the row
// set went stale between read and write. The shipped dispatcher
// must fence the aggregate write in the database
// (publishing_newsletter_finalize_send: parent + delivery row
// locks, outstanding re-evaluated at write time), re-read and
// re-decide status AND detail on conflict, and fail closed
// (parent queued) when the RPC is missing or conflicts persist.

describe("negative control: #972 residual unfenced completion write", () => {
  it("hazard J: stale computed completed clobbers a sibling claimed after the read", () => {
    const deliveries = [
      { id: "a", status: "unknown", no_further_attempt_reason: "opted out" },
      { id: "b", status: "failed", attempts: 2, claim_token: null },
    ];
    const parent = { status: "sending" };
    // A reads the full set and computes completion: B unclaimed
    // failed is terminal for aggregation.
    const snapshot = deliveries.map((row) => ({ ...row }));
    const computed = snapshot.some((row) => row.status === "queued"
      || (row.status === "unknown" && !row.no_further_attempt_reason)
      || row.claim_token) ? "queued" : "completed";
    expect(computed).toBe("completed");
    // B's Retry claims + hands off + enters the provider BEFORE
    // A's computed write lands.
    Object.assign(deliveries[1], {
      status: "unknown", attempts: 3, claim_token: "dispatcher-b",
    });
    // A's bare UPDATE lands anyway.
    parent.status = computed;
    expect(parent.status).toBe("completed"); // false: B is sending
    expect(deliveries[1].claim_token).toBe("dispatcher-b");
  });
});

describe("shipped dispatcher closes the #972 residual hazard", () => {
  const GATE_ON = { FORGE_PUBLISHING_EMAIL_ENABLED: "true" };
  const SETTINGS = [{
    owner_id: OWNER, provider: "resend", sender_name: "FORGE",
    sender_email: "news@example.com", status: "active",
  }];

  async function twoMemberSend(options = {}) {
    const members = [member("a"), member("b")];
    const client = makeClient({
      publishing_posts: [POST], publishing_members: members,
      rental_email_settings: SETTINGS,
    }, options);
    const { send } = await queuedSend(client, members);
    const byMember = () => Object.fromEntries(client.state
      .publishing_newsletter_deliveries.map((row) => [row.member_id, row]));
    return { client, send, byMember };
  }

  // A: retryable unknown, now opted out -- retrying A closes it
  // terminal with zero provider calls (#955).
  function makeAUnknownOptedOut(client, byMember) {
    const a = byMember().a;
    Object.assign(a, {
      status: "unknown", attempts: 1,
      claim_token: "crashed-dispatcher",
      claimed_at: "2026-12-28T00:00:00Z",
      claim_expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    client.state.publishing_members.find((row) => row.id === "a")
      .unsubscribed_at = "2026-12-28T13:00:00Z";
    return a;
  }

  it("rendezvous A-first: A's computed completed is held, B claims+hands off+enters provider, A cannot clobber", async () => {
    // Hold dispatcher A's first finalize write in flight -- the
    // exact gap the bare UPDATE used to lose.
    let signalAFinalize;
    let releaseAFinalize;
    const aFinalizeEntered = new Promise((resolve) => {
      signalAFinalize = resolve;
    });
    const aFinalizeGate = new Promise((resolve) => {
      releaseAFinalize = resolve;
    });
    let finalizeCalls = 0;
    const { client, send, byMember } = await twoMemberSend({
      // Fires on the finalize RPC (shipped) and on a bare
      // "completed" parent UPDATE (pre-fix tail), so this same
      // rendezvous fails against the old code: A's stale write
      // lands over B's live claim.
      beforeAggregateWrite: async () => {
        finalizeCalls += 1;
        if (finalizeCalls === 1) {
          signalAFinalize();
          await aFinalizeGate;
        }
      },
    });
    const a = makeAUnknownOptedOut(client, byMember);
    // B: failed at attempts=2, no live claim -- legally retryable,
    // terminal for aggregation until somebody claims it.
    Object.assign(byMember().b, {
      status: "failed", attempts: 2,
      claim_token: null, claimed_at: null, claim_expires_at: null,
    });
    let signalBEntered;
    let releaseB;
    const bEntered = new Promise((resolve) => { signalBEntered = resolve; });
    const bGate = new Promise((resolve) => { releaseB = resolve; });
    const provider = {
      send: vi.fn(async (message) => {
        if (message.recipient === "b@example.com") {
          signalBEntered();
          await bGate; // held inside the provider call
          return { messageId: "msg-b" };
        }
        return { messageId: "msg-other" };
      }),
    };
    // Dispatcher A retries A: closes terminal, reads the full set
    // (B still failed/unclaimed), computes "completed", and its
    // finalize write is held before it reaches the database.
    const aDispatch = dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, deliveryId: a.id,
      provider, env: GATE_ON,
    });
    await aFinalizeEntered;
    expect(byMember().a.no_further_attempt_reason).toMatch(/Unsubscribed/);
    const heldCall = client.rpcCalls.find(
      (call) => call.name === "publishing_newsletter_finalize_send");
    // Shipped code holds a finalize RPC computed "completed";
    // pre-fix code holds the bare UPDATE itself (no RPC call).
    if (heldCall) expect(heldCall.args.p_desired_status).toBe("completed");

    // Dispatcher B retries B in the gap: claims, hands off to
    // attempt 3 (unknown + live claim), enters the provider.
    const bDispatch = dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id,
      deliveryId: byMember().b.id, provider, env: GATE_ON,
    });
    await bEntered;
    const bHeld = byMember().b;
    expect(bHeld).toMatchObject({ status: "unknown", attempts: 3 });
    expect(bHeld.claim_token).toBeTruthy();
    expect(new Date(bHeld.claim_expires_at).getTime())
      .toBeGreaterThan(Date.now());
    const bClaimToken = bHeld.claim_token;

    // Release A's stale computed write. The fence must refuse it,
    // and A re-reads + re-decides queued with fresh wording.
    releaseAFinalize();
    const aResult = await aDispatch;
    expect(aResult.providerCalls).toBe(0);
    expect(provider.send).toHaveBeenCalledTimes(1);
    const sendRow = client.state.publishing_newsletter_sends[0];
    expect(sendRow.status).not.toBe("completed");
    expect(sendRow.status).toBe("queued");
    expect(aResult.counts).toMatchObject({
      total: 2, delivered: 0, unknown: 2, unknownClosed: 1,
    });
    expect(aResult.message).toMatch(/still being sent by another dispatch/);
    expect(sendRow.detail).toMatch(/still being sent by another dispatch/);
    expect(byMember().b.claim_token).toBe(bClaimToken);

    // B settles delivered: now -- and only now -- the parent
    // completes, with whole-send counts.
    releaseB();
    const bResult = await bDispatch;
    expect(bResult.providerCalls).toBe(1);
    expect(byMember().b).toMatchObject({
      status: "delivered", attempts: 3, provider_message_id: "msg-b",
    });
    expect(bResult.counts).toMatchObject({
      total: 2, delivered: 1, unknown: 1, unknownClosed: 1,
    });
    expect(sendRow.status).toBe("completed");
  });

  it.each([
    ["PGRST202", "Could not find the function "
      + "public.publishing_newsletter_finalize_send in the schema cache"],
    ["42883", "function public.publishing_newsletter_finalize_send"
      + "(text, text, text, text, timestamptz, timestamptz, text[]) "
      + "does not exist"],
  ])("finalize RPC missing (%s, migration unapplied): fail closed, parent untouched, never blind completed",
    async (code, message) => {
      const { client, send, byMember } = await twoMemberSend({
        finalizeRpcError: Object.assign(new Error(message), { code }),
      });
      const a = makeAUnknownOptedOut(client, byMember);
      Object.assign(byMember().b, {
        status: "delivered", attempts: 1, provider_message_id: "msg-b",
      });
      const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
      const result = await dispatchNewsletterSend({
        client, ownerId: OWNER, sendId: send.id, deliveryId: a.id,
        provider, env: GATE_ON,
      });
      expect(provider.send).not.toHaveBeenCalled();
      expect(result.counts).toMatchObject({
        total: 2, delivered: 1, unknown: 1, unknownClosed: 1,
      });
      // Every delivery is terminal, but completion cannot be
      // verified atomically without the RPC. #975 P1-A: the
      // fallback writes NOTHING -- no blind "completed", and no
      // unconditional queued + last-known detail that could
      // overwrite a sibling's newer detail. Parent is untouched
      // ("sending" from dispatch start, detail still null).
      const sendRow = client.state.publishing_newsletter_sends[0];
      expect(sendRow.status).toBe("sending");
      expect(sendRow.detail).toBeNull();
      expect(result.message).toMatch(/left as-is until its completion/);
    });

  it("persistent conflicts exhaust bounded retries and leave the parent queued", async () => {
    let flip = null;
    let flipCalls = 0;
    const { client, send, byMember } = await twoMemberSend({
      beforeRpc: async (name, _args, state) => {
        if (name !== "publishing_newsletter_finalize_send" || !flip) return;
        flipCalls += 1;
        if (flipCalls > 3) return; // fenced fallback read is stable
        // The delivery set changes under every snapshot: whatever
        // status was computed, reality at write time disagrees.
        const b = state.publishing_newsletter_deliveries
          .find((row) => row.member_id === "b");
        if (b.status === "failed") {
          Object.assign(b, { status: "queued", attempts: 2 });
        } else {
          Object.assign(b, {
            status: "failed", attempts: 2,
            claim_token: null, claimed_at: null, claim_expires_at: null,
          });
        }
      },
    });
    const a = makeAUnknownOptedOut(client, byMember);
    Object.assign(byMember().b, {
      status: "failed", attempts: 2,
      claim_token: null, claimed_at: null, claim_expires_at: null,
    });
    flip = true;
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, deliveryId: a.id,
      provider, env: GATE_ON,
    });
    expect(provider.send).not.toHaveBeenCalled();
    const finalizeCalls = client.rpcCalls.filter(
      (call) => call.name === "publishing_newsletter_finalize_send");
    expect(finalizeCalls).toHaveLength(4); // 3 bounded + 1 fenced fallback
    const sendRow = client.state.publishing_newsletter_sends[0];
    expect(sendRow.status).toBe("queued");
    expect(sendRow.detail).toMatch(/kept changing while completion/);
    expect(result.message).toMatch(/kept changing while completion/);
  });

  it("no-pending reconciliation rewrites stale detail with status (terminal set)", async () => {
    const { client, send, byMember } = await twoMemberSend();
    const a = makeAUnknownOptedOut(client, byMember);
    Object.assign(a, {
      no_further_attempt_reason: "Unsubscribed — not emailed.",
      no_further_attempt_at: "2026-12-28T13:00:00Z",
      claim_token: null, claimed_at: null, claim_expires_at: null,
    });
    // B settled capped unknown: terminal. Parent was left queued
    // with a stale in-flight detail.
    Object.assign(byMember().b, {
      status: "unknown", attempts: 3,
      claim_token: "settled-dispatcher",
      claimed_at: "2026-12-28T00:00:00Z",
      claim_expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    const sendRow = client.state.publishing_newsletter_sends[0];
    sendRow.status = "queued";
    sendRow.detail = "Sent 0 of 2. 1 email is still being sent "
      + "by another dispatch.";
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, deliveryId: a.id,
      provider, env: GATE_ON,
    });
    expect(provider.send).not.toHaveBeenCalled();
    expect(sendRow.status).toBe("completed");
    expect(sendRow.detail).toMatch(/Nothing left to send/);
    expect(sendRow.detail).toMatch(/remain unknown/);
    expect(sendRow.detail).not.toMatch(/still being sent/);
    expect(result.message).toBe(sendRow.detail);
  });

  it("no-pending reconciliation rewrites stale detail with status (false completion)", async () => {
    const { client, send, byMember } = await twoMemberSend();
    const a = makeAUnknownOptedOut(client, byMember);
    Object.assign(a, {
      no_further_attempt_reason: "Unsubscribed — not emailed.",
      no_further_attempt_at: "2026-12-28T13:00:00Z",
      claim_token: null, claimed_at: null, claim_expires_at: null,
    });
    Object.assign(byMember().b, {
      status: "unknown", attempts: 3,
      claim_token: "other-dispatcher",
      claimed_at: new Date().toISOString(),
      claim_expires_at: new Date(Date.now() + 600000).toISOString(),
    });
    const sendRow = client.state.publishing_newsletter_sends[0];
    sendRow.status = "completed";
    sendRow.detail = "Sent 1 of 2 (0 suppressed, 0 failed).";
    const provider = { send: vi.fn(async () => ({ messageId: "m1" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, deliveryId: a.id,
      provider, env: GATE_ON,
    });
    expect(provider.send).not.toHaveBeenCalled();
    expect(sendRow.status).toBe("queued");
    expect(sendRow.detail).toMatch(/still queued, awaiting/);
    expect(sendRow.detail).not.toMatch(/Sent 1 of 2/);
    expect(result.message).toBe(sendRow.detail);
    expect(byMember().b.claim_token).toBe("other-dispatcher");
  });
});

// Hazard K (#975 P1-A): same-Boolean stale detail. A computes a
// queued detail, B's finalize commits a newer queued detail, then
// A's write lands because the Boolean still matches -- detail and
// counts regress. Hazard L (#975 P1-B): reverse lock order. A
// Retry pauses between "set parent sending" and claiming its
// child; a sibling finalize completes the parent; the Retry then
// claims + hands off under a persisted "completed".
describe("negative control: #975 residual hazards", () => {
  it("hazard K: Boolean-only fence lets stale detail overwrite newer detail", () => {
    const parent = { status: "queued", detail: "Sent 0 of 3, 1 still queued." };
    const staleDetail = parent.detail; // A computed this from its read
    // B resolves delivered; B's finalize writes the newer detail
    // under the same queued Boolean (C still queued).
    parent.detail = "Sent 1 of 3, 1 still queued.";
    // A's Boolean-only conditioned write lands anyway.
    parent.detail = staleDetail;
    expect(parent.detail).toBe("Sent 0 of 3, 1 still queued."); // regressed
  });

  it("hazard L: late claim under a completed parent is never re-opened", () => {
    const parent = { status: "sending" };
    const child = { status: "failed", attempts: 2, claim_token: null };
    // Sibling finalize completes the parent in the pause.
    parent.status = "completed";
    // Paused Retry resumes: claim + handoff, parent untouched.
    Object.assign(child, { status: "unknown", attempts: 3, claim_token: "b" });
    expect(parent.status).toBe("completed"); // false: B is sending
    expect(child.claim_token).toBe("b");
  });
});

describe("shipped dispatcher closes the #975 residual hazards", () => {
  const GATE_ON = { FORGE_PUBLISHING_EMAIL_ENABLED: "true" };
  const SETTINGS = [{
    owner_id: OWNER, provider: "resend", sender_name: "FORGE",
    sender_email: "news@example.com", status: "active",
  }];

  async function sendWith(members, options = {}) {
    const client = makeClient({
      publishing_posts: [POST], publishing_members: members,
      rental_email_settings: SETTINGS,
    }, options);
    const { send } = await queuedSend(client, members);
    const byMember = () => Object.fromEntries(client.state
      .publishing_newsletter_deliveries.map((row) => [row.member_id, row]));
    return { client, send, byMember };
  }

  function makeAUnknownOptedOut(client, byMember) {
    const a = byMember().a;
    Object.assign(a, {
      status: "unknown", attempts: 1,
      claimed_at: "2026-12-28T00:00:00Z",
      claim_expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    a.claim_token = "a-old-token";
    client.state.publishing_members.find((row) => row.id === "a")
      .unsubscribed_at = "2026-12-28T13:00:00Z";
    return a;
  }

  it("rendezvous P1-A: same-Boolean stale detail refused, retry publishes newer counts", async () => {
    let signalHeld;
    let releaseHeld;
    const heldEntered = new Promise((resolve) => { signalHeld = resolve; });
    const heldGate = new Promise((resolve) => { releaseHeld = resolve; });
    let finalizeCalls = 0;
    const { client, send, byMember } = await sendWith(
      [member("a"), member("b"), member("c")], {
        beforeAggregateWrite: async () => {
          finalizeCalls += 1;
          if (finalizeCalls === 1) {
            signalHeld();
            await heldGate;
          }
        },
      });
    const a = makeAUnknownOptedOut(client, byMember);
    Object.assign(byMember().b, { status: "failed", attempts: 2 });
    byMember().b.claim_token = null;
    // C stays queued: outstanding throughout, so every finalize
    // here is queued->queued -- the Boolean never changes.
    const provider = { send: vi.fn(async () => ({ messageId: "m" })) };
    const aDispatch = dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, deliveryId: a.id,
      provider, env: GATE_ON,
    });
    await heldEntered;
    const heldCall = client.rpcCalls.find(
      (call) => call.name === "publishing_newsletter_finalize_send");
    expect(heldCall.args.p_desired_status).toBe("queued");
    expect(heldCall.args.p_detail).toMatch(/Sent 0 of 3/);
    expect(heldCall.args.p_expected_snapshot.deliveries
      .find((row) => row.id === byMember().b.id).status).toBe("failed");

    // Sibling B resolves delivered and its finalize commits the
    // newer queued detail while A's stale write is held.
    Object.assign(byMember().b, {
      status: "delivered", attempts: 3, provider_message_id: "msg-b",
    });
    const sendRow = client.state.publishing_newsletter_sends[0];
    Object.assign(sendRow, {
      status: "queued",
      detail: "Sent 1 of 3 (0 suppressed, 0 failed, 1 unknown, 1 still queued).",
      updated_at: new Date(Date.now() + 1000).toISOString(),
    });

    releaseHeld();
    const result = await aDispatch;
    expect(provider.send).not.toHaveBeenCalled();
    // A's stale "Sent 0 of 3" was refused on snapshot mismatch;
    // the retry re-read and published the newer counts.
    const calls = client.rpcCalls.filter(
      (call) => call.name === "publishing_newsletter_finalize_send");
    expect(calls).toHaveLength(2);
    expect(calls[1].args.p_expected_snapshot.deliveries
      .find((row) => row.id === byMember().b.id).status).toBe("delivered");
    expect(sendRow.status).toBe("queued");
    expect(sendRow.detail).toMatch(/Sent 1 of 3/);
    expect(sendRow.detail).not.toMatch(/Sent 0 of 3/);
    expect(result.counts).toMatchObject({
      total: 3, delivered: 1, queued: 1, unknown: 1, unknownClosed: 1,
    });
  });

  it("rendezvous P1-B: Retry paused before claim, sibling completes, late claim+handoff re-opens parent", async () => {
    let signalClaim;
    let releaseClaim;
    const claimEntered = new Promise((resolve) => { signalClaim = resolve; });
    const claimGate = new Promise((resolve) => { releaseClaim = resolve; });
    let claimCalls = 0;
    const { client, send, byMember } = await sendWith(
      [member("a"), member("b")], {
        beforeRpc: async (name) => {
          if (name !== "publishing_newsletter_claim_delivery") return;
          claimCalls += 1;
          if (claimCalls === 1) {
            signalClaim();
            await claimGate;
          }
        },
      });
    const a = makeAUnknownOptedOut(client, byMember);
    Object.assign(byMember().b, { status: "failed", attempts: 2 });
    byMember().b.claim_token = null;
    let signalProvider;
    let releaseProvider;
    const providerEntered = new Promise((resolve) => {
      signalProvider = resolve;
    });
    const providerGate = new Promise((resolve) => {
      releaseProvider = resolve;
    });
    const provider = {
      send: vi.fn(async (message) => {
        if (message.recipient === "b@example.com") {
          signalProvider();
          await providerGate;
          return { messageId: "msg-b" };
        }
        return { messageId: "msg-other" };
      }),
    };
    const sendRow = client.state.publishing_newsletter_sends[0];

    // Retry B: sets parent "sending", pauses before its claim.
    const bDispatch = dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id,
      deliveryId: byMember().b.id, provider, env: GATE_ON,
    });
    await claimEntered;
    expect(sendRow.status).toBe("sending");
    expect(byMember().b.claim_token).toBeNull();

    // Sibling A closes terminal; its finalize legitimately
    // completes the parent (B still failed/unclaimed).
    const aResult = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id, deliveryId: a.id,
      provider, env: GATE_ON,
    });
    expect(aResult.providerCalls).toBe(0);
    expect(sendRow.status).toBe("completed");

    // Paused Retry resumes: claim + handoff + live provider call.
    // The parent must be re-opened, never left "completed".
    releaseClaim();
    await providerEntered;
    expect(byMember().b).toMatchObject({ status: "unknown", attempts: 3 });
    expect(byMember().b.claim_token).toBeTruthy();
    expect(sendRow.status).toBe("sending");
    expect(sendRow.detail).toMatch(/marked completed/);

    releaseProvider();
    const bResult = await bDispatch;
    expect(bResult.providerCalls).toBe(1);
    expect(byMember().b).toMatchObject({
      status: "delivered", attempts: 3, provider_message_id: "msg-b",
    });
    expect(sendRow.status).toBe("completed");
    expect(bResult.counts).toMatchObject({
      total: 2, delivered: 1, unknown: 1, unknownClosed: 1,
    });
  });
});

// Hazard M (#977 residual): lease liveness resampled between
// detail build and snapshot serialization. Foreign capped B's
// lease expires in that gap; delivered code built "2 outstanding /
// already being sent" from B-live, serialized claim_live:false,
// and SQL accepted the stale detail because C queued kept the
// Boolean true. Fix: ONE liveness observation per aggregate
// attempt feeds detail, status, response and snapshot; expiry
// after that observation mismatches the DB-clock snapshot fence
// and the retry rebuilds from the expired observation.
describe("shipped dispatcher closes the #977 lease-liveness hazard", () => {
  const GATE_ON = { FORGE_PUBLISHING_EMAIL_ENABLED: "true" };
  const SETTINGS = [{
    owner_id: OWNER, provider: "resend", sender_name: "FORGE",
    sender_email: "news@example.com", status: "active",
  }];

  it("injected clock: capped foreign lease expiring between build and serialization retries, reports only the queued sibling", async () => {
    const T0 = Date.parse("2026-12-29T12:00:00.000Z");
    let ms = T0;
    // Each clock() read advances 1s: on delivered code B is live
    // for every build read and expired by the snapshotOf resample
    // (expiry T0+5.5s sits between them). beforeRpc then jumps
    // past expiry so the DB clock agrees the lease is dead.
    const clock = () => { ms += 1000; return new Date(ms); };
    const client = makeClient({
      publishing_posts: [POST],
      publishing_members: [member("a"), member("b"), member("c")],
      rental_email_settings: SETTINGS,
    }, {
      dbNow: () => ms,
      beforeRpc: (name) => {
        if (name === "publishing_newsletter_finalize_send"
          && ms < T0 + 60000) ms = T0 + 60000;
      },
    });
    const { send } = await queuedSend(client,
      [member("a"), member("b"), member("c")]);
    const byMember = () => Object.fromEntries(client.state
      .publishing_newsletter_deliveries.map((row) => [row.member_id, row]));
    Object.assign(byMember().a, { status: "delivered", attempts: 1 });
    Object.assign(byMember().b, {
      status: "unknown", attempts: 3,
      claim_expires_at: new Date(T0 + 5500).toISOString(),
    });
    byMember().b.claim_token = "foreign-dispatcher";
    // C stays queued: the one genuinely outstanding sibling.
    const provider = { send: vi.fn(async () => ({ messageId: "m" })) };
    const result = await dispatchNewsletterSend({
      client, ownerId: OWNER, sendId: send.id,
      deliveryId: byMember().b.id, provider, env: GATE_ON, clock,
    });
    expect(provider.send).not.toHaveBeenCalled();
    const calls = client.rpcCalls.filter(
      (call) => call.name === "publishing_newsletter_finalize_send");
    // First attempt refused (observed-live vs DB-expired), retry
    // rebuilt from the expired observation and applied.
    expect(calls).toHaveLength(2);
    const snapB = (call) => call.args.p_expected_snapshot.deliveries
      .find((row) => row.id === byMember().b.id);
    expect(snapB(calls[0]).claim_live).toBe(true);
    expect(snapB(calls[1]).claim_live).toBe(false);
    const sendRow = client.state.publishing_newsletter_sends[0];
    expect(sendRow.status).toBe("queued");
    expect(sendRow.detail).toMatch(/1 email in this send is still queued/);
    expect(sendRow.detail).not.toMatch(/2 emails/);
    expect(result.message).not.toMatch(/already being sent/);
    expect(result.message).toBe(sendRow.detail);
  });
});
