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
// Three further P1s, all from row164 fix-round-3's RE-RE-review
// (2026-12-19, fixed in fix-round-4), all in the exact "Effective
// reachability model" the fix-round-3 pass above introduced:
//
// P1 (fixround4) — "PUBLIC grant conflated into direct-role state, in only
// one direction": fix-round-3 projected a `GRANT ... TO public` directly
// into `anon`/`authenticated`'s OWN tracked state (`granted`), but then let
// a LATER, direct `REVOKE ... FROM anon, authenticated` silently overwrite
// that same tracked state to `revoked` — even though PostgreSQL EXECUTE via
// the PUBLIC role is entirely independent of any direct per-role grant, and
// revoking a direct grant from a role never revokes that role's separate
// PUBLIC-level access. A `GRANT ... TO PUBLIC` followed by
// `REVOKE ... FROM anon, authenticated` (never from `public` itself) still
// leaves the PUBLIC path open — the fixture
// `record_owner_disbursement`/owner-movements re-review cited is exactly
// this: `grantedRoles=["public"]`, `effectiveState` came out
// `{anon:"revoked",authenticated:"revoked"}`, a direct false-pass negative
// control. `discoverSqlFunctions` below now tracks THREE fully independent
// per-function state variables — `public`, `anon`, `authenticated` — each
// updated ONLY by an action that explicitly names that exact role; the
// PUBLIC-grant-implies-direct-access expansion happens exactly once, at the
// very end, when the three are combined into the publicly returned
// `effectiveState.{anon,authenticated}` (see `combineRoleState`) — never
// mid-scan, and never in a way a later direct-role action can overwrite.
//
// P1 (fixround4) — "bare-name keying reuses stale revokes across a changed
// function identity": `discoverSqlFunctions` keys all history by the bare
// function NAME, not schema+signature, and a function's identity can change
// without any new explicit GRANT/REVOKE action naming the new definition —
// an overload (a second `CREATE FUNCTION foo(...)` with a different
// parameter list) or a `DROP FUNCTION` followed by `CREATE FUNCTION` with
// the same name. A stale revoke recorded against an earlier definition of
// the name is not evidence about a later, distinct definition's own grant
// state. This codebase's actual DROP/CREATE migrations
// (20260821000100_add_provider_mode_to_stripe_rpcs.sql,
// 20261014060000_mfa_recovery_completion_fencing.sql) do re-establish
// explicit revokes after recreation — this is a soundness gap in the
// TOOL'S exclusion proof, not a confirmed live exposure in this codebase's
// actual migrations.
//
// P1 (fixround4) — "static grant/revoke regex misses this codebase's own
// compact syntax": `GRANT_OR_REVOKE_RE` required at least one whitespace
// character between the closing signature parenthesis and `TO`/`FROM`, but
// real pinned migrations write it compact — e.g.
// `20260813003400_add_rental_contractor_tax_ledger.sql:7`
// (`...text)to authenticated;`) and
// `20260926120000_rental_payment_deposit_state.sql:314`
// (`...text)from public,anon,authenticated;grant...text)to service_role;`).
// A missed compact re-GRANT after an earlier explicit revoke leaves that old
// revoke trusted as still current. Fixed below (`\)\s*TO`/`\)\s*FROM`
// instead of `\)\s+TO`/`\)\s+FROM`).
//
// Rather than build a fully sound, schema/signature-aware, lifecycle-
// invalidating privilege model to make bare-name-keyed EXCLUSION safe
// against all three of the above (the re-review's alternative, more
// expensive option), this module takes the re-review's other, explicitly
// offered "bounded inclusion option": `requiresDisposition` no longer
// excludes ANY keyword-relevant function by privilege state at all — see
// `discoverDirectRpcSurface` below. `effectiveState`/`directlyCallableFunctions`
// are fixed (PUBLIC-vs-direct is now modeled soundly, the regex gap is
// closed) and kept as informational diagnostics, but they no longer decide
// which functions require a disposition — every keyword-relevant function
// does, `UNKNOWN` always acceptable, with no bare-name-identity or grammar
// gap able to exclude one by accident ever again. Discovery is still keyed
// by bare NAME, not per-signature — see the README for why ("Clarify ...
// whether counts are by unique name or by signature").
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
// used across this codebase's migrations). Fix-round-4: the closing
// signature parenthesis is followed by `\s*`, not `\s+`, before TO/FROM —
// this codebase's own migrations write both `) TO authenticated` and the
// compact `)to authenticated` with no space at all (see module header).
const GRANT_OR_REVOKE_RE =
  /\bGRANT\s+EXECUTE\s+ON\s+FUNCTION\s+(?:public\.)?["`]?([a-zA-Z_][a-zA-Z0-9_]*)["`]?\s*\([^)]*\)\s*TO\s+([^;]+);|\bREVOKE\s+(?:ALL(?:\s+PRIVILEGES)?|EXECUTE)\s+ON\s+FUNCTION\s+(?:public\.)?["`]?([a-zA-Z_][a-zA-Z0-9_]*)["`]?\s*\([^)]*\)\s*FROM\s+([^;]+);/gi;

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
 * Combines a function's independently-tracked PUBLIC state and one direct
 * role's own state (each "unknown" | "granted" | "revoked", see
 * `discoverSqlFunctions`) into that role's single publicly-reported
 * `effectiveState` value — the ONLY place the PUBLIC-grants-everyone
 * expansion happens, and it is one-way by construction: a direct role's own
 * REVOKE can never read as "revoked" here while its PUBLIC path is still
 * "granted" (the fix-round-4 defect — see module header), and a PUBLIC
 * REVOKE never by itself grants or revokes a role's own separate direct
 * state (the asymmetry this codebase's migrations document).
 *   - both the PUBLIC path and the role's own direct path are confidently
 *     "revoked" -> "revoked" (the only way to be confidently excluded);
 *   - either path is affirmatively "granted" -> "granted";
 *   - otherwise (at least one of the two was never mentioned at all) ->
 *     "unknown" — the ambient default-privilege grant this project's
 *     production carries is not expressed in any migration file, so an
 *     unresolved path proves nothing either way.
 */
function combineRoleState(publicState, directState) {
  if (publicState === "revoked" && directState === "revoked") return "revoked";
  if (publicState === "granted" || directState === "granted") return "granted";
  return "unknown";
}

/**
 * Every Postgres function CREATEd across the migration history: the
 * migration file where it was LAST (re)defined (a later `CREATE OR REPLACE
 * FUNCTION` overwrites an earlier one — this reflects current behavior,
 * not history), `grantedRoles` (every role that EVER received an explicit
 * GRANT, for any role, informational/back-compat — NOT the inclusion
 * decision), and `effectiveState` — the row164 fix-round-3/4
 * effective-reachability model for `anon`/`authenticated` specifically.
 *
 * Internally this walks THREE fully independent per-function role
 * histories — `public`, `anon`, `authenticated` — each updated ONLY by an
 * action that explicitly names that exact role, across the full migration
 * history in true chronological + in-file source order
 * (`extractFunctionGrantActions`, combined across files in filename order,
 * which is chronological for this project's timestamp-prefixed migration
 * names). Each role's own history resolves to the LAST action that
 * explicitly names it: no action ever named it -> "unknown"; last action
 * naming it was GRANT -> "granted"; last action naming it was REVOKE ->
 * "revoked". These three raw histories are kept FULLY SEPARATE through the
 * whole scan — no cross-role projection happens mid-scan at all (fix-round-4:
 * fix-round-3 projected a PUBLIC grant into anon/authenticated's own tracked
 * state immediately, which a LATER direct revoke on anon/authenticated could
 * then silently overwrite, even though a direct revoke never touches a
 * role's separate PUBLIC-level access — see module header). The PUBLIC/
 * direct-role combination into the two publicly reported
 * `effectiveState.{anon,authenticated}` values happens exactly once, at the
 * very end, via `combineRoleState`.
 */
export function discoverSqlFunctions({ listFiles, readText, migrationsRoot }) {
  const files = listMigrationFiles({ listFiles, migrationsRoot });
  const lastDefFile = new Map();
  const grantedRolesHistory = new Map();
  const roleState = new Map();

  function ensureState(name) {
    if (!roleState.has(name)) roleState.set(name, { public: "unknown", anon: "unknown", authenticated: "unknown" });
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
      // Only "public" and the two direct-caller roles have a tracked state
      // at all, and each is updated ONLY on an action naming that exact
      // role — no expansion across roles happens here. See
      // `combineRoleState` for the one place PUBLIC and a direct role's own
      // state are ever combined.
      if (role === "public" || DIRECT_CALLER_ROLES.includes(role)) {
        ensureState(name)[role] = action === "grant" ? "granted" : "revoked";
      }
    }
  }

  return [...lastDefFile.keys()]
    .sort()
    .map((name) => {
      const state = roleState.get(name) ?? { public: "unknown", anon: "unknown", authenticated: "unknown" };
      return {
        name,
        migrationFile: lastDefFile.get(name),
        grantedRoles: [...(grantedRolesHistory.get(name) ?? [])].sort(),
        effectiveState: {
          anon: combineRoleState(state.public, state.anon),
          authenticated: combineRoleState(state.public, state.authenticated),
        },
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
 * The money-relevant RPC surface. `routeFiles` should be the full
 * route-file denominator (every `route.js`/`route.ts` under apiRoot,
 * sensitive or not) — `calledByRoute` is reported per function purely as
 * informational metadata (row164 fix-round-3 P1: a route calling a function
 * is NOT grounds to subtract it from `requiresDisposition` — the route's
 * own classification never establishes the RPC entry point's independent
 * authorization contract).
 *
 * `requiresDisposition` is, as of fix-round-4, the FULL keyword-relevant
 * set (`relevantFunctions`) — unconditionally, regardless of
 * `effectiveState`. The fix-round-3 version excluded a function from this
 * set when BOTH `anon` and `authenticated` were confidently `"revoked"`;
 * the fix-round-3 re-re-review (2026-12-19) found that exclusion unsound on
 * three independent grounds (PUBLIC/direct-role conflation, bare-name
 * identity reuse across an overload/DROP-and-recreate, a static-regex
 * grammar gap — see module header for all three), all of which attack the
 * same bare-name-keyed exclusion proof. Rather than build the fully
 * sound, schema/signature-aware, lifecycle-invalidating model that would
 * take to make that exclusion safe, this takes the re-review's "bounded
 * inclusion option": drop the exclusion entirely. `directlyCallableFunctions`
 * (same effectiveState-based filter as fix-round-3, now computed from the
 * corrected PUBLIC/direct-role model) is KEPT as an informational diagnostic
 * only — it is not `requiresDisposition` any more, and nothing reads it to
 * decide which functions need a registry row.
 */
export function discoverDirectRpcSurface({ listFiles, readText, migrationsRoot, routeFiles, keywords = DISCOVERY_KEYWORDS }) {
  const allFunctions = discoverSqlFunctions({ listFiles, readText, migrationsRoot });
  const calledFromRoutes = discoverRouteRpcCalls({ routeFiles, readText });
  const relevantFunctions = allFunctions.filter((fn) => matchesKeyword(fn.name.toLowerCase(), keywords));
  const withRouteMetadata = relevantFunctions.map((fn) => ({ ...fn, calledByRoute: calledFromRoutes.has(fn.name) }));
  const directlyCallableFunctions = withRouteMetadata.filter(
    (fn) => fn.effectiveState.anon !== "revoked" || fn.effectiveState.authenticated !== "revoked"
  );
  // row164 fix-round-4 (2026-12-19 re-re-review) P1: bounded inclusion — see
  // this function's own docstring and the module header. Every
  // keyword-relevant function requires a disposition, full stop; UNKNOWN is
  // always acceptable, a silent omission never is.
  const requiresDisposition = withRouteMetadata;
  return {
    totalFunctions: allFunctions.length,
    relevantFunctions,
    directlyCallableFunctions,
    requiresDisposition,
  };
}
