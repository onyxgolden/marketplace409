// Fix-forward #942 (ChatGPT post-merge NEEDS CHANGES, Dec 28, 2026):
// offset-paginated discovery/allocation reads could not prove a
// consistent denominator under concurrent link changes. The snapshot
// RPC returns project links + full allocation domain + titles +
// counts from ONE SQL statement. This fixture installs the REAL
// assignments migration (20261222120000, composite FKs + RLS) and
// the new snapshot migration in PGlite, then proves: complete
// 1,001-link allocation past the PostgREST cap, cross-owner
// exclusion, counts matching arrays, forbidden-owner refusal, and
// authenticated-only EXECUTE.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const assignmentsSql = readFileSync(
  new URL("../20261222120000_schedule_work_package_assignments.sql", import.meta.url), "utf8");
const snapshotSql = readFileSync(
  new URL("../20261228210000_schedule_cost_readthrough_snapshot.sql", import.meta.url), "utf8");

const SETUP_SQL = `
  create role authenticated;
  create role anon;
  create role service_role;
  create function has_workspace_access(p_owner_id text)
  returns boolean language sql stable as $$
    select p_owner_id = current_setting('test.actor', true)
  $$;
  create table schedule_blocks (
    owner_id text not null, id text not null,
    primary key (owner_id, id)
  );
  create table forge_work_packages (
    owner_id text not null, id text not null, title text,
    primary key (owner_id, id)
  );
  grant select, insert, update, delete
    on schedule_blocks, forge_work_packages to authenticated;
`;

let db;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(SETUP_SQL);
  await db.exec(assignmentsSql);
  await db.exec(snapshotSql);
  await db.exec(`
    grant select, insert, update, delete
      on schedule_work_package_assignments to authenticated;
    insert into forge_work_packages (owner_id, id, title) values
      ('owner_1', 'pkg_shared', 'Shared Package'),
      ('owner_1', 'pkg_other', 'Other Package'),
      ('owner_2', 'pkg_shared', 'Other Owner Package');
    insert into schedule_blocks (owner_id, id)
      select 'owner_1', 'blk_' || lpad(g::text, 4, '0') from generate_series(0, 1000) g;
    insert into schedule_blocks (owner_id, id) values
      ('owner_1', 'blk_other'), ('owner_2', 'blk_x1');
    -- 1,001 owner_1 links to pkg_shared (blk_0000 is "this project"),
    -- one owner_1 link to an undiscovered package, one cross-owner
    -- link to the same package id that must never enter the split.
    insert into schedule_work_package_assignments (owner_id, id, block_id, work_package_id)
      select 'owner_1', 'a_' || lpad(g::text, 4, '0'),
             'blk_' || lpad(g::text, 4, '0'), 'pkg_shared'
      from generate_series(0, 1000) g;
    insert into schedule_work_package_assignments (owner_id, id, block_id, work_package_id) values
      ('owner_1', 'a_other', 'blk_other', 'pkg_other'),
      ('owner_2', 'a_x', 'blk_x1', 'pkg_shared');
  `);
}, 180000);
afterAll(async () => { await db.close(); });

async function snapshot(ownerId, blockIds, actor = ownerId) {
  await db.exec(`select set_config('test.actor', '${actor}', false)`);
  const { rows } = await db.query(
    "select public.schedule_cost_readthrough_snapshot($1, $2) as snap",
    [ownerId, blockIds],
  );
  return rows[0].snap;
}

describe("schedule_cost_readthrough_snapshot (#942)", () => {
  it("returns project links, the complete 1,001-link allocation domain, titles, and matching counts in one result", async () => {
    const snap = await snapshot("owner_1", ["blk_0000"]);
    expect(snap.projectAssignments).toHaveLength(1);
    expect(snap.projectAssignments[0].block_id).toBe("blk_0000");
    expect(snap.projectAssignmentCount).toBe(1);
    // Complete past the 1,000-row PostgREST cap, cross-owner and
    // undiscovered-package links excluded.
    expect(snap.allocationAssignments).toHaveLength(1001);
    expect(snap.allocationAssignmentCount).toBe(1001);
    expect(snap.allocationAssignments.every((r) => r.work_package_id === "pkg_shared")).toBe(true);
    expect(snap.allocationAssignments.some((r) => r.id === "a_x")).toBe(false);
    expect(snap.packages).toEqual([{ id: "pkg_shared", title: "Shared Package" }]);
  });

  it("a link inserted after the snapshot is fully in the next snapshot, never half in either", async () => {
    const before = await snapshot("owner_1", ["blk_0000"]);
    expect(before.allocationAssignmentCount).toBe(1001);
    await db.exec(`
      insert into schedule_blocks (owner_id, id) values ('owner_1', 'blk_new');
      insert into schedule_work_package_assignments (owner_id, id, block_id, work_package_id)
        values ('owner_1', 'a_new', 'blk_new', 'pkg_shared');
    `);
    const after = await snapshot("owner_1", ["blk_0000"]);
    expect(after.allocationAssignmentCount).toBe(1002);
    expect(after.allocationAssignments).toHaveLength(1002);
    expect(after.projectAssignmentCount).toBe(1);
    await db.exec(`
      delete from schedule_work_package_assignments where id = 'a_new';
      delete from schedule_blocks where owner_id = 'owner_1' and id = 'blk_new';
    `);
  });

  it("empty block list yields an empty snapshot, not an error", async () => {
    const snap = await snapshot("owner_1", []);
    expect(snap.projectAssignments).toEqual([]);
    expect(snap.allocationAssignments).toEqual([]);
    expect(snap.packages).toEqual([]);
    expect(snap.projectAssignmentCount).toBe(0);
    expect(snap.allocationAssignmentCount).toBe(0);
  });

  it("refuses an owner the caller has no workspace access to", async () => {
    await expect(snapshot("owner_1", ["blk_0000"], "owner_2"))
      .rejects.toThrow(/SCHED_COST_WORKSPACE_FORBIDDEN/);
  });

  it("EXECUTE is authenticated-only (public/anon revoked)", async () => {
    const { rows } = await db.query(`
      select
        has_function_privilege('authenticated',
          'public.schedule_cost_readthrough_snapshot(text, text[])', 'execute') as auth_exec,
        has_function_privilege('anon',
          'public.schedule_cost_readthrough_snapshot(text, text[])', 'execute') as anon_exec,
        has_function_privilege('public',
          'public.schedule_cost_readthrough_snapshot(text, text[])', 'execute') as public_exec
    `);
    expect(rows[0]).toEqual({ auth_exec: true, anon_exec: false, public_exec: false });
  });
});
