// RentCast PR #995 post-merge fix-forward migration: applies
// 20270101120000 + 20270101180000 + 20270101190000 in PGlite
// (production apply order) and proves the correction-race fence
// (stale expected revision = history only, newer confirmed
// address/manual untouched, clear cannot revive the stale
// estimate) and the conflicting-clear group result (complete
// canonical group returned, conflict still excluded in the
// effective view; a manual-only conflict truly resolves).
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const sql = (name) =>
  readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const originalSql = sql("20270101120000_forge_rentcast_property_values.sql");
const fix994Sql = sql("20270101180000_forge_rentcast_property_values_fix994.sql");
const fix995Sql = sql("20270101190000_forge_rentcast_property_values_fix995.sql");

const OWNER = "11111111-1111-1111-1111-111111111111";
const A = "1 Main St, Orange, TX 77630";
const B = "22 Other St, Orange, TX 77630";
const DECKER = "1900 W Decker, Orange, TX 77630";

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

async function currentRow(propertyId) {
  const result = await db.query(
    `select * from public.forge_property_values
      where owner_id = $1 and property_id = $2`,
    [OWNER, propertyId],
  );
  return result.rows[0] ?? null;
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
      ('${OWNER}', 'u9', 'p9', 'No-address house', null, null, null, null),
      ('${OWNER}', 'ud', '1900-w-decker', 'Decker', '1900 W Decker', 'Orange', 'TX', '77630');
    create or replace function public.resolve_effective_owner_id(p_actor uuid default auth.uid())
    returns text language sql stable security definer
    set search_path = public set row_security = off as $$
      select coalesce(
        (select owner_id from public.workspace_members
         where member_user_id = p_actor and status = 'active' limit 1),
        p_actor::text
      );
    $$;
    create or replace function public.has_rental_permission(p_owner_id text, p_permission_key text)
    returns boolean language sql stable security definer
    set search_path = public set row_security = off as $$
      select p_owner_id = auth.uid()::text;
    $$;
  `);
  await db.exec(originalSql);
  await db.exec(fix994Sql);
  await db.exec(fix995Sql);
}, 60000);

afterAll(async () => {
  await db?.close();
});

describe("forge_rentcast_property_values fix995 migration", () => {
  it("stale correction is fenced: manual B stands, clear never revives A", async () => {
    // Refresh dispatched at revision 0 for correction A applies.
    const first = await recordEstimate("p9", A, 25000000, 0);
    expect(first.address).toBe(A);
    expect(Number(first.address_revision)).toBe(1);

    // A second refresh dispatched at revision 1; meanwhile the
    // user confirms manual $350k at correction B (revision 2).
    const manual = await asUser(
      OWNER,
      `select public.forge_property_value_set_override('p9', 35000000, $1, true) as payload`,
      [B],
    );
    expect(manual.rows[0].payload.address).toBe(B);
    expect(Number(manual.rows[0].payload.address_revision)).toBe(2);

    // The in-flight A response persists with the stale witness.
    const stale = await recordEstimate("p9", A, 25000000, 1);
    expect(stale.superseded).toBe(true);
    expect(stale.records).toHaveLength(1);
    expect(stale.records[0].address).toBe(B);
    expect(Number(stale.records[0].manual_value_cents)).toBe(35000000);

    const row = await currentRow("p9");
    expect(row.address).toBe(B);
    expect(row.manual_address).toBe(B);
    expect(Number(row.manual_value_cents)).toBe(35000000);
    expect(Number(row.address_revision)).toBe(2);

    // History kept the superseded A estimate provenance.
    const history = await db.query(
      `select count(*)::int as n from public.forge_property_value_history
        where owner_id = $1 and property_id = 'p9'
          and source = 'rentcast' and address = $2`,
      [OWNER, A],
    );
    expect(history.rows[0].n).toBe(2);

    // Clear: complete group back, current address stays B, the
    // A estimate is not effective at B.
    const cleared = await asUser(
      OWNER,
      `select public.forge_property_value_clear_override('p9') as payload`,
    );
    expect(cleared.rows[0].payload.records).toHaveLength(1);
    expect(cleared.rows[0].payload.records[0].address).toBe(B);
    expect(cleared.rows[0].payload.records[0].manual_value_cents).toBeNull();
    const view = await asUser(
      OWNER,
      `select * from public.forge_property_values_effective
        where owner_id = $1 and property_id = 'p9'`,
      [OWNER],
    );
    expect(view.rows[0].current_address).toBe(B);
    expect(view.rows[0].effective_value_cents).toBeNull();
    expect(view.rows[0].needs_refresh).toBe(true);
  });

  it("unfenced estimate persistence is refused", async () => {
    await expect(recordEstimate("p9", B, 25000000, null)).rejects.toThrow(
      /invalid property value estimate/,
    );
  });

  it("explicit new correction at the current revision applies", async () => {
    const row = await currentRow("p9");
    const applied = await recordEstimate(
      "p9", B, 26000000, Number(row.address_revision),
    );
    expect(applied.superseded).toBeUndefined();
    expect(applied.address).toBe(B);
    expect(applied.estimate_address).toBe(B);
    expect(Number(applied.estimate_value_cents)).toBe(26000000);
  });

  it("direct clear on conflicting alias estimates returns the whole group; view still excludes", async () => {
    await db.query(
      `insert into public.forge_property_values (
         owner_id, property_id, address, estimate_address,
         estimate_value_cents, estimate_source, estimate_retrieved_at,
         manual_value_cents, manual_address, manual_set_at, address_revision
       ) values
         ($1, '1900-w-decker', $2, $2, 10000000, 'rentcast', now(),
          15000000, $2, now(), 1),
         ($1, '1900-west-decker', $2, $2, 20000000, 'rentcast', now(),
          null, null, null, 1)`,
      [OWNER, DECKER],
    );
    const cleared = await asUser(
      OWNER,
      `select public.forge_property_value_clear_override('1900-w-decker') as payload`,
    );
    const records = cleared.rows[0].payload.records;
    expect(records).toHaveLength(2);
    expect(records.every((entry) => entry.manual_value_cents === null)).toBe(true);
    expect(
      records.map((entry) => Number(entry.estimate_value_cents)).sort(),
    ).toEqual([10000000, 20000000]);
    const view = await asUser(
      OWNER,
      `select * from public.forge_property_values_effective
        where owner_id = $1 and property_id = '1900-w-decker'`,
      [OWNER],
    );
    expect(view.rows[0].value_conflict).toBe(true);
    expect(view.rows[0].effective_value_cents).toBeNull();
  });

  it("clear that removes the only conflict resolves to the agreed estimate", async () => {
    await db.query(
      `update public.forge_property_values
          set estimate_value_cents = 10000000
        where owner_id = $1 and property_id = '1900-west-decker'`,
      [OWNER],
    );
    await db.query(
      `update public.forge_property_values
          set manual_value_cents = 15000000, manual_address = $2,
              manual_set_at = now()
        where owner_id = $1 and property_id = '1900-w-decker'`,
      [OWNER, DECKER],
    );
    const cleared = await asUser(
      OWNER,
      `select public.forge_property_value_clear_override('1900-west-decker') as payload`,
    );
    expect(cleared.rows[0].payload.records).toHaveLength(2);
    const view = await asUser(
      OWNER,
      `select * from public.forge_property_values_effective
        where owner_id = $1 and property_id = '1900-w-decker'`,
      [OWNER],
    );
    expect(view.rows[0].value_conflict).toBe(false);
    expect(Number(view.rows[0].effective_value_cents)).toBe(10000000);
  });
});
