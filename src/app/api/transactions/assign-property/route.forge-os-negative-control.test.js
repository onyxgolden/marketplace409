import {
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

// Negative control for the forge-os wiring: the SAME assertion
// (ManagerRegistry.resolve was actually called with the manual-assignment
// capability) must pass on the wired route and fail on the real,
// unmodified pre-wiring handler -- not because the fixtures differ, but
// specifically because the dispatcher was never touched by the old code.
// See __forge-os-negative-control__/baselineRouteHandler.js for the
// verbatim pre-wiring handler this compares against.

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

import {
  ManagerRegistry,
} from "@/forge-os/kernel/index.js";

import {
  POST,
} from "./route";

import {
  baselinePost,
} from "./__forge-os-negative-control__/baselineRouteHandler.js";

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

const expectedSuccessBody = Object.freeze({
  success: true,
  transaction,
  property,
  rule: Object.freeze({ id: "rule-1" }),
  reviewItem: null,
});

function configureAuthenticatedRequest() {
  mocks.getForgeApplicationSuite
    .mockResolvedValue({
      financialApplicationSuite: {
        financialOperationsApplication: {
          buildFinancialOperations:
            async () => ({
              type:
                "financial-operations",
              actions: [],
            }),
        },
      },
      transactionReviewApplicationSuite: {
        manualAssignmentService: {
          assignTransactionToProperty:
            mocks.assignTransactionToProperty,
        },
        bulkAssignmentService: {
          assignTransactionsToProperty:
            async () => ({
              assignedCount: 0,
            }),
        },
      },
    });

  mocks.createAuthenticatedForgeApplication
    .mockResolvedValue({
      supabaseClient: {
        from: vi.fn(),
      },
      user: {
        id: "authenticated-owner",
      },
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
  "forge-os dispatcher-invocation negative control",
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
      "passes on the wired route: ManagerRegistry.resolve is actually called with the real capability",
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
        ).resolves.toEqual(
          expectedSuccessBody,
        );

        expect(
          resolveSpy,
        ).toHaveBeenCalledWith(
          "transaction.assignment.manual",
        );

        const transactionReviewResolution =
          resolveSpy.mock.results.find(
            (call) =>
              call.value
                ?.managerIdentity ===
              "transaction-review-manager",
          );

        expect(
          transactionReviewResolution,
        ).not.toBe(undefined);

        resolveSpy.mockRestore();
      },
    );

    it(
      "fails on the real, unmodified pre-wiring baseline handler -- same output, dispatcher genuinely never touched",
      async () => {
        configureAuthenticatedRequest();

        const resolveSpy = vi.spyOn(
          ManagerRegistry.prototype,
          "resolve",
        );

        const response = await baselinePost(
          buildRequest(),
        );

        // Same externally observable result as the wired route (this is
        // not a setup/shape difference triggering the failure below).
        expect(
          response.status,
        ).toBe(200);

        await expect(
          response.json(),
        ).resolves.toEqual(
          expectedSuccessBody,
        );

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
