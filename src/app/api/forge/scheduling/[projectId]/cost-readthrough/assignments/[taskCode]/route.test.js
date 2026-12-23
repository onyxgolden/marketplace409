import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({ createAuthenticatedForgeApplication: vi.fn() }));
vi.mock("../../../../scheduleProjectAssembly", () => ({ resolveOwnedBlock: vi.fn() }));
vi.mock("@/application/scheduling/schedulingCostReadThrough", () => ({
  assignBlockToPackage: vi.fn(),
  unassignBlock: vi.fn(),
}));

import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { resolveOwnedBlock } from "../../../../scheduleProjectAssembly";
import { assignBlockToPackage, unassignBlock } from "@/application/scheduling/schedulingCostReadThrough";
import { DELETE, PUT } from "./route";

const params = Promise.resolve({ projectId: "p1", taskCode: "A1010" });
const OWNER = "user_1";

function jsonRequest(body) {
  return new Request("https://test", { method: "PUT", body: JSON.stringify(body) });
}

describe("PUT /api/forge/scheduling/[projectId]/cost-readthrough/assignments/[taskCode]", () => {
  beforeEach(() => vi.clearAllMocks());

  it("links the activity to the given work package", async () => {
    createAuthenticatedForgeApplication.mockResolvedValue({ effectiveOwnerId: OWNER, supabaseClient: {} });
    resolveOwnedBlock.mockResolvedValue({ id: "block_1" });
    assignBlockToPackage.mockResolvedValue({ ok: true, assignment: { id: "a1", blockId: "block_1", workPackageId: "pkg_1" } });

    const response = await PUT(jsonRequest({ workPackageId: "pkg_1" }), { params });
    expect(response.status).toBe(200);
    expect(assignBlockToPackage).toHaveBeenCalledWith({}, { ownerId: OWNER, blockId: "block_1", workPackageId: "pkg_1" });
  });

  it("400s when no work package is given", async () => {
    createAuthenticatedForgeApplication.mockResolvedValue({ effectiveOwnerId: OWNER, supabaseClient: {} });
    const response = await PUT(jsonRequest({}), { params });
    expect(response.status).toBe(400);
    expect(resolveOwnedBlock).not.toHaveBeenCalled();
  });

  it("404s when the activity does not belong to the owner", async () => {
    createAuthenticatedForgeApplication.mockResolvedValue({ effectiveOwnerId: OWNER, supabaseClient: {} });
    resolveOwnedBlock.mockResolvedValue(null);
    const response = await PUT(jsonRequest({ workPackageId: "pkg_1" }), { params });
    expect(response.status).toBe(404);
    expect(assignBlockToPackage).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/forge/scheduling/[projectId]/cost-readthrough/assignments/[taskCode]", () => {
  beforeEach(() => vi.clearAllMocks());

  it("unlinks the activity", async () => {
    createAuthenticatedForgeApplication.mockResolvedValue({ effectiveOwnerId: OWNER, supabaseClient: {} });
    resolveOwnedBlock.mockResolvedValue({ id: "block_1" });
    unassignBlock.mockResolvedValue({ ok: true });

    const response = await DELETE(new Request("https://test"), { params });
    expect(response.status).toBe(200);
    expect(unassignBlock).toHaveBeenCalledWith({}, { ownerId: OWNER, blockId: "block_1" });
  });
});
