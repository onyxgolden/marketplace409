// FORGE OS slice 1 fix round 1 — production-composition test harness.
//
// Builds the REAL production chain the route uses in production, with only
// the external boundaries controlled:
//
//   route POST -> dispatchManualTransactionAssignment -> ForgeRuntime ->
//   ManagerRegistry -> TransactionReviewManager -> instrumented real
//   ManualPropertyAssignmentService -> real PropertyRuleManagementService ->
//   real SupabasePropertyRuleRepository -> controlled Supabase client
//   (this file's fake transport) -> real PGlite Postgres (property_rules
//   table + production RLS policies applied verbatim).
//
// The composition is built by the real createForgeApplicationSuite factory
// (the same factory createAuthenticatedForgeApplication calls), with the
// real connection/financial suites replaced by shape-faithful stand-ins
// because they are not under test and would each need their own database.
// The transactionReviewApplicationSuite is the REAL factory output: real
// repository, real rule-management service, real manual-assignment service,
// real bulk service — the identical objects production composes.
//
// The fake Supabase client implements exactly the query-builder surface the
// real SupabasePropertyRuleRepository uses (from/upsert/select/single, plus
// select/eq/order/or/is for findRules) and executes against PGlite as the
// `authenticated` role with a stubbed auth.uid(), so the production RLS
// policies govern every write. It also records every attempted mutation and
// can inject transport faults at the dispatch boundary (lost response after
// apply, pre-dispatch failure, undecodable row) so the mutation-outcome
// classification can be fault-injected at the real boundary.
import { PGlite } from "@electric-sql/pglite";
import { PostgrestClient } from "@supabase/postgrest-js";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createForgeApplicationSuite,
} from "@/infrastructure/composition";

function findRepoRoot() {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 10; i += 1) {
    try {
      readFileSync(path.join(dir, "package.json"), "utf8");
      return dir;
    } catch {
      dir = path.dirname(dir);
    }
  }
  throw new Error("productionCompositionHarness: repo root not found");
}

const REPO_ROOT = findRepoRoot();

const CREATE_PROPERTY_RULES_SQL = readFileSync(
  path.join(
    REPO_ROOT,
    "supabase/migrations/20260703_create_property_rules.sql",
  ),
  "utf8",
);

const ENABLE_PROPERTY_RULES_RLS_SQL = readFileSync(
  path.join(
    REPO_ROOT,
    "supabase/migrations/20260804_enable_property_rules_rls.sql",
  ),
  "utf8",
);

// Supabase's auth.uid() reads the request JWT claims; the stub reads a
// session GUC the harness sets per actor (same pattern as the repo's
// PGlite migration suites).
const AUTH_STUB_SQL = `
  create schema if not exists auth;
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin;
  create or replace function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('app.test_uid', true), '')::uuid
  $$;
  grant usage on schema public to anon, authenticated, service_role;
`;

const GRANTS_SQL = `
  grant all on all tables in schema public to authenticated, service_role;
  grant select on all tables in schema public to anon;
  alter default privileges in schema public
    grant all on tables to authenticated, service_role;
`;

// The property_rules owner columns are TEXT in production (owner_id text),
// so test actors are UUID-shaped strings — auth.uid()::text compares equal.
export const OWNER_A = "11111111-1111-4111-8111-111111111111";
export const OWNER_B = "22222222-2222-4222-8222-222222222222";

export const transaction = Object.freeze({
  id: "transaction-1",
  financialAccountId: "account-1",
  connectionId: "connection-1",
  provider: "plaid",
  providerTransactionId: "provider-transaction-1",
  providerAccountId: "provider-account-1",
  amountCents: 12500,
  currencyCode: "USD",
  date: "2026-08-04",
  description: "LOWES",
  merchantName: "LOWES",
  category: ["Home Improvement"],
  pending: false,
  createdAt: "2026-08-04T00:00:00.000Z",
});

export const property = Object.freeze({
  id: "property-1",
  name: "Rental 1",
});

export const reviewItemInput = Object.freeze({
  record: Object.freeze({
    id: "review-record-1",
    status: "pending",
  }),
  transaction,
  resolvedProperty: null,
  needsAssignment: true,
  confidence: 0.5,
  suggestedProperties: Object.freeze([
    Object.freeze({ id: "property-1", name: "Rental 1" }),
  ]),
  assignmentStatus: "unassigned",
  reviewState: "pending",
});

const RULE_COLUMNS = [
  "id",
  "type",
  "property_id",
  "property_snapshot",
  "priority",
  "owner_id",
  "organization_id",
  "enabled",
  "match_field",
  "match_value",
  "match_mode",
];

function sqlLiteral(value) {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "object") {
    return `'${JSON.stringify(value).replace(/'/g, "''")}'::jsonb`;
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

function rowToRuleRow(row) {
  const out = {};
  for (const column of RULE_COLUMNS) {
    out[column] = row[column];
  }
  return out;
}

// PostgREST-shaped error object, as the real Supabase client returns for a
// database rejection (RLS denial, constraint violation, ...).
function postgrestError(pgError) {
  return {
    message: pgError.message,
    details: pgError.detail ?? null,
    hint: pgError.hint ?? null,
    code: pgError.code ?? null,
  };
}

// HTTP status PostgREST maps a Postgres error to (subset the harness
// exercises). The installed builder surfaces this as response.status.
function postgrestHttpStatus(code) {
  switch (code) {
    case "42501":
      return { status: 403, statusText: "Forbidden" };
    case "23505":
    case "23503":
    case "23514":
    case "40001":
    case "40P01":
      return { status: 409, statusText: "Conflict" };
    case "42P01":
    case "42703":
      return { status: 400, statusText: "Bad Request" };
    default:
      return { status: 400, statusText: "Bad Request" };
  }
}

// The installed @supabase/postgrest-js 2.110.5 builder resolves (never
// throws) this shape when fetch fails on a non-idempotent method:
// data null, an error object with an EMPTY code, status 0. Both the
// lost-acknowledgement and pre-delivery transport faults surface this
// way — the client cannot distinguish them, which is exactly why the
// outcome must classify UNKNOWN.
function statusZeroError(message) {
  return {
    message,
    details: "",
    hint: "",
    code: "",
  };
}

function builderResponse({ data, error, status, statusText }) {
  return {
    success: error === null,
    error,
    data,
    count: null,
    status,
    statusText,
  };
}

// Controlled Supabase client. Executes the repository's queries against
// PGlite as `authenticated` with the actor's uid, records every mutation
// attempt and its effect, and supports fault injection at the transport
// boundary. Responses reproduce the installed postgrest-js builder's
// resolved shapes ({ success, data, error, count, status, statusText }):
//
//   faults.preDispatchError  - fetch fails before the query is sent;
//                              the builder resolves a status-0 error
//                              object (no write attempted at the DB)
//   faults.loseResponse      - execute the write, then resolve the same
//                              status-0 error object (the DB applied
//                              it; the acknowledgement was lost)
//   faults.corruptRow        - execute the write, then return an
//                              undecodable row (row-mapping fault after
//                              an acknowledged write)
//   faults.gatewayError      - return an intermediary 502 with no
//                              database error code (ambiguous)
//   faults.invalidResponse   - execute the write, then return a 201
//                              whose body is not decodable JSON
export class ControlledSupabaseClient {
  constructor(db, { actorUid, sessionMutex }) {
    this.db = db;
    this.actorUid = actorUid;
    this.sessionMutex = sessionMutex;
    this.mutationAttempts = [];
    this.readAttempts = [];
    this.faults = {};
  }

  // PGlite is a single connection: `set role` is session state, so
  // concurrent actors must not interleave role switches with queries.
  // The mutex models production's per-request connections — each
  // actor's role context stays atomic for its query.
  async asActor(fn) {
    const run = async () => {
      await this.db.exec(
        `set role authenticated; set app.test_uid = '${this.actorUid}';`,
      );
      try {
        return await fn();
      } finally {
        await this.db.exec("reset role;");
      }
    };
    return this.sessionMutex
      ? this.sessionMutex.runExclusive(run)
      : run();
  }

  from(table) {
    if (table !== "property_rules") {
      throw new Error(
        `ControlledSupabaseClient: unexpected table ${table}`,
      );
    }
    return new PropertyRulesQuery(this);
  }
}

// ---------------------------------------------------------------------------
// Actual installed-builder transport (FR2 conformance).
//
// A real @supabase/postgrest-js PostgrestClient whose fetch is controlled
// here and backed by the same PGlite database + production RLS policies.
// This exercises the installed builder's own response processing
// (status-0 resolution on fetch failure, error JSON parsing, single-row
// handling) instead of a hand-shaped adapter, while every write still
// lands in the isolated test database exactly once per fetch.
// ---------------------------------------------------------------------------

function jsonResponse(body, status, statusText) {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { "content-type": "application/json" },
  });
}

function upsertSql(rows) {
  const values = rows
    .map(
      (row) =>
        `(${RULE_COLUMNS.map((column) => sqlLiteral(row[column])).join(", ")})`,
    )
    .join(", ");
  const updates = RULE_COLUMNS.filter((c) => c !== "id")
    .map((c) => `${c} = excluded.${c}`)
    .join(", ");
  return `
    insert into property_rules (${RULE_COLUMNS.join(", ")})
    values ${values}
    on conflict (id) do update set ${updates}
    returning *;
  `;
}

function translateOrFilter(expression) {
  // PostgREST or=(a.is.null,a.eq.X) -> SQL (a is null or a = 'X')
  const inner = expression.replace(/^\(|\)$/g, "");
  const parts = inner.split(",").map((part) => {
    const match = part.match(/^(\w+)\.(is|eq)\.(.+)$/);
    if (!match) {
      throw new Error(
        `PostgrestFetchTransport: unsupported or() part ${part}`,
      );
    }
    const [, column, op, raw] = match;
    return op === "is"
      ? `${column} is null`
      : `${column} = ${sqlLiteral(raw)}`;
  });
  return `(${parts.join(" or ")})`;
}

export class PostgrestFetchTransport {
  constructor(db, { actorUid, sessionMutex }) {
    this.db = db;
    this.actorUid = actorUid;
    this.sessionMutex = sessionMutex;
    this.mutationAttempts = [];
    this.readAttempts = [];
    this.fetchCalls = [];
    this.events = [];
    this.faults = {};
  }

  async asActor(fn) {
    const run = async () => {
      await this.db.exec(
        `set role authenticated; set app.test_uid = '${this.actorUid}';`,
      );
      try {
        return await fn();
      } finally {
        await this.db.exec("reset role;");
      }
    };
    return this.sessionMutex
      ? this.sessionMutex.runExclusive(run)
      : run();
  }

  async fetch(url, init = {}) {
    const parsed = new URL(url);
    const method = (init.method ?? "GET").toUpperCase();
    this.fetchCalls.push({
      method,
      path: `${parsed.pathname}${parsed.search}`,
    });

    if (!parsed.pathname.endsWith("/property_rules")) {
      throw new Error(
        `PostgrestFetchTransport: unexpected path ${parsed.pathname}`,
      );
    }

    if (method === "POST") {
      return this.handleUpsert(parsed, init);
    }
    if (method === "GET") {
      return this.handleSelect(parsed);
    }
    throw new Error(
      `PostgrestFetchTransport: unsupported method ${method}`,
    );
  }

  async handleUpsert(parsed, init) {
    const body = JSON.parse(init.body);
    const rows = Array.isArray(body) ? body : [body];
    const attempt = {
      kind: "upsert",
      rows: rows.map((row) => ({ ...row })),
      applied: false,
      error: null,
      responseStatus: null,
    };
    this.mutationAttempts.push(attempt);

    if (this.faults.preDispatchError) {
      // Fetch rejects before anything reaches the database; the real
      // builder converts this into a resolved status-0 response.
      this.events.push({
        phase: "pre-delivery",
        applied: false,
        thrown: true,
      });
      throw this.faults.preDispatchError;
    }

    if (this.faults.gatewayError) {
      attempt.responseStatus = 502;
      this.events.push({
        phase: "gateway",
        applied: false,
        httpStatus: 502,
      });
      return new Response("<html><body>Bad Gateway</body></html>", {
        status: 502,
        statusText: "Bad Gateway",
        headers: { "content-type": "text/html" },
      });
    }

    let resultRows;
    try {
      const result = await this.asActor(() =>
        this.db.query(upsertSql(rows)),
      );
      resultRows = result.rows;
      attempt.applied = true;
    } catch (pgError) {
      attempt.error = postgrestError(pgError);
      const { status, statusText } = postgrestHttpStatus(
        attempt.error.code,
      );
      attempt.responseStatus = status;
      this.events.push({
        phase: "db-error",
        applied: false,
        httpStatus: status,
        code: attempt.error.code,
      });
      return jsonResponse(attempt.error, status, statusText);
    }

    if (this.faults.loseResponse) {
      // Write applied and durable; the acknowledgement is lost in
      // transit. The real builder resolves status 0 / empty code.
      this.events.push({
        phase: "lost-ack",
        applied: true,
        thrown: true,
      });
      throw new TypeError(
        "fetch failed: response lost after dispatch",
      );
    }

    if (this.faults.invalidResponse) {
      attempt.responseStatus = 201;
      this.events.push({
        phase: "invalid-response",
        applied: true,
        httpStatus: 201,
      });
      return new Response("not-json", {
        status: 201,
        statusText: "Created",
        headers: { "content-type": "application/json" },
      });
    }

    let outRows = resultRows.map(rowToRuleRow);
    if (this.faults.corruptRow) {
      outRows = outRows.map((row) => ({
        ...row,
        property_snapshot: null,
        match_field: 42,
      }));
    }

    const headers = init.headers ?? {};
    const accept = headers.accept ?? headers.Accept ?? "";
    const single = accept.includes(
      "application/vnd.pgrst.object+json",
    );
    attempt.responseStatus = 201;
    this.events.push({
      phase: "ack",
      applied: true,
      httpStatus: 201,
    });
    return jsonResponse(
      single ? outRows[0] : outRows,
      201,
      "Created",
    );
  }

  async handleSelect(parsed) {
    this.readAttempts.push({ kind: "select" });
    const params = parsed.searchParams;
    const clauses = [];

    const enabled = params.get("enabled");
    if (enabled) {
      const match = enabled.match(/^eq\.(.+)$/);
      if (match) {
        clauses.push(`enabled = ${sqlLiteral(match[1] === "true")}`);
      }
    }
    for (const column of ["owner_id", "organization_id"]) {
      const value = params.get(column);
      if (!value) continue;
      if (value === "is.null") {
        clauses.push(`${column} is null`);
      } else {
        const match = value.match(/^eq\.(.+)$/);
        if (match) {
          clauses.push(`${column} = ${sqlLiteral(match[1])}`);
        }
      }
    }
    for (const orExpression of params.getAll("or")) {
      clauses.push(translateOrFilter(orExpression));
    }

    const orderParam = params.get("order");
    let order = "";
    if (orderParam) {
      const match = orderParam.match(/^(\w+)\.(asc|desc)$/);
      if (match) {
        order = `order by ${match[1]} ${match[2]}`;
      }
    }

    const where = clauses.length
      ? `where ${clauses.join(" and ")}`
      : "";
    try {
      const result = await this.asActor(() =>
        this.db.query(
          `select * from property_rules ${where} ${order};`,
        ),
      );
      return jsonResponse(
        result.rows.map(rowToRuleRow),
        200,
        "OK",
      );
    } catch (pgError) {
      const error = postgrestError(pgError);
      const { status, statusText } = postgrestHttpStatus(
        error.code,
      );
      return jsonResponse(error, status, statusText);
    }
  }
}

function createPostgrestTransportClient(db, { actorUid, sessionMutex }) {
  const transport = new PostgrestFetchTransport(db, {
    actorUid,
    sessionMutex,
  });
  const client = new PostgrestClient(
    "http://postgrest.test/rest/v1",
    {
      headers: {
        apikey: "test-placeholder-key",
        Authorization: "Bearer test-placeholder-key",
      },
      schema: "public",
      fetch: (url, init) => transport.fetch(url, init),
      retry: false,
    },
  );
  // Uniform test surface with ControlledSupabaseClient.
  client.faults = transport.faults;
  client.mutationAttempts = transport.mutationAttempts;
  client.readAttempts = transport.readAttempts;
  client.fetchCalls = transport.fetchCalls;
  client.transportEvents = transport.events;
  return client;
}

class PropertyRulesQuery {
  constructor(client) {
    this.client = client;
    this.mode = null;
    this.payload = null;
    this.filters = [];
    this.ordering = null;
  }

  upsert(rows) {
    this.mode = "upsert";
    this.payload = Array.isArray(rows) ? rows : [rows];
    return this;
  }

  select() {
    if (this.mode === "upsert") {
      this.returning = true;
    } else {
      this.mode = "select";
    }
    return this;
  }

  eq(column, value) {
    this.filters.push(`${column} = ${sqlLiteral(value)}`);
    return this;
  }

  is(column, value) {
    this.filters.push(
      value === null
        ? `${column} is null`
        : `${column} is ${sqlLiteral(value)}`,
    );
    return this;
  }

  or(expression) {
    // The repository builds `owner_id.is.null,owner_id.eq.<id>` style
    // PostgREST or-filters; translate the two shapes it actually uses.
    const parts = expression.split(",").map((part) => {
      const match = part.match(/^(\w+)\.(is|eq)\.(.+)$/);
      if (!match) {
        throw new Error(
          `ControlledSupabaseClient: unsupported or() part ${part}`,
        );
      }
      const [, column, op, raw] = match;
      return op === "is"
        ? `${column} is null`
        : `${column} = ${sqlLiteral(raw)}`;
    });
    this.filters.push(`(${parts.join(" or ")})`);
    return this;
  }

  order(column, { ascending = true } = {}) {
    this.ordering = `${column} ${ascending ? "asc" : "desc"}`;
    return this;
  }

  async single() {
    const result = await this.execute();
    if (result.error) {
      return result;
    }
    const rows = result.data ?? [];
    if (rows.length !== 1) {
      return builderResponse({
        data: null,
        error: {
          message:
            "JSON object requested, multiple (or no) rows returned",
          details: `Results contain ${rows.length} rows`,
          hint: null,
          code: "PGRST116",
        },
        status: 406,
        statusText: "Not Acceptable",
      });
    }
    return builderResponse({
      data: rows[0],
      error: null,
      status: result.status,
      statusText: result.statusText,
    });
  }

  then(resolve, reject) {
    return this.execute().then(resolve, reject);
  }

  async execute() {
    const client = this.client;

    if (this.mode === "upsert") {
      const attempt = {
        kind: "upsert",
        rows: this.payload.map((row) => ({ ...row })),
        applied: false,
        error: null,
        responseStatus: null,
      };
      client.mutationAttempts.push(attempt);

      if (client.faults.preDispatchError) {
        // Fetch failed before delivery: the installed builder resolves
        // a status-0 error object instead of throwing.
        attempt.error = statusZeroError(
          `TypeError: ${client.faults.preDispatchError.message}`,
        );
        attempt.responseStatus = 0;
        return builderResponse({
          data: null,
          error: attempt.error,
          status: 0,
          statusText: "",
        });
      }

      if (client.faults.gatewayError) {
        // An intermediary answered instead of PostgREST: an HTTP
        // status exists, but there is no database error evidence.
        attempt.error = { message: "Bad Gateway" };
        attempt.responseStatus = 502;
        return builderResponse({
          data: null,
          error: attempt.error,
          status: 502,
          statusText: "Bad Gateway",
        });
      }

      const values = this.payload
        .map(
          (row) =>
            `(${RULE_COLUMNS.map((column) => sqlLiteral(row[column])).join(", ")})`,
        )
        .join(", ");
      const updates = RULE_COLUMNS.filter((c) => c !== "id")
        .map((c) => `${c} = excluded.${c}`)
        .join(", ");
      const sql = `
        insert into property_rules (${RULE_COLUMNS.join(", ")})
        values ${values}
        on conflict (id) do update set ${updates}
        returning *;
      `;

      let rows;
      const writeStartedAt = performance.now();
      try {
        const result = await client.asActor(() =>
          client.db.query(sql),
        );
        rows = result.rows;
        attempt.applied = true;
      } catch (pgError) {
        attempt.error = postgrestError(pgError);
        const { status, statusText } = postgrestHttpStatus(
          attempt.error.code,
        );
        attempt.responseStatus = status;
        return builderResponse({
          data: null,
          error: attempt.error,
          status,
          statusText,
        });
      } finally {
        attempt.durationMs =
          performance.now() - writeStartedAt;
      }

      if (client.faults.loseResponse) {
        // The write is applied and durable; the acknowledgement never
        // reaches the client. The installed builder resolves a
        // status-0 error object (empty code) — indistinguishable from
        // a pre-delivery failure.
        attempt.error = statusZeroError(
          "TypeError: fetch failed: response lost after dispatch",
        );
        attempt.responseStatus = 0;
        return builderResponse({
          data: null,
          error: attempt.error,
          status: 0,
          statusText: "",
        });
      }

      if (client.faults.invalidResponse) {
        // The write applied, but the 201 body was not decodable JSON:
        // the builder surfaces error { message: <raw body> } with the
        // success status and no database evidence either way.
        attempt.error = { message: "not-json" };
        attempt.responseStatus = 201;
        return builderResponse({
          data: null,
          error: attempt.error,
          status: 201,
          statusText: "Created",
        });
      }

      attempt.responseStatus = 201;

      if (client.faults.corruptRow) {
        return builderResponse({
          data: rows.map((row) => ({
            ...rowToRuleRow(row),
            property_snapshot: null,
            match_field: 42,
          })),
          error: null,
          status: 201,
          statusText: "Created",
        });
      }

      return builderResponse({
        data: rows.map(rowToRuleRow),
        error: null,
        status: 201,
        statusText: "Created",
      });
    }

    if (this.mode === "select") {
      client.readAttempts.push({ kind: "select" });
      const where = this.filters.length
        ? `where ${this.filters.join(" and ")}`
        : "";
      const order = this.ordering
        ? `order by ${this.ordering}`
        : "";
      try {
        const result = await client.asActor(() =>
          client.db.query(
            `select * from property_rules ${where} ${order};`,
          ),
        );
        return builderResponse({
          data: result.rows.map(rowToRuleRow),
          error: null,
          status: 200,
          statusText: "OK",
        });
      } catch (pgError) {
        const error = postgrestError(pgError);
        const { status, statusText } = postgrestHttpStatus(
          error.code,
        );
        return builderResponse({
          data: null,
          error,
          status,
          statusText,
        });
      }
    }

    throw new Error(
      "ControlledSupabaseClient: query executed without upsert/select",
    );
  }
}

function shapeFaithfulStandInSuites() {
  return {
    connectionPlatformSuite: Object.freeze({
      connectionOperationsApplication: Object.freeze({}),
      connectionReadModelApplication: Object.freeze({}),
    }),
    financialApplicationSuite: Object.freeze({
      readModelApplication: Object.freeze({}),
      financialIntelligenceApplication: Object.freeze({}),
      financialOperationsApplication: Object.freeze({
        buildFinancialOperations: async () => ({
          type: "financial-operations",
          actions: [],
        }),
      }),
      forgeDashboardApplication: Object.freeze({}),
    }),
    canonicalIntelligenceContextBuilder: Object.freeze({}),
  };
}

// Creates one isolated environment: fresh PGlite database with the
// production property_rules schema + RLS policies, and a factory for
// per-actor authenticated applications whose suites are built by the real
// createForgeApplicationSuite over that actor's controlled client.
export async function createProductionCompositionEnvironment() {
  const db = new PGlite();
  await db.exec(AUTH_STUB_SQL);
  await db.exec(CREATE_PROPERTY_RULES_SQL);
  await db.exec(GRANTS_SQL);
  await db.exec(ENABLE_PROPERTY_RULES_RLS_SQL);

  // Serializes role-context blocks on the single PGlite connection
  // (see ControlledSupabaseClient.asActor).
  let sessionChain = Promise.resolve();
  const sessionMutex = {
    runExclusive(fn) {
      const result = sessionChain.then(fn, fn);
      sessionChain = result.catch(() => {});
      return result;
    },
  };

  async function ruleRows() {
    const result = await db.query(
      "select * from property_rules order by id;",
    );
    return result.rows.map(rowToRuleRow);
  }

  function createAuthenticatedApplication({
    actorUid,
    transport = "controlled",
  }) {
    const supabaseClient =
      transport === "postgrest"
        ? createPostgrestTransportClient(db, {
            actorUid,
            sessionMutex,
          })
        : new ControlledSupabaseClient(db, {
            actorUid,
            sessionMutex,
          });
    let forgeApplicationSuite;
    let suiteBuildMs = null;

    async function getForgeApplicationSuite() {
      if (!forgeApplicationSuite) {
        const buildStartedAt = performance.now();
        forgeApplicationSuite = await createForgeApplicationSuite({
          supabaseClient,
          ownerId: actorUid,
          currentOwnerId: async () => actorUid,
          ...shapeFaithfulStandInSuites(),
        });
        suiteBuildMs = performance.now() - buildStartedAt;
      }
      return forgeApplicationSuite;
    }

    return {
      supabaseClient,
      user: { id: actorUid },
      effectiveOwnerId: actorUid,
      currentOwnerId: async () => actorUid,
      getForgeApplicationSuite,
      get suiteBuildMs() {
        return suiteBuildMs;
      },
    };
  }

  return {
    db,
    ruleRows,
    createAuthenticatedApplication,
    async close() {
      await db.close();
    },
  };
}
