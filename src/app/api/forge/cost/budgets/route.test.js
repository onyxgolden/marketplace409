import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({ createAuthenticatedForgeApplication: vi.fn() }));
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { GET, POST } from "./route";
import { PATCH, DELETE } from "./[budgetId]/route";
import { GET as GET_REVISIONS } from "./[budgetId]/revisions/route";

// Same multi-table double as the transactions route test.
function makeClient(tables, { insertError = null, selectError = null } = {}) {
  const state = {
    tables: Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, rows.map((row) => ({ ...row }))])),
    inserted: null, updated: null, deleted: null,
  };
  function from(table) {
    const filters = [];
    let op = "select";
    let payload = null;
    const matched = () => (state.tables[table] || []).filter((row) => filters.every(([c, v]) => row[c] === v));
    const node = {
      select: vi.fn(() => node),
      order: vi.fn(() => node),
      eq: vi.fn((column, value) => { filters.push([column, value]); return node; }),
      insert: vi.fn((value) => { op = "insert"; payload = value; return node; }),
      update: vi.fn((value) => { op = "update"; payload = value; return node; }),
      delete: vi.fn(() => { op = "delete"; return node; }),
      maybeSingle: vi.fn(async () => {
        if (selectError && op === "select") return { data: null, error: selectError };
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
          state.tables[table] = state.tables[table].filter((row) => row !== rows[0]);
          return { data: rows[0], error: null };
        }
        return { data: rows[0] || null, error: null };
      }),
      then: (resolve, reject) => {
        let result;
        if (op === "insert") {
          if (insertError) result = { data: null, error: insertError };
          else {
            state.inserted = { table, ...payload };
            (state.tables[table] = state.tables[table] || []).push({ ...payload });
            result = { data: null, error: null };
          }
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
  cost_budget_lines: [
    { owner_id: OWNER, id: "b1", project_id: "p1", cost_code_id: "cc1", work_package_id: null, budget_amount: 1000, revision_reason: "Original" },
    { owner_id: "someone_else", id: "b_x", project_id: "p1", cost_code_id: "cc1", work_package_id: null, budget_amount: 5 },
  ],
  cost_transactions: [
    { owner_id: OWNER, project_id: "p1", cost_code_id: "cc1", work_package_id: "wp1", amount: 300, quantity: 3, man_hours: 24 },
    { owner_id: OWNER, project_id: "p1", cost_code_id: "cc1", work_package_id: null, amount: 200, quantity: null, man_hours: null },
    { owner_id: "someone_else", project_id: "p1", cost_code_id: "cc1", work_package_id: null, amount: 9999 },
  ],
  cost_commitments: [
    { owner_id: OWNER, project_id: "p1", cost_code_id: "cc1", work_package_id: "wp1", committed_amount: 400, invoiced_amount: 100, status: "partially_invoiced" },
    { owner_id: OWNER, project_id: "p1", cost_code_id: "cc2", work_package_id: null, committed_amount: 250, invoiced_amount: 0, status: "open" },
    { owner_id: "someone_else", project_id: "p1", cost_code_id: "cc1", work_package_id: null, committed_amount: 9999, invoiced_amount: 0, status: "open" },
  ],
  cost_budget_revisions: [
    { owner_id: OWNER, id: "r1", budget_line_id: "b1", changed_by: OWNER, reason: "Original", old_values: null, new_values: { budget_amount: 1000 } },
    { owner_id: "someone_else", id: "r_x", budget_line_id: "b1", changed_by: "someone_else", reason: "Not yours" },
  ],
});

function auth(client) {
  createAuthenticatedForgeApplication.mockResolvedValue({
    user: { id: OWNER }, effectiveOwnerId: OWNER, supabaseClient: client,
  });
}
function request(method, body, url = "https://test/api/forge/cost/budgets") {
  return new Request(url, {
    method, headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const validBody = { projectId: "p1", costCodeId: "cc1", budgetAmount: 5000 };

describe("GET /api/forge/cost/budgets", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns owner budgets with actuals, commitments, EAC and variance (no-WP line covers packaged rows)", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const response = await GET(request("GET"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.budgets).toHaveLength(1);
    // Actual 500 + remaining commitment 300 (400 committed - 100 invoiced)
    // + ETC 0 = forecast EAC 800; variance vs forecast 200 (20%), while
    // budget-vs-actual stays 500 (50%).
    expect(body.budgets[0]).toMatchObject({
      id: "b1", budget_amount: 1000, actualAmount: 500, actualHours: 24,
      committedAmount: 400, invoicedAmount: 100, remainingCommitment: 300,
      etcManual: 0, forecastEac: 800, varianceAmount: 200, variancePct: 20,
      budgetVsActualVarianceAmount: 500, budgetVsActualVariancePct: 50,
      transactionCount: 2, commitmentCount: 1,
    });
    expect(body.totals).toMatchObject({
      budgetAmount: 1000, forecastEac: 800, varianceAmount: 200, mayDoubleCount: false,
    });
    // cc2 commitment has no budget line: surfaced, not hidden.
    expect(body.unbudgetedScopes).toHaveLength(1);
    expect(body.unbudgetedScopes[0]).toMatchObject({
      cost_code_id: "cc2", budget_amount: 0, committedAmount: 250,
      forecastEac: 250, variancePct: null,
    });
    expect(body.byCostCode.find((row) => row.cost_code_id === "cc1")).toMatchObject({
      budget_amount: 1000, forecastEac: 800, varianceAmount: 200,
    });
  });

  it("503 notApplied when the table does not exist yet (negative control)", async () => {
    const { client } = makeClient(seed(), { selectError: { code: "42P01", message: "missing" } });
    auth(client);
    const response = await GET(request("GET"));
    expect(response.status).toBe(503);
    expect((await response.json()).notApplied).toBe(true);
    const pgrst = makeClient(seed(), { selectError: { code: "PGRST205", message: "Could not find the table 'public.cost_budget_lines' in the schema cache" } });
    auth(pgrst.client);
    expect((await GET(request("GET"))).status).toBe(503);
  });
});

describe("POST /api/forge/cost/budgets", () => {
  beforeEach(() => vi.clearAllMocks());

  it("creates a budget line with actor stamps", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await POST(request("POST", { ...validBody, workPackageId: "wp1", revisionReason: "Original budget" }));
    expect(response.status).toBe(200);
    expect(state.inserted).toMatchObject({
      table: "cost_budget_lines", owner_id: OWNER, budget_amount: 5000,
      work_package_id: "wp1", revision_reason: "Original budget", created_by: OWNER,
    });
  });

  it("409 on duplicate scope, 400 on unknown reference (negative controls)", async () => {
    const dupe = makeClient(seed(), { insertError: { code: "23505", message: "duplicate key" } });
    auth(dupe.client);
    expect((await POST(request("POST", validBody))).status).toBe(409);

    const { client, state } = makeClient(seed());
    auth(client);
    expect((await POST(request("POST", { ...validBody, costCodeId: "cc_missing" }))).status).toBe(400);
    expect((await POST(request("POST", { ...validBody, budgetAmount: -5 }))).status).toBe(400);
    expect(state.inserted).toBeNull();
  });
});

describe("PATCH/DELETE /api/forge/cost/budgets/[budgetId]", () => {
  beforeEach(() => vi.clearAllMocks());
  const params = (budgetId) => ({ params: Promise.resolve({ budgetId }) });

  it("edits amount and stamps actor + reason for the revision trigger", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await PATCH(
      request("PATCH", { budgetAmount: 1200, revisionReason: "Scope added" }), params("b1"),
    );
    expect(response.status).toBe(200);
    expect(state.updated).toMatchObject({
      id: "b1", budget_amount: 1200, revision_reason: "Scope added", updated_by: OWNER,
    });
  });

  it("clears a stale revision reason when the edit gives none", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    await PATCH(request("PATCH", { budgetAmount: 1100 }), params("b1"));
    expect(state.updated.revision_reason).toBeNull();
  });

  it("deletes an owned line; 404s on another owner's (negative control)", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    expect((await DELETE(request("DELETE"), params("b_x"))).status).toBe(404);
    expect((await PATCH(request("PATCH", { budgetAmount: 1 }), params("b_x"))).status).toBe(404);
    const response = await DELETE(request("DELETE"), params("b1"));
    expect(response.status).toBe(200);
    expect(state.deleted.id).toBe("b1");
  });
});

describe("GET /api/forge/cost/budgets/[budgetId]/revisions", () => {
  beforeEach(() => vi.clearAllMocks());
  const params = (budgetId) => ({ params: Promise.resolve({ budgetId }) });

  it("returns only the owner's revisions for the line", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const response = await GET_REVISIONS(request("GET"), params("b1"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.revisions.map((revision) => revision.id)).toEqual(["r1"]);
  });

  it("404s for another owner's budget (negative control)", async () => {
    const { client } = makeClient(seed());
    auth(client);
    expect((await GET_REVISIONS(request("GET"), params("b_x"))).status).toBe(404);
  });
});
