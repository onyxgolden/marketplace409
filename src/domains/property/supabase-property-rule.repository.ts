import type { PropertyRuleRepository } from "./property-rule.repository";
import type {
  PropertyResolutionRule,
  PropertyResolutionRuleContext,
  PropertyResolutionRuleMatchMode,
  PropertyResolutionRuleType,
} from "./property-resolution-rule.types";
import type { Property } from "./property.types";

type SupabaseClientLike = Readonly<{
  from(table: string): any;
}>;

// Mutation-outcome contract (FORGE OS slice 1 fix round 1, P1-A).
//
// A rejected promise from save() is NOT by itself evidence about whether
// the write landed. The repository therefore classifies every save()
// failure at the mutation boundary, where the evidence actually exists:
//
// - "rejected": the database returned an error response (RLS denial,
//   constraint violation, ...). The statement was refused/rolled back —
//   positive evidence of no write.
// - "acknowledged": the database acknowledged the write (a row came
//   back) but converting that row into a domain rule failed. The write
//   IS committed; the error carries the acknowledged rule so callers can
//   report the committed outcome truthfully instead of a failure.
// - "not-dispatched": the failure happened before the mutation was sent
//   (pure input construction in the management service). No write was
//   attempted.
// - anything else (a thrown transport error after dispatch, an
//   undecodable response, ...): the outcome is genuinely unknown — the
//   write may have been applied with the acknowledgement lost. Such
//   errors are rethrown unmarked and callers must classify them UNKNOWN,
//   never uncommitted.
//
// Consumers read the outcome from the `propertyRuleWriteOutcome` marker
// (duck-typed so the forge-os dispatch layer needs no domain import) or
// via instanceof on the exported classes.
export type PropertyRuleWriteOutcome =
  | "rejected"
  | "acknowledged"
  | "not-dispatched";

export class PropertyRuleWriteRejectedError extends Error {
  readonly propertyRuleWriteOutcome = "rejected" as const;
  readonly databaseError: unknown;

  constructor(databaseError: unknown) {
    const message =
      databaseError != null &&
      typeof databaseError === "object" &&
      typeof (databaseError as { message?: unknown }).message ===
        "string"
        ? ((databaseError as { message: string }).message)
        : "Property rule write was rejected by the database.";
    super(message);
    this.name = "PropertyRuleWriteRejectedError";
    this.databaseError = databaseError;
  }
}

export class PropertyRuleWriteAcknowledgedError extends Error {
  readonly propertyRuleWriteOutcome = "acknowledged" as const;
  readonly acknowledgedRule: PropertyResolutionRule;

  constructor(
    acknowledgedRule: PropertyResolutionRule,
    cause: unknown,
  ) {
    super(
      "Property rule write was acknowledged by the database, but converting the acknowledged row failed.",
    );
    this.name = "PropertyRuleWriteAcknowledgedError";
    this.acknowledgedRule = acknowledgedRule;
    this.cause = cause;
  }
}

export class PropertyRuleWriteNotDispatchedError extends Error {
  readonly propertyRuleWriteOutcome = "not-dispatched" as const;

  constructor(cause: unknown) {
    super(
      cause instanceof Error
        ? cause.message
        : "Property rule write failed before dispatch.",
    );
    this.name = "PropertyRuleWriteNotDispatchedError";
    this.cause = cause;
  }
}

export function propertyRuleWriteOutcomeOf(
  error: unknown,
): PropertyRuleWriteOutcome | undefined {
  if (error == null || typeof error !== "object") {
    return undefined;
  }
  const outcome = (
    error as { propertyRuleWriteOutcome?: unknown }
  ).propertyRuleWriteOutcome;
  return outcome === "rejected" ||
    outcome === "acknowledged" ||
    outcome === "not-dispatched"
    ? outcome
    : undefined;
}

type PropertyRuleRow = Readonly<{
  id: string;
  type: PropertyResolutionRuleType;
  property_id: string;
  property_snapshot: Property;
  priority: number | null;
  owner_id: string | null;
  organization_id: string | null;
  enabled: boolean | null;
  match_field: string;
  match_value: string;
  match_mode: PropertyResolutionRuleMatchMode;
}>;

export class SupabasePropertyRuleRepository
  implements PropertyRuleRepository {
  constructor(
    private readonly supabaseClient: SupabaseClientLike,
  ) {
    if (
      !supabaseClient ||
      typeof supabaseClient.from !== "function"
    ) {
      throw new Error(
        "SupabasePropertyRuleRepository requires a Supabase client.",
      );
    }
  }

  async save(
    rule: PropertyResolutionRule,
  ): Promise<PropertyResolutionRule> {
    const row = this.toRow(rule);

    // A thrown error here is a transport failure after dispatch: the
    // write may or may not have been applied, so it propagates unmarked
    // (unknown outcome) rather than being dressed up as a rejection.
    const { data, error } = await this.supabaseClient
      .from("property_rules")
      .upsert(row)
      .select("*")
      .single();

    if (error) {
      // The database answered with a refusal: positive evidence the
      // statement did not commit.
      throw new PropertyRuleWriteRejectedError(error);
    }

    try {
      return this.toAcknowledgedRule(data as PropertyRuleRow);
    } catch (conversionError) {
      // The write was acknowledged; only the row conversion failed.
      // Report the committed rule (the acknowledged row's content is the
      // rule that was written, with the same defaults toRule applies)
      // instead of letting the caller misreport a failure.
      throw new PropertyRuleWriteAcknowledgedError(
        this.acknowledgedRule(rule),
        conversionError,
      );
    }
  }

  async saveMany(
    rules: readonly PropertyResolutionRule[],
  ): Promise<readonly PropertyResolutionRule[]> {
    if (rules.length === 0) {
      return [];
    }

    const rows = rules.map((rule) => this.toRow(rule));

    const { data, error } = await this.supabaseClient
      .from("property_rules")
      .upsert(rows)
      .select("*");

    if (error) {
      throw new PropertyRuleWriteRejectedError(error);
    }

    return (data as PropertyRuleRow[]).map((row, index) => {
      try {
        return this.toAcknowledgedRule(row);
      } catch (conversionError) {
        throw new PropertyRuleWriteAcknowledgedError(
          this.acknowledgedRule(rules[index]),
          conversionError,
        );
      }
    });
  }

  async findRules(
    context: PropertyResolutionRuleContext = {},
  ): Promise<readonly PropertyResolutionRule[]> {
    const {
      ownerId = null,
      organizationId = null,
    } = context;

    let query = this.supabaseClient
      .from("property_rules")
      .select("*")
      .eq("enabled", true)
      .order("priority", { ascending: false });

    if (ownerId == null) {
      query = query.is("owner_id", null);
    } else {
      query = query.or(
        `owner_id.is.null,owner_id.eq.${ownerId}`,
      );
    }

    if (organizationId == null) {
      query = query.is("organization_id", null);
    } else {
      query = query.or(
        `organization_id.is.null,organization_id.eq.${organizationId}`,
      );
    }

    const { data, error } = await query;

    if (error) {
      throw error;
    }

    return (data as PropertyRuleRow[]).map((row) =>
      this.toRule(row),
    );
  }

  private toRow(rule: PropertyResolutionRule) {
    return {
      id: rule.id,
      type: rule.type,
      property_id: rule.property.id,
      property_snapshot: rule.property,
      priority: rule.priority ?? 0,
      owner_id: rule.ownerId ?? null,
      organization_id: rule.organizationId ?? null,
      enabled: rule.enabled ?? true,
      match_field: rule.match.field,
      match_value: rule.match.value,
      match_mode: rule.match.mode,
    };
  }

  // The rule as stored, for the acknowledged-write path: the written
  // rule with the same defaults toRule() applies to a returned row
  // (priority/enabled fallbacks, owner/organization nulls).
  private acknowledgedRule(
    rule: PropertyResolutionRule,
  ): PropertyResolutionRule {
    return {
      id: rule.id,
      type: rule.type,
      property: rule.property,
      priority: rule.priority ?? 0,
      ownerId: rule.ownerId ?? null,
      organizationId: rule.organizationId ?? null,
      enabled: rule.enabled ?? true,
      match: rule.match,
    };
  }

  // Converts a row the database acknowledged for a write. Unlike the
  // read path (findRules, which stays lenient toward legacy rows), a
  // write acknowledgement that cannot be a valid rule is a mapping
  // fault: it throws so save() can classify the outcome acknowledged
  // instead of handing callers a malformed rule.
  private toAcknowledgedRule(
    row: PropertyRuleRow,
  ): PropertyResolutionRule {
    if (
      row == null ||
      typeof row !== "object" ||
      typeof row.id !== "string" ||
      typeof row.type !== "string" ||
      typeof row.property_id !== "string" ||
      row.property_snapshot == null ||
      typeof row.property_snapshot !== "object" ||
      typeof row.property_snapshot.id !== "string" ||
      typeof row.match_field !== "string" ||
      typeof row.match_value !== "string" ||
      typeof row.match_mode !== "string"
    ) {
      throw new TypeError(
        "Acknowledged property_rules row could not be converted to a property rule.",
      );
    }

    return this.toRule(row);
  }

  private toRule(row: PropertyRuleRow): PropertyResolutionRule {
    return {
      id: row.id,
      type: row.type,
      property: row.property_snapshot,
      priority: row.priority ?? 0,
      ownerId: row.owner_id,
      organizationId: row.organization_id,
      enabled: row.enabled ?? true,
      match: {
        field: row.match_field,
        value: row.match_value,
        mode: row.match_mode,
      },
    };
  }
}
