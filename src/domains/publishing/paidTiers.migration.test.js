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

// Positive exact metadata binding (#936) for record/reconcile.
const boundMeta = (intentId, memberId = "m-free", over = {}) =>
  `'${JSON.stringify({
    forge_owner_id: OWNER, forge_member_id: memberId,
    forge_tier_id: "tier-1", forge_intent_id: intentId, ...over,
  }).replace(/'/g, "''")}'::jsonb`;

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
    await db.exec(migrationSql("20261227020000_forge_publishing_paid_fix917.sql"));
    await db.exec(migrationSql("20261228130000_forge_publishing_paid_fix920.sql"));
    await db.exec(migrationSql("20261228210000_forge_publishing_paid_fix936.sql"));
    await db.exec(migrationSql("20261228240000_forge_publishing_legacy_checkout_provenance_fix956.sql"));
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

  // Fix-forward #917 P1-1: distinct stale event cannot restore
  // revoked access through the actual RPC; re-subscribe can.
  it60("stale distinct checkout after deletion is refused; re-subscribe applies", async () => {
    const JAN1 = Math.floor(Date.parse("2027-01-01T12:00:00Z") / 1000);
    const JAN31 = Math.floor(Date.parse("2027-01-31T12:00:00Z") / 1000);
    const FEB15 = Math.floor(Date.parse("2027-02-15T12:00:00Z") / 1000);
    const proj = (over) => JSON.stringify({
      ownerId: OWNER, memberId: "m-free", tierId: "tier-1",
      stripeCustomerId: "cus_917", stripeSubscriptionId: "sub_917",
      status: "active", currentPeriodEnd: null,
      provisionalUntil: "2027-01-02T12:00:00Z",
      cancelAtPeriodEnd: false, canceledAt: null,
      memberStatus: "paid", eventCreated: JAN1, ...over,
    }).replace(/'/g, "''");
    const apply = async (eventId, type, projection) => {
      const { rows } = await asRole(db, "service_role",
        `select public.publishing_apply_stripe_event(
           '${eventId}', '${type}', '{}'::jsonb, '${projection}'::jsonb) as result`);
      return rows[0].result;
    };
    expect(await apply("evt_917_co", "checkout.session.completed", proj({})))
      .toEqual({ duplicate: false, applied: true });
    expect(await apply("evt_917_del", "customer.subscription.deleted", proj({
      status: "canceled", currentPeriodEnd: "2027-01-31T12:00:00Z",
      provisionalUntil: null, canceledAt: "2027-01-31T12:00:00Z",
      memberStatus: "free", eventCreated: JAN31,
    }))).toEqual({ duplicate: false, applied: true });
    // Delayed distinct Jan 1 checkout: stale, nothing restored.
    expect(await apply("evt_917_stale", "checkout.session.completed", proj({})))
      .toEqual({ duplicate: false, applied: false, reason: "stale_event" });
    // Same-ID replay of the stale event dedupes.
    expect(await apply("evt_917_stale", "checkout.session.completed", proj({})))
      .toEqual({ duplicate: true, applied: false });
    const mid = await db.query(
      `select m.status as member_status, s.status as sub_status,
              s.current_period_end is not null as period_kept
         from publishing_members m
         join publishing_subscriptions s
           on s.owner_id = m.owner_id and s.member_id = m.id
        where m.id = 'm-free'`);
    expect(mid.rows[0]).toEqual({
      member_status: "free", sub_status: "canceled", period_kept: true,
    });
    // Legitimate re-subscribe: new subscription, newer event.
    expect(await apply("evt_917_re", "checkout.session.completed", proj({
      stripeSubscriptionId: "sub_917_new", eventCreated: FEB15,
      provisionalUntil: "2027-02-16T12:00:00Z",
    }))).toEqual({ duplicate: false, applied: true });
    const after = await db.query(
      "select status from publishing_members where id = 'm-free'");
    expect(after.rows[0].status).toBe("paid");
  });

  // Fix-forward #917 P1-2: one durable intent per member.
  it60("checkout intent: reserve/reuse/conflict/already-subscribed/expire", async () => {
    const reserve = async (memberId, tierId = "tier-1", interval = "monthly") => {
      const { rows } = await asRole(db, "authenticated",
        `select public.publishing_reserve_checkout_intent(
           '${OWNER}', '${memberId}', '${tierId}', '${interval}') as result`,
        OWNER);
      return rows[0].result;
    };
    const first = await reserve("m-free");
    expect(first.outcome).toBe("reserved");
    expect(first.idempotency_key).toMatch(/^publishing-checkout-/);
    // Retry / parallel POST: same intent, same key.
    const retry = await reserve("m-free");
    expect(retry.outcome).toBe("reuse");
    expect(retry.intent_id).toBe(first.intent_id);
    expect(retry.idempotency_key).toBe(first.idempotency_key);
    // Different interval while a link is open: conflict, no 2nd link.
    expect((await reserve("m-free", "tier-1", "yearly")).outcome)
      .toBe("intent_conflict");
    // Record session; reuse now returns the same URL. #936:
    // authenticated callers have NO record path at all; only the
    // service role records, identity-bound to the intent.
    await expect(asRole(db, "authenticated",
      `select public.publishing_record_checkout_session(
         '${OWNER}', '${first.intent_id}', 'm-free', 'tier-1', 'cs_917',
         'https://checkout.stripe.com/c/pay/cs_917',
         ${boundMeta(first.intent_id)})`, OWNER)).rejects.toThrow();
    const { rows: rec } = await asRole(db, "service_role",
      `select public.publishing_record_checkout_session(
         '${OWNER}', '${first.intent_id}', 'm-free', 'tier-1', 'cs_917',
         'https://checkout.stripe.com/c/pay/cs_917',
         ${boundMeta(first.intent_id)}) as result`);
    expect(rec[0].result.outcome).toBe("recorded");
    const reuse = await reserve("m-free");
    expect(reuse.checkout_url).toContain("cs_917");
    // Already-subscribed and comped members get no link.
    expect((await reserve("m-active")).outcome).toBe("already_subscribed");
    expect((await reserve("m-pastdue")).outcome).toBe("already_subscribed");
    expect((await reserve("m-cancelin")).outcome).toBe("already_subscribed");
    expect((await reserve("m-comped")).outcome).toBe("comped");
    // #920: local expiry does NOT free the slot. The intent parks
    // settlement_unknown (same intent, session A named for provider
    // reconciliation) and no fresh reservation mints beside it.
    await db.query(
      `update publishing_checkout_intents
          set expires_at = now() - interval '1 minute'
        where id = '${first.intent_id}'`);
    const parked = await reserve("m-free", "tier-1", "yearly");
    expect(parked.outcome).toBe("settlement_unknown");
    expect(parked.intent_id).toBe(first.intent_id);
    expect(parked.stripe_session_id).toBe("cs_917");
    const parkedRows = await db.query(
      `select status from publishing_checkout_intents
        where owner_id = '${OWNER}' and member_id = 'm-free'`);
    expect(parkedRows.rows).toEqual([{ status: "settlement_unknown" }]);
    // Only authoritative expired+unpaid reconciliation releases it,
    // and only service_role may record that outcome.
    await expect(asRole(db, "authenticated",
      `select public.publishing_reconcile_checkout_intent(
         '${OWNER}', '${first.intent_id}', 'cs_917', 'expired_unpaid', null,
         ${boundMeta(first.intent_id)})`,
      OWNER)).rejects.toThrow();
    await expect(asRole(db, "anon",
      `select public.publishing_reconcile_checkout_intent(
         '${OWNER}', '${first.intent_id}', 'cs_917', 'expired_unpaid', null,
         ${boundMeta(first.intent_id)})`))
      .rejects.toThrow();
    const { rows: released } = await asRole(db, "service_role",
      `select public.publishing_reconcile_checkout_intent(
         '${OWNER}', '${first.intent_id}', 'cs_917', 'expired_unpaid', null,
         ${boundMeta(first.intent_id)})
         as result`);
    expect(released[0].result.outcome).toBe("released");
    const fresh = await reserve("m-free", "tier-1", "yearly");
    expect(fresh.outcome).toBe("reserved");
    expect(fresh.intent_id).not.toBe(first.intent_id);
    // Partial unique index: a second open intent is impossible.
    await expect(db.query(
      `insert into publishing_checkout_intents
         (owner_id, id, member_id, tier_id, billing_interval,
          idempotency_key, expires_at)
       values ('${OWNER}', 'intent-dup', 'm-free', 'tier-1', 'monthly',
               'key-dup', now() + interval '1 hour')`)).rejects.toThrow();
    // Anon cannot reserve or read intents.
    await expect(asRole(db, "anon",
      `select public.publishing_reserve_checkout_intent(
         '${OWNER}', 'm-free', 'tier-1', 'monthly')`)).rejects.toThrow();
    await expect(asRole(db, "anon",
      "select * from publishing_checkout_intents")).rejects.toThrow();
  });

  // Fix-forward #920 P1: delayed completion across expiry. Session
  // A completes just before expiry, webhook delayed; expiry+1 must
  // NOT mint B. The signed completion then closes A and reserve
  // stays already_subscribed -- one intent, one subscription.
  it60("delayed completion across expiry never mints B (#920)", async () => {
    const reserve = async (memberId = "m-free") => {
      const { rows } = await asRole(db, "authenticated",
        `select public.publishing_reserve_checkout_intent(
           '${OWNER}', '${memberId}', 'tier-1', 'monthly') as result`,
        OWNER);
      return rows[0].result;
    };
    const first = await reserve();
    expect(first.outcome).toBe("reserved");
    const { rows: rec } = await asRole(db, "service_role",
      `select public.publishing_record_checkout_session(
         '${OWNER}', '${first.intent_id}', 'm-free', 'tier-1', 'cs_A',
         'https://checkout.stripe.com/c/pay/cs_A',
         ${boundMeta(first.intent_id)}) as result`);
    expect(rec[0].result.outcome).toBe("recorded");
    // A completes at Stripe just before expiry; webhook delayed.
    // Local expiry passes with no projected subscription.
    await db.query(
      `update publishing_checkout_intents
          set expires_at = now() - interval '1 second'
        where id = '${first.intent_id}'`);
    const afterExpiry = await reserve();
    expect(afterExpiry.outcome).toBe("settlement_unknown");
    expect(afterExpiry.intent_id).toBe(first.intent_id);
    expect(afterExpiry.stripe_session_id).toBe("cs_A");
    // Repeated POSTs stay parked; still exactly one intent row.
    expect((await reserve()).outcome).toBe("settlement_unknown");
    const count = await db.query(
      `select count(*)::int as n from publishing_checkout_intents
        where owner_id = '${OWNER}' and member_id = 'm-free'`);
    expect(count.rows[0].n).toBe(1);
    // The delayed signed completion finally lands: closes A,
    // projects the subscription, reserve refuses a second link.
    const projection = JSON.stringify({
      ownerId: OWNER, memberId: "m-free", tierId: "tier-1",
      intentId: first.intent_id, stripeSessionId: "cs_A",
      stripeCustomerId: "cus_A", stripeSubscriptionId: "sub_A",
      status: "active", currentPeriodEnd: null,
      provisionalUntil: new Date(Date.now() + 86400000).toISOString(),
      cancelAtPeriodEnd: false, canceledAt: null,
      memberStatus: "paid",
      eventCreated: Math.floor(Date.now() / 1000),
    }).replace(/'/g, "''");
    const { rows: applied } = await asRole(db, "service_role",
      `select public.publishing_apply_stripe_event(
         'evt_920_delayed', 'checkout.session.completed',
         '{}'::jsonb, '${projection}'::jsonb) as result`);
    expect(applied[0].result).toEqual({ duplicate: false, applied: true });
    const intent = await db.query(
      `select status from publishing_checkout_intents
        where id = '${first.intent_id}'`);
    expect(intent.rows[0].status).toBe("completed");
    expect((await reserve()).outcome).toBe("already_subscribed");
  });

  it60("paid reconciliation projects + blocks; mismatch/partial stay parked", async () => {
    const reserve = async () => {
      const { rows } = await asRole(db, "authenticated",
        `select public.publishing_reserve_checkout_intent(
           '${OWNER}', 'm-free', 'tier-1', 'monthly') as result`, OWNER);
      return rows[0].result;
    };
    const reconcile = async (intentId, sessionId, outcome, subscription) => {
      const sub = subscription
        ? `'${JSON.stringify(subscription).replace(/'/g, "''")}'::jsonb`
        : "null";
      const { rows } = await asRole(db, "service_role",
        `select public.publishing_reconcile_checkout_intent(
           '${OWNER}', '${intentId}', '${sessionId}', '${outcome}', ${sub},
           ${boundMeta(intentId)})
           as result`);
      return rows[0].result;
    };
    const first = await reserve();
    await asRole(db, "service_role",
      `select public.publishing_record_checkout_session(
         '${OWNER}', '${first.intent_id}', 'm-free', 'tier-1', 'cs_A',
         'https://checkout.stripe.com/c/pay/cs_A',
         ${boundMeta(first.intent_id)})`);
    await db.query(
      `update publishing_checkout_intents
          set expires_at = now() - interval '1 second'
        where id = '${first.intent_id}'`);
    expect((await reserve()).outcome).toBe("settlement_unknown");
    // Wrong session can neither release nor settle.
    expect((await reconcile(first.intent_id, "cs_OTHER", "expired_unpaid", null))
      .outcome).toBe("session_mismatch");
    expect((await reserve()).outcome).toBe("settlement_unknown");
    // Paid without a subscription payload: parked, marked paid.
    const partial = await reconcile(first.intent_id, "cs_A", "paid", null);
    expect(partial).toMatchObject({ outcome: "settlement_paid", projected: false });
    const stillParked = await reserve();
    expect(stillParked.outcome).toBe("settlement_unknown");
    expect(stillParked.reconciliation_outcome).toBe("paid");
    // Paid with the provider subscription: projected, intent
    // completed, member paid, reserve blocked on the projection.
    const settled = await reconcile(first.intent_id, "cs_A", "paid", {
      stripeSubscriptionId: "sub_A", stripeCustomerId: "cus_A",
      status: "active",
      currentPeriodEnd: new Date(Date.now() + 30 * 86400000).toISOString(),
      cancelAtPeriodEnd: false, canceledAt: null,
      snapshotAt: Math.floor(Date.now() / 1000),
    });
    expect(settled).toMatchObject({ outcome: "settlement_paid", projected: true });
    const rows = await db.query(
      `select m.status as member_status, s.status as sub_status,
              s.stripe_subscription_id, i.status as intent_status
         from publishing_members m
         join publishing_subscriptions s
           on s.owner_id = m.owner_id and s.member_id = m.id
         join publishing_checkout_intents i on i.id = '${first.intent_id}'
        where m.id = 'm-free'`);
    expect(rows.rows[0]).toEqual({
      member_status: "paid", sub_status: "active",
      stripe_subscription_id: "sub_A", intent_status: "completed",
    });
    expect((await reserve()).outcome).toBe("already_subscribed");
  });

  it60("signed expired webhook releases settlement_unknown; record stores session", async () => {
    const reserve = async () => {
      const { rows } = await asRole(db, "authenticated",
        `select public.publishing_reserve_checkout_intent(
           '${OWNER}', 'm-free', 'tier-1', 'monthly') as result`, OWNER);
      return rows[0].result;
    };
    const first = await reserve();
    // Session created at Stripe but the record lands after local
    // expiry parked the intent: record stores the session for
    // reconciliation yet still reports intent_closed (no success).
    await db.query(
      `update publishing_checkout_intents
          set expires_at = now() - interval '1 second'
        where id = '${first.intent_id}'`);
    expect((await reserve()).stripe_session_id).toBeNull();
    const { rows: rec } = await asRole(db, "service_role",
      `select public.publishing_record_checkout_session(
         '${OWNER}', '${first.intent_id}', 'm-free', 'tier-1', 'cs_A',
         'https://checkout.stripe.com/c/pay/cs_A',
         ${boundMeta(first.intent_id)}) as result`);
    expect(rec[0].result).toEqual({
      outcome: "intent_closed", status: "settlement_unknown",
    });
    expect((await reserve()).stripe_session_id).toBe("cs_A");
    // Signed checkout.session.expired is authoritative: releases.
    const projection = JSON.stringify({
      ownerId: OWNER, memberId: "m-free", tierId: "tier-1",
      intentId: first.intent_id, stripeSessionId: "cs_A",
      intentOnly: true, intentStatus: "expired", memberStatus: null,
    }).replace(/'/g, "''");
    const { rows: applied } = await asRole(db, "service_role",
      `select public.publishing_apply_stripe_event(
         'evt_920_expired', 'checkout.session.expired',
         '{}'::jsonb, '${projection}'::jsonb) as result`);
    expect(applied[0].result).toEqual({ duplicate: false, applied: true });
    const fresh = await reserve();
    expect(fresh.outcome).toBe("reserved");
    expect(fresh.intent_id).not.toBe(first.intent_id);
  });

  it60("backfill parks latest pre-#920 locally-expired intent on re-run", async () => {
    // m-cancelout: canceled past period end, no live subscription.
    await db.query(
      `insert into publishing_checkout_intents
         (owner_id, id, member_id, tier_id, billing_interval, status,
          idempotency_key, stripe_session_id, expires_at)
       values
         ('${OWNER}', 'intent-old-1', 'm-cancelout', 'tier-1', 'monthly',
          'expired', 'key-old-1', 'cs_old1', now() - interval '2 days'),
         ('${OWNER}', 'intent-old-2', 'm-cancelout', 'tier-1', 'monthly',
          'expired', 'key-old-2', 'cs_old2', now() - interval '1 day')`);
    await db.exec(
      migrationSql("20261228130000_forge_publishing_paid_fix920.sql"));
    const { rows } = await db.query(
      `select id, status from publishing_checkout_intents
        where member_id = 'm-cancelout' order by id`);
    expect(rows).toEqual([
      { id: "intent-old-1", status: "expired" },
      { id: "intent-old-2", status: "settlement_unknown" },
    ]);
    // Re-running again parks nothing further (one slot occupied).
    await db.exec(
      migrationSql("20261228130000_forge_publishing_paid_fix920.sql"));
    const again = await db.query(
      `select count(*)::int as n from publishing_checkout_intents
        where member_id = 'm-cancelout'
          and status = 'settlement_unknown'`);
    expect(again.rows[0].n).toBe(1);
    // Re-running the older file recreates its functions in this
    // throwaway DB; production applies each file once in order.
    // Restore the shipped #936 shape.
    await db.exec(
      migrationSql("20261228210000_forge_publishing_paid_fix936.sql"));
  });

  // Fix-forward #936 P1: lost record. Real session A created, its
  // record lost, intent parked settlement_unknown with no session
  // id. An unrelated expired session must not be plantable or
  // reconcilable into a release.
  it60("lost record: unrelated session cannot plant or release (#936)", async () => {
    const reserve = async () => {
      const { rows } = await asRole(db, "authenticated",
        `select public.publishing_reserve_checkout_intent(
           '${OWNER}', 'm-free', 'tier-1', 'monthly') as result`, OWNER);
      return rows[0].result;
    };
    const first = await reserve();
    await db.query(
      `update publishing_checkout_intents
          set expires_at = now() - interval '1 second'
        where id = '${first.intent_id}'`);
    expect((await reserve()).outcome).toBe("settlement_unknown");
    // Direct authenticated record: no EXECUTE at all.
    await expect(asRole(db, "authenticated",
      `select public.publishing_record_checkout_session(
         '${OWNER}', '${first.intent_id}', 'm-free', 'tier-1', 'cs_X',
         'https://checkout.stripe.com/c/pay/cs_X',
         '{}'::jsonb)`, OWNER)).rejects.toThrow();
    // Service record with missing/wrong metadata or bad URL
    // provenance: refused, session stays null (first ID does NOT win
    // for an unbound session).
    const recordAs = async (sessionId, url, meta) => {
      const { rows } = await asRole(db, "service_role",
        `select public.publishing_record_checkout_session(
           '${OWNER}', '${first.intent_id}', 'm-free', 'tier-1',
           '${sessionId}', '${url}', ${meta}) as result`);
      return rows[0].result;
    };
    expect((await recordAs("cs_X",
      "https://checkout.stripe.com/c/pay/cs_X", "'{}'::jsonb")).outcome)
      .toBe("metadata_mismatch");
    expect((await recordAs("cs_X",
      "https://checkout.stripe.com/c/pay/cs_X",
      boundMeta("intent-OTHER"))).outcome).toBe("metadata_mismatch");
    expect((await recordAs("cs_X",
      "https://checkout.stripe.com/c/pay/cs_X",
      boundMeta(first.intent_id, "m-other"))).outcome)
      .toBe("metadata_mismatch");
    expect((await recordAs("cs_A",
      "https://evil.example.com/c/pay/cs_A",
      boundMeta(first.intent_id))).outcome).toBe("bad_session");
    expect((await reserve()).stripe_session_id).toBeNull();
    // The genuinely bound session records (intent_closed: parked).
    expect((await recordAs("cs_A",
      "https://checkout.stripe.com/c/pay/cs_A",
      boundMeta(first.intent_id))).outcome).toBe("intent_closed");
    expect((await reserve()).stripe_session_id).toBe("cs_A");
    // Reconcile with missing/wrong metadata: no release, no change.
    const reconcileAs = async (meta) => {
      const { rows } = await asRole(db, "service_role",
        `select public.publishing_reconcile_checkout_intent(
           '${OWNER}', '${first.intent_id}', 'cs_A', 'expired_unpaid',
           null, ${meta}) as result`);
      return rows[0].result;
    };
    expect((await reconcileAs("null")).outcome).toBe("metadata_mismatch");
    expect((await reconcileAs("'{}'::jsonb")).outcome)
      .toBe("metadata_mismatch");
    expect((await reconcileAs(boundMeta(first.intent_id, "m-free",
      { forge_tier_id: "tier-other" }))).outcome).toBe("metadata_mismatch");
    expect((await reserve()).outcome).toBe("settlement_unknown");
    // Positively bound expired+unpaid is the only release.
    expect((await reconcileAs(boundMeta(first.intent_id))).outcome)
      .toBe("released");
    expect((await reserve()).outcome).toBe("reserved");
  });

  // Fix-forward #936 ordering fence, both orderings with exact
  // subscription identity.
  it60("reconcile fence: newer signed projection wins; fresher snapshot projects (#936)", async () => {
    const reserve = async () => {
      const { rows } = await asRole(db, "authenticated",
        `select public.publishing_reserve_checkout_intent(
           '${OWNER}', 'm-free', 'tier-1', 'monthly') as result`, OWNER);
      return rows[0].result;
    };
    const applyEvent = async (eventId, type, projection) => {
      const proj = JSON.stringify(projection).replace(/'/g, "''");
      const { rows } = await asRole(db, "service_role",
        `select public.publishing_apply_stripe_event(
           '${eventId}', '${type}', '{}'::jsonb, '${proj}'::jsonb) as result`);
      return rows[0].result;
    };
    const reconcilePaid = async (intentId, subscription) => {
      const sub = JSON.stringify(subscription).replace(/'/g, "''");
      const { rows } = await asRole(db, "service_role",
        `select public.publishing_reconcile_checkout_intent(
           '${OWNER}', '${intentId}', 'cs_A', 'paid', '${sub}'::jsonb,
           ${boundMeta(intentId)}) as result`);
      return rows[0].result;
    };
    const first = await reserve();
    await asRole(db, "service_role",
      `select public.publishing_record_checkout_session(
         '${OWNER}', '${first.intent_id}', 'm-free', 'tier-1', 'cs_A',
         'https://checkout.stripe.com/c/pay/cs_A',
         ${boundMeta(first.intent_id)})`);
    await db.query(
      `update publishing_checkout_intents
          set expires_at = now() - interval '1 second'
        where id = '${first.intent_id}'`);
    expect((await reserve()).outcome).toBe("settlement_unknown");
    const T2 = Math.floor(Date.now() / 1000);
    // Concurrent signed cancellation lands AFTER the reconcile
    // snapshot was retrieved (snapshotAt = T2-100) but BEFORE the
    // reconcile RPC runs. Subscription events do not close the
    // intent, so both paths genuinely race on the projection.
    expect(await applyEvent("evt_936_del", "customer.subscription.deleted", {
      ownerId: OWNER, memberId: "m-free", tierId: "tier-1",
      stripeCustomerId: "cus_A", stripeSubscriptionId: "sub_A",
      status: "canceled",
      currentPeriodEnd: new Date(Date.now() - 86400000).toISOString(),
      cancelAtPeriodEnd: false,
      canceledAt: new Date().toISOString(),
      memberStatus: "free", eventCreated: T2,
    })).toEqual({ duplicate: false, applied: true });
    const fenced = await reconcilePaid(first.intent_id, {
      stripeSubscriptionId: "sub_A", stripeCustomerId: "cus_A",
      status: "active",
      currentPeriodEnd: new Date(Date.now() + 30 * 86400000).toISOString(),
      cancelAtPeriodEnd: false, canceledAt: null,
      snapshotAt: T2 - 100,
    });
    expect(fenced).toMatchObject({
      outcome: "settlement_paid", projected: false, fenced: true,
    });
    let rows = (await db.query(
      `select m.status as member_status, s.status as sub_status,
              s.canceled_at is not null as canceled_kept,
              s.last_event_created, i.status as intent_status
         from publishing_members m
         join publishing_subscriptions s
           on s.owner_id = m.owner_id and s.member_id = m.id
         join publishing_checkout_intents i on i.id = '${first.intent_id}'
        where m.id = 'm-free'`)).rows;
    expect(rows[0]).toEqual({
      member_status: "free", sub_status: "canceled",
      canceled_kept: true, last_event_created: T2,
      intent_status: "completed",
    });

    // Reverse ordering: fresher snapshot (after the signed event)
    // DOES project -- the fence is ordering, not a blanket block.
    const second = await reserve();
    expect(second.outcome).toBe("reserved");
    await asRole(db, "service_role",
      `select public.publishing_record_checkout_session(
         '${OWNER}', '${second.intent_id}', 'm-free', 'tier-1', 'cs_A',
         'https://checkout.stripe.com/c/pay/cs_A',
         ${boundMeta(second.intent_id)})`);
    await db.query(
      `update publishing_checkout_intents
          set expires_at = now() - interval '1 second'
        where id = '${second.intent_id}'`);
    expect((await reserve()).outcome).toBe("settlement_unknown");
    const projected = await reconcilePaid(second.intent_id, {
      stripeSubscriptionId: "sub_B", stripeCustomerId: "cus_B",
      status: "active",
      currentPeriodEnd: new Date(Date.now() + 30 * 86400000).toISOString(),
      cancelAtPeriodEnd: false, canceledAt: null,
      snapshotAt: T2 + 100,
    });
    expect(projected).toMatchObject({
      outcome: "settlement_paid", projected: true,
    });
    rows = (await db.query(
      `select m.status as member_status, s.status as sub_status,
              s.stripe_subscription_id
         from publishing_members m
         join publishing_subscriptions s
           on s.owner_id = m.owner_id and s.member_id = m.id
        where m.id = 'm-free'`)).rows;
    expect(rows[0]).toEqual({
      member_status: "paid", sub_status: "active",
      stripe_subscription_id: "sub_B",
    });
    // And a still-newer signed deletion after that reconcile wins.
    expect(await applyEvent("evt_936_del2", "customer.subscription.deleted", {
      ownerId: OWNER, memberId: "m-free", tierId: "tier-1",
      stripeCustomerId: "cus_B", stripeSubscriptionId: "sub_B",
      status: "canceled",
      currentPeriodEnd: new Date(Date.now() - 86400000).toISOString(),
      cancelAtPeriodEnd: false,
      canceledAt: new Date().toISOString(),
      memberStatus: "free", eventCreated: T2 + 200,
    })).toEqual({ duplicate: false, applied: true });
    rows = (await db.query(
      `select m.status as member_status, s.status as sub_status
         from publishing_members m
         join publishing_subscriptions s
           on s.owner_id = m.owner_id and s.member_id = m.id
        where m.id = 'm-free'`)).rows;
    expect(rows[0]).toEqual({ member_status: "free", sub_status: "canceled" });
  });

  it60("reconcile fence: different live subscription is never clobbered (#936)", async () => {
    // m-free already has a live sub_OTHER projection (no signed
    // stamp); a paid reconcile for sub_A must not overwrite it.
    await db.query(
      `insert into publishing_subscriptions
         (owner_id, id, member_id, tier_id, stripe_customer_id,
          stripe_subscription_id, status, current_period_end)
       values ('${OWNER}', 's-other', 'm-free', 'tier-1', 'cus_O',
               'sub_OTHER', 'active', now() + interval '30 days')`);
    await db.query(
      `insert into publishing_checkout_intents
         (owner_id, id, member_id, tier_id, billing_interval, status,
          idempotency_key, stripe_session_id, expires_at)
       values ('${OWNER}', 'intent-936', 'm-free', 'tier-1', 'monthly',
               'settlement_unknown', 'key-936', 'cs_A',
               now() - interval '1 hour')`);
    const sub = JSON.stringify({
      stripeSubscriptionId: "sub_A", stripeCustomerId: "cus_A",
      status: "active",
      currentPeriodEnd: new Date(Date.now() + 30 * 86400000).toISOString(),
      cancelAtPeriodEnd: false, canceledAt: null,
      snapshotAt: Math.floor(Date.now() / 1000),
    }).replace(/'/g, "''");
    const { rows } = await asRole(db, "service_role",
      `select public.publishing_reconcile_checkout_intent(
         '${OWNER}', 'intent-936', 'cs_A', 'paid', '${sub}'::jsonb,
         ${boundMeta("intent-936")}) as result`);
    expect(rows[0].result).toMatchObject({
      outcome: "settlement_paid", projected: false, fenced: true,
    });
    const after = await db.query(
      `select stripe_subscription_id, status
         from publishing_subscriptions where member_id = 'm-free'`);
    expect(after.rows[0]).toEqual({
      stripe_subscription_id: "sub_OTHER", status: "active",
    });
  });

  // Fix-forward #956: pre-migration stored hosted links have no
  // verified provenance. Reserve withholds the URL and flags the
  // unknown association; only the service-role metadata-bound
  // record path stamps provenance, after which reuse is positive.
  it60("legacy stored link withheld until bound record stamps provenance (#956)", async () => {
    const reserve = async () => {
      const { rows } = await asRole(db, "authenticated",
        `select public.publishing_reserve_checkout_intent(
           '${OWNER}', 'm-free', 'tier-1', 'monthly') as result`, OWNER);
      return rows[0].result;
    };
    const record = async (sessionId, intentId = "intent-legacy") => {
      const { rows } = await asRole(db, "service_role",
        `select public.publishing_record_checkout_session(
           '${OWNER}', '${intentId}', 'm-free', 'tier-1', '${sessionId}',
           'https://checkout.stripe.com/c/pay/${sessionId}',
           ${boundMeta(intentId)}) as result`);
      return rows[0].result;
    };
    // Pre-migration row: hosted URL + session, provenance NULL.
    await db.query(`
      insert into publishing_checkout_intents
        (owner_id, id, member_id, tier_id, billing_interval, status,
         idempotency_key, stripe_session_id, checkout_url, expires_at)
      values ('${OWNER}', 'intent-legacy', 'm-free', 'tier-1', 'monthly',
              'created', 'key-legacy', 'cs_legacy',
              'https://checkout.stripe.com/c/pay/cs_legacy',
              now() + interval '12 hours')`);
    const legacy = await reserve();
    expect(legacy.outcome).toBe("reuse");
    expect(legacy.checkout_url).toBeNull();
    expect(legacy.stripe_session_id).toBe("cs_legacy");
    expect(legacy.session_verified).toBe(false);
    expect(legacy.stored_checkout_unverified).toBe(true);
    // Authenticated callers cannot stamp provenance.
    await expect(asRole(db, "authenticated",
      `select public.publishing_record_checkout_session(
         '${OWNER}', 'intent-legacy', 'm-free', 'tier-1', 'cs_legacy',
         'https://checkout.stripe.com/c/pay/cs_legacy',
         ${boundMeta("intent-legacy")})`, OWNER)).rejects.toThrow();
    // Reuse-on-record: a different bound session does not hand out
    // the unverified older association, and does not overwrite it.
    const quarantined = await record("cs_second");
    expect(quarantined).toEqual({
      outcome: "unverified_association", checkout_url: null,
      stripe_session_id: "cs_legacy", session_verified: false,
    });
    const rowAfter = await db.query(
      `select stripe_session_id, session_provenance
         from publishing_checkout_intents where id = 'intent-legacy'`);
    expect(rowAfter.rows[0]).toEqual({
      stripe_session_id: "cs_legacy", session_provenance: null,
    });
    // Genuinely bound positive control: recording the exact legacy
    // session with bound metadata (the route's provider reverify)
    // stamps provenance; reserve now emits the URL as verified.
    const stamped = await record("cs_legacy");
    expect(stamped).toMatchObject({
      outcome: "recorded", session_verified: true,
      checkout_url: "https://checkout.stripe.com/c/pay/cs_legacy",
    });
    const verified = await reserve();
    expect(verified.checkout_url)
      .toBe("https://checkout.stripe.com/c/pay/cs_legacy");
    expect(verified.session_verified).toBe(true);
    expect(verified.stored_checkout_unverified).toBe(false);
    // Verified reuse-on-record still returns the verified link.
    expect(await record("cs_second")).toEqual({
      outcome: "reuse",
      checkout_url: "https://checkout.stripe.com/c/pay/cs_legacy",
      stripe_session_id: "cs_legacy", session_verified: true,
    });
  });

  it60("url-only legacy + parked legacy associations stay quarantined (#956)", async () => {
    const reserve = async () => {
      const { rows } = await asRole(db, "authenticated",
        `select public.publishing_reserve_checkout_intent(
           '${OWNER}', 'm-free', 'tier-1', 'monthly') as result`, OWNER);
      return rows[0].result;
    };
    // URL without a session id: withheld and flagged, so the route
    // quarantines instead of minting a replacement.
    await db.query(`
      insert into publishing_checkout_intents
        (owner_id, id, member_id, tier_id, billing_interval, status,
         idempotency_key, stripe_session_id, checkout_url, expires_at)
      values ('${OWNER}', 'intent-url-only', 'm-free', 'tier-1', 'monthly',
              'created', 'key-url-only', null,
              'https://checkout.stripe.com/c/pay/cs_ghost',
              now() + interval '12 hours')`);
    const urlOnly = await reserve();
    expect(urlOnly.checkout_url).toBeNull();
    expect(urlOnly.stripe_session_id).toBeNull();
    expect(urlOnly.stored_checkout_unverified).toBe(true);
    // Parked legacy row: settlement_unknown withholds the URL; a
    // different bound session never overwrites it; the exact bound
    // session stamps provenance but still reports intent_closed.
    await db.query(`
      update publishing_checkout_intents
         set status = 'settlement_unknown',
             stripe_session_id = 'cs_parked',
             checkout_url = 'https://checkout.stripe.com/c/pay/cs_parked'
       where id = 'intent-url-only'`);
    const parked = await reserve();
    expect(parked.outcome).toBe("settlement_unknown");
    expect(parked.checkout_url).toBeNull();
    expect(parked.stored_checkout_unverified).toBe(true);
    const recordParked = async (sessionId) => {
      const { rows } = await asRole(db, "service_role",
        `select public.publishing_record_checkout_session(
           '${OWNER}', 'intent-url-only', 'm-free', 'tier-1',
           '${sessionId}',
           'https://checkout.stripe.com/c/pay/${sessionId}',
           ${boundMeta("intent-url-only")}) as result`);
      return rows[0].result;
    };
    expect((await recordParked("cs_other")).outcome).toBe("intent_closed");
    let row = await db.query(
      `select stripe_session_id, session_provenance
         from publishing_checkout_intents where id = 'intent-url-only'`);
    expect(row.rows[0]).toEqual({
      stripe_session_id: "cs_parked", session_provenance: null,
    });
    expect((await recordParked("cs_parked")).outcome).toBe("intent_closed");
    row = await db.query(
      `select stripe_session_id, session_provenance,
              session_verified_at is not null as stamped
         from publishing_checkout_intents where id = 'intent-url-only'`);
    expect(row.rows[0]).toEqual({
      stripe_session_id: "cs_parked",
      session_provenance: "verified", stamped: true,
    });
  });

});

// NEGATIVE CONTROL (#920 hazard, pre-fix SQL): with only the #917
// migration applied, local expiry frees the slot and reserve mints
// intent B beside a session A that may already have paid. This is
// the exact duplicate-payment window; the shipped #920 tests above
// prove the same sequence now parks settlement_unknown instead.
describe("publishing paid #920 hazard (pre-fix #917 SQL only)", () => {
  it60("local expiry mints B while A settlement is unknown", async () => {
    const db = new PGlite();
    try {
      await db.exec(PREREQ_SQL);
      await db.exec(migrationSql("20261224230000_forge_crm_contacts_companies.sql"));
      await db.exec(migrationSql("20261226180000_forge_publishing_slice1.sql"));
      await db.exec(migrationSql("20261226190000_forge_publishing_public_read.sql"));
      await db.exec(migrationSql("20261226200000_forge_publishing_members.sql"));
      await db.exec(migrationSql("20261226210000_forge_publishing_newsletter.sql"));
      await db.exec(migrationSql("20261226220000_forge_publishing_paid_tiers.sql"));
      await db.exec(migrationSql("20261227020000_forge_publishing_paid_fix917.sql"));
      await db.exec(`
        insert into publishing_tiers (owner_id, id, name, monthly_cents)
          values ('${OWNER}', 'tier-1', 'Supporter', 1000);
        insert into publishing_members (owner_id, id, email, name, status)
          values ('${OWNER}', 'm-free', 'free@example.com', 'Free', 'free');
      `);
      const reserve = async () => {
        const { rows } = await asRole(db, "authenticated",
          `select public.publishing_reserve_checkout_intent(
             '${OWNER}', 'm-free', 'tier-1', 'monthly') as result`, OWNER);
        return rows[0].result;
      };
      const first = await reserve();
      expect(first.outcome).toBe("reserved");
      await asRole(db, "authenticated",
        `select public.publishing_record_checkout_session(
           '${OWNER}', '${first.intent_id}', 'cs_A',
           'https://checkout.stripe.com/c/pay/cs_A')`, OWNER);
      // A paid just before expiry, webhook delayed, no projection.
      await db.query(
        `update publishing_checkout_intents
            set expires_at = now() - interval '1 second'
          where id = '${first.intent_id}'`);
      const second = await reserve();
      // HAZARD: B minted under a different key beside paid A.
      expect(second.outcome).toBe("reserved");
      expect(second.intent_id).not.toBe(first.intent_id);
      expect(second.idempotency_key).not.toBe(first.idempotency_key);
    } finally {
      await db.close();
    }
  });
});

// NEGATIVE CONTROL (#936 hazard, pre-fix #920 SQL): authenticated
// record plants an unrelated session onto a lost-record intent and
// service reconcile releases on it -- the exact ChatGPT case. The
// shipped tests above prove the same sequence is now refused.
describe("publishing paid #936 hazard (pre-fix #920 SQL only)", () => {
  it60("authenticated plant + unbound reconcile releases the slot", async () => {
    const db = new PGlite();
    try {
      await db.exec(PREREQ_SQL);
      await db.exec(migrationSql("20261224230000_forge_crm_contacts_companies.sql"));
      await db.exec(migrationSql("20261226180000_forge_publishing_slice1.sql"));
      await db.exec(migrationSql("20261226190000_forge_publishing_public_read.sql"));
      await db.exec(migrationSql("20261226200000_forge_publishing_members.sql"));
      await db.exec(migrationSql("20261226210000_forge_publishing_newsletter.sql"));
      await db.exec(migrationSql("20261226220000_forge_publishing_paid_tiers.sql"));
      await db.exec(migrationSql("20261227020000_forge_publishing_paid_fix917.sql"));
      await db.exec(migrationSql("20261228130000_forge_publishing_paid_fix920.sql"));
      await db.exec(`
        insert into publishing_tiers (owner_id, id, name, monthly_cents)
          values ('${OWNER}', 'tier-1', 'Supporter', 1000);
        insert into publishing_members (owner_id, id, email, name, status)
          values ('${OWNER}', 'm-free', 'free@example.com', 'Free', 'free');
      `);
      const reserve = async () => {
        const { rows } = await asRole(db, "authenticated",
          `select public.publishing_reserve_checkout_intent(
             '${OWNER}', 'm-free', 'tier-1', 'monthly') as result`, OWNER);
        return rows[0].result;
      };
      const first = await reserve();
      // Real A created at Stripe and paid; record lost. Local
      // expiry parks the intent with no session id.
      await db.query(
        `update publishing_checkout_intents
            set expires_at = now() - interval '1 second'
          where id = '${first.intent_id}'`);
      expect((await reserve()).stripe_session_id).toBeNull();
      // HAZARD 1: workspace-authenticated caller plants unrelated
      // expired session X (caller-supplied id + URL).
      const { rows: planted } = await asRole(db, "authenticated",
        `select public.publishing_record_checkout_session(
           '${OWNER}', '${first.intent_id}', 'cs_X',
           'https://checkout.stripe.com/c/pay/cs_X') as result`, OWNER);
      expect(planted[0].result.outcome).toBe("intent_closed");
      expect((await reserve()).stripe_session_id).toBe("cs_X");
      // HAZARD 2: reconcile releases on X with no metadata binding
      // at all -- B can now mint beside possibly-paid A.
      const { rows: released } = await asRole(db, "service_role",
        `select public.publishing_reconcile_checkout_intent(
           '${OWNER}', '${first.intent_id}', 'cs_X', 'expired_unpaid', null)
           as result`);
      expect(released[0].result.outcome).toBe("released");
      const second = await reserve();
      expect(second.outcome).toBe("reserved");
      expect(second.intent_id).not.toBe(first.intent_id);
    } finally {
      await db.close();
    }
  });
});

// NEGATIVE CONTROL + transition (#956 hazard, pre-fix SQL): a row
// recorded through the OLD authenticated RPC (#920 SQL) keeps its
// hosted URL emitted by reserve even after #936 drops that RPC --
// indistinguishable from verified. Applying #956 on that same
// installed row withholds the URL and flags it unverified.
describe("publishing paid #956 hazard (pre-fix SQL, then transition)", () => {
  it60("legacy authenticated-recorded link emitted pre-fix, withheld after", async () => {
    const db = new PGlite();
    try {
      await db.exec(PREREQ_SQL);
      await db.exec(migrationSql("20261224230000_forge_crm_contacts_companies.sql"));
      await db.exec(migrationSql("20261226180000_forge_publishing_slice1.sql"));
      await db.exec(migrationSql("20261226190000_forge_publishing_public_read.sql"));
      await db.exec(migrationSql("20261226200000_forge_publishing_members.sql"));
      await db.exec(migrationSql("20261226210000_forge_publishing_newsletter.sql"));
      await db.exec(migrationSql("20261226220000_forge_publishing_paid_tiers.sql"));
      await db.exec(migrationSql("20261227020000_forge_publishing_paid_fix917.sql"));
      await db.exec(migrationSql("20261228130000_forge_publishing_paid_fix920.sql"));
      await db.exec(`
        insert into publishing_tiers (owner_id, id, name, monthly_cents)
          values ('${OWNER}', 'tier-1', 'Supporter', 1000);
        insert into publishing_members (owner_id, id, email, name, status)
          values ('${OWNER}', 'm-free', 'free@example.com', 'Free', 'free');
      `);
      const reserve = async () => {
        const { rows } = await asRole(db, "authenticated",
          `select public.publishing_reserve_checkout_intent(
             '${OWNER}', 'm-free', 'tier-1', 'monthly') as result`, OWNER);
        return rows[0].result;
      };
      const first = await reserve();
      expect(first.outcome).toBe("reserved");
      // Legacy write: authenticated caller plants an unrelated
      // Stripe-hosted link (no metadata binding existed).
      await asRole(db, "authenticated",
        `select public.publishing_record_checkout_session(
           '${OWNER}', '${first.intent_id}', 'cs_planted',
           'https://checkout.stripe.com/c/pay/cs_planted')`, OWNER);
      // #936 drops the old RPC but does not distinguish the row:
      // HAZARD -- reserve still emits the planted hosted URL.
      await db.exec(migrationSql("20261228210000_forge_publishing_paid_fix936.sql"));
      const hazard = await reserve();
      expect(hazard.outcome).toBe("reuse");
      expect(hazard.checkout_url)
        .toBe("https://checkout.stripe.com/c/pay/cs_planted");
      expect(hazard.session_verified).toBeUndefined();
      // #956 on the same installed row: URL withheld, flagged
      // unverified, session id retained for provider reverify.
      await db.exec(migrationSql("20261228240000_forge_publishing_legacy_checkout_provenance_fix956.sql"));
      const fixed = await reserve();
      expect(fixed.outcome).toBe("reuse");
      expect(fixed.checkout_url).toBeNull();
      expect(fixed.stripe_session_id).toBe("cs_planted");
      expect(fixed.session_verified).toBe(false);
      expect(fixed.stored_checkout_unverified).toBe(true);
    } finally {
      await db.close();
    }
  });
});
