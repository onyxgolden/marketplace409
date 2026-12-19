// Pure, injectable validation rules for the security-surface-inventory
// registry. Every rule returns a list of plain-English error strings (empty
// = passed). No rule here ever does I/O itself — every byte it reads is
// passed in by the caller (check.mjs, which reads git objects at the
// registry's pinned SUBJECT commit; or a fixture test, which reads neither
// fs nor git) — so a rule's behavior can never depend on anything this
// module did not receive as an argument.
import { sliceOperationRegion } from "./discover.mjs";

export const ALLOWED_CLASSIFICATIONS = Object.freeze([
  "COVERED",
  "UNPROVED",
  "NOT_APPLICABLE",
  "UNKNOWN",
]);

export const HTTP_METHOD_RE = /^(GET|POST|PUT|PATCH|DELETE)$/;

function isNonEmptyString(v) {
  return typeof v === "string" && v.trim().length > 0;
}

function evidenceShapeErrors(fieldName, evidence, opId) {
  const errors = [];
  if (evidence === null || typeof evidence !== "object" || Array.isArray(evidence)) {
    errors.push(`${opId}: ${fieldName} must be an object`);
    return errors;
  }
  if (!("note" in evidence) || !isNonEmptyString(evidence.note)) {
    errors.push(`${opId}: ${fieldName}.note must be a non-empty string`);
  }
  return errors;
}

/**
 * Schema + required-field validation. Catches malformed rows before anything
 * else runs. A `COVERED` row carries a strictly stronger shape requirement
 * than any other classification (see `stepUpEvidence.symbol`/`.guardSymbol`
 * below) — COVERED is a claim of actual enforcement, not just an examined
 * absence of it, so it is the one classification this function cannot take
 * on the registry author's word alone.
 */
export function validateSchema(registry) {
  const errors = [];
  if (!registry || typeof registry !== "object") {
    return ["registry must be an object"];
  }
  if (!registry.pinnedAt || !isNonEmptyString(registry.pinnedAt.head) || !isNonEmptyString(registry.pinnedAt.tree)) {
    errors.push("registry.pinnedAt.{head,tree} must be non-empty strings");
  }
  if (!Array.isArray(registry.rows)) {
    errors.push("registry.rows must be an array");
    return errors;
  }
  for (const row of registry.rows) {
    const opId = isNonEmptyString(row?.opId) ? row.opId : "<missing opId>";
    if (!isNonEmptyString(row?.opId)) errors.push(`row missing a non-empty opId (got ${JSON.stringify(row?.opId)})`);
    if (!isNonEmptyString(row?.file)) errors.push(`${opId}: file must be a non-empty string`);
    if (!isNonEmptyString(row?.fileBlob)) errors.push(`${opId}: fileBlob must be a non-empty string`);
    if (!Array.isArray(row?.methods) || row.methods.length === 0) errors.push(`${opId}: methods must be a non-empty array`);
    if (!Array.isArray(row?.mutatingMethods)) errors.push(`${opId}: mutatingMethods must be an array`);
    if (!isNonEmptyString(row?.category)) errors.push(`${opId}: category must be a non-empty string`);
    if (!isNonEmptyString(row?.actorCohort)) errors.push(`${opId}: actorCohort must be a non-empty string`);
    if (!isNonEmptyString(row?.mutationTarget)) errors.push(`${opId}: mutationTarget must be a non-empty string`);
    errors.push(...evidenceShapeErrors("ownershipEvidence", row?.ownershipEvidence, opId));
    errors.push(...evidenceShapeErrors("stepUpEvidence", row?.stepUpEvidence, opId));
    for (const f of ["auditEvidence", "coolingOffEvidence", "notificationEvidence"]) {
      const ev = row?.[f];
      if (!ev || typeof ev !== "object" || typeof ev.present !== "boolean" || !isNonEmptyString(ev.note)) {
        errors.push(`${opId}: ${f} must be { present: boolean, note: non-empty string }`);
      }
    }
    if (row?.providerCapabilityDependency !== null) {
      const pcd = row?.providerCapabilityDependency;
      if (!pcd || typeof pcd !== "object" || !isNonEmptyString(pcd.capabilityId) || !isNonEmptyString(pcd.note)) {
        errors.push(`${opId}: providerCapabilityDependency must be null or { capabilityId, note }`);
      }
    }
    if (!ALLOWED_CLASSIFICATIONS.includes(row?.classification)) {
      errors.push(`${opId}: classification must be one of ${ALLOWED_CLASSIFICATIONS.join(", ")} (got ${JSON.stringify(row?.classification)})`);
    }
    if (!isNonEmptyString(row?.classificationReason)) {
      errors.push(`${opId}: classificationReason must be a non-empty string`);
    }
    // Strict COVERED shape: a claim of actual enforcement must name BOTH the
    // operation it covers (stepUpEvidence.symbol — already required above by
    // evidenceShapeErrors only requiring .note; COVERED requires .symbol too)
    // AND the literal guard call expected to appear inside that operation's
    // own code (stepUpEvidence.guardSymbol). Without the second field, a
    // COVERED row could never be distinguished at the citation-integrity
    // layer from an UNPROVED row that just asserts "no step-up" in prose —
    // see checkCoveredEnforcement, which is the ONLY place that proves
    // guardSymbol is actually reachable from the cited operation.
    if (row?.classification === "COVERED") {
      if (!isNonEmptyString(row?.stepUpEvidence?.symbol)) {
        errors.push(`${opId}: classification is COVERED but stepUpEvidence.symbol is missing — a COVERED row must name the exact method/discriminant it covers`);
      }
      if (!isNonEmptyString(row?.stepUpEvidence?.guardSymbol)) {
        errors.push(`${opId}: classification is COVERED but stepUpEvidence.guardSymbol is missing — a COVERED row must name the literal enforcing call/identifier expected inside that operation's own code`);
      }
    }
  }
  return errors;
}

/**
 * Schema validation for `capabilities.json`. A capability marked
 * `supported: true` must be tied to an actual dependency and version — a
 * free-text note alone ("the SDK supports this") is not evidence a
 * COVERED row's capability dependency is real; it must name what, at what
 * pinned version, so a future dependency bump/downgrade is a visible diff
 * against this file instead of a silent invalidation of every COVERED row
 * that depends on it.
 */
export function validateCapabilitiesManifest(manifest) {
  const errors = [];
  const capabilities = manifest?.capabilities;
  if (!capabilities || typeof capabilities !== "object") {
    return ["capabilities.json: capabilities must be an object"];
  }
  for (const [id, entry] of Object.entries(capabilities)) {
    if (!entry || typeof entry !== "object" || typeof entry.supported !== "boolean") {
      errors.push(`capabilities.json: "${id}".supported must be a boolean`);
      continue;
    }
    if (entry.supported === true) {
      if (!isNonEmptyString(entry.dependency)) {
        errors.push(`capabilities.json: "${id}" is supported:true but has no non-empty "dependency" (the package/module this capability actually comes from)`);
      }
      if (!isNonEmptyString(entry.version)) {
        errors.push(`capabilities.json: "${id}" is supported:true but has no non-empty "version" (the pinned dependency version this was verified against)`);
      }
    }
  }
  return errors;
}

/** Fails closed on duplicate opIds — a duplicate could silently shadow a real row. */
export function checkDuplicateOpIds(rows) {
  const errors = [];
  const seen = new Map();
  for (const row of rows) {
    if (!isNonEmptyString(row?.opId)) continue;
    if (seen.has(row.opId)) {
      errors.push(`duplicate opId "${row.opId}" (rows for ${seen.get(row.opId)} and ${row.file})`);
    } else {
      seen.set(row.opId, row.file);
    }
  }
  return errors;
}

function symbolExistsInText(symbol, text) {
  if (HTTP_METHOD_RE.test(symbol)) {
    return (
      text.includes(`export async function ${symbol}(`) ||
      text.includes(`export async function ${symbol} (`) ||
      text.includes(`export function ${symbol}(`) ||
      text.includes(`export function ${symbol} (`) ||
      new RegExp(`export\\s+const\\s+${symbol}\\s*=`).test(text)
    );
  }
  return text.includes(symbol);
}

/**
 * Fails closed on: the cited file missing entirely at the pinned subject
 * commit (renamed/deleted route), the file's blob there not matching the
 * row's pinned `fileBlob` (stale source citation — content changed since
 * classification, re-review required), or a cited symbol/operation literal
 * not present in the file's text AT THAT COMMIT.
 *
 * `readBlob(relFile)` and `readText(relFile)` are injected (git-object
 * reads at the subject commit in production; in-memory fakes in fixtures)
 * so this rule never depends on what happens to be on disk right now.
 */
export function checkCitationsAndBlobs({ rows, readBlob, readText }) {
  const errors = [];
  for (const row of rows) {
    const opId = row?.opId ?? "<unknown>";
    let liveBlob;
    try {
      liveBlob = readBlob(row.file);
    } catch (error) {
      errors.push(`${opId}: cited file "${row.file}" is not readable at the pinned subject commit (renamed, deleted, or unreadable: ${error.message})`);
      continue;
    }
    if (liveBlob !== row.fileBlob) {
      errors.push(
        `${opId}: stale source citation — "${row.file}" blob changed (pinned ${row.fileBlob}, subject commit has ${liveBlob}); re-review before trusting this row`
      );
      continue;
    }
    let text;
    try {
      text = readText(row.file);
    } catch (error) {
      errors.push(`${opId}: could not read text for "${row.file}" at the pinned subject commit (${error.message})`);
      continue;
    }
    for (const evidenceField of ["ownershipEvidence", "stepUpEvidence"]) {
      const symbol = row[evidenceField]?.symbol;
      if (!symbol) continue;
      if (!symbolExistsInText(symbol, text)) {
        errors.push(`${opId}: ${evidenceField} cites symbol "${symbol}" which is not present in "${row.file}"`);
      }
    }
  }
  return errors;
}

/**
 * Fails closed on unclassified additions (a SENSITIVE discovered route file
 * — its path, or one of its source tokens, matches a discovery keyword —
 * with no registry row citing it) and on registry rows for files the live
 * discovery scan no longer finds among the sensitive set (handled primarily by
 * checkCitationsAndBlobs, but a file that still exists while having fallen
 * out of the sensitive set is also an error here, since the registry would
 * then be citing a file outside the explicit discovery allowlist).
 *
 * Non-sensitive files are NOT required to have a row: `discovered` here is
 * `discoverRouteSurface(...).sensitiveFiles`, not the full route-file
 * denominator — see README for why that split is the reviewed, reproducible
 * inclusion/exclusion rationale (and `totalRouteFiles` in the receipt for
 * the honest denominator count).
 */
export function checkDiscoveryCoverage({ rows, discovered }) {
  const errors = [];
  const discoveredSet = new Set(discovered);
  const registryFiles = new Set(rows.map((r) => r.file));
  for (const file of discovered) {
    if (!registryFiles.has(file)) {
      errors.push(`unclassified addition — discovery found "${file}" with no registry row citing it`);
    }
  }
  for (const file of registryFiles) {
    if (!discoveredSet.has(file)) {
      errors.push(`registry row cites "${file}", which the live discovery scan no longer finds in the sensitive set (outside the explicit discovery allowlist)`);
    }
  }
  return errors;
}

/**
 * Fails closed when a sensitive route file exports an HTTP method, or
 * contains a body-discriminant branch (`operation === "..."`), that no
 * registry row for that file accounts for — "an operation inside a matched
 * route is unclassified" (row164 P1-1, the `rental/stripe-account` GET
 * status-sync-vs-POST-destination-change gap). A file's operations are
 * covered by the UNION, across every registry row citing that file, of:
 * the row's `methods` array, and any evidence `symbol` (an HTTP method name
 * is folded into the method set; anything else is treated as a
 * discriminant).
 */
export function checkOperationCoverage({ rows, fileOperations }) {
  const errors = [];
  const rowsByFile = new Map();
  for (const row of rows) {
    if (!rowsByFile.has(row.file)) rowsByFile.set(row.file, []);
    rowsByFile.get(row.file).push(row);
  }
  for (const { file, httpMethods, operationDiscriminants } of fileOperations) {
    const fileRows = rowsByFile.get(file);
    if (!fileRows || fileRows.length === 0) continue; // an unclassified FILE is checkDiscoveryCoverage's job.
    const citedMethods = new Set();
    const citedDiscriminants = new Set();
    for (const row of fileRows) {
      for (const m of row.methods ?? []) citedMethods.add(m);
      for (const ev of [row.ownershipEvidence, row.stepUpEvidence]) {
        const symbol = ev?.symbol;
        if (!symbol) continue;
        if (HTTP_METHOD_RE.test(symbol)) citedMethods.add(symbol);
        else citedDiscriminants.add(symbol);
      }
    }
    for (const method of httpMethods ?? []) {
      if (!citedMethods.has(method)) {
        errors.push(`${file}: exported HTTP method "${method}" is not cited by any registry row's methods/evidence for this file — operation inside a matched route is unclassified`);
      }
    }
    for (const discriminant of operationDiscriminants ?? []) {
      if (!citedDiscriminants.has(discriminant) && !citedMethods.has(discriminant)) {
        errors.push(`${file}: operation discriminant "${discriminant}" is not cited by any registry row's evidence symbol for this file — operation inside a matched route is unclassified`);
      }
    }
  }
  return errors;
}

/**
 * Fails closed when a COVERED row depends on a provider capability the
 * capability manifest does not mark supported, references an unknown
 * capability id, or references a capability missing the
 * dependency/version tie required by `validateCapabilitiesManifest`.
 */
export function checkCapabilities({ rows, capabilities }) {
  const errors = [];
  for (const row of rows) {
    const pcd = row.providerCapabilityDependency;
    if (!pcd) continue;
    const entry = capabilities?.[pcd.capabilityId];
    if (!entry) {
      errors.push(`${row.opId}: providerCapabilityDependency references unknown capability "${pcd.capabilityId}"`);
      continue;
    }
    if (row.classification !== "COVERED") continue;
    if (entry.supported !== true) {
      errors.push(
        `${row.opId}: classified COVERED but depends on capability "${pcd.capabilityId}" which capabilities.json marks unsupported (${entry.note ?? "no note"})`
      );
      continue;
    }
    if (!isNonEmptyString(entry.dependency) || !isNonEmptyString(entry.version)) {
      errors.push(
        `${row.opId}: classified COVERED and depends on capability "${pcd.capabilityId}", but that capability is not tied to an actual dependency+version in capabilities.json`
      );
    }
  }
  return errors;
}

/**
 * Fails closed when a COVERED row's cited guard call is not actually
 * reachable from the operation it claims to cover. This is the mechanical
 * citation-integrity half of row164 P1-3: it proves `guardSymbol` is a
 * substring of the TEXTUAL REGION covering `stepUpEvidence.symbol` (see
 * `sliceOperationRegion` — a heuristic text-boundary slice, not an AST scope
 * analysis). It does NOT prove the guard call actually enforces anything at
 * runtime; that is still the human classification half, recorded in
 * `classificationReason` and re-reviewed by a second party. A row whose
 * guard call exists elsewhere in the file (a different handler, a comment, a
 * sibling discriminant branch) but not inside the cited operation's own
 * region fails here — this is the fixture-fidelity fix for the empty
 * `export async function POST() {}` fake-COVERED fixture row164's first
 * review round caught.
 */
export function checkCoveredEnforcement({ rows, readText }) {
  const errors = [];
  for (const row of rows) {
    if (row.classification !== "COVERED") continue;
    const opId = row.opId ?? "<unknown>";
    const symbol = row.stepUpEvidence?.symbol;
    const guardSymbol = row.stepUpEvidence?.guardSymbol;
    if (!symbol || !guardSymbol) continue; // reported by validateSchema already.
    let text;
    try {
      text = readText(row.file);
    } catch (error) {
      errors.push(`${opId}: could not read "${row.file}" to verify COVERED enforcement scope (${error.message})`);
      continue;
    }
    const region = sliceOperationRegion(text, symbol);
    if (region === null) {
      errors.push(`${opId}: COVERED but operation "${symbol}" could not be located in "${row.file}" to verify the guard call's scope`);
      continue;
    }
    if (!region.includes(guardSymbol)) {
      errors.push(
        `${opId}: COVERED but guard call "${guardSymbol}" does not appear within operation "${symbol}"'s own code in "${row.file}" — it may exist elsewhere in the file, which is not enforcement of this operation`
      );
    }
  }
  return errors;
}

/**
 * Fails closed when the registry's pin is internally inconsistent — its
 * declared `pinnedAt.tree` does not match the ACTUAL tree of its own
 * `pinnedAt.head` commit (both computed from git, never trusted from the
 * registry's own text) — or when that subject commit is not a real,
 * readable commit object at all. This replaces the old "pin vs. live HEAD"
 * rule: the subject commit a registry cites is a specific, immutable
 * historical commit, not necessarily whatever is checked out right now —
 * see `checkCurrentCheckoutConsistency` for the rule that DOES compare
 * against the live checkout.
 */
export function checkPinSelfConsistency({ registry, subjectCommitExists, subjectTreeAtPin }) {
  const errors = [];
  if (!subjectCommitExists) {
    errors.push(`unreadable subject commit — registry.pinnedAt.head "${registry.pinnedAt?.head}" is not a readable commit in this repository`);
    return errors;
  }
  if (registry.pinnedAt.tree !== subjectTreeAtPin) {
    errors.push(
      `inconsistent pin — registry.pinnedAt.tree "${registry.pinnedAt.tree}" does not match the actual tree of pinnedAt.head "${registry.pinnedAt.head}" ("${subjectTreeAtPin}")`
    );
  }
  return errors;
}

/**
 * Fails closed on subject-source drift between the pinned subject commit and
 * the live checkout this run is actually executing against: an uncommitted
 * (dirty) working tree, or — when the live tool/delivery HEAD differs from
 * the pinned subject commit — any committed change on a relevant path
 * (`relevantPathDiff`, a `git diff --name-only` restricted to apiRoot plus
 * every non-route source file any row's evidence cites) between the two.
 * This is what makes "the subject commit and the tool/delivery commit can
 * legitimately differ" SAFE: it proves nothing that matters moved between
 * them, rather than trusting that by assumption.
 */
export function checkCurrentCheckoutConsistency({ subjectHead, toolRevisionHead, workingTreeStatus, relevantPathDiff }) {
  const errors = [];
  if (workingTreeStatus !== "") {
    errors.push(
      "dirty working tree — cannot verify the live checkout against the pinned subject commit with uncommitted changes present; commit or stash before trusting this run"
    );
  }
  if (subjectHead !== toolRevisionHead && relevantPathDiff.length > 0) {
    errors.push(
      `current-mode drift — relevant source changed between the pinned subject commit ${subjectHead} and the current tool/delivery HEAD ${toolRevisionHead}: ${relevantPathDiff.sort().join(", ")}`
    );
  }
  return errors;
}

/** Fails closed when the tool/delivery HEAD moved between the start and end of this run. */
export function checkConcurrentMovement({ headAtStart, headAtEnd }) {
  if (headAtStart !== headAtEnd) {
    return [`concurrent movement — tool/delivery HEAD was ${headAtStart} at the start of this run and ${headAtEnd} at the end; re-run on a quiescent tree`];
  }
  return [];
}

/** Builds the deterministic verdict core (counts + per-classification op lists), no timestamp. */
export function buildVerdictCore({ registry, errors }) {
  const counts = { COVERED: 0, UNPROVED: 0, NOT_APPLICABLE: 0, UNKNOWN: 0 };
  const byClassification = { COVERED: [], UNPROVED: [], NOT_APPLICABLE: [], UNKNOWN: [] };
  for (const row of registry.rows ?? []) {
    if (!ALLOWED_CLASSIFICATIONS.includes(row.classification)) continue;
    counts[row.classification] += 1;
    byClassification[row.classification].push(row.opId);
  }
  for (const key of Object.keys(byClassification)) byClassification[key].sort();
  return {
    pinnedAt: registry.pinnedAt,
    totalRows: (registry.rows ?? []).length,
    counts,
    byClassification,
    pass: errors.length === 0,
    errors: [...errors].sort(),
  };
}
