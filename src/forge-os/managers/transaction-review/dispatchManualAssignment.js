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
    // Mutation outcome established at the repository boundary (see
    // supabase-property-rule.repository.ts): "not-dispatched" until the
    // service proves otherwise, then "rejected" (DB refused — no write),
    // "acknowledged" (DB confirmed the write), or
    // "dispatched-unacknowledged" (dispatched, outcome unproven).
    mutationOutcome: "not-dispatched",
    result: undefined,
    error: undefined,
  };
}

// Reads the mutation-outcome marker the property-rule repository stamps
// on its errors. Duck-typed on purpose: the forge-os dispatch layer
// classifies outcomes without importing domain error classes.
function mutationOutcomeOf(error) {
  const outcome = error?.propertyRuleWriteOutcome;
  return outcome === "rejected" ||
    outcome === "acknowledged" ||
    outcome === "not-dispatched"
    ? outcome
    : undefined;
}

// Wraps the real manualAssignmentService (never a mock/stand-in) so the
// route can classify the outcome of the single underlying write truthfully
// even when something after the write throws. Refuses a second call
// outright rather than ever allowing a retry/fallback write.
//
// Classification is established at the mutation boundary, never inferred
// from the service promise settling: a rejection is evidence of an
// uncommitted write ONLY when the repository positively proved no write
// ("rejected" / "not-dispatched"). A dispatched rejection without that
// proof (transport failure, lost acknowledgement) stays
// "dispatched-unacknowledged" and classifies UNKNOWN — the write may
// have been applied.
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
      tracker.mutationOutcome =
        "dispatched-unacknowledged";

      try {
        const result =
          await realService.assignTransactionToProperty(
            input,
          );

        tracker.mutationOutcome = "acknowledged";
        tracker.result = result;

        return result;
      } catch (error) {
        const outcome = mutationOutcomeOf(error);

        if (outcome === "acknowledged") {
          // The database confirmed the write; a downstream fault must
          // never report it as a failed assignment. Recover the result
          // from the acknowledged rule and the request input (the
          // domain service normally completes this recovery itself;
          // this is the belt-and-braces path for faults after it). The
          // review item is rebuilt from the input's own fields with
          // the assigned-state overrides the domain service applies —
          // never fabricated as null when one was supplied.
          tracker.mutationOutcome = "acknowledged";
          tracker.result = Object.freeze({
            transaction: input.transaction,
            property: input.property,
            rule: error.acknowledgedRule,
            reviewItem: input.reviewItem
              ? Object.freeze({
                  ...(typeof input.reviewItem.toJSON ===
                  "function"
                    ? input.reviewItem.toJSON()
                    : input.reviewItem),
                  resolvedProperty: input.property,
                  needsAssignment: false,
                  confidence: 1,
                  assignmentStatus: "assigned",
                  reviewState: "reviewed",
                })
              : null,
          });
        } else if (
          outcome === "rejected" ||
          outcome === "not-dispatched"
        ) {
          tracker.mutationOutcome = outcome;
        }
        // Unmarked rejection: the outcome stays
        // "dispatched-unacknowledged" — no positive no-write evidence,
        // so classification must remain UNKNOWN.

        tracker.error = error;

        throw error;
      }
    },
  });
}

// Truthful classification from boundary evidence only:
// - never invoked, proven rejected, or proven not-dispatched →
//   "uncommitted" (the legacy pre-write failure contract applies);
// - acknowledged at the repository boundary → "committed", tracked
//   independently of result construction/post-processing;
// - dispatched without acknowledgement or rejection proof → "unknown"
//   (never guess committed, never claim uncommitted).
export function classifyCommitState(
  tracker,
) {
  if (tracker.callCount === 0) {
    return "uncommitted";
  }

  switch (tracker.mutationOutcome) {
    case "acknowledged":
      return "committed";
    case "rejected":
    case "not-dispatched":
      return "uncommitted";
    default:
      return "unknown";
  }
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
      mutationOutcome:
        tracker.mutationOutcome,
      outcome,
      producedOutput:
        outcome.payload.producedOutput,
      error: undefined,
    });
  } catch (error) {
    return Object.freeze({
      commitState:
        classifyCommitState(tracker),
      mutationOutcome:
        tracker.mutationOutcome,
      outcome: undefined,
      producedOutput: tracker.result,
      error,
    });
  }
}
