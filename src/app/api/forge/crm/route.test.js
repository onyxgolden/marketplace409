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

// In-memory table double honoring the filters the routes actually use
// (eq on owner_id/id/company_id, order, maybeSingle) across both tables, so
// a route that forgot the owner filter would visibly leak the other
// owner's rows here. Company delete simulates the FK SET NULL.
function makeClient(
  { companies = [], contacts = [], deals = [], activities = [] } = {},
  { insertError = null } = {},
) {
  const state = {
    crm_companies: companies.map((row) => ({ ...row })),
    crm_contacts: contacts.map((row) => ({ ...row })),
    crm_deals: deals.map((row) => ({ ...row })),
    crm_activities: activities.map((row) => ({ ...row })),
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
  });
});
