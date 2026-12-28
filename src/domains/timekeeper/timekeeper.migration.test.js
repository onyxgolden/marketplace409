// Timekeeper migration proof against real PostgreSQL (PGlite).
// Applies the SHIPPED migration SQL from disk, slice 1 then the #919
// payroll-integrity fix-forward, the #940 stale-split/export
// fix-forward (rule edits recompute drafts under a job-rules fence,
// approve/lock recompute, export is pending until the CSV file hash
// finalizes it) and the #961 trusted-finalizer fix-forward
// (finalize is service_role-only, bound to the pending export and
// the actor who began it; a workspace client cannot manufacture a
// finalized audit): authenticated is select-only (direct
// REST/SQL bypass of locked sheets, status reset, parent cascade all
// refused), writes go through RPCs that lock the workweek + sheet,
// recompute ST/OT/DT in-transaction, roll back whole on failure, and
// stamp auth.uid() attribution. Synthetic demo data only.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";

const HERE = dirname(fileURLToPath(import.meta.url));
const it60 = (name, fn) => it(name, fn, 60000);
const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const SLICE1 = "20261227010000_forge_timekeeper_slice1.sql";
const FIX919 = "20261228120000_forge_timekeeper_payroll_integrity.sql";
const FIX940 = "20261228212000_forge_timekeeper_stale_split_export_fix940.sql";
const FIX961 = "20261228241000_forge_timekeeper_export_finalize_trusted_fix961.sql";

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
  await db.exec(migrationSql(SLICE1));
  // Rows that exist BEFORE the fix migration applies (backfill path).
  await db.exec(`
    insert into tk_jobs (owner_id, id, name, workweek_start) values
      ('${OWNER}', 'job1', 'Demo Turnaround', '2026-12-21'),
      ('${OTHER}', 'job1', 'Other Job', '2026-12-21');
    insert into tk_crafts (owner_id, id, job_id, code, name, rate_cents) values
      ('${OWNER}', 'craft1', 'job1', 'PF', 'Pipefitter', 4800);
    insert into tk_workers
      (owner_id, id, job_id, craft_id, full_name, payroll_employee_id, per_diem_eligible) values
      ('${OWNER}', 'w1', 'job1', 'craft1', 'Demo Worker 01', 'DEMO-0001', true);
    insert into tk_timesheets (owner_id, id, job_id, work_date, crew_name)
      values ('${OWNER}', 'ts1', 'job1', '2026-12-21', 'Demo Crew A');
    insert into tk_time_entries
      (owner_id, id, timesheet_id, worker_id, craft_id, work_date, cost_code,
       hours, st_hundredths, ot_hundredths, dt_hundredths)
    values ('${OWNER}', 'e1', 'ts1', 'w1', 'craft1', '2026-12-21', 'AREA-10',
            12, 800, 400, 0);
  `);
  await db.exec(migrationSql(FIX919));
  // Export recorded BEFORE the #940 migration: must come out legacy,
  // its hash neither relabeled as snapshot nor as file.
  await db.exec(`
    insert into tk_exports
      (owner_id, id, job_id, format, period_start, period_end, row_count, file_sha256)
    values ('${OWNER}', 'exp-legacy', 'job1', 'adp_csv',
            '2026-12-21', '2026-12-27', 3, '${"f".repeat(64)}');
  `);
  await db.exec(migrationSql(FIX940));
  await db.exec(migrationSql(FIX961));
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
const asOwner = (sql) => asRole("authenticated", OWNER, sql);
const rpc = async (sql) => (await asOwner(sql)).rows[0].r;
// Trusted finalizer path (#961): the export route's service-role
// client, no auth.uid() of its own; the actor travels as a bound
// argument and must match the pending row's generator.
const asService = (sql) => asRole("service_role", "", sql);
const serviceRpc = async (sql) => (await asService(sql)).rows[0].r;

async function createSheet(day, hours = 12, crew = "Demo Crew A") {
  return rpc(`select tk_create_timesheet('${OWNER}',
    '{"id":"ts${day}","job_id":"job1","work_date":"2026-12-${day}","crew_name":"${crew}"}',
    '[{"id":"e${day}","worker_id":"w1","craft_id":"craft1","cost_code":"AREA-10","hours":${hours}}]') as r`);
}
async function transition(sheetId, status, actor = "Demo Foreman") {
  return rpc(`select tk_transition_timesheet('${OWNER}', '${sheetId}', '${status}', '${actor}') as r`);
}
async function splits() {
  const { rows } = await db.query(
    "select id, st_hundredths, ot_hundredths, dt_hundredths from tk_time_entries order by work_date, entry_seq");
  return rows;
}

describe("timekeeper migration (slice 1 + #919 + #940 fixes)", () => {
  it60("fix migration backfills entry job_id from the sheet", async () => {
    const { rows } = await db.query("select job_id from tk_time_entries where id = 'e1'");
    expect(rows[0].job_id).toBe("job1");
  });

  it60("anon has no direct table access and no RPC execute", async () => {
    await expect(asRole("anon", "", "select * from tk_jobs")).rejects.toThrow();
    await expect(asRole("anon", "", "select * from tk_workers")).rejects.toThrow();
    await expect(asRole("anon", "", "select * from tk_time_entries")).rejects.toThrow();
    await expect(asRole("anon", "",
      `select tk_delete_job('${OWNER}', 'job1')`)).rejects.toThrow();
  });

  it60("owner sees only own workspace rows under RLS", async () => {
    const { rows } = await asOwner("select name from tk_jobs");
    expect(rows).toEqual([{ name: "Demo Turnaround" }]);
  });

  it60("entry split CHECK reconciles ST+OT+DT to hours exactly", async () => {
    await expect(db.exec(`
      insert into tk_time_entries
        (owner_id, id, timesheet_id, job_id, worker_id, craft_id, work_date, cost_code,
         hours, st_hundredths, ot_hundredths, dt_hundredths)
      values ('${OWNER}', 'e2', 'ts1', 'job1', 'w1', 'craft1', '2026-12-21', 'AREA-10',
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
        (owner_id, id, timesheet_id, job_id, worker_id, craft_id, work_date, cost_code,
         hours, st_hundredths, ot_hundredths, dt_hundredths)
      values ('${OTHER}', 'e9', 'ts1', 'job1', 'w1', 'craft1', '2026-12-21', 'AREA-10',
              8, 800, 0, 0);
    `)).rejects.toThrow();
  });

  it60("same-job/date FKs: entry date, worker job and craft job are pinned", async () => {
    await db.exec(`
      insert into tk_jobs (owner_id, id, name) values ('${OWNER}', 'job2', 'Second Job');
      insert into tk_crafts (owner_id, id, job_id, code, name, rate_cents)
        values ('${OWNER}', 'craft2', 'job2', 'WELD', 'Welder', 5200);
      insert into tk_workers (owner_id, id, job_id, craft_id, full_name, payroll_employee_id)
        values ('${OWNER}', 'w2', 'job2', 'craft2', 'Demo Worker 02', 'DEMO-0002');
    `);
    const entry = (id, worker, craft, date) => db.exec(`
      insert into tk_time_entries
        (owner_id, id, timesheet_id, job_id, worker_id, craft_id, work_date, cost_code,
         hours, st_hundredths, ot_hundredths, dt_hundredths)
      values ('${OWNER}', '${id}', 'ts1', 'job1', '${worker}', '${craft}', '${date}',
              'AREA-10', 8, 800, 0, 0);`);
    await expect(entry("ex1", "w1", "craft1", "2026-12-22")).rejects.toThrow();
    await expect(entry("ex2", "w2", "craft1", "2026-12-21")).rejects.toThrow();
    await expect(entry("ex3", "w1", "craft2", "2026-12-21")).rejects.toThrow();
    await expect(db.exec(`
      insert into tk_workers (owner_id, id, job_id, craft_id, full_name, payroll_employee_id)
      values ('${OWNER}', 'w3', 'job1', 'craft2', 'Demo Worker 03', 'DEMO-0003');
    `)).rejects.toThrow();
  });

  it60("direct authenticated writes are refused on every tk table", async () => {
    const writes = [
      `insert into tk_jobs (owner_id, id, name) values ('${OWNER}', 'jx', 'X')`,
      `update tk_jobs set name = 'X' where id = 'job1'`,
      `delete from tk_jobs where id = 'job1'`,
      `insert into tk_timesheets (owner_id, id, job_id, work_date, crew_name)
         values ('${OWNER}', 'tsx', 'job1', '2026-12-22', 'Crew A')`,
      `update tk_timesheets set status = 'draft', approved_at = null, locked_at = null where id = 'ts1'`,
      `delete from tk_timesheets where id = 'ts1'`,
      `update tk_time_entries set hours = 1, st_hundredths = 100, ot_hundredths = 0 where id = 'e1'`,
      `delete from tk_time_entries where id = 'e1'`,
      `insert into tk_revisions (owner_id, id, timesheet_id, reason)
         values ('${OWNER}', 'rx', 'ts1', 'forged')`,
      `update tk_workers set payroll_employee_id = 'DEMO-9999' where id = 'w1'`,
      `delete from tk_crafts where id = 'craft1'`,
      `insert into tk_exports (owner_id, id, job_id, format, period_start, period_end)
         values ('${OWNER}', 'expx', 'job1', 'adp_csv', '2026-12-21', '2026-12-27')`,
    ];
    for (const sql of writes) {
      await expect(asOwner(sql)).rejects.toThrow(/permission denied/);
    }
    const { rows } = await db.query(
      "select (select count(*)::int from tk_timesheets) sheets, (select count(*)::int from tk_time_entries) entries");
    expect(rows[0]).toEqual({ sheets: 1, entries: 1 });
  });

  it60("locked sheet cannot be edited, reset, deleted, or cascaded away", async () => {
    await transition("ts1", "approved");
    await transition("ts1", "locked", "Demo Timekeeper");
    const revision = await rpc(`select tk_record_revision('${OWNER}',
      '{"id":"r1","timesheet_id":"ts1","entry_id":"e1","reason":"Gate log showed 11.5","actor_name":"Spoofed Name"}') as r`);
    expect(revision.outcome).toBe("ok");
    const { rows: revRows } = await db.query(
      "select created_by, created_by_user_id, before_json from tk_revisions where id = 'r1'");
    expect(revRows[0].created_by).toBe("Spoofed Name");
    expect(revRows[0].created_by_user_id).toBe(OWNER);
    expect(revRows[0].before_json).toHaveLength(1);
    expect(Number(revRows[0].before_json[0].hours)).toBe(12);

    await expect(rpc(`select tk_replace_timesheet_entries('${OWNER}', 'ts1',
      '[{"id":"e1b","worker_id":"w1","craft_id":"craft1","cost_code":"AREA-10","hours":8}]') as r`))
      .rejects.toThrow(/TK_CONFLICT: This day is locked/);
    await expect(transition("ts1", "draft")).rejects.toThrow(/TK_CONFLICT: This day is locked/);
    await expect(rpc(`select tk_delete_timesheet('${OWNER}', 'ts1') as r`))
      .rejects.toThrow(/TK_CONFLICT: A locked crew sheet cannot be deleted/);
    await expect(rpc(`select tk_delete_job('${OWNER}', 'job1') as r`))
      .rejects.toThrow(/TK_CONFLICT: This job has approved or locked/);
    await expect(db.exec(`delete from tk_timesheets where id = 'ts1'`)).rejects.toThrow();
    await expect(db.exec(`delete from tk_jobs where id = 'job1'`)).rejects.toThrow();
    await expect(db.exec(`delete from tk_time_entries where id = 'e1'`)).rejects.toThrow();
    const { rows } = await db.query(
      "select status, locked_by_user_id from tk_timesheets where id = 'ts1'");
    expect(rows[0].status).toBe("locked");
    expect(rows[0].locked_by_user_id).toBe(OWNER);
    const { rows: counts } = await db.query(
      "select (select count(*)::int from tk_revisions) revisions, (select count(*)::int from tk_time_entries) entries");
    expect(counts[0]).toEqual({ revisions: 1, entries: 1 });
  });

  it60("concurrent lock vs edit: the lock that commits first wins", async () => {
    // PGlite is single-connection, so true parallel transactions cannot
    // interleave here; this proves the sequentialized race outcome the
    // week advisory lock + sheet FOR UPDATE guarantee: an edit that
    // read the sheet as draft before the lock still fails at write
    // time, and the locked hours are unchanged.
    const before = await asOwner("select status from tk_timesheets where id = 'ts1'");
    expect(before.rows[0].status).toBe("draft");
    await transition("ts1", "approved");
    await transition("ts1", "locked");
    await expect(rpc(`select tk_replace_timesheet_entries('${OWNER}', 'ts1',
      '[{"id":"e1b","worker_id":"w1","craft_id":"craft1","cost_code":"AREA-10","hours":8}]') as r`))
      .rejects.toThrow(/TK_CONFLICT/);
    expect((await splits())[0]).toMatchObject({ st_hundredths: 800, ot_hundredths: 400 });
  });

  it60("failed entry replacement rolls back: original entries unchanged", async () => {
    await createSheet(22);
    const beforeRows = await splits();
    await expect(rpc(`select tk_replace_timesheet_entries('${OWNER}', 'ts22',
      '[{"id":"n1","worker_id":"w1","craft_id":"craft1","cost_code":"AREA-10","hours":10},
        {"id":"n2","worker_id":"ghost","craft_id":"craft1","cost_code":"AREA-10","hours":2}]') as r`))
      .rejects.toThrow(/TK_INVALID: One of those workers is not on this job/);
    await expect(rpc(`select tk_replace_timesheet_entries('${OWNER}', 'ts22',
      '[{"id":"e1","worker_id":"w1","craft_id":"craft1","cost_code":"AREA-10","hours":10}]') as r`))
      .rejects.toThrow();
    await expect(rpc(`select tk_replace_timesheet_entries('${OWNER}', 'ts22',
      '[{"id":"n1","worker_id":"w1","craft_id":"craft1","cost_code":"AREA-10","hours":20},
        {"id":"n2","worker_id":"w1","craft_id":"craft1","cost_code":"AREA-20","hours":5}]') as r`))
      .rejects.toThrow(/TK_INVALID: A worker totals more than 24/);
    expect(await splits()).toEqual(beforeRows);
  });

  it60("deleting an earlier draft recomputes a later approved sheet's weekly OT", async () => {
    for (const day of [22, 23, 24, 25, 26]) await createSheet(day);
    await transition("ts26", "approved");
    let rows = await splits();
    expect(rows.find((row) => row.id === "e26"))
      .toMatchObject({ st_hundredths: 0, ot_hundredths: 1200, dt_hundredths: 0 });
    await rpc(`select tk_delete_timesheet('${OWNER}', 'ts25') as r`);
    rows = await splits();
    expect(rows.some((row) => row.id === "e25")).toBe(false);
    expect(rows.find((row) => row.id === "e26"))
      .toMatchObject({ st_hundredths: 800, ot_hundredths: 400, dt_hundredths: 0 });
  });

  it60("a change that would re-split a locked sheet aborts whole", async () => {
    for (const day of [22, 23, 24, 25, 26]) await createSheet(day);
    await transition("ts26", "approved");
    await transition("ts26", "locked");
    await expect(rpc(`select tk_delete_timesheet('${OWNER}', 'ts25') as r`))
      .rejects.toThrow(/TK_CONFLICT: This change would re-split hours on a locked/);
    const rows = await splits();
    expect(rows.some((row) => row.id === "e25")).toBe(true);
    expect(rows.find((row) => row.id === "e26"))
      .toMatchObject({ st_hundredths: 0, ot_hundredths: 1200 });
    await createSheet(27, 12, "Demo Crew B");
    await transition("ts27", "approved");
    await expect(rpc(`select tk_delete_timesheet('${OWNER}', 'ts27') as r`))
      .rejects.toThrow(/Send it back to draft before deleting/);
  });

  it60("RPC week recompute matches the domain 7x12 split exactly", async () => {
    for (const day of [22, 23, 24, 25, 26, 27]) await createSheet(day);
    const rows = await splits();
    const sum = (key) => rows.reduce((total, row) => total + row[key], 0);
    expect([sum("st_hundredths"), sum("ot_hundredths"), sum("dt_hundredths")])
      .toEqual([4000, 3200, 1200]);
  });

  it60("export is pending until the verified CSV hash finalizes it", async () => {
    for (const day of [22, 23, 24, 25, 26, 27]) await createSheet(day);
    await expect(rpc(`select tk_begin_export_snapshot('${OWNER}',
      '{"id":"exp0","job_id":"job1","format":"adp_csv","period_start":"2026-12-21","period_end":"2026-12-27"}') as r`))
      .rejects.toThrow(/nothing to export/);
    for (const sheetId of ["ts1", "ts22", "ts23", "ts24", "ts25", "ts26", "ts27"]) {
      await transition(sheetId, "approved");
      await transition(sheetId, "locked");
    }
    const snapshot = await rpc(`select tk_begin_export_snapshot('${OWNER}',
      '{"id":"exp1","job_id":"job1","format":"adp_csv","period_start":"2026-12-21","period_end":"2026-12-27","actor_name":"Demo Timekeeper"}') as r`);
    expect(snapshot.counts).toEqual({
      sheets: 7, entries: 7, referenced_workers: 1, referenced_crafts: 1,
      row_count: 13,
    });
    expect(snapshot.row_count).toBe(13);
    // #940: snapshot digest binds the snapshot JSON; no file exists
    // yet, so the record is explicitly pending with file hash null.
    expect(snapshot.status).toBe("pending");
    expect(snapshot.snapshot_sha256).toHaveLength(64);
    expect(snapshot.file_sha256).toBeNull();
    expect(snapshot.entries.map((entry) => entry.work_date))
      .toEqual([...snapshot.entries.map((entry) => entry.work_date)].sort());
    let rows = (await db.query(
      `select row_count, generated_by_user_id, status, file_sha256,
              snapshot_sha256, finalized_at
         from tk_exports where id = 'exp1'`)).rows;
    expect(rows[0]).toMatchObject({
      row_count: 13, generated_by_user_id: OWNER, status: "pending",
      file_sha256: null, snapshot_sha256: snapshot.snapshot_sha256,
      finalized_at: null,
    });
    // Exact-byte round-trip (#961): the digest bound at finalize is
    // the SHA-256 of the exact CSV bytes the route rendered.
    const csvBytes = "employee_id,employee_name,work_date,earning_code,hours,cost_code,craft_code\n"
      + "DEMO-0001,Demo Worker 01,2026-12-21,REG,8.00,AREA-10,PF\n";
    const fileHash = createHash("sha256").update(csvBytes, "utf8").digest("hex");
    const finalize = (file, rowCount, snap) => serviceRpc(
      `select tk_finalize_export('${OWNER}', 'exp1', '${file}', ${rowCount}, '${snap}', '${OWNER}') as r`);
    // Wrong row count or wrong snapshot: refused, still pending.
    await expect(finalize(fileHash, 12, snapshot.snapshot_sha256))
      .rejects.toThrow(/TK_CONFLICT: Export stopped/);
    await expect(finalize(fileHash, 13, "b".repeat(64)))
      .rejects.toThrow(/TK_CONFLICT: Export stopped/);
    await expect(finalize("not-a-hash", 13, snapshot.snapshot_sha256))
      .rejects.toThrow(/TK_INVALID/);
    rows = (await db.query(
      "select status, file_sha256 from tk_exports where id = 'exp1'")).rows;
    expect(rows[0]).toEqual({ status: "pending", file_sha256: null });
    // Verified finalization binds the CSV file hash, distinct field.
    const done = await finalize(fileHash, 13, snapshot.snapshot_sha256);
    expect(done).toMatchObject({
      status: "finalized", already_finalized: false, file_sha256: fileHash,
    });
    rows = (await db.query(
      `select status, file_sha256, finalized_at, finalized_by_user_id
         from tk_exports where id = 'exp1'`)).rows;
    expect(rows[0].status).toBe("finalized");
    expect(rows[0].file_sha256).toBe(fileHash);
    // One tampered byte is a different file: the stored digest
    // attests these exact bytes, nothing else.
    expect(createHash("sha256").update(csvBytes.replace("8.00", "9.00"), "utf8").digest("hex"))
      .not.toBe(rows[0].file_sha256);
    expect(rows[0].finalized_at).not.toBeNull();
    expect(rows[0].finalized_by_user_id).toBe(OWNER);
    // Idempotent for the same file; a different file never overwrites.
    const again = await finalize(fileHash, 13, snapshot.snapshot_sha256);
    expect(again.already_finalized).toBe(true);
    await expect(finalize("c".repeat(64), 13, snapshot.snapshot_sha256))
      .rejects.toThrow(/TK_CONFLICT: This export is already finalized/);
    // The pre-#940 snapshot RPC is closed to authenticated callers.
    await expect(rpc(`select tk_export_snapshot('${OWNER}',
      '{"id":"exp-old","job_id":"job1","format":"adp_csv","period_start":"2026-12-21","period_end":"2026-12-27"}') as r`))
      .rejects.toThrow(/permission denied/);
    // Pre-#940 export rows are legacy, hash not relabeled.
    rows = (await db.query(
      "select status, snapshot_sha256 from tk_exports where id = 'exp-legacy'")).rows;
    expect(rows[0]).toEqual({ status: "legacy", snapshot_sha256: null });
    const client = await rpc(`select tk_begin_export_snapshot('${OWNER}',
      '{"id":"exp2","job_id":"job1","format":"client_hours_csv","period_start":"2026-12-21","period_end":"2026-12-27"}') as r`);
    expect(client.row_count).toBe(1);
    expect(client.status).toBe("pending");
  });

  it60("workspace client cannot manufacture a finalized audit (#961 ACL)", async () => {
    await transition("ts1", "approved");
    await transition("ts1", "locked");
    const snapshot = await rpc(`select tk_begin_export_snapshot('${OWNER}',
      '{"id":"exp-acl","job_id":"job1","format":"adp_csv","period_start":"2026-12-21","period_end":"2026-12-27","actor_name":"Demo Timekeeper"}') as r`);
    // The #961 attack: the begin RPC hands the workspace client the
    // row count and snapshot digest; with an arbitrary well-shaped
    // file digest it must NOT be able to finalize -- neither the
    // dropped #940 signature nor the trusted one.
    const forged = "d".repeat(64);
    await expect(rpc(
      `select tk_finalize_export('${OWNER}', 'exp-acl', '${forged}', ${snapshot.row_count}, '${snapshot.snapshot_sha256}') as r`))
      .rejects.toThrow();
    await expect(rpc(
      `select tk_finalize_export('${OWNER}', 'exp-acl', '${forged}', ${snapshot.row_count}, '${snapshot.snapshot_sha256}', '${OWNER}') as r`))
      .rejects.toThrow(/permission denied/);
    await expect(asRole("anon", "",
      `select tk_finalize_export('${OWNER}', 'exp-acl', '${forged}', ${snapshot.row_count}, '${snapshot.snapshot_sha256}', '${OWNER}')`))
      .rejects.toThrow(/permission denied/);
    // Trusted caller, wrong actor / no actor: refused, still pending
    // (no finalization on refusal, attribution cannot be spoofed).
    await expect(serviceRpc(
      `select tk_finalize_export('${OWNER}', 'exp-acl', '${forged}', ${snapshot.row_count}, '${snapshot.snapshot_sha256}', '${OTHER}') as r`))
      .rejects.toThrow(/TK_FORBIDDEN: This export can only be finalized for the user who started it/);
    await expect(serviceRpc(
      `select tk_finalize_export('${OWNER}', 'exp-acl', '${forged}', ${snapshot.row_count}, '${snapshot.snapshot_sha256}', null) as r`))
      .rejects.toThrow(/TK_INVALID/);
    let rows = (await db.query(
      "select status, file_sha256, finalized_at, finalized_by_user_id from tk_exports where id = 'exp-acl'")).rows;
    expect(rows[0]).toEqual({
      status: "pending", file_sha256: null,
      finalized_at: null, finalized_by_user_id: null,
    });
    // The verified route path: exact rendered bytes, bound actor.
    const csvBytes = "employee_id,employee_name\nDEMO-0001,Demo Worker 01\n";
    const fileHash = createHash("sha256").update(csvBytes, "utf8").digest("hex");
    const done = await serviceRpc(
      `select tk_finalize_export('${OWNER}', 'exp-acl', '${fileHash}', ${snapshot.row_count}, '${snapshot.snapshot_sha256}', '${OWNER}') as r`);
    expect(done).toMatchObject({
      status: "finalized", already_finalized: false, file_sha256: fileHash,
    });
    rows = (await db.query(
      "select status, file_sha256, finalized_by_user_id from tk_exports where id = 'exp-acl'")).rows;
    expect(rows[0]).toEqual({
      status: "finalized", file_sha256: fileHash, finalized_by_user_id: OWNER,
    });
    // Idempotent for the same verified file + actor; a different
    // file or actor never overwrites the finalized audit.
    const again = await serviceRpc(
      `select tk_finalize_export('${OWNER}', 'exp-acl', '${fileHash}', ${snapshot.row_count}, '${snapshot.snapshot_sha256}', '${OWNER}') as r`);
    expect(again.already_finalized).toBe(true);
    await expect(serviceRpc(
      `select tk_finalize_export('${OWNER}', 'exp-acl', '${forged}', ${snapshot.row_count}, '${snapshot.snapshot_sha256}', '${OWNER}') as r`))
      .rejects.toThrow(/TK_CONFLICT: This export is already finalized/);
    await expect(serviceRpc(
      `select tk_finalize_export('${OWNER}', 'exp-acl', '${fileHash}', ${snapshot.row_count}, '${snapshot.snapshot_sha256}', '${OTHER}') as r`))
      .rejects.toThrow(/TK_FORBIDDEN/);
  });

  it60("draft rule edit recomputes splits; approve/lock/export use new rules", async () => {
    // Verdict example: draft 10-hour day under daily ST cap 8 = 8/2.
    await createSheet(22, 10);
    let rows = await splits();
    expect(rows.find((row) => row.id === "e22"))
      .toMatchObject({ st_hundredths: 800, ot_hundredths: 200 });
    const updated = await rpc(`select tk_update_job('${OWNER}', 'job1',
      '{"name":"Demo Turnaround","ot_preset":"four_tens","daily_st_cap":10,"daily_dt_after":12,"weekly_st_cap":40,"seventh_day_dt":false,"per_diem_rule":"worked_day","per_diem_rate_cents":0,"workweek_start":"2026-12-21"}') as r`);
    expect(updated.recomputed_worker_weeks).toBe(1);
    rows = await splits();
    // Same transaction: 10 ST / 0 OT now, before any approval.
    expect(rows.find((row) => row.id === "e22"))
      .toMatchObject({ st_hundredths: 1000, ot_hundredths: 0, dt_hundredths: 0 });
    expect(rows.find((row) => row.id === "e1"))
      .toMatchObject({ st_hundredths: 1000, ot_hundredths: 200 });
    await transition("ts22", "approved");
    await transition("ts22", "locked");
    const snapshot = await rpc(`select tk_begin_export_snapshot('${OWNER}',
      '{"id":"exp-rule","job_id":"job1","format":"adp_csv","period_start":"2026-12-21","period_end":"2026-12-27"}') as r`);
    expect(snapshot.entries).toHaveLength(1);
    expect(snapshot.entries[0]).toMatchObject({
      st_hundredths: 1000, ot_hundredths: 0,
    });
  });

  it60("workweek anchor edit recomputes every affected draft week", async () => {
    for (const day of [22, 23, 24, 25, 26, 27]) await createSheet(day);
    let rows = await splits();
    const sum = (key) => rows.reduce((total, row) => total + row[key], 0);
    expect([sum("st_hundredths"), sum("ot_hundredths"), sum("dt_hundredths")])
      .toEqual([4000, 3200, 1200]);
    // Anchor Mon Dec 21 -> Tue Dec 22: day 21 becomes the 7th day
    // of the Dec 15 week (all DT), days 22-27 a six-day week
    // (weekly cap binds day 27, no DT). Stale splits would keep
    // day 21 at 8/4 and day 27 all-DT; totals coincide, the
    // per-day distribution is the proof.
    const updated = await rpc(`select tk_update_job('${OWNER}', 'job1',
      '{"name":"Demo Turnaround","ot_preset":"turnaround_7x12","daily_st_cap":8,"daily_dt_after":12,"weekly_st_cap":40,"seventh_day_dt":true,"per_diem_rule":"worked_day","per_diem_rate_cents":0,"workweek_start":"2026-12-22"}') as r`);
    expect(updated.recomputed_worker_weeks).toBe(2);
    rows = await splits();
    expect(rows.find((row) => row.id === "e1"))
      .toMatchObject({ st_hundredths: 0, ot_hundredths: 0, dt_hundredths: 1200 });
    expect(rows.find((row) => row.id === "e27"))
      .toMatchObject({ st_hundredths: 0, ot_hundredths: 1200, dt_hundredths: 0 });
    await transition("ts27", "approved");
    await transition("ts27", "locked");
    rows = await splits();
    expect(rows.find((row) => row.id === "e27"))
      .toMatchObject({ st_hundredths: 0, ot_hundredths: 1200, dt_hundredths: 0 });
  });

  it60("approve recomputes a stale stored split before stamping", async () => {
    // Simulate a split saved under older rules / predating #940:
    // 12-hour day stored as 10 ST / 2 OT while the cap is 8.
    await db.exec(
      "update tk_time_entries set st_hundredths = 1000, ot_hundredths = 200 where id = 'e1'");
    await transition("ts1", "approved");
    expect((await splits())[0])
      .toMatchObject({ st_hundredths: 800, ot_hundredths: 400, dt_hundredths: 0 });
    await db.exec(
      "update tk_time_entries set st_hundredths = 1000, ot_hundredths = 200 where id = 'e1'");
    await transition("ts1", "locked");
    expect((await splits())[0])
      .toMatchObject({ st_hundredths: 800, ot_hundredths: 400, dt_hundredths: 0 });
  });

  it60("rule-bearing edits freeze once approved/locked hours exist", async () => {
    await transition("ts1", "approved");
    await expect(rpc(`select tk_update_job('${OWNER}', 'job1',
      '{"name":"Demo Turnaround","ot_preset":"standard_5x8","daily_st_cap":8,"daily_dt_after":12,"weekly_st_cap":40,"seventh_day_dt":false,"per_diem_rule":"worked_day","per_diem_rate_cents":0,"workweek_start":"2026-12-21"}') as r`))
      .rejects.toThrow(/TK_CONFLICT: Overtime and per-diem rules cannot change/);
    await expect(rpc(`select tk_update_craft('${OWNER}', 'craft1',
      '{"code":"PF","name":"Pipefitter","rate_cents":9900,"burden_pct":30}') as r`))
      .rejects.toThrow(/TK_CONFLICT: Craft code, rate, and burden cannot change/);
    await expect(rpc(`select tk_update_worker('${OWNER}', 'w1',
      '{"full_name":"Demo Worker 01","payroll_employee_id":"DEMO-7777","craft_id":"craft1","per_diem_eligible":true,"status":"active"}') as r`))
      .rejects.toThrow(/TK_CONFLICT: Payroll employee ID/);
    const renamed = await rpc(`select tk_update_job('${OWNER}', 'job1',
      '{"name":"Demo Turnaround Renamed","ot_preset":"turnaround_7x12","daily_st_cap":8,"daily_dt_after":12,"weekly_st_cap":40,"seventh_day_dt":true,"per_diem_rule":"worked_day","per_diem_rate_cents":0,"workweek_start":"2026-12-21"}') as r`);
    expect(renamed.outcome).toBe("ok");
  });

  it60("demo seed RPC refuses non-synthetic payloads, seeds synthetic once", async () => {
    const seed = (payrollId, name) => `select tk_seed_demo('${OWNER}', '{
      "job":{"id":"demojob","name":"Demo Turnaround (synthetic)","is_demo":true,"workweek_start":"2026-12-21"},
      "crafts":[{"id":"dc1","code":"PF","name":"Pipefitter","rate_cents":4800,"burden_pct":30}],
      "workers":[{"id":"dw1","craft_id":"dc1","full_name":"${name}","payroll_employee_id":"${payrollId}","per_diem_eligible":true}],
      "timesheets":[{"id":"dts1","work_date":"2026-12-21","crew_name":"Demo Crew A","status":"locked","approved_by":"Demo Foreman","locked_by":"Demo Timekeeper"}],
      "entries":[{"id":"de1","timesheet_id":"dts1","worker_id":"dw1","craft_id":"dc1","work_date":"2026-12-21","cost_code":"AREA-10","hours":12,"st_hundredths":800,"ot_hundredths":400,"dt_hundredths":0,"source":"demo"}]
    }') as r`;
    await expect(rpc(seed("REAL-1234", "Demo Worker 01"))).rejects.toThrow(/TK_INVALID/);
    await expect(rpc(seed("DEMO-0001", "Real Person"))).rejects.toThrow(/TK_INVALID/);
    const seeded = await rpc(seed("DEMO-0001", "Demo Worker 01"));
    expect(seeded).toMatchObject({ outcome: "ok", worker_count: 1, sheet_count: 1 });
    await expect(rpc(seed("DEMO-0001", "Demo Worker 01")))
      .rejects.toThrow(/already exists/);
    const deleted = await rpc(`select tk_delete_job('${OWNER}', 'demojob') as r`);
    expect(deleted.outcome).toBe("ok");
  });

  it60("another workspace cannot call RPCs against this owner", async () => {
    await expect(asRole("authenticated", OTHER,
      `select tk_delete_timesheet('${OWNER}', 'ts1')`))
      .rejects.toThrow(/TK_FORBIDDEN/);
    await expect(asRole("authenticated", OTHER,
      `select tk_transition_timesheet('${OWNER}', 'ts1', 'approved', 'X')`))
      .rejects.toThrow(/TK_FORBIDDEN/);
  });
});

describe("negative control: #940 alone let a client manufacture finalization (#961)", () => {
  it60("authenticated finalizes an arbitrary digest with no rendering", async () => {
    const bare = new PGlite();
    try {
      await bare.exec(PREREQ_SQL);
      await bare.exec(migrationSql(SLICE1));
      await bare.exec(`
        insert into tk_jobs (owner_id, id, name, workweek_start)
          values ('${OWNER}', 'job1', 'Demo Turnaround', '2026-12-21');
        insert into tk_crafts (owner_id, id, job_id, code, name, rate_cents)
          values ('${OWNER}', 'craft1', 'job1', 'PF', 'Pipefitter', 4800);
        insert into tk_workers
          (owner_id, id, job_id, craft_id, full_name, payroll_employee_id)
          values ('${OWNER}', 'w1', 'job1', 'craft1', 'Demo Worker 01', 'DEMO-0001');
      `);
      await bare.exec(migrationSql(FIX919));
      await bare.exec(migrationSql(FIX940));
      await bare.exec(
        `select set_config('app.test_uid', '${OWNER}', false); set role authenticated;`);
      const bareRpc = async (sql) => (await bare.query(sql)).rows[0].r;
      await bareRpc(`select tk_create_timesheet('${OWNER}',
        '{"id":"ts1","job_id":"job1","work_date":"2026-12-21","crew_name":"Demo Crew A"}',
        '[{"id":"e1","worker_id":"w1","craft_id":"craft1","cost_code":"AREA-10","hours":12}]') as r`);
      await bareRpc(`select tk_transition_timesheet('${OWNER}', 'ts1', 'approved', 'Demo Foreman') as r`);
      await bareRpc(`select tk_transition_timesheet('${OWNER}', 'ts1', 'locked', 'Demo Timekeeper') as r`);
      const snapshot = await bareRpc(`select tk_begin_export_snapshot('${OWNER}',
        '{"id":"exp1","job_id":"job1","format":"adp_csv","period_start":"2026-12-21","period_end":"2026-12-27"}') as r`);
      // The defect (#961): no CSV was rendered or verified anywhere,
      // yet the workspace client finalizes an arbitrary well-shaped
      // digest using only the count + snapshot digest begin returned.
      const forged = "d".repeat(64);
      const done = await bareRpc(
        `select tk_finalize_export('${OWNER}', 'exp1', '${forged}', ${snapshot.row_count}, '${snapshot.snapshot_sha256}') as r`);
      await bare.exec("reset role;");
      expect(done).toMatchObject({ status: "finalized", file_sha256: forged });
      const { rows } = await bare.query(
        "select status, file_sha256 from tk_exports where id = 'exp1'");
      expect(rows[0]).toEqual({ status: "finalized", file_sha256: forged });
    } finally {
      await bare.close();
    }
  });
});

describe("negative control: #919 alone kept stale splits + pre-verified export", () => {
  it60("rule edit -> approve -> export ships stale 8/2 and a committed record", async () => {
    const bare = new PGlite();
    try {
      await bare.exec(PREREQ_SQL);
      await bare.exec(migrationSql(SLICE1));
      await bare.exec(`
        insert into tk_jobs (owner_id, id, name, workweek_start)
          values ('${OWNER}', 'job1', 'Demo Turnaround', '2026-12-21');
        insert into tk_crafts (owner_id, id, job_id, code, name, rate_cents)
          values ('${OWNER}', 'craft1', 'job1', 'PF', 'Pipefitter', 4800);
        insert into tk_workers
          (owner_id, id, job_id, craft_id, full_name, payroll_employee_id)
          values ('${OWNER}', 'w1', 'job1', 'craft1', 'Demo Worker 01', 'DEMO-0001');
      `);
      await bare.exec(migrationSql(FIX919));
      await bare.exec(
        `select set_config('app.test_uid', '${OWNER}', false); set role authenticated;`);
      const bareRpc = async (sql) => (await bare.query(sql)).rows[0].r;
      await bareRpc(`select tk_create_timesheet('${OWNER}',
        '{"id":"ts1","job_id":"job1","work_date":"2026-12-21","crew_name":"Demo Crew A"}',
        '[{"id":"e1","worker_id":"w1","craft_id":"craft1","cost_code":"AREA-10","hours":10}]') as r`);
      await bareRpc(`select tk_update_job('${OWNER}', 'job1',
        '{"name":"Demo Turnaround","ot_preset":"four_tens","daily_st_cap":10,"daily_dt_after":12,"weekly_st_cap":40,"seventh_day_dt":false,"per_diem_rule":"worked_day","per_diem_rate_cents":0,"workweek_start":"2026-12-21"}') as r`);
      await bareRpc(`select tk_transition_timesheet('${OWNER}', 'ts1', 'approved', 'Demo Foreman') as r`);
      await bareRpc(`select tk_transition_timesheet('${OWNER}', 'ts1', 'locked', 'Demo Timekeeper') as r`);
      const snapshot = await bareRpc(`select tk_export_snapshot('${OWNER}',
        '{"id":"exp1","job_id":"job1","format":"adp_csv","period_start":"2026-12-21","period_end":"2026-12-27"}') as r`);
      await bare.exec("reset role;");
      // The defect: cap is 10 but the locked/exported split is the
      // stale 8 ST / 2 OT, and the export record already committed
      // with file_sha256 holding the snapshot hash -- before any
      // route CSV verification could refuse it.
      expect(snapshot.entries[0]).toMatchObject({
        st_hundredths: 800, ot_hundredths: 200,
      });
      const { rows } = await bare.query(
        "select file_sha256 from tk_exports where id = 'exp1'");
      expect(rows).toHaveLength(1);
      expect(rows[0].file_sha256).toBe(snapshot.file_sha256);
      expect(rows[0].file_sha256).toHaveLength(64);
    } finally {
      await bare.close();
    }
  });
});

describe("negative control: slice 1 alone allowed the bypass", () => {
  it60("same-owner direct edit of a locked sheet succeeds pre-fix", async () => {
    const bare = new PGlite();
    try {
      await bare.exec(PREREQ_SQL);
      await bare.exec(migrationSql(SLICE1));
      await bare.exec(`
        insert into tk_jobs (owner_id, id, name) values ('${OWNER}', 'job1', 'Demo');
        insert into tk_crafts (owner_id, id, job_id, code, name, rate_cents)
          values ('${OWNER}', 'craft1', 'job1', 'PF', 'Pipefitter', 4800);
        insert into tk_workers (owner_id, id, job_id, craft_id, full_name, payroll_employee_id)
          values ('${OWNER}', 'w1', 'job1', 'craft1', 'Demo Worker 01', 'DEMO-0001');
        insert into tk_timesheets
          (owner_id, id, job_id, work_date, crew_name, status, approved_at, locked_at)
          values ('${OWNER}', 'ts1', 'job1', '2026-12-21', 'Crew A', 'locked', now(), now());
        insert into tk_time_entries
          (owner_id, id, timesheet_id, worker_id, craft_id, work_date, cost_code,
           hours, st_hundredths, ot_hundredths, dt_hundredths)
          values ('${OWNER}', 'e1', 'ts1', 'w1', 'craft1', '2026-12-21', 'AREA-10', 12, 800, 400, 0);
        insert into tk_revisions (owner_id, id, timesheet_id, reason)
          values ('${OWNER}', 'r1', 'ts1', 'audit');
      `);
      await bare.exec(
        `select set_config('app.test_uid', '${OWNER}', false); set role authenticated;`);
      await bare.query(
        "update tk_time_entries set hours = 1, st_hundredths = 100, ot_hundredths = 0 where id = 'e1'");
      await bare.query(
        "update tk_timesheets set status = 'draft', approved_at = null, locked_at = null where id = 'ts1'");
      await bare.query("delete from tk_timesheets where id = 'ts1'");
      await bare.exec("reset role;");
      const { rows } = await bare.query(
        "select (select count(*)::int from tk_revisions) revisions, (select count(*)::int from tk_time_entries) entries");
      expect(rows[0]).toEqual({ revisions: 0, entries: 0 });
    } finally {
      await bare.close();
    }
  });
});
