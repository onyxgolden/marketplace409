// RentCast #994 fix-forward migration (file-only): applies
// 20270101120000 then the superseding 20270101180000 in PGlite --
// the real apply order whether or not the original ever ran --
// and proves: billing-scope quota aggregate across owners (49 ->
// one reservation -> 50, second owner refused, no increment),
// service-role-only provider RPCs (direct authenticated denial),
// explicit properties.manage write right in SQL (owner + staff
// pass, read-only/revoked/unrelated denied with no mutation),
// roster property + address binding, forged estimate date
// rejection, and seed/clamp from the superseded per-owner table.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const originalSql = readFileSync(
  new URL("../20270101120000_forge_rentcast_property_values.sql", import.meta.url),
  "utf8",
);
const fixSql = readFileSync(
  new URL("../20270101180000_forge_rentcast_property_values_fix994.sql", import.meta.url),
  "utf8",
);

const OWNER_A = "11111111-1111-1111-1111-111111111111";
const OWNER_B = "22222222-2222-2222-2222-222222222222";
const STAFF = "33333333-3333-3333-3333-333333333333";
const READ_ONLY = "44444444-4444-4444-4444-444444444444";
const REVOKED = "55555555-5555-5555-5555-555555555555";
const UNRELATED = "66666666-6666-6666-6666-666666666666";

let db;

async function asUser(uid, sql, params) {
  await db.query(`select set_config('test.uid', $1, false)`, [uid]);
  return db.query(sql, params);
}

async function counts() {
  const result = await db.query(
    `select (select count(*)::int from public.forge_property_values) as records,
            (select count(*)::int from public.forge_property_value_history) as history`,
  );
  return result.rows[0];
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
      status text not null,
      role text not null default 'read_only',
      permission_overrides jsonb not null default '{}'::jsonb
    );
    insert into public.workspace_members (owner_id, member_user_id, status, role) values
      ('${OWNER_A}', '${STAFF}', 'active', 'property_manager'),
      ('${OWNER_A}', '${READ_ONLY}', 'active', 'read_only'),
      ('${OWNER_A}', '${REVOKED}', 'revoked', 'property_manager');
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
      ('${OWNER_A}', 'u1', 'p1', 'Main St house', '1 Main St', 'Orange', 'TX', '77630'),
      ('${OWNER_A}', 'u2', 'p2', 'No-address house', null, null, null, null),
      ('${OWNER_B}', 'u3', 'pb', 'B house', '2 B St', 'Orange', 'TX', '77630');
    create or replace function public.resolve_effective_owner_id(p_actor uuid default auth.uid())
    returns text language sql stable security definer
    set search_path = public set row_security = off as $$
      select coalesce(
        (select owner_id from public.workspace_members
         where member_user_id = p_actor and status = 'active' limit 1),
        p_actor::text
      );
    $$;
    -- Faithful stub of 20261001070500 has_rental_permission for the
    -- properties.manage key (owner/co_owner full; override wins;
    -- property_manager/manager/marketing default; else denied).
    create or replace function public.has_rental_permission(p_owner_id text, p_permission_key text)
    returns boolean language plpgsql stable security definer
    set search_path = public set row_security = off as $$
    declare v_role text; v_overrides jsonb;
    begin
      if p_owner_id = auth.uid()::text then return true; end if;
      select wm.role, coalesce(wm.permission_overrides, '{}'::jsonb)
        into v_role, v_overrides
        from public.workspace_members wm
       where wm.owner_id = p_owner_id
         and wm.member_user_id = auth.uid()
         and coalesce(wm.status, 'active') = 'active';
      if v_role is null then return false; end if;
      if v_role = 'co_owner' then return true; end if;
      if v_overrides ? p_permission_key then
        return (v_overrides ->> p_permission_key) = 'true';
      end if;
      if p_permission_key = 'team.manage' then return false; end if;
      return case v_role
        when 'property_manager' then true
        when 'manager' then true
        when 'marketing' then p_permission_key in ('properties.manage', 'messages.send')
        when 'bookkeeper' then p_permission_key in ('payments.record', 'reports.view')
        when 'maintenance' then p_permission_key in ('maintenance.manage', 'messages.send')
        else false end;
    end;
    $$;
  `);
  await db.exec(originalSql);
  // Simulate the original having been applied and used by two
  // owners past the shared-key cap: 30 + 25 = 55 aggregate.
  await db.query(
    `insert into public.forge_rentcast_quota_months (owner_id, month, requests_used)
     values ($1, to_char(now() at time zone 'utc', 'YYYY-MM'), 30),
            ($2, to_char(now() at time zone 'utc', 'YYYY-MM'), 25)`,
    [OWNER_A, OWNER_B],
  );
  await db.exec(fixSql);
}, 60000);

afterAll(async () => {
  await db?.close();
});

describe("forge_rentcast_property_values fix994 migration", () => {
  it("seeds billing counter clamped at 50, keeps attribution, drops per-owner table", async () => {
    const billing = await db.query(
      `select billing_scope, requests_used
         from public.forge_rentcast_quota_billing_months`,
    );
    expect(billing.rows).toEqual([
      { billing_scope: "rentcast-api-key", requests_used: 50 },
    ]);
    const attribution = await db.query(
      `select owner_id, requests_used
         from public.forge_rentcast_quota_owner_months order by owner_id`,
    );
    expect(attribution.rows).toEqual([
      { owner_id: OWNER_A, requests_used: 30 },
      { owner_id: OWNER_B, requests_used: 25 },
    ]);
    const old = await db.query(
      `select to_regclass('public.forge_rentcast_quota_months') as old_table`,
    );
    expect(old.rows[0].old_table).toBeNull();
  });

  it("provider RPCs are service-role only; manual RPCs authenticated-only", async () => {
    const priv = await db.query(
      `select
        has_function_privilege('authenticated',
          'public.forge_rentcast_reserve_quota(text, uuid, text)', 'execute') as auth_reserve,
        has_function_privilege('service_role',
          'public.forge_rentcast_reserve_quota(text, uuid, text)', 'execute') as svc_reserve,
        has_function_privilege('authenticated',
          'public.forge_property_value_record_estimate(text, uuid, text, text, boolean, bigint, bigint, bigint, timestamptz, jsonb)',
          'execute') as auth_record,
        has_function_privilege('service_role',
          'public.forge_property_value_record_estimate(text, uuid, text, text, boolean, bigint, bigint, bigint, timestamptz, jsonb)',
          'execute') as svc_record,
        has_function_privilege('anon',
          'public.forge_property_value_set_override(text, bigint, text, boolean)',
          'execute') as anon_set,
        has_function_privilege('authenticated',
          'public.forge_property_value_set_override(text, bigint, text, boolean)',
          'execute') as auth_set,
        has_table_privilege('authenticated',
          'public.forge_rentcast_quota_billing_months', 'select') as auth_quota_select`,
    );
    expect(priv.rows[0]).toEqual({
      auth_reserve: false,
      svc_reserve: true,
      auth_record: false,
      svc_record: true,
      anon_set: false,
      auth_set: true,
      auth_quota_select: false,
    });
    // Direct authenticated execution is denied at the privilege
    // layer, not merely by application code.
    await db.exec(`set role authenticated`);
    try {
      await expect(
        asUser(
          OWNER_A,
          `select public.forge_property_value_record_estimate(
             $1, $2::uuid, 'p1', '1 Main St, Orange, TX 77630', false,
             99999900, null, null, now(), '{"price":999999}'::jsonb)`,
          [OWNER_A, OWNER_A],
        ),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        asUser(
          OWNER_A,
          `select public.forge_rentcast_reserve_quota($1, $2::uuid, 'p1')`,
          [OWNER_A, OWNER_A],
        ),
      ).rejects.toThrow(/permission denied/i);
    } finally {
      await db.exec(`reset role`);
    }
    expect(await counts()).toEqual({ records: 0, history: 0 });
  });

  it("quota: two owners competing at 49, aggregate max 50, no 51st", async () => {
    await db.query(
      `update public.forge_rentcast_quota_billing_months set requests_used = 49`,
    );
    await db.query(`delete from public.forge_rentcast_quota_owner_months`);
    const ok = await db.query(
      `select public.forge_rentcast_reserve_quota($1, $2::uuid, 'p1') as r`,
      [OWNER_A, OWNER_A],
    );
    expect(ok.rows[0].r).toMatchObject({ used: 50, remaining: 0, owner_used: 1 });
    // Owner B has used nothing this month and is still refused:
    // the counter is the shared key's, not per-owner.
    await expect(
      db.query(
        `select public.forge_rentcast_reserve_quota($1, $2::uuid, 'pb') as r`,
        [OWNER_B, OWNER_B],
      ),
    ).rejects.toThrow(/rentcast_quota_exceeded/);
    const after = await db.query(
      `select (select requests_used from public.forge_rentcast_quota_billing_months) as billing,
              (select count(*)::int from public.forge_rentcast_quota_owner_months
                where owner_id = $1) as b_attribution`,
      [OWNER_B],
    );
    expect(after.rows[0]).toEqual({ billing: 50, b_attribution: 0 });
  });

  it("quota reservation denies read-only/revoked/arbitrary before incrementing", async () => {
    await db.query(
      `update public.forge_rentcast_quota_billing_months set requests_used = 10`,
    );
    await expect(
      db.query(`select public.forge_rentcast_reserve_quota($1, $2::uuid, 'p1')`, [OWNER_A, READ_ONLY]),
    ).rejects.toThrow(/write permission required/);
    await expect(
      db.query(`select public.forge_rentcast_reserve_quota($1, $2::uuid, 'p1')`, [OWNER_A, REVOKED]),
    ).rejects.toThrow(/write permission required/);
    await expect(
      db.query(`select public.forge_rentcast_reserve_quota($1, $2::uuid, 'invented')`, [OWNER_A, OWNER_A]),
    ).rejects.toThrow(/not on this workspace/);
    const after = await db.query(
      `select requests_used from public.forge_rentcast_quota_billing_months`,
    );
    expect(after.rows[0].requests_used).toBe(10);
  });

  it("record estimate: owner/staff pass; forged actor/property/address/date denied, no mutation", async () => {
    const ok = await db.query(
      `select public.forge_property_value_record_estimate(
         $1, $2::uuid, 'p1', '1 Main St, Orange, TX 77630', false,
         25000000, 19500000, 30400000, now(), '{"price":250000}'::jsonb) as r`,
      [OWNER_A, STAFF],
    );
    expect(ok.rows[0].r).toMatchObject({
      property_id: "p1",
      estimate_value_cents: 25000000,
      estimate_source: "rentcast",
    });
    const before = await counts();
    const attempts = [
      // Read-only actor fabricating provenance through the service path.
      [OWNER_A, READ_ONLY, "p1", "1 Main St, Orange, TX 77630", false, 1, "now()"],
      // Revoked staff.
      [OWNER_A, REVOKED, "p1", "1 Main St, Orange, TX 77630", false, 1, "now()"],
      // Arbitrary property ID.
      [OWNER_A, OWNER_A, "invented", "9 Evil St, Orange, TX 77630", true, 1, "now()"],
      // Mismatched address for a real property.
      [OWNER_A, OWNER_A, "p1", "999 Other St, Houston, TX 77002", false, 1, "now()"],
      // Forged old retrieved date.
      [OWNER_A, OWNER_A, "p1", "1 Main St, Orange, TX 77630", false, 1, "now() - interval '90 days'"],
      // Negative value.
      [OWNER_A, OWNER_A, "p1", "1 Main St, Orange, TX 77630", false, -5, "now()"],
    ];
    for (const [owner, actor, property, address, correction, cents, when] of attempts) {
      await expect(
        db.query(
          `select public.forge_property_value_record_estimate(
             $1, $2::uuid, $3, $4, $5, $6, null, null, ${when}, null)`,
          [owner, actor, property, address, correction, cents],
        ),
      ).rejects.toThrow();
    }
    expect(await counts()).toEqual(before);
    const row = await db.query(
      `select estimate_value_cents from public.forge_property_values
        where owner_id = $1 and property_id = 'p1'`,
      [OWNER_A],
    );
    expect(row.rows[0].estimate_value_cents).toBe(25000000);
  });

  it("validated correction accepted only without canonical address", async () => {
    await expect(
      db.query(
        `select public.forge_property_value_record_estimate(
           $1, $2::uuid, 'p2', 'somewhere in Texas', true,
           10000000, null, null, now(), null)`,
        [OWNER_A, OWNER_A],
      ),
    ).rejects.toThrow(/full property address/);
    const ok = await db.query(
      `select public.forge_property_value_record_estimate(
         $1, $2::uuid, 'p2', '9 Pine St, Orange, TX 77630', true,
         10000000, null, null, now(), null) as r`,
      [OWNER_A, OWNER_A],
    );
    expect(ok.rows[0].r.address).toBe("9 Pine St, Orange, TX 77630");
    // Correction against a canonical property is rejected.
    await expect(
      db.query(
        `select public.forge_property_value_record_estimate(
           $1, $2::uuid, 'p1', '9 Pine St, Orange, TX 77630', true,
           10000000, null, null, now(), null)`,
        [OWNER_A, OWNER_A],
      ),
    ).rejects.toThrow(/does not match/);
  });

  it("manual override: write right + roster in SQL; explicit zero stored", async () => {
    // Owner sets, staff clears, estimate falls back.
    await asUser(OWNER_A, `select public.forge_property_value_set_override('p1', 30000000, null, false)`);
    let view = await db.query(
      `select effective_value_cents, effective_source
         from public.forge_property_values_effective
        where owner_id = $1 and property_id = 'p1'`,
      [OWNER_A],
    );
    expect(view.rows[0]).toMatchObject({
      effective_value_cents: 30000000,
      effective_source: "manual",
    });

    const before = await counts();
    // Read-only staff resolve to OWNER_A but lack the write right.
    // Revoked staff no longer resolve to OWNER_A at all, so p1 is
    // not on their (own) roster. Either way: denied, no mutation.
    for (const [actor, pattern] of [
      [READ_ONLY, /write permission required/],
      [REVOKED, /not on this workspace/],
    ]) {
      await expect(
        asUser(actor, `select public.forge_property_value_set_override('p1', 1, null, false)`),
      ).rejects.toThrow(pattern);
      await expect(
        asUser(actor, `select public.forge_property_value_clear_override('p1')`),
      ).rejects.toThrow(pattern);
    }
    // Unrelated actor: p1 is not on their roster.
    await expect(
      asUser(UNRELATED, `select public.forge_property_value_set_override('p1', 1, null, false)`),
    ).rejects.toThrow(/not on this workspace/);
    // Arbitrary ID and mismatched address for the owner.
    await expect(
      asUser(OWNER_A, `select public.forge_property_value_set_override('invented', 1, null, false)`),
    ).rejects.toThrow(/not on this workspace/);
    await expect(
      asUser(
        OWNER_A,
        `select public.forge_property_value_set_override('p1', 1, '999 Other St, Houston, TX 77002', false)`,
      ),
    ).rejects.toThrow(/does not match/);
    expect(await counts()).toEqual(before);
    view = await db.query(
      `select effective_value_cents from public.forge_property_values_effective
        where owner_id = $1 and property_id = 'p1'`,
      [OWNER_A],
    );
    expect(view.rows[0].effective_value_cents).toBe(30000000);

    await asUser(STAFF, `select public.forge_property_value_clear_override('p1')`);
    view = await db.query(
      `select effective_value_cents, effective_source
         from public.forge_property_values_effective
        where owner_id = $1 and property_id = 'p1'`,
      [OWNER_A],
    );
    expect(view.rows[0]).toMatchObject({
      effective_value_cents: 25000000,
      effective_source: "rentcast",
    });

    // Explicit zero is a real manual value and wins.
    await asUser(OWNER_A, `select public.forge_property_value_set_override('p1', 0, null, false)`);
    view = await db.query(
      `select effective_value_cents, effective_source, is_override
         from public.forge_property_values_effective
        where owner_id = $1 and property_id = 'p1'`,
      [OWNER_A],
    );
    expect(view.rows[0]).toMatchObject({
      effective_value_cents: 0,
      effective_source: "manual",
      is_override: true,
    });
  });
});

describe("forge_rentcast_property_values fix994 round 2 (P2-A/B)", () => {
  let db2;
  const A_ADDR = "1 Main St, Orange, TX 77630";
  const B_ADDR = "22 Other St, Orange, TX 77630";
  const C_ADDR = "33 Third St, Orange, TX 77630";
  const DECKER = "1900 W Decker, Orange, TX 77630";

  async function asUser2(uid, sql, params) {
    await db2.query(`select set_config('test.uid', $1, false)`, [uid]);
    return db2.query(sql, params);
  }
  async function viewRow(owner, propertyId) {
    const result = await db2.query(
      `select * from public.forge_property_values_effective
        where owner_id = $1 and property_id = $2`,
      [owner, propertyId],
    );
    return result.rows[0] ?? null;
  }
  async function quotaUsed() {
    const result = await db2.query(
      `select coalesce((select requests_used
                           from public.forge_rentcast_quota_billing_months
                          where month = to_char(now() at time zone 'utc', 'YYYY-MM')), 0)
              as used`,
    );
    return result.rows[0].used;
  }

  beforeAll(async () => {
    db2 = new PGlite();
    await db2.exec(`
      create role authenticated;
      create role anon;
      create role service_role;
      create schema auth;
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('test.uid', true), '')::uuid
      $$;
      create table public.workspace_members (
        owner_id text not null, member_user_id uuid not null,
        status text not null, role text not null default 'read_only',
        permission_overrides jsonb not null default '{}'::jsonb
      );
      create table public.rental_units (
        owner_id text not null, id text not null,
        property_id text not null, label text not null,
        address_street text, address_city text,
        address_state text, address_zip text,
        primary key (owner_id, id)
      );
      insert into public.rental_units
        (owner_id, id, property_id, label, address_street, address_city, address_state, address_zip)
      values
        ('${OWNER_A}', 'a1', 'p-noaddr', 'No-address house', null, null, null, null),
        ('${OWNER_A}', 'a2', 'p-canon', 'Canon house', '1 Main St', 'Orange', 'TX', '77630'),
        ('${OWNER_A}', 'a3', '1900-west-decker', 'Unit', '1900 W Decker', 'Orange', 'TX', '77630'),
        ('${OWNER_A}', 'a4', '1900-w-decker', 'Unit', '1900 W Decker', 'Orange', 'TX', '77630'),
        ('${OWNER_A}', 'a5', 'p-ambig', 'Unit', '1 Main St', 'Orange', 'TX', '77630'),
        ('${OWNER_A}', 'a6', 'p-ambig', 'Unit', '22 Other St', 'Orange', 'TX', '77630'),
        ('${OWNER_A}', 'a7', 'unassigned', '?', '9 Nowhere St', 'Orange', 'TX', '77630'),
        ('${OWNER_A}', 'a8', 'p-legacy', 'Legacy house', '1 Main St', 'Orange', 'TX', '77630'),
        ('${OWNER_A}', 'a9', 'p-legacy-manual', 'Legacy manual house', null, null, null, null),
        ('${OWNER_B}', 'b1', '1900-west-decker', 'Unit', '1900 W Decker', 'Orange', 'TX', '77630'),
        ('${OWNER_B}', 'b2', '1900-w-decker', 'Unit', '1900 W Decker', 'Orange', 'TX', '77630'),
        ('${OWNER_B}', 'b3', '605-dewitt', 'Dewitt house', '605 Dewitt', 'Orange', 'TX', '77630');
      create or replace function public.resolve_effective_owner_id(p_actor uuid default auth.uid())
      returns text language sql stable security definer
      set search_path = public set row_security = off as $$
        select p_actor::text;
      $$;
      create or replace function public.has_rental_permission(p_owner_id text, p_permission_key text)
      returns boolean language sql stable security definer
      set search_path = public set row_security = off as $$
        select p_owner_id = auth.uid()::text;
      $$;
    `);
    await db2.exec(originalSql);
    // Pre-fix (#994-era) rows: incompatible alias collision for
    // owner A, identical alias pair + lone alias for owner B,
    // a trustworthy legacy estimate, and a legacy estimate whose
    // shared address column a manual correction overwrote.
    await db2.query(
      `insert into public.forge_property_values
         (owner_id, property_id, address, estimate_value_cents,
          estimate_source, estimate_retrieved_at, manual_value_cents, manual_set_at)
       values
         ($1, '1900-west-decker', $3, 10000000, 'rentcast', now(), null, null),
         ($1, '1900-w-decker', $3, 12000000, 'rentcast', now(), null, null),
         ($2, '1900-west-decker', $3, 10000000, 'rentcast', now(), null, null),
         ($2, '1900-w-decker', $3, 10000000, 'rentcast', now(), null, null),
         ($2, '605-south-dewitt', '605 Dewitt, Orange, TX 77630',
          8000000, 'rentcast', now(), null, null),
         ($1, 'p-legacy', $4, 25000000, 'rentcast', now(), null, null),
         ($1, 'p-legacy-manual', $5, 25000000, 'rentcast', now(),
          35000000, now())`,
      [OWNER_A, OWNER_B, DECKER, A_ADDR, B_ADDR],
    );
    await db2.query(
      `insert into public.forge_property_value_history
         (owner_id, property_id, source, value_cents, retrieved_at)
       values ($1, 'p-legacy-manual', 'manual', 35000000, now())`,
      [OWNER_A],
    );
    await db2.exec(fixSql);
  }, 60000);

  afterAll(async () => {
    await db2?.close();
  });

  it("reconciles existing alias rows: identical collapse, lone alias renames, incompatible stays conflicted and excluded", async () => {
    const rows = await db2.query(
      `select owner_id, property_id, estimate_value_cents
         from public.forge_property_values
        where property_id like '1900%' or property_id like '605%'
        order by owner_id, property_id`,
    );
    expect(rows.rows).toEqual([
      { owner_id: OWNER_A, property_id: "1900-w-decker", estimate_value_cents: 12000000 },
      { owner_id: OWNER_A, property_id: "1900-west-decker", estimate_value_cents: 10000000 },
      { owner_id: OWNER_B, property_id: "1900-w-decker", estimate_value_cents: 10000000 },
      { owner_id: OWNER_B, property_id: "605-dewitt", estimate_value_cents: 8000000 },
    ]);
    const conflict = await viewRow(OWNER_A, "1900-w-decker");
    expect(conflict).toMatchObject({
      effective_value_cents: null, value_conflict: true,
    });
    const collapsed = await viewRow(OWNER_B, "1900-w-decker");
    expect(collapsed).toMatchObject({
      effective_value_cents: 10000000, value_conflict: false,
      estimate_address: DECKER,
    });
    const renamed = await viewRow(OWNER_B, "605-dewitt");
    expect(renamed).toMatchObject({ effective_value_cents: 8000000 });
  });

  it("legacy backfill is conservative: clean estimate trusted, manual-overwritten estimate unverified and excluded on clear", async () => {
    const legacy = await viewRow(OWNER_A, "p-legacy");
    expect(legacy).toMatchObject({
      effective_value_cents: 25000000, estimate_address: A_ADDR,
      needs_refresh: false,
    });
    const legacyManual = await viewRow(OWNER_A, "p-legacy-manual");
    expect(legacyManual).toMatchObject({
      effective_value_cents: 35000000, effective_source: "manual",
      estimate_address: null,
    });
    await asUser2(OWNER_A, `select public.forge_property_value_clear_override('p-legacy-manual')`);
    const cleared = await viewRow(OWNER_A, "p-legacy-manual");
    expect(cleared).toMatchObject({
      effective_value_cents: null, needs_refresh: true,
    });
  });

  it("P2-A: A estimate -> B manual -> clear does not revive; canonical change needs refresh", async () => {
    await db2.query(
      `select public.forge_property_value_record_estimate(
         $1, $2::uuid, 'p-noaddr', $3, true,
         25000000, null, null, now(), '{"price":250000}'::jsonb)`,
      [OWNER_A, OWNER_A, A_ADDR],
    );
    await asUser2(
      OWNER_A,
      `select public.forge_property_value_set_override('p-noaddr', 35000000, $1, true)`,
      [B_ADDR],
    );
    let row = await db2.query(
      `select address, estimate_address, manual_address
         from public.forge_property_values
        where owner_id = $1 and property_id = 'p-noaddr'`,
      [OWNER_A],
    );
    expect(row.rows[0]).toEqual({
      address: B_ADDR, estimate_address: A_ADDR, manual_address: B_ADDR,
    });
    expect(await viewRow(OWNER_A, "p-noaddr")).toMatchObject({
      effective_value_cents: 35000000, effective_source: "manual",
    });
    await asUser2(OWNER_A, `select public.forge_property_value_clear_override('p-noaddr')`);
    expect(await viewRow(OWNER_A, "p-noaddr")).toMatchObject({
      effective_value_cents: null, needs_refresh: true,
      estimate_address: A_ADDR, current_address: B_ADDR,
    });

    // Canonical address change: estimate at A, units move to C.
    await db2.query(
      `select public.forge_property_value_record_estimate(
         $1, $2::uuid, 'p-canon', $3, false,
         25000000, null, null, now(), null)`,
      [OWNER_A, OWNER_A, A_ADDR],
    );
    expect(await viewRow(OWNER_A, "p-canon")).toMatchObject({
      effective_value_cents: 25000000, needs_refresh: false,
    });
    await db2.query(
      `update public.rental_units set address_street = '33 Third St'
        where owner_id = $1 and property_id = 'p-canon'`,
      [OWNER_A],
    );
    expect(await viewRow(OWNER_A, "p-canon")).toMatchObject({
      effective_value_cents: null, needs_refresh: true,
      estimate_address: A_ADDR, current_address: C_ADDR,
    });
    // Recording the old-address estimate against the new
    // canonical address is refused at persistence.
    await expect(
      db2.query(
        `select public.forge_property_value_record_estimate(
           $1, $2::uuid, 'p-canon', $3, false,
           25000000, null, null, now(), null)`,
        [OWNER_A, OWNER_A, A_ADDR],
      ),
    ).rejects.toThrow(/does not match/);
    await db2.query(
      `select public.forge_property_value_record_estimate(
         $1, $2::uuid, 'p-canon', $3, false,
         26000000, null, null, now(), null)`,
      [OWNER_A, OWNER_A, C_ADDR],
    );
    expect(await viewRow(OWNER_A, "p-canon")).toMatchObject({
      effective_value_cents: 26000000, estimate_address: C_ADDR,
      needs_refresh: false,
    });
  });

  it("concurrent-edit orders (manual-B/clear and clear/manual-B) never expose the A estimate at B", async () => {
    for (const order of ["manual-then-clear", "clear-then-manual"]) {
      await db2.query(
        `update public.forge_property_values
            set address = $2, estimate_address = $2,
                manual_value_cents = null, manual_set_at = null,
                manual_address = null
          where owner_id = $1 and property_id = 'p-noaddr'`,
        [OWNER_A, A_ADDR],
      );
      if (order === "manual-then-clear") {
        await asUser2(OWNER_A, `select public.forge_property_value_set_override('p-noaddr', 35000000, $1, true)`, [B_ADDR]);
        await asUser2(OWNER_A, `select public.forge_property_value_clear_override('p-noaddr')`);
        expect(await viewRow(OWNER_A, "p-noaddr")).toMatchObject({
          effective_value_cents: null, needs_refresh: true,
        });
      } else {
        await asUser2(OWNER_A, `select public.forge_property_value_clear_override('p-noaddr')`);
        await asUser2(OWNER_A, `select public.forge_property_value_set_override('p-noaddr', 35000000, $1, true)`, [B_ADDR]);
        expect(await viewRow(OWNER_A, "p-noaddr")).toMatchObject({
          effective_value_cents: 35000000, effective_source: "manual",
          estimate_address: A_ADDR,
        });
      }
    }
    // Row locks serialize the write RPCs on the property group.
    const src = await db2.query(
      `select pg_get_functiondef(oid) as def from pg_proc
        where proname in ('forge_property_value_set_override',
                          'forge_property_value_clear_override',
                          'forge_property_value_record_estimate')`,
    );
    for (const { def } of src.rows) expect(def).toMatch(/for update/i);
  });

  it("P2-B: manual via alias resolves the collision to one canonical row, provenance archived", async () => {
    await asUser2(
      OWNER_A,
      `select public.forge_property_value_set_override('1900-west-decker', 11000000, null, false)`,
    );
    const rows = await db2.query(
      `select property_id, manual_value_cents, manual_address, estimate_value_cents
         from public.forge_property_values
        where owner_id = $1 and property_id like '1900%'`,
      [OWNER_A],
    );
    expect(rows.rows).toEqual([
      {
        property_id: "1900-w-decker", manual_value_cents: 11000000,
        manual_address: DECKER, estimate_value_cents: null,
      },
    ]);
    expect(await viewRow(OWNER_A, "1900-w-decker")).toMatchObject({
      effective_value_cents: 11000000, value_conflict: false,
    });
    const archived = await db2.query(
      `select value_cents, address from public.forge_property_value_history
        where owner_id = $1 and property_id = '1900-w-decker'
          and source = 'rentcast' and value_cents = 10000000`,
      [OWNER_A],
    );
    expect(archived.rows).toEqual([{ value_cents: 10000000, address: DECKER }]);
    // Clear by alias clears the one override; no estimate revives
    // from the archived collision.
    await asUser2(OWNER_A, `select public.forge_property_value_clear_override('1900-west-decker')`);
    expect(await viewRow(OWNER_A, "1900-w-decker")).toMatchObject({
      effective_value_cents: null, value_conflict: false,
    });
  });

  it("P2-B: direct RPCs reject unassigned/missing in SQL before quota, despite an unassigned unit row", async () => {
    const before = await quotaUsed();
    await expect(
      db2.query(`select public.forge_rentcast_reserve_quota($1, $2::uuid, 'unassigned')`, [OWNER_A, OWNER_A]),
    ).rejects.toThrow(/not on this workspace/);
    await expect(
      db2.query(
        `select public.forge_property_value_record_estimate(
           $1, $2::uuid, 'unassigned', $3, true, 100, null, null, now(), null)`,
        [OWNER_A, OWNER_A, B_ADDR],
      ),
    ).rejects.toThrow(/not on this workspace/);
    await expect(
      asUser2(OWNER_A, `select public.forge_property_value_set_override('unassigned', 100, null, false)`),
    ).rejects.toThrow(/not on this workspace/);
    await expect(
      asUser2(OWNER_A, `select public.forge_property_value_clear_override('unassigned')`),
    ).rejects.toThrow(/not on this workspace/);
    await expect(
      asUser2(OWNER_A, `select public.forge_property_value_set_override('  ', 100, null, false)`),
    ).rejects.toThrow(/not on this workspace/);
    expect(await quotaUsed()).toBe(before);
    const rows = await db2.query(
      `select count(*)::int as n from public.forge_property_values
        where property_id = 'unassigned'`,
    );
    expect(rows.rows[0].n).toBe(0);
  });

  it("P2-B: competing unit addresses (equal labels) refuse quota/provider; confirmed manual counts", async () => {
    const state = await db2.query(
      `select public.forge_property_value_canonical_address($1, 'p-ambig') as canonical,
              public.forge_property_value_address_ambiguous($1, 'p-ambig') as ambiguous`,
      [OWNER_A],
    );
    expect(state.rows[0]).toEqual({ canonical: null, ambiguous: true });
    const before = await quotaUsed();
    await expect(
      db2.query(`select public.forge_rentcast_reserve_quota($1, $2::uuid, 'p-ambig')`, [OWNER_A, OWNER_A]),
    ).rejects.toThrow(/different addresses/);
    await expect(
      db2.query(
        `select public.forge_property_value_record_estimate(
           $1, $2::uuid, 'p-ambig', $3, true, 100, null, null, now(), null)`,
        [OWNER_A, OWNER_A, A_ADDR],
      ),
    ).rejects.toThrow(/different addresses/);
    expect(await quotaUsed()).toBe(before);
    await expect(
      asUser2(OWNER_A, `select public.forge_property_value_set_override('p-ambig', 10000000, null, false)`),
    ).rejects.toThrow(/different addresses/);
    await expect(
      asUser2(
        OWNER_A,
        `select public.forge_property_value_set_override('p-ambig', 10000000, $1, true)`,
        [C_ADDR],
      ),
    ).rejects.toThrow(/does not match any address/);
    await asUser2(
      OWNER_A,
      `select public.forge_property_value_set_override('p-ambig', 10000000, $1, true)`,
      [B_ADDR],
    );
    expect(await viewRow(OWNER_A, "p-ambig")).toMatchObject({
      effective_value_cents: 10000000, effective_source: "manual",
      address_ambiguous: true, manual_address: B_ADDR,
    });
  });

  it("authenticated view reads are owner-scoped; unit-address helper self-scopes", async () => {
    await db2.exec(`set role authenticated`);
    try {
      const mine = await asUser2(
        OWNER_B,
        `select property_id from public.forge_property_values_effective
          order by property_id`,
      );
      expect(mine.rows.map((row) => row.property_id)).toEqual([
        "1900-w-decker", "605-dewitt",
      ]);
      const other = await asUser2(
        OWNER_B,
        `select * from public.forge_property_value_unit_addresses($1, 'p-ambig')`,
        [OWNER_A],
      );
      expect(other.rows).toHaveLength(0);
    } finally {
      await db2.exec(`reset role`);
    }
  });
});
