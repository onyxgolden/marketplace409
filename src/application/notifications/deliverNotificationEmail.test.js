// Slice 2 email dispatch + payment_failed trigger, against an
// in-memory table double that honors eq filters and the dedupe unique
// index. Provider is a double -- no test sends to a real person.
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
  return { db: { from }, state };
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

  it("provider failure logs failed with detail and counts the attempt", async () => {
    const { db, state } = makeDb({ notification_deliveries: [emailRow()] });
    const send = vi.fn(async () => { throw new Error("Resend rejected email delivery (422)."); });
    const outcome = await attemptEmailDelivery(db, {
      ownerId: OWNER, notification, subscriber,
      delivery: emailRow(), provider: { send }, sender: SENDER,
    });
    expect(outcome.status).toBe("failed");
    expect(state.notification_deliveries[0]).toMatchObject({ status: "failed", attempts: 1 });
    expect(state.notification_deliveries[0].detail).toContain("422");
  });

  it("retry bound: the third failure caps the row and a fourth attempt never sends", async () => {
    const { db, state } = makeDb({
      notification_deliveries: [emailRow({ status: "failed", attempts: 2 })],
    });
    const send = vi.fn(async () => { throw new Error("Resend rejected email delivery (500)."); });
    const third = await attemptEmailDelivery(db, {
      ownerId: OWNER, notification, subscriber,
      delivery: { ...state.notification_deliveries[0] },
      provider: { send }, sender: SENDER,
    });
    expect(third).toMatchObject({ status: "failed", attempts: 3 });
    expect(third.detail).toContain("Retry limit reached (3 attempts)");

    const fourth = await attemptEmailDelivery(db, {
      ownerId: OWNER, notification, subscriber,
      delivery: { ...state.notification_deliveries[0] },
      provider: { send }, sender: SENDER,
    });
    expect(fourth).toMatchObject({ status: "failed", capped: true, attempts: 3 });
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
    expect(result).toEqual({ queued: 1, duplicates: 0 });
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
    expect(first).toEqual({ queued: 1, duplicates: 0 });
    expect(second).toEqual({ queued: 0, duplicates: 1 });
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
    expect(result).toEqual({ queued: 0, skipped: "no_owner_subscriber" });
    expect(state.notifications).toHaveLength(0);
  });
});
