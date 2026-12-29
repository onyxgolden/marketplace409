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
    await db.exec(migrationSql(
      "20261228230000_forge_publishing_newsletter_claim_lease_fix938.sql"));
    await db.exec(migrationSql(
      "20261228243000_forge_publishing_newsletter_unknown_preserved_fix955.sql"));
    await db.exec(migrationSql(
      "20261229010000_forge_publishing_newsletter_completion_fence_fix972.sql"));
    await db.exec(migrationSql(
      "20261229030000_forge_publishing_newsletter_detail_lock_fix975.sql"));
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

  it60("#938: claim lease dates from DB claim instant; competitor and stale token lose", async () => {
    const claim = await asRole(db, "authenticated",
      `select claimed_at, claim_expires_at, status, attempts
         from public.publishing_newsletter_claim_delivery(
           '${OWNER}', 'd1', 0, 'tok-first')`, OWNER);
    expect(claim.rows).toHaveLength(1);
    const leaseMs = new Date(claim.rows[0].claim_expires_at).getTime()
      - new Date(claim.rows[0].claimed_at).getTime();
    expect(leaseMs).toBe(600000);
    expect(new Date(claim.rows[0].claim_expires_at).getTime())
      .toBeGreaterThan(Date.now());
    // Competing claimant while the lease is unexpired: zero rows.
    const competitor = await asRole(db, "authenticated",
      `select * from public.publishing_newsletter_claim_delivery(
         '${OWNER}', 'd1', 0, 'tok-second')`, OWNER);
    expect(competitor.rows).toHaveLength(0);
    // Renew/handoff under a wrong token: zero rows, nothing counted.
    const badRenew = await asRole(db, "authenticated",
      `select * from public.publishing_newsletter_renew_delivery_claim(
         '${OWNER}', 'd1', 'tok-second')`, OWNER);
    expect(badRenew.rows).toHaveLength(0);
    const badHandoff = await asRole(db, "authenticated",
      `select * from public.publishing_newsletter_handoff_delivery(
         '${OWNER}', 'd1', 'tok-second')`, OWNER);
    expect(badHandoff.rows).toHaveLength(0);
    // Handoff under the owning token: unknown + attempt counted +
    // lease renewed, exactly once per claim token.
    const handoff = await asRole(db, "authenticated",
      `select status, attempts, provider_handoff_at
         from public.publishing_newsletter_handoff_delivery(
           '${OWNER}', 'd1', 'tok-first')`, OWNER);
    expect(handoff.rows).toHaveLength(1);
    expect(handoff.rows[0].status).toBe("unknown");
    expect(handoff.rows[0].attempts).toBe(1);
    expect(handoff.rows[0].provider_handoff_at).not.toBeNull();
    const again = await asRole(db, "authenticated",
      `select * from public.publishing_newsletter_handoff_delivery(
         '${OWNER}', 'd1', 'tok-first')`, OWNER);
    expect(again.rows).toHaveLength(0);
    // Unknown under an unexpired claim cannot be reclaimed; after
    // expiry it can (idempotent retry), and the stale token is dead.
    const held = await asRole(db, "authenticated",
      `select * from public.publishing_newsletter_claim_delivery(
         '${OWNER}', 'd1', 1, 'tok-second')`, OWNER);
    expect(held.rows).toHaveLength(0);
    await db.query(
      `update publishing_newsletter_deliveries
         set claim_expires_at = now() - interval '1 minute' where id = 'd1'`);
    const staleRenew = await asRole(db, "authenticated",
      `select * from public.publishing_newsletter_renew_delivery_claim(
         '${OWNER}', 'd1', 'tok-first')`, OWNER);
    expect(staleRenew.rows).toHaveLength(0);
    const reclaim = await asRole(db, "authenticated",
      `select status, attempts
         from public.publishing_newsletter_claim_delivery(
           '${OWNER}', 'd1', 1, 'tok-second')`, OWNER);
    expect(reclaim.rows).toHaveLength(1);
    expect(reclaim.rows[0].status).toBe("unknown");
    const staleHandoff = await asRole(db, "authenticated",
      `select * from public.publishing_newsletter_handoff_delivery(
         '${OWNER}', 'd1', 'tok-first')`, OWNER);
    expect(staleHandoff.rows).toHaveLength(0);
    const rehandoff = await asRole(db, "authenticated",
      `select attempts from public.publishing_newsletter_handoff_delivery(
         '${OWNER}', 'd1', 'tok-second')`, OWNER);
    expect(rehandoff.rows[0].attempts).toBe(2);
  });

  it60("#938: claim RPCs are authenticated owner-only; unknown shape enforced", async () => {
    await expect(asRole(db, "anon",
      `select * from public.publishing_newsletter_claim_delivery(
         '${OWNER}', 'd1', 0, 'tok')`))
      .rejects.toThrow(/permission denied/);
    await expect(asRole(db, "authenticated",
      `select * from public.publishing_newsletter_claim_delivery(
         '${OWNER}', 'd1', 0, 'tok')`, OTHER))
      .rejects.toThrow(/PUB_FORBIDDEN/);
    // Unknown without a counted handoff is rejected by constraint.
    await expect(db.query(
      `update publishing_newsletter_deliveries
         set status = 'unknown' where id = 'd1'`))
      .rejects.toThrow(/check/);
  });

  it60("#955: closed unknown keeps its outcome; never claimable, handed off, or relabelled", async () => {
    // Real handoff: unknown, attempt counted, lease held.
    await asRole(db, "authenticated",
      `select * from public.publishing_newsletter_claim_delivery(
         '${OWNER}', 'd1', 0, 'tok-first')`, OWNER);
    const handoff = await asRole(db, "authenticated",
      `select status, attempts
         from public.publishing_newsletter_handoff_delivery(
           '${OWNER}', 'd1', 'tok-first')`, OWNER);
    expect(handoff.rows[0]).toMatchObject({ status: "unknown", attempts: 1 });
    // Recipient unsubscribes after the lost ack; lease expires; the
    // dispatcher closes the row: unknown stays, reason recorded,
    // claim released, handoff history retained.
    await db.query(
      `update publishing_newsletter_deliveries
         set no_further_attempt_reason = 'Unsubscribed — not emailed.',
             no_further_attempt_at = now(),
             claim_token = null, claimed_at = null,
             claim_expires_at = null
       where id = 'd1'`);
    const closed = await db.query(
      `select status, attempts, provider_handoff_at,
              provider_handoff_token, no_further_attempt_reason
         from publishing_newsletter_deliveries where id = 'd1'`);
    expect(closed.rows[0].status).toBe("unknown");
    expect(closed.rows[0].attempts).toBe(1);
    expect(closed.rows[0].provider_handoff_at).not.toBeNull();
    expect(closed.rows[0].provider_handoff_token).toBe("tok-first");
    // Never claimable again, even under the cap with correct attempts.
    const claim = await asRole(db, "authenticated",
      `select * from public.publishing_newsletter_claim_delivery(
         '${OWNER}', 'd1', 1, 'tok-second')`, OWNER);
    expect(claim.rows).toHaveLength(0);
    // Even with a manually planted claim, handoff refuses (zero rows,
    // no attempt counted) -- the provider can never be called again.
    await db.query(
      `update publishing_newsletter_deliveries
         set claim_token = 'tok-planted', claimed_at = now(),
             claim_expires_at = now() + interval '10 minutes'
       where id = 'd1'`);
    const rehandoff = await asRole(db, "authenticated",
      `select * from public.publishing_newsletter_handoff_delivery(
         '${OWNER}', 'd1', 'tok-planted')`, OWNER);
    expect(rehandoff.rows).toHaveLength(0);
    const after = await db.query(
      "select attempts from publishing_newsletter_deliveries where id = 'd1'");
    expect(after.rows[0].attempts).toBe(1);
    // The overwrite itself is impossible at the database level.
    await expect(db.query(
      `update publishing_newsletter_deliveries
         set status = 'suppressed' where id = 'd1'`))
      .rejects.toThrow(/check/);
    await expect(db.query(
      `update publishing_newsletter_deliveries
         set status = 'failed' where id = 'd1'`))
      .rejects.toThrow(/check/);
    // Shape: reason without timestamp, and reason on a non-unknown
    // row, are both rejected.
    await expect(db.query(
      `update publishing_newsletter_deliveries
         set no_further_attempt_reason = 'Unsubscribed.' where id = 'd2'`))
      .rejects.toThrow(/check/);
    await expect(db.query(
      `update publishing_newsletter_deliveries
         set no_further_attempt_reason = 'Unsubscribed.',
             no_further_attempt_at = now()
       where id = 'd2'`))
      .rejects.toThrow(/check/);
  });

  // #972 residual: the aggregate completion write is fenced in
  // the database. finalize evaluates the outstanding predicate
  // at write time under parent+delivery row locks; a desired
  // status that no longer matches reality writes nothing and
  // returns applied=false for the caller's re-read/re-decide.
  // #975 P1-A: finalize carries the exact parent+delivery
  // snapshot its detail was computed from. Build it from the
  // current DB state (microsecond-exact parent updated_at, the
  // way PostgREST returns it) unless a test passes a stale one.
  const currentSnapshot = async () => {
    const parent = await db.query(
      `select status, detail,
              to_char(updated_at at time zone 'UTC',
                      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as updated_at
         from publishing_newsletter_sends where id = 's1'`);
    const rows = await db.query(
      `select id, status, attempts, claim_token, claim_expires_at,
              no_further_attempt_reason
         from publishing_newsletter_deliveries
        where send_id = 's1' order by id`);
    return {
      parent_status: parent.rows[0].status,
      parent_detail: parent.rows[0].detail,
      parent_updated_at: parent.rows[0].updated_at,
      deliveries: rows.rows.map((row) => ({
        id: row.id, status: row.status, attempts: row.attempts,
        claim_token: row.claim_token,
        claim_live: Boolean(row.claim_token
          && (!row.claim_expires_at
            || new Date(row.claim_expires_at).getTime() > Date.now())),
        closed: Boolean(row.no_further_attempt_reason),
      })),
    };
  };
  const finalizeSql = async (desired, detail, {
    dispatchedAt = null, ownTokens = [], snapshot = null,
  } = {}) => {
    const snap = snapshot || await currentSnapshot();
    const snapLiteral = JSON.stringify(snap).replace(/'/g, "''");
    return `select applied, send_status, outstanding
    from public.publishing_newsletter_finalize_send(
      '${OWNER}', 's1', '${desired}', '${detail}',
      ${dispatchedAt ? `'${dispatchedAt}'::timestamptz` : "null"},
      now(),
      ${ownTokens.length
        ? `array[${ownTokens.map((token) => `'${token}'`).join(", ")}]::text[]`
        : "'{}'::text[]"},
      '${snapLiteral}'::jsonb)`;
  };

  it60("#972 residual: completed refused while queued outstanding; queued applies; terminal completes", async () => {
    // d1 queued, d2 suppressed: completion must be refused and
    // write nothing (status/detail untouched).
    const refused = await asRole(db, "authenticated",
      await finalizeSql("completed", "Sent 0 of 2."), OWNER);
    expect(refused.rows[0]).toMatchObject({
      applied: false, send_status: "queued", outstanding: true,
    });
    let send = await db.query(
      "select status, detail, dispatched_at from publishing_newsletter_sends where id = 's1'");
    expect(send.rows[0].status).toBe("queued");
    expect(send.rows[0].detail).toBeNull();
    // Queued matches reality: applies, detail written with it,
    // dispatched_at preserved (null argument = keep).
    const queued = await asRole(db, "authenticated",
      await finalizeSql("queued", "1 email is still queued."), OWNER);
    expect(queued.rows[0]).toMatchObject({
      applied: true, send_status: "queued", outstanding: true,
    });
    send = await db.query(
      "select status, detail, dispatched_at from publishing_newsletter_sends where id = 's1'");
    expect(send.rows[0].detail).toBe("1 email is still queued.");
    expect(send.rows[0].dispatched_at).toBeNull();
    // Every delivery terminal: queued now conflicts (caller
    // re-decides), completed applies with detail + dispatched_at.
    await db.query(
      `update publishing_newsletter_deliveries
         set status = 'delivered', attempts = 1,
             provider_message_id = 'msg-1'
       where id = 'd1'`);
    const staleQueued = await asRole(db, "authenticated",
      await finalizeSql("queued", "1 email is still queued."), OWNER);
    expect(staleQueued.rows[0]).toMatchObject({
      applied: false, send_status: "queued", outstanding: false,
    });
    const completed = await asRole(db, "authenticated",
      await finalizeSql("completed", "Sent 1 of 2.",
        { dispatchedAt: "2026-12-29T00:00:00Z" }), OWNER);
    expect(completed.rows[0]).toMatchObject({
      applied: true, send_status: "completed", outstanding: false,
    });
    send = await db.query(
      "select status, detail, dispatched_at from publishing_newsletter_sends where id = 's1'");
    expect(send.rows[0].status).toBe("completed");
    expect(send.rows[0].detail).toBe("Sent 1 of 2.");
    expect(new Date(send.rows[0].dispatched_at).toISOString())
      .toBe("2026-12-29T00:00:00.000Z");
  });

  it60("#972 residual: foreign live claim blocks at cap; own settled capped lease terminal; retryable/closed unknown", async () => {
    await db.query(
      `update publishing_newsletter_sends
         set dispatched_at = '2026-12-28T00:00:00Z' where id = 's1'`);
    // B failed under a live claim: outstanding foreign AND own
    // (own lease only settles at the cap).
    await db.query(
      `update publishing_newsletter_deliveries
         set status = 'failed', attempts = 2, claim_token = 'tok-b',
             claimed_at = now(),
             claim_expires_at = now() + interval '10 minutes'
       where id = 'd1'`);
    for (const ownTokens of [[], ["tok-b"]]) {
      const refused = await asRole(db, "authenticated",
        await finalizeSql("completed", "Sent 0 of 2.", { ownTokens }), OWNER);
      expect(refused.rows[0]).toMatchObject({
        applied: false, outstanding: true,
      });
    }
    // Handoff to the final attempt: unknown at the cap under the
    // live claim -- foreign still blocks (#970), the caller's own
    // settled lease does not.
    await db.query(
      `update publishing_newsletter_deliveries
         set status = 'unknown', attempts = 3,
             provider_handoff_at = now(),
             provider_handoff_token = 'tok-b'
       where id = 'd1'`);
    const foreign = await asRole(db, "authenticated",
      await finalizeSql("completed", "Sent 0 of 2."), OWNER);
    expect(foreign.rows[0]).toMatchObject({
      applied: false, outstanding: true,
    });
    const own = await asRole(db, "authenticated",
      await finalizeSql("completed", "Sent 0 of 2.", { ownTokens: ["tok-b"] }),
      OWNER);
    expect(own.rows[0]).toMatchObject({
      applied: true, send_status: "completed", outstanding: false,
    });
    // dispatched_at preserved when the caller passes null
    // (no-pending reconciliation must not erase it).
    let send = await db.query(
      "select dispatched_at from publishing_newsletter_sends where id = 's1'");
    expect(new Date(send.rows[0].dispatched_at).toISOString())
      .toBe("2026-12-28T00:00:00.000Z");
    // Retryable unknown under the cap blocks even for its owner.
    await db.query(
      "update publishing_newsletter_sends set status = 'queued' where id = 's1'");
    await db.query(
      "update publishing_newsletter_deliveries set attempts = 2 where id = 'd1'");
    const retryable = await asRole(db, "authenticated",
      await finalizeSql("completed", "Sent 0 of 2.", { ownTokens: ["tok-b"] }),
      OWNER);
    expect(retryable.rows[0]).toMatchObject({
      applied: false, outstanding: true,
    });
    // Closed unknown (#955) is terminal: completion applies.
    await db.query(
      `update publishing_newsletter_deliveries
         set no_further_attempt_reason = 'Unsubscribed — not emailed.',
             no_further_attempt_at = now(),
             claim_token = null, claimed_at = null,
             claim_expires_at = null
       where id = 'd1'`);
    const closed = await asRole(db, "authenticated",
      await finalizeSql("completed", "Sent 0 of 2."), OWNER);
    expect(closed.rows[0]).toMatchObject({
      applied: true, send_status: "completed", outstanding: false,
    });
    send = await db.query(
      "select status from publishing_newsletter_sends where id = 's1'");
    expect(send.rows[0].status).toBe("completed");
  });

  it60("#972 residual: finalize is authenticated owner-only; invalid desired status refused", async () => {
    await expect(asRole(db, "anon",
      await finalizeSql("queued", "Still queued.")))
      .rejects.toThrow(/permission denied/);
    // The dispatch routes call through the authenticated client
    // (like the claim RPCs); service_role has no grant here.
    await expect(asRole(db, "service_role",
      await finalizeSql("queued", "Still queued.")))
      .rejects.toThrow(/permission denied/);
    await expect(asRole(db, "authenticated",
      await finalizeSql("queued", "Still queued."), OTHER))
      .rejects.toThrow(/PUB_FORBIDDEN/);
    await expect(asRole(db, "authenticated",
      await finalizeSql("sending", "Still sending."), OWNER))
      .rejects.toThrow(/PUB_INVALID/);
  });

  it60("#975 P1-A: same-Boolean stale detail refused; newer detail survives", async () => {
    // d1 queued, d2 suppressed: outstanding throughout, so every
    // write here is queued->queued -- the Boolean never changes.
    const staleSnapshot = await currentSnapshot();
    const newer = await asRole(db, "authenticated",
      await finalizeSql("queued", "Sent 0 of 2, 1 still queued."), OWNER);
    expect(newer.rows[0]).toMatchObject({ applied: true, outstanding: true });
    // A caller still holding the pre-write snapshot (its detail
    // computed before the sibling finalize committed) is refused
    // even though queued still matches reality.
    const stale = await asRole(db, "authenticated",
      await finalizeSql("queued", "STALE detail from an old read.",
        { snapshot: staleSnapshot }), OWNER);
    expect(stale.rows[0]).toMatchObject({
      applied: false, send_status: "queued", outstanding: true,
    });
    let send = await db.query(
      "select status, detail from publishing_newsletter_sends where id = 's1'");
    expect(send.rows[0].detail).toBe("Sent 0 of 2, 1 still queued.");
    // Delivery-set change under the same Boolean also refuses:
    // d2 suppressed -> failed changes the counts the detail
    // states, while d1 queued keeps outstanding true.
    const beforeChange = await currentSnapshot();
    await db.query(
      `update publishing_newsletter_deliveries
         set status = 'failed', attempts = 1 where id = 'd2'`);
    const staleCounts = await asRole(db, "authenticated",
      await finalizeSql("queued", "Sent 0 of 2, 1 still queued.",
        { snapshot: beforeChange }), OWNER);
    expect(staleCounts.rows[0].applied).toBe(false);
    // A fresh snapshot applies with the corrected counts.
    const fresh = await asRole(db, "authenticated",
      await finalizeSql("queued",
        "Sent 0 of 2 (0 suppressed, 1 failed, 1 still queued)."), OWNER);
    expect(fresh.rows[0].applied).toBe(true);
    send = await db.query(
      "select detail from publishing_newsletter_sends where id = 's1'");
    expect(send.rows[0].detail).toMatch(/1 failed/);
    // The pre-#975 Boolean-only signature is no longer executable
    // by the dispatch routes.
    await expect(asRole(db, "authenticated",
      `select * from public.publishing_newsletter_finalize_send(
         '${OWNER}', 's1', 'queued', 'old path', null, now(),
         '{}'::text[])`, OWNER))
      .rejects.toThrow(/permission denied/);
  });

  it60("#975 P1-B: claim and handoff re-open a completed parent", async () => {
    // Sibling finalize completed the parent while this Retry was
    // paused before its claim (d1 still queued, unclaimed).
    await db.query(
      `update publishing_newsletter_sends
         set status = 'completed', detail = 'Sent 0 of 2.'
       where id = 's1'`);
    const claim = await asRole(db, "authenticated",
      `select status, attempts
         from public.publishing_newsletter_claim_delivery(
           '${OWNER}', 'd1', 0, 'tok-late')`, OWNER);
    expect(claim.rows).toHaveLength(1);
    let send = await db.query(
      "select status, detail from publishing_newsletter_sends where id = 's1'");
    expect(send.rows[0].status).toBe("sending");
    expect(send.rows[0].detail).toMatch(/claimed after this send/);
    // Handoff re-opens too, even if the parent was completed
    // again between claim and handoff.
    await db.query(
      `update publishing_newsletter_sends
         set status = 'completed', detail = 'Sent 0 of 2.'
       where id = 's1'`);
    const handoff = await asRole(db, "authenticated",
      `select status, attempts
         from public.publishing_newsletter_handoff_delivery(
           '${OWNER}', 'd1', 'tok-late')`, OWNER);
    expect(handoff.rows[0]).toMatchObject({ status: "unknown", attempts: 1 });
    send = await db.query(
      "select status, detail from publishing_newsletter_sends where id = 's1'");
    expect(send.rows[0].status).toBe("sending");
    expect(send.rows[0].detail).toMatch(/handed to the mail provider/);
    // A losing claim (row already held) writes nothing and does
    // not touch the parent.
    await db.query(
      `update publishing_newsletter_sends
         set status = 'completed', detail = 'Sent 0 of 2.'
       where id = 's1'`);
    const loser = await asRole(db, "authenticated",
      `select * from public.publishing_newsletter_claim_delivery(
         '${OWNER}', 'd1', 1, 'tok-loser')`, OWNER);
    expect(loser.rows).toHaveLength(0);
    send = await db.query(
      "select status from publishing_newsletter_sends where id = 's1'");
    expect(send.rows[0].status).toBe("completed");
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
