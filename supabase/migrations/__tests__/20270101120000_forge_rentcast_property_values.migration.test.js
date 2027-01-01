// SUPERSEDED by 20270101180000 (see its header + test for the
// final contract: billing-scope quota, service-role provider
// RPCs, write-right/roster/address checks). This file still
// proves the original migration in isolation, including the
// per-owner quota behavior the fix-forward replaces; it does not
// describe the shipped contract on its own.
//
// RentCast property values migration (file-only): installs the
// SQL in PGlite with the real resolve_effective_owner_id contract
// and proves the quota hard stop (49->50 passes, 51st refused, no
// increment), manual-override-wins in the effective view, clear
// fallback to the estimate, and owner isolation. Concurrent
// reservation safety rests on the single atomic upsert
// (insert ... on conflict do update ... where requests_used < 50)
// plus the JS AtomicQuotaCounter race test; PGlite is
// single-connection so true parallel transactions cannot run here.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const migrationSql = readFileSync(
  new URL("../20270101120000_forge_rentcast_property_values.sql", import.meta.url),
  "utf8",
);

const OWNER = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";

let db;

async function asUser(uid, sql, params) {
  await db.query(`select set_config('test.uid', $1, false)`, [uid]);
  return db.query(sql, params);
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    create role authenticated;
    create role anon;
    create role service_role;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('test.uid', true), '')::uuid
    $$;
    create table public.workspace_members (
      owner_id text not null,
      member_user_id uuid not null,
      status text not null
    );
    create or replace function public.resolve_effective_owner_id(p_actor uuid default auth.uid())
    returns text language sql stable security definer
    set search_path = public set row_security = off as $$
      select coalesce(
        (select owner_id from public.workspace_members
         where member_user_id = p_actor and status = 'active' limit 1),
        p_actor::text
      );
    $$;
  `);
  await db.exec(migrationSql);
}, 60000);

afterAll(async () => {
  await db?.close();
});

describe("forge_rentcast_property_values migration", () => {
  it("quota: 49 -> 50 passes, 51st refused without incrementing", async () => {
    await db.query(
      `insert into public.forge_rentcast_quota_months (owner_id, month, requests_used)
       values ($1, to_char(now() at time zone 'utc', 'YYYY-MM'), 49)`,
      [OWNER],
    );
    const ok = await asUser(OWNER, `select public.forge_rentcast_reserve_quota() as r`);
    expect(ok.rows[0].r).toMatchObject({ used: 50, remaining: 0 });
    await expect(
      asUser(OWNER, `select public.forge_rentcast_reserve_quota() as r`),
    ).rejects.toThrow(/rentcast_quota_exceeded/);
    const after = await db.query(
      `select requests_used from public.forge_rentcast_quota_months where owner_id = $1`,
      [OWNER],
    );
    expect(after.rows[0].requests_used).toBe(50);
  });

  it("quota is per owner: another owner still reserves", async () => {
    const ok = await asUser(OTHER, `select public.forge_rentcast_reserve_quota() as r`);
    expect(ok.rows[0].r).toMatchObject({ used: 1, remaining: 49 });
  });

  it("estimate caches provenance; manual override wins; clear falls back", async () => {
    await asUser(
      OWNER,
      `select public.forge_property_value_record_estimate(
         'p1', '1 Main St, Orange, TX 77630', 25000000, 19500000, 30400000,
         '2027-01-10T00:00:00Z', '{"price":250000}'::jsonb)`,
    );
    let view = await db.query(
      `select * from public.forge_property_values_effective
        where owner_id = $1 and property_id = 'p1'`,
      [OWNER],
    );
    expect(view.rows[0]).toMatchObject({
      effective_value_cents: 25000000,
      effective_source: "rentcast",
      is_override: false,
    });

    await asUser(
      OWNER,
      `select public.forge_property_value_set_override('p1', 30000000, null)`,
    );
    view = await db.query(
      `select * from public.forge_property_values_effective
        where owner_id = $1 and property_id = 'p1'`,
      [OWNER],
    );
    expect(view.rows[0]).toMatchObject({
      effective_value_cents: 30000000,
      effective_source: "manual",
      is_override: true,
    });

    // One shared record per property, history appended.
    const counts = await db.query(
      `select (select count(*)::int from public.forge_property_values
                where owner_id = $1 and property_id = 'p1') as records,
              (select count(*)::int from public.forge_property_value_history
                where owner_id = $1 and property_id = 'p1') as history`,
      [OWNER],
    );
    expect(counts.rows[0]).toEqual({ records: 1, history: 2 });

    await asUser(OWNER, `select public.forge_property_value_clear_override('p1')`);
    view = await db.query(
      `select * from public.forge_property_values_effective
        where owner_id = $1 and property_id = 'p1'`,
      [OWNER],
    );
    expect(view.rows[0]).toMatchObject({
      effective_value_cents: 25000000,
      effective_source: "rentcast",
      is_override: false,
    });
  });

  it("anon cannot execute the RPCs; unauthenticated reservation refuses", async () => {
    const priv = await db.query(
      `select has_function_privilege('anon', 'public.forge_rentcast_reserve_quota()', 'execute') as anon_can,
              has_function_privilege('authenticated', 'public.forge_rentcast_reserve_quota()', 'execute') as auth_can`,
    );
    expect(priv.rows[0]).toEqual({ anon_can: false, auth_can: true });
    await expect(
      asUser("", `select public.forge_rentcast_reserve_quota() as r`),
    ).rejects.toThrow(/authenticated/i);
  });

  it("invalid estimate (range inverted) refuses", async () => {
    await expect(
      asUser(
        OWNER,
        `select public.forge_property_value_record_estimate(
           'p2', '2 Main St', 100, 200, 100, now(), null)`,
      ),
    ).rejects.toThrow(/invalid property value estimate/);
  });
});
