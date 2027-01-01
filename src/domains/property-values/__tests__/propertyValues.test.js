import { describe, expect, it, vi } from "vitest";

import {
  AtomicQuotaCounter,
  RentCastGateOffError,
  RentCastQuotaExceededError,
  effectivePropertyValue,
  isRentCastGateEnabled,
  propertyValueLabel,
  quotaMonthKey,
  rentCastConfig,
  totalEffectivePropertyValueCents,
} from "../propertyValues";
import { createRentCastClient, parseRentCastValueEstimate } from "../rentcastClient";
import {
  InMemoryPropertyValueRepository,
  createPropertyValueService,
} from "../propertyValueService";

const GATE_ON = { FORGE_RENTCAST_PROPERTY_VALUES_ENABLED: "true", RENTCAST_API_KEY: "test-key" };
const NOW = new Date("2027-01-15T12:00:00.000Z");

function fakeClient(price = 250000) {
  return {
    fetchValueEstimate: vi.fn(async () =>
      parseRentCastValueEstimate(
        {
          price,
          priceRangeLow: 195000,
          priceRangeHigh: 304000,
          subjectProperty: { id: "x", formattedAddress: "1 Main St, Orange, TX 77630" },
          comparables: [{}, {}],
        },
        NOW.toISOString(),
      ),
    ),
  };
}

function service({ quota, client = fakeClient(), env = GATE_ON, records = [] } = {}) {
  const repository = new InMemoryPropertyValueRepository({ quota, records });
  return {
    repository,
    client,
    svc: createPropertyValueService({ repository, rentCastClient: client, env, clock: () => NOW }),
  };
}

describe("gate", () => {
  it("is off by default and only exactly 'true' enables it", () => {
    expect(isRentCastGateEnabled({})).toBe(false);
    expect(isRentCastGateEnabled({ FORGE_RENTCAST_PROPERTY_VALUES_ENABLED: "1" })).toBe(false);
    expect(isRentCastGateEnabled({ FORGE_RENTCAST_PROPERTY_VALUES_ENABLED: "TRUE" })).toBe(false);
    expect(isRentCastGateEnabled(GATE_ON)).toBe(true);
  });

  it("config fails closed without a server key", () => {
    expect(rentCastConfig({ FORGE_RENTCAST_PROPERTY_VALUES_ENABLED: "true" })).toBeNull();
    expect(rentCastConfig({ RENTCAST_API_KEY: "k" })).toBeNull();
    expect(rentCastConfig(GATE_ON)).toEqual({ apiKey: "test-key" });
  });

  it("gate off = zero RentCast calls and zero quota burn", async () => {
    const { svc, client, repository } = service({ env: {} });
    await expect(svc.refreshProperty("owner", "p1", "1 Main St")).rejects.toBeInstanceOf(RentCastGateOffError);
    await expect(svc.listEffective("owner")).rejects.toBeInstanceOf(RentCastGateOffError);
    await expect(svc.setManualOverride("owner", "p1", 100)).rejects.toBeInstanceOf(RentCastGateOffError);
    expect(client.fetchValueEstimate).not.toHaveBeenCalled();
    expect(repository.quotaRemaining("owner", quotaMonthKey(NOW))).toBe(50);
  });

  it("client gate off never touches fetch", async () => {
    const fetchImpl = vi.fn();
    const client = createRentCastClient({ env: {}, fetchImpl });
    await expect(client.fetchValueEstimate("1 Main St")).rejects.toBeInstanceOf(RentCastGateOffError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("quota hard stop (negative controls)", () => {
  it("49 -> 50 passes, 50 -> 51 is refused without incrementing", () => {
    const quota = new AtomicQuotaCounter({ "2027-01": 49 });
    expect(quota.reserve("2027-01")).toEqual({ month: "2027-01", used: 50, remaining: 0 });
    expect(() => quota.reserve("2027-01")).toThrow(RentCastQuotaExceededError);
    expect(quota.used("2027-01")).toBe(50);
  });

  it("concurrent refreshes at 49/50: exactly one passes, one RentCast call", async () => {
    const quota = new AtomicQuotaCounter({ "owner:2027-01": 49 });
    const { svc, client } = service({ quota });
    const results = await Promise.allSettled([
      svc.refreshProperty("owner", "p1", "1 Main St, Orange, TX"),
      svc.refreshProperty("owner", "p2", "2 Main St, Orange, TX"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((r) => r.status === "rejected");
    expect(refused.reason).toBeInstanceOf(RentCastQuotaExceededError);
    expect(refused.reason.message).toMatch(/no overage charge/i);
    expect(client.fetchValueEstimate).toHaveBeenCalledTimes(1);
    expect(quota.used("owner:2027-01")).toBe(50);
  });

  it("manual refresh counts against the same cap", async () => {
    const quota = new AtomicQuotaCounter({ "owner:2027-01": 50 });
    const { svc, client } = service({ quota });
    await expect(svc.refreshProperty("owner", "p1", "1 Main St")).rejects.toBeInstanceOf(RentCastQuotaExceededError);
    expect(client.fetchValueEstimate).not.toHaveBeenCalled();
  });

  it("a failed RentCast request still counts (conservative)", async () => {
    const client = { fetchValueEstimate: vi.fn(async () => { throw new Error("RentCast request failed (status 500)."); }) };
    const { svc, repository } = service({ client });
    await expect(svc.refreshProperty("owner", "p1", "1 Main St")).rejects.toThrow(/status 500/);
    expect(repository.quotaRemaining("owner", "2027-01")).toBe(49);
  });

  it("invalid address is refused before reserving quota", async () => {
    const { svc, client, repository } = service({});
    await expect(svc.refreshProperty("owner", "p1", "  ")).rejects.toThrow(/address/i);
    expect(client.fetchValueEstimate).not.toHaveBeenCalled();
    expect(repository.quotaRemaining("owner", "2027-01")).toBe(50);
  });
});

describe("effective value + manual override", () => {
  const record = {
    propertyId: "p1",
    estimateValueCents: 25000000,
    estimateRangeLowCents: 19500000,
    estimateRangeHighCents: 30400000,
    estimateSource: "rentcast",
    estimateRetrievedAt: NOW.toISOString(),
    manualValueCents: null,
    manualSetAt: null,
  };

  it("estimate carries source, date, and range", () => {
    expect(effectivePropertyValue(record)).toMatchObject({
      valueCents: 25000000, source: "rentcast",
      rangeLowCents: 19500000, rangeHighCents: 30400000, isOverride: false,
    });
    expect(propertyValueLabel(effectivePropertyValue(record), NOW)).toMatch(/RentCast estimate from Jan 15, 2027/);
  });

  it("manual override wins over a fresher estimate; clearing falls back", async () => {
    const { svc } = service({ records: [{ ownerId: "owner", ...record }] });
    const set = await svc.setManualOverride("owner", "p1", 30000000);
    expect(set.effective).toMatchObject({ valueCents: 30000000, source: "manual", isOverride: true });
    // A later estimate refresh updates underneath; override still wins.
    const refreshed = await svc.refreshProperty("owner", "p1", "1 Main St, Orange, TX");
    expect(refreshed.effective).toMatchObject({ valueCents: 30000000, source: "manual" });
    const cleared = await svc.clearManualOverride("owner", "p1");
    expect(cleared.effective).toMatchObject({ valueCents: 25000000, source: "rentcast", isOverride: false });
  });

  it("stale estimates are labeled with their date, never live", () => {
    const stale = { ...record, estimateRetrievedAt: "2026-11-01T00:00:00.000Z" };
    expect(propertyValueLabel(effectivePropertyValue(stale), NOW)).toMatch(/may be stale/);
  });

  it("total discloses properties without a value", () => {
    expect(totalEffectivePropertyValueCents([
      record,
      { propertyId: "p2", manualValueCents: 10000000, manualSetAt: NOW.toISOString() },
      { propertyId: "p3" },
    ])).toEqual({ totalCents: 35000000, valuedCount: 2, missingCount: 1 });
  });
});

describe("monthly refresh-all", () => {
  it("skips manual-pinned properties and reports plain words", async () => {
    const { svc, client } = service({
      records: [{ ownerId: "owner", propertyId: "pinned", manualValueCents: 100, manualSetAt: NOW.toISOString() }],
    });
    const result = await svc.refreshAll("owner", [
      { propertyId: "pinned", address: "9 Pine St" },
      { propertyId: "p1", address: "1 Main St" },
      { propertyId: "p2", address: "2 Main St" },
    ]);
    expect(result).toMatchObject({ updated: 2, skippedManual: 1, failed: 0, quotaRemaining: 48 });
    expect(result.summary).toMatch(/Updated 2 properties.*48 of 50 free requests left/);
    expect(client.fetchValueEstimate).toHaveBeenCalledTimes(2);
  });

  it("stops at the cap instead of sending a 51st request", async () => {
    const quota = new AtomicQuotaCounter({ "owner:2027-01": 49 });
    const { svc, client } = service({ quota });
    const result = await svc.refreshAll("owner", [
      { propertyId: "p1", address: "1 Main St" },
      { propertyId: "p2", address: "2 Main St" },
      { propertyId: "p3", address: "3 Main St" },
    ]);
    expect(result.updated).toBe(1);
    expect(result.quotaRemaining).toBe(0);
    expect(client.fetchValueEstimate).toHaveBeenCalledTimes(1);
  });
});

describe("RentCast client parsing", () => {
  it("parses price/range/comparables and sends the key only as a header", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        price: 211000, priceRangeLow: 190000, priceRangeHigh: 233000,
        subjectProperty: { id: "abc", formattedAddress: "1 Main St" },
        comparables: [{}],
      }),
    }));
    const client = createRentCastClient({ env: GATE_ON, fetchImpl, clock: () => NOW.toISOString() });
    const estimate = await client.fetchValueEstimate("1 Main St, Orange, TX 77630");
    expect(estimate).toMatchObject({
      valueCents: 21100000, rangeLowCents: 19000000, rangeHighCents: 23300000,
      source: "rentcast", comparableCount: 1,
    });
    const [url, options] = fetchImpl.mock.calls[0];
    expect(url).toContain("https://api.rentcast.io/v1/avm/value?address=");
    expect(url).not.toContain("test-key");
    expect(options.headers["X-Api-Key"]).toBe("test-key");
  });

  it("rejects a payload with no price", () => {
    expect(() => parseRentCastValueEstimate({}, NOW.toISOString())).toThrow(/price/);
  });
});
