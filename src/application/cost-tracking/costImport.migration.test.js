// FORGE Cost Tracking -- CSV/Excel import migration proof against
// real PostgreSQL (PGlite). Applies the SHIPPED migrations read from
// disk (codes, transactions/budgets, then import) and proves:
//   - saved mappings + import batches record with counts/checks;
//   - the duplicate guard: partial unique index on
//     (owner, import_row_fingerprint) refuses a re-posted row while
//     hand-entered rows (null fingerprint) never collide, and the
//     same fingerprint under another owner is fine;
//   - deleting a mapping nulls the batch link but keeps history;
//     deleting a batch nulls the transaction link but keeps the
//     transaction + fingerprint (protection survives cleanup);
//   - case-insensitive mapping-name uniqueness; cross-owner FK
//     references rejected; project RESTRICT;
//   - RLS: owner + co-owner see rows, stranger sees/writes nothing,
//     anon has no access at all.
// Roles/auth/hierarchy tables stubbed as in the other cost migration
// tests; everything under test is shipped SQL.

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
    owner_id text not null, id text not null, name text, project_code text,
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
  await db.exec(migrationSql("20261224170000_forge_cost_import.sql"));
  for (const owner of [OWNER_A, OWNER_B]) {
    await asUser(owner, `insert into forge_projects values ('${owner}', 'p1', 'Project 1', 'TA-27')`);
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

const insertMapping = (owner, id, name = "Acme billing") => `insert into cost_import_mappings
  (owner_id, id, name, company_name, project_id, column_map, defaults)
  values ('${owner}', '${id}', '${name}', 'Acme', 'p1',
          '{"txnDate": "Date", "amount": "Amount", "costCode": "Cost Code"}'::jsonb, '{}'::jsonb)`;
const insertBatch = (owner, id, patch = {}) => {
  const row = { mapping: "m1", imported: 2, errors: 1, dupes: 0, rows: 3, ...patch };
  const sqlValue = (v) => (v === null ? "null" : `'${v}'`);
  return `insert into cost_import_batches
    (owner_id, id, mapping_id, mapping_name, project_id, file_name, file_fingerprint,
     row_count, imported_count, error_count, duplicate_count, imported_total)
    values ('${owner}', '${id}', ${sqlValue(row.mapping)}, 'Acme billing', 'p1',
            'billing.csv', 'filehash-${id}', ${row.rows}, ${row.imported},
            ${row.errors}, ${row.dupes}, 1500)`;
};
const insertTxn = (owner, id, patch = {}) => {
  const row = { batch: "b1", fingerprint: `fp-${id}`, ...patch };
  const sqlValue = (v) => (v === null ? "null" : `'${v}'`);
  return `insert into cost_transactions
    (owner_id, id, project_id, cost_code_id, txn_date, amount, import_batch_id, import_row_fingerprint)
    values ('${owner}', '${id}', 'p1', 'cc1', '2026-12-20', 1000,
            ${sqlValue(row.batch)}, ${sqlValue(row.fingerprint)})`;
};

describe("cost import migration", () => {
  it60("mapping + batch + imported transactions record; counts check enforced", async () => {
    await asUser(OWNER_A, insertMapping(OWNER_A, "m1"));
    await asUser(OWNER_A, insertBatch(OWNER_A, "b1"));
    await asUser(OWNER_A, insertTxn(OWNER_A, "t1"));
    const { rows } = await asUser(OWNER_A,
      "select (select count(*)::int from cost_import_mappings) as mappings,"
      + " (select imported_total::float from cost_import_batches where id = 'b1') as total,"
      + " (select import_batch_id from cost_transactions where id = 't1') as batch");
    expect(rows[0]).toMatchObject({ mappings: 1, total: 1500, batch: "b1" });
    // Counts cannot exceed the file's row count; negative counts refused.
    await expect(asUser(OWNER_A, insertBatch(OWNER_A, "bad1", { imported: 3 }))).rejects.toThrow();
    await expect(asUser(OWNER_A, insertBatch(OWNER_A, "bad2", { errors: -1 }))).rejects.toThrow();
    // Non-object column_map and unknown target refused.
    await expect(asUser(OWNER_A, `insert into cost_import_mappings
      (owner_id, id, name, column_map) values ('${OWNER_A}', 'bad3', 'X', '[]'::jsonb)`)).rejects.toThrow();
    await expect(asUser(OWNER_A, `insert into cost_import_mappings
      (owner_id, id, name, target) values ('${OWNER_A}', 'bad4', 'Y', 'daily_logs')`)).rejects.toThrow();
  });

  it60("duplicate guard: fingerprint unique per owner, nulls never collide", async () => {
    await asUser(OWNER_A, insertMapping(OWNER_A, "m1"));
    await asUser(OWNER_A, insertBatch(OWNER_A, "b1"));
    await asUser(OWNER_A, insertTxn(OWNER_A, "t1", { fingerprint: "fp-same" }));
    // Re-posting the same row (same fingerprint) is refused by the DB.
    await expect(asUser(OWNER_A, insertTxn(OWNER_A, "t2", { fingerprint: "fp-same" }))).rejects.toThrow();
    // Hand-entered rows carry null and never collide with each other.
    await asUser(OWNER_A, insertTxn(OWNER_A, "t3", { batch: null, fingerprint: null }));
    await asUser(OWNER_A, insertTxn(OWNER_A, "t4", { batch: null, fingerprint: null }));
    // The same fingerprint under another owner is a different workspace.
    await asUser(OWNER_B, insertMapping(OWNER_B, "m1"));
    await asUser(OWNER_B, insertBatch(OWNER_B, "b1"));
    await asUser(OWNER_B, insertTxn(OWNER_B, "t1", { fingerprint: "fp-same" }));
  });

  it60("deleting mapping/batch keeps history and duplicate protection", async () => {
    await asUser(OWNER_A, insertMapping(OWNER_A, "m1"));
    await asUser(OWNER_A, insertBatch(OWNER_A, "b1"));
    await asUser(OWNER_A, insertTxn(OWNER_A, "t1", { fingerprint: "fp-keep" }));
    await asUser(OWNER_A, "delete from cost_import_mappings where id = 'm1'");
    const afterMapping = await asUser(OWNER_A,
      "select mapping_id, mapping_name from cost_import_batches where id = 'b1'");
    expect(afterMapping.rows[0]).toMatchObject({ mapping_id: null, mapping_name: "Acme billing" });
    await asUser(OWNER_A, "delete from cost_import_batches where id = 'b1'");
    const afterBatch = await asUser(OWNER_A,
      "select import_batch_id, import_row_fingerprint from cost_transactions where id = 't1'");
    expect(afterBatch.rows[0]).toMatchObject({ import_batch_id: null, import_row_fingerprint: "fp-keep" });
    // Fingerprint still guards after both deletes.
    await expect(asUser(OWNER_A, insertTxn(OWNER_A, "t2", { batch: null, fingerprint: "fp-keep" })))
      .rejects.toThrow();
  });

  it60("mapping name unique case-insensitive; cross-owner refs and project delete refused", async () => {
    await asUser(OWNER_A, insertMapping(OWNER_A, "m1", "Acme billing"));
    await expect(asUser(OWNER_A, insertMapping(OWNER_A, "m2", "acme BILLING"))).rejects.toThrow();
    // B cannot reference A's mapping (B has no m1) or post into A's batch.
    await expect(asUser(OWNER_B, insertBatch(OWNER_B, "bx"))).rejects.toThrow();
    await asUser(OWNER_A, insertBatch(OWNER_A, "b1"));
    await expect(asUser(OWNER_B, insertTxn(OWNER_B, "tx"))).rejects.toThrow();
    // Default project pinned by mapping/batch cannot vanish underneath.
    await expect(asUser(OWNER_A, "delete from forge_projects where id = 'p1'")).rejects.toThrow();
  });

  it60("RLS: owner + co-owner see rows, stranger and anon see nothing", async () => {
    await asUser(OWNER_A, insertMapping(OWNER_A, "m1"));
    await asUser(OWNER_A, insertBatch(OWNER_A, "b1"));
    for (const uid of [OWNER_A, CO_OWNER]) {
      const { rows } = await asUser(uid,
        "select (select count(*)::int from cost_import_mappings) as mappings,"
        + " (select count(*)::int from cost_import_batches) as batches");
      expect(rows[0]).toMatchObject({ mappings: 1, batches: 1 });
    }
    const stranger = await asUser(OWNER_B,
      "select (select count(*)::int from cost_import_mappings) as mappings,"
      + " (select count(*)::int from cost_import_batches) as batches");
    expect(stranger.rows[0]).toMatchObject({ mappings: 0, batches: 0 });
    await expect(db.exec("set role anon; select * from cost_import_mappings")).rejects.toThrow();
    await db.exec("reset role");
  });
});
