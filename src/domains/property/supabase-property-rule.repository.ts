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

// Mutation-outcome contract (FORGE OS slice 1 fix round 1, P1-A;
// status-aware rejection added in fix round 2).
//
// A rejected promise from save() is NOT by itself evidence about whether
// the write landed. The repository therefore classifies every save()
// failure at the mutation boundary, where the evidence actually exists:
//
// - "rejected": the full PostgREST response carries positive
//   noncommit evidence — a real HTTP error status (400–599) AND a
//   database-originated Postgres SQLSTATE whose semantics prove the
//   statement was refused/rolled back (RLS 42501, constraint
//   violations, transaction rollback, ...). Only then is "no write"
//   a proven fact.
// - "acknowledged": the database acknowledged the write (a 2xx
//   response carrying the written row) but converting that row into
//   a domain rule failed. The write IS committed; the error carries
//   the acknowledged rule so callers can report the committed
//   outcome truthfully instead of a failure.
// - "not-dispatched": the failure happened before the mutation was sent
//   (pure input construction in the management service). No write was
//   attempted.
// - anything else: the outcome is genuinely unknown — the write may
//   have been applied with the acknowledgement lost. This includes
//   the installed postgrest-js builder's resolved status-0 error
//   objects (empty code) on transport failure, ambiguous
//   intermediary/gateway errors, PostgREST codes that do not prove
//   rollback (e.g. PGRST116 on a returning write), connection-class
//   and statement-completion-unknown SQLSTATEs, invalid or
//   undecodable responses, and thrown transport errors. Such
//   failures are thrown unmarked and callers must classify them
//   UNKNOWN, never uncommitted, and never retry after dispatch.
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

// --- Status-aware response classification (FR2) ---------------------------

type PostgrestWriteResponse = Readonly<{
  data?: unknown;
  error?: unknown;
  status?: unknown;
  statusText?: unknown;
}>;

function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    value != null &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

// Postgres SQLSTATE classes whose error semantics prove the statement
// did not commit: the database refused or rolled back the statement
// itself (data/integrity/authorization/syntax/transaction-rollback
// classes, plus pre-execution specification errors). Deliberately
// excluded — outcome unproven, classify UNKNOWN:
// - class 08 (connection exception, incl. 08007 transaction
//   resolution unknown): the connection may have died after commit;
// - 40003 (statement_completion_unknown): unknown by definition;
// - operator-intervention shutdown codes (57P01/57P02/57P03): the
//   session may have been terminated around the commit boundary
//   (57014 query_canceled alone is a proven rollback);
// - class 58 (system/IO error) and XX (internal error): not safe
//   rollback proof at the commit boundary;
// - PostgREST PGRST* codes: transport/request-layer outcomes (e.g.
//   PGRST116 on a returning write) do not prove rollback.
const POSITIVE_NONCOMMIT_SQLSTATE_CLASSES = new Set([
  "0A", // feature not supported
  "0B", // invalid transaction initiation
  "0F", // locator exception
  "0L", // invalid grantor
  "0P", // invalid role specification
  "0Z", // diagnostics exception
  "20", // case not found
  "21", // cardinality violation
  "22", // data exception
  "23", // integrity constraint violation
  "24", // invalid cursor state
  "25", // invalid transaction state
  "26", // invalid SQL statement name
  "27", // triggered data change violation
  "28", // invalid authorization specification
  "2B", // dependent privilege descriptors still exist
  "2D", // invalid transaction termination
  "2F", // SQL routine exception
  "34", // invalid cursor name
  "38", // external routine exception
  "39", // external routine invocation exception
  "3B", // savepoint exception
  "3D", // invalid catalog name
  "3F", // invalid schema name
  "40", // transaction rollback (40003 excluded below)
  "42", // syntax error / access rule violation (incl. 42501 RLS)
  "44", // with check option violation
  "53", // insufficient resources
  "54", // program limit exceeded
  "55", // object not in prerequisite state
  "72", // snapshot too old
  "F0", // configuration file error
  "HV", // foreign data wrapper error
  "P0", // PL/pgSQL error
]);

const NONCOMMIT_EXCLUDED_SQLSTATES = new Set([
  "40003", // statement_completion_unknown
]);

// Positive DB/PostgREST noncommit evidence requires BOTH a real HTTP
// error status from PostgREST AND a database-originated SQLSTATE
// with rollback semantics. A returned error object alone — status 0,
// an empty code, a gateway body, a malformed payload — proves
// nothing about whether the write landed.
function hasPositiveDatabaseNoncommitEvidence(
  response: PostgrestWriteResponse,
): boolean {
  const { error, status } = response;
  if (!isRecord(error)) {
    return false;
  }
  if (
    typeof status !== "number" ||
    !Number.isInteger(status) ||
    status < 400 ||
    status > 599
  ) {
    return false;
  }
  const { code, message, details, hint } = error;
  if (
    typeof code !== "string" ||
    typeof message !== "string" ||
    message.length === 0
  ) {
    return false;
  }
  for (const field of [details, hint]) {
    if (
      field !== undefined &&
      field !== null &&
      typeof field !== "string"
    ) {
      return false;
    }
  }
  const sqlstate = code.trim().toUpperCase();
  if (!/^[0-9A-Z]{5}$/.test(sqlstate)) {
    return false;
  }
  if (NONCOMMIT_EXCLUDED_SQLSTATES.has(sqlstate)) {
    return false;
  }
  if (sqlstate === "57014") {
    // query_canceled: the statement was rolled back.
    return true;
  }
  return POSITIVE_NONCOMMIT_SQLSTATE_CLASSES.has(
    sqlstate.slice(0, 2),
  );
}

function isSuccessStatus(status: unknown): boolean {
  return (
    typeof status === "number" &&
    Number.isInteger(status) &&
    status >= 200 &&
    status <= 299
  );
}

// Unmarked on purpose: no propertyRuleWriteOutcome marker, so every
// consumer classifies the dispatched write UNKNOWN (do-not-retry),
// never uncommitted and never committed.
function unknownWriteOutcomeError(
  response: unknown,
): Error {
  const databaseError = isRecord(response)
    ? response.error
    : undefined;
  const message =
    isRecord(databaseError) &&
    typeof databaseError.message === "string" &&
    databaseError.message.length > 0
      ? databaseError.message
      : "Property rule write outcome could not be determined from the database response.";
  const unknown = new Error(message);
  unknown.name = "PropertyRuleWriteOutcomeUnknownError";
  unknown.cause = databaseError ?? response;
  return unknown;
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
    const response: PostgrestWriteResponse =
      await this.supabaseClient
        .from("property_rules")
        .upsert(row)
        .select("*")
        .single();

    return this.acknowledgedRuleFromResponse(response, rule);
  }

  // Classifies one write response at the mutation boundary:
  // - error + positive DB noncommit evidence -> rejected (proven
  //   rollback; the legacy failure contract applies);
  // - error without that evidence (status 0, gateway, invalid) ->
  //   unmarked UNKNOWN;
  // - 2xx carrying the written row -> convert it; a conversion fault
  //   is an acknowledged (committed) write, never a failure;
  // - 2xx without a row object -> invalid response, UNKNOWN (no
  //   acknowledgement was actually received).
  private acknowledgedRuleFromResponse(
    response: PostgrestWriteResponse,
    rule: PropertyResolutionRule,
  ): PropertyResolutionRule {
    if (!isRecord(response)) {
      throw unknownWriteOutcomeError(response);
    }

    const { data, error, status } = response;

    if (error) {
      if (hasPositiveDatabaseNoncommitEvidence(response)) {
        throw new PropertyRuleWriteRejectedError(error);
      }
      throw unknownWriteOutcomeError(response);
    }

    if (!isSuccessStatus(status) || !isRecord(data)) {
      throw unknownWriteOutcomeError(response);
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

    const response: PostgrestWriteResponse =
      await this.supabaseClient
        .from("property_rules")
        .upsert(rows)
        .select("*");

    if (!isRecord(response)) {
      throw unknownWriteOutcomeError(response);
    }

    const { data, error, status } = response;

    if (error) {
      if (hasPositiveDatabaseNoncommitEvidence(response)) {
        throw new PropertyRuleWriteRejectedError(error);
      }
      throw unknownWriteOutcomeError(response);
    }

    // An acknowledgement that does not carry exactly the written
    // rows cannot prove which writes landed: UNKNOWN, never a
    // partial success claim.
    if (
      !isSuccessStatus(status) ||
      !Array.isArray(data) ||
      data.length !== rules.length
    ) {
      throw unknownWriteOutcomeError(response);
    }

    return (data as PropertyRuleRow[]).map((row, index) => {
      if (!isRecord(row)) {
        throw unknownWriteOutcomeError(response);
      }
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
