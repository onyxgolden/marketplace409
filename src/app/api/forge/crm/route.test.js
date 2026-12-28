import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({
  createAuthenticatedForgeApplication: vi.fn(),
}));
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { GET as getCompanies, POST as postCompany } from "./companies/route";
import { PATCH as patchCompany, DELETE as deleteCompany } from "./companies/[companyId]/route";
import { GET as getContacts, POST as postContact } from "./contacts/route";
import { PATCH as patchContact, DELETE as deleteContact } from "./contacts/[contactId]/route";
import { GET as getDeals, POST as postDeal } from "./deals/route";
import { PATCH as patchDeal, DELETE as deleteDeal } from "./deals/[dealId]/route";
import { GET as getActivities, POST as postActivity } from "./activities/route";
import { PATCH as patchActivity, DELETE as deleteActivity } from "./activities/[activityId]/route";
import { GET as getTags, POST as postTag } from "./tags/route";
import { PATCH as patchTag, DELETE as deleteTag } from "./tags/[tagId]/route";
import { GET as getLinkOptions } from "./link-options/route";
import { POST as previewImport } from "./import/preview/route";
import { POST as confirmImport } from "./import/route";
import { GET as getMappings, POST as postMapping } from "./import-mappings/route";
import { PATCH as patchMapping, DELETE as deleteMapping } from "./import-mappings/[mappingId]/route";
import { GET as getBatches } from "./import-batches/route";
import { DELETE as deleteBatch } from "./import-batches/[batchId]/route";

// In-memory table double honoring the filters the routes actually use
// (eq on owner_id/id/company_id, order, maybeSingle) across both tables, so
// a route that forgot the owner filter would visibly leak the other
// owner's rows here. Company delete simulates the FK SET NULL.
function makeClient(
  {
    companies = [], contacts = [], deals = [], activities = [],
    tags = [], tagLinks = [], mappings = [], batches = [],
    tenants = [], vendors = [], contractors = [], rateTables = [],
  } = {},
  {
    insertError = null, missingTables = [], missingLinkageColumns = false,
    // PostgREST reports a missing table as PGRST205 and a missing column
    // as PGRST204 (schema cache), not the Postgres 42P01/42703 codes --
    // regression tests pass those realistic shapes in here.
    missingTableError = { code: "42P01" },
    missingColumnError = { code: "42703" },
  } = {},
) {
  const state = {
    crm_companies: companies.map((row) => ({ ...row })),
    crm_contacts: contacts.map((row) => ({ ...row })),
    crm_deals: deals.map((row) => ({ ...row })),
    crm_activities: activities.map((row) => ({ ...row })),
    crm_tags: tags.map((row) => ({ ...row })),
    crm_tag_links: tagLinks.map((row) => ({ ...row })),
    crm_import_mappings: mappings.map((row) => ({ ...row })),
    crm_import_batches: batches.map((row) => ({ ...row })),
    rental_tenants: tenants.map((row) => ({ ...row })),
    rental_vendors: vendors.map((row) => ({ ...row })),
    rental_contractors: contractors.map((row) => ({ ...row })),
    cost_rate_tables: rateTables.map((row) => ({ ...row })),
    inserted: null,
  };
  const LINKAGE_KEYS = [
    "rental_tenant_id", "rental_vendor_id", "rental_contractor_id",
    "cost_company_name",
  ];
  // Simulated DB constraints (slice 4): tag/mapping name uniqueness,
  // import fingerprint uniqueness, one tag assignment per record.
  function uniqueViolation(table, rows) {
    const existing = state[table];
    for (const row of rows) {
      if (table === "crm_tags" && existing.some((other) =>
        other.owner_id === row.owner_id && other.id !== row.id
        && other.name.trim().toLowerCase() === row.name.trim().toLowerCase())) {
        return { code: "23505" };
      }
      if (table === "crm_import_mappings" && existing.some((other) =>
        other.owner_id === row.owner_id && other.id !== row.id
        && other.target === row.target
        && other.name.trim().toLowerCase() === row.name.trim().toLowerCase())) {
        return { code: "23505" };
      }
      if ((table === "crm_contacts" || table === "crm_companies")
        && row.import_row_fingerprint && existing.some((other) =>
          other.owner_id === row.owner_id
          && other.import_row_fingerprint === row.import_row_fingerprint)) {
        return { code: "23505" };
      }
      if (table === "crm_tag_links" && existing.some((other) =>
        other.owner_id === row.owner_id && other.tag_id === row.tag_id
        && other.contact_id === row.contact_id
        && other.company_id === row.company_id)) {
        return { code: "23505" };
      }
    }
    return null;
  }
  function deleteSideEffects(table, removed) {
    for (const row of removed) {
      if (table === "crm_tags") {
        state.crm_tag_links = state.crm_tag_links.filter(
          (link) => !(link.owner_id === row.owner_id && link.tag_id === row.id));
      }
      if (table === "crm_contacts" || table === "crm_companies") {
        const key = table === "crm_contacts" ? "contact_id" : "company_id";
        state.crm_tag_links = state.crm_tag_links.filter(
          (link) => !(link.owner_id === row.owner_id && link[key] === row.id));
      }
      if (table === "crm_import_mappings") {
        for (const batch of state.crm_import_batches) {
          if (batch.owner_id === row.owner_id && batch.mapping_id === row.id) {
            batch.mapping_id = null;
          }
        }
      }
      if (table === "crm_import_batches") {
        for (const record of [...state.crm_contacts, ...state.crm_companies]) {
          if (record.owner_id === row.owner_id && record.import_batch_id === row.id) {
            record.import_batch_id = null;
          }
        }
      }
    }
  }
  function from(table) {
    const filters = [];
    let op = "select";
    let payload = null;
    const matched = () =>
      state[table].filter((row) => filters.every(([c, v]) => row[c] === v));
    const node = {
      select: vi.fn(() => node),
      order: vi.fn(() => node),
      eq: vi.fn((column, value) => { filters.push([column, value]); return node; }),
      insert: vi.fn((value) => { op = "insert"; payload = value; return node; }),
      update: vi.fn((value) => { op = "update"; payload = value; return node; }),
      delete: vi.fn(() => { op = "delete"; return node; }),
      maybeSingle: vi.fn(async () => {
        if (missingTables.includes(table)) {
          return { data: null, error: missingTableError };
        }
        const rows = matched();
        if (op === "update") {
          if (!rows.length) return { data: null, error: null };
          if (missingLinkageColumns
            && LINKAGE_KEYS.some((key) => key in payload)) {
            return { data: null, error: missingColumnError };
          }
          const violation = uniqueViolation(table, [{ ...rows[0], ...payload }]);
          if (violation) return { data: null, error: violation };
          Object.assign(rows[0], payload);
          return { data: rows[0], error: null };
        }
        if (op === "delete") {
          if (!rows.length) return { data: null, error: null };
          state[table] = state[table].filter((row) => row !== rows[0]);
          if (table === "crm_companies") {
            for (const contact of state.crm_contacts) {
              if (contact.owner_id === rows[0].owner_id && contact.company_id === rows[0].id) {
                contact.company_id = null;
              }
            }
            for (const deal of state.crm_deals) {
              if (deal.owner_id === rows[0].owner_id && deal.company_id === rows[0].id) {
                deal.company_id = null;
              }
            }
            for (const activity of state.crm_activities) {
              if (activity.owner_id === rows[0].owner_id && activity.company_id === rows[0].id) {
                activity.company_id = null;
              }
            }
          }
          if (table === "crm_contacts") {
            for (const deal of state.crm_deals) {
              if (deal.owner_id === rows[0].owner_id && deal.contact_id === rows[0].id) {
                deal.contact_id = null;
              }
            }
            for (const activity of state.crm_activities) {
              if (activity.owner_id === rows[0].owner_id && activity.contact_id === rows[0].id) {
                activity.contact_id = null;
              }
            }
          }
          if (table === "crm_deals") {
            for (const activity of state.crm_activities) {
              if (activity.owner_id === rows[0].owner_id && activity.deal_id === rows[0].id) {
                activity.deal_id = null;
              }
            }
          }
          deleteSideEffects(table, [rows[0]]);
          return { data: rows[0], error: null };
        }
        return { data: rows[0] || null, error: null };
      }),
      then: (resolve, reject) => {
        let result;
        if (missingTables.includes(table)) {
          result = { data: null, error: missingTableError };
        } else if (op === "insert") {
          const rows = Array.isArray(payload) ? payload : [payload];
          if (insertError) result = { data: null, error: insertError };
          else if (missingLinkageColumns
            && rows.some((row) => LINKAGE_KEYS.some((key) => key in row))) {
            result = { data: null, error: missingColumnError };
          } else {
            const violation = uniqueViolation(table, rows);
            if (violation) result = { data: null, error: violation };
            else {
              state.inserted = { table, payload };
              for (const row of rows) state[table].push({ ...row });
              result = { data: null, error: null };
            }
          }
        } else if (op === "delete") {
          const rows = matched();
          state[table] = state[table].filter((row) => !rows.includes(row));
          deleteSideEffects(table, rows);
          result = { data: null, error: null };
        } else if (op === "update") {
          for (const row of matched()) Object.assign(row, payload);
          result = { data: null, error: null };
        } else {
          result = { data: matched(), error: null };
        }
        return Promise.resolve(result).then(resolve, reject);
      },
    };
    return node;
  }
  // Double for crm_save_record_with_tags (#898 atomic RPC): validates
  // tags before any write, then record + link replacement together.
  // Real transactional rollback is proven against PostgreSQL in
  // crmAtomic.migration.test.js; this double mirrors the contract.
  async function rpc(name, params) {
    if (name !== "crm_save_record_with_tags") {
      return { data: null, error: { code: "PGRST202", message: `Could not find the function public.${name}` } };
    }
    if (missingTables.includes("crm_tags") || missingTables.includes("crm_tag_links")) {
      return { data: null, error: { code: "PGRST202", message: "Could not find the function public.crm_save_record_with_tags in the schema cache" } };
    }
    const {
      p_owner_id: ownerId, p_kind: kind, p_record_id: recordId,
      p_is_new: isNew, p_record: record, p_tag_ids: tagIds,
    } = params;
    const table = kind === "contact" ? "crm_contacts" : "crm_companies";
    const keyField = kind === "contact" ? "contact_id" : "company_id";
    const uniqueTagIds = [...new Set(tagIds || [])];
    const known = new Set(state.crm_tags
      .filter((tag) => tag.owner_id === ownerId).map((tag) => tag.id));
    if (uniqueTagIds.some((id) => !known.has(id))) {
      return { data: null, error: { code: "P0001", message: "crm_tag_not_found" } };
    }
    let row;
    if (isNew) {
      row = { owner_id: ownerId, id: recordId, ...record };
      state[table].push(row);
    } else {
      row = state[table].find((r) => r.owner_id === ownerId && r.id === recordId);
      if (!row) {
        return { data: null, error: { code: "P0001", message: "crm_record_not_found" } };
      }
      Object.assign(row, record);
    }
    state.crm_tag_links = state.crm_tag_links.filter(
      (link) => !(link.owner_id === ownerId && link[keyField] === recordId));
    for (const tagId of uniqueTagIds) {
      state.crm_tag_links.push({
        owner_id: ownerId, id: `crm_tag_link_test_${tagId}`,
        tag_id: tagId,
        contact_id: kind === "contact" ? recordId : null,
        company_id: kind === "company" ? recordId : null,
      });
    }
    return { data: { ...row }, error: null };
  }
  return { client: { from: vi.fn(from), rpc: vi.fn(rpc) }, state };
}

// Realistic PostgREST schema-cache error shapes (production, Dec 25:
// CRM applied, Cost not applied -> cost_rate_tables answered PGRST205).
const PGRST205 = (table) => ({
  code: "PGRST205",
  message: `Could not find the table 'public.${table}' in the schema cache`,
  details: null, hint: null,
});
const PGRST204 = {
  code: "PGRST204",
  message: "Could not find the 'rental_tenant_id' column of 'crm_contacts' in the schema cache",
  details: null, hint: null,
};

const OWNER = "user_1";
const seed = () => ({
  companies: [
    { owner_id: OWNER, id: "co_a", name: "Acme CPA Group", kind: "cpa_firm" },
    { owner_id: "someone_else", id: "co_x", name: "Not Yours LLC", kind: "other" },
  ],
  contacts: [
    { owner_id: OWNER, id: "ct_a", first_name: "Jane", last_name: "Doe", company_id: "co_a", relationship: "cpa" },
    { owner_id: OWNER, id: "ct_b", first_name: "Sam", last_name: null, company_id: null, relationship: "tenant" },
    { owner_id: "someone_else", id: "ct_x", first_name: "Eve", last_name: "Else", company_id: "co_x", relationship: "other" },
  ],
  deals: [
    { owner_id: OWNER, id: "dl_a", title: "Acme engagement", company_id: "co_a", contact_id: "ct_a", stage: "proposal", value: 10000, probability: 65, expected_close: "2027-02-01", closed_at: null },
    { owner_id: OWNER, id: "dl_b", title: "Closed one", company_id: null, contact_id: null, stage: "won", value: 9000, probability: 100, expected_close: null, closed_at: "2026-12-20T00:00:00Z" },
    { owner_id: "someone_else", id: "dl_x", title: "Not yours", company_id: "co_x", contact_id: "ct_x", stage: "lead", value: 500, probability: 10, expected_close: null, closed_at: null },
  ],
  activities: [
    { owner_id: OWNER, id: "ac_call", type: "call", subject: "Intro call", body: null, contact_id: "ct_a", company_id: "co_a", deal_id: null, occurred_at: "2026-12-20T15:00:00Z", due_at: null, completed_at: null, created_at: "2026-12-20T15:00:00Z" },
    { owner_id: OWNER, id: "ac_note", type: "note", subject: "Newer note", body: null, contact_id: "ct_a", company_id: null, deal_id: null, occurred_at: "2026-12-24T15:00:00Z", due_at: null, completed_at: null, created_at: "2026-12-24T15:00:00Z" },
    { owner_id: OWNER, id: "ac_task_old", type: "task", subject: "Overdue follow-up", body: null, contact_id: "ct_a", company_id: null, deal_id: "dl_a", occurred_at: null, due_at: "2020-01-01T15:00:00Z", completed_at: null, created_at: "2019-12-20T15:00:00Z" },
    { owner_id: OWNER, id: "ac_task_future", type: "task", subject: "Future follow-up", body: null, contact_id: null, company_id: null, deal_id: null, occurred_at: null, due_at: "2099-01-01T15:00:00Z", completed_at: null, created_at: "2026-12-21T15:00:00Z" },
    { owner_id: "someone_else", id: "ac_x", type: "call", subject: "Not yours", body: null, contact_id: "ct_x", company_id: "co_x", deal_id: "dl_x", occurred_at: "2026-12-24T15:00:00Z", due_at: null, completed_at: null, created_at: "2026-12-24T15:00:00Z" },
  ],
  tags: [
    { owner_id: OWNER, id: "tg_a", name: "CPA network", color: "#2563eb" },
    { owner_id: OWNER, id: "tg_b", name: "Referral source", color: null },
    { owner_id: "someone_else", id: "tg_x", name: "Not yours", color: null },
  ],
  tagLinks: [
    { owner_id: OWNER, id: "tl_1", tag_id: "tg_a", contact_id: "ct_a", company_id: null },
    { owner_id: OWNER, id: "tl_2", tag_id: "tg_a", contact_id: null, company_id: "co_a" },
    { owner_id: OWNER, id: "tl_3", tag_id: "tg_b", contact_id: "ct_a", company_id: null },
  ],
  tenants: [
    { owner_id: OWNER, id: "tn_a", display_name: "Sam Tenant", email: "sam@example.com" },
    { owner_id: "someone_else", id: "tn_x", display_name: "Not Yours", email: "x@example.com" },
  ],
  vendors: [
    { owner_id: OWNER, id: "vd_a", name: "Bayou Plumbing" },
  ],
  contractors: [
    { owner_id: OWNER, id: "kr_a", business_name: "BuildCo" },
  ],
  rateTables: [
    { owner_id: OWNER, id: "rt_a", company_name: "Acme CPA Group" },
  ],
});

function auth(client) {
  createAuthenticatedForgeApplication.mockResolvedValue({
    user: { id: OWNER }, effectiveOwnerId: OWNER, supabaseClient: client,
  });
}
function request(method, body, query = "") {
  return new Request(`https://test/api/forge/crm${query}`, {
    method, headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("companies API", () => {
  beforeEach(() => vi.clearAllMocks());

  it("GET returns only the owner's companies with contact counts", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const response = await getCompanies(request("GET"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.companies.map((c) => [c.name, c.contactCount])).toEqual([["Acme CPA Group", 1]]);
  });

  it("GET search filters server-side", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const body = await (await getCompanies(request("GET", undefined, "?q=nomatch"))).json();
    expect(body.companies).toEqual([]);
  });

  it("POST creates a company with a plain-words confirmation", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await postCompany(request("POST", {
      name: "Bayou Title", kind: "other", website: "bayoutitle.com",
    }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.message).toBe("Saved company Bayou Title.");
    expect(state.inserted.payload).toMatchObject({
      owner_id: OWNER, name: "Bayou Title", website: "https://bayoutitle.com/",
    });
  });

  it("POST refuses blank name and bad kind (negative controls)", async () => {
    const { client } = makeClient(seed());
    auth(client);
    expect((await postCompany(request("POST", { name: " " }))).status).toBe(400);
    expect((await postCompany(request("POST", { name: "X", kind: "bank" }))).status).toBe(400);
  });

  it("PATCH edits own company, 404s on another owner's", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const ok = await patchCompany(request("PATCH", { city: "Beaumont" }),
      { params: Promise.resolve({ companyId: "co_a" }) });
    expect(ok.status).toBe(200);
    expect(state.crm_companies[0].city).toBe("Beaumont");
    const missing = await patchCompany(request("PATCH", { city: "X" }),
      { params: Promise.resolve({ companyId: "co_x" }) });
    expect(missing.status).toBe(404);
    expect(state.crm_companies[1].city).toBeUndefined();
  });

  it("DELETE keeps the company's contacts, now unassigned, and says so", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await deleteCompany(request("DELETE"),
      { params: Promise.resolve({ companyId: "co_a" }) });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.message).toContain("Deleted company Acme CPA Group.");
    expect(body.message).toContain("1 contact was kept");
    expect(state.crm_contacts.find((c) => c.id === "ct_a").company_id).toBeNull();
    // The other owner's company/contact pair is untouched.
    expect(state.crm_contacts.find((c) => c.id === "ct_x").company_id).toBe("co_x");
  });

  it("returns 503 not-applied when the table is missing", async () => {
    const { client } = makeClient(seed(), { insertError: { code: "42P01" } });
    auth(client);
    const response = await postCompany(request("POST", { name: "X" }));
    expect(response.status).toBe(503);
    expect((await response.json()).notApplied).toBe(true);
    const pgrst = makeClient(seed(), { insertError: PGRST205("crm_companies") });
    auth(pgrst.client);
    expect((await postCompany(request("POST", { name: "X" }))).status).toBe(503);
  });
});

describe("contacts API", () => {
  beforeEach(() => vi.clearAllMocks());

  it("GET returns only the owner's contacts with company names", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const body = await (await getContacts(request("GET"))).json();
    expect(body.contacts.map((c) => [c.first_name, c.companyName])).toEqual([
      ["Jane", "Acme CPA Group"],
      ["Sam", null],
    ]);
  });

  it("POST creates a contact at a company with plain-words confirmation", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await postContact(request("POST", {
      firstName: "Pat", lastName: "Lee", relationship: "cpa", companyId: "co_a",
    }));
    expect(response.status).toBe(200);
    expect((await response.json()).message).toBe("Saved contact Pat Lee at Acme CPA Group.");
    expect(state.inserted.payload).toMatchObject({ owner_id: OWNER, company_id: "co_a" });
  });

  it("POST refuses unknown company, another owner's company, bad input", async () => {
    const { client } = makeClient(seed());
    auth(client);
    expect((await postContact(request("POST", { firstName: "A", companyId: "co_missing" }))).status).toBe(400);
    expect((await postContact(request("POST", { firstName: "A", companyId: "co_x" }))).status).toBe(400);
    expect((await postContact(request("POST", { firstName: " " }))).status).toBe(400);
    expect((await postContact(request("POST", { firstName: "A", email: "nope" }))).status).toBe(400);
  });

  it("PATCH can move a contact to no company; 404s on another owner's", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const ok = await patchContact(request("PATCH", { companyId: null }),
      { params: Promise.resolve({ contactId: "ct_a" }) });
    expect(ok.status).toBe(200);
    expect(state.crm_contacts[0].company_id).toBeNull();
    const missing = await patchContact(request("PATCH", { title: "X" }),
      { params: Promise.resolve({ contactId: "ct_x" }) });
    expect(missing.status).toBe(404);
  });

  it("PATCH refuses moving a contact into another owner's company", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await patchContact(request("PATCH", { companyId: "co_x" }),
      { params: Promise.resolve({ contactId: "ct_a" }) });
    expect(response.status).toBe(400);
    expect(state.crm_contacts[0].company_id).toBe("co_a");
  });

  it("DELETE removes only that contact", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await deleteContact(request("DELETE"),
      { params: Promise.resolve({ contactId: "ct_a" }) });
    expect(response.status).toBe(200);
    expect((await response.json()).message).toBe("Deleted contact Jane Doe.");
    expect(state.crm_contacts.map((c) => c.id)).toEqual(["ct_b", "ct_x"]);
  });
});

describe("deals API", () => {
  beforeEach(() => vi.clearAllMocks());

  it("GET returns only the owner's deals with links, weighted values, totals", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const body = await (await getDeals(request("GET"))).json();
    expect(body.deals.map((d) => [d.title, d.companyName, d.contactName, d.weightedValue]))
      .toEqual([
        ["Acme engagement", "Acme CPA Group", "Jane Doe", 6500],
        ["Closed one", null, null, 9000],
      ]);
    expect(body.totals).toMatchObject({ openCount: 1, openTotal: 10000, openWeighted: 6500 });
  });

  it("POST creates a deal with stage-default probability and plain-words confirmation", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await postDeal(request("POST", {
      title: "Bayou Title referral", stage: "meeting", value: 3000, companyId: "co_a",
    }));
    expect(response.status).toBe(200);
    expect((await response.json()).message)
      .toBe("Saved deal Bayou Title referral with Acme CPA Group in Meeting.");
    expect(state.inserted.payload).toMatchObject({
      owner_id: OWNER, stage: "meeting", probability: 50, closed_at: null,
    });
  });

  it("POST straight into won stamps closed_at and 100% (terminal handling)", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await postDeal(request("POST", { title: "Done deal", stage: "won", value: 100 }));
    expect(response.status).toBe(200);
    expect(state.inserted.payload.probability).toBe(100);
    expect(state.inserted.payload.closed_at).toBeTruthy();
  });

  it("POST refuses unknown/other-owner company or contact and bad input", async () => {
    const { client } = makeClient(seed());
    auth(client);
    expect((await postDeal(request("POST", { title: "X", companyId: "co_missing" }))).status).toBe(400);
    expect((await postDeal(request("POST", { title: "X", companyId: "co_x" }))).status).toBe(400);
    expect((await postDeal(request("POST", { title: "X", contactId: "ct_x" }))).status).toBe(400);
    expect((await postDeal(request("POST", { title: "X", stage: "closing" }))).status).toBe(400);
    expect((await postDeal(request("POST", { title: " " }))).status).toBe(400);
  });

  it("PATCH stage move resets probability and stamps closed_at on won", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await patchDeal(request("PATCH", { stage: "won" }),
      { params: Promise.resolve({ dealId: "dl_a" }) });
    expect(response.status).toBe(200);
    expect((await response.json()).message).toBe("Moved deal Acme engagement to Won.");
    const deal = state.crm_deals.find((d) => d.id === "dl_a");
    expect(deal.stage).toBe("won");
    expect(deal.probability).toBe(100);
    expect(deal.closed_at).toBeTruthy();
  });

  it("PATCH reopening a won deal clears closed_at; explicit probability wins", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await patchDeal(request("PATCH", { stage: "negotiation", probability: 75 }),
      { params: Promise.resolve({ dealId: "dl_b" }) });
    expect(response.status).toBe(200);
    const deal = state.crm_deals.find((d) => d.id === "dl_b");
    expect(deal.closed_at).toBeNull();
    expect(deal.probability).toBe(75);
  });

  it("PATCH 404s on another owner's deal and refuses cross-owner links", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    expect((await patchDeal(request("PATCH", { stage: "won" }),
      { params: Promise.resolve({ dealId: "dl_x" }) })).status).toBe(404);
    expect(state.crm_deals.find((d) => d.id === "dl_x").stage).toBe("lead");
    expect((await patchDeal(request("PATCH", { contactId: "ct_x" }),
      { params: Promise.resolve({ dealId: "dl_a" }) })).status).toBe(400);
  });

  it("DELETE removes only that deal; company/contact delete keeps deals unlinked", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    await deleteCompany(request("DELETE"), { params: Promise.resolve({ companyId: "co_a" }) });
    await deleteContact(request("DELETE"), { params: Promise.resolve({ contactId: "ct_a" }) });
    const kept = state.crm_deals.find((d) => d.id === "dl_a");
    expect(kept).toBeTruthy();
    expect(kept.company_id).toBeNull();
    expect(kept.contact_id).toBeNull();
    const response = await deleteDeal(request("DELETE"),
      { params: Promise.resolve({ dealId: "dl_a" }) });
    expect(response.status).toBe(200);
    expect((await response.json()).message).toBe("Deleted deal Acme engagement.");
    expect(state.crm_deals.map((d) => d.id)).toEqual(["dl_b", "dl_x"]);
  });

  it("returns 503 not-applied when the deals table is missing", async () => {
    const { client } = makeClient(seed(), { insertError: { code: "42P01" } });
    auth(client);
    const response = await postDeal(request("POST", { title: "X" }));
    expect(response.status).toBe(503);
    expect((await response.json()).notApplied).toBe(true);
    const pgrst = makeClient(seed(), { insertError: PGRST205("crm_deals") });
    auth(pgrst.client);
    expect((await postDeal(request("POST", { title: "X" }))).status).toBe(503);
  });
});

describe("activities API (slice 3)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("GET returns only the owner's timeline, newest first, with names + last contacted", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const body = await (await getActivities(request("GET"))).json();
    expect(body.activities.map((a) => a.id))
      .toEqual(["ac_task_future", "ac_note", "ac_call", "ac_task_old"]);
    expect(body.activities.find((a) => a.id === "ac_call")).toMatchObject({
      contactName: "Jane Doe", companyName: "Acme CPA Group", dealTitle: null,
    });
    // Note (Dec 24) is newer than the call (Dec 20) but is not contact.
    expect(body.lastContactedByContact).toEqual({ ct_a: "2026-12-20T15:00:00Z" });
    expect(body.lastContactedByCompany).toEqual({ co_a: "2026-12-20T15:00:00Z" });
    expect(body.buckets.overdue.map((a) => a.id)).toEqual(["ac_task_old"]);
    expect(body.buckets.upcoming.map((a) => a.id)).toEqual(["ac_task_future"]);
  });

  it("GET filters by contact/company/deal and the tasks view", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const byContact = await (await getActivities(
      request("GET", undefined, "?contactId=ct_a"))).json();
    expect(byContact.activities.map((a) => a.id))
      .toEqual(["ac_note", "ac_call", "ac_task_old"]);
    const byDeal = await (await getActivities(
      request("GET", undefined, "?dealId=dl_a"))).json();
    expect(byDeal.activities.map((a) => a.id)).toEqual(["ac_task_old"]);
    const tasks = await (await getActivities(
      request("GET", undefined, "?view=tasks"))).json();
    expect(tasks.activities.every((a) => a.type === "task")).toBe(true);
    expect(tasks.activities).toHaveLength(2);
  });

  it("contacts/companies GET carry lastContactedAt from call/email/meeting only", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const contacts = await (await getContacts(request("GET"))).json();
    expect(contacts.contacts.find((c) => c.id === "ct_a").lastContactedAt)
      .toBe("2026-12-20T15:00:00Z");
    expect(contacts.contacts.find((c) => c.id === "ct_b").lastContactedAt).toBeNull();
    const companies = await (await getCompanies(request("GET"))).json();
    expect(companies.companies[0].lastContactedAt).toBe("2026-12-20T15:00:00Z");
  });

  it("POST logs a call (occurred defaults to now) and an unlinked note", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await postActivity(request("POST", {
      type: "call", subject: "Quarterly check-in", contactId: "ct_a", companyId: "co_a",
    }));
    expect(response.status).toBe(200);
    expect((await response.json()).message).toBe("Logged call Quarterly check-in.");
    expect(state.inserted.payload).toMatchObject({
      owner_id: OWNER, type: "call", due_at: null, completed_at: null,
    });
    expect(state.inserted.payload.occurred_at).toBeTruthy();
    const note = await postActivity(request("POST", { subject: "General note" }));
    expect(note.status).toBe(200);
    expect(state.inserted.payload).toMatchObject({
      type: "note", contact_id: null, company_id: null, deal_id: null,
    });
  });

  it("POST creates a task with a due date; refuses pairing/cross-owner violations", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const ok = await postActivity(request("POST", {
      type: "task", subject: "Send engagement letter",
      dueAt: "2027-01-05T14:00:00Z", dealId: "dl_a",
    }));
    expect(ok.status).toBe(200);
    expect((await ok.json()).message).toBe("Saved task Send engagement letter.");
    expect(state.inserted.payload).toMatchObject({
      type: "task", occurred_at: null, completed_at: null,
      due_at: "2027-01-05T14:00:00.000Z",
    });
    expect((await postActivity(request("POST", {
      type: "task", subject: "No due date",
    }))).status).toBe(400);
    expect((await postActivity(request("POST", {
      type: "note", subject: "X", dueAt: "2027-01-05T14:00:00Z",
    }))).status).toBe(400);
    expect((await postActivity(request("POST", {
      type: "call", subject: "X", contactId: "ct_x",
    }))).status).toBe(400);
    expect((await postActivity(request("POST", {
      type: "call", subject: "X", dealId: "dl_x",
    }))).status).toBe(400);
    expect((await postActivity(request("POST", { subject: " " }))).status).toBe(400);
  });

  it("PATCH completes and reopens a task; refuses completing a note", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const done = await patchActivity(request("PATCH", { completed: true }),
      { params: Promise.resolve({ activityId: "ac_task_old" }) });
    expect(done.status).toBe(200);
    expect((await done.json()).message).toBe("Completed task Overdue follow-up.");
    expect(state.crm_activities.find((a) => a.id === "ac_task_old").completed_at)
      .toBeTruthy();
    const reopened = await patchActivity(request("PATCH", { completed: false }),
      { params: Promise.resolve({ activityId: "ac_task_old" }) });
    expect((await reopened.json()).message).toBe("Reopened task Overdue follow-up.");
    expect(state.crm_activities.find((a) => a.id === "ac_task_old").completed_at)
      .toBeNull();
    expect((await patchActivity(request("PATCH", { completed: true }),
      { params: Promise.resolve({ activityId: "ac_note" }) })).status).toBe(400);
  });

  it("PATCH type change re-pairs dates both ways", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    // Note -> task without a due date is refused, row untouched.
    expect((await patchActivity(request("PATCH", { type: "task" }),
      { params: Promise.resolve({ activityId: "ac_note" }) })).status).toBe(400);
    expect(state.crm_activities.find((a) => a.id === "ac_note").type).toBe("note");
    const toTask = await patchActivity(request("PATCH", {
      type: "task", dueAt: "2027-01-10T14:00:00Z",
    }), { params: Promise.resolve({ activityId: "ac_note" }) });
    expect(toTask.status).toBe(200);
    expect(state.crm_activities.find((a) => a.id === "ac_note")).toMatchObject({
      type: "task", occurred_at: null, completed_at: null,
    });
    const toNote = await patchActivity(request("PATCH", { type: "note" }),
      { params: Promise.resolve({ activityId: "ac_note" }) });
    expect(toNote.status).toBe(200);
    const row = state.crm_activities.find((a) => a.id === "ac_note");
    expect(row.type).toBe("note");
    expect(row.due_at).toBeNull();
    expect(row.occurred_at).toBeTruthy();
  });

  it("PATCH 404s on another owner's activity and refuses cross-owner links", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    expect((await patchActivity(request("PATCH", { subject: "Hacked" }),
      { params: Promise.resolve({ activityId: "ac_x" }) })).status).toBe(404);
    expect(state.crm_activities.find((a) => a.id === "ac_x").subject).toBe("Not yours");
    expect((await patchActivity(request("PATCH", { companyId: "co_x" }),
      { params: Promise.resolve({ activityId: "ac_call" }) })).status).toBe(400);
  });

  it("DELETE removes only that activity; parent deletes keep history unlinked", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    await deleteCompany(request("DELETE"), { params: Promise.resolve({ companyId: "co_a" }) });
    await deleteContact(request("DELETE"), { params: Promise.resolve({ contactId: "ct_a" }) });
    await deleteDeal(request("DELETE"), { params: Promise.resolve({ dealId: "dl_a" }) });
    const call = state.crm_activities.find((a) => a.id === "ac_call");
    expect(call).toBeTruthy();
    expect(call.company_id).toBeNull();
    expect(call.contact_id).toBeNull();
    expect(state.crm_activities.find((a) => a.id === "ac_task_old").deal_id).toBeNull();
    const response = await deleteActivity(request("DELETE"),
      { params: Promise.resolve({ activityId: "ac_call" }) });
    expect(response.status).toBe(200);
    expect((await response.json()).message).toBe("Deleted call Intro call.");
    expect(state.crm_activities.map((a) => a.id)).not.toContain("ac_call");
    expect(state.crm_activities.map((a) => a.id)).toContain("ac_x");
  });

  it("returns 503 not-applied when the activities table is missing", async () => {
    const { client } = makeClient(seed(), { insertError: { code: "42P01" } });
    auth(client);
    const response = await postActivity(request("POST", { subject: "X" }));
    expect(response.status).toBe(503);
    expect((await response.json()).notApplied).toBe(true);
    const pgrst = makeClient(seed(), { insertError: PGRST205("crm_activities") });
    auth(pgrst.client);
    expect((await postActivity(request("POST", { subject: "X" }))).status).toBe(503);
  });
});

describe("tags API (slice 4)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("GET returns only the owner's tags with assignment counts", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const body = await (await getTags()).json();
    expect(body.tags.map((t) => [t.name, t.contactCount, t.companyCount, t.assignmentCount]))
      .toEqual([["CPA network", 1, 1, 2], ["Referral source", 1, 0, 1]]);
  });

  it("POST creates a tag; duplicate name (any case) is a plain-words 409", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const ok = await postTag(request("POST", { name: "Classroom", color: "#16a34a" }));
    expect(ok.status).toBe(200);
    expect((await ok.json()).message).toBe("Saved tag Classroom.");
    const dupe = await postTag(request("POST", { name: "cpa NETWORK" }));
    expect(dupe.status).toBe(409);
    expect((await dupe.json()).error).toContain("already exists");
    expect(state.crm_tags).toHaveLength(4);
    expect((await postTag(request("POST", { name: " " }))).status).toBe(400);
    expect((await postTag(request("POST", { name: "X", color: "blue" }))).status).toBe(400);
  });

  it("PATCH renames own tag, 409s on collision, 404s on another owner's", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const ok = await patchTag(request("PATCH", { name: "CPA circle" }),
      { params: Promise.resolve({ tagId: "tg_a" }) });
    expect(ok.status).toBe(200);
    expect(state.crm_tags[0].name).toBe("CPA circle");
    const collide = await patchTag(request("PATCH", { name: "referral source" }),
      { params: Promise.resolve({ tagId: "tg_a" }) });
    expect(collide.status).toBe(409);
    const missing = await patchTag(request("PATCH", { name: "X" }),
      { params: Promise.resolve({ tagId: "tg_x" }) });
    expect(missing.status).toBe(404);
  });

  it("DELETE states assignment counts and removes only assignments", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await deleteTag(request("DELETE"),
      { params: Promise.resolve({ tagId: "tg_a" }) });
    expect(response.status).toBe(200);
    expect((await response.json()).message).toBe(
      "Deleted tag CPA network. It was removed from 1 contact and 1 company; they were kept.");
    expect(state.crm_tag_links.map((l) => l.id)).toEqual(["tl_3"]);
    expect(state.crm_contacts).toHaveLength(3);
    expect(state.crm_companies).toHaveLength(2);
  });

  it("returns 503 not-applied when the tags table is missing", async () => {
    const { client } = makeClient(seed(), { missingTables: ["crm_tags", "crm_tag_links"] });
    auth(client);
    expect((await getTags()).status).toBe(503);
    expect((await postTag(request("POST", { name: "X" }))).status).toBe(503);
    const pgrst = makeClient(seed(), {
      missingTables: ["crm_tags", "crm_tag_links"],
      missingTableError: PGRST205("crm_tags"),
    });
    auth(pgrst.client);
    expect((await getTags()).status).toBe(503);
    expect((await postTag(request("POST", { name: "X" }))).status).toBe(503);
  });

  it("contacts/companies carry tags and filter by tagId server-side", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const contacts = await (await getContacts(request("GET"))).json();
    expect(contacts.contacts.find((c) => c.id === "ct_a").tags.map((t) => t.name))
      .toEqual(["CPA network", "Referral source"]);
    const filtered = await (await getContacts(request("GET", undefined, "?tagId=tg_b"))).json();
    expect(filtered.contacts.map((c) => c.id)).toEqual(["ct_a"]);
    const companies = await (await getCompanies(request("GET", undefined, "?tagId=tg_a"))).json();
    expect(companies.companies.map((c) => c.id)).toEqual(["co_a"]);
    const none = await (await getCompanies(request("GET", undefined, "?tagId=tg_b"))).json();
    expect(none.companies).toEqual([]);
  });

  it("tagIds on contact/company save assign and unassign (replace set)", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const created = await postContact(request("POST", {
      firstName: "Pat", tagIds: ["tg_b"],
    }));
    expect(created.status).toBe(200);
    const pat = state.crm_contacts.find((c) => c.first_name === "Pat");
    expect(state.crm_tag_links.filter((l) => l.contact_id === pat.id)
      .map((l) => l.tag_id)).toEqual(["tg_b"]);
    // Replace: Jane keeps only tg_b, tg_a assignment goes.
    const patched = await patchContact(request("PATCH", { tagIds: ["tg_b"] }),
      { params: Promise.resolve({ contactId: "ct_a" }) });
    expect(patched.status).toBe(200);
    expect(state.crm_tag_links.filter((l) => l.contact_id === "ct_a")
      .map((l) => l.tag_id)).toEqual(["tg_b"]);
    // Empty set unassigns all; company side too.
    await patchCompany(request("PATCH", { tagIds: [] }),
      { params: Promise.resolve({ companyId: "co_a" }) });
    expect(state.crm_tag_links.filter((l) => l.company_id === "co_a")).toEqual([]);
    // Unknown / other-owner tag refused, assignments unchanged.
    const bad = await patchContact(request("PATCH", { tagIds: ["tg_x"] }),
      { params: Promise.resolve({ contactId: "ct_a" }) });
    expect(bad.status).toBe(400);
    expect(state.crm_tag_links.filter((l) => l.contact_id === "ct_a")).toHaveLength(1);
  });

  it("unknown tag on POST creates nothing; retry makes exactly one record (#898)", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const badContact = await postContact(request("POST", {
      firstName: "Pat", email: "pat@example.com", tagIds: ["tg_nope"],
    }));
    expect(badContact.status).toBe(400);
    expect(state.crm_contacts.some((c) => c.first_name === "Pat")).toBe(false);
    const badCompany = await postCompany(request("POST", {
      name: "Pat Co", tagIds: ["tg_x"],
    }));
    expect(badCompany.status).toBe(400);
    expect(state.crm_companies.some((c) => c.name === "Pat Co")).toBe(false);
    const retry = await postContact(request("POST", {
      firstName: "Pat", email: "pat@example.com", tagIds: ["tg_b"],
    }));
    expect(retry.status).toBe(200);
    expect(state.crm_contacts.filter((c) => c.email === "pat@example.com"))
      .toHaveLength(1);
  });

  it("unknown tag on PATCH leaves record fields and tag set unchanged (#898)", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const bad = await patchContact(request("PATCH", {
      firstName: "Janet", tagIds: ["tg_nope"],
    }), { params: Promise.resolve({ contactId: "ct_a" }) });
    expect(bad.status).toBe(400);
    expect(state.crm_contacts.find((c) => c.id === "ct_a").first_name).toBe("Jane");
    expect(state.crm_tag_links.filter((l) => l.contact_id === "ct_a")
      .map((l) => l.tag_id).sort()).toEqual(["tg_a", "tg_b"]);
    const badCompany = await patchCompany(request("PATCH", {
      name: "Renamed LLC", tagIds: [],
    }), { params: Promise.resolve({ companyId: "co_missing" }) });
    expect(badCompany.status).toBe(404);
    expect(state.crm_companies.find((c) => c.id === "co_a").name)
      .toBe("Acme CPA Group");
  });

  it("lists still load with empty tags before slice 4 is applied", async () => {
    const { client } = makeClient(seed(),
      { missingTables: ["crm_tags", "crm_tag_links"] });
    auth(client);
    const body = await (await getContacts(request("GET"))).json();
    expect(body.contacts[0].tags).toEqual([]);
    // Saving with no tags still works; assigning a tag 503s plainly.
    const plain = await postContact(request("POST", { firstName: "Pat", tagIds: [] }));
    expect(plain.status).toBe(200);
    const tagged = await postContact(request("POST", { firstName: "Kim", tagIds: ["tg_a"] }));
    expect(tagged.status).toBe(503);
  });
});

describe("linkage API (slice 4)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("link options list only the workspace's Rental records + cost names", async () => {
    const { client } = makeClient(seed());
    auth(client);
    const body = await (await getLinkOptions()).json();
    expect(body.tenants).toEqual([
      { id: "tn_a", name: "Sam Tenant", email: "sam@example.com" }]);
    expect(body.vendors).toEqual([{ id: "vd_a", name: "Bayou Plumbing" }]);
    expect(body.contractors).toEqual([{ id: "kr_a", name: "BuildCo" }]);
    expect(body.costCompanyNames).toEqual(["Acme CPA Group"]);
  });

  it("contact links to tenant/vendor/contractor, names join, clear works", async () => {
    const seeded = seed();
    seeded.contacts[0].rental_tenant_id = "tn_a";
    const { client, state } = makeClient(seeded);
    auth(client);
    const body = await (await getContacts(request("GET"))).json();
    expect(body.contacts.find((c) => c.id === "ct_a").rentalTenantName)
      .toBe("Sam Tenant");
    const linked = await patchContact(request("PATCH", {
      rentalVendorId: "vd_a", rentalContractorId: "kr_a",
    }), { params: Promise.resolve({ contactId: "ct_a" }) });
    expect(linked.status).toBe(200);
    expect(state.crm_contacts[0]).toMatchObject({
      rental_vendor_id: "vd_a", rental_contractor_id: "kr_a",
    });
    const cleared = await patchContact(request("PATCH", { rentalTenantId: null }),
      { params: Promise.resolve({ contactId: "ct_a" }) });
    expect(cleared.status).toBe(200);
    expect(state.crm_contacts[0].rental_tenant_id).toBeNull();
  });

  it("refuses linking to another workspace's tenant or an unknown vendor", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const cross = await patchContact(request("PATCH", { rentalTenantId: "tn_x" }),
      { params: Promise.resolve({ contactId: "ct_a" }) });
    expect(cross.status).toBe(400);
    expect((await cross.json()).error).toContain("Rental tenant was not found");
    const unknown = await postCompany(request("POST", {
      name: "X", rentalVendorId: "vd_missing",
    }));
    expect(unknown.status).toBe(400);
    expect(state.crm_companies).toHaveLength(2);
  });

  it("company cost-company name saves and clears; vendor link names join", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const ok = await patchCompany(request("PATCH", {
      rentalVendorId: "vd_a", costCompanyName: "Acme CPA Group",
    }), { params: Promise.resolve({ companyId: "co_a" }) });
    expect(ok.status).toBe(200);
    const body = await (await getCompanies(request("GET"))).json();
    expect(body.companies[0]).toMatchObject({
      rentalVendorName: "Bayou Plumbing", cost_company_name: "Acme CPA Group",
    });
    await patchCompany(request("PATCH", { costCompanyName: "" }),
      { params: Promise.resolve({ companyId: "co_a" }) });
    expect(state.crm_companies[0].cost_company_name).toBeNull();
  });

  it("pre-slice-4 database: plain saves work, real links 503 (no silent drop)", async () => {
    const { client, state } = makeClient(seed(), { missingLinkageColumns: true });
    auth(client);
    const plain = await postContact(request("POST", {
      firstName: "Pat", rentalTenantId: null,
    }));
    expect(plain.status).toBe(200);
    expect(state.crm_contacts.find((c) => c.first_name === "Pat"))
      .not.toHaveProperty("rental_tenant_id");
    const linked = await postContact(request("POST", {
      firstName: "Kim", rentalTenantId: "tn_a",
    }));
    expect(linked.status).toBe(503);
    expect(state.crm_contacts.find((c) => c.first_name === "Kim")).toBeUndefined();
  });
});

describe("PostgREST missing-schema codes (PGRST205/PGRST204 regression)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("contacts/companies/link-options degrade when cost_rate_tables is missing (PGRST205)", async () => {
    // Production shape Dec 25: CRM applied, Cost not applied, so
    // fetchLinkOptions' cost_rate_tables query answers PGRST205. Lists
    // must still load (cost names simply empty), never 500.
    const { client } = makeClient(seed(), {
      missingTables: ["cost_rate_tables"],
      missingTableError: PGRST205("cost_rate_tables"),
    });
    auth(client);
    const contacts = await getContacts(request("GET"));
    expect(contacts.status).toBe(200);
    expect((await contacts.json()).contacts).toHaveLength(2);
    const companies = await getCompanies(request("GET"));
    expect(companies.status).toBe(200);
    expect((await companies.json()).companies).toHaveLength(1);
    const options = await getLinkOptions();
    expect(options.status).toBe(200);
    const body = await options.json();
    expect(body.costCompanyNames).toEqual([]);
    expect(body.tenants).toHaveLength(1);
  });

  it("contacts GET 503s (not 500) when crm_contacts itself is missing (PGRST205)", async () => {
    const { client } = makeClient(seed(), {
      missingTables: ["crm_contacts"],
      missingTableError: PGRST205("crm_contacts"),
    });
    auth(client);
    const response = await getContacts(request("GET"));
    expect(response.status).toBe(503);
    expect((await response.json()).notApplied).toBe(true);
  });

  it("pre-slice-4 linkage columns as PGRST204: plain saves work, real links 503", async () => {
    const { client, state } = makeClient(seed(), {
      missingLinkageColumns: true, missingColumnError: PGRST204,
    });
    auth(client);
    const plain = await postContact(request("POST", {
      firstName: "Pat", rentalTenantId: null,
    }));
    expect(plain.status).toBe(200);
    const patched = await patchContact(request("PATCH", {
      title: "CPA", rentalTenantId: null,
    }), { params: Promise.resolve({ contactId: "ct_a" }) });
    expect(patched.status).toBe(200);
    expect(state.crm_contacts[0].title).toBe("CPA");
    const linked = await postContact(request("POST", {
      firstName: "Kim", rentalTenantId: "tn_a",
    }));
    expect(linked.status).toBe(503);
    expect(state.crm_contacts.find((c) => c.first_name === "Kim")).toBeUndefined();
  });
});

function importRequest(fields, csv, fileName = "contacts.csv") {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  form.set("file", new File([csv], fileName, { type: "text/csv" }));
  return new Request("https://test/api/forge/crm/import", {
    method: "POST", body: form,
  });
}

const CONTACT_CSV = [
  "First Name,Last Name,Email,Company,Tags",
  "Jane,Doe,jane@acmecpa.com,Acme CPA Group,CPA network",
  "Sam,Roe,sam@newfirm.com,New Firm LLC,Classroom",
  "Pat,Lee,not-an-email,Acme CPA Group,",
].join("\n");
const CONTACT_MAP = JSON.stringify({
  firstName: "First Name", lastName: "Last Name", email: "Email",
  company: "Company", tags: "Tags",
});

describe("CSV import API (slice 4)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("inspect returns headers, suggested mapping, samples; writes nothing", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await previewImport(
      importRequest({ target: "contacts" }, CONTACT_CSV));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.inspect).toBe(true);
    expect(body.headers).toContain("First Name");
    expect(body.suggestedColumnMap).toMatchObject({
      firstName: "First Name", email: "Email", company: "Company",
    });
    expect(body.rowCount).toBe(3);
    expect(state.crm_contacts).toHaveLength(3);
    expect(state.crm_import_batches).toHaveLength(0);
  });

  it("preview validates rows, names companies/tags to create; writes nothing", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const body = await (await previewImport(importRequest(
      { target: "contacts", columnMap: CONTACT_MAP }, CONTACT_CSV))).json();
    expect(body.counts).toEqual({
      rowCount: 3, importable: 2, errors: 1, duplicates: 0, warnings: 0,
    });
    expect(body.companiesToCreate).toEqual(["New Firm LLC"]);
    expect(body.tagsToCreate).toEqual(["Classroom"]);
    expect(body.rows[2].errors.join(" ")).toContain("email");
    expect(state.crm_contacts).toHaveLength(3);
    expect(state.crm_companies).toHaveLength(2);
  });

  it("confirm imports partial, creates company+tag, assigns, audits; re-import skips", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await confirmImport(importRequest(
      { target: "contacts", columnMap: CONTACT_MAP }, CONTACT_CSV));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.message).toBe(
      "Imported 2 contacts; created 1 company; created 1 tag; skipped 1 row with errors.");
    const sam = state.crm_contacts.find((c) => c.email === "sam@newfirm.com");
    const newFirm = state.crm_companies.find((c) => c.name === "New Firm LLC");
    expect(sam.company_id).toBe(newFirm.id);
    expect(sam.import_row_fingerprint).toBeTruthy();
    const classroom = state.crm_tags.find((t) => t.name === "Classroom");
    expect(state.crm_tag_links.some(
      (l) => l.tag_id === classroom.id && l.contact_id === sam.id)).toBe(true);
    expect(state.crm_import_batches).toHaveLength(1);
    expect(state.crm_import_batches[0]).toMatchObject({
      target: "contacts", row_count: 3, imported_count: 2,
      error_count: 1, duplicate_count: 0, companies_created: 1,
    });

    // Same file again: good rows are duplicates now, error row still errors.
    const again = await confirmImport(importRequest(
      { target: "contacts", columnMap: CONTACT_MAP }, CONTACT_CSV));
    expect(again.status).toBe(400);
    expect((await again.json()).error).toContain("no row");
    expect(state.crm_contacts.filter((c) => c.email === "sam@newfirm.com"))
      .toHaveLength(1);
    expect(state.crm_import_batches).toHaveLength(1);
  });

  it("allOrNothing refuses the whole file on any row error", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const response = await confirmImport(importRequest(
      { target: "contacts", columnMap: CONTACT_MAP, allOrNothing: "true" },
      CONTACT_CSV));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("Nothing was imported");
    expect(state.crm_contacts).toHaveLength(3);
    expect(state.crm_import_batches).toHaveLength(0);
  });

  it("companies import with kind labels; identical rows in one file both post", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const csv = "Company,Type,City\nTwin Firm,Vendor,Beaumont\nTwin Firm,Vendor,Beaumont\n";
    const map = JSON.stringify({ name: "Company", kind: "Type", city: "City" });
    const response = await confirmImport(
      importRequest({ target: "companies", columnMap: map }, csv, "companies.csv"));
    expect(response.status).toBe(200);
    expect((await response.json()).message).toBe("Imported 2 companies.");
    expect(state.crm_companies.filter((c) => c.name === "Twin Firm")).toHaveLength(2);
  });

  it("refuses non-CSV, unmapped required field, and bad target (negative controls)", async () => {
    const { client } = makeClient(seed());
    auth(client);
    expect((await previewImport(importRequest(
      { target: "contacts" }, CONTACT_CSV, "contacts.xlsx"))).status).toBe(400);
    expect((await previewImport(importRequest(
      { target: "contacts", columnMap: JSON.stringify({ email: "Email" }) },
      CONTACT_CSV))).status).toBe(400);
    expect((await previewImport(importRequest(
      { target: "deals" }, CONTACT_CSV))).status).toBe(400);
    expect((await confirmImport(importRequest(
      { target: "contacts" }, CONTACT_CSV))).status).toBe(400);
  });

  it("saved mappings: save, reuse on preview, edit, delete keeps history", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    const saved = await postMapping(request("POST", {
      name: "Address book", target: "contacts",
      columnMap: JSON.parse(CONTACT_MAP), defaults: { relationship: "prospect" },
    }));
    expect(saved.status).toBe(200);
    const mappingId = (await saved.json()).mappingId;
    const dupe = await postMapping(request("POST", {
      name: "address BOOK", target: "contacts", columnMap: {},
    }));
    expect(dupe.status).toBe(409);
    // Same name for the other target is fine.
    expect((await postMapping(request("POST", {
      name: "Address book", target: "companies", columnMap: {},
    }))).status).toBe(200);

    const preview = await (await previewImport(importRequest(
      { target: "contacts", mappingId }, CONTACT_CSV))).json();
    expect(preview.counts.importable).toBe(2);
    const confirmed = await confirmImport(importRequest(
      { target: "contacts", mappingId }, CONTACT_CSV));
    expect(confirmed.status).toBe(200);
    expect(state.crm_contacts.find((c) => c.email === "sam@newfirm.com").relationship)
      .toBe("prospect");
    expect(state.crm_import_batches[0]).toMatchObject({
      mapping_id: mappingId, mapping_name: "Address book",
    });

    const listed = await (await getMappings(
      request("GET", undefined, "?target=contacts"))).json();
    expect(listed.mappings.map((m) => m.name)).toEqual(["Address book"]);
    const renamed = await patchMapping(request("PATCH", { name: "Contacts export" }),
      { params: Promise.resolve({ mappingId }) });
    expect(renamed.status).toBe(200);
    const deleted = await deleteMapping(request("DELETE"),
      { params: Promise.resolve({ mappingId }) });
    expect(deleted.status).toBe(200);
    expect(state.crm_import_batches[0].mapping_id).toBeNull();
    expect(state.crm_import_batches[0].mapping_name).toBe("Address book");
  });

  it("import history lists batches; deleting a record keeps imported rows + guard", async () => {
    const { client, state } = makeClient(seed());
    auth(client);
    await confirmImport(importRequest(
      { target: "contacts", columnMap: CONTACT_MAP }, CONTACT_CSV));
    const history = await (await getBatches()).json();
    expect(history.batches).toHaveLength(1);
    const batchId = history.batches[0].id;
    const deleted = await deleteBatch(request("DELETE"),
      { params: Promise.resolve({ batchId }) });
    expect(deleted.status).toBe(200);
    expect((await deleted.json()).message).toContain("2 imported contacts were kept");
    const sam = state.crm_contacts.find((c) => c.email === "sam@newfirm.com");
    expect(sam.import_batch_id).toBeNull();
    expect(sam.import_row_fingerprint).toBeTruthy();
    // Duplicate guard survives history deletion.
    const preview = await (await previewImport(importRequest(
      { target: "contacts", columnMap: CONTACT_MAP }, CONTACT_CSV))).json();
    expect(preview.counts.duplicates).toBe(2);
  });

  it("import 503s plainly before slice 4 is applied", async () => {
    const { client } = makeClient(seed(),
      { missingTables: ["crm_tags", "crm_import_batches", "crm_import_mappings"] });
    auth(client);
    expect((await previewImport(importRequest(
      { target: "contacts", columnMap: CONTACT_MAP }, CONTACT_CSV))).status).toBe(503);
    expect((await getMappings(request("GET"))).status).toBe(503);
    expect((await getBatches()).status).toBe(503);
  });
});
