// FORGE Cost Tracking #897 fix-forward -- migration proof against real
// PostgreSQL (PGlite). Applies the SHIPPED migrations read from disk
// (cost codes, transactions/budgets, then 20261228140000 integrity) and
// proves the two ChatGPT post-merge findings are closed:
//   - cost_budget_revisions is trigger-only: a direct forged insert by
//     authenticated (fabricated old/new/changed_by/changed_at) and by
//     service_role is refused; only budget-line writes append history;
//   - the revision actor comes from trusted context (auth.uid(), or the
//     explicit 'service_role' marker), never caller-writable columns:
//     spoofed created_by/updated_by on insert and update are overwritten
//     on the line and in the revision snapshot, created_by/created_at
//     cannot be rewritten, and a co-owner's legitimate edit is attributed
//     to the co-owner;
//   - reparenting takes the per-owner advisory lock (the two-session race
//     itself is proven in costIntegrity897.concurrency.test.js against a
//     real PostgreSQL server) and a REPEATABLE READ non-root parent write
//     is refused with 40001 instead of committing a cycle from a stale
//     snapshot;
//   - unchanged policy: deleting a budget line still cascades revisions.
// Roles, auth.uid()/auth.role(), workspace_members, has_workspace_access(),
// and the forge_projects / forge_work_packages stubs mirror production
// (service_role bypasses RLS there); only those prerequisites are stubbed.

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
const SPOOFED = "99999999-9999-4999-8999-999999999999";

const PREREQ_SQL = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
  -- Supabase default privileges grant service_role broadly on new tables;
  -- the integrity migration must revoke revision writes back explicitly.
  alter default privileges in schema public grant all on tables to service_role;
  create schema auth;
  create or replace function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('app.test_uid', true), '')::uuid
  $$;
  create or replace function auth.role() returns text language sql stable as $$
    select nullif(current_setting('app.test_role', true), '')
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
  await db.exec(migrationSql("20261228140000_forge_cost_897_integrity.sql"));
  await asUser(OWNER_A, `insert into forge_projects values ('${OWNER_A}', 'p1', 'Project 1')`);
  await asUser(OWNER_A, `insert into cost_codes (owner_id, id, code, name) values ('${OWNER_A}', 'cc1', '01', 'General')`);
}, 60000);
afterEach(async () => {
  await db.close();
}, 60000);

async function asUser(uid, sql) {
  await db.exec(
    `set role authenticated; select set_config('app.test_uid', '${uid}', false); select set_config('app.test_role', 'authenticated', false);`,
  );
  try {
    return await db.query(sql);
  } finally {
    await db.exec(`reset role; select set_config('app.test_uid', '', false); select set_config('app.test_role', '', false);`);
  }
}

async function asServiceRole(sql) {
  await db.exec(
    `set role service_role; select set_config('app.test_uid', '', false); select set_config('app.test_role', 'service_role', false);`,
  );
  try {
    return await db.query(sql);
  } finally {
    await db.exec(`reset role; select set_config('app.test_role', '', false);`);
  }
}

const insertBudget = (patch = {}) => {
  const row = { amount: 1000, createdBy: OWNER_A, updatedBy: OWNER_A, ...patch };
  return `insert into cost_budget_lines
    (owner_id, id, project_id, cost_code_id, budget_amount, revision_reason, created_by, updated_by, created_at, updated_at)
    values ('${OWNER_A}', 'b1', 'p1', 'cc1', ${row.amount}, 'Original budget',
            '${row.createdBy}', '${row.updatedBy}', '2000-01-01T00:00:00Z', '2000-01-01T00:00:00Z')`;
};

const forgedRevision = `insert into cost_budget_revisions
  (owner_id, id, budget_line_id, changed_by, changed_at, old_values, new_values, reason)
  values ('${OWNER_A}', 'forged_1', 'b1', '${SPOOFED}', '2000-01-01T00:00:00Z',
          '{"budget_amount": 1}'::jsonb, '{"budget_amount": 999999}'::jsonb, 'fabricated')`;

describe("cost #897 integrity migration", () => {
  it60("negative control: pre-fix, forged insert succeeds and actor is spoofable", async () => {
    const old = new PGlite();
    try {
      await old.exec(PREREQ_SQL);
      await old.exec(migrationSql("20261224120000_forge_cost_codes.sql"));
      await old.exec(migrationSql("20261224130000_forge_cost_transactions_budgets.sql"));
      const asOldUser = async (sql) => {
        await old.exec(
          `set role authenticated; select set_config('app.test_uid', '${OWNER_A}', false); select set_config('app.test_role', 'authenticated', false);`,
        );
        try {
          return await old.query(sql);
        } finally {
          await old.exec(`reset role; select set_config('app.test_uid', '', false); select set_config('app.test_role', '', false);`);
        }
      };
      await asOldUser(`insert into forge_projects values ('${OWNER_A}', 'p1', 'Project 1')`);
      await asOldUser(`insert into cost_codes (owner_id, id, code, name) values ('${OWNER_A}', 'cc1', '01', 'General')`);
      await asOldUser(insertBudget());
      // Both #897 attacks work before the fix -- this is what the tests
      // below must refuse after it.
      await asOldUser(forgedRevision);
      await asOldUser(
        `update cost_budget_lines set budget_amount = 1250, updated_by = '${SPOOFED}' where id = 'b1'`,
      );
      const { rows } = await asOldUser(
        "select changed_by from cost_budget_revisions where budget_line_id = 'b1' order by changed_at, id",
      );
      expect(rows.map((row) => row.changed_by)).toContain(SPOOFED);
      expect(rows).toHaveLength(3);
    } finally {
      await old.close();
    }
  });
  it60("direct forged revision insert is refused for authenticated and service_role", async () => {
    await asUser(OWNER_A, insertBudget());
    // The exact #897 attack: workspace access + fabricated history row.
    await expect(asUser(OWNER_A, forgedRevision)).rejects.toThrow(/permission denied/i);
    await expect(asUser(CO_OWNER, forgedRevision)).rejects.toThrow(/permission denied/i);
    // Service writes go through the budget line, never straight into history.
    await expect(asServiceRole(forgedRevision)).rejects.toThrow(/permission denied/i);
    await expect(
      asUser(OWNER_A, "update cost_budget_revisions set reason = 'rewritten'"),
    ).rejects.toThrow();
    await expect(asUser(OWNER_A, "delete from cost_budget_revisions")).rejects.toThrow();
    const { rows } = await asUser(
      OWNER_A,
      "select changed_by, reason from cost_budget_revisions where budget_line_id = 'b1'",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].changed_by).toBe(OWNER_A);
    expect(rows[0].reason).toBe("Original budget");
  });

  it60("actor spoof on insert is overwritten on the line and in the revision", async () => {
    await asUser(OWNER_A, insertBudget({ createdBy: SPOOFED, updatedBy: SPOOFED }));
    const line = await asUser(
      OWNER_A,
      "select created_by, updated_by, created_at from cost_budget_lines where id = 'b1'",
    );
    expect(line.rows[0].created_by).toBe(OWNER_A);
    expect(line.rows[0].updated_by).toBe(OWNER_A);
    // Caller-supplied year-2000 timestamps are replaced by the DB clock.
    expect(new Date(line.rows[0].created_at).getFullYear()).toBeGreaterThan(2020);
    const rev = await asUser(
      OWNER_A,
      "select changed_by, changed_at, new_values from cost_budget_revisions where budget_line_id = 'b1'",
    );
    expect(rev.rows).toHaveLength(1);
    expect(rev.rows[0].changed_by).toBe(OWNER_A);
    expect(rev.rows[0].new_values.created_by).toBe(OWNER_A);
    expect(rev.rows[0].new_values.updated_by).toBe(OWNER_A);
    expect(new Date(rev.rows[0].changed_at).getFullYear()).toBeGreaterThan(2020);
  });

  it60("actor spoof on update is overwritten; created_by/created_at are preserved", async () => {
    await asUser(OWNER_A, insertBudget());
    const before = await asUser(
      OWNER_A,
      "select created_at from cost_budget_lines where id = 'b1'",
    );
    await asUser(
      CO_OWNER,
      `update cost_budget_lines
         set budget_amount = 1250, revision_reason = 'Scope added',
             created_by = '${SPOOFED}', updated_by = '${SPOOFED}',
             created_at = '2000-01-01T00:00:00Z', updated_at = '2000-01-01T00:00:00Z'
       where id = 'b1'`,
    );
    const line = await asUser(
      OWNER_A,
      "select created_by, updated_by, created_at from cost_budget_lines where id = 'b1'",
    );
    expect(line.rows[0].created_by).toBe(OWNER_A);
    // The legitimate co-owner editor is the actor, not the spoofed id.
    expect(line.rows[0].updated_by).toBe(CO_OWNER);
    expect(new Date(line.rows[0].created_at).getTime()).toBe(
      new Date(before.rows[0].created_at).getTime(),
    );
    const rev = await asUser(
      OWNER_A,
      `select changed_by, old_values, new_values from cost_budget_revisions
        where budget_line_id = 'b1' and old_values is not null`,
    );
    expect(rev.rows).toHaveLength(1);
    expect(rev.rows[0].changed_by).toBe(CO_OWNER);
    expect(Number(rev.rows[0].old_values.budget_amount)).toBe(1000);
    expect(Number(rev.rows[0].new_values.budget_amount)).toBe(1250);
    expect(rev.rows[0].new_values.updated_by).toBe(CO_OWNER);
  });

  it60("service-role budget write is attributed to the explicit service actor", async () => {
    await asUser(OWNER_A, insertBudget());
    await asServiceRole(
      `update cost_budget_lines
         set budget_amount = 2000, revision_reason = 'Service adjustment',
             updated_by = '${SPOOFED}'
       where owner_id = '${OWNER_A}' and id = 'b1'`,
    );
    const rev = await asUser(
      OWNER_A,
      `select changed_by, new_values from cost_budget_revisions
        where budget_line_id = 'b1' and old_values is not null`,
    );
    expect(rev.rows).toHaveLength(1);
    expect(rev.rows[0].changed_by).toBe("service_role");
    expect(rev.rows[0].new_values.updated_by).toBe("service_role");
  });

  it60("deleting the line still cascades revisions (unchanged policy)", async () => {
    await asUser(OWNER_A, insertBudget());
    await asUser(OWNER_A, "delete from cost_budget_lines where id = 'b1'");
    const { rows } = await asUser(OWNER_A, "select count(*)::int as n from cost_budget_revisions");
    expect(rows[0].n).toBe(0);
  });

  it60("revisions stay owner-scoped on read; stranger and anon see nothing", async () => {
    await asUser(OWNER_A, insertBudget());
    expect((await asUser(CO_OWNER, "select * from cost_budget_revisions")).rows).toHaveLength(1);
    expect((await asUser(OWNER_B, "select * from cost_budget_revisions")).rows).toHaveLength(0);
    await db.exec("set role anon;");
    try {
      await expect(db.query("select * from cost_budget_revisions")).rejects.toThrow();
    } finally {
      await db.exec("reset role;");
    }
  });

  it60("reparenting holds the per-owner advisory lock for the transaction", async () => {
    await asUser(OWNER_A, `insert into cost_codes (owner_id, id, code, name) values ('${OWNER_A}', 'a', '10', 'A')`);
    await asUser(OWNER_A, `insert into cost_codes (owner_id, id, code, name) values ('${OWNER_A}', 'b', '20', 'B')`);
    await db.exec(
      `set role authenticated; select set_config('app.test_uid', '${OWNER_A}', false); select set_config('app.test_role', 'authenticated', false);`,
    );
    try {
      await db.exec("begin");
      await db.query("update cost_codes set parent_id = 'b' where id = 'a'");
      const locks = await db.query(
        "select count(*)::int as n from pg_locks where locktype = 'advisory' and granted",
      );
      expect(locks.rows[0].n).toBeGreaterThanOrEqual(1);
      await db.exec("commit");
    } finally {
      await db.exec(`reset role; select set_config('app.test_uid', '', false); select set_config('app.test_role', '', false);`);
    }
  });

  it60("repeatable-read non-root parent write is refused; root write and read-committed reparent work", async () => {
    await asUser(OWNER_A, `insert into cost_codes (owner_id, id, code, name) values ('${OWNER_A}', 'a', '10', 'A')`);
    await asUser(OWNER_A, `insert into cost_codes (owner_id, id, code, name) values ('${OWNER_A}', 'b', '20', 'B')`);
    await db.exec(
      `set role authenticated; select set_config('app.test_uid', '${OWNER_A}', false); select set_config('app.test_role', 'authenticated', false);`,
    );
    try {
      await db.exec("begin isolation level repeatable read");
      await expect(
        db.query("update cost_codes set parent_id = 'b' where id = 'a'"),
      ).rejects.toThrow(/read committed/i);
      await db.exec("rollback");
      // A root write cannot close a cycle, so it stays allowed under RR.
      await db.exec("begin isolation level repeatable read");
      await db.query(
        `insert into cost_codes (owner_id, id, code, name) values ('${OWNER_A}', 'c', '30', 'C')`,
      );
      await db.exec("commit");
    } finally {
      await db.exec(`reset role; select set_config('app.test_uid', '', false); select set_config('app.test_role', '', false);`);
    }
    await asUser(OWNER_A, "update cost_codes set parent_id = 'b' where id = 'a'");
    const { rows } = await asUser(OWNER_A, "select parent_id from cost_codes where id = 'a'");
    expect(rows[0].parent_id).toBe("b");
  });

  it60("single-session cycle attempts are still refused after the lock change", async () => {
    await asUser(OWNER_A, `insert into cost_codes (owner_id, id, code, name) values ('${OWNER_A}', 'a', '10', 'A')`);
    await asUser(OWNER_A, `insert into cost_codes (owner_id, id, code, name) values ('${OWNER_A}', 'b', '20', 'B')`);
    await asUser(OWNER_A, "update cost_codes set parent_id = 'b' where id = 'a'");
    await expect(
      asUser(OWNER_A, "update cost_codes set parent_id = 'a' where id = 'b'"),
    ).rejects.toThrow(/own ancestor/i);
  });
});
