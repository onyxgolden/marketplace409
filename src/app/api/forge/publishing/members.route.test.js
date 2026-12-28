import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({
  createAuthenticatedForgeApplication: vi.fn(),
}));
vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(),
}));
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { createClient } from "@supabase/supabase-js";
import { GET as getMembers, POST as postMember } from "./members/route";
import { PATCH as patchMember, DELETE as deleteMember } from "./members/[memberId]/route";
import { POST as previewImport } from "./members/import/preview/route";
import { POST as confirmImport } from "./members/import/route";
import { POST as join } from "../../blog/join/route";

// In-memory table double honoring eq/select/maybeSingle/insert/update/
// delete, with simulated unique constraints (member email per owner,
// CRM link, import fingerprint), so a route that forgot the owner
// filter would visibly leak the other owner's rows here.
function makeClient(seed = {}, { missingTables = [], missingError = { code: "42P01" } } = {}) {
  const state = {
    publishing_members: [], publishing_member_import_batches: [],
    crm_contacts: [],
  };
  for (const [table, rows] of Object.entries(seed)) {
    state[table] = rows.map((row) => ({ ...row }));
  }
  function uniqueViolation(table, rows) {
    if (table !== "publishing_members") return false;
    const existing = state[table];
    for (const row of rows) {
      const clash = (predicate) => existing.some(
        (other) => other.owner_id === row.owner_id && other.id !== row.id && predicate(other));
      if (clash((o) => o.email.toLowerCase() === row.email.toLowerCase())) return true;
      if (row.crm_contact_id && clash((o) => o.crm_contact_id === row.crm_contact_id)) return true;
      if (row.import_row_fingerprint
        && clash((o) => o.import_row_fingerprint === row.import_row_fingerprint)) return true;
    }
    return false;
  }
  function from(table) {
    const filters = [];
    let op = "select";
    let payload = null;
    const matches = (row) => filters.every(([field, value]) => row[field] === value);
    const missing = () => (missingTables.includes(table) ? missingError : null);
    const builder = {
      select() { return builder; },
      eq(field, value) { filters.push([field, value]); return builder; },
      insert(rows) { op = "insert"; payload = Array.isArray(rows) ? rows : [rows]; return builder; },
      update(patch) { op = "update"; payload = patch; return builder; },
      delete() { op = "delete"; return builder; },
      async maybeSingle() {
        const error = missing();
        if (error) return { data: null, error };
        if (op === "update") {
          const row = state[table].find(matches);
          if (!row) return { data: null, error: null };
          const merged = { ...row, ...payload };
          if (uniqueViolation(table, [merged])) return { data: null, error: { code: "23505" } };
          Object.assign(row, payload);
          return { data: { ...row }, error: null };
        }
        if (op === "delete") {
          const index = state[table].findIndex(matches);
          if (index < 0) return { data: null, error: null };
          const [removed] = state[table].splice(index, 1);
          return { data: removed, error: null };
        }
        const row = state[table].find(matches);
        return { data: row ? { ...row } : null, error: null };
      },
      then(resolve) {
        const error = missing();
        if (error) return resolve({ data: null, error });
        if (op === "insert") {
          if (uniqueViolation(table, payload)) {
            return resolve({ data: null, error: { code: "23505" } });
          }
          state[table].push(...payload.map((row) => ({ ...row })));
          return resolve({ data: null, error: null });
        }
        if (op === "delete") {
          state[table] = state[table].filter((row) => !matches(row));
          return resolve({ data: null, error: null });
        }
        return resolve({
          data: state[table].filter(matches).map((row) => ({ ...row })),
          error: null,
        });
      },
    };
    return builder;
  }
  return { from, state };
}

const OWNER = "owner-1";
function auth(client) {
  createAuthenticatedForgeApplication.mockResolvedValue({
    supabaseClient: client, effectiveOwnerId: OWNER,
  });
}
const req = (body) => ({ json: async () => body });
const params = (value) => ({ params: Promise.resolve(value) });

const seedMember = {
  owner_id: OWNER, id: "m1", email: "member@example.com", name: "Member Person",
  status: "free", source: "manual", notes: null, crm_contact_id: "c1",
  subscribed_at: "2026-12-20T00:00:00Z", unsubscribed_at: null,
  suppressed_at: null, suppression_reason: null, import_batch_id: null,
};
const seedContact = {
  owner_id: OWNER, id: "c1", first_name: "Member", last_name: "Person",
  email: "member@example.com",
};

function importRequest(csv, columnMap) {
  const form = new FormData();
  form.append("file", new File([csv], "members.csv", { type: "text/csv" }));
  if (columnMap) form.append("columnMap", JSON.stringify(columnMap));
  return { formData: async () => form };
}
const CSV = "Email,Name\nnew@example.com,New Person\nmember@example.com,Already\nbad-email,Bad\n";
const MAP = { email: "Email", name: "Name" };

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  delete process.env.FORGE_PUBLISHING_SIGNUP_ENABLED;
  delete process.env.FORGE_PUBLISHING_OWNER_ID;
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

describe("members CRUD", () => {
  it("lists only own members with counts, state, and CRM name", async () => {
    const client = makeClient({
      publishing_members: [
        seedMember,
        { ...seedMember, id: "m2", owner_id: "other", email: "x@example.com" },
      ],
      crm_contacts: [seedContact],
    });
    auth(client);
    const body = await (await getMembers()).json();
    expect(body.members).toHaveLength(1);
    expect(body.members[0].crm_contact_name).toBe("Member Person");
    expect(body.members[0].state_label).toBe("Free member");
    expect(body.counts).toMatchObject({ total: 1, free: 1, crmLinked: 1 });
    expect(body.crmContacts).toHaveLength(1);
  });

  it("creates normalized, refuses duplicate email and unknown CRM contact", async () => {
    const client = makeClient({
      publishing_members: [{ ...seedMember, crm_contact_id: null }],
      crm_contacts: [seedContact],
    });
    auth(client);
    let response = await postMember(req({ email: "New@Example.com", name: "New" }));
    expect(response.status).toBe(200);
    expect(client.state.publishing_members[1].email).toBe("new@example.com");
    response = await postMember(req({ email: "MEMBER@example.com" }));
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/already a member/);
    response = await postMember(req({ email: "a@b.co", crmContactId: "nope" }));
    expect(response.status).toBe(400);
    response = await postMember(req({ email: "paid@example.com", status: "paid" }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/Paid status comes from a Stripe subscription/);
  });

  it("PATCH edits incl. unsubscribe/suppression; DELETE states kept counts", async () => {
    const client = makeClient({
      publishing_members: [{ ...seedMember, import_batch_id: "b1" }],
      crm_contacts: [seedContact],
    });
    auth(client);
    let body = await (await patchMember(
      req({ suppressionReason: "Hard bounce" }), params({ memberId: "m1" }))).json();
    expect(body.message).toMatch(/Saved member Member Person/);
    expect(client.state.publishing_members[0].suppressed_at).toBeTruthy();
    await patchMember(req({ suppressionReason: "" }), params({ memberId: "m1" }));
    expect(client.state.publishing_members[0].suppressed_at).toBeNull();
    body = await (await deleteMember(req({}), params({ memberId: "m1" }))).json();
    expect(body.message).toMatch(
      /Deleted member Member Person \(member@example\.com\)\. 1 CRM contact link was removed; the CRM contact was kept; the import record was kept\./);
    expect(client.state.crm_contacts).toHaveLength(1);
    expect((await deleteMember(req({}), params({ memberId: "m1" }))).status).toBe(404);
  });

  it("CRM table missing degrades link names, members still load", async () => {
    const client = makeClient(
      { publishing_members: [seedMember] },
      { missingTables: ["crm_contacts"], missingError: { code: "PGRST205" } });
    auth(client);
    const response = await getMembers();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.crmUnavailable).toBe(true);
    expect(body.members[0].crm_contact_name).toBeNull();
  });
});

describe("CSV member import inspect -> preview -> confirm", () => {
  it("inspect suggests mapping; preview counts; confirm imports once, re-import skips", async () => {
    const client = makeClient({ publishing_members: [{ ...seedMember, crm_contact_id: null }] });
    auth(client);
    let body = await (await previewImport(importRequest(CSV))).json();
    expect(body.inspect).toBe(true);
    expect(body.suggestedColumnMap).toEqual(MAP);
    expect(body.rowCount).toBe(3);

    body = await (await previewImport(importRequest(CSV, MAP))).json();
    expect(body.counts).toEqual({
      rowCount: 3, importable: 1, errors: 1, duplicates: 1, warnings: 1,
    });
    expect(client.state.publishing_members).toHaveLength(1); // preview writes nothing

    const confirm = await confirmImport(importRequest(CSV, MAP));
    body = await confirm.json();
    expect(confirm.status).toBe(200);
    expect(body.message).toMatch(/Imported 1 member; skipped 1 duplicate row; skipped 1 row with errors\./);
    expect(client.state.publishing_members).toHaveLength(2);
    expect(client.state.publishing_member_import_batches).toHaveLength(1);
    const imported = client.state.publishing_members[1];
    expect(imported.source).toBe("import");
    expect(imported.import_row_fingerprint).toBeTruthy();

    // Same file again: fingerprint + email dedupe, nothing new posts.
    const again = await confirmImport(importRequest(CSV, MAP));
    expect(again.status).toBe(400);
    expect(client.state.publishing_members).toHaveLength(2);
  });

  it("confirm without mapping refused in plain words", async () => {
    const client = makeClient({});
    auth(client);
    const response = await confirmImport(importRequest(CSV));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/Map the file columns/);
  });
});

// Dec 25 lesson: both missing-table/column error families degrade to
// the plain-words 503, never a 500.
describe("pre-migration degradation (both error families)", () => {
  const shapes = [
    ["42P01", { code: "42P01", message: 'relation "publishing_members" does not exist' }],
    ["PGRST205", { code: "PGRST205", message: "Could not find the table 'public.publishing_members' in the schema cache" }],
    ["42703", { code: "42703", message: 'column "email" does not exist' }],
    ["PGRST204", { code: "PGRST204", message: "Could not find the 'email' column of 'publishing_members' in the schema cache" }],
  ];
  for (const [label, missingError] of shapes) {
    it(`${label} -> 503 notApplied on list, create, import preview`, async () => {
      const client = makeClient({}, {
        missingTables: ["publishing_members", "publishing_member_import_batches"],
        missingError,
      });
      auth(client);
      const list = await getMembers();
      expect(list.status).toBe(503);
      expect((await list.json()).notApplied).toBe(true);
      expect((await postMember(req({ email: "a@b.co" }))).status).toBe(503);
      expect((await previewImport(importRequest(CSV, MAP))).status).toBe(503);
      expect((await confirmImport(importRequest(CSV, MAP))).status).toBe(503);
    });
  }
});

describe("signup/join gate", () => {
  const joinReq = (body, ip = "203.0.113.7") => ({
    json: async () => body,
    headers: { get: (name) => (name === "x-real-ip" ? ip : null) },
  });
  function gateOn() {
    process.env.FORGE_PUBLISHING_SIGNUP_ENABLED = "true";
    process.env.FORGE_PUBLISHING_OWNER_ID = OWNER;
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
  }

  it("gate OFF / unpinned / no service key all 404 plain, no DB touch", async () => {
    expect((await join(joinReq({ email: "a@b.co" }))).status).toBe(404);
    process.env.FORGE_PUBLISHING_SIGNUP_ENABLED = "true";
    const response = await join(joinReq({ email: "a@b.co" }));
    expect(response.status).toBe(404);
    expect((await response.json()).error).toBe("Signups are not open.");
    gateOn();
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    expect((await join(joinReq({ email: "a@b.co" }))).status).toBe(404);
    expect(createClient).not.toHaveBeenCalled();
  });

  it("gate ON: honeypot pretends success, bad email/no consent 400, signup RPC called once", async () => {
    gateOn();
    const rpc = vi.fn(async () => ({
      data: { created: true, rate_limited: false }, error: null,
    }));
    createClient.mockReturnValue({ rpc });
    let response = await join(joinReq({ email: "bot@example.com", website: "spam" }));
    expect(response.status).toBe(200);
    expect(rpc).not.toHaveBeenCalled();
    response = await join(joinReq({ email: "nope", consent: true }));
    expect(response.status).toBe(400);
    // #914: no explicit consent = no signup, no RPC call.
    response = await join(joinReq({ email: "new@example.com", name: "New" }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/agree to member email/);
    expect(rpc).not.toHaveBeenCalled();
    response = await join(joinReq({
      email: "New@Example.com", name: "New", consent: true,
    }));
    expect(response.status).toBe(200);
    const message = (await response.json()).message;
    expect(message).toMatch(/you're on the list/);
    // Verification clarity: joining verifies nothing, sends no email.
    expect(message).toMatch(/does not verify your inbox/);
    expect(message).toMatch(/no email has been sent/);
    expect(rpc).toHaveBeenCalledTimes(1);
    const [fn, args] = rpc.mock.calls[0];
    expect(fn).toBe("publishing_member_signup");
    expect(args).toMatchObject({
      p_owner_id: OWNER, p_email: "new@example.com", p_name: "New",
    });
    // Rate-limit key is a sha256 hash, never the raw address.
    expect(args.p_ip_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(args.p_ip_hash).not.toContain("203.0.113.7");
  });

  it("rate-limited signup answers plain 429 with Retry-After", async () => {
    gateOn();
    createClient.mockReturnValue({
      rpc: vi.fn(async () => ({
        data: { created: false, rate_limited: true }, error: null,
      })),
    });
    const response = await join(joinReq({ email: "a@b.co", consent: true }));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("3600");
    expect((await response.json()).error).toMatch(/Too many signup attempts/);
  });

  it("migration not applied -> plain 503, not 500", async () => {
    gateOn();
    createClient.mockReturnValue({
      rpc: vi.fn(async () => ({ data: null, error: { code: "PGRST202" } })),
    });
    const response = await join(joinReq({ email: "a@b.co", consent: true }));
    expect(response.status).toBe(503);
    expect((await response.json()).error).toMatch(/not available yet/);
  });
});
