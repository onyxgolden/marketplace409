import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({ createAuthenticatedForgeApplication: vi.fn() }));
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { GET, POST } from "./route";
import { PATCH, DELETE } from "./[transactionId]/route";

// Multi-table in-memory double honoring eq filters, so a route that forgot
// the owner filter would visibly leak the other owner's rows here.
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
  forge_projects: [{ owner_id: OWNER, id: "p1" }, { owner_id: "someone_else", id: "p_x" }],
  cost_codes: [{ owner_id: OWNER, id: "cc1" }],
  forge_work_packages: [{ owner_id: OWNER, id: "wp1" }],
  cost_transactions: [
    { owner_id: OWNER, id: "t1", project_id: "p1", cost_code_id: "cc1", work_package_id: null, txn_date: "2026-12-20", amount: 100 },
    { owner_id: OWNER, id: "t2", project_id: "p1", cost_code_id: "cc1", work_package_id: "wp1", txn_date: "2026-12-21", amount: 200 },
    { owner_id: "someone_else", id: "t_x", project_id: "p_x", cost_code_id: "cc1", work_package_id: null, txn_date: "2026-12-21", amount: 999 },
  ],
});

function auth(client) {
  createAuthenticatedForgeApplication.mockResolvedValue({
    user: { id: OWNER }, effectiveOwnerId: OWNER, supabaseClient: client,
  });
}
function request(method, body, url = "https://test/api/forge/cost/transactions") {
  return new Request(url, {
    method, headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const validBody = { projectId: "p1", costCodeId: "cc1", txnDate: "2026-12-24", amount: 500, vendor: "Acme" };

describe("GET /api/forge/cost/transactions", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns only the owner's transactions", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const response = await GET(request("GET"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.transactions.map((txn) => txn.id).sort()).toEqual(["t1", "t2"]);
  });

  it("filters by project and cost code", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const response = await GET(request("GET", undefined, "https://test/api/forge/cost/transactions?projectId=p1&costCodeId=cc1"));
    const body = await response.json();
    expect(body.transactions).toHaveLength(2);
    const none = await GET(request("GET", undefined, "https://test/api/forge/cost/transactions?projectId=p_missing"));
    expect((await none.json()).transactions).toHaveLength(0);
  });

  it("503 notApplied when the table does not exist yet (negative control)", async () => {
    const { client } = makeClient(seed(), { selectError: { code: "42P01", message: "missing" } });
    auth(client);
    const response = await GET(request("GET"));
    expect(response.status).toBe(503);
    expect((await response.json()).notApplied).toBe(true);
    const pgrst = makeClient(seed(), { selectError: { code: "PGRST205", message: "Could not find the table 'public.cost_transactions' in the schema cache" } });
    auth(pgrst.client);
    expect((await GET(request("GET"))).status).toBe(503);
  });
});

describe("POST /api/forge/cost/transactions", () => {
  beforeEach(() => vi.clearAllMocks());

  it("records a transaction with actor stamps", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await POST(request("POST", { ...validBody, workPackageId: "wp1", manHours: 40 }));
    expect(response.status).toBe(200);
    expect(state.inserted).toMatchObject({
      table: "cost_transactions", owner_id: OWNER, project_id: "p1", cost_code_id: "cc1",
      work_package_id: "wp1", amount: 500, man_hours: 40, created_by: OWNER, updated_by: OWNER,
    });
    expect((await response.json()).message).toContain("$500.00");
  });

  it("rejects bad input and unknown references in plain words (negative controls)", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    expect((await POST(request("POST", { ...validBody, amount: "lots" }))).status).toBe(400);
    const badProject = await POST(request("POST", { ...validBody, projectId: "p_missing" }));
    expect(badProject.status).toBe(400);
    expect((await badProject.json()).error).toContain("project");
    // Another owner's project is not a valid reference either.
    expect((await POST(request("POST", { ...validBody, projectId: "p_x" }))).status).toBe(400);
    expect((await POST(request("POST", { ...validBody, workPackageId: "wp_missing" }))).status).toBe(400);
    expect(state.inserted).toBeNull();
  });
});

describe("PATCH/DELETE /api/forge/cost/transactions/[transactionId]", () => {
  beforeEach(() => vi.clearAllMocks());
  const params = (transactionId) => ({ params: Promise.resolve({ transactionId }) });

  it("edits and deletes an owned transaction", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const patch = await PATCH(request("PATCH", { amount: 150 }), params("t1"));
    expect(patch.status).toBe(200);
    expect(state.updated).toMatchObject({ id: "t1", amount: 150, updated_by: OWNER });
    const del = await DELETE(request("DELETE"), params("t1"));
    expect(del.status).toBe(200);
    expect(state.deleted.id).toBe("t1");
  });

  it("404s on another owner's transaction (negative control)", async () => {
    const { client } = makeClient(seed());
    auth(client);
    expect((await PATCH(request("PATCH", { amount: 1 }), params("t_x"))).status).toBe(404);
    expect((await DELETE(request("DELETE"), params("t_x"))).status).toBe(404);
  });
});
