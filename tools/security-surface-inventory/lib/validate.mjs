// Pure, injectable validation rules for the security-surface-inventory
// registry. Every rule returns a list of plain-English error strings (empty
// = passed). No rule here ever mutates anything — fs/git access is read-only
// and always passed in by the caller so fixture tests can swap in fakes.
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

export const ALLOWED_CLASSIFICATIONS = Object.freeze([
  "COVERED",
  "UNPROVED",
  "NOT_APPLICABLE",
  "UNKNOWN",
]);

const HTTP_METHOD_RE = /^(GET|POST|PUT|PATCH|DELETE)$/;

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

/** Schema + required-field validation. Catches malformed rows before anything else runs. */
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
      new RegExp(`export\\s+const\\s+${symbol}\\s*=`).test(text)
    );
  }
  return text.includes(symbol);
}

/**
 * Fails closed on: the cited file missing entirely (renamed/deleted route),
 * the file's current blob not matching the row's pinned `fileBlob` (stale
 * source citation — content changed since classification, re-review
 * required), or a cited symbol/operation literal no longer present in the
 * file's current text.
 *
 * `readBlob(relFile)` and `readText(relFile)` are injected so fixtures can
 * run against an in-memory or temp-dir tree without a real git checkout.
 */
export function checkCitationsAndBlobs({ rows, repoRoot, readBlob, readText }) {
  const errors = [];
  for (const row of rows) {
    const opId = row?.opId ?? "<unknown>";
    const absFile = path.join(repoRoot, row.file ?? "");
    if (!row.file || !existsSync(absFile)) {
      errors.push(`${opId}: cited file "${row.file}" does not exist at the current tree (renamed or deleted route)`);
      continue;
    }
    let liveBlob;
    try {
      liveBlob = readBlob(row.file);
    } catch (error) {
      errors.push(`${opId}: could not read current blob for "${row.file}" (${error.message})`);
      continue;
    }
    if (liveBlob !== row.fileBlob) {
      errors.push(
        `${opId}: stale source citation — "${row.file}" blob changed (pinned ${row.fileBlob}, current ${liveBlob}); re-review before trusting this row`
      );
      continue;
    }
    const text = readText(row.file);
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
 * Fails closed on unclassified additions (a discovered route file with no
 * registry row) and on registry rows for files the live discovery scan no
 * longer finds (handled primarily by checkCitationsAndBlobs, but a file that
 * still exists while having fallen out of the keyword scan is also an error
 * here, since the registry would then be citing a file outside the explicit
 * discovery allowlist).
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
      errors.push(`registry row cites "${file}", which the live discovery scan no longer finds (outside the explicit discovery allowlist)`);
    }
  }
  return errors;
}

/**
 * Fails closed when a COVERED row depends on a provider capability the
 * capability manifest does not mark supported — prevents claiming a
 * revocation/step-up capability the locked SDK doesn't actually have.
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
    if (row.classification === "COVERED" && entry.supported !== true) {
      errors.push(
        `${row.opId}: classified COVERED but depends on capability "${pcd.capabilityId}" which capabilities.json marks unsupported (${entry.note ?? "no note"})`
      );
    }
  }
  return errors;
}

/** Fails closed when the registry's pinned head/tree no longer match the live repo. */
export function checkPinnedHead({ registry, liveHead, liveTree }) {
  const errors = [];
  if (registry.pinnedAt.head !== liveHead) {
    errors.push(`stale HEAD — registry pinned to ${registry.pinnedAt.head}, current HEAD is ${liveHead}; re-run discovery/classification before trusting this registry`);
  }
  if (registry.pinnedAt.tree !== liveTree) {
    errors.push(`stale tree — registry pinned to tree ${registry.pinnedAt.tree}, current tree is ${liveTree}`);
  }
  return errors;
}

/** Fails closed when HEAD moved between the start and end of this run. */
export function checkConcurrentMovement({ headAtStart, headAtEnd }) {
  if (headAtStart !== headAtEnd) {
    return [`concurrent movement — HEAD was ${headAtStart} at the start of this run and ${headAtEnd} at the end; re-run on a quiescent tree`];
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
