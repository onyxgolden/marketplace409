import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({
  createAuthenticatedForgeApplication: vi.fn(),
}));
vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(),
}));
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { createClient } from "@supabase/supabase-js";
import { GET as getNewsletter, POST as postNewsletter } from "./newsletter/route";
import { POST as dispatch } from "./newsletter/[sendId]/dispatch/route";
import { DELETE as deleteSend } from "./newsletter/[sendId]/route";
import { POST as postTemplate } from "./newsletter/templates/route";
import {
  PATCH as patchTemplate, DELETE as deleteTemplate,
} from "./newsletter/templates/[templateId]/route";
import { POST as retryDelivery } from "./newsletter/deliveries/[deliveryId]/retry/route";
import { DELETE as deleteDelivery } from "./newsletter/deliveries/[deliveryId]/route";
import { GET as unsubscribeGet, POST as unsubscribePost } from "../../blog/unsubscribe/route";

function makeClient(seed = {}, { missingTables = [], missingError = { code: "PGRST205" } } = {}) {
  const state = {
    publishing_posts: [], publishing_members: [],
    publishing_newsletter_templates: [], publishing_newsletter_sends: [],
    publishing_newsletter_deliveries: [], rental_email_settings: [],
  };
  for (const [table, rows] of Object.entries(seed)) {
    state[table] = rows.map((row) => ({ ...row }));
  }
  function from(table) {
    const predicates = [];
    let op = "select";
    let payload = null;
    let returning = false;
    const matches = (row) => predicates.every((fn) => fn(row));
    const missing = () => (missingTables.includes(table) ? missingError : null);
    const builder = {
      select() { if (op === "update") returning = true; return builder; },
      eq(field, value) { predicates.push((row) => row[field] === value); return builder; },
      in(field, values) { predicates.push((row) => values.includes(row[field])); return builder; },
      is(field, value) { predicates.push((row) => (row[field] ?? null) === value); return builder; },
      or(expr) {
        const parts = expr.split(",").map((part) => {
          const [field, operator, ...rest] = part.split(".");
          const value = rest.join(".").replace(/^"|"$/g, "");
          return (row) => {
            if (operator === "is") return (row[field] ?? null) === null;
            if (operator === "lt") return row[field] != null && String(row[field]) < value;
            if (operator === "eq") return String(row[field]) === value;
            throw new Error(`fake or(): unsupported ${part}`);
          };
        });
        predicates.push((row) => parts.some((fn) => fn(row)));
        return builder;
      },
      insert(rows) { op = "insert"; payload = Array.isArray(rows) ? rows : [rows]; return builder; },
      update(patch) { op = "update"; payload = patch; return builder; },
      delete() { op = "delete"; return builder; },
      then(resolve) {
        const error = missing();
        if (error) return resolve({ data: null, error });
        if (op === "insert") {
          state[table].push(...payload.map((row) => ({ ...row })));
          return resolve({ data: null, error: null });
        }
        if (op === "update") {
          const matched = state[table].filter(matches);
          for (const row of matched) Object.assign(row, payload);
          return resolve({
            data: returning ? matched.map((row) => ({ ...row })) : null,
            error: null,
          });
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
const POST = {
  owner_id: OWNER, id: "p1", kind: "post", title: "Hello", slug: "hello",
  excerpt: "Intro", status: "published", visibility: "public",
  published_at: "2026-12-26T12:00:00Z",
};
const member = (id, extra = {}) => ({
  owner_id: OWNER, id, email: `${id}@example.com`, name: id,
  status: "free", unsubscribed_at: null, suppressed_at: null,
  suppression_reason: null, ...extra,
});
function auth(client) {
  createAuthenticatedForgeApplication.mockResolvedValue({
    supabaseClient: client, effectiveOwnerId: OWNER,
  });
}
const req = (body) => ({ json: async () => body });
const params = (value) => ({ params: Promise.resolve(value) });

beforeEach(() => {
  delete process.env.FORGE_PUBLISHING_EMAIL_ENABLED;
});
afterEach(() => {
  delete process.env.FORGE_PUBLISHING_EMAIL_ENABLED;
  vi.clearAllMocks();
});

describe("newsletter routes (gate OFF default)", () => {
  it("GET reports gate off, recipient counts, and strips unsubscribe tokens", async () => {
    const client = makeClient({
      publishing_members: [member("a"), member("b", { unsubscribed_at: "2026-12-01T00:00:00Z" })],
      publishing_newsletter_deliveries: [{
        owner_id: OWNER, id: "d1", send_id: "s1", member_id: "a",
        email: "a@example.com", status: "queued", attempts: 0,
        unsubscribe_token: "secret-token", unsubscribe_token_hash: "hash",
        queued_at: "2026-12-26T12:00:00Z",
      }],
    });
    auth(client);
    const response = await getNewsletter();
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.emailGateEnabled).toBe(false);
    expect(body.recipientCounts).toEqual({ eligible: 1, excluded: 1 });
    expect(body.deliveries[0].unsubscribe_token).toBeUndefined();
    expect(body.deliveries[0].unsubscribe_token_hash).toBeUndefined();
    expect(body.builtInTemplate.name).toBe("Built-in default");
  });

  it("POST queues honestly with the gate off — nothing delivered", async () => {
    const client = makeClient({
      publishing_posts: [POST],
      publishing_members: [member("a"), member("b", { suppressed_at: "2026-12-01T00:00:00Z", suppression_reason: "bounced" })],
    });
    auth(client);
    const response = await postNewsletter(req({ postId: "p1" }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.gateOff).toBe(true);
    expect(body.message).toMatch(/Queued "Hello" for 1 member \(1 suppressed\)/);
    expect(body.message).toMatch(/nothing was sent/);
    const rows = client.state.publishing_newsletter_deliveries;
    expect(rows.filter((row) => row.status === "queued")).toHaveLength(1);
    expect(rows.filter((row) => row.status === "delivered")).toHaveLength(0);
  });

  it("re-sending the same post needs explicit confirmation (409)", async () => {
    const client = makeClient({
      publishing_posts: [POST], publishing_members: [member("a")],
    });
    auth(client);
    await postNewsletter(req({ postId: "p1" }));
    const second = await postNewsletter(req({ postId: "p1" }));
    expect(second.status).toBe(409);
    expect((await second.json()).needsConfirmResend).toBe(true);
    const confirmed = await postNewsletter(
      req({ postId: "p1", confirmResend: true }));
    expect(confirmed.status).toBe(200);
    expect(client.state.publishing_newsletter_sends).toHaveLength(2);
  });

  it("dispatch and retry refuse plainly with the gate off", async () => {
    const client = makeClient({
      publishing_posts: [POST], publishing_members: [member("a")],
    });
    auth(client);
    const queued = await (await postNewsletter(req({ postId: "p1" }))).json();
    const dispatched = await dispatch(req({}), params({ sendId: queued.sendId }));
    const dispatchBody = await dispatched.json();
    expect(dispatchBody.gateOff).toBe(true);
    expect(dispatchBody.message).toMatch(/not turned on yet/);
    const deliveryId = client.state.publishing_newsletter_deliveries[0].id;
    const retried = await retryDelivery(req({}), params({ deliveryId }));
    expect((await retried.json()).gateOff).toBe(true);
    expect(client.state.publishing_newsletter_deliveries[0].status).toBe("queued");
  });

  it("missing migration degrades to plain-words 503 (PGRST205 and 42P01)", async () => {
    for (const code of ["PGRST205", "42P01"]) {
      const client = makeClient({}, {
        missingTables: ["publishing_newsletter_templates"],
        missingError: { code },
      });
      auth(client);
      const response = await getNewsletter();
      expect(response.status).toBe(503);
      expect((await response.json()).notApplied).toBe(true);
    }
  });

  it("delete send and delete log row state what was kept", async () => {
    const client = makeClient({
      publishing_posts: [POST], publishing_members: [member("a")],
    });
    auth(client);
    const queued = await (await postNewsletter(req({ postId: "p1" }))).json();
    const deliveryId = client.state.publishing_newsletter_deliveries[0].id;
    const deletedRow = await deleteDelivery(req({}), params({ deliveryId }));
    expect((await deletedRow.json()).message).toMatch(/member was kept/);
    const deletedSend = await deleteSend(req({}), params({ sendId: queued.sendId }));
    expect((await deletedSend.json()).message)
      .toMatch(/post and members were kept/);
    expect(client.state.publishing_newsletter_sends).toHaveLength(0);
  });
});

describe("template routes", () => {
  it("create, set default (clears the old one), edit, delete", async () => {
    const client = makeClient({});
    auth(client);
    const first = await (await postTemplate(req({
      name: "One", subject: "S", body: "B", isDefault: true,
    }))).json();
    const second = await (await postTemplate(req({
      name: "Two", subject: "S2", body: "B2",
      physicalAddress: "1 Main St", isDefault: true,
    }))).json();
    const rows = client.state.publishing_newsletter_templates;
    expect(rows.find((row) => row.id === first.templateId).is_default).toBe(false);
    expect(rows.find((row) => row.id === second.templateId).is_default).toBe(true);
    const patched = await patchTemplate(
      req({ physicalAddress: "2 Oak Ave" }),
      params({ templateId: second.templateId }));
    expect(patched.status).toBe(200);
    expect(rows.find((row) => row.id === second.templateId).physical_address)
      .toBe("2 Oak Ave");
    const deleted = await deleteTemplate(
      req({}), params({ templateId: second.templateId }));
    expect((await deleted.json()).message).toMatch(/built-in default/);
  });

  it("invalid template input is a plain-words 400", async () => {
    auth(makeClient({}));
    const response = await postTemplate(req({ name: "x" }));
    expect(response.status).toBe(400);
  });
});

describe("unsubscribe endpoint", () => {
  it("GET shows a confirm form and changes nothing", async () => {
    const response = await unsubscribeGet(
      { url: "https://example.com/api/blog/unsubscribe?token=abc123" });
    const html = await response.text();
    expect(html).toMatch(/Yes, unsubscribe me/);
    expect(createClient).not.toHaveBeenCalled();
  });

  it("POST answers identically for known and unknown tokens (no oracle)", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
    const rpc = vi.fn(async () => ({ error: null }));
    createClient.mockReturnValue({ rpc });
    const answers = [];
    for (const token of ["real-token", "bogus-token", ""]) {
      const response = await unsubscribePost({
        url: `https://example.com/api/blog/unsubscribe?token=${token}`,
        formData: async () => new FormData(),
      });
      answers.push(await response.text());
    }
    expect(answers[0]).toBe(answers[1]);
    expect(answers[1]).toBe(answers[2]);
    expect(answers[0]).toMatch(/You have been unsubscribed/);
    expect(rpc).toHaveBeenCalledTimes(3);
    expect(rpc.mock.calls[0][0]).toBe("publishing_newsletter_unsubscribe");
    // Only the hash crosses to the RPC, never the raw token.
    expect(rpc.mock.calls[0][1].p_token_hash).not.toContain("real-token");
    expect(rpc.mock.calls[0][1].p_token_hash).toHaveLength(64);
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  });
});
