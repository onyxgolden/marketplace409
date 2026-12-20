// FORGE OS slice 1 fix round 2 — P1-A installed-builder conformance.
//
// The FR1 proof used a hand-shaped fake transport that THREW on
// transport faults. The installed @supabase/postgrest-js 2.110.5
// builder does not throw there: with shouldThrowOnError=false it
// RESOLVES a response with data null, an error object whose code is
// "", and status 0. A returned error object is therefore not proof of
// rollback. This suite runs the REAL production chain (route POST ->
// dispatcher -> manager -> real services -> real repository) against
// a real PostgrestClient whose fetch is controlled and backed by the
// isolated PGlite database, so the builder's own response processing
// produces every shape the repository classifies.
//
// Cases (brief FR2):
//   1. post-apply lost acknowledgement -> resolved status 0 -> exactly
//      one isolated write AND UNKNOWN/do-not-retry HTTP body
//   2. pre-delivery status-0 failure -> UNKNOWN (no write, no
//      rollback claim)
//   3. known RLS rollback (real PostgREST-shaped DB error + HTTP
//      status) -> legacy generic 500 byte-for-byte, zero writes
//   4. acknowledged result + mapping fault -> committed semantics,
//      no retry
//   5. ambiguous gateway response (502, no DB code) -> UNKNOWN
//   6. undecodable success body -> UNKNOWN (extra: invalid responses
//      are never rejected and never acknowledged)
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { PostgrestClient } from "@supabase/postgrest-js";

const mocks = vi.hoisted(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL ??=
    "http://127.0.0.1:9";
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??=
    "test-placeholder-key";
  return {
    createAuthenticatedForgeApplication: vi.fn(),
  };
});

vi.mock(
  "@/lib/supabase/createAuthenticatedForgeApplication",
  () => ({
    createAuthenticatedForgeApplication:
      mocks.createAuthenticatedForgeApplication,
  }),
);

import { POST } from "../route";
import {
  OWNER_A,
  createProductionCompositionEnvironment,
  property,
  transaction,
} from "./productionCompositionHarness.js";

const UNKNOWN_ERROR =
  "Transaction assignment result could not be determined. Do not retry; check existing property rules before resubmitting.";

function assignRequest(body) {
  return new Request(
    "http://localhost/api/transactions/assign-property",
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

describe("installed postgrest-js builder: resolved transport-failure shape", () => {
  it("resolves status 0 with an empty-code error object when fetch fails on upsert (never throws)", async () => {
    const client = new PostgrestClient(
      "http://postgrest.test/rest/v1",
      {
        headers: { apikey: "test-placeholder-key" },
        schema: "public",
        fetch: async () => {
          throw new TypeError("fetch failed");
        },
        retry: false,
      },
    );

    const response = await client
      .from("property_rules")
      .upsert({ id: "rule-shape-probe" })
      .select("*")
      .single();

    // This is the exact production shape FR1 missed: an error object
    // is present, yet nothing about it proves the write rolled back.
    expect(response.status).toBe(0);
    expect(response.statusText).toBe("");
    expect(response.data).toBeNull();
    expect(response.error).not.toBeNull();
    expect(response.error.code).toBe("");
    expect(response.success).toBe(false);
  });
});

describe("P1-A FR2 conformance: real route over the installed builder (controlled fetch, isolated DB)", { timeout: 60000 }, () => {
  let env;
  let app;

  beforeEach(async () => {
    vi.clearAllMocks();
    env = await createProductionCompositionEnvironment();
    app = env.createAuthenticatedApplication({
      actorUid: OWNER_A,
      transport: "postgrest",
    });
    mocks.createAuthenticatedForgeApplication.mockResolvedValue(
      app,
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
  }, 60000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await env.close();
  }, 60000);

  it("case 1: post-apply lost acknowledgement (resolved status 0) -> exactly one write, UNKNOWN do-not-retry body", async () => {
    app.supabaseClient.faults.loseResponse = true;

    const response = await POST(
      assignRequest({ transaction, property }),
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: UNKNOWN_ERROR,
    });

    // The fetch reached the database exactly once and the write
    // applied exactly once; the acknowledgement was then lost, so
    // the builder resolved status 0 and the route must not claim
    // an ordinary (retryable) failure.
    expect(app.supabaseClient.fetchCalls).toHaveLength(1);
    expect(app.supabaseClient.fetchCalls[0].method).toBe("POST");
    expect(app.supabaseClient.transportEvents).toEqual([
      { phase: "lost-ack", applied: true, thrown: true },
    ]);
    expect(app.supabaseClient.mutationAttempts).toHaveLength(1);
    expect(
      app.supabaseClient.mutationAttempts[0].applied,
    ).toBe(true);
    const rows = await env.ruleRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].owner_id).toBe(OWNER_A);
  });

  it("case 2: pre-delivery status-0 failure -> UNKNOWN, no write, no rollback claim", async () => {
    app.supabaseClient.faults.preDispatchError = new TypeError(
      "fetch failed: connection refused before dispatch",
    );

    const response = await POST(
      assignRequest({ transaction, property }),
    );

    // The harness knows nothing was delivered; the client sees the
    // same resolved status-0 shape as case 1 and cannot prove
    // non-delivery, so the classification stays UNKNOWN.
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: UNKNOWN_ERROR,
    });
    expect(app.supabaseClient.fetchCalls).toHaveLength(1);
    expect(app.supabaseClient.transportEvents).toEqual([
      { phase: "pre-delivery", applied: false, thrown: true },
    ]);
    expect(app.supabaseClient.mutationAttempts).toHaveLength(1);
    expect(
      app.supabaseClient.mutationAttempts[0].applied,
    ).toBe(false);
    await expect(env.ruleRows()).resolves.toEqual([]);
  });

  it("case 3: known RLS rollback (403 + SQLSTATE 42501) -> legacy generic 500 byte-for-byte, zero writes", async () => {
    const suite = await app.getForgeApplicationSuite();
    const realManual =
      suite.transactionReviewApplicationSuite
        .manualAssignmentService;
    const spoofedOwnerSuite = Object.freeze({
      ...suite,
      transactionReviewApplicationSuite: Object.freeze({
        ...suite.transactionReviewApplicationSuite,
        manualAssignmentService: Object.freeze({
          assignTransactionToProperty: (input) =>
            realManual.assignTransactionToProperty({
              ...input,
              ownerId:
                "99999999-9999-4999-8999-999999999999",
            }),
        }),
      }),
    });
    app.getForgeApplicationSuite = async () => spoofedOwnerSuite;

    const response = await POST(
      assignRequest({ transaction, property }),
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "Unable to assign transaction to property.",
    });
    expect(app.supabaseClient.transportEvents).toEqual([
      {
        phase: "db-error",
        applied: false,
        httpStatus: 403,
        code: "42501",
      },
    ]);
    expect(app.supabaseClient.mutationAttempts).toHaveLength(1);
    expect(
      app.supabaseClient.mutationAttempts[0].applied,
    ).toBe(false);
    await expect(env.ruleRows()).resolves.toEqual([]);
  });

  it("case 4: acknowledged result + mapping fault -> committed truthfully, exactly one write, no retry", async () => {
    app.supabaseClient.faults.corruptRow = true;

    const response = await POST(
      assignRequest({ transaction, property }),
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.rule).toEqual({
      id: "manual-property-rule:property-1:transaction-1",
      type: "manual",
      property,
      priority: 1000,
      ownerId: OWNER_A,
      organizationId: null,
      enabled: true,
      match: {
        field: "merchantName",
        value: "LOWES",
        mode: "equals",
      },
    });
    expect(app.supabaseClient.fetchCalls).toHaveLength(1);
    expect(app.supabaseClient.transportEvents).toEqual([
      { phase: "ack", applied: true, httpStatus: 201 },
    ]);
    await expect(env.ruleRows()).resolves.toHaveLength(1);
  });

  it("case 5: ambiguous gateway response (502, no database code) -> UNKNOWN, never a rollback claim", async () => {
    app.supabaseClient.faults.gatewayError = true;

    const response = await POST(
      assignRequest({ transaction, property }),
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: UNKNOWN_ERROR,
    });
    expect(app.supabaseClient.transportEvents).toEqual([
      { phase: "gateway", applied: false, httpStatus: 502 },
    ]);
    expect(app.supabaseClient.mutationAttempts).toHaveLength(1);
    await expect(env.ruleRows()).resolves.toEqual([]);
  });

  it("case 6: undecodable success body after apply -> UNKNOWN, write preserved exactly once", async () => {
    app.supabaseClient.faults.invalidResponse = true;

    const response = await POST(
      assignRequest({ transaction, property }),
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: UNKNOWN_ERROR,
    });
    expect(app.supabaseClient.transportEvents).toEqual([
      {
        phase: "invalid-response",
        applied: true,
        httpStatus: 201,
      },
    ]);
    expect(app.supabaseClient.mutationAttempts).toHaveLength(1);
    expect(
      app.supabaseClient.mutationAttempts[0].applied,
    ).toBe(true);
    await expect(env.ruleRows()).resolves.toHaveLength(1);
  });

  it("success over the installed builder: 201 acknowledgement commits exactly once", async () => {
    const response = await POST(
      assignRequest({ transaction, property }),
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.rule.id).toBe(
      "manual-property-rule:property-1:transaction-1",
    );
    expect(app.supabaseClient.fetchCalls).toHaveLength(1);
    expect(app.supabaseClient.transportEvents).toEqual([
      { phase: "ack", applied: true, httpStatus: 201 },
    ]);
    await expect(env.ruleRows()).resolves.toHaveLength(1);
  });
});
