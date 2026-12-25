// FORGE Cost Tracking -- commitments migration proof against real
// PostgreSQL (PGlite). Applies the SHIPPED migrations read from disk
// (cost codes, transactions/budgets, then commitments) and proves:
//   - composite FKs: cross-owner project/code/package references rejected,
//     delete of a referenced project/code/package RESTRICTed;
//   - checks: type/status vocabularies, amounts >= 0, no over-invoicing,
//     status agrees with amounts (open/partially_invoiced/closed);
//   - status transitions via updates: open -> partially_invoiced -> closed,
//     closed -> reopened, and the refused shapes in between;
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

const insertCommitment = (owner, id, patch = {}) => {
  const row = {
    project: "p1", code: "cc1", wp: null, type: "po",
    committed: 10000, invoiced: 0, status: "open", ...patch,
  };
  const sqlValue = (value) => (value === null ? "null" : `'${value}'`);
  return `insert into cost_commitments
    (owner_id, id, project_id, cost_code_id, work_package_id, commitment_type,
     vendor, commitment_ref, committed_amount, invoiced_amount, status,
     commitment_date, created_by, updated_by)
    values ('${owner}', '${id}', '${row.project}', '${row.code}', ${sqlValue(row.wp)},
            '${row.type}', 'Acme', 'PO-9', ${row.committed}, ${row.invoiced},
            '${row.status}', '2026-12-24', '${owner}', '${owner}')`;
};

describe("cost commitments migration", () => {
  it60("records PO and subcontract commitments with defaults", async () => {
    await asUser(OWNER_A, insertCommitment(OWNER_A, "c1", { wp: "wp1" }));
    await asUser(OWNER_A, insertCommitment(OWNER_A, "c2", {
      type: "subcontract", committed: 5000, invoiced: 1250, status: "partially_invoiced",
    }));
    const { rows } = await asUser(OWNER_A,
      "select id, commitment_type, committed_amount::float as committed, invoiced_amount::float as invoiced, status from cost_commitments order by id");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ commitment_type: "po", committed: 10000, invoiced: 0, status: "open" });
    expect(rows[1]).toMatchObject({ commitment_type: "subcontract", status: "partially_invoiced" });
  });

  it60("refuses bad type/status, negative amounts, and over-invoicing (negative controls)", async () => {
    await expect(asUser(OWNER_A, insertCommitment(OWNER_A, "c1", { type: "handshake" }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertCommitment(OWNER_A, "c1", { status: "pending" }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertCommitment(OWNER_A, "c1", { committed: -5 }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertCommitment(OWNER_A, "c1", { invoiced: -5 }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertCommitment(OWNER_A, "c1", {
      committed: 100, invoiced: 101, status: "closed",
    }))).rejects.toThrow();
    const { rows } = await asUser(OWNER_A, "select count(*)::int as n from cost_commitments");
    expect(rows[0].n).toBe(0);
  });

  it60("status must agree with amounts at insert (negative controls)", async () => {
    await expect(asUser(OWNER_A, insertCommitment(OWNER_A, "c1", {
      invoiced: 100, status: "open",
    }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertCommitment(OWNER_A, "c1", {
      invoiced: 0, status: "partially_invoiced",
    }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertCommitment(OWNER_A, "c1", {
      committed: 100, invoiced: 100, status: "partially_invoiced",
    }))).rejects.toThrow();
    // Closed early and closed in full are both fine.
    await asUser(OWNER_A, insertCommitment(OWNER_A, "c1", { invoiced: 4000, status: "closed" }));
    await asUser(OWNER_A, insertCommitment(OWNER_A, "c2", { invoiced: 10000, status: "closed" }));
  });

  it60("transitions via updates: open -> partially -> closed -> reopened; bad shapes refused", async () => {
    await asUser(OWNER_A, insertCommitment(OWNER_A, "c1"));
    // Invoicing while staying open is refused.
    await expect(asUser(OWNER_A,
      "update cost_commitments set invoiced_amount = 4000 where id = 'c1'")).rejects.toThrow();
    await asUser(OWNER_A,
      "update cost_commitments set invoiced_amount = 4000, status = 'partially_invoiced' where id = 'c1'");
    // Back to open with invoicing on the books is refused.
    await expect(asUser(OWNER_A,
      "update cost_commitments set status = 'open' where id = 'c1'")).rejects.toThrow();
    // Close early (remainder released), then reopen as partially invoiced.
    await asUser(OWNER_A, "update cost_commitments set status = 'closed' where id = 'c1'");
    await asUser(OWNER_A, "update cost_commitments set status = 'partially_invoiced' where id = 'c1'");
    // Change order raises committed, then full invoicing + close.
    await asUser(OWNER_A,
      "update cost_commitments set committed_amount = 12000, invoiced_amount = 12000, status = 'closed' where id = 'c1'");
    const { rows } = await asUser(OWNER_A,
      "select status, committed_amount::float as committed from cost_commitments where id = 'c1'");
    expect(rows[0]).toMatchObject({ status: "closed", committed: 12000 });
  });

  it60("composite FKs reject cross-owner and unknown references (negative controls)", async () => {
    await asUser(OWNER_B, `insert into forge_projects values ('${OWNER_B}', 'p_only_b', 'B only')`);
    await asUser(OWNER_B, `insert into cost_codes (owner_id, id, code, name) values ('${OWNER_B}', 'cc_only_b', '99', 'B only')`);
    await asUser(OWNER_B, `insert into forge_work_packages values ('${OWNER_B}', 'wp_only_b', 'WP-B', 'B only')`);
    await expect(asUser(OWNER_A, insertCommitment(OWNER_A, "c1", { project: "p_only_b" }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertCommitment(OWNER_A, "c1", { code: "cc_only_b" }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertCommitment(OWNER_A, "c1", { wp: "wp_only_b" }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertCommitment(OWNER_A, "c1", { project: "p_missing" }))).rejects.toThrow();
  });

  it60("delete of a referenced project/code/package is restricted; commitment delete works", async () => {
    await asUser(OWNER_A, insertCommitment(OWNER_A, "c1", { wp: "wp1" }));
    await expect(asUser(OWNER_A, "delete from forge_projects where id = 'p1'")).rejects.toThrow();
    await expect(asUser(OWNER_A, "delete from cost_codes where id = 'cc1'")).rejects.toThrow();
    await expect(asUser(OWNER_A, "delete from forge_work_packages where id = 'wp1'")).rejects.toThrow();
    await asUser(OWNER_A, "delete from cost_commitments where id = 'c1'");
    await asUser(OWNER_A, "delete from forge_projects where id = 'p1'");
  });

  it60("RLS: owner and co-owner see rows, stranger sees and writes nothing", async () => {
    await asUser(OWNER_A, insertCommitment(OWNER_A, "c1"));
    expect((await asUser(OWNER_A, "select * from cost_commitments")).rows).toHaveLength(1);
    expect((await asUser(CO_OWNER, "select * from cost_commitments")).rows).toHaveLength(1);
    expect((await asUser(OWNER_B, "select * from cost_commitments")).rows).toHaveLength(0);
    await expect(asUser(OWNER_B, insertCommitment(OWNER_A, "evil"))).rejects.toThrow();
    await asUser(OWNER_B, "update cost_commitments set vendor = 'evil'");
    const { rows } = await asUser(OWNER_A, "select vendor from cost_commitments where id = 'c1'");
    expect(rows[0].vendor).toBe("Acme");
  });

  it60("anon has no access to cost_commitments", async () => {
    await db.exec("set role anon;");
    try {
      await expect(db.query("select * from cost_commitments")).rejects.toThrow();
      await expect(db.query(insertCommitment(OWNER_A, "evil"))).rejects.toThrow();
    } finally {
      await db.exec("reset role;");
    }
  });
});
