// Discovery of directly-callable, money-relevant Postgres RPC entry
// points — the part of row164's security surface the route-file scan in
// discover.mjs structurally cannot reach.
//
// Supabase/PostgREST exposes every SQL function with EXECUTE reachable by
// `anon` or `authenticated` at `/rest/v1/rpc/<name>` to any client holding
// the project's API key — with or without any Next.js route ever calling
// it. discover.mjs's route-file scan only ever learns an RPC's name when
// some route file's own source literally calls `.rpc("name", ...)`; an RPC
// reachable ONLY through PostgREST directly (or only through another RPC, a
// trigger, or a cron job) was entirely invisible to the inventory until the
// 2026-12-18 fix-round-1 re-review's "keyword-boundary completeness" P1.
// This module finds that remainder: every function CREATEd in
// `supabase/migrations/*.sql` (at whichever migration file LAST (re)defined
// it), matched by NAME against the same discovery keyword list discover.mjs
// uses (body text is a different grammar and a separate false-positive
// problem this module does not take on), restricted to the ones whose
// EFFECTIVE privilege state for `anon`/`authenticated` is not CONFIDENTLY
// excluded (see "Effective reachability model" below) — the directly-
// callable-RPC half of row164's fix-round-3 (2026-12-19) re-review fixed two
// further P1s in this exact module:
//
// P1 (fixround3) — "direct RPC entry points removed when a route also calls
// them": fix-round-2 subtracted whatever subset of this surface a route
// file's own `.rpc("name")` call already surfaced, on the theory that the
// route row already forces a disposition. The re-review rejected that: a
// route's classification is a classification of the ROUTE's own auth path,
// never of the independently-callable RPC entry point underneath it — a
// client can call the granted function directly via PostgREST, bypassing
// the route's auth/validation/step-up entirely. `requiresDisposition` below
// is now the FULL directly-callable, relevant set, regardless of whether any
// route also happens to call the same function; `calledByRoute` is kept as
// informational metadata only, never as a subtraction.
//
// P1 (fixround3) — "GRANT-only discovery undercounts callable functions":
// fix-round-2 recorded only explicit `GRANT EXECUTE ON FUNCTION ... TO
// <roles>` statements and treated GRANT as monotonic (no REVOKE modeled at
// all), so a function with zero explicit grant to anon/authenticated was
// excluded outright. The repository's own pinned migrations document why
// that is unsafe here: this Supabase project's production environment
// carries an ambient `ALTER DEFAULT PRIVILEGES` configuration (set outside
// any migration file, at the project level) that auto-grants EXECUTE on
// every newly created function to anon/authenticated/service_role/postgres
// by default (see supabase/migrations/20260912020000_establish_stripe_
// webhook_chain_grant_contract.sql's header and
// supabase/migrations/20261117110000_forge_dashboard_financial_
// transactions_v1.sql:203-210's own comment: "REVOKE ... FROM public is a
// no-op for function EXECUTE under Supabase-style default privileges, so a
// public-only revoke would leave anon with access"). A function with no
// explicit grant AND no explicit revoke naming anon/authenticated is not
// provably excluded from this ambient default — it is UNRESOLVED, and this
// module now treats unresolved as included (never excluded), per the
// re-review's "unresolved privilege state -> UNKNOWN, never excluded" and
// "over-inclusion acceptable, under-inclusion is not". See "Effective
// reachability model" below for the exact rule.
//
// Pure and injectable, exactly like discover.mjs: no I/O of its own.
import { DISCOVERY_KEYWORDS } from "./discover.mjs";

const FUNCTION_DEF_RE = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:public\.|IF\s+NOT\s+EXISTS\s+)*["`]?([a-zA-Z_][a-zA-Z0-9_]*)["`]?\s*\(/gi;

// Static GRANT/REVOKE statements on a named function. Alternation keeps
// both forms in ONE regex so a single scan preserves their real relative
// order in the file (grant-then-revoke and revoke-then-grant both occur in
// this codebase; "last explicit action wins" below depends on true
// source-position order, not "all grants, then all revokes").
// REVOKE accepts both `ALL` / `ALL PRIVILEGES` and `EXECUTE` (both forms are
// used across this codebase's migrations).
const GRANT_OR_REVOKE_RE =
  /\bGRANT\s+EXECUTE\s+ON\s+FUNCTION\s+(?:public\.)?["`]?([a-zA-Z_][a-zA-Z0-9_]*)["`]?\s*\([^)]*\)\s+TO\s+([^;]+);|\bREVOKE\s+(?:ALL(?:\s+PRIVILEGES)?|EXECUTE)\s+ON\s+FUNCTION\s+(?:public\.)?["`]?([a-zA-Z_][a-zA-Z0-9_]*)["`]?\s*\([^)]*\)\s+FROM\s+([^;]+);/gi;

// The dynamic grammar this codebase actually uses in two migrations
// (supabase/migrations/20261013225000_auth_rate_limit_buckets.sql,
// supabase/migrations/20261014060000_mfa_recovery_completion_fencing.sql):
// a `do $$ ... foreach <var> in array array[<quoted signatures>] loop
// execute format('revoke ... %s ... from <role>'); ... end loop; end $$;`
// block, which applies the SAME literal revoke/grant statements to EVERY
// function signature in the array. The role/verb in each `format(...)`
// template is literal source text (only the function signature itself is
// the `%s` substitution) — a conservative, deliberately narrow heuristic
// for exactly this shape, not a general PL/pgSQL interpreter. `d` (indices)
// is required so the loop body's absolute offset in the file can be
// recovered for correct cross-statement ordering within the file.
const FOREACH_FN_BLOCK_RE = /foreach\s+\w+\s+in\s+array\s+array\s*\[([\s\S]*?)\]\s*loop([\s\S]*?)end\s+loop/gid;
const ARRAY_ITEM_RE = /'((?:[^'\\]|\\.)*)'/g;
const FORMAT_STMT_RE =
  /execute\s+format\(\s*'(?:revoke\s+(?:all|execute)\s+on\s+function\s+(?:public\.)?%s\s+from\s+(\w+)|grant\s+execute\s+on\s+function\s+(?:public\.)?%s\s+to\s+(\w+))'/gi;

const ROUTE_RPC_CALL_RE = /\.rpc\(\s*["'`]([a-zA-Z_][a-zA-Z0-9_]*)["'`]/g;

// Roles a client holding only the project's public/anon or a signed-in
// user's API key can call RPCs as — the actual "directly callable by some
// external actor" boundary. `service_role` is deliberately excluded: that
// key is never shipped to a client, so a function granted only to it is
// not part of this surface.
const DIRECT_CALLER_ROLES = Object.freeze(["anon", "authenticated"]);

function matchesKeyword(nameLower, keywords) {
  return keywords.some((k) => nameLower.includes(k));
}

function toPosix(p) {
  return p.split("\\").join("/");
}

function parseRoleList(raw) {
  return raw
    .split(",")
    .map((r) => r.trim().replace(/^["'`]+|["'`]+$/g, "").toLowerCase())
    .filter(Boolean);
}

/** Repo-relative, posix-separated `.sql` migration file paths under `migrationsRoot`, sorted — Supabase migration filenames are timestamp-prefixed, so lexicographic order is chronological order. */
export function listMigrationFiles({ listFiles, migrationsRoot }) {
  return [...listFiles(migrationsRoot).map(toPosix).filter((f) => f.endsWith(".sql"))].sort();
}

/**
 * Every explicit GRANT/REVOKE-on-FUNCTION action in `text`, in true source
 * order (`index`), covering both the static statement grammar
 * (`GRANT_OR_REVOKE_RE`) and the dynamic `foreach ... execute format(...)`
 * grammar (`FOREACH_FN_BLOCK_RE`). Each action is
 * `{ index, name, action: "grant"|"revoke", role }` — one entry per role
 * named in that statement's role list (a statement naming several roles
 * produces several actions at the same `index`).
 */
export function extractFunctionGrantActions(text) {
  const actions = [];

  GRANT_OR_REVOKE_RE.lastIndex = 0;
  let m;
  while ((m = GRANT_OR_REVOKE_RE.exec(text))) {
    if (m[1]) {
      for (const role of parseRoleList(m[2])) actions.push({ index: m.index, name: m[1], action: "grant", role });
    } else if (m[3]) {
      for (const role of parseRoleList(m[4])) actions.push({ index: m.index, name: m[3], action: "revoke", role });
    }
  }

  FOREACH_FN_BLOCK_RE.lastIndex = 0;
  let b;
  while ((b = FOREACH_FN_BLOCK_RE.exec(text))) {
    const arrayLiteral = b[1];
    const bodyText = b[2];
    const bodyStart = b.indices[2][0];

    const names = [];
    ARRAY_ITEM_RE.lastIndex = 0;
    let a;
    while ((a = ARRAY_ITEM_RE.exec(arrayLiteral))) {
      const item = a[1].replace(/^public\./i, "");
      const nameMatch = /^([a-zA-Z_][a-zA-Z0-9_]*)/.exec(item);
      if (nameMatch) names.push(nameMatch[1]);
    }
    if (names.length === 0) continue;

    const stmts = [];
    FORMAT_STMT_RE.lastIndex = 0;
    let s;
    while ((s = FORMAT_STMT_RE.exec(bodyText))) {
      if (s[1]) stmts.push({ localIndex: s.index, action: "revoke", role: s[1].toLowerCase() });
      else if (s[2]) stmts.push({ localIndex: s.index, action: "grant", role: s[2].toLowerCase() });
    }

    for (const name of names) {
      for (const stmt of stmts) {
        actions.push({ index: bodyStart + stmt.localIndex, name, action: stmt.action, role: stmt.role });
      }
    }
  }

  actions.sort((x, y) => x.index - y.index);
  return actions;
}

/**
 * Every Postgres function CREATEd across the migration history: the
 * migration file where it was LAST (re)defined (a later `CREATE OR REPLACE
 * FUNCTION` overwrites an earlier one — this reflects current behavior,
 * not history), `grantedRoles` (every role that EVER received an explicit
 * GRANT, for any role, informational/back-compat — NOT the inclusion
 * decision), and `effectiveState` — the row164 fix-round-3 effective-
 * reachability model for `anon`/`authenticated` specifically:
 *
 * For each of those two roles, walk every GRANT/REVOKE action across the
 * full migration history in true chronological + in-file source order
 * (`extractFunctionGrantActions`, combined across files in filename order,
 * which is chronological for this project's timestamp-prefixed migration
 * names). The role's state is the LAST action that explicitly names it:
 *   - no action ever named it -> "unknown" (the ambient default-privilege
 *     grant this project's production carries is not expressed in any
 *     migration file, so its absence here proves nothing either way);
 *   - last action naming it was GRANT -> "granted";
 *   - last action naming it was REVOKE -> "revoked".
 * A `GRANT ... TO public` is treated as ALSO granting `anon` and
 * `authenticated` directly (a PUBLIC-granted privilege is available to
 * EVERY role, unconditionally) — but `REVOKE ... FROM public` is NOT
 * expanded the same way, matching this codebase's own documented asymmetry
 * (see module header): revoking the PUBLIC-level grant does not touch
 * anon/authenticated's own separate ambient default grant, so only a
 * revoke that EXPLICITLY NAMES anon/authenticated can move either role to
 * "revoked".
 */
export function discoverSqlFunctions({ listFiles, readText, migrationsRoot }) {
  const files = listMigrationFiles({ listFiles, migrationsRoot });
  const lastDefFile = new Map();
  const grantedRolesHistory = new Map();
  const roleState = new Map();

  function ensureState(name) {
    if (!roleState.has(name)) roleState.set(name, { anon: "unknown", authenticated: "unknown" });
    return roleState.get(name);
  }

  for (const file of files) {
    const text = readText(file);

    FUNCTION_DEF_RE.lastIndex = 0;
    let m;
    while ((m = FUNCTION_DEF_RE.exec(text))) lastDefFile.set(m[1], file);

    const actions = extractFunctionGrantActions(text);
    for (const { name, action, role } of actions) {
      if (action === "grant") {
        const set = grantedRolesHistory.get(name) ?? new Set();
        set.add(role);
        grantedRolesHistory.set(name, set);
      }
      const affectedRoles = action === "grant" && role === "public" ? DIRECT_CALLER_ROLES : [role];
      for (const r of affectedRoles) {
        if (!DIRECT_CALLER_ROLES.includes(r)) continue;
        ensureState(name)[r] = action === "grant" ? "granted" : "revoked";
      }
    }
  }

  return [...lastDefFile.keys()]
    .sort()
    .map((name) => {
      const state = roleState.get(name) ?? { anon: "unknown", authenticated: "unknown" };
      return {
        name,
        migrationFile: lastDefFile.get(name),
        grantedRoles: [...(grantedRolesHistory.get(name) ?? [])].sort(),
        effectiveState: { ...state },
      };
    });
}

/** Every `.rpc("name")`/`.rpc('name')` call target found across `routeFiles`' text. */
export function discoverRouteRpcCalls({ routeFiles, readText }) {
  const called = new Set();
  for (const file of routeFiles) {
    const text = readText(file);
    ROUTE_RPC_CALL_RE.lastIndex = 0;
    let m;
    while ((m = ROUTE_RPC_CALL_RE.exec(text))) called.add(m[1]);
  }
  return called;
}

/**
 * The directly-callable (or unresolved-therefore-included), money-relevant
 * RPC surface. `routeFiles` should be the full route-file denominator (every
 * `route.js`/`route.ts` under apiRoot, sensitive or not) — `calledByRoute`
 * is reported per function purely as informational metadata (row164
 * fix-round-3 P1: a route calling a function is NOT grounds to subtract it
 * from `requiresDisposition` — the route's own classification never
 * establishes the RPC entry point's independent authorization contract).
 *
 * A relevant function is EXCLUDED from `directlyCallableFunctions` /
 * `requiresDisposition` only when BOTH `anon` and `authenticated` are
 * confidently `"revoked"` in `effectiveState` (see `discoverSqlFunctions`).
 * `"unknown"` or `"granted"` for either role keeps it included — the
 * fix-round-3 fix for GRANT-only undercounting: over-inclusion is the safe
 * failure mode here, never the reverse.
 */
export function discoverDirectRpcSurface({ listFiles, readText, migrationsRoot, routeFiles, keywords = DISCOVERY_KEYWORDS }) {
  const allFunctions = discoverSqlFunctions({ listFiles, readText, migrationsRoot });
  const calledFromRoutes = discoverRouteRpcCalls({ routeFiles, readText });
  const relevantFunctions = allFunctions.filter((fn) => matchesKeyword(fn.name.toLowerCase(), keywords));
  const directlyCallableFunctions = relevantFunctions
    .filter((fn) => fn.effectiveState.anon !== "revoked" || fn.effectiveState.authenticated !== "revoked")
    .map((fn) => ({ ...fn, calledByRoute: calledFromRoutes.has(fn.name) }));
  // row164 fix-round-3 P1: requiresDisposition is the FULL directly-callable-
  // or-unresolved set, regardless of whether a route also calls the same
  // function — see module header.
  const requiresDisposition = directlyCallableFunctions;
  return {
    totalFunctions: allFunctions.length,
    relevantFunctions,
    directlyCallableFunctions,
    requiresDisposition,
  };
}
