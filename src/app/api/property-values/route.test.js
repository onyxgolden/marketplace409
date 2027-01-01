import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createAuthenticatedForgeApplication: vi.fn(),
  refreshProperty: vi.fn(),
  listEffective: vi.fn(),
}));

vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({
  createAuthenticatedForgeApplication: mocks.createAuthenticatedForgeApplication,
}));
vi.mock("@/domains/property-values/propertyValueService", async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    createPropertyValueService: () => ({
      refreshProperty: mocks.refreshProperty,
      refreshAll: vi.fn(),
      setManualOverride: vi.fn(),
      clearManualOverride: vi.fn(),
      listEffective: mocks.listEffective,
    }),
  };
});

import { GET, POST } from "./route";

const FLAG = "FORGE_RENTCAST_PROPERTY_VALUES_ENABLED";

function post(body) {
  return new Request("http://localhost/api/property-values", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env[FLAG];
});
afterEach(() => {
  delete process.env[FLAG];
});

describe("property-values route gate", () => {
  it("gate off: GET reports disabled, POST 404s, auth never runs", async () => {
    const get = await GET();
    expect(get.status).toBe(200);
    await expect(get.json()).resolves.toMatchObject({ enabled: false, values: [] });

    const res = await POST(post({ operation: "refresh", propertyId: "p1", address: "1 Main St" }));
    expect(res.status).toBe(404);
    expect(mocks.createAuthenticatedForgeApplication).not.toHaveBeenCalled();
    expect(mocks.refreshProperty).not.toHaveBeenCalled();
  });

  it("gate on: refresh uses the authenticated effective owner, not caller input", async () => {
    process.env[FLAG] = "true";
    mocks.createAuthenticatedForgeApplication.mockResolvedValue({
      supabaseClient: {},
      effectiveOwnerId: "owner-1",
      user: { id: "actor-1" },
    });
    mocks.refreshProperty.mockResolvedValue({
      effective: { propertyId: "p1", valueCents: 25000000, source: "rentcast" },
      quotaRemaining: 49,
    });
    const res = await POST(post({
      operation: "refresh", propertyId: "p1", address: "1 Main St", ownerId: "someone-else",
    }));
    expect(res.status).toBe(200);
    expect(mocks.refreshProperty).toHaveBeenCalledWith("owner-1", "p1", "1 Main St");
    await expect(res.json()).resolves.toMatchObject({ quotaRemaining: 49 });
  });

  it("gate on: quota refusal is a plain-words 429", async () => {
    process.env[FLAG] = "true";
    const { RentCastQuotaExceededError } = await import(
      "@/domains/property-values/propertyValues"
    );
    mocks.createAuthenticatedForgeApplication.mockResolvedValue({
      supabaseClient: {}, effectiveOwnerId: "owner-1", user: { id: "actor-1" },
    });
    mocks.refreshProperty.mockRejectedValue(new RentCastQuotaExceededError());
    const res = await POST(post({ operation: "refresh", propertyId: "p1", address: "1 Main St" }));
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error).toMatch(/no overage charge/i);
    expect(body.quotaRemaining).toBe(0);
  });
});
