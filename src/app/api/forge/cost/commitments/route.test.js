import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({ createAuthenticatedForgeApplication: vi.fn() }));
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { GET, POST } from "./route";
import { PATCH, DELETE } from "./[commitmentId]/route";

// Same multi-table double as the budgets/transactions route tests.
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
  cost_commitments: [
    {
      owner_id: OWNER, id: "c1", project_id: "p1", cost_code_id: "cc1", work_package_id: null,
      commitment_type: "po", vendor: "Acme", commitment_ref: "PO-9",
      committed_amount: 6000, invoiced_amount: 1000, status: "partially_invoiced",
    },
    {
      owner_id: OWNER, id: "c2", project_id: "p1", cost_code_id: "cc1", work_package_id: "wp1",
      commitment_type: "subcontract", vendor: "Erectors Inc", commitment_ref: "SUB-1",
      committed_amount: 2000, invoiced_amount: 1500, status: "closed",
    },
    {
      owner_id: "someone_else", id: "c_x", project_id: "p1", cost_code_id: "cc1",
      committed_amount: 5, invoiced_amount: 0, status: "open",
    },
  ],
});

function auth(client) {
  createAuthenticatedForgeApplication.mockResolvedValue({
    user: { id: OWNER }, effectiveOwnerId: OWNER, supabaseClient: client,
  });
}
function request(method, body, url = "https://test/api/forge/cost/commitments") {
  return new Request(url, {
    method, headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const validBody = { projectId: "p1", costCodeId: "cc1", committedAmount: 10000 };

describe("GET /api/forge/cost/commitments", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns owner commitments enriched with remaining exposure (closed = 0)", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const response = await GET(request("GET"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.commitments.map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(body.commitments[0].remainingExposure).toBe(5000);
    expect(body.commitments[1].remainingExposure).toBe(0);
  });

  it("503 notApplied when the table does not exist yet (negative control)", async () => {
    const { client } = makeClient(seed(), { selectError: { code: "42P01", message: "missing" } });
    auth(client);
    const response = await GET(request("GET"));
    expect(response.status).toBe(503);
    expect((await response.json()).notApplied).toBe(true);
    const pgrst = makeClient(seed(), { selectError: { code: "PGRST205", message: "Could not find the table 'public.cost_commitments' in the schema cache" } });
    auth(pgrst.client);
    expect((await GET(request("GET"))).status).toBe(503);
  });
});

describe("POST /api/forge/cost/commitments", () => {
  beforeEach(() => vi.clearAllMocks());

  it("creates a commitment with actor stamps and plain-words remaining", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await POST(request("POST", {
      ...validBody, commitmentType: "subcontract", vendor: "Erectors Inc",
      reference: "SUB-2", invoicedAmount: 2500, status: "partially_invoiced",
      workPackageId: "wp1", commitmentDate: "2026-12-24",
    }));
    expect(response.status).toBe(200);
    expect(state.inserted).toMatchObject({
      table: "cost_commitments", owner_id: OWNER, commitment_type: "subcontract",
      commitment_ref: "SUB-2", committed_amount: 10000, invoiced_amount: 2500,
      status: "partially_invoiced", work_package_id: "wp1", created_by: OWNER,
    });
    expect((await response.json()).message).toContain("$7,500.00 remaining");
  });

  it("400 on over-invoice, status mismatch, unknown reference (negative controls)", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const over = await POST(request("POST", { ...validBody, invoicedAmount: 10001, status: "closed" }));
    expect(over.status).toBe(400);
    expect((await over.json()).error).toMatch(/change order/);
    expect((await POST(request("POST", { ...validBody, invoicedAmount: 100, status: "open" }))).status).toBe(400);
    expect((await POST(request("POST", { ...validBody, costCodeId: "cc_missing" }))).status).toBe(400);
    expect(state.inserted).toBeNull();
  });

  it("FK and check violations from the DB become plain 400s (negative controls)", async () => {
    const fk = makeClient(seed(), { insertError: { code: "23503", message: "fk" } });
    auth(fk.client);
    expect((await POST(request("POST", validBody))).status).toBe(400);
    const check = makeClient(seed(), { insertError: { code: "23514", message: "check" } });
    auth(check.client);
    const response = await POST(request("POST", validBody));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/does not add up/);
    const missing = makeClient(seed(), { insertError: { code: "42P01", message: "missing" } });
    auth(missing.client);
    expect((await POST(request("POST", validBody))).status).toBe(503);
    const pgrst = makeClient(seed(), { insertError: { code: "PGRST205", message: "Could not find the table 'public.cost_commitments' in the schema cache" } });
    auth(pgrst.client);
    expect((await POST(request("POST", validBody))).status).toBe(503);
  });
});

describe("PATCH/DELETE /api/forge/cost/commitments/[commitmentId]", () => {
  beforeEach(() => vi.clearAllMocks());
  const params = (commitmentId) => ({ params: Promise.resolve({ commitmentId }) });

  it("invoices further and closes, stamping the actor", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await PATCH(
      request("PATCH", { invoicedAmount: 6000, status: "closed" }), params("c1"),
    );
    expect(response.status).toBe(200);
    expect(state.updated).toMatchObject({
      id: "c1", invoiced_amount: 6000, status: "closed", updated_by: OWNER,
    });
    expect((await response.json()).message).toContain("$0.00 remaining");
  });

  it("reopens a closed commitment when amounts agree", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await PATCH(request("PATCH", { status: "partially_invoiced" }), params("c2"));
    expect(response.status).toBe(200);
    expect(state.updated.status).toBe("partially_invoiced");
  });

  it("merged check refuses invoicing past committed / wrong status (negative controls)", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    // Raise invoiced alone past the stored committed amount.
    const over = await PATCH(request("PATCH", { invoicedAmount: 7000, status: "closed" }), params("c1"));
    expect(over.status).toBe(400);
    expect((await over.json()).error).toMatch(/change order/);
    // Flip back to open while invoicing exists.
    expect((await PATCH(request("PATCH", { status: "open" }), params("c1"))).status).toBe(400);
    expect(state.updated).toBeNull();
  });

  it("deletes an owned commitment; 404s on another owner's (negative control)", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    expect((await DELETE(request("DELETE"), params("c_x"))).status).toBe(404);
    expect((await PATCH(request("PATCH", { vendor: "Nope" }), params("c_x"))).status).toBe(404);
    const response = await DELETE(request("DELETE"), params("c1"));
    expect(response.status).toBe(200);
    expect(state.deleted.id).toBe("c1");
  });
});
