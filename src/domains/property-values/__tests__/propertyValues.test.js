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
import {
  SupabasePropertyValueRepository,
  groupRosterUnits,
  mapPropertyValueRow,
} from "../supabasePropertyValueRepository";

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
      missingCount: 2, unknownRowCount: 0, needsRefreshCount: 0,
      conflictCount: 0, ambiguousCount: 0, complete: false,
    });
  });

  it("one missing: partial total with valued/eligible counts", async () => {
    const { svc } = service({
      records: [{ ownerId: "owner", propertyId: "p1", address: "1 Main St, Orange, TX 77630", estimateAddress: "1 Main St, Orange, TX 77630", estimateValueCents: 25000000, estimateSource: "rentcast", estimateRetrievedAt: NOW.toISOString(), manualValueCents: null }],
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
        { ownerId: "owner", propertyId: "p2", address: "2 Pine St, Orange, TX 77630", estimateAddress: "2 Pine St, Orange, TX 77630", estimateValueCents: 10000000, estimateSource: "rentcast", estimateRetrievedAt: NOW.toISOString(), manualValueCents: null },
      ],
    });
    const result = await svc.listEffective("owner");
    expect(result.total).toEqual({
      totalCents: 10000000, valuedCount: 2, eligibleCount: 2,
      missingCount: 0, unknownRowCount: 0, needsRefreshCount: 0,
      conflictCount: 0, ambiguousCount: 0, complete: true,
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
      { propertyId: "p1", name: "Main A", canonicalAddress: "1 Main St, Orange, TX 77630", addressAmbiguous: false, conflictingAddresses: [], sourcePropertyIds: ["p1"] },
      { propertyId: "p2", name: "Pine", canonicalAddress: null, addressAmbiguous: false, conflictingAddresses: [], sourcePropertyIds: ["p2"] },
    ]);
  });
});

describe("effective value + manual override", () => {
  const record = {
    propertyId: "p1",
    address: "1 Main St, Orange, TX 77630",
    estimateAddress: "1 Main St, Orange, TX 77630",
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
      records: [{ ownerId: "owner", propertyId: "p1", address: "1 Main St, Orange, TX 77630", estimateAddress: "1 Main St, Orange, TX 77630", estimateValueCents: 25000000, estimateSource: "rentcast", estimateRetrievedAt: NOW.toISOString(), manualValueCents: null }],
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

describe("round 2 P2-A address provenance", () => {
  const A = "1 Main St, Orange, TX 77630";
  const B = "22 Other St, Orange, TX 77630";
  const C = "33 Third St, Orange, TX 77630";

  it("A estimate -> B manual -> clear never revives the A estimate at B", async () => {
    const roster = [
      { ownerId: "owner", propertyId: "p9", name: "House", canonicalAddress: null },
    ];
    const { svc, repository } = service({ roster });
    const refreshed = await svc.refreshProperty("owner", "p9", A, OWNER_ACTOR);
    expect(refreshed.effective).toMatchObject({ valueCents: 25000000, source: "rentcast" });
    expect(refreshed.record.estimateAddress).toBe(A);

    const manual = await svc.setManualOverride("owner", "p9", 35000000, B, OWNER_ACTOR);
    expect(manual.effective).toMatchObject({ valueCents: 35000000, source: "manual" });
    // Estimate provenance is immutable and separate.
    expect(manual.record.estimateAddress).toBe(A);
    expect(manual.record.manualAddress).toBe(B);
    expect(manual.record.address).toBe(B);

    const cleared = await svc.clearManualOverride("owner", "p9", OWNER_ACTOR);
    expect(cleared.effective).toBeNull();
    expect(cleared.needsRefresh).toBe(true);
    expect(cleared.estimateAddress).toBe(A);
    expect(cleared.currentAddress).toBe(B);

    const listed = await svc.listEffective("owner");
    expect(listed.properties[0]).toMatchObject({
      value: null, needsRefresh: true, estimateAddress: A, currentAddress: B,
    });
    expect(listed.total).toMatchObject({
      totalCents: null, valuedCount: 0, missingCount: 1,
      needsRefreshCount: 1, complete: false,
    });
    // History preserves both provenances.
    expect(repository.history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: "rentcast", address: A }),
        expect.objectContaining({ source: "manual", address: B }),
      ]),
    );
    // A fresh estimate for B counts again.
    const again = await svc.refreshProperty("owner", "p9", null, OWNER_ACTOR);
    expect(again.record.estimateAddress).toBe(B);
    expect(again.effective).toMatchObject({ valueCents: 25000000, source: "rentcast" });
  });

  it("canonical address change excludes the old estimate until refreshed", async () => {
    const { svc, repository, client } = service({});
    await svc.refreshProperty("owner", "p1", null, OWNER_ACTOR);
    repository.roster[0].canonicalAddress = C;
    const listed = await svc.listEffective("owner");
    const row = listed.properties.find((entry) => entry.propertyId === "p1");
    expect(row).toMatchObject({ value: null, needsRefresh: true, estimateAddress: A, currentAddress: C });
    expect(listed.total.valuedCount).toBe(0);
    const refreshed = await svc.refreshProperty("owner", "p1", null, OWNER_ACTOR);
    expect(client.fetchValueEstimate).toHaveBeenLastCalledWith(C);
    expect(refreshed.effective).toMatchObject({ valueCents: 25000000, source: "rentcast" });
    expect(refreshed.record.estimateAddress).toBe(C);
  });

  it("manual bound to A is excluded after canonical change to C; refresh at C wins, clear keeps C estimate", async () => {
    const { svc, repository } = service({});
    await svc.setManualOverride("owner", "p1", 30000000, null, OWNER_ACTOR);
    repository.roster[0].canonicalAddress = C;
    let listed = await svc.listEffective("owner");
    expect(listed.properties[0]).toMatchObject({ value: null, hasManualValue: true, manualAddress: A });
    const refreshed = await svc.refreshProperty("owner", "p1", null, OWNER_ACTOR);
    expect(refreshed.effective).toMatchObject({ source: "rentcast", valueCents: 25000000 });
    const cleared = await svc.clearManualOverride("owner", "p1", OWNER_ACTOR);
    expect(cleared.effective).toMatchObject({ source: "rentcast", valueCents: 25000000 });
    listed = await svc.listEffective("owner");
    expect(listed.properties[0].value).toMatchObject({ source: "rentcast" });
  });

  it("legacy estimate without provenance is unverified and excluded, even if stored address matches", async () => {
    const { svc } = service({
      records: [{
        ownerId: "owner", propertyId: "p1", address: A,
        estimateValueCents: 25000000, estimateSource: "rentcast",
        estimateRetrievedAt: NOW.toISOString(), manualValueCents: null,
      }],
    });
    const listed = await svc.listEffective("owner");
    expect(listed.properties[0]).toMatchObject({ value: null, needsRefresh: true, estimateAddress: null });
    expect(listed.total.totalCents).toBeNull();
  });

  it("concurrent manual-B and clear edits never expose the A estimate at B", async () => {
    const roster = [
      { ownerId: "owner", propertyId: "p9", name: "House", canonicalAddress: null },
    ];
    const { svc } = service({ roster });
    await svc.refreshProperty("owner", "p9", A, OWNER_ACTOR);
    await Promise.allSettled([
      svc.setManualOverride("owner", "p9", 35000000, B, OWNER_ACTOR),
      svc.clearManualOverride("owner", "p9", OWNER_ACTOR),
    ]);
    const listed = await svc.listEffective("owner");
    const row = listed.properties[0];
    // Either the manual value stands, or it was cleared into
    // needs-refresh -- never $250k RentCast at address B.
    expect(
      row.value === null
        ? row.needsRefresh
        : row.value.source === "manual" && row.value.valueCents === 35000000,
    ).toBe(true);
    expect(row.estimateAddress).toBe(A);
  });

  it("canonical change during provider fetch refuses to attach the old-address estimate (quota still charged)", async () => {
    const roster = [
      { ownerId: "owner", propertyId: "p1", name: "House", canonicalAddress: A },
    ];
    let repositoryRef;
    const client = {
      fetchValueEstimate: vi.fn(async () => {
        repositoryRef.roster[0].canonicalAddress = C;
        return parseRentCastValueEstimate({ price: 250000 }, NOW.toISOString());
      }),
    };
    const made = service({ roster, client });
    repositoryRef = made.repository;
    await expect(
      made.svc.refreshProperty("owner", "p1", null, OWNER_ACTOR),
    ).rejects.toThrow(/does not match/);
    expect(made.repository.quotaRemaining("2027-01")).toBe(49);
    expect(await made.repository.get("owner", "p1")).toBeNull();
    const listed = await made.svc.listEffective("owner");
    expect(listed.properties[0].value).toBeNull();
  });
});

describe("round 2 P2-B canonical identity", () => {
  const DECKER = "1900 W Decker, Orange, TX 77630";
  const aliasRoster = [
    { ownerId: "owner", propertyId: "1900-west-decker", name: "Decker west", canonicalAddress: DECKER },
    { ownerId: "owner", propertyId: "1900-w-decker", name: "Decker", canonicalAddress: DECKER },
  ];
  const estimateRecord = (propertyId, cents) => ({
    ownerId: "owner", propertyId, address: DECKER, estimateAddress: DECKER,
    estimateValueCents: cents, estimateSource: "rentcast",
    estimateRetrievedAt: NOW.toISOString(), manualValueCents: null,
  });

  it("known alias pair is one property, one count (identical $100k rows do not double)", async () => {
    const { svc } = service({
      roster: aliasRoster,
      records: [estimateRecord("1900-west-decker", 10000000), estimateRecord("1900-w-decker", 10000000)],
    });
    const listed = await svc.listEffective("owner");
    expect(listed.properties).toHaveLength(1);
    expect(listed.properties[0].propertyId).toBe("1900-w-decker");
    expect(listed.total).toMatchObject({
      totalCents: 10000000, valuedCount: 1, eligibleCount: 1, complete: true,
    });
    const units = groupRosterUnits([
      { property_id: "1900-west-decker", label: "Unit", address_street: "1900 W Decker", address_city: "Orange", address_state: "TX", address_zip: "77630" },
      { property_id: "1900-w-decker", label: "Unit", address_street: "1900 W Decker", address_city: "Orange", address_state: "TX", address_zip: "77630" },
    ]);
    expect(units).toHaveLength(1);
    expect(units[0]).toMatchObject({
      propertyId: "1900-w-decker", canonicalAddress: DECKER,
      sourcePropertyIds: ["1900-w-decker", "1900-west-decker"],
    });
  });

  it("incompatible alias collision is excluded and flagged; batch spends no quota; manual via alias resolves to one canonical row", async () => {
    const { svc, client, repository } = service({
      roster: aliasRoster,
      records: [estimateRecord("1900-west-decker", 10000000), estimateRecord("1900-w-decker", 12000000)],
    });
    const listed = await svc.listEffective("owner");
    expect(listed.properties[0]).toMatchObject({ value: null, valueConflict: true });
    expect(listed.total).toMatchObject({
      totalCents: null, valuedCount: 0, eligibleCount: 1, conflictCount: 1,
    });
    const batch = await svc.refreshAll("owner", OWNER_ACTOR);
    expect(batch).toMatchObject({ updated: 0, conflicts: 1, quotaRemaining: 50 });
    expect(client.fetchValueEstimate).not.toHaveBeenCalled();
    expect(repository.quotaRemaining("2027-01")).toBe(50);

    const manual = await svc.setManualOverride(
      "owner", "1900-west-decker", 11000000, null, OWNER_ACTOR,
    );
    expect(manual.record.propertyId).toBe("1900-w-decker");
    expect(manual.effective).toMatchObject({ valueCents: 11000000, source: "manual" });
    const rows = await repository.list("owner");
    expect(rows).toHaveLength(1);
    expect(rows[0].propertyId).toBe("1900-w-decker");
    // Superseded estimate provenance is in history, not lost.
    expect(repository.history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: "rentcast", valueCents: 10000000, address: DECKER }),
      ]),
    );
    const cleared = await svc.clearManualOverride("owner", "1900-west-decker", OWNER_ACTOR);
    expect(cleared.effective).toBeNull();
    expect(cleared.valueConflict).toBe(false);
  });

  it("alias -> canonical transition: value saved under alias is found, one override/refresh path", async () => {
    const roster = [
      { ownerId: "owner", propertyId: "1900-w-decker", name: "Decker", canonicalAddress: DECKER },
    ];
    const { svc, repository } = service({
      roster,
      records: [estimateRecord("1900-west-decker", 10000000)],
    });
    const listed = await svc.listEffective("owner");
    expect(listed.total).toMatchObject({ totalCents: 10000000, valuedCount: 1, eligibleCount: 1 });
    const manual = await svc.setManualOverride("owner", "1900-west-decker", 9000000, null, OWNER_ACTOR);
    expect(manual.record.propertyId).toBe("1900-w-decker");
    expect(await repository.list("owner")).toHaveLength(1);
    const refreshed = await svc.refreshProperty("owner", "1900-west-decker", null, OWNER_ACTOR);
    expect(refreshed.record.propertyId).toBe("1900-w-decker");
    expect(refreshed.effective).toMatchObject({ source: "manual", valueCents: 9000000 });
    const cleared = await svc.clearManualOverride("owner", "1900-w-decker", OWNER_ACTOR);
    expect(cleared.effective).toMatchObject({ source: "rentcast", valueCents: 25000000 });
  });

  it("unassigned/missing IDs are rejected before quota, even with an unassigned roster row", async () => {
    const roster = [
      ...ROSTER,
      { ownerId: "owner", propertyId: "unassigned", name: "?", canonicalAddress: "9 Nowhere St, Orange, TX 77630" },
    ];
    const { svc, client, repository } = service({ roster });
    for (const bad of ["unassigned", "  ", ""]) {
      await expect(svc.refreshProperty("owner", bad, null, OWNER_ACTOR)).rejects.toThrow();
      await expect(svc.setManualOverride("owner", bad, 100, null, OWNER_ACTOR)).rejects.toThrow();
      await expect(svc.clearManualOverride("owner", bad, OWNER_ACTOR)).rejects.toThrow();
    }
    expect(client.fetchValueEstimate).not.toHaveBeenCalled();
    expect(repository.quotaRemaining("2027-01")).toBe(50);
    const listed = await svc.listEffective("owner");
    expect(listed.properties.map((row) => row.propertyId)).toEqual(["p1", "p2"]);
  });

  it("competing unit addresses with equal labels are ambiguous deterministically and refuse quota", async () => {
    const unitA = { property_id: "p1", label: "Unit", address_street: "1 Main St", address_city: "Orange", address_state: "TX", address_zip: "77630" };
    const unitB = { property_id: "p1", label: "Unit", address_street: "22 Other St", address_city: "Orange", address_state: "TX", address_zip: "77630" };
    const forward = groupRosterUnits([unitA, unitB]);
    const reversed = groupRosterUnits([unitB, unitA]);
    expect(forward).toEqual(reversed);
    expect(forward[0]).toMatchObject({
      propertyId: "p1", canonicalAddress: null, addressAmbiguous: true,
      conflictingAddresses: [
        "1 Main St, Orange, TX 77630",
        "22 Other St, Orange, TX 77630",
      ],
    });

    const roster = [
      { ownerId: "owner", propertyId: "p1", name: "Unit", canonicalAddress: "1 Main St, Orange, TX 77630" },
      { ownerId: "owner", propertyId: "p1", name: "Unit", canonicalAddress: "22 Other St, Orange, TX 77630" },
    ];
    const { svc, client, repository } = service({ roster });
    await expect(svc.refreshProperty("owner", "p1", "1 Main St, Orange, TX 77630", OWNER_ACTOR))
      .rejects.toThrow(/different addresses/);
    expect(() =>
      repository.reserveQuota("owner", "2027-01", OWNER_ACTOR, "p1"),
    ).toThrow(/different addresses/);
    const batch = await svc.refreshAll("owner", OWNER_ACTOR);
    expect(batch).toMatchObject({ updated: 0, needsAddress: 1, quotaRemaining: 50 });
    expect(client.fetchValueEstimate).not.toHaveBeenCalled();
    expect(repository.quotaRemaining("2027-01")).toBe(50);
    // Manual requires the confirmed address; with it, it counts.
    await expect(svc.setManualOverride("owner", "p1", 10000000, null, OWNER_ACTOR))
      .rejects.toThrow(/different addresses/);
    // A third address matching neither unit is not a confirmation.
    await expect(svc.setManualOverride(
      "owner", "p1", 10000000, "33 Third St, Orange, TX 77630", OWNER_ACTOR,
    )).rejects.toThrow(/does not match any address/);
    const manual = await svc.setManualOverride(
      "owner", "p1", 10000000, "22 Other St, Orange, TX 77630", OWNER_ACTOR,
    );
    expect(manual.effective).toMatchObject({ valueCents: 10000000, source: "manual" });
    const listed = await svc.listEffective("owner");
    expect(listed.properties[0]).toMatchObject({ addressAmbiguous: true });
    expect(listed.properties[0].value).toMatchObject({ source: "manual" });
    expect(listed.total).toMatchObject({ totalCents: 10000000, ambiguousCount: 1 });
  });

  it("canonicalization is owner-scoped: another owner's alias record never joins", async () => {
    const roster = [
      { ownerId: "owner", propertyId: "1900-w-decker", name: "Decker", canonicalAddress: DECKER },
      { ownerId: "other", propertyId: "1900-west-decker", name: "Decker", canonicalAddress: DECKER },
    ];
    const { svc } = service({
      roster,
      records: [{ ...estimateRecord("1900-west-decker", 10000000), ownerId: "other" }],
    });
    const listed = await svc.listEffective("owner");
    expect(listed.properties).toHaveLength(1);
    expect(listed.properties[0].value).toBeNull();
    expect(listed.total.totalCents).toBeNull();
  });
});

describe("round 2 P2-C batch quota remaining", () => {
  const failingClient = () => ({
    fetchValueEstimate: vi.fn(async () => {
      throw new Error("RentCast request failed (status 500).");
    }),
  });

  it("final failed attempt at 49 reports 0 remaining, not 1", async () => {
    const quota = new AtomicQuotaCounter({ "2027-01": 49 });
    const { svc, repository } = service({
      quota, client: failingClient(), roster: [ROSTER[0]],
    });
    const result = await svc.refreshAll("owner", OWNER_ACTOR);
    expect(repository.quotaRemaining("2027-01")).toBe(0);
    expect(result).toMatchObject({ updated: 0, failed: 1, quotaRemaining: 0 });
    expect(result.summary).toMatch(/0 of 50 free requests left/);
    expect(result.summary).not.toMatch(/1 of 50/);
  });

  it("partial success then failure re-reads the authoritative counter", async () => {
    const quota = new AtomicQuotaCounter({ "2027-01": 47 });
    let calls = 0;
    const client = {
      fetchValueEstimate: vi.fn(async () => {
        calls += 1;
        if (calls === 2) throw new Error("RentCast request failed (status 500).");
        return parseRentCastValueEstimate({ price: 250000 }, NOW.toISOString());
      }),
    };
    const { svc, repository } = service({ quota, client });
    const result = await svc.refreshAll("owner", OWNER_ACTOR);
    expect(repository.quotaRemaining("2027-01")).toBe(1);
    expect(result).toMatchObject({ updated: 1, failed: 1, quotaRemaining: 1 });
    expect(result.summary).toMatch(/1 of 50 free requests left/);
  });

  it("quota re-read failure reports unknown remaining, never invented", async () => {
    const { svc, repository } = service({
      client: failingClient(), roster: [ROSTER[0]],
    });
    repository.quotaRemaining = async () => {
      throw new Error("counter read failed");
    };
    const result = await svc.refreshAll("owner", OWNER_ACTOR);
    expect(result).toMatchObject({ updated: 0, failed: 1, quotaRemaining: null });
    expect(result.summary).toMatch(/unknown/);
    expect(result.summary).not.toMatch(/\d+ of 50 free requests left/);
    // List surface likewise reports unknown instead of a number.
    const listed = await svc.listEffective("owner");
    expect(listed.quotaRemaining).toBeNull();
  });

  it("quota-exceeded batch still reports the proven 0 even if the re-read fails", async () => {
    const quota = new AtomicQuotaCounter({ "2027-01": 49 });
    const { svc, repository } = service({ quota });
    repository.quotaRemaining = async () => {
      throw new Error("counter read failed");
    };
    const result = await svc.refreshAll("owner", OWNER_ACTOR);
    expect(result).toMatchObject({ updated: 1, quotaRemaining: 0 });
    expect(result.summary).toMatch(/0 of 50 free requests left/);
  });
});

describe("round 2 Supabase repository canonical reads", () => {
  function fakeRepo(rows) {
    const calls = [];
    const chain = {
      select: () => chain,
      eq: () => chain,
      in: (column, values) => { calls.push([column, values]); return chain; },
      order: async () => ({ data: rows, error: null }),
    };
    const repo = new SupabasePropertyValueRepository({
      supabaseClient: { from: () => chain },
      serviceClient: {},
    });
    return { repo, calls };
  }
  const row = (propertyId, cents) => ({
    owner_id: "owner", property_id: propertyId,
    address: "1900 W Decker, Orange, TX 77630",
    estimate_address: "1900 W Decker, Orange, TX 77630",
    manual_address: null,
    estimate_value_cents: cents, estimate_range_low_cents: null,
    estimate_range_high_cents: null, estimate_source: "rentcast",
    estimate_retrieved_at: NOW.toISOString(),
    manual_value_cents: null, manual_set_at: null, updated_at: null,
  });

  it("get by alias fetches every resolving slug and returns the canonical record with provenance", async () => {
    const { repo, calls } = fakeRepo([row("1900-west-decker", 10000000)]);
    const record = await repo.get("owner", "1900-west-decker");
    expect(calls).toEqual([
      ["property_id", expect.arrayContaining(["1900-w-decker", "1900-west-decker"])],
    ]);
    expect(record).toMatchObject({
      propertyId: "1900-w-decker",
      estimateAddress: "1900 W Decker, Orange, TX 77630",
      valueConflict: false,
    });
    expect(mapPropertyValueRow(row("1900-west-decker", 1))).toMatchObject({
      canonicalPropertyId: "1900-w-decker",
      estimateAddress: "1900 W Decker, Orange, TX 77630",
    });
    expect(await repo.get("owner", "unassigned")).toBeNull();
  });

  it("get surfaces incompatible alias collision as a conflict, not a selected row", async () => {
    const { repo } = fakeRepo([
      row("1900-west-decker", 10000000),
      row("1900-w-decker", 12000000),
    ]);
    const record = await repo.get("owner", "1900-w-decker");
    expect(record.valueConflict).toBe(true);
    expect(effectivePropertyValue(record)).toBeNull();
  });
});

describe("round 3 P2-A correction race fence (PR #995 post-merge)", () => {
  const A = "1 Main St, Orange, TX 77630";
  const B = "22 Other St, Orange, TX 77630";
  const noCanonical = [
    { ownerId: "owner", propertyId: "p9", name: "House", canonicalAddress: null },
  ];

  function deferredClient(price = 250000) {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    return {
      release,
      client: {
        fetchValueEstimate: vi.fn(async () => {
          await gate;
          return parseRentCastValueEstimate({ price }, NOW.toISOString());
        }),
      },
    };
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("in-flight A correction + manual B + clear never revives A", async () => {
    const { client, release } = deferredClient();
    const { svc, repository } = service({ roster: noCanonical, client });
    const refresh = svc.refreshProperty("owner", "p9", A, OWNER_ACTOR);
    await tick(); await tick();
    expect(client.fetchValueEstimate).toHaveBeenCalledWith(A);
    const manual = await svc.setManualOverride("owner", "p9", 35000000, B, OWNER_ACTOR);
    expect(manual.effective).toMatchObject({ valueCents: 35000000, source: "manual" });
    release();
    const result = await refresh;
    expect(result.superseded).toBe(true);
    expect(result.effective).toMatchObject({ valueCents: 35000000, source: "manual" });
    expect(result.record.address).toBe(B);
    expect(result.record.manualAddress).toBe(B);
    // Quota reservation stayed charged.
    expect(repository.quotaRemaining("2027-01")).toBe(49);
    const cleared = await svc.clearManualOverride("owner", "p9", OWNER_ACTOR);
    expect(cleared.effective).toBeNull();
    expect(cleared.currentAddress).toBe(B);
    expect(cleared.needsRefresh).toBe(false);
    const listed = await svc.listEffective("owner");
    expect(listed.properties[0].value).toBeNull();
    expect(listed.total.valuedCount).toBe(0);
    // Superseded estimate provenance kept in history only.
    expect(repository.history).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "rentcast", address: A, superseded: true }),
    ]));
  });

  it("clear before the provider finishes also fences the stale response", async () => {
    const { client, release } = deferredClient();
    const { svc, repository } = service({ roster: noCanonical, client });
    const refresh = svc.refreshProperty("owner", "p9", A, OWNER_ACTOR);
    await tick(); await tick();
    await svc.setManualOverride("owner", "p9", 35000000, B, OWNER_ACTOR);
    const clearedFirst = await svc.clearManualOverride("owner", "p9", OWNER_ACTOR);
    expect(clearedFirst.effective).toBeNull();
    expect(clearedFirst.currentAddress).toBe(B);
    release();
    const result = await refresh;
    expect(result.superseded).toBe(true);
    expect(result.effective).toBeNull();
    const listed = await svc.listEffective("owner");
    expect(listed.properties[0]).toMatchObject({ value: null, currentAddress: B });
    expect(repository.quotaRemaining("2027-01")).toBe(49);
  });

  it("same-address manual update during flight fences, clear does not revive", async () => {
    const { client, release } = deferredClient();
    const { svc } = service({ roster: noCanonical, client });
    await svc.setManualOverride("owner", "p9", 30000000, B, OWNER_ACTOR);
    const refresh = svc.refreshProperty("owner", "p9", A, OWNER_ACTOR);
    await tick(); await tick();
    await svc.setManualOverride("owner", "p9", 35000000, B, OWNER_ACTOR);
    release();
    const result = await refresh;
    expect(result.superseded).toBe(true);
    expect(result.effective).toMatchObject({ valueCents: 35000000, source: "manual" });
    const cleared = await svc.clearManualOverride("owner", "p9", OWNER_ACTOR);
    expect(cleared.effective).toBeNull();
    expect(cleared.currentAddress).toBe(B);
  });

  it("ordinary same-address refresh and explicit new correction still apply", async () => {
    const { svc } = service({ roster: noCanonical });
    const first = await svc.refreshProperty("owner", "p9", A, OWNER_ACTOR);
    expect(first.superseded).toBe(false);
    expect(first.effective).toMatchObject({ valueCents: 25000000, source: "rentcast" });
    const again = await svc.refreshProperty("owner", "p9", null, OWNER_ACTOR);
    expect(again.superseded).toBe(false);
    expect(again.record.estimateAddress).toBe(A);
    // Explicit new correction with no intervening edit applies.
    const corrected = await svc.refreshProperty("owner", "p9", B, OWNER_ACTOR);
    expect(corrected.superseded).toBe(false);
    expect(corrected.record.address).toBe(B);
    expect(corrected.record.estimateAddress).toBe(B);
    expect(corrected.effective).toMatchObject({ valueCents: 25000000, source: "rentcast" });
  });
});

describe("round 3 P2-B conflicting clear (PR #995 post-merge)", () => {
  const DECKER = "1900 W Decker, Orange, TX 77630";
  const aliasRoster = [
    { ownerId: "owner", propertyId: "1900-w-decker", name: "Decker", canonicalAddress: DECKER },
  ];
  const row = (propertyId, estimateCents, manualCents = null) => ({
    ownerId: "owner", propertyId, address: DECKER,
    estimateValueCents: estimateCents, estimateAddress: DECKER,
    estimateSource: "rentcast", estimateRetrievedAt: NOW.toISOString(),
    manualValueCents: manualCents,
    manualAddress: manualCents == null ? null : DECKER,
    manualSetAt: manualCents == null ? null : NOW.toISOString(),
  });

  it("direct clear on conflicting alias estimates returns the conflict, agreeing with GET", async () => {
    const { svc } = service({
      roster: aliasRoster,
      records: [row("1900-w-decker", 10000000, 15000000), row("1900-west-decker", 20000000)],
    });
    const before = await svc.listEffective("owner");
    expect(before.properties[0]).toMatchObject({ value: null, valueConflict: true });
    const cleared = await svc.clearManualOverride("owner", "1900-w-decker", OWNER_ACTOR);
    expect(cleared.effective).toBeNull();
    expect(cleared.valueConflict).toBe(true);
    const after = await svc.listEffective("owner");
    expect(after.properties[0]).toMatchObject({ value: null, valueConflict: true });
    expect(after.total).toMatchObject({ valuedCount: 0, conflictCount: 1 });
  });

  it("clear that truly resolves a manual-only conflict returns the estimate", async () => {
    const { svc } = service({
      roster: aliasRoster,
      records: [row("1900-w-decker", 10000000, 15000000), row("1900-west-decker", 10000000)],
    });
    const cleared = await svc.clearManualOverride("owner", "1900-w-decker", OWNER_ACTOR);
    expect(cleared.valueConflict).toBe(false);
    expect(cleared.effective).toMatchObject({ valueCents: 10000000, source: "rentcast" });
  });

  it("Supabase repository clear assesses the atomic group payload, not one row", async () => {
    const sqlRow = (propertyId, estimateCents) => ({
      owner_id: "owner", property_id: propertyId, address: DECKER,
      estimate_address: DECKER, manual_address: null,
      estimate_value_cents: estimateCents, estimate_range_low_cents: null,
      estimate_range_high_cents: null, estimate_source: "rentcast",
      estimate_retrieved_at: NOW.toISOString(),
      manual_value_cents: null, manual_set_at: null,
      address_revision: 3, updated_at: null,
    });
    const repo = new SupabasePropertyValueRepository({
      supabaseClient: {
        rpc: async () => ({
          data: { records: [sqlRow("1900-w-decker", 10000000), sqlRow("1900-west-decker", 20000000)] },
          error: null,
        }),
      },
      serviceClient: {},
    });
    const record = await repo.clearManualOverride("owner", OWNER_ACTOR, "1900-w-decker");
    expect(record.valueConflict).toBe(true);
    expect(record.addressRevision).toBe(3);
    expect(effectivePropertyValue(record)).toBeNull();
  });

  it("Supabase repository saveEstimate passes the fence and surfaces superseded", async () => {
    const calls = [];
    const repo = new SupabasePropertyValueRepository({
      supabaseClient: {},
      serviceClient: {
        rpc: async (name, args) => {
          calls.push([name, args]);
          return {
            data: {
              superseded: true,
              records: [{
                owner_id: "owner", property_id: "p9", address: "22 Other St, Orange, TX 77630",
                estimate_address: null, manual_address: "22 Other St, Orange, TX 77630",
                estimate_value_cents: null, estimate_range_low_cents: null,
                estimate_range_high_cents: null, estimate_source: null,
                estimate_retrieved_at: null, manual_value_cents: 35000000,
                manual_set_at: NOW.toISOString(), address_revision: 1, updated_at: null,
              }],
            },
            error: null,
          };
        },
      },
    });
    const record = await repo.saveEstimate(
      "owner", OWNER_ACTOR, "p9", "1 Main St, Orange, TX 77630",
      { valueCents: 25000000, rangeLowCents: null, rangeHighCents: null, retrievedAt: NOW.toISOString(), rawPayload: null },
      true, 0,
    );
    expect(calls[0][1].p_expected_address_revision).toBe(0);
    expect(record.superseded).toBe(true);
    expect(record.manualValueCents).toBe(35000000);
    expect(record.address).toBe("22 Other St, Orange, TX 77630");
  });
});

describe("round 4 first-clear witness + batch superseded summary (PR #996 post-merge)", () => {
  const A = "1 Main St, Orange, TX 77630";
  const noCanonical = [
    { ownerId: "owner", propertyId: "p9", name: "House", canonicalAddress: null },
  ];
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  function deferredClient(price = 250000) {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    return {
      release,
      client: {
        fetchValueEstimate: vi.fn(async () => {
          await gate;
          return parseRentCastValueEstimate({ price }, NOW.toISOString());
        }),
      },
    };
  }

  it("clear on an absent group persists a witness that fences the pending first estimate", async () => {
    const { client, release } = deferredClient();
    const { svc, repository } = service({ roster: noCanonical, client });
    const refresh = svc.refreshProperty("owner", "p9", A, OWNER_ACTOR);
    await tick(); await tick();
    const cleared = await svc.clearManualOverride("owner", "p9", OWNER_ACTOR);
    expect(cleared.record.addressRevision).toBe(1);
    expect(cleared.effective).toBeNull();
    release();
    const result = await refresh;
    expect(result.superseded).toBe(true);
    expect(result.effective).toBeNull();
    expect(result.record.address).toBeNull();
    expect(repository.quotaRemaining("2027-01")).toBe(49);
    const listed = await svc.listEffective("owner");
    expect(listed.properties[0].value).toBeNull();
    expect(listed.total.valuedCount).toBe(0);
  });

  it("batch summary names superseded count and reason, charge kept", async () => {
    const roster = [
      { ownerId: "owner", propertyId: "p1", name: "Main St house", canonicalAddress: A },
    ];
    const { client, release } = deferredClient();
    const { svc } = service({ roster, client });
    const batch = svc.refreshAll("owner", OWNER_ACTOR);
    await tick(); await tick(); await tick();
    await svc.setManualOverride("owner", "p1", 35000000, A, OWNER_ACTOR);
    release();
    const result = await batch;
    expect(result.updated).toBe(0);
    expect(result.superseded).toBe(1);
    expect(result.quotaRemaining).toBe(49);
    expect(result.summary).toContain("Updated 0 properties");
    expect(result.summary).toContain(
      "1 was not applied because a newer confirmed value or address was saved while refreshing (the request still counts)",
    );
    expect(result.summary).toContain("49 of 50 free requests left this month");
  });
});
