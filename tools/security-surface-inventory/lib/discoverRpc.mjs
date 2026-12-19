// Discovery of directly-callable, money-relevant Postgres RPC entry
// points — the second half of row164's remaining 2026-12-18 fix-round-1
// re-review P1 ("keyword-boundary completeness"), the part the route-file
// scan in discover.mjs structurally cannot reach.
//
// Supabase/PostgREST exposes every SQL function with EXECUTE granted to
// `anon` or `authenticated` at `/rest/v1/rpc/<name>` to any client holding
// the project's API key — with or without any Next.js route ever calling
// it. discover.mjs's route-file scan only ever learns an RPC's name when
// some route file's own source literally calls `.rpc("name", ...)`; an RPC
// reachable ONLY through PostgREST directly (or only through another RPC, a
// trigger, or a cron job) was entirely invisible to the inventory — the
// re-review's named gap. This module finds that remainder: every function
// CREATEd in `supabase/migrations/*.sql`, matched by NAME against the same
// discovery keyword list discover.mjs uses (body text is a different
// grammar and a separate false-positive problem this round does not take
// on), restricted to the ones actually GRANTed EXECUTE to `anon`/
// `authenticated` (a function with no such grant is not directly callable
// by any client — only reachable server-side, through callers this
// inventory already covers elsewhere), with whatever subset a route file's
// own `.rpc("name")` call already surfaces subtracted out.
//
// Pure and injectable, exactly like discover.mjs: no I/O of its own.
import { DISCOVERY_KEYWORDS } from "./discover.mjs";

const FUNCTION_DEF_RE = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:public\.|IF\s+NOT\s+EXISTS\s+)*["`]?([a-zA-Z_][a-zA-Z0-9_]*)["`]?\s*\(/gi;
const GRANT_EXECUTE_RE = /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+(?:public\.)?["`]?([a-zA-Z_][a-zA-Z0-9_]*)["`]?\s*\([^)]*\)\s+TO\s+([^;]+);/gi;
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

/** Repo-relative, posix-separated `.sql` migration file paths under `migrationsRoot`, sorted — Supabase migration filenames are timestamp-prefixed, so lexicographic order is chronological order. */
export function listMigrationFiles({ listFiles, migrationsRoot }) {
  return [...listFiles(migrationsRoot).map(toPosix).filter((f) => f.endsWith(".sql"))].sort();
}

/**
 * Every Postgres function CREATEd across the migration history: the
 * migration file where it was LAST (re)defined (a later `CREATE OR REPLACE
 * FUNCTION` overwrites an earlier one — this reflects current behavior,
 * not history), and every role ever GRANTed EXECUTE on it. GRANT is
 * treated as monotonic (a later `REVOKE EXECUTE` is not modeled) — the
 * conservative direction for a tool whose job is to never under-report a
 * directly-callable surface.
 */
export function discoverSqlFunctions({ listFiles, readText, migrationsRoot }) {
  const files = listMigrationFiles({ listFiles, migrationsRoot });
  const lastDefFile = new Map();
  const grantedRoles = new Map();
  for (const file of files) {
    const text = readText(file);
    FUNCTION_DEF_RE.lastIndex = 0;
    let m;
    while ((m = FUNCTION_DEF_RE.exec(text))) lastDefFile.set(m[1], file);
    GRANT_EXECUTE_RE.lastIndex = 0;
    while ((m = GRANT_EXECUTE_RE.exec(text))) {
      const name = m[1];
      const roles = m[2]
        .split(",")
        .map((r) => r.trim())
        .filter(Boolean);
      const set = grantedRoles.get(name) ?? new Set();
      for (const r of roles) set.add(r);
      grantedRoles.set(name, set);
    }
  }
  return [...lastDefFile.keys()]
    .sort()
    .map((name) => ({
      name,
      migrationFile: lastDefFile.get(name),
      grantedRoles: [...(grantedRoles.get(name) ?? [])].sort(),
    }));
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
 * The directly-callable, money-relevant, not-already-route-called RPC
 * surface. `routeFiles` should be the full route-file denominator (every
 * `route.js`/`route.ts` under apiRoot, sensitive or not) — an RPC called
 * only from a route the keyword scan never flagged sensitive is still
 * "already surfaced" for THIS rule's purpose (the route-file itself may
 * separately need a disposition via `checkMutationCoverage`, a different
 * rule).
 */
export function discoverDirectRpcSurface({ listFiles, readText, migrationsRoot, routeFiles, keywords = DISCOVERY_KEYWORDS }) {
  const allFunctions = discoverSqlFunctions({ listFiles, readText, migrationsRoot });
  const calledFromRoutes = discoverRouteRpcCalls({ routeFiles, readText });
  const relevantFunctions = allFunctions.filter((fn) => matchesKeyword(fn.name.toLowerCase(), keywords));
  const directlyCallableFunctions = relevantFunctions.filter((fn) =>
    fn.grantedRoles.some((r) => DIRECT_CALLER_ROLES.includes(r))
  );
  const requiresDisposition = directlyCallableFunctions.filter((fn) => !calledFromRoutes.has(fn.name));
  return {
    totalFunctions: allFunctions.length,
    relevantFunctions,
    directlyCallableFunctions,
    requiresDisposition,
  };
}
