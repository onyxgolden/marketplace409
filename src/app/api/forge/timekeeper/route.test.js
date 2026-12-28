import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({
  createAuthenticatedForgeApplication: vi.fn(),
}));
vi.mock("@/lib/supabase/createTimekeeperExportServiceClient", () => ({
  createTimekeeperExportServiceClient: vi.fn(),
}));
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { createTimekeeperExportServiceClient } from "@/lib/supabase/createTimekeeperExportServiceClient";
import { splitWeekHours, weekStartFor } from "@/domains/timekeeper/timekeeper";
import { GET as getBundle } from "./route";
import { POST as postJob } from "./jobs/route";
import { PATCH as patchJob } from "./jobs/[jobId]/route";
import { POST as postCraft } from "./crafts/route";
import { POST as postWorker } from "./workers/route";
import { POST as postTimesheet } from "./timesheets/route";
import {
  DELETE as deleteTimesheet, PATCH as patchTimesheet,
} from "./timesheets/[timesheetId]/route";
import { POST as postRevision } from "./timesheets/[timesheetId]/revisions/route";
import { POST as postExport } from "./export/route";
import { POST as postDemoSeed } from "./demo-seed/route";
import { TK_PAGE_SIZE, loadTable } from "./timekeeperRouteShared";

const OWNER = "owner-1";
const TABLES = [
  "tk_jobs", "tk_crafts", "tk_workers", "tk_timesheets",
  "tk_time_entries", "tk_revisions", "tk_exports",
];

// In-memory double honoring the post-#919/#940/#961 contract: reads
// are eq/order/range/count selects; ALL writes go through rpc() with
// the same outcomes/messages as the SQL functions, applied
// atomically (state snapshot restored on error). Finalize is
// trusted-only (#961): the authenticated client is refused, only
// client.serviceClient (the route's service-role client) may call
// it, and only for the actor who began the export. The SQL itself
// is proven against real PostgreSQL in
// timekeeper.migration.test.js; this double proves the routes call
// the right RPC through the right client and map outcomes.
function makeClient({ missingTables = [], missingRpc = false } = {}) {
  const state = Object.fromEntries(TABLES.map((table) => [table, []]));
  let seq = 0;
  const client = {
    state, beforeRpc: null, corruptSnapshot: false, rpcCalls: [],
  };

  function from(table) {
    const filters = [];
    let orderField = null;
    let range = null;
    const matches = (row) => filters.every(([field, value]) => row[field] === value);
    const missing = () => (missingTables.includes(table) ? { code: "PGRST205" } : null);
    const builder = {
      select() { return builder; },
      eq(field, value) { filters.push([field, value]); return builder; },
      order(field) { orderField = field; return builder; },
      range(fromIndex, toIndex) { range = [fromIndex, toIndex]; return builder; },
      async maybeSingle() {
        const error = missing();
        if (error) return { data: null, error };
        const row = state[table].find(matches);
        return { data: row ? { ...row } : null, error: null };
      },
      then(resolve) {
        const error = missing();
        if (error) return resolve({ data: null, error, count: null });
        let rows = state[table].filter(matches);
        const count = rows.length;
        if (orderField) {
          rows = [...rows].sort((a, b) => String(a[orderField]).localeCompare(String(b[orderField])));
        }
        if (range) rows = rows.slice(range[0], range[1] + 1);
        return resolve({ data: rows.map((row) => ({ ...row })), error: null, count });
      },
    };
    return builder;
  }

  const tkError = (message, code = "P0001") => ({ code, message });
  function recompute(jobId, workerIds, anyDate) {
    const job = state.tk_jobs.find((row) => row.id === jobId);
    const weekStart = weekStartFor(anyDate, job.workweek_start);
    for (const workerId of new Set(workerIds)) {
      const weekEntries = state.tk_time_entries
        .filter((entry) => entry.job_id === jobId && entry.worker_id === workerId
          && weekStartFor(entry.work_date, job.workweek_start) === weekStart)
        .sort((a, b) => a.entry_seq - b.entry_seq);
      if (!weekEntries.length) continue;
      const { splits } = splitWeekHours(
        weekEntries.map((entry) => ({ ...entry, hours: Number(entry.hours) })),
        {
          ...job,
          daily_st_cap: Number(job.daily_st_cap),
          daily_dt_after: Number(job.daily_dt_after),
          weekly_st_cap: Number(job.weekly_st_cap),
        },
        weekStart,
      );
      for (const entry of weekEntries) {
        const split = splits.get(entry.id);
        if (split.st === entry.st_hundredths && split.ot === entry.ot_hundredths
          && split.dt === entry.dt_hundredths) continue;
        const sheet = state.tk_timesheets.find((row) => row.id === entry.timesheet_id);
        if (sheet.status === "locked") {
          throw tkError("TK_CONFLICT: This change would re-split hours on a locked crew sheet in the same workweek. Record a revision on the locked day instead; nothing was saved.");
        }
        entry.st_hundredths = split.st;
        entry.ot_hundredths = split.ot;
        entry.dt_hundredths = split.dt;
      }
    }
  }
  function insertEntries(sheet, entries, source = "manual") {
    for (const entry of entries) {
      if (state.tk_time_entries.some((row) => row.id === entry.id)) {
        throw tkError("duplicate key", "23505");
      }
      seq += 1;
      state.tk_time_entries.push({
        owner_id: OWNER, job_id: sheet.job_id, timesheet_id: sheet.id,
        work_date: sheet.work_date, source, entry_seq: seq,
        st_hundredths: Math.round(entry.hours * 100),
        ot_hundredths: 0, dt_hundredths: 0, ...entry,
      });
    }
  }
  function validateEntries(jobId, entries) {
    for (const entry of entries) {
      if (!state.tk_workers.some((w) => w.id === entry.worker_id && w.job_id === jobId)) {
        throw tkError("TK_INVALID: One of those workers is not on this job.");
      }
      if (!state.tk_crafts.some((c) => c.id === entry.craft_id && c.job_id === jobId)) {
        throw tkError("TK_INVALID: One of those crafts is not on this job.");
      }
    }
  }

  const handlers = {
    tk_create_job({ p_job }) {
      state.tk_jobs.push({ owner_id: OWNER, is_demo: false, ...p_job });
      return { outcome: "ok", job_id: p_job.id };
    },
    tk_update_job({ p_job_id, p_job }) {
      const job = state.tk_jobs.find((row) => row.id === p_job_id);
      if (!job) throw tkError("TK_NOT_FOUND: That job was not found.");
      const ruleFields = [
        "ot_preset", "daily_st_cap", "daily_dt_after", "weekly_st_cap",
        "seventh_day_dt", "per_diem_rule", "per_diem_rate_cents",
        "workweek_start",
      ];
      const rulesChanged = ruleFields.some(
        (field) => (p_job[field] ?? job[field]) !== job[field]);
      const hasFinal = state.tk_time_entries.some((entry) => {
        const sheet = state.tk_timesheets.find((row) => row.id === entry.timesheet_id);
        return entry.job_id === p_job_id
          && (sheet.status === "approved" || sheet.status === "locked");
      });
      if (rulesChanged && hasFinal) {
        throw tkError("TK_CONFLICT: Overtime and per-diem rules cannot change after crew sheets are approved or locked on this job. Nothing was saved.");
      }
      Object.assign(job, p_job);
      let recomputed = 0;
      if (rulesChanged) {
        // #940: recompute every affected editable worker week under
        // the new rules/anchor in the same operation.
        const pairs = new Map();
        for (const entry of state.tk_time_entries) {
          const sheet = state.tk_timesheets.find((row) => row.id === entry.timesheet_id);
          if (entry.job_id !== p_job_id || sheet.status !== "draft") continue;
          const weekStart = weekStartFor(entry.work_date, job.workweek_start);
          pairs.set(`${entry.worker_id}|${weekStart}`,
            { workerId: entry.worker_id, weekStart });
        }
        for (const { workerId, weekStart } of pairs.values()) {
          recompute(p_job_id, [workerId], weekStart);
          recomputed += 1;
        }
      }
      return { outcome: "ok", job_id: p_job_id, recomputed_worker_weeks: recomputed };
    },
    tk_create_craft({ p_craft }) {
      if (!state.tk_jobs.some((j) => j.id === p_craft.job_id)) {
        throw tkError("TK_NOT_FOUND: That job was not found.");
      }
      if (state.tk_crafts.some((c) => c.job_id === p_craft.job_id && c.code === p_craft.code)) {
        throw tkError("duplicate key", "23505");
      }
      state.tk_crafts.push({ owner_id: OWNER, ...p_craft });
      return { outcome: "ok", craft_id: p_craft.id };
    },
    tk_create_workers({ p_job_id, p_workers }) {
      for (const worker of p_workers) {
        if (state.tk_workers.some((w) => w.job_id === p_job_id
          && w.payroll_employee_id === worker.payroll_employee_id)) {
          throw tkError("duplicate key", "23505");
        }
      }
      for (const worker of p_workers) {
        state.tk_workers.push({
          owner_id: OWNER, job_id: p_job_id, status: "active", ...worker,
        });
      }
      return {
        outcome: "ok", imported: p_workers.length,
        worker_ids: p_workers.map((w) => w.id),
      };
    },
    tk_create_timesheet({ p_sheet, p_entries }) {
      if (state.tk_timesheets.some((s) => s.job_id === p_sheet.job_id
        && s.work_date === p_sheet.work_date && s.crew_name === p_sheet.crew_name)) {
        throw tkError("duplicate key", "23505");
      }
      validateEntries(p_sheet.job_id, p_entries);
      const sheet = {
        owner_id: OWNER, status: "draft", approved_by: null, approved_at: null,
        locked_by: null, locked_at: null, ...p_sheet,
      };
      state.tk_timesheets.push(sheet);
      insertEntries(sheet, p_entries);
      recompute(sheet.job_id, p_entries.map((e) => e.worker_id), sheet.work_date);
      return { outcome: "ok", timesheet_id: sheet.id, entry_count: p_entries.length };
    },
    tk_replace_timesheet_entries({ p_timesheet_id, p_entries }) {
      const sheet = state.tk_timesheets.find((s) => s.id === p_timesheet_id);
      if (!sheet) throw tkError("TK_NOT_FOUND: That crew sheet was not found.");
      if (sheet.status === "locked") {
        throw tkError("TK_CONFLICT: This day is locked. Corrections are recorded as revisions, never silent edits.");
      }
      if (sheet.status !== "draft") {
        throw tkError("TK_CONFLICT: This crew sheet is approved. Send it back to draft before editing entries.");
      }
      validateEntries(sheet.job_id, p_entries);
      const affected = [
        ...state.tk_time_entries.filter((e) => e.timesheet_id === sheet.id)
          .map((e) => e.worker_id),
        ...p_entries.map((e) => e.worker_id),
      ];
      state.tk_time_entries = state.tk_time_entries
        .filter((e) => e.timesheet_id !== sheet.id);
      insertEntries(sheet, p_entries);
      recompute(sheet.job_id, affected, sheet.work_date);
      return {
        outcome: "ok", timesheet_id: sheet.id, entry_count: p_entries.length,
        crew_name: sheet.crew_name, work_date: sheet.work_date,
      };
    },
    tk_transition_timesheet({ p_timesheet_id, p_status, p_actor_name }) {
      const sheet = state.tk_timesheets.find((s) => s.id === p_timesheet_id);
      if (!sheet) throw tkError("TK_NOT_FOUND: That crew sheet was not found.");
      const allowed = { draft: ["approved"], approved: ["locked", "draft"], locked: [] };
      if (sheet.status === p_status) {
        throw tkError(`TK_CONFLICT: This crew sheet is already ${p_status}.`);
      }
      if (!allowed[sheet.status].includes(p_status)) {
        throw tkError(sheet.status === "locked"
          ? "TK_CONFLICT: This day is locked. Corrections are recorded as revisions, never silent edits."
          : `TK_CONFLICT: A ${sheet.status} crew sheet cannot move straight to ${p_status}.`);
      }
      if (p_status === "approved" || p_status === "locked") {
        // #940: locked recompute at approval/lock.
        recompute(sheet.job_id,
          state.tk_time_entries.filter((e) => e.timesheet_id === sheet.id)
            .map((e) => e.worker_id),
          sheet.work_date);
      }
      sheet.status = p_status;
      if (p_status === "approved") {
        sheet.approved_by = p_actor_name; sheet.approved_at = "now";
        sheet.approved_by_user_id = OWNER;
        sheet.locked_by = null; sheet.locked_at = null; sheet.locked_by_user_id = null;
      } else if (p_status === "locked") {
        sheet.locked_by = p_actor_name; sheet.locked_at = "now";
        sheet.locked_by_user_id = OWNER;
      } else {
        sheet.approved_by = null; sheet.approved_at = null; sheet.approved_by_user_id = null;
        sheet.locked_by = null; sheet.locked_at = null; sheet.locked_by_user_id = null;
      }
      return {
        outcome: "ok", timesheet_id: sheet.id, status: p_status,
        crew_name: sheet.crew_name, work_date: sheet.work_date,
      };
    },
    tk_delete_timesheet({ p_timesheet_id }) {
      const sheet = state.tk_timesheets.find((s) => s.id === p_timesheet_id);
      if (!sheet) throw tkError("TK_NOT_FOUND: That crew sheet was not found.");
      if (sheet.status === "locked") {
        throw tkError("TK_CONFLICT: A locked crew sheet cannot be deleted. Record a revision instead.");
      }
      if (sheet.status !== "draft") {
        throw tkError("TK_CONFLICT: This crew sheet is approved. Send it back to draft before deleting it.");
      }
      const entries = state.tk_time_entries.filter((e) => e.timesheet_id === sheet.id);
      state.tk_time_entries = state.tk_time_entries.filter((e) => e.timesheet_id !== sheet.id);
      state.tk_timesheets = state.tk_timesheets.filter((s) => s.id !== sheet.id);
      recompute(sheet.job_id, entries.map((e) => e.worker_id), sheet.work_date);
      return {
        outcome: "ok", timesheet_id: sheet.id, entry_count: entries.length,
        crew_name: sheet.crew_name, work_date: sheet.work_date,
      };
    },
    tk_record_revision({ p_revision }) {
      const sheet = state.tk_timesheets.find((s) => s.id === p_revision.timesheet_id);
      if (!sheet) throw tkError("TK_NOT_FOUND: That crew sheet was not found.");
      if (sheet.status !== "locked") {
        throw tkError("TK_CONFLICT: Revisions are for locked days. Edit the draft crew sheet directly.");
      }
      state.tk_revisions.push({
        owner_id: OWNER, id: p_revision.id, timesheet_id: sheet.id,
        entry_id: p_revision.entry_id, reason: p_revision.reason,
        before_json: state.tk_time_entries
          .filter((e) => e.timesheet_id === sheet.id).map((e) => ({ ...e })),
        after_json: p_revision.after_json,
        created_by: p_revision.actor_name, created_by_user_id: OWNER,
      });
      return {
        outcome: "ok", revision_id: p_revision.id,
        crew_name: sheet.crew_name, work_date: sheet.work_date,
      };
    },
    tk_begin_export_snapshot({ p_export }) {
      const job = state.tk_jobs.find((j) => j.id === p_export.job_id);
      if (!job) throw tkError("TK_NOT_FOUND: That job was not found.");
      const sheets = state.tk_timesheets
        .filter((s) => s.job_id === job.id
          && (s.status === "approved" || s.status === "locked")
          && s.work_date >= p_export.period_start && s.work_date <= p_export.period_end)
        .sort((a, b) => a.work_date.localeCompare(b.work_date));
      const sheetIds = new Set(sheets.map((s) => s.id));
      const entries = state.tk_time_entries
        .filter((e) => sheetIds.has(e.timesheet_id))
        .sort((a, b) => a.work_date.localeCompare(b.work_date) || a.entry_seq - b.entry_seq);
      if (!entries.length) {
        throw tkError("TK_INVALID: No approved or locked crew sheets in that period, so there is nothing to export.");
      }
      const workers = state.tk_workers.filter((w) => w.job_id === job.id);
      const crafts = state.tk_crafts.filter((c) => c.job_id === job.id);
      let rowCount;
      if (p_export.format === "adp_csv") {
        rowCount = entries.reduce((total, e) => total
          + (e.st_hundredths > 0) + (e.ot_hundredths > 0) + (e.dt_hundredths > 0), 0)
          + workers.filter((w) => w.per_diem_eligible
            && entries.some((e) => e.worker_id === w.id)).length;
      } else {
        rowCount = new Set(entries.map((e) => `${e.cost_code}|${e.craft_id}`)).size;
      }
      const snapshot = {
        job: { ...job }, crafts, workers, timesheets: sheets,
        entries: client.corruptSnapshot ? entries.slice(1) : entries,
        counts: {
          sheets: sheets.length, entries: entries.length,
          referenced_workers: new Set(entries.map((e) => e.worker_id)).size,
          referenced_crafts: new Set(entries.map((e) => e.craft_id)).size,
          row_count: rowCount,
        },
      };
      const hash = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
      // #940 phase 1: pending, snapshot hash only, no file hash yet.
      state.tk_exports.push({
        owner_id: OWNER, id: p_export.id, job_id: job.id, format: p_export.format,
        period_start: p_export.period_start, period_end: p_export.period_end,
        row_count: rowCount, file_sha256: null, snapshot_sha256: hash,
        status: "pending", finalized_at: null, finalized_by_user_id: null,
        generated_by: p_export.actor_name, generated_by_user_id: OWNER,
      });
      return {
        ...snapshot, outcome: "ok", export_id: p_export.id,
        format: p_export.format, row_count: rowCount, status: "pending",
        snapshot_sha256: hash, file_sha256: null,
      };
    },
    tk_finalize_export({
      p_export_id, p_file_sha256, p_row_count, p_snapshot_sha256,
      p_actor_user_id,
    }) {
      const row = state.tk_exports.find((entry) => entry.id === p_export_id);
      if (!row) throw tkError("TK_NOT_FOUND: That export was not found.");
      if (!/^[0-9a-f]{64}$/.test(p_file_sha256 || "")
        || !/^[0-9a-f]{64}$/.test(p_snapshot_sha256 || "")
        || !p_actor_user_id) {
        throw tkError("TK_INVALID: Export finalization needs the CSV file hash, the snapshot hash, the verified row count, and the exporting user.");
      }
      if (row.generated_by_user_id !== p_actor_user_id) {
        throw tkError("TK_FORBIDDEN: This export can only be finalized for the user who started it. Nothing was finalized.");
      }
      if (row.status === "finalized") {
        if (row.file_sha256 === p_file_sha256
          && row.snapshot_sha256 === p_snapshot_sha256
          && row.row_count === p_row_count) {
          return {
            outcome: "ok", export_id: p_export_id, status: "finalized",
            already_finalized: true, file_sha256: row.file_sha256,
            snapshot_sha256: row.snapshot_sha256, row_count: row.row_count,
          };
        }
        throw tkError("TK_CONFLICT: This export is already finalized with a different file. Re-export the period as a new batch instead; nothing was changed.");
      }
      if (row.status !== "pending"
        || row.snapshot_sha256 !== p_snapshot_sha256
        || row.row_count !== p_row_count) {
        throw tkError("TK_CONFLICT: Export stopped: the verified file does not match the pending snapshot, so nothing was finalized.");
      }
      row.status = "finalized";
      row.file_sha256 = p_file_sha256;
      row.finalized_at = "now";
      row.finalized_by_user_id = p_actor_user_id;
      return {
        outcome: "ok", export_id: p_export_id, status: "finalized",
        already_finalized: false, file_sha256: p_file_sha256,
        snapshot_sha256: p_snapshot_sha256, row_count: p_row_count,
      };
    },
    tk_seed_demo({ p_seed }) {
      if (state.tk_jobs.some((j) => j.is_demo)) {
        throw tkError("TK_CONFLICT: The synthetic demo job already exists. Delete it first if you want a fresh seed.");
      }
      state.tk_jobs.push({ ...p_seed.job });
      state.tk_crafts.push(...p_seed.crafts.map((row) => ({ ...row })));
      state.tk_workers.push(...p_seed.workers.map((row) => ({ ...row })));
      state.tk_timesheets.push(...p_seed.timesheets.map((row) => ({ ...row })));
      for (const entry of p_seed.entries) {
        seq += 1;
        state.tk_time_entries.push({ ...entry, job_id: p_seed.job.id, entry_seq: seq });
      }
      return {
        outcome: "ok", job_id: p_seed.job.id,
        worker_count: p_seed.workers.length, sheet_count: p_seed.timesheets.length,
      };
    },
  };

  async function rpc(name, params, trusted = false) {
    client.rpcCalls.push({ name, params, trusted });
    if (missingRpc || missingTables.length) {
      return { data: null, error: { code: "PGRST202", message: "function not found" } };
    }
    // #961 ACL: finalize is service_role-only; the authenticated
    // client gets permission denied, exactly like PostgREST.
    if (name === "tk_finalize_export" && !trusted) {
      return {
        data: null,
        error: { code: "42501", message: "permission denied for function tk_finalize_export" },
      };
    }
    if (client.beforeRpc) client.beforeRpc(name, params, state);
    const snapshot = structuredClone(state);
    try {
      return { data: handlers[name](params), error: null };
    } catch (error) {
      for (const table of TABLES) state[table] = snapshot[table];
      return { data: null, error };
    }
  }

  client.from = from;
  client.rpc = (name, params) => rpc(name, params, false);
  client.serviceClient = { rpc: (name, params) => rpc(name, params, true) };
  return client;
}

let client;
function request(body) {
  return { json: async () => body };
}
async function json(response) {
  return { status: response.status, body: await response.json() };
}

beforeEach(() => {
  client = makeClient();
  createAuthenticatedForgeApplication.mockResolvedValue({
    supabaseClient: client, effectiveOwnerId: OWNER, user: { id: OWNER },
  });
  createTimekeeperExportServiceClient.mockReturnValue(client.serviceClient);
});

async function seedJobCraftWorker() {
  const job = await json(await postJob(request({
    name: "Demo Turnaround", otPreset: "turnaround_7x12",
    perDiemRateCents: 12500, workweekStart: "2026-12-21",
  })));
  const craft = await json(await postCraft(request({
    jobId: job.body.jobId, code: "PF", name: "Pipefitter",
    rateCents: 4800, burdenPct: 30,
  })));
  const worker = await json(await postWorker(request({
    jobId: job.body.jobId, fullName: "Demo Worker 01",
    payrollEmployeeId: "DEMO-0001", craftId: craft.body.craftId,
    perDiemEligible: true,
  })));
  return { jobId: job.body.jobId, craftId: craft.body.craftId, workerId: worker.body.workerId };
}

describe("timekeeper routes", () => {
  it("crew sheet save computes splits; approve -> lock; locked edit refused; revision recorded", async () => {
    const { jobId, workerId } = await seedJobCraftWorker();
    let sheetId;
    for (let offset = 0; offset < 7; offset += 1) {
      const created = await json(await postTimesheet(request({
        jobId, workDate: `2026-12-${21 + offset}`, crewName: "Crew A",
        foremanName: "Demo Foreman",
        entries: [{ workerId, costCode: "AREA-10", hours: 12 }],
      })));
      expect(created.status).toBe(200);
      sheetId = created.body.timesheetId;
    }
    const entries = client.state.tk_time_entries;
    const sum = (key) => entries.reduce((total, row) => total + row[key], 0);
    expect([sum("st_hundredths"), sum("ot_hundredths"), sum("dt_hundredths")])
      .toEqual([4000, 3200, 1200]);

    const jump = await json(await patchTimesheet(
      request({ status: "locked" }), { params: { timesheetId: sheetId } }));
    expect(jump.status).toBe(409);

    for (const sheet of client.state.tk_timesheets) {
      const approved = await json(await patchTimesheet(
        request({ status: "approved", actorName: "Demo Foreman" }),
        { params: { timesheetId: sheet.id } }));
      expect(approved.status).toBe(200);
      const locked = await json(await patchTimesheet(
        request({ status: "locked", actorName: "Demo Timekeeper" }),
        { params: { timesheetId: sheet.id } }));
      expect(locked.status).toBe(200);
      expect(sheet.locked_by_user_id).toBe(OWNER);
    }

    const edit = await json(await patchTimesheet(
      request({ entries: [{ workerId, costCode: "AREA-10", hours: 8 }] }),
      { params: { timesheetId: sheetId } }));
    expect(edit.status).toBe(409);
    expect(edit.body.error).toMatch(/locked.*revisions/i);

    const revision = await json(await postRevision(
      request({ reason: "Gate log showed 11.5 hours", actorName: "Demo Timekeeper" }),
      { params: { timesheetId: sheetId } }));
    expect(revision.status).toBe(200);
    expect(client.state.tk_revisions).toHaveLength(1);
    expect(client.state.tk_revisions[0].before_json).toHaveLength(1);
    expect(client.state.tk_revisions[0].created_by_user_id).toBe(OWNER);
  });

  it("concurrent lock between route read and RPC write refuses the edit", async () => {
    const { jobId, workerId } = await seedJobCraftWorker();
    const created = await json(await postTimesheet(request({
      jobId, workDate: "2026-12-21", crewName: "Crew A",
      entries: [{ workerId, costCode: "AREA-10", hours: 12 }],
    })));
    // The sheet locks after the route's draft read, before the RPC.
    client.beforeRpc = (name, params, state) => {
      if (name === "tk_replace_timesheet_entries") {
        state.tk_timesheets[0].status = "locked";
      }
    };
    const edit = await json(await patchTimesheet(
      request({ entries: [{ workerId, costCode: "AREA-10", hours: 8 }] }),
      { params: { timesheetId: created.body.timesheetId } }));
    expect(edit.status).toBe(409);
    expect(edit.body.error).toMatch(/locked.*revisions/i);
    expect(client.state.tk_time_entries[0].hours).toBe(12);
  });

  it("failed replacement leaves the original entries untouched", async () => {
    const { jobId, workerId } = await seedJobCraftWorker();
    const created = await json(await postTimesheet(request({
      jobId, workDate: "2026-12-21", crewName: "Crew A",
      entries: [{ workerId, costCode: "AREA-10", hours: 12 }],
    })));
    // Force the RPC to fail after the route validation passes.
    client.beforeRpc = (name, params) => {
      if (name === "tk_replace_timesheet_entries") {
        params.p_entries = [
          ...params.p_entries,
          {
            id: "ghost-entry", worker_id: "ghost",
            craft_id: params.p_entries[0].craft_id, cost_code: "AREA-10", hours: 1,
          },
        ];
      }
    };
    const edit = await json(await patchTimesheet(
      request({ entries: [{ workerId, costCode: "AREA-10", hours: 10 }] }),
      { params: { timesheetId: created.body.timesheetId } }));
    expect(edit.status).toBe(400);
    expect(client.state.tk_time_entries).toHaveLength(1);
    expect(client.state.tk_time_entries[0].hours).toBe(12);
  });

  it("deleting an earlier draft recomputes the later approved sheet", async () => {
    const { jobId, workerId } = await seedJobCraftWorker();
    const sheetIds = [];
    for (let offset = 0; offset < 6; offset += 1) {
      const created = await json(await postTimesheet(request({
        jobId, workDate: `2026-12-${21 + offset}`, crewName: "Crew A",
        entries: [{ workerId, costCode: "AREA-10", hours: 12 }],
      })));
      sheetIds.push(created.body.timesheetId);
    }
    await patchTimesheet(request({ status: "approved" }),
      { params: { timesheetId: sheetIds[5] } });
    const saturday = () => client.state.tk_time_entries
      .find((entry) => entry.timesheet_id === sheetIds[5]);
    expect([saturday().st_hundredths, saturday().ot_hundredths]).toEqual([0, 1200]);

    const deleted = await json(await deleteTimesheet(
      request({}), { params: { timesheetId: sheetIds[4] } }));
    expect(deleted.status).toBe(200);
    expect([saturday().st_hundredths, saturday().ot_hundredths]).toEqual([800, 400]);

    // Approved sheets refuse delete until sent back to draft.
    const refused = await json(await deleteTimesheet(
      request({}), { params: { timesheetId: sheetIds[5] } }));
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/back to draft/);
  });

  it("export refuses draft-only periods, then exports ADP rows after lock", async () => {
    const { jobId, workerId } = await seedJobCraftWorker();
    const created = await json(await postTimesheet(request({
      jobId, workDate: "2026-12-21", crewName: "Crew A",
      entries: [{ workerId, costCode: "AREA-10", hours: 12 }],
    })));
    const refused = await json(await postExport(request({
      jobId, format: "adp_csv", periodStart: "2026-12-21", periodEnd: "2026-12-27",
    })));
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/nothing to export/);

    await patchTimesheet(request({ status: "approved" }),
      { params: { timesheetId: created.body.timesheetId } });
    await patchTimesheet(request({ status: "locked" }),
      { params: { timesheetId: created.body.timesheetId } });
    const exported = await json(await postExport(request({
      jobId, format: "adp_csv", periodStart: "2026-12-21", periodEnd: "2026-12-27",
    })));
    expect(exported.status).toBe(200);
    expect(exported.body.csv).toContain("DEMO-0001,Demo Worker 01,2026-12-21,REG,8.00,AREA-10,PF");
    expect(exported.body.csv).toContain("DEMO-0001,Demo Worker 01,2026-12-21,OT,4.00,AREA-10,PF");
    expect(exported.body.csv).toContain("PD,1.00");
    expect(exported.body.completeness).toMatchObject({ sheets: 1, entries: 1 });
    expect(client.state.tk_exports).toHaveLength(1);
    const record = client.state.tk_exports[0];
    expect(record.status).toBe("finalized");
    // file_sha256 binds the exact CSV bytes returned; the snapshot
    // digest is a distinct field binding the snapshot JSON.
    expect(record.file_sha256)
      .toBe(createHash("sha256").update(exported.body.csv, "utf8").digest("hex"));
    expect(record.snapshot_sha256).toHaveLength(64);
    expect(record.snapshot_sha256).not.toBe(record.file_sha256);
    expect(exported.body.fileSha256).toBe(record.file_sha256);
    expect(exported.body.snapshotSha256).toBe(record.snapshot_sha256);
    expect(exported.body.exportStatus).toBe("finalized");
    expect(record.finalized_by_user_id).toBe(OWNER);
    expect(record.generated_by_user_id).toBe(OWNER);
    // #961: finalize went through the trusted service client with
    // the session actor, never the authenticated client.
    const finalizeCalls = client.rpcCalls
      .filter((call) => call.name === "tk_finalize_export");
    expect(finalizeCalls).toHaveLength(1);
    expect(finalizeCalls[0].trusted).toBe(true);
    expect(finalizeCalls[0].params.p_actor_user_id).toBe(OWNER);
    expect(finalizeCalls[0].params.p_file_sha256).toBe(record.file_sha256);
  });

  it("export fails closed without the trusted finalizer, recording nothing", async () => {
    const { jobId, workerId } = await seedJobCraftWorker();
    const created = await json(await postTimesheet(request({
      jobId, workDate: "2026-12-21", crewName: "Crew A",
      entries: [{ workerId, costCode: "AREA-10", hours: 12 }],
    })));
    await patchTimesheet(request({ status: "approved" }),
      { params: { timesheetId: created.body.timesheetId } });
    await patchTimesheet(request({ status: "locked" }),
      { params: { timesheetId: created.body.timesheetId } });
    // No service key configured: no pending row, no CSV, no success
    // -- and never a fallback to authenticated finalization.
    createTimekeeperExportServiceClient.mockReturnValue(null);
    const refused = await json(await postExport(request({
      jobId, format: "adp_csv", periodStart: "2026-12-21", periodEnd: "2026-12-27",
    })));
    expect(refused.status).toBe(503);
    expect(refused.body.success).toBeUndefined();
    expect(refused.body.csv).toBeUndefined();
    expect(refused.body.error).toMatch(/trusted export finalizer is not configured/);
    expect(client.state.tk_exports).toHaveLength(0);
    expect(client.rpcCalls.filter((call) => call.name === "tk_finalize_export"))
      .toHaveLength(0);
  });

  it("export never reports success on an incomplete snapshot", async () => {
    const { jobId, workerId } = await seedJobCraftWorker();
    const created = await json(await postTimesheet(request({
      jobId, workDate: "2026-12-21", crewName: "Crew A",
      entries: [{ workerId, costCode: "AREA-10", hours: 12 }],
    })));
    await patchTimesheet(request({ status: "approved" }),
      { params: { timesheetId: created.body.timesheetId } });
    client.corruptSnapshot = true;
    const exported = await json(await postExport(request({
      jobId, format: "adp_csv", periodStart: "2026-12-21", periodEnd: "2026-12-27",
    })));
    expect(exported.status).toBe(500);
    expect(exported.body.success).toBeUndefined();
    expect(exported.body.error).toMatch(/incomplete/);
    // #940: the refusal leaves an explicitly pending record with no
    // file hash -- never a completed export.
    expect(client.state.tk_exports).toHaveLength(1);
    expect(client.state.tk_exports[0].status).toBe("pending");
    expect(client.state.tk_exports[0].file_sha256).toBeNull();
    expect(client.state.tk_exports[0].snapshot_sha256).toHaveLength(64);
  });

  it("draft rule edit recomputes splits before approve/lock/export", async () => {
    const { jobId, workerId } = await seedJobCraftWorker();
    const created = await json(await postTimesheet(request({
      jobId, workDate: "2026-12-21", crewName: "Crew A",
      entries: [{ workerId, costCode: "AREA-10", hours: 10 }],
    })));
    // Saved under daily cap 8: 8 ST / 2 OT.
    expect(client.state.tk_time_entries[0]).toMatchObject({
      st_hundredths: 800, ot_hundredths: 200,
    });
    // Rule edit to four_tens (daily cap 10) with only drafts: the
    // stored split recomputes in the same operation.
    const patched = await json(await patchJob(
      request({ otPreset: "four_tens" }), { params: { jobId } }));
    expect(patched.status).toBe(200);
    expect(client.state.tk_time_entries[0]).toMatchObject({
      st_hundredths: 1000, ot_hundredths: 0,
    });
    await patchTimesheet(request({ status: "approved" }),
      { params: { timesheetId: created.body.timesheetId } });
    await patchTimesheet(request({ status: "locked" }),
      { params: { timesheetId: created.body.timesheetId } });
    const exported = await json(await postExport(request({
      jobId, format: "adp_csv", periodStart: "2026-12-21", periodEnd: "2026-12-27",
    })));
    expect(exported.status).toBe(200);
    expect(exported.body.csv).toContain("REG,10.00");
    expect(exported.body.csv).not.toContain(",OT,");
    // Rule edits freeze once final hours exist.
    const frozen = await json(await patchJob(
      request({ otPreset: "turnaround_7x12" }), { params: { jobId } }));
    expect(frozen.status).toBe(409);
    expect(frozen.body.error).toMatch(/cannot change after/);
  });

  it("roster CSV import works and duplicate payroll ID is refused", async () => {
    const { jobId } = await seedJobCraftWorker();
    const imported = await json(await postWorker(request({
      jobId,
      rosterCsv: "full_name,payroll_employee_id,craft_code,per_diem_eligible\n"
        + "Demo Worker 02,DEMO-0002,PF,yes\nDemo Worker 03,DEMO-0003,PF,no\n",
    })));
    expect(imported.status).toBe(200);
    expect(imported.body.imported).toBe(2);
    const dup = await json(await postWorker(request({
      jobId,
      rosterCsv: "full_name,payroll_employee_id,craft_code\nDemo X,DEMO-0002,PF\n",
    })));
    expect(dup.status).toBe(409);
    expect(client.state.tk_workers).toHaveLength(3);
  });

  it("demo seed builds 40 synthetic workers once, then refuses a second seed", async () => {
    const seeded = await json(await postDemoSeed(request({ workweekStart: "2026-12-21" })));
    expect(seeded.status).toBe(200);
    expect(client.state.tk_workers).toHaveLength(40);
    expect(client.state.tk_timesheets).toHaveLength(7);
    expect(client.state.tk_jobs[0].is_demo).toBe(true);
    const again = await json(await postDemoSeed(request({})));
    expect(again.status).toBe(409);
  });

  it("missing tables/RPC degrade to plain-words 503, not 500", async () => {
    client = makeClient({ missingTables: TABLES });
    createAuthenticatedForgeApplication.mockResolvedValue({
      supabaseClient: client, effectiveOwnerId: OWNER,
    });
    const created = await json(await postJob(request({ name: "X" })));
    expect(created.status).toBe(503);
    expect(created.body.notApplied).toBe(true);

    client = makeClient({ missingRpc: true });
    createAuthenticatedForgeApplication.mockResolvedValue({
      supabaseClient: client, effectiveOwnerId: OWNER,
    });
    const rpcMissing = await json(await postJob(request({ name: "X" })));
    expect(rpcMissing.status).toBe(503);
    expect(rpcMissing.body.notApplied).toBe(true);
    // No fallback to direct writes.
    expect(client.state.tk_jobs).toHaveLength(0);
  });
});

describe("loadTable pagination and completeness (#919)", () => {
  it("pages past the row cap and returns every row in id order", async () => {
    const total = TK_PAGE_SIZE * 2 + 17;
    for (let i = 0; i < total; i += 1) {
      client.state.tk_workers.push({
        owner_id: OWNER, id: `w${String(i).padStart(6, "0")}`,
        job_id: "job1", full_name: `Demo Worker ${i}`,
      });
    }
    const rows = await loadTable(client, OWNER, "tk_workers", { job_id: "job1" });
    expect(rows).toHaveLength(total);
    expect(rows[0].id).toBe("w000000");
    expect(rows[total - 1].id).toBe(`w${String(total - 1).padStart(6, "0")}`);
  });

  it("bundle GET returns complete counts past the cap", async () => {
    for (let i = 0; i < TK_PAGE_SIZE + 5; i += 1) {
      client.state.tk_workers.push({
        owner_id: OWNER, id: `w${String(i).padStart(6, "0")}`, job_id: "job1",
      });
    }
    const bundle = await json(await getBundle());
    expect(bundle.status).toBe(200);
    expect(bundle.body.workers).toHaveLength(TK_PAGE_SIZE + 5);
    expect(bundle.body.counts.workers).toBe(TK_PAGE_SIZE + 5);
  });

  it("throws instead of returning partial data when the count drifts", async () => {
    const drifting = {
      from() {
        const builder = {
          select: () => builder,
          eq: () => builder,
          order: () => builder,
          range: (fromIndex) => Promise.resolve({
            data: Array.from({ length: TK_PAGE_SIZE }, (_, i) => ({
              id: `w${fromIndex + i}`,
            })),
            error: null,
            count: fromIndex === 0 ? TK_PAGE_SIZE + 1 : TK_PAGE_SIZE + 2,
          }),
        };
        return builder;
      },
    };
    await expect(loadTable(drifting, OWNER, "tk_workers"))
      .rejects.toThrow(/incomplete/);
  });
});
