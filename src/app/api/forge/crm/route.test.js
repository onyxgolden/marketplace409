import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({
  createAuthenticatedForgeApplication: vi.fn(),
}));
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { GET as getCompanies, POST as postCompany } from "./companies/route";
import { PATCH as patchCompany, DELETE as deleteCompany } from "./companies/[companyId]/route";
import { GET as getContacts, POST as postContact } from "./contacts/route";
import { PATCH as patchContact, DELETE as deleteContact } from "./contacts/[contactId]/route";

// In-memory table double honoring the filters the routes actually use
// (eq on owner_id/id/company_id, order, maybeSingle) across both tables, so
// a route that forgot the owner filter would visibly leak the other
// owner's rows here. Company delete simulates the FK SET NULL.
function makeClient({ companies = [], contacts = [] } = {}, { insertError = null } = {}) {
  const state = {
    crm_companies: companies.map((row) => ({ ...row })),
    crm_contacts: contacts.map((row) => ({ ...row })),
    inserted: null,
  };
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
        const rows = matched();
        if (op === "update") {
          if (!rows.length) return { data: null, error: null };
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
          }
          return { data: rows[0], error: null };
        }
        return { data: rows[0] || null, error: null };
      }),
      then: (resolve, reject) => {
        let result;
        if (op === "insert") {
          if (insertError) result = { data: null, error: insertError };
          else {
            state.inserted = { table, payload };
            state[table].push({ ...payload });
            result = { data: null, error: null };
          }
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
  companies: [
    { owner_id: OWNER, id: "co_a", name: "Acme CPA Group", kind: "cpa_firm" },
    { owner_id: "someone_else", id: "co_x", name: "Not Yours LLC", kind: "other" },
  ],
  contacts: [
    { owner_id: OWNER, id: "ct_a", first_name: "Jane", last_name: "Doe", company_id: "co_a", relationship: "cpa" },
    { owner_id: OWNER, id: "ct_b", first_name: "Sam", last_name: null, company_id: null, relationship: "tenant" },
    { owner_id: "someone_else", id: "ct_x", first_name: "Eve", last_name: "Else", company_id: "co_x", relationship: "other" },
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
