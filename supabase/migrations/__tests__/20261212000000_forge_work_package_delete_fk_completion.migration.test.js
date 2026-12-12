// PR #861 fix round: complete the work-package delete FK coverage
// (20261212000000). Live-check root cause: WP-0021, an empty draft
// assigned to a project, could never be deleted -- the project-link
// audit table (20261113000000) holds an ON DELETE RESTRICT FK to
// forge_work_packages, was never counted as a blocker and never
// purged, so the final DELETE threw foreign_key_violation (23503),
// which the RPC did not catch and the route genericized to a 500.
//
// This test applies the original deletions migration (20261008030000)
// then 20261212000000 against a fixture carrying every table the
// blocker counter touches, with real FK shapes, and proves:
//   (1) a project-linked draft (package-link audit rows) deletes,
//       with the tombstone written and the audit rows purged;
//   (2) an ACTIVE bust blocks with a typed blocker (no throw);
//   (3) a RETIRED bust (with revisions + change-order links) purges
//       and the package deletes;
//   (4) an ACTIVE budget allocation + lines block; a RETIRED
//       allocation (lines + batch revisions, retired control
//       estimate beneath it) purges in FK order and deletes;
//   (5) a retired permit annotation + revision purges (the gap
//       20261110070000 disclosed and deferred);
//   (6) planning-process instances + revisions purge;
//   (7) an FK from a table the counter does not know about degrades
//       to 'blocked' with the constraint name -- never a throw --
//       and the subtransaction rollback leaves no tombstone;
//   (8) the entitlement gate still raises 42501;
//   (9) regressions: active step blocks, retired step deletes;
//  (10) static FK completeness: every table with an FK to
//       forge_work_packages across all migrations is counted by the
//       blocker function or purged by the delete RPC.

import { readFileSync, readdirSync } from "node:fs";
import { describe, it, expect, beforeAll } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const ORIGINAL_MIGRATION_PATH = new URL("../20261008030000_forge_work_package_deletions.sql", import.meta.url);
const FK_COMPLETION_PATH = new URL("../20261212000000_forge_work_package_delete_fk_completion.sql", import.meta.url);
const RUNG1_PATH = new URL("../20261002120000_forge_work_management_rung1.sql", import.meta.url);
const MIGRATIONS_DIR = new URL("../", import.meta.url);

function extractFunction(sql, signature, endMarker = "$$;") {
  const start = sql.indexOf(signature);
  expect(start).toBeGreaterThan(-1);
  const end = sql.indexOf(endMarker, start);
  expect(end).toBeGreaterThan(-1);
  return sql.slice(start, end + endMarker.length);
}

const originalMigrationSql = readFileSync(ORIGINAL_MIGRATION_PATH, "utf8");
const fkCompletionSql = readFileSync(FK_COMPLETION_PATH, "utf8");
const rung1Sql = readFileSync(RUNG1_PATH, "utf8");
const nextNumberSql = extractFunction(
  rung1Sql,
  "create or replace function forge_work_next_package_number(p_owner_id text)",
);

// Minimal-but-real fixture: every table forge_work_package_deletion_
// blocker_counts touches, with the real FK shapes on the delete path
// (composite owner FKs, ON DELETE RESTRICT, revision children FK'd to
// their parents). Audit-only counted tables keep the plain stub shape
// from the 20261110070000 fixture.
const SETUP_SQL = `
  create role authenticated;
  create role anon;
  create role service_role;
  create schema auth;
  create function auth.uid()
  returns text language sql stable as $$
    select nullif(current_setting('test.actor', true), '')
  $$;
  create function has_workspace_access(p_owner text)
  returns boolean language sql stable as $$
    select p_owner = any (string_to_array(coalesce(current_setting('test.owners', true), 'owner_1'), ','))
  $$;
  create function public.forge_has_app_entitlement(p_owner_id text, p_app_key text)
  returns boolean language sql stable as $$
    select coalesce(current_setting('test.entitled', true), 'true') = 'true'
  $$;

  create table forge_work_package_sequences (
    owner_id text primary key,
    last_number integer not null default 0,
    updated_at timestamptz not null default now()
  );

  create table forge_work_packages (
    owner_id text not null,
    id text not null,
    code text not null,
    title text not null,
    status text not null default 'draft',
    designated_verifier text,
    version integer not null default 1,
    updated_by text,
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    unique (owner_id, code)
  );

  create table forge_work_package_budget_revisions (
    owner_id text not null, id text not null, package_id text not null,
    primary key (owner_id, id));
  create table forge_work_package_transitions (
    owner_id text not null, id text not null, package_id text not null,
    primary key (owner_id, id));
  create table forge_work_gate_attestations (
    owner_id text not null, id text not null, package_id text not null,
    primary key (owner_id, id));
  create table forge_work_scope_baselines (
    owner_id text not null, id text not null, package_id text not null,
    primary key (owner_id, id));
  create table forge_work_scope_changes (
    owner_id text not null, id text not null, package_id text not null,
    primary key (owner_id, id));
  create table forge_work_inspection_observations (
    owner_id text not null, id text not null, package_id text,
    primary key (owner_id, id));
  create table forge_work_gate_evaluations (
    owner_id text not null, id text not null, package_id text not null,
    primary key (owner_id, id));
  create table forge_work_gate_overrides (
    owner_id text not null, id text not null, package_id text not null,
    primary key (owner_id, id));
  create table forge_work_links (
    owner_id text not null, id text not null,
    source_domain text not null, source_type text not null, source_id text not null,
    target_domain text not null, target_type text not null, target_id text not null,
    primary key (owner_id, id));
  create table forge_work_link_confirmations (
    owner_id text not null, id text not null, link_id text not null,
    primary key (owner_id, id));
  create table forge_work_package_baselines (
    owner_id text not null, id text not null, package_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, package_id) references forge_work_packages (owner_id, id));
  create table forge_work_progress_snapshots (
    owner_id text not null, id text not null, package_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, package_id) references forge_work_packages (owner_id, id));
  create table forge_work_weekly_commitments (
    owner_id text not null, id text not null, package_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, package_id) references forge_work_packages (owner_id, id));
  create table forge_work_manpower_days (
    owner_id text not null, id text not null, package_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, package_id) references forge_work_packages (owner_id, id));
  create table forge_work_drawings (
    owner_id text not null, id text not null, package_id text not null,
    primary key (owner_id, id),
    unique (owner_id, package_id, id),
    foreign key (owner_id, package_id) references forge_work_packages (owner_id, id) on delete restrict);
  create table forge_work_progress_entries (
    owner_id text not null, id text not null, work_package_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, work_package_id) references forge_work_packages (owner_id, id) on delete restrict);

  -- Retire-only families: retired_at + ON DELETE RESTRICT to the
  -- package, revision children FK'd to the parent (real shapes).
  create table forge_work_permit_annotations (
    owner_id text not null, id text not null, work_package_id text not null,
    retired_at timestamptz,
    primary key (owner_id, id),
    foreign key (owner_id, work_package_id) references forge_work_packages (owner_id, id) on delete restrict);
  create table forge_work_permit_annotation_revisions (
    owner_id text not null, id text not null, annotation_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, annotation_id) references forge_work_permit_annotations (owner_id, id) on delete restrict);
  create table forge_work_craft_assignments (
    owner_id text not null, id text not null, work_package_id text not null,
    retired_at timestamptz,
    primary key (owner_id, id),
    foreign key (owner_id, work_package_id) references forge_work_packages (owner_id, id) on delete restrict);
  create table forge_work_craft_assignment_revisions (
    owner_id text not null, id text not null, assignment_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, assignment_id) references forge_work_craft_assignments (owner_id, id) on delete restrict);
  create table forge_work_steps (
    owner_id text not null, id text not null, work_package_id text not null,
    retired_at timestamptz,
    primary key (owner_id, id),
    unique (owner_id, work_package_id, id),
    foreign key (owner_id, work_package_id) references forge_work_packages (owner_id, id) on delete restrict);
  create table forge_work_step_order (
    owner_id text not null, work_package_id text not null,
    generation integer not null default 0,
    primary key (owner_id, work_package_id),
    foreign key (owner_id, work_package_id) references forge_work_packages (owner_id, id) on delete restrict);
  create table forge_work_step_revisions (
    owner_id text not null, id text not null, step_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, step_id) references forge_work_steps (owner_id, id) on delete restrict);
  create table forge_work_step_drawing_links (
    owner_id text not null, id text not null, work_package_id text not null,
    step_id text not null, drawing_id text, retired_at timestamptz,
    primary key (owner_id, id),
    foreign key (owner_id, work_package_id, step_id)
      references forge_work_steps (owner_id, work_package_id, id) on delete restrict,
    foreign key (owner_id, work_package_id, drawing_id)
      references forge_work_drawings (owner_id, package_id, id) on delete restrict
  );
  create table forge_work_step_drawing_link_revisions (
    owner_id text not null, id text not null, link_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, link_id)
      references forge_work_step_drawing_links (owner_id, id) on delete restrict
  );
  create table forge_work_control_estimates (
    owner_id text not null, id text not null, work_package_id text not null,
    retired_at timestamptz,
    primary key (owner_id, id),
    foreign key (owner_id, work_package_id) references forge_work_packages (owner_id, id) on delete restrict);
  create table forge_work_control_estimate_revisions (
    owner_id text not null, id text not null, estimate_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, estimate_id) references forge_work_control_estimates (owner_id, id) on delete restrict);
  create table forge_work_change_orders (
    owner_id text not null, id text not null, work_package_id text not null,
    retired_at timestamptz,
    primary key (owner_id, id),
    foreign key (owner_id, work_package_id) references forge_work_packages (owner_id, id) on delete restrict);
  create table forge_work_change_order_revisions (
    owner_id text not null, id text not null, change_order_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, change_order_id) references forge_work_change_orders (owner_id, id) on delete restrict);
  create table forge_work_craft_rates (
    owner_id text not null, id text not null, work_package_id text not null,
    retired_at timestamptz,
    primary key (owner_id, id),
    foreign key (owner_id, work_package_id) references forge_work_packages (owner_id, id) on delete restrict);
  create table forge_work_craft_rate_revisions (
    owner_id text not null, id text not null, craft_rate_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, craft_rate_id) references forge_work_craft_rates (owner_id, id) on delete restrict);

  -- Project-link audit (20261113000000): the root-cause table.
  create table forge_work_package_links (
    owner_id text not null, id text not null, package_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, package_id)
      references forge_work_packages (owner_id, id) on delete restrict);

  -- Planning-process checklist state (20261112000000).
  create table forge_work_planning_process_instances (
    owner_id text not null, id text not null, work_package_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, work_package_id)
      references forge_work_packages (owner_id, id) on delete restrict);
  create table forge_work_planning_process_revisions (
    owner_id text not null, id text not null, instance_id text,
    work_package_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, instance_id)
      references forge_work_planning_process_instances (owner_id, id) on delete restrict,
    foreign key (owner_id, work_package_id)
      references forge_work_packages (owner_id, id) on delete restrict);

  -- Busts (20261115000000).
  create table forge_work_package_busts (
    owner_id text not null, id text not null, work_package_id text not null,
    retired_at timestamptz,
    primary key (owner_id, id),
    foreign key (owner_id, work_package_id)
      references forge_work_packages (owner_id, id) on delete restrict);
  create table forge_work_package_bust_revisions (
    owner_id text not null, id text not null, bust_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, bust_id)
      references forge_work_package_busts (owner_id, id) on delete restrict);
  create table forge_work_package_bust_change_orders (
    owner_id text not null, id text not null, bust_id text not null,
    change_order_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, bust_id)
      references forge_work_package_busts (owner_id, id) on delete restrict,
    foreign key (owner_id, change_order_id)
      references forge_work_change_orders (owner_id, id) on delete restrict);

  -- Budget allocations (20261121000000): allocations FK to the
  -- control estimate as well as the package; lines FK to both the
  -- allocation (composite) and the package.
  create table forge_work_budget_allocations (
    owner_id text not null, id text not null, work_package_id text not null,
    control_estimate_id text not null, retired_at timestamptz,
    primary key (owner_id, id),
    unique (owner_id, id, work_package_id),
    foreign key (owner_id, work_package_id)
      references forge_work_packages (owner_id, id) on delete restrict,
    foreign key (owner_id, control_estimate_id)
      references forge_work_control_estimates (owner_id, id) on delete restrict);
  create table forge_work_budget_lines (
    owner_id text not null, id text not null, allocation_id text not null,
    work_package_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, allocation_id, work_package_id)
      references forge_work_budget_allocations (owner_id, id, work_package_id) on delete restrict,
    foreign key (owner_id, work_package_id)
      references forge_work_packages (owner_id, id) on delete restrict);
  create table forge_work_budget_allocation_revisions (
    owner_id text not null, id text not null, allocation_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, allocation_id)
      references forge_work_budget_allocations (owner_id, id) on delete restrict);

  -- Milestones (20261111000000 slice 9): instances FK to the
  -- package; revisions FK to the milestone.
  create table forge_work_milestones (
    owner_id text not null, id text not null, work_package_id text not null,
    retired_at timestamptz,
    primary key (owner_id, id),
    foreign key (owner_id, work_package_id)
      references forge_work_packages (owner_id, id) on delete restrict);
  create table forge_work_milestone_revisions (
    owner_id text not null, id text not null, milestone_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, milestone_id)
      references forge_work_milestones (owner_id, id) on delete restrict);

  -- Field verifications (20261120000000): counted in full (audit).
  create table forge_work_field_verifications (
    owner_id text not null, id text not null, work_package_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, work_package_id)
      references forge_work_packages (owner_id, id) on delete restrict);
  create table forge_work_field_verification_revisions (
    owner_id text not null, id text not null, verification_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, verification_id)
      references forge_work_field_verifications (owner_id, id) on delete restrict);
  create table forge_work_field_verification_links (
    owner_id text not null, id text not null, verification_id text not null,
    work_package_id text not null,
    primary key (owner_id, id),
    foreign key (owner_id, verification_id)
      references forge_work_field_verifications (owner_id, id) on delete restrict,
    foreign key (owner_id, work_package_id)
      references forge_work_packages (owner_id, id) on delete restrict);

  -- A future table the blocker counter does not know about: the
  -- defense-in-depth FK handler must degrade this to 'blocked'.
  create table forge_work_future_widget_refs (
    owner_id text not null, id text not null, work_package_id text not null,
    primary key (owner_id, id),
    constraint forge_work_future_widget_refs_package_fk
      foreign key (owner_id, work_package_id)
      references forge_work_packages (owner_id, id) on delete restrict);

  ${nextNumberSql}

  alter table forge_work_packages enable row level security;
  create policy forge_work_packages_workspace_select on forge_work_packages
    for select to authenticated using (has_workspace_access(owner_id));
  create policy forge_work_packages_workspace_insert on forge_work_packages
    for insert to authenticated with check (has_workspace_access(owner_id));
  create policy forge_work_packages_workspace_update on forge_work_packages
    for update to authenticated
    using (has_workspace_access(owner_id)) with check (has_workspace_access(owner_id));
  grant select, insert, update, delete on forge_work_packages to authenticated;
`;

let db;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SETUP_SQL);
  await db.exec(originalMigrationSql);
  await db.exec(fkCompletionSql);
  await asActor("owner_1", "owner_1");
}, 60000);

async function query(sql) {
  const result = await db.query(sql);
  return result.rows;
}

async function asActor(actor, owners) {
  await db.exec(`select set_config('test.actor', '${actor}', false)`);
  await db.exec(`select set_config('test.owners', '${owners}', false)`);
}

let seedCounter = 7000;
async function seedPackage(ownerId, overrides = {}) {
  seedCounter += 1;
  const id = overrides.id || `forge_wp_fk_${seedCounter}`;
  const code = overrides.code || `WP-FK-${seedCounter}`;
  const status = overrides.status || "draft";
  const version = overrides.version ?? 1;
  await db.exec(`
    insert into forge_work_packages (owner_id, id, code, title, status, version)
    values ('${ownerId}', '${id}', '${code}', 'FK completion probe', '${status}', ${version})`);
  return { id, code, version };
}

async function deletePackage(pkg, ownerId = "owner_1") {
  const rows = await query(`
    select forge_work_delete_empty_draft_package(
      '${ownerId}', '${pkg.id}', ${pkg.version}, '${pkg.code}') as result`);
  return rows[0].result;
}

async function packageExists(id) {
  const rows = await query(`select count(*)::int as n from forge_work_packages where id = '${id}'`);
  return rows[0].n > 0;
}

async function countRows(table, where) {
  const rows = await query(`select count(*)::int as n from ${table} where ${where}`);
  return rows[0].n;
}

describe("20261212000000 delete FK completion (PR #861 fix round)", () => {
  it("(1) a project-linked draft deletes: link audit rows purge, tombstone written", async () => {
    const pkg = await seedPackage("owner_1");
    await db.exec(`
      insert into forge_work_package_links (owner_id, id, package_id)
      values ('owner_1', 'link_${pkg.id}', '${pkg.id}')`);
    const result = await deletePackage(pkg);
    expect(result.ok).toBe(true);
    expect(result.deletion.code).toBe(pkg.code);
    expect(await packageExists(pkg.id)).toBe(false);
    expect(await countRows("forge_work_package_links", `package_id = '${pkg.id}'`)).toBe(0);
    expect(await countRows("forge_work_package_deletions", `package_id = '${pkg.id}'`)).toBe(1);
  });

  it("(2) an active bust blocks with a typed blocker, never a throw", async () => {
    const pkg = await seedPackage("owner_1");
    await db.exec(`
      insert into forge_work_package_busts (owner_id, id, work_package_id)
      values ('owner_1', 'bust_${pkg.id}', '${pkg.id}')`);
    const result = await deletePackage(pkg);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("blocked");
    expect(result.blockers).toContainEqual({ type: "busts", count: 1 });
    expect(await packageExists(pkg.id)).toBe(true);
  });

  it("(3) a retired bust with revisions and a change-order link purges and deletes", async () => {
    const pkg = await seedPackage("owner_1");
    await db.exec(`
      insert into forge_work_change_orders (owner_id, id, work_package_id, retired_at)
      values ('owner_1', 'co_${pkg.id}', '${pkg.id}', now());
      insert into forge_work_package_busts (owner_id, id, work_package_id, retired_at)
      values ('owner_1', 'bust_${pkg.id}', '${pkg.id}', now());
      insert into forge_work_package_bust_revisions (owner_id, id, bust_id)
      values ('owner_1', 'bustrev_${pkg.id}', 'bust_${pkg.id}');
      insert into forge_work_package_bust_change_orders (owner_id, id, bust_id, change_order_id)
      values ('owner_1', 'bustco_${pkg.id}', 'bust_${pkg.id}', 'co_${pkg.id}')`);
    const result = await deletePackage(pkg);
    expect(result.ok).toBe(true);
    expect(await packageExists(pkg.id)).toBe(false);
    expect(await countRows("forge_work_package_busts", `work_package_id = '${pkg.id}'`)).toBe(0);
    expect(await countRows("forge_work_package_bust_revisions", `bust_id = 'bust_${pkg.id}'`)).toBe(0);
    expect(await countRows("forge_work_package_bust_change_orders", `bust_id = 'bust_${pkg.id}'`)).toBe(0);
    expect(await countRows("forge_work_change_orders", `work_package_id = '${pkg.id}'`)).toBe(0);
  });

  it("(4a) an active budget allocation with lines blocks with typed blockers", async () => {
    const pkg = await seedPackage("owner_1");
    await db.exec(`
      insert into forge_work_control_estimates (owner_id, id, work_package_id)
      values ('owner_1', 'est_${pkg.id}', '${pkg.id}');
      insert into forge_work_budget_allocations (owner_id, id, work_package_id, control_estimate_id)
      values ('owner_1', 'alloc_${pkg.id}', '${pkg.id}', 'est_${pkg.id}');
      insert into forge_work_budget_lines (owner_id, id, allocation_id, work_package_id)
      values ('owner_1', 'line_${pkg.id}', 'alloc_${pkg.id}', '${pkg.id}')`);
    const result = await deletePackage(pkg);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("blocked");
    expect(result.blockers).toContainEqual({ type: "budget_allocations", count: 1 });
    expect(result.blockers).toContainEqual({ type: "budget_lines", count: 1 });
    expect(await packageExists(pkg.id)).toBe(true);
  });

  it("(4b) a retired allocation (lines + revisions, retired estimate) purges in FK order and deletes", async () => {
    const pkg = await seedPackage("owner_1");
    await db.exec(`
      insert into forge_work_control_estimates (owner_id, id, work_package_id, retired_at)
      values ('owner_1', 'est_${pkg.id}', '${pkg.id}', now());
      insert into forge_work_control_estimate_revisions (owner_id, id, estimate_id)
      values ('owner_1', 'estrev_${pkg.id}', 'est_${pkg.id}');
      insert into forge_work_budget_allocations (owner_id, id, work_package_id, control_estimate_id, retired_at)
      values ('owner_1', 'alloc_${pkg.id}', '${pkg.id}', 'est_${pkg.id}', now());
      insert into forge_work_budget_lines (owner_id, id, allocation_id, work_package_id)
      values ('owner_1', 'line_${pkg.id}', 'alloc_${pkg.id}', '${pkg.id}');
      insert into forge_work_budget_allocation_revisions (owner_id, id, allocation_id)
      values ('owner_1', 'allocrev_${pkg.id}', 'alloc_${pkg.id}')`);
    const result = await deletePackage(pkg);
    expect(result.ok).toBe(true);
    expect(await packageExists(pkg.id)).toBe(false);
    expect(await countRows("forge_work_budget_allocations", `work_package_id = '${pkg.id}'`)).toBe(0);
    expect(await countRows("forge_work_budget_lines", `work_package_id = '${pkg.id}'`)).toBe(0);
    expect(await countRows("forge_work_budget_allocation_revisions", `allocation_id = 'alloc_${pkg.id}'`)).toBe(0);
    expect(await countRows("forge_work_control_estimates", `work_package_id = '${pkg.id}'`)).toBe(0);
    expect(await countRows("forge_work_control_estimate_revisions", `estimate_id = 'est_${pkg.id}'`)).toBe(0);
  });

  it("(5) a retired permit annotation with a revision purges and deletes (the 20261110070000 disclosed gap)", async () => {
    const pkg = await seedPackage("owner_1");
    await db.exec(`
      insert into forge_work_permit_annotations (owner_id, id, work_package_id, retired_at)
      values ('owner_1', 'ann_${pkg.id}', '${pkg.id}', now());
      insert into forge_work_permit_annotation_revisions (owner_id, id, annotation_id)
      values ('owner_1', 'annrev_${pkg.id}', 'ann_${pkg.id}')`);
    const result = await deletePackage(pkg);
    expect(result.ok).toBe(true);
    expect(await packageExists(pkg.id)).toBe(false);
    expect(await countRows("forge_work_permit_annotations", `work_package_id = '${pkg.id}'`)).toBe(0);
    expect(await countRows("forge_work_permit_annotation_revisions", `annotation_id = 'ann_${pkg.id}'`)).toBe(0);
  });

  it("(6) planning-process instances and revisions purge and the package deletes", async () => {
    const pkg = await seedPackage("owner_1");
    await db.exec(`
      insert into forge_work_planning_process_instances (owner_id, id, work_package_id)
      values ('owner_1', 'inst_${pkg.id}', '${pkg.id}');
      insert into forge_work_planning_process_revisions (owner_id, id, instance_id, work_package_id)
      values ('owner_1', 'instrev_${pkg.id}', 'inst_${pkg.id}', '${pkg.id}')`);
    const result = await deletePackage(pkg);
    expect(result.ok).toBe(true);
    expect(await packageExists(pkg.id)).toBe(false);
    expect(await countRows("forge_work_planning_process_instances", `work_package_id = '${pkg.id}'`)).toBe(0);
    expect(await countRows("forge_work_planning_process_revisions", `work_package_id = '${pkg.id}'`)).toBe(0);
  });

  it("(6b) an active milestone blocks; a retired milestone with a revision purges and deletes", async () => {
    const active = await seedPackage("owner_1");
    await db.exec(`
      insert into forge_work_milestones (owner_id, id, work_package_id)
      values ('owner_1', 'ms_${active.id}', '${active.id}')`);
    const blocked = await deletePackage(active);
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toBe("blocked");
    expect(blocked.blockers).toContainEqual({ type: "milestones", count: 1 });
    expect(await packageExists(active.id)).toBe(true);

    const retired = await seedPackage("owner_1");
    await db.exec(`
      insert into forge_work_milestones (owner_id, id, work_package_id, retired_at)
      values ('owner_1', 'ms_${retired.id}', '${retired.id}', now());
      insert into forge_work_milestone_revisions (owner_id, id, milestone_id)
      values ('owner_1', 'msrev_${retired.id}', 'ms_${retired.id}')`);
    const result = await deletePackage(retired);
    expect(result.ok).toBe(true);
    expect(await packageExists(retired.id)).toBe(false);
    expect(await countRows("forge_work_milestones", `work_package_id = '${retired.id}'`)).toBe(0);
    expect(await countRows("forge_work_milestone_revisions", `milestone_id = 'ms_${retired.id}'`)).toBe(0);
  });

  it("(7) an unknown future FK degrades to blocked with the constraint name; rollback leaves no tombstone", async () => {
    const pkg = await seedPackage("owner_1");
    await db.exec(`
      insert into forge_work_package_links (owner_id, id, package_id)
      values ('owner_1', 'link_${pkg.id}', '${pkg.id}');
      insert into forge_work_future_widget_refs (owner_id, id, work_package_id)
      values ('owner_1', 'widget_${pkg.id}', '${pkg.id}')`);
    const result = await deletePackage(pkg);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("blocked");
    expect(result.constraint).toBe("forge_work_future_widget_refs_package_fk");
    // The subtransaction rolled back: package intact, link audit row
    // intact, and no tombstone was written.
    expect(await packageExists(pkg.id)).toBe(true);
    expect(await countRows("forge_work_package_links", `package_id = '${pkg.id}'`)).toBe(1);
    expect(await countRows("forge_work_package_deletions", `package_id = '${pkg.id}'`)).toBe(0);
  });

  it("(8) the entitlement gate still raises 42501 from the blocker counter", async () => {
    const pkg = await seedPackage("owner_1");
    await db.exec(`select set_config('test.entitled', 'false', false)`);
    await expect(query(`
      select forge_work_package_deletion_blocker_counts('owner_1', '${pkg.id}') as counts`))
      .rejects.toThrow(/FORGE_TRIAL_ENTITLEMENT_REQUIRED/);
    await db.exec(`select set_config('test.entitled', 'true', false)`);
  });

  it("(9) regressions: an active step blocks; a retired step deletes", async () => {
    const active = await seedPackage("owner_1");
    await db.exec(`
      insert into forge_work_steps (owner_id, id, work_package_id)
      values ('owner_1', 'step_${active.id}', '${active.id}')`);
    const blocked = await deletePackage(active);
    expect(blocked.ok).toBe(false);
    expect(blocked.blockers).toContainEqual({ type: "steps", count: 1 });

    const retired = await seedPackage("owner_1");
    await db.exec(`
      insert into forge_work_steps (owner_id, id, work_package_id, retired_at)
      values ('owner_1', 'step_${retired.id}', '${retired.id}', now());
      insert into forge_work_step_revisions (owner_id, id, step_id)
      values ('owner_1', 'steprev_${retired.id}', 'step_${retired.id}');
      insert into forge_work_step_order (owner_id, work_package_id)
      values ('owner_1', '${retired.id}')`);
    const result = await deletePackage(retired);
    expect(result.ok).toBe(true);
    expect(await packageExists(retired.id)).toBe(false);
  });

  it("(10) static FK completeness: every FK-to-packages table is counted or purged", () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql"));
    const fkTables = new Set();
    for (const file of files) {
      const sql = readFileSync(new URL(file, MIGRATIONS_DIR), "utf8");
      // CREATE TABLE blocks whose body references forge_work_packages.
      const createRe = /create table(?: if not exists)? (?:public\.)?(\w+)/gi;
      let match;
      const starts = [];
      while ((match = createRe.exec(sql)) !== null) {
        starts.push({ name: match[1], index: match.index });
      }
      starts.forEach((entry, i) => {
        const end = i + 1 < starts.length ? starts[i + 1].index : sql.length;
        const block = sql.slice(entry.index, end);
        if (/references (?:public\.)?forge_work_packages \(owner_id, id\)/.test(block)) {
          fkTables.add(entry.name);
        }
      });
      // ALTER TABLE ... ADD FK to forge_work_packages.
      const alterRe = /alter table (?:public\.)?(\w+)[^;]*?references (?:public\.)?forge_work_packages \(owner_id, id\)/gis;
      while ((match = alterRe.exec(sql)) !== null) {
        fkTables.add(match[1]);
      }
    }
    expect(fkTables.size).toBeGreaterThan(15);
    // The deletions tombstone is the one deliberate exception: its
    // package_id is plain text with NO foreign key (it must survive
    // the package row it records), so it can never block a delete.
    // It can only enter fkTables through a text-slice false positive.
    fkTables.delete("forge_work_package_deletions");
    const countedOrPurged = new Set([
      // Counted in forge_work_package_deletion_blocker_counts.
      "forge_work_package_budget_revisions", "forge_work_package_transitions",
      "forge_work_gate_attestations", "forge_work_scope_baselines",
      "forge_work_scope_changes", "forge_work_inspection_observations",
      "forge_work_gate_evaluations", "forge_work_gate_overrides",
      "forge_work_package_baselines", "forge_work_progress_snapshots",
      "forge_work_weekly_commitments", "forge_work_manpower_days",
      "forge_work_drawings", "forge_work_progress_entries",
      "forge_work_permit_annotations", "forge_work_craft_assignments",
      "forge_work_steps", "forge_work_control_estimates",
      "forge_work_change_orders", "forge_work_craft_rates",
      "forge_work_field_verifications", "forge_work_field_verification_links",
      "forge_work_package_busts", "forge_work_budget_allocations",
      "forge_work_budget_lines", "forge_work_milestones",
      // Purged by forge_work_delete_empty_draft_package.
      "forge_work_package_links", "forge_work_planning_process_instances",
      "forge_work_planning_process_revisions", "forge_work_step_order",
    ]);
    const uncovered = [...fkTables].filter((t) => !countedOrPurged.has(t));
    expect(uncovered).toEqual([]);
    // And the migration text itself must name every covered table in
    // a count arm or a purge delete -- the allowlist above is checked
    // against the SQL, not trusted on its own.
    for (const table of countedOrPurged) {
      expect(fkCompletionSql).toContain(table);
    }
  });
});
