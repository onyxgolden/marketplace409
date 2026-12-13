// PR #861 fix round 3 — purge authority proof (ChatGPT NEEDS
// CHANGES at 9ed02924, P1).
//
// FR2 honored a transaction-local GUC as the bust-revision purge
// authorization. A custom GUC is caller-settable, so it is
// scoping, not authorization. FR3 (20261212180000) makes the
// executing ROLE the authority: the trigger honors the DELETE
// only when current_user is the delete RPC's owner role (the
// SECURITY DEFINER context), with the GUC still scoping to one
// package's retired busts; and DELETE/UPDATE revokes are restated
// across every purged table so no application role can reach a
// direct purge at the privilege layer either.
//
// This suite applies the FULL migration chain in PGlite (real
// triggers, real grants) and proves:
//   - Effective grants: no application role (anon, authenticated,
//     service_role) holds DELETE or UPDATE on any purged table;
//     the delete RPC is executable by authenticated + service_role
//     only. service_role is created WITH BYPASSRLS here to model
//     Supabase faithfully -- bypassing RLS does not grant table
//     privileges, and the fixtures below prove the privilege
//     layer still denies it.
//   - Forged-GUC direct DELETE of a bust revision as authenticated
//     -> permission denied. As service_role -> permission denied.
//     As anon -> permission denied.
//   - Forged-GUC direct DELETE on other purged revision tables
//     (milestone, step) as authenticated -> permission denied.
//   - Direct revision UPDATE as authenticated -> permission
//     denied; as the owner role with the GUC set -> append-only
//     raise (UPDATE is never authorized).
//   - The RPC path still deletes an eligible package with a
//     retired bust + revisions (definer context = owner role).
//   - Boundary, stated plainly: the database owner role itself
//     (postgres) CAN delete with the GUC set -- it owns the
//     schema and could disable the trigger outright, so no
//     in-database control constrains it and none is claimed.
//     Every application role reachable through PostgREST is
//     inside the boundary; the owner role is reachable only with
//     direct database credentials (the migration/operator trust
//     boundary).
//   - Every trigger on purged tables stays enabled.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(HERE, "..", "..", "..", "supabase", "migrations");

const OWNER = "11111111-1111-4111-8111-111111111111";

const KNOWN_CHAIN_FAILURES = [
  "20260911010000_correct_rentec_2005_dates_to_2015.sql",
  "20261110030000_rental_admin_r17_team_repair.sql",
];

// Same substrate as the FR2 suite, except service_role carries
// BYPASSRLS exactly as Supabase provisions it.
const SUBSTRATE_SQL = `
  create role authenticated;
  create role anon;
  create role service_role bypassrls;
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

const WORKSPACE_SQL = `
  insert into forge_workspaces (owner_id, status, created_by, updated_by)
    values ('${OWNER}', 'active', '${OWNER}', '${OWNER}');
  insert into forge_app_entitlements (owner_id, app_key, status, source, granted_by)
    values ('${OWNER}', 'planner', 'active', 'owner_manual', '${OWNER}');
`;

// Minimal eligible shape: one package with a retired bust +
// revisions, a retired milestone + revision, a retired step +
// revision. The RPC purges the auto-created planning instances.
function seedSql(pkgId, code) {
  return `
  insert into forge_work_packages (owner_id, id, code, title)
    values ('${OWNER}', '${pkgId}', '${code}', 'Authority proof ${code}');
  insert into forge_work_package_busts
    (owner_id, id, work_package_id, scope_type, dimension, source_fingerprint,
     comparison_as_of, unit, planned_value, observed_value, variance_value,
     evidence_summary, status, disposition_reason, version, retired_at,
     retired_by, created_by, updated_by)
    values ('${OWNER}', 'bust_${pkgId}', '${pkgId}', 'PACKAGE', 'SCHEDULE_DAYS',
     'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '2026-12-01', 'DAYS', 5, 8, 3,
     'Schedule slipped by three days total.', 'RETIRED', 'No longer valid',
     2, now(), '${OWNER}', '${OWNER}', '${OWNER}');
  insert into forge_work_package_bust_revisions
    (owner_id, id, bust_id, version, actor_id, action)
    values ('${OWNER}', 'br1_${pkgId}', 'bust_${pkgId}', 1, '${OWNER}', 'create');
  insert into forge_work_package_bust_revisions
    (owner_id, id, bust_id, version, actor_id, action)
    values ('${OWNER}', 'br2_${pkgId}', 'bust_${pkgId}', 2, '${OWNER}', 'retire');
  insert into forge_work_milestones
    (owner_id, id, work_package_id, milestone_number, description,
     complexity_tier_selected, anchor_date, planned_date, version,
     retired_at, retired_by, created_by, updated_by)
    values ('${OWNER}', 'ms_${pkgId}', '${pkgId}', 1, 'Gate milestone',
     'standard', '2026-12-01', '2026-12-10', 2, now(), '${OWNER}', '${OWNER}', '${OWNER}');
  insert into forge_work_milestone_revisions
    (owner_id, id, milestone_id, version, actor_id, action)
    values ('${OWNER}', 'msr_${pkgId}', 'ms_${pkgId}', 1, '${OWNER}', 'create');
  insert into forge_work_steps
    (owner_id, id, work_package_id, title, sequence_no, version,
     retired_at, retired_by, created_by, updated_by)
    values ('${OWNER}', 'step_${pkgId}', '${pkgId}', 'Step one', 1, 2,
     now(), '${OWNER}', '${OWNER}', '${OWNER}');
  insert into forge_work_step_revisions
    (owner_id, id, step_id, version, actor_id, action)
    values ('${OWNER}', 'sr_${pkgId}', 'step_${pkgId}', 1, '${OWNER}', 'create');
  `;
}

describe("package delete purge authority (FR3, full chain)", () => {
  let db;
  let failures;

  const query = (sql) => db.query(sql);

  // Runs fn in a transaction as `role` (SET LOCAL ROLE) with the
  // purge GUC forged to pkgId -- exactly the attack FR2's
  // GUC-only check could not distinguish from the RPC. Always
  // rolls back.
  async function asRoleWithForgedGuc(role, pkgId, fn) {
    await db.exec("begin");
    try {
      await db.exec(`set local role ${role}`);
      await db.exec(
        `select set_config('forge_work.delete_purge_package_id', '${pkgId}', true)`,
      );
      return await fn();
    } finally {
      await db.exec("rollback");
    }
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

  it("installs role authority (RPC owner) + GUC scoping on the bust-revision trigger", async () => {
    const { rows } = await query(`
      select pg_get_functiondef(p.oid) as def
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname = 'forge_work_package_bust_revisions_immutable'
    `);
    expect(rows).toHaveLength(1);
    expect(rows[0].def).toContain("current_user");
    expect(rows[0].def).toContain("pg_get_userbyid");
    expect(rows[0].def).toContain("forge_work_delete_empty_draft_package");
    expect(rows[0].def).toContain("forge_work.delete_purge_package_id");
    expect(rows[0].def).toContain("retired_at is not null");
  });

  it("grants no DELETE or UPDATE on any purged table to any application role (relacl)", async () => {
    const tableList = PURGED_TABLES.map((t) => `'${t}'`).join(", ");
    const { rows } = await query(`
      select c.relname as tbl, r.rolname as role,
             has_table_privilege(r.rolname, c.oid, 'DELETE') as can_delete,
             has_table_privilege(r.rolname, c.oid, 'UPDATE') as can_update
      from pg_class c
      cross join (select rolname from pg_roles
                  where rolname in ('anon', 'authenticated', 'service_role')) r
      where c.relkind = 'r' and c.relname = any(array[${tableList}])
    `);
    expect(rows.length).toBe(PURGED_TABLES.length * 3);
    for (const row of rows) {
      expect(row.can_delete, `${row.role} DELETE on ${row.tbl}`).toBe(false);
      expect(row.can_update, `${row.role} UPDATE on ${row.tbl}`).toBe(false);
    }
  });

  it("grants delete-RPC EXECUTE to authenticated + service_role only (proacl)", async () => {
    const { rows } = await query(`
      select r.rolname as role,
             has_function_privilege(r.rolname, p.oid, 'EXECUTE') as can_execute
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      cross join (select rolname from pg_roles
                  where rolname in ('anon', 'authenticated', 'service_role')) r
      where n.nspname = 'public'
        and p.proname = 'forge_work_delete_empty_draft_package'
    `);
    const byRole = Object.fromEntries(rows.map((r) => [r.role, r.can_execute]));
    expect(byRole).toEqual({ anon: false, authenticated: true, service_role: true });
  });

  it("denies a forged-GUC bust-revision DELETE as authenticated", async () => {
    await db.exec(seedSql("wp_a1", "WP-A001"));
    await asRoleWithForgedGuc("authenticated", "wp_a1", async () => {
      await expect(
        query(`delete from forge_work_package_bust_revisions where id = 'br1_wp_a1'`),
      ).rejects.toThrow(/permission denied/);
    });
  });

  it("denies a forged-GUC bust-revision DELETE as service_role (BYPASSRLS does not grant privileges)", async () => {
    await db.exec(seedSql("wp_a2", "WP-A002"));
    await asRoleWithForgedGuc("service_role", "wp_a2", async () => {
      await expect(
        query(`delete from forge_work_package_bust_revisions where id = 'br1_wp_a2'`),
      ).rejects.toThrow(/permission denied/);
    });
  });

  it("denies a forged-GUC bust-revision DELETE as anon", async () => {
    await db.exec(seedSql("wp_a3", "WP-A003"));
    await asRoleWithForgedGuc("anon", "wp_a3", async () => {
      await expect(
        query(`delete from forge_work_package_bust_revisions where id = 'br1_wp_a3'`),
      ).rejects.toThrow(/permission denied/);
    });
  });

  it("denies forged-GUC DELETEs on other purged revision tables as authenticated", async () => {
    await db.exec(seedSql("wp_a4", "WP-A004"));
    await asRoleWithForgedGuc("authenticated", "wp_a4", async () => {
      await expect(
        query(`delete from forge_work_milestone_revisions where id = 'msr_wp_a4'`),
      ).rejects.toThrow(/permission denied/);
    });
    await asRoleWithForgedGuc("authenticated", "wp_a4", async () => {
      await expect(
        query(`delete from forge_work_step_revisions where id = 'sr_wp_a4'`),
      ).rejects.toThrow(/permission denied/);
    });
  });

  it("denies a direct revision UPDATE as authenticated, and raises append-only in owner context", async () => {
    await db.exec(seedSql("wp_a5", "WP-A005"));
    await asRoleWithForgedGuc("authenticated", "wp_a5", async () => {
      await expect(
        query(`update forge_work_package_bust_revisions set action = 'update' where id = 'br1_wp_a5'`),
      ).rejects.toThrow(/permission denied/);
    });
    // Owner-role context (the RPC's own role) with the GUC set:
    // UPDATE is still never authorized.
    await db.exec("begin");
    try {
      await db.exec(
        `select set_config('forge_work.delete_purge_package_id', 'wp_a5', true)`,
      );
      await expect(
        query(`update forge_work_package_bust_revisions set action = 'update' where id = 'br1_wp_a5'`),
      ).rejects.toThrow(/append-only/);
    } finally {
      await db.exec("rollback");
    }
  });

  it("deletes an eligible package with a retired bust + revisions via the RPC (definer context)", async () => {
    await db.exec(seedSql("wp_a6", "WP-A006"));
    const { rows } = await query(
      `select forge_work_delete_empty_draft_package('${OWNER}', 'wp_a6', 1, 'WP-A006') as result`,
    );
    expect(rows[0].result.ok).toBe(true);
    const { rows: revs } = await query(
      `select count(*)::int as n from forge_work_package_bust_revisions where bust_id = 'bust_wp_a6'`,
    );
    expect(revs[0].n).toBe(0);
    const { rows: tomb } = await query(
      `select count(*)::int as n from forge_work_package_deletions where package_id = 'wp_a6'`,
    );
    expect(tomb[0].n).toBe(1);
  });

  it("states the owner-role boundary: postgres with the GUC can delete (schema owner, outside the app-role boundary)", async () => {
    await db.exec(seedSql("wp_a7", "WP-A007"));
    await db.exec("begin");
    try {
      await db.exec(
        `select set_config('forge_work.delete_purge_package_id', 'wp_a7', true)`,
      );
      const { rows } = await query(
        `delete from forge_work_package_bust_revisions where id = 'br1_wp_a7' returning id`,
      );
      expect(rows).toHaveLength(1);
    } finally {
      await db.exec("rollback");
    }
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
});
