#!/usr/bin/env node
// Manually-invoked, read-only checker for the money-action step-up coverage
// inventory (row164 / FORGE-P-20261210-CHATGPT-MONEY-ACTION-STEPUP-INVENTORY).
//
// Run from the repo root: `node tools/security-surface-inventory/check.mjs`
//
// This script NEVER writes to the database, auth policy, sessions, bank
// data, migrations, schedulers, hooks, queues, or deployments. It reads git
// objects and registry.json, and optionally writes a JSON receipt file when
// --out is given. Exits 0 only when every fail-closed rule passes.
//
// SUBJECT vs TOOL REVISION (see lib/git.mjs header for the full explanation):
// every byte this checker classifies — route source, auth source — is read
// from the registry's pinned `pinnedAt.head` commit via git objects, never
// from the live working tree. The live, currently-checked-out commit (the
// "tool/delivery" HEAD, which may be a descendant of the pinned subject —
// e.g. a fix round that only touches this tool directory) is a SEPARATE
// thing, reported honestly in the receipt, and is where the dirty-tree /
// concurrent-movement / current-checkout-drift checks apply.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { discoverRouteSurface, listRouteFiles } from "./lib/discover.mjs";
import { discoverDirectRpcSurface } from "./lib/discoverRpc.mjs";
import {
  defaultGitExec,
  readHead,
  readTreeAt,
  commitExists,
  listFilesAtCommit,
  readTextAtCommit,
  readBlobAtCommit,
  workingTreeStatus,
  diffPaths,
} from "./lib/git.mjs";
import {
  validateSchema,
  validateCapabilitiesManifest,
  validateRpcRegistry,
  checkDuplicateOpIds,
  checkDuplicateRpcIds,
  checkCitationsAndBlobs,
  checkDiscoveryCoverage,
  checkMutationCoverage,
  checkOperationCoverage,
  checkCapabilities,
  checkCoveredEnforcement,
  checkRpcCoverage,
  checkRpcCitationsAndBlobs,
  checkPinSelfConsistency,
  checkCurrentCheckoutConsistency,
  checkConcurrentMovement,
  buildVerdictCore,
} from "./lib/validate.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function runCheck({ repoRoot, exec = defaultGitExec, now = () => new Date().toISOString() } = {}) {
  const toolRoot = path.join(repoRoot, "tools/security-surface-inventory");
  const registry = JSON.parse(readFileSync(path.join(toolRoot, "registry.json"), "utf8"));
  const capabilitiesManifest = JSON.parse(readFileSync(path.join(toolRoot, "capabilities.json"), "utf8"));
  const rpcRegistry = JSON.parse(readFileSync(path.join(toolRoot, "rpc-registry.json"), "utf8"));

  const errors = [];

  // 1. Malformed rows / schema / capability-manifest shape, before anything else.
  errors.push(...validateSchema(registry));
  errors.push(...validateCapabilitiesManifest(capabilitiesManifest));
  errors.push(...validateRpcRegistry(rpcRegistry));
  if (errors.length > 0) {
    return { ...buildVerdictCore({ registry, rpcRegistry, errors }), generatedAt: now() };
  }

  // 2. Duplicate IDs.
  errors.push(...checkDuplicateOpIds(registry.rows));
  errors.push(...checkDuplicateRpcIds(rpcRegistry.rows));

  // 3. Pin repo state at the START of the run (concurrent-movement guard on
  //    the TOOL/delivery HEAD — not the pinned subject, which never moves).
  const toolRevisionHeadAtStart = readHead({ cwd: repoRoot, exec });

  // 4. The registry's pin must be internally consistent and the subject
  //    commit must actually be readable — computed from git, never trusted
  //    from the registry's own text.
  const subjectHead = registry.pinnedAt?.head;
  const subjectExists = commitExists({ cwd: repoRoot, exec, commit: subjectHead });
  const subjectTreeAtPin = subjectExists ? readTreeAt({ cwd: repoRoot, exec, commit: subjectHead }) : null;
  errors.push(...checkPinSelfConsistency({ registry, subjectCommitExists: subjectExists, subjectTreeAtPin }));
  if (!subjectExists) {
    // Nothing below can be read at an unreadable subject — fail closed now
    // rather than throwing partway through discovery.
    const headAtEnd = readHead({ cwd: repoRoot, exec });
    errors.push(...checkConcurrentMovement({ headAtStart: toolRevisionHeadAtStart, headAtEnd }));
    return {
      ...buildVerdictCore({ registry, rpcRegistry, errors }),
      subjectHead,
      toolRevisionHead: toolRevisionHeadAtStart,
      generatedAt: now(),
    };
  }

  const apiRoot = registry.apiRoot ?? "src/app/api";
  const migrationsRoot = registry.migrationsRoot ?? "supabase/migrations";

  // 5. Discovery, read entirely from the pinned subject commit's git
  //    objects — never the live filesystem. An unreadable subtree throws
  //    here (lib/git.mjs's listFilesAtCommit never silently skips), which
  //    surfaces as a thrown error from runCheck rather than a false PASS;
  //    that is deliberate fail-closed behavior for incomplete discovery.
  const listFilesAtSubject = (root) => listFilesAtCommit({ cwd: repoRoot, exec, commit: subjectHead, root });
  const readTextAtSubject = (relFile) => readTextAtCommit({ cwd: repoRoot, exec, commit: subjectHead, relFile });
  const readBlobAtSubject = (relFile) => readBlobAtCommit({ cwd: repoRoot, exec, commit: subjectHead, relFile });

  const surface = discoverRouteSurface({
    listFiles: listFilesAtSubject,
    readText: readTextAtSubject,
    apiRoot,
    keywords: registry.discoveryKeywords,
  });
  // row164 fix-round-4 (2026-12-19 re-re-review) P1: wire the FULL,
  // unconditional route-file denominator here, not just the keyword-
  // sensitive subset — a GET-only route with no keyword/mutation/state-
  // changing signal on its own text can still write through an imported
  // helper (the cost-rollup/computeAndPersistCpm class). Every discovered
  // route file now requires an explicit registry row; UNKNOWN is always
  // acceptable, a silent omission never is. See lib/discover.mjs's
  // `allRouteFiles` and lib/validate.mjs's `checkDiscoveryCoverage`
  // docstrings.
  errors.push(
    ...checkDiscoveryCoverage({
      rows: registry.rows,
      discovered: surface.allRouteFiles,
      allowed: surface.allRouteFiles,
    })
  );
  errors.push(...checkMutationCoverage({ rows: registry.rows, unreviewedMutatingFiles: surface.unreviewedMutatingFiles }));
  errors.push(...checkOperationCoverage({ rows: registry.rows, fileOperations: surface.files }));

  // 5b. Directly-callable relevant RPC entry points — the part of
  //     discovery that is not a route file at all (see lib/discoverRpc.mjs).
  const allRouteFiles = listRouteFiles({ listFiles: listFilesAtSubject, apiRoot });
  const rpcSurface = discoverDirectRpcSurface({
    listFiles: listFilesAtSubject,
    readText: readTextAtSubject,
    migrationsRoot,
    routeFiles: allRouteFiles,
    keywords: registry.discoveryKeywords,
  });
  errors.push(...checkRpcCoverage({ rpcRows: rpcRegistry.rows, requiresDisposition: rpcSurface.requiresDisposition }));
  errors.push(...checkRpcCitationsAndBlobs({ rpcRows: rpcRegistry.rows, readBlob: readBlobAtSubject, readText: readTextAtSubject }));

  // 6. Missing cited files/symbols, stale source citations, renamed/deleted
  //    routes — all read from the subject commit.
  errors.push(
    ...checkCitationsAndBlobs({
      rows: registry.rows,
      readBlob: readBlobAtSubject,
      readText: readTextAtSubject,
    })
  );

  // 7. COVERED-specific checks: unsupported/untied provider capability, and
  //    the guard-call-is-actually-in-scope citation-integrity proof.
  errors.push(...checkCapabilities({ rows: registry.rows, capabilities: capabilitiesManifest.capabilities }));
  errors.push(...checkCoveredEnforcement({ rows: registry.rows, readText: readTextAtSubject }));

  // 8. Current-checkout consistency: dirty tree, or (when the live
  //    tool/delivery HEAD differs from the pinned subject) drift on any
  //    relevant path between the two.
  const toolRevisionHead = readHead({ cwd: repoRoot, exec });
  const status = workingTreeStatus({ cwd: repoRoot, exec });
  const relevantPaths = [
    apiRoot,
    migrationsRoot,
    ...Object.values(capabilitiesManifest.capabilities ?? {})
      .map((c) => c?.sourceFile)
      .filter((f) => typeof f === "string" && f.trim() !== ""),
  ];
  const relevantPathDiff =
    subjectHead === toolRevisionHead
      ? []
      : diffPaths({ cwd: repoRoot, exec, fromCommit: subjectHead, toCommit: toolRevisionHead, paths: relevantPaths });
  errors.push(
    ...checkCurrentCheckoutConsistency({
      subjectHead,
      toolRevisionHead,
      workingTreeStatus: status,
      relevantPathDiff,
    })
  );

  // 9. Concurrent movement — did the tool/delivery HEAD change while this ran?
  const toolRevisionHeadAtEnd = readHead({ cwd: repoRoot, exec });
  errors.push(...checkConcurrentMovement({ headAtStart: toolRevisionHeadAtStart, headAtEnd: toolRevisionHeadAtEnd }));

  return {
    ...buildVerdictCore({ registry, rpcRegistry, errors }),
    subjectHead,
    subjectTree: subjectTreeAtPin,
    toolRevisionHead: toolRevisionHeadAtEnd,
    totalRouteFilesAtSubject: surface.totalRouteFiles,
    sensitiveRouteFileCount: surface.sensitiveFiles.length,
    unreviewedMutatingFileCount: surface.unreviewedMutatingFiles.length,
    totalSqlFunctionsAtSubject: rpcSurface.totalFunctions,
    directRpcRequiringDispositionCount: rpcSurface.requiresDisposition.length,
    generatedAt: now(),
  };
}

function main() {
  const repoRoot = path.resolve(__dirname, "../..");
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const outPath = outIdx !== -1 ? args[outIdx + 1] : null;

  const receipt = runCheck({ repoRoot });

  if (outPath) {
    mkdirSync(path.dirname(path.resolve(repoRoot, outPath)), { recursive: true });
    writeFileSync(path.resolve(repoRoot, outPath), JSON.stringify(receipt, null, 2) + "\n", "utf8");
  }

  console.log(JSON.stringify(receipt, null, 2));
  if (!receipt.pass) {
    console.error(`\nFAIL — ${receipt.errors.length} fail-closed violation(s). See errors[] above.`);
    process.exit(1);
  }
  console.log(
    `\nPASS — ${receipt.totalRows} rows, subject ${receipt.subjectHead}, tool revision ${receipt.toolRevisionHead}.`
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
