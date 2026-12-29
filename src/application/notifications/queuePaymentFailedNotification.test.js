// #899/#939 fix-forwards: payment_failed notification + delivery
// plan must be atomic/resumable, with durable recovery independent
// of the settled Stripe event -- including when the queue RPC rolls
// back before commit or the subscriber lookup itself fails, so no
// notification row exists for the sweep to start from.
//
// The db double implements the RPC contracts from
// 20261228110000_forge_notifications_atomic_delivery.sql,
// 20261228211000_forge_notifications_payment_failed_outbox.sql, and
// 20261228242000_forge_notifications_handoff_fairness_fix958.sql
// (durable handoff + due/deferred intent rotation; the
// SQL itself is proven against real PostgreSQL in
// notifications.migration.test.js): exact-event intent recorded
// first, one queue call creates the notification AND its
// in_app/email delivery rows, a replay repairs missing delivery
// rows instead of dying on the dedupe unique index, the sweep
// reconciles settled events + pending intents + incomplete plans,
// and the delivery claim serializes provider calls. Failure
// injection simulates the verdicts' sequences: write fails, webhook
// settles -- then sweep must still deliver exactly once.
import { describe, expect, it, vi } from "vitest";
import { queuePaymentFailedNotification } from "./queuePaymentFailedNotification";
import { repairIncompletePaymentFailedNotifications } from "./repairPaymentFailedNotifications";

const OWNER = "user_1";
const ENV_ON = { FORGE_NOTIFICATIONS_EMAIL_ENABLED: "true" };
const NOW = "2026-12-28T16:00:00.000Z";

const subscriber = {
  owner_id: OWNER, id: "sub_owner", display_name: "Jason",
  kind: "owner", email: "jason@example.com",
};

function makeDb(seed = {}, faults = {}) {
  const state = {
    notification_subscribers: [{ ...subscriber }],
    notifications: [],
    notification_preferences: [],
    notification_deliveries: [],
    notification_templates: [],
    payment_failed_notification_outbox: [],
    payment_webhook_events: [],
    rental_payments: [],
    rental_email_settings: [{
      owner_id: OWNER, provider: "resend", sender_name: "FORGE",
      sender_email: "notices@example.com", status: "active",
    }],
    ...Object.fromEntries(
      Object.entries(seed).map(([table, rows]) => [table, rows.map((row) => ({ ...row }))]),
    ),
  };
  const rpcCalls = [];

  function planRow(notification, channel, now) {
    const pref = state.notification_preferences.find((row) =>
      row.owner_id === notification.owner_id
      && row.subscriber_id === notification.subscriber_id
      && row.category === "payment_failed" && row.channel === channel);
    const label = channel === "in_app" ? "in-app" : "email";
    if (pref && pref.enabled === false) {
      return {
        channel, status: "suppressed",
        detail: `Suppressed: ${label} is turned off for payment failed in this subscriber's preferences. Nothing was sent.`,
        attempted_at: null,
      };
    }
    if (channel === "in_app") {
      return { channel, status: "delivered", detail: "Delivered to the in-app inbox.", attempted_at: now };
    }
    return { channel, status: "queued", detail: "Queued for email delivery.", attempted_at: null };
  }

  // Contract double for queue_payment_failed_notification: atomic
  // create-or-repair keyed by (owner_id, dedupe_key).
  function queueRpc(params) {
    const sub = state.notification_subscribers.find((row) =>
      row.owner_id === params.p_owner_id && row.id === params.p_subscriber_id
      && row.kind === "owner");
    if (!sub) return { data: null, error: { code: "P0001", message: "owner subscriber not found" } };
    let notification = state.notifications.find((row) =>
      row.owner_id === params.p_owner_id && row.dedupe_key === params.p_dedupe_key);
    const created = !notification;
    if (created) {
      notification = {
        owner_id: params.p_owner_id,
        id: `notification_${params.p_dedupe_key}`,
        subscriber_id: params.p_subscriber_id,
        category: "payment_failed",
        title: params.p_title, body: params.p_body, link_path: params.p_link_path,
        dedupe_key: params.p_dedupe_key, read_at: null,
        created_at: params.p_now, updated_at: params.p_now,
      };
      state.notifications.push(notification);
    }
    let inserted = 0;
    for (const channel of ["in_app", "email"]) {
      const exists = state.notification_deliveries.some((row) =>
        row.owner_id === params.p_owner_id
        && row.notification_id === notification.id && row.channel === channel);
      if (exists) continue;
      state.notification_deliveries.push({
        owner_id: params.p_owner_id,
        id: `notification_delivery_${notification.id}_${channel}`,
        notification_id: notification.id,
        ...planRow(notification, channel, params.p_now),
        attempts: 0, provider_message_id: null, created_at: params.p_now,
      });
      inserted += 1;
    }
    return {
      data: {
        notification_id: notification.id,
        created,
        repaired: !created && inserted > 0,
        deliveries: state.notification_deliveries
          .filter((row) => row.notification_id === notification.id)
          .map((row) => ({ ...row })),
      },
      error: null,
    };
  }

  // Contract double for claim_notification_email_delivery: atomic
  // check-and-set (synchronous body, like the SQL UPDATE), expiry
  // from the claim instant.
  function claimRpc(params) {
    const row = state.notification_deliveries.find((entry) =>
      entry.owner_id === params.p_owner_id && entry.id === params.p_delivery_id);
    if (!row) return { data: { claimed: false, reason: "not_found", delivery: null }, error: null };
    const nowMs = Date.now();
    const claimable = row.channel === "email"
      && ["queued", "failed"].includes(row.status)
      && !row.provider_handoff_at
      && (row.attempts || 0) < 3
      && (!row.claim_expires_at || new Date(row.claim_expires_at).getTime() <= nowMs);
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
    row.claim_expires_at = new Date(nowMs + params.p_ttl_seconds * 1000).toISOString();
    return { data: { claimed: true, reason: null, boundary_version: 3, delivery: { ...row } }, error: null };
  }

  // Contract double for begin_notification_email_handoff: fenced,
  // unexpired-at-handoff, attempt counted, 'unknown' persisted.
  function handoffRpc(params) {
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
      const reason = row.status === "unknown" ? "outcome_unknown"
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
    return { data: { begun: true, reason: null, delivery: { ...row } }, error: null };
  }


  function confirmRpc(params) {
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

  function outcomeRpc(params) {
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
    if (params.p_status === "delivered") row.provider_message_id = params.p_provider_message_id;
    row.attempted_at = params.p_attempted_at;
    row.claim_token = null;
    row.claim_expires_at = null;
    return { data: { recorded: true, reason: null, delivery: { ...row } }, error: null };
  }

  function recordIntentRpc(params) {
    if (faults.failIntentOnce) {
      faults.failIntentOnce = false;
      return { data: null, error: { code: "XX000", message: "transient failure" } };
    }
    let row = state.payment_failed_notification_outbox.find((entry) =>
      entry.owner_id === params.p_owner_id
      && entry.provider_event_id === params.p_provider_event_id);
    const created = !row;
    if (created) {
      row = {
        owner_id: params.p_owner_id,
        provider_event_id: params.p_provider_event_id,
        amount_cents: params.p_amount_cents,
        failure_code: params.p_failure_code,
        title: params.p_title, body: params.p_body,
        link_path: params.p_link_path,
        status: "pending", attempts: 0,
        created_at: NOW, updated_at: NOW, completed_at: null,
      };
      state.payment_failed_notification_outbox.push(row);
    }
    return {
      data: {
        created, status: row.status,
        owner_id: row.owner_id, provider_event_id: row.provider_event_id,
      },
      error: null,
    };
  }

  function reconcileRpc(params) {
    const candidates = [];
    for (const event of state.payment_webhook_events) {
      if (event.provider !== "stripe"
        || event.event_type !== "payment_intent.payment_failed"
        || event.status !== "processed"
        || event.processed_at < params.p_since) continue;
      const payment = state.rental_payments.find((entry) =>
        entry.provider === "stripe"
        && entry.provider_mode === event.provider_mode
        && entry.provider_payment_id === event.object_id
        && entry.status === "failed"
        && !entry.id.startsWith("reservation_payment_"));
      if (!payment) continue;
      if (state.payment_failed_notification_outbox.some((entry) =>
        entry.owner_id === payment.owner_id
        && entry.provider_event_id === event.provider_event_id)) continue;
      candidates.push({ event, payment });
      if (candidates.length >= params.p_limit) break;
    }
    if (params.p_dry_run) {
      return { data: { reconciled: 0, would_reconcile: candidates.length }, error: null };
    }
    for (const { event, payment } of candidates) {
      const amount = `$${(payment.amount_cents / 100).toFixed(2)}`;
      state.payment_failed_notification_outbox.push({
        owner_id: payment.owner_id,
        provider_event_id: event.provider_event_id,
        amount_cents: payment.amount_cents,
        failure_code: payment.failure_code,
        title: `Payment failed: ${amount}`,
        body: `A ${amount} payment failed${payment.failure_code ? ` (reason: ${payment.failure_code})` : ""}. Open Rental to check the charge and follow up.`,
        link_path: "/forge/rental",
        status: "pending", attempts: 0,
        created_at: NOW, updated_at: NOW, completed_at: null,
      });
    }
    return {
      data: { reconciled: candidates.length, would_reconcile: candidates.length },
      error: null,
    };
  }

  function listIncompleteRpc(params) {
    const rows = [];
    for (const notification of state.notifications) {
      if (notification.category !== "payment_failed" || !notification.dedupe_key
        || !notification.subscriber_id) continue;
      const deliveries = state.notification_deliveries.filter(
        (row) => row.notification_id === notification.id);
      const missing = ["in_app", "email"].filter(
        (channel) => !deliveries.some((row) => row.channel === channel));
      const email = deliveries.find((row) => row.channel === "email");
      const queuedUnattempted = Boolean(email) && email.status === "queued"
        && (email.attempts || 0) === 0
        && email.created_at <= params.p_queued_before
        && (!email.claim_expires_at
          || new Date(email.claim_expires_at).getTime() <= Date.now());
      if (!missing.length && !queuedUnattempted) continue;
      rows.push({
        owner_id: notification.owner_id,
        notification_id: notification.id,
        subscriber_id: notification.subscriber_id,
        dedupe_key: notification.dedupe_key,
        title: notification.title, body: notification.body,
        link_path: notification.link_path, created_at: notification.created_at,
        missing_channels: missing,
        email_queued_unattempted: queuedUnattempted,
      });
      if (rows.length >= params.p_limit) break;
    }
    return { data: rows, error: null };
  }

  async function rpc(name, params) {
    rpcCalls.push([name, params]);
    if (name === "queue_payment_failed_notification" && faults.failNextRpc > 0) {
      faults.failNextRpc -= 1;
      return { data: null, error: { code: "XX000", message: "transient failure" } };
    }
    if (name === "record_payment_failed_notification_intent") return recordIntentRpc(params);
    if (name === "list_pending_payment_failed_notification_outbox") {
      // Due only, oldest due first (20261228242000): deferred rows
      // rotate out of the window.
      const dueMs = Date.now();
      return {
        data: state.payment_failed_notification_outbox
          .filter((row) => row.status === "pending"
            && (!row.next_attempt_at
              || new Date(row.next_attempt_at).getTime() <= dueMs))
          .sort((a, b) => {
            const aKey = a.next_attempt_at || a.created_at;
            const bKey = b.next_attempt_at || b.created_at;
            return aKey < bKey ? -1 : aKey > bKey ? 1
              : a.created_at < b.created_at ? -1 : 1;
          })
          .slice(0, params.p_limit)
          .map((row) => ({ ...row })),
        error: null,
      };
    }
    if (name === "defer_payment_failed_notification_outbox") {
      const row = state.payment_failed_notification_outbox.find((entry) =>
        entry.owner_id === params.p_owner_id
        && entry.provider_event_id === params.p_provider_event_id
        && entry.status === "pending");
      if (!row) return { data: { deferred: false }, error: null };
      const delaySeconds = Math.min(3600, 60 * 2 ** Math.min(row.attempts || 0, 6));
      row.attempts = (row.attempts || 0) + 1;
      row.last_attempt_at = new Date().toISOString();
      row.next_attempt_at = new Date(Date.now() + delaySeconds * 1000).toISOString();
      return {
        data: { deferred: true, attempts: row.attempts, next_attempt_at: row.next_attempt_at },
        error: null,
      };
    }
    if (name === "complete_payment_failed_notification_outbox") {
      const row = state.payment_failed_notification_outbox.find((entry) =>
        entry.owner_id === params.p_owner_id
        && entry.provider_event_id === params.p_provider_event_id
        && entry.status === "pending");
      if (row) {
        row.status = "completed";
        row.attempts += 1;
        row.next_attempt_at = null;
        row.completed_at = NOW;
      }
      return { data: { completed: Boolean(row) }, error: null };
    }
    if (name === "reconcile_settled_payment_failed_events") return reconcileRpc(params);
    if (name === "claim_notification_email_delivery") return claimRpc(params);
    if (name === "begin_notification_email_handoff") return handoffRpc(params);
    if (name === "confirm_notification_email_handoff") return confirmRpc(params);
    if (name === "record_notification_email_outcome") return outcomeRpc(params);
    if (name === "queue_payment_failed_notification") return queueRpc(params);
    if (name === "list_incomplete_payment_failed_notifications") return listIncompleteRpc(params);
    return { data: null, error: { code: "PGRST202", message: `Could not find the function public.${name} in the schema cache` } };
  }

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
          for (const row of rows) state[table].push({ ...row });
          result = { data: null, error: null };
        } else if (op === "update") {
          const rows = matched();
          for (const row of rows) Object.assign(row, payload);
          result = { data: returning ? rows.map((row) => ({ ...row })) : null, error: null };
        } else if (table === "notification_subscribers" && faults.failSubscriberLookupOnce) {
          faults.failSubscriberLookupOnce = false;
          result = { data: null, error: { code: "XX000", message: "transient failure" } };
        } else {
          result = { data: matched(), error: null };
        }
        return Promise.resolve(result).then(resolve, reject);
      },
    };
    return node;
  }
  return { db: { from, rpc }, state, rpcCalls };
}

const args = (overrides = {}) => ({
  ownerId: OWNER, providerEventId: "evt_1", amountCents: 160000,
  failureCode: "card_declined", env: ENV_ON, nowIso: NOW, ...overrides,
});

describe("queuePaymentFailedNotification atomic/resumable (#899)", () => {
  it("creates notification + both deliveries in one RPC and dispatches email", async () => {
    const { db, state, rpcCalls } = makeDb();
    const send = vi.fn(async () => ({ messageId: "msg_1" }));
    const result = await queuePaymentFailedNotification(db, args({ provider: { send } }));
    expect(result).toMatchObject({ queued: 1, duplicates: 0, repaired: 0, failures: 0, outboxPending: false });
    expect(rpcCalls.filter(([name]) => name === "queue_payment_failed_notification")).toHaveLength(1);
    expect(state.notifications).toHaveLength(1);
    expect(state.notification_deliveries.map((row) => [row.channel, row.status]).sort())
      .toEqual([["email", "delivered"], ["in_app", "delivered"]]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("replay of a complete event is a duplicate: no new rows, no second send", async () => {
    const { db, state } = makeDb();
    const send = vi.fn(async () => ({ messageId: "msg_1" }));
    await queuePaymentFailedNotification(db, args({ provider: { send } }));
    const second = await queuePaymentFailedNotification(db, args({ provider: { send } }));
    expect(second).toMatchObject({ queued: 0, duplicates: 1, repaired: 0, outboxPending: false });
    expect(state.notifications).toHaveLength(1);
    expect(state.notification_deliveries).toHaveLength(2);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("legacy partial state (notification, no deliveries) is repaired on replay, not lost to UNIQUE_VIOLATION", async () => {
    // The verdict's exact failure: first write (notification) landed,
    // preference/delivery write failed, webhook settled. The dedupe
    // row exists with zero delivery rows.
    const { db, state } = makeDb({
      notifications: [{
        owner_id: OWNER, id: "n_legacy", subscriber_id: "sub_owner",
        category: "payment_failed", title: "Payment failed: $1600.00",
        body: "A $1600.00 payment failed.", link_path: "/forge/rental",
        dedupe_key: "payment_failed:evt_1:sub_owner", read_at: null,
        created_at: NOW, updated_at: NOW,
      }],
    });
    const send = vi.fn(async () => ({ messageId: "msg_repair" }));
    const result = await queuePaymentFailedNotification(db, args({ provider: { send } }));
    expect(result).toMatchObject({ queued: 0, duplicates: 0, repaired: 1, failures: 0 });
    expect(state.notifications).toHaveLength(1);
    expect(state.notification_deliveries.map((row) => [row.channel, row.status]).sort())
      .toEqual([["email", "delivered"], ["in_app", "delivered"]]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("queue RPC rolls back before commit: no notification, but pending intent lets the sweep repair once (#939)", async () => {
    // The verdict's exact sequence: RPC fails before commit, the
    // webhook helper swallows it and payment processing settles, a
    // settled redelivery is ignored -- recovery must come from the
    // durable intent, not from a notification row that never landed.
    const { db, state } = makeDb({}, { failNextRpc: 1 });
    const send = vi.fn(async () => ({ messageId: "msg_1" }));
    const first = await queuePaymentFailedNotification(db, args({ provider: { send } }));
    expect(first).toMatchObject({ queued: 0, failures: 1, outboxPending: true });
    expect(state.notifications).toHaveLength(0);
    expect(state.notification_deliveries).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
    expect(state.payment_failed_notification_outbox).toMatchObject([
      { owner_id: OWNER, provider_event_id: "evt_1", status: "pending" },
    ]);

    const sweep = await repairIncompletePaymentFailedNotifications(db, {
      provider: { send }, env: ENV_ON, nowIso: NOW,
    });
    expect(sweep).toMatchObject({
      outboxScanned: 1, outboxRecovered: 1, dispatched: 1, failures: 0,
    });
    expect(state.notifications).toHaveLength(1);
    expect(state.notification_deliveries.map((row) => [row.channel, row.status]).sort())
      .toEqual([["email", "delivered"], ["in_app", "delivered"]]);
    expect(state.payment_failed_notification_outbox[0].status).toBe("completed");
    expect(send).toHaveBeenCalledTimes(1);

    // Second sweep is a no-op: completed intent, complete plan.
    const again = await repairIncompletePaymentFailedNotifications(db, {
      provider: { send }, env: ENV_ON, nowIso: NOW,
    });
    expect(again).toMatchObject({
      scanned: 0, outboxScanned: 0, outboxRecovered: 0, dispatched: 0,
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("subscriber lookup failure leaves a pending intent; sweep recovers the exact event (#939)", async () => {
    const { db, state } = makeDb({}, { failSubscriberLookupOnce: true });
    const send = vi.fn(async () => ({ messageId: "msg_1" }));
    const first = await queuePaymentFailedNotification(db, args({ provider: { send } }));
    expect(first).toMatchObject({ queued: 0, skipped: "error", outboxPending: true });
    expect(state.notifications).toHaveLength(0);
    expect(state.payment_failed_notification_outbox).toMatchObject([
      { provider_event_id: "evt_1", status: "pending" },
    ]);
    expect(send).not.toHaveBeenCalled();

    const sweep = await repairIncompletePaymentFailedNotifications(db, {
      provider: { send }, env: ENV_ON, nowIso: NOW,
    });
    expect(sweep).toMatchObject({ outboxScanned: 1, outboxRecovered: 1, dispatched: 1 });
    expect(state.notifications).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("intent write failure fails closed (nothing queued); settled-event reconciliation is the backstop (#939)", async () => {
    const { db, state } = makeDb({
      payment_webhook_events: [{
        provider: "stripe", provider_mode: "live",
        provider_event_id: "evt_1", event_type: "payment_intent.payment_failed",
        object_id: "pi_1", status: "processed",
        processed_at: "2026-12-28T15:00:00.000Z",
      }],
      rental_payments: [{
        owner_id: OWNER, id: "rental_payment_1", provider: "stripe",
        provider_mode: "live", provider_payment_id: "pi_1",
        amount_cents: 160000, failure_code: "card_declined", status: "failed",
      }],
    }, { failIntentOnce: true });
    const send = vi.fn(async () => ({ messageId: "msg_1" }));
    const first = await queuePaymentFailedNotification(db, args({ provider: { send } }));
    expect(first).toMatchObject({ queued: 0, skipped: "error" });
    expect(state.notifications).toHaveLength(0);
    expect(state.payment_failed_notification_outbox).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();

    // Sweep reconciles the authoritative settled event into an
    // intent, then converges it in the same run, exactly once.
    const sweep = await repairIncompletePaymentFailedNotifications(db, {
      provider: { send }, env: ENV_ON, nowIso: NOW,
    });
    expect(sweep).toMatchObject({
      reconciled: 1, outboxScanned: 1, outboxRecovered: 1, dispatched: 1,
    });
    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0].title).toBe("Payment failed: $1600.00");
    expect(send).toHaveBeenCalledTimes(1);

    const again = await repairIncompletePaymentFailedNotifications(db, {
      provider: { send }, env: ENV_ON, nowIso: NOW,
    });
    expect(again).toMatchObject({ reconciled: 0, outboxScanned: 0, dispatched: 0 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("no owner subscriber yet: intent stays pending and sweep delivers after one is recorded", async () => {
    const { db, state } = makeDb({ notification_subscribers: [] });
    const send = vi.fn(async () => ({ messageId: "msg_1" }));
    const first = await queuePaymentFailedNotification(db, args({ provider: { send } }));
    expect(first).toMatchObject({
      queued: 0, skipped: "no_owner_subscriber", outboxPending: true,
    });
    expect(state.notifications).toHaveLength(0);

    state.notification_subscribers.push({ ...subscriber });
    const sweep = await repairIncompletePaymentFailedNotifications(db, {
      provider: { send }, env: ENV_ON, nowIso: NOW,
    });
    expect(sweep).toMatchObject({ outboxScanned: 1, outboxRecovered: 1, dispatched: 1 });
    expect(state.notifications).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("one subscriber's failure does not block the other owner subscriber", async () => {
    const second = { ...subscriber, id: "sub_brandy", display_name: "Brandy", email: "brandy@example.com" };
    const { db, state } = makeDb(
      { notification_subscribers: [subscriber, second] },
      { failNextRpc: 1 },
    );
    const send = vi.fn(async () => ({ messageId: "msg_1" }));
    const result = await queuePaymentFailedNotification(db, args({ provider: { send } }));
    expect(result).toMatchObject({ queued: 1, failures: 1, outboxPending: true });
    expect(state.notifications).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);

    // Per-subscriber convergence: sweep finishes only the failed
    // subscriber's plan; the delivered one is a duplicate, no resend.
    const sweep = await repairIncompletePaymentFailedNotifications(db, {
      provider: { send }, env: ENV_ON, nowIso: NOW,
    });
    expect(sweep).toMatchObject({ outboxScanned: 1, outboxRecovered: 1, dispatched: 1 });
    expect(state.notifications).toHaveLength(2);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("gate off: no RPC, no rows, no send (no activation)", async () => {
    const { db, state, rpcCalls } = makeDb();
    const send = vi.fn(async () => ({ messageId: "msg_x" }));
    const result = await queuePaymentFailedNotification(db, args({ provider: { send }, env: {} }));
    expect(result).toEqual({ queued: 0, skipped: "email_sending_disabled" });
    expect(rpcCalls).toHaveLength(0);
    expect(state.notifications).toHaveLength(0);
    expect(state.payment_failed_notification_outbox).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("repairIncompletePaymentFailedNotifications sweep (durable recovery)", () => {
  const legacyPartial = {
    notifications: [{
      owner_id: OWNER, id: "n_legacy", subscriber_id: "sub_owner",
      category: "payment_failed", title: "Payment failed: $1600.00",
      body: "A $1600.00 payment failed.", link_path: "/forge/rental",
      dedupe_key: "payment_failed:evt_settled:sub_owner", read_at: null,
      created_at: "2026-12-28T10:00:00.000Z", updated_at: "2026-12-28T10:00:00.000Z",
    }],
  };

  it("repairs a settled event's missing deliveries and dispatches, without any webhook replay", async () => {
    const { db, state } = makeDb(legacyPartial);
    const send = vi.fn(async () => ({ messageId: "msg_sweep" }));
    const result = await repairIncompletePaymentFailedNotifications(db, {
      provider: { send }, env: ENV_ON, nowIso: NOW,
    });
    expect(result).toMatchObject({ scanned: 1, repaired: 1, dispatched: 1, failures: 0 });
    expect(state.notification_deliveries.map((row) => [row.channel, row.status]).sort())
      .toEqual([["email", "delivered"], ["in_app", "delivered"]]);
    expect(send).toHaveBeenCalledTimes(1);

    // Second sweep is a no-op: complete rows are not rescanned as work.
    const again = await repairIncompletePaymentFailedNotifications(db, {
      provider: { send }, env: ENV_ON, nowIso: NOW,
    });
    expect(again).toMatchObject({ scanned: 0, repaired: 0, dispatched: 0 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("dispatches a queued email that was never attempted (crash after commit), once it is old enough", async () => {
    const { db, state } = makeDb({
      notifications: [{
        owner_id: OWNER, id: "n_1", subscriber_id: "sub_owner",
        category: "payment_failed", title: "Payment failed: $1600.00",
        body: "A $1600.00 payment failed.", link_path: "/forge/rental",
        dedupe_key: "payment_failed:evt_2:sub_owner", read_at: null,
        created_at: "2026-12-28T10:00:00.000Z", updated_at: "2026-12-28T10:00:00.000Z",
      }],
      notification_deliveries: [
        {
          owner_id: OWNER, id: "d_in", notification_id: "n_1", channel: "in_app",
          status: "delivered", detail: "Delivered to the in-app inbox.",
          attempts: 0, attempted_at: "2026-12-28T10:00:00.000Z",
          created_at: "2026-12-28T10:00:00.000Z",
        },
        {
          owner_id: OWNER, id: "d_email", notification_id: "n_1", channel: "email",
          status: "queued", detail: "Queued for email delivery.",
          attempts: 0, attempted_at: null, created_at: "2026-12-28T10:00:00.000Z",
        },
      ],
    });
    const send = vi.fn(async () => ({ messageId: "msg_late" }));
    const result = await repairIncompletePaymentFailedNotifications(db, {
      provider: { send }, env: ENV_ON, nowIso: NOW,
    });
    expect(result).toMatchObject({ scanned: 1, repaired: 0, dispatched: 1 });
    expect(state.notification_deliveries.find((row) => row.channel === "email").status)
      .toBe("delivered");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("more than one batch of permanently ineligible old intents cannot starve a recoverable later one (#958)", async () => {
    // Four old intents for an owner with NO subscriber (permanently
    // ineligible until one is recorded) fill two full sweep batches
    // at limit 2; a newer valid intent for OWNER sits behind them.
    // Each sweep must defer what it could not converge (bounded
    // backoff) so the window rotates and the later event recovers.
    const oldIntent = (n) => ({
      owner_id: "owner_no_subscribers",
      provider_event_id: `evt_old_${n}`,
      amount_cents: 10000, failure_code: "card_declined",
      title: "Payment failed: $100.00", body: "A $100.00 payment failed.",
      link_path: "/forge/rental", status: "pending", attempts: 0,
      created_at: `2026-12-28T10:0${n}:00.000Z`,
      updated_at: `2026-12-28T10:0${n}:00.000Z`, completed_at: null,
      next_attempt_at: null, last_attempt_at: null,
    });
    const { db, state } = makeDb({
      payment_failed_notification_outbox: [
        oldIntent(1), oldIntent(2), oldIntent(3), oldIntent(4),
        {
          owner_id: OWNER, provider_event_id: "evt_later",
          amount_cents: 160000, failure_code: "card_declined",
          title: "Payment failed: $1600.00", body: "A $1600.00 payment failed.",
          link_path: "/forge/rental", status: "pending", attempts: 0,
          created_at: "2026-12-28T15:00:00.000Z",
          updated_at: "2026-12-28T15:00:00.000Z", completed_at: null,
          next_attempt_at: null, last_attempt_at: null,
        },
      ],
    });
    const send = vi.fn(async () => ({ messageId: "msg_later" }));
    const sweep = () => repairIncompletePaymentFailedNotifications(db, {
      provider: { send }, env: ENV_ON, nowIso: NOW, limit: 2,
    });

    const first = await sweep();
    expect(first).toMatchObject({ outboxScanned: 2, outboxRecovered: 0, outboxDeferred: 2 });
    expect(send).not.toHaveBeenCalled();
    const second = await sweep();
    expect(second).toMatchObject({ outboxScanned: 2, outboxRecovered: 0, outboxDeferred: 2 });
    expect(send).not.toHaveBeenCalled();

    // Third sweep: both old batches are deferred into the future,
    // so the recoverable later intent finally enters the window.
    const third = await sweep();
    expect(third).toMatchObject({ outboxScanned: 1, outboxRecovered: 1, dispatched: 1 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0].dedupe_key).toBe("payment_failed:evt_later:sub_owner");
    const later = state.payment_failed_notification_outbox
      .find((row) => row.provider_event_id === "evt_later");
    expect(later).toMatchObject({ status: "completed", next_attempt_at: null });
    // The ineligible intents recorded bounded progress, not silence.
    for (const row of state.payment_failed_notification_outbox
      .filter((entry) => entry.owner_id === "owner_no_subscribers")) {
      expect(row.status).toBe("pending");
      expect(row.attempts).toBe(1);
      expect(new Date(row.next_attempt_at).getTime()).toBeGreaterThan(Date.now());
      expect(row.last_attempt_at).toBeTruthy();
    }
  });

  it("gate off: sweep is a no-op, nothing scanned or sent", async () => {
    const { db, state, rpcCalls } = makeDb(legacyPartial);
    const send = vi.fn(async () => ({ messageId: "msg_x" }));
    const result = await repairIncompletePaymentFailedNotifications(db, {
      provider: { send }, env: {}, nowIso: NOW,
    });
    expect(result).toMatchObject({ scanned: 0, repaired: 0, dispatched: 0, skipped: "email_sending_disabled" });
    expect(rpcCalls).toHaveLength(0);
    expect(state.notification_deliveries).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("pre-migration (RPC missing) reports not_applied instead of throwing", async () => {
    const db = {
      rpc: async () => ({
        data: null,
        error: {
          code: "PGRST202",
          message: "Could not find the function public.reconcile_settled_payment_failed_events(p_limit, p_since, p_dry_run) in the schema cache",
        },
      }),
      from: () => { throw new Error("must not query tables"); },
    };
    const result = await repairIncompletePaymentFailedNotifications(db, {
      provider: null, env: ENV_ON, nowIso: NOW,
    });
    expect(result).toMatchObject({ scanned: 0, skipped: "not_applied" });
  });
});
