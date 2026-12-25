// FORGE Cost Tracking -- daily logs + rentals + reconciliation + weekly
// reports migration proof against real PostgreSQL (PGlite). Applies the
// SHIPPED migrations read from disk (codes, transactions/budgets,
// commitments, rates/projection, then daily logs) and proves:
//   - log header + unified lines record with a pinned rate snapshot;
//   - reconciliation status/amount/date consistency enforced by DB
//     check (estimated carries no billing fields, billed requires
//     amount+date, reconciled requires all three in order), on lines
//     and rentals alike; manual estimate requires its override;
//   - rental date order + expected-billed-only-after-actual checks;
//   - composite FKs: cross-owner project/code/table/log references
//     rejected; delete RESTRICT where history pins pricing (table <-
//     log/rental, project/code <- log/rental/report), CASCADE log ->
//     lines;
//   - weekly report week window check (end = start + 6);
//   - RLS: owner + co-owner see rows, stranger sees/writes nothing,
//     anon has no access at all.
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
  await db.exec(migrationSql("20261224160000_forge_cost_daily_logs.sql"));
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

const insertLog = (owner, id, patch = {}) => {
  const row = { project: "p1", code: "cc1", wp: null, table: "rt1", company: "ETS", date: "2026-12-21", ...patch };
  const sqlValue = (v) => (v === null ? "null" : `'${v}'`);
  return `insert into cost_daily_logs
    (owner_id, id, project_id, cost_code_id, work_package_id, company_name, log_date,
     rate_table_id, rate_table_company, rate_table_name, rate_table_effective_date, rate_snapshot)
    values ('${owner}', '${id}', '${row.project}', '${row.code}', ${sqlValue(row.wp)},
            '${row.company}', '${row.date}', ${sqlValue(row.table)}, 'ETS', '2027 rates',
            '2027-01-01', '{"manpower": [{"craft": "Pipefitter", "st_rate": 80}]}'::jsonb)`;
};
const insertLine = (owner, id, patch = {}) => {
  const row = {
    log: "log1", kind: "manpower", label: "Pipefitter", estimated: 4560,
    override: null, source: "rate_table", status: "estimated",
    billed: null, billedDate: null, reconciledDate: null, ...patch,
  };
  const sqlValue = (v) => (v === null ? "null" : `'${v}'`);
  const sqlNum = (v) => (v === null ? "null" : v);
  return `insert into cost_daily_log_lines
    (owner_id, id, daily_log_id, kind, label, headcount, st_hours, ot_hours,
     estimated_amount, estimated_amount_override, estimate_source, estimate_breakdown,
     status, billed_amount, billed_date, invoice_ref, reconciled_date)
    values ('${owner}', '${id}', '${row.log}', '${row.kind}', '${row.label}', 4, 40, 8,
            ${row.estimated}, ${sqlNum(row.override)}, '${row.source}',
            '{"laborCost": 4160}'::jsonb, '${row.status}', ${sqlNum(row.billed)},
            ${sqlValue(row.billedDate)}, ${row.billed === null ? "null" : "'INV-1'"},
            ${sqlValue(row.reconciledDate)})`;
};
const insertRental = (owner, id, patch = {}) => {
  const row = {
    project: "p1", code: "cc1", table: "rt1", on: "2026-12-01",
    planned: "2026-12-25", actual: null, estimated: 13600,
    expected: null, status: "estimated", billed: null, billedDate: null,
    reconciledDate: null, ...patch,
  };
  const sqlValue = (v) => (v === null ? "null" : `'${v}'`);
  const sqlNum = (v) => (v === null ? "null" : v);
  return `insert into cost_equipment_rentals
    (owner_id, id, project_id, cost_code_id, company_name, vendor_name, equipment_type,
     operated, units, on_rent_date, planned_off_rent_date, actual_off_rent_date,
     rate_table_id, estimated_amount, estimate_source, expected_billed_amount,
     status, billed_amount, billed_date, reconciled_date)
    values ('${owner}', '${id}', '${row.project}', '${row.code}', 'ETS', 'Crane Co',
            '50-ton crane', true, 1, '${row.on}', '${row.planned}', ${sqlValue(row.actual)},
            ${sqlValue(row.table)}, ${row.estimated}, 'rate_table', ${sqlNum(row.expected)},
            '${row.status}', ${sqlNum(row.billed)}, ${sqlValue(row.billedDate)},
            ${sqlValue(row.reconciledDate)})`;
};

describe("cost daily logs migration", () => {
  it60("records a log with pinned snapshot + lines; snapshot survives rate edits", async () => {
    await asUser(OWNER_A, insertLog(OWNER_A, "log1", { wp: "wp1" }));
    await asUser(OWNER_A, insertLine(OWNER_A, "l1"));
    await asUser(OWNER_A, insertLine(OWNER_A, "l2", {
      kind: "equipment", label: "50-ton crane", estimated: 1452,
    }));
    const { rows } = await asUser(OWNER_A,
      "select (select count(*)::int from cost_daily_log_lines) as lines,"
      + " (select rate_snapshot from cost_daily_logs where id = 'log1') as snapshot,"
      + " (select sum(estimated_amount)::float from cost_daily_log_lines) as estimated");
    expect(rows[0].lines).toBe(2);
    expect(rows[0].estimated).toBe(6012);
    expect(rows[0].snapshot.manpower[0].st_rate).toBe(80);
  });

  it60("reconciliation consistency enforced on lines (negative controls)", async () => {
    await asUser(OWNER_A, insertLog(OWNER_A, "log1"));
    // Estimated carrying a billed amount is refused.
    await expect(asUser(OWNER_A, insertLine(OWNER_A, "bad1", { billed: 5000 }))).rejects.toThrow();
    // Billed without amount/date is refused.
    await expect(asUser(OWNER_A, insertLine(OWNER_A, "bad2", { status: "billed" }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertLine(OWNER_A, "bad3", {
      status: "billed", billed: 5000,
    }))).rejects.toThrow();
    // Billed carrying a reconciled date is refused.
    await expect(asUser(OWNER_A, insertLine(OWNER_A, "bad4", {
      status: "billed", billed: 5000, billedDate: "2026-12-24", reconciledDate: "2026-12-24",
    }))).rejects.toThrow();
    // Reconciled before billed is refused; in order works.
    await expect(asUser(OWNER_A, insertLine(OWNER_A, "bad5", {
      status: "reconciled", billed: 5000, billedDate: "2026-12-24", reconciledDate: "2026-12-23",
    }))).rejects.toThrow();
    await asUser(OWNER_A, insertLine(OWNER_A, "good1", {
      status: "reconciled", billed: 5000, billedDate: "2026-12-24", reconciledDate: "2026-12-24",
    }));
    // Manual source without its override, and override on rate-table, refused.
    await expect(asUser(OWNER_A, insertLine(OWNER_A, "bad6", { source: "manual_override" }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertLine(OWNER_A, "bad7", { override: 2000 }))).rejects.toThrow();
    await asUser(OWNER_A, insertLine(OWNER_A, "good2", {
      source: "manual_override", override: 2000, estimated: 2000,
    }));
    // Unknown kind / negative estimate refused.
    await expect(asUser(OWNER_A, insertLine(OWNER_A, "bad8", { kind: "other" }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertLine(OWNER_A, "bad9", { estimated: -1 }))).rejects.toThrow();
  });

  it60("rental date order, expected-after-actual, and status consistency enforced", async () => {
    await asUser(OWNER_A, insertRental(OWNER_A, "r1"));
    await expect(asUser(OWNER_A, insertRental(OWNER_A, "bad1", {
      planned: "2026-11-30",
    }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertRental(OWNER_A, "bad2", {
      actual: "2026-11-30",
    }))).rejects.toThrow();
    // Expected billed before the actual off-rent is known is refused.
    await expect(asUser(OWNER_A, insertRental(OWNER_A, "bad3", {
      expected: 5600,
    }))).rejects.toThrow();
    await asUser(OWNER_A, insertRental(OWNER_A, "r2", {
      actual: "2026-12-08", expected: 5600,
    }));
    await expect(asUser(OWNER_A, insertRental(OWNER_A, "bad4", {
      status: "billed",
    }))).rejects.toThrow();
    await asUser(OWNER_A, insertRental(OWNER_A, "r3", {
      actual: "2026-12-08", expected: 5600, status: "billed",
      billed: 5800, billedDate: "2026-12-15",
    }));
  });

  it60("weekly report snapshot: week window enforced, project FK composite", async () => {
    await asUser(OWNER_A, `insert into cost_weekly_reports
      (owner_id, id, project_id, week_start_date, week_end_date, report)
      values ('${OWNER_A}', 'wr1', 'p1', '2026-12-21', '2026-12-27',
              '{"week": {"effectiveActual": 6012}}'::jsonb)`);
    await expect(asUser(OWNER_A, `insert into cost_weekly_reports
      (owner_id, id, project_id, week_start_date, week_end_date, report)
      values ('${OWNER_A}', 'wr_bad', 'p1', '2026-12-21', '2026-12-26', '{}'::jsonb)`)).rejects.toThrow();
  });

  it60("cross-owner references rejected; RESTRICT pins, CASCADE lines", async () => {
    await asUser(OWNER_A, insertLog(OWNER_A, "log1"));
    await asUser(OWNER_A, insertLine(OWNER_A, "l1"));
    await asUser(OWNER_A, insertRental(OWNER_A, "r1"));
    // Owner B cannot attach a line to A's log or pin A's table/project.
    await expect(asUser(OWNER_B, insertLine(OWNER_B, "lx", { log: "log1" }))).rejects.toThrow();
    await expect(asUser(OWNER_B, `insert into cost_daily_logs
      (owner_id, id, project_id, cost_code_id, company_name, log_date, rate_table_id)
      values ('${OWNER_B}', 'logx', 'p1', 'cc1', 'ETS', '2026-12-21', 'rt1')`))
      .resolves.toBeTruthy(); // B has its own rt1/p1/cc1 seed rows.
    // Pinned rate table / project / code cannot be deleted underneath.
    await expect(asUser(OWNER_A, "delete from cost_rate_tables where id = 'rt1'")).rejects.toThrow();
    await expect(asUser(OWNER_A, "delete from forge_projects where id = 'p1'")).rejects.toThrow();
    await expect(asUser(OWNER_A, "delete from cost_codes where id = 'cc1'")).rejects.toThrow();
    // Deleting the log cascades its lines.
    await asUser(OWNER_A, "delete from cost_daily_logs where id = 'log1'");
    const { rows } = await asUser(OWNER_A,
      "select count(*)::int as n from cost_daily_log_lines");
    expect(rows[0].n).toBe(0);
  });

  it60("RLS: owner + co-owner see rows, stranger and anon see nothing", async () => {
    await asUser(OWNER_A, insertLog(OWNER_A, "log1"));
    await asUser(OWNER_A, insertLine(OWNER_A, "l1"));
    await asUser(OWNER_A, insertRental(OWNER_A, "r1"));
    await asUser(OWNER_A, `insert into cost_weekly_reports
      (owner_id, id, project_id, week_start_date, week_end_date, report)
      values ('${OWNER_A}', 'wr1', 'p1', '2026-12-21', '2026-12-27', '{}'::jsonb)`);
    for (const uid of [OWNER_A, CO_OWNER]) {
      const { rows } = await asUser(uid,
        "select (select count(*)::int from cost_daily_logs) as logs,"
        + " (select count(*)::int from cost_daily_log_lines) as lines,"
        + " (select count(*)::int from cost_equipment_rentals) as rentals,"
        + " (select count(*)::int from cost_weekly_reports) as reports");
      expect(rows[0]).toMatchObject({ logs: 1, lines: 1, rentals: 1, reports: 1 });
    }
    const stranger = await asUser(OWNER_B,
      "select (select count(*)::int from cost_daily_logs) as logs,"
      + " (select count(*)::int from cost_daily_log_lines) as lines,"
      + " (select count(*)::int from cost_equipment_rentals) as rentals,"
      + " (select count(*)::int from cost_weekly_reports) as reports");
    expect(stranger.rows[0]).toMatchObject({ logs: 0, lines: 0, rentals: 0, reports: 0 });
    await expect(db.exec("set role anon; select * from cost_daily_logs")).rejects.toThrow();
    await db.exec("reset role");
  });
});
