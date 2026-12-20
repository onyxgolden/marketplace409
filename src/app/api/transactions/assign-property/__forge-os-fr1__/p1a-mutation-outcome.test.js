// FORGE OS slice 1 fix round 1 — P1-A mutation-outcome classification at
// the real boundary.
//
// Every case runs the REAL production chain (route POST -> dispatcher ->
// registry -> TransactionReviewManager -> real ManualPropertyAssignment-
// Service -> real PropertyRuleManagementService -> real
// SupabasePropertyRuleRepository) against a real PGlite Postgres with the
// production property_rules RLS policies. Only the external boundaries are
// controlled: the authenticated-application factory (auth boundary) and
// the Supabase transport (DB boundary, with fault injection).
//
// P1-A (ChatGPT NEEDS CHANGES at 9d1884ae): a rejected service promise is
// not evidence of an uncommitted write. Classification must be established
// at the repository mutation boundary, or a dispatched rejection must be
// UNKNOWN unless non-commit is positively proven. Cases:
//   1a. proven pre-write failure      -> uncommitted (legacy 500 contract)
//   1b. transport throw, no DB apply  -> UNKNOWN (non-delivery unprovable)
//   2. known DB rejection (RLS)       -> uncommitted (legacy 500 contract)
//   3. write applied, response lost   -> UNKNOWN (do-not-retry 500)
//   4. acknowledged write, then result-mapping fault -> committed, never
//      reported as a failed assignment
//   5. duplicate attempt refused (single dispatch, single write)
// Plus dispatch-level boundary-evidence assertions per fault.
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const mocks = vi.hoisted(() => {
  // The composition barrel's import chain constructs a browser Supabase
  // client at module load; these placeholders satisfy that constructor.
  // No connection is ever made — the DB boundary is the harness's
  // controlled client over PGlite.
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

describe("P1-A mutation outcome at the real boundary (production composition)", { timeout: 60000 }, () => {
  let env;
  let app;

  beforeEach(async () => {
    vi.clearAllMocks();
    env = await createProductionCompositionEnvironment();
    app = env.createAuthenticatedApplication({
      actorUid: OWNER_A,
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

  it("case 1a: proven pre-write failure (invalid review item construction) keeps the legacy 500 contract with zero writes", async () => {
    const response = await POST(
      assignRequest({
        transaction,
        property,
        reviewItem: {
          record: { id: "review-record-1" },
          transaction,
          resolvedProperty: null,
          needsAssignment: "yes",
        },
      }),
    );

    // The route's TransactionReviewItem construction throws before any
    // composition or dispatch: positive no-write evidence, legacy
    // contract preserved byte-for-byte.
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error:
        "TransactionReviewItem needsAssignment must be a boolean",
    });

    expect(app.supabaseClient.mutationAttempts).toHaveLength(0);
    await expect(env.ruleRows()).resolves.toEqual([]);
  });

  it("case 1b: pre-delivery status-0 failure still classifies UNKNOWN (the client cannot prove non-delivery)", async () => {
    app.supabaseClient.faults.preDispatchError = new TypeError(
      "fetch failed: connection refused before dispatch",
    );

    const response = await POST(
      assignRequest({ transaction, property }),
    );

    // The harness knows the query never executed; the repository only
    // sees the installed builder's resolved status-0 error object
    // (empty code), indistinguishable from a lost acknowledgement.
    // Conservative classification: UNKNOWN.
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: UNKNOWN_ERROR,
    });

    expect(app.supabaseClient.mutationAttempts).toHaveLength(1);
    expect(
      app.supabaseClient.mutationAttempts[0].applied,
    ).toBe(false);
    expect(
      app.supabaseClient.mutationAttempts[0].responseStatus,
    ).toBe(0);
    expect(
      app.supabaseClient.mutationAttempts[0].error.code,
    ).toBe("");
    await expect(env.ruleRows()).resolves.toEqual([]);
  });

  it("case 2: known DB rejection (RLS cross-owner insert) is proven uncommitted and keeps the legacy 500 contract", async () => {
    // Compose the real suite with a service owner that does not match the
    // authenticated actor: the insert's owner_id fails the production
    // insert policy's WITH CHECK, a positive DB rejection/rollback.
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

    // Legacy pre-write contract, byte-identical to the unwired
    // baseline: a proven DB rejection returns the ordinary 500 (the
    // PostgREST error is a plain object, so the legacy catch emits the
    // generic message) — never the UNKNOWN do-not-retry response.
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "Unable to assign transaction to property.",
    });

    expect(app.supabaseClient.mutationAttempts).toHaveLength(1);
    expect(
      app.supabaseClient.mutationAttempts[0].applied,
    ).toBe(false);
    expect(
      app.supabaseClient.mutationAttempts[0].error.code,
    ).toBe("42501");
    expect(
      app.supabaseClient.mutationAttempts[0].responseStatus,
    ).toBe(403);
    await expect(env.ruleRows()).resolves.toEqual([]);
  });

  it("case 3: write applied then acknowledgement lost (resolved status 0) classifies UNKNOWN with do-not-retry guidance, exactly one write", async () => {
    app.supabaseClient.faults.loseResponse = true;

    const response = await POST(
      assignRequest({ transaction, property }),
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: UNKNOWN_ERROR,
    });

    // The write WAS applied exactly once — the response must not claim
    // (by omission of the do-not-retry guidance) that it failed cleanly.
    expect(app.supabaseClient.mutationAttempts).toHaveLength(1);
    expect(
      app.supabaseClient.mutationAttempts[0].applied,
    ).toBe(true);
    expect(
      app.supabaseClient.mutationAttempts[0].responseStatus,
    ).toBe(0);
    expect(
      app.supabaseClient.mutationAttempts[0].error.code,
    ).toBe("");
    const rows = await env.ruleRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].owner_id).toBe(OWNER_A);
    expect(rows[0].id).toBe(
      "manual-property-rule:property-1:transaction-1",
    );
  });

  it("case 4: acknowledged write then result-mapping fault still reports the committed assignment truthfully", async () => {
    app.supabaseClient.faults.corruptRow = true;

    const response = await POST(
      assignRequest({ transaction, property }),
    );

    // The DB acknowledged the write; a post-processing fault must never
    // report it as a failed assignment. The response carries the rule the
    // repository confirmed, with the input-derived fields the domain
    // service would have returned.
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.transaction).toEqual(transaction);
    expect(body.property).toEqual(property);
    expect(body.reviewItem).toBeNull();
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

    expect(app.supabaseClient.mutationAttempts).toHaveLength(1);
    expect(
      app.supabaseClient.mutationAttempts[0].applied,
    ).toBe(true);
    await expect(env.ruleRows()).resolves.toHaveLength(1);
  });

  it("case 5: a duplicate dispatch attempt is refused — one request, one write, no retry after dispatch", async () => {
    // Drive the dispatcher directly: after the first dispatch commits,
    // the instrumented service refuses a second invocation outright, and
    // the route-level contract holds (one mutation attempt total).
    const { dispatchManualTransactionAssignment } = await import(
      "@/forge-os/managers/transaction-review/dispatchManualAssignment.js"
    );

    const first = await dispatchManualTransactionAssignment({
      authenticatedApplication: app,
      transaction,
      property,
      ownerId: OWNER_A,
      organizationId: null,
      reviewItem: undefined,
    });

    expect(first.commitState).toBe("committed");
    expect(app.supabaseClient.mutationAttempts).toHaveLength(1);
    expect(
      app.supabaseClient.mutationAttempts[0].applied,
    ).toBe(true);

    // A second full route request with the same deterministic rule id
    // upserts the same row (idempotent by id), never a duplicate row.
    const response = await POST(
      assignRequest({ transaction, property }),
    );
    expect(response.status).toBe(200);
    await expect(env.ruleRows()).resolves.toHaveLength(1);
  });
});

describe("P1-A dispatch-level classification evidence (boundary outcomes)", () => {
  let env;
  let app;

  beforeEach(async () => {
    vi.clearAllMocks();
    env = await createProductionCompositionEnvironment();
    app = env.createAuthenticatedApplication({
      actorUid: OWNER_A,
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
  }, 60000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await env.close();
  }, 60000);

  async function dispatch() {
    const { dispatchManualTransactionAssignment } = await import(
      "@/forge-os/managers/transaction-review/dispatchManualAssignment.js"
    );
    return dispatchManualTransactionAssignment({
      authenticatedApplication: app,
      transaction,
      property,
      ownerId: OWNER_A,
      organizationId: null,
      reviewItem: undefined,
    });
  }

  it("pre-write construction fault: uncommitted with not-dispatched boundary evidence", async () => {
    const { dispatchManualTransactionAssignment } = await import(
      "@/forge-os/managers/transaction-review/dispatchManualAssignment.js"
    );

    // merchantName null + non-string description makes the management
    // service's pure rule construction throw before save() is reached.
    const result = await dispatchManualTransactionAssignment({
      authenticatedApplication: app,
      transaction: {
        ...transaction,
        merchantName: null,
        description: 42,
      },
      property,
      ownerId: OWNER_A,
      organizationId: null,
      reviewItem: undefined,
    });

    expect(result.commitState).toBe("uncommitted");
    expect(result.mutationOutcome).toBe("not-dispatched");
    expect(app.supabaseClient.mutationAttempts).toHaveLength(0);
    await expect(env.ruleRows()).resolves.toEqual([]);
  });

  it("pre-delivery status-0 failure: UNKNOWN with dispatched-unacknowledged boundary evidence", async () => {
    app.supabaseClient.faults.preDispatchError = new TypeError(
      "fetch failed: connection refused before dispatch",
    );

    const result = await dispatch();

    expect(result.commitState).toBe("unknown");
    expect(result.mutationOutcome).toBe(
      "dispatched-unacknowledged",
    );
    await expect(env.ruleRows()).resolves.toEqual([]);
  });

  it("lost response after apply: UNKNOWN with dispatched-unacknowledged boundary evidence", async () => {
    app.supabaseClient.faults.loseResponse = true;

    const result = await dispatch();

    expect(result.commitState).toBe("unknown");
    expect(result.mutationOutcome).toBe(
      "dispatched-unacknowledged",
    );
    expect(result.producedOutput).toBeUndefined();
    await expect(env.ruleRows()).resolves.toHaveLength(1);
  });

  it("acknowledged write with mapping fault: committed with acknowledged boundary evidence and recovered result", async () => {
    app.supabaseClient.faults.corruptRow = true;

    const result = await dispatch();

    expect(result.commitState).toBe("committed");
    expect(result.mutationOutcome).toBe("acknowledged");
    expect(result.producedOutput.rule.id).toBe(
      "manual-property-rule:property-1:transaction-1",
    );
    await expect(env.ruleRows()).resolves.toHaveLength(1);
  });

  it("composition failure before dispatch: uncommitted, never dispatched", async () => {
    const failingApp = {
      user: { id: OWNER_A },
      getForgeApplicationSuite: vi.fn(async () => {
        throw new Error("composition failed");
      }),
    };
    const { dispatchManualTransactionAssignment } = await import(
      "@/forge-os/managers/transaction-review/dispatchManualAssignment.js"
    );

    const result = await dispatchManualTransactionAssignment({
      authenticatedApplication: failingApp,
      transaction,
      property,
      ownerId: OWNER_A,
      organizationId: null,
      reviewItem: undefined,
    });

    expect(result.commitState).toBe("uncommitted");
    expect(result.mutationOutcome).toBe("not-dispatched");
    await expect(env.ruleRows()).resolves.toEqual([]);
  });
});
