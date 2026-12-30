import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadProgrammerAuthorization: vi.fn(),
  readProposals: vi.fn(),
  applyProposalAction: vi.fn(),
  findingContentRevision: vi.fn(() => "rev-abc"),
  rpc: vi.fn(),
}));
vi.mock("@/lib/supabase/loadProgrammerAuthorization", () => ({ loadProgrammerAuthorization: mocks.loadProgrammerAuthorization }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: mocks.rpc }) }));
vi.mock("../../../../../../../scripts/ui-improvement-manager/finding-engine/proposalStore.mjs", () => ({
  readProposals: mocks.readProposals, applyProposalAction: mocks.applyProposalAction,
  findingContentRevision: mocks.findingContentRevision,
  ProposalStoreError: class ProposalStoreError extends Error {
    constructor(reasonCode, detail) { super(detail); this.name = "ProposalStoreError"; this.reasonCode = reasonCode; }
  },
}));

import { GET, POST } from "./route";
import { ProposalStoreError } from "../../../../../../../scripts/ui-improvement-manager/finding-engine/proposalStore.mjs";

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
  const originalLocalOnly = process.env.UI_IMPROVEMENT_MANAGER_LOCAL_ONLY;
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.VERCEL;
    delete process.env.UI_IMPROVEMENT_MANAGER_LOCAL_ONLY;
  });
  afterEach(() => {
    process.env.VERCEL = originalVercel;
    process.env.UI_IMPROVEMENT_MANAGER_LOCAL_ONLY = originalLocalOnly;
  });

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

  it("GET never infers a missing schema from an RPC error off Vercel -- no silent local fallback (fix979)", async () => {
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    mocks.readProposals.mockReturnValue({ schemaVersion: "1.0", findings: [finding] });
    for (const error of [
      MISSING_SCHEMA,
      { code: "42883", message: "function public.forge_ui_proposals_list() does not exist" },
      { code: "42P01", message: 'relation "public.forge_ui_improvement_proposals" does not exist' },
      { code: "XX000", message: "something does not exist" },
    ]) {
      mocks.rpc.mockResolvedValue({ data: null, error });
      const response = await GET();
      expect(response.status).toBe(500);
    }
    expect(mocks.readProposals).not.toHaveBeenCalled();
  });

  it("GET uses the local manifest only in explicit local-only mode, without calling the RPC", async () => {
    process.env.UI_IMPROVEMENT_MANAGER_LOCAL_ONLY = "1";
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    mocks.readProposals.mockReturnValue({ schemaVersion: "1.0", findings: [finding] });
    const response = await GET();
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.source).toBe("local");
    expect(body.findings).toEqual([{ ...finding, contentRevision: "rev-abc" }]);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("local-only mode is ignored on Vercel -- the RPC path still fails closed there", async () => {
    process.env.VERCEL = "1";
    process.env.UI_IMPROVEMENT_MANAGER_LOCAL_ONLY = "1";
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    mocks.rpc.mockResolvedValue({ data: null, error: MISSING_SCHEMA });
    const response = await GET();
    expect(response.status).toBe(500);
    expect(mocks.readProposals).not.toHaveBeenCalled();
  });

  it("GET maps a programmer refusal (42501) to a sanitized 403 and never falls back, whatever the message says (fix979)", async () => {
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    mocks.readProposals.mockReturnValue({ schemaVersion: "1.0", findings: [finding] });
    for (const message of [
      "Programmer authorization is required.",
      // The exact mixed code/message shape that used to take the
      // substring fallback and report local success.
      "role required by authorization does not exist",
      "Could not find the function in the schema cache",
    ]) {
      mocks.rpc.mockResolvedValue({ data: null, error: { code: "42501", message } });
      const response = await GET();
      const body = await response.json();
      expect(response.status).toBe(403);
      expect(body.error).toBe("Programmer authorization is required.");
    }
    expect(mocks.readProposals).not.toHaveBeenCalled();
  });

  it("GET fails closed when the RPC returns a non-array payload", async () => {
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    mocks.rpc.mockResolvedValue({ data: { findingId: "finding_1" }, error: null });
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
    const response = await POST(jsonRequest({ findingId: "finding_1", action: "reject", expectedRevision: "rev-abc" }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.source).toBe("supabase");
    expect(body.finding.status).toBe("rejected");
    expect(mocks.rpc).toHaveBeenCalledWith("forge_ui_proposal_apply_action", {
      p_finding_id: "finding_1", p_action: "reject", p_expected_revision: "rev-abc",
    });
    expect(mocks.applyProposalAction).not.toHaveBeenCalled();
  });

  it("POST refuses an unauthorized caller before any RPC or local write", async () => {
    mocks.loadProgrammerAuthorization.mockResolvedValue({ ok: true, authorized: false, user: null });
    const response = await POST(jsonRequest({ findingId: "finding_1", action: "reject", expectedRevision: "rev-abc" }));
    expect(response.status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.applyProposalAction).not.toHaveBeenCalled();
  });

  it("POST requires findingId, action, and expectedRevision (fix980)", async () => {
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    for (const body of [{}, { findingId: "finding_1", action: "reject" },
      { findingId: "finding_1", action: "reject", expectedRevision: "" },
      { findingId: "finding_1", action: "reject", expectedRevision: 42 }]) {
      const response = await POST(jsonRequest(body));
      expect(response.status).toBe(400);
    }
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.applyProposalAction).not.toHaveBeenCalled();
  });

  it("POST maps a stale-revision refusal (40001) to 409 with the refresh message (fix980)", async () => {
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    mocks.rpc.mockResolvedValue({ data: null, error: {
      code: "40001",
      message: "This proposal changed since you loaded it. Refresh and review the current version before deciding.",
    } });
    const response = await POST(jsonRequest({ findingId: "finding_1", action: "approve_preview", expectedRevision: "rev-stale" }));
    const body = await response.json();
    expect(response.status).toBe(409);
    expect(body.error).toMatch(/changed since you loaded it/);
    expect(mocks.applyProposalAction).not.toHaveBeenCalled();
  });

  it("POST maps the RPC unknown-finding refusal to 404 and unknown action to 400", async () => {
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    mocks.rpc.mockResolvedValue({ data: null, error: { code: "P0002", message: 'No finding with id "nope".' } });
    expect((await POST(jsonRequest({ findingId: "nope", action: "reject", expectedRevision: "rev-abc" }))).status).toBe(404);
    mocks.rpc.mockResolvedValue({ data: null, error: { code: "22023", message: 'Unknown review action "new".' } });
    expect((await POST(jsonRequest({ findingId: "finding_1", action: "new", expectedRevision: "rev-abc" }))).status).toBe(400);
    expect(mocks.applyProposalAction).not.toHaveBeenCalled();
  });

  it("POST writes the local store only in explicit local-only mode, fixed dir only, no RPC call", async () => {
    process.env.UI_IMPROVEMENT_MANAGER_LOCAL_ONLY = "1";
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    mocks.applyProposalAction.mockReturnValue({ ...finding, status: "rejected" });
    const response = await POST(jsonRequest({
      findingId: "finding_1", action: "reject", expectedRevision: "rev-abc", evidenceDir: "/tmp/attacker-controlled",
    }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.source).toBe("local");
    expect(mocks.rpc).not.toHaveBeenCalled();
    const [evidenceDirArg] = mocks.applyProposalAction.mock.calls[0];
    expect(evidenceDirArg).not.toContain("attacker-controlled");
    expect(evidenceDirArg).toContain("ui-improvement-manager");
  });

  it("POST maps 42501 to a sanitized 403 and never writes locally, whatever the message says (fix979)", async () => {
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    for (const message of [
      "Programmer authorization is required.",
      "role required by authorization does not exist",
    ]) {
      mocks.rpc.mockResolvedValue({ data: null, error: { code: "42501", message } });
      const response = await POST(jsonRequest({ findingId: "finding_1", action: "reject", expectedRevision: "rev-abc" }));
      const body = await response.json();
      expect(response.status).toBe(403);
      expect(body.error).toBe("Programmer authorization is required.");
    }
    expect(mocks.applyProposalAction).not.toHaveBeenCalled();
  });

  it("POST never infers a missing schema from an RPC error off Vercel (fix979)", async () => {
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    for (const error of [
      MISSING_SCHEMA,
      { code: "42883", message: "function does not exist" },
      { code: "XX000", message: "could not find the function" },
    ]) {
      mocks.rpc.mockResolvedValue({ data: null, error });
      const response = await POST(jsonRequest({ findingId: "finding_1", action: "reject", expectedRevision: "rev-abc" }));
      expect(response.status).toBe(500);
    }
    expect(mocks.applyProposalAction).not.toHaveBeenCalled();
  });

  it("treats findingId as an opaque lookup key, never a filesystem path", async () => {
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    mocks.rpc.mockResolvedValue({ data: null, error: { code: "P0002", message: "No finding with that id." } });
    const traversal = "../../../../../../etc/passwd";
    const response = await POST(jsonRequest({ findingId: traversal, action: "reject", expectedRevision: "rev-abc" }));
    expect(response.status).toBe(404);
    expect(mocks.rpc.mock.calls[0][1].p_finding_id).toBe(traversal);
  });
  it("POST maps a local manifest-lock refusal to 409 so the panel can retry (fix981 residual)", async () => {
    process.env.UI_IMPROVEMENT_MANAGER_LOCAL_ONLY = "1";
    mocks.loadProgrammerAuthorization.mockResolvedValue(AUTHORIZED);
    mocks.applyProposalAction.mockImplementation(() => {
      throw new ProposalStoreError("manifest_locked", "The findings manifest is locked by another local writer.");
    });
    const response = await POST(jsonRequest({ findingId: "finding_1", action: "reject", expectedRevision: "rev-abc" }));
    expect(response.status).toBe(409);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

});
