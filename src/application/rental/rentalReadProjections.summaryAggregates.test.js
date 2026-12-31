// Slice 2B — getSummaryProjection rollback-switch tests.
//
// Proves, against a recording mock client (not by snapshotting source):
//   1. Default (env unset) is the LEGACY path: the paginated event fetch
//      runs, no rpc call happens, the response carries financialEvents and
//      NO financialAggregate field (byte-identical to before Slice 2B).
//   2. Env FORGE_RENTAL_SUMMARY_AGGREGATES=1 is the aggregate path: exactly
//      one rpc call with the function name, the effective owner, and the
//      Chicago reference date — and NO financial_events fetch at all (no
//      dual fetch). The response carries financialAggregate and an explicit
//      empty financialEvents list.
//   3. An RPC failure is fatal: the projection throws, with no fallback to
//      the raw path and no zeros — the error surfaces, exactly like a
//      failed event fetch in legacy mode.
//   4. An RPC that returns no data throws (never an empty success).
//   5. The switch is server-only: no query param or client flag can turn
//      it on (the projection takes no such input — proven by the default
//      test running with the env unset).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getSummaryProjection } from "./rentalReadProjections";
import { rentalReferenceDate } from "./rentalReferenceDate";

const OWNER_ID = "owner_1";
const AGGREGATE = {
  schemaVersion: 1,
  referenceDate: rentalReferenceDate(),
  totalEventCount: 1,
  portfolioMonths: [{ monthKey: "2026-11", collectedCents: 160000, expensesCents: 0, eligibleEventCount: 1 }],
  propertyGroups: [
    {
      rawPropertyId: "prop_a",
      eventCount: 1,
      capitalImprovementsCents: 0,
      periods: {
        monthToDate: { incomeCents: 0, operatingExpensesCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 },
        yearToDate: { incomeCents: 160000, operatingExpensesCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 },
        allTime: { incomeCents: 160000, operatingExpensesCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 },
      },
      expenseCategories: { monthToDate: [], yearToDate: [], allTime: [] },
      capitalCategories: { monthToDate: [], yearToDate: [], allTime: [] },
    },
  ],
  pre2014: { eventCount: 0, incomeCents: 0, operatingExpensesCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 },
  diagnostics: { ineligibleEventCount: 0, setupEchoEventCount: 0, excludedAcquisitionEventCount: 0, excludedAcquisitionCents: 0 },
};

// The day before the requested reference date (computed, not hardcoded —
// the suite must stay green whatever day it runs).
function previousDate(dateString) {
  const [year, month, day] = dateString.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
}
const EVENT_ROWS = [
  { id: "evt-1", event_date: "2026-11-01", amount: "1600.00", transaction_kind: "income", normalized_category: "rent", property_id: "prop_a", source_system: "rentec", source_record_id: "r1", status: "active", is_deleted: false, business_scope: "business", affects_noi: true, capitalized: false, owner_id: OWNER_ID },
  { id: "evt-2", event_date: "2026-11-02", amount: "50.00", transaction_kind: "expense", normalized_category: "repairs_maintenance", property_id: "prop_a", source_system: "rentec", source_record_id: "r2", status: "active", is_deleted: false, business_scope: "business", affects_noi: true, capitalized: false, owner_id: OWNER_ID },
];

function makeClient({ rpcData = AGGREGATE, rpcError = null } = {}) {
  const calls = { from: [], rpc: [], order: [] };
  function chainable(rows, table = null) {
    const chain = {
      select: () => chain,
      eq: () => chain,
      order: (column, options) => { calls.order.push({ table, column, ascending: options?.ascending }); return chain; },
      range: (start) => {
        // The legacy event fetch pages: page 1 returns the fixture rows,
        // later pages are empty (fewer than 1000 rows ends the loop).
        const page = start === 0 ? rows : [];
        return Promise.resolve({ data: page, error: null });
      },
      maybeSingle: () => Promise.resolve({ data: rows[0] ?? null, error: null }),
      then: (resolve) => Promise.resolve({ data: rows, error: null }).then(resolve),
    };
    return chain;
  }
  return {
    calls,
    from: (table) => {
      calls.from.push(table);
      // The projection selects specific columns per table; the mock returns
      // empty rows for every table except financial_events (legacy path).
      return chainable(table === "financial_events" ? EVENT_ROWS : [], table);
    },
    rpc: (name, params) => {
      calls.rpc.push({ name, params });
      return Promise.resolve({ data: rpcData, error: rpcError });
    },
    storage: { from: () => ({ createSignedUrl: () => Promise.resolve({ data: { signedUrl: "https://example.test/u1.jpg" }, error: null }) }) },
  };
}

describe("getSummaryProjection — Slice 2B rollback switch", () => {
  const originalEnv = process.env.FORGE_RENTAL_SUMMARY_AGGREGATES;

  beforeEach(() => {
    delete process.env.FORGE_RENTAL_SUMMARY_AGGREGATES;
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.FORGE_RENTAL_SUMMARY_AGGREGATES;
    else process.env.FORGE_RENTAL_SUMMARY_AGGREGATES = originalEnv;
  });

  it("defaults to the legacy path: paginated event fetch, no rpc, no financialAggregate field", async () => {
    const client = makeClient();
    const result = await getSummaryProjection({ supabaseClient: client, effectiveOwnerId: OWNER_ID, user: { id: "user-1" } });
    expect(client.calls.rpc).toEqual([]);
    expect(client.calls.from).toContain("financial_events");
    expect(result.financialEvents).toEqual(EVENT_ROWS);
    expect(result).not.toHaveProperty("financialAggregate");
    expect(result.success).toBe(true);
    // FR3 (P1.1): the legacy event read is id-ordered — the oracle's
    // first-seen category order follows the fetched row order, and the SQL
    // aggregate defines firstSeen as min(id), so the two agree only when
    // this read is ordered by id.
    expect(client.calls.order).toContainEqual({ table: "financial_events", column: "id", ascending: true });
  });

  it("with the env switch on: exactly one rpc call with the owner and the Chicago reference date, no event fetch", async () => {
    process.env.FORGE_RENTAL_SUMMARY_AGGREGATES = "1";
    const client = makeClient();
    const result = await getSummaryProjection({ supabaseClient: client, effectiveOwnerId: OWNER_ID, user: { id: "user-1" } });
    expect(client.calls.rpc).toEqual([
      {
        name: "rental_summary_financial_aggregates_v1",
        params: { p_owner_id: OWNER_ID, p_reference_date: rentalReferenceDate() },
      },
    ]);
    expect(client.calls.from).not.toContain("financial_events");
    expect(result.financialAggregate).toBe(AGGREGATE);
    expect(result.financialEvents).toEqual([]);
    expect(result.success).toBe(true);
  });

  it("an RPC failure is fatal: throws with no fallback to the raw path and no zeros", async () => {
    process.env.FORGE_RENTAL_SUMMARY_AGGREGATES = "1";
    const client = makeClient({ rpcData: null, rpcError: new Error("rpc down") });
    await expect(
      getSummaryProjection({ supabaseClient: client, effectiveOwnerId: OWNER_ID, user: { id: "user-1" } }),
    ).rejects.toThrow("rpc down");
    expect(client.calls.from).not.toContain("financial_events");
  });

  it("an RPC that returns no data throws instead of returning an empty success", async () => {
    process.env.FORGE_RENTAL_SUMMARY_AGGREGATES = "1";
    const client = makeClient({ rpcData: null, rpcError: null });
    await expect(
      getSummaryProjection({ supabaseClient: client, effectiveOwnerId: OWNER_ID, user: { id: "user-1" } }),
    ).rejects.toThrow(/no data/);
  });

  it("an RPC that returns a wrong-date aggregate throws: the date is checked at the server boundary before success", async () => {
    process.env.FORGE_RENTAL_SUMMARY_AGGREGATES = "1";
    const wrongDate = { ...AGGREGATE, referenceDate: previousDate(rentalReferenceDate()) };
    const client = makeClient({ rpcData: wrongDate });
    await expect(
      getSummaryProjection({ supabaseClient: client, effectiveOwnerId: OWNER_ID, user: { id: "user-1" } }),
    ).rejects.toThrow(/does not match requested date/);
    expect(client.calls.from).not.toContain("financial_events");
  });

  it("an RPC that returns a malformed aggregate throws instead of returning a partial success", async () => {
    process.env.FORGE_RENTAL_SUMMARY_AGGREGATES = "1";
    const cases = {
      "missing diagnostics": { ...AGGREGATE, diagnostics: undefined },
      "unsafe cents": {
        ...AGGREGATE,
        portfolioMonths: [{ monthKey: "2026-11", collectedCents: 9007199254740992, expensesCents: 0, eligibleEventCount: 1 }],
      },
      "non-calendar date": { ...AGGREGATE, referenceDate: "2026-02-30" },
      "counts do not reconcile": { ...AGGREGATE, totalEventCount: 99 },
      "duplicate rawPropertyId": {
        ...AGGREGATE,
        propertyGroups: [AGGREGATE.propertyGroups[0], AGGREGATE.propertyGroups[0]],
        totalEventCount: 2,
      },
      "string payload": "not-an-aggregate",
    };
    for (const [label, rpcData] of Object.entries(cases)) {
      const client = makeClient({ rpcData });
      await expect(
        getSummaryProjection({ supabaseClient: client, effectiveOwnerId: OWNER_ID, user: { id: "user-1" } }),
        label,
      ).rejects.toThrow();
      expect(client.calls.from, label).not.toContain("financial_events");
    }
  });

  it("any other env value keeps the legacy path (only the exact opt-in switches)", async () => {
    process.env.FORGE_RENTAL_SUMMARY_AGGREGATES = "true";
    const client = makeClient();
    const result = await getSummaryProjection({ supabaseClient: client, effectiveOwnerId: OWNER_ID, user: { id: "user-1" } });
    expect(client.calls.rpc).toEqual([]);
    expect(result.financialEvents).toEqual(EVENT_ROWS);
  });
});
