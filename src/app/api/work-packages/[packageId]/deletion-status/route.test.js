import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../../_lib/auth.js", () => ({
  workAuth: vi.fn(),
  ok: (body, status = 200) => Response.json(body, { status }),
  fail: (result) => Response.json({
    error: result.error,
    ...(result.blockers ? { blockers: result.blockers } : {}),
  }, { status: result.httpStatus || 400 }),
  serverError: () => Response.json({ error: "Unable to complete the request." }, { status: 500 }),
}));
vi.mock("@/application/work-management/workPackages", () => ({
  getWorkPackageDeletionStatus: vi.fn(),
}));

import { workAuth } from "../../_lib/auth.js";
import { getWorkPackageDeletionStatus } from "@/application/work-management/workPackages";
import { GET } from "./route.js";

const SCOPE = { kind: "project", projectId: "forge_proj_9" };
const AUTH = { db: {}, ownerId: "owner_1", actor: "owner_1", scope: SCOPE, scopeError: null };
const params = (packageId = "forge_wp_1") => Promise.resolve({ packageId });
function request() {
  return new Request("https://test/api/work-packages/forge_wp_1/deletion-status?forgeProject=forge_proj_9");
}

beforeEach(() => {
  vi.clearAllMocks();
  workAuth.mockResolvedValue(AUTH);
});

describe("GET /api/work-packages/[packageId]/deletion-status (FR3)", () => {
  it("returns tombstone-confirmed deletion", async () => {
    const deletion = {
      package_id: "forge_wp_1", code: "WP-0007", title: "Turnover",
      prior_status: "draft", deleted_at: "2026-12-12T23:00:00Z",
    };
    getWorkPackageDeletionStatus.mockResolvedValue({
      ok: true, status: "deleted", deletion, message: null,
    });
    const response = await GET(request(), { params: params() });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toEqual({ status: "deleted", deletion, message: null });
    expect(getWorkPackageDeletionStatus).toHaveBeenCalledWith({}, {
      ownerId: "owner_1", actor: "owner_1", packageId: "forge_wp_1", scope: SCOPE,
    });
  });

  it("returns moved (not deleted) for a package that left the scope", async () => {
    getWorkPackageDeletionStatus.mockResolvedValue({
      ok: true, status: "moved", deletion: null,
      message: "We couldn't confirm whether the package was deleted. It still exists, now under a different project. Refresh the page to check before trying again.",
    });
    const response = await GET(request(), { params: params() });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.status).toBe("moved");
    expect(body.deletion).toBeNull();
  });

  it("returns present with non-definitive wording while a delete may be in flight", async () => {
    getWorkPackageDeletionStatus.mockResolvedValue({
      ok: true, status: "present", deletion: null,
      message: "We couldn't confirm whether the package was deleted. It's still here right now — a delete may still be finishing. Refresh the page to check before trying again.",
    });
    const response = await GET(request(), { params: params() });
    const body = await response.json();
    expect(body.status).toBe("present");
    expect(body.message).not.toContain("was not deleted");
  });

  it("maps the non-owner 404 through fail()", async () => {
    getWorkPackageDeletionStatus.mockResolvedValue({
      ok: false, httpStatus: 404, error: "Work package not found.",
    });
    const response = await GET(request(), { params: params() });
    expect(response.status).toBe(404);
  });

  it("fails on an invalid scope before calling the service", async () => {
    workAuth.mockResolvedValue({
      ...AUTH, scopeError: { ok: false, httpStatus: 404, error: "Project not found." },
    });
    const response = await GET(request(), { params: params() });
    expect(response.status).toBe(404);
    expect(getWorkPackageDeletionStatus).not.toHaveBeenCalled();
  });
});
