// FORGE Publishing slice 4 -- newsletter proof against real PostgreSQL
// (PGlite). Applies the SHIPPED slice 1-4 migration SQL (plus the CRM
// contacts migration the member FK points at) and proves:
//   * anon/public cannot touch templates/sends/deliveries or execute
//     the unsubscribe RPC; authenticated is owner-scoped by RLS.
//   * publishing_newsletter_unsubscribe is service_role-only, stamps
//     unsubscribed_at once (idempotent), and answers identically for
//     unknown tokens (no oracle).
//   * attempts are bounded 0..3, delivered requires a provider id,
//     one default template per workspace, one delivery per member per
//     send, one row per token hash.
//   * deleting a post keeps the send log (FK set null); deleting a
//     send cascades its deliveries; deleting a member keeps the log.
// Only has_workspace_access/auth.* prerequisites stubbed (mirroring
// production), same as the slice 2/3 suites.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const HERE = dirname(fileURLToPath(import.meta.url));
const it60 = (name, fn) => it(name, fn, 60000);
const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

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

describe("publishing newsletter migration (shipped slice 4)", () => {
  let db;
  beforeEach(async () => {
    db = new PGlite();
    await db.exec(PREREQ_SQL);
    await db.exec(migrationSql("20261224230000_forge_crm_contacts_companies.sql"));
    await db.exec(migrationSql("20261226180000_forge_publishing_slice1.sql"));
    await db.exec(migrationSql("20261226190000_forge_publishing_public_read.sql"));
    await db.exec(migrationSql("20261226200000_forge_publishing_members.sql"));
    await db.exec(migrationSql("20261226210000_forge_publishing_newsletter.sql"));
    await db.exec(migrationSql(
      "20261228100000_forge_publishing_newsletter_stale_claim_fix916.sql"));
    await db.exec(`
      insert into publishing_posts
        (owner_id, id, kind, title, slug, body_markdown, status, visibility, published_at) values
        ('${OWNER}', 'p1', 'post', 'Hello', 'hello', 'body', 'published', 'public', now() - interval '1 day');
      insert into publishing_members (owner_id, id, email, name, status, source) values
        ('${OWNER}', 'm1', 'member@example.com', 'Member', 'free', 'manual'),
        ('${OWNER}', 'm2', 'second@example.com', 'Second', 'comped', 'manual');
      insert into publishing_newsletter_templates
        (owner_id, id, name, subject, body, physical_address, is_default) values
        ('${OWNER}', 't1', 'Main', '{{post_title}}', 'Body', '1 Main St', true);
      insert into publishing_newsletter_sends
        (owner_id, id, post_id, post_title, post_slug, template_id,
         subject_template, body_template, physical_address, status) values
        ('${OWNER}', 's1', 'p1', 'Hello', 'hello', 't1',
         '{{post_title}}', 'Body', '1 Main St', 'queued');
      insert into publishing_newsletter_deliveries
        (owner_id, id, send_id, member_id, email, status,
         unsubscribe_token, unsubscribe_token_hash) values
        ('${OWNER}', 'd1', 's1', 'm1', 'member@example.com', 'queued',
         'raw-token-1', 'hash-1'),
        ('${OWNER}', 'd2', 's1', 'm2', 'second@example.com', 'suppressed',
         null, null);
    `);
  }, 60000);
  afterEach(async () => { await db.close(); }, 60000);

  it60("anon cannot read newsletter tables or execute unsubscribe", async () => {
    for (const table of [
      "publishing_newsletter_templates",
      "publishing_newsletter_sends",
      "publishing_newsletter_deliveries",
    ]) {
      await expect(asRole(db, "anon", `select * from ${table}`))
        .rejects.toThrow(/permission denied/);
    }
    await expect(asRole(
      db, "anon",
      "select public.publishing_newsletter_unsubscribe('hash-1')"))
      .rejects.toThrow(/permission denied/);
    await expect(asRole(
      db, "authenticated",
      "select public.publishing_newsletter_unsubscribe('hash-1')", OWNER))
      .rejects.toThrow(/permission denied/);
  });

  it60("authenticated sees only its own workspace rows", async () => {
    const mine = await asRole(
      db, "authenticated",
      "select id from publishing_newsletter_deliveries order by id", OWNER);
    expect(mine.rows.map((row) => row.id)).toEqual(["d1", "d2"]);
    const theirs = await asRole(
      db, "authenticated",
      "select id from publishing_newsletter_deliveries", OTHER);
    expect(theirs.rows).toHaveLength(0);
  });

  it60("unsubscribe RPC stamps once, idempotent, unknown token same answer", async () => {
    const first = await asRole(
      db, "service_role",
      "select public.publishing_newsletter_unsubscribe('hash-1') as ok");
    expect(first.rows[0].ok).toBe(true);
    const stamped = await db.query(
      "select unsubscribed_at from publishing_members where id = 'm1'");
    expect(stamped.rows[0].unsubscribed_at).not.toBeNull();
    const second = await asRole(
      db, "service_role",
      "select public.publishing_newsletter_unsubscribe('hash-1') as ok");
    const unknown = await asRole(
      db, "service_role",
      "select public.publishing_newsletter_unsubscribe('no-such-hash') as ok");
    expect(second.rows[0].ok).toBe(true);
    expect(unknown.rows[0].ok).toBe(true);
    const restamped = await db.query(
      "select unsubscribed_at from publishing_members where id = 'm1'");
    expect(String(restamped.rows[0].unsubscribed_at))
      .toBe(String(stamped.rows[0].unsubscribed_at));
    const untouched = await db.query(
      "select unsubscribed_at from publishing_members where id = 'm2'");
    expect(untouched.rows[0].unsubscribed_at).toBeNull();
  });

  it60("attempts bounded, delivered needs provider id, uniqueness holds", async () => {
    await expect(db.query(
      `update publishing_newsletter_deliveries set attempts = 4 where id = 'd1'`))
      .rejects.toThrow(/check/);
    await expect(db.query(
      `update publishing_newsletter_deliveries set status = 'delivered' where id = 'd1'`))
      .rejects.toThrow(/check/);
    await expect(db.query(
      `insert into publishing_newsletter_templates
         (owner_id, id, name, subject, body, is_default)
       values ('${OWNER}', 't2', 'Second default', 'S', 'B', true)`))
      .rejects.toThrow(/unique/);
    await expect(db.query(
      `insert into publishing_newsletter_deliveries
         (owner_id, id, send_id, member_id, email, status)
       values ('${OWNER}', 'd3', 's1', 'm1', 'member@example.com', 'queued')`))
      .rejects.toThrow(/unique/);
    await expect(db.query(
      `insert into publishing_newsletter_deliveries
         (owner_id, id, send_id, member_id, email, status,
          unsubscribe_token, unsubscribe_token_hash)
       values ('${OWNER}', 'd4', 's1', null, 'x@example.com', 'queued',
               'raw-token-2', 'hash-1')`))
      .rejects.toThrow(/unique/);
  });

  it60("#916: claim fields are all-or-none; snapshot hash shape enforced", async () => {
    await expect(db.query(
      `update publishing_newsletter_deliveries
         set claim_token = 'tok' where id = 'd1'`))
      .rejects.toThrow(/check/);
    await db.query(
      `update publishing_newsletter_deliveries
         set claim_token = 'tok', claimed_at = now(),
             claim_expires_at = now() + interval '10 minutes'
       where id = 'd1'`);
    const claimed = await db.query(
      "select claim_token from publishing_newsletter_deliveries where id = 'd1'");
    expect(claimed.rows[0].claim_token).toBe("tok");
    await expect(db.query(
      `update publishing_newsletter_sends
         set post_snapshot_hash = 'not-a-hash' where id = 's1'`))
      .rejects.toThrow(/check/);
    await db.query(
      `update publishing_newsletter_sends
         set post_excerpt = 'Intro',
             post_snapshot_hash = repeat('a', 64)
       where id = 's1'`);
  });

  it60("#916: old unsubscribe token cannot suppress a changed address", async () => {
    // Member changed email after the delivery (and its token) queued.
    await db.query(
      "update publishing_members set email = 'moved@example.com' where id = 'm1'");
    const result = await asRole(
      db, "service_role",
      "select public.publishing_newsletter_unsubscribe('hash-1') as ok");
    expect(result.rows[0].ok).toBe(true); // same no-oracle answer
    const member = await db.query(
      "select unsubscribed_at from publishing_members where id = 'm1'");
    expect(member.rows[0].unsubscribed_at).toBeNull();
    // Address restored to the token's identity: the token works again.
    await db.query(
      "update publishing_members set email = 'member@example.com' where id = 'm1'");
    await asRole(
      db, "service_role",
      "select public.publishing_newsletter_unsubscribe('hash-1') as ok");
    const stamped = await db.query(
      "select unsubscribed_at from publishing_members where id = 'm1'");
    expect(stamped.rows[0].unsubscribed_at).not.toBeNull();
  });

  it60("deleting post/member keeps the log; deleting send cascades", async () => {
    await db.query(`delete from publishing_posts where id = 'p1'`);
    const send = await db.query(
      "select post_id, post_title from publishing_newsletter_sends where id = 's1'");
    expect(send.rows[0].post_id).toBeNull();
    expect(send.rows[0].post_title).toBe("Hello");
    await db.query(`delete from publishing_members where id = 'm1'`);
    const delivery = await db.query(
      "select member_id, email from publishing_newsletter_deliveries where id = 'd1'");
    expect(delivery.rows[0].member_id).toBeNull();
    expect(delivery.rows[0].email).toBe("member@example.com");
    await db.query(`delete from publishing_newsletter_sends where id = 's1'`);
    const remaining = await db.query(
      "select count(*)::int as n from publishing_newsletter_deliveries");
    expect(remaining.rows[0].n).toBe(0);
  });
});
