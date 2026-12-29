import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({
  createAuthenticatedForgeApplication: vi.fn(),
}));
// Email provider double: no test sends to a real person.
const providerSend = vi.fn(async () => ({ messageId: "msg_test" }));
vi.mock("@/infrastructure/notifications/ResendRentalEmailProvider", () => ({
  createResendRentalEmailProvider: () => ({ send: providerSend }),
}));
// Dispatch runs on the server client (#966 boundary); the double
// shares the same in-memory state as the authenticated client.
const serviceHolder = vi.hoisted(() => ({ client: null }));
vi.mock("@/lib/supabase/createRentalWebhookClient", () => ({
  createRentalWebhookClient: () => {
    if (!serviceHolder.client) throw new Error("no service double");
    return serviceHolder.client;
  },
}));
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { GET as getNotifications, POST as postNotification } from "./route";
import { PATCH as patchNotification, DELETE as deleteNotification } from "./[notificationId]/route";
import { GET as getSubscribers, POST as postSubscriber } from "./subscribers/route";
import { PATCH as patchSubscriber, DELETE as deleteSubscriber } from "./subscribers/[subscriberId]/route";
import { GET as getPreferences, PUT as putPreference } from "./preferences/route";
import { GET as getDeliveries } from "./deliveries/route";
import {
  GET as getTemplates,
  PUT as putTemplate,
  DELETE as deleteTemplate,
} from "./templates/route";
import { POST as retryDelivery } from "./deliveries/[deliveryId]/retry/route";

// In-memory table double honoring the eq filters the routes actually
// use, so a route that forgot the owner filter would visibly leak the
// other owner's rows here. Delete simulates the FK rules: subscriber
// delete sets notifications.subscriber_id null and cascades preferences;
// notification delete cascades deliveries. Preference insert enforces
// the unique (owner, subscriber, category, channel). The rpc double
// implements claim_notification_email_delivery (20261228211000):
// atomic check-and-set, so create/retry dispatch is claim-serialized
// here exactly as in production.
function makeClient(
  {
    subscribers = [], notifications = [], preferences = [], deliveries = [],
    templates = [], emailSettings = [],
  } = {},
  { missingTables = [] } = {},
) {
  const state = {
    notification_subscribers: subscribers.map((row) => ({ ...row })),
    notifications: notifications.map((row) => ({ ...row })),
    notification_preferences: preferences.map((row) => ({ ...row })),
    notification_deliveries: deliveries.map((row) => ({ ...row })),
    notification_templates: templates.map((row) => ({ ...row })),
    rental_email_settings: emailSettings.map((row) => ({ ...row })),
    inserted: [],
  };
  function deleteSideEffects(table, removed) {
    for (const row of removed) {
      if (table === "notification_subscribers") {
        for (const notification of state.notifications) {
          if (notification.owner_id === row.owner_id
            && notification.subscriber_id === row.id) {
            notification.subscriber_id = null;
          }
        }
        state.notification_preferences = state.notification_preferences.filter(
          (preference) => !(preference.owner_id === row.owner_id
            && preference.subscriber_id === row.id));
      }
      if (table === "notifications") {
        state.notification_deliveries = state.notification_deliveries.filter(
          (delivery) => !(delivery.owner_id === row.owner_id
            && delivery.notification_id === row.id));
      }
    }
  }
  function uniqueViolation(table, rows) {
    if (table !== "notification_preferences") return null;
    for (const row of rows) {
      if (state.notification_preferences.some((other) =>
        other.owner_id === row.owner_id
        && other.subscriber_id === row.subscriber_id
        && other.category === row.category
        && other.channel === row.channel)) {
        return { code: "23505" };
      }
    }
    return null;
  }
  function from(table) {
    const filters = [];
    let op = "select";
    let payload = null;
    const matched = () =>
      state[table].filter((row) => filters.every(([c, v]) => row[c] === v));
    let returning = false;
    const node = {
      select: vi.fn(() => { if (op === "update") returning = true; return node; }),
      order: vi.fn(() => node),
      eq: vi.fn((column, value) => { filters.push([column, value]); return node; }),
      insert: vi.fn((value) => { op = "insert"; payload = value; return node; }),
      update: vi.fn((value) => { op = "update"; payload = value; return node; }),
      delete: vi.fn(() => { op = "delete"; return node; }),
      maybeSingle: vi.fn(async () => {
        if (missingTables.includes(table)) {
          return { data: null, error: { code: "42P01" } };
        }
        const rows = matched();
        if (op === "update") {
          if (!rows.length) return { data: null, error: null };
          Object.assign(rows[0], payload);
          return { data: rows[0], error: null };
        }
        if (op === "delete") {
          if (!rows.length) return { data: null, error: null };
          state[table] = state[table].filter((row) => row !== rows[0]);
          deleteSideEffects(table, [rows[0]]);
          return { data: rows[0], error: null };
        }
        return { data: rows[0] || null, error: null };
      }),
      then: (resolve, reject) => {
        let result;
        if (missingTables.includes(table)) {
          result = { data: null, error: { code: "42P01" } };
        } else if (op === "insert") {
          const rows = Array.isArray(payload) ? payload : [payload];
          const violation = uniqueViolation(table, rows);
          if (violation) {
            result = { data: null, error: violation };
          } else {
            state.inserted.push({ table, payload });
            for (const row of rows) state[table].push({ ...row });
            result = { data: null, error: null };
          }
        } else if (op === "delete") {
          const rows = matched();
          state[table] = state[table].filter((row) => !rows.includes(row));
          deleteSideEffects(table, rows);
          result = { data: null, error: null };
        } else if (op === "update") {
          const rows = matched();
          for (const row of rows) Object.assign(row, payload);
          result = {
            data: returning ? rows.map((row) => ({ ...row })) : null,
            error: null,
          };
        } else {
          result = { data: matched(), error: null };
        }
        return Promise.resolve(result).then(resolve, reject);
      },
    };
    return node;
  }
  async function rpc(name, params) {
    if (name === "begin_notification_email_handoff") {
      const row = state.notification_deliveries.find((entry) =>
        entry.owner_id === params.p_owner_id && entry.id === params.p_delivery_id);
      if (!row) {
        return { data: { begun: false, reason: "not_found", delivery: null }, error: null };
      }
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
    if (name !== "claim_notification_email_delivery") {
      return { data: null, error: { code: "PGRST202" } };
    }
    const row = state.notification_deliveries.find((entry) =>
      entry.owner_id === params.p_owner_id && entry.id === params.p_delivery_id);
    if (!row) {
      return { data: { claimed: false, reason: "not_found", delivery: null }, error: null };
    }
    const claimable = row.channel === "email"
      && ["queued", "failed"].includes(row.status)
      && (row.attempts || 0) < 3
      && (!row.claim_expires_at
        || new Date(row.claim_expires_at).getTime() <= Date.now());
    if (!claimable) {
      const reason = row.channel !== "email" ? "not_email"
        : row.status === "delivered" ? "already_delivered"
        : row.status === "suppressed" ? "suppressed"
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
  return { client: { from: vi.fn(from), rpc: vi.fn(rpc) }, state };
}

const OWNER = "user_1";
const seed = () => ({
  subscribers: [
    { owner_id: OWNER, id: "sub_a", display_name: "Sam Tenant", kind: "tenant", email: "sam@example.com", phone: null, user_id: null },
    { owner_id: OWNER, id: "sub_b", display_name: "Bayou Plumbing", kind: "vendor", email: null, phone: null, user_id: null },
    { owner_id: "someone_else", id: "sub_x", display_name: "Not Yours", kind: "other", email: null, phone: null, user_id: null },
  ],
  notifications: [
    { owner_id: OWNER, id: "n_a", subscriber_id: "sub_a", category: "rent_due", title: "Rent due Friday", body: "$1,600", link_path: "/forge/rental", read_at: null, created_at: "2026-12-24T15:00:00Z" },
    { owner_id: OWNER, id: "n_b", subscriber_id: null, category: "system", title: "Backup done", body: null, link_path: null, read_at: "2026-12-25T15:00:00Z", created_at: "2026-12-25T15:00:00Z" },
    { owner_id: "someone_else", id: "n_x", subscriber_id: "sub_x", category: "system", title: "Not yours", body: null, link_path: null, read_at: null, created_at: "2026-12-25T16:00:00Z" },
  ],
  preferences: [
    { owner_id: OWNER, id: "pref_a", subscriber_id: "sub_a", category: "rent_due", channel: "email", enabled: false },
    { owner_id: "someone_else", id: "pref_x", subscriber_id: "sub_x", category: "rent_due", channel: "email", enabled: false },
  ],
  deliveries: [
    { owner_id: OWNER, id: "d_a", notification_id: "n_a", channel: "in_app", status: "delivered", detail: "Delivered to the in-app inbox.", attempted_at: "2026-12-24T15:00:00Z", created_at: "2026-12-24T15:00:00Z" },
    { owner_id: "someone_else", id: "d_x", notification_id: "n_x", channel: "in_app", status: "delivered", detail: null, attempted_at: null, created_at: "2026-12-25T16:00:00Z" },
  ],
});

function auth(client) {
  serviceHolder.client = client;
  createAuthenticatedForgeApplication.mockResolvedValue({
    user: { id: OWNER }, effectiveOwnerId: OWNER, supabaseClient: client,
  });
}
function request(method, body, query = "") {
  return new Request(`https://test/api/forge/notifications${query}`, {
    method, headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("notifications inbox API", () => {
  beforeEach(() => vi.clearAllMocks());

  it("GET returns only the owner's inbox, unread first, with badge count", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const response = await getNotifications(request("GET"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.notifications.map((row) => row.id)).toEqual(["n_a", "n_b"]);
    expect(body.notifications[0].subscriber_name).toBe("Sam Tenant");
    expect(body.unreadCount).toBe(1);
  });

  it("GET filters by search, category, and unread; badge stays whole-inbox", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const bySearch = await (await getNotifications(request("GET", undefined, "?q=backup"))).json();
    expect(bySearch.notifications.map((row) => row.id)).toEqual(["n_b"]);
    expect(bySearch.unreadCount).toBe(1);
    const byCategory = await (await getNotifications(request("GET", undefined, "?category=rent_due"))).json();
    expect(byCategory.notifications.map((row) => row.id)).toEqual(["n_a"]);
    const unread = await (await getNotifications(request("GET", undefined, "?unread=1"))).json();
    expect(unread.notifications.map((row) => row.id)).toEqual(["n_a"]);
  });

  it("POST creates inbox row + delivery log: in-app delivered, email suppressed, sms queued log-only", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await postNotification(request("POST", {
      title: "Rent due Friday", category: "rent_due", subscriberId: "sub_a",
      channels: ["email", "sms"],
    }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.message).toContain('Saved notification "Rent due Friday" for Sam Tenant.');
    expect(body.message).toContain("Email suppressed by preferences");
    expect(body.message).toContain("nothing sent");
    const created = state.notifications.find((row) => row.id === body.notificationId);
    expect(created).toMatchObject({ owner_id: OWNER, subscriber_id: "sub_a", read_at: null });
    const logged = state.notification_deliveries
      .filter((row) => row.notification_id === body.notificationId);
    expect(logged.map((row) => [row.channel, row.status])).toEqual([
      ["in_app", "delivered"],
      ["email", "suppressed"],
      ["sms", "queued"],
    ]);
    expect(logged[2].detail).toContain("log only");
  });

  it("POST without channels logs in-app only; unassigned defaults all enabled", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await postNotification(request("POST", {
      title: "System note", channels: ["push"],
    }));
    const body = await response.json();
    const logged = state.notification_deliveries
      .filter((row) => row.notification_id === body.notificationId);
    expect(logged.map((row) => [row.channel, row.status])).toEqual([
      ["in_app", "delivered"],
      ["push", "queued"],
    ]);
  });

  it("POST refuses blank title, bad category/link/channel, other owner's subscriber", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    expect((await postNotification(request("POST", { title: " " }))).status).toBe(400);
    expect((await postNotification(request("POST", { title: "X", category: "spam" }))).status).toBe(400);
    expect((await postNotification(request("POST", { title: "X", linkPath: "https://evil.example" }))).status).toBe(400);
    expect((await postNotification(request("POST", { title: "X", channels: ["pigeon"] }))).status).toBe(400);
    expect((await postNotification(request("POST", { title: "X", subscriberId: "sub_x" }))).status).toBe(400);
    expect(state.notifications).toHaveLength(3);
  });

  it("PATCH marks read/unread and edits; 404s on another owner's", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const read = await patchNotification(request("PATCH", { read: true }),
      { params: Promise.resolve({ notificationId: "n_a" }) });
    expect(read.status).toBe(200);
    expect((await read.json()).message).toBe('Marked "Rent due Friday" as read.');
    expect(state.notifications[0].read_at).not.toBeNull();
    const unread = await patchNotification(request("PATCH", { read: false }),
      { params: Promise.resolve({ notificationId: "n_a" }) });
    expect((await unread.json()).message).toBe('Marked "Rent due Friday" as unread.');
    expect(state.notifications[0].read_at).toBeNull();
    const edit = await patchNotification(request("PATCH", { title: "Rent due Saturday" }),
      { params: Promise.resolve({ notificationId: "n_a" }) });
    expect(edit.status).toBe(200);
    expect(state.notifications[0].title).toBe("Rent due Saturday");
    const missing = await patchNotification(request("PATCH", { read: true }),
      { params: Promise.resolve({ notificationId: "n_x" }) });
    expect(missing.status).toBe(404);
    expect(state.notifications[2].read_at).toBeNull();
    expect((await patchNotification(request("PATCH", {}),
      { params: Promise.resolve({ notificationId: "n_a" }) })).status).toBe(400);
  });

  it("DELETE removes the notification and its delivery log; 404 other owner", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await deleteNotification(request("DELETE"),
      { params: Promise.resolve({ notificationId: "n_a" }) });
    expect(response.status).toBe(200);
    expect((await response.json()).message)
      .toBe('Deleted notification "Rent due Friday". Its delivery log went with it.');
    expect(state.notifications.map((row) => row.id)).toEqual(["n_b", "n_x"]);
    expect(state.notification_deliveries.map((row) => row.id)).toEqual(["d_x"]);
    expect((await deleteNotification(request("DELETE"),
      { params: Promise.resolve({ notificationId: "n_x" }) })).status).toBe(404);
  });

  it("DELETE refuses a handed-off/quarantined notification and points at hide; PATCH hide/unhide preserves the log (#971)", async () => {
    const seeded = seed();
    seeded.deliveries = [
      ...seeded.deliveries,
      {
        owner_id: OWNER, id: "d_unknown", notification_id: "n_a", channel: "email",
        status: "unknown", detail: "Handed to the provider; outcome not confirmed.",
        attempts: 1, attempted_at: "2026-12-25T15:00:00Z",
        created_at: "2026-12-25T15:00:00Z",
        provider_handoff_at: "2026-12-25T15:00:00Z",
      },
    ];
    const { client, state } = makeClient(seeded);
    auth(client);
    const refused = await deleteNotification(request("DELETE"),
      { params: Promise.resolve({ notificationId: "n_a" }) });
    expect(refused.status).toBe(409);
    const refusedBody = await refused.json();
    expect(refusedBody.error).toMatch(/cannot be deleted/i);
    expect(refusedBody.error).toMatch(/hide/i);
    // Nothing was erased: notification + delivery identity intact.
    expect(state.notifications.map((row) => row.id)).toContain("n_a");
    expect(state.notification_deliveries.map((row) => row.id)).toContain("d_unknown");
    // Safe hide path: hidden from the inbox list + badge, log kept.
    const hide = await patchNotification(request("PATCH", { hidden: true }),
      { params: Promise.resolve({ notificationId: "n_a" }) });
    expect(hide.status).toBe(200);
    expect(state.notifications.find((row) => row.id === "n_a").hidden_at).toBeTruthy();
    const listed = await (await getNotifications(request("GET"))).json();
    expect(listed.notifications.map((row) => row.id)).toEqual(["n_b"]);
    expect(listed.unreadCount).toBe(0);
    const withHidden = await (await getNotifications(
      request("GET", undefined, "?hidden=1"))).json();
    expect(withHidden.notifications.map((row) => row.id)).toContain("n_a");
    const unhide = await patchNotification(request("PATCH", { hidden: false }),
      { params: Promise.resolve({ notificationId: "n_a" }) });
    expect(unhide.status).toBe(200);
    expect(state.notifications.find((row) => row.id === "n_a").hidden_at).toBeNull();
    expect(state.notification_deliveries.map((row) => row.id)).toContain("d_unknown");
  });

  it("503 notApplied when the migration is not applied", async () => {
    const { client } = makeClient(seed(), {
      missingTables: ["notifications", "notification_subscribers",
        "notification_preferences", "notification_deliveries"],
    });
    auth(client);
    const response = await getNotifications(request("GET"));
    expect(response.status).toBe(503);
    expect((await response.json()).notApplied).toBe(true);
    expect((await postNotification(request("POST", { title: "X" }))).status).toBe(503);
    expect((await getSubscribers(request("GET"))).status).toBe(503);
    expect((await getDeliveries(request("GET"))).status).toBe(503);
  });
});

describe("subscribers API", () => {
  beforeEach(() => vi.clearAllMocks());

  it("GET lists only the owner's subscribers with counts, sorted by name", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const body = await (await getSubscribers(request("GET"))).json();
    expect(body.subscribers.map((row) => [row.display_name, row.notificationCount, row.unreadCount]))
      .toEqual([["Bayou Plumbing", 0, 0], ["Sam Tenant", 1, 1]]);
    const filtered = await (await getSubscribers(request("GET", undefined, "?q=tenant"))).json();
    expect(filtered.subscribers.map((row) => row.id)).toEqual(["sub_a"]);
  });

  it("POST creates; refuses blank name, bad kind/email", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await postSubscriber(request("POST", {
      displayName: "Casey CPA", kind: "professional", email: "casey@example.com",
    }));
    expect(response.status).toBe(200);
    expect((await response.json()).message).toBe("Saved subscriber Casey CPA.");
    expect(state.notification_subscribers.at(-1)).toMatchObject({
      owner_id: OWNER, display_name: "Casey CPA", kind: "professional",
    });
    expect((await postSubscriber(request("POST", { displayName: " " }))).status).toBe(400);
    expect((await postSubscriber(request("POST", { displayName: "X", kind: "friend" }))).status).toBe(400);
    expect((await postSubscriber(request("POST", { displayName: "X", email: "nope" }))).status).toBe(400);
  });

  it("PATCH edits own, 404s on another owner's", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const ok = await patchSubscriber(request("PATCH", { phone: "555-0100" }),
      { params: Promise.resolve({ subscriberId: "sub_a" }) });
    expect(ok.status).toBe(200);
    expect(state.notification_subscribers[0].phone).toBe("555-0100");
    const missing = await patchSubscriber(request("PATCH", { phone: "x" }),
      { params: Promise.resolve({ subscriberId: "sub_x" }) });
    expect(missing.status).toBe(404);
    expect(state.notification_subscribers[2].phone).toBeNull();
  });

  it("DELETE keeps notifications unassigned, states the count, removes preferences", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await deleteSubscriber(request("DELETE"),
      { params: Promise.resolve({ subscriberId: "sub_a" }) });
    expect(response.status).toBe(200);
    expect((await response.json()).message).toContain(
      "Their 1 notification stays in the inbox, now unassigned.");
    expect(state.notifications[0].subscriber_id).toBeNull();
    expect(state.notification_preferences.map((row) => row.id)).toEqual(["pref_x"]);
    expect((await deleteSubscriber(request("DELETE"),
      { params: Promise.resolve({ subscriberId: "sub_x" }) })).status).toBe(404);
  });
});

describe("preferences API", () => {
  beforeEach(() => vi.clearAllMocks());

  it("GET returns the effective matrix with defaults + overrides", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const response = await getPreferences(request("GET", undefined, "?subscriberId=sub_a"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.subscriberName).toBe("Sam Tenant");
    expect(body.preferences).toHaveLength(40);
    expect(body.preferences.find((row) => row.category === "rent_due" && row.channel === "email"))
      .toEqual({ category: "rent_due", channel: "email", enabled: false, explicit: true });
    expect(body.preferences.find((row) => row.category === "rent_due" && row.channel === "sms"))
      .toEqual({ category: "rent_due", channel: "sms", enabled: true, explicit: false });
  });

  it("GET requires a subscriber and 404s on another owner's", async () => {
    const { client } = makeClient(seed());
    auth(client);
    expect((await getPreferences(request("GET"))).status).toBe(400);
    expect((await getPreferences(request("GET", undefined, "?subscriberId=sub_x"))).status).toBe(404);
  });

  it("PUT upserts: insert new, then update the same row", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const inserted = await putPreference(request("PUT", {
      subscriberId: "sub_a", category: "rent_due", channel: "sms", enabled: false,
    }));
    expect(inserted.status).toBe(200);
    expect((await inserted.json()).message)
      .toBe("Text message for rent due is now off for Sam Tenant.");
    const updated = await putPreference(request("PUT", {
      subscriberId: "sub_a", category: "rent_due", channel: "sms", enabled: true,
    }));
    expect(updated.status).toBe(200);
    const rows = state.notification_preferences
      .filter((row) => row.subscriber_id === "sub_a" && row.channel === "sms");
    expect(rows).toHaveLength(1);
    expect(rows[0].enabled).toBe(true);
    // Existing override updates in place too.
    await putPreference(request("PUT", {
      subscriberId: "sub_a", category: "rent_due", channel: "email", enabled: true,
    }));
    expect(state.notification_preferences.find((row) => row.id === "pref_a").enabled).toBe(true);
  });

  it("PUT refuses bad input and another owner's subscriber", async () => {
    const { client } = makeClient(seed());
    auth(client);
    expect((await putPreference(request("PUT", {
      subscriberId: "sub_a", category: "spam", channel: "email", enabled: false,
    }))).status).toBe(400);
    expect((await putPreference(request("PUT", {
      subscriberId: "sub_a", category: "rent_due", channel: "email", enabled: "off",
    }))).status).toBe(400);
    expect((await putPreference(request("PUT", {
      subscriberId: "sub_x", category: "rent_due", channel: "email", enabled: false,
    }))).status).toBe(400);
  });
});

describe("deliveries API", () => {
  beforeEach(() => vi.clearAllMocks());

  it("GET lists only the owner's log with notification titles, filterable", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const body = await (await getDeliveries(request("GET"))).json();
    expect(body.deliveries.map((row) => [row.id, row.notification_title]))
      .toEqual([["d_a", "Rent due Friday"]]);
    const filtered = await (await getDeliveries(
      request("GET", undefined, "?status=queued"))).json();
    expect(filtered.deliveries).toEqual([]);
    const byNotification = await (await getDeliveries(
      request("GET", undefined, "?notificationId=n_a"))).json();
    expect(byNotification.deliveries).toHaveLength(1);
  });
});

describe("notifications slice 2 email API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    providerSend.mockResolvedValue({ messageId: "msg_test" });
    delete process.env.FORGE_NOTIFICATIONS_EMAIL_ENABLED;
  });

  it("POST with email channel and gate off queues honestly and sends nothing", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await postNotification(request("POST", {
      title: "Heads up", category: "system", subscriberId: "sub_a",
      channels: ["email"],
    }));
    const body = await response.json();
    expect(body.message).toContain("sending not turned on yet, nothing sent");
    const logged = state.notification_deliveries
      .filter((row) => row.notification_id === body.notificationId);
    expect(logged.map((row) => [row.channel, row.status])).toEqual([
      ["in_app", "delivered"], ["email", "queued"],
    ]);
    expect(providerSend).not.toHaveBeenCalled();
  });

  it("POST with gate on dispatches email through the provider double", async () => {
    process.env.FORGE_NOTIFICATIONS_EMAIL_ENABLED = "true";
    const seeded = seed();
    seeded.emailSettings = [{
      owner_id: OWNER, provider: "resend", sender_name: "FORGE",
      sender_email: "notices@example.com", status: "active",
    }];
    const { client, state } = makeClient(seeded);
    auth(client);
    const response = await postNotification(request("POST", {
      title: "Heads up", body: "Details here.", category: "system",
      subscriberId: "sub_a", channels: ["email"],
    }));
    const body = await response.json();
    expect(body.message).toContain("Email delivered");
    const logged = state.notification_deliveries
      .filter((row) => row.notification_id === body.notificationId);
    expect(logged.find((row) => row.channel === "email")).toMatchObject({
      status: "delivered", attempts: 1, provider_message_id: "msg_test",
    });
    expect(providerSend).toHaveBeenCalledWith(expect.objectContaining({
      recipient: "sam@example.com", subject: "Heads up",
    }));
  });

  it("templates: defaults listed, save replaces, delete reverts to default", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const listed = await (await getTemplates()).json();
    expect(listed.templates).toHaveLength(10);
    expect(listed.templates.every((row) => row.isDefault)).toBe(true);

    const saved = await putTemplate(request("PUT", {
      category: "payment_failed",
      subject: "Alert: {{title}}", body: "{{body}}",
    }));
    expect((await saved.json()).message).toContain("Saved the payment failed email template");
    expect(state.notification_templates).toHaveLength(1);

    const replaced = await putTemplate(request("PUT", {
      category: "payment_failed", subject: "New subject", body: "New body",
    }));
    expect(replaced.status).toBe(200);
    expect(state.notification_templates).toHaveLength(1);
    expect(state.notification_templates[0].subject).toBe("New subject");

    const afterSave = await (await getTemplates()).json();
    expect(afterSave.templates.find((row) => row.category === "payment_failed"))
      .toMatchObject({ isDefault: false, subject: "New subject" });

    const deleted = await deleteTemplate(
      request("DELETE", undefined, "?category=payment_failed"));
    expect((await deleted.json()).message).toContain("built-in default");
    expect(state.notification_templates).toHaveLength(0);

    const bad = await putTemplate(request("PUT", {
      category: "nope", subject: "", body: "",
    }));
    expect(bad.status).toBe(400);
  });

  it("retry: gate off refuses honestly; capped row refuses; failed row retries to delivered", async () => {
    const seeded = seed();
    seeded.deliveries = [
      ...seeded.deliveries,
      {
        owner_id: OWNER, id: "d_fail", notification_id: "n_a", channel: "email",
        status: "failed", detail: "Failed: provider down.", attempts: 1,
        attempted_at: "2026-12-25T15:00:00Z", created_at: "2026-12-25T15:00:00Z",
      },
      {
        owner_id: OWNER, id: "d_unknown", notification_id: "n_a", channel: "email",
        status: "unknown", detail: "Handed to the email provider; outcome not confirmed.",
        attempts: 1, attempted_at: "2026-12-25T15:00:00Z",
        created_at: "2026-12-25T15:00:00Z",
        provider_handoff_at: "2026-12-25T15:00:00Z",
        provider_handoff_token: "token-old",
      },
      {
        owner_id: OWNER, id: "d_not_sent", notification_id: "n_a", channel: "email",
        status: "not_sent", detail: "Confirmed not sent; closed.",
        attempts: 1, attempted_at: "2026-12-25T15:00:00Z",
        created_at: "2026-12-25T15:00:00Z",
        provider_handoff_at: "2026-12-25T15:00:00Z",
      },
      {
        owner_id: OWNER, id: "d_cap", notification_id: "n_a", channel: "email",
        status: "failed", detail: "Failed. Retry limit reached (3 attempts).",
        attempts: 3, attempted_at: "2026-12-25T15:00:00Z",
        created_at: "2026-12-25T15:00:00Z",
      },
    ];
    seeded.emailSettings = [{
      owner_id: OWNER, provider: "resend", sender_name: "FORGE",
      sender_email: "notices@example.com", status: "active",
    }];
    // n_a is rent_due and sub_a opted email off for rent_due in the
    // seed; clear that so the retry can actually send.
    seeded.preferences = seeded.preferences.filter((row) => row.id !== "pref_a");
    const { client, state } = makeClient(seeded);
    auth(client);
    const params = (deliveryId) => ({ params: Promise.resolve({ deliveryId }) });

    const gateOff = await retryDelivery(request("POST"), params("d_fail"));
    expect(gateOff.status).toBe(409);
    expect((await gateOff.json()).error).toContain("not turned on yet");
    expect(providerSend).not.toHaveBeenCalled();

    process.env.FORGE_NOTIFICATIONS_EMAIL_ENABLED = "true";
    const unknown = await retryDelivery(request("POST"), params("d_unknown"));
    expect(unknown.status).toBe(409);
    expect((await unknown.json()).error).toContain("not confirmed");
    expect(providerSend).not.toHaveBeenCalled();

    // Terminal/quarantined (#966/#971): not_sent never retries and
    // the refusal must not advise creating a replacement -- the
    // original invocation may still complete.
    const notSent = await retryDelivery(request("POST"), params("d_not_sent"));
    expect(notSent.status).toBe(409);
    const notSentError = (await notSent.json()).error;
    expect(notSentError).toMatch(/quarantin/i);
    expect(notSentError).not.toMatch(/create a new notification/i);
    expect(notSentError).not.toMatch(/confirmed not sent/i);
    expect(providerSend).not.toHaveBeenCalled();

    const capped = await retryDelivery(request("POST"), params("d_cap"));
    expect(capped.status).toBe(409);
    expect((await capped.json()).error).toContain("Retry limit reached (3 attempts)");

    const retried = await retryDelivery(request("POST"), params("d_fail"));
    const retriedBody = await retried.json();
    expect(retriedBody).toMatchObject({ success: true, status: "delivered", attempts: 2 });
    expect(state.notification_deliveries.find((row) => row.id === "d_fail"))
      .toMatchObject({ status: "delivered", provider_message_id: "msg_test" });

    const again = await retryDelivery(request("POST"), params("d_fail"));
    expect(again.status).toBe(409);
    expect((await again.json()).error).toContain("already delivered");
  });
});
