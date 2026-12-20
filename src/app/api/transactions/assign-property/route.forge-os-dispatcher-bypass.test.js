import {
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

// Second half of the negative control: a "candidate" that keeps the
// wired route.ts unchanged but swaps dispatchManualAssignment.js's
// dispatcher-routed implementation for one that calls the real manual
// assignment service directly -- same service, same output -- while
// skipping ContractDispatcher/ManagerRegistry entirely. The dispatcher-
// invocation assertion must fail here too, proving it specifically
// detects "the dispatcher was not invoked," not just "some file in the
// module graph changed." Isolated in its own test file (separate vitest
// module registry) so its vi.doMock + vi.resetModules never touches
// route.test.js or route.forge-os-negative-control.test.js.

const mocks = vi.hoisted(() => ({
  createAuthenticatedForgeApplication:
    vi.fn(),
  getForgeApplicationSuite:
    vi.fn(),
  assignTransactionToProperty:
    vi.fn(),
}));

vi.mock(
  "@/lib/supabase/createAuthenticatedForgeApplication",
  () => ({
    createAuthenticatedForgeApplication:
      mocks.createAuthenticatedForgeApplication,
  }),
);

vi.mock(
  "@/forge-os/managers/transaction-review/dispatchManualAssignment.js",
  () => ({
    dispatchManualTransactionAssignment:
      async ({
        authenticatedApplication,
        transaction,
        property,
        ownerId,
        organizationId,
        reviewItem,
      }) => {
        const suite =
          await authenticatedApplication.getForgeApplicationSuite();

        try {
          const result =
            await suite
              .transactionReviewApplicationSuite
              .manualAssignmentService
              .assignTransactionToProperty(
                {
                  transaction,
                  property,
                  ownerId,
                  organizationId,
                  reviewItem,
                },
              );

          return {
            commitState: "committed",
            outcome: undefined,
            producedOutput: result,
            error: undefined,
          };
        } catch (error) {
          return {
            commitState: "uncommitted",
            outcome: undefined,
            producedOutput: undefined,
            error,
          };
        }
      },
  }),
);

import {
  ManagerRegistry,
} from "@/forge-os/kernel/index.js";

import {
  POST,
} from "./route";

const transaction = Object.freeze({
  id: "transaction-1",
  financialAccountId: "account-1",
  connectionId: "connection-1",
  provider: "plaid",
  providerTransactionId:
    "provider-transaction-1",
  providerAccountId:
    "provider-account-1",
  amountCents: 12500,
  currencyCode: "USD",
  date: "2026-08-04",
  description: "LOWES",
  merchantName: "LOWES",
  category: ["Home Improvement"],
  pending: false,
  createdAt:
    "2026-08-04T00:00:00.000Z",
});

const property = Object.freeze({
  id: "property-1",
  name: "Rental 1",
});

function configureAuthenticatedRequest() {
  mocks.getForgeApplicationSuite
    .mockResolvedValue({
      transactionReviewApplicationSuite: {
        manualAssignmentService: {
          assignTransactionToProperty:
            mocks.assignTransactionToProperty,
        },
      },
    });

  mocks.createAuthenticatedForgeApplication
    .mockResolvedValue({
      supabaseClient: { from: vi.fn() },
      user: { id: "authenticated-owner" },
      getForgeApplicationSuite:
        mocks.getForgeApplicationSuite,
    });
}

function buildRequest() {
  return new Request(
    "http://localhost/api/transactions/assign-property",
    {
      method: "POST",
      body: JSON.stringify({
        transaction,
        property,
      }),
    },
  );
}

describe(
  "forge-os dispatcher-invocation negative control -- dispatcher-bypassed candidate",
  () => {
    beforeEach(() => {
      vi.clearAllMocks();

      mocks.assignTransactionToProperty
        .mockResolvedValue({
          transaction,
          property,
          rule: { id: "rule-1" },
          reviewItem: null,
        });
    });

    it(
      "same output as the real wiring, but the dispatcher-invocation assertion fails because resolve() was never called",
      async () => {
        configureAuthenticatedRequest();

        const resolveSpy = vi.spyOn(
          ManagerRegistry.prototype,
          "resolve",
        );

        const response =
          await POST(buildRequest());

        expect(
          response.status,
        ).toBe(200);

        await expect(
          response.json(),
        ).resolves.toEqual({
          success: true,
          transaction,
          property,
          rule: { id: "rule-1" },
          reviewItem: null,
        });

        expect(resolveSpy).not
          .toHaveBeenCalled();

        expect(() =>
          expect(
            resolveSpy,
          ).toHaveBeenCalledWith(
            "transaction.assignment.manual",
          ),
        ).toThrow();

        resolveSpy.mockRestore();
      },
    );
  },
);
