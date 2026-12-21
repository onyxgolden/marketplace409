// Close public write policies — Dec 21, 2026 exposure audit fix.
// Migration contract, executed against an in-process real Postgres
// (PGlite). The fixture first recreates the live hostile state (public
// UPDATE/DELETE policies with qual=true on five directory tables, RLS
// disabled on the 20 Team Brain tables, Supabase-style broad grants),
// proves the exposure is real, then applies the migration and asserts
// the lockdown. No linked or remote database is touched; applying the
// migration to production is Jason's separate approval.

import { readFileSync } from "node:fs";
import { describe, it, expect, beforeAll } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const MIGRATION_PATH = new URL(
  "../20261221070000_close_public_write_policies.sql",
  import.meta.url,
);
const migrationSql = readFileSync(MIGRATION_PATH, "utf8");

const TB_TABLES = [
  "tb_consolidated_facts",
  "tb_consolidation_audit",
  "tb_consolidation_checkpoints",
  "tb_consolidation_lease",
  "tb_consolidation_proposals",
  "tb_consolidation_run_bindings",
  "tb_consolidation_runs",
  "tb_episode_events",
  "tb_episode_grants",
  "tb_episodes",
  "tb_pins",
  "tb_retrieval_revisions",
  "tb_worker_heartbeats",
  "tb_working_set",
  "team_brain_handoff_events",
  "team_brain_handoffs",
  "team_brain_obligation_dependencies",
  "team_brain_obligation_events",
  "team_brain_obligations",
  "team_brain_schema_version",
];

const SETUP_SQL = `
  create role authenticated;
  create role anon;
  create role service_role;
  create role tb_admin;
  create role tb_consolidator;
  create role tb_reader;
  create schema auth;

  create function test_actor_uuid(label text)
  returns uuid language sql immutable as $$
    select (
      substr(md5(label), 1, 8) || '-' ||
      substr(md5(label), 9, 4) || '-' ||
      substr(md5(label), 13, 4) || '-' ||
      substr(md5(label), 17, 4) || '-' ||
      substr(md5(label), 21, 12)
    )::uuid
  $$;

  create function auth.uid()
  returns uuid language sql stable as $$
    select case
      when nullif(current_setting('test.actor', true), '') is null then null
      else test_actor_uuid(current_setting('test.actor', true))
    end
  $$;

  create function auth.jwt()
  returns jsonb language sql stable as $$
    select jsonb_build_object(
      'email', nullif(current_setting('test.email', true), ''),
      'sub', nullif(current_setting('test.actor', true), '')
    )
  $$;

  create table investor_properties (
    id uuid primary key,
    address text,
    created_by uuid
  );
  create table investor_wholesalers (
    id uuid primary key,
    name text,
    email text
  );
  create table cash_buyers (
    id uuid primary key,
    name text,
    email text,
    is_active boolean not null default true
  );
  create table businesses (
    id uuid primary key,
    name text,
    claimed boolean not null default false,
    claimed_by text
  );
  create table business_claims (
    id uuid primary key,
    business_id uuid,
    claimant_name text,
    email text,
    notes text,
    status text not null default 'pending',
    reviewed_at timestamptz,
    reviewed_by text
  );
`;

let db;

async function query(sql) {
  const result = await db.query(sql);
  return result.rows;
}

async function exec(sql) {
  await db.exec(sql);
}

async function asActor(label, email) {
  await db.exec(`select set_config('test.actor', '${label}', false)`);
  await db.exec(`select set_config('test.email', '${email}', false)`);
}

async function asAuthenticated() {
  await db.exec("set role authenticated");
}

async function asAnon() {
  await db.exec("set role anon");
}

async function asOwner() {
  await db.exec("reset role");
}

async function expectRejected(promise, pattern) {
  let threw = false;
  try {
    await promise;
  } catch (error) {
    threw = true;
    if (pattern) expect(String(error.message || error)).toMatch(pattern);
  }
  expect(threw).toBe(true);
}

const PROP_ID = "11111111-1111-4111-8111-111111111111";
const WHOLESALER_ID = "22222222-2222-4222-8222-222222222222";
const BUYER_ACTIVE_ID = "33333333-3333-4333-8333-333333333333";
const BUYER_INACTIVE_ID = "44444444-4444-4444-8444-444444444444";
const BUSINESS_ID = "55555555-5555-4555-8555-555555555555";
const CLAIM_ID = "66666666-6666-4666-8666-666666666666";

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SETUP_SQL);

  // Team Brain tables: created RLS-disabled, internal grants only.
  for (const t of TB_TABLES) {
    await db.exec(`create table ${t} (id int primary key, note text)`);
    await db.exec(`grant select, insert, update on ${t} to tb_admin`);
    await db.exec(`grant select on ${t} to tb_reader`);
    await db.exec(`grant select, insert, update on ${t} to tb_consolidator`);
  }

  // Hostile live state on the five directory tables: broad grants plus
  // the exact public policies the audit found in production.
  await db.exec(`
    grant all on investor_properties, investor_wholesalers, cash_buyers,
      businesses, business_claims to anon, authenticated;

    alter table investor_properties enable row level security;
    create policy "Anyone can view investor properties" on investor_properties for select to public using (true);
    create policy "Authenticated users can add investor properties" on investor_properties for insert to authenticated with check (auth.uid() = created_by);
    create policy "Anyone can update investor properties" on investor_properties for update to public using (true) with check (true);
    create policy "Anyone can delete investor properties" on investor_properties for delete to public using (true);

    alter table investor_wholesalers enable row level security;
    create policy "Anyone can view investor wholesalers" on investor_wholesalers for select to public using (true);
    create policy "Anyone can add investor wholesalers" on investor_wholesalers for insert to public with check (true);
    create policy "Anyone can update investor wholesalers" on investor_wholesalers for update to public using (true) with check (true);
    create policy "Anyone can delete investor wholesalers" on investor_wholesalers for delete to public using (true);

    alter table cash_buyers enable row level security;
    create policy "Anyone can view active cash buyers" on cash_buyers for select to public using (true);
    create policy "Anyone can submit cash buyer profile" on cash_buyers for insert to public with check (true);
    create policy "Anyone can update cash buyers" on cash_buyers for update to public using (true) with check (true);

    alter table businesses enable row level security;
    create policy "Anyone can view businesses" on businesses for select to public using (true);
    create policy "Authenticated users can add businesses" on businesses for insert to authenticated with check (true);
    create policy "Allow updating claimed businesses" on businesses for update to public using (true) with check (true);
    create policy "Only Jason can update businesses" on businesses for update to authenticated
      using ((auth.jwt() ->> 'email') = 'jasonmorgan99@gmail.com')
      with check ((auth.jwt() ->> 'email') = 'jasonmorgan99@gmail.com');
    create policy "Only Jason can delete businesses" on businesses for delete to authenticated
      using ((auth.jwt() ->> 'email') = 'jasonmorgan99@gmail.com');

    alter table business_claims enable row level security;
    create policy "Anyone can submit business claims" on business_claims for insert to public with check (true);
    create policy "Anyone can view their own claim basics" on business_claims for select to public using (true);
    create policy "Allow updating business claims" on business_claims for update to public using (true) with check (true);
  `);

  // Seed rows as table owner.
  await db.exec(`
    insert into investor_properties (id, address, created_by)
      values ('${PROP_ID}', '1 Owner Way', test_actor_uuid('owner_1'));
    insert into investor_wholesalers (id, name, email)
      values ('${WHOLESALER_ID}', 'Wanda Wholesaler', 'wanda@example.com');
    insert into cash_buyers (id, name, email, is_active)
      values ('${BUYER_ACTIVE_ID}', 'Active Buyer', 'active@example.com', true),
             ('${BUYER_INACTIVE_ID}', 'Inactive Buyer', 'inactive@example.com', false);
    insert into businesses (id, name, claimed, claimed_by)
      values ('${BUSINESS_ID}', 'Claimed Co', true, 'Casey Claimant');
    insert into business_claims (id, business_id, claimant_name, email, notes, status)
      values ('${CLAIM_ID}', '${BUSINESS_ID}', 'Casey Claimant', 'casey@example.com', 'mine', 'approved');
    insert into tb_pins (id, note) values (1, 'seed');
  `);

  // Fixture sanity: the exposure is real before the migration runs.
  await asAnon();
  const deleted = await query(
    `delete from investor_wholesalers where id = '${WHOLESALER_ID}' returning id`,
  );
  if (deleted.length !== 1) {
    throw new Error("fixture sanity failed: anon could not delete before the migration, so the fixture never had the exposure");
  }
  await asOwner();
  await db.exec(`
    insert into investor_wholesalers (id, name, email)
      values ('${WHOLESALER_ID}', 'Wanda Wholesaler', 'wanda@example.com')
  `);

  await db.exec(migrationSql);
});

describe("investor_properties — owner-or-admin mutation", () => {
  it("anon update and delete affect zero rows", async () => {
    await asAnon();
    expect(await query(`update investor_properties set address = 'hacked' where id = '${PROP_ID}' returning id`)).toHaveLength(0);
    expect(await query(`delete from investor_properties where id = '${PROP_ID}' returning id`)).toHaveLength(0);
  });

  it("a non-owner authenticated user cannot update or delete", async () => {
    await asAuthenticated();
    await asActor("stranger_1", "stranger@example.com");
    expect(await query(`update investor_properties set address = 'hacked' where id = '${PROP_ID}' returning id`)).toHaveLength(0);
    expect(await query(`delete from investor_properties where id = '${PROP_ID}' returning id`)).toHaveLength(0);
  });

  it("the owner can update their own property", async () => {
    await asAuthenticated();
    await asActor("owner_1", "owner@example.com");
    const rows = await query(`update investor_properties set address = '2 Owner Way' where id = '${PROP_ID}' returning address`);
    expect(rows).toHaveLength(1);
    expect(rows[0].address).toBe("2 Owner Way");
  });

  it("public read still works", async () => {
    await asAnon();
    expect(await query(`select id from investor_properties`)).toHaveLength(1);
  });
});

describe("investor_wholesalers — admin-only write until owner binding lands", () => {
  it("anon update and delete affect zero rows", async () => {
    await asAnon();
    expect(await query(`update investor_wholesalers set name = 'hacked' where id = '${WHOLESALER_ID}' returning id`)).toHaveLength(0);
    expect(await query(`delete from investor_wholesalers where id = '${WHOLESALER_ID}' returning id`)).toHaveLength(0);
  });

  it("an unrelated authenticated user cannot update or delete (P1 negative)", async () => {
    await asAuthenticated();
    await asActor("member_1", "member@example.com");
    expect(await query(`update investor_wholesalers set name = 'hacked' where id = '${WHOLESALER_ID}' returning id`)).toHaveLength(0);
    expect(await query(`delete from investor_wholesalers where id = '${WHOLESALER_ID}' returning id`)).toHaveLength(0);
  });

  it("admin can update and delete", async () => {
    await asAuthenticated();
    await asActor("jason", "jasonmorgan99@gmail.com");
    expect(await query(`update investor_wholesalers set name = 'Wanda W.' where id = '${WHOLESALER_ID}' returning id`)).toHaveLength(1);
    expect(await query(`delete from investor_wholesalers where id = '${WHOLESALER_ID}' returning id`)).toHaveLength(1);
  });
});

describe("cash_buyers — active-only public read, admin-only write", () => {
  it("anon sees only active buyers and cannot update", async () => {
    await asAnon();
    const rows = await query(`select id from cash_buyers order by id`);
    expect(rows.map((r) => r.id)).toEqual([BUYER_ACTIVE_ID]);
    expect(await query(`update cash_buyers set is_active = false where id = '${BUYER_ACTIVE_ID}' returning id`)).toHaveLength(0);
  });

  it("an unrelated authenticated user reads all but cannot update or soft-delete (P1 negative)", async () => {
    await asAuthenticated();
    await asActor("member_1", "member@example.com");
    expect(await query(`select id from cash_buyers`)).toHaveLength(2);
    expect(await query(`update cash_buyers set name = 'hacked' where id = '${BUYER_ACTIVE_ID}' returning id`)).toHaveLength(0);
    expect(await query(`update cash_buyers set is_active = false where id = '${BUYER_ACTIVE_ID}' returning id`)).toHaveLength(0);
  });

  it("admin can update and soft-delete", async () => {
    await asAuthenticated();
    await asActor("jason", "jasonmorgan99@gmail.com");
    expect(await query(`update cash_buyers set is_active = false where id = '${BUYER_ACTIVE_ID}' returning id`)).toHaveLength(1);
  });
});

describe("businesses — claimed owner or admin update", () => {
  it("anon and unrelated authenticated users cannot update", async () => {
    await asAnon();
    expect(await query(`update businesses set name = 'hacked' where id = '${BUSINESS_ID}' returning id`)).toHaveLength(0);
    await asAuthenticated();
    await asActor("stranger_1", "stranger@example.com");
    expect(await query(`update businesses set name = 'hacked' where id = '${BUSINESS_ID}' returning id`)).toHaveLength(0);
  });

  it("the approved claimant can update their claimed business", async () => {
    await asAuthenticated();
    await asActor("casey", "casey@example.com");
    expect(await query(`update businesses set name = 'Claimed Co LLC' where id = '${BUSINESS_ID}' returning id`)).toHaveLength(1);
  });

  it("admin can update and delete", async () => {
    await asAuthenticated();
    await asActor("jason", "jasonmorgan99@gmail.com");
    expect(await query(`update businesses set name = 'Claimed Co' where id = '${BUSINESS_ID}' returning id`)).toHaveLength(1);
  });
});

describe("business_claims — private reads, admin review, pending-only submissions", () => {
  it("anon cannot read claims and cannot self-approve on insert", async () => {
    await asAnon();
    await expectRejected(query(`select * from business_claims`), /permission denied|row-level/i).catch(async () => {
      // No anon SELECT policy: RLS yields zero rows rather than an error
      // when the ACL still grants SELECT. Either outcome is a pass as
      // long as no claim data comes back.
      const rows = await query(`select * from business_claims`);
      expect(rows).toHaveLength(0);
    });
    await expectRejected(
      query(`insert into business_claims (id, business_id, claimant_name, email, status)
             values ('77777777-7777-4777-8777-777777777777', '${BUSINESS_ID}', 'Mallory', 'mallory@example.com', 'approved') returning id`),
    );
  });

  it("anon can still submit a pending claim (insert without readback, as the app does)", async () => {
    await asAnon();
    // INSERT ... RETURNING would require a SELECT policy anon no longer
    // has; BusinessClaimRepository inserts without readback for exactly
    // this reason. Verify the row landed as table owner instead.
    await exec(
      `insert into business_claims (id, business_id, claimant_name, email, status)
       values ('88888888-8888-4888-8888-888888888888', '${BUSINESS_ID}', 'Pat Pending', 'pat@example.com', 'pending')`,
    );
    await asOwner();
    const rows = await query(
      `select id from business_claims where id = '88888888-8888-4888-8888-888888888888'`,
    );
    expect(rows).toHaveLength(1);
  });

  it("claimant reads only their own claim; admin reads all and can review", async () => {
    await asAuthenticated();
    await asActor("casey", "casey@example.com");
    const own = await query(`select id from business_claims`);
    expect(own.map((r) => r.id)).toEqual([CLAIM_ID]);
    expect(await query(`update business_claims set status = 'rejected' where id = '${CLAIM_ID}' returning id`)).toHaveLength(0);

    await asActor("jason", "jasonmorgan99@gmail.com");
    expect((await query(`select id from business_claims`)).length).toBeGreaterThanOrEqual(2);
    expect(await query(`update business_claims set status = 'approved' where id = '${CLAIM_ID}' returning id`)).toHaveLength(1);
  });
});

describe("Team Brain tables — RLS on, internal access preserved, anon locked out", () => {
  it("all 20 tables have RLS enabled", async () => {
    await asOwner();
    const rows = await query(
      `select count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relrowsecurity and c.relname = any($1)`,
      // PGlite query params are positional; fall back to inline list below.
    ).catch(() => null);
    const list = TB_TABLES.map((t) => `'${t}'`).join(",");
    const counted = await query(
      `select count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relrowsecurity and c.relname in (${list})`,
    );
    expect(counted[0].n).toBe(20);
    expect(rows === null || rows[0].n === 20).toBe(true);
  });

  it("anon has no table privilege and cannot read", async () => {
    await asOwner();
    const priv = await query(`select has_table_privilege('anon', 'tb_pins', 'SELECT') as p`);
    expect(priv[0].p).toBe(false);
    await asAnon();
    await expectRejected(query(`select * from tb_pins`), /permission denied/i);
  });

  it("tb_reader can still select but cannot update (ACL bound preserved)", async () => {
    await db.exec("set role tb_reader");
    expect(await query(`select id from tb_pins`)).toHaveLength(1);
    await expectRejected(query(`update tb_pins set note = 'x' where id = 1 returning id`), /permission denied/i);
  });

  it("tb_admin can still select and update", async () => {
    await db.exec("set role tb_admin");
    expect(await query(`select id from tb_pins`)).toHaveLength(1);
    expect(await query(`update tb_pins set note = 'ok' where id = 1 returning id`)).toHaveLength(1);
  });
});

describe("idempotency", () => {
  it("reapplying the migration succeeds and the lockdown still holds", async () => {
    await asOwner();
    await db.exec(migrationSql);
    await asAnon();
    expect(await query(`delete from investor_properties where id = '${PROP_ID}' returning id`)).toHaveLength(0);
  });
});
