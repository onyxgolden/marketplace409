import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createAuthenticatedForgeApplication: vi.fn(),
  createPropertyValuesServiceClient: vi.fn(() => ({ kind: "service" })),
  requireRentalPermission: vi.fn(async () => ({ response: null, authorization: {} })),
  refreshProperty: vi.fn(),
  refreshAll: vi.fn(),
  setManualOverride: vi.fn(),
  clearManualOverride: vi.fn(),
  listEffective: vi.fn(),
}));

vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({
  createAuthenticatedForgeApplication: mocks.createAuthenticatedForgeApplication,
}));
vi.mock("@/lib/supabase/createPropertyValuesServiceClient", () => ({
  createPropertyValuesServiceClient: mocks.createPropertyValuesServiceClient,
}));
vi.mock("@/lib/rental/teamAuthorization", () => ({
  requireRentalPermission: mocks.requireRentalPermission,
}));
vi.mock("@/domains/property-values/propertyValueService", async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    createPropertyValueService: () => ({
      refreshProperty: mocks.refreshProperty,
      refreshAll: mocks.refreshAll,
      setManualOverride: mocks.setManualOverride,
      clearManualOverride: mocks.clearManualOverride,
      listEffective: mocks.listEffective,
    }),
  };
});

import { GET, POST } from "./route";

const ENV_KEYS = [
  "FORGE_RENTCAST_PROPERTY_VALUES_ENABLED",
  "RENTCAST_API_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_URL",
];

function post(body) {
  return new Request("http://localhost/api/property-values", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function configureGateOn() {
  process.env.FORGE_RENTCAST_PROPERTY_VALUES_ENABLED = "true";
  process.env.RENTCAST_API_KEY = "test-key";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-test-key";
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://db.test";
}

function authenticateAs(ownerId = "owner-1", userId = "actor-1") {
  mocks.createAuthenticatedForgeApplication.mockResolvedValue({
    supabaseClient: {},
    effectiveOwnerId: ownerId,
    user: { id: userId },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createPropertyValuesServiceClient.mockReturnValue({ kind: "service" });
  mocks.requireRentalPermission.mockResolvedValue({ response: null, authorization: {} });
  for (const key of ENV_KEYS) delete process.env[key];
});
afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});

describe("property-values route fail-closed config", () => {
  it("gate off: GET reports disabled, POST 404s, auth/DB never runs", async () => {
    const get = await GET();
    expect(get.status).toBe(200);
    const getBody = await get.json();
    expect(getBody).toMatchObject({ enabled: false, properties: [], values: [] });
    expect(getBody.total.totalCents).toBeNull();

    const res = await POST(post({ operation: "refresh", propertyId: "p1" }));
    expect(res.status).toBe(404);
    expect(mocks.createAuthenticatedForgeApplication).not.toHaveBeenCalled();
    expect(mocks.createPropertyValuesServiceClient).not.toHaveBeenCalled();
    expect(mocks.refreshProperty).not.toHaveBeenCalled();
  });

  it("flag on / key absent: GET disabled + POST 404 before auth, DB, quota, network", async () => {
    process.env.FORGE_RENTCAST_PROPERTY_VALUES_ENABLED = "true";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-test-key";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://db.test";
    // RENTCAST_API_KEY deliberately absent.
    const get = await GET();
    expect(get.status).toBe(200);
    await expect(get.json()).resolves.toMatchObject({ enabled: false });
    const res = await POST(post({ operation: "refresh", propertyId: "p1" }));
    expect(res.status).toBe(404);
    const manual = await POST(post({ operation: "set-override", propertyId: "p1", valueDollars: 100 }));
    expect(manual.status).toBe(404);
    expect(mocks.createAuthenticatedForgeApplication).not.toHaveBeenCalled();
    expect(mocks.listEffective).not.toHaveBeenCalled();
    expect(mocks.refreshProperty).not.toHaveBeenCalled();
    expect(mocks.setManualOverride).not.toHaveBeenCalled();
  });

  it("flag + key but no trusted service path: fails closed the same way", async () => {
    process.env.FORGE_RENTCAST_PROPERTY_VALUES_ENABLED = "true";
    process.env.RENTCAST_API_KEY = "test-key";
    const res = await POST(post({ operation: "refresh", propertyId: "p1" }));
    expect(res.status).toBe(404);
    expect(mocks.createAuthenticatedForgeApplication).not.toHaveBeenCalled();
  });
});

describe("property-values route authorization", () => {
  it("read-only staff (permission denied): 403, no service mutation", async () => {
    configureGateOn();
    authenticateAs("owner-1", "read-only-1");
    const { NextResponse } = await import("next/server");
    mocks.requireRentalPermission.mockResolvedValue({
      response: NextResponse.json({ error: "Missing permission" }, { status: 403 }),
      authorization: null,
    });
    for (const body of [
      { operation: "refresh", propertyId: "p1" },
      { operation: "refresh-all" },
      { operation: "set-override", propertyId: "p1", valueDollars: 100 },
      { operation: "clear-override", propertyId: "p1" },
    ]) {
      const res = await POST(post(body));
      expect(res.status).toBe(403);
    }
    expect(mocks.requireRentalPermission).toHaveBeenCalledWith(
      expect.objectContaining({ permission: "properties.manage" }),
    );
    expect(mocks.refreshProperty).not.toHaveBeenCalled();
    expect(mocks.refreshAll).not.toHaveBeenCalled();
    expect(mocks.setManualOverride).not.toHaveBeenCalled();
    expect(mocks.clearManualOverride).not.toHaveBeenCalled();
  });

  it("gate on: refresh uses authenticated effective owner + actor, not caller input", async () => {
    configureGateOn();
    authenticateAs();
    mocks.refreshProperty.mockResolvedValue({
      effective: { propertyId: "p1", valueCents: 25000000, source: "rentcast" },
      quotaRemaining: 49,
    });
    const res = await POST(post({
      operation: "refresh", propertyId: "p1", ownerId: "someone-else",
    }));
    expect(res.status).toBe(200);
    expect(mocks.refreshProperty).toHaveBeenCalledWith(
      "owner-1", "p1", null, { userId: "actor-1", canWrite: true },
    );
    await expect(res.json()).resolves.toMatchObject({ quotaRemaining: 49 });
  });

  it("refresh-all is roster-driven: caller property list is ignored", async () => {
    configureGateOn();
    authenticateAs();
    mocks.refreshAll.mockResolvedValue({
      updated: 2, skippedManual: 0, failed: 0, needsAddress: 0,
      quotaRemaining: 48, summary: "Updated 2 properties, 48 of 50 free requests left this month.",
    });
    const res = await POST(post({
      operation: "refresh-all",
      properties: [{ propertyId: "invented", address: "9 Evil St" }],
    }));
    expect(res.status).toBe(200);
    expect(mocks.refreshAll).toHaveBeenCalledWith(
      "owner-1", { userId: "actor-1", canWrite: true },
    );
  });

  it("GET returns roster rows + coverage total", async () => {
    configureGateOn();
    authenticateAs();
    mocks.listEffective.mockResolvedValue({
      properties: [
        { propertyId: "p1", name: "Main", value: { propertyId: "p1", valueCents: 100 } },
        { propertyId: "p2", name: "Pine", value: null },
      ],
      values: [{ propertyId: "p1", valueCents: 100 }],
      total: { totalCents: 100, valuedCount: 1, eligibleCount: 2, missingCount: 1, unknownRowCount: 0, complete: false },
      quotaRemaining: 49,
    });
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.properties).toHaveLength(2);
    expect(body.total).toMatchObject({ valuedCount: 1, eligibleCount: 2 });
    // The RentCast key never appears in any response.
    expect(JSON.stringify(body)).not.toContain("test-key");
  });
});

describe("property-values route amounts + copy", () => {
  it("malformed manual amounts reject with no service call; explicit zero passes", async () => {
    configureGateOn();
    authenticateAs();
    for (const valueDollars of [null, false, "", "   ", "$", "abc", -1]) {
      const res = await POST(post({ operation: "set-override", propertyId: "p1", valueDollars }));
      expect(res.status, `valueDollars=${String(valueDollars)}`).toBe(400);
    }
    expect(mocks.setManualOverride).not.toHaveBeenCalled();

    mocks.setManualOverride.mockResolvedValue({
      effective: { propertyId: "p1", valueCents: 0, source: "manual" },
    });
    const zero = await POST(post({ operation: "set-override", propertyId: "p1", valueDollars: 0 }));
    expect(zero.status).toBe(200);
    expect(mocks.setManualOverride).toHaveBeenCalledWith(
      "owner-1", "p1", 0, null, { userId: "actor-1", canWrite: true },
    );
    const body = await zero.json();
    expect(body.message).toMatch(/not included in net worth yet/);
    expect(body.message).not.toMatch(/including net worth/);
  });

  it("gate on: quota refusal is a plain-words 429", async () => {
    configureGateOn();
    authenticateAs();
    const { RentCastQuotaExceededError } = await import(
      "@/domains/property-values/propertyValues"
    );
    mocks.refreshProperty.mockRejectedValue(new RentCastQuotaExceededError());
    const res = await POST(post({ operation: "refresh", propertyId: "p1" }));
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error).toMatch(/no overage charge/i);
    expect(body.quotaRemaining).toBe(0);
  });
});

describe("property-values route round 2 copy", () => {
  it("clear-override needs-refresh message never claims the estimate is back", async () => {
    configureGateOn();
    authenticateAs();
    mocks.clearManualOverride.mockResolvedValue({
      effective: null, needsRefresh: true, valueConflict: false,
      estimateAddress: "1 Main St, Orange, TX 77630",
      currentAddress: "22 Other St, Orange, TX 77630",
    });
    const res = await POST(post({ operation: "clear-override", propertyId: "p1" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.message).toMatch(/different address/);
    expect(body.message).toMatch(/not counted/);
    expect(body.message).not.toMatch(/back in use/);
  });

  it("refresh-all passes conflicts and unknown quota through truthfully", async () => {
    configureGateOn();
    authenticateAs();
    mocks.refreshAll.mockResolvedValue({
      updated: 0, skippedManual: 0, failed: 1, needsAddress: 0, conflicts: 1,
      quotaRemaining: null,
      summary: "Updated 0 properties, 1 has conflicting saved values to resolve first, 1 could not be updated, free requests left this month is unknown right now.",
    });
    const res = await POST(post({ operation: "refresh-all" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ conflicts: 1, quotaRemaining: null });
    expect(body.message).toMatch(/unknown/);
    expect(body.message).not.toMatch(/\d+ of 50 free requests left/);
  });
});

describe("property-values route round 3 (PR #995 post-merge)", () => {
  it("clear-override conflict copy beats needs-refresh and estimate-back copy", async () => {
    configureGateOn();
    authenticateAs();
    mocks.clearManualOverride.mockResolvedValue({
      effective: null, needsRefresh: true, valueConflict: true,
      estimateAddress: "1900 W Decker, Orange, TX 77630",
      currentAddress: "1900 W Decker, Orange, TX 77630",
    });
    const res = await POST(post({ operation: "clear-override", propertyId: "1900-w-decker" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.message).toMatch(/still conflict/);
    expect(body.message).toMatch(/not counted/);
    expect(body.message).not.toMatch(/back in use|different address/);
  });

  it("superseded refresh reports not-applied, never value updated", async () => {
    configureGateOn();
    authenticateAs();
    mocks.refreshProperty.mockResolvedValue({
      effective: { valueCents: 35000000, source: "manual" },
      superseded: true, quotaRemaining: 49,
    });
    const res = await POST(post({ operation: "refresh", propertyId: "p9", address: "1 Main St, Orange, TX 77630" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.superseded).toBe(true);
    expect(body.message).toMatch(/not applied/);
    expect(body.message).not.toMatch(/Value updated/);
  });
});
