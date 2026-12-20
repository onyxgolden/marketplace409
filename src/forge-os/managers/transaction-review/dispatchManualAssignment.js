import { randomUUID } from "node:crypto";

import {
  createAuthenticatedForgeRuntime,
} from "../../runtime/createAuthenticatedForgeRuntime.js";

import {
  createManagerRequestContract,
} from "../../contracts/v1/requests/index.js";

const REQUEST_VERSION = Object.freeze({
  major: 1,
  minor: 0,
  patch: 0,
  identifier: "1.0.0",
});

const MANUAL_ASSIGNMENT_CAPABILITY =
  "transaction.assignment.manual";

export function createCommitTracker() {
  return {
    callCount: 0,
    state: "not-started",
    result: undefined,
    error: undefined,
  };
}

// Wraps the real manualAssignmentService (never a mock/stand-in) so the
// route can classify the outcome of the single underlying write truthfully
// even when something after the write throws. Refuses a second call
// outright rather than ever allowing a retry/fallback write.
export function instrumentManualAssignmentService(
  realService,
  tracker,
) {
  return Object.freeze({
    async assignTransactionToProperty(
      input,
    ) {
      if (tracker.callCount > 0) {
        throw new Error(
          "forge-os wiring: manual assignment service already invoked for this request; refusing a second call.",
        );
      }

      tracker.callCount += 1;
      tracker.state = "in-flight";

      try {
        const result =
          await realService.assignTransactionToProperty(
            input,
          );

        tracker.state = "committed";
        tracker.result = result;

        return result;
      } catch (error) {
        tracker.state =
          tracker.state === "in-flight"
            ? "uncommitted"
            : "unknown";
        tracker.error = error;

        throw error;
      }
    },
  });
}

// Reachable states, by construction, are only "uncommitted" (no call ever
// attempted the write) and "committed" (the write's own promise resolved).
// "unknown" is a defensive classification for any tracker state that
// violates that invariant (see dispatchManualAssignment.test.js) rather
// than a state this wiring can itself produce — never guess committed.
export function classifyCommitState(
  tracker,
) {
  if (tracker.callCount === 0) {
    return "uncommitted";
  }

  if (
    tracker.state === "committed" ||
    tracker.state === "uncommitted"
  ) {
    return tracker.state;
  }

  return "unknown";
}

function wrapAuthenticatedApplicationForManualAssignment({
  authenticatedApplication,
  tracker,
}) {
  return Object.freeze({
    ...authenticatedApplication,
    getForgeApplicationSuite:
      async () => {
        const suite =
          await authenticatedApplication.getForgeApplicationSuite();

        return Object.freeze({
          ...suite,
          transactionReviewApplicationSuite:
            Object.freeze({
              ...suite.transactionReviewApplicationSuite,
              manualAssignmentService:
                instrumentManualAssignmentService(
                  suite
                    .transactionReviewApplicationSuite
                    .manualAssignmentService,
                  tracker,
                ),
            }),
        });
      },
  });
}

export function buildManualAssignmentRequestContract({
  input,
  ownerId,
  organizationId,
}) {
  const requestId = randomUUID();
  const workflowId = randomUUID();
  const correlationId = randomUUID();

  return createManagerRequestContract({
    contractId:
      `forge.request.transaction-review.manual.${requestId}`,
    version: REQUEST_VERSION,
    description:
      "Requests manual transaction-to-property assignment.",
    provenance: {
      requestId,
      workflowId,
      correlationId,
      origin: Object.freeze({
        componentType: "api-route",
        componentId:
          "transactions.assign-property",
      }),
      contextVersion: "1.0.0",
    },
    targetWorkspace: "forge-financial",
    requestedCapability:
      MANUAL_ASSIGNMENT_CAPABILITY,
    input: Object.freeze({
      ...input,
    }),
    grantedAuthority: Object.freeze({}),
    securityScope: Object.freeze({
      ownerId,
      organizationId,
    }),
  });
}

// Single entry point the route calls. Builds one fresh runtime/registry/
// evidence-registry/context-store for this request only (no cross-request
// caching), dispatches exactly one manager request, and always returns a
// truthful commit classification instead of throwing — the route decides
// the HTTP response from `commitState`, never from guessing.
export async function dispatchManualTransactionAssignment({
  authenticatedApplication,
  transaction,
  property,
  ownerId,
  organizationId = null,
  reviewItem,
  // Test-only seam, mirroring createAuthenticatedForgeRuntime's own
  // authenticatedApplicationFactory override: lets fault-injection tests
  // substitute a runtime whose evidence/governance/context stage throws,
  // while every other stage (dispatcher, registry, manager, the real
  // instrumented service) stays real. The route never passes this.
  createRuntime = createAuthenticatedForgeRuntime,
}) {
  const tracker = createCommitTracker();

  const wrappedAuthenticatedApplication =
    wrapAuthenticatedApplicationForManualAssignment(
      {
        authenticatedApplication,
        tracker,
      },
    );

  const request =
    buildManualAssignmentRequestContract(
      {
        input: {
          transaction,
          property,
          ownerId,
          organizationId,
          reviewItem,
        },
        ownerId,
        organizationId,
      },
    );

  try {
    const { runtime } =
      await createRuntime({
        authenticatedApplicationFactory:
          async () =>
            wrappedAuthenticatedApplication,
      });

    const outcome =
      await runtime.dispatch(request);

    return Object.freeze({
      commitState:
        classifyCommitState(tracker),
      outcome,
      producedOutput:
        outcome.payload.producedOutput,
      error: undefined,
    });
  } catch (error) {
    return Object.freeze({
      commitState:
        classifyCommitState(tracker),
      outcome: undefined,
      producedOutput: tracker.result,
      error,
    });
  }
}
