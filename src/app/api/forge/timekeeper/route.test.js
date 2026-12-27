import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({
  createAuthenticatedForgeApplication: vi.fn(),
}));
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { POST as postJob } from "./jobs/route";
import { POST as postCraft } from "./crafts/route";
import { POST as postWorker } from "./workers/route";
import { POST as postTimesheet } from "./timesheets/route";
import { PATCH as patchTimesheet } from "./timesheets/[timesheetId]/route";
import { POST as postRevision } from "./timesheets/[timesheetId]/revisions/route";
import { POST as postExport } from "./export/route";
import { POST as postDemoSeed } from "./demo-seed/route";

const OWNER = "owner-1";
const TABLES = [
  "tk_jobs", "tk_crafts", "tk_workers", "tk_timesheets",
  "tk_time_entries", "tk_revisions", "tk_exports",
];

// In-memory table double honoring eq/select/maybeSingle/insert/update/
// delete with the unique constraints the routes rely on, so a route that
// forgot the owner filter would visibly leak here.
function makeClient({ missingTables = [] } = {}) {
  const state = Object.fromEntries(TABLES.map((table) => [table, []]));
  function uniqueViolation(table, rows) {
    return rows.some((row) => state[table].some((other) => (
      other.owner_id === row.owner_id && other.id !== row.id && (
        (table === "tk_crafts" && other.job_id === row.job_id && other.code === row.code)
        || (table === "tk_workers" && other.job_id === row.job_id
          && other.payroll_employee_id === row.payroll_employee_id)
        || (table === "tk_timesheets" && other.job_id === row.job_id
          && other.work_date === row.work_date && other.crew_name === row.crew_name)
      ))));
  }
  function from(table) {
    const filters = [];
    let op = "select";
    let payload = null;
    const matches = (row) => filters.every(([field, value]) => row[field] === value);
    const missing = () => (missingTables.includes(table) ? { code: "PGRST205" } : null);
    const builder = {
      select() { return builder; },
      eq(field, value) { filters.push([field, value]); return builder; },
      insert(rows) { op = "insert"; payload = Array.isArray(rows) ? rows : [rows]; return builder; },
      update(patch) { op = "update"; payload = patch; return builder; },
      delete() { op = "delete"; return builder; },
      async maybeSingle() {
        const error = missing();
        if (error) return { data: null, error };
        const row = state[table].find(matches);
        return { data: row ? { ...row } : null, error: null };
      },
      then(resolve) {
        const error = missing();
        if (error) return resolve({ data: null, error });
        if (op === "insert") {
          if (uniqueViolation(table, payload)) {
            return resolve({ data: null, error: { code: "23505" } });
          }
          state[table].push(...payload.map((row) => ({ ...row })));
          return resolve({ data: null, error: null });
        }
        if (op === "update") {
          for (const row of state[table].filter(matches)) Object.assign(row, payload);
          return resolve({ data: null, error: null });
        }
        if (op === "delete") {
          state[table] = state[table].filter((row) => !matches(row));
          return resolve({ data: null, error: null });
        }
        return resolve({
          data: state[table].filter(matches).map((row) => ({ ...row })), error: null,
        });
      },
    };
    return builder;
  }
  return { state, from };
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
    supabaseClient: client, effectiveOwnerId: OWNER,
  });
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

    // Draft cannot jump straight to locked.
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
    expect(client.state.tk_exports).toHaveLength(1);
    expect(client.state.tk_exports[0].file_sha256).toHaveLength(64);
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

  it("missing tables degrade to plain-words 503, not 500", async () => {
    client = makeClient({ missingTables: TABLES });
    createAuthenticatedForgeApplication.mockResolvedValue({
      supabaseClient: client, effectiveOwnerId: OWNER,
    });
    const created = await json(await postJob(request({ name: "X" })));
    expect(created.status).toBe(503);
    expect(created.body.notApplied).toBe(true);
  });
});
