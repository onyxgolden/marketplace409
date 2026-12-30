import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadProgrammerAuthorization: vi.fn(),
  readProposals: vi.fn(),
  applyProposalAction: vi.fn(),
  rpc: vi.fn(),
}));
vi.mock("@/lib/supabase/loadProgrammerAuthorization", () => ({ loadProgrammerAuthorization: mocks.loadProgrammerAuthorization }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: mocks.rpc }) }));
vi.mock("../../../../../../../scripts/ui-improvement-manager/finding-engine/proposalStore.mjs", () => ({
  readProposals: mocks.readProposals, applyProposalAction: mocks.applyProposalAction,
  ProposalStoreError: class ProposalStoreError extends Error {
    constructor(reasonCode, detail) { super(detail); this.name = "ProposalStoreError"; this.reasonCode = reasonCode; }
  },
}));

import { GET, POST } from "./route";

const AUTHORIZED = { ok: true, authorized: true, user: { email: "jasonmorgan99@gmail.com" } };
const finding = { findingId: "finding_1", status: "new" };
const MISSING_SCHEMA = { code: "PGRST202", message: "Could not find the function public.forge_ui_proposals_list" };

function jsonRequest(body) {
  return new Request("http://localhost/api/forge/developer/ui-improvement-manager/proposals", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
}

describe("GET/POST /api/forge/developer/ui-improvement-manager/proposals (Supabase-backed)", () => {
  const originalVercel = process.env.VERCEL;
  beforeEach(() => { vi.clearAllMocks(); delete process.env.VERCEL; });
  afterEach(() => { process.env.VERCEL = originalVercel; });

  it("GET works on Vercel for an authorized programmer -- the phone path", async () => {
    process.env.VERCEL = "1";
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    mocks.rpc.mockResolvedValue({ data: [finding], error: null });
    const response = await GET();
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.source).toBe("supabase");
    expect(body.findings).toEqual([finding]);
    expect(mocks.rpc).toHaveBeenCalledWith("forge_ui_proposals_list");
    expect(mocks.readProposals).not.toHaveBeenCalled();
  });

  it("GET returns 403 for an authenticated but unauthorized caller, before any RPC", async () => {
    process.env.VERCEL = "1";
    mocks.loadProgrammerAuthorization.mockResolvedValue({ ok: true, authorized: false, user: null });
    const response = await GET();
    expect(response.status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("GET returns 500 when the authorization check itself failed", async () => {
    mocks.loadProgrammerAuthorization.mockResolvedValue({ ok: false, message: "auth check failed" });
    const response = await GET();
    expect(response.status).toBe(500);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("GET fails closed on Vercel when the schema is missing -- no local fallback there", async () => {
    process.env.VERCEL = "1";
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    mocks.rpc.mockResolvedValue({ data: null, error: MISSING_SCHEMA });
    const response = await GET();
    expect(response.status).toBe(500);
    expect(mocks.readProposals).not.toHaveBeenCalled();
  });

  it("GET falls back to the local manifest off Vercel only when the schema is missing", async () => {
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    mocks.rpc.mockResolvedValue({ data: null, error: MISSING_SCHEMA });
    mocks.readProposals.mockReturnValue({ schemaVersion: "1.0", findings: [finding] });
    const response = await GET();
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.source).toBe("local");
    expect(body.findings).toEqual([finding]);
  });

  it("GET never falls back locally on a programmer refusal (42501) -- it surfaces as an error", async () => {
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    mocks.rpc.mockResolvedValue({ data: null, error: { code: "42501", message: "Programmer authorization is required." } });
    const response = await GET();
    expect(response.status).toBe(500);
    expect(mocks.readProposals).not.toHaveBeenCalled();
  });

  it("GET returns an empty list when the table is empty (not the local manifest)", async () => {
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    mocks.rpc.mockResolvedValue({ data: [], error: null });
    const response = await GET();
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.findings).toEqual([]);
    expect(mocks.readProposals).not.toHaveBeenCalled();
  });

  it("POST applies the action through the RPC on Vercel and returns the updated finding", async () => {
    process.env.VERCEL = "1";
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    mocks.rpc.mockResolvedValue({ data: { ...finding, status: "rejected" }, error: null });
    const response = await POST(jsonRequest({ findingId: "finding_1", action: "reject" }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.source).toBe("supabase");
    expect(body.finding.status).toBe("rejected");
    expect(mocks.rpc).toHaveBeenCalledWith("forge_ui_proposal_apply_action", {
      p_finding_id: "finding_1", p_action: "reject",
    });
    expect(mocks.applyProposalAction).not.toHaveBeenCalled();
  });

  it("POST refuses an unauthorized caller before any RPC or local write", async () => {
    mocks.loadProgrammerAuthorization.mockResolvedValue({ ok: true, authorized: false, user: null });
    const response = await POST(jsonRequest({ findingId: "finding_1", action: "reject" }));
    expect(response.status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.applyProposalAction).not.toHaveBeenCalled();
  });

  it("POST requires findingId and action", async () => {
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    const response = await POST(jsonRequest({}));
    expect(response.status).toBe(400);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("POST maps the RPC unknown-finding refusal to 404 and unknown action to 400", async () => {
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    mocks.rpc.mockResolvedValue({ data: null, error: { code: "P0002", message: 'No finding with id "nope".' } });
    expect((await POST(jsonRequest({ findingId: "nope", action: "reject" }))).status).toBe(404);
    mocks.rpc.mockResolvedValue({ data: null, error: { code: "22023", message: 'Unknown review action "new".' } });
    expect((await POST(jsonRequest({ findingId: "finding_1", action: "new" }))).status).toBe(400);
    expect(mocks.applyProposalAction).not.toHaveBeenCalled();
  });

  it("POST falls back to the local store off Vercel only when the schema is missing, fixed dir only", async () => {
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    mocks.rpc.mockResolvedValue({ data: null, error: MISSING_SCHEMA });
    mocks.applyProposalAction.mockReturnValue({ ...finding, status: "rejected" });
    const response = await POST(jsonRequest({
      findingId: "finding_1", action: "reject", evidenceDir: "/tmp/attacker-controlled",
    }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.source).toBe("local");
    const [evidenceDirArg] = mocks.applyProposalAction.mock.calls[0];
    expect(evidenceDirArg).not.toContain("attacker-controlled");
    expect(evidenceDirArg).toContain("ui-improvement-manager");
  });

  it("treats findingId as an opaque lookup key, never a filesystem path", async () => {
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    mocks.rpc.mockResolvedValue({ data: null, error: { code: "P0002", message: "No finding with that id." } });
    const traversal = "../../../../../../etc/passwd";
    const response = await POST(jsonRequest({ findingId: traversal, action: "reject" }));
    expect(response.status).toBe(404);
    expect(mocks.rpc.mock.calls[0][1].p_finding_id).toBe(traversal);
  });
});
