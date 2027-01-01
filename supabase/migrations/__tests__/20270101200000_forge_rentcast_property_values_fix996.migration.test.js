// RentCast PR #996 post-merge fix-forward migration: applies
// 20270101120000 + 180000 + 190000 + 200000 (production order).
//
// PGlite (single connection) proves: all three mutators take the
// advisory canonical lock, first clear on an absent group
// persists a revision witness that fences a pending first
// estimate, and the witness is valueless in the effective view.
//
// The deterministic two-connection PostgreSQL regression runs
// when FORGE_PG_TEST_URL points at a scratch database (PGlite
// cannot model two sessions): hold a manual first insert
// uncommitted, start estimate persistence at expected revision
// 0 (it must wait on the advisory lock), commit the manual set,
// then assert the estimate is history-only/superseded, B and
// revision 1 stand, and clear cannot expose A. Also: two
// concurrent first refreshes, first-clear vs pending estimate,
// and independent properties not blocking each other. On main
// (190000 SQL) the first scenario overwrites B with A at
// revision 1 -- the negative control.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const sql = (name) =>
  readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const MIGRATIONS = [
  "20270101120000_forge_rentcast_property_values.sql",
  "20270101180000_forge_rentcast_property_values_fix994.sql",
  "20270101190000_forge_rentcast_property_values_fix995.sql",
  "20270101200000_forge_rentcast_property_values_fix996.sql",
].map(sql);

const OWNER = "11111111-1111-1111-1111-111111111111";
const A = "1 Main St, Orange, TX 77630";
const B = "22 Other St, Orange, TX 77630";

const SETUP_SQL = `
  do $$ begin
    create role authenticated;
  exception when duplicate_object then null; end $$;
  do $$ begin
    create role anon;
  exception when duplicate_object then null; end $$;
  do $$ begin
    create role service_role;
  exception when duplicate_object then null; end $$;
  create schema if not exists auth;
  create or replace function auth.uid() returns uuid language sql stable as $fn$
    select nullif(current_setting('test.uid', true), '')::uuid
  $fn$;
  drop table if exists public.workspace_members cascade;
  create table public.workspace_members (
    owner_id text not null,
    member_user_id uuid not null,
    status text not null,
    role text not null default 'read_only',
    permission_overrides jsonb not null default '{}'::jsonb
  );
  drop table if exists public.rental_units cascade;
  create table public.rental_units (
    owner_id text not null,
    id text not null,
    property_id text not null,
    label text not null,
    address_street text,
    address_city text,
    address_state text,
    address_zip text,
    primary key (owner_id, id)
  );
  insert into public.rental_units
    (owner_id, id, property_id, label, address_street, address_city, address_state, address_zip)
  values
    ('${OWNER}', 'u9', 'p9', 'House 9', null, null, null, null),
    ('${OWNER}', 'u10', 'p10', 'House 10', null, null, null, null),
    ('${OWNER}', 'u11', 'p11', 'House 11', null, null, null, null),
    ('${OWNER}', 'u12', 'p12', 'House 12', null, null, null, null),
    ('${OWNER}', 'u13', 'p13', 'House 13', null, null, null, null);
  create or replace function public.resolve_effective_owner_id(p_actor uuid default auth.uid())
  returns text language sql stable security definer
  set search_path = public set row_security = off as $fn$
    select coalesce(
      (select owner_id from public.workspace_members
       where member_user_id = p_actor and status = 'active' limit 1),
      p_actor::text
    );
  $fn$;
  create or replace function public.has_rental_permission(p_owner_id text, p_permission_key text)
  returns boolean language sql stable security definer
  set search_path = public set row_security = off as $fn$
    select p_owner_id = auth.uid()::text;
  $fn$;
`;

let db;

async function asUser(uid, query, params) {
  await db.query(`select set_config('test.uid', $1, false)`, [uid]);
  return db.query(query, params);
}

async function recordEstimate(propertyId, address, cents, expectedRevision) {
  const result = await db.query(
    `select public.forge_property_value_record_estimate(
       $1, $2::uuid, $3, $4, true, $5, null, null, now(), null, $6
     ) as payload`,
    [OWNER, OWNER, propertyId, address, cents, expectedRevision],
  );
  return result.rows[0].payload;
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SETUP_SQL);
  for (const migration of MIGRATIONS) await db.exec(migration);
}, 60000);

afterAll(async () => {
  await db?.close();
});

describe("forge_rentcast_property_values fix996 migration (PGlite)", () => {
  it("all three mutators take the advisory canonical lock", async () => {
    const defs = await db.query(
      `select proname, pg_get_functiondef(oid) as def
         from pg_proc
        where pronamespace = 'public'::regnamespace
          and proname in (
            'forge_property_value_record_estimate',
            'forge_property_value_set_override',
            'forge_property_value_clear_override',
            'forge_property_value_lock_canonical')`,
    );
    const byName = Object.fromEntries(
      defs.rows.map((row) => [row.proname, row.def]),
    );
    for (const name of [
      "forge_property_value_record_estimate",
      "forge_property_value_set_override",
      "forge_property_value_clear_override",
    ]) {
      expect(byName[name]).toContain("forge_property_value_lock_canonical");
    }
    expect(byName.forge_property_value_lock_canonical).toContain(
      "pg_advisory_xact_lock",
    );
    expect(byName.forge_property_value_lock_canonical).toContain(
      "hashtextextended",
    );
    expect(byName.forge_property_value_lock_canonical).toContain(
      "forge_property_values:",
    );
  });

  it("first clear persists a witness that fences the pending first estimate", async () => {
    const cleared = await asUser(
      OWNER,
      `select public.forge_property_value_clear_override('p10') as payload`,
    );
    expect(cleared.rows[0].payload.records).toHaveLength(1);
    const witness = cleared.rows[0].payload.records[0];
    expect(witness.property_id).toBe("p10");
    expect(Number(witness.address_revision)).toBe(1);
    expect(witness.address).toBeNull();
    expect(witness.manual_value_cents).toBeNull();
    expect(witness.estimate_value_cents).toBeNull();

    // Pending first estimate dispatched at revision 0 is fenced.
    const stale = await recordEstimate("p10", A, 25000000, 0);
    expect(stale.superseded).toBe(true);
    expect(stale.records).toHaveLength(1);
    expect(Number(stale.records[0].address_revision)).toBe(1);
    expect(stale.records[0].address).toBeNull();

    // Witness is valueless in the effective view.
    const view = await asUser(
      OWNER,
      `select * from public.forge_property_values_effective
        where owner_id = $1 and property_id = 'p10'`,
      [OWNER],
    );
    expect(view.rows[0].effective_value_cents).toBeNull();
    expect(view.rows[0].value_conflict).toBe(false);
    expect(view.rows[0].needs_refresh).toBe(false);

    // Repeated clear bumps monotonically; a refresh dispatched
    // at the current revision still applies.
    const clearedAgain = await asUser(
      OWNER,
      `select public.forge_property_value_clear_override('p10') as payload`,
    );
    expect(
      Number(clearedAgain.rows[0].payload.records[0].address_revision),
    ).toBe(2);
    const applied = await recordEstimate("p10", A, 25000000, 2);
    expect(applied.superseded).toBeUndefined();
    expect(applied.address).toBe(A);
    expect(Number(applied.address_revision)).toBe(3);
  });
});

const PG_URL = process.env.FORGE_PG_TEST_URL;

describe.skipIf(!PG_URL)(
  "forge_rentcast_property_values fix996 two-connection PostgreSQL",
  () => {
    let Client;
    let admin;

    async function connect() {
      const client = new Client({ connectionString: PG_URL });
      await client.connect();
      return client;
    }

    async function manualSet(client, propertyId, cents, address) {
      await client.query(`select set_config('test.uid', $1, false)`, [OWNER]);
      const result = await client.query(
        `select public.forge_property_value_set_override($1, $2, $3, true) as payload`,
        [propertyId, cents, address],
      );
      return result.rows[0].payload;
    }

    function estimate(client, propertyId, address, cents, expected) {
      return client
        .query(
          `select public.forge_property_value_record_estimate(
             $1, $2::uuid, $3, $4, true, $5, null, null, now(), null, $6
           ) as payload`,
          [OWNER, OWNER, propertyId, address, cents, expected],
        )
        .then((result) => result.rows[0].payload);
    }

    async function expectPending(promise, ms = 400) {
      const outcome = await Promise.race([
        promise.then(() => "settled", () => "settled"),
        new Promise((resolve) => setTimeout(() => resolve("pending"), ms)),
      ]);
      expect(outcome).toBe("pending");
    }

    beforeAll(async () => {
      ({ Client } = await import("pg"));
      admin = await connect();
      // Scratch DB may be reused: reset to a clean slate so the
      // migration chain applies in production order every run.
      await admin.query(`
        drop view if exists public.forge_property_values_effective cascade;
        drop table if exists public.forge_property_values cascade;
        drop table if exists public.forge_property_value_history cascade;
        drop table if exists public.forge_rentcast_quota_months cascade;
        drop table if exists public.forge_rentcast_quota_billing_months cascade;
        drop table if exists public.forge_rentcast_quota_owner_months cascade;
      `);
      await admin.query(SETUP_SQL);
      for (const migration of MIGRATIONS) await admin.query(migration);
    }, 60000);

    afterAll(async () => {
      await admin?.end();
    });

    it("uncommitted manual first insert fences estimate at expected 0; clear cannot expose A", async () => {
      await admin.query(
        `truncate public.forge_property_values, public.forge_property_value_history`,
      );
      const m = await connect();
      const e = await connect();
      try {
        await m.query("begin");
        const manual = await manualSet(m, "p9", 35000000, B);
        expect(manual.address).toBe(B);
        expect(Number(manual.address_revision)).toBe(1);
        // Estimate persistence dispatched at revision 0 must wait
        // for the manual transaction, not read an absent group.
        const pending = estimate(e, "p9", A, 25000000, 0);
        await expectPending(pending);
        await m.query("commit");
        const result = await pending;
        expect(result.superseded).toBe(true);
        expect(result.records).toHaveLength(1);
        expect(result.records[0].address).toBe(B);
        expect(Number(result.records[0].manual_value_cents)).toBe(35000000);
        expect(Number(result.records[0].address_revision)).toBe(1);

        const row = await admin.query(
          `select * from public.forge_property_values
            where owner_id = $1 and property_id = 'p9'`,
          [OWNER],
        );
        expect(row.rows[0].address).toBe(B);
        expect(row.rows[0].estimate_value_cents).toBeNull();
        expect(Number(row.rows[0].address_revision)).toBe(1);

        await admin.query(`select set_config('test.uid', $1, false)`, [OWNER]);
        const cleared = await admin.query(
          `select public.forge_property_value_clear_override('p9') as payload`,
        );
        expect(cleared.rows[0].payload.records[0].address).toBe(B);
        const view = await admin.query(
          `select * from public.forge_property_values_effective
            where owner_id = $1 and property_id = 'p9'`,
          [OWNER],
        );
        expect(view.rows[0].current_address).toBe(B);
        expect(view.rows[0].effective_value_cents).toBeNull();
      } finally {
        await m.end();
        await e.end();
      }
    }, 30000);

    it("two concurrent first refreshes: second is superseded, revision stays 1", async () => {
      await admin.query(
        `truncate public.forge_property_values, public.forge_property_value_history`,
      );
      const e1 = await connect();
      const e2 = await connect();
      try {
        await e1.query("begin");
        const first = await estimate(e1, "p11", A, 25000000, 0);
        expect(first.superseded).toBeUndefined();
        expect(Number(first.address_revision)).toBe(1);
        const pending = estimate(e2, "p11", A, 26000000, 0);
        await expectPending(pending);
        await e1.query("commit");
        const second = await pending;
        expect(second.superseded).toBe(true);
        const row = await admin.query(
          `select * from public.forge_property_values
            where owner_id = $1 and property_id = 'p11'`,
          [OWNER],
        );
        expect(Number(row.rows[0].estimate_value_cents)).toBe(25000000);
        expect(Number(row.rows[0].address_revision)).toBe(1);
      } finally {
        await e1.end();
        await e2.end();
      }
    }, 30000);

    it("first clear vs pending first estimate: witness fences it", async () => {
      await admin.query(
        `truncate public.forge_property_values, public.forge_property_value_history`,
      );
      const c = await connect();
      const e = await connect();
      try {
        await c.query("begin");
        await c.query(`select set_config('test.uid', $1, false)`, [OWNER]);
        const cleared = await c.query(
          `select public.forge_property_value_clear_override('p12') as payload`,
        );
        expect(
          Number(cleared.rows[0].payload.records[0].address_revision),
        ).toBe(1);
        const pending = estimate(e, "p12", A, 25000000, 0);
        await expectPending(pending);
        await c.query("commit");
        const result = await pending;
        expect(result.superseded).toBe(true);
        const row = await admin.query(
          `select * from public.forge_property_values
            where owner_id = $1 and property_id = 'p12'`,
          [OWNER],
        );
        expect(row.rows[0].address).toBeNull();
        expect(row.rows[0].estimate_value_cents).toBeNull();
        expect(Number(row.rows[0].address_revision)).toBe(1);
      } finally {
        await c.end();
        await e.end();
      }
    }, 30000);

    it("independent property is not blocked by another property's lock", async () => {
      await admin.query(
        `truncate public.forge_property_values, public.forge_property_value_history`,
      );
      const m = await connect();
      const e = await connect();
      try {
        await m.query("begin");
        await manualSet(m, "p12", 35000000, B);
        const result = await Promise.race([
          estimate(e, "p13", A, 25000000, 0),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("blocked")), 5000),
          ),
        ]);
        expect(result.superseded).toBeUndefined();
        expect(result.address).toBe(A);
        await m.query("commit");
      } finally {
        await m.end();
        await e.end();
      }
    }, 30000);
  },
);
