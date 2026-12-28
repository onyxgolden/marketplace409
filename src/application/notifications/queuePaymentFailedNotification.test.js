// #899 fix-forward: payment_failed notification + delivery plan must
// be atomic/resumable, with durable recovery independent of the
// settled Stripe event.
//
// The db double implements the RPC contract from
// 20261228110000_forge_notifications_atomic_delivery.sql (the SQL
// itself is proven against real PostgreSQL in
// notifications.migration.test.js): one call creates the notification
// AND its in_app/email delivery rows, a replay of the same
// event+subscriber repairs any missing delivery rows instead of
// dying on the dedupe unique index, and the incomplete-list RPC
// finds rows a transient failure left behind. Failure injection
// simulates the verdict's sequence: first write succeeds, second
// fails, webhook settles -- then replay/sweep must still deliver.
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
        && email.created_at <= params.p_queued_before;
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
    if (faults.failNextRpc > 0) {
      faults.failNextRpc -= 1;
      return { data: null, error: { code: "XX000", message: "transient failure" } };
    }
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
    const node = {
      select: () => node,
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
          for (const row of matched()) Object.assign(row, payload);
          result = { data: null, error: null };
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
    expect(result).toMatchObject({ queued: 1, duplicates: 0, repaired: 0, failures: 0 });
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
    expect(second).toMatchObject({ queued: 0, duplicates: 1, repaired: 0 });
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

  it("transient RPC failure writes nothing and never throws; replay then succeeds exactly once", async () => {
    const { db, state } = makeDb({}, { failNextRpc: 1 });
    const send = vi.fn(async () => ({ messageId: "msg_1" }));
    const first = await queuePaymentFailedNotification(db, args({ provider: { send } }));
    expect(first).toMatchObject({ queued: 0, failures: 1 });
    expect(state.notifications).toHaveLength(0);
    expect(state.notification_deliveries).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();

    const replay = await queuePaymentFailedNotification(db, args({ provider: { send } }));
    expect(replay).toMatchObject({ queued: 1, failures: 0 });
    expect(state.notifications).toHaveLength(1);
    expect(state.notification_deliveries).toHaveLength(2);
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
    expect(result).toMatchObject({ queued: 1, failures: 1 });
    expect(state.notifications).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("gate off: no RPC, no rows, no send (no activation)", async () => {
    const { db, state, rpcCalls } = makeDb();
    const send = vi.fn(async () => ({ messageId: "msg_x" }));
    const result = await queuePaymentFailedNotification(db, args({ provider: { send }, env: {} }));
    expect(result).toEqual({ queued: 0, skipped: "email_sending_disabled" });
    expect(rpcCalls).toHaveLength(0);
    expect(state.notifications).toHaveLength(0);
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
          message: "Could not find the function public.list_incomplete_payment_failed_notifications(p_limit, p_queued_before) in the schema cache",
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
