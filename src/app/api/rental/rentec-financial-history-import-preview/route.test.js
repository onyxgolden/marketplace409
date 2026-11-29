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
  const init = { method: "POST" };
  if (body !== undefined) init.body = JSON.stringify(body);
  return new NextRequest("https://forge.test/api/rental/rentec-financial-history-import-preview", init);
}

// Existing tests predate the cutoff: pin an early explicit cutoff so no test row is
// filtered, keeping their expectations about classification intact.
function requestWithEarlyCutoff(body = {}) {
  return request({ cutoffDate: "1900-01-01", ...body });
}

function requestRaw(text) {
  return new NextRequest("https://forge.test/api/rental/rentec-financial-history-import-preview", { method: "POST", body: text });
}

function financialEventsChain(rows) {
  const eqCalls = [];
  const node = { eq: (...args) => { eqCalls.push(args); return node; }, range: () => Promise.resolve({ data: rows, error: null }) };
  return { select: () => node, __eqCalls: eqCalls };
}

function mockDatabase({ financialEvents = [] } = {}) {
  const chain = financialEventsChain(financialEvents);
  return { from: (table) => { if (table === "financial_events") return chain; throw new Error(`Unexpected table: ${table}`); }, __financialEventsChain: chain };
}

const oneProperty = { propertyIds: ["10"], propertyReferences: [{ id: "10", label: "1218 Wagner St" }] };

describe("rentec financial history import preview route", () => {
  beforeEach(() => { vi.clearAllMocks(); createAuthenticatedForgeApplication.mockResolvedValue(authenticated); });

  it("rejects unauthenticated callers, never calling Rentec", async () => {
    createAuthenticatedForgeApplication.mockResolvedValueOnce(unauthenticatedResponse);
    const response = await POST(requestWithEarlyCutoff());
    expect(response.status).toBe(401);
    expect(inventory).not.toHaveBeenCalled();
  });

  it("is read-only — never calls .rpc, only reads financial_events", async () => {
    const db = mockDatabase();
    createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: db });
    inventory.mockResolvedValueOnce(oneProperty);
    financialHistoryTransactions.mockResolvedValueOnce({ page: 1, moreRecords: false, transactions: [] });
    expect(db.rpc).toBeUndefined();
    const response = await POST(requestWithEarlyCutoff());
    expect(response.status).toBe(200);
  });

  it("labels the response as preview_only and never writes", async () => {
    createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
    inventory.mockResolvedValueOnce(oneProperty);
    financialHistoryTransactions.mockResolvedValueOnce({ page: 1, moreRecords: false, transactions: [] });
    const response = await POST(requestWithEarlyCutoff());
    const body = await response.json();
    expect(body.status).toBe("preview_only");
    expect(body.success).toBe(true);
  });

  it("scans every property returned by inventory(), including archived ones (archived filtering is inventory()'s own responsibility)", async () => {
    createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
    inventory.mockResolvedValueOnce({
      propertyIds: ["10", "11"],
      propertyReferences: [{ id: "10", label: "1218 Wagner St" }, { id: "11", label: "42 Archived Ln" }],
    });
    financialHistoryTransactions.mockResolvedValue({ page: 1, moreRecords: false, transactions: [] });
    const response = await POST(requestWithEarlyCutoff());
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.propertiesScanned).toBe(2);
    expect(financialHistoryTransactions).toHaveBeenCalledWith({ propertyId: "10", page: 1 });
    expect(financialHistoryTransactions).toHaveBeenCalledWith({ propertyId: "11", page: 1 });
  });

  it("paginates each property's transactions until moreRecords is false", async () => {
    createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
    inventory.mockResolvedValueOnce(oneProperty);
    financialHistoryTransactions
      .mockResolvedValueOnce({ page: 1, moreRecords: true, transactions: [] })
      .mockResolvedValueOnce({ page: 2, moreRecords: false, transactions: [] });
    const response = await POST(requestWithEarlyCutoff());
    expect(response.status).toBe(200);
    expect(financialHistoryTransactions).toHaveBeenCalledTimes(2);
    expect(financialHistoryTransactions).toHaveBeenNthCalledWith(1, { propertyId: "10", page: 1 });
    expect(financialHistoryTransactions).toHaveBeenNthCalledWith(2, { propertyId: "10", page: 2 });
  });

  // RENTEC-01-FIX #2: previously this silently stopped and returned a 200 with a truncated result.
  // A preview built from an incomplete source fetch could under-report "safe missing" rows without
  // any indication - it must fail closed instead.
  it("fails closed with an error, rather than silently returning a truncated preview, when moreRecords stays true past the bounded page cap", async () => {
    createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
    inventory.mockResolvedValueOnce(oneProperty);
    financialHistoryTransactions.mockResolvedValue({ page: 1, moreRecords: true, transactions: [] });
    const response = await POST(requestWithEarlyCutoff());
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error).toMatch(/50-page safety cap/);
    expect(financialHistoryTransactions.mock.calls.length).toBeLessThanOrEqual(50);
  });

  it("scopes the financial_events read to the authenticated owner id", async () => {
    const db = mockDatabase();
    createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: db });
    inventory.mockResolvedValueOnce(oneProperty);
    financialHistoryTransactions.mockResolvedValueOnce({ page: 1, moreRecords: false, transactions: [] });
    await POST(requestWithEarlyCutoff());
    expect(db.__financialEventsChain.__eqCalls).toContainEqual(["owner_id", "owner_1"]);
  });

  it("classifies a fetched transaction with no matching existing event as safe missing, in the returned preview", async () => {
    createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
    inventory.mockResolvedValueOnce(oneProperty);
    financialHistoryTransactions.mockResolvedValueOnce({
      page: 1, moreRecords: false,
      transactions: [{ transactionId: "500", splitId: null, propertyId: "10", renterId: "7", amountCents: 100000, transactionDate: "2021-04-01", categoryId: "9", categoryName: "Rental Income", bankId: null, rentecOwnerId: null, vendorId: null, checkNum: null, pmtType: null, notes: null }],
    });
    const response = await POST(requestWithEarlyCutoff());
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.preview.classificationCounts.safeMissing).toBe(1);
  });

  it("classifies a fetched transaction matching an existing CSV-imported event as already represented", async () => {
    const existingEvent = {
      id: "evt-1", property_id: "1218-wagner-st", event_date: "2020-03-01", description: "Rental Income",
      amount: 1000, transaction_kind: "income", normalized_category: "rental_income", source_system: "rentec",
      source_record_id: "rentec-2020-03-01-4-income", status: "active", is_deleted: false,
    };
    createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: [existingEvent] }) });
    inventory.mockResolvedValueOnce(oneProperty);
    financialHistoryTransactions.mockResolvedValueOnce({
      page: 1, moreRecords: false,
      transactions: [{ transactionId: "500", splitId: null, propertyId: "10", renterId: "7", amountCents: 100000, transactionDate: "2020-03-01", categoryId: "9", categoryName: "Rental Income", bankId: null, rentecOwnerId: null, vendorId: null, checkNum: null, pmtType: null, notes: null }],
    });
    const response = await POST(requestWithEarlyCutoff());
    const body = await response.json();
    expect(body.preview.classificationCounts.alreadyRepresented).toBe(1);
  });

  it("returns an error response if the Rentec fetch throws, without writing anything", async () => {
    createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
    inventory.mockRejectedValueOnce(new Error("Rentec API request failed with HTTP 500."));
    const response = await POST(requestWithEarlyCutoff());
    expect(response.status).toBe(500);
  });

  describe("batchPlan (drives the authenticated import-control UI)", () => {
    it("groups a safe-missing transaction into its year's batch", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({
        page: 1, moreRecords: false,
        transactions: [{ transactionId: "500", splitId: null, propertyId: "10", renterId: "7", amountCents: 100000, transactionDate: "2021-04-01", categoryId: "9", categoryName: "Rental Income", bankId: null, rentecOwnerId: null, vendorId: null, checkNum: null, pmtType: null, notes: null }],
      });
      const response = await POST(requestWithEarlyCutoff());
      const body = await response.json();
      expect(body.batchPlan.eligibleByYear).toEqual([
        { year: "2021", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: ["500:none"] },
      ]);
      expect(body.batchPlan.heldBackCommissions).toEqual({ count: 0, amountCents: 0 });
    });

    it("holds back a Commissions-category safe-missing transaction out of the batch plan entirely", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({
        page: 1, moreRecords: false,
        transactions: [{ transactionId: "500", splitId: null, propertyId: "10", renterId: null, amountCents: -11250000, transactionDate: "2018-01-01", categoryId: "1", categoryName: "Commissions (Purchase Price)", bankId: null, rentecOwnerId: null, vendorId: null, checkNum: null, pmtType: null, notes: null }],
      });
      const response = await POST(requestWithEarlyCutoff());
      const body = await response.json();
      expect(body.batchPlan.eligibleByYear).toEqual([]);
      expect(body.batchPlan.heldBackCommissions).toEqual({ count: 1, amountCents: 11250000 });
    });

    it("excludes a $0.00 safe-missing transaction out of the batch plan entirely (would otherwise block its whole year's approval)", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({
        page: 1, moreRecords: false,
        transactions: [{ transactionId: "500", splitId: null, propertyId: "10", renterId: null, amountCents: 0, transactionDate: "2019-01-01", categoryId: "9", categoryName: "Rental Income", bankId: null, rentecOwnerId: null, vendorId: null, checkNum: null, pmtType: null, notes: null }],
      });
      const response = await POST(requestWithEarlyCutoff());
      const body = await response.json();
      expect(body.batchPlan.eligibleByYear).toEqual([]);
      expect(body.batchPlan.excludedZeroAmountCount).toBe(1);
    });
  });

  describe("cutoffDate (delta import)", () => {
    // Prior Rentec history anchoring the default cutoff: the newest stored Rentec
    // transaction date is 2026-08-23 (rentec_api), with the legacy CSV import behind it.
    const priorHistory = [
      { id: "evt-api", property_id: "1218-wagner-st", event_date: "2026-08-23", description: "Rental Income", amount: 500, transaction_kind: "income", normalized_category: "rental_income", source_system: "rentec_api", source_record_id: "other:none", status: "active", is_deleted: false },
      { id: "evt-csv", property_id: "1218-wagner-st", event_date: "2026-06-21", description: "Rental Income", amount: 300, transaction_kind: "income", normalized_category: "rental_income", source_system: "rentec", source_record_id: "rentec-2026-06-21-1-income", status: "active", is_deleted: false },
    ];

    function rentecTx(overrides = {}) {
      return { transactionId: "500", splitId: null, propertyId: "10", renterId: "7", amountCents: 100000, transactionDate: "2026-08-23", categoryId: "9", categoryName: "Rental Income", bankId: null, rentecOwnerId: null, vendorId: null, checkNum: null, pmtType: null, notes: null, ...overrides };
    }

    it("defaults the cutoff to the newest stored Rentec event date and skips rows on/before it", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: priorHistory }) });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({
        page: 1, moreRecords: false,
        transactions: [rentecTx({ transactionId: "500", transactionDate: "2026-08-23" }), rentecTx({ transactionId: "501", transactionDate: "2026-08-24" })],
      });
      const response = await POST(request());
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.cutoffDate).toBe("2026-08-23");
      expect(body.preview.cutoffDate).toBe("2026-08-23");
      expect(body.preview.classificationCounts).toMatchObject({ skippedByCutoff: 1, safeMissing: 1 });
      expect(body.batchPlan.eligibleByYear).toEqual([
        { year: "2026", count: 1, incomeCents: 100000, expenseCents: 0, otherCents: 0, sourceRecordIds: ["501:none"] },
      ]);
    });

    it("an explicit cutoffDate overrides the computed default", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: priorHistory }) });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({
        page: 1, moreRecords: false,
        transactions: [rentecTx({ transactionId: "500", transactionDate: "2021-06-01" })],
      });
      const response = await POST(request({ cutoffDate: "2021-01-01" }));
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.cutoffDate).toBe("2021-01-01");
      expect(body.preview.classificationCounts).toMatchObject({ skippedByCutoff: 0, safeMissing: 1 });
    });

    it("fails closed with 400 when the owner has no prior Rentec history and no explicit cutoff — before calling Rentec", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
      const response = await POST(request());
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toMatch(/cutoffDate/);
      // The no-history refusal is decided from stored history alone: no Rentec call happens.
      expect(inventory).not.toHaveBeenCalled();
      expect(financialHistoryTransactions).not.toHaveBeenCalled();
    });

    it("fails closed with 400 on an invalid explicit cutoff, before calling Rentec", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase() });
      const response = await POST(request({ cutoffDate: "Aug 2026" }));
      expect(response.status).toBe(400);
      expect(inventory).not.toHaveBeenCalled();
    });
  });

  describe("strict request-body and cutoff validation (fix round 1, P1.3)", () => {
    const priorHistory = [
      { id: "evt-api", property_id: "1218-wagner-st", event_date: "2026-08-23", description: "Rental Income", amount: 500, transaction_kind: "income", normalized_category: "rental_income", source_system: "rentec_api", source_record_id: "other:none", status: "active", is_deleted: false },
    ];

    function rentecTx(overrides = {}) {
      return { transactionId: "500", splitId: null, propertyId: "10", renterId: "7", amountCents: 100000, transactionDate: "2026-08-23", categoryId: "9", categoryName: "Rental Income", bankId: null, rentecOwnerId: null, vendorId: null, checkNum: null, pmtType: null, notes: null, ...overrides };
    }

    it("rejects malformed JSON instead of silently running a default preview", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: priorHistory }) });
      const response = await POST(requestRaw("{not json"));
      expect(response.status).toBe(400);
      expect(inventory).not.toHaveBeenCalled();
    });

    it("rejects a JSON array body instead of silently running a default preview", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: priorHistory }) });
      const response = await POST(requestRaw("[{\"cutoffDate\":\"2026-08-23\"}]"));
      expect(response.status).toBe(400);
      expect(inventory).not.toHaveBeenCalled();
    });

    it("rejects a JSON string body instead of silently running a default preview", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: priorHistory }) });
      const response = await POST(requestRaw("\"2026-08-23\""));
      expect(response.status).toBe(400);
      expect(inventory).not.toHaveBeenCalled();
    });

    it("rejects an array cutoffDate instead of coercing it", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: priorHistory }) });
      const response = await POST(request({ cutoffDate: ["2026-08-23"] }));
      expect(response.status).toBe(400);
      expect(inventory).not.toHaveBeenCalled();
    });

    it("rejects a blank cutoffDate instead of treating it as omitted", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: priorHistory }) });
      const response = await POST(request({ cutoffDate: "" }));
      expect(response.status).toBe(400);
      expect(inventory).not.toHaveBeenCalled();
    });

    it("accepts a real leap-day cutoff (2024-02-29) and rejects a non-leap one (2023-02-29)", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: priorHistory }) });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({ page: 1, moreRecords: false, transactions: [] });
      const ok = await POST(request({ cutoffDate: "2024-02-29" }));
      expect(ok.status).toBe(200);

      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: priorHistory }) });
      const bad = await POST(request({ cutoffDate: "2023-02-29" }));
      expect(bad.status).toBe(400);
    });

    it("carries the preview notes documenting the cutoff's limits and the totals' basis", async () => {
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: priorHistory }) });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({ page: 1, moreRecords: false, transactions: [] });
      const response = await POST(request());
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.preview.notes).toEqual(expect.arrayContaining([
        expect.stringContaining("not proof of coverage"),
        expect.stringContaining("source-sign"),
        expect.stringContaining("held back"),
      ]));
    });

    it("an explicit earlier cutoff recovers a same-date sibling a partial approval left behind", async () => {
      // One 2026-08-24 row was already approved (now a stored rentec_api row). A default
      // preview would now suggest 2026-08-24 and exclude the sibling; the explicit original
      // cutoff still shows it as safe missing.
      const approvedRow = { id: "evt-approved", property_id: "1218-wagner-st", event_date: "2026-08-24", description: "Rental Income", amount: 1000, transaction_kind: "income", normalized_category: "rental_income", source_system: "rentec_api", source_record_id: "500:none", status: "active", is_deleted: false };
      createAuthenticatedForgeApplication.mockResolvedValueOnce({ ...authenticated, supabaseClient: mockDatabase({ financialEvents: [approvedRow] }) });
      inventory.mockResolvedValueOnce(oneProperty);
      financialHistoryTransactions.mockResolvedValueOnce({
        page: 1, moreRecords: false,
        transactions: [
          rentecTx({ transactionId: "500", transactionDate: "2026-08-24" }),
          rentecTx({ transactionId: "501", transactionDate: "2026-08-24" }),
        ],
      });
      const response = await POST(request({ cutoffDate: "2026-08-23" }));
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.preview.classificationCounts).toMatchObject({ alreadyRepresented: 1, safeMissing: 1 });
      expect(body.batchPlan.eligibleByYear[0].sourceRecordIds).toEqual(["501:none"]);
    });
  });
});
