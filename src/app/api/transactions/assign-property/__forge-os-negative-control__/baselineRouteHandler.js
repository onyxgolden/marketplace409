// Verbatim copy of the pre-wiring POST handler from
// src/app/api/transactions/assign-property/route.ts at marketplace main
// 9a09a0c1 (before the forge-os slice-1 wiring), translated to plain JS
// only so this test fixture needs no type-only imports: type annotations
// stripped, export renamed POST -> baselinePost, formatting compacted;
// the logic (auth, validation, service call, response shape, error
// contract) is identical to the original TypeScript body. Used ONLY by
// route.forge-os-negative-control.test.js to prove the wired route's
// dispatcher-invocation assertion fails on the real unwired baseline, not
// merely on a hand-written stand-in. Never imported by production code.
import { NextResponse } from "next/server";

import {
  createAuthenticatedForgeApplication,
} from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  TransactionReviewItem,
} from "@/domains/transaction-review";

export async function baselinePost(request) {
  try {
    const authenticatedApplication =
      await createAuthenticatedForgeApplication();

    if (authenticatedApplication.response) {
      return authenticatedApplication.response;
    }

    const body = await request.json();

    if (!isTransaction(body.transaction)) {
      return NextResponse.json(
        {
          error: "transaction is required.",
        },
        {
          status: 400,
        },
      );
    }

    if (!isProperty(body.property)) {
      return NextResponse.json(
        {
          error: "property is required.",
        },
        {
          status: 400,
        },
      );
    }

    const {
      transactionReviewApplicationSuite,
    } = await authenticatedApplication.getForgeApplicationSuite();

    const {
      manualAssignmentService,
    } = transactionReviewApplicationSuite;

    const result =
      await manualAssignmentService.assignTransactionToProperty({
        transaction: body.transaction,
        property: body.property,
        ownerId: authenticatedApplication.user.id,
        organizationId: null,
        reviewItem: body.reviewItem
          ? new TransactionReviewItem(body.reviewItem)
          : undefined,
      });

    return NextResponse.json({
      success: true,
      transaction: result.transaction,
      property: result.property,
      rule: result.rule,
      reviewItem: result.reviewItem,
    });
  } catch (error) {
    console.error("Manual property assignment error", error);

    const message =
      error instanceof Error
        ? error.message
        : "Unable to assign transaction to property.";

    return NextResponse.json(
      {
        error: message,
      },
      {
        status: 500,
      },
    );
  }
}

function isTransaction(value) {
  if (value == null || typeof value !== "object") {
    return false;
  }

  const transaction = value;

  return (
    typeof transaction.id === "string" &&
    typeof transaction.financialAccountId === "string" &&
    typeof transaction.connectionId === "string" &&
    typeof transaction.provider === "string" &&
    typeof transaction.providerTransactionId === "string" &&
    typeof transaction.providerAccountId === "string" &&
    typeof transaction.amountCents === "number" &&
    typeof transaction.currencyCode === "string" &&
    typeof transaction.date === "string" &&
    typeof transaction.description === "string" &&
    (typeof transaction.merchantName === "string" ||
      transaction.merchantName === null) &&
    Array.isArray(transaction.category) &&
    typeof transaction.pending === "boolean" &&
    typeof transaction.createdAt === "string"
  );
}

function isProperty(value) {
  if (value == null || typeof value !== "object") {
    return false;
  }

  const property = value;

  return (
    typeof property.id === "string" &&
    (typeof property.name === "string" || property.name == null)
  );
}
