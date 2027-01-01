import { describe, expect, it, vi } from "vitest";

import {
  AtomicQuotaCounter,
  PropertyValueForbiddenError,
  PropertyValueNotFoundError,
  RentCastGateOffError,
  RentCastQuotaExceededError,
  buildPropertyValueCoverage,
  effectivePropertyValue,
  isPropertyValuesConfigured,
  isRentCastGateEnabled,
  parsePropertyValueDollars,
  propertyValueLabel,
  quotaMonthKey,
  rentCastConfig,
} from "../propertyValues";
import { createRentCastClient, parseRentCastValueEstimate } from "../rentcastClient";
import {
  InMemoryPropertyValueRepository,
  createPropertyValueService,
} from "../propertyValueService";
import { groupRosterUnits } from "../supabasePropertyValueRepository";

const GATE_ON = {
  FORGE_RENTCAST_PROPERTY_VALUES_ENABLED: "true",
  RENTCAST_API_KEY: "test-key",
  SUPABASE_SERVICE_ROLE_KEY: "service-test-key",
  NEXT_PUBLIC_SUPABASE_URL: "https://db.test",
};
const NOW = new Date("2027-01-15T12:00:00.000Z");
const OWNER_ACTOR = { userId: "owner", canWrite: true };
const STAFF_ACTOR = { userId: "staff-1", canWrite: true };
const READ_ONLY_ACTOR = { userId: "staff-ro", canWrite: false };
const ROSTER = [
  { ownerId: "owner", propertyId: "p1", name: "Main St house", canonicalAddress: "1 Main St, Orange, TX 77630" },
  { ownerId: "owner", propertyId: "p2", name: "Pine St house", canonicalAddress: "2 Pine St, Orange, TX 77630" },
];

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

function service({ quota, client = fakeClient(), env = GATE_ON, records = [], roster = ROSTER } = {}) {
  const repository = new InMemoryPropertyValueRepository({ quota, records, roster });
  return {
    repository,
    client,
    svc: createPropertyValueService({ repository, rentCastClient: client, env, clock: () => NOW }),
  };
}

describe("gate + fail-closed config", () => {
  it("is off by default and only exactly 'true' enables it", () => {
    expect(isRentCastGateEnabled({})).toBe(false);
    expect(isRentCastGateEnabled({ FORGE_RENTCAST_PROPERTY_VALUES_ENABLED: "1" })).toBe(false);
    expect(isRentCastGateEnabled({ FORGE_RENTCAST_PROPERTY_VALUES_ENABLED: "TRUE" })).toBe(false);
    expect(isRentCastGateEnabled(GATE_ON)).toBe(true);
  });

  it("config fails closed without a server key or trusted path", () => {
    expect(rentCastConfig({ FORGE_RENTCAST_PROPERTY_VALUES_ENABLED: "true" })).toBeNull();
    expect(rentCastConfig({ RENTCAST_API_KEY: "k" })).toBeNull();
    expect(rentCastConfig(GATE_ON)).toEqual({ apiKey: "test-key" });
    expect(isPropertyValuesConfigured(GATE_ON)).toBe(true);
    // Flag on, key absent: not configured.
    expect(isPropertyValuesConfigured({
      FORGE_RENTCAST_PROPERTY_VALUES_ENABLED: "true",
      SUPABASE_SERVICE_ROLE_KEY: "s",
      NEXT_PUBLIC_SUPABASE_URL: "https://db.test",
    })).toBe(false);
    // Flag + key, no service-role trusted path: not configured.
    expect(isPropertyValuesConfigured({
      FORGE_RENTCAST_PROPERTY_VALUES_ENABLED: "true",
      RENTCAST_API_KEY: "k",
    })).toBe(false);
  });

  it("gate off = zero RentCast calls and zero quota burn", async () => {
    const { svc, client, repository } = service({ env: {} });
    await expect(svc.refreshProperty("owner", "p1", null, OWNER_ACTOR)).rejects.toBeInstanceOf(RentCastGateOffError);
    await expect(svc.listEffective("owner")).rejects.toBeInstanceOf(RentCastGateOffError);
    await expect(svc.setManualOverride("owner", "p1", 100, null, OWNER_ACTOR)).rejects.toBeInstanceOf(RentCastGateOffError);
    expect(client.fetchValueEstimate).not.toHaveBeenCalled();
    expect(repository.quotaRemaining(quotaMonthKey(NOW))).toBe(50);
    expect(repository.history).toHaveLength(0);
  });

  it("flag on / key absent fails closed before DB, quota, or network", async () => {
    const env = { ...GATE_ON };
    delete env.RENTCAST_API_KEY;
    const { svc, client, repository } = service({ env });
    const listSpy = vi.spyOn(repository, "list");
    const rosterSpy = vi.spyOn(repository, "listRoster");
    await expect(svc.listEffective("owner")).rejects.toBeInstanceOf(RentCastGateOffError);
    await expect(svc.refreshProperty("owner", "p1", null, OWNER_ACTOR)).rejects.toBeInstanceOf(RentCastGateOffError);
    await expect(svc.refreshAll("owner", OWNER_ACTOR)).rejects.toBeInstanceOf(RentCastGateOffError);
    await expect(svc.setManualOverride("owner", "p1", 100, null, OWNER_ACTOR)).rejects.toBeInstanceOf(RentCastGateOffError);
    expect(listSpy).not.toHaveBeenCalled();
    expect(rosterSpy).not.toHaveBeenCalled();
    expect(client.fetchValueEstimate).not.toHaveBeenCalled();
    expect(repository.quotaRemaining("2027-01")).toBe(50);
    expect(repository.history).toHaveLength(0);
  });

  it("client gate off never touches fetch", async () => {
    const fetchImpl = vi.fn();
    const client = createRentCastClient({ env: {}, fetchImpl });
    await expect(client.fetchValueEstimate("1 Main St")).rejects.toBeInstanceOf(RentCastGateOffError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("billing-scope quota hard stop (P1 negative controls)", () => {
  it("49 -> 50 passes, 50 -> 51 is refused without incrementing", () => {
    const quota = new AtomicQuotaCounter({ "2027-01": 49 });
    expect(quota.reserve("2027-01")).toEqual({ month: "2027-01", used: 50, remaining: 0 });
    expect(() => quota.reserve("2027-01")).toThrow(RentCastQuotaExceededError);
    expect(quota.used("2027-01")).toBe(50);
  });

  it("two owners competing at 49: aggregate max 50, no 51st network request", async () => {
    const quota = new AtomicQuotaCounter({ "2027-01": 49 });
    const roster = [
      { ownerId: "owner-a", propertyId: "pa", name: "A house", canonicalAddress: "1 A St, Orange, TX 77630" },
      { ownerId: "owner-b", propertyId: "pb", name: "B house", canonicalAddress: "2 B St, Orange, TX 77630" },
    ];
    const { svc, client, repository } = service({ quota, roster });
    const results = await Promise.allSettled([
      svc.refreshProperty("owner-a", "pa", null, { userId: "owner-a", canWrite: true }),
      svc.refreshProperty("owner-b", "pb", null, { userId: "owner-b", canWrite: true }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((r) => r.status === "rejected");
    expect(refused.reason).toBeInstanceOf(RentCastQuotaExceededError);
    expect(refused.reason.message).toMatch(/no overage charge/i);
    // Exactly one provider call for the 50th slot; the loser sent none.
    expect(client.fetchValueEstimate).toHaveBeenCalledTimes(1);
    expect(quota.used("2027-01")).toBe(50);
    // Attribution is subordinate: sums to the one reservation made.
    expect(
      repository.ownerAttribution("owner-a", "2027-01") +
        repository.ownerAttribution("owner-b", "2027-01"),
    ).toBe(1);
    // A later attempt by either owner is still refused, no request.
    await expect(
      svc.refreshProperty("owner-b", "pb", null, { userId: "owner-b", canWrite: true }),
    ).rejects.toBeInstanceOf(RentCastQuotaExceededError);
    expect(client.fetchValueEstimate).toHaveBeenCalledTimes(1);
  });

  it("manual refresh counts against the same billing-scope cap", async () => {
    const quota = new AtomicQuotaCounter({ "2027-01": 50 });
    const { svc, client } = service({ quota });
    await expect(svc.refreshProperty("owner", "p1", null, OWNER_ACTOR)).rejects.toBeInstanceOf(RentCastQuotaExceededError);
    expect(client.fetchValueEstimate).not.toHaveBeenCalled();
  });

  it("a failed RentCast request still counts (conservative)", async () => {
    const client = { fetchValueEstimate: vi.fn(async () => { throw new Error("RentCast request failed (status 500)."); }) };
    const { svc, repository } = service({ client });
    await expect(svc.refreshProperty("owner", "p1", null, OWNER_ACTOR)).rejects.toThrow(/status 500/);
    expect(repository.quotaRemaining("2027-01")).toBe(49);
  });
});

describe("write authorization + roster/address binding (P1)", () => {
  it("owner and authorized staff can refresh and set/clear manual values", async () => {
    const { svc, client } = service({});
    const refreshed = await svc.refreshProperty("owner", "p1", null, STAFF_ACTOR);
    expect(refreshed.effective).toMatchObject({ valueCents: 25000000, source: "rentcast" });
    expect(client.fetchValueEstimate).toHaveBeenCalledWith("1 Main St, Orange, TX 77630");
    const set = await svc.setManualOverride("owner", "p1", 30000000, null, OWNER_ACTOR);
    expect(set.effective).toMatchObject({ valueCents: 30000000, source: "manual" });
    const cleared = await svc.clearManualOverride("owner", "p1", STAFF_ACTOR);
    expect(cleared.effective).toMatchObject({ valueCents: 25000000, source: "rentcast" });
  });

  it("read-only / unrelated actors: denied with no writes, history, quota, or provider call", async () => {
    const { svc, client, repository } = service({
      records: [{ ownerId: "owner", propertyId: "p1", manualValueCents: 100, manualSetAt: NOW.toISOString() }],
    });
    for (const actor of [READ_ONLY_ACTOR, { userId: "stranger", canWrite: false }, null, undefined]) {
      await expect(svc.refreshProperty("owner", "p1", null, actor)).rejects.toBeInstanceOf(PropertyValueForbiddenError);
      await expect(svc.refreshAll("owner", actor)).rejects.toBeInstanceOf(PropertyValueForbiddenError);
      await expect(svc.setManualOverride("owner", "p1", 999, null, actor)).rejects.toBeInstanceOf(PropertyValueForbiddenError);
      await expect(svc.clearManualOverride("owner", "p1", actor)).rejects.toBeInstanceOf(PropertyValueForbiddenError);
    }
    expect(client.fetchValueEstimate).not.toHaveBeenCalled();
    expect(repository.quotaRemaining("2027-01")).toBe(50);
    expect(repository.history).toHaveLength(0);
    expect((await repository.get("owner", "p1")).manualValueCents).toBe(100);
  });

  it("arbitrary / unowned / nonexistent property IDs are rejected before quota", async () => {
    const { svc, client, repository } = service({});
    await expect(svc.refreshProperty("owner", "invented-id", "9 Evil St, Orange, TX 77630", OWNER_ACTOR))
      .rejects.toBeInstanceOf(PropertyValueNotFoundError);
    await expect(svc.setManualOverride("owner", "invented-id", 100, null, OWNER_ACTOR))
      .rejects.toBeInstanceOf(PropertyValueNotFoundError);
    await expect(svc.clearManualOverride("owner", "invented-id", OWNER_ACTOR))
      .rejects.toBeInstanceOf(PropertyValueNotFoundError);
    // Another owner's roster property is not this owner's.
    await expect(svc.refreshProperty("someone-else", "p1", null, { userId: "someone-else", canWrite: true }))
      .rejects.toBeInstanceOf(PropertyValueNotFoundError);
    expect(client.fetchValueEstimate).not.toHaveBeenCalled();
    expect(repository.quotaRemaining("2027-01")).toBe(50);
    expect(repository.history).toHaveLength(0);
    expect(await repository.list("owner")).toHaveLength(0);
  });

  it("mismatched address is rejected; canonical variant is accepted", async () => {
    const { svc, client, repository } = service({});
    await expect(svc.refreshProperty("owner", "p1", "999 Other St, Houston, TX 77002", OWNER_ACTOR))
      .rejects.toThrow(/does not match/);
    await expect(svc.setManualOverride("owner", "p1", 100, "999 Other St, Houston, TX 77002", OWNER_ACTOR))
      .rejects.toThrow(/does not match/);
    expect(client.fetchValueEstimate).not.toHaveBeenCalled();
    expect(repository.quotaRemaining("2027-01")).toBe(50);
    const ok = await svc.refreshProperty("owner", "p1", "1 main st orange tx 77630-1234", OWNER_ACTOR);
    expect(ok.effective.valueCents).toBe(25000000);
    expect(client.fetchValueEstimate).toHaveBeenCalledWith("1 Main St, Orange, TX 77630");
  });

  it("validated correction only when no canonical address; malformed correction rejected", async () => {
    const roster = [{ ownerId: "owner", propertyId: "p9", name: "No-address house", canonicalAddress: null }];
    const { svc, client, repository } = service({ roster });
    await expect(svc.refreshProperty("owner", "p9", "somewhere in Texas", OWNER_ACTOR))
      .rejects.toThrow(/full property address/);
    await expect(svc.refreshProperty("owner", "p9", null, OWNER_ACTOR))
      .rejects.toThrow(/no address on file/);
    expect(client.fetchValueEstimate).not.toHaveBeenCalled();
    expect(repository.quotaRemaining("2027-01")).toBe(50);
    const ok = await svc.refreshProperty("owner", "p9", "9 Pine St, Orange, TX 77630", OWNER_ACTOR);
    expect(ok.record.address).toBe("9 Pine St, Orange, TX 77630");
    // Stored correction is reused on the next refresh.
    await svc.refreshProperty("owner", "p9", null, OWNER_ACTOR);
    expect(client.fetchValueEstimate).toHaveBeenCalledTimes(2);
  });
});

describe("roster coverage (P2)", () => {
  it("clean 2-property portfolio: both rows, first action data, total unknown not $0", async () => {
    const { svc } = service({});
    const result = await svc.listEffective("owner");
    expect(result.properties.map((row) => row.propertyId)).toEqual(["p1", "p2"]);
    expect(result.properties.every((row) => row.value === null)).toBe(true);
    expect(result.properties[0].canonicalAddress).toBe("1 Main St, Orange, TX 77630");
    expect(result.total).toEqual({
      totalCents: null, valuedCount: 0, eligibleCount: 2,
      missingCount: 2, unknownRowCount: 0, complete: false,
    });
  });

  it("one missing: partial total with valued/eligible counts", async () => {
    const { svc } = service({
      records: [{ ownerId: "owner", propertyId: "p1", estimateValueCents: 25000000, estimateSource: "rentcast", estimateRetrievedAt: NOW.toISOString(), manualValueCents: null }],
    });
    const result = await svc.listEffective("owner");
    expect(result.total).toMatchObject({
      totalCents: 25000000, valuedCount: 1, eligibleCount: 2, missingCount: 1, complete: false,
    });
    expect(result.properties[1].value).toBeNull();
  });

  it("both valued: complete total; explicit zero is valued, not missing", async () => {
    const { svc } = service({
      records: [
        { ownerId: "owner", propertyId: "p1", manualValueCents: 0, manualSetAt: NOW.toISOString() },
        { ownerId: "owner", propertyId: "p2", estimateValueCents: 10000000, estimateSource: "rentcast", estimateRetrievedAt: NOW.toISOString(), manualValueCents: null },
      ],
    });
    const result = await svc.listEffective("owner");
    expect(result.total).toEqual({
      totalCents: 10000000, valuedCount: 2, eligibleCount: 2,
      missingCount: 0, unknownRowCount: 0, complete: true,
    });
    expect(result.properties[0].value.valueCents).toBe(0);
  });

  it("removed/unknown value row is excluded from total and disclosed", async () => {
    const coverage = buildPropertyValueCoverage(
      [{ propertyId: "p1", name: "Main", canonicalAddress: null }],
      [
        { propertyId: "p1", manualValueCents: 500 },
        { propertyId: "removed", manualValueCents: 99999900 },
      ],
    );
    expect(coverage.total).toMatchObject({
      totalCents: 500, valuedCount: 1, eligibleCount: 1, unknownRowCount: 1,
    });
    expect(coverage.rows).toHaveLength(1);
  });

  it("groupRosterUnits: distinct properties, canonical address, unassigned excluded", () => {
    const roster = groupRosterUnits([
      { property_id: "p1", label: "Main A", address_street: null, address_city: null, address_state: null, address_zip: null },
      { property_id: "p1", label: "Main B", address_street: "1 Main St", address_city: "Orange", address_state: "tx", address_zip: "77630-1234" },
      { property_id: "unassigned", label: "?", address_street: "x", address_city: "y", address_state: "TX", address_zip: "77630" },
      { property_id: "p2", label: "Pine", address_street: "2 Pine St", address_city: null, address_state: "TX", address_zip: "77630" },
    ]);
    expect(roster).toEqual([
      { propertyId: "p1", name: "Main A", canonicalAddress: "1 Main St, Orange, TX 77630" },
      { propertyId: "p2", name: "Pine", canonicalAddress: null },
    ]);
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
    const set = await svc.setManualOverride("owner", "p1", 30000000, null, OWNER_ACTOR);
    expect(set.effective).toMatchObject({ valueCents: 30000000, source: "manual", isOverride: true });
    const refreshed = await svc.refreshProperty("owner", "p1", null, OWNER_ACTOR);
    expect(refreshed.effective).toMatchObject({ valueCents: 30000000, source: "manual" });
    const cleared = await svc.clearManualOverride("owner", "p1", OWNER_ACTOR);
    expect(cleared.effective).toMatchObject({ valueCents: 25000000, source: "rentcast", isOverride: false });
  });

  it("stale estimates are labeled with their date, never live", () => {
    const stale = { ...record, estimateRetrievedAt: "2026-11-01T00:00:00.000Z" };
    expect(propertyValueLabel(effectivePropertyValue(stale), NOW)).toMatch(/may be stale/);
  });
});

describe("null-as-zero rejection (P2)", () => {
  it("provider price null/blank/false/etc rejects; explicit zero is valid", () => {
    for (const price of [null, undefined, "", "   ", false, true, "abc", "$", -1, NaN, Infinity, [], {}]) {
      expect(
        () => parseRentCastValueEstimate({ price }, NOW.toISOString()),
        `price=${String(price)}`,
      ).toThrow(/price/);
    }
    expect(parseRentCastValueEstimate({ price: 0 }, NOW.toISOString()).valueCents).toBe(0);
    expect(parseRentCastValueEstimate({ price: "250000" }, NOW.toISOString()).valueCents).toBe(25000000);
    // Malformed range becomes null, never a fabricated $0 range.
    const estimate = parseRentCastValueEstimate(
      { price: 100, priceRangeLow: false, priceRangeHigh: "" },
      NOW.toISOString(),
    );
    expect(estimate.rangeLowCents).toBeNull();
    expect(estimate.rangeHighCents).toBeNull();
  });

  it("manual parser rejects null/false/blank/currency-only; explicit zero allowed", () => {
    for (const value of [null, undefined, false, true, "", "   ", "$", "$ ", "abc", "-5", -5, NaN, "1e5", "0x10", [], {}]) {
      expect(parsePropertyValueDollars(value), `value=${String(value)}`).toBeNull();
    }
    expect(parsePropertyValueDollars(0)).toBe(0);
    expect(parsePropertyValueDollars("0")).toBe(0);
    expect(parsePropertyValueDollars("$0.00")).toBe(0);
    expect(parsePropertyValueDollars("$250,000")).toBe(25000000);
    expect(parsePropertyValueDollars("250000.50")).toBe(25000050);
  });

  it("malformed manual value causes no mutation; explicit zero stores and wins", async () => {
    const { svc, repository } = service({
      records: [{ ownerId: "owner", propertyId: "p1", estimateValueCents: 25000000, estimateSource: "rentcast", estimateRetrievedAt: NOW.toISOString(), manualValueCents: null }],
    });
    for (const bad of [null, false, undefined, NaN, -1, 1.5]) {
      await expect(svc.setManualOverride("owner", "p1", bad, null, OWNER_ACTOR)).rejects.toThrow(/non-negative/);
    }
    expect((await repository.get("owner", "p1")).manualValueCents).toBeNull();
    expect(repository.history).toHaveLength(0);
    const zero = await svc.setManualOverride("owner", "p1", 0, null, OWNER_ACTOR);
    expect(zero.effective).toMatchObject({ valueCents: 0, source: "manual", isOverride: true });
  });
});

describe("monthly refresh-all (roster-driven)", () => {
  it("skips manual-pinned properties and reports plain words", async () => {
    const roster = [
      ...ROSTER,
      { ownerId: "owner", propertyId: "pinned", name: "Pinned", canonicalAddress: "9 Pine St, Orange, TX 77630" },
    ];
    const { svc, client } = service({
      roster,
      records: [{ ownerId: "owner", propertyId: "pinned", manualValueCents: 100, manualSetAt: NOW.toISOString() }],
    });
    const result = await svc.refreshAll("owner", OWNER_ACTOR);
    expect(result).toMatchObject({ updated: 2, skippedManual: 1, failed: 0, quotaRemaining: 48 });
    expect(result.summary).toMatch(/Updated 2 properties.*48 of 50 free requests left/);
    expect(client.fetchValueEstimate).toHaveBeenCalledTimes(2);
  });

  it("stops at the cap instead of sending a 51st request", async () => {
    const quota = new AtomicQuotaCounter({ "2027-01": 49 });
    const { svc, client } = service({ quota });
    const result = await svc.refreshAll("owner", OWNER_ACTOR);
    expect(result.updated).toBe(1);
    expect(result.quotaRemaining).toBe(0);
    expect(client.fetchValueEstimate).toHaveBeenCalledTimes(1);
  });

  it("properties without an address burn no quota and are reported", async () => {
    const roster = [
      { ownerId: "owner", propertyId: "p9", name: "No address", canonicalAddress: null },
      ROSTER[0],
    ];
    const { svc, client, repository } = service({ roster });
    const result = await svc.refreshAll("owner", OWNER_ACTOR);
    expect(result).toMatchObject({ updated: 1, needsAddress: 1, failed: 0, quotaRemaining: 49 });
    expect(result.summary).toMatch(/1 needs an address on file first/);
    expect(client.fetchValueEstimate).toHaveBeenCalledTimes(1);
    expect(repository.quotaRemaining("2027-01")).toBe(49);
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
