import { describe, expect, it, vi } from "vitest";
import { fetchAllOwnerFinancialEvents } from "./fetchAllOwnerFinancialEvents.js";

function row(id) {
  return { id, event_date: "2021-01-01", amount: 1, transaction_kind: "income" };
}

function mockDatabase(pages) {
  let callIndex = 0;
  const calls = [];
  const orderCalls = [];
  return {
    from: (table) => {
      if (table !== "financial_events") throw new Error(`Unexpected table: ${table}`);
      const eqCalls = [];
      const node = {
        eq: (...args) => { eqCalls.push(args); return node; },
        order: (...args) => { orderCalls.push(args); return node; },
        range: (start, end) => {
          calls.push({ start, end, eqCalls: [...eqCalls] });
          const data = pages[callIndex] || [];
          callIndex += 1;
          return Promise.resolve({ data, error: null });
        },
      };
      return { select: () => node };
    },
    __calls: calls,
    __orderCalls: orderCalls,
  };
}

// A mock that models PostgREST faithfully enough for the ordering proof:
// it holds the FULL row set (deliberately shuffled), applies .order()
// before .range(), and slices stable pages from the ordered set — so a
// helper that forgets the order (or pages an unordered read) returns the
// shuffled order instead of id order.
function orderedStoreMock(allRows) {
  const calls = [];
  const orderCalls = [];
  let ordered = null;
  return {
    from: (table) => {
      if (table !== "financial_events") throw new Error(`Unexpected table: ${table}`);
      const node = {
        eq: () => node,
        order: (column, { ascending } = {}) => {
          orderCalls.push([column, ascending]);
          ordered = [...allRows].sort((a, b) => {
            if (a[column] === b[column]) return 0;
            const before = a[column] < b[column] ? -1 : 1;
            return ascending === false ? -before : before;
          });
          return node;
        },
        range: (start, end) => {
          calls.push({ start, end });
          const data = (ordered ?? allRows).slice(start, end + 1);
          return Promise.resolve({ data, error: null });
        },
      };
      return { select: () => node };
    },
    __calls: calls,
    __orderCalls: orderCalls,
  };
}

describe("fetchAllOwnerFinancialEvents", () => {
  it("returns everything in a single page when there are fewer rows than the page size", async () => {
    const database = mockDatabase([[row("a"), row("b")]]);
    const rows = await fetchAllOwnerFinancialEvents(database, "owner_1");
    expect(rows).toEqual([row("a"), row("b")]);
    expect(database.__calls).toHaveLength(1);
  });

  it("paginates across multiple pages until a short page is returned", async () => {
    const fullPage = Array.from({ length: 1000 }, (_, i) => row(`row_${i}`));
    const lastPage = [row("last_1"), row("last_2")];
    const database = mockDatabase([fullPage, lastPage]);
    const rows = await fetchAllOwnerFinancialEvents(database, "owner_1");
    expect(rows).toHaveLength(1002);
    expect(rows[1000]).toEqual(row("last_1"));
    expect(database.__calls).toEqual([
      { start: 0, end: 999, eqCalls: [["owner_id", "owner_1"]] },
      { start: 1000, end: 1999, eqCalls: [["owner_id", "owner_1"]] },
    ]);
  });

  it("stops after an exact-page-size-multiple total by seeing one final empty page", async () => {
    const fullPage = Array.from({ length: 1000 }, (_, i) => row(`row_${i}`));
    const database = mockDatabase([fullPage, []]);
    const rows = await fetchAllOwnerFinancialEvents(database, "owner_1");
    expect(rows).toHaveLength(1000);
    expect(database.__calls).toHaveLength(2);
  });

  it("scopes every page to the given owner id", async () => {
    const database = mockDatabase([[row("a")]]);
    await fetchAllOwnerFinancialEvents(database, "owner_42");
    expect(database.__calls[0].eqCalls).toEqual([["owner_id", "owner_42"]]);
  });

  it("propagates a database error instead of silently returning a partial result", async () => {
    const database = {
      from: () => ({
        select: () => ({
          eq: () => ({ range: () => Promise.resolve({ data: null, error: new Error("boom") }) }),
        }),
      }),
    };
    await expect(fetchAllOwnerFinancialEvents(database, "owner_1")).rejects.toThrow("boom");
  });

  it("returns an empty array when the owner has no rows at all", async () => {
    const database = mockDatabase([[]]);
    const rows = await fetchAllOwnerFinancialEvents(database, "owner_1");
    expect(rows).toEqual([]);
  });

  it("requests no ORDER BY by default — other callers keep their existing read", async () => {
    const database = mockDatabase([[row("a"), row("b")]]);
    await fetchAllOwnerFinancialEvents(database, "owner_1");
    expect(database.__orderCalls).toEqual([]);
  });

  it("requests order by id when { order: 'id' } is passed (FR3 P1.1)", async () => {
    const database = mockDatabase([[row("a"), row("b")]]);
    const rows = await fetchAllOwnerFinancialEvents(database, "owner_1", { order: "id" });
    expect(rows).toEqual([row("a"), row("b")]);
    expect(database.__orderCalls).toEqual([["id", { ascending: true }]]);
  });

  it("propagates a database error from the order step instead of silently returning a partial result", async () => {
    const database = {
      from: () => ({
        select: () => ({
          eq: () => ({
            order: () => ({ range: () => Promise.resolve({ data: null, error: new Error("boom") }) }),
          }),
        }),
      }),
    };
    await expect(fetchAllOwnerFinancialEvents(database, "owner_1", { order: "id" })).rejects.toThrow("boom");
  });

  it("returns id-ordered rows across page boundaries, identically on repeat reads (FR3 P1.1)", async () => {
    // 2,500 rows — three pages — deliberately shuffled, so only an
    // id-ordered read can return them sorted; an unordered read returns
    // the shuffled order, and unstable page boundaries would move rows
    // between pages on the second fetch.
    const ids = Array.from({ length: 2500 }, (_, i) => `evt-${String(i + 1).padStart(5, "0")}`);
    const shuffled = [...ids].reverse().map((id) => row(id));
    const expected = ids.map((id) => row(id));
    const database = orderedStoreMock(shuffled);
    const first = await fetchAllOwnerFinancialEvents(database, "owner_1", { order: "id" });
    expect(first).toEqual(expected);
    expect(database.__orderCalls).toEqual([["id", true], ["id", true], ["id", true]]);
    expect(database.__calls).toEqual([
      { start: 0, end: 999 },
      { start: 1000, end: 1999 },
      { start: 2000, end: 2999 },
    ]);
    // A second full fetch (a later read, after the first) returns the
    // exact same order — the page boundaries do not move between reads.
    const second = await fetchAllOwnerFinancialEvents(database, "owner_1", { order: "id" });
    expect(second).toEqual(expected);
    expect(second).toEqual(first);
  });

  it("without the order option the same store returns the shuffled order (the mock proves the order, not the fixture)", async () => {
    const ids = Array.from({ length: 5 }, (_, i) => `evt-${String(i + 1).padStart(5, "0")}`);
    const shuffled = [...ids].reverse().map((id) => row(id));
    const database = orderedStoreMock(shuffled);
    const rows = await fetchAllOwnerFinancialEvents(database, "owner_1");
    expect(rows.map((r) => r.id)).toEqual([...ids].reverse());
    expect(database.__orderCalls).toEqual([]);
  });
});
