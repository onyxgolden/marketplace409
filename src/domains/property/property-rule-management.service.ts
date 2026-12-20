import type { PropertyRuleRepository } from "./property-rule.repository";
import { PropertyRuleWriteNotDispatchedError } from "./supabase-property-rule.repository";
import type { PropertyResolutionRule } from "./property-resolution-rule.types";
import type { Property } from "./property.types";
import type { Transaction } from "../transaction/transaction.types";

export type CreateManualPropertyRuleInput = Readonly<{
  transaction: Transaction;
  property: Property;
  ownerId?: string | null;
  organizationId?: string | null;
}>;

export class PropertyRuleManagementService {
  constructor(
    private readonly ruleRepository: PropertyRuleRepository,
  ) {}

  async createManualPropertyRule({
    transaction,
    property,
    ownerId = null,
    organizationId = null,
  }: CreateManualPropertyRuleInput): Promise<PropertyResolutionRule> {
    // Rule construction is pure input transformation: a fault here
    // happens before any mutation is dispatched, so it is marked
    // not-dispatched (positive no-write evidence) instead of leaving
    // callers to guess whether a write was attempted.
    let rule: PropertyResolutionRule;
    try {
      const merchantName = transaction.merchantName?.trim();

      rule = {
        id: this.createManualRuleId({
          transactionId: transaction.id,
          propertyId: property.id,
        }),
        type: "manual",
        property,
        priority: 1_000,
        ownerId,
        organizationId,
        enabled: true,
        match: merchantName
          ? {
              field: "merchantName",
              value: merchantName,
              mode: "equals",
            }
          : {
              field: "description",
              value: transaction.description.trim(),
              mode: "equals",
            },
      };
    } catch (constructionError) {
      throw new PropertyRuleWriteNotDispatchedError(
        constructionError,
      );
    }

    return this.ruleRepository.save(rule);
  }

  private createManualRuleId({
    transactionId,
    propertyId,
  }: {
    transactionId: string;
    propertyId: string;
  }): string {
    return `manual-property-rule:${propertyId}:${transactionId}`;
  }
}
