// FORGE Publishing fix-forward #911/#914 -- bundle gate/pin bypass
// proof against real PostgreSQL (PGlite).
//
// NEGATIVE CONTROL (pre-fix chain, slices 1-5 + #917): the shipped
// publishing_public_bundle is anon/authenticated-executable with a
// caller-supplied owner and no DB gate/pin, and
// publishing_member_bundle is authenticated-executable -- a direct
// PostgREST call returns posts while the env gate is OFF and/or for
// an owner that is not the pinned publication, and claims member
// identity. That is the ChatGPT Dec 28 P1, reproduced here.
//
// FIXED (20261228070000): both bundles are service_role-only. The
// server loader is the sole caller and checks gate + pinned owner
// before calling (publicBlog.js/memberBlog.js); member identity is
// the server-verified session user id, re-proven in SQL against
// auth.users (confirmed email, member row, suppression, paid rule).
// Direct anon/authenticated calls -- pinned owner or any other --
// are refused at the callable boundary. Signup gains a hardcoded
// SQL rate limit (per IP hash + per email hash) and a consent stamp.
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
const MEMBER_UID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NONMEMBER_UID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const UNCONFIRMED_UID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const SUPPRESSED_UID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const PAID_UID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const FIX = "20261228070000_forge_publishing_bundle_gate_fix.sql";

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

const CHAIN = [
  "20261224230000_forge_crm_contacts_companies.sql",
  "20261226180000_forge_publishing_slice1.sql",
  "20261226190000_forge_publishing_public_read.sql",
  "20261226200000_forge_publishing_members.sql",
  "20261226210000_forge_publishing_newsletter.sql",
  "20261226220000_forge_publishing_paid_tiers.sql",
  "20261227020000_forge_publishing_paid_fix917.sql",
];

async function seed(db, { fixed }) {
  await db.exec(PREREQ_SQL);
  for (const name of CHAIN) await db.exec(migrationSql(name));
  if (fixed) await db.exec(migrationSql(FIX));
  await db.exec(`
    insert into auth.users (id, email, email_confirmed_at) values
      ('${MEMBER_UID}', 'member@example.com', now()),
      ('${NONMEMBER_UID}', 'stranger@example.com', now()),
      ('${UNCONFIRMED_UID}', 'unconfirmed@example.com', null),
      ('${SUPPRESSED_UID}', 'suppressed@example.com', now()),
      ('${PAID_UID}', 'paid@example.com', now());
    insert into publishing_posts
      (owner_id, id, kind, title, slug, body_markdown, status, visibility, published_at) values
      ('${OWNER}', 'p-pub', 'post', 'Public Post', 'public-post', 'hello', 'published', 'public', now() - interval '1 day'),
      ('${OWNER}', 'p-mem', 'post', 'MEMBERS POST', 'members-post', 'members body', 'published', 'members', now() - interval '1 day'),
      ('${OWNER}', 'p-paid', 'post', 'SECRET PAID', 'secret-paid', 'paid body', 'published', 'paid', now() - interval '1 day'),
      ('${OTHER}', 'p-other-pub', 'post', 'OTHER PUBLIC', 'other-public', 'x', 'published', 'public', now() - interval '1 day'),
      ('${OTHER}', 'p-other-mem', 'post', 'OTHER MEMBERS', 'other-members', 'x', 'published', 'members', now() - interval '1 day');
    insert into publishing_members
      (owner_id, id, email, name, status, source, suppressed_at, suppression_reason) values
      ('${OWNER}', 'm1', 'member@example.com', 'Member Person', 'free', 'manual', null, null),
      ('${OWNER}', 'm2', 'unconfirmed@example.com', 'Unconfirmed', 'free', 'signup', null, null),
      ('${OWNER}', 'm3', 'suppressed@example.com', 'Suppressed', 'free', 'manual', now(), 'Hard bounce'),
      ('${OWNER}', 'm4', 'paid@example.com', 'Paid Person', 'paid', 'manual', null, null),
      ('${OTHER}', 'm5', 'member@example.com', 'Other Member', 'free', 'manual', null, null);
    insert into publishing_tiers (owner_id, id, name, monthly_cents, yearly_cents) values
      ('${OWNER}', 'tier-1', 'Supporter', 1000, 10000);
    insert into publishing_subscriptions
      (owner_id, id, member_id, tier_id, stripe_customer_id, stripe_subscription_id, status, current_period_end) values
      ('${OWNER}', 's-paid', 'm4', 'tier-1', 'cus_1', 'sub_1', 'active', now() + interval '30 days');
  `);
}

async function asRole(db, role, sql, uid = null) {
  await db.exec(uid
    ? `set app.test_uid = '${uid}'; set role ${role};`
    : `reset app.test_uid; set role ${role};`);
  try {
    return await db.query(sql);
  } finally {
    await db.exec("reset role; reset app.test_uid;");
  }
}

describe("negative control: pre-fix bundles bypass gate/pin (the #911/#914 P1)", () => {
  let db;
  beforeEach(async () => { db = new PGlite(); await seed(db, { fixed: false }); }, 60000);
  afterEach(async () => { await db.close(); }, 60000);

  it60("anon direct call returns public posts for pinned AND other owner (gate OFF in app)", async () => {
    for (const [owner, slug] of [[OWNER, "public-post"], [OTHER, "other-public"]]) {
      const { rows } = await asRole(db, "anon",
        `select public.publishing_public_bundle('${owner}') as bundle`);
      expect(rows[0].bundle.posts.map((post) => post.slug)).toEqual([slug]);
    }
    const { rows } = await asRole(db, "authenticated",
      `select public.publishing_public_bundle('${OTHER}') as bundle`, NONMEMBER_UID);
    expect(rows[0].bundle.posts.map((post) => post.slug)).toEqual(["other-public"]);
  });

  it60("authenticated member direct call returns member body + claims identity (gate OFF / wrong publication)", async () => {
    const { rows } = await asRole(db, "authenticated",
      `select public.publishing_member_bundle('${OWNER}') as bundle`, MEMBER_UID);
    expect(rows[0].bundle.posts.map((post) => post.slug).sort())
      .toEqual(["members-post", "public-post"]);
    const claimed = await db.query(
      "select auth_user_id from publishing_members where owner_id = $1 and id = 'm1'",
      [OWNER]);
    expect(claimed.rows[0].auth_user_id).toBe(MEMBER_UID);
    // Wrong publication too: same person is a member of OTHER, and the
    // direct call happily serves that workspace while the app pins OWNER.
    const other = await asRole(db, "authenticated",
      `select public.publishing_member_bundle('${OTHER}') as bundle`, MEMBER_UID);
    expect(other.rows[0].bundle.posts.map((post) => post.slug))
      .toEqual(["other-members", "other-public"]);
  });
});

describe("fixed: bundles are service_role-only (server holds gate + pin)", () => {
  let db;
  beforeEach(async () => { db = new PGlite(); await seed(db, { fixed: true }); }, 60000);
  afterEach(async () => { await db.close(); }, 60000);

  it60("direct anon/authenticated public bundle refused for pinned and other owner", async () => {
    for (const owner of [OWNER, OTHER]) {
      await expect(asRole(db, "anon",
        `select public.publishing_public_bundle('${owner}')`)).rejects.toThrow();
      await expect(asRole(db, "authenticated",
        `select public.publishing_public_bundle('${owner}')`, MEMBER_UID))
        .rejects.toThrow();
    }
  });

  it60("direct anon/authenticated member bundle refused (old 1-arg and new 2-arg)", async () => {
    for (const owner of [OWNER, OTHER]) {
      await expect(asRole(db, "anon",
        `select public.publishing_member_bundle('${owner}')`)).rejects.toThrow();
      await expect(asRole(db, "authenticated",
        `select public.publishing_member_bundle('${owner}')`, MEMBER_UID))
        .rejects.toThrow();
      await expect(asRole(db, "anon",
        `select public.publishing_member_bundle('${owner}', '${MEMBER_UID}')`))
        .rejects.toThrow();
      // Even naming your own verified uid does not help: the callable
      // boundary itself is closed to end-user roles.
      await expect(asRole(db, "authenticated",
        `select public.publishing_member_bundle('${owner}', '${MEMBER_UID}')`,
        MEMBER_UID)).rejects.toThrow();
    }
    // No identity claim happened through the refused calls.
    const { rows } = await db.query(
      "select auth_user_id from publishing_members where owner_id = $1 and id = 'm1'",
      [OWNER]);
    expect(rows[0].auth_user_id).toBeNull();
  });

  it60("service_role public bundle (gate ON + pinned in loader) returns public only", async () => {
    const { rows } = await asRole(db, "service_role",
      `select public.publishing_public_bundle('${OWNER}') as bundle`);
    expect(rows[0].bundle.posts.map((post) => post.slug)).toEqual(["public-post"]);
    expect(JSON.stringify(rows[0].bundle)).not.toContain("MEMBERS POST");
    expect(JSON.stringify(rows[0].bundle)).not.toContain("SECRET PAID");
  });

  it60("service_role member bundle: proven free member success, paid hidden, identity claimed", async () => {
    const { rows } = await asRole(db, "service_role",
      `select public.publishing_member_bundle('${OWNER}', '${MEMBER_UID}') as bundle`);
    expect(rows[0].bundle.member).toEqual({
      name: "Member Person", status: "free", has_paid_access: false,
    });
    expect(rows[0].bundle.posts.map((post) => post.slug).sort())
      .toEqual(["members-post", "public-post"]);
    expect(JSON.stringify(rows[0].bundle)).not.toContain("SECRET PAID");
    const claimed = await db.query(
      "select auth_user_id from publishing_members where owner_id = $1 and id = 'm1'",
      [OWNER]);
    expect(claimed.rows[0].auth_user_id).toBe(MEMBER_UID);
  });

  it60("service_role member bundle: paid member with live subscription reads paid", async () => {
    const { rows } = await asRole(db, "service_role",
      `select public.publishing_member_bundle('${OWNER}', '${PAID_UID}') as bundle`);
    expect(rows[0].bundle.member.has_paid_access).toBe(true);
    expect(rows[0].bundle.posts.map((post) => post.slug).sort())
      .toEqual(["members-post", "public-post", "secret-paid"]);
  });

  it60("nonmember, unconfirmed, suppressed, unknown uid all get the empty bundle", async () => {
    for (const uid of [
      NONMEMBER_UID, UNCONFIRMED_UID, SUPPRESSED_UID,
      "99999999-9999-4999-8999-999999999999",
    ]) {
      const { rows } = await asRole(db, "service_role",
        `select public.publishing_member_bundle('${OWNER}', '${uid}') as bundle`);
      expect(rows[0].bundle).toEqual({
        member: null, posts: [], tags: [], authors: [],
      });
    }
    const nullUid = await asRole(db, "service_role",
      `select public.publishing_member_bundle('${OWNER}', null) as bundle`);
    expect(nullUid.rows[0].bundle.member).toBeNull();
  });

  it60("signup: service_role-only, consent stamped, hardcoded rate limits bound abuse", async () => {
    const ip = "a".repeat(64);
    await expect(asRole(db, "anon",
      `select public.publishing_member_signup('${OWNER}', 'x@example.com', 'X', '${ip}')`))
      .rejects.toThrow();
    await expect(asRole(db, "authenticated",
      `select public.publishing_member_signup('${OWNER}', 'x@example.com', 'X', '${ip}')`,
      NONMEMBER_UID)).rejects.toThrow();
    // Old 3-arg signature is gone: no un-rate-limited path remains.
    await expect(asRole(db, "service_role",
      `select public.publishing_member_signup('${OWNER}', 'x@example.com', 'X')`))
      .rejects.toThrow();
    await expect(asRole(db, "anon",
      "select * from publishing_signup_attempts")).rejects.toThrow();
    await expect(asRole(db, "authenticated",
      "select * from publishing_signup_attempts", MEMBER_UID)).rejects.toThrow();

    const signup = async (email, ipHash) => {
      const { rows } = await asRole(db, "service_role",
        `select public.publishing_member_signup('${OWNER}', '${email}', 'New', '${ipHash}') as result`);
      return rows[0].result;
    };
    // Per-IP bound: 5 attempts/hour from one address, the 6th refused
    // and writes no member row.
    for (let i = 1; i <= 5; i += 1) {
      expect(await signup(`joiner${i}@example.com`, ip))
        .toEqual({ created: true, rate_limited: false });
    }
    expect(await signup("joiner6@example.com", ip))
      .toEqual({ created: false, rate_limited: true });
    let check = await db.query(
      "select count(*)::int as n, count(consent_at)::int as consented from publishing_members where email like 'joiner%@example.com'");
    expect(check.rows[0]).toEqual({ n: 5, consented: 5 });

    // Per-email bound across addresses: 3 attempts/hour for one inbox
    // (duplicate answers stay identical), the 4th is rate-limited.
    const email = "target@example.com";
    for (let i = 1; i <= 3; i += 1) {
      const result = await signup(email, String(i).repeat(64));
      expect(result.rate_limited).toBe(false);
    }
    expect(await signup(email, "9".repeat(64)))
      .toEqual({ created: false, rate_limited: true });
    check = await db.query(
      "select count(*)::int as n from publishing_members where email = $1", [email]);
    expect(check.rows[0].n).toBe(1);

    // Suppressed member is never reactivated by signup.
    const suppressed = await signup("suppressed@example.com", "b".repeat(64));
    expect(suppressed).toEqual({ created: false, rate_limited: false });
    check = await db.query(
      "select suppressed_at from publishing_members where owner_id = $1 and id = 'm3'",
      [OWNER]);
    expect(check.rows[0].suppressed_at).not.toBeNull();
  });
});
