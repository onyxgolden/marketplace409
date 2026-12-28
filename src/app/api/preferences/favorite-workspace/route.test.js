import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ createClient: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: mocks.createClient }));

import { GET, PATCH } from "./route";
import { WORKSPACES } from "@/lib/workspaces";

function chainable(result) {
  const builder = {
    select: () => builder,
    eq: () => builder,
    maybeSingle: () => Promise.resolve(result),
    upsert: () => Promise.resolve(result),
  };
  return builder;
}

function fakeSupabase({ user = { id: "user-1" }, authError = null, fromResult = { data: null, error: null } }) {
  return {
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user }, error: authError }) },
    from: vi.fn(() => chainable(fromResult)),
  };
}

function patchRequest(body) {
  return new Request("http://localhost/api/preferences/favorite-workspace", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("GET /api/preferences/favorite-workspace", () => {
  beforeEach(() => vi.clearAllMocks());

  it("requires authentication", async () => {
    mocks.createClient.mockResolvedValue(fakeSupabase({ user: null, authError: { message: "no session" } }));
    expect((await GET()).status).toBe(401);
  });

  it("returns null when no favorite has been set yet", async () => {
    mocks.createClient.mockResolvedValue(fakeSupabase({ fromResult: { data: null, error: null } }));
    const response = await GET();
    expect((await response.json()).favoriteWorkspaceId).toBeNull();
  });

  it("returns the saved favorite", async () => {
    mocks.createClient.mockResolvedValue(fakeSupabase({ fromResult: { data: { favorite_workspace_id: "forge" }, error: null } }));
    const response = await GET();
    expect((await response.json()).favoriteWorkspaceId).toBe("forge");
  });
});

describe("PATCH /api/preferences/favorite-workspace", () => {
  beforeEach(() => vi.clearAllMocks());

  it("requires authentication", async () => {
    mocks.createClient.mockResolvedValue(fakeSupabase({ user: null, authError: { message: "no session" } }));
    expect((await PATCH(patchRequest({ favoriteWorkspaceId: "forge" }))).status).toBe(401);
  });

  it("saves a valid workspace id", async () => {
    const supabase = fakeSupabase({});
    mocks.createClient.mockResolvedValue(supabase);
    const response = await PATCH(patchRequest({ favoriteWorkspaceId: "health" }));
    expect(response.status).toBe(200);
    expect((await response.json()).favoriteWorkspaceId).toBe("health");
  });

  it("rejects an unknown workspace id", async () => {
    mocks.createClient.mockResolvedValue(fakeSupabase({}));
    const response = await PATCH(patchRequest({ favoriteWorkspaceId: "not-a-real-workspace" }));
    expect(response.status).toBe(400);
  });

  it("allows clearing the favorite back to null", async () => {
    mocks.createClient.mockResolvedValue(fakeSupabase({}));
    const response = await PATCH(patchRequest({ favoriteWorkspaceId: null }));
    expect(response.status).toBe(200);
    expect((await response.json()).favoriteWorkspaceId).toBeNull();
  });

  // Every registered tile (plus the explicit health tile) must pass app
  // validation -- the #921/#924 regression was newer tiles reaching the DB.
  it.each([...WORKSPACES.map((workspace) => workspace.id), "health"])(
    "accepts registered favorite %s when the database allows it",
    async (favoriteWorkspaceId) => {
      mocks.createClient.mockResolvedValue(fakeSupabase({}));
      const response = await PATCH(patchRequest({ favoriteWorkspaceId }));
      expect(response.status).toBe(200);
      expect((await response.json()).favoriteWorkspaceId).toBe(favoriteWorkspaceId);
    },
  );

  it("refuses in plain words (409, not 500) when the widening migration is not applied yet", async () => {
    // What PostgREST returns when the pre-20261228130000 CHECK rejects a
    // newer registry id such as cost/crm/notifications.
    const checkViolation = {
      data: null,
      error: {
        code: "23514",
        message: 'new row for relation "user_workspace_preferences" violates check constraint "user_workspace_preferences_favorite_workspace_id_check"',
        details: "Failing row contains (user-1, cost, ...).",
      },
    };
    mocks.createClient.mockResolvedValue(fakeSupabase({ fromResult: checkViolation }));
    const response = await PATCH(patchRequest({ favoriteWorkspaceId: "cost" }));
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.code).toBe("favorite_workspace_not_yet_supported");
    expect(body.error).toContain("can't be saved yet");
    expect(body.error).toContain("current favorite is unchanged");
  });

  it("still returns 500 for other database errors", async () => {
    mocks.createClient.mockResolvedValue(fakeSupabase({ fromResult: { data: null, error: { code: "08006", message: "connection failure" } } }));
    const response = await PATCH(patchRequest({ favoriteWorkspaceId: "forge" }));
    expect(response.status).toBe(500);
  });

  it("does not dress an unrelated check violation up as the unapplied-migration refusal", async () => {
    mocks.createClient.mockResolvedValue(fakeSupabase({
      fromResult: { data: null, error: { code: "23514", message: 'violates check constraint "some_other_check"' } },
    }));
    const response = await PATCH(patchRequest({ favoriteWorkspaceId: "forge" }));
    expect(response.status).toBe(500);
  });
});
