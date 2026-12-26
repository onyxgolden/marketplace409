import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({ createAuthenticatedForgeApplication: vi.fn() }));
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { GET as listLogs, POST as createLog } from "./route";
import { PATCH as patchLog, DELETE as deleteLog } from "./[logId]/route";
import { POST as addLine } from "./[logId]/lines/route";
import { PATCH as patchLine, DELETE as deleteLine } from "./[logId]/lines/[lineId]/route";
import { GET as listRentals, POST as createRental } from "../rentals/route";
import { PATCH as patchRental, DELETE as deleteRental } from "../rentals/[rentalId]/route";
import { GET as weeklyReport, POST as pinWeeklyReport } from "../weekly-report/route";
import { DELETE as deleteWeeklyReport } from "../weekly-report/[reportId]/route";

// Multi-table double, same shape as the rate-tables route test.
// Multi-table double (same shape as the commitments route test, extended
// so delete/update without maybeSingle also apply).
function makeClient(tables, { insertError = null, selectError = null, deleteError = null } = {}) {
  const state = {
    tables: Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, rows.map((row) => ({ ...row }))])),
    inserted: [], updated: null, deleted: null,
  };
  function from(table) {
    const filters = [];
    let op = "select";
    let payload = null;
    const matched = () => (state.tables[table] || []).filter((row) => filters.every(([c, v]) => row[c] === v));
    const applyDelete = () => {
      const rows = matched();
      state.tables[table] = (state.tables[table] || []).filter((row) => !rows.includes(row));
      return rows;
    };
    const node = {
      select: vi.fn(() => node),
      order: vi.fn(() => node),
      eq: vi.fn((column, value) => { filters.push([column, value]); return node; }),
      insert: vi.fn((value) => { op = "insert"; payload = value; return node; }),
      update: vi.fn((value) => { op = "update"; payload = value; return node; }),
      delete: vi.fn(() => { op = "delete"; return node; }),
      maybeSingle: vi.fn(async () => {
        if (selectError && op === "select") return { data: null, error: selectError };
        if (deleteError && op === "delete") return { data: null, error: deleteError };
        const rows = matched();
        if (op === "update") {
          if (!rows.length) return { data: null, error: null };
          Object.assign(rows[0], payload);
          state.updated = { table, ...rows[0] };
          return { data: rows[0], error: null };
        }
        if (op === "delete") {
          if (!rows.length) return { data: null, error: null };
          state.deleted = { table, ...rows[0] };
          applyDelete();
          return { data: rows[0], error: null };
        }
        return { data: rows[0] || null, error: null };
      }),
      then: (resolve, reject) => {
        let result;
        if (op === "insert") {
          if (insertError) result = { data: null, error: insertError };
          else {
            state.inserted.push({ table, ...payload });
            (state.tables[table] = state.tables[table] || []).push({ ...payload });
            result = { data: null, error: null };
          }
        } else if (op === "delete") {
          if (deleteError) result = { data: null, error: deleteError };
          else { applyDelete(); result = { data: null, error: null }; }
        } else if (op === "update") {
          const rows = matched();
          rows.forEach((row) => Object.assign(row, payload));
          result = { data: rows, error: null };
        } else if (selectError) {
          result = { data: null, error: selectError };
        } else {
          result = { data: matched(), error: null };
        }
        return Promise.resolve(result).then(resolve, reject);
      },
    };
    return node;
  }
  return { client: { from: vi.fn(from) }, state };
}


const OWNER = "user_1";
const seed = () => ({
  forge_projects: [{ owner_id: OWNER, id: "p1" }],
  cost_codes: [{ owner_id: OWNER, id: "cc1" }],
  forge_work_packages: [{ owner_id: OWNER, id: "wp1" }],
  cost_rate_tables: [
    {
      owner_id: OWNER, id: "rt2026", company_name: "ETS", name: "2026 rates",
      effective_date: "2026-01-01", created_at: "2026-01-01",
    },
    {
      owner_id: OWNER, id: "rt2027", company_name: "ETS", name: "2027 rates",
      effective_date: "2027-01-01", created_at: "2026-12-01",
    },
  ],
  cost_manpower_rates: [
    {
      owner_id: OWNER, id: "m1", rate_table_id: "rt2026", craft: "Pipefitter",
      st_rate: 80, ot_rate: 120, dt_rate: null, per_diem_per_day: 100, burden_pct: 0, markup_pct: 0,
    },
    {
      owner_id: OWNER, id: "m2", rate_table_id: "rt2026", craft: "Crane operator",
      st_rate: 90, ot_rate: null, dt_rate: null, per_diem_per_day: 0, burden_pct: 10, markup_pct: 0,
    },
    {
      owner_id: OWNER, id: "m3", rate_table_id: "rt2027", craft: "Pipefitter",
      st_rate: 200, ot_rate: null, dt_rate: null, per_diem_per_day: 0, burden_pct: 0, markup_pct: 0,
    },
  ],
  cost_equipment_rates: [
    {
      owner_id: OWNER, id: "e1", rate_table_id: "rt2026", equipment_type: "50-ton crane", operated: true,
      hourly_rate: null, daily_rate: 1000, weekly_rate: 4000, monthly_rate: 12000,
      min_rental_days: 7, delivery_cost: 500, pickup_cost: 500, unload_cost: 300, reload_cost: 300,
      fuel_burn_gph: 5, fuel_price_per_gal: 4, operator_craft: "Crane operator", operator_rate_per_hour: null,
    },
  ],
  cost_material_rates: [],
  cost_daily_logs: [],
  cost_daily_log_lines: [],
  cost_equipment_rentals: [],
  cost_weekly_reports: [],
  cost_budget_lines: [
    { owner_id: OWNER, id: "b1", project_id: "p1", cost_code_id: "cc1", work_package_id: null, budget_amount: 50000 },
  ],
  cost_commitments: [
    { owner_id: OWNER, id: "c1", project_id: "p1", committed_amount: 10000, invoiced_amount: 4000, status: "partially_invoiced" },
  ],
  cost_remaining_work: [
    { owner_id: OWNER, id: "rw1", project_id: "p1", cost_code_id: "cc1", work_package_id: null },
  ],
  cost_projections: [
    {
      owner_id: OWNER, id: "proj1", remaining_work_id: "rw1", etc_amount: 20000,
      created_at: "2026-12-24T00:00:00Z",
    },
  ],
});

function auth(client) {
  createAuthenticatedForgeApplication.mockResolvedValue({
    user: { id: OWNER }, effectiveOwnerId: OWNER, supabaseClient: client,
  });
}
function request(method, body, url = "https://test/api/forge/cost/daily-logs") {
  return new Request(url, {
    method, headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const logParams = (logId) => ({ params: Promise.resolve({ logId }) });
const lineParams = (logId, lineId) => ({ params: Promise.resolve({ logId, lineId }) });
const rentalParams = (rentalId) => ({ params: Promise.resolve({ rentalId }) });

const LOG_BODY = {
  projectId: "p1", costCodeId: "cc1", companyName: "ETS", logDate: "2026-12-21",
  manpowerLines: [{ craft: "Pipefitter", headcount: 4, stHours: 40, otHours: 8 }],
  equipmentLines: [{
    equipmentType: "50-ton crane", operated: true, units: 1,
    rentalDays: 1, plannedRentalDays: 24, operatingHoursPerUnit: 8,
  }],
};

describe("daily logs API", () => {
  beforeEach(() => vi.clearAllMocks());

  it("creates a log pinned to the version effective on the log date, priced as estimates", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const created = await createLog(request("POST", LOG_BODY));
    expect(created.status).toBe(200);
    const body = await created.json();
    // Manpower 4560 + crane accrual 1452 (planned-month tier, fuel, operator).
    expect(body.estimatedTotal).toBe(6012);
    expect(body.message).toContain("2026 rates");
    const header = state.tables.cost_daily_logs[0];
    expect(header.rate_table_id).toBe("rt2026");
    expect(header.rate_snapshot.manpower).toHaveLength(2);
    expect(state.tables.cost_daily_log_lines).toHaveLength(2);
    expect(state.tables.cost_daily_log_lines.every((line) => line.status === "estimated")).toBe(true);

    const list = await listLogs(request("GET"));
    const listBody = await list.json();
    expect(listBody.dailyLogs[0].totals.effectiveTotal).toBe(6012);
    expect(listBody.summary.totals.estimatedOpenAmount).toBe(6012);
  });

  it("refuses unpriced lines; a manual estimated amount carries the log with no table", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const refused = await createLog(request("POST", {
      ...LOG_BODY,
      manpowerLines: [{ craft: "Insulator", headcount: 2, stHours: 16 }],
      equipmentLines: [],
    }));
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toContain("Insulator");

    const manual = await createLog(request("POST", {
      projectId: "p1", costCodeId: "cc1", companyName: "NoRates Co", logDate: "2026-12-21",
      manpowerLines: [{ craft: "Insulator", headcount: 2, stHours: 16, estimatedAmountOverride: 2000 }],
    }));
    expect(manual.status).toBe(200);
    expect((await manual.json()).message).toContain("manual");
  });

  it("reconciles a line: billed variance, frozen estimate, back to estimated clears", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    await createLog(request("POST", LOG_BODY));
    const logId = state.tables.cost_daily_logs[0].id;
    const line = state.tables.cost_daily_log_lines.find((row) => row.kind === "manpower");

    const billed = await patchLine(
      request("PATCH", { status: "billed", billedAmount: 5000, billedDate: "2026-12-24", invoiceRef: "INV-1" }),
      lineParams(logId, line.id),
    );
    expect(billed.status).toBe(200);
    expect((await billed.json()).message).toContain("variance $440.00");

    const frozen = await patchLine(request("PATCH", { stHours: 41 }), lineParams(logId, line.id));
    expect(frozen.status).toBe(400);
    expect((await frozen.json()).error).toContain("frozen");

    const reconciled = await patchLine(request("PATCH", { status: "reconciled" }), lineParams(logId, line.id));
    expect(reconciled.status).toBe(200);
    expect(state.tables.cost_daily_log_lines.find((row) => row.id === line.id).reconciled_date).toBeTruthy();

    const back = await patchLine(request("PATCH", { status: "estimated" }), lineParams(logId, line.id));
    expect(back.status).toBe(200);
    const cleared = state.tables.cost_daily_log_lines.find((row) => row.id === line.id);
    expect(cleared.billed_amount).toBeNull();
    expect(cleared.invoice_ref).toBeNull();

    // Pricing edit works again once estimated, repriced from the snapshot.
    const edited = await patchLine(request("PATCH", { stHours: 48 }), lineParams(logId, line.id));
    expect(edited.status).toBe(200);
    expect(state.tables.cost_daily_log_lines.find((row) => row.id === line.id).estimated_amount)
      .toBe(48 * 80 + 8 * 120 + 400);
  });

  it("adds and deletes lines and the log; missing tables answer 503", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    await createLog(request("POST", LOG_BODY));
    const logId = state.tables.cost_daily_logs[0].id;
    const added = await addLine(request("POST", {
      kind: "manpower", craft: "Crane operator", headcount: 1, stHours: 8,
    }), logParams(logId));
    expect(added.status).toBe(200);
    expect(state.tables.cost_daily_log_lines).toHaveLength(3);
    const addedLine = state.tables.cost_daily_log_lines[2];
    const removed = await deleteLine(request("DELETE"), lineParams(logId, addedLine.id));
    expect(removed.status).toBe(200);
    expect(state.tables.cost_daily_log_lines).toHaveLength(2);

    const renamed = await patchLog(request("PATCH", { notes: "Night shift" }), logParams(logId));
    expect(renamed.status).toBe(200);
    const deleted = await deleteLog(request("DELETE"), logParams(logId));
    expect(deleted.status).toBe(200);
    expect((await deleted.json()).message).toContain("estimated $6,012.00");

    const missing = makeClient(seed(), { selectError: { code: "42P01", message: "missing" } });
    auth(missing.client);
    const notApplied = await listLogs(request("GET"));
    expect(notApplied.status).toBe(503);
    expect((await notApplied.json()).notApplied).toBe(true);
    const pgrst = makeClient(seed(), { selectError: { code: "PGRST205", message: "Could not find the table 'public.cost_daily_logs' in the schema cache" } });
    auth(pgrst.client);
    expect((await listLogs(request("GET"))).status).toBe(503);
  });
});

describe("rentals API", () => {
  beforeEach(() => vi.clearAllMocks());

  it("estimates at planned duration, reprices expected at actual, reconciles vs both", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const created = await createRental(request("POST", {
      projectId: "p1", costCodeId: "cc1", companyName: "ETS",
      equipmentType: "50-ton crane", operated: true, units: 1,
      onRentDate: "2026-12-01", plannedOffRentDate: "2026-12-25",
    }, "https://test/api/forge/cost/rentals"));
    expect(created.status).toBe(200);
    const createdBody = await created.json();
    expect(createdBody.estimatedAmount).toBe(13600);
    expect(createdBody.message).toContain("1 month");
    const rentalId = state.tables.cost_equipment_rentals[0].id;

    const actual = await patchRental(
      request("PATCH", { actualOffRentDate: "2026-12-08" }),
      rentalParams(rentalId),
    );
    expect(actual.status).toBe(200);
    const actualBody = await actual.json();
    expect(actualBody.message).toContain("expected billed $5,600.00");
    expect(actualBody.message).toContain("tier changed from 1 month to 1 week");
    expect(state.tables.cost_equipment_rentals[0].expected_billed_amount).toBe(5600);

    const billed = await patchRental(request("PATCH", {
      status: "billed", billedAmount: 5800, billedDate: "2026-12-15", invoiceRef: "R-9",
    }), rentalParams(rentalId));
    expect(billed.status).toBe(200);
    const billedBody = await billed.json();
    expect(billedBody.message).toContain("variance -$7,800.00");
    expect(billedBody.message).toContain("Expected billed at the actual duration was $5,600.00");

    const list = await listRentals(request("GET", undefined, "https://test/api/forge/cost/rentals"));
    expect((await list.json()).rentals[0].varianceAmount).toBe(-7800);

    const deleted = await deleteRental(request("DELETE"), rentalParams(rentalId));
    expect(deleted.status).toBe(200);
  });
});

describe("weekly report API", () => {
  beforeEach(() => vi.clearAllMocks());

  it("computes the week from logs with forecast basis, pins and deletes a snapshot", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    await createLog(request("POST", LOG_BODY));
    const url = "https://test/api/forge/cost/weekly-report?weekStartDate=2026-12-21&projectId=p1";
    const computed = await weeklyReport(request("GET", undefined, url));
    expect(computed.status).toBe(200);
    const body = await computed.json();
    expect(body.report.week.effectiveActual).toBe(6012);
    expect(body.report.week.manpower.totalHours).toBe(48);
    expect(body.report.forecast.budgetTotal).toBe(50000);
    expect(body.report.forecast.committedRemaining).toBe(6000);
    expect(body.report.forecast.etcTotal).toBe(20000);
    expect(body.report.forecast.projectedFinal).toBe(26012);

    const pinned = await pinWeeklyReport(request("POST", {
      weekStartDate: "2026-12-21", projectId: "p1",
    }, "https://test/api/forge/cost/weekly-report"));
    expect(pinned.status).toBe(200);
    expect((await pinned.json()).message).toContain("still estimated");
    expect(state.tables.cost_weekly_reports).toHaveLength(1);
    expect(state.tables.cost_weekly_reports[0].week_end_date).toBe("2026-12-27");

    const snapshots = await weeklyReport(request(
      "GET", undefined, "https://test/api/forge/cost/weekly-report?snapshots=1",
    ));
    expect((await snapshots.json()).weeklyReports).toHaveLength(1);

    const reportId = state.tables.cost_weekly_reports[0].id;
    const deleted = await deleteWeeklyReport(
      request("DELETE"), { params: Promise.resolve({ reportId }) },
    );
    expect(deleted.status).toBe(200);
    expect(state.tables.cost_weekly_reports).toHaveLength(0);
  });
});
