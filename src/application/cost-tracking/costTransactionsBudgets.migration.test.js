// FORGE Cost Tracking -- transactions + budgets migration proof against real
// PostgreSQL (PGlite). Applies the SHIPPED migrations read from disk
// (cost codes, then transactions/budgets) and proves:
//   - composite FKs: cross-owner project/code/package references rejected,
//     delete of a referenced project/code/package RESTRICTed;
//   - checks: negative quantity/hours/budget refused, credits allowed;
//   - unique budget scope incl. the no-work-package line (coalesce index);
//   - revision trigger: insert + update append history with old/new values,
//     actor, and reason, on direct writes (not only via the API);
//   - revisions append-only for authenticated (update/delete refused);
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
  // Seed each owner with a project, a work package, and a cost code. Same ids
  // under both owners on purpose: composite FKs must still keep them apart.
  for (const owner of [OWNER_A, OWNER_B]) {
    await asUser(owner, `insert into forge_projects values ('${owner}', 'p1', 'Project 1')`);
    await asUser(owner, `insert into forge_work_packages values ('${owner}', 'wp1', 'WP-1', 'Package 1')`);
    await asUser(owner, `insert into cost_codes (owner_id, id, code, name) values ('${owner}', 'cc1', '01', 'General')`);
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

const insertTxn = (owner, id, patch = {}) => {
  const row = {
    project: "p1", code: "cc1", wp: null, amount: 100, quantity: null, hours: null, ...patch,
  };
  const sqlValue = (value) => (value === null ? "null" : `'${value}'`);
  return `insert into cost_transactions
    (owner_id, id, project_id, cost_code_id, work_package_id, txn_date, amount, quantity, man_hours, created_by, updated_by)
    values ('${owner}', '${id}', '${row.project}', '${row.code}', ${sqlValue(row.wp)},
            '2026-12-24', ${row.amount}, ${row.quantity ?? "null"}, ${row.hours ?? "null"},
            '${owner}', '${owner}')`;
};

const insertBudget = (owner, id, patch = {}) => {
  const row = { project: "p1", code: "cc1", wp: null, amount: 1000, reason: null, ...patch };
  const sqlValue = (value) => (value === null ? "null" : `'${value}'`);
  return `insert into cost_budget_lines
    (owner_id, id, project_id, cost_code_id, work_package_id, budget_amount, revision_reason, created_by, updated_by)
    values ('${owner}', '${id}', '${row.project}', '${row.code}', ${sqlValue(row.wp)},
            ${row.amount}, ${sqlValue(row.reason)}, '${owner}', '${owner}')`;
};

describe("cost transactions + budgets migration", () => {
  it60("records transactions incl. credits, tags, and attachments", async () => {
    await asUser(OWNER_A, insertTxn(OWNER_A, "t1", { wp: "wp1", quantity: 10, hours: 40 }));
    await asUser(OWNER_A, insertTxn(OWNER_A, "t2", { amount: -250 }));
    await asUser(OWNER_A, `update cost_transactions set tags = array['area-1','mech'],
      attachments = '[{"name":"invoice.pdf"}]'::jsonb where id = 't1'`);
    const { rows } = await asUser(OWNER_A,
      "select id, amount::float as amount, tags from cost_transactions order by id");
    expect(rows).toHaveLength(2);
    expect(rows[0].tags).toEqual(["area-1", "mech"]);
    expect(rows[1].amount).toBe(-250);
  });

  it60("refuses negative quantity/hours/budget and non-array attachments (negative controls)", async () => {
    await expect(asUser(OWNER_A, insertTxn(OWNER_A, "t1", { quantity: -1 }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertTxn(OWNER_A, "t1", { hours: -2 }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertBudget(OWNER_A, "b1", { amount: -5 }))).rejects.toThrow();
    await asUser(OWNER_A, insertTxn(OWNER_A, "t1"));
    await expect(asUser(OWNER_A,
      `update cost_transactions set attachments = '{"name":"x"}'::jsonb where id = 't1'`)).rejects.toThrow();
  });

  it60("composite FKs reject cross-owner and unknown references (negative controls)", async () => {
    // Owner B has p1/cc1/wp1 too, but a row owned by A pointing at ids that
    // only exist under B must fail: seed B-only ids first.
    await asUser(OWNER_B, `insert into forge_projects values ('${OWNER_B}', 'p_only_b', 'B only')`);
    await asUser(OWNER_B, `insert into cost_codes (owner_id, id, code, name) values ('${OWNER_B}', 'cc_only_b', '99', 'B only')`);
    await asUser(OWNER_B, `insert into forge_work_packages values ('${OWNER_B}', 'wp_only_b', 'WP-B', 'B only')`);
    await expect(asUser(OWNER_A, insertTxn(OWNER_A, "t1", { project: "p_only_b" }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertTxn(OWNER_A, "t1", { code: "cc_only_b" }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertTxn(OWNER_A, "t1", { wp: "wp_only_b" }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertBudget(OWNER_A, "b1", { project: "p_missing" }))).rejects.toThrow();
    const { rows } = await asUser(OWNER_A, "select count(*)::int as n from cost_transactions");
    expect(rows[0].n).toBe(0);
  });

  it60("delete of a referenced project/code/package is restricted", async () => {
    await asUser(OWNER_A, insertTxn(OWNER_A, "t1", { wp: "wp1" }));
    await expect(asUser(OWNER_A, "delete from forge_projects where id = 'p1'")).rejects.toThrow();
    await expect(asUser(OWNER_A, "delete from cost_codes where id = 'cc1'")).rejects.toThrow();
    await expect(asUser(OWNER_A, "delete from forge_work_packages where id = 'wp1'")).rejects.toThrow();
    await asUser(OWNER_A, "delete from cost_transactions where id = 't1'");
    await asUser(OWNER_A, "delete from forge_projects where id = 'p1'");
  });

  it60("one budget line per scope, including the no-work-package line", async () => {
    await asUser(OWNER_A, insertBudget(OWNER_A, "b1"));
    await expect(asUser(OWNER_A, insertBudget(OWNER_A, "b2"))).rejects.toThrow();
    // A packaged line for the same project+code is a different scope.
    await asUser(OWNER_A, insertBudget(OWNER_A, "b3", { wp: "wp1" }));
    await expect(asUser(OWNER_A, insertBudget(OWNER_A, "b4", { wp: "wp1" }))).rejects.toThrow();
    // Same scope under another owner is fine.
    await asUser(OWNER_B, insertBudget(OWNER_B, "b1"));
  });

  it60("revision trigger records insert and update with old/new, actor, reason", async () => {
    await asUser(OWNER_A, insertBudget(OWNER_A, "b1", { amount: 1000, reason: "Original budget" }));
    // The co-owner makes the edit, so the co-owner is the revision actor.
    // (20261228140000 derives the actor from auth.uid(), not updated_by;
    // spoofed-column cases live in costIntegrity897.migration.test.js.)
    await asUser(CO_OWNER, `update cost_budget_lines
      set budget_amount = 1250, revision_reason = 'Scope added', updated_by = '${CO_OWNER}'
      where id = 'b1'`);
    const { rows } = await asUser(OWNER_A,
      `select changed_by, reason, old_values, new_values
         from cost_budget_revisions where budget_line_id = 'b1' order by changed_at, id`);
    expect(rows).toHaveLength(2);
    const [created, updated] = rows[0].old_values === null ? rows : [rows[1], rows[0]];
    expect(created.old_values).toBeNull();
    expect(Number(created.new_values.budget_amount)).toBe(1000);
    expect(created.reason).toBe("Original budget");
    expect(Number(updated.old_values.budget_amount)).toBe(1000);
    expect(Number(updated.new_values.budget_amount)).toBe(1250);
    expect(updated.changed_by).toBe(CO_OWNER);
    expect(updated.reason).toBe("Scope added");
  });

  it60("revisions are immutable for authenticated; deleting the line cascades them", async () => {
    await asUser(OWNER_A, insertBudget(OWNER_A, "b1"));
    await expect(asUser(OWNER_A,
      "update cost_budget_revisions set reason = 'rewritten'")).rejects.toThrow();
    await expect(asUser(OWNER_A, "delete from cost_budget_revisions")).rejects.toThrow();
    await asUser(OWNER_A, "delete from cost_budget_lines where id = 'b1'");
    const { rows } = await asUser(OWNER_A, "select count(*)::int as n from cost_budget_revisions");
    expect(rows[0].n).toBe(0);
  });

  it60("RLS: owner and co-owner see rows, stranger sees and writes nothing", async () => {
    await asUser(OWNER_A, insertTxn(OWNER_A, "t1"));
    await asUser(OWNER_A, insertBudget(OWNER_A, "b1"));
    for (const table of ["cost_transactions", "cost_budget_lines", "cost_budget_revisions"]) {
      expect((await asUser(OWNER_A, `select * from ${table}`)).rows).toHaveLength(1);
      expect((await asUser(CO_OWNER, `select * from ${table}`)).rows).toHaveLength(1);
      expect((await asUser(OWNER_B, `select * from ${table}`)).rows).toHaveLength(0);
    }
    await expect(asUser(OWNER_B, insertTxn(OWNER_A, "evil"))).rejects.toThrow();
    await expect(asUser(OWNER_B, insertBudget(OWNER_A, "evil"))).rejects.toThrow();
  });

  it60("anon has no access to any of the three tables", async () => {
    await db.exec("set role anon;");
    try {
      for (const table of ["cost_transactions", "cost_budget_lines", "cost_budget_revisions"]) {
        await expect(db.query(`select * from ${table}`)).rejects.toThrow();
      }
    } finally {
      await db.exec("reset role;");
    }
  });
});
