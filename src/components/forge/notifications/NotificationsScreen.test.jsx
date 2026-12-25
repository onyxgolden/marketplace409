// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import NotificationsScreen from "./NotificationsScreen";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const NOTIFICATIONS = [
  {
    id: "n_a", subscriber_id: "sub_a", subscriber_name: "Sam Tenant",
    category: "rent_due", title: "Rent due Friday", body: "$1,600",
    link_path: "/forge/rental", read_at: null,
    created_at: "2026-12-24T15:00:00Z",
  },
  {
    id: "n_b", subscriber_id: null, subscriber_name: null,
    category: "system", title: "Backup done", body: null,
    link_path: null, read_at: "2026-12-25T15:00:00Z",
    created_at: "2026-12-25T15:00:00Z",
  },
];
const SUBSCRIBERS = [
  {
    id: "sub_a", display_name: "Sam Tenant", kind: "tenant",
    email: "sam@example.com", phone: null, notificationCount: 1, unreadCount: 1,
  },
];
const DELIVERIES = [
  {
    id: "d_a", notification_id: "n_a", notification_title: "Rent due Friday",
    channel: "email", status: "suppressed",
    detail: "Suppressed: email is turned off for rent due in this subscriber's preferences. Nothing was sent.",
    created_at: "2026-12-24T15:00:00Z",
  },
  {
    id: "d_b", notification_id: "n_a", notification_title: "Rent due Friday",
    channel: "in_app", status: "delivered",
    detail: "Delivered to the in-app inbox.",
    created_at: "2026-12-24T15:00:00Z",
  },
  {
    id: "d_c", notification_id: "n_a", notification_title: "Rent due Friday",
    channel: "email", status: "failed", attempts: 1,
    detail: "Failed: Resend rejected email delivery (422).",
    created_at: "2026-12-24T16:00:00Z",
  },
];
const TEMPLATES = [
  {
    id: null, category: "payment_failed", subject: "{{title}}",
    body: "{{body}}", isDefault: true,
  },
];
const PREFERENCES = [
  { category: "rent_due", channel: "in_app", enabled: true, explicit: false },
  { category: "rent_due", channel: "email", enabled: false, explicit: true },
  { category: "rent_due", channel: "sms", enabled: true, explicit: false },
  { category: "rent_due", channel: "push", enabled: true, explicit: false },
];

function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<NotificationsScreen />));
  return { container, root };
}
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("NotificationsScreen", () => {
  let mounted;
  let fetchCalls;
  beforeEach(() => {
    fetchCalls = [];
    vi.stubGlobal("fetch", vi.fn(async (path, options = {}) => {
      fetchCalls.push([String(path), options]);
      const method = options.method || "GET";
      if (method !== "GET") {
        return {
          ok: true,
          json: async () => ({ success: true, message: "Marked \"Rent due Friday\" as read." }),
        };
      }
      return {
        ok: true,
        json: async () =>
          String(path).includes("/subscribers")
            ? { success: true, subscribers: SUBSCRIBERS }
            : String(path).includes("/templates")
              ? { success: true, templates: TEMPLATES }
              : String(path).includes("/preferences")
              ? { success: true, subscriberId: "sub_a", preferences: PREFERENCES }
              : String(path).includes("/deliveries")
                ? { success: true, deliveries: DELIVERIES }
                : { success: true, notifications: NOTIFICATIONS, unreadCount: 1 },
      };
    }));
  });
  afterEach(() => {
    if (mounted) {
      act(() => mounted.root.unmount());
      mounted.container.remove();
      mounted = null;
    }
    vi.unstubAllGlobals();
  });

  it("renders inbox with unread badge, subscriber, categories, and actions", async () => {
    mounted = mount();
    await flush();
    const text = mounted.container.textContent;
    expect(text).toContain("Notifications");
    expect(text).toContain("1 unread");
    expect(text).toContain("Rent due Friday");
    expect(text).toContain("for Sam Tenant");
    expect(text).toContain("Rent due");
    expect(text).toContain("Backup done");
    expect(text).toContain("log-only");
    const buttons = [...mounted.container.querySelectorAll("button")]
      .map((button) => button.textContent);
    expect(buttons).toContain("Mark read");
    expect(buttons).toContain("Mark unread");
    expect(buttons).toContain("Add notification");
    expect(buttons).toContain("Add subscriber");
    expect(buttons.filter((label) => label === "Delete").length).toBeGreaterThanOrEqual(3);
  });

  it("renders subscribers, preference toggles, and the delivery log", async () => {
    mounted = mount();
    await flush();
    const text = mounted.container.textContent;
    expect(text).toContain("Subscribers");
    expect(text).toContain("sam@example.com");
    expect(text).toContain("Channel preferences");
    expect(text).toContain("Delivery log");
    expect(text).toContain("Suppressed");
    expect(text).toContain("Delivered to the in-app inbox.");
    const emailToggle = mounted.container
      .querySelector('input[aria-label="Rent due Email"]');
    expect(emailToggle).not.toBeNull();
    expect(emailToggle.checked).toBe(false);
    const smsToggle = mounted.container
      .querySelector('input[aria-label="Rent due Text message"]');
    expect(smsToggle.checked).toBe(true);
    // Every category x channel cell renders a toggle (10 x 4).
    const toggles = [...mounted.container.querySelectorAll("input[type='checkbox']")]
      .filter((input) => (input.getAttribute("aria-label") || "").includes(" "));
    expect(toggles.length).toBeGreaterThanOrEqual(40);
  });

  it("mark read posts the PATCH and shows the plain-words confirmation", async () => {
    mounted = mount();
    await flush();
    const markRead = [...mounted.container.querySelectorAll("button")]
      .find((button) => button.textContent === "Mark read");
    await act(async () => markRead.click());
    await flush();
    const patch = fetchCalls.find(([, options]) => options.method === "PATCH");
    expect(patch[0]).toBe("/api/forge/notifications/n_a");
    expect(JSON.parse(patch[1].body)).toEqual({ read: true });
    expect(mounted.container.textContent)
      .toContain('Marked "Rent due Friday" as read.');
  });

  it("renders email templates editor and a retry button on failed email", async () => {
    mounted = mount();
    await flush();
    const text = mounted.container.textContent;
    expect(text).toContain("Email templates");
    expect(text).toContain("Attempts: 1 of 3");
    const subject = mounted.container
      .querySelector('input[aria-label="Template subject"]');
    expect(subject.value).toBe("{{title}}");
    const buttons = [...mounted.container.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent)).toContain("Save template");
    expect(buttons.map((button) => button.textContent)).toContain("Delete saved template");
    const retry = buttons.find((button) => button.textContent === "Retry email");
    expect(retry).toBeTruthy();
    await act(async () => retry.click());
    await flush();
    const retryCall = fetchCalls.find(([path]) => path.includes("/retry"));
    expect(retryCall[0]).toBe("/api/forge/notifications/deliveries/d_c/retry");
    expect(retryCall[1].method).toBe("POST");
  });

  it("shows the not-applied banner instead of a broken screen (negative control)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      json: async () => ({
        error: "Notifications are not available yet — the database change for this feature has not been applied.",
        notApplied: true,
      }),
    })));
    mounted = mount();
    await flush();
    expect(mounted.container.textContent).toContain("has not been applied");
  });
});
