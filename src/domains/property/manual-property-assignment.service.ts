import { TransactionReviewItem } from "../transaction-review";
import type { Transaction } from "../transaction/transaction.types";
import type { PropertyResolutionRule } from "./property-resolution-rule.types";
import {
  PropertyRuleWriteAcknowledgedError,
  PropertyRuleWriteNotDispatchedError,
} from "./supabase-property-rule.repository";
import type {
  CreateManualPropertyRuleInput,
  PropertyRuleManagementService,
} from "./property-rule-management.service";
import type { Property } from "./property.types";

export type ManualPropertyAssignmentInput = Readonly<{
  transaction: Transaction;
  property: Property;
  ownerId?: string | null;
  organizationId?: string | null;
  reviewItem?: TransactionReviewItem;
}>;

export type ManualPropertyAssignmentResult = Readonly<{
  transaction: Transaction;
  property: Property;
  rule: PropertyResolutionRule;
  reviewItem: TransactionReviewItem | null;
}>;

type PropertyRuleManagementServiceLike = Pick<
  PropertyRuleManagementService,
  "createManualPropertyRule"
>;

export class ManualPropertyAssignmentService {
  constructor(
    private readonly dependencies: {
      ruleManagementService: PropertyRuleManagementServiceLike;
    },
  ) {}

  async assignTransactionToProperty({
    transaction,
    property,
    ownerId = null,
    organizationId = null,
    reviewItem = undefined,
  }: ManualPropertyAssignmentInput): Promise<ManualPropertyAssignmentResult> {
    // Build the result review item BEFORE dispatching the write. The
    // construction is a pure function of the inputs, so a fault here is
    // provably pre-dispatch (no write attempted) instead of a
    // post-write failure that would misreport a committed assignment.
    let assignedReviewItem: TransactionReviewItem | null;
    try {
      assignedReviewItem = reviewItem
        ? new TransactionReviewItem({
            record: reviewItem.record,
            transaction: reviewItem.transaction,
            resolvedProperty: property,
            needsAssignment: false,
            confidence: 1,
            suggestedProperties: reviewItem.suggestedProperties,
            assignmentStatus: "assigned",
            reviewState: "reviewed",
          })
        : null;
    } catch (constructionError) {
      throw new PropertyRuleWriteNotDispatchedError(
        constructionError,
      );
    }

    const input: CreateManualPropertyRuleInput = {
      transaction,
      property,
      ownerId,
      organizationId,
    };

    let rule: PropertyResolutionRule;
    try {
      rule =
        await this.dependencies.ruleManagementService.createManualPropertyRule(
          input,
        );
    } catch (error) {
      if (error instanceof PropertyRuleWriteAcknowledgedError) {
        // The database acknowledged the write; only the repository's
        // row conversion failed. Complete the result from the
        // acknowledged rule so the committed assignment is reported
        // truthfully, never as a failure.
        rule = error.acknowledgedRule;
      } else {
        throw error;
      }
    }

    return {
      transaction,
      property,
      rule,
      reviewItem: assignedReviewItem,
    };
  }
}
