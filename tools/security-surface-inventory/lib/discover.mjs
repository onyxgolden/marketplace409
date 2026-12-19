// Deterministic discovery of the money-adjacent API route surface, and of
// the per-file operations (HTTP methods + body-discriminant branches) the
// registry must account for.
//
// Pure and injectable: this module does no I/O of its own. Callers pass
// `listFiles(root) -> string[]` (repo-relative, posix paths) and
// `readText(file) -> string`. check.mjs wires these to git-object reads at
// the registry's pinned SUBJECT commit (see lib/git.mjs); fixtures in
// __tests__ wire them to in-memory fakes. This is the ONLY place the
// keyword list and route-file pattern live — the registry author
// (scripts/buildRegistry, run by hand when the tree changes) and the
// checker (check.mjs) both import this module, so they can never drift
// against each other.
//
// Why a file can need a registry row (either one makes it "sensitive" and
// therefore subject to the discovery-coverage fail-closed rule in
// lib/validate.mjs):
//   - its PATH contains a keyword stem (case-insensitive substring), or
//   - one of its TOKENS does — a token is a call name (`.someMethod(`) or a
//     single-identifier-shaped quoted string (an RPC name, an `operation`/
//     table/column discriminant: `"record_owner_disbursement"`,
//     `"request-autopay"`) — never free-form prose/comments/error-message
//     text, which is exactly what makes this precise enough to run against
//     the whole API surface without drowning in false positives from a
//     word like "receipt" appearing in an unrelated sentence.
// Path-only matching is what row164's first review round shipped, and it
// missed real money operations whose FILE NAME doesn't name the money
// concept even though the code inside unmistakably does (a tenant-portal
// autopay/Stripe-setup-intent file named "portal", an owner-disbursement
// RPC called from a file named "owner-movements", a ledger-posting RPC
// called from a file named "batch"). Token-scanning the source against the
// same keyword list — not a second, separate heuristic — closes that gap
// reproducibly: every one of row164's named counterexamples is caught by
// one of the two scans once the keyword stems below are correct (see
// README "Discovery keyword stems" for the specific fixes and why each one
// was needed). An earlier draft of this fix scanned raw full file text
// (including comments and human-readable strings) instead of tokens; it
// caught the same counterexamples but also flagged roughly 170 files whose
// only "match" was an unrelated English sentence (e.g. "receipt of the
// call" in a call-center feature) or a generic cross-cutting table name
// used far outside any money-action context — noise that would have forced
// hundreds of individually-unreviewable placeholder rows. Token-scanning
// keeps the same two-scan design while actually bounding it to code that
// NAMES a money-adjacent operation.
export const DISCOVERY_KEYWORDS = Object.freeze([
  "bank", "payout", "autopay", "refund", "payment", "vendor", "invoice", "charge", "ach",
  "stripe", "plaid", "reissue", "wire", "transfer", "billing", "withdraw", "deposit",
  "disburs", "mfa", "passkey", "webauthn", "session", "revoke", "factor", "reconcil",
  "financ", "1099", "payee", "ledger", "escrow", "fee", "receipt", "transaction",
  "settl", "mandate",
]);

const HTTP_METHODS = Object.freeze(["GET", "POST", "PUT", "PATCH", "DELETE"]);

function toPosix(p) {
  return p.split("\\").join("/");
}

/** Repo-relative, posix-separated `route.js`/`route.ts` paths under `apiRoot`, sorted for determinism. */
export function listRouteFiles({ listFiles, apiRoot }) {
  const all = listFiles(apiRoot).map(toPosix);
  const routeFiles = all.filter((f) => /\/route\.(js|ts)$/.test(f) || /^route\.(js|ts)$/.test(f));
  return [...routeFiles].sort();
}

function matchesKeyword(haystackLower, keywords) {
  return keywords.some((k) => haystackLower.includes(k));
}

// Naming-independent structural signal that a route performs a write,
// regardless of whether its path/tokens ever name a money concept — the
// P1 from row164's 2026-12-18 fix-round-1 re-review ("keyword-boundary
// completeness"): the keyword scan above can only find a mutation that
// NAMES itself with a money-ish word. A route with a neutral path and
// neutral operation/call/table names that still performs a real
// repository/provider/RPC write is invisible to it. This scan looks at HOW
// the code acts — a Postgrest/Supabase write-method call, or any `.rpc(`
// call (regardless of the RPC's name) — rather than WHAT it is named, so it
// catches exactly that gap. It is deliberately conservative in the
// INCLUSIVE direction: a `.create(`/`.save(`/`.destroy(` call unrelated to
// a database write (e.g. `Object.create`) is a false positive here, not a
// false negative.
//
// row164's fix-round-3 re-review (2026-12-19) found this signal was NOT
// conservative enough on its own to be the thing that GATES a disposition
// requirement: a domain/repository method with any other name —
// `application.remove(...)`, `application.recordManual(...)`,
// `application.importSpreadsheetRows(...)` (the exact counterexample cited
// against `src/app/api/property-valuations/route.js`, which calls all
// three and has no row) — performs a real write but matches none of the
// fixed call names above. A finite call-name list can always be dodged by a
// domain method the list doesn't happen to name. `hasMutationSignal` /
// `mutationSignal` are KEPT below as a triage/diagnostic signal only (per
// the re-review's own wording) — they no longer decide, by themselves,
// which files need a disposition. See `stateChangingSignal` /
// `hasStateChangingHttpMethod` immediately below for the boundary that now
// actually gates `unreviewedMutatingFiles` / `checkMutationCoverage`: ANY
// exported non-GET HTTP method is presumed state-changing — and therefore
// requires a reviewed disposition — unless a human reviewer examines it and
// records otherwise (NOT_APPLICABLE with a reason, e.g. "proven read-only").
// This cannot be dodged by a domain method's name, because it does not look
// at call names at all; it looks at which HTTP verbs the file exports.
const MUTATION_CALL_RE = /\.(insert|update|upsert|delete|create|save|destroy)\s*\(|\.rpc\s*\(/;

/** True when `text` contains a structural (naming-independent) write-call shape. Triage-only signal — see module header. */
export function hasMutationSignal(text) {
  return MUTATION_CALL_RE.test(text);
}

// HTTP methods this inventory presumes are state-changing unless a human
// reviewer proves otherwise. GET is the sole method presumed read-only by
// HTTP convention; every other exported method below is "not proven
// read-only" until a registry row says so — the conservative boundary
// row164's fix-round-3 re-review required ("require a reviewed disposition
// for every state-changing HTTP operation not proven read-only; mutation
// signals as triage only").
const PRESUMED_STATE_CHANGING_METHODS = Object.freeze(["POST", "PUT", "PATCH", "DELETE"]);

/** True when `httpMethods` (the file's exported HTTP method names) contains any method not presumed read-only. */
export function hasStateChangingHttpMethod(httpMethods) {
  return httpMethods.some((m) => PRESUMED_STATE_CHANGING_METHODS.includes(m));
}

/**
 * Identifier-shaped tokens in `text` that can plausibly name an operation:
 * every `.callName(` method/function call, and every single-word (no
 * whitespace) quoted string literal — RPC names (`.rpc("record_owner_disbursement", ...)`),
 * table/column names, and `operation`-style discriminant strings. Deliberately
 * excludes multi-word quoted strings (human-readable messages/comments),
 * which is what keeps this precise enough to scan the whole API surface
 * without the false-positive explosion of a raw substring scan over all
 * prose (see the module header).
 */
export function extractTokens(text) {
  const tokens = new Set();
  let m;
  const stringRe = /["'`]([a-zA-Z][a-zA-Z0-9_]*)["'`]/g;
  while ((m = stringRe.exec(text))) tokens.add(m[1]);
  const callRe = /\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g;
  while ((m = callRe.exec(text))) tokens.add(m[1]);
  return tokens;
}

/** HTTP method names the file exports a handler for. */
export function extractExportedMethods(text) {
  const found = new Set();
  for (const method of HTTP_METHODS) {
    const fnRe = new RegExp(`export\\s+async\\s+function\\s+${method}\\s*\\(`);
    const fnSyncRe = new RegExp(`export\\s+function\\s+${method}\\s*\\(`);
    const constRe = new RegExp(`export\\s+const\\s+${method}\\s*=`);
    if (fnRe.test(text) || fnSyncRe.test(text) || constRe.test(text)) found.add(method);
  }
  return [...found];
}

/**
 * Body-discriminant branch literals this codebase's multiplexed route files
 * use — `body.operation === "x"` / `body?.operation === "x"` (and the `!==`
 * guard-clause form) — in either quote style. A route that dispatches many
 * logical operations behind one HTTP method (the private-financing and
 * rental tenant-portal routes both do this) names every branch this way, so
 * this is a reproducible, codebase-grounded enumeration of "operations
 * inside a matched route" at the same granularity the registry's existing
 * `stepUpEvidence.symbol` rows already cite (e.g. `"request-autopay"`).
 */
// `typeof x.operation === "string"` is a type guard, not a dispatch branch —
// exclude JS typeof result literals so a validation guard is never
// mistaken for an operation this route actually dispatches.
const TYPEOF_RESULTS = new Set(["string", "number", "boolean", "object", "undefined", "function", "symbol", "bigint"]);

export function extractOperationDiscriminants(text) {
  const found = new Set();
  const re = /\boperation\s*(?:===|!==)\s*["'`]([A-Za-z0-9_-]+)["'`]/g;
  let match;
  while ((match = re.exec(text))) {
    if (TYPEOF_RESULTS.has(match[1])) continue;
    found.add(match[1]);
  }
  return [...found];
}

/**
 * Discovers the full route-file denominator under `apiRoot`, and for each
 * file: whether it is "sensitive" (its path, or one of its source tokens,
 * matches a discovery keyword), whether it carries a structural (naming-
 * independent) mutation signal, and its enumerated operations (exported
 * HTTP methods + body discriminants). Every read is injected, so this never
 * touches the live filesystem or a mutable working tree directly.
 *
 * `sensitive` keeps its original keyword-only meaning (used for the
 * detailed per-operation classification requirement and the README's
 * documented inclusion rationale). `mutationSignal` (triage-only, see above)
 * and `stateChangingSignal` (the actual gate — any exported non-GET HTTP
 * method) are each SEPARATE, broader signals: a file can have either true
 * and `sensitive: false` — a real write whose path/tokens never name a
 * money concept. The union of every file that is NOT already `sensitive`
 * but IS `mutationSignal` or `stateChangingSignal` is exactly what
 * `checkMutationCoverage` in lib/validate.mjs requires a disposition for;
 * it is reported here as `unreviewedMutatingFiles` so check.mjs never has
 * to re-derive it. (The field name is kept from the fix-round-2 pass that
 * introduced it; its definition was broadened in fix-round-3 — see
 * `hasStateChangingHttpMethod` above for why `mutationSignal` alone was not
 * conservative enough to gate this on its own.)
 */
export function discoverRouteSurface({ listFiles, readText, apiRoot, keywords = DISCOVERY_KEYWORDS }) {
  const allRouteFiles = listRouteFiles({ listFiles, apiRoot });
  const files = allRouteFiles.map((file) => {
    const pathMatch = matchesKeyword(file.toLowerCase(), keywords);
    const text = readText(file);
    const tokens = [...extractTokens(text)].map((t) => t.toLowerCase());
    const tokenMatch = tokens.some((t) => matchesKeyword(t, keywords));
    const sensitive = pathMatch || tokenMatch;
    const httpMethods = extractExportedMethods(text);
    return {
      file,
      sensitive,
      mutationSignal: hasMutationSignal(text),
      stateChangingSignal: hasStateChangingHttpMethod(httpMethods),
      matchedVia: pathMatch && tokenMatch ? "path+token" : pathMatch ? "path" : tokenMatch ? "token" : "none",
      httpMethods,
      operationDiscriminants: extractOperationDiscriminants(text),
    };
  });
  return {
    totalRouteFiles: allRouteFiles.length,
    files,
    sensitiveFiles: files.filter((f) => f.sensitive).map((f) => f.file).sort(),
    unreviewedMutatingFiles: files
      .filter((f) => (f.mutationSignal || f.stateChangingSignal) && !f.sensitive)
      .map((f) => f.file)
      .sort(),
  };
}

/** Back-compat convenience: just the sorted list of sensitive (keyword-matched) route files. */
export function discoverMoneyAdjacentRoutes({ listFiles, readText, apiRoot, keywords = DISCOVERY_KEYWORDS }) {
  return discoverRouteSurface({ listFiles, readText, apiRoot, keywords }).sensitiveFiles;
}

// Top-level boundaries a sliced operation region never crosses — the start
// of the next export, or the next sibling discriminant check. This is a
// textual heuristic (no AST), deliberately conservative: it only needs to
// stop a COVERED claim from citing a guard call that lives in a DIFFERENT
// handler/branch than the one being classified, not to parse JavaScript.
const NEXT_BOUNDARY_RE = /\n\s*export\s+(async\s+)?(function|const)\s+[A-Za-z_$]/g;

function startOfMethodRegion(text, method) {
  const patterns = [
    new RegExp(`export\\s+async\\s+function\\s+${method}\\s*\\(`),
    new RegExp(`export\\s+function\\s+${method}\\s*\\(`),
    new RegExp(`export\\s+const\\s+${method}\\s*=`),
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) return m.index;
  }
  return -1;
}

function startOfDiscriminantRegion(text, discriminant) {
  const re = new RegExp(`\\boperation\\s*(?:===|!==)\\s*["'\`]${discriminant.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'\`]`);
  const m = re.exec(text);
  return m ? m.index : -1;
}

/**
 * The substring of `text` covering the named HTTP-method handler or
 * body-discriminant branch identified by `symbol` — from its own start to
 * the next top-level export boundary or EOF. Returns `null` when `symbol`
 * isn't found at all (the caller should already have failed citation
 * integrity in that case).
 */
export function sliceOperationRegion(text, symbol) {
  const start = HTTP_METHODS.includes(symbol)
    ? startOfMethodRegion(text, symbol)
    : startOfDiscriminantRegion(text, symbol);
  if (start < 0) return null;
  NEXT_BOUNDARY_RE.lastIndex = 0;
  let end = text.length;
  let match;
  while ((match = NEXT_BOUNDARY_RE.exec(text))) {
    if (match.index > start) {
      end = match.index;
      break;
    }
  }
  return text.slice(start, end);
}
