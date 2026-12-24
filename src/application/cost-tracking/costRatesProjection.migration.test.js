// FORGE Cost Tracking -- rate tables + remaining work + pinned projections
// migration proof against real PostgreSQL (PGlite). Applies the SHIPPED
// migrations read from disk (codes, transactions/budgets, commitments,
// then rates/projection) and proves:
//   - effective-dated versions: unique company+date, rates hang off a
//     version, duplicate craft/type+operated/material refused, equipment
//     needs a priced tier, negatives refused;
//   - composite FKs: cross-owner table/project/code/package/remaining
//     references rejected; delete RESTRICT where history pins pricing
//     (table <- remaining/projection, remaining <- projection, project/
//     code/package <- remaining), CASCADE where a parent owns its lines
//     (table -> rates, remaining -> lines);
//   - projection pin: snapshot columns store independently of later rate
//     edits; rate-table source requires a table, manual may stand alone;
//   - RLS: owner + co-owner see rows, stranger sees/writes nothing, anon
//     has no access at all.
// Roles, auth.uid(), workspace_members, has_workspace_access(), and the
// forge_projects / forge_work_packages tables (composite PK shape verified
// against the live schema) are stubbed; everything under test is shipped SQL.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const HERE = dirname(fileURLToPath(import.meta.url));
const it60 = (name, fn) => it(name, fn, 60000);
const OWNER_A = "11111111-1111-4111-8111-111111111111";
const OWNER_B = "22222222-2222-4222-8222-222222222222";
const CO_OWNER = "33333333-3333-4333-8333-333333333333";

const PREREQ_SQL = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin;
  create schema auth;
  create or replace function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('app.test_uid', true), '')::uuid
  $$;
  create table workspace_members (
    owner_id text not null,
    member_user_id uuid not null,
    status text not null,
    role text not null
  );
  create or replace function public.has_workspace_access(p_owner_id text)
  returns boolean language sql stable security definer
  set search_path = public set row_security = off as $$
    select p_owner_id = auth.uid()::text
      or exists (
        select 1 from workspace_members
        where owner_id = p_owner_id
          and member_user_id = auth.uid()
          and status = 'active'
          and role = 'co_owner'
      );
  $$;
  revoke all on function public.has_workspace_access(text) from public;
  grant execute on function public.has_workspace_access(text) to authenticated;
  insert into workspace_members values ('${OWNER_A}', '${CO_OWNER}', 'active', 'co_owner');
  create table forge_projects (
    owner_id text not null, id text not null, name text,
    primary key (owner_id, id)
  );
  create table forge_work_packages (
    owner_id text not null, id text not null, code text, title text,
    primary key (owner_id, id)
  );
  alter table forge_projects enable row level security;
  alter table forge_projects force row level security;
  alter table forge_work_packages enable row level security;
  alter table forge_work_packages force row level security;
  grant select, insert, update, delete on forge_projects to authenticated;
  grant select, insert, update, delete on forge_work_packages to authenticated;
  create policy forge_projects_test_all on forge_projects for all to authenticated
    using (has_workspace_access(owner_id)) with check (has_workspace_access(owner_id));
  create policy forge_work_packages_test_all on forge_work_packages for all to authenticated
    using (has_workspace_access(owner_id)) with check (has_workspace_access(owner_id));
`;

function migrationSql(file) {
  return readFileSync(join(HERE, "..", "..", "..", "supabase", "migrations", file), "utf8");
}


let db;
beforeEach(async () => {
  db = new PGlite();
  await db.exec(PREREQ_SQL);
  await db.exec(migrationSql("20261224120000_forge_cost_codes.sql"));
  await db.exec(migrationSql("20261224130000_forge_cost_transactions_budgets.sql"));
  await db.exec(migrationSql("20261224140000_forge_cost_commitments.sql"));
  await db.exec(migrationSql("20261224150000_forge_cost_rates_projection.sql"));
  for (const owner of [OWNER_A, OWNER_B]) {
    await asUser(owner, `insert into forge_projects values ('${owner}', 'p1', 'Project 1')`);
    await asUser(owner, `insert into forge_work_packages values ('${owner}', 'wp1', 'WP-1', 'Package 1')`);
    await asUser(owner, `insert into cost_codes (owner_id, id, code, name) values ('${owner}', 'cc1', '01', 'General')`);
    await asUser(owner, `insert into cost_rate_tables (owner_id, id, company_name, name, effective_date)
      values ('${owner}', 'rt1', 'ETS', '2027 rates', '2027-01-01')`);
  }
}, 60000);
afterEach(async () => {
  await db.close();
}, 60000);

async function asUser(uid, sql) {
  await db.exec(`set role authenticated; select set_config('app.test_uid', '${uid}', false);`);
  try {
    return await db.query(sql);
  } finally {
    await db.exec(`reset role; select set_config('app.test_uid', '', false);`);
  }
}

const insertManpower = (owner, id, patch = {}) => {
  const row = { table: "rt1", craft: "Pipefitter", st: 80, ...patch };
  return `insert into cost_manpower_rates (owner_id, id, rate_table_id, craft, st_rate, per_diem_per_day)
    values ('${owner}', '${id}', '${row.table}', '${row.craft}', ${row.st}, 100)`;
};
const insertEquipment = (owner, id, patch = {}) => {
  const row = { table: "rt1", type: "50-ton crane", operated: true, daily: 1000, weekly: 4000, ...patch };
  const sqlNum = (v) => (v === null ? "null" : v);
  return `insert into cost_equipment_rates
    (owner_id, id, rate_table_id, equipment_type, operated, daily_rate, weekly_rate, monthly_rate,
     min_rental_days, delivery_cost, pickup_cost, unload_cost, reload_cost,
     fuel_type, fuel_burn_gph, fuel_price_per_gal, operator_craft)
    values ('${owner}', '${id}', '${row.table}', '${row.type}', ${row.operated},
            ${sqlNum(row.daily)}, ${sqlNum(row.weekly)}, 12000, 0, 500, 500, 300, 300,
            'Diesel', 5, 4, 'Crane operator')`;
};
const insertRemaining = (owner, id, patch = {}) => {
  const row = { project: "p1", code: "cc1", wp: null, table: "rt1", override: null, ...patch };
  const sqlValue = (v) => (v === null ? "null" : `'${v}'`);
  const sqlNum = (v) => (v === null ? "null" : v);
  return `insert into cost_remaining_work
    (owner_id, id, project_id, cost_code_id, work_package_id, rate_table_id, company_name,
     as_of_date, etc_override_amount)
    values ('${owner}', '${id}', '${row.project}', '${row.code}', ${sqlValue(row.wp)},
            ${sqlValue(row.table)}, 'ETS', '2026-12-24', ${sqlNum(row.override)})`;
};
const insertProjection = (owner, id, patch = {}) => {
  const row = { remaining: "rw1", table: "rt1", source: "rate_table", etc: 12345.67, ...patch };
  const sqlValue = (v) => (v === null ? "null" : `'${v}'`);
  return `insert into cost_projections
    (owner_id, id, remaining_work_id, rate_table_id, rate_table_company, rate_table_name,
     rate_table_effective_date, as_of_date, etc_amount, etc_source, breakdown, rate_snapshot)
    values ('${owner}', '${id}', '${row.remaining}', ${sqlValue(row.table)}, 'ETS', '2027 rates',
            '2027-01-01', '2026-12-24', ${row.etc}, '${row.source}',
            '{"manpowerTotal": 8000}'::jsonb, '{"st_rate": 80}'::jsonb)`;
};

describe("cost rates + projection migration", () => {
  it60("records a version with manpower/equipment/material rates", async () => {
    await asUser(OWNER_A, insertManpower(OWNER_A, "m1"));
    await asUser(OWNER_A, insertEquipment(OWNER_A, "e1"));
    await asUser(OWNER_A, insertEquipment(OWNER_A, "e2", { operated: false }));
    await asUser(OWNER_A, `insert into cost_material_rates
      (owner_id, id, rate_table_id, material_name, unit_price, markup_pct, tax_pct, freight_per_unit)
      values ('${OWNER_A}', 'mat1', 'rt1', '6in pipe', 10, 10, 10, 1)`);
    const { rows } = await asUser(OWNER_A,
      "select (select count(*)::int from cost_manpower_rates) as m,"
      + " (select count(*)::int from cost_equipment_rates) as e,"
      + " (select count(*)::int from cost_material_rates) as mat");
    expect(rows[0]).toMatchObject({ m: 1, e: 2, mat: 1 });
  });

  it60("one version per company + effective date; a new date is a new version", async () => {
    await expect(asUser(OWNER_A, `insert into cost_rate_tables
      (owner_id, id, company_name, name, effective_date)
      values ('${OWNER_A}', 'rt_dup', 'ETS', 'again', '2027-01-01')`)).rejects.toThrow();
    await asUser(OWNER_A, `insert into cost_rate_tables
      (owner_id, id, company_name, name, effective_date)
      values ('${OWNER_A}', 'rt2026', 'ETS', '2026 rates', '2026-01-01')`);
    // Same company+date under another owner is fine.
    const { rows } = await asUser(OWNER_B, "select count(*)::int as n from cost_rate_tables");
    expect(rows[0].n).toBe(1);
  });

  it60("duplicate craft / type+operated / material and bad figures refused (negative controls)", async () => {
    await asUser(OWNER_A, insertManpower(OWNER_A, "m1"));
    await expect(asUser(OWNER_A, insertManpower(OWNER_A, "m2"))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertManpower(OWNER_A, "m3", { craft: "Welder", st: -1 }))).rejects.toThrow();
    await asUser(OWNER_A, insertEquipment(OWNER_A, "e1"));
    await expect(asUser(OWNER_A, insertEquipment(OWNER_A, "e2"))).rejects.toThrow();
    // No priced tier at all is refused.
    await expect(asUser(OWNER_A, `insert into cost_equipment_rates
      (owner_id, id, rate_table_id, equipment_type, operated)
      values ('${OWNER_A}', 'e3', 'rt1', 'Forklift', false)`)).rejects.toThrow();
    await expect(asUser(OWNER_A, `insert into cost_material_rates
      (owner_id, id, rate_table_id, material_name, unit_price)
      values ('${OWNER_A}', 'mat1', 'rt1', 'Pipe', -5)`)).rejects.toThrow();
    await expect(asUser(OWNER_A, `insert into cost_rate_tables
      (owner_id, id, company_name, name, effective_date)
      values ('${OWNER_A}', 'rt_blank', '  ', 'x', '2027-06-01')`)).rejects.toThrow();
  });

  it60("remaining work + lines + pinned projection; snapshot survives a rate edit", async () => {
    await asUser(OWNER_A, insertManpower(OWNER_A, "m1"));
    await asUser(OWNER_A, insertRemaining(OWNER_A, "rw1", { wp: "wp1" }));
    await asUser(OWNER_A, `insert into cost_remaining_manpower
      (owner_id, id, remaining_work_id, craft, st_hours, ot_hours, per_diem_days)
      values ('${OWNER_A}', 'rm1', 'rw1', 'Pipefitter', 100, 20, 15)`);
    await asUser(OWNER_A, `insert into cost_remaining_equipment
      (owner_id, id, remaining_work_id, equipment_type, operated, units, planned_rental_days,
       operating_hours_per_unit, operator_in_manpower)
      values ('${OWNER_A}', 're1', 'rw1', '50-ton crane', true, 2, 6, 40, false)`);
    await asUser(OWNER_A, `insert into cost_remaining_material
      (owner_id, id, remaining_work_id, material_name, quantity)
      values ('${OWNER_A}', 'rmat1', 'rw1', '6in pipe', 100)`);
    await asUser(OWNER_A, insertProjection(OWNER_A, "proj1"));
    // Edit the live rate hard; the pinned snapshot must not move.
    await asUser(OWNER_A, "update cost_manpower_rates set st_rate = 200 where id = 'm1'");
    const { rows } = await asUser(OWNER_A,
      "select etc_amount::float as etc, etc_source, rate_table_company,"
      + " rate_table_effective_date::text as eff, breakdown, rate_snapshot"
      + " from cost_projections where id = 'proj1'");
    expect(rows[0].etc).toBe(12345.67);
    expect(rows[0]).toMatchObject({ etc_source: "rate_table", rate_table_company: "ETS", eff: "2027-01-01" });
    expect(rows[0].rate_snapshot).toMatchObject({ st_rate: 80 });
  });

  it60("manual override projection may stand alone; rate-table source requires a table", async () => {
    await asUser(OWNER_A, insertRemaining(OWNER_A, "rw1", { table: null, override: 5000 }));
    await asUser(OWNER_A, insertProjection(OWNER_A, "proj_manual", {
      table: null, source: "manual_override", etc: 5000,
    }));
    await expect(asUser(OWNER_A, insertProjection(OWNER_A, "proj_bad", {
      table: null, source: "rate_table",
    }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertProjection(OWNER_A, "proj_bad2", {
      source: "guess",
    }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertRemaining(OWNER_A, "rw_bad", { override: -1 }))).rejects.toThrow();
  });

  it60("composite FKs reject cross-owner references (negative controls)", async () => {
    await asUser(OWNER_B, `insert into cost_rate_tables
      (owner_id, id, company_name, name, effective_date)
      values ('${OWNER_B}', 'rt_only_b', 'Acme', 'B rates', '2027-01-01')`);
    await asUser(OWNER_B, `insert into forge_projects values ('${OWNER_B}', 'p_only_b', 'B only')`);
    await asUser(OWNER_B, insertRemaining(OWNER_B, "rw_only_b"));
    await expect(asUser(OWNER_A, insertManpower(OWNER_A, "m1", { table: "rt_only_b" }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertRemaining(OWNER_A, "rw1", { table: "rt_only_b" }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertRemaining(OWNER_A, "rw1", { project: "p_only_b" }))).rejects.toThrow();
    await asUser(OWNER_A, insertRemaining(OWNER_A, "rw1"));
    await expect(asUser(OWNER_A, `insert into cost_remaining_manpower
      (owner_id, id, remaining_work_id, craft, st_hours)
      values ('${OWNER_A}', 'rm1', 'rw_only_b', 'Pipefitter', 10)`)).rejects.toThrow();
    await expect(asUser(OWNER_A, insertProjection(OWNER_A, "proj1", { remaining: "rw_only_b" }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertProjection(OWNER_A, "proj1", { table: "rt_only_b" }))).rejects.toThrow();
  });

  it60("delete rules: RESTRICT where history pins, CASCADE where parent owns lines", async () => {
    await asUser(OWNER_A, insertManpower(OWNER_A, "m1"));
    await asUser(OWNER_A, insertRemaining(OWNER_A, "rw1", { wp: "wp1" }));
    await asUser(OWNER_A, `insert into cost_remaining_manpower
      (owner_id, id, remaining_work_id, craft, st_hours)
      values ('${OWNER_A}', 'rm1', 'rw1', 'Pipefitter', 10)`);
    await asUser(OWNER_A, insertProjection(OWNER_A, "proj1"));
    // Pinned: table and remaining work cannot vanish under the projection.
    await expect(asUser(OWNER_A, "delete from cost_rate_tables where id = 'rt1'")).rejects.toThrow();
    await expect(asUser(OWNER_A, "delete from cost_remaining_work where id = 'rw1'")).rejects.toThrow();
    await expect(asUser(OWNER_A, "delete from forge_projects where id = 'p1'")).rejects.toThrow();
    await expect(asUser(OWNER_A, "delete from cost_codes where id = 'cc1'")).rejects.toThrow();
    await expect(asUser(OWNER_A, "delete from forge_work_packages where id = 'wp1'")).rejects.toThrow();
    // Delete projection, then remaining (lines cascade), then table (rates cascade).
    await asUser(OWNER_A, "delete from cost_projections where id = 'proj1'");
    await asUser(OWNER_A, "delete from cost_remaining_work where id = 'rw1'");
    const lines = await asUser(OWNER_A, "select count(*)::int as n from cost_remaining_manpower");
    expect(lines.rows[0].n).toBe(0);
    await asUser(OWNER_A, "delete from cost_rate_tables where id = 'rt1'");
    const rates = await asUser(OWNER_A, "select count(*)::int as n from cost_manpower_rates");
    expect(rates.rows[0].n).toBe(0);
  });

  it60("RLS: owner and co-owner see rows, stranger sees and writes nothing", async () => {
    await asUser(OWNER_A, insertManpower(OWNER_A, "m1"));
    await asUser(OWNER_A, insertRemaining(OWNER_A, "rw1"));
    await asUser(OWNER_A, insertProjection(OWNER_A, "proj1"));
    for (const table of ["cost_rate_tables", "cost_manpower_rates", "cost_remaining_work", "cost_projections"]) {
      expect((await asUser(OWNER_A, `select * from ${table}`)).rows.length).toBeGreaterThan(0);
      expect((await asUser(CO_OWNER, `select * from ${table}`)).rows.length).toBeGreaterThan(0);
    }
    // Stranger sees only their own seeded table, none of A's rates/work/projections.
    expect((await asUser(OWNER_B, "select * from cost_manpower_rates")).rows).toHaveLength(0);
    expect((await asUser(OWNER_B, "select * from cost_remaining_work")).rows).toHaveLength(0);
    expect((await asUser(OWNER_B, "select * from cost_projections")).rows).toHaveLength(0);
    await expect(asUser(OWNER_B, insertManpower(OWNER_A, "evil", { craft: "Welder" }))).rejects.toThrow();
    await asUser(OWNER_B, "update cost_manpower_rates set st_rate = 1");
    const { rows } = await asUser(OWNER_A, "select st_rate::float as st from cost_manpower_rates where id = 'm1'");
    expect(rows[0].st).toBe(80);
  });

  it60("anon has no access to rate/projection tables", async () => {
    await db.exec("set role anon;");
    try {
      for (const table of [
        "cost_rate_tables", "cost_manpower_rates", "cost_equipment_rates",
        "cost_material_rates", "cost_remaining_work", "cost_remaining_manpower",
        "cost_remaining_equipment", "cost_remaining_material", "cost_projections",
      ]) {
        await expect(db.query(`select * from ${table}`)).rejects.toThrow();
      }
      await expect(db.query(insertManpower(OWNER_A, "evil"))).rejects.toThrow();
    } finally {
      await db.exec("reset role;");
    }
  });
});
