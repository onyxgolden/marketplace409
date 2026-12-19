# Security surface inventory — money-action step-up coverage

Repo-local, manually invoked, **read-only** inventory of the money-adjacent API route
surface and whether each action currently enforces a fresh-ceremony step-up (AAL2) before it
runs. Built for row 164 / `FORGE-P-20261210-CHATGPT-MONEY-ACTION-STEPUP-INVENTORY` (see
`AGENT-PROPOSALS.md` in `forge-ai-drop`, and Muse's 2026-12-11 conditions in that row's tail).

This tool **never** changes auth policy, sessions, bank data, migrations, schedulers, hooks,
queues, deployments, or production. It only reads the repository tree and `registry.json`, and
optionally writes a JSON receipt file when `--out` is given.

## Run it

```
npm run security:surface-inventory
# or, to also write a receipt file:
node tools/security-surface-inventory/check.mjs --out tools/security-surface-inventory/receipts/<name>.json
```

Exit code is `0` only when every fail-closed rule below passes. A non-zero exit means **do not
trust this registry** until the listed `errors[]` are resolved — re-run discovery, update the
rows that drifted, and re-pin `registry.json`'s `pinnedAt` to the new `HEAD`/tree.

## What `registry.json` is

A reviewed, hand-classified registry of every money-adjacent route the discovery keyword scan
finds under `src/app/api` (see `discoveryKeywords` in `registry.json` — the same list
`lib/discover.mjs` uses at check time, so the two can never drift apart). Each row:

- `opId` — stable, unique operation id.
- `file` + `fileBlob` — the route file and its git blob hash **at the pinned HEAD**. The
  checker recomputes the live blob for `file` and fails closed if it no longer matches (the file
  changed since classification — re-review required) or no longer exists (renamed/deleted route).
- `methods` / `mutatingMethods` — HTTP methods the file exports, and which of those mutate state.
- `category` — one of `PAYOUT_BANK`, `AUTOPAY_BANK`, `REFUND`, `EXTERNAL_PAYMENT`,
  `VENDOR_PAYMENT`, `PAYMENT_CORRECTION`, `OTHER`, `NOT_MONEY`, `PERMISSION`, `SYSTEM_TRIGGER`,
  `READ_ONLY`.
- `actorCohort` — who can call it (owner, co-owner, tenant, borrower, public/unauthenticated,
  system/shared-secret, Stripe provider webhook, …).
- `mutationTarget` — the table/RPC it writes and what that write means.
- `ownershipEvidence` / `stepUpEvidence` — `{ symbol, note }`; `symbol` is checked against the
  file's live text (an HTTP method name is checked as an `export async function X(` /
  `export const X =`; anything else is checked as a literal substring, e.g. an
  `body.operation === "..."` discriminator string).
- `auditEvidence` / `coolingOffEvidence` / `notificationEvidence` — `{ present, note }`.
- `providerCapabilityDependency` — `null`, or `{ capabilityId, note }` pointing into
  `capabilities.json`. A row classified `COVERED` that depends on a capability
  `capabilities.json` marks `supported: false` fails the checker closed — this is what stops a
  future row from claiming a revocation/step-up capability the locked SDK doesn't actually have.
- `classification` — **`COVERED` / `UNPROVED` / `NOT_APPLICABLE` / `UNKNOWN`**, per Muse's
  2026-12-11 conditions:
  - `UNPROVED` = examined, no step-up enforcement found in the cited code.
  - `UNKNOWN` = could not be examined at all (never silently collapsed into `UNPROVED` or
    `COVERED`).
  - `NOT_APPLICABLE` = examined and determined not to be a money-moving action under this
    inventory's categories (read-only, system/webhook-triggered with no user session to step up,
    permission/entitlement revocation, preview/dry-run with no persistence, directory data with
    no bank/fund field, etc.) — every `NOT_APPLICABLE` row's `classificationReason` names which of
    those it is and the evidence for that call.
  - `COVERED` = examined, step-up enforcement is present and cited, and any provider-capability
    dependency it relies on is itself supported.
- `classificationReason` — one sentence, human-readable.

This inventory is **evidence, not authorization**: a `COVERED` row never means a slice of
row 161's per-route security review can be skipped, and nothing here changes auth policy. See
Muse's three 2026-12-11 conditions in `AGENT-PROPOSALS.md` row 164.

## Fail-closed rules the checker enforces

1. **Malformed rows** — schema/required-field validation runs first; any failure here stops the
   run before anything else executes.
2. **Duplicate IDs** — two rows sharing an `opId`.
3. **Stale HEAD/tree** — `registry.json`'s `pinnedAt.{head,tree}` no longer matches the live repo.
4. **Unclassified additions** — the live discovery scan (re-run against the current tree, using
   the same keyword list the registry declares) finds a route file with no registry row citing
   it, or a registry row citing a file the live scan no longer finds.
5. **Missing cited files/symbols, stale source citations, renamed/deleted routes** — a cited
   file doesn't exist, its current blob no longer matches the row's pinned `fileBlob`, or a cited
   symbol/operation-literal is no longer present in the file's text.
6. **Unsupported provider capability** — a `COVERED` row depending on a capability
   `capabilities.json` marks unsupported.
7. **Concurrent movement** — `HEAD` changed between the start and the end of the run.

Every one of these is proven in `__tests__/check.test.mjs` by first breaking it on a fixture
(asserting the checker actually fails) and then correcting the same fixture (asserting it then
passes) — fixture-fidelity, not just a happy-path test.

## Layout

- `check.mjs` — the CLI. `runCheck({ repoRoot, exec })` is also exported for tests/automation;
  `exec` is an injectable git command runner (see `lib/git.mjs`), so nothing here needs a real
  git checkout to be tested.
- `lib/discover.mjs` — deterministic route-file discovery (shared between the checker and
  whoever re-generates `registry.json` by hand when the tree changes).
- `lib/git.mjs` — thin, injectable wrapper around `git rev-parse HEAD` / `HEAD^{tree}` /
  `HEAD:<path>`.
- `lib/validate.mjs` — the pure fail-closed rules themselves (no I/O beyond what's passed in).
- `registry.json` — the reviewed registry (see above).
- `capabilities.json` — the provider/SDK capability manifest `COVERED` rows are checked against.
- `__tests__/check.test.mjs` — fixture-fidelity tests (vitest).
- `receipts/` — JSON receipts written by `--out` runs; not auto-generated on every invocation.

## Re-running after the tree changes

This is a point-in-time, manually-invoked inventory, not a CI gate. When `src/app/api` changes:

1. Run `node tools/security-surface-inventory/check.mjs`. If it fails on stale HEAD/tree or
   unclassified additions, that's expected — it means discovery found something new.
2. Classify any newly discovered route the same way the existing rows are classified (open the
   file, look for `requireSecurityAssurance`/AAL2 checks, ownership scoping, audit/notification
   evidence), add a row, and recompute its `fileBlob` via `git rev-parse HEAD:<path>`.
3. Re-pin `registry.json`'s `pinnedAt` to the new `HEAD`/tree (`git rev-parse HEAD` /
   `git rev-parse HEAD^{tree}`).
4. Re-run the checker; it should pass before this registry is trusted again.
