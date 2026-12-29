import { describe, expect, it } from "vitest";
import {
  MAX_EMAIL_ATTEMPTS,
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_CHANNELS,
  canRetryDelivery,
  effectivePreferences,
  filterNotifications,
  filterSubscribers,
  isChannelEnabled,
  paymentFailedDedupeKey,
  paymentFailedNotificationContent,
  planDeliveries,
  renderEmailTemplate,
  sortDeliveries,
  sortNotifications,
  sortSubscribers,
  unreadCount,
  validateNotificationInput,
  validatePreferenceInput,
  validateSubscriberInput,
  validateTemplateInput,
  withNotificationTitles,
  withSubscriberNames,
} from "./notifications";

describe("validateSubscriberInput", () => {
  it("accepts a full subscriber and normalizes email", () => {
    const result = validateSubscriberInput({
      displayName: " Sam Tenant ", kind: "tenant",
      email: "SAM@Example.com", phone: "555-0100", userId: "user_9",
    });
    expect(result.ok).toBe(true);
    expect(result.value).toEqual({
      display_name: "Sam Tenant", kind: "tenant",
      email: "sam@example.com", phone: "555-0100", user_id: "user_9",
    });
  });

  it("defaults kind to other and optionals to null on create", () => {
    const result = validateSubscriberInput({ displayName: "Bayou Plumbing" });
    expect(result.ok).toBe(true);
    expect(result.value).toEqual({
      display_name: "Bayou Plumbing", kind: "other",
      email: null, phone: null, user_id: null,
    });
  });

  it("refuses blank name, bad kind, bad email (negative controls)", () => {
    expect(validateSubscriberInput({ displayName: " " }).ok).toBe(false);
    expect(validateSubscriberInput({ displayName: "X", kind: "friend" }).ok).toBe(false);
    expect(validateSubscriberInput({ displayName: "X", email: "nope" }).ok).toBe(false);
  });

  it("partial keeps absent fields absent and allows clearing email", () => {
    const result = validateSubscriberInput({ email: "" }, { partial: true });
    expect(result.ok).toBe(true);
    expect(result.value).toEqual({ email: null });
  });
});

describe("validateNotificationInput", () => {
  it("accepts a notification with defaults and in-app channel", () => {
    const result = validateNotificationInput({ title: "Rent due Friday" });
    expect(result.ok).toBe(true);
    expect(result.value).toEqual({
      title: "Rent due Friday", body: null, category: "other",
      subscriber_id: null, link_path: null,
    });
    expect(result.channels).toEqual(["in_app"]);
    expect(result.read).toBeUndefined();
  });

  it("keeps requested channels in canonical order with in-app always present", () => {
    const result = validateNotificationInput({
      title: "Rent due", category: "rent_due", subscriberId: "sub_a",
      linkPath: "/forge/rental", channels: ["sms", "email"],
    });
    expect(result.ok).toBe(true);
    expect(result.channels).toEqual(["in_app", "email", "sms"]);
    expect(result.value.subscriber_id).toBe("sub_a");
    expect(result.value.link_path).toBe("/forge/rental");
  });

  it("refuses blank title, bad category, external link, bad channel, bad read", () => {
    expect(validateNotificationInput({ title: " " }).ok).toBe(false);
    expect(validateNotificationInput({ title: "X", category: "spam" }).ok).toBe(false);
    expect(validateNotificationInput({ title: "X", linkPath: "https://evil.example" }).ok).toBe(false);
    expect(validateNotificationInput({ title: "X", linkPath: "forge/rental" }).ok).toBe(false);
    expect(validateNotificationInput({ title: "X", channels: ["pigeon"] }).ok).toBe(false);
    expect(validateNotificationInput({ read: "yes" }, { partial: true }).ok).toBe(false);
  });

  it("partial read flag passes through without touching other fields", () => {
    const result = validateNotificationInput({ read: true }, { partial: true });
    expect(result.ok).toBe(true);
    expect(result.read).toBe(true);
    expect(result.value).toEqual({});
  });
});

describe("validatePreferenceInput", () => {
  it("accepts one preference and defaults enabled true", () => {
    const result = validatePreferenceInput({
      subscriberId: "sub_a", category: "rent_due", channel: "email",
    });
    expect(result.ok).toBe(true);
    expect(result.value).toEqual({
      subscriber_id: "sub_a", category: "rent_due", channel: "email", enabled: true,
    });
  });

  it("refuses missing subscriber, bad category/channel, non-boolean enabled", () => {
    expect(validatePreferenceInput({ category: "rent_due", channel: "email" }).ok).toBe(false);
    expect(validatePreferenceInput(
      { subscriberId: "s", category: "spam", channel: "email" }).ok).toBe(false);
    expect(validatePreferenceInput(
      { subscriberId: "s", category: "rent_due", channel: "pigeon" }).ok).toBe(false);
    expect(validatePreferenceInput(
      { subscriberId: "s", category: "rent_due", channel: "email", enabled: "off" }).ok).toBe(false);
  });
});

describe("preference gating", () => {
  const prefs = [
    { category: "rent_due", channel: "email", enabled: false },
    { category: "rent_due", channel: "sms", enabled: true },
  ];

  it("is default-enabled unless an explicit row disables it", () => {
    expect(isChannelEnabled(prefs, "rent_due", "email")).toBe(false);
    expect(isChannelEnabled(prefs, "rent_due", "sms")).toBe(true);
    expect(isChannelEnabled(prefs, "rent_paid", "email")).toBe(true);
    expect(isChannelEnabled([], "rent_due", "push")).toBe(true);
    expect(isChannelEnabled(null, "rent_due", "push")).toBe(true);
  });

  it("effectivePreferences fills the whole matrix with defaults", () => {
    const matrix = effectivePreferences(prefs);
    expect(matrix).toHaveLength(
      NOTIFICATION_CATEGORIES.length * NOTIFICATION_CHANNELS.length);
    expect(matrix.find((row) => row.category === "rent_due" && row.channel === "email"))
      .toEqual({ category: "rent_due", channel: "email", enabled: false, explicit: true });
    expect(matrix.find((row) => row.category === "system" && row.channel === "push"))
      .toEqual({ category: "system", channel: "push", enabled: true, explicit: false });
  });

  it("planDeliveries delivers in-app, queues requested log-only, suppresses off", () => {
    const rows = planDeliveries(
      { category: "rent_due" }, prefs, ["email", "sms", "push"],
      "2026-12-25T15:00:00Z",
    );
    expect(rows.map((row) => [row.channel, row.status])).toEqual([
      ["in_app", "delivered"],
      ["email", "suppressed"],
      ["sms", "queued"],
      ["push", "queued"],
    ]);
    expect(rows[0].attempted_at).toBe("2026-12-25T15:00:00Z");
    expect(rows[1].detail).toContain("turned off");
    expect(rows[2].detail).toContain("log only");
    expect(rows[2].detail).toContain("nothing was sent");
    expect(rows[2].attempted_at).toBeNull();
  });

  it("planDeliveries plans in-app only when no channels requested", () => {
    const rows = planDeliveries({ category: "system" }, [], undefined, "2026-12-25T15:00:00Z");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ channel: "in_app", status: "delivered" });
  });

  it("planDeliveries suppresses in-app too when the preference turns it off", () => {
    const rows = planDeliveries(
      { category: "system" },
      [{ category: "system", channel: "in_app", enabled: false }],
      [],
      "2026-12-25T15:00:00Z",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("suppressed");
  });
});

describe("inbox ordering, filtering, counts", () => {
  const rows = [
    { id: "n_old_unread", title: "Old unread", category: "rent_due", read_at: null, created_at: "2026-12-20T15:00:00Z", subscriber_name: "Sam Tenant" },
    { id: "n_new_read", title: "New read", category: "system", read_at: "2026-12-25T15:00:00Z", created_at: "2026-12-25T15:00:00Z", subscriber_name: null },
    { id: "n_new_unread", title: "New unread", body: "Pipe burst", category: "maintenance", read_at: null, created_at: "2026-12-24T15:00:00Z", subscriber_name: "Sam Tenant" },
  ];

  it("sorts unread first, then newest", () => {
    expect(sortNotifications(rows).map((row) => row.id))
      .toEqual(["n_new_unread", "n_old_unread", "n_new_read"]);
  });

  it("counts unread", () => {
    expect(unreadCount(rows)).toBe(2);
    expect(unreadCount([])).toBe(0);
  });

  it("filters by search, category, and unread-only", () => {
    expect(filterNotifications(rows, { search: "pipe" }).map((row) => row.id))
      .toEqual(["n_new_unread"]);
    expect(filterNotifications(rows, { search: "sam tenant" })).toHaveLength(2);
    expect(filterNotifications(rows, { category: "rent_due" }).map((row) => row.id))
      .toEqual(["n_old_unread"]);
    expect(filterNotifications(rows, { unreadOnly: true })).toHaveLength(2);
    expect(filterNotifications(rows, { search: "nomatch" })).toEqual([]);
  });

  it("joins subscriber names, null when unassigned or unknown", () => {
    const joined = withSubscriberNames(
      [
        { id: "a", subscriber_id: "sub_a" },
        { id: "b", subscriber_id: null },
        { id: "c", subscriber_id: "gone" },
      ],
      [{ id: "sub_a", display_name: "Sam Tenant" }],
    );
    expect(joined.map((row) => row.subscriber_name)).toEqual(["Sam Tenant", null, null]);
  });
});

describe("subscribers and deliveries helpers", () => {
  it("sorts and filters subscribers", () => {
    const subs = [
      { id: "b", display_name: "Bayou Plumbing", kind: "vendor", email: null, phone: null },
      { id: "a", display_name: "Sam Tenant", kind: "tenant", email: "sam@example.com", phone: null },
    ];
    expect(sortSubscribers(subs).map((row) => row.id)).toEqual(["b", "a"]);
    expect(filterSubscribers(subs, "tenant").map((row) => row.id)).toEqual(["a"]);
    expect(filterSubscribers(subs, "")).toHaveLength(2);
  });

  it("sorts deliveries newest first and joins titles", () => {
    const deliveries = [
      { id: "d_old", notification_id: "n_a", created_at: "2026-12-20T15:00:00Z" },
      { id: "d_new", notification_id: "n_gone", created_at: "2026-12-25T15:00:00Z" },
    ];
    expect(sortDeliveries(deliveries).map((row) => row.id)).toEqual(["d_new", "d_old"]);
    expect(withNotificationTitles(deliveries, [{ id: "n_a", title: "Rent due" }])
      .map((row) => row.notification_title)).toEqual(["Rent due", null]);
  });
});

describe("slice 2 email domain", () => {
  it("planDeliveries queues email honestly with the gate off and for dispatch with it on", () => {
    const off = planDeliveries(
      { category: "payment_failed" }, [], ["email"], "2026-12-25T15:00:00Z");
    expect(off[1]).toMatchObject({ channel: "email", status: "queued" });
    expect(off[1].detail).toContain("not turned on yet");
    const on = planDeliveries(
      { category: "payment_failed" }, [], ["email"], "2026-12-25T15:00:00Z",
      { emailEnabled: true });
    expect(on[1].detail).toBe("Queued for email delivery.");
  });

  it("canRetryDelivery bounds retries at MAX_EMAIL_ATTEMPTS", () => {
    expect(MAX_EMAIL_ATTEMPTS).toBe(3);
    expect(canRetryDelivery({ channel: "email", status: "failed", attempts: 2 })).toBe(true);
    expect(canRetryDelivery({ channel: "email", status: "failed", attempts: 3 })).toBe(false);
    expect(canRetryDelivery({ channel: "email", status: "delivered", attempts: 1 })).toBe(false);
    // Handed off, outcome unconfirmed (#958): never retryable.
    expect(canRetryDelivery({ channel: "email", status: "unknown", attempts: 1 })).toBe(false);
    // Terminal/quarantined (#966): not_sent and legacy failed-with-
    // handoff rows never retry.
    expect(canRetryDelivery({ channel: "email", status: "not_sent", attempts: 1 })).toBe(false);
    expect(canRetryDelivery({
      channel: "email", status: "failed", attempts: 1,
      provider_handoff_at: "2026-12-28T16:00:00Z",
    })).toBe(false);
    expect(canRetryDelivery({ channel: "sms", status: "failed", attempts: 0 })).toBe(false);
    expect(canRetryDelivery(null)).toBe(false);
  });

  it("renderEmailTemplate fills placeholders, defaults, and leaves typos visible", () => {
    const notification = {
      category: "rent_due", title: "Rent due Friday", body: "$1,600 due.",
    };
    const subscriber = { display_name: "Sam Tenant" };
    expect(renderEmailTemplate(null, notification, subscriber)).toEqual({
      subject: "Rent due Friday", bodyText: "$1,600 due.",
    });
    expect(renderEmailTemplate(
      { subject: "{{subscriber_name}}: {{title}}", body: "{{body}} {{nope}}" },
      notification, subscriber,
    )).toEqual({
      subject: "Sam Tenant: Rent due Friday",
      bodyText: "$1,600 due. {{nope}}",
    });
    expect(renderEmailTemplate(
      { subject: "  ", body: "" },
      { category: "system", title: "Backup done", body: null },
      null,
    )).toEqual({ subject: "Backup done", bodyText: "Backup done" });
  });

  it("validateTemplateInput requires category, subject, and body", () => {
    expect(validateTemplateInput({
      category: "payment_failed", subject: " {{title}} ", body: " {{body}} ",
    })).toEqual({
      ok: true, errors: {},
      value: { category: "payment_failed", subject: "{{title}}", body: "{{body}}" },
    });
    const bad = validateTemplateInput({ category: "nope", subject: "", body: "" });
    expect(bad.ok).toBe(false);
    expect(Object.keys(bad.errors).sort()).toEqual(["body", "category", "subject"]);
  });

  it("paymentFailed content and dedupe key are plain and stable", () => {
    expect(paymentFailedDedupeKey("evt_1", "sub_a"))
      .toBe("payment_failed:evt_1:sub_a");
    const content = paymentFailedNotificationContent({
      amountCents: 160050, failureCode: "card_declined",
      tenantName: "Sam Tenant", propertyLabel: "308 Paula",
    });
    expect(content.category).toBe("payment_failed");
    expect(content.title).toBe("Payment failed: $1600.50");
    expect(content.body).toContain("Sam Tenant at 308 Paula");
    expect(content.body).toContain("card_declined");
    expect(paymentFailedNotificationContent({}).title).toBe("Payment failed");
  });
});
