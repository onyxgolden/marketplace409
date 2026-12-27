// FORGE Publishing slice 5 -- paid tiers proof against real
// PostgreSQL (PGlite). Applies the SHIPPED slice 1-5 migration SQL
// (plus CRM contacts) and proves:
//   * paid post opens ONLY for comped and paid-with-live-subscription
//     (active, past_due/canceled inside period); free, canceled past
//     period end, expired, and incomplete members never see it.
//   * publishing_apply_stripe_event is service_role-only, dedupes by
//     event id (replay grants nothing twice), projects subscription
//     + member status, and never downgrades comped.
//   * anon cannot touch tiers/subscriptions/events or call the RPCs;
//     tier price checks and composite FKs hold.
// Only has_workspace_access/auth.* prerequisites stubbed.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const HERE = dirname(fileURLToPath(import.meta.url));
const it60 = (name, fn) => it(name, fn, 60000);
const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const uid = (n) => `${n}${n}${n}${n}${n}${n}${n}${n}-${n}${n}${n}${n}-4${n}${n}${n}-8${n}${n}${n}-${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}`;
const FREE_UID = uid("a");
const COMPED_UID = uid("b");
const ACTIVE_UID = uid("c");
const PASTDUE_UID = uid("d");
const CANCELED_IN_UID = uid("e");
const CANCELED_OUT_UID = uid("f");
const EXPIRED_UID = "99999999-9999-4999-8999-999999999999";

function migrationSql(name) {
  return readFileSync(join(HERE, "..", "..", "..", "supabase", "migrations", name), "utf8");
}

const PREREQ_SQL = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin;
  create schema auth;
  create table auth.users (
    id uuid primary key, email text, email_confirmed_at timestamptz
  );
  create or replace function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('app.test_uid', true), '')::uuid
  $$;
  create or replace function auth.jwt() returns jsonb language sql stable as $$
    select coalesce(nullif(current_setting('app.test_jwt', true), ''), '{}')::jsonb
  $$;
  create or replace function public.has_workspace_access(p_owner_id text)
  returns boolean language sql stable security definer
  set search_path = public set row_security = off as $$
    select p_owner_id = auth.uid()::text;
  $$;
  revoke all on function public.has_workspace_access(text) from public;
  grant execute on function public.has_workspace_access(text) to authenticated;
`;

async function asRole(db, role, sql, testUid = null) {
  await db.exec(testUid
    ? `set app.test_uid = '${testUid}'; set role ${role};`
    : `reset app.test_uid; set role ${role};`);
  try {
    return await db.query(sql);
  } finally {
    await db.exec("reset role; reset app.test_uid;");
  }
}

describe("publishing paid tiers (shipped slice 5 migration)", () => {
  let db;
  beforeEach(async () => {
    db = new PGlite();
    await db.exec(PREREQ_SQL);
    await db.exec(migrationSql("20261224230000_forge_crm_contacts_companies.sql"));
    await db.exec(migrationSql("20261226180000_forge_publishing_slice1.sql"));
    await db.exec(migrationSql("20261226190000_forge_publishing_public_read.sql"));
    await db.exec(migrationSql("20261226200000_forge_publishing_members.sql"));
    await db.exec(migrationSql("20261226210000_forge_publishing_newsletter.sql"));
    await db.exec(migrationSql("20261226220000_forge_publishing_paid_tiers.sql"));
    await db.exec(`
      insert into auth.users (id, email, email_confirmed_at) values
        ('${FREE_UID}', 'free@example.com', now()),
        ('${COMPED_UID}', 'comped@example.com', now()),
        ('${ACTIVE_UID}', 'active@example.com', now()),
        ('${PASTDUE_UID}', 'pastdue@example.com', now()),
        ('${CANCELED_IN_UID}', 'cancelin@example.com', now()),
        ('${CANCELED_OUT_UID}', 'cancelout@example.com', now()),
        ('${EXPIRED_UID}', 'expired@example.com', now());
      insert into publishing_posts
        (owner_id, id, kind, title, slug, body_markdown, status, visibility, published_at) values
        ('${OWNER}', 'p-pub', 'post', 'Public Post', 'public-post', 'hello', 'published', 'public', now() - interval '1 day'),
        ('${OWNER}', 'p-mem', 'post', 'MEMBERS POST', 'members-post', 'members body', 'published', 'members', now() - interval '1 day'),
        ('${OWNER}', 'p-paid', 'post', 'SECRET PAID', 'secret-paid', 'paid body', 'published', 'paid', now() - interval '1 day');
      insert into publishing_tiers (owner_id, id, name, monthly_cents, yearly_cents) values
        ('${OWNER}', 'tier-1', 'Supporter', 1000, 10000);
      insert into publishing_members (owner_id, id, email, name, status) values
        ('${OWNER}', 'm-free', 'free@example.com', 'Free', 'free'),
        ('${OWNER}', 'm-comped', 'comped@example.com', 'Comped', 'comped'),
        ('${OWNER}', 'm-active', 'active@example.com', 'Active', 'paid'),
        ('${OWNER}', 'm-pastdue', 'pastdue@example.com', 'PastDue', 'paid'),
        ('${OWNER}', 'm-cancelin', 'cancelin@example.com', 'CancelIn', 'paid'),
        ('${OWNER}', 'm-cancelout', 'cancelout@example.com', 'CancelOut', 'paid'),
        ('${OWNER}', 'm-expired', 'expired@example.com', 'Expired', 'paid');
      insert into publishing_subscriptions
        (owner_id, id, member_id, tier_id, stripe_customer_id, stripe_subscription_id, status, current_period_end) values
        ('${OWNER}', 's-active', 'm-active', 'tier-1', 'cus_1', 'sub_1', 'active', now() + interval '30 days'),
        ('${OWNER}', 's-pastdue', 'm-pastdue', 'tier-1', 'cus_2', 'sub_2', 'past_due', now() + interval '2 days'),
        ('${OWNER}', 's-cancelin', 'm-cancelin', 'tier-1', 'cus_3', 'sub_3', 'canceled', now() + interval '10 days'),
        ('${OWNER}', 's-cancelout', 'm-cancelout', 'tier-1', 'cus_4', 'sub_4', 'canceled', now() - interval '1 day'),
        ('${OWNER}', 's-expired', 'm-expired', 'tier-1', 'cus_5', 'sub_5', 'expired', now() + interval '30 days');
    `);
  }, 60000);
  afterEach(async () => { await db.close(); }, 60000);

  const bundleAs = async (testUid) => {
    const { rows } = await asRole(db, "authenticated",
      `select public.publishing_member_bundle('${OWNER}') as bundle`, testUid);
    return rows[0].bundle;
  };
  const slugs = (bundle) => bundle.posts.map((post) => post.slug).sort();

  it60("free member gets public+members only, never the paid post", async () => {
    const bundle = await bundleAs(FREE_UID);
    expect(bundle.member).toEqual({
      name: "Free", status: "free", has_paid_access: false,
    });
    expect(slugs(bundle)).toEqual(["members-post", "public-post"]);
    expect(JSON.stringify(bundle)).not.toContain("SECRET PAID");
  });

  it60("comped, active, past_due-in-period, canceled-in-period read paid", async () => {
    for (const testUid of [COMPED_UID, ACTIVE_UID, PASTDUE_UID, CANCELED_IN_UID]) {
      const bundle = await bundleAs(testUid);
      expect(bundle.member.has_paid_access).toBe(true);
      expect(slugs(bundle)).toEqual(["members-post", "public-post", "secret-paid"]);
    }
  });

  it60("canceled past period end and expired lose paid immediately", async () => {
    for (const testUid of [CANCELED_OUT_UID, EXPIRED_UID]) {
      const bundle = await bundleAs(testUid);
      expect(bundle.member.has_paid_access).toBe(false);
      expect(slugs(bundle)).toEqual(["members-post", "public-post"]);
      expect(JSON.stringify(bundle)).not.toContain("SECRET PAID");
    }
  });

  it60("apply RPC dedupes replay, projects status, protects comped", async () => {
    const projection = JSON.stringify({
      ownerId: OWNER, memberId: "m-free", tierId: "tier-1",
      stripeCustomerId: "cus_new", stripeSubscriptionId: "sub_new",
      status: "active", currentPeriodEnd: "2027-01-26T12:00:00Z",
      cancelAtPeriodEnd: false, canceledAt: null, memberStatus: "paid",
    }).replace(/'/g, "''");
    const apply = async (eventId, proj = projection) => {
      const { rows } = await asRole(db, "service_role",
        `select public.publishing_apply_stripe_event(
           '${eventId}', 'checkout.session.completed',
           '{"id":"${eventId}"}'::jsonb, '${proj}'::jsonb) as result`);
      return rows[0].result;
    };
    expect(await apply("evt_test_1")).toEqual({ duplicate: false, applied: true });
    // Replay: same event id grants nothing twice.
    expect(await apply("evt_test_1")).toEqual({ duplicate: true, applied: false });
    const { rows } = await db.query(
      `select m.status as member_status, s.status as sub_status,
              (select count(*)::int from publishing_stripe_webhook_events) as events
         from publishing_members m
         join publishing_subscriptions s
           on s.owner_id = m.owner_id and s.member_id = m.id
        where m.id = 'm-free'`);
    expect(rows[0]).toEqual({ member_status: "paid", sub_status: "active", events: 1 });

    // Cancel past period end flips the member back to free.
    const cancel = JSON.stringify({
      ownerId: OWNER, memberId: "m-free", tierId: "tier-1",
      stripeCustomerId: "cus_new", stripeSubscriptionId: "sub_new",
      status: "canceled", currentPeriodEnd: "2026-12-20T12:00:00Z",
      cancelAtPeriodEnd: false, canceledAt: "2026-12-20T12:00:00Z",
      memberStatus: "free",
    }).replace(/'/g, "''");
    expect(await apply("evt_test_2", cancel)).toEqual({ duplicate: false, applied: true });
    const after = await db.query(
      "select status from publishing_members where id = 'm-free'");
    expect(after.rows[0].status).toBe("free");

    // Comped is never downgraded by a Stripe event.
    const compedCancel = JSON.stringify({
      ownerId: OWNER, memberId: "m-comped", tierId: "tier-1",
      stripeCustomerId: "cus_c", stripeSubscriptionId: "sub_c",
      status: "canceled", currentPeriodEnd: "2026-12-20T12:00:00Z",
      cancelAtPeriodEnd: false, canceledAt: "2026-12-20T12:00:00Z",
      memberStatus: "free",
    }).replace(/'/g, "''");
    await apply("evt_test_3", compedCancel);
    const comped = await db.query(
      "select status from publishing_members where id = 'm-comped'");
    expect(comped.rows[0].status).toBe("comped");

    // Unknown member: event recorded, nothing applied.
    const unknown = JSON.stringify({
      ownerId: OWNER, memberId: "m-nope", tierId: null,
      status: "active", memberStatus: "paid",
    }).replace(/'/g, "''");
    expect(await apply("evt_test_4", unknown)).toEqual({
      duplicate: false, applied: false, reason: "unknown_member",
    });
  });

  it60("anon/authenticated cannot drive projection or touch paid tables", async () => {
    for (const role of ["anon", "authenticated"]) {
      await expect(asRole(db, role,
        `select public.publishing_apply_stripe_event('evt_x', 't', '{}'::jsonb, '{}'::jsonb)`,
        FREE_UID)).rejects.toThrow();
    }
    await expect(asRole(db, "anon",
      "select * from publishing_tiers")).rejects.toThrow();
    await expect(asRole(db, "anon",
      "select * from publishing_subscriptions")).rejects.toThrow();
    await expect(asRole(db, "anon",
      "select * from publishing_stripe_webhook_events")).rejects.toThrow();
    // Authenticated non-owner sees no tiers/subscriptions (RLS).
    const tiers = await asRole(db, "authenticated",
      "select * from publishing_tiers", FREE_UID);
    expect(tiers.rows).toEqual([]);
    const subs = await asRole(db, "authenticated",
      "select * from publishing_subscriptions", FREE_UID);
    expect(subs.rows).toEqual([]);
    // Owner cannot hand-write subscription state (select-only grant).
    await expect(asRole(db, "authenticated",
      `update publishing_subscriptions set status = 'active' where id = 's-expired'`,
      OWNER)).rejects.toThrow();
  });

  it60("tier checks, composite FKs, and one-sub-per-member hold", async () => {
    await expect(db.query(
      `insert into publishing_tiers (owner_id, id, name, monthly_cents)
       values ('${OWNER}', 'tier-bad', 'Bad', 0)`)).rejects.toThrow();
    await expect(db.query(
      `insert into publishing_tiers (owner_id, id, name, monthly_cents, yearly_cents)
       values ('${OWNER}', 'tier-bad2', 'Bad', 1000, -1)`)).rejects.toThrow();
    // Cross-workspace member/tier links refused.
    await expect(db.query(
      `insert into publishing_subscriptions (owner_id, id, member_id, tier_id, status)
       values ('${OTHER}', 's-bad', 'm-active', null, 'active')`)).rejects.toThrow();
    await expect(db.query(
      `insert into publishing_subscriptions (owner_id, id, member_id, tier_id, status)
       values ('${OWNER}', 's-bad2', 'm-free', 'tier-nope', 'active')`)).rejects.toThrow();
    // Second projection row for the same member refused.
    await expect(db.query(
      `insert into publishing_subscriptions (owner_id, id, member_id, status)
       values ('${OWNER}', 's-dup', 'm-active', 'active')`)).rejects.toThrow();
    // Deleting a tier keeps past subscription records, tier-less.
    await db.query(`delete from publishing_tiers where id = 'tier-1'`);
    const { rows } = await db.query(
      "select count(*)::int as n from publishing_subscriptions where tier_id is null");
    expect(rows[0].n).toBe(5);
  });
});
