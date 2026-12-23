import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({ createAuthenticatedForgeApplication: vi.fn() }));
vi.mock("../../scheduleProjectAssembly", () => ({ loadProjectRelational: vi.fn() }));
vi.mock("@/application/scheduling/schedulingCostReadThrough", () => ({
  getProjectCostReadThrough: vi.fn(),
  listAssignablePackages: vi.fn(),
}));

import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { loadProjectRelational } from "../../scheduleProjectAssembly";
import { getProjectCostReadThrough, listAssignablePackages } from "@/application/scheduling/schedulingCostReadThrough";
import { GET } from "./route";

const params = Promise.resolve({ projectId: "p1" });
const OWNER = "user_1";

describe("GET /api/forge/scheduling/[projectId]/cost-readthrough", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns the rollup and the assignable package list together", async () => {
    createAuthenticatedForgeApplication.mockResolvedValue({ effectiveOwnerId: OWNER, supabaseClient: {} });
    loadProjectRelational.mockResolvedValue({
      project: { owner_id: OWNER, id: "p1" }, blocks: [], wbsNodes: [],
    });
    getProjectCostReadThrough.mockResolvedValue({ ok: true, notApplied: false, result: { projectTotalCents: 12345, byActivity: [], byWbsNode: [], monthlyCurve: [], incomplete: false } });
    listAssignablePackages.mockResolvedValue({ ok: true, packages: [{ id: "pkg_1", code: "WP-0001", title: "Foundation Package" }] });

    const response = await GET(new Request("https://test"), { params });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.rollup.projectTotalCents).toBe(12345);
    expect(body.assignablePackages).toEqual([{ id: "pkg_1", code: "WP-0001", title: "Foundation Package" }]);
    expect(body.notApplied).toBe(false);
  });

  it("404s a non-owner requesting cost data on the shared example project", async () => {
    createAuthenticatedForgeApplication.mockResolvedValue({ effectiveOwnerId: OWNER, supabaseClient: {} });
    loadProjectRelational.mockResolvedValue({ project: { owner_id: "example", id: "p1" }, blocks: [], wbsNodes: [] });

    const response = await GET(new Request("https://test"), { params });
    expect(response.status).toBe(404);
    expect(getProjectCostReadThrough).not.toHaveBeenCalled();
  });

  it("404s when the project doesn't exist", async () => {
    createAuthenticatedForgeApplication.mockResolvedValue({ effectiveOwnerId: OWNER, supabaseClient: {} });
    loadProjectRelational.mockResolvedValue({ project: null });

    const response = await GET(new Request("https://test"), { params });
    expect(response.status).toBe(404);
  });
});
