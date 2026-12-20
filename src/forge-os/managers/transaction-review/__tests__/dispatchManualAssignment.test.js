import {
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  buildManualAssignmentRequestContract,
  classifyCommitState,
  createCommitTracker,
  dispatchManualTransactionAssignment,
  instrumentManualAssignmentService,
} from "../dispatchManualAssignment.js";

import {
  ForgeRuntime,
} from "../../../runtime/ForgeRuntime.js";

import {
  createAuthenticatedForgeRuntime,
} from "../../../runtime/createAuthenticatedForgeRuntime.js";

const transaction = Object.freeze({
  id: "transaction-1",
});

const property = Object.freeze({
  id: "property-1",
});

const assignmentResult = Object.freeze({
  transaction,
  property,
  rule: Object.freeze({ id: "rule-1" }),
  reviewItem: null,
});

function createForgeApplicationSuite({
  assignTransactionToProperty,
} = {}) {
  return Object.freeze({
    financialApplicationSuite: {
      financialOperationsApplication: {
        buildFinancialOperations:
          vi.fn(async () => ({
            type: "financial-operations",
            actions: [],
          })),
      },
    },
    transactionReviewApplicationSuite: {
      manualAssignmentService: {
        assignTransactionToProperty:
          assignTransactionToProperty ??
          vi.fn(async () => assignmentResult),
      },
      bulkAssignmentService: {
        assignTransactionsToProperty:
          vi.fn(async (input) => ({
            assignedCount:
              input.transactionIds?.length ?? 0,
          })),
      },
    },
  });
}

function createAuthenticatedApplication({
  ownerId = "owner-1",
  assignTransactionToProperty,
} = {}) {
  const forgeApplicationSuite =
    createForgeApplicationSuite({
      assignTransactionToProperty,
    });

  const getForgeApplicationSuite =
    vi.fn(async () => forgeApplicationSuite);

  return {
    supabaseClient: {
      identity: "request-scoped-client",
    },
    user: { id: ownerId },
    getForgeApplicationSuite,
    forgeApplicationSuite,
  };
}

describe("classifyCommitState", () => {
  it("reports uncommitted when the service was never called", () => {
    expect(
      classifyCommitState(createCommitTracker()),
    ).toBe("uncommitted");
  });

  it("reports committed only on acknowledged boundary evidence", () => {
    const tracker = createCommitTracker();
    tracker.callCount = 1;
    tracker.mutationOutcome = "acknowledged";

    expect(classifyCommitState(tracker)).toBe(
      "committed",
    );
  });

  it("reports uncommitted on proven rejection or proven non-dispatch", () => {
    const rejected = createCommitTracker();
    rejected.callCount = 1;
    rejected.mutationOutcome = "rejected";

    expect(classifyCommitState(rejected)).toBe(
      "uncommitted",
    );

    const notDispatched = createCommitTracker();
    notDispatched.callCount = 1;
    notDispatched.mutationOutcome = "not-dispatched";

    expect(classifyCommitState(notDispatched)).toBe(
      "uncommitted",
    );
  });

  it("refuses to guess for a dispatched write without boundary proof", () => {
    const unacknowledged = createCommitTracker();
    unacknowledged.callCount = 1;
    unacknowledged.mutationOutcome =
      "dispatched-unacknowledged";

    expect(
      classifyCommitState(unacknowledged),
    ).toBe("unknown");

    const unrecognized = createCommitTracker();
    unrecognized.callCount = 1;
    unrecognized.mutationOutcome = "something-else";

    expect(
      classifyCommitState(unrecognized),
    ).toBe("unknown");
  });
});

describe("instrumentManualAssignmentService", () => {
  it("tracks exactly one committed call and returns the real result", async () => {
    const tracker = createCommitTracker();
    const realService = {
      assignTransactionToProperty:
        vi.fn(async () => assignmentResult),
    };

    const instrumented =
      instrumentManualAssignmentService(
        realService,
        tracker,
      );

    const result =
      await instrumented.assignTransactionToProperty(
        { transaction, property },
      );

    expect(result).toBe(assignmentResult);
    expect(tracker.callCount).toBe(1);
    expect(tracker.mutationOutcome).toBe("acknowledged");
    expect(tracker.result).toBe(
      assignmentResult,
    );
    expect(
      realService.assignTransactionToProperty,
    ).toHaveBeenCalledTimes(1);
  });

  it("classifies a proven DB rejection as uncommitted and rethrows", async () => {
    const tracker = createCommitTracker();
    const failure = new Error(
      "Assignment failed.",
    );
    failure.propertyRuleWriteOutcome = "rejected";
    const realService = {
      assignTransactionToProperty:
        vi.fn(async () => {
          throw failure;
        }),
    };

    const instrumented =
      instrumentManualAssignmentService(
        realService,
        tracker,
      );

    await expect(
      instrumented.assignTransactionToProperty(
        {},
      ),
    ).rejects.toBe(failure);

    expect(tracker.callCount).toBe(1);
    expect(tracker.mutationOutcome).toBe("rejected");
    expect(classifyCommitState(tracker)).toBe(
      "uncommitted",
    );
    expect(tracker.error).toBe(failure);
  });

  it("classifies an unmarked rejection as UNKNOWN, never uncommitted (a rejected promise is not no-write evidence)", async () => {
    const tracker = createCommitTracker();
    const failure = new Error(
      "fetch failed: response lost after dispatch",
    );
    const realService = {
      assignTransactionToProperty:
        vi.fn(async () => {
          throw failure;
        }),
    };

    const instrumented =
      instrumentManualAssignmentService(
        realService,
        tracker,
      );

    await expect(
      instrumented.assignTransactionToProperty(
        {},
      ),
    ).rejects.toBe(failure);

    expect(tracker.callCount).toBe(1);
    expect(tracker.mutationOutcome).toBe(
      "dispatched-unacknowledged",
    );
    expect(classifyCommitState(tracker)).toBe("unknown");
    expect(tracker.error).toBe(failure);
  });

  it("recovers a committed result when the boundary acknowledged the write but a downstream fault threw", async () => {
    const tracker = createCommitTracker();
    const failure = new Error(
      "row conversion failed after acknowledgement",
    );
    failure.propertyRuleWriteOutcome = "acknowledged";
    failure.acknowledgedRule = Object.freeze({
      id: "rule-1",
    });
    const realService = {
      assignTransactionToProperty:
        vi.fn(async () => {
          throw failure;
        }),
    };

    const instrumented =
      instrumentManualAssignmentService(
        realService,
        tracker,
      );

    await expect(
      instrumented.assignTransactionToProperty({
        transaction,
        property,
      }),
    ).rejects.toBe(failure);

    expect(tracker.mutationOutcome).toBe("acknowledged");
    expect(classifyCommitState(tracker)).toBe(
      "committed",
    );
    expect(tracker.result).toEqual({
      transaction,
      property,
      rule: { id: "rule-1" },
      reviewItem: null,
    });
  });

  it("refuses a second call outright -- no fallback or retry writes a second row", async () => {
    const tracker = createCommitTracker();
    const realService = {
      assignTransactionToProperty:
        vi.fn(async () => assignmentResult),
    };

    const instrumented =
      instrumentManualAssignmentService(
        realService,
        tracker,
      );

    await instrumented.assignTransactionToProperty(
      {},
    );

    await expect(
      instrumented.assignTransactionToProperty(
        {},
      ),
    ).rejects.toThrow(
      "already invoked for this request",
    );

    expect(
      realService.assignTransactionToProperty,
    ).toHaveBeenCalledTimes(1);
    expect(tracker.callCount).toBe(1);
    expect(classifyCommitState(tracker)).toBe(
      "committed",
    );
  });
});

describe("buildManualAssignmentRequestContract", () => {
  it("never derives identity/owner/capability from request-body-shaped input", () => {
    const request =
      buildManualAssignmentRequestContract({
        input: {
          transaction,
          property,
          ownerId: "owner-1",
          organizationId: null,
        },
        ownerId: "owner-1",
        organizationId: null,
      });

    expect(
      request.payload.requestedCapability,
    ).toBe("transaction.assignment.manual");
    expect(
      request.payload.targetWorkspace,
    ).toBe("forge-financial");
    expect(
      request.provenance.requestId,
    ).not.toBe(undefined);
    expect(
      request.provenance.requestId,
    ).not.toBe("");

    const secondRequest =
      buildManualAssignmentRequestContract({
        input: {},
        ownerId: "owner-1",
        organizationId: null,
      });

    expect(
      request.provenance.requestId,
    ).not.toBe(secondRequest.provenance.requestId);
  });
});

describe("dispatchManualTransactionAssignment -- happy path", () => {
  it("dispatches through the real dispatcher/manager and classifies the commit as committed", async () => {
    const authenticatedApplication =
      createAuthenticatedApplication();

    const result =
      await dispatchManualTransactionAssignment(
        {
          authenticatedApplication,
          transaction,
          property,
          ownerId: "owner-1",
          organizationId: null,
          reviewItem: undefined,
        },
      );

    expect(result.commitState).toBe(
      "committed",
    );
    expect(result.error).toBe(undefined);
    expect(
      result.outcome.payload.managerIdentity,
    ).toBe("transaction-review-manager");
    expect(
      result.outcome.payload.capabilityInvoked,
    ).toBe("transaction.assignment.manual");
    expect(result.producedOutput).toEqual(
      assignmentResult,
    );
    expect(
      authenticatedApplication
        .forgeApplicationSuite
        .transactionReviewApplicationSuite
        .manualAssignmentService
        .assignTransactionToProperty,
    ).toHaveBeenCalledTimes(1);
  });
});

describe("dispatchManualTransactionAssignment -- fault injection: pre-dispatch", () => {
  it("classifies composition failures before any call as uncommitted", async () => {
    const authenticatedApplication = {
      user: { id: "owner-1" },
      getForgeApplicationSuite:
        vi.fn(async () => ({
          // Missing financialApplicationSuite entirely --
          // registerAuthenticatedBusinessManagers throws during
          // composition, before the dispatcher or any manager exists.
          transactionReviewApplicationSuite: {
            manualAssignmentService: {
              assignTransactionToProperty:
                vi.fn(async () => assignmentResult),
            },
            bulkAssignmentService: {
              assignTransactionsToProperty:
                vi.fn(async () => ({
                  assignedCount: 0,
                })),
            },
          },
        })),
    };

    const result =
      await dispatchManualTransactionAssignment(
        {
          authenticatedApplication,
          transaction,
          property,
          ownerId: "owner-1",
          organizationId: null,
        },
      );

    expect(result.commitState).toBe(
      "uncommitted",
    );
    expect(result.error).toBeInstanceOf(
      Error,
    );
    expect(
      result.error.message,
    ).toContain(
      "financial operations application",
    );
    expect(result.outcome).toBe(undefined);
  });
});

describe("dispatchManualTransactionAssignment -- fault injection: service rejection", () => {
  it("classifies an unmarked service rejection as UNKNOWN with the real error preserved (no no-write evidence)", async () => {
    const failure = new Error(
      "Assignment failed.",
    );

    const authenticatedApplication =
      createAuthenticatedApplication({
        assignTransactionToProperty:
          vi.fn(async () => {
            throw failure;
          }),
      });

    const result =
      await dispatchManualTransactionAssignment(
        {
          authenticatedApplication,
          transaction,
          property,
          ownerId: "owner-1",
          organizationId: null,
        },
      );

    expect(result.commitState).toBe("unknown");
    expect(result.mutationOutcome).toBe(
      "dispatched-unacknowledged",
    );
    expect(result.error).toBe(failure);
    expect(result.outcome).toBe(undefined);
    expect(
      authenticatedApplication
        .forgeApplicationSuite
        .transactionReviewApplicationSuite
        .manualAssignmentService
        .assignTransactionToProperty,
    ).toHaveBeenCalledTimes(1);
  });

  it("classifies a proven DB rejection as uncommitted with the real error preserved", async () => {
    const failure = new Error(
      "new row violates row-level security policy",
    );
    failure.propertyRuleWriteOutcome = "rejected";

    const authenticatedApplication =
      createAuthenticatedApplication({
        assignTransactionToProperty:
          vi.fn(async () => {
            throw failure;
          }),
      });

    const result =
      await dispatchManualTransactionAssignment(
        {
          authenticatedApplication,
          transaction,
          property,
          ownerId: "owner-1",
          organizationId: null,
        },
      );

    expect(result.commitState).toBe(
      "uncommitted",
    );
    expect(result.mutationOutcome).toBe("rejected");
    expect(result.error).toBe(failure);
    expect(result.outcome).toBe(undefined);
  });
});

// Post-service faults: the real write (the instrumented real service call)
// succeeds in every one of these -- committed by construction -- while a
// distinct downstream stage (evidence coordination, governance, context
// application) is the thing deliberately faulted. createRuntime is the
// same test-only seam dispatchManualAssignment.js documents: it still
// calls the real createAuthenticatedForgeRuntime to build the real
// registry/manager/dispatcher around the real (instrumented) service, and
// only swaps the ForgeRuntime instance's named collaborator for a
// throwing one.
async function buildFaultedRuntime({
  authenticatedApplicationFactory,
  fault,
}) {
  const composed = await createAuthenticatedForgeRuntime({
    authenticatedApplicationFactory,
  });

  const faultedRuntime = new ForgeRuntime({
    managerRegistry: composed.managerRegistry,
    contextStore: composed.runtime.contextStore,
    contextContributionApplier:
      composed.runtime.contextContributionApplier,
    ...fault,
  });

  return {
    ...composed,
    runtime: faultedRuntime,
  };
}

describe.each([
  [
    "evidence coordination",
    {
      evidenceCoordinator: {
        process() {
          throw new Error(
            "Injected evidence coordination failure.",
          );
        },
      },
    },
    "Injected evidence coordination failure.",
  ],
  [
    "governance",
    {
      governanceEvaluator: {
        evaluate() {
          throw new Error(
            "Injected governance evaluation failure.",
          );
        },
      },
    },
    "Injected governance evaluation failure.",
  ],
  [
    "context application",
    {
      contextContributionApplier: {
        apply() {
          throw new Error(
            "Injected context application failure.",
          );
        },
      },
    },
    "Injected context application failure.",
  ],
])(
  "dispatchManualTransactionAssignment -- fault injection: post-service (%s)",
  (_label, fault, expectedMessage) => {
    it("still classifies the already-committed write as committed, never as a failed assignment", async () => {
      const authenticatedApplication =
        createAuthenticatedApplication();

      const createRuntime = (options) =>
        buildFaultedRuntime({
          ...options,
          fault,
        });

      const result =
        await dispatchManualTransactionAssignment(
          {
            authenticatedApplication,
            transaction,
            property,
            ownerId: "owner-1",
            organizationId: null,
            createRuntime,
          },
        );

      expect(result.commitState).toBe(
        "committed",
      );
      expect(result.outcome).toBe(undefined);
      expect(result.error).toBeInstanceOf(
        Error,
      );
      expect(result.error.message).toBe(
        expectedMessage,
      );
      // The route reads producedOutput, not outcome, on this path --
      // recovered from the tracker because the real service call (the
      // real write) already completed before the injected stage threw.
      expect(result.producedOutput).toEqual(
        assignmentResult,
      );
      expect(
        authenticatedApplication
          .forgeApplicationSuite
          .transactionReviewApplicationSuite
          .manualAssignmentService
          .assignTransactionToProperty,
      ).toHaveBeenCalledTimes(1);
    });
  },
);

describe("dispatchManualTransactionAssignment -- concurrency", () => {
  it("keeps distinct owners' runtimes, registries, and commit trackers fully independent, even with one failed composition", async () => {
    const ownerA =
      createAuthenticatedApplication({
        ownerId: "owner-a",
      });

    const ownerB =
      createAuthenticatedApplication({
        ownerId: "owner-b",
      });

    const ownerCFailure = new Error(
      "owner-c composition failed.",
    );

    const ownerCFailing = {
      user: { id: "owner-c" },
      getForgeApplicationSuite:
        vi.fn(async () => {
          throw ownerCFailure;
        }),
    };

    const [resultA, resultB, resultC] =
      await Promise.all([
        dispatchManualTransactionAssignment({
          authenticatedApplication: ownerA,
          transaction,
          property,
          ownerId: "owner-a",
          organizationId: null,
        }),
        dispatchManualTransactionAssignment({
          authenticatedApplication: ownerB,
          transaction,
          property,
          ownerId: "owner-b",
          organizationId: null,
        }),
        dispatchManualTransactionAssignment({
          authenticatedApplication:
            ownerCFailing,
          transaction,
          property,
          ownerId: "owner-c",
          organizationId: null,
        }),
      ]);

    expect(resultA.commitState).toBe(
      "committed",
    );
    expect(resultB.commitState).toBe(
      "committed",
    );
    expect(resultC.commitState).toBe(
      "uncommitted",
    );
    expect(resultC.error).toBe(
      ownerCFailure,
    );

    expect(
      ownerA.forgeApplicationSuite
        .transactionReviewApplicationSuite
        .manualAssignmentService
        .assignTransactionToProperty,
    ).toHaveBeenCalledTimes(1);
    expect(
      ownerB.forgeApplicationSuite
        .transactionReviewApplicationSuite
        .manualAssignmentService
        .assignTransactionToProperty,
    ).toHaveBeenCalledTimes(1);

    // Each request built its own ManagerRegistry -- if the registry were
    // cached/shared across requests, the second registration of
    // "transaction-review-manager" would throw
    // ("Manager already registered"). All three resolved above without
    // that collision, which is only possible with per-request registries.
    expect(
      resultA.outcome.provenance.requestId,
    ).not.toBe(
      resultB.outcome.provenance.requestId,
    );
  });
});
