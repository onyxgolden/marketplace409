// PR #861 fix round 2 — purge authorization + writer serialization
// proof (ChatGPT NEEDS CHANGES at 6f97dfd8, P1).
//
// FR1's fixture passed while the real chain failed: the slice-9
// migration (20261115000000) installs an unconditional BEFORE UPDATE
// OR DELETE immutability trigger on forge_work_package_bust_revisions,
// and FR1's delete RPC purged those rows. This suite therefore
// applies the FULL migration chain (every file in
// supabase/migrations, in order) in PGlite — real PostgreSQL with
// the real triggers installed — and proves:
//
//   - Chain integrity: the only migrations that fail on a fresh
//     database are the two known production data-repairs that
//     require pre-existing rows (20260911010000 rentec date repair,
//     20261110030000 r17 team repair). Any new chain break fails
//     this suite by name.
//   - Effective trigger definitions at chain end: the bust-revision
//     trigger honors exactly one DELETE shape (transaction-local
//     purge authorization naming the package, retired bust only);
//     the field-verification immutability trigger — the only other
//     immutability trigger in the purge families, on a table the
//     RPC never deletes — stays unconditional; no trigger on any
//     purged table is disabled.
//   - Direct DELETE/UPDATE of a bust revision outside the RPC still
//     raises (no authorization, wrong-package authorization, active
//     bust, and UPDATE-with-authorization shapes).
//   - The eligible delete succeeds through the RPC with every
//     retired family present (busts + revisions + change-order
//     links, allocations + revisions + lines, milestones +
//     revisions, steps + revisions + drawing links + link
//     revisions + step order, permit annotations + revisions, craft
//     assignments + revisions, control estimates + revisions,
//     change orders + revisions, craft rates + revisions, planning
//     instances + revisions, package links): package gone,
//     tombstone present, every family row purged, and a control
//     package's identical rows untouched.
//   - An active bust blocks the delete and nothing purges (atomic:
//     revisions intact, no tombstone).
//   - An unauthorized purge attempt inside a transaction rolls back
//     atomically (a partially-authorized sequence leaves no partial
//     state).
//   - Writer serialization, sequential legs through the real RPCs:
//     reopen-then-delete is blocked with the reopened bust counted;
//     delete-then-reopen fails because the bust is gone.
//   - Writer serialization, concurrent leg (real PostgreSQL subset
//     below): delete RPC vs bust-reopen RPC fired concurrently —
//     exactly one consistent outcome every time (delete wins: bust
//     gone with the package; reopen wins: delete blocked, bust
//     active with history intact). Never an active bust deleted,
//     never a half-purged package.
//
// The real-PostgreSQL subset runs against a scratch PG16 cluster
// when the binaries exist and SKIPS LOUDLY — never silently — when
// they do not (PGlite is single-connection, so true concurrency
// cannot be proven there).

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import { tmpdir } from "node:os";
import { PGlite } from "@electric-sql/pglite";
import { Client } from "pg";

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(HERE, "..", "..", "..", "supabase", "migrations");

const OWNER = "11111111-1111-4111-8111-111111111111";

// The two production data-repair migrations that require rows a
// fresh database does not have. Everything else must apply cleanly.
const KNOWN_CHAIN_FAILURES = [
  "20260911010000_correct_rentec_2005_dates_to_2015.sql",
  "20261110030000_rental_admin_r17_team_repair.sql",
];

// Supabase-provided substrate the chain assumes (roles, auth stubs,
// storage stubs). auth.uid() reads the test.actor setting so tests
// can act as the owner.
const SUBSTRATE_SQL = `
  create role authenticated;
  create role anon;
  create role service_role;
  create role authenticator;
  create schema if not exists auth;
  create schema if not exists extensions;
  create schema if not exists storage;
  create schema if not exists realtime;
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.actor', true), '')::uuid $$;
  create function auth.role() returns text language sql stable as $$ select nullif(current_setting('test.role', true), '') $$;
  create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
  create table if not exists auth.users (id uuid primary key, email text);
  create table if not exists storage.buckets (
    id text primary key, name text, owner uuid, created_at timestamptz default now(),
    updated_at timestamptz default now(), public boolean default false,
    avif_autodetection boolean default false, file_size_limit bigint,
    allowed_mime_types text[], owner_id text
  );
  create table if not exists storage.objects (
    id uuid primary key default gen_random_uuid(), bucket_id text, name text,
    owner uuid, owner_id text, created_at timestamptz default now(),
    updated_at timestamptz default now(), last_accessed_at timestamptz default now(),
    metadata jsonb, path_tokens text[], version text, user_metadata jsonb
  );
  create function storage.foldername(name text) returns text[] language sql immutable as $$ select string_to_array(name, '/') $$;
  create function storage.filename(name text) returns text language sql immutable as $$ select split_part(name, '/', -1) $$;
`;

function migrationFiles() {
  return readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
}

async function applyChain(execOne) {
  const failures = [];
  for (const file of migrationFiles()) {
    try {
      await execOne(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
    } catch (error) {
      failures.push({ file, message: String(error?.message || error) });
    }
  }
  return failures;
}

const PURGED_TABLES = [
  "forge_work_package_links",
  "forge_work_planning_process_revisions",
  "forge_work_planning_process_instances",
  "forge_work_package_bust_change_orders",
  "forge_work_package_bust_revisions",
  "forge_work_package_busts",
  "forge_work_budget_lines",
  "forge_work_budget_allocation_revisions",
  "forge_work_budget_allocations",
  "forge_work_milestone_revisions",
  "forge_work_milestones",
  "forge_work_step_drawing_link_revisions",
  "forge_work_step_drawing_links",
  "forge_work_step_revisions",
  "forge_work_steps",
  "forge_work_step_order",
  "forge_work_permit_annotation_revisions",
  "forge_work_permit_annotations",
  "forge_work_craft_assignment_revisions",
  "forge_work_craft_assignments",
  "forge_work_control_estimate_revisions",
  "forge_work_control_estimates",
  "forge_work_change_order_revisions",
  "forge_work_change_orders",
  "forge_work_craft_rate_revisions",
  "forge_work_craft_rates",
];

// Seeds one package carrying every purgeable family in retired
// state (the shape an eligible delete must purge), plus optionally
// an active bust. Direct inserts: the point is the real schema,
// checks, FKs, and triggers — not the create RPCs.
function seedSql(pkgId, code, { activeBust = false } = {}) {
  const bustStatus = activeBust ? "OPEN" : "RETIRED";
  const bustRetired = activeBust ? "null, null" : "now(), '" + OWNER + "'";
  const bustDisposition = activeBust ? "null" : "'No longer valid'";
  const bustVersion = activeBust ? 1 : 2;
  return `
  insert into forge_work_packages (owner_id, id, code, title)
    values ('${OWNER}', '${pkgId}', '${code}', 'Delete proof ${code}');
  insert into forge_work_control_estimates
    (owner_id, id, work_package_id, original_control_estimate_cents,
     current_estimate_cents, version, retired_at, retired_by, created_by, updated_by)
    values ('${OWNER}', 'ce_${pkgId}', '${pkgId}', 100000, 100000, 2, now(), '${OWNER}', '${OWNER}', '${OWNER}');
  insert into forge_work_control_estimate_revisions
    (owner_id, id, estimate_id, version, actor_id, action)
    values ('${OWNER}', 'cer_${pkgId}', 'ce_${pkgId}', 1, '${OWNER}', 'create');
  insert into forge_work_budget_allocations
    (owner_id, id, work_package_id, control_estimate_id, control_estimate_version,
     allocated_total_cents, version, retired_at, retired_by, created_by, updated_by)
    values ('${OWNER}', 'ba_${pkgId}', '${pkgId}', 'ce_${pkgId}', 1, 100000, 2, now(), '${OWNER}', '${OWNER}', '${OWNER}');
  insert into forge_work_budget_allocation_revisions
    (owner_id, id, allocation_id, version, actor_id, action)
    values ('${OWNER}', 'bar_${pkgId}', 'ba_${pkgId}', 1, '${OWNER}', 'create');
  insert into forge_work_budget_lines
    (owner_id, id, allocation_id, work_package_id, category, description, amount_cents)
    values ('${OWNER}', 'bl_${pkgId}', 'ba_${pkgId}', '${pkgId}', 'labor', 'Labor line', 50000);
  insert into forge_work_milestones
    (owner_id, id, work_package_id, milestone_number, description,
     complexity_tier_selected, anchor_date, planned_date, version,
     retired_at, retired_by, created_by, updated_by)
    values ('${OWNER}', 'ms_${pkgId}', '${pkgId}', 1, 'Gate milestone',
     'standard', '2026-12-01', '2026-12-10', 2, now(), '${OWNER}', '${OWNER}', '${OWNER}');
  insert into forge_work_milestone_revisions
    (owner_id, id, milestone_id, version, actor_id, action)
    values ('${OWNER}', 'msr_${pkgId}', 'ms_${pkgId}', 1, '${OWNER}', 'create');
  insert into forge_work_package_busts
    (owner_id, id, work_package_id, scope_type, dimension, source_fingerprint,
     comparison_as_of, unit, planned_value, observed_value, variance_value,
     evidence_summary, status, disposition_reason, version, retired_at,
     retired_by, created_by, updated_by)
    values ('${OWNER}', 'bust_${pkgId}', '${pkgId}', 'PACKAGE', 'SCHEDULE_DAYS',
     'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '2026-12-01', 'DAYS', 5, 8, 3,
     'Schedule slipped by three days total.', '${bustStatus}', ${bustDisposition},
     ${bustVersion}, ${bustRetired}, '${OWNER}', '${OWNER}');
  insert into forge_work_package_bust_revisions
    (owner_id, id, bust_id, version, actor_id, action)
    values ('${OWNER}', 'br1_${pkgId}', 'bust_${pkgId}', 1, '${OWNER}', 'create');
  insert into forge_work_package_bust_revisions
    (owner_id, id, bust_id, version, actor_id, action)
    values ('${OWNER}', 'br2_${pkgId}', 'bust_${pkgId}', 2, '${OWNER}', 'retire');
  insert into forge_work_change_orders
    (owner_id, id, work_package_id, change_order_number, type, description,
     status, version, retired_at, retired_by, created_by, updated_by)
    values ('${OWNER}', 'co_${pkgId}', '${pkgId}', 1, 'other', 'Change order',
     'estimated', 2, now(), '${OWNER}', '${OWNER}', '${OWNER}');
  insert into forge_work_change_order_revisions
    (owner_id, id, change_order_id, version, actor_id, action)
    values ('${OWNER}', 'cor_${pkgId}', 'co_${pkgId}', 1, '${OWNER}', 'create');
  insert into forge_work_package_bust_change_orders
    (owner_id, id, bust_id, change_order_id, linked_by)
    values ('${OWNER}', 'bco_${pkgId}', 'bust_${pkgId}', 'co_${pkgId}', '${OWNER}');
  insert into forge_work_steps
    (owner_id, id, work_package_id, title, sequence_no, version,
     retired_at, retired_by, created_by, updated_by)
    values ('${OWNER}', 'step_${pkgId}', '${pkgId}', 'Step one', 1, 2,
     now(), '${OWNER}', '${OWNER}', '${OWNER}');
  insert into forge_work_step_revisions
    (owner_id, id, step_id, version, actor_id, action)
    values ('${OWNER}', 'sr_${pkgId}', 'step_${pkgId}', 1, '${OWNER}', 'create');
  insert into forge_work_step_drawing_links
    (owner_id, id, work_package_id, step_id, drawing_id, original_drawing_id,
     version, retired_at, retired_by, created_by)
    values ('${OWNER}', 'sdl_${pkgId}', '${pkgId}', 'step_${pkgId}', null,
     'forge_wd_1', 2, now(), '${OWNER}', '${OWNER}');
  insert into forge_work_step_drawing_link_revisions
    (owner_id, id, link_id, version, actor_id, action)
    values ('${OWNER}', 'sdlr_${pkgId}', 'sdl_${pkgId}', 1, '${OWNER}', 'create');
  insert into forge_work_step_order (owner_id, work_package_id, generation)
    values ('${OWNER}', '${pkgId}', 1);
  insert into forge_work_permit_annotations
    (owner_id, id, work_package_id, target_kind, label, url, version,
     retired_at, retired_by, created_by, updated_by)
    values ('${OWNER}', 'pa_${pkgId}', '${pkgId}', 'package', 'Permit',
     'https://example.com/permit', 2, now(), '${OWNER}', '${OWNER}', '${OWNER}');
  insert into forge_work_permit_annotation_revisions
    (owner_id, id, annotation_id, version, actor_id, action)
    values ('${OWNER}', 'par_${pkgId}', 'pa_${pkgId}', 1, '${OWNER}', 'create');
  insert into forge_work_craft_assignments
    (owner_id, id, work_package_id, work_date, craft_key, craft_label,
     shift_kind, shift_key, crew_size, hours_per_person, version,
     retired_at, retired_by, created_by, updated_by)
    values ('${OWNER}', 'ca_${pkgId}', '${pkgId}', '2026-12-01', 'pipefitter',
     'Pipefitter', 'day', 'day', 4, 10, 2, now(), '${OWNER}', '${OWNER}', '${OWNER}');
  insert into forge_work_craft_assignment_revisions
    (owner_id, id, assignment_id, version, actor_id, action)
    values ('${OWNER}', 'car_${pkgId}', 'ca_${pkgId}', 1, '${OWNER}', 'create');
  insert into forge_work_craft_rates
    (owner_id, id, work_package_id, craft_key, craft_label,
     rate_cents_per_hour, version, retired_at, retired_by, created_by, updated_by)
    values ('${OWNER}', 'cr_${pkgId}', '${pkgId}', 'pipefitter', 'Pipefitter',
     8500, 2, now(), '${OWNER}', '${OWNER}', '${OWNER}');
  insert into forge_work_craft_rate_revisions
    (owner_id, id, craft_rate_id, version, actor_id, action)
    values ('${OWNER}', 'crr_${pkgId}', 'cr_${pkgId}', 1, '${OWNER}', 'create');
  -- Planning instances are auto-created by the package-insert
  -- trigger (one per template step); reference the first one for
  -- the revision seed instead of inserting an instance manually.
  insert into forge_work_planning_process_revisions
    (owner_id, id, instance_id, work_package_id, actor_id, action,
     old_status, new_status, request_id)
    select '${OWNER}', 'ppr_${pkgId}', id, '${pkgId}', '${OWNER}',
     'status_change', 'N/A', 'In-Progress', 'req-${pkgId}'
    from forge_work_planning_process_instances
    where owner_id = '${OWNER}' and work_package_id = '${pkgId}'
    order by template_step_id limit 1;
  insert into forge_work_package_links
    (owner_id, id, package_id, actor_id, request_id)
    values ('${OWNER}', 'pl_${pkgId}', '${pkgId}', '${OWNER}', 'req-link-${pkgId}');
  `;
}

const WORKSPACE_SQL = `
  insert into forge_workspaces (owner_id, status, created_by, updated_by)
    values ('${OWNER}', 'active', '${OWNER}', '${OWNER}');
  insert into forge_app_entitlements (owner_id, app_key, status, source, granted_by)
    values ('${OWNER}', 'planner', 'active', 'owner_manual', '${OWNER}');
`;

async function countRows(query, table, pkgId) {
  const fk = {
    forge_work_package_links: "package_id",
    forge_work_planning_process_revisions: "work_package_id",
    forge_work_planning_process_instances: "work_package_id",
    forge_work_package_bust_change_orders: null,
    forge_work_package_bust_revisions: null,
    forge_work_package_busts: "work_package_id",
    forge_work_budget_lines: "work_package_id",
    forge_work_budget_allocation_revisions: null,
    forge_work_budget_allocations: "work_package_id",
    forge_work_milestone_revisions: null,
    forge_work_milestones: "work_package_id",
    forge_work_step_drawing_link_revisions: null,
    forge_work_step_drawing_links: "work_package_id",
    forge_work_step_revisions: null,
    forge_work_steps: "work_package_id",
    forge_work_step_order: "work_package_id",
    forge_work_permit_annotation_revisions: null,
    forge_work_permit_annotations: "work_package_id",
    forge_work_craft_assignment_revisions: null,
    forge_work_craft_assignments: "work_package_id",
    forge_work_control_estimate_revisions: null,
    forge_work_control_estimates: "work_package_id",
    forge_work_change_order_revisions: null,
    forge_work_change_orders: "work_package_id",
    forge_work_craft_rate_revisions: null,
    forge_work_craft_rates: "work_package_id",
  }[table];
  // Revision/link tables carry no package column; their seeded ids
  // embed the package id, so count by id suffix.
  const sql = fk
    ? `select count(*)::int as n from ${table} where owner_id = '${OWNER}' and ${fk} = '${pkgId}'`
    : `select count(*)::int as n from ${table} where owner_id = '${OWNER}' and id like '%\\_${pkgId}' escape '\\'`;
  const { rows } = await query(sql);
  return rows[0].n;
}

describe("package delete purge authorization (FR2, full chain)", () => {
  let db;
  let failures;

  const query = (sql) => db.query(sql);

  async function callDelete(pkgId, code, version = 1) {
    const { rows } = await query(
      `select forge_work_delete_empty_draft_package('${OWNER}', '${pkgId}', ${version}, '${code}') as result`,
    );
    return rows[0].result;
  }

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(SUBSTRATE_SQL);
    failures = await applyChain((sql) => db.exec(sql));
    await db.exec(`select set_config('test.actor', '${OWNER}', false)`);
    await db.exec(WORKSPACE_SQL);
  }, 180000);

  afterAll(async () => {
    await db?.close();
  });

  it("applies the full chain with only the two known data-repair failures", () => {
    expect(failures.map((f) => f.file)).toEqual(KNOWN_CHAIN_FAILURES);
  });

  it("installs the scoped purge authorization on the bust-revision trigger, and only there", async () => {
    const { rows } = await query(`
      select pg_get_functiondef(p.oid) as def
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname = 'forge_work_package_bust_revisions_immutable'
    `);
    expect(rows).toHaveLength(1);
    expect(rows[0].def).toContain("forge_work.delete_purge_package_id");
    expect(rows[0].def).toContain("retired_at is not null");
    expect(rows[0].def).toContain("tg_op = 'DELETE'");

    // The only other immutability trigger in the purge families
    // guards field-verification revisions — a table the delete RPC
    // never touches. It must stay unconditional.
    const { rows: fv } = await query(`
      select pg_get_functiondef(p.oid) as def
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname = 'forge_work_field_verification_revisions_immutable'
    `);
    expect(fv).toHaveLength(1);
    expect(fv[0].def).not.toContain("delete_purge_package_id");
  });

  it("leaves every trigger on purged tables enabled (no global disable)", async () => {
    const tableList = PURGED_TABLES.map((t) => `'${t}'`).join(", ");
    const { rows } = await query(`
      select c.relname as tbl, t.tgname, t.tgenabled
      from pg_trigger t join pg_class c on c.oid = t.tgrelid
      where not t.tgisinternal
        and c.relname = any(array[${tableList}])
    `);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.tgenabled, `${row.tbl}.${row.tgname}`).toBe("O");
    }
  });

  it("refuses a direct bust-revision DELETE with no purge authorization", async () => {
    await db.exec(seedSql("wp_t1", "WP-T001"));
    await expect(
      query(`delete from forge_work_package_bust_revisions where id = 'br1_wp_t1'`),
    ).rejects.toThrow(/append-only/);
  });

  // Runs fn inside an explicit transaction with the purge
  // authorization set to pkgId (transaction-local, exactly as the
  // delete RPC sets it), always rolling back at the end.
  async function withPurgeAuthorization(pkgId, fn) {
    await db.exec("begin");
    try {
      await db.exec(
        `select set_config('forge_work.delete_purge_package_id', '${pkgId}', true)`,
      );
      return await fn();
    } finally {
      await db.exec("rollback");
    }
  }

  it("refuses a direct bust-revision DELETE authorized for a different package", async () => {
    await db.exec(seedSql("wp_t2", "WP-T002"));
    await withPurgeAuthorization("wp_other", async () => {
      await expect(
        query(`delete from forge_work_package_bust_revisions where id = 'br1_wp_t2'`),
      ).rejects.toThrow(/append-only/);
    });
  });

  it("refuses a direct bust-revision DELETE for an active bust even with authorization", async () => {
    await db.exec(seedSql("wp_t3", "WP-T003", { activeBust: true }));
    await withPurgeAuthorization("wp_t3", async () => {
      await expect(
        query(`delete from forge_work_package_bust_revisions where id = 'br1_wp_t3'`),
      ).rejects.toThrow(/append-only/);
    });
  });

  it("refuses a bust-revision UPDATE even with purge authorization", async () => {
    await db.exec(seedSql("wp_t4", "WP-T004"));
    await withPurgeAuthorization("wp_t4", async () => {
      await expect(
        query(`update forge_work_package_bust_revisions set action = 'update' where id = 'br1_wp_t4'`),
      ).rejects.toThrow(/append-only/);
    });
  });

  it("deletes an eligible package with every retired family present, via the RPC", async () => {
    await db.exec(seedSql("wp_t5", "WP-T005"));
    await db.exec(seedSql("wp_t5c", "WP-T005C"));
    const result = await callDelete("wp_t5", "WP-T005");
    expect(result.ok).toBe(true);
    expect(result.deletion.code).toBe("WP-T005");

    const { rows: pkg } = await query(
      `select count(*)::int as n from forge_work_packages where id = 'wp_t5'`,
    );
    expect(pkg[0].n).toBe(0);
    const { rows: tomb } = await query(
      `select count(*)::int as n from forge_work_package_deletions where package_id = 'wp_t5'`,
    );
    expect(tomb[0].n).toBe(1);
    for (const table of PURGED_TABLES) {
      expect(await countRows(query, table, "wp_t5"), table).toBe(0);
    }
    // The control package's identical retired rows are untouched.
    for (const table of PURGED_TABLES) {
      expect(await countRows(query, table, "wp_t5c"), table).toBeGreaterThan(0);
    }
  });

  it("blocks on an active bust and purges nothing (atomic)", async () => {
    await db.exec(seedSql("wp_t6", "WP-T006", { activeBust: true }));
    const result = await callDelete("wp_t6", "WP-T006");
    expect(result.ok).toBe(false);
    expect(result.error).toBe("blocked");
    expect(result.blockers).toContainEqual(
      expect.objectContaining({ type: "busts", count: 1 }),
    );
    expect(await countRows(query, "forge_work_package_bust_revisions", "wp_t6")).toBe(2);
    expect(await countRows(query, "forge_work_package_busts", "wp_t6")).toBe(1);
    const { rows: tomb } = await query(
      `select count(*)::int as n from forge_work_package_deletions where package_id = 'wp_t6'`,
    );
    expect(tomb[0].n).toBe(0);
  });

  it("rolls back an unauthorized purge attempt atomically (no partial state)", async () => {
    await db.exec(seedSql("wp_t7", "WP-T007"));
    await db.exec(seedSql("wp_t7b", "WP-T007B", { activeBust: true }));
    // Authorized for wp_t7 (first delete succeeds), then an
    // unauthorized delete of wp_t7b's active-bust revision raises;
    // rolling back must restore BOTH revisions.
    await db.exec("begin");
    await db.exec(
      `select set_config('forge_work.delete_purge_package_id', 'wp_t7', true)`,
    );
    await query(`delete from forge_work_package_bust_revisions where id = 'br1_wp_t7'`);
    await expect(
      query(`delete from forge_work_package_bust_revisions where id = 'br1_wp_t7b'`),
    ).rejects.toThrow(/append-only/);
    await db.exec("rollback");
    expect(await countRows(query, "forge_work_package_bust_revisions", "wp_t7")).toBe(2);
    expect(await countRows(query, "forge_work_package_bust_revisions", "wp_t7b")).toBe(2);
  });

  it("serializes reopen-then-delete: the reopened bust blocks the delete", async () => {
    await db.exec(seedSql("wp_t8", "WP-T008"));
    const { rows } = await query(`
      select status, retired_at from forge_work_package_bust_transition(
        '${OWNER}', 'bust_wp_t8', 2, 'UNDER_REVIEW', null, null, 'Reopen for review')
    `);
    expect(rows[0].status).toBe("UNDER_REVIEW");
    expect(rows[0].retired_at).toBeNull();

    const result = await callDelete("wp_t8", "WP-T008");
    expect(result.ok).toBe(false);
    expect(result.error).toBe("blocked");
    expect(result.blockers).toContainEqual(
      expect.objectContaining({ type: "busts", count: 1 }),
    );
    // History intact: create + retire + reopen revisions (the
    // reopen revision's id is RPC-generated, so count by bust).
    const { rows: revs } = await query(
      `select count(*)::int as n from forge_work_package_bust_revisions where bust_id = 'bust_wp_t8'`,
    );
    expect(revs[0].n).toBe(3);
  });

  it("serializes delete-then-reopen: the reopen fails because the bust is gone", async () => {
    await db.exec(seedSql("wp_t9", "WP-T009"));
    const result = await callDelete("wp_t9", "WP-T009");
    expect(result.ok).toBe(true);
    await expect(query(`
      select * from forge_work_package_bust_transition(
        '${OWNER}', 'bust_wp_t9', 2, 'UNDER_REVIEW', null, null, 'Reopen for review')
    `)).rejects.toThrow();
  });
});

// Real-PostgreSQL subset: the concurrent reactivation race. PGlite
// is single-connection, so the in-flight interleaving can only be
// proven here, against a scratch PG16 cluster — gated on the
// binaries existing AND an unprivileged user to run them as
// (initdb refuses root), and SKIPS LOUDLY when either is missing.
const PG_BIN = "/usr/lib/postgresql/16/bin";
function detectRealPgUser() {
  try {
    execSync(`ls ${PG_BIN}/initdb ${PG_BIN}/pg_ctl`, { stdio: "ignore" });
    execSync("which runuser", { stdio: "ignore" });
  } catch {
    return null;
  }
  for (const user of ["postgres", "nobody"]) {
    try {
      execSync(`id ${user}`, { stdio: "ignore" });
      return user;
    } catch { /* try the next user */ }
  }
  return null;
}
const PG_RUN_USER = detectRealPgUser();
const HAS_REAL_PG = PG_RUN_USER !== null;
if (!HAS_REAL_PG) {
  console.warn(
    "⚠️ LOUD SKIP: real-PostgreSQL concurrency subset SKIPPED — PG16 binaries or an unprivileged "
    + "user to run them as (initdb refuses root) were not found. "
    + "The PGlite battery still runs; run the concurrency leg where PG16 exists.",
  );
}

describe.skipIf(!HAS_REAL_PG)("package delete purge authorization: concurrent reactivation race", () => {
  let pgDir;
  let pgCfg;

  async function pgClient() {
    const client = new Client(pgCfg);
    await client.connect();
    await client.query(`select set_config('test.actor', '${OWNER}', false)`);
    return client;
  }

  beforeAll(async () => {
    pgDir = mkdtempSync(join(tmpdir(), "wpp861-realpg-"));
    execSync(`chown ${PG_RUN_USER}:${PG_RUN_USER} "${pgDir}"`, { stdio: "pipe" });
    const asPgUser = (cmd) => `runuser -u ${PG_RUN_USER} -- ${cmd}`;
    // UTF8 encoding is load-bearing: the chain's planning-template
    // seed carries an em-dash, and a single-byte-locale cluster's
    // [[:cntrl:]] regex rejects its UTF-8 bytes (Supabase runs
    // UTF8, where the multibyte-aware regex accepts it).
    execSync(asPgUser(`"${PG_BIN}/initdb" -D "${pgDir}" -U postgres --auth=trust -E UTF8 --locale=C.UTF-8`), { stdio: "pipe" });
    execSync(
      asPgUser(`"${PG_BIN}/pg_ctl" -D "${pgDir}" -o "-p 55435 -k ${pgDir} -c listen_addresses=''" -l "${pgDir}/server.log" start`),
      { stdio: "pipe" },
    );
    pgCfg = { host: pgDir, port: 55435, user: "postgres", database: "postgres" };
    const client = await pgClient();
    try {
      await client.query(SUBSTRATE_SQL);
      const failures = await applyChain((sql) => client.query(sql));
      expect(failures.map((f) => f.file)).toEqual(KNOWN_CHAIN_FAILURES);
      await client.query(WORKSPACE_SQL);
    } finally {
      await client.end();
    }
  }, 300000);

  afterAll(async () => {
    if (pgDir) {
      try { execSync(`runuser -u ${PG_RUN_USER} -- "${PG_BIN}/pg_ctl" -D "${pgDir}" stop -m fast`, { stdio: "pipe" }); } catch { /* already stopped */ }
      rmSync(pgDir, { recursive: true, force: true });
    }
  }, 120000);

  it("never deletes an active bust: concurrent delete vs reopen lands in one consistent outcome", async () => {
    const seedClient = await pgClient();
    const iterations = 8;
    let deleteWins = 0;
    let reopenWins = 0;
    try {
      for (let i = 0; i < iterations; i += 1) {
        const pkgId = `wp_race_${i}`;
        const code = `WP-R${String(i).padStart(3, "0")}`;
        await seedClient.query(seedSql(pkgId, code));

        const deleteClient = await pgClient();
        const reopenClient = await pgClient();
        try {
          const [deleteOutcome, reopenOutcome] = await Promise.allSettled([
            deleteClient.query(
              `select forge_work_delete_empty_draft_package('${OWNER}', '${pkgId}', 1, '${code}') as result`,
            ),
            reopenClient.query(
              `select status from forge_work_package_bust_transition('${OWNER}', 'bust_${pkgId}', 2, 'UNDER_REVIEW', null, null, 'Reopen for review')`,
            ),
          ]);

          const { rows: state } = await seedClient.query(`
            select
              (select count(*)::int from forge_work_packages where id = '${pkgId}') as pkg,
              (select count(*)::int from forge_work_package_deletions where package_id = '${pkgId}') as tomb,
              (select count(*)::int from forge_work_package_busts where id = 'bust_${pkgId}') as bust,
              (select count(*)::int from forge_work_package_busts where id = 'bust_${pkgId}' and retired_at is null) as bust_active,
              (select count(*)::int from forge_work_package_bust_revisions where bust_id = 'bust_${pkgId}') as revisions
          `);
          const s = state[0];

          if (deleteOutcome.status === "fulfilled" && deleteOutcome.value.rows[0].result.ok) {
            deleteWins += 1;
            // Delete won: everything is gone together, reopen failed.
            expect(s.pkg).toBe(0);
            expect(s.tomb).toBe(1);
            expect(s.bust).toBe(0);
            expect(s.revisions).toBe(0);
            expect(reopenOutcome.status).toBe("rejected");
          } else {
            reopenWins += 1;
            // Reopen won: delete blocked, bust active, history intact.
            expect(reopenOutcome.status).toBe("fulfilled");
            expect(s.pkg).toBe(1);
            expect(s.tomb).toBe(0);
            expect(s.bust_active).toBe(1);
            expect(s.revisions).toBe(3);
            const result = deleteOutcome.status === "fulfilled"
              ? deleteOutcome.value.rows[0].result
              : null;
            expect(result?.ok).toBe(false);
            expect(["blocked", "version_conflict"]).toContain(result?.error);
          }
          // The forbidden states, whichever way the race landed:
          expect(s.pkg === 0 && s.bust_active === 1).toBe(false);
          expect(s.pkg === 1 && s.bust === 0).toBe(false);
        } finally {
          await deleteClient.end().catch(() => {});
          await reopenClient.end().catch(() => {});
        }
      }
    } finally {
      await seedClient.end();
    }
    // Diagnostic only: either winner is acceptable, both must be
    // consistent. Logged so a one-sided run is visible in output.
    console.log(`race outcomes: deleteWins=${deleteWins} reopenWins=${reopenWins} of ${iterations}`);
  }, 300000);
});
