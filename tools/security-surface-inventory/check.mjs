#!/usr/bin/env node
// Manually-invoked, read-only checker for the money-action step-up coverage
// inventory (row164 / FORGE-P-20261210-CHATGPT-MONEY-ACTION-STEPUP-INVENTORY).
//
// Run from the repo root: `node tools/security-surface-inventory/check.mjs`
//
// This script NEVER writes to the database, auth policy, sessions, bank
// data, migrations, schedulers, hooks, queues, or deployments. It reads the
// repo tree and registry.json, and optionally writes a JSON receipt file
// when --out is given. Exits 0 only when every fail-closed rule passes.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { discoverMoneyAdjacentRoutes } from "./lib/discover.mjs";
import { defaultGitExec, readHead, readTree, readBlobAtHead } from "./lib/git.mjs";
import {
  validateSchema,
  checkDuplicateOpIds,
  checkCitationsAndBlobs,
  checkDiscoveryCoverage,
  checkCapabilities,
  checkPinnedHead,
  checkConcurrentMovement,
  buildVerdictCore,
} from "./lib/validate.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function runCheck({ repoRoot, exec = defaultGitExec, now = () => new Date().toISOString() } = {}) {
  const toolRoot = path.join(repoRoot, "tools/security-surface-inventory");
  const registry = JSON.parse(readFileSync(path.join(toolRoot, "registry.json"), "utf8"));
  const capabilitiesManifest = JSON.parse(readFileSync(path.join(toolRoot, "capabilities.json"), "utf8"));

  const errors = [];

  // 1. Malformed rows / schema, before anything else.
  errors.push(...validateSchema(registry));
  if (errors.length > 0) {
    return { ...buildVerdictCore({ registry, errors }), generatedAt: now() };
  }

  // 2. Duplicate IDs.
  errors.push(...checkDuplicateOpIds(registry.rows));

  // 3. Pin repo state at the START of the run (concurrent-movement guard).
  const headAtStart = readHead({ cwd: repoRoot, exec });

  // 4. Stale HEAD/tree — the registry's own pin vs. what's actually checked out.
  const liveTree = readTree({ cwd: repoRoot, exec });
  errors.push(...checkPinnedHead({ registry, liveHead: headAtStart, liveTree }));

  // 5. Re-run discovery over the live tree; fail closed on unclassified additions
  //    or rows citing files outside the explicit discovery allowlist.
  const discovered = discoverMoneyAdjacentRoutes({
    repoRoot,
    keywords: registry.discoveryKeywords,
    apiRoot: path.join(repoRoot, registry.apiRoot ?? "src/app/api"),
  });
  errors.push(...checkDiscoveryCoverage({ rows: registry.rows, discovered }));

  // 6. Missing cited files/symbols, stale source citations, renamed/deleted routes.
  errors.push(
    ...checkCitationsAndBlobs({
      rows: registry.rows,
      repoRoot,
      readBlob: (relFile) => readBlobAtHead({ cwd: repoRoot, relFile, exec }),
      readText: (relFile) => readFileSync(path.join(repoRoot, relFile), "utf8"),
    })
  );

  // 7. Unsupported provider capability behind a COVERED claim.
  errors.push(...checkCapabilities({ rows: registry.rows, capabilities: capabilitiesManifest.capabilities }));

  // 8. Concurrent movement — did HEAD change while this ran?
  const headAtEnd = readHead({ cwd: repoRoot, exec });
  errors.push(...checkConcurrentMovement({ headAtStart, headAtEnd }));

  return {
    ...buildVerdictCore({ registry, errors }),
    headAtStart,
    headAtEnd,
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
  console.log(`\nPASS — ${receipt.totalRows} rows, head ${receipt.headAtStart}.`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
