import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const authenticated = { user: { id: "owner_1" }, supabaseClient: {} };
const unauthenticatedResponse = { response: new Response(JSON.stringify({ error: "Authenticated owner id is required." }), { status: 401 }) };
const createAuthenticatedForgeApplication = vi.fn(async () => authenticated);
vi.mock("@/lib/supabase/createAuthenticatedForgeApplication", () => ({ createAuthenticatedForgeApplication: (...args) => createAuthenticatedForgeApplication(...args) }));

const inventory = vi.fn();
const financialHistoryTransactions = vi.fn();
vi.mock("@/domains/rentec-rental-migration/rentec-api.client", () => ({
  createRentecApiClient: () => ({ inventory: (...args) => inventory(...args), financialHistoryTransactions: (...args) => financialHistoryTransactions(...args) }),
}));

import { POST } from "./route.js";

function request(body) {
  return new NextRequest("https://forge.test/api/rental/rentec-financial-history-import-approve", { method: "POST", body: JSON.stringify({ cutoffDate: "1900-01-01", ...body }) });
}

// Existing tests predate the cutoff: the merged "1900-01-01" default above keeps their
// expectations intact. Tests for the cutoff itself use this helper to send no cutoff at all.
function requestWithoutCutoff(body) {
  return new NextRequest("https://forge.test/api/rental/rentec-financial-history-import-approve", { method: "POST", body: JSON.stringify(body) });
}

function requestRaw(text) {
  return new NextRequest("https://forge.test/api/rental/rentec-financial-history-import-approve", { method: "POST", body: text });
}

function mockDatabase({ financialEvents = [], rpcImpl } = {}) {
  const rpc = vi.fn(rpcImpl || (async () => ({ data: { status: "applied", insertedCount: 1, skippedCount: 0 }, error: null })));
  return {
    from: (table) => {
      if (table === "financial_events") return { select: () => ({ eq: () => ({ range: () => Promise.resolve({ data: financialEvents, error: null }) }) }) };
      throw new Error(`Unexpected table: ${table}`);
    },
    rpc,
  };
}

const oneProperty = { propertyIds: ["10"], propertyReferences: [{ id: "10", label: "1218 Wagner St" }] };

function rentecRow(overrides = {}) {
  return {
    transactionId: "500", splitId: null, propertyId: "10", renterId: "7", amountCents: 100000,
    transactionDate: "2021-04-01", categoryId: "9", categoryName: "Rental Income", bankId: null,
    rentecOwnerId: null, vendorId: null, checkNum: null, pmtType: null, notes: null, ...overrides,
  };
}

describe("rentec financial history import approve route", () => {
  beforeEach(() => { vi.clearAllMocks(); createAuthenticatedForgeApplication.mockResolvedValue(authenticated); });

  it("rejects unauthenticated callers, never calling Rentec", async () => {
    createAuthenticatedForgeApplication.mockResolvedValueOnce(unauthenticatedResponse);
    const response = await POST(request({ sourceRecordIds: ["500:none"] }));
    expect(response.status).toBe(401);
    expect(inventory).not.toHaveBeenCalled();
  });

  it("requires at least one sourceRecordId", async () => {
    const response = await POST(request({ sourceRecordIds: [] }));
    expect(response.status).toBe(400);
  });

  it("approves a fresh safe-missing row and calls the RPC with the recomputed financial_events row, not client-supplied facts", async () => {
    const rpc = vi.fn(async () => ({ data: { status: "applied", insertedCount: 1, skippedCount: 0 }, error: null }));
    createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ rpcImpl: rpc }) });
    inventory.mockResolvedValueOnce(oneProperty);
    financialHistoryTransactions.mockResolvedValueOnce({ page: 1, moreRecords: false, transactions: [rentecRow()] });
    const response = await POST(request({ sourceRecordIds: ["500:none"], amount: 999999, transactionKind: "expense" }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.insertedCount).toBe(1);
    expect(rpc).toHaveBeenCalledTimes(1);
    const [, params] = rpc.mock.calls[0];
    expect(params.p_owner_id).toBe("owner_1");
    expect(params.p_rows[0]).toMatchObject({ amount: 1000, transaction_kind: "income", source_record_id: "500:none" });
  });

  // RENTEC-01-FIX #1: a single Rentec row against two financially-identical existing legacy rows is
  // reconciled by count and comes back alreadyRepresented (not ambiguous) — but it's still correctly
  // rejected here, because alreadyRepresented rows are never bulk-approvable either, same as before.
  it("rejects a row that fresh reclassification resolves as alreadyRepresented, rather than approving it", async () => {
    const existingA = { id: "a", property_id: "1218-wagner-st", event_date: "2021-04-01", description: "Rental Income", amount: 1000, transaction_kind: "income", normalized_category: "rental_income", source_system: "rentec", source_record_id: "rentec-a", status: "active", is_deleted: false };
    const existingB = { ...existingA, id: "b", source_record_id: "rentec-b" };
    createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: [existingA, existingB] }) });
    inventory.mockResolvedValueOnce(oneProperty);
    financialHistoryTransactions.mockResolvedValueOnce({ page: 1, moreRecords: false, transactions: [rentecRow()] });
    const response = await POST(request({ sourceRecordIds: ["500:none"] }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.insertedCount).toBe(0);
    expect(body.rejected).toEqual([{ sourceRecordId: "500:none", outcome: "alreadyRepresented", reason: expect.stringContaining("alreadyRepresented") }]);
  });

  // RENTEC-01-FIX #1: 2 Rentec rows against 1 existing legacy row - only one is genuinely missing.
  // Requesting approval for BOTH must approve exactly the one fresh reclassification calls
  // safeMissing, and reject the other (now alreadyRepresented), never both or neither.
  it("cardinality-safe reconciliation at approval time: of two identical Rentec rows against one existing row, exactly one is approved and the other rejected", async () => {
    const rpc = vi.fn(async () => ({ data: { status: "applied", insertedCount: 1, skippedCount: 0 }, error: null }));
    const existingA = { id: "a", property_id: "1218-wagner-st", event_date: "2021-04-01", description: "Rental Income", amount: 1000, transaction_kind: "income", normalized_category: "rental_income", source_system: "rentec", source_record_id: "rentec-a", status: "active", is_deleted: false };
    createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: [existingA], rpcImpl: rpc }) });
    inventory.mockResolvedValueOnce(oneProperty);
    financialHistoryTransactions.mockResolvedValueOnce({
      page: 1, moreRecords: false,
      transactions: [rentecRow({ transactionId: "500" }), rentecRow({ transactionId: "501" })],
    });
    const response = await POST(request({ sourceRecordIds: ["500:none", "501:none"] }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.insertedCount).toBe(1);
    expect(body.rejected).toHaveLength(1);
    expect(body.rejected[0].reason).toContain("alreadyRepresented");
  });

  it("rejects a conflict row rather than approving it", async () => {
    createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
    inventory.mockResolvedValueOnce(oneProperty);
    financialHistoryTransactions.mockResolvedValueOnce({ page: 1, moreRecords: false, transactions: [rentecRow({ amountCents: -50000 })] });
    const response = await POST(request({ sourceRecordIds: ["500:none"] }));
    const body = await response.json();
    expect(body.insertedCount).toBe(0);
    expect(body.rejected[0].reason).toContain("conflict");
  });

  it("rejects a requested sourceRecordId that no longer appears in a fresh Rentec fetch", async () => {
    createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
    inventory.mockResolvedValueOnce(oneProperty);
    financialHistoryTransactions.mockResolvedValueOnce({ page: 1, moreRecords: false, transactions: [] });
    const response = await POST(request({ sourceRecordIds: ["500:none"] }));
    const body = await response.json();
    expect(body.insertedCount).toBe(0);
    expect(body.rejected[0].reason).toContain("no longer present");
  });

  it("never calls the RPC when nothing survives fresh reclassification as safe missing", async () => {
    const rpc = vi.fn();
    createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ rpcImpl: rpc }) });
    inventory.mockResolvedValueOnce(oneProperty);
    financialHistoryTransactions.mockResolvedValueOnce({ page: 1, moreRecords: false, transactions: [] });
    await POST(request({ sourceRecordIds: ["500:none"] }));
    expect(rpc).not.toHaveBeenCalled();
  });

  it("approving the same already-imported row again is a no-op, since a fresh fetch now classifies it as already represented", async () => {
    const alreadyImported = {
      id: "evt-2", source_system: "rentec_api", source_record_id: "500:none",
      property_id: "1218-wagner-st", event_date: "2021-04-01", amount: 1000, transaction_kind: "income", normalized_category: "rental_income",
      status: "active", is_deleted: false,
    };
    createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: [alreadyImported] }) });
    inventory.mockResolvedValueOnce(oneProperty);
    financialHistoryTransactions.mockResolvedValueOnce({ page: 1, moreRecords: false, transactions: [rentecRow()] });
    const response = await POST(request({ sourceRecordIds: ["500:none"] }));
    const body = await response.json();
    expect(body.insertedCount).toBe(0);
    expect(body.rejected[0].reason).toContain("alreadyRepresented");
  });

  it("keeps two splits of the same transaction as two separate approved rows", async () => {
    const rpc = vi.fn(async () => ({ data: { status: "applied", insertedCount: 2, skippedCount: 0 }, error: null }));
    createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ rpcImpl: rpc }) });
    inventory.mockResolvedValueOnce(oneProperty);
    financialHistoryTransactions.mockResolvedValueOnce({
      page: 1, moreRecords: false,
      transactions: [rentecRow({ splitId: "1", amountCents: 80000 }), rentecRow({ splitId: "2", categoryName: "CAM Income", categoryId: "2", amountCents: 20000 })],
    });
    const response = await POST(request({ sourceRecordIds: ["500:1", "500:2"] }));
    const body = await response.json();
    expect(body.insertedCount).toBe(2);
    const [, params] = rpc.mock.calls[0];
    expect(params.p_rows.map((row) => row.source_record_id)).toEqual(["500:1", "500:2"]);
  });

  it("scopes the fresh financial_events re-read to the authenticated owner id", async () => {
    const eqCalls = [];
    const db = {
      from: (table) => { if (table === "financial_events") return { select: () => ({ eq: (...args) => { eqCalls.push(args); return { range: () => Promise.resolve({ data: [], error: null }) }; } }) }; throw new Error(table); },
      rpc: vi.fn(async () => ({ data: { status: "applied", insertedCount: 1, skippedCount: 0 }, error: null })),
    };
    createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: db });
    inventory.mockResolvedValueOnce(oneProperty);
    financialHistoryTransactions.mockResolvedValueOnce({ page: 1, moreRecords: false, transactions: [rentecRow()] });
    await POST(request({ sourceRecordIds: ["500:none"] }));
    expect(eqCalls).toContainEqual(["owner_id", "owner_1"]);
  });

  it("concurrent approval: two overlapping approval calls for the same row both succeed, with the second converging to zero net inserts via the RPC's own on-conflict-do-nothing behavior", async () => {
    // The route never does its own read-then-write two-step insert — every approved row goes
    // through a single RPC call, so there is no app-level race window; the real concurrency
    // guarantee is financial_events' unique index plus the RPC's on-conflict-do-nothing (verified
    // in the migration test). This asserts the route handles that outcome gracefully rather than
    // erroring or double-counting when the RPC reports a row as already present.
    const rpc = vi.fn()
      .mockResolvedValueOnce({ data: { status: "applied", insertedCount: 1, skippedCount: 0 }, error: null })
      .mockResolvedValueOnce({ data: { status: "applied", insertedCount: 0, skippedCount: 1 }, error: null });
    const db = mockDatabase({ rpcImpl: rpc });
    createAuthenticatedForgeApplication.mockResolvedValue({ ...authenticated, supabaseClient: db });
    inventory.mockResolvedValue(oneProperty);
    financialHistoryTransactions.mockResolvedValue({ page: 1, moreRecords: false, transactions: [rentecRow()] });

    const [first, second] = await Promise.all([
      POST(request({ sourceRecordIds: ["500:none"] })),
      POST(request({ sourceRecordIds: ["500:none"] })),
    ]);
    const firstBody = await first.json();
    const secondBody = await second.json();
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect([firstBody.insertedCount, secondBody.insertedCount].sort()).toEqual([0, 1]);
    expect([firstBody.skippedCount, secondBody.skippedCount].sort()).toEqual([0, 1]);
  });

  it("returns an error response if the RPC fails, without silently swallowing it", async () => {
    createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ rpcImpl: async () => ({ data: null, error: new Error("boom") }) }) });
    inventory.mockResolvedValueOnce(oneProperty);
    financialHistoryTransactions.mockResolvedValueOnce({ page: 1, moreRecords: false, transactions: [rentecRow()] });
    const response = await POST(request({ sourceRecordIds: ["500:none"] }));
    expect(response.status).toBe(500);
  });

  describe("Commissions exclusion (RENTEC-01-FIX follow-up: real-estate-purchase collision risk)", () => {
    it("rejects a Commissions-category row even though fresh classification says safeMissing, and never calls the RPC for it", async () => {
      const rpc = vi.fn();
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ rpcImpl: rpc }) });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({
        page: 1, moreRecords: false,
        transactions: [rentecRow({ categoryName: "Commissions (Purchase Price)", categoryId: "1", amountCents: -11250000 })],
      });
      const response = await POST(request({ sourceRecordIds: ["500:none"] }));
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.insertedCount).toBe(0);
      expect(rpc).not.toHaveBeenCalled();
      expect(body.rejected).toEqual([{ sourceRecordId: "500:none", outcome: "rejected", reason: expect.stringContaining("Commissions") }]);
    });

    it("approves a non-Commissions row in the same batch while rejecting the Commissions one", async () => {
      const rpc = vi.fn(async () => ({ data: { status: "applied", insertedCount: 1, skippedCount: 0 }, error: null }));
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ rpcImpl: rpc }) });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({
        page: 1, moreRecords: false,
        transactions: [
          rentecRow({ transactionId: "500", categoryName: "Commissions", categoryId: "1", amountCents: -11250000 }),
          rentecRow({ transactionId: "501", categoryName: "Rental Income", categoryId: "9", amountCents: 100000 }),
        ],
      });
      const response = await POST(request({ sourceRecordIds: ["500:none", "501:none"] }));
      const body = await response.json();
      expect(body.insertedCount).toBe(1);
      expect(body.rejected).toEqual([{ sourceRecordId: "500:none", outcome: "rejected", reason: expect.stringContaining("Commissions") }]);
      const [, params] = rpc.mock.calls[0];
      expect(params.p_rows).toHaveLength(1);
      expect(params.p_rows[0].source_record_id).toBe("501:none");
    });
  });

  describe("income/expense totals in the response", () => {
    it("reports the income and expense dollar totals of the rows sent to the RPC", async () => {
      // The RPC receipt must account for the whole 2-row chunk (inserted +
      // skipped == chunk length — the RPC's own contract, enforced by the
      // route since fix round 5): a 1-row receipt for a 2-row chunk is
      // malformed and fails the chunk, so the mock returns both rows inserted.
      const rpc = vi.fn(async () => ({ data: { status: "applied", insertedCount: 2, skippedCount: 0 }, error: null }));
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ rpcImpl: rpc }) });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({
        page: 1, moreRecords: false,
        transactions: [
          rentecRow({ transactionId: "500", categoryName: "Rental Income", categoryId: "9", amountCents: 100000 }),
          rentecRow({ transactionId: "501", categoryName: "Repairs", categoryId: "4", amountCents: -20000 }),
        ],
      });
      const response = await POST(request({ sourceRecordIds: ["500:none", "501:none"] }));
      const body = await response.json();
      expect(body.incomeCents).toBe(100000);
      expect(body.expenseCents).toBe(20000);
    });

    it("reports zero income/expense totals when nothing is approved", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({ page: 1, moreRecords: false, transactions: [] });
      const response = await POST(request({ sourceRecordIds: ["500:none"] }));
      const body = await response.json();
      expect(body.incomeCents).toBe(0);
      expect(body.expenseCents).toBe(0);
    });
  });

  describe("zero-amount exclusion (a $0 row would otherwise block the whole batch's RPC call)", () => {
    it("rejects a $0.00 row even though fresh classification says safeMissing, and never calls the RPC for it alone", async () => {
      const rpc = vi.fn();
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ rpcImpl: rpc }) });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({ page: 1, moreRecords: false, transactions: [rentecRow({ amountCents: 0 })] });
      const response = await POST(request({ sourceRecordIds: ["500:none"] }));
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.insertedCount).toBe(0);
      expect(rpc).not.toHaveBeenCalled();
      expect(body.rejected).toEqual([{ sourceRecordId: "500:none", outcome: "rejected", reason: expect.stringContaining("no positive amount") }]);
    });

    it("approves the rest of a batch while excluding only the $0.00 row within it", async () => {
      const rpc = vi.fn(async () => ({ data: { status: "applied", insertedCount: 1, skippedCount: 0 }, error: null }));
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ rpcImpl: rpc }) });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({
        page: 1, moreRecords: false,
        transactions: [
          rentecRow({ transactionId: "500", amountCents: 0 }),
          rentecRow({ transactionId: "501", amountCents: 100000 }),
        ],
      });
      const response = await POST(request({ sourceRecordIds: ["500:none", "501:none"] }));
      const body = await response.json();
      expect(body.insertedCount).toBe(1);
      expect(body.rejected).toEqual([{ sourceRecordId: "500:none", outcome: "rejected", reason: expect.stringContaining("no positive amount") }]);
      const [, params] = rpc.mock.calls[0];
      expect(params.p_rows).toHaveLength(1);
      expect(params.p_rows[0].source_record_id).toBe("501:none");
    });
  });

  describe("date cutoff (delta import)", () => {
    // Prior history anchoring the default cutoff at 2026-08-23. The stored event differs
    // from the fetched row in amount and source_record_id, so nothing evidence-matches —
    // the only thing standing between the row and approval is the cutoff itself.
    const priorHistory = [
      { id: "evt-api", property_id: "1218-wagner-st", event_date: "2026-08-23", description: "Rental Income", amount: 500, transaction_kind: "income", normalized_category: "rental_income", source_system: "rentec_api", source_record_id: "other:none", status: "active", is_deleted: false },
    ];

    it("rejects a pre-cutoff row even when hand-constructed, and never calls the RPC for it", async () => {
      const rpc = vi.fn();
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: priorHistory, rpcImpl: rpc }) });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({ page: 1, moreRecords: false, transactions: [rentecRow({ transactionDate: "2026-08-23" })] });
      const response = await POST(request({ sourceRecordIds: ["500:none"], cutoffDate: "2026-08-23" }));
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.insertedCount).toBe(0);
      expect(rpc).not.toHaveBeenCalled();
      expect(body.rejected).toEqual([{ sourceRecordId: "500:none", outcome: "excludedByCutoff", reason: expect.stringContaining("cutoff") }]);
    });

    it("an explicit cutoff earlier than the row's date lets the row through", async () => {
      const rpc = vi.fn(async () => ({ data: { status: "applied", insertedCount: 1, skippedCount: 0 }, error: null }));
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: priorHistory, rpcImpl: rpc }) });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({ page: 1, moreRecords: false, transactions: [rentecRow({ transactionDate: "2026-08-23" })] });
      const response = await POST(request({ sourceRecordIds: ["500:none"], cutoffDate: "2026-08-01" }));
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.insertedCount).toBe(1);
      expect(body.cutoffDate).toBe("2026-08-01");
    });

    it("requires the explicit cutoffDate from the preview — omitting it is a 400, never a silent recompute of the default", async () => {
      const rpc = vi.fn();
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: priorHistory, rpcImpl: rpc }) });
      const response = await POST(requestWithoutCutoff({ sourceRecordIds: ["500:none"] }));
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toMatch(/cutoffDate/);
      expect(inventory).not.toHaveBeenCalled();
      expect(rpc).not.toHaveBeenCalled();
    });

    it("fails closed with 400 when the owner has no prior Rentec history and no explicit cutoff", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
      const response = await POST(requestWithoutCutoff({ sourceRecordIds: ["500:none"] }));
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toMatch(/cutoffDate/);
    });

    it("fails closed with 400 on an invalid explicit cutoff, before calling Rentec", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
      const response = await POST(request({ sourceRecordIds: ["500:none"], cutoffDate: "not-a-date" }));
      expect(response.status).toBe(400);
      expect(inventory).not.toHaveBeenCalled();
    });
  });

  describe("strict request-body and cutoff validation (fix round 1, P1.3)", () => {
    it("rejects malformed JSON with 400, not a 500", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
      const response = await POST(requestRaw("{not json"));
      expect(response.status).toBe(400);
      expect(inventory).not.toHaveBeenCalled();
    });

    it("rejects a JSON array body with 400", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
      const response = await POST(requestRaw("[{\"sourceRecordIds\":[\"500:none\"]}]"));
      expect(response.status).toBe(400);
      expect(inventory).not.toHaveBeenCalled();
    });

    it("rejects an array cutoffDate instead of coercing it", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
      const response = await POST(request({ sourceRecordIds: ["500:none"], cutoffDate: ["2026-08-23"] }));
      expect(response.status).toBe(400);
      expect(inventory).not.toHaveBeenCalled();
    });

    it("rejects a blank cutoffDate instead of treating it as omitted", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
      const response = await POST(request({ sourceRecordIds: ["500:none"], cutoffDate: "" }));
      expect(response.status).toBe(400);
      expect(inventory).not.toHaveBeenCalled();
    });
  });

  describe("pinned-cutoff approval (fix round 1, P1.1/P1.2)", () => {
    const priorHistory = [
      { id: "evt-api", property_id: "1218-wagner-st", event_date: "2026-08-23", description: "Rental Income", amount: 500, transaction_kind: "income", normalized_category: "rental_income", source_system: "rentec_api", source_record_id: "other:none", status: "active", is_deleted: false },
    ];

    it("approves only the requested subset of same-date rows — the unapproved sibling stays eligible under the same pinned cutoff", async () => {
      const rpc = vi.fn(async () => ({ data: { status: "applied", insertedCount: 1, skippedCount: 0 }, error: null }));
      const db = mockDatabase({ financialEvents: priorHistory, rpcImpl: rpc });
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: db });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({
        page: 1, moreRecords: false,
        transactions: [rentecRow({ transactionId: "500", transactionDate: "2026-08-24" }), rentecRow({ transactionId: "501", transactionDate: "2026-08-24" })],
      });
      const response = await POST(request({ sourceRecordIds: ["500:none"], cutoffDate: "2026-08-23" }));
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.insertedCount).toBe(1);
      expect(body.rejected).toEqual([]);
      const [, params] = db.rpc.mock.calls[0];
      expect(params.p_rows.map((row) => row.source_record_id)).toEqual(["500:none"]);
    });

    it("a failed RPC chunk retried with the ORIGINAL pinned cutoff does not advance past un-imported rows", async () => {
      const rpc = vi.fn()
        .mockResolvedValueOnce({ data: null, error: new Error("boom") })
        .mockResolvedValueOnce({ data: { status: "applied", insertedCount: 1, skippedCount: 0 }, error: null });
      const db = mockDatabase({ financialEvents: priorHistory, rpcImpl: rpc });
      createAuthenticatedForgeApplication.mockResolvedValue({ ...authenticated, supabaseClient: db });
      inventory.mockResolvedValue(oneProperty);
      financialHistoryTransactions.mockResolvedValue({ page: 1, moreRecords: false, transactions: [rentecRow({ transactionDate: "2026-08-24" })] });

      const failed = await POST(request({ sourceRecordIds: ["500:none"], cutoffDate: "2026-08-23" }));
      expect(failed.status).toBe(500);

      const retried = await POST(request({ sourceRecordIds: ["500:none"], cutoffDate: "2026-08-23" }));
      const body = await retried.json();
      expect(retried.status).toBe(200);
      expect(body.insertedCount).toBe(1);
      expect(body.cutoffDate).toBe("2026-08-23");
      expect(db.rpc).toHaveBeenCalledTimes(2);
    });

    it("multi-chunk partial success then failure: the committed first chunk advances the stored max, but retrying with the ORIGINAL cutoff still inserts the remaining same-date row", async () => {
      // FR2 (P1.2a, route level): the earlier test only failed the first RPC with no committed
      // rows. Here chunk 1 (1000 rows) genuinely commits — the shared stored-events list gains
      // 1000 rentec_api rows dated 2026-08-24, so the stored max advances past the Aug 23
      // cutoff — and chunk 2 (1 row) fails. The retry sends the ORIGINAL pinned cutoff and
      // must still insert the one remaining Aug 24 row instead of stranding it behind the
      // moved max. The range-respecting mock below is required: fetchAllOwnerFinancialEvents
      // paginates (1000/page) and the shared mockDatabase ignores range, which would loop
      // forever once the stored list exceeds one page.
      const sharedEvents = [...priorHistory];
      let failNextSingle = true;
      const rpc = vi.fn(async (_name, params) => {
        const rows = params.p_rows;
        if (rows.length === 1 && failNextSingle) {
          failNextSingle = false;
          return { data: null, error: new Error("boom") };
        }
        for (const row of rows) {
          sharedEvents.push({
            id: `evt-${row.source_record_id}`, property_id: row.property_id, event_date: row.event_date,
            description: row.description, amount: row.amount, transaction_kind: row.transaction_kind,
            normalized_category: row.normalized_category, source_system: "rentec_api",
            source_record_id: row.source_record_id, status: "active", is_deleted: false,
          });
        }
        return { data: { status: "applied", insertedCount: rows.length, skippedCount: 0 }, error: null };
      });
      const db = {
        from: (table) => {
          if (table !== "financial_events") throw new Error(`Unexpected table: ${table}`);
          return { select: () => ({ eq: () => ({ range: (start, end) => Promise.resolve({ data: sharedEvents.slice(start, end + 1), error: null }) }) }) };
        },
        rpc,
      };
      createAuthenticatedForgeApplication.mockResolvedValue({ ...authenticated, supabaseClient: db });
      inventory.mockResolvedValue(oneProperty);
      const rows = Array.from({ length: 1001 }, (_, index) => rentecRow({ transactionId: String(500 + index), transactionDate: "2026-08-24" }));
      financialHistoryTransactions.mockResolvedValue({ page: 1, moreRecords: false, transactions: rows });
      const allIds = rows.map((row) => `${row.transactionId}:none`);

      const failed = await POST(request({ sourceRecordIds: allIds, cutoffDate: "2026-08-23" }));
      expect(failed.status).toBe(500);
      expect(db.rpc).toHaveBeenCalledTimes(2);
      expect(db.rpc.mock.calls[0][1].p_rows).toHaveLength(1000);
      expect(db.rpc.mock.calls[1][1].p_rows).toHaveLength(1);
      // Chunk 1 committed: the stored max is now 2026-08-24, past the Aug 23 cutoff.
      expect(Math.max(...sharedEvents.map((event) => Date.parse(event.event_date)))).toBe(Date.parse("2026-08-24"));

      const retried = await POST(request({ sourceRecordIds: allIds, cutoffDate: "2026-08-23" }));
      const body = await retried.json();
      expect(retried.status).toBe(200);
      expect(body.cutoffDate).toBe("2026-08-23");
      expect(body.insertedCount).toBe(1);
      expect(body.rejected).toHaveLength(1000);
      expect(body.rejected[0].reason).toMatch(/alreadyRepresented/);
      expect(db.rpc).toHaveBeenCalledTimes(3);
      expect(db.rpc.mock.calls[2][1].p_rows.map((row) => row.source_record_id)).toEqual(["1500:none"]);
    });

    it("rejects an invalid-date row and never sends it to the RPC, while approving the valid row in the same batch", async () => {
      const rpc = vi.fn(async () => ({ data: { status: "applied", insertedCount: 1, skippedCount: 0 }, error: null }));
      const db = mockDatabase({ financialEvents: priorHistory, rpcImpl: rpc });
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: db });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({
        page: 1, moreRecords: false,
        transactions: [
          rentecRow({ transactionId: "500", transactionDate: "2026-99-99" }),
          rentecRow({ transactionId: "501", transactionDate: "2026-08-24" }),
        ],
      });
      const response = await POST(request({ sourceRecordIds: ["500:none", "501:none"], cutoffDate: "2026-08-23" }));
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.insertedCount).toBe(1);
      expect(body.rejected).toEqual([{ sourceRecordId: "500:none", outcome: "invalidDate", reason: expect.stringMatching(/invalid.*date/i) }]);
      const [, params] = db.rpc.mock.calls[0];
      expect(params.p_rows.map((row) => row.source_record_id)).toEqual(["501:none"]);
    });
  });

  describe("structured alreadyRepresented outcome + truthful partial-failure reporting (fix round 3, residual P1)", () => {
    const priorHistory = [
      { id: "evt-api", property_id: "1218-wagner-st", event_date: "2026-08-23", description: "Rental Income", amount: 500, transaction_kind: "income", normalized_category: "rental_income", source_system: "rentec_api", source_record_id: "other:none", status: "active", is_deleted: false },
    ];

    // Shared 1001-row mock: chunk 1 (1000 rows) commits, chunk 2 (1 row) fails — the
    // exact shape the FR2 verdict's proof uses. The range-respecting mock is required:
    // fetchAllOwnerFinancialEvents paginates (1000/page) and the shared mockDatabase
    // ignores range, which would loop forever once the stored list exceeds one page.
    function multiChunkDb() {
      const sharedEvents = [...priorHistory];
      let failNextSingle = true;
      const rpc = vi.fn(async (_name, params) => {
        const rows = params.p_rows;
        if (rows.length === 1 && failNextSingle) {
          failNextSingle = false;
          return { data: null, error: new Error("boom") };
        }
        for (const row of rows) {
          sharedEvents.push({
            id: `evt-${row.source_record_id}`, property_id: row.property_id, event_date: row.event_date,
            description: row.description, amount: row.amount, transaction_kind: row.transaction_kind,
            normalized_category: row.normalized_category, source_system: "rentec_api",
            source_record_id: row.source_record_id, status: "active", is_deleted: false,
          });
        }
        return { data: { status: "applied", insertedCount: rows.length, skippedCount: 0 }, error: null };
      });
      const db = {
        from: (table) => {
          if (table !== "financial_events") throw new Error(`Unexpected table: ${table}`);
          return { select: () => ({ eq: () => ({ range: (start, end) => Promise.resolve({ data: sharedEvents.slice(start, end + 1), error: null }) }) }) };
        },
        rpc,
      };
      return { db, sharedEvents };
    }

    it("rejected entries carry a structured outcome: alreadyRepresented for rows the fresh reclassification already covers, rejected for a genuinely unsafe row", async () => {
      const existingA = { id: "a", property_id: "1218-wagner-st", event_date: "2021-04-01", description: "Rental Income", amount: 1000, transaction_kind: "income", normalized_category: "rental_income", source_system: "rentec", source_record_id: "rentec-a", status: "active", is_deleted: false };
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: [existingA] }) });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({
        page: 1, moreRecords: false,
        transactions: [rentecRow({ transactionId: "500" }), rentecRow({ transactionId: "501" })],
      });
      const response = await POST(request({ sourceRecordIds: ["500:none", "501:none"] }));
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.insertedCount).toBe(1);
      expect(body.alreadyRepresentedCount).toBe(1);
      expect(body.rejected).toHaveLength(1);
      // The outcome is the classifier's structured classification, not a parse of the
      // human reason string — a caller must be able to tell "already represented" from
      // "genuinely unsafe" without substring matching.
      expect(body.rejected[0].outcome).toBe("alreadyRepresented");
      expect(body.rejected[0].sourceRecordId).toMatch(/:none$/);
    });

    it("a conflict rejection carries outcome rejected, never alreadyRepresented", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({ page: 1, moreRecords: false, transactions: [rentecRow({ amountCents: -50000 })] });
      const response = await POST(request({ sourceRecordIds: ["500:none"] }));
      const body = await response.json();
      expect(body.insertedCount).toBe(0);
      expect(body.alreadyRepresentedCount).toBe(0);
      expect(body.rejected).toHaveLength(1);
      expect(body.rejected[0].outcome).toBe("rejected");
      expect(body.rejected[0].reason).toContain("conflict");
    });

    it("a partial RPC failure returns the committed chunk receipt and the unknown rows instead of a bare 500", async () => {
      const { db } = multiChunkDb();
      createAuthenticatedForgeApplication.mockResolvedValue({ ...authenticated, supabaseClient: db });
      inventory.mockResolvedValue(oneProperty);
      const rows = Array.from({ length: 1001 }, (_, index) => rentecRow({ transactionId: String(500 + index), transactionDate: "2026-08-24" }));
      financialHistoryTransactions.mockResolvedValue({ page: 1, moreRecords: false, transactions: rows });
      const allIds = rows.map((row) => `${row.transactionId}:none`);

      const failed = await POST(request({ sourceRecordIds: allIds, cutoffDate: "2026-08-23" }));
      const body = await failed.json();
      expect(failed.status).toBe(500);
      // Truthful partial outcome: chunk 1's 1000 rows ARE committed (the RPC said so);
      // the 1 remaining row's outcome is unknown — the response must say that, not
      // silently drop the committed count the way a bare 500 did.
      expect(body.partialFailure).toBe(true);
      expect(body.insertedCount).toBe(1000);
      expect(body.skippedCount).toBe(0);
      expect(body.unknownCount).toBe(1);
      expect(body.unknownSourceRecordIds).toEqual(["1500:none"]);
      // The completed IDs let the panel tell "this session resolved these" apart
      // from "already present before this session" when the retry reports them
      // as alreadyRepresented — without them the same rows would land in two
      // buckets. (Fix round 4, P1.1: the set is the completed chunk's rows —
      // inserted AND RPC-skipped together — never a per-ID inserted claim.)
      expect(body.completedSourceRecordIds).toHaveLength(1000);
      expect(body.completedSourceRecordIds[0]).toBe("500:none");
      expect(body.completedSourceRecordIds[999]).toBe("1499:none");
      expect(body.completedSourceRecordIds).not.toContain("1500:none");
      expect(body.chunkReceipts).toEqual([{ chunkIndex: 0, rowCount: 1000, insertedCount: 1000, skippedCount: 0 }]);
      expect(body.incomeCents).toBe(1000 * 100000);
      expect(body.expenseCents).toBe(0);
    });

    it("the retry after a partial failure reports the committed rows as alreadyRepresented with the structured outcome", async () => {
      const { db } = multiChunkDb();
      createAuthenticatedForgeApplication.mockResolvedValue({ ...authenticated, supabaseClient: db });
      inventory.mockResolvedValue(oneProperty);
      const rows = Array.from({ length: 1001 }, (_, index) => rentecRow({ transactionId: String(500 + index), transactionDate: "2026-08-24" }));
      financialHistoryTransactions.mockResolvedValue({ page: 1, moreRecords: false, transactions: rows });
      const allIds = rows.map((row) => `${row.transactionId}:none`);

      const failed = await POST(request({ sourceRecordIds: allIds, cutoffDate: "2026-08-23" }));
      expect(failed.status).toBe(500);

      const retried = await POST(request({ sourceRecordIds: allIds, cutoffDate: "2026-08-23" }));
      const body = await retried.json();
      expect(retried.status).toBe(200);
      expect(body.insertedCount).toBe(1);
      expect(body.alreadyRepresentedCount).toBe(1000);
      expect(body.rejected).toHaveLength(1000);
      expect(body.rejected.every((entry) => entry.outcome === "alreadyRepresented")).toBe(true);
      expect(db.rpc).toHaveBeenCalledTimes(3);
      expect(db.rpc.mock.calls[2][1].p_rows.map((row) => row.source_record_id)).toEqual(["1500:none"]);
    });

    it("a failure on the first chunk reports zero committed and every requested row unknown", async () => {
      const rpc = vi.fn(async () => ({ data: null, error: new Error("boom") }));
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: priorHistory, rpcImpl: rpc }) });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({
        page: 1, moreRecords: false,
        transactions: [rentecRow({ transactionId: "500", transactionDate: "2026-08-24" }), rentecRow({ transactionId: "501", transactionDate: "2026-08-24" })],
      });
      const response = await POST(request({ sourceRecordIds: ["500:none", "501:none"], cutoffDate: "2026-08-23" }));
      const body = await response.json();
      expect(response.status).toBe(500);
      expect(body.partialFailure).toBe(true);
      expect(body.insertedCount).toBe(0);
      expect(body.unknownCount).toBe(2);
      expect(body.unknownSourceRecordIds).toEqual(["500:none", "501:none"]);
      expect(body.completedSourceRecordIds).toEqual([]);
      expect(body.chunkReceipts).toEqual([]);
    });
  });
  describe("mixed completed chunk attribution + exhaustive partial failure accounting (fix round 4, P1.1/P1.2)", () => {
    const priorHistory = [
      { id: "evt-api", property_id: "1218-wagner-st", event_date: "2026-08-23", description: "Rental Income", amount: 500, transaction_kind: "income", normalized_category: "rental_income", source_system: "rentec_api", source_record_id: "other:none", status: "active", is_deleted: false },
    ];

    // Range-respecting mock db (fetchAllOwnerFinancialEvents paginates 1000/page;
    // the shared mockDatabase ignores range and would loop forever once the stored
    // list exceeds one page). The RPC mock is supplied per test so each scenario
    // can fail/throw/skip exactly the chunk the verdict's proof needs.
    function rangedDb({ sharedEvents, rpcImpl }) {
      return {
        from: (table) => {
          if (table !== "financial_events") throw new Error(`Unexpected table: ${table}`);
          return { select: () => ({ eq: () => ({ range: (start, end) => Promise.resolve({ data: sharedEvents.slice(start, end + 1), error: null }) }) }) };
        },
        rpc: vi.fn(rpcImpl),
      };
    }

    function storedEvent(sourceRecordId, { sourceSystem = "rentec_api" } = {}) {
      return {
        id: `evt-${sourceRecordId}`, property_id: "1218-wagner-st", event_date: "2026-08-24",
        description: "Rental Income", amount: 1000, transaction_kind: "income",
        normalized_category: "rental_income", source_system: sourceSystem,
        source_record_id: sourceRecordId, status: "active", is_deleted: false,
      };
    }

    function legacyEvidenceEvent(sourceRecordId) {
      return { ...storedEvent(sourceRecordId, { sourceSystem: "rentec" }), source_record_id: `legacy-${sourceRecordId}` };
    }

    async function postAllIds(allIds, cutoffDate = "2026-08-23") {
      return POST(request({ sourceRecordIds: allIds, cutoffDate }));
    }

    it("P1.1: a mixed completed chunk (999 inserted, 1 skipped) reports the completed IDs and the skip aggregate, and the retry inserts only the remaining row", async () => {
      // FR4 P1.1 proof: chunk 1 commits 1000 rows but the RPC skips 1 of them (a
      // concurrent import already holds it); chunk 2 (1 row) fails. The aggregate
      // RPC counts cannot say WHICH row was skipped, so the route must return the
      // completed-ID set (all 1000 — resolved, attribution aggregate-only) and the
      // skip count, never a per-ID inserted claim it cannot back.
      const sharedEvents = [...priorHistory];
      let failNextSingle = true;
      const rpc = vi.fn(async (_name, params) => {
        const rows = params.p_rows;
        if (rows.length === 1 && failNextSingle) {
          failNextSingle = false;
          return { data: null, error: new Error("boom") };
        }
        if (rows.length === 1000) {
          // The last row of the chunk was already present (concurrent import) — the
          // RPC skips it. It is deliberately NOT inserted here, so the retry must
          // evidence-match it as already represented instead.
          for (const row of rows.slice(0, -1)) sharedEvents.push(storedEvent(row.source_record_id));
          return { data: { status: "applied", insertedCount: 999, skippedCount: 1 }, error: null };
        }
        for (const row of rows) sharedEvents.push(storedEvent(row.source_record_id));
        return { data: { status: "applied", insertedCount: rows.length, skippedCount: 0 }, error: null };
      });
      const db = rangedDb({ sharedEvents, rpcImpl: rpc });
      createAuthenticatedForgeApplication.mockResolvedValue({ ...authenticated, supabaseClient: db });
      inventory.mockResolvedValue(oneProperty);
      const rows = Array.from({ length: 1001 }, (_, index) => rentecRow({ transactionId: String(500 + index), transactionDate: "2026-08-24" }));
      financialHistoryTransactions.mockResolvedValue({ page: 1, moreRecords: false, transactions: rows });
      const allIds = rows.map((row) => `${row.transactionId}:none`);

      const failed = await postAllIds(allIds);
      const failedBody = await failed.json();
      expect(failed.status).toBe(500);
      expect(failedBody.partialFailure).toBe(true);
      expect(failedBody.insertedCount).toBe(999);
      expect(failedBody.skippedCount).toBe(1);
      // The completed set is all 1000 chunk-1 rows — resolved, but the route must
      // NOT claim which one was inserted vs skipped (the RPC never said).
      expect(failedBody.completedSourceRecordIds).toHaveLength(1000);
      expect(failedBody.completedSourceRecordIds[0]).toBe("500:none");
      expect(failedBody.completedSourceRecordIds[999]).toBe("1499:none");
      expect(failedBody.unknownCount).toBe(1);
      expect(failedBody.unknownSourceRecordIds).toEqual(["1500:none"]);
      expect(failedBody.chunkReceipts).toEqual([{ chunkIndex: 0, rowCount: 1000, insertedCount: 999, skippedCount: 1 }]);
      expect(failedBody.rejected).toEqual([]);
      expect(failedBody.alreadyRepresentedCount).toBe(0);

      // The skipped row is concurrently present by the retry (a legacy row with
      // matching evidence) — so the retry classifies all 1000 completed rows as
      // alreadyRepresented and inserts only the one remaining row.
      sharedEvents.push(legacyEvidenceEvent("1499:none"));
      const retried = await postAllIds(allIds);
      const body = await retried.json();
      expect(retried.status).toBe(200);
      expect(body.insertedCount).toBe(1);
      expect(body.alreadyRepresentedCount).toBe(1000);
      expect(body.rejected).toHaveLength(1000);
      expect(body.rejected.every((entry) => entry.outcome === "alreadyRepresented")).toBe(true);
      expect(db.rpc.mock.calls[2][1].p_rows.map((row) => row.source_record_id)).toEqual(["1500:none"]);
      // A successful call also returns its completed set, so the caller can keep
      // the session's resolved-ID set complete across attempts.
      expect(body.completedSourceRecordIds).toEqual(["1500:none"]);
      expect(body.chunkReceipts).toEqual([{ chunkIndex: 0, rowCount: 1, insertedCount: 1, skippedCount: 0 }]);
    });

    it("P1.1: a successful mixed chunk followed by a later retry reports the same rows as already represented without double credit", async () => {
      const sharedEvents = [...priorHistory];
      let rpcCalls = 0;
      const rpc = vi.fn(async (_name, params) => {
        rpcCalls += 1;
        const rows = params.p_rows;
        if (rpcCalls === 1) {
          // Chunk of 2: the first row inserts, the second was concurrently present.
          sharedEvents.push(storedEvent(rows[0].source_record_id));
          return { data: { status: "applied", insertedCount: 1, skippedCount: 1 }, error: null };
        }
        throw new Error("The retry must not call the RPC: both rows are already represented by then.");
      });
      const db = rangedDb({ sharedEvents, rpcImpl: rpc });
      createAuthenticatedForgeApplication.mockResolvedValue({ ...authenticated, supabaseClient: db });
      inventory.mockResolvedValue(oneProperty);
      financialHistoryTransactions.mockResolvedValue({
        page: 1, moreRecords: false,
        transactions: [rentecRow({ transactionId: "500", transactionDate: "2026-08-24" }), rentecRow({ transactionId: "501", transactionDate: "2026-08-24" })],
      });

      const first = await postAllIds(["500:none", "501:none"]);
      const firstBody = await first.json();
      expect(first.status).toBe(200);
      expect(firstBody.insertedCount).toBe(1);
      expect(firstBody.skippedCount).toBe(1);
      // The successful call returns its completed set too — without it the caller
      // cannot tell a later alreadyRepresented report for these rows apart from
      // rows represented before this session.
      expect(firstBody.completedSourceRecordIds).toEqual(["500:none", "501:none"]);
      expect(firstBody.chunkReceipts).toEqual([{ chunkIndex: 0, rowCount: 2, insertedCount: 1, skippedCount: 1 }]);

      // The skipped row is concurrently present by the retry (legacy evidence).
      sharedEvents.push(legacyEvidenceEvent("501:none"));
      const retried = await postAllIds(["500:none", "501:none"]);
      const body = await retried.json();
      expect(retried.status).toBe(200);
      expect(body.insertedCount).toBe(0);
      expect(body.alreadyRepresentedCount).toBe(2);
      expect(body.rejected).toHaveLength(2);
      expect(body.rejected.every((entry) => entry.outcome === "alreadyRepresented")).toBe(true);
      expect(body.completedSourceRecordIds).toEqual([]);
      expect(body.chunkReceipts).toEqual([]);
      expect(rpc).toHaveBeenCalledTimes(1);
    });

    it("P1.2a: a partial failure returns the pre-RPC classification outcomes, so the caller does not lose the already-represented and conflict rows", async () => {
      // Verdict example: A already represented, B conflict, C RPC success, D
      // fails. The partial response must carry A and B — a response covering
      // only C/D lets a retry of D alone show Done while B is never resolved.
      const sharedEvents = [...priorHistory];
      let failNextSingle = true;
      const rpc = vi.fn(async (_name, params) => {
        const rows = params.p_rows;
        if (rows.length === 1 && failNextSingle) {
          failNextSingle = false;
          return { data: null, error: new Error("boom") };
        }
        for (const row of rows) sharedEvents.push(storedEvent(row.source_record_id));
        return { data: { status: "applied", insertedCount: rows.length, skippedCount: 0 }, error: null };
      });
      const db = rangedDb({ sharedEvents, rpcImpl: rpc });
      createAuthenticatedForgeApplication.mockResolvedValue({ ...authenticated, supabaseClient: db });
      inventory.mockResolvedValue(oneProperty);
      // A (2000) matches a pre-seeded legacy row on evidence, so the fresh
      // classification calls it alreadyRepresented; B (2001) is a negative-amount
      // income row, so it is a conflict. Both are rejected before the RPC.
      sharedEvents.push(legacyEvidenceEvent("2000:none"));
      const safeRows = Array.from({ length: 1001 }, (_, index) => rentecRow({ transactionId: String(500 + index), transactionDate: "2026-08-24" }));
      financialHistoryTransactions.mockResolvedValue({
        page: 1, moreRecords: false,
        transactions: [
          rentecRow({ transactionId: "2000", transactionDate: "2026-08-24" }),
          rentecRow({ transactionId: "2001", transactionDate: "2026-08-24", amountCents: -50000 }),
          ...safeRows,
        ],
      });
      const allIds = ["2000:none", "2001:none", ...safeRows.map((row) => `${row.transactionId}:none`)];

      const failed = await postAllIds(allIds);
      const body = await failed.json();
      expect(failed.status).toBe(500);
      expect(body.partialFailure).toBe(true);
      expect(body.insertedCount).toBe(1000);
      expect(body.unknownCount).toBe(1);
      expect(body.unknownSourceRecordIds).toEqual(["1500:none"]);
      expect(body.completedSourceRecordIds).toHaveLength(1000);
      expect(body.alreadyRepresentedCount).toBe(1);
      expect(body.rejected).toHaveLength(2);
      expect(body.rejected).toContainEqual(expect.objectContaining({ sourceRecordId: "2000:none", outcome: "alreadyRepresented" }));
      expect(body.rejected).toContainEqual(expect.objectContaining({ sourceRecordId: "2001:none", outcome: "rejected" }));
    });

    it("P1.2b: two consecutive partial failures report the formerly-unknown rows as completed on the second failure", async () => {
      // Attempt 1: chunk 1 commits 1000, chunk 2 fails (1000 unknown), chunk 3
      // never runs (1 unknown). Attempt 2: the 1000 formerly-unknown rows commit
      // in chunk 1, the last row fails — the second partial response must name
      // those 1000 as completed, not leave them unknown.
      const sharedEvents = [...priorHistory];
      let rpcCalls = 0;
      const rpc = vi.fn(async (_name, params) => {
        rpcCalls += 1;
        const rows = params.p_rows;
        if (rpcCalls % 2 === 0) return { data: null, error: new Error("boom") };
        for (const row of rows) sharedEvents.push(storedEvent(row.source_record_id));
        return { data: { status: "applied", insertedCount: rows.length, skippedCount: 0 }, error: null };
      });
      const db = rangedDb({ sharedEvents, rpcImpl: rpc });
      createAuthenticatedForgeApplication.mockResolvedValue({ ...authenticated, supabaseClient: db });
      inventory.mockResolvedValue(oneProperty);
      const rows = Array.from({ length: 2001 }, (_, index) => rentecRow({ transactionId: String(500 + index), transactionDate: "2026-08-24" }));
      financialHistoryTransactions.mockResolvedValue({ page: 1, moreRecords: false, transactions: rows });
      const allIds = rows.map((row) => `${row.transactionId}:none`);

      const first = await postAllIds(allIds);
      const firstBody = await first.json();
      expect(first.status).toBe(500);
      expect(firstBody.partialFailure).toBe(true);
      expect(firstBody.insertedCount).toBe(1000);
      expect(firstBody.unknownCount).toBe(1001);
      expect(firstBody.unknownSourceRecordIds).toHaveLength(1001);

      const second = await postAllIds(allIds);
      const secondBody = await second.json();
      expect(second.status).toBe(500);
      expect(secondBody.partialFailure).toBe(true);
      expect(secondBody.insertedCount).toBe(1000);
      expect(secondBody.unknownCount).toBe(1);
      expect(secondBody.unknownSourceRecordIds).toEqual(["2500:none"]);
      // The 1000 rows unknown after attempt 1 are completed in attempt 2.
      expect(secondBody.completedSourceRecordIds).toHaveLength(1000);
      expect(secondBody.completedSourceRecordIds[0]).toBe("1500:none");
      expect(secondBody.completedSourceRecordIds[999]).toBe("2499:none");
      expect(secondBody.completedSourceRecordIds).not.toContain("2500:none");
    });

    it("P1.2e: an RPC throw inside the chunk loop preserves the committed receipts instead of a bare 500", async () => {
      const sharedEvents = [...priorHistory];
      let throwNextSingle = true;
      const rpc = vi.fn(async (_name, params) => {
        const rows = params.p_rows;
        if (rows.length === 1 && throwNextSingle) {
          throwNextSingle = false;
          throw new Error("transport boom");
        }
        for (const row of rows) sharedEvents.push(storedEvent(row.source_record_id));
        return { data: { status: "applied", insertedCount: rows.length, skippedCount: 0 }, error: null };
      });
      const db = rangedDb({ sharedEvents, rpcImpl: rpc });
      createAuthenticatedForgeApplication.mockResolvedValue({ ...authenticated, supabaseClient: db });
      inventory.mockResolvedValue(oneProperty);
      const rows = Array.from({ length: 1001 }, (_, index) => rentecRow({ transactionId: String(500 + index), transactionDate: "2026-08-24" }));
      financialHistoryTransactions.mockResolvedValue({ page: 1, moreRecords: false, transactions: rows });
      const allIds = rows.map((row) => `${row.transactionId}:none`);

      const failed = await postAllIds(allIds);
      const body = await failed.json();
      expect(failed.status).toBe(500);
      expect(body.partialFailure).toBe(true);
      expect(body.insertedCount).toBe(1000);
      expect(body.unknownCount).toBe(1);
      expect(body.unknownSourceRecordIds).toEqual(["1500:none"]);
      expect(body.completedSourceRecordIds).toHaveLength(1000);
      expect(body.chunkReceipts).toEqual([{ chunkIndex: 0, rowCount: 1000, insertedCount: 1000, skippedCount: 0 }]);
    });

    it("P1.2e: an RPC throw on the first chunk reports zero committed and every requested row unknown", async () => {
      const rpc = vi.fn(async () => { throw new Error("transport boom"); });
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: priorHistory, rpcImpl: rpc }) });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({
        page: 1, moreRecords: false,
        transactions: [rentecRow({ transactionId: "500", transactionDate: "2026-08-24" }), rentecRow({ transactionId: "501", transactionDate: "2026-08-24" })],
      });
      const response = await postAllIds(["500:none", "501:none"]);
      const body = await response.json();
      expect(response.status).toBe(500);
      expect(body.partialFailure).toBe(true);
      expect(body.insertedCount).toBe(0);
      expect(body.unknownCount).toBe(2);
      expect(body.unknownSourceRecordIds).toEqual(["500:none", "501:none"]);
      expect(body.completedSourceRecordIds).toEqual([]);
      expect(body.chunkReceipts).toEqual([]);
    });

    it("P1.2e: a null RPC result is treated as a failed chunk, not a silent zero-count success", async () => {
      const sharedEvents = [...priorHistory];
      let nullNextSingle = true;
      const rpc = vi.fn(async (_name, params) => {
        const rows = params.p_rows;
        if (rows.length === 1 && nullNextSingle) {
          nullNextSingle = false;
          return { data: null, error: null };
        }
        for (const row of rows) sharedEvents.push(storedEvent(row.source_record_id));
        return { data: { status: "applied", insertedCount: rows.length, skippedCount: 0 }, error: null };
      });
      const db = rangedDb({ sharedEvents, rpcImpl: rpc });
      createAuthenticatedForgeApplication.mockResolvedValue({ ...authenticated, supabaseClient: db });
      inventory.mockResolvedValue(oneProperty);
      const rows = Array.from({ length: 1001 }, (_, index) => rentecRow({ transactionId: String(500 + index), transactionDate: "2026-08-24" }));
      financialHistoryTransactions.mockResolvedValue({ page: 1, moreRecords: false, transactions: rows });
      const allIds = rows.map((row) => `${row.transactionId}:none`);

      const failed = await postAllIds(allIds);
      const body = await failed.json();
      expect(failed.status).toBe(500);
      expect(body.partialFailure).toBe(true);
      expect(body.insertedCount).toBe(1000);
      expect(body.unknownCount).toBe(1);
      expect(body.unknownSourceRecordIds).toEqual(["1500:none"]);
      expect(body.chunkReceipts).toEqual([{ chunkIndex: 0, rowCount: 1000, insertedCount: 1000, skippedCount: 0 }]);
    });
  });
  describe("partition correction (fix round 5, residual P1)", () => {
    // The RPC's own arithmetic guarantees inserted + skipped == requested
    // (migration 20260823000000: skipped = requested - inserted, both counts
    // non-negative integers) — so a receipt that violates that shape is a
    // malformed response, and the chunk's rows are unknown, never resolved.
    const malformedReceipts = [
      ["string counts", { insertedCount: "1", skippedCount: 0 }],
      ["counts summing short of the chunk", { insertedCount: 1, skippedCount: 0 }],
      ["a negative count", { insertedCount: -1, skippedCount: 2 }],
      ["counts summing over the chunk", { insertedCount: 2, skippedCount: 1 }],
    ];
    it.each(malformedReceipts)("a malformed RPC receipt (%s) is a chunk failure, not a success", async (_label, counts) => {
      const ids = ["500:none", "501:none"];
      const rpc = vi.fn(async () => ({ data: { status: "applied", ...counts }, error: null }));
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ rpcImpl: rpc }) });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({
        page: 1, moreRecords: false,
        transactions: [rentecRow({ transactionId: "500", transactionDate: "2026-08-24" }), rentecRow({ transactionId: "501", transactionDate: "2026-08-24" })],
      });
      const response = await POST(request({ sourceRecordIds: ids, cutoffDate: "2026-08-23" }));
      const body = await response.json();
      expect(response.status).toBe(500);
      expect(body.partialFailure).toBe(true);
      // Nothing from the malformed receipt is credited: no inserts claimed, no
      // chunk receipt kept, every requested row unknown for the retry.
      expect(body.insertedCount).toBe(0);
      expect(body.skippedCount).toBe(0);
      expect(body.unknownCount).toBe(2);
      expect(body.unknownSourceRecordIds).toEqual(ids);
      expect(body.completedSourceRecordIds).toEqual([]);
      expect(body.chunkReceipts).toEqual([]);
    });
  });
});
