// Gate-lift regression (Dec 25, 2026, Jason's word): Activities + WBS must render in
// production. Before the lift both pages called notFound() when VERCEL_ENV ===
// "production", so the P6-parity Activities screen 404'd on the live site even though
// slices 1-6 had merged. These tests run the real page modules with VERCEL_ENV set to
// production -- the exact condition that used to 404 -- and a signed-in user.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  user: { id: "owner-1" },
  notFound: vi.fn(() => { throw new Error("notFound() called"); }),
  redirect: vi.fn((path) => { throw new Error(`redirect:${path}`); }),
}));

vi.mock("next/navigation", () => ({ notFound: mocks.notFound, redirect: mocks.redirect }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: mocks.user } }) } }),
}));
vi.mock("@/components/forge/scheduling/ActivitiesPage", () => ({
  default: function ActivitiesPage() { return null; },
}));
vi.mock("@/components/forge/scheduling/WbsPage", () => ({
  default: function WbsPage() { return null; },
}));
vi.mock("@/components/forge/scheduling/SchedulingBoard", () => ({
  default: function SchedulingBoard() { return null; },
}));

import SchedulingActivitiesPage from "./activities/page";
import SchedulingWbsPage from "./wbs/page";
import SchedulingProjectPage from "./page";

describe("Scheduling Activities/WBS production gate lift", () => {
  beforeEach(() => {
    vi.stubEnv("VERCEL_ENV", "production");
    mocks.user = { id: "owner-1" };
    mocks.notFound.mockClear();
    mocks.redirect.mockClear();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("renders Activities in production instead of 404ing", async () => {
    const element = await SchedulingActivitiesPage({ params: Promise.resolve({ projectId: "p1" }) });
    expect(mocks.notFound).not.toHaveBeenCalled();
    expect(element.type.name).toBe("ActivitiesPage");
    expect(element.props.projectId).toBe("p1");
  });

  it("renders WBS in production instead of 404ing", async () => {
    const element = await SchedulingWbsPage({ params: Promise.resolve({ projectId: "p1" }) });
    expect(mocks.notFound).not.toHaveBeenCalled();
    expect(element.type.name).toBe("WbsPage");
    expect(element.props.projectId).toBe("p1");
  });

  it("board page passes no gate prop in production", async () => {
    const element = await SchedulingProjectPage({ params: Promise.resolve({ projectId: "p1" }) });
    expect(element.type.name).toBe("SchedulingBoard");
    expect(element.props).toEqual({ projectId: "p1" });
  });

  it("still sends signed-out visitors to /auth (gate lift is not auth lift)", async () => {
    mocks.user = null;
    await expect(
      SchedulingActivitiesPage({ params: Promise.resolve({ projectId: "p1" }) }),
    ).rejects.toThrow("redirect:/auth");
    await expect(
      SchedulingWbsPage({ params: Promise.resolve({ projectId: "p1" }) }),
    ).rejects.toThrow("redirect:/auth");
  });
});
