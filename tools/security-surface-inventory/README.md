# Security surface inventory — money-action step-up coverage

Repo-local, manually invoked, **read-only** inventory of the money-adjacent API route
surface and whether each operation currently enforces a fresh-ceremony step-up (AAL2) before it
runs. Built for row 164 / `FORGE-P-20261210-CHATGPT-MONEY-ACTION-STEPUP-INVENTORY` (see
`AGENT-PROPOSALS.md` in `forge-ai-drop`, and Muse's 2026-12-11 conditions in that row's tail).
Fixed for three P1s from the 2026-12-18 ChatGPT review
(`results/chatgpt/row164-security-surface-inventory-review-2026-12-18.md` in `forge-ai-drop`) —
see "What changed in the 2026-12-18 fix round" below — then for the one remaining P1
("keyword-boundary completeness") from that fix round's own re-review
(`results/chatgpt/row164-security-surface-inventory-fixround1-rereview-2026-12-18.md`) — see
"What changed in the fix-round-2 pass" below — then for three further completeness P1s from
fix-round-2's own re-review
(`results/chatgpt/row164-security-surface-inventory-fixround2-review-2026-12-19.md`) — see
"What changed in the fix-round-3 pass" below — and then for two further P1s plus an evidence-
fidelity correction from fix-round-3's own re-review
(`results/chatgpt/row164-security-surface-inventory-fixround3-review-2026-12-19.md`) — see
"What changed in the fix-round-4 pass" below.

This tool **never** changes auth policy, sessions, bank data, migrations, schedulers, hooks,
queues, deployments, or production. It only reads git objects and `registry.json`/`capabilities.json`,
and optionally writes a JSON receipt file when `--out` is given.

## Run it

```
npm run security:surface-inventory
# or, to also write a receipt file:
node tools/security-surface-inventory/check.mjs --out tools/security-surface-inventory/receipts/<name>.json
```

Exit code is `0` only when every fail-closed rule below passes. A non-zero exit means **do not
trust this registry** until the listed `errors[]` are resolved.

## Subject commit vs. tool/delivery commit

Two distinct commits matter here, and this tool never conflates them (row164 P1-2):

- the **subject commit** (`registry.pinnedAt.head`) — the immutable commit whose route/auth
  source was actually read and classified. Every byte this checker classifies (route file list,
  route source text, blob hashes) is read from THIS commit's git objects (`git ls-tree` /
  `git show` / `git rev-parse <commit>:<path>`), never from the live working tree. This makes
  discovery and citation checks correct regardless of what happens to be checked out right now.
- the **tool/delivery commit** — the live `HEAD` actually running the checker. It may equal the
  subject commit, or be a descendant of it (e.g. a fix round, like this one, that only touches
  `tools/security-surface-inventory/` and re-runs against the same, unmoved subject source).

The checker proves these two have not drifted apart where it matters: `checkPinSelfConsistency`
verifies the subject commit is real and that its tree actually matches `pinnedAt.tree` (never
trusting the registry's own claim); `checkCurrentCheckoutConsistency` fails closed on a dirty
working tree, and — when the tool/delivery HEAD differs from the subject — on any committed
change to a relevant path (the API tree, plus every `sourceFile` `capabilities.json` cites)
between the two. The receipt reports `subjectHead`, `subjectTree`, and `toolRevisionHead`
honestly and separately; it never claims a tool-revision PASS validates a different subject.

## What `registry.json` is

A reviewed, hand-classified registry of every money-adjacent operation the discovery scan finds
under `src/app/api` (see `discoveryKeywords` — the same list `lib/discover.mjs` uses at check
time, so the registry and the checker can never drift apart). Each row:

- `opId` — stable, unique operation id.
- `file` + `fileBlob` — the route file and its git blob hash **at the pinned subject commit**.
  The checker fails closed if the subject commit's blob no longer matches (content changed since
  classification — re-review required) or the file is unreadable there (renamed/deleted route).
- `methods` / `mutatingMethods` — HTTP methods the file exports, and which of those mutate state.
- `category` — one of `PAYOUT_BANK`, `AUTOPAY_BANK`, `REFUND`, `EXTERNAL_PAYMENT`,
  `VENDOR_PAYMENT`, `PAYMENT_CORRECTION`, `OTHER`, `NOT_MONEY`, `PERMISSION`, `SYSTEM_TRIGGER`,
  `READ_ONLY`.
- `actorCohort` — who can call it (owner, co-owner, tenant, borrower, public/unauthenticated,
  system/shared-secret, Stripe provider webhook, `not_yet_examined`, …).
- `mutationTarget` — the table/RPC it writes and what that write means.
- `ownershipEvidence` / `stepUpEvidence` — `{ symbol, note }`; `symbol` is checked against the
  subject commit's text (an HTTP method name is checked as an `export async function X(` /
  `export const X =`; anything else is checked as a literal substring, e.g. a
  `body.operation === "..."` discriminator string). A `COVERED` row additionally requires
  `stepUpEvidence.guardSymbol` — see "COVERED enforcement" below.
- `auditEvidence` / `coolingOffEvidence` / `notificationEvidence` — `{ present, note }`.
- `providerCapabilityDependency` — `null`, or `{ capabilityId, note }` pointing into
  `capabilities.json`. A row classified `COVERED` that depends on a capability
  `capabilities.json` marks `supported: false`, or that is missing a `dependency`+`version` tie,
  fails the checker closed — this is what stops a future row from claiming a revocation/step-up
  capability the locked SDK doesn't actually have, or from an undocumented one.
- `classification` — **`COVERED` / `UNPROVED` / `NOT_APPLICABLE` / `UNKNOWN`**, per Muse's
  2026-12-11 conditions:
  - `UNPROVED` = examined, no step-up enforcement found in the cited code.
  - `UNKNOWN` = not yet individually examined (never silently collapsed into `UNPROVED`,
    `NOT_APPLICABLE`, or `COVERED`, and never omitted). The 2026-12-18 fix round's broadened,
    more complete discovery surfaced 81 such operations across 63 files — see below.
  - `NOT_APPLICABLE` = examined and determined not to be a money-moving action under this
    inventory's categories (read-only, system/webhook-triggered with no user session to step up,
    permission/entitlement revocation, preview/dry-run with no persistence, directory data with
    no bank/fund field, etc.) — every `NOT_APPLICABLE` row's `classificationReason` names which of
    those it is and the evidence for that call. A system/webhook `NOT_APPLICABLE` is a statement
    about step-up applicability only — it is never an assertion that the underlying write is
    otherwise safe; where a separate control exists (idempotency key, signature verification) the
    row names it without claiming to have independently re-verified it.
  - `COVERED` = examined, step-up enforcement is present, cited, and proven in-scope (see
    "COVERED enforcement" below), and any provider-capability dependency it relies on is itself
    supported and tied to a real dependency+version.
- `classificationReason` — one sentence, human-readable.

This inventory is **evidence, not authorization**: a `COVERED` row never means a slice of
row 161's per-route security review can be skipped, and nothing here changes auth policy. See
Muse's three 2026-12-11 conditions in `AGENT-PROPOSALS.md` row 164.

## Discovery: the full route denominator, and why a file is "sensitive"

`check.mjs` enumerates **every** `route.js`/`route.ts` file under `src/app/api` at the subject
commit (`totalRouteFilesAtSubject` in the receipt — 466 at this pin) — that is the reproducible
full denominator row164 P1-1 required. **As of fix-round-4, EVERY one of those 466 files requires
an explicit registry row** (`UNKNOWN` always acceptable) — `discoverRouteSurface`'s
`allRouteFiles` is wired directly into `checkDiscoveryCoverage`'s `discovered` set (see "GET-only
is not proof of read-only" below for why `sensitive`/the two structural signals stopped being
sufficient gates on their own). `sensitive` is still computed and still means exactly what it did
before — a file is sensitive when either:

- its **path** contains a discovery-keyword stem, or
- one of its **tokens** does — a token is a call name (`.someMethod(`) or a single-identifier
  quoted string (an RPC name, a table/column name, an `operation`-discriminant string), never
  free-form prose/comments/human-readable error-message text.

— but it is now purely informational triage metadata, reported per-file and rolled up in the
receipt (`sensitiveRouteFileCount`), rather than deciding which files are REQUIRED to have a row.

Path-only matching is what the first review round shipped, and it missed real money operations
whose file name doesn't name the money concept even though the code inside does: a tenant-portal
autopay/Stripe-SetupIntent file named `portal`, an owner-disbursement RPC called from a file
named `owner-movements`, a ledger-posting RPC called from a file named `batch`. Token-scanning
the source against the *same* keyword list — not a second, separate heuristic — closes that gap.
An earlier draft of this fix scanned raw full file text (comments and human sentences included)
instead of tokens; it caught the same counterexamples but also flagged ~170 files on an unrelated
English sentence or a generic cross-cutting table name, which would have forced hundreds of
individually-unreviewable placeholder rows. Token-scanning stays precise enough to run across the
whole API surface.

**Discovery keyword stems fixed in the 2026-12-18 round** (see `lib/discover.mjs`
`DISCOVERY_KEYWORDS`): `financing` → `financ` (so it matches "financial", not just "financing" —
this alone surfaced an entire previously-uninventoried personal-finance module under
`src/app/api/financial/*`), `reconcile` → `reconcil` (so it matches "reconciliation"), plus new
stems `receipt`, `transaction`, `settl`, `mandate`. Named counterexamples from the review and how
each is now caught: `rental/portal` (token match: `autopay`, `stripe`), `rental/owner-movements`
(token match: `disburs`, via the `record_owner_disbursement`/`update_owner_movement` RPC names),
`rental/receipts/[id]/apply` (path match: `receipt`), `rental/manual-financial-event` (path match:
`financ`), `rental/transactions/batch` and `rental/transactions` (token match: `ledger`),
`financial/simplifi-import-approve` and `rental/rentec-financial-history-import-approve` (token/
path match: `financ`), `rental/cron/settlement-reconciliation` (path match: `reconcil`),
`rental/reservation-finance-webhook` (path match: `financ`), `rental/stripe-account` GET (already
a matched file — the gap was operation-level, see next section).

**Operations inside a matched file**, not just the file itself, must be accounted for
(`checkOperationCoverage`): every exported HTTP method, and every `operation === "..."`
body-discriminant branch the file's source actually contains, must be cited by some row's
`methods` array or evidence `symbol` for that file — this is the fix for `rental/stripe-account`,
whose GET performs a real provider-status-sync write that the first review round's row never
evidenced (it listed GET in `methods` but never cited it anywhere, and excluded it from
`mutatingMethods`).

A finite, reviewed exclusion is the discovery MECHANISM's own documented path/token-match
boundary (reproducible and fixture-tested below) rather than a hand-maintained list of every
irrelevant route — row164's review explicitly allows this ("a finite reviewed exclusion manifest
is fine; no requirement for one registry row per irrelevant route").

**The 81 `UNKNOWN` rows this round added** are operations the corrected discovery mechanism
found that were never examined before (the whole `financial/*` personal-finance module; several
`rental/*` document/reporting/preview/reservation endpoints). Per Muse's classification rules,
"not yet examined" is reported as `UNKNOWN`, never collapsed into a false `NOT_APPLICABLE` or
omitted. They are tracked for a future classification pass, not claimed as reviewed.

## Keyword-boundary completeness (fix-round-2): mutation-aware route scanning and directly-callable RPCs

The 2026-12-18 fix-round-1 re-review found that path/token keyword matching, however broad the
keyword list, can only ever find a mutation that NAMES itself with a money-ish word. A route with
a neutral path, a neutral operation/call/table name, that still performs a real write is
invisible to it — and a Postgres RPC callable directly via PostgREST (not through any Next.js
route at all) was entirely outside the route-file-only inventory. Two independent, naming-
agnostic scans close those gaps; neither replaces the keyword scan above, and neither collapses
an unreviewed finding into a default `NOT_APPLICABLE`:

1. **Structural write signal on route files** (`lib/discover.mjs`). Two independent,
   naming-agnostic signals feed `discoverRouteSurface`'s `unreviewedMutatingFiles` (the set
   `checkMutationCoverage` fails closed on):
   - `hasMutationSignal` / the `mutationSignal` field — a Postgrest/Supabase write-method call
     (`.insert(`/`.update(`/`.upsert(`/`.delete(`/`.create(`/`.save(`/`.destroy(`) or any `.rpc(`
     call, regardless of what it's named. **Triage-only as of fix-round-3** (see below) — kept as
     a diagnostic signal, no longer the thing that by itself decides inclusion.
   - `hasStateChangingHttpMethod` / the `stateChangingSignal` field (fix-round-3) — ANY exported
     HTTP method other than `GET` is presumed state-changing, full stop, independent of what call
     names appear in its body. This is the actual gate now: fix-round-2's own re-review
     (2026-12-19) found that a fixed call-name list can always be dodged by a domain/repository
     method the list doesn't happen to include — `src/app/api/property-valuations/route.js` calls
     `application.remove(...)`, `application.recordManual(...)`, and
     `application.importSpreadsheetRows(...)`, none of which match `hasMutationSignal`'s regex, yet
     all three persist real financial records with no registry row. A boundary based on which HTTP
     verbs a file exports cannot be dodged by a call/method name, because it never looks at call
     names at all.

   A route file with either signal that is NOT already in the keyword-matched sensitive set must
   still have a registry row. It is deliberately conservative in the INCLUSIVE direction: an
   unrelated `.create(`/`.save(`/`.destroy(` call (e.g. `Object.create`), or a non-`GET` handler
   that turns out to be read-only on inspection, is a false positive here, not a false negative —
   a wider net than strictly necessary is the safe failure mode for a rule whose job is "never
   silently exclude a real write," and `NOT_APPLICABLE` (with a reason, e.g. "proven read-only") is
   always available once a human actually examines it. Fix-round-2 added 92 such files via
   `mutationSignal` alone (95 rows — three files multiplex several operations behind one route and
   needed one row per discriminant, same as the existing operation-granularity rule). Fix-round-3
   added 141 more files via the broadened `stateChangingSignal` boundary (141 rows — none of the
   141 needed discriminant-splitting). All 233 total rows from both rounds are classified
   `UNKNOWN` ("not yet examined" — never a manufactured `NOT_APPLICABLE`). **As of fix-round-4,
   neither signal is the inclusion gate any more** — see the next item.

1b. **GET-only is not proof of read-only (fix-round-4).** Fix-round-3's own re-review
    (2026-12-19) found `stateChangingSignal` still not conservative enough to be the thing that
    GATES inclusion: `src/app/api/forge/scheduling/[projectId]/cost-rollup/route.js` (and four
    sibling GET routes under the same prefix — `evm-dcma`, `export/project-xml`, `export/xer`,
    `level-resources`) export only `GET`, contain no `.insert(`/`.update(`/etc. call of their own,
    and still perform a real write: they call `computeAndPersistCpm`, an IMPORTED helper
    (`scheduleProjectAssembly.js`) whose own source runs
    `schedule_blocks.update(...).eq("owner_id", ...).eq("id", ...)`. Neither `mutationSignal` nor
    `stateChangingSignal` can ever see this — both look only at the route FILE's own text, and
    this write lives entirely in an imported module. No per-file heuristic signal can be made
    conservative enough to rule this out in general (a write can always be one import away). The
    fix accordingly stops trying to heuristically GATE the requirement at all:
    `discoverRouteSurface`'s `allRouteFiles` (the full, unconditional route-file denominator — see
    "Discovery" above) is wired directly into `checkDiscoveryCoverage`, so every one of the 466
    route files requires an explicit disposition regardless of `sensitive`/`mutationSignal`/
    `stateChangingSignal`. This fix round added the remaining 69 files that were outside every
    prior coverage requirement — all 69 are GET-only — as `UNKNOWN` rows (511 total route rows, up
    from 442; none needed discriminant-splitting). `checkMutationCoverage` is kept for its more
    specific error message on the structural-signal subset, but is now strictly redundant with the
    broader rule.

2. **Directly-callable relevant RPC entry points** (`lib/discoverRpc.mjs`). Supabase/PostgREST
   exposes every SQL function with EXECUTE reachable by `anon`/`authenticated` at
   `/rest/v1/rpc/<name>` to any client holding the project's API key, independent of any Next.js
   route. `discoverDirectRpcSurface` enumerates every function `CREATE`d across
   `supabase/migrations/*.sql` (at whichever migration file LAST (re)defined it) and matches its
   NAME against the same discovery keyword list. Two further P1s in this exact mechanism, found by
   fix-round-2's own re-review (2026-12-19), are fixed as of fix-round-3:
   - **Route usage no longer subtracts a function from the required set.** Fix-round-2 subtracted
     whatever subset a discovered route file's own `.rpc("name")` call already surfaced, on the
     theory that the route row already forced a disposition. The re-review rejected that: a
     route's classification is a classification of the ROUTE's own auth/validation/step-up path —
     never of the independently-callable RPC entry point underneath it, which a client can invoke
     directly via PostgREST, bypassing the route entirely. `requiresDisposition` is now the FULL
     directly-callable-or-unresolved set regardless of route usage; `calledByRoute` is reported per
     function purely as informational metadata.
   - **Effective reachability, not GRANT-only.** Fix-round-2 recorded only explicit
     `GRANT EXECUTE ... TO <roles>` statements and never modeled `REVOKE` at all (GRANT was treated
     as permanent), so a function with zero explicit grant to `anon`/`authenticated` was excluded
     outright. This codebase's own migrations document why that is unsafe: this Supabase project's
     production environment carries an ambient `ALTER DEFAULT PRIVILEGES` configuration (set
     outside any migration file, at the project level) that auto-grants EXECUTE on every newly
     created function to `anon`/`authenticated`/`service_role`/`postgres` by default (see
     `supabase/migrations/20260912020000_establish_stripe_webhook_chain_grant_contract.sql`'s
     header, and `supabase/migrations/20261117110000_forge_dashboard_financial_transactions_v1.sql`
     :203-210's own comment that a `public`-only revoke "would leave anon with access"). A
     function with no explicit grant AND no explicit revoke naming `anon`/`authenticated` is not
     provably excluded from that ambient default — it is UNRESOLVED. `discoverSqlFunctions` now
     walks every GRANT/REVOKE action across the full migration history (in true chronological +
     in-file source order, including the dynamic `do $$ ... foreach <var> in array array[...] loop
     execute format('revoke/grant ... %s ...')` grammar this codebase actually uses in two
     migrations) and computes, per function, an `effectiveState` for each of `anon`/`authenticated`:
     the LAST action that explicitly names that role wins (`"granted"`/`"revoked"`), or `"unknown"`
     if no action ever named it at all. A `GRANT ... TO public` is treated as granting
     `anon`/`authenticated` directly too (a PUBLIC-granted privilege is available to every role
     unconditionally) — but `REVOKE ... FROM public` is NOT expanded the same way, matching this
     codebase's own documented asymmetry. A function is excluded only when BOTH roles are
     confidently `"revoked"`; `"unknown"` or `"granted"` for either keeps it included —
     over-inclusion is the safe failure mode, never the reverse.

   Fix-round-3's own re-review (2026-12-19) found this effective-reachability model itself unsound
   on three independent grounds, all fixed as of fix-round-4:
   - **PUBLIC vs. direct-role conflation.** The fix-round-3 model projected a `GRANT ... TO public`
     directly into `anon`/`authenticated`'s own tracked state, then let a LATER, direct
     `REVOKE ... FROM anon, authenticated` silently overwrite that same state — even though a
     role-specific revoke never touches that role's separate PUBLIC-level access.
     `record_owner_disbursement` (`GRANT ... TO PUBLIC` then `REVOKE ... FROM anon, authenticated`)
     produced `effectiveState={anon:"revoked",authenticated:"revoked"}` and an empty
     `requiresDisposition` — a direct false pass. `discoverSqlFunctions` now walks THREE fully
     independent per-function histories — `public`, `anon`, `authenticated`, each updated only by
     an action explicitly naming that exact role — and combines PUBLIC with a direct role's own
     state in exactly one place, at the very end (`combineRoleState`): confidently `"revoked"` only
     when BOTH paths are confidently revoked; `"granted"` when either path is; `"unknown"`
     otherwise.
   - **Bare-name keying reuses stale revokes across a changed function identity.** History is keyed
     by bare function NAME, not schema+signature. An overload (`CREATE FUNCTION foo(...)` with a
     different parameter list) or a `DROP FUNCTION` + `CREATE FUNCTION` recreation can change a
     function's identity with no new explicit GRANT/REVOKE action naming the new definition — a
     stale revoke recorded against the earlier definition is not evidence about the later, distinct
     one. This codebase's actual DROP/CREATE migrations
     (`20260821000100_add_provider_mode_to_stripe_rpcs.sql`,
     `20261014060000_mfa_recovery_completion_fencing.sql`) do re-establish explicit revokes after
     recreation — this is a soundness gap in the tool's own exclusion proof, not a confirmed live
     exposure in this codebase's actual migrations.
   - **Static-regex grammar gap.** `GRANT_OR_REVOKE_RE` required at least one whitespace character
     between the closing signature parenthesis and `TO`/`FROM`, but this codebase's own migrations
     write it compact too — `20260813003400_add_rental_contractor_tax_ledger.sql:7`
     (`...text)to authenticated;`) and
     `20260926120000_rental_payment_deposit_state.sql:314`
     (`...text)from public,anon,authenticated;grant...text)to service_role;`). A missed compact
     re-GRANT left an old revoke trusted as current. Fixed (`\)\s*TO`/`\)\s*FROM`).

   Rather than build a fully sound, schema/signature-aware, lifecycle-invalidating privilege model
   to make a bare-name-keyed EXCLUSION safe against all three defects, fix-round-4 takes the
   re-review's explicitly offered "bounded inclusion option" instead: **`requiresDisposition` no
   longer excludes any keyword-relevant function by privilege state at all.** It is now exactly
   `relevantFunctions` — every function whose bare NAME matches a discovery keyword, unconditionally.
   `effectiveState`/`directlyCallableFunctions` are fixed (the PUBLIC/direct-role model above, the
   regex gap closed) and kept as informational diagnostics in the receipt/registry, but nothing
   reads them to decide which functions need a row any more.

   **130 functions now require disposition** (up from 101; all previously-excluded 29 are
   included), all classified `UNKNOWN`. This count is **by unique bare function name**, not by
   schema+signature — `discoverSqlFunctions` dedups on `name` via the "last `CREATE (OR REPLACE)
   FUNCTION`-wins" rule, consistent with the bare-name-keying caveat above; a `name` appearing with
   more than one live signature is reported, and requires disposition, exactly once.

`rpc-registry.json` mirrors `registry.json`'s citation-integrity discipline at a schema sized for
an RPC entry point (no HTTP methods/body discriminants of its own): `rpcId`, `name`,
`migrationFile` + `migrationFileBlob` (checked against the subject commit the same way `file` +
`fileBlob` are — `checkRpcCitationsAndBlobs`), `grantedRoles`, `classification`,
`classificationReason`. `validateRpcRegistry` enforces its shape and `checkDuplicateRpcIds` its
`rpcId` uniqueness, the same way the route registry is enforced. `grantedRoles` on a row either
lists the actual explicit grant(s) found (when at least one exists), or — for a row included
solely because of fix-round-4's bounded inclusion (no privilege-state exclusion at all) or because
its privilege state is unresolved — the role(s) relevant to why it is in scope;
`classificationReason` always states which case applies.

`checkDiscoveryCoverage`'s own reverse check (a registry row citing a file outside the "allowed"
set) is, as of fix-round-4, wired against the full route-file denominator (`allRouteFiles`) on both
sides — see "GET-only is not proof of read-only" above.

## COVERED enforcement

A `COVERED` row is a claim of **actual** enforcement, not just an examined absence of it. Three
things must all be true for the checker to let a row keep `COVERED` (row164 P1-3):

1. `stepUpEvidence.symbol` names the exact method/discriminant this row covers, and
   `stepUpEvidence.guardSymbol` names the literal guard call/identifier expected inside that
   operation's own code (`validateSchema` — both are mandatory for `COVERED` only).
2. `checkCoveredEnforcement` proves `guardSymbol` is a substring of the TEXTUAL REGION covering
   `symbol` (`lib/discover.mjs`'s `sliceOperationRegion` — a heuristic text-boundary slice, from
   the operation's own start to the next top-level export, not an AST scope analysis). A guard
   call that exists elsewhere in the file (a different handler, a sibling discriminant branch, a
   comment) but not inside the cited operation's own region fails here. This is the
   fixture-fidelity fix for the exact bug the first review round's test suite shipped: an empty
   `export async function POST() {}` with a prose note claiming enforcement passed as `COVERED`.
   `__tests__/check.test.mjs` now proves that fixture fails, and adds a bypass negative control
   (the guard exists in a *different* handler) that also fails, alongside a real enforcing
   fixture that passes.
3. `checkCapabilities` requires any `providerCapabilityDependency` to be `supported: true` in
   `capabilities.json` **and** tied to a real `dependency` + pinned `version`
   (`validateCapabilitiesManifest`) — a free-text note alone is not evidence; removing the
   dependency, downgrading it, or flipping `supported` to `false` drops `COVERED` automatically.

This separates **mechanically checked citation integrity** (steps 1-3: symbols exist, are
in-scope, and the capability is real) from **human classification** (the judgment, recorded in
`classificationReason`, that the cited call is correct and sufficient security enforcement — a
PASS proves the citation is honest, not that the code is secure).

## Fail-closed rules the checker enforces

1. **Malformed rows / capability-manifest shape** — schema/required-field validation runs first
   (including the strict `COVERED` shape above); any failure here stops the run before anything
   else executes.
2. **Duplicate IDs** — two rows sharing an `opId`.
3. **Unreadable or internally inconsistent subject pin** — `pinnedAt.head` isn't a real, readable
   commit, or `pinnedAt.tree` doesn't match that commit's actual tree.
4. **Unclassified additions** — the live discovery scan, run against the SUBJECT commit's git
   objects, finds a route file (as of fix-round-4: ANY route file, not just a sensitive one — see
   "GET-only is not proof of read-only" above) with no registry row citing it, or a registry row
   citing a file the live scan no longer finds among the route files it discovers.
5. **Unclassified operations** — a route file (any one, since every route file now requires a row)
   exports an HTTP method, or contains a body-discriminant branch, that no registry row for that
   file accounts for.
6. **Missing cited files/symbols, stale source citations, renamed/deleted routes** — a cited
   file is unreadable at the subject commit, its blob there no longer matches the row's pinned
   `fileBlob`, or a cited symbol/operation-literal is not present in that commit's text.
7. **Unsupported or untied provider capability** — a `COVERED` row depending on a capability
   `capabilities.json` marks unsupported, or that isn't tied to a real dependency+version.
8. **COVERED enforcement scope** — a `COVERED` row's guard call isn't actually reachable from the
   operation it claims to cover.
9. **Current-checkout drift** — a dirty working tree, or (when the live tool/delivery HEAD
   differs from the pinned subject) a committed change to a relevant path between the two
   (`apiRoot` and `migrationsRoot` both count).
10. **Concurrent movement** — the tool/delivery `HEAD` changed between the start and the end of
    the run.
11. **Unreviewed mutation outside keyword scope** (fix-round-2, broadened fix-round-3) — a route
    file with a structural write signal — a named mutation call, OR (fix-round-3) any exported
    HTTP method other than `GET` — that isn't already keyword-sensitive, and has no registry row.
    As of fix-round-4 this is strictly redundant with rule 4 above (every route file requires a
    row regardless), kept only for its more specific error message.
12. **Unclassified or stale directly-callable RPC** (fix-round-2, broadened fix-round-3,
    fix-round-4) — a money-relevant Postgres function (matched by bare NAME against the discovery
    keyword list) with no `rpc-registry.json` row, a row for a function the live scan no longer
    requires, or a row whose citation (migration file/blob/function name) doesn't hold at the
    subject commit. As of fix-round-4 this is every keyword-relevant function unconditionally
    (the "bounded inclusion" option — see "Keyword-boundary completeness" above for why the
    privilege-state exclusion fix-round-3 added was dropped rather than repaired in place).

Every one of these is proven in `__tests__/check.test.mjs` by first breaking it on a fixture
(asserting the checker actually fails) and then correcting the same fixture (asserting it then
passes) — fixture-fidelity, not just a happy-path test.

## Layout

- `check.mjs` — the CLI. `runCheck({ repoRoot, exec })` is also exported for tests/automation;
  `exec` is an injectable git command runner (see `lib/git.mjs`), so nothing here needs a real
  git checkout to be tested.
- `lib/discover.mjs` — pure, injected discovery (`listFiles`/`readText` callbacks; no fs/git of
  its own): the full route-file denominator (`allRouteFiles` — the set actually required to carry
  a disposition as of fix-round-4), sensitivity (path/token keyword match, informational only as
  of fix-round-4), the structural `mutationSignal` and `stateChangingSignal` scans (both
  informational-only triage signals as of fix-round-4 — see "GET-only is not proof of read-only"
  above), exported HTTP methods, body-discriminant extraction, and the `sliceOperationRegion`
  text-boundary slice `checkCoveredEnforcement` uses.
- `lib/discoverRpc.mjs` — pure, injected discovery of money-relevant Postgres RPC entry points
  from `supabase/migrations/*.sql`, matched by bare function NAME against the discovery keyword
  list. `requiresDisposition` is, as of fix-round-4, every keyword-relevant function
  unconditionally (the "bounded inclusion" option); the per-role effective-reachability model
  (independent PUBLIC/`anon`/`authenticated` tracking, fix-round-4) and the dynamic
  `do $$ ... foreach ... execute format(...)` grant/revoke grammar are kept as informational
  diagnostics only (`effectiveState`/`directlyCallableFunctions`; see "Keyword-boundary
  completeness" above).
- `lib/git.mjs` — thin, injectable wrapper around the git reads this tool needs: commit-pinned
  file listing/text/blob reads (`listFilesAtCommit`/`readTextAtCommit`/`readBlobAtCommit`),
  `commitExists`, `readTreeAt`, `workingTreeStatus`, `diffPaths`.
- `lib/validate.mjs` — the pure fail-closed rules themselves (no I/O beyond what's passed in).
- `registry.json` — the reviewed route registry (see above).
- `rpc-registry.json` — the reviewed directly-callable-RPC registry (fix-round-2, broadened
  fix-round-3).
- `capabilities.json` — the provider/SDK capability manifest `COVERED` rows are checked against.
- `__tests__/check.test.mjs` — fixture-fidelity tests (vitest).
- `receipts/` — JSON receipts written by `--out` runs; not auto-generated on every invocation.

## What changed in the 2026-12-18 fix round

ChatGPT's review (`results/chatgpt/row164-security-surface-inventory-review-2026-12-18.md`)
found three P1s against the first round's delivery (head `cffbefea`): (1) path-only keyword
discovery missed real money operations — fixed by the full-denominator + path/token + per-
operation discovery above; (2) the committed artifact couldn't pass its own HEAD/tree contract
and read discovery/citations from the mutable working tree instead of the pinned commit — fixed
by the subject-commit-vs-tool-revision split above; (3) a `COVERED` claim could pass on an empty
handler with no real enforcement — fixed by the guard-call-in-scope proof above. The fix round
also corrected evidence wording on 6 existing rows (`RENTAL-VENDOR-BILLS-POST`/`-ID-PATCH`,
`RENTAL-VENDOR-PAYMENTS-POST`/`-ID-PATCH`, `RENTAL-TRANSFERS-POST`,
`RENTAL-TENANT-PAYMENTS-CORRECT-POST`) that said "no step-up check" for routes that actually wire
`requireSecurityAssurance` indirectly through `teamAuthorization.buildSecurityContext` —
correctly WIRED, but inactive because `securityPolicy.ACTIVATION_CONFIG.enabled` is `false` at
this source pin — and corrected `RENTAL-VENDOR-BILLS-ID-PATCH`'s audit evidence, which had cited
a bare "audit token hit" for an amount-edit operation that the audit table (`rental_void_audits`)
does not actually cover (it only records void/unvoid actions).

The subject commit stayed pinned at `51ae8e703590eed5c18623a996bd67465cff0d34` (the pin from
before the tool even existed) rather than moving to a new self-referential pin: this fix round's
commit touches only `tools/security-surface-inventory/`, never `src/app/api/**`, so the pinned
subject's route/auth source is provably unchanged and the current-checkout-consistency check
passes with zero relevant-path drift.

## What changed in the fix-round-2 pass

ChatGPT's re-review of the first fix round
(`results/chatgpt/row164-security-surface-inventory-fixround1-rereview-2026-12-18.md`) found the
first round's three P1s resolved, but left one P1 open: "keyword-boundary completeness" — the
path/token keyword scan can only ever find a mutation that NAMES itself with a money word, so 302
of 466 route files sat outside every coverage requirement with no reviewed disposition, and
discovery never looked past route files at all, so a directly-callable Postgres RPC was invisible
regardless of its name. This pass added the two naming-independent scans described in "Keyword-
boundary completeness" above (`hasMutationSignal`/`checkMutationCoverage` for route files;
`lib/discoverRpc.mjs`/`checkRpcCoverage`/`rpc-registry.json` for directly-callable RPCs), classified
every file/function either scan newly required as `UNKNOWN` (92 route files → 95 rows; 41 RPC
functions), relaxed `checkDiscoveryCoverage`'s reverse check to allow a mutation-flagged file's
row, and added the two negative fixtures the re-review named by number: a neutral-path, neutral-
name route that performs a repository write with no registry row (must fail until classified or
excluded with reviewed rationale), and a directly-callable relevant RPC omitted from
`rpc-registry.json` (must fail the same way) — see `__tests__/check.test.mjs`.

The subject commit stayed pinned at `51ae8e703590eed5c18623a996bd67465cff0d34` for the same
reason as the first fix round: this pass touches only `tools/security-surface-inventory/`
(`registry.json`, the new `rpc-registry.json`, `lib/discover.mjs`, the new `lib/discoverRpc.mjs`,
`lib/validate.mjs`, `check.mjs`, this README, and the test suite) — never `src/app/api/**` or
`supabase/migrations/**` — so the pinned subject's source is provably unchanged and
current-checkout-consistency passes with zero relevant-path drift (the check now also covers
`migrationsRoot`, since a directly-callable RPC can live only there).

## What changed in the fix-round-3 pass

ChatGPT's re-review of fix-round-2
(`results/chatgpt/row164-security-surface-inventory-fixround2-review-2026-12-19.md`) found three
further P1 completeness seams, all fixed in this pass — see the detailed writeups in "Keyword-
boundary completeness" above for each:

1. **Mutation fallback not conservative enough.** `hasMutationSignal`'s fixed call-name list missed
   `src/app/api/property-valuations/route.js`'s `application.remove(...)` /
   `.recordManual(...)` / `.importSpreadsheetRows(...)` — real financial-record writes with no
   registry row. Fixed by `hasStateChangingHttpMethod` (any exported HTTP method other than `GET`
   presumed state-changing) replacing `mutationSignal` as the actual gate; `mutationSignal` is now
   triage-only. 141 more route files (141 rows) added as `UNKNOWN`.
2. **Direct RPC entry points removed when a route also calls them.** `requiresDisposition` no
   longer subtracts a function just because a classified route's own `.rpc("name")` call surfaces
   it — a route's classification never establishes the RPC entry point's own authorization
   contract. 34 of the 60 new RPC rows this round were already GRANTed and already route-called.
3. **GRANT-only discovery undercounts callable functions.** `discoverSqlFunctions` now computes a
   conservative effective-reachability model per `anon`/`authenticated` role (last explicit
   GRANT/REVOKE action wins, in true source order, including this codebase's dynamic
   `do $$ ... foreach ... execute format(...)` grant/revoke grammar and `PUBLIC`-grant expansion)
   instead of a naive GRANT-only union with no REVOKE modeling. 26 of the 60 new RPC rows this
   round have no explicit grant or revoke naming `anon`/`authenticated` at all and are included
   solely because that privilege state is unresolved under this project's ambient Supabase
   default-privilege configuration — never excluded.

101 total directly-callable-or-unresolved RPC functions now require disposition (up from 41); 442
total route rows (up from 301). All new rows classified `UNKNOWN`. Negative controls added per the
re-review's own wording: a `property-valuations`-derived counterexample fixture (NOT verbatim from
the real pinned-subject source, despite that claim appearing in this round's own request/report/
README/test comments at the time — see "What changed in the fix-round-4 pass" below for the
correction) plus a second, distinct neutral custom-repository-method write; an
authenticated-granted RPC called by a classified route but omitted from `rpc-registry.json`; and
the effective-reachability matrix (no explicit grant/revoke, `PUBLIC`/default grant, explicit role
revoke, quoted/multi-role grants, the dynamic grant/revoke grammar, and the route-called case) —
see `__tests__/check.test.mjs`.

The subject commit stayed pinned at `51ae8e703590eed5c18623a996bd67465cff0d34` for the same reason
as both prior fix rounds: this pass touches only `tools/security-surface-inventory/` — never
`src/app/api/**` or `supabase/migrations/**` — so the pinned subject's source is provably unchanged
and current-checkout-consistency passes with zero relevant-path drift.

## What changed in the fix-round-4 pass

ChatGPT's re-review of fix-round-3
(`results/chatgpt/row164-security-surface-inventory-fixround3-review-2026-12-19.md`) found two
further P1s plus an evidence-fidelity defect, all fixed in this pass:

1. **GET-only is not proof of read-only.** See "GET-only is not proof of read-only (fix-round-4)"
   above. `allRouteFiles` (the full, unconditional route-file denominator) now gates
   `checkDiscoveryCoverage`, closing the exact `cost-rollup`/`computeAndPersistCpm` gap the
   re-review proved with a failing-first negative control against the real pinned source: the
   omission passed with zero errors under the fix-round-3 wiring and fails under this one, with an
   explicit `UNKNOWN` row passing again. 69 more route files added as `UNKNOWN` rows (511 total,
   up from 442) — the remaining files that were outside every prior coverage requirement; all 69
   are GET-only and none needed discriminant-splitting.
2. **RPC exclusion conflated distinct privilege sources and function identities.** See the
   "Directly-callable relevant RPC entry points" fix-round-4 writeup above for all three defects
   (PUBLIC/direct-role conflation, bare-name lifecycle reuse, the compact-syntax regex gap) and why
   this pass took the "bounded inclusion option" — dropping privilege-state exclusion from
   `requiresDisposition` entirely — rather than building the fully sound, signature/lifecycle-aware
   model the alternative would have required. 29 more RPC rows added as `UNKNOWN` (130 total, up
   from 101) — every function the prior round's exclusion rule had wrongly ruled out, including the
   exact `record_owner_disbursement` PUBLIC-grant/direct-revoke false-pass the re-review proved
   with a failing-first negative control (empty `requiresDisposition` under fix-round-3's wiring;
   includes the function, with the correct non-"revoked" `effectiveState`, under this one).
3. **Evidence-fidelity correction.** Fix-round-3's request/build-report/README/test comments
   claimed the `property-valuations` negative fixture (`__tests__/check.test.mjs`) was installed
   "verbatim" from the real pinned-subject source and that a pinned-blob-hash verification proved
   it. That claim was false: the test literal is 2,627 characters against the real pinned source's
   4,576 (blob `cdcfa9f177a1494a0ee22de4cd5fad2fb6b46d4f`) — real error handling, validation
   branches, and helper calls were replaced/dropped for readability. The causally relevant
   conclusion was never wrong (the real source, scanned with the real keyword list, independently
   reproduces `mutationSignal:false`/`sensitive:false`/methods `GET`/`POST`/`DELETE`, and the
   registry cites it `UNKNOWN`) — only the "verbatim" claim about the fixture itself was. Fixed by
   adding a dedicated test that reads the REAL pinned bytes via git (`lib/git.mjs`'s
   `readTextAtCommit`/`readBlobAtCommit`, the same primitives `check.mjs` itself uses), asserts the
   fetched blob hash equals the pinned one, and independently re-derives the same discovery result
   from those real bytes — see `__tests__/check.test.mjs`. The pre-existing reduced fixture is kept
   (it is still useful, readable coverage of the same call-shape gap) but is no longer described as
   verbatim anywhere in this tree; the fix-round-3 "verbatim" wording is left uncorrected in the
   immutable `results/`/`commands/` filings from that round (and in this file's own fix-round-3
   section just above, left as an honest record of what was claimed at the time) — only the live
   tool tree (README, test comments) was fixed, per this round's own correction requirement.

All three negative controls were proven failing-first: each reproduces the wrong (pre-fix-round-4)
result against the unmodified fix-round-3 code/fixture, then the corrected result against the
fix-round-4 code — see `results/claude/row164-security-surface-inventory-fixround4-dec19.md` in
`forge-ai-drop` for the exact before/after runs.

The subject commit stayed pinned at `51ae8e703590eed5c18623a996bd67465cff0d34` for the same reason
as every prior fix round: this pass touches only `tools/security-surface-inventory/` — never
`src/app/api/**` or `supabase/migrations/**` — so the pinned subject's source is provably unchanged
and current-checkout-consistency passes with zero relevant-path drift.

## Re-running after the tree changes

This is a point-in-time, manually-invoked inventory, not a CI gate. When `src/app/api` changes:

1. Run `node tools/security-surface-inventory/check.mjs`. If it fails on an unclassified
   addition/operation, that's expected — it means discovery found something new.
2. Classify any newly discovered operation the same way the existing rows are classified (open
   the file, look for `requireSecurityAssurance`/AAL2 checks, ownership scoping, audit/
   notification evidence), add a row, and recompute its `fileBlob` via
   `git rev-parse <commit>:<path>`. If you cannot examine it yet, add it as `UNKNOWN` — never
   omit it or guess.
3. Re-pin `registry.json`'s `pinnedAt` to the commit whose source you actually read
   (`git rev-parse <commit>` / `git rev-parse <commit>^{tree}`) — this does not have to be the
   same commit as the one delivering this tool change, as long as the current-checkout-
   consistency check finds zero drift on relevant paths between them.
4. Re-run the checker; it should pass before this registry is trusted again.
