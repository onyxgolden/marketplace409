/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { friendlySignOutError, signOutSafely } from "./signOutSafely.js";

const { clearDashboardCache } = vi.hoisted(() => ({ clearDashboardCache: vi.fn() }));
const { clearSWRCache } = vi.hoisted(() => ({ clearSWRCache: vi.fn() }));

// dashboardCache.js's own read/write/clear behavior (TTL, per-(actingUserId, canonicalWorkspaceId)
// isolation, schema versioning, IndexedDB fallback, whole-store clear) is verified once, directly,
// in dashboardCache.test.js -- this file only needs to prove signOutSafely calls the real
// clearDashboardCache export, in the right order relative to signOut(). jsdom has no real IndexedDB
// to observe end-to-end through, so mocking the export (rather than injecting a fake store
// signOutSafely has no way to accept anyway) is the accurate way to test this boundary.
vi.mock("@/app/forge/financial/dashboardCache.js", () => ({ clearDashboardCache }));
vi.mock("@/hooks/swrCache.js", () => ({ clearSWRCache }));

function fakeSupabase(signOutResult) {
  return { auth: { signOut: vi.fn().mockResolvedValue(signOutResult) } };
}

describe("signOutSafely", () => {
  let originalLocation;

  beforeEach(() => {
    clearDashboardCache.mockReset().mockResolvedValue(undefined);
    clearSWRCache.mockReset();
    originalLocation = window.location;
    delete window.location;
    window.location = { ...originalLocation, href: "" };
  });

  afterEach(() => {
    window.location = originalLocation;
  });

  it("on success: clears the WHOLE dashboard cache (every entry, not one key), then redirects", async () => {
    const supabase = fakeSupabase({ error: null });

    const result = await signOutSafely({ supabase, redirectTo: "/" });

    expect(result).toEqual({ success: true, error: null });
    // No identity argument -- clearDashboardCache() wipes the entire store on its own; see
    // dashboardCache.test.js for proof it actually does.
    expect(clearDashboardCache).toHaveBeenCalledWith();
    expect(window.location.href).toBe("/");
  });

  it("on success: clears the SWR data cache too, so the next user never hydrates the previous user's data", async () => {
    const supabase = fakeSupabase({ error: null });

    const result = await signOutSafely({ supabase, redirectTo: "/" });

    expect(result).toEqual({ success: true, error: null });
    expect(clearSWRCache).toHaveBeenCalledWith();
    expect(window.location.href).toBe("/");
  });

  it("on success: wipes retirement planner inputs for every identity plus legacy keys (#930/#931)", async () => {
    window.localStorage.clear();
    for (const base of [
      "forge:retirement-card:v1",
      "forge:retirement-irmaa:v1",
      "forge:retirement-roth:v1",
      "forge:retirement-expense-audit:v1",
    ]) {
      window.localStorage.setItem(base, "{}");
      window.localStorage.setItem(`${base}:user:user-a`, "{}");
      window.localStorage.setItem(`${base}:user:user-b`, "{}");
    }
    window.localStorage.setItem("theme", "dark");

    const result = await signOutSafely({ supabase: fakeSupabase({ error: null }), redirectTo: "/" });

    expect(result).toEqual({ success: true, error: null });
    expect(Object.keys(window.localStorage)).toEqual(["theme"]);
  });

  it("on failure: retirement inputs are NOT wiped for the still-signed-in user", async () => {
    window.localStorage.clear();
    window.localStorage.setItem("forge:retirement-irmaa:v1:user:user-a", "{}");

    const result = await signOutSafely({
      supabase: fakeSupabase({ error: { message: "network error" } }),
      redirectTo: "/",
    });

    expect(result.success).toBe(false);
    expect(window.localStorage.getItem("forge:retirement-irmaa:v1:user:user-a")).toBe("{}");
  });

  it("defaults redirectTo to '/' when not specified", async () => {
    const supabase = fakeSupabase({ error: null });
    await signOutSafely({ supabase });
    expect(window.location.href).toBe("/");
  });

  it("respects a custom redirectTo", async () => {
    const supabase = fakeSupabase({ error: null });
    await signOutSafely({ supabase, redirectTo: "/goodbye" });
    expect(window.location.href).toBe("/goodbye");
  });

  it("on failure: does NOT clear the dashboard cache and does NOT redirect", async () => {
    const supabase = fakeSupabase({ error: { message: "network error" } });

    const result = await signOutSafely({ supabase, redirectTo: "/" });

    expect(result).toEqual({ success: false, error: { message: "network error" } });
    // A failed sign-out must never wipe a still-legitimately-signed-in user's cached data.
    expect(clearDashboardCache).not.toHaveBeenCalled();
    expect(clearSWRCache).not.toHaveBeenCalled();
    expect(window.location.href).toBe("");
  });

  it("calls the provided supabase client's own auth.signOut(), not a global/default one", async () => {
    const supabase = fakeSupabase({ error: null });
    await signOutSafely({ supabase, redirectTo: "/" });
    expect(supabase.auth.signOut).toHaveBeenCalledOnce();
  });

  it("clears the cache only AFTER signOut() actually succeeds, never before", async () => {
    const supabase = fakeSupabase({ error: null });
    const callOrder = [];
    supabase.auth.signOut.mockImplementation(async () => { callOrder.push("signOut"); return { error: null }; });
    clearDashboardCache.mockImplementation(async () => { callOrder.push("clearDashboardCache"); });

    await signOutSafely({ supabase, redirectTo: "/" });

    expect(callOrder).toEqual(["signOut", "clearDashboardCache"]);
  });
});

describe("friendlySignOutError", () => {
  it("maps network failures to a connection message, not the raw error text", () => {
    expect(friendlySignOutError({ message: "Failed to fetch" })).toBe(
      "Couldn't reach the sign-in service. Check your connection and try again.",
    );
    expect(friendlySignOutError({ message: "Network request failed" })).toBe(
      "Couldn't reach the sign-in service. Check your connection and try again.",
    );
  });

  it("maps session problems to a session message", () => {
    expect(friendlySignOutError({ message: "session expired" })).toBe(
      "Your session couldn't be ended cleanly. Please try again.",
    );
  });

  it("falls back to a generic message for unknown errors, never an empty string", () => {
    expect(friendlySignOutError({ message: "something weird" })).toBe(
      "Sign-out didn't complete. Please try again.",
    );
    expect(friendlySignOutError(null)).toBe("Sign-out didn't complete. Please try again.");
    expect(friendlySignOutError(undefined)).toBe("Sign-out didn't complete. Please try again.");
  });
});
