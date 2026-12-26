import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({ createAuthenticatedForgeApplication: vi.fn() }));
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { GET, POST } from "./route";
import { PATCH, DELETE } from "./[codeId]/route";

// In-memory table double that honors the filters the routes actually use
// (eq on owner_id/id/parent_id, order, limit, maybeSingle) so a route that
// forgot the owner filter would visibly leak the other owner's rows here.
function makeClient(rows, { insertError = null, selectError = null } = {}) {
  const state = { rows: rows.map((row) => ({ ...row })), inserted: null, updated: null, deleted: null };
  function from() {
    const filters = [];
    let op = "select";
    let payload = null;
    let limitCount = null;
    const node = {
      select: vi.fn(() => node),
      order: vi.fn(() => node),
      limit: vi.fn((count) => { limitCount = count; return node; }),
      eq: vi.fn((column, value) => { filters.push([column, value]); return node; }),
      insert: vi.fn((value) => { op = "insert"; payload = value; return node; }),
      update: vi.fn((value) => { op = "update"; payload = value; return node; }),
      delete: vi.fn(() => { op = "delete"; return node; }),
      maybeSingle: vi.fn(async () => {
        const matched = state.rows.filter((row) => filters.every(([c, v]) => row[c] === v));
        if (op === "update") {
          if (!matched.length) return { data: null, error: null };
          Object.assign(matched[0], payload);
          state.updated = { ...matched[0] };
          return { data: matched[0], error: null };
        }
        if (op === "delete") {
          if (!matched.length) return { data: null, error: null };
          state.deleted = matched[0];
          state.rows = state.rows.filter((row) => row !== matched[0]);
          return { data: matched[0], error: null };
        }
        return { data: matched[0] || null, error: null };
      }),
      then: (resolve, reject) => {
        let result;
        if (op === "insert") {
          if (insertError) result = { data: null, error: insertError };
          else {
            state.inserted = payload;
            state.rows.push({ ...payload });
            result = { data: null, error: null };
          }
        } else if (selectError) {
          result = { data: null, error: selectError };
        } else {
          let matched = state.rows.filter((row) => filters.every(([c, v]) => row[c] === v));
          if (limitCount !== null) matched = matched.slice(0, limitCount);
          result = { data: matched, error: null };
        }
        return Promise.resolve(result).then(resolve, reject);
      },
    };
    return node;
  }
  return { client: { from: vi.fn(from) }, state };
}

const OWNER = "user_1";
const seed = () => [
  { owner_id: OWNER, id: "cc_a", parent_id: null, code: "01", name: "General", cost_type: "other", sort_order: 0 },
  { owner_id: OWNER, id: "cc_b", parent_id: "cc_a", code: "01-100", name: "Supervision", cost_type: "labor", sort_order: 0 },
  { owner_id: "someone_else", id: "cc_x", parent_id: null, code: "99", name: "Not yours", cost_type: "other", sort_order: 0 },
];

function auth(client) {
  createAuthenticatedForgeApplication.mockResolvedValue({
    user: { id: OWNER }, effectiveOwnerId: OWNER, supabaseClient: client,
  });
}
function request(method, body) {
  return new Request("https://test/api/forge/cost/codes", {
    method, headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("GET /api/forge/cost/codes", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns only the owner's codes, flattened with depth", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const response = await GET();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.costCodes.map((entry) => [entry.code, entry.depth])).toEqual([["01", 0], ["01-100", 1]]);
  });

  it("503 notApplied when the table does not exist yet (42P01 and PGRST205)", async () => {
    const pg = makeClient(seed(), { selectError: { code: "42P01", message: "missing" } });
    auth(pg.client);
    expect((await GET()).status).toBe(503);
    // PostgREST schema-cache shape (production before Cost applies).
    const pgrst = makeClient(seed(), { selectError: { code: "PGRST205", message: "Could not find the table 'public.cost_codes' in the schema cache" } });
    auth(pgrst.client);
    const response = await GET();
    expect(response.status).toBe(503);
    expect((await response.json()).notApplied).toBe(true);
  });
});

describe("POST /api/forge/cost/codes", () => {
  beforeEach(() => vi.clearAllMocks());

  it("creates a child code under an existing parent", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await POST(request("POST", {
      code: "01-200", name: "Temporary facilities", costType: "material", parentId: "cc_a",
    }));
    expect(response.status).toBe(200);
    expect(state.inserted).toMatchObject({
      owner_id: OWNER, code: "01-200", cost_type: "material", parent_id: "cc_a",
    });
  });

  it("rejects blank code, bad type, and unknown parent (negative controls)", async () => {
    const { client } = makeClient(seed());
    auth(client);
    expect((await POST(request("POST", { code: " ", name: "X" }))).status).toBe(400);
    expect((await POST(request("POST", { code: "02", name: "X", costType: "overhead" }))).status).toBe(400);
    expect((await POST(request("POST", { code: "02", name: "X", parentId: "cc_missing" }))).status).toBe(400);
    // Another owner's code is not a valid parent either.
    expect((await POST(request("POST", { code: "02", name: "X", parentId: "cc_x" }))).status).toBe(400);
  });

  it("returns 409 on duplicate code", async () => {
    const { client } = makeClient(seed(), { insertError: { code: "23505", message: "duplicate key" } });
    auth(client);
    const response = await POST(request("POST", { code: "01", name: "Dupe" }));
    expect(response.status).toBe(409);
  });
});

describe("PATCH /api/forge/cost/codes/[codeId]", () => {
  beforeEach(() => vi.clearAllMocks());
  const params = (codeId) => ({ params: Promise.resolve({ codeId }) });

  it("edits fields and reparents to a valid parent", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await PATCH(request("PATCH", { name: "Field supervision", parentId: null }), params("cc_b"));
    expect(response.status).toBe(200);
    expect(state.updated).toMatchObject({ name: "Field supervision", parent_id: null });
  });

  it("refuses to parent a code under its own descendant (negative control)", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await PATCH(request("PATCH", { parentId: "cc_b" }), params("cc_a"));
    expect(response.status).toBe(400);
    expect(state.updated).toBeNull();
  });

  it("404s on another owner's code (negative control)", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const response = await PATCH(request("PATCH", { name: "Hijack" }), params("cc_x"));
    expect(response.status).toBe(404);
  });
});

describe("DELETE /api/forge/cost/codes/[codeId]", () => {
  beforeEach(() => vi.clearAllMocks());
  const params = (codeId) => ({ params: Promise.resolve({ codeId }) });

  it("deletes a leaf code", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await DELETE(request("DELETE"), params("cc_b"));
    expect(response.status).toBe(200);
    expect(state.deleted.id).toBe("cc_b");
  });

  it("refuses to delete a code that still has children (negative control)", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await DELETE(request("DELETE"), params("cc_a"));
    expect(response.status).toBe(409);
    expect(state.deleted).toBeNull();
  });
});
