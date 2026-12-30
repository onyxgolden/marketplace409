// Local-filesystem-only proposal store. FB-UI-2 has no Supabase-persisted findings table -- adding
// one would need a migration, and a migration is a permanently protected operation this checkpoint
// was not asked to add (see the FB-UI-2 report's deferred-scope section). Findings and their
// owner-set status live in a single JSON file the finding engine writes and the review UI's API route
// reads/updates directly off disk -- which also means this whole review surface only works when
// running locally (the API route gates on the same `process.env.VERCEL === "1"` refusal
// executeProgrammerCommand.js already uses), never on a deployed Preview or Production.
//
// Every action here only ever changes a `status` string on a local file. Nothing in this module can
// commit, push, open a PR, merge, deploy, migrate, or touch Production -- there is no code path to any
// of those here at all, which is what makes "Approve preview" safe to expose as a button: it changes a
// label, not a permission.

import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { validateFindingsManifest, MalformedFindingError, PROPOSAL_STATUS } from "./findingContracts.mjs";

export class ProposalStoreError extends Error {
  constructor(reasonCode, detail) {
    super(detail);
    this.name = "ProposalStoreError";
    this.reasonCode = reasonCode;
  }
}

// The four review actions this checkpoint's UI exposes. "review" maps to the REVIEWED status (an
// acknowledgement, not a decision); the other three are terminal decisions. "new" is deliberately not
// a valid target here -- only the finding engine itself can (re-)create a finding in the "new" state.
const ACTION_TO_STATUS = Object.freeze({
  review: PROPOSAL_STATUS.REVIEWED, reject: PROPOSAL_STATUS.REJECTED,
  request_revision: PROPOSAL_STATUS.REVISION_REQUESTED, approve_preview: PROPOSAL_STATUS.PREVIEW_APPROVED,
});
export const PROPOSAL_ACTIONS = Object.freeze(Object.keys(ACTION_TO_STATUS));

// Content revision (fix980): hash of the exact reviewed content --
// the finding minus `status` (the decision itself) and `detectedAt`
// (re-detection metadata) -- mirroring the Supabase content_revision
// binding. The panel echoes the revision it rendered; an action
// carrying any other revision is stale and refuses, so a decision
// can never land on content the reviewer did not see. Canonical
// key-sorted JSON keeps the hash stable across key orderings. The
// token is opaque and mode-local: local-mode revisions need not
// equal Supabase md5 revisions, only be consistent within the mode.
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function findingContentRevision(finding) {
  const { status, detectedAt, contentRevision, ...content } = finding;
  return createHash("sha256").update(canonicalJson(content)).digest("hex");
}

export const STALE_REVISION_MESSAGE = "This proposal changed since you loaded it. Refresh and review the current version before deciding.";

function manifestPath(evidenceDir) {
  return `${evidenceDir}/findings-manifest.json`;
}

// Manifest-level write coordination (fix981 residual): the panel's
// apply and the finding-engine CLI's publish both replace the whole
// findings-manifest.json, so an uncoordinated read-check-write in
// either one can silently roll back the other's newer content and
// lose unrelated findings/decisions. Every writer therefore runs
// its full read-verify-write inside one exclusive lock file beside
// the manifest (`findings-manifest.json.lock`, created O_EXCL):
// contention waits a bounded time for the holder to finish, then
// refuses -- it never writes over a manifest it could not lock.
// The lock is held only for the short read/merge/write section,
// never across capture or user think time. A crashed holder leaves
// the lock file behind and writers keep refusing (fail closed);
// the refusal names the lock path so the owner can remove it once
// sure no local writer is running. Writes land by atomic rename
// from a temp file in the same directory, so a concurrent reader
// sees either the whole old manifest or the whole new one.
export const MANIFEST_LOCK_TIMEOUT_MS = 5000;
const LOCK_POLL_MS = 10;

function lockPath(evidenceDir) {
  return `${manifestPath(evidenceDir)}.lock`;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function acquireManifestLock(evidenceDir, options) {
  const requested = options?.lockTimeoutMs;
  const timeoutMs = Number.isFinite(requested) && requested >= 0
    ? Math.min(requested, 60000) : MANIFEST_LOCK_TIMEOUT_MS;
  const filePath = lockPath(evidenceDir);
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let fd;
    try {
      fd = openSync(filePath, "wx");
    } catch (cause) {
      if (cause.code === "ENOENT") {
        throw new ProposalStoreError("not_found", `No findings manifest at "${manifestPath(evidenceDir)}" -- run the finding-engine CLI first.`);
      }
      if (cause.code !== "EEXIST") {
        throw new ProposalStoreError("read_error", `Could not lock the findings manifest at "${filePath}": ${cause.message}`);
      }
      if (Date.now() >= deadline) {
        throw new ProposalStoreError("manifest_locked",
          `The findings manifest is locked by another local writer ("${filePath}"). Retry once it finishes; if no writer is running, remove that stale lock file.`);
      }
      sleepSync(Math.min(LOCK_POLL_MS, Math.max(1, deadline - Date.now())));
      continue;
    }
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, token, acquiredAt: new Date().toISOString() }));
    } catch (cause) {
      closeSync(fd);
      try { unlinkSync(filePath); } catch { /* best effort: refusal below still fails closed */ }
      throw new ProposalStoreError("read_error", `Could not record the findings-manifest lock at "${filePath}": ${cause.message}`);
    }
    closeSync(fd);
    return token;
  }
}

function releaseManifestLock(evidenceDir, token) {
  const filePath = lockPath(evidenceDir);
  try {
    // Only remove the lock if it is still ours -- never delete a
    // successor's lock if ours was already cleared by hand.
    const holder = JSON.parse(readFileSync(filePath, "utf8"));
    if (holder?.token === token) unlinkSync(filePath);
  } catch { /* already gone or unreadable: nothing safe to remove */ }
}

function withManifestLock(evidenceDir, options, run) {
  const token = acquireManifestLock(evidenceDir, options);
  try {
    return run();
  } finally {
    releaseManifestLock(evidenceDir, token);
  }
}

let tempCounter = 0;
function writeManifestAtomically(evidenceDir, manifest) {
  const filePath = manifestPath(evidenceDir);
  tempCounter += 1;
  const tempPath = `${filePath}.tmp-${process.pid}-${tempCounter}-${randomUUID()}`;
  let fd;
  try {
    fd = openSync(tempPath, "wx");
    writeFileSync(fd, JSON.stringify(manifest, null, 2));
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, filePath);
  } catch (cause) {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } }
    try { unlinkSync(tempPath); } catch { /* temp may never have been created */ }
    throw new ProposalStoreError("read_error", `Could not write the findings manifest at "${filePath}": ${cause.message}`);
  }
}

export function readProposals(evidenceDir) {
  const filePath = manifestPath(evidenceDir);
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (cause) {
    if (cause.code === "ENOENT") {
      throw new ProposalStoreError("not_found", `No findings manifest at "${filePath}" -- run the finding-engine CLI first.`);
    }
    throw new ProposalStoreError("read_error", `Could not read the findings manifest at "${filePath}": ${cause.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new ProposalStoreError("malformed", `Findings manifest is not valid JSON: ${cause.message}`);
  }
  try {
    return validateFindingsManifest(parsed);
  } catch (cause) {
    // Duplicate-id and other contract failures on stored bytes are
    // malformed-manifest refusals (fix982 residual): read/apply
    // surface them with the same reason code publish uses, and the
    // bytes stay untouched for regeneration.
    if (cause instanceof MalformedFindingError) {
      throw new ProposalStoreError("malformed", cause.message);
    }
    throw cause;
  }
}

function assertNoDuplicateFindingIds(manifest, source) {
  const seen = new Set();
  for (const finding of manifest.findings) {
    if (seen.has(finding.findingId)) {
      throw new ProposalStoreError("malformed", `${source} contains duplicate findingId "${finding.findingId}"; refusing to write an ambiguous manifest.`);
    }
    seen.add(finding.findingId);
  }
}

// Publishes a freshly produced manifest (the finding-engine CLI's
// write path) under the same lock applyProposalAction uses, so a
// publish can neither clobber a decision being applied nor be
// clobbered by one. The produced set replaces the old set, but
// decisions survive exactly like the Supabase sync: a finding whose
// content revision is unchanged keeps its recorded status, while
// new or materially changed content (re)starts as "new" -- an old
// decision never rides onto content nobody reviewed, and a publish
// never silently resets a decision on unchanged content. An
// existing manifest that cannot be read or parsed refuses the
// publish untouched rather than overwriting decisions blind.
export function publishFindingsManifest(evidenceDir, producedManifest, options = {}) {
  let produced;
  try {
    produced = validateFindingsManifest(producedManifest);
  } catch (cause) {
    if (cause instanceof MalformedFindingError) {
      throw new ProposalStoreError("malformed", cause.message);
    }
    throw cause;
  }
  assertNoDuplicateFindingIds(produced, "Produced findings manifest");
  return withManifestLock(evidenceDir, options, () => {
    let existing = null;
    try {
      existing = readProposals(evidenceDir);
    } catch (cause) {
      if (!(cause instanceof ProposalStoreError && cause.reasonCode === "not_found")) throw cause;
    }
    if (existing) assertNoDuplicateFindingIds(existing, "Existing findings manifest");
    const previousById = new Map((existing?.findings ?? []).map((finding) => [finding.findingId, finding]));
    const findings = produced.findings.map((finding) => {
      const previous = previousById.get(finding.findingId);
      const preserve = previous && findingContentRevision(previous) === findingContentRevision(finding);
      return { ...finding, status: preserve ? previous.status : PROPOSAL_STATUS.NEW };
    });
    const published = validateFindingsManifest({ schemaVersion: produced.schemaVersion, findings });
    writeManifestAtomically(evidenceDir, published);
    return published;
  });
}

// Applies one action to one finding by id and persists the result. Fails closed on an unknown action
// or an unknown findingId rather than silently no-op-ing -- a caller (the API route) must see an error
// if the update it asked for didn't actually happen. The read, the
// revision verification, and the write all run under the manifest
// lock, so the revision checked is the revision on disk at write
// time: a producer publish either lands entirely before this apply
// (and the stale check sees it) or waits/refuses until it finishes.
export function applyProposalAction(evidenceDir, findingId, action, expectedRevision, options = {}) {
  if (!ACTION_TO_STATUS[action]) throw new ProposalStoreError("unknown_action", `Unknown review action "${action}" -- must be one of ${PROPOSAL_ACTIONS.join(", ")}`);
  return withManifestLock(evidenceDir, options, () => {
    const manifest = readProposals(evidenceDir);
    const index = manifest.findings.findIndex((finding) => finding.findingId === findingId);
    if (index === -1) throw new ProposalStoreError("not_found", `No finding with id "${findingId}" in the current manifest.`);
    // Revision binding (fix980): the decision must name the exact
    // content revision the reviewer saw. A missing or mismatched
    // revision refuses as stale -- never a silent decision on
    // changed content.
    if (typeof expectedRevision !== "string"
        || expectedRevision !== findingContentRevision(manifest.findings[index])) {
      throw new ProposalStoreError("stale_revision", STALE_REVISION_MESSAGE);
    }

    const updatedFindings = manifest.findings.map((finding, i) => (i === index ? { ...finding, status: ACTION_TO_STATUS[action] } : finding));
    const updatedManifest = validateFindingsManifest({ schemaVersion: manifest.schemaVersion, findings: updatedFindings });
    writeManifestAtomically(evidenceDir, updatedManifest);
    const updated = updatedManifest.findings.find((finding) => finding.findingId === findingId);
    return { ...updated, contentRevision: findingContentRevision(updated) };
  });
}
