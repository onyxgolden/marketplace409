import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({ createAuthenticatedForgeApplication: vi.fn() }));
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { GET as listTables, POST as createTable } from "./route";
import { PATCH as patchTable, DELETE as deleteTable } from "./[rateTableId]/route";
import { GET as listRates, POST as createRate } from "./[rateTableId]/rates/route";
import { PATCH as patchRate, DELETE as deleteRate } from "./[rateTableId]/rates/[rateId]/route";
import { GET as listRemaining, POST as createRemaining } from "../remaining-work/route";
import { PATCH as patchRemaining, DELETE as deleteRemaining } from "../remaining-work/[remainingWorkId]/route";
import { GET as listProjections, POST as createProjection } from "../projections/route";
import { DELETE as deleteProjection } from "../projections/[projectionId]/route";
import { GET as listBudgets } from "../budgets/route";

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
    {
      owner_id: "someone_else", id: "rt_x", company_name: "ETS", name: "theirs",
      effective_date: "2027-01-01",
    },
  ],
  cost_manpower_rates: [
    {
      owner_id: OWNER, id: "m1", rate_table_id: "rt2026", craft: "Pipefitter",
      st_rate: 80, ot_rate: 120, dt_rate: 160, per_diem_per_day: 100, burden_pct: 0, markup_pct: 0,
    },
    {
      owner_id: OWNER, id: "m2", rate_table_id: "rt2027", craft: "Pipefitter",
      st_rate: 200, ot_rate: null, dt_rate: null, per_diem_per_day: 0, burden_pct: 0, markup_pct: 0,
    },
  ],
  cost_equipment_rates: [],
  cost_material_rates: [],
  cost_remaining_work: [
    {
      owner_id: OWNER, id: "rw1", project_id: "p1", cost_code_id: "cc1",
      work_package_id: null, rate_table_id: null, company_name: "ETS",
      as_of_date: "2026-12-24", etc_override_amount: null,
    },
  ],
  cost_remaining_manpower: [
    {
      owner_id: OWNER, id: "rm1", remaining_work_id: "rw1", craft: "Pipefitter",
      st_hours: 100, ot_hours: 0, dt_hours: 0, per_diem_days: 0,
    },
  ],
  cost_remaining_equipment: [],
  cost_remaining_material: [],
  cost_projections: [],
  cost_budget_lines: [
    { owner_id: OWNER, id: "b1", project_id: "p1", cost_code_id: "cc1", work_package_id: null, budget_amount: 50000 },
  ],
  cost_transactions: [
    { owner_id: OWNER, id: "t1", project_id: "p1", cost_code_id: "cc1", work_package_id: null, amount: 10000 },
  ],
  cost_commitments: [],
});

function auth(client) {
  createAuthenticatedForgeApplication.mockResolvedValue({
    user: { id: OWNER }, effectiveOwnerId: OWNER, supabaseClient: client,
  });
}
function request(method, body, url = "https://test/api/forge/cost/rate-tables") {
  return new Request(url, {
    method, headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const tableParams = (rateTableId) => ({ params: Promise.resolve({ rateTableId }) });

describe("rate tables API", () => {
  beforeEach(() => vi.clearAllMocks());

  it("lists owner versions with rate counts; creates and edits a version", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const list = await listTables(request("GET"));
    expect(list.status).toBe(200);
    const body = await list.json();
    expect(body.rateTables.map((t) => t.id)).toEqual(["rt2026", "rt2027"]);
    expect(body.rateTables[0].rateCounts.manpower).toBe(1);

    const created = await createTable(request("POST", {
      companyName: "Acme", name: "2027 rates", effectiveDate: "2027-01-01",
    }));
    expect(created.status).toBe(200);
    expect((await created.json()).message).toContain("Acme");
    expect(state.inserted[0]).toMatchObject({ table: "cost_rate_tables", company_name: "Acme", created_by: OWNER });

    const patched = await patchTable(request("PATCH", { name: "2027 billing" }), tableParams("rt2027"));
    expect(patched.status).toBe(200);
    expect(state.updated.name).toBe("2027 billing");
  });

  it("409 on duplicate company+date, 404 on another owner's table, 503 notApplied (negative controls)", async () => {
    const dup = makeClient(seed(), { insertError: { code: "23505", message: "unique" } });
    auth(dup.client);
    expect((await createTable(request("POST", {
      companyName: "ETS", name: "again", effectiveDate: "2027-01-01",
    }))).status).toBe(409);

    const { client } = makeClient(seed());
    auth(client);
    expect((await patchTable(request("PATCH", { name: "nope" }), tableParams("rt_x"))).status).toBe(404);
    expect((await deleteTable(request("DELETE"), tableParams("rt_x"))).status).toBe(404);

    const missing = makeClient(seed(), { selectError: { code: "42P01", message: "missing" } });
    auth(missing.client);
    const response = await listTables(request("GET"));
    expect(response.status).toBe(503);
    expect((await response.json()).notApplied).toBe(true);
    const pgrst = makeClient(seed(), { selectError: { code: "PGRST205", message: "Could not find the table 'public.cost_rate_tables' in the schema cache" } });
    auth(pgrst.client);
    expect((await listTables(request("GET"))).status).toBe(503);
  });

  it("delete in use becomes plain 409; clean delete works", async () => {
    const inUse = makeClient(seed(), { deleteError: { code: "23503", message: "fk" } });
    auth(inUse.client);
    const refused = await deleteTable(request("DELETE"), tableParams("rt2026"));
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/still used/);

    const { client, state } = makeClient(seed());
    auth(client);
    expect((await deleteTable(request("DELETE"), tableParams("rt2027"))).status).toBe(200);
    expect(state.deleted.id).toBe("rt2027");
  });
});

describe("rates API", () => {
  beforeEach(() => vi.clearAllMocks());

  it("lists all kinds and adds manpower/equipment/material rates", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const list = await listRates(request("GET"), tableParams("rt2026"));
    expect(list.status).toBe(200);
    expect((await list.json()).rates.manpower).toHaveLength(1);

    const equipment = await createRate(request("POST", {
      kind: "equipment", equipmentType: "50-ton crane", operated: true,
      dailyRate: 1000, weeklyRate: 4000, monthlyRate: 12000,
      deliveryCost: 500, pickupCost: 500, unloadCost: 300, reloadCost: 300,
      fuelType: "Diesel", fuelBurnGph: 5, fuelPricePerGal: 4, operatorCraft: "Crane operator",
    }), tableParams("rt2026"));
    expect(equipment.status).toBe(200);
    expect(state.inserted.at(-1)).toMatchObject({
      table: "cost_equipment_rates", equipment_type: "50-ton crane", operated: true, weekly_rate: 4000,
    });

    const material = await createRate(request("POST", {
      kind: "material", materialName: "6in pipe", unitPrice: 10, markupPct: 10, taxPct: 10,
    }), tableParams("rt2026"));
    expect(material.status).toBe(200);
    expect((await material.json()).message).toContain("$10.00 per unit");
  });

  it("duplicate craft (incl. case-only), no-tier equipment, bad kind refused (negative controls)", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const dup = await createRate(request("POST", {
      kind: "manpower", craft: "PIPEFITTER", stRate: 90,
    }), tableParams("rt2026"));
    expect(dup.status).toBe(409);
    expect((await createRate(request("POST", {
      kind: "equipment", equipmentType: "Forklift",
    }), tableParams("rt2026"))).status).toBe(400);
    expect((await createRate(request("POST", { kind: "guess" }), tableParams("rt2026"))).status).toBe(400);
    expect((await listRates(request("GET"), tableParams("rt_x"))).status).toBe(404);
    expect(state.inserted).toHaveLength(0);
  });

  it("edits and deletes a rate; 404 across tables (negative control)", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const params = { params: Promise.resolve({ rateTableId: "rt2026", rateId: "m1" }) };
    const patched = await patchRate(
      request("PATCH", { kind: "manpower", stRate: 85 }, "https://test/x?kind=manpower"), params,
    );
    expect(patched.status).toBe(200);
    expect(state.updated.st_rate).toBe(85);
    expect((await patched.json()).message).toMatch(/snapshot/);

    const wrongTable = { params: Promise.resolve({ rateTableId: "rt2027", rateId: "m1" }) };
    expect((await deleteRate(request("DELETE", undefined, "https://test/x?kind=manpower"), wrongTable)).status).toBe(404);
    expect((await deleteRate(request("DELETE", undefined, "https://test/x?kind=manpower"), params)).status).toBe(200);
    expect(state.deleted.id).toBe("m1");
  });
});

describe("remaining work + projections API", () => {
  beforeEach(() => vi.clearAllMocks());

  it("creates remaining work with lines and lists it with latest projection slot", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const created = await createRemaining(request("POST", {
      projectId: "p1", costCodeId: "cc1", companyName: "ETS", asOfDate: "2026-12-24",
      manpowerLines: [{ craft: "Pipefitter", stHours: 50, otHours: 10, perDiemDays: 5 }],
      equipmentLines: [{ equipmentType: "50-ton crane", operated: true, plannedRentalDays: 6, operatingHoursPerUnit: 40 }],
      materialLines: [{ materialName: "6in pipe", quantity: 100 }],
    }, "https://test/api/forge/cost/remaining-work"));
    expect(created.status).toBe(200);
    expect(state.inserted.map((row) => row.table)).toEqual([
      "cost_remaining_work", "cost_remaining_manpower",
      "cost_remaining_equipment", "cost_remaining_material",
    ]);

    const list = await listRemaining(request("GET", undefined, "https://test/api/forge/cost/remaining-work"));
    const body = await list.json();
    expect(body.remainingWork[0].lines.manpower).toHaveLength(1);
    expect(body.remainingWork[0].latestProjection).toBeNull();
  });

  it("unknown project / bad line refused, nothing inserted (negative controls)", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    expect((await createRemaining(request("POST", {
      projectId: "p_missing", costCodeId: "cc1",
    }, "https://test/x"))).status).toBe(400);
    expect((await createRemaining(request("POST", {
      projectId: "p1", costCodeId: "cc1",
      equipmentLines: [{ equipmentType: "Crane" }],
    }, "https://test/x"))).status).toBe(400);
    expect(state.inserted).toHaveLength(0);
  });

  it("pins a projection from the effective version (2026, not future 2027) with snapshot", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await createProjection(request("POST", { remainingWorkId: "rw1" },
      "https://test/api/forge/cost/projections"));
    expect(response.status).toBe(200);
    const body = await response.json();
    // As-of 2026-12-24 picks rt2026 (ST 80), not rt2027 (ST 200): 100 hrs = $8,000.
    expect(body.etcAmount).toBe(8000);
    expect(body.etcSource).toBe("rate_table");
    expect(body.message).toMatch(/2026 rates/);
    const pinned = state.inserted.find((row) => row.table === "cost_projections");
    expect(pinned).toMatchObject({
      rate_table_id: "rt2026", rate_table_company: "ETS",
      rate_table_effective_date: "2026-01-01", etc_amount: 8000,
    });
    expect(pinned.rate_snapshot.manpower[0].st_rate).toBe(80);
    expect(pinned.breakdown.manpowerTotal).toBe(8000);
  });

  it("explicit table overrides effective pick; unpriced craft refuses the pin (negative controls)", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const explicit = await createProjection(request("POST", {
      remainingWorkId: "rw1", rateTableId: "rt2027",
    }, "https://test/x"));
    expect((await explicit.json()).etcAmount).toBe(20000);

    const bad = seed();
    bad.cost_remaining_manpower[0].craft = "Welder";
    const badClient = makeClient(bad);
    auth(badClient.client);
    const refused = await createProjection(request("POST", { remainingWorkId: "rw1" }, "https://test/x"));
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toMatch(/Welder/);
    expect(badClient.state.inserted).toHaveLength(0);
  });

  it("manual override pins labeled manual with computed alongside; budgets EAC uses ETC", async () => {
    const data = seed();
    data.cost_remaining_work[0].etc_override_amount = 5000;
    const { client, state } = makeClient(data);
    auth(client);
    const response = await createProjection(request("POST", { remainingWorkId: "rw1" }, "https://test/x"));
    const body = await response.json();
    expect(body).toMatchObject({ etcAmount: 5000, etcComputedAmount: 8000, etcSource: "manual_override" });
    expect(body.message).toMatch(/manual ETC override/);

    // Budgets read: forecast = actual 10000 + manual ETC 5000.
    const budgets = await listBudgets(request("GET", undefined, "https://test/api/forge/cost/budgets"));
    const budgetBody = await budgets.json();
    expect(budgetBody.budgets[0]).toMatchObject({
      etcAmount: 5000, etcSource: "manual_override", forecastEac: 15000, varianceAmount: 35000,
    });
    expect(budgetBody.etcNotApplied).toBe(false);
    expect(state.inserted.some((row) => row.table === "cost_projections")).toBe(true);
  });

  it("edits remaining lines wholesale, deletes projection then remaining; in-use delete 409", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const params = { params: Promise.resolve({ remainingWorkId: "rw1" }) };
    const patched = await patchRemaining(request("PATCH", {
      manpowerLines: [{ craft: "Pipefitter", stHours: 10 }],
    }, "https://test/x"), params);
    expect(patched.status).toBe(200);
    expect(state.tables.cost_remaining_manpower).toHaveLength(1);
    expect(state.tables.cost_remaining_manpower[0].st_hours).toBe(10);

    const inUse = makeClient(seed(), { deleteError: { code: "23503", message: "fk" } });
    auth(inUse.client);
    const refused = await deleteRemaining(request("DELETE", undefined, "https://test/x"), params);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/pinned projections/);

    const withProjection = seed();
    withProjection.cost_projections = [{
      owner_id: OWNER, id: "proj1", remaining_work_id: "rw1",
      etc_amount: 8000, etc_source: "rate_table", created_at: "2026-12-24",
    }];
    const second = makeClient(withProjection);
    auth(second.client);
    const listed = await listProjections(request("GET", undefined, "https://test/x?remainingWorkId=rw1"));
    expect((await listed.json()).projections).toHaveLength(1);
    const deleted = await deleteProjection(
      request("DELETE", undefined, "https://test/x"),
      { params: Promise.resolve({ projectionId: "proj1" }) },
    );
    expect(deleted.status).toBe(200);
    expect((await deleteRemaining(request("DELETE", undefined, "https://test/x"), params)).status).toBe(200);
  });

  it("503 notApplied when projection tables are missing (negative control)", async () => {
    const { client } = makeClient(seed(), { selectError: { code: "42P01", message: "missing" } });
    auth(client);
    const response = await listRemaining(request("GET", undefined, "https://test/x"));
    expect(response.status).toBe(503);
    expect((await response.json()).notApplied).toBe(true);
    const pgrst = makeClient(seed(), { selectError: { code: "PGRST205", message: "Could not find the table 'public.cost_remaining_work' in the schema cache" } });
    auth(pgrst.client);
    expect((await listRemaining(request("GET", undefined, "https://test/x"))).status).toBe(503);
  });
});
