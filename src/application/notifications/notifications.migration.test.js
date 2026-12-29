// FORGE Notifications slice 1 -- migration proof against real
// PostgreSQL (PGlite). Applies the SHIPPED migration SQL read from disk
// and proves:
//   - shape: subscriber, notification (optionally for a subscriber),
//     preference override, delivery log row; kind/category/channel/
//     status enums, blank names/titles, bad email, non-path link refused;
//   - composite FKs: notification/preference cannot point at another
//     owner's subscriber, delivery cannot point at another owner's
//     notification, even on a direct write;
//   - delete rules: deleting a subscriber keeps notifications with
//     subscriber_id null and removes preferences; deleting a
//     notification removes its delivery log;
//   - preference uniqueness: one row per subscriber/category/channel;
//   - RLS: owner sees own rows, co-owner (has_workspace_access) sees the
//     shared workspace, stranger sees nothing and cannot write into it,
//     anon has no table access at all.
// Roles, auth.uid(), workspace_members, and has_workspace_access() mirror
// production (20260829000100); only those prerequisites are stubbed.
// service_role carries BYPASSRLS and ALTER DEFAULT PRIVILEGES ambiently
// grant full table privileges + EXECUTE to the API roles, matching the
// documented production authority model (20260912020000), so the #974
// grant-contract assertions run against the real privilege shape.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const HERE = dirname(fileURLToPath(import.meta.url));
const it60 = (name, fn) => it(name, fn, 60000);
const OWNER_A = "11111111-1111-4111-8111-111111111111";
const OWNER_B = "22222222-2222-4222-8222-222222222222";
const CO_OWNER = "33333333-3333-4333-8333-333333333333";

const PREREQ_SQL = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
  -- Production authority model (20260912020000): migrations run as
  -- supabase_admin, whose ALTER DEFAULT PRIVILEGES ambiently grant
  -- FULL table privileges and EXECUTE to anon/authenticated/
  -- service_role on every new object, and service_role carries
  -- BYPASSRLS. Reproduce both here so grant-contract assertions
  -- exercise the real production shape, not a weaker local one:
  -- a bare positive grant must not be mistaken for a restriction.
  alter default privileges
    grant all on tables to anon, authenticated, service_role;
  alter default privileges
    grant all on sequences to anon, authenticated, service_role;
  alter default privileges
    grant execute on functions to anon, authenticated, service_role;
  create schema auth;
  create or replace function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('app.test_uid', true), '')::uuid
  $$;
  create table workspace_members (
    owner_id text not null,
    member_user_id uuid not null,
    status text not null,
    role text not null
  );
  create or replace function public.has_workspace_access(p_owner_id text)
  returns boolean language sql stable security definer
  set search_path = public set row_security = off as $$
    select p_owner_id = auth.uid()::text
      or exists (
        select 1 from workspace_members
        where owner_id = p_owner_id
          and member_user_id = auth.uid()
          and status = 'active'
          and role = 'co_owner'
      );
  $$;
  revoke all on function public.has_workspace_access(text) from public;
  grant execute on function public.has_workspace_access(text) to authenticated;
  insert into workspace_members values ('${OWNER_A}', '${CO_OWNER}', 'active', 'co_owner');
`;

function migrationSql() {
  return readFileSync(
    join(HERE, "..", "..", "..", "supabase", "migrations",
      "20261225130000_forge_notifications_inbox.sql"),
    "utf8",
  );
}

function slice2MigrationSql() {
  return readFileSync(
    join(HERE, "..", "..", "..", "supabase", "migrations",
      "20261225140000_forge_notifications_email.sql"),
    "utf8",
  );
}

function atomicMigrationSql() {
  return readFileSync(
    join(HERE, "..", "..", "..", "supabase", "migrations",
      "20261228110000_forge_notifications_atomic_delivery.sql"),
    "utf8",
  );
}

function outboxMigrationSql() {
  return readFileSync(
    join(HERE, "..", "..", "..", "supabase", "migrations",
      "20261228211000_forge_notifications_payment_failed_outbox.sql"),
    "utf8",
  );
}

function boundaryMigrationSql() {
  return readFileSync(
    join(HERE, "..", "..", "..", "supabase", "migrations",
      "20261228251000_forge_notifications_unknown_boundary_fix966.sql"),
    "utf8",
  );
}

function tombstoneMigrationSql() {
  return readFileSync(
    join(HERE, "..", "..", "..", "supabase", "migrations",
      "20261228260000_forge_notifications_tombstone_fix971.sql"),
    "utf8",
  );
}

function serviceRoleGrantContractMigrationSql() {
  return readFileSync(
    join(HERE, "..", "..", "..", "supabase", "migrations",
      "20261229020000_forge_notifications_service_role_grant_contract_fix974.sql"),
    "utf8",
  );
}

function handoffFairnessMigrationSql() {
  return readFileSync(
    join(HERE, "..", "..", "..", "supabase", "migrations",
      "20261228242000_forge_notifications_handoff_fairness_fix958.sql"),
    "utf8",
  );
}

let db;
beforeEach(async () => {
  db = new PGlite();
  await db.exec(PREREQ_SQL);
  await db.exec(migrationSql());
  await db.exec(slice2MigrationSql());
  await db.exec(atomicMigrationSql());
  await db.exec(outboxMigrationSql());
  await db.exec(handoffFairnessMigrationSql());
  await db.exec(boundaryMigrationSql());
  await db.exec(tombstoneMigrationSql());
  await db.exec(serviceRoleGrantContractMigrationSql());
}, 60000);
afterEach(async () => {
  await db.close();
}, 60000);

async function asUser(uid, sql) {
  await db.exec(`set role authenticated; select set_config('app.test_uid', '${uid}', false);`);
  try {
    return await db.query(sql);
  } finally {
    await db.exec(`reset role; select set_config('app.test_uid', '', false);`);
  }
}

const insertSubscriber = (owner, id, name = "Sam Tenant", kind = "tenant") =>
  `insert into notification_subscribers (owner_id, id, display_name, kind)
   values ('${owner}', '${id}', '${name}', '${kind}')`;
const insertNotification = (owner, id, subscriberId = null, category = "rent_due") =>
  `insert into notifications (owner_id, id, subscriber_id, category, title)
   values ('${owner}', '${id}', ${subscriberId ? `'${subscriberId}'` : "null"}, '${category}', 'Rent due Friday')`;
const insertPreference = (owner, id, subscriberId, category = "rent_due", channel = "email", enabled = "false") =>
  `insert into notification_preferences (owner_id, id, subscriber_id, category, channel, enabled)
   values ('${owner}', '${id}', '${subscriberId}', '${category}', '${channel}', ${enabled})`;
const insertDelivery = (owner, id, notificationId, channel = "in_app", status = "delivered") =>
  `insert into notification_deliveries (owner_id, id, notification_id, channel, status)
   values ('${owner}', '${id}', '${notificationId}', '${channel}', '${status}')`;

describe("notifications inbox migration", () => {
  it60("stores subscribers, notifications, preferences, deliveries with defaults", async () => {
    await asUser(OWNER_A, insertSubscriber(OWNER_A, "sub_a"));
    await asUser(OWNER_A, insertNotification(OWNER_A, "n_a", "sub_a"));
    await asUser(OWNER_A, insertNotification(OWNER_A, "n_b", null, "system"));
    await asUser(OWNER_A, insertPreference(OWNER_A, "pref_a", "sub_a"));
    await asUser(OWNER_A, insertDelivery(OWNER_A, "d_a", "n_a"));
    await asUser(OWNER_A, insertDelivery(OWNER_A, "d_b", "n_a", "email", "suppressed"));
    const notifications = await asUser(OWNER_A,
      "select id, subscriber_id, read_at from notifications order by id");
    expect(notifications.rows).toEqual([
      { id: "n_a", subscriber_id: "sub_a", read_at: null },
      { id: "n_b", subscriber_id: null, read_at: null },
    ]);
    const preferences = await asUser(OWNER_A,
      "select category, channel, enabled from notification_preferences");
    expect(preferences.rows).toEqual([
      { category: "rent_due", channel: "email", enabled: false },
    ]);
    const deliveries = await asUser(OWNER_A,
      "select channel, status from notification_deliveries order by id");
    expect(deliveries.rows).toEqual([
      { channel: "in_app", status: "delivered" },
      { channel: "email", status: "suppressed" },
    ]);
    // Minimal insert defaults: kind other, category other, enabled true,
    // delivery status queued.
    await asUser(OWNER_A,
      `insert into notification_subscribers (owner_id, id, display_name)
       values ('${OWNER_A}', 'sub_min', 'Minimal')`);
    await asUser(OWNER_A,
      `insert into notifications (owner_id, id, title)
       values ('${OWNER_A}', 'n_min', 'Hi')`);
    await asUser(OWNER_A,
      `insert into notification_preferences (owner_id, id, subscriber_id, category, channel)
       values ('${OWNER_A}', 'pref_min', 'sub_min', 'system', 'push')`);
    await asUser(OWNER_A,
      `insert into notification_deliveries (owner_id, id, notification_id, channel)
       values ('${OWNER_A}', 'd_min', 'n_min', 'push')`);
    const defaults = await asUser(OWNER_A,
      `select (select kind from notification_subscribers where id = 'sub_min') as kind,
              (select category from notifications where id = 'n_min') as category,
              (select enabled from notification_preferences where id = 'pref_min') as enabled,
              (select status from notification_deliveries where id = 'd_min') as status`);
    expect(defaults.rows).toEqual([
      { kind: "other", category: "other", enabled: true, status: "queued" },
    ]);
    // Same subscriber id under a different owner is a different workspace.
    await asUser(OWNER_B, insertSubscriber(OWNER_B, "sub_a"));
  });

  it60("refuses bad enums, blank name/title, bad email, non-path link (negative controls)", async () => {
    await expect(asUser(OWNER_A, insertSubscriber(OWNER_A, "sub_a", "X", "friend"))).rejects.toThrow();
    await expect(asUser(OWNER_A,
      `insert into notification_subscribers (owner_id, id, display_name)
       values ('${OWNER_A}', 'sub_a', '  ')`)).rejects.toThrow();
    await expect(asUser(OWNER_A,
      `insert into notification_subscribers (owner_id, id, display_name, email)
       values ('${OWNER_A}', 'sub_a', 'X', 'not-an-email')`)).rejects.toThrow();
    await expect(asUser(OWNER_A, insertNotification(OWNER_A, "n_a", null, "spam"))).rejects.toThrow();
    await expect(asUser(OWNER_A,
      `insert into notifications (owner_id, id, title)
       values ('${OWNER_A}', 'n_a', '  ')`)).rejects.toThrow();
    await expect(asUser(OWNER_A,
      `insert into notifications (owner_id, id, title, link_path)
       values ('${OWNER_A}', 'n_a', 'Hi', 'https://evil.example')`)).rejects.toThrow();
    await asUser(OWNER_A, insertSubscriber(OWNER_A, "sub_a"));
    await expect(asUser(OWNER_A,
      insertPreference(OWNER_A, "pref_a", "sub_a", "rent_due", "pigeon"))).rejects.toThrow();
    await expect(asUser(OWNER_A,
      insertPreference(OWNER_A, "pref_a", "sub_a", "spam", "email"))).rejects.toThrow();
    await asUser(OWNER_A, insertNotification(OWNER_A, "n_a", "sub_a"));
    await expect(asUser(OWNER_A,
      insertDelivery(OWNER_A, "d_a", "n_a", "pigeon", "delivered"))).rejects.toThrow();
    await expect(asUser(OWNER_A,
      insertDelivery(OWNER_A, "d_a", "n_a", "email", "sent"))).rejects.toThrow();
  });

  it60("composite FKs: nothing can point at another owner's subscriber/notification", async () => {
    await asUser(OWNER_B, insertSubscriber(OWNER_B, "sub_b"));
    await asUser(OWNER_B, insertNotification(OWNER_B, "n_b", "sub_b"));
    // OWNER_A rows referencing OWNER_B's ids: no such (owner_id, id)
    // pair exists for A, so each FK refuses it.
    await expect(asUser(OWNER_A, insertNotification(OWNER_A, "n_a", "sub_b"))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertPreference(OWNER_A, "pref_a", "sub_b"))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertDelivery(OWNER_A, "d_a", "n_b"))).rejects.toThrow();
    const counts = await asUser(OWNER_A,
      `select (select count(*)::int from notifications) as n,
              (select count(*)::int from notification_preferences) as p,
              (select count(*)::int from notification_deliveries) as d`);
    expect(counts.rows).toEqual([{ n: 0, p: 0, d: 0 }]);
  });

  it60("deleting a subscriber keeps notifications unassigned and removes preferences", async () => {
    await asUser(OWNER_A, insertSubscriber(OWNER_A, "sub_a"));
    await asUser(OWNER_A, insertNotification(OWNER_A, "n_a", "sub_a"));
    await asUser(OWNER_A, insertPreference(OWNER_A, "pref_a", "sub_a"));
    await asUser(OWNER_A, "delete from notification_subscribers where id = 'sub_a'");
    const kept = await asUser(OWNER_A,
      "select owner_id, subscriber_id from notifications where id = 'n_a'");
    expect(kept.rows).toEqual([{ owner_id: OWNER_A, subscriber_id: null }]);
    const preferences = await asUser(OWNER_A,
      "select count(*)::int as n from notification_preferences");
    expect(preferences.rows[0].n).toBe(0);
  });

  it60("deleting a notification removes its delivery log", async () => {
    await asUser(OWNER_A, insertNotification(OWNER_A, "n_a"));
    await asUser(OWNER_A, insertDelivery(OWNER_A, "d_a", "n_a"));
    await asUser(OWNER_A, "delete from notifications where id = 'n_a'");
    const deliveries = await asUser(OWNER_A,
      "select count(*)::int as n from notification_deliveries");
    expect(deliveries.rows[0].n).toBe(0);
  });

  it60("preference unique: one row per subscriber/category/channel", async () => {
    await asUser(OWNER_A, insertSubscriber(OWNER_A, "sub_a"));
    await asUser(OWNER_A, insertPreference(OWNER_A, "pref_a", "sub_a"));
    await expect(asUser(OWNER_A,
      insertPreference(OWNER_A, "pref_b", "sub_a", "rent_due", "email", "true")))
      .rejects.toThrow();
    // A different channel or category is a different preference.
    await asUser(OWNER_A, insertPreference(OWNER_A, "pref_c", "sub_a", "rent_due", "sms"));
    await asUser(OWNER_A, insertPreference(OWNER_A, "pref_d", "sub_a", "rent_paid", "email"));
    const { rows } = await asUser(OWNER_A,
      "select count(*)::int as n from notification_preferences");
    expect(rows[0].n).toBe(3);
  });

  it60("RLS: owner and co-owner see the inbox, stranger sees and writes nothing", async () => {
    await asUser(OWNER_A, insertSubscriber(OWNER_A, "sub_a"));
    await asUser(OWNER_A, insertNotification(OWNER_A, "n_a", "sub_a"));
    await asUser(OWNER_A, insertPreference(OWNER_A, "pref_a", "sub_a"));
    await asUser(OWNER_A, insertDelivery(OWNER_A, "d_a", "n_a"));
    for (const table of [
      "notification_subscribers", "notifications",
      "notification_preferences", "notification_deliveries",
    ]) {
      expect((await asUser(OWNER_A, `select id from ${table}`)).rows).toHaveLength(1);
      expect((await asUser(CO_OWNER, `select id from ${table}`)).rows).toHaveLength(1);
      expect((await asUser(OWNER_B, `select id from ${table}`)).rows).toHaveLength(0);
    }
    await expect(asUser(OWNER_B, insertSubscriber(OWNER_A, "evil"))).rejects.toThrow();
    await expect(asUser(OWNER_B, insertNotification(OWNER_A, "evil"))).rejects.toThrow();
    await asUser(OWNER_B, "update notifications set title = 'Hacked'");
    await asUser(OWNER_B, "delete from notifications");
    const { rows } = await asUser(OWNER_A, "select title from notifications");
    expect(rows).toEqual([{ title: "Rent due Friday" }]);
  });

  it60("anon has no access to any table at all", async () => {
    await db.exec("set role anon;");
    try {
      for (const table of [
        "notification_subscribers", "notifications",
        "notification_preferences", "notification_deliveries",
      ]) {
        await expect(db.query(`select * from ${table}`)).rejects.toThrow();
      }
    } finally {
      await db.exec("reset role;");
    }
  });

  it60("slice 2: dedupe key unique per owner, null keys never collide", async () => {
    await asUser(OWNER_A, insertSubscriber(OWNER_A, "sub_a", "Jason", "owner"));
    const insertDeduped = (owner, id, key) =>
      `insert into notifications (owner_id, id, subscriber_id, category, title, dedupe_key)
       values ('${owner}', '${id}', 'sub_a', 'payment_failed', 'Payment failed', ${key ? `'${key}'` : "null"})`;
    await asUser(OWNER_A, insertDeduped(OWNER_A, "n_1", "payment_failed:evt_1:sub_a"));
    // Same event again for the same owner: refused by the index.
    await expect(asUser(OWNER_A,
      insertDeduped(OWNER_A, "n_2", "payment_failed:evt_1:sub_a"))).rejects.toThrow();
    // Null dedupe keys (manual notifications) never collide.
    await asUser(OWNER_A, insertDeduped(OWNER_A, "n_3", null));
    await asUser(OWNER_A, insertDeduped(OWNER_A, "n_4", null));
    // Same key under another owner is a different workspace.
    await asUser(OWNER_B, insertSubscriber(OWNER_B, "sub_a", "Other", "owner"));
    await asUser(OWNER_B, insertDeduped(OWNER_B, "n_1", "payment_failed:evt_1:sub_a"));
  });

  it60("slice 2: delivery attempts default 0, negative refused, message id stored", async () => {
    await asUser(OWNER_A, insertNotification(OWNER_A, "n_a", null, "system"));
    await asUser(OWNER_A, insertDelivery(OWNER_A, "d_a", "n_a", "email", "queued"));
    const rows = await asUser(OWNER_A,
      "select attempts, provider_message_id from notification_deliveries where id = 'd_a'");
    expect(rows.rows).toEqual([{ attempts: 0, provider_message_id: null }]);
    // #966 boundary: the owner cannot write transitions directly;
    // only the server records outcomes (validated RPC in production).
    await expect(asUser(OWNER_A,
      `update notification_deliveries
       set status = 'delivered', attempts = 1, provider_message_id = 'msg_1'
       where id = 'd_a'`)).rejects.toThrow();
    await db.query(
      `update notification_deliveries
       set status = 'delivered', attempts = 1, provider_message_id = 'msg_1'
       where id = 'd_a'`);
    await expect(db.query(
      "update notification_deliveries set attempts = -1 where id = 'd_a'"))
      .rejects.toThrow();
  });

  it60("slice 2: templates one per category, RLS owner/co-owner/stranger, anon denied", async () => {
    const insertTemplate = (owner, id, category = "payment_failed") =>
      `insert into notification_templates (owner_id, id, category, subject, body)
       values ('${owner}', '${id}', '${category}', '{{title}}', '{{body}}')`;
    await asUser(OWNER_A, insertTemplate(OWNER_A, "t_a"));
    await expect(asUser(OWNER_A, insertTemplate(OWNER_A, "t_b"))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertTemplate(OWNER_A, "t_c", "nope"))).rejects.toThrow();
    const ownerRows = await asUser(OWNER_A, "select id from notification_templates");
    expect(ownerRows.rows).toEqual([{ id: "t_a" }]);
    const coOwnerRows = await asUser(CO_OWNER, "select id from notification_templates");
    expect(coOwnerRows.rows).toEqual([{ id: "t_a" }]);
    const strangerRows = await asUser(OWNER_B, "select id from notification_templates");
    expect(strangerRows.rows).toEqual([]);
    await expect(asUser(OWNER_B, insertTemplate(OWNER_A, "t_x", "system")))
      .rejects.toThrow();
    await db.exec("set role anon;");
    try {
      await expect(db.query("select id from notification_templates")).rejects.toThrow();
    } finally {
      await db.exec("reset role;");
    }
  });
});

describe("atomic payment_failed delivery plan (#899 fix-forward)", () => {
  async function asService(sql) {
    await db.exec("set role service_role;");
    try {
      return await db.query(sql);
    } finally {
      await db.exec("reset role;");
    }
  }
  const queueSql = (owner, subscriberId, dedupeKey) =>
    `select queue_payment_failed_notification(
       '${owner}', '${subscriberId}', '${dedupeKey}',
       'Payment failed: $1600.00', 'A $1600.00 payment failed.',
       '/forge/rental', '2026-12-28T16:00:00Z'::timestamptz) as result`;
  const seedOwnerSubscriber = async () => {
    await asUser(OWNER_A, insertSubscriber(OWNER_A, "sub_a", "Jason", "owner"));
  };

  it60("one call creates notification + in_app/email deliveries atomically", async () => {
    await seedOwnerSubscriber();
    const { rows } = await asService(
      queueSql(OWNER_A, "sub_a", "payment_failed:evt_1:sub_a"));
    const result = rows[0].result;
    expect(result.created).toBe(true);
    expect(result.repaired).toBe(false);
    expect(result.deliveries.map((row) => [row.channel, row.status]))
      .toEqual([["in_app", "delivered"], ["email", "queued"]]);
    const counts = await asUser(OWNER_A,
      `select (select count(*)::int from notifications) as n,
              (select count(*)::int from notification_deliveries) as d`);
    expect(counts.rows).toEqual([{ n: 1, d: 2 }]);
  });

  it60("replay of a complete plan creates nothing and reports not-created", async () => {
    await seedOwnerSubscriber();
    await asService(queueSql(OWNER_A, "sub_a", "payment_failed:evt_1:sub_a"));
    const { rows } = await asService(
      queueSql(OWNER_A, "sub_a", "payment_failed:evt_1:sub_a"));
    expect(rows[0].result.created).toBe(false);
    expect(rows[0].result.repaired).toBe(false);
    expect(rows[0].result.deliveries).toHaveLength(2);
    const counts = await asUser(OWNER_A,
      `select (select count(*)::int from notifications) as n,
              (select count(*)::int from notification_deliveries) as d`);
    expect(counts.rows).toEqual([{ n: 1, d: 2 }]);
  });

  it60("legacy partial plan (notification, no deliveries) is repaired by exact event+subscriber", async () => {
    await seedOwnerSubscriber();
    // The pre-fix failure shape: dedupe row landed, deliveries never did.
    await asUser(OWNER_A,
      `insert into notifications (owner_id, id, subscriber_id, category, title, dedupe_key)
       values ('${OWNER_A}', 'n_legacy', 'sub_a', 'payment_failed',
               'Payment failed: $1600.00', 'payment_failed:evt_old:sub_a')`);
    const { rows } = await asService(
      queueSql(OWNER_A, "sub_a", "payment_failed:evt_old:sub_a"));
    expect(rows[0].result).toMatchObject({
      notification_id: "n_legacy", created: false, repaired: true,
    });
    expect(rows[0].result.deliveries.map((row) => [row.channel, row.status]))
      .toEqual([["in_app", "delivered"], ["email", "queued"]]);
  });

  it60("preference opt-out suppresses email inside the same transaction; inbox still lands", async () => {
    await seedOwnerSubscriber();
    await asUser(OWNER_A,
      insertPreference(OWNER_A, "pref_a", "sub_a", "payment_failed", "email", "false"));
    const { rows } = await asService(
      queueSql(OWNER_A, "sub_a", "payment_failed:evt_2:sub_a"));
    const email = rows[0].result.deliveries.find((row) => row.channel === "email");
    expect(email.status).toBe("suppressed");
    expect(email.detail).toContain("Nothing was sent");
    const inApp = rows[0].result.deliveries.find((row) => row.channel === "in_app");
    expect(inApp.status).toBe("delivered");
  });

  it60("refuses non-owner, cross-owner, and dedupe-key/subscriber mismatch; writes nothing", async () => {
    await seedOwnerSubscriber();
    await asUser(OWNER_A, insertSubscriber(OWNER_A, "sub_t", "Sam", "tenant"));
    await asUser(OWNER_B, insertSubscriber(OWNER_B, "sub_b", "Other", "owner"));
    // Tenant-kind subscriber is not an owner recipient.
    await expect(asService(
      queueSql(OWNER_A, "sub_t", "payment_failed:evt_3:sub_t"))).rejects.toThrow();
    // Another owner's subscriber id under this owner.
    await expect(asService(
      queueSql(OWNER_A, "sub_b", "payment_failed:evt_3:sub_b"))).rejects.toThrow();
    // Dedupe key already bound to sub_a cannot be repaired as sub_b's.
    await asService(queueSql(OWNER_A, "sub_a", "payment_failed:evt_4:sub_a"));
    await asUser(OWNER_A, insertSubscriber(OWNER_A, "sub_c", "Brandy", "owner"));
    await expect(asService(
      queueSql(OWNER_A, "sub_c", "payment_failed:evt_4:sub_a"))).rejects.toThrow();
    const counts = await asUser(OWNER_A,
      `select (select count(*)::int from notifications) as n,
              (select count(*)::int from notification_deliveries) as d`);
    expect(counts.rows).toEqual([{ n: 1, d: 2 }]);
  });

  it60("unique channel index: a second delivery row for one channel is refused", async () => {
    await seedOwnerSubscriber();
    await asService(queueSql(OWNER_A, "sub_a", "payment_failed:evt_5:sub_a"));
    const { rows } = await asUser(OWNER_A, "select id from notifications");
    await expect(asUser(OWNER_A,
      insertDelivery(OWNER_A, "d_dup", rows[0].id, "email", "queued")))
      .rejects.toThrow();
  });

  it60("incomplete scan finds missing-plan and stale queued email, skips complete/fresh", async () => {
    await seedOwnerSubscriber();
    // Legacy partial: no deliveries at all.
    await asUser(OWNER_A,
      `insert into notifications (owner_id, id, subscriber_id, category, title, dedupe_key, created_at)
       values ('${OWNER_A}', 'n_partial', 'sub_a', 'payment_failed', 'Payment failed',
               'payment_failed:evt_partial:sub_a', '2026-12-28T10:00:00Z')`);
    // Complete plan with stale queued-unattempted email.
    await asService(queueSql(OWNER_A, "sub_a", "payment_failed:evt_stale:sub_a"));
    await db.query(
      `update notification_deliveries set created_at = '2026-12-28T10:00:00Z'
       where channel = 'email'`);
    // Complete plan, email already delivered: not incomplete.
    await asService(queueSql(OWNER_A, "sub_a", "payment_failed:evt_done:sub_a"));
    await db.query(
      `update notification_deliveries
       set status = 'delivered', attempts = 1, created_at = '2026-12-28T10:00:00Z'
       where notification_id = (
         select id from notifications
         where dedupe_key = 'payment_failed:evt_done:sub_a')
         and channel = 'email'`);
    // Manual notification (no dedupe key) is never swept.
    await asUser(OWNER_A, insertNotification(OWNER_A, "n_manual", "sub_a", "payment_failed"));

    const { rows } = await asService(
      `select list_incomplete_payment_failed_notifications(
         100, '2026-12-28T15:45:00Z'::timestamptz) as result`);
    const incomplete = rows[0].result;
    expect(incomplete.map((row) => row.dedupe_key).sort()).toEqual([
      "payment_failed:evt_partial:sub_a",
      "payment_failed:evt_stale:sub_a",
    ]);
    const partial = incomplete.find(
      (row) => row.dedupe_key === "payment_failed:evt_partial:sub_a");
    expect(partial.missing_channels).toEqual(["in_app", "email"]);
    const stale = incomplete.find(
      (row) => row.dedupe_key === "payment_failed:evt_stale:sub_a");
    expect(stale.missing_channels).toEqual([]);
    expect(stale.email_queued_unattempted).toBe(true);
  });

  it60("execute is service_role only: authenticated and anon are refused", async () => {
    await seedOwnerSubscriber();
    await expect(asUser(OWNER_A,
      queueSql(OWNER_A, "sub_a", "payment_failed:evt_6:sub_a"))).rejects.toThrow();
    await db.exec("set role anon;");
    try {
      await expect(db.query(
        "select list_incomplete_payment_failed_notifications(10, now())"))
        .rejects.toThrow();
    } finally {
      await db.exec("reset role;");
    }
    const counts = await asUser(OWNER_A,
      "select count(*)::int as n from notifications");
    expect(counts.rows[0].n).toBe(0);
  });
});

describe("payment_failed outbox + delivery claim (#939 fix-forward)", () => {
  async function asService(sql) {
    await db.exec("set role service_role;");
    try {
      return await db.query(sql);
    } finally {
      await db.exec("reset role;");
    }
  }
  const intentSql = (owner, eventId) =>
    `select record_payment_failed_notification_intent(
       '${owner}', '${eventId}', 160000, 'card_declined',
       'Payment failed: $1600.00',
       'A $1600.00 payment failed (reason: card_declined). Open Rental to check the charge and follow up.',
       '/forge/rental') as result`;
  const seedOwnerSubscriber = async () => {
    await asUser(OWNER_A, insertSubscriber(OWNER_A, "sub_a", "Jason", "owner"));
  };
  const queueSql = (owner, subscriberId, dedupeKey) =>
    `select queue_payment_failed_notification(
       '${owner}', '${subscriberId}', '${dedupeKey}',
       'Payment failed: $1600.00', 'A $1600.00 payment failed.',
       '/forge/rental', '2026-12-28T16:00:00Z'::timestamptz) as result`;

  it60("intent is exact-event idempotent, pending until completed once, never resurrected", async () => {
    const first = await asService(intentSql(OWNER_A, "evt_1"));
    expect(first.rows[0].result).toMatchObject({ created: true, status: "pending" });
    const replay = await asService(intentSql(OWNER_A, "evt_1"));
    expect(replay.rows[0].result).toMatchObject({ created: false, status: "pending" });
    // Same event under another owner is a different intent.
    await asService(intentSql(OWNER_B, "evt_1"));

    const pending = await asService(
      "select list_pending_payment_failed_notification_outbox(100) as result");
    expect(pending.rows[0].result.map((row) => row.owner_id).sort())
      .toEqual([OWNER_A, OWNER_B].sort());
    expect(pending.rows[0].result[0]).toMatchObject({
      provider_event_id: "evt_1", amount_cents: 160000,
      failure_code: "card_declined", title: "Payment failed: $1600.00",
    });

    const completed = await asService(
      `select complete_payment_failed_notification_outbox('${OWNER_A}', 'evt_1') as result`);
    expect(completed.rows[0].result).toEqual({ completed: true });
    const again = await asService(
      `select complete_payment_failed_notification_outbox('${OWNER_A}', 'evt_1') as result`);
    expect(again.rows[0].result).toEqual({ completed: false });
    // A settled-event redelivery re-recording the intent does not
    // resurrect a completed row to pending.
    const resurrect = await asService(intentSql(OWNER_A, "evt_1"));
    expect(resurrect.rows[0].result).toMatchObject({ created: false, status: "completed" });
    const stillPending = await asService(
      "select list_pending_payment_failed_notification_outbox(100) as result");
    expect(stillPending.rows[0].result.map((row) => row.owner_id)).toEqual([OWNER_B]);
  });

  it60("outbox table and functions are service_role only", async () => {
    await asService(intentSql(OWNER_A, "evt_1"));
    await expect(asUser(OWNER_A, intentSql(OWNER_A, "evt_2"))).rejects.toThrow();
    await expect(asUser(OWNER_A,
      "select list_pending_payment_failed_notification_outbox(10)")).rejects.toThrow();
    await expect(asUser(OWNER_A,
      `select complete_payment_failed_notification_outbox('${OWNER_A}', 'evt_1')`))
      .rejects.toThrow();
    await expect(asUser(OWNER_A,
      "select * from payment_failed_notification_outbox")).rejects.toThrow();
    await db.exec("set role anon;");
    try {
      await expect(db.query(
        "select reconcile_settled_payment_failed_events(10, now(), false)"))
        .rejects.toThrow();
      await expect(db.query(
        "select * from payment_failed_notification_outbox")).rejects.toThrow();
    } finally {
      await db.exec("reset role;");
    }
  });

  it60("reconcile inserts an intent for a settled failed event once; excludes reservation/old/ignored", async () => {
    await db.exec(`
      create table payment_webhook_events (
        id text primary key, provider text not null, provider_mode text,
        provider_event_id text not null, event_type text not null,
        object_id text, status text not null, processed_at timestamptz
      );
      create table rental_payments (
        owner_id text not null, id text not null, provider text not null,
        provider_mode text, provider_payment_id text,
        amount_cents bigint not null, failure_code text, status text not null
      );
      insert into payment_webhook_events values
        ('e1', 'stripe', 'live', 'evt_settled', 'payment_intent.payment_failed', 'pi_1', 'processed', '2026-12-28T15:00:00Z'),
        ('e2', 'stripe', 'live', 'evt_reservation', 'payment_intent.payment_failed', 'pi_2', 'processed', '2026-12-28T15:00:00Z'),
        ('e3', 'stripe', 'live', 'evt_old', 'payment_intent.payment_failed', 'pi_3', 'processed', '2026-12-01T15:00:00Z'),
        ('e4', 'stripe', 'live', 'evt_ignored', 'payment_intent.payment_failed', 'pi_4', 'ignored', '2026-12-28T15:00:00Z'),
        ('e5', 'stripe', 'test', 'evt_wrong_mode', 'payment_intent.payment_failed', 'pi_1', 'processed', '2026-12-28T15:00:00Z');
      insert into rental_payments values
        ('${OWNER_A}', 'rental_payment_1', 'stripe', 'live', 'pi_1', 160000, 'card_declined', 'failed'),
        ('${OWNER_A}', 'reservation_payment_1', 'stripe', 'live', 'pi_2', 50000, 'card_declined', 'failed'),
        ('${OWNER_A}', 'rental_payment_3', 'stripe', 'live', 'pi_3', 70000, null, 'failed'),
        ('${OWNER_A}', 'rental_payment_4', 'stripe', 'live', 'pi_4', 80000, null, 'failed');
    `);
    const dry = await asService(
      `select reconcile_settled_payment_failed_events(
         100, '2026-12-21T16:00:00Z'::timestamptz, true) as result`);
    expect(dry.rows[0].result).toEqual({ reconciled: 0, would_reconcile: 1 });
    const pendingAfterDry = await asService(
      "select list_pending_payment_failed_notification_outbox(100) as result");
    expect(pendingAfterDry.rows[0].result).toEqual([]);

    const done = await asService(
      `select reconcile_settled_payment_failed_events(
         100, '2026-12-21T16:00:00Z'::timestamptz, false) as result`);
    expect(done.rows[0].result).toEqual({ reconciled: 1, would_reconcile: 1 });
    const pending = await asService(
      "select list_pending_payment_failed_notification_outbox(100) as result");
    expect(pending.rows[0].result).toHaveLength(1);
    expect(pending.rows[0].result[0]).toMatchObject({
      owner_id: OWNER_A,
      provider_event_id: "evt_settled",
      amount_cents: 160000,
      failure_code: "card_declined",
      title: "Payment failed: $1600.00",
      body: "A $1600.00 payment failed (reason: card_declined). Open Rental to check the charge and follow up.",
      link_path: "/forge/rental",
      status: "pending",
    });

    // Idempotent: a second reconcile finds the intent already there.
    const again = await asService(
      `select reconcile_settled_payment_failed_events(
         100, '2026-12-21T16:00:00Z'::timestamptz, false) as result`);
    expect(again.rows[0].result).toEqual({ reconciled: 0, would_reconcile: 0 });
  });

  it60("delivery claim: one holder, held refusal, expiry reclaim, settled/capped reasons", async () => {
    await seedOwnerSubscriber();
    const queued = await asService(queueSql(OWNER_A, "sub_a", "payment_failed:evt_1:sub_a"));
    const email = queued.rows[0].result.deliveries.find((row) => row.channel === "email");
    const claimSql = (token) =>
      `select claim_notification_email_delivery(
         '${OWNER_A}', '${email.id}', '${token}', 600) as result`;

    const won = await asService(claimSql("token-1"));
    expect(won.rows[0].result.claimed).toBe(true);
    expect(won.rows[0].result.delivery.claim_token).toBe("token-1");
    // Expiry is in the future from the claim instant (DB clock).
    expect(new Date(won.rows[0].result.delivery.claim_expires_at).getTime())
      .toBeGreaterThan(Date.now());

    const held = await asService(claimSql("token-2"));
    expect(held.rows[0].result).toMatchObject({ claimed: false, reason: "claim_held" });

    // Expired claim (crashed holder) is reclaimable.
    await db.query(
      `update notification_deliveries
       set claim_expires_at = now() - interval '1 minute' where id = '${email.id}'`);
    const reclaimed = await asService(claimSql("token-2"));
    expect(reclaimed.rows[0].result.claimed).toBe(true);
    expect(reclaimed.rows[0].result.delivery.claim_token).toBe("token-2");

    // Settled and capped rows refuse with honest reasons.
    await db.query(
      `update notification_deliveries
       set status = 'delivered', claim_token = null, claim_expires_at = null
       where id = '${email.id}'`);
    expect((await asService(claimSql("token-3"))).rows[0].result)
      .toMatchObject({ claimed: false, reason: "already_delivered" });
    await db.query(
      `update notification_deliveries set status = 'failed', attempts = 3
       where id = '${email.id}'`);
    expect((await asService(claimSql("token-3"))).rows[0].result)
      .toMatchObject({ claimed: false, reason: "capped" });
    expect((await asService(
      `select claim_notification_email_delivery(
         '${OWNER_A}', 'nope', 'token-3', 600) as result`)).rows[0].result)
      .toMatchObject({ claimed: false, reason: "not_found" });
  });

  it60("claim: transition RPCs are server-only; owner/co-owner/stranger/anon refused", async () => {
    await seedOwnerSubscriber();
    const queued = await asService(queueSql(OWNER_A, "sub_a", "payment_failed:evt_1:sub_a"));
    const email = queued.rows[0].result.deliveries.find((row) => row.channel === "email");
    const claimSql = (owner, token) =>
      `select claim_notification_email_delivery(
         '${owner}', '${email.id}', '${token}', 600) as result`;

    // #966 boundary: a workspace session cannot drive transitions at
    // all -- not the owner, not the co-owner, not a stranger.
    await expect(asUser(OWNER_A, claimSql(OWNER_A, "owner-token"))).rejects.toThrow();
    await expect(asUser(CO_OWNER, claimSql(OWNER_A, "co-token"))).rejects.toThrow();
    await expect(asUser(OWNER_B, claimSql(OWNER_A, "evil"))).rejects.toThrow();
    const won = await asService(claimSql(OWNER_A, "server-token"));
    expect(won.rows[0].result.claimed).toBe(true);
    expect(won.rows[0].result.boundary_version).toBe(3);

    await db.exec("set role anon;");
    try {
      await expect(db.query(claimSql(OWNER_A, "anon-token"))).rejects.toThrow();
    } finally {
      await db.exec("reset role;");
    }

    // Token without expiry (or the reverse) is refused by the check.
    await expect(db.query(
      `update notification_deliveries
       set claim_token = 'half', claim_expires_at = null where id = '${email.id}'`))
      .rejects.toThrow();
  });

  it60("incomplete scan skips a queued email under a live claim, includes it after expiry", async () => {
    await seedOwnerSubscriber();
    const queued = await asService(queueSql(OWNER_A, "sub_a", "payment_failed:evt_1:sub_a"));
    const email = queued.rows[0].result.deliveries.find((row) => row.channel === "email");
    await db.query(
      `update notification_deliveries
       set created_at = '2026-12-28T10:00:00Z',
           claim_token = 'live-token',
           claim_expires_at = now() + interval '10 minutes'
       where id = '${email.id}'`);
    const scanSql =
      `select list_incomplete_payment_failed_notifications(
         100, '2026-12-28T15:45:00Z'::timestamptz) as result`;
    expect((await asService(scanSql)).rows[0].result).toEqual([]);

    await db.query(
      `update notification_deliveries
       set claim_expires_at = now() - interval '1 minute' where id = '${email.id}'`);
    const after = await asService(scanSql);
    expect(after.rows[0].result.map((row) => row.dedupe_key))
      .toEqual(["payment_failed:evt_1:sub_a"]);
    expect(after.rows[0].result[0].email_queued_unattempted).toBe(true);
  });
});

describe("durable handoff + intent fairness (#958 fix-forward)", () => {
  async function asService(sql) {
    await db.exec("set role service_role;");
    try {
      return await db.query(sql);
    } finally {
      await db.exec("reset role;");
    }
  }
  const seedOwnerSubscriber = async () => {
    await asUser(OWNER_A, insertSubscriber(OWNER_A, "sub_a", "Jason", "owner"));
  };
  const queueSql = (owner, subscriberId, dedupeKey) =>
    `select queue_payment_failed_notification(
       '${owner}', '${subscriberId}', '${dedupeKey}',
       'Payment failed: $1600.00', 'A $1600.00 payment failed.',
       '/forge/rental', '2026-12-28T16:00:00Z'::timestamptz) as result`;
  const intentSql = (owner, eventId) =>
    `select record_payment_failed_notification_intent(
       '${owner}', '${eventId}', 160000, 'card_declined',
       'Payment failed: $1600.00', 'A $1600.00 payment failed.',
       '/forge/rental') as result`;

  it60("handoff counts the attempt and persists unknown before the provider call; expiry never reclaims it", async () => {
    await seedOwnerSubscriber();
    const queued = await asService(queueSql(OWNER_A, "sub_a", "payment_failed:evt_1:sub_a"));
    const email = queued.rows[0].result.deliveries.find((row) => row.channel === "email");
    const claimSql = (token) =>
      `select claim_notification_email_delivery(
         '${OWNER_A}', '${email.id}', '${token}', 600) as result`;
    const handoffSql = (token) =>
      `select begin_notification_email_handoff(
         '${OWNER_A}', '${email.id}', '${token}', 600) as result`;

    // No claim yet: a handoff without the fenced token is refused.
    expect((await asService(handoffSql("token-1"))).rows[0].result)
      .toMatchObject({ begun: false, reason: "claim_lost" });

    expect((await asService(claimSql("token-1"))).rows[0].result.claimed).toBe(true);
    // Wrong token (stale/other owner) cannot hand off.
    expect((await asService(handoffSql("token-2"))).rows[0].result)
      .toMatchObject({ begun: false, reason: "claim_lost" });

    const begun = await asService(handoffSql("token-1"));
    expect(begun.rows[0].result.begun).toBe(true);
    expect(begun.rows[0].result.delivery).toMatchObject({
      status: "unknown", attempts: 1, provider_handoff_token: "token-1",
    });
    expect(begun.rows[0].result.delivery.provider_handoff_at).toBeTruthy();

    // One handoff per claim: a repeat under the same token cannot
    // double-count the attempt.
    expect((await asService(handoffSql("token-1"))).rows[0].result)
      .toMatchObject({ begun: false, reason: "outcome_unknown" });

    // Crash/lost outcome write + lease expiry: reclaim is refused,
    // the provider handoff is never repeated automatically.
    await db.query(
      `update notification_deliveries
       set claim_expires_at = now() - interval '1 minute' where id = '${email.id}'`);
    expect((await asService(claimSql("token-3"))).rows[0].result)
      .toMatchObject({ claimed: false, reason: "outcome_unknown" });
    const { rows } = await asUser(OWNER_A,
      `select status, attempts from notification_deliveries where id = '${email.id}'`);
    expect(rows).toEqual([{ status: "unknown", attempts: 1 }]);
  });

  it60("stale owner before handoff: expired lease at the last moment refuses, attempt untouched", async () => {
    await seedOwnerSubscriber();
    const queued = await asService(queueSql(OWNER_A, "sub_a", "payment_failed:evt_1:sub_a"));
    const email = queued.rows[0].result.deliveries.find((row) => row.channel === "email");
    await asService(
      `select claim_notification_email_delivery(
         '${OWNER_A}', '${email.id}', 'token-1', 600) as result`);
    // Worker resumes after its lease lapsed (reads took too long).
    await db.query(
      `update notification_deliveries
       set claim_expires_at = now() - interval '1 second' where id = '${email.id}'`);
    const refused = await asService(
      `select begin_notification_email_handoff(
         '${OWNER_A}', '${email.id}', 'token-1', 600) as result`);
    expect(refused.rows[0].result).toMatchObject({ begun: false, reason: "claim_lost" });
    const { rows } = await asUser(OWNER_A,
      `select status, attempts, provider_handoff_at
       from notification_deliveries where id = '${email.id}'`);
    expect(rows).toEqual([{ status: "queued", attempts: 0, provider_handoff_at: null }]);
  });

  it60("unknown shape enforced; resolution needs evidence, not_sent is terminal (#966)", async () => {
    await seedOwnerSubscriber();
    const queued = await asService(queueSql(OWNER_A, "sub_a", "payment_failed:evt_1:sub_a"));
    const email = queued.rows[0].result.deliveries.find((row) => row.channel === "email");
    // Unknown without a counted handoff is refused by the check.
    await expect(db.query(
      `update notification_deliveries set status = 'unknown' where id = '${email.id}'`))
      .rejects.toThrow();

    await asService(
      `select claim_notification_email_delivery(
         '${OWNER_A}', '${email.id}', 'token-1', 600) as result`);
    await asService(
      `select begin_notification_email_handoff(
         '${OWNER_A}', '${email.id}', 'token-1', 600) as result`);
    const resolveSql = (resolution, evidence = "Provider dashboard checked 2026-12-28: message msg_checked accepted.") =>
      `select resolve_notification_email_outcome_unknown(
         '${OWNER_A}', '${email.id}', '${resolution}', 'msg_checked',
         '${evidence}') as result`;
    // Live lease: the holder may yet record the real outcome.
    expect((await asService(resolveSql("delivered"))).rows[0].result)
      .toMatchObject({ resolved: false, reason: "claim_held" });
    await db.query(
      `update notification_deliveries
       set claim_expires_at = now() - interval '1 minute' where id = '${email.id}'`);
    // No evidence, no resolution: a bare assertion cannot settle it.
    await expect(asService(resolveSql("delivered", "  "))).rejects.toThrow();
    const resolved = await asService(resolveSql("delivered"));
    expect(resolved.rows[0].result.resolved).toBe(true);
    expect(resolved.rows[0].result.delivery).toMatchObject({
      status: "delivered", attempts: 1, provider_message_id: "msg_checked",
      resolved_by: "service_role",
      resolution_evidence: "Provider dashboard checked 2026-12-28: message msg_checked accepted.",
    });
    expect(resolved.rows[0].result.delivery.resolved_at).toBeTruthy();
    expect(resolved.rows[0].result.delivery.claim_token).toBeNull();
    // Resolving a settled row is an honest no-op refusal.
    expect((await asService(resolveSql("not_sent"))).rows[0].result)
      .toMatchObject({ resolved: false, reason: "not_unknown" });

    // Confirmed-not-sent is TERMINAL/quarantined (#966): lease expiry
    // is not proof the handed-off worker cannot resume, so not_sent
    // never re-enables a claim on this row. Attempt stays counted.
    const queued2 = await asService(queueSql(OWNER_A, "sub_a", "payment_failed:evt_2:sub_a"));
    const email2 = queued2.rows[0].result.deliveries.find((row) => row.channel === "email");
    await asService(
      `select claim_notification_email_delivery(
         '${OWNER_A}', '${email2.id}', 'token-9', 600) as result`);
    await asService(
      `select begin_notification_email_handoff(
         '${OWNER_A}', '${email2.id}', 'token-9', 600) as result`);
    await db.query(
      `update notification_deliveries
       set claim_expires_at = now() - interval '1 minute' where id = '${email2.id}'`);
    const notSent = await asService(
      `select resolve_notification_email_outcome_unknown(
         '${OWNER_A}', '${email2.id}', 'not_sent', null,
         'Provider lookup 2026-12-28: no message with this idempotency key.') as result`);
    expect(notSent.rows[0].result.delivery).toMatchObject({
      status: "not_sent", attempts: 1,
    });
    expect(notSent.rows[0].result.delivery.detail).toContain("will not be sent again");
    expect((await asService(
      `select claim_notification_email_delivery(
         '${OWNER_A}', '${email2.id}', 'token-10', 600) as result`)).rows[0].result)
      .toMatchObject({ claimed: false, reason: "not_sent_terminal" });
  });

  it60("handoff/resolve/outcome/confirm: server-only; owner, stranger, anon refused", async () => {
    await seedOwnerSubscriber();
    const queued = await asService(queueSql(OWNER_A, "sub_a", "payment_failed:evt_1:sub_a"));
    const email = queued.rows[0].result.deliveries.find((row) => row.channel === "email");
    for (const uid of [OWNER_A, CO_OWNER, OWNER_B]) {
      await expect(asUser(uid,
        `select begin_notification_email_handoff(
           '${OWNER_A}', '${email.id}', 'evil', 600) as result`)).rejects.toThrow();
      await expect(asUser(uid,
        `select resolve_notification_email_outcome_unknown(
           '${OWNER_A}', '${email.id}', 'delivered', null,
           'Provider dashboard checked.') as result`)).rejects.toThrow();
      await expect(asUser(uid,
        `select confirm_notification_email_handoff(
           '${OWNER_A}', '${email.id}', 'evil') as result`)).rejects.toThrow();
      await expect(asUser(uid,
        `select record_notification_email_outcome(
           '${OWNER_A}', '${email.id}', 'evil', 'delivered', 'x', 1,
           'msg_x', now()) as result`)).rejects.toThrow();
    }
    await asService(intentSql(OWNER_A, "evt_1"));
    await expect(asUser(OWNER_A,
      `select defer_payment_failed_notification_outbox(
         '${OWNER_A}', 'evt_1') as result`)).rejects.toThrow();
    await db.exec("set role anon;");
    try {
      await expect(db.query(
        `select begin_notification_email_handoff(
           '${OWNER_A}', '${email.id}', 'anon', 600)`)).rejects.toThrow();
      await expect(db.query(
        `select defer_payment_failed_notification_outbox(
           '${OWNER_A}', 'evt_1')`)).rejects.toThrow();
    } finally {
      await db.exec("reset role;");
    }
  });

  it60("deferred intents rotate out of the window: >1 batch ineligible cannot starve a later intent", async () => {
    for (const eventId of ["evt_old_1", "evt_old_2", "evt_old_3", "evt_old_4"]) {
      await asService(intentSql(OWNER_B, eventId));
    }
    await asService(intentSql(OWNER_A, "evt_later"));
    // Age the old intents so they fill the oldest window first.
    await db.query(
      `update payment_failed_notification_outbox
       set created_at = created_at - interval '1 day'
       where owner_id = '${OWNER_B}'`);
    const listSql =
      "select list_pending_payment_failed_notification_outbox(2) as result";
    const deferSql = (owner, eventId) =>
      `select defer_payment_failed_notification_outbox(
         '${owner}', '${eventId}') as result`;

    const first = (await asService(listSql)).rows[0].result;
    expect(first).toHaveLength(2);
    expect(first.every((row) => row.owner_id === OWNER_B)).toBe(true);
    for (const row of first) {
      const deferred = (await asService(
        deferSql(row.owner_id, row.provider_event_id))).rows[0].result;
      expect(deferred.deferred).toBe(true);
      expect(deferred.attempts).toBe(1);
      expect(new Date(deferred.next_attempt_at).getTime()).toBeGreaterThan(Date.now());
    }

    const second = (await asService(listSql)).rows[0].result;
    expect(second).toHaveLength(2);
    expect(second.every((row) => row.owner_id === OWNER_B)).toBe(true);
    expect(second.map((row) => row.provider_event_id))
      .not.toEqual(first.map((row) => row.provider_event_id));
    for (const row of second) {
      await asService(deferSql(row.owner_id, row.provider_event_id));
    }

    // Both old batches deferred into the future: the later valid
    // intent finally enters the window.
    const third = (await asService(listSql)).rows[0].result;
    expect(third.map((row) => row.provider_event_id)).toEqual(["evt_later"]);

    // Backoff is bounded and grows: a due-again intent defers
    // further (attempts 1 -> ~120s), never past the 1-hour cap.
    await db.query(
      `update payment_failed_notification_outbox
       set next_attempt_at = now() - interval '1 second', attempts = 10
       where provider_event_id = 'evt_old_1'`);
    const capped = (await asService(deferSql(OWNER_B, "evt_old_1"))).rows[0].result;
    const delayMs = new Date(capped.next_attempt_at).getTime() - Date.now();
    expect(delayMs).toBeGreaterThan(59 * 60 * 1000);
    expect(delayMs).toBeLessThanOrEqual(60 * 60 * 1000 + 5000);

    // Completion clears the schedule.
    await asService(
      `select complete_payment_failed_notification_outbox(
         '${OWNER_A}', 'evt_later') as result`);
    const { rows } = await db.query(
      `select status, next_attempt_at from payment_failed_notification_outbox
       where provider_event_id = 'evt_later'`);
    expect(rows).toEqual([{ status: "completed", next_attempt_at: null }]);
  });

  it60("reconcile delimitation: payment later succeeded = superseded, not reconstructed", async () => {
    await db.exec(`
      create table payment_webhook_events (
        id text primary key, provider text not null, provider_mode text,
        provider_event_id text not null, event_type text not null,
        object_id text, status text not null, processed_at timestamptz
      );
      create table rental_payments (
        owner_id text not null, id text not null, provider text not null,
        provider_mode text, provider_payment_id text,
        amount_cents bigint not null, failure_code text, status text not null
      );
      insert into payment_webhook_events values
        ('e1', 'stripe', 'live', 'evt_superseded', 'payment_intent.payment_failed', 'pi_1', 'processed', '2026-12-28T15:00:00Z');
      insert into rental_payments values
        ('${OWNER_A}', 'rental_payment_1', 'stripe', 'live', 'pi_1', 160000, 'card_declined', 'succeeded');
    `);
    // The intent write failed, then the payment succeeded before the
    // sweep: the backstop deliberately does not recreate the
    // historical failure notice (supersession disposition).
    const done = await asService(
      `select reconcile_settled_payment_failed_events(
         100, '2026-12-21T16:00:00Z'::timestamptz, false) as result`);
    expect(done.rows[0].result).toEqual({ reconciled: 0, would_reconcile: 0 });
    const pending = await asService(
      "select list_pending_payment_failed_notification_outbox(100) as result");
    expect(pending.rows[0].result).toEqual([]);
  });
});

describe("unknown trust boundary + rendezvous (#966 fix-forward)", () => {
  async function asService(sql) {
    await db.exec("set role service_role;");
    try {
      return await db.query(sql);
    } finally {
      await db.exec("reset role;");
    }
  }
  const seedOwnerSubscriber = async () => {
    await asUser(OWNER_A, insertSubscriber(OWNER_A, "sub_a", "Jason", "owner"));
  };
  const queueSql = (dedupeKey) =>
    `select queue_payment_failed_notification(
       '${OWNER_A}', 'sub_a', '${dedupeKey}',
       'Payment failed: $1600.00', 'A $1600.00 payment failed.',
       '/forge/rental', '2026-12-28T16:00:00Z'::timestamptz) as result`;
  async function handedOffEmail(dedupeKey, token) {
    const queued = await asService(queueSql(dedupeKey));
    const email = queued.rows[0].result.deliveries.find((row) => row.channel === "email");
    await asService(
      `select claim_notification_email_delivery(
         '${OWNER_A}', '${email.id}', '${token}', 600) as result`);
    const begun = await asService(
      `select begin_notification_email_handoff(
         '${OWNER_A}', '${email.id}', '${token}', 600) as result`);
    expect(begun.rows[0].result.begun).toBe(true);
    return email;
  }

  it60("authenticated workspace client cannot bypass unknown by direct update/delete/insert", async () => {
    await seedOwnerSubscriber();
    const email = await handedOffEmail("payment_failed:evt_1:sub_a", "token-1");
    // The exact #966 bypass: owner session rewrites unknown -> failed
    // and clears the claim, then retries. Every leg must refuse.
    for (const uid of [OWNER_A, CO_OWNER]) {
      await expect(asUser(uid,
        `update notification_deliveries
         set status = 'failed', claim_token = null, claim_expires_at = null
         where id = '${email.id}'`)).rejects.toThrow();
      await expect(asUser(uid,
        `update notification_deliveries
         set status = 'delivered', provider_message_id = 'msg_forged'
         where id = '${email.id}'`)).rejects.toThrow();
      await expect(asUser(uid,
        `delete from notification_deliveries where id = '${email.id}'`))
        .rejects.toThrow();
      // Claim/handoff tokens are not readable by a workspace session.
      await expect(asUser(uid,
        `select claim_token from notification_deliveries where id = '${email.id}'`))
        .rejects.toThrow();
      await expect(asUser(uid,
        `select provider_handoff_token from notification_deliveries
         where id = '${email.id}'`)).rejects.toThrow();
      await expect(asUser(uid,
        `select * from notification_deliveries where id = '${email.id}'`))
        .rejects.toThrow();
    }
    // Fabricated plan rows: only honest plan shapes may be inserted.
    const { rows: notif } = await asUser(OWNER_A, "select id from notifications");
    await expect(asUser(OWNER_A,
      insertDelivery(OWNER_A, "d_forged", notif[0].id, "sms", "delivered")))
      .rejects.toThrow();
    await expect(asUser(OWNER_A,
      `insert into notification_deliveries
         (owner_id, id, notification_id, channel, status, attempts)
       values ('${OWNER_A}', 'd_forged2', '${notif[0].id}', 'sms', 'queued', 0)`))
      .rejects.toThrow();
    // Owner read (explicit safe columns) and plan creation still work.
    const read = await asUser(OWNER_A,
      `select id, channel, status, attempts, detail
       from notification_deliveries where id = '${email.id}'`);
    expect(read.rows).toEqual([expect.objectContaining({
      id: email.id, channel: "email", status: "unknown", attempts: 1,
    })]);
    await asUser(OWNER_A, insertNotification(OWNER_A, "n_plan", "sub_a"));
    await asUser(OWNER_A, insertDelivery(OWNER_A, "d_plan_inbox", "n_plan", "in_app", "delivered"));
    await asUser(OWNER_A, insertDelivery(OWNER_A, "d_plan_email", "n_plan", "email", "queued"));
    await asUser(OWNER_A, insertDelivery(OWNER_A, "d_plan_sms", "n_plan", "sms", "suppressed"));
    // And the retry leg after the refused update: still unknown,
    // still unclaimable even after the lease expires.
    await db.query(
      `update notification_deliveries
       set claim_expires_at = now() - interval '1 minute' where id = '${email.id}'`);
    expect((await asService(
      `select claim_notification_email_delivery(
         '${OWNER_A}', '${email.id}', 'token-2', 600) as result`)).rows[0].result)
      .toMatchObject({ claimed: false, reason: "outcome_unknown" });
    // Deleting the notification still cascades its delivery log.
    await asUser(OWNER_A, "delete from notifications where id = 'n_plan'");
    const left = await asUser(OWNER_A,
      "select count(*)::int as n from notification_deliveries where notification_id = 'n_plan'");
    expect(left.rows[0].n).toBe(0);
  });

  it60("rendezvous: held after handoff, lease expires, not_sent resolved, old worker cannot confirm/record/reclaim", async () => {
    await seedOwnerSubscriber();
    // Worker wins claim + durable handoff, then is held BEFORE the
    // provider call (the exact #966 rendezvous).
    const email = await handedOffEmail("payment_failed:evt_r:sub_a", "token-held");
    // Its renewed lease expires while held: expiry is not quiescence.
    await db.query(
      `update notification_deliveries
       set claim_expires_at = now() - interval '1 second' where id = '${email.id}'`);
    // Provider reports no send (worker has not called yet); a person
    // resolves not_sent with evidence. Terminal/quarantined.
    const resolved = await asService(
      `select resolve_notification_email_outcome_unknown(
         '${OWNER_A}', '${email.id}', 'not_sent', null,
         'Provider lookup 2026-12-28: no message for this delivery.') as result`);
    expect(resolved.rows[0].result.delivery.status).toBe("not_sent");
    // No new attempt may be claimed on this row, ever.
    expect((await asService(
      `select claim_notification_email_delivery(
         '${OWNER_A}', '${email.id}', 'token-new', 600) as result`)).rows[0].result)
      .toMatchObject({ claimed: false, reason: "not_sent_terminal" });
    // The held worker resumes: its pre-call confirmation refuses, so
    // it must not invoke the provider; its outcome write cannot
    // reopen or overwrite the terminal row either.
    expect((await asService(
      `select confirm_notification_email_handoff(
         '${OWNER_A}', '${email.id}', 'token-held') as result`)).rows[0].result)
      .toMatchObject({ confirmed: false, reason: "not_sent_terminal" });
    expect((await asService(
      `select record_notification_email_outcome(
         '${OWNER_A}', '${email.id}', 'token-held', 'delivered',
         'Delivered by email.', 1, 'msg_late', now()) as result`)).rows[0].result)
      .toMatchObject({ recorded: false, reason: "not_sent_terminal" });
    const { rows } = await asUser(OWNER_A,
      `select status, attempts, provider_message_id
       from notification_deliveries where id = '${email.id}'`);
    expect(rows).toEqual([{ status: "not_sent", attempts: 1, provider_message_id: null }]);
  });

  it60("legacy failed row with a handoff stamp is quarantined, never claimable", async () => {
    await seedOwnerSubscriber();
    const email = await handedOffEmail("payment_failed:evt_legacy:sub_a", "token-1");
    // Shape the pre-#966 resolve('not_sent') produced: failed with
    // the handoff stamp intact. It must not become claimable again.
    await db.query(
      `update notification_deliveries
       set status = 'failed', claim_token = null, claim_expires_at = null
       where id = '${email.id}'`);
    expect((await asService(
      `select claim_notification_email_delivery(
         '${OWNER_A}', '${email.id}', 'token-2', 600) as result`)).rows[0].result)
      .toMatchObject({ claimed: false, reason: "not_sent_terminal" });
  });

  it60("validated outcome RPC: only fenced state-machine transitions record", async () => {
    await seedOwnerSubscriber();
    const queued = await asService(queueSql("payment_failed:evt_o:sub_a"));
    const email = queued.rows[0].result.deliveries.find((row) => row.channel === "email");
    const outcomeSql = (token, status, attempts, messageId = "null") =>
      `select record_notification_email_outcome(
         '${OWNER_A}', '${email.id}', '${token}', '${status}',
         'Outcome detail.', ${attempts}, ${messageId}, now()) as result`;
    await asService(
      `select claim_notification_email_delivery(
         '${OWNER_A}', '${email.id}', 'token-1', 600) as result`);
    // Pre-handoff: delivered/unknown cannot be fabricated, attempts
    // cannot be tampered, wrong token records nothing.
    expect((await asService(outcomeSql("token-1", "delivered", 1, "'msg_x'"))).rows[0].result)
      .toMatchObject({ recorded: false, reason: "invalid_transition" });
    expect((await asService(outcomeSql("token-1", "unknown", 1))).rows[0].result)
      .toMatchObject({ recorded: false, reason: "invalid_transition" });
    expect((await asService(outcomeSql("token-1", "failed", 3))).rows[0].result)
      .toMatchObject({ recorded: false, reason: "invalid_transition" });
    expect((await asService(outcomeSql("token-wrong", "failed", 1))).rows[0].result)
      .toMatchObject({ recorded: false, reason: "claim_lost" });
    expect((await asService(outcomeSql("token-1", "not_sent", 1))).rows[0].result)
      .toMatchObject({ recorded: false, reason: "invalid_transition" });
    // Confirm before handoff refuses (nothing handed off yet).
    expect((await asService(
      `select confirm_notification_email_handoff(
         '${OWNER_A}', '${email.id}', 'token-1') as result`)).rows[0].result)
      .toMatchObject({ confirmed: false, reason: "claim_lost" });
    // Hand off, confirm while lease live, then record delivered.
    await asService(
      `select begin_notification_email_handoff(
         '${OWNER_A}', '${email.id}', 'token-1', 600) as result`);
    expect((await asService(
      `select confirm_notification_email_handoff(
         '${OWNER_A}', '${email.id}', 'token-1') as result`)).rows[0].result)
      .toMatchObject({ confirmed: true, reason: null });
    // Post-handoff: failed (retryable) can never be recorded, and
    // the counted attempt cannot be rewritten.
    expect((await asService(outcomeSql("token-1", "failed", 1))).rows[0].result)
      .toMatchObject({ recorded: false, reason: "invalid_transition" });
    expect((await asService(outcomeSql("token-1", "delivered", 2, "'msg_1'"))).rows[0].result)
      .toMatchObject({ recorded: false, reason: "invalid_transition" });
    const recorded = await asService(outcomeSql("token-1", "delivered", 1, "'msg_1'"));
    expect(recorded.rows[0].result.recorded).toBe(true);
    expect(recorded.rows[0].result.delivery).toMatchObject({
      status: "delivered", attempts: 1, provider_message_id: "msg_1",
    });
    expect(recorded.rows[0].result.delivery.claim_token).toBeNull();
    // A second outcome write under the spent token records nothing.
    expect((await asService(outcomeSql("token-1", "unknown", 1))).rows[0].result)
      .toMatchObject({ recorded: false });
  });
});

describe("handoff tombstone + quarantine wording (#971 fix-forward)", () => {
  async function asService(sql) {
    await db.exec("set role service_role;");
    try {
      return await db.query(sql);
    } finally {
      await db.exec("reset role;");
    }
  }
  const seedOwnerSubscriber = async () => {
    await asUser(OWNER_A, insertSubscriber(OWNER_A, "sub_a", "Jason", "owner"));
  };
  const queueSql = (dedupeKey) =>
    `select queue_payment_failed_notification(
       '${OWNER_A}', 'sub_a', '${dedupeKey}',
       'Payment failed: $1600.00', 'A $1600.00 payment failed.',
       '/forge/rental', '2026-12-28T16:00:00Z'::timestamptz) as result`;
  async function handedOffEmail(dedupeKey, token) {
    const queued = await asService(queueSql(dedupeKey));
    const email = queued.rows[0].result.deliveries.find((row) => row.channel === "email");
    await asService(
      `select claim_notification_email_delivery(
         '${OWNER_A}', '${email.id}', '${token}', 600) as result`);
    const begun = await asService(
      `select begin_notification_email_handoff(
         '${OWNER_A}', '${email.id}', '${token}', 600) as result`);
    expect(begun.rows[0].result.begun).toBe(true);
    return { email, notificationId: queued.rows[0].result.notification_id };
  }

  it60("P1-A: cascade erase of a handed-off identity is refused for owner, co-owner, service, and direct SQL; hide path preserves it", async () => {
    await seedOwnerSubscriber();
    const { email, notificationId } = await handedOffEmail(
      "payment_failed:evt_tomb:sub_a", "token-tomb");
    // The exact #971 sequence leg 1: delete the parent so the FK
    // cascade erases the unknown delivery. Every actor must refuse.
    for (const uid of [OWNER_A, CO_OWNER]) {
      await expect(asUser(uid,
        `delete from notifications where id = '${notificationId}'`))
        .rejects.toThrow(/cannot be deleted|quarantin/i);
    }
    // service_role has no DELETE grant at all after the #974
    // grant contract, so the grant boundary refuses before the
    // row trigger would.
    await expect(asService(
      `delete from notification_deliveries where id = '${email.id}'`))
      .rejects.toThrow(/permission denied|cannot be deleted|quarantin/i);
    await expect(db.query(
      `delete from notifications where id = '${notificationId}'`))
      .rejects.toThrow(/cannot be deleted|quarantin/i);
    // Identity intact, still unknown, still unclaimable after expiry.
    await db.query(
      `update notification_deliveries
       set claim_expires_at = now() - interval '1 minute' where id = '${email.id}'`);
    expect((await asService(
      `select claim_notification_email_delivery(
         '${OWNER_A}', '${email.id}', 'token-2', 600) as result`)).rows[0].result)
      .toMatchObject({ claimed: false, reason: "outcome_unknown" });
    // Safe hide path: the owner can hide it from the inbox without
    // destroying the delivery identity/log.
    await asUser(OWNER_A,
      `update notifications set hidden_at = now() where id = '${notificationId}'`);
    const hidden = await asUser(OWNER_A,
      `select hidden_at from notifications where id = '${notificationId}'`);
    expect(hidden.rows[0].hidden_at).toBeTruthy();
    const kept = await asUser(OWNER_A,
      `select status, attempts from notification_deliveries where id = '${email.id}'`);
    expect(kept.rows).toEqual([{ status: "unknown", attempts: 1 }]);
    // Terminal not_sent is equally undeletable.
    const resolved = await asService(
      `select resolve_notification_email_outcome_unknown(
         '${OWNER_A}', '${email.id}', 'not_sent', null,
         'Provider lookup: no record at check time.') as result`);
    expect(resolved.rows[0].result.delivery.status).toBe("not_sent");
    await expect(asUser(OWNER_A,
      `delete from notifications where id = '${notificationId}'`))
      .rejects.toThrow(/cannot be deleted|quarantin/i);
  });

  it60("P1-A: tombstoned delivery id can never be recreated or claimed, even if the live row is gone; fresh ids still work", async () => {
    await seedOwnerSubscriber();
    // Simulate an erased identity: a tombstone exists with no live
    // delivery row (e.g. erased before this migration, then
    // backfilled from a surviving record, or a future cleanup bug).
    await asService(
      `insert into notification_delivery_tombstones
         (owner_id, delivery_id, notification_id, channel, provider_handoff_at)
       values ('${OWNER_A}', 'd_erased', 'n_erased', 'email', now())`);
    await asUser(OWNER_A, insertNotification(OWNER_A, "n_new", "sub_a"));
    // Leg 2 of #971: recreate the same delivery id as a clean
    // zero-attempt queued plan. Authenticated and service both refuse.
    await expect(asUser(OWNER_A,
      insertDelivery(OWNER_A, "d_erased", "n_new", "email", "queued")))
      .rejects.toThrow(/quarantin|tombstone/i);
    // service_role also has no INSERT grant on deliveries (writes
    // are SECURITY DEFINER RPCs), so the grant boundary refuses
    // before the tombstone trigger would.
    await expect(asService(
      insertDelivery(OWNER_A, "d_erased", "n_new", "email", "queued")))
      .rejects.toThrow(/permission denied|quarantin|tombstone/i);
    // A live queued row whose id is tombstoned (identity erased and
    // recreated before the guard existed) is never claimable.
    await asUser(OWNER_A, insertDelivery(OWNER_A, "d_live", "n_new", "email", "queued"));
    await asService(
      `insert into notification_delivery_tombstones
         (owner_id, delivery_id, notification_id, channel, provider_handoff_at)
       values ('${OWNER_A}', 'd_live', 'n_new', 'email', now())`);
    expect((await asService(
      `select claim_notification_email_delivery(
         '${OWNER_A}', 'd_live', 'token-x', 600) as result`)).rows[0].result)
      .toMatchObject({ claimed: false, reason: "not_sent_terminal", boundary_version: 3 });
    // And it can never begin a second handoff either.
    expect((await asService(
      `select begin_notification_email_handoff(
         '${OWNER_A}', 'd_live', 'token-x', 600) as result`)).rows[0].result)
      .toMatchObject({ begun: false, reason: "not_sent_terminal" });
    // Positive control: a fresh, never-tombstoned queued email on a
    // new notification claims normally.
    await asUser(OWNER_A, insertNotification(OWNER_A, "n_fresh", "sub_a"));
    await asUser(OWNER_A, insertDelivery(OWNER_A, "d_fresh", "n_fresh", "email", "queued"));
    expect((await asService(
      `select claim_notification_email_delivery(
         '${OWNER_A}', 'd_fresh', 'token-fresh', 600) as result`)).rows[0].result)
      .toMatchObject({ claimed: true, boundary_version: 3 });
  });

  it60("P1-A positive control: never-handed-off notification deletes, cascades, and its ids can be recreated and claimed", async () => {
    await seedOwnerSubscriber();
    await asUser(OWNER_A, insertNotification(OWNER_A, "n_plan", "sub_a"));
    await asUser(OWNER_A, insertDelivery(OWNER_A, "d_plan_inbox", "n_plan", "in_app", "delivered"));
    await asUser(OWNER_A, insertDelivery(OWNER_A, "d_plan_email", "n_plan", "email", "queued"));
    await asUser(OWNER_A, "delete from notifications where id = 'n_plan'");
    const gone = await asUser(OWNER_A,
      "select count(*)::int as n from notification_deliveries where notification_id = 'n_plan'");
    expect(gone.rows[0].n).toBe(0);
    // Same ids recreated as an honest plan: allowed, claimable.
    await asUser(OWNER_A, insertNotification(OWNER_A, "n_plan", "sub_a"));
    await asUser(OWNER_A, insertDelivery(OWNER_A, "d_plan_email", "n_plan", "email", "queued"));
    expect((await asService(
      `select claim_notification_email_delivery(
         '${OWNER_A}', 'd_plan_email', 'token-plan', 600) as result`)).rows[0].result)
      .toMatchObject({ claimed: true, boundary_version: 3 });
  });

  it60("tombstone is server-controlled and immutable: authenticated/anon cannot read it, service cannot update or delete it", async () => {
    await seedOwnerSubscriber();
    const { email } = await handedOffEmail(
      "payment_failed:evt_immut:sub_a", "token-immut");
    // Handoff itself wrote the tombstone (visible to service only).
    const rows = await asService(
      `select delivery_id, channel from notification_delivery_tombstones
       where owner_id = '${OWNER_A}'`);
    expect(rows.rows).toEqual([{ delivery_id: email.id, channel: "email" }]);
    await expect(asUser(OWNER_A,
      "select * from notification_delivery_tombstones")).rejects.toThrow();
    await expect(asUser(CO_OWNER,
      "select * from notification_delivery_tombstones")).rejects.toThrow();
    await db.exec("set role anon;");
    try {
      await expect(db.query(
        "select * from notification_delivery_tombstones")).rejects.toThrow();
    } finally {
      await db.exec("reset role;");
    }
    await expect(asService(
      `delete from notification_delivery_tombstones
       where delivery_id = '${email.id}'`)).rejects.toThrow();
    await expect(asService(
      `update notification_delivery_tombstones set channel = 'sms'
       where delivery_id = '${email.id}'`)).rejects.toThrow();
    // Identity fields of a stamped delivery cannot be rewritten or
    // unstamped to launder it back into a clean plan.
    await expect(db.query(
      `update notification_deliveries
       set provider_handoff_at = null, provider_handoff_token = null
       where id = '${email.id}'`)).rejects.toThrow();
    await expect(db.query(
      `update notification_deliveries set id = 'd_laundered'
       where id = '${email.id}'`)).rejects.toThrow();
  });

  it60("migration re-apply backfills tombstones for already-stamped rows (idempotent)", async () => {
    await seedOwnerSubscriber();
    const { email } = await handedOffEmail(
      "payment_failed:evt_backfill:sub_a", "token-backfill");
    // Simulate a row stamped before the tombstone existed.
    await db.query(
      `delete from notification_delivery_tombstones
       where delivery_id = '${email.id}'`);
    await db.exec(tombstoneMigrationSql());
    const rows = await asService(
      `select delivery_id from notification_delivery_tombstones
       where owner_id = '${OWNER_A}'`);
    expect(rows.rows).toEqual([{ delivery_id: email.id }]);
  });

  it60("P1-B post-confirm rendezvous: confirm succeeds, worker held, lease expires, not_sent resolution is quarantine wording with no replacement advice", async () => {
    await seedOwnerSubscriber();
    const { email } = await handedOffEmail(
      "payment_failed:evt_postconfirm:sub_a", "token-pc");
    // Final confirm succeeds -- the worker is now held AFTER confirm,
    // before the provider call (the exact #971 P1-B interval).
    expect((await asService(
      `select confirm_notification_email_handoff(
         '${OWNER_A}', '${email.id}', 'token-pc') as result`)).rows[0].result)
      .toMatchObject({ confirmed: true });
    await db.query(
      `update notification_deliveries
       set claim_expires_at = now() - interval '1 second' where id = '${email.id}'`);
    // Provider has seen nothing YET; a person resolves not_sent.
    // The stored wording must stay unresolved/quarantine: the held
    // worker may still complete the original invocation, so this
    // must not establish no-send or advise a replacement.
    const resolved = await asService(
      `select resolve_notification_email_outcome_unknown(
         '${OWNER_A}', '${email.id}', 'not_sent', null,
         'Provider lookup: no record at check time.') as result`);
    const detail = resolved.rows[0].result.delivery.detail;
    expect(detail).toMatch(/quarantin/i);
    expect(detail).toMatch(/may still complete|unresolved/i);
    expect(detail).not.toMatch(/create a new notification/i);
    expect(detail).not.toMatch(/confirmed not sent/i);
    // Same-row claim stays refused; the held worker's late outcome
    // cannot reopen the terminal row.
    expect((await asService(
      `select claim_notification_email_delivery(
         '${OWNER_A}', '${email.id}', 'token-replacement', 600) as result`)).rows[0].result)
      .toMatchObject({ claimed: false, reason: "not_sent_terminal" });
    expect((await asService(
      `select record_notification_email_outcome(
         '${OWNER_A}', '${email.id}', 'token-pc', 'delivered',
         'Delivered by email.', 1, 'msg_late', now()) as result`)).rows[0].result)
      .toMatchObject({ recorded: false, reason: "not_sent_terminal" });
  });
});

describe("service_role grant contract (#974 residual fix-forward)", () => {
  async function asService(sql) {
    await db.exec("set role service_role;");
    try {
      return await db.query(sql);
    } finally {
      await db.exec("reset role;");
    }
  }
  async function asAnon(sql) {
    await db.exec("set role anon;");
    try {
      return await db.query(sql);
    } finally {
      await db.exec("reset role;");
    }
  }
  const seed = async () => {
    await asUser(OWNER_A, insertSubscriber(OWNER_A, "sub_a", "Jason", "owner"));
    await asUser(OWNER_A, insertNotification(OWNER_A, "n_a", "sub_a"));
    await asUser(OWNER_A,
      insertDelivery(OWNER_A, "d_a", "n_a", "email", "queued"));
    await asService(
      `insert into notification_delivery_tombstones
         (owner_id, delivery_id, notification_id, channel, provider_handoff_at)
       values ('${OWNER_A}', 'd_tomb', 'n_a', 'email', now())`);
  };

  it60("fixture carries the production authority model: service_role BYPASSRLS", async () => {
    const { rows } = await db.query(
      "select rolbypassrls from pg_roles where rolname = 'service_role'");
    expect(rows).toEqual([{ rolbypassrls: true }]);
    const auth = await db.query(
      "select rolbypassrls from pg_roles where rolname = 'authenticated'");
    expect(auth.rows).toEqual([{ rolbypassrls: false }]);
  });

  it60("tombstone is immutable against BYPASSRLS service_role: update/delete/truncate refused, select/insert work", async () => {
    await seed();
    // Legitimate contract: read + append.
    const rows = await asService(
      "select delivery_id from notification_delivery_tombstones");
    expect(rows.rows).toEqual([{ delivery_id: "d_tomb" }]);
    await asService(
      `insert into notification_delivery_tombstones
         (owner_id, delivery_id, notification_id, channel)
       values ('${OWNER_A}', 'd_tomb2', 'n_a', 'email')`);
    // The #974 residual legs. TRUNCATE is the critical one: it
    // bypasses row triggers entirely, so only the grant boundary
    // can refuse it -- and BYPASSRLS means no policy backstop.
    await expect(asService(
      "update notification_delivery_tombstones set channel = 'sms'"))
      .rejects.toThrow(/permission denied/i);
    await expect(asService(
      "delete from notification_delivery_tombstones"))
      .rejects.toThrow(/permission denied/i);
    await expect(asService(
      "truncate notification_delivery_tombstones"))
      .rejects.toThrow(/permission denied/i);
    const kept = await asService(
      "select count(*)::int as n from notification_delivery_tombstones");
    expect(kept.rows).toEqual([{ n: 2 }]);
  });

  it60("notifications/deliveries: service_role is read-only, truncate/delete/update/insert refused", async () => {
    await seed();
    expect((await asService("select id from notifications")).rows)
      .toEqual([{ id: "n_a" }]);
    expect((await asService("select id from notification_deliveries")).rows)
      .toEqual([{ id: "d_a" }]);
    for (const table of ["notifications", "notification_deliveries"]) {
      await expect(asService(`truncate ${table}`))
        .rejects.toThrow(/permission denied/i);
      await expect(asService(`delete from ${table}`))
        .rejects.toThrow(/permission denied/i);
    }
    await expect(asService(
      "update notifications set title = 'x' where id = 'n_a'"))
      .rejects.toThrow(/permission denied/i);
    await expect(asService(
      "update notification_deliveries set status = 'failed' where id = 'd_a'"))
      .rejects.toThrow(/permission denied/i);
    await expect(asService(insertNotification(OWNER_A, "n_svc", "sub_a")))
      .rejects.toThrow(/permission denied/i);
    await expect(asService(
      insertDelivery(OWNER_A, "d_svc", "n_a", "email", "queued")))
      .rejects.toThrow(/permission denied/i);
    // Rows untouched by every refused leg.
    const kept = await asUser(OWNER_A,
      `select (select count(*)::int from notifications) as n,
              (select count(*)::int from notification_deliveries) as d`);
    expect(kept.rows).toEqual([{ n: 1, d: 1 }]);
  });

  it60("sibling lineage tables: service_role select-only (outbox select/insert/update), no delete/truncate anywhere", async () => {
    await seed();
    for (const table of [
      "notification_subscribers",
      "notification_preferences",
      "notification_templates",
      "payment_failed_notification_outbox",
    ]) {
      await expect(asService(`truncate ${table}`))
        .rejects.toThrow(/permission denied/i);
      await expect(asService(`delete from ${table}`))
        .rejects.toThrow(/permission denied/i);
      await asService(`select count(*) from ${table}`);
    }
    // Outbox stated contract still works end to end.
    await asService(
      `insert into payment_failed_notification_outbox
         (owner_id, provider_event_id, title)
       values ('${OWNER_A}', 'evt_grant', 'Payment failed')`);
    await asService(
      `update payment_failed_notification_outbox
       set attempts = attempts + 1 where provider_event_id = 'evt_grant'`);
    const rows = await asService(
      "select attempts from payment_failed_notification_outbox");
    expect(rows.rows).toEqual([{ attempts: 1 }]);
  });

  it60("authenticated keeps intended CRUD but loses ambient truncate; guard functions are not executable by API roles", async () => {
    await seed();
    for (const table of [
      "notifications",
      "notification_subscribers",
      "notification_preferences",
      "notification_templates",
    ]) {
      await expect(asUser(OWNER_A, `truncate ${table}`))
        .rejects.toThrow(/permission denied/i);
    }
    // CRUD positive control on the parent table.
    await asUser(OWNER_A, insertNotification(OWNER_A, "n_crud", "sub_a"));
    await asUser(OWNER_A,
      "update notifications set title = 'Updated' where id = 'n_crud'");
    await asUser(OWNER_A, "delete from notifications where id = 'n_crud'");
    // Guard trigger functions: ambient EXECUTE revoked for every
    // API role (triggers still fire -- proven by the #971 suite).
    for (const fn of [
      "guard_notification_delivery_identity",
      "guard_notification_delete",
    ]) {
      await expect(asService(`select public.${fn}()`))
        .rejects.toThrow(/permission denied/i);
      await expect(asUser(OWNER_A, `select public.${fn}()`))
        .rejects.toThrow(/permission denied/i);
      await expect(asAnon(`select public.${fn}()`))
        .rejects.toThrow(/permission denied/i);
    }
  });

  it60("SECURITY DEFINER RPC path still works as service_role after the revoke", async () => {
    await seed();
    const { rows } = await asService(
      `select claim_notification_email_delivery(
         '${OWNER_A}', 'd_a', 'token-grant', 600) as result`);
    expect(rows[0].result).toMatchObject({
      claimed: true, boundary_version: 3,
    });
  });
});
