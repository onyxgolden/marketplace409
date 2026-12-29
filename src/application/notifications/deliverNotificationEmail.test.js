// Slice 2 email dispatch + payment_failed trigger, against an
// in-memory table double that honors eq filters and the atomic
// queue/outbox/claim/handoff RPC contracts (20261228110000
// create-or-repair by exact owner + dedupe_key; 20261228211000
// exact-event intent + delivery claim; 20261228242000 durable
// fenced handoff -> 'unknown', never auto-resent; the SQL itself is
// proven in notifications.migration.test.js). Provider is a double
// -- no test sends to a real person.
import { describe, expect, it, vi } from "vitest";
import {
  attemptEmailDelivery,
  dispatchEmailDelivery,
} from "./deliverNotificationEmail";
import { queuePaymentFailedNotification } from "./queuePaymentFailedNotification";

const OWNER = "user_1";
const SENDER = { senderName: "FORGE", senderEmail: "notices@example.com" };

function makeDb(seed = {}) {
  const state = {
    notification_subscribers: [],
    notifications: [],
    notification_preferences: [],
    notification_deliveries: [],
    notification_templates: [],
    payment_failed_notification_outbox: [],
    rental_email_settings: [
      { owner_id: OWNER, provider: "resend", sender_name: SENDER.senderName, sender_email: SENDER.senderEmail, status: "active" },
    ],
    ...Object.fromEntries(
      Object.entries(seed).map(([table, rows]) => [table, rows.map((row) => ({ ...row }))]),
    ),
  };
  function from(table) {
    const filters = [];
    let op = "select";
    let payload = null;
    const matched = () => state[table].filter(
      (row) => filters.every(([column, value]) => row[column] === value));
    let returning = false;
    const node = {
      select: () => { if (op === "update") returning = true; return node; },
      eq: (column, value) => { filters.push([column, value]); return node; },
      insert: (value) => { op = "insert"; payload = value; return node; },
      update: (value) => { op = "update"; payload = value; return node; },
      maybeSingle: async () => ({ data: matched()[0] || null, error: null }),
      then: (resolve, reject) => {
        let result;
        if (op === "insert") {
          const rows = Array.isArray(payload) ? payload : [payload];
          const duplicate = table === "notifications" && rows.some((row) => row.dedupe_key
            && state.notifications.some((other) =>
              other.owner_id === row.owner_id && other.dedupe_key === row.dedupe_key));
          if (duplicate) {
            result = { data: null, error: { code: "23505" } };
          } else {
            for (const row of rows) state[table].push({ ...row });
            result = { data: null, error: null };
          }
        } else if (op === "update") {
          const rows = matched();
          for (const row of rows) Object.assign(row, payload);
          result = { data: returning ? rows.map((row) => ({ ...row })) : null, error: null };
        } else {
          result = { data: matched(), error: null };
        }
        return Promise.resolve(result).then(resolve, reject);
      },
    };
    return node;
  }
  async function rpc(name, params) {
    if (name === "claim_notification_email_delivery") {
      // Atomic check-and-set, mirroring the SQL UPDATE.
      const row = state.notification_deliveries.find((entry) =>
        entry.owner_id === params.p_owner_id && entry.id === params.p_delivery_id);
      if (!row) return { data: { claimed: false, reason: "not_found", delivery: null }, error: null };
      const claimable = row.channel === "email"
        && ["queued", "failed"].includes(row.status)
        && !row.provider_handoff_at
        && (row.attempts || 0) < 3
        && (!row.claim_expires_at
          || new Date(row.claim_expires_at).getTime() <= Date.now());
      if (!claimable) {
        const reason = row.channel !== "email" ? "not_email"
          : row.status === "delivered" ? "already_delivered"
          : row.status === "suppressed" ? "suppressed"
          : row.status === "not_sent"
            || (row.status === "failed" && row.provider_handoff_at)
            ? "not_sent_terminal"
          : row.status === "unknown"
          && (!row.claim_expires_at
            || new Date(row.claim_expires_at).getTime() <= Date.now())
          ? "outcome_unknown"
          : (row.attempts || 0) >= 3 ? "capped" : "claim_held";
        return { data: { claimed: false, reason, boundary_version: 3, delivery: { ...row } }, error: null };
      }
      row.claim_token = params.p_claim_token;
      row.claim_expires_at = new Date(
        Date.now() + params.p_ttl_seconds * 1000).toISOString();
      return { data: { claimed: true, reason: null, boundary_version: 3, delivery: { ...row } }, error: null };
    }
    if (name === "begin_notification_email_handoff") {
      // Atomic conditional update, mirroring the SQL: token match +
      // unexpired lease at this instant, attempt counted, 'unknown'
      // persisted, one handoff per claim token.
      const row = state.notification_deliveries.find((entry) =>
        entry.owner_id === params.p_owner_id && entry.id === params.p_delivery_id);
      if (!row) return { data: { begun: false, reason: "not_found", delivery: null }, error: null };
      const begun = row.channel === "email"
        && ["queued", "failed"].includes(row.status)
        && (row.attempts || 0) < 3
        && row.claim_token === params.p_claim_token
        && row.claim_expires_at
        && new Date(row.claim_expires_at).getTime() > Date.now()
        && row.provider_handoff_token !== params.p_claim_token;
      if (!begun) {
        const reason = row.status === "not_sent"
          || (row.status === "failed" && row.provider_handoff_at)
          ? "not_sent_terminal"
          : row.status === "unknown" ? "outcome_unknown"
          : row.status === "delivered" ? "already_delivered"
          : row.status === "suppressed" ? "suppressed"
          : (row.attempts || 0) >= 3 ? "capped" : "claim_lost";
        return { data: { begun: false, reason, delivery: { ...row } }, error: null };
      }
      row.status = "unknown";
      row.attempts = (row.attempts || 0) + 1;
      row.attempted_at = new Date().toISOString();
      row.provider_handoff_at = row.attempted_at;
      row.provider_handoff_token = params.p_claim_token;
      row.claim_expires_at = new Date(
        Date.now() + params.p_ttl_seconds * 1000).toISOString();
      row.detail = "Handed to the email provider; the outcome is not confirmed yet.";
      return { data: { begun: true, reason: null, delivery: { ...row } }, error: null };
    }

    if (name === "confirm_notification_email_handoff") {
      const row = state.notification_deliveries.find((entry) =>
        entry.owner_id === params.p_owner_id && entry.id === params.p_delivery_id);
      if (!row) return { data: { confirmed: false, reason: "not_found", delivery: null }, error: null };
      const confirmed = row.channel === "email" && row.status === "unknown"
        && row.claim_token === params.p_claim_token
        && row.provider_handoff_token === params.p_claim_token
        && row.claim_expires_at
        && new Date(row.claim_expires_at).getTime() > Date.now();
      if (!confirmed) {
        const reason = row.status === "not_sent"
          || (row.status === "failed" && row.provider_handoff_at)
          ? "not_sent_terminal"
          : row.status === "unknown" && row.claim_token !== params.p_claim_token
            ? "outcome_unknown" : "claim_lost";
        return { data: { confirmed: false, reason, delivery: { ...row } }, error: null };
      }
      return { data: { confirmed: true, reason: null, delivery: { ...row } }, error: null };
    }
    if (name === "record_notification_email_outcome") {
      // Validated transitions mirroring 20261228251000.
      const row = state.notification_deliveries.find((entry) =>
        entry.owner_id === params.p_owner_id && entry.id === params.p_delivery_id);
      if (!row) return { data: { recorded: false, reason: "not_found", delivery: null }, error: null };
      const preHandoff = ["queued", "failed"].includes(row.status)
        && !row.provider_handoff_at && !params.p_provider_message_id
        && ((params.p_status === "suppressed" && params.p_attempts === (row.attempts || 0))
          || (params.p_status === "failed" && params.p_attempts === (row.attempts || 0) + 1
            && params.p_attempts <= 3)
          || (params.p_status === row.status && params.p_attempts === (row.attempts || 0)));
      const postHandoff = row.status === "unknown"
        && row.provider_handoff_token === params.p_claim_token
        && params.p_attempts === (row.attempts || 0)
        && (params.p_status === "delivered"
          || (params.p_status === "unknown" && !params.p_provider_message_id));
      if (row.claim_token !== params.p_claim_token || !(preHandoff || postHandoff)) {
        const reason = row.status === "not_sent"
          || (row.status === "failed" && row.provider_handoff_at)
          ? "not_sent_terminal"
          : row.claim_token !== params.p_claim_token ? "claim_lost" : "invalid_transition";
        return { data: { recorded: false, reason, delivery: { ...row } }, error: null };
      }
      row.status = params.p_status;
      row.detail = params.p_detail;
      row.attempts = params.p_attempts;
      if (params.p_status === "delivered") {
        row.provider_message_id = params.p_provider_message_id;
      }
      row.attempted_at = params.p_attempted_at;
      row.claim_token = null;
      row.claim_expires_at = null;
      return { data: { recorded: true, reason: null, delivery: { ...row } }, error: null };
    }
    if (name === "resolve_notification_email_outcome_unknown") {
      const row = state.notification_deliveries.find((entry) =>
        entry.owner_id === params.p_owner_id && entry.id === params.p_delivery_id);
      if (!row) return { data: { resolved: false, reason: "not_found", delivery: null }, error: null };
      if (!params.p_evidence || !String(params.p_evidence).trim()) {
        return { data: null, error: { code: "P0001" } };
      }
      if (row.status !== "unknown") {
        return { data: { resolved: false, reason: "not_unknown", delivery: { ...row } }, error: null };
      }
      if (row.claim_expires_at && new Date(row.claim_expires_at).getTime() > Date.now()) {
        return { data: { resolved: false, reason: "claim_held", delivery: { ...row } }, error: null };
      }
      row.status = params.p_resolution === "delivered" ? "delivered" : "not_sent";
      row.resolution_evidence = params.p_evidence;
      row.resolved_at = new Date().toISOString();
      row.resolved_by = "service_role";
      row.claim_token = null;
      row.claim_expires_at = null;
      return { data: { resolved: true, reason: null, delivery: { ...row } }, error: null };
    }
    if (name === "record_payment_failed_notification_intent") {
      let row = state.payment_failed_notification_outbox.find((entry) =>
        entry.owner_id === params.p_owner_id
        && entry.provider_event_id === params.p_provider_event_id);
      const created = !row;
      if (created) {
        row = {
          owner_id: params.p_owner_id,
          provider_event_id: params.p_provider_event_id,
          title: params.p_title, body: params.p_body,
          link_path: params.p_link_path, status: "pending",
        };
        state.payment_failed_notification_outbox.push(row);
      }
      return { data: { created, status: row.status }, error: null };
    }
    if (name === "complete_payment_failed_notification_outbox") {
      const row = state.payment_failed_notification_outbox.find((entry) =>
        entry.owner_id === params.p_owner_id
        && entry.provider_event_id === params.p_provider_event_id
        && entry.status === "pending");
      if (row) row.status = "completed";
      return { data: { completed: Boolean(row) }, error: null };
    }
    if (name !== "queue_payment_failed_notification") {
      return { data: null, error: { code: "PGRST202" } };
    }
    const sub = state.notification_subscribers.find((row) =>
      row.owner_id === params.p_owner_id && row.id === params.p_subscriber_id
      && row.kind === "owner");
    if (!sub) return { data: null, error: { code: "P0001" } };
    let notification = state.notifications.find((row) =>
      row.owner_id === params.p_owner_id && row.dedupe_key === params.p_dedupe_key);
    const created = !notification;
    if (created) {
      notification = {
        owner_id: params.p_owner_id, id: `notification_${params.p_dedupe_key}`,
        subscriber_id: params.p_subscriber_id, category: "payment_failed",
        title: params.p_title, body: params.p_body, link_path: params.p_link_path,
        dedupe_key: params.p_dedupe_key, read_at: null,
        created_at: params.p_now, updated_at: params.p_now,
      };
      state.notifications.push(notification);
    }
    let inserted = 0;
    for (const channel of ["in_app", "email"]) {
      if (state.notification_deliveries.some((row) =>
        row.notification_id === notification.id && row.channel === channel)) continue;
      const pref = state.notification_preferences.find((row) =>
        row.subscriber_id === params.p_subscriber_id
        && row.category === "payment_failed" && row.channel === channel);
      const suppressed = pref && pref.enabled === false;
      state.notification_deliveries.push({
        owner_id: params.p_owner_id,
        id: `notification_delivery_${notification.id}_${channel}`,
        notification_id: notification.id, channel,
        status: suppressed ? "suppressed" : channel === "in_app" ? "delivered" : "queued",
        detail: suppressed ? "Suppressed by preferences." : "Planned.",
        attempts: 0, provider_message_id: null,
        attempted_at: channel === "in_app" && !suppressed ? params.p_now : null,
        created_at: params.p_now,
      });
      inserted += 1;
    }
    return {
      data: {
        notification_id: notification.id, created,
        repaired: !created && inserted > 0,
        deliveries: state.notification_deliveries
          .filter((row) => row.notification_id === notification.id)
          .map((row) => ({ ...row })),
      },
      error: null,
    };
  }
  return { db: { from, rpc }, state };
}

const notification = {
  owner_id: OWNER, id: "n_1", subscriber_id: "sub_owner",
  category: "payment_failed", title: "Payment failed: $1600.00",
  body: "A $1600.00 payment failed.", link_path: "/forge/rental",
};
const subscriber = {
  owner_id: OWNER, id: "sub_owner", display_name: "Jason",
  kind: "owner", email: "jason@example.com",
};
const emailRow = (overrides = {}) => ({
  owner_id: OWNER, id: "d_1", notification_id: "n_1", channel: "email",
  status: "queued", detail: "Queued for email delivery.",
  attempts: 0, attempted_at: null, created_at: "2026-12-25T15:00:00Z",
  ...overrides,
});

describe("attemptEmailDelivery", () => {
  it("delivers via the provider double and records the message id", async () => {
    const { db, state } = makeDb({ notification_deliveries: [emailRow()] });
    const send = vi.fn(async () => ({ messageId: "msg_123" }));
    const outcome = await attemptEmailDelivery(db, {
      ownerId: OWNER, notification, subscriber,
      delivery: emailRow(), provider: { send }, sender: SENDER,
      nowIso: "2026-12-25T16:00:00Z",
    });
    expect(outcome.status).toBe("delivered");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      recipient: "jason@example.com",
      subject: "Payment failed: $1600.00",
      bodyText: "A $1600.00 payment failed.",
    }));
    expect(state.notification_deliveries[0]).toMatchObject({
      status: "delivered", attempts: 1, provider_message_id: "msg_123",
      attempted_at: "2026-12-25T16:00:00Z",
    });
  });

  it("preference opt-out at send time suppresses without calling the provider", async () => {
    const { db, state } = makeDb({ notification_deliveries: [emailRow()] });
    const send = vi.fn(async () => ({ messageId: "msg_x" }));
    const outcome = await attemptEmailDelivery(db, {
      ownerId: OWNER, notification, subscriber,
      delivery: emailRow(),
      preferences: [{ category: "payment_failed", channel: "email", enabled: false }],
      provider: { send }, sender: SENDER,
    });
    expect(outcome.status).toBe("suppressed");
    expect(send).not.toHaveBeenCalled();
    expect(state.notification_deliveries[0]).toMatchObject({
      status: "suppressed", attempts: 0,
    });
    expect(state.notification_deliveries[0].detail).toContain("Nothing was sent");
  });

  it("provider error after handoff stays unknown (acceptance not disproved), attempt counted at handoff, never auto-resent (#958)", async () => {
    const { db, state } = makeDb({ notification_deliveries: [emailRow()] });
    let atProviderCall = null;
    const send = vi.fn(async () => {
      // The durable handoff must already be persisted BEFORE the
      // provider is invoked.
      atProviderCall = { ...state.notification_deliveries[0] };
      throw new Error("Resend rejected email delivery (422).");
    });
    const outcome = await attemptEmailDelivery(db, {
      ownerId: OWNER, notification, subscriber,
      delivery: emailRow(), provider: { send }, sender: SENDER,
    });
    expect(atProviderCall).toMatchObject({ status: "unknown", attempts: 1 });
    expect(atProviderCall.provider_handoff_at).toBeTruthy();
    expect(outcome.status).toBe("unknown");
    expect(state.notification_deliveries[0]).toMatchObject({
      status: "unknown", attempts: 1, claim_token: null, claim_expires_at: null,
    });
    expect(state.notification_deliveries[0].detail).toContain("422");
    expect(state.notification_deliveries[0].detail).toContain("not be sent again automatically");

    // Expiry/reclaim must not repeat the handoff.
    const again = await attemptEmailDelivery(db, {
      ownerId: OWNER, notification, subscriber,
      delivery: { ...state.notification_deliveries[0] },
      provider: { send }, sender: SENDER,
    });
    expect(again).toMatchObject({ status: "skipped", reason: "outcome_unknown", attempts: 1 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("retry bound: known pre-handoff failures cap at 3 and a fourth attempt never sends", async () => {
    const { db, state } = makeDb({
      notification_deliveries: [emailRow({ status: "failed", attempts: 2 })],
    });
    const send = vi.fn(async () => ({ messageId: "msg_x" }));
    // No sender is a KNOWN not-sent failure: counted, retryable
    // until the cap, provider never called.
    const third = await attemptEmailDelivery(db, {
      ownerId: OWNER, notification, subscriber,
      delivery: { ...state.notification_deliveries[0] },
      provider: { send }, sender: null,
    });
    expect(third).toMatchObject({ status: "failed", attempts: 3 });
    expect(third.detail).toContain("Retry limit reached (3 attempts)");

    const fourth = await attemptEmailDelivery(db, {
      ownerId: OWNER, notification, subscriber,
      delivery: { ...state.notification_deliveries[0] },
      provider: { send }, sender: SENDER,
    });
    expect(fourth).toMatchObject({ status: "failed", capped: true, attempts: 3 });
    expect(send).not.toHaveBeenCalled();
  });

  it("handoff at the cap edge: attempt 3 handed off once, unknown, never repeated (#958)", async () => {
    const { db, state } = makeDb({
      notification_deliveries: [emailRow({ status: "failed", attempts: 2 })],
    });
    const send = vi.fn(async () => { throw new Error("connection reset"); });
    const third = await attemptEmailDelivery(db, {
      ownerId: OWNER, notification, subscriber,
      delivery: { ...state.notification_deliveries[0] },
      provider: { send }, sender: SENDER,
    });
    expect(third).toMatchObject({ status: "unknown", attempts: 3 });
    const fourth = await attemptEmailDelivery(db, {
      ownerId: OWNER, notification, subscriber,
      delivery: { ...state.notification_deliveries[0] },
      provider: { send }, sender: SENDER,
    });
    expect(fourth).toMatchObject({ status: "skipped", reason: "outcome_unknown", attempts: 3 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("missing subscriber email fails loud without calling the provider", async () => {
    const { db, state } = makeDb({ notification_deliveries: [emailRow()] });
    const send = vi.fn(async () => ({ messageId: "msg_x" }));
    const outcome = await attemptEmailDelivery(db, {
      ownerId: OWNER, notification,
      subscriber: { ...subscriber, email: null },
      delivery: emailRow(), provider: { send }, sender: SENDER,
    });
    expect(outcome.status).toBe("failed");
    expect(send).not.toHaveBeenCalled();
    expect(state.notification_deliveries[0].detail).toContain("no email address");
  });

  it("concurrent attempts on one row invoke the provider exactly once (delivery claim, #939)", async () => {
    const { db, state } = makeDb({ notification_deliveries: [emailRow()] });
    let releaseSend;
    const send = vi.fn(() => new Promise((resolve) => {
      releaseSend = () => resolve({ messageId: "msg_race" });
    }));
    const attempt = () => attemptEmailDelivery(db, {
      ownerId: OWNER, notification, subscriber,
      delivery: emailRow(), provider: { send }, sender: SENDER,
    });
    const first = attempt();
    // Let the first attempt win the claim and reach the provider.
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const second = await attempt();
    expect(second).toMatchObject({ status: "skipped", reason: "claim_held" });
    expect(send).toHaveBeenCalledTimes(1);
    releaseSend();
    expect((await first).status).toBe("delivered");
    expect(state.notification_deliveries[0]).toMatchObject({
      status: "delivered", attempts: 1,
      claim_token: null, claim_expires_at: null,
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a live claim held by another attempt blocks dispatch; an expired claim is reclaimable", async () => {
    const held = emailRow({
      claim_token: "other-token",
      claim_expires_at: new Date(Date.now() + 600000).toISOString(),
    });
    const { db, state } = makeDb({ notification_deliveries: [held] });
    const send = vi.fn(async () => ({ messageId: "msg_x" }));
    const blocked = await attemptEmailDelivery(db, {
      ownerId: OWNER, notification, subscriber,
      delivery: emailRow(), provider: { send }, sender: SENDER,
    });
    expect(blocked).toMatchObject({ status: "skipped", reason: "claim_held" });
    expect(send).not.toHaveBeenCalled();

    state.notification_deliveries[0].claim_expires_at =
      new Date(Date.now() - 1000).toISOString();
    const reclaimed = await attemptEmailDelivery(db, {
      ownerId: OWNER, notification, subscriber,
      delivery: emailRow(), provider: { send }, sender: SENDER,
    });
    expect(reclaimed.status).toBe("delivered");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("outcome write is token-fenced: a claim lost mid-send throws instead of overwriting", async () => {
    const { db, state } = makeDb({ notification_deliveries: [emailRow()] });
    const send = vi.fn(async () => {
      // Claim expired and was reclaimed while the provider call ran.
      state.notification_deliveries[0].claim_token = "new-holder";
      state.notification_deliveries[0].claim_expires_at =
        new Date(Date.now() + 600000).toISOString();
      return { messageId: "msg_late" };
    });
    await expect(attemptEmailDelivery(db, {
      ownerId: OWNER, notification, subscriber,
      delivery: emailRow(), provider: { send }, sender: SENDER,
    })).rejects.toMatchObject({ code: "claim_lost" });
    // The new holder's claim is untouched and no delivered outcome
    // was recorded -- but the handoff was already durable: counted
    // attempt, 'unknown', so expiry/reclaim can never resend it
    // even though the provider accepted and the write was lost.
    expect(state.notification_deliveries[0]).toMatchObject({
      status: "unknown", attempts: 1, claim_token: "new-holder",
    });
    state.notification_deliveries[0].claim_expires_at =
      new Date(Date.now() - 1000).toISOString();
    const reclaim = await attemptEmailDelivery(db, {
      ownerId: OWNER, notification, subscriber,
      delivery: { ...state.notification_deliveries[0] },
      provider: { send }, sender: SENDER,
    });
    expect(reclaim).toMatchObject({ status: "skipped", reason: "outcome_unknown" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("stale owner before handoff: lease lapsed during reads, provider never called (#958)", async () => {
    const { db, state } = makeDb({ notification_deliveries: [emailRow()] });
    const send = vi.fn(async () => ({ messageId: "msg_x" }));
    // Expire the claim between claim and handoff (slow sender read /
    // resumed worker): the last-moment handoff check must refuse.
    const staleDb = {
      from: db.from,
      rpc: async (name, params) => {
        if (name === "begin_notification_email_handoff") {
          state.notification_deliveries[0].claim_expires_at =
            new Date(Date.now() - 1000).toISOString();
        }
        return db.rpc(name, params);
      },
    };
    const outcome = await attemptEmailDelivery(staleDb, {
      ownerId: OWNER, notification, subscriber,
      delivery: emailRow(), provider: { send }, sender: SENDER,
    });
    expect(outcome).toMatchObject({ status: "skipped", reason: "claim_lost", attempts: 0 });
    expect(send).not.toHaveBeenCalled();
    expect(state.notification_deliveries[0]).toMatchObject({
      status: "queued", attempts: 0,
    });
    expect(state.notification_deliveries[0].provider_handoff_at).toBeFalsy();
  });

  it("pre-handoff-migration (handoff RPC missing) fails closed: claim released, provider never called (#958)", async () => {
    const { db, state } = makeDb({ notification_deliveries: [emailRow()] });
    const noHandoffDb = {
      from: db.from,
      rpc: async (name, params) => (name === "begin_notification_email_handoff"
        ? { data: null, error: { code: "PGRST202" } }
        : db.rpc(name, params)),
    };
    const send = vi.fn(async () => ({ messageId: "msg_x" }));
    const outcome = await attemptEmailDelivery(noHandoffDb, {
      ownerId: OWNER, notification, subscriber,
      delivery: emailRow(), provider: { send }, sender: SENDER,
    });
    expect(outcome).toMatchObject({ status: "skipped", reason: "not_applied", attempts: 0 });
    expect(send).not.toHaveBeenCalled();
    expect(state.notification_deliveries[0]).toMatchObject({
      status: "queued", attempts: 0, claim_token: null, claim_expires_at: null,
    });
  });

  it("pre-migration (claim RPC missing) fails closed: skipped, provider never called", async () => {
    const { db, state } = makeDb({ notification_deliveries: [emailRow()] });
    const noClaimDb = {
      from: db.from,
      rpc: async () => ({ data: null, error: { code: "PGRST202" } }),
    };
    const send = vi.fn(async () => ({ messageId: "msg_x" }));
    const outcome = await attemptEmailDelivery(noClaimDb, {
      ownerId: OWNER, notification, subscriber,
      delivery: emailRow(), provider: { send }, sender: SENDER,
    });
    expect(outcome).toMatchObject({ status: "skipped", reason: "not_applied" });
    expect(send).not.toHaveBeenCalled();
    expect(state.notification_deliveries[0].status).toBe("queued");
  });

  it("dispatch loads the category template and renders placeholders", async () => {
    const { db, state } = makeDb({
      notifications: [notification],
      notification_subscribers: [subscriber],
      notification_deliveries: [emailRow()],
      notification_templates: [{
        owner_id: OWNER, id: "t_1", category: "payment_failed",
        subject: "Heads up {{subscriber_name}}: {{title}}",
        body: "{{body}} ({{category}})",
      }],
    });
    const send = vi.fn(async () => ({ messageId: "msg_t" }));
    const outcome = await dispatchEmailDelivery(db, {
      ownerId: OWNER, delivery: emailRow(), provider: { send },
    });
    expect(outcome.status).toBe("delivered");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      senderEmail: SENDER.senderEmail,
      subject: "Heads up Jason: Payment failed: $1600.00",
      bodyText: "A $1600.00 payment failed. (Payment failed)",
    }));
    expect(state.notification_deliveries[0].status).toBe("delivered");
  });
});

describe("queuePaymentFailedNotification trigger", () => {
  const env = { FORGE_NOTIFICATIONS_EMAIL_ENABLED: "true" };

  it("gate off is a no-op: nothing queued, nothing sent", async () => {
    const { db, state } = makeDb({ notification_subscribers: [subscriber] });
    const send = vi.fn(async () => ({ messageId: "msg_x" }));
    const result = await queuePaymentFailedNotification(db, {
      ownerId: OWNER, providerEventId: "evt_1", amountCents: 160000,
      provider: { send }, env: {},
    });
    expect(result).toEqual({ queued: 0, skipped: "email_sending_disabled" });
    expect(state.notifications).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("creates inbox + email for owner subscribers and dispatches", async () => {
    const { db, state } = makeDb({
      notification_subscribers: [
        subscriber,
        { owner_id: OWNER, id: "sub_tenant", display_name: "Sam", kind: "tenant", email: "sam@example.com" },
      ],
    });
    const send = vi.fn(async () => ({ messageId: "msg_9" }));
    const result = await queuePaymentFailedNotification(db, {
      ownerId: OWNER, providerEventId: "evt_1", amountCents: 160000,
      failureCode: "card_declined", provider: { send }, env,
      nowIso: "2026-12-25T16:00:00Z",
    });
    expect(result).toEqual({ queued: 1, duplicates: 0, repaired: 0, failures: 0, outboxPending: false });
    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0]).toMatchObject({
      category: "payment_failed",
      title: "Payment failed: $1600.00",
      dedupe_key: "payment_failed:evt_1:sub_owner",
    });
    expect(state.notification_deliveries.map((row) => [row.channel, row.status]))
      .toEqual([["in_app", "delivered"], ["email", "delivered"]]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("same event twice = one notification (dedupe key)", async () => {
    const { db, state } = makeDb({ notification_subscribers: [subscriber] });
    const send = vi.fn(async () => ({ messageId: "msg_9" }));
    const args = {
      ownerId: OWNER, providerEventId: "evt_dup", amountCents: 50000,
      provider: { send }, env,
    };
    const first = await queuePaymentFailedNotification(db, args);
    const second = await queuePaymentFailedNotification(db, args);
    expect(first).toEqual({ queued: 1, duplicates: 0, repaired: 0, failures: 0, outboxPending: false });
    expect(second).toEqual({ queued: 0, duplicates: 1, repaired: 0, failures: 0, outboxPending: false });
    expect(state.notifications).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("preference opt-out suppresses the trigger email; inbox still lands", async () => {
    const { db, state } = makeDb({
      notification_subscribers: [subscriber],
      notification_preferences: [{
        owner_id: OWNER, id: "pref_1", subscriber_id: "sub_owner",
        category: "payment_failed", channel: "email", enabled: false,
      }],
    });
    const send = vi.fn(async () => ({ messageId: "msg_x" }));
    const result = await queuePaymentFailedNotification(db, {
      ownerId: OWNER, providerEventId: "evt_2", amountCents: 10000,
      provider: { send }, env,
    });
    expect(result.queued).toBe(1);
    expect(send).not.toHaveBeenCalled();
    expect(state.notification_deliveries.map((row) => [row.channel, row.status]))
      .toEqual([["in_app", "delivered"], ["email", "suppressed"]]);
  });

  it("no owner subscriber recorded: no-ops, never invents a recipient, never throws", async () => {
    const { db, state } = makeDb();
    const result = await queuePaymentFailedNotification(db, {
      ownerId: OWNER, providerEventId: "evt_3", amountCents: 10000,
      provider: { send: vi.fn() }, env,
    });
    expect(result).toEqual({ queued: 0, skipped: "no_owner_subscriber", outboxPending: true });
    expect(state.notifications).toHaveLength(0);
  });
});

describe("rendezvous: held after handoff (#966)", () => {
  it("lease expires while held, not_sent resolved terminal, resumed worker never calls provider, no second attempt", async () => {
    const { db, state } = makeDb({ notification_deliveries: [emailRow()] });
    const send = vi.fn(async () => ({ messageId: "msg_late" }));
    // Hold the worker after the durable handoff reply, before the
    // provider call -- the exact #966 rendezvous.
    let releaseHold;
    let signalHeld;
    const held = new Promise((resolve) => { signalHeld = resolve; });
    const gate = new Promise((resolve) => { releaseHold = resolve; });
    const heldDb = {
      from: db.from,
      rpc: async (name, params) => {
        const result = await db.rpc(name, params);
        if (name === "begin_notification_email_handoff" && result.data?.begun) {
          signalHeld();
          await gate;
        }
        return result;
      },
    };
    const attempt = attemptEmailDelivery(heldDb, {
      ownerId: OWNER, notification, subscriber,
      delivery: emailRow(), provider: { send }, sender: SENDER,
    });
    await held;
    // Handoff persisted unknown, attempt counted, provider not called.
    expect(state.notification_deliveries[0]).toMatchObject({
      status: "unknown", attempts: 1,
    });
    expect(send).not.toHaveBeenCalled();
    // Renewed lease expires while the worker is held: expiry is not
    // proof it cannot resume.
    state.notification_deliveries[0].claim_expires_at =
      new Date(Date.now() - 1000).toISOString();
    // Provider reports no send (worker has not called yet); a person
    // resolves not_sent with evidence. Terminal/quarantined.
    const resolved = await db.rpc("resolve_notification_email_outcome_unknown", {
      p_owner_id: OWNER, p_delivery_id: "d_1", p_resolution: "not_sent",
      p_provider_message_id: null,
      p_evidence: "Provider lookup: no message for this delivery.",
    });
    expect(resolved.data.resolved).toBe(true);
    expect(state.notification_deliveries[0].status).toBe("not_sent");
    // No new attempt may claim the row.
    const secondSend = vi.fn(async () => ({ messageId: "msg_second" }));
    const second = await attemptEmailDelivery(db, {
      ownerId: OWNER, notification, subscriber,
      delivery: { ...state.notification_deliveries[0] },
      provider: { send: secondSend }, sender: SENDER,
    });
    expect(second).toMatchObject({ status: "skipped", reason: "not_sent_terminal" });
    expect(second.detail).toMatch(/quarantin/i);
    expect(second.detail).not.toMatch(/create a new notification/i);
    expect(secondSend).not.toHaveBeenCalled();
    // The held worker resumes: pre-call confirmation refuses, so it
    // never invokes the provider either. Zero provider calls total.
    releaseHold();
    const outcome = await attempt;
    expect(outcome).toMatchObject({ status: "skipped", reason: "not_sent_terminal" });
    expect(send).not.toHaveBeenCalled();
    expect(state.notification_deliveries[0]).toMatchObject({
      status: "not_sent", attempts: 1,
    });
  });

  it("claim without boundary_version 3 fails closed before handoff/provider", async () => {
    const { db, state } = makeDb({ notification_deliveries: [emailRow()] });
    const send = vi.fn(async () => ({ messageId: "msg_x" }));
    const legacyDb = {
      from: db.from,
      rpc: async (name, params) => {
        const result = await db.rpc(name, params);
        if (name === "claim_notification_email_delivery" && result.data) {
          const { boundary_version, ...rest } = result.data;
          return { ...result, data: rest };
        }
        return result;
      },
    };
    const outcome = await attemptEmailDelivery(legacyDb, {
      ownerId: OWNER, notification, subscriber,
      delivery: emailRow(), provider: { send }, sender: SENDER,
    });
    expect(outcome).toMatchObject({ status: "skipped", reason: "not_applied" });
    expect(send).not.toHaveBeenCalled();
    expect(state.notification_deliveries[0]).toMatchObject({
      status: "queued", attempts: 0,
    });
    expect(state.notification_deliveries[0].provider_handoff_at).toBeFalsy();
  });
});

describe("post-confirm rendezvous (#971 P1-B)", () => {
  it("held after successful confirm: not_sent resolution does not prove no-send, no replacement is advised or dispatched, original invocation may still complete", async () => {
    const { db, state } = makeDb({ notification_deliveries: [emailRow()] });
    const send = vi.fn(async () => ({ messageId: "msg_original" }));
    // Hold the worker AFTER the final confirm succeeds, before the
    // provider call -- the check-then-call interval #971 names.
    let releaseHold;
    let signalHeld;
    const held = new Promise((resolve) => { signalHeld = resolve; });
    const gate = new Promise((resolve) => { releaseHold = resolve; });
    const heldDb = {
      from: db.from,
      rpc: async (name, params) => {
        const result = await db.rpc(name, params);
        if (name === "confirm_notification_email_handoff" && result.data?.confirmed) {
          signalHeld();
          await gate;
        }
        return result;
      },
    };
    const attempt = attemptEmailDelivery(heldDb, {
      ownerId: OWNER, notification, subscriber,
      delivery: emailRow(), provider: { send }, sender: SENDER,
    });
    await held;
    expect(state.notification_deliveries[0]).toMatchObject({
      status: "unknown", attempts: 1,
    });
    expect(send).not.toHaveBeenCalled();
    // Lease expires while held after confirm; provider has seen
    // nothing yet; a person resolves not_sent with evidence.
    state.notification_deliveries[0].claim_expires_at =
      new Date(Date.now() - 1000).toISOString();
    const resolved = await db.rpc("resolve_notification_email_outcome_unknown", {
      p_owner_id: OWNER, p_delivery_id: "d_1", p_resolution: "not_sent",
      p_provider_message_id: null,
      p_evidence: "Provider lookup: no record at check time.",
    });
    expect(resolved.data.resolved).toBe(true);
    // A proposed replacement/retry is refused with quarantine
    // wording -- never "create a new notification" advice, because
    // the held original may still invoke the provider.
    const replacementSend = vi.fn(async () => ({ messageId: "msg_replacement" }));
    const replacement = await attemptEmailDelivery(db, {
      ownerId: OWNER, notification, subscriber,
      delivery: { ...state.notification_deliveries[0] },
      provider: { send: replacementSend }, sender: SENDER,
    });
    expect(replacement).toMatchObject({ status: "skipped", reason: "not_sent_terminal" });
    expect(replacement.detail).toMatch(/quarantin/i);
    expect(replacement.detail).toMatch(/may still complete|unresolved/i);
    expect(replacement.detail).not.toMatch(/create a new notification/i);
    expect(replacement.detail).not.toMatch(/confirmed not sent/i);
    expect(replacementSend).not.toHaveBeenCalled();
    // Release the held worker: the original invocation completes
    // (proving the not_sent check was not definitive no-send), its
    // outcome write cannot reopen the terminal row, and exactly one
    // provider call happened in total -- the original, never a
    // replacement dispatched on unsafe advice.
    releaseHold();
    await expect(attempt).rejects.toMatchObject({ code: "not_sent_terminal" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(replacementSend).not.toHaveBeenCalled();
    expect(state.notification_deliveries[0]).toMatchObject({
      status: "not_sent", attempts: 1,
    });
  });
});
