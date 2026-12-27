// Timekeeper slice 1 migration proof against real PostgreSQL (PGlite).
// Applies the SHIPPED migration SQL from disk: anon gets nothing, owner
// RLS isolates workspaces, composite FKs block cross-owner links, the
// entry split CHECK reconciles to the hundredth, timesheet status
// pairing holds, and tk_revisions is append-only at the grant level.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const HERE = dirname(fileURLToPath(import.meta.url));
const it60 = (name, fn) => it(name, fn, 60000);
const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

const PREREQ_SQL = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin;
  create schema auth;
  create or replace function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('app.test_uid', true), '')::uuid
  $$;
  create or replace function public.has_workspace_access(p_owner_id text)
  returns boolean language sql stable security definer
  set search_path = public set row_security = off as $$
    select p_owner_id = auth.uid()::text;
  $$;
  revoke all on function public.has_workspace_access(text) from public;
  grant execute on function public.has_workspace_access(text) to authenticated;
`;

function migrationSql(name) {
  return readFileSync(join(HERE, "..", "..", "..", "supabase", "migrations", name), "utf8");
}

let db;
beforeEach(async () => {
  db = new PGlite();
  await db.exec(PREREQ_SQL);
  await db.exec(migrationSql("20261227010000_forge_timekeeper_slice1.sql"));
  await db.exec(`
    insert into tk_jobs (owner_id, id, name) values
      ('${OWNER}', 'job1', 'Demo Turnaround'),
      ('${OTHER}', 'job1', 'Other Job');
    insert into tk_crafts (owner_id, id, job_id, code, name, rate_cents) values
      ('${OWNER}', 'craft1', 'job1', 'PF', 'Pipefitter', 4800);
    insert into tk_workers
      (owner_id, id, job_id, craft_id, full_name, payroll_employee_id) values
      ('${OWNER}', 'w1', 'job1', 'craft1', 'Demo Worker 01', 'DEMO-0001');
    insert into tk_timesheets (owner_id, id, job_id, work_date, crew_name)
      values ('${OWNER}', 'ts1', 'job1', '2026-12-21', 'Demo Crew A');
  `);
}, 60000);
afterEach(async () => {
  await db.close();
}, 60000);

async function asRole(role, uid, sql) {
  await db.exec(`select set_config('app.test_uid', '${uid || ""}', false); set role ${role};`);
  try {
    return await db.query(sql);
  } finally {
    await db.exec("reset role;");
  }
}

describe("timekeeper migration", () => {
  it60("anon has no direct table access", async () => {
    await expect(asRole("anon", "", "select * from tk_jobs")).rejects.toThrow();
    await expect(asRole("anon", "", "select * from tk_workers")).rejects.toThrow();
    await expect(asRole("anon", "", "select * from tk_time_entries")).rejects.toThrow();
  });

  it60("owner sees only own workspace rows under RLS", async () => {
    const { rows } = await asRole("authenticated", OWNER, "select name from tk_jobs");
    expect(rows).toEqual([{ name: "Demo Turnaround" }]);
  });

  it60("entry split CHECK reconciles ST+OT+DT to hours exactly", async () => {
    await db.exec(`
      insert into tk_time_entries
        (owner_id, id, timesheet_id, worker_id, craft_id, work_date, cost_code,
         hours, st_hundredths, ot_hundredths, dt_hundredths)
      values ('${OWNER}', 'e1', 'ts1', 'w1', 'craft1', '2026-12-21', 'AREA-10',
              12, 800, 400, 0);
    `);
    await expect(db.exec(`
      insert into tk_time_entries
        (owner_id, id, timesheet_id, worker_id, craft_id, work_date, cost_code,
         hours, st_hundredths, ot_hundredths, dt_hundredths)
      values ('${OWNER}', 'e2', 'ts1', 'w1', 'craft1', '2026-12-21', 'AREA-10',
              12, 800, 300, 0);
    `)).rejects.toThrow();
  });

  it60("timesheet status pairing: locked needs approved+locked stamps", async () => {
    await expect(db.exec(`
      insert into tk_timesheets (owner_id, id, job_id, work_date, crew_name, status)
      values ('${OWNER}', 'ts2', 'job1', '2026-12-22', 'Demo Crew A', 'locked');
    `)).rejects.toThrow();
  });

  it60("composite FK blocks pointing at another owner's worker", async () => {
    await expect(db.exec(`
      insert into tk_time_entries
        (owner_id, id, timesheet_id, worker_id, craft_id, work_date, cost_code,
         hours, st_hundredths, ot_hundredths, dt_hundredths)
      values ('${OTHER}', 'e9', 'ts1', 'w1', 'craft1', '2026-12-21', 'AREA-10',
              8, 800, 0, 0);
    `)).rejects.toThrow();
  });

  it60("revisions are append-only: insert works, update/delete refused", async () => {
    await asRole("authenticated", OWNER, `
      insert into tk_revisions (owner_id, id, timesheet_id, reason)
      values ('${OWNER}', 'r1', 'ts1', 'Gate log showed 11.5, sheet said 12')
    `);
    await expect(asRole("authenticated", OWNER,
      "update tk_revisions set reason = 'rewritten' where id = 'r1'")).rejects.toThrow();
    await expect(asRole("authenticated", OWNER,
      "delete from tk_revisions where id = 'r1'")).rejects.toThrow();
    const { rows } = await asRole("authenticated", OWNER,
      "select reason from tk_revisions where id = 'r1'");
    expect(rows[0].reason).toMatch(/Gate log/);
  });
});
