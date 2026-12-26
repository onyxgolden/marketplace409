import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({ createAuthenticatedForgeApplication: vi.fn() }));
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { POST as previewImport } from "./preview/route";
import { POST as confirmImport } from "./route";
import { GET as listMappings, POST as createMapping } from "../import-mappings/route";
import { PATCH as patchMapping, DELETE as deleteMapping } from "../import-mappings/[mappingId]/route";
import { GET as listBatches } from "../import-batches/route";
import { DELETE as deleteBatch } from "../import-batches/[batchId]/route";

// Stateful multi-table double honoring eq/in filters and array
// inserts, so preview -> confirm -> re-import runs against the same
// rows the way production would (minus the DB unique index, which
// the migration test proves).
function makeClient(tables, { selectError = null } = {}) {
  const state = {
    tables: Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, rows.map((row) => ({ ...row }))])),
  };
  function from(table) {
    const filters = [];
    let op = "select";
    let payload = null;
    const matched = () => (state.tables[table] || []).filter((row) => filters.every(([kind, c, v]) =>
      (kind === "eq" ? row[c] === v : v.includes(row[c]))));
    const node = {
      select: vi.fn(() => node),
      order: vi.fn(() => node),
      eq: vi.fn((column, value) => { filters.push(["eq", column, value]); return node; }),
      in: vi.fn((column, values) => { filters.push(["in", column, values]); return node; }),
      insert: vi.fn((value) => { op = "insert"; payload = value; return node; }),
      update: vi.fn((value) => { op = "update"; payload = value; return node; }),
      delete: vi.fn(() => { op = "delete"; return node; }),
      maybeSingle: vi.fn(async () => {
        if (selectError && op === "select") return { data: null, error: selectError };
        const rows = matched();
        if (op === "update") {
          if (!rows.length) return { data: null, error: null };
          Object.assign(rows[0], payload);
          return { data: rows[0], error: null };
        }
        if (op === "delete") {
          if (!rows.length) return { data: null, error: null };
          state.tables[table] = state.tables[table].filter((row) => row !== rows[0]);
          return { data: rows[0], error: null };
        }
        return { data: rows[0] || null, error: null };
      }),
      then: (resolve, reject) => {
        let result;
        if (op === "insert") {
          const rows = Array.isArray(payload) ? payload : [payload];
          (state.tables[table] = state.tables[table] || []).push(...rows.map((row) => ({ ...row })));
          result = { data: null, error: null };
        } else if (op === "delete") {
          const rows = matched();
          state.tables[table] = (state.tables[table] || []).filter((row) => !rows.includes(row));
          result = { data: null, error: null };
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
  forge_projects: [{ owner_id: OWNER, id: "p1", name: "Turnaround", project_code: "TA-27" }],
  cost_codes: [
    { owner_id: OWNER, id: "cc1", parent_id: null, code: "01", name: "General" },
    { owner_id: OWNER, id: "cc2", parent_id: "cc1", code: "01-100", name: "Supervision" },
  ],
  forge_work_packages: [{ owner_id: OWNER, id: "wp1", code: "WP-1", title: "Package 1" }],
  cost_transactions: [],
  cost_import_mappings: [],
  cost_import_batches: [],
});
const MAP = { txnDate: "Date", amount: "Amount", costCode: "Cost Code", vendor: "Vendor", comment: "Memo" };
const CSV = "Date,Amount,Cost Code,Vendor,Memo\n"
  + '12/20/2026,"$1,000.00",01-100,Acme,supervision\n'
  + "12/21/2026,250.50,99-999,Ghost Co,unknown code\n"
  + "12/22/2026,500,01,Acme,general\n";

function auth(client) {
  createAuthenticatedForgeApplication.mockResolvedValue({
    user: { id: OWNER }, effectiveOwnerId: OWNER, supabaseClient: client,
  });
}
function upload(csv, fields = {}, name = "billing.csv") {
  const form = new FormData();
  form.append("file", new File([csv], name, { type: "text/csv" }));
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  return new Request("https://test/api/forge/cost/import", { method: "POST", body: form });
}
const mapped = (extra = {}) => ({ columnMap: JSON.stringify(MAP), projectId: "p1", ...extra });
function jsonRequest(method, body) {
  return new Request("https://test/api/forge/cost/import-mappings", {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
}

describe("cost import preview/confirm", () => {
  beforeEach(() => vi.clearAllMocks());

  it("inspect mode returns headers + suggested mapping and writes nothing", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await previewImport(upload(CSV));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.inspect).toBe(true);
    expect(body.headers).toEqual(["Date", "Amount", "Cost Code", "Vendor", "Memo"]);
    expect(body.suggestedColumnMap).toMatchObject({ txnDate: "Date", amount: "Amount", costCode: "Cost Code" });
    expect(state.tables.cost_transactions).toHaveLength(0);
    expect(state.tables.cost_import_batches).toHaveLength(0);
  });

  it("preview validates rows with errors and writes nothing", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await previewImport(upload(CSV, mapped()));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.summary).toMatchObject({ rowCount: 3, importableCount: 2, errorCount: 1, importableTotal: 1500 });
    expect(body.rows[1].errors[0]).toContain('Cost code "99-999" was not found');
    expect(body.message).toContain("Nothing is saved until you confirm");
    expect(state.tables.cost_transactions).toHaveLength(0);
  });

  it("confirm imports good rows, skips bad, records batch; re-import double-posts nothing", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const first = await confirmImport(upload(CSV, mapped()));
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.message).toContain("Imported 2 cost transactions totaling $1,500.00");
    expect(firstBody.message).toContain("skipped 1 rows with errors");
    expect(state.tables.cost_transactions).toHaveLength(2);
    expect(state.tables.cost_transactions[0]).toMatchObject({
      owner_id: OWNER, project_id: "p1", cost_code_id: "cc2", amount: 1000,
      import_batch_id: firstBody.batchId,
    });
    expect(state.tables.cost_transactions[0].import_row_fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(state.tables.cost_import_batches).toHaveLength(1);
    expect(state.tables.cost_import_batches[0]).toMatchObject({
      file_name: "billing.csv", row_count: 3, imported_count: 2, error_count: 1, duplicate_count: 0,
    });

    // Same file again: preview flags duplicates, confirm refuses.
    const preview = await previewImport(upload(CSV, mapped()));
    const previewBody = await preview.json();
    expect(previewBody.summary).toMatchObject({ importableCount: 0, duplicateCount: 2, errorCount: 1 });
    const second = await confirmImport(upload(CSV, mapped()));
    expect(second.status).toBe(400);
    expect(state.tables.cost_transactions).toHaveLength(2);
    expect(state.tables.cost_import_batches).toHaveLength(1);
  });

  it("all-or-nothing refuses the whole file when any row errors", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await confirmImport(upload(CSV, mapped({ allOrNothing: "true" })));
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toContain("Nothing imported");
    expect(state.tables.cost_transactions).toHaveLength(0);
    expect(state.tables.cost_import_batches).toHaveLength(0);
  });

  it("imports a real .xlsx workbook (ExcelJS) with date/number cells", async () => {
    const ExcelJS = (await import("exceljs")).default;
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Billing");
    sheet.addRow(["Date", "Amount", "Cost Code", "Vendor", "Memo"]);
    sheet.addRow([new Date(Date.UTC(2026, 11, 20)), 1234.56, "01-100", "Acme", "supervision"]);
    sheet.addRow([new Date(Date.UTC(2026, 11, 21)), -100, "01", "Acme", "credit"]);
    const bytes = await workbook.xlsx.writeBuffer();
    const { client, state } = makeClient(seed());
    auth(client);
    const form = new FormData();
    form.append("file", new File([bytes], "billing.xlsx"));
    form.append("columnMap", JSON.stringify(MAP));
    form.append("projectId", "p1");
    const response = await confirmImport(
      new Request("https://test/api/forge/cost/import", { method: "POST", body: form }),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.summary).toMatchObject({ importableCount: 2, importableTotal: 1134.56 });
    expect(state.tables.cost_transactions.map((txn) => txn.txn_date).sort())
      .toEqual(["2026-12-20", "2026-12-21"]);
  });

  it("refuses .xls and unmapped confirm in plain words; 503 before migration", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const xls = await previewImport(upload("junk", {}, "old.xls"));
    expect(xls.status).toBe(400);
    expect((await xls.json()).error).toContain("save the file as .xlsx or .csv");
    const unmapped = await confirmImport(upload(CSV));
    expect(unmapped.status).toBe(400);
    expect((await unmapped.json()).error).toContain("Match the file columns");

    const missing = makeClient(seed(), { selectError: { code: "42P01" } });
    auth(missing.client);
    const notApplied = await previewImport(upload(CSV, mapped()));
    expect(notApplied.status).toBe(503);
    expect((await notApplied.json()).notApplied).toBe(true);
    const pgrst = makeClient(seed(), { selectError: { code: "PGRST205", message: "Could not find the table 'public.cost_import_batches' in the schema cache" } });
    auth(pgrst.client);
    expect((await previewImport(upload(CSV, mapped()))).status).toBe(503);
  });
});

describe("saved import mappings + batch history", () => {
  beforeEach(() => vi.clearAllMocks());

  it("save, reuse by mappingId, edit, delete; history survives mapping delete", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const created = await createMapping(jsonRequest("POST", {
      name: "Acme billing", companyName: "Acme", projectId: "p1", columnMap: MAP,
    }));
    expect(created.status).toBe(200);
    const { mappingId, message } = await created.json();
    expect(message).toContain('Saved import mapping "Acme billing"');

    const listed = await listMappings();
    expect((await listed.json()).mappings.map((m) => m.id)).toEqual([mappingId]);

    // Reuse: no columnMap/projectId in the upload, preset supplies both.
    const confirmed = await confirmImport(upload(CSV, { mappingId }));
    expect(confirmed.status).toBe(200);
    expect(state.tables.cost_import_batches[0]).toMatchObject({
      mapping_id: mappingId, mapping_name: "Acme billing", project_id: "p1",
    });

    const patched = await patchMapping(
      jsonRequest("PATCH", { companyName: "Acme Inc." }),
      { params: Promise.resolve({ mappingId }) },
    );
    expect(patched.status).toBe(200);
    expect(state.tables.cost_import_mappings[0].company_name).toBe("Acme Inc.");

    const batches = await listBatches();
    expect((await batches.json()).batches).toHaveLength(1);

    const deleted = await deleteMapping(
      jsonRequest("DELETE", {}),
      { params: Promise.resolve({ mappingId }) },
    );
    expect(deleted.status).toBe(200);
    expect((await deleted.json()).message).toContain("stay put");
    expect(state.tables.cost_import_mappings).toHaveLength(0);
    expect(state.tables.cost_transactions).toHaveLength(2);

    const batchId = state.tables.cost_import_batches[0].id;
    const batchDeleted = await deleteBatch(
      jsonRequest("DELETE", {}),
      { params: Promise.resolve({ batchId }) },
    );
    expect(batchDeleted.status).toBe(200);
    expect(state.tables.cost_import_batches).toHaveLength(0);
    expect(state.tables.cost_transactions).toHaveLength(2);
  });

  it("mapping validation: required fields, unknown project, not-found edit", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const bad = await createMapping(jsonRequest("POST", { name: "X", columnMap: { txnDate: "Date" } }));
    expect(bad.status).toBe(400);
    const badProject = await createMapping(jsonRequest("POST", {
      name: "X", projectId: "nope", columnMap: MAP,
    }));
    expect(badProject.status).toBe(400);
    expect((await badProject.json()).error).toContain("project was not found");
    const missing = await patchMapping(
      jsonRequest("PATCH", { name: "Y" }),
      { params: Promise.resolve({ mappingId: "nope" }) },
    );
    expect(missing.status).toBe(404);
  });
});
