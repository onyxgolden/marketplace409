import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";

import { buildCatalog } from "../buildBugCatalog.mjs";

const DEFAULT_MANIFEST_PATH = path.join("engineering-brain", "index-manifest.json");
const BATCH_SIZE = 500;

// Retention: each sync appends a full snapshot (~16MB of records), and nothing ever removed the
// old ones -- by Dec 27, 2026 engineering_brain_records held 58 snapshots / 931MB and blew the
// Supabase quota; it was trimmed by hand to the newest 2 runs. Keep that bound automatically,
// but ONLY over complete snapshots (#927 fix-forward, Dec 28): the parent run row is inserted
// before its child batches, so a parent's existence proves nothing about its children. A run
// counts toward the keep window -- and may be pruned -- only after the publish RPC
// (engineering_brain_publish_and_prune, migration 20261228150000) has verified its child counts
// against the expected counts stamped on the parent and set completed_at, in the same
// serialized transaction that selects and deletes older complete runs. Incomplete,
// in-progress, and legacy-unverified runs are never counted and never deleted by the prune;
// an exact retry of a partial run repairs its children instead of skipping, and prune runs
// only after that repair publishes. Deleting a run row cascades to its
// records/excluded/bug-fix rows (on delete cascade in the persistence migrations), so the
// prune only ever deletes from engineering_brain_runs -- it never touches tenant, ledger, or
// any other table.
//
// Publish fencing (#944 fix-forward, Dec 28): a count check is not a fence. The bug catalog is
// mined from the checkout's git history independently of the manifest, so two writers of the
// "same" manifest can hold different child content. Every run therefore carries an immutable
// source identity -- child_content_digest (md5 over the canonical serialization of ALL child
// rows plus commit/index hash/bug-catalog head, recomputed in SQL by the publish RPC),
// bug_catalog_digest, and bug_catalog_head (the actual checkout HEAD the catalog was mined
// from). Claiming/repairing an existing run stamps that identity atomically and only when the
// stored identity is absent (legacy) or identical; a divergent writer fails loudly with
// BRAIN_IDENTITY_MISMATCH and writes/publishes/prunes nothing. Migration 20261228220000 adds
// the persistence-boundary fence: child-table triggers share-lock the parent row and refuse
// any insert/update/delete once completed_at is set (the publish RPC's FOR UPDATE makes
// publish-vs-child-write mutually exclusive; only the RPC's own prune cascade, flagged by a
// transaction-local setting, may delete published children), a runs trigger refuses identity
// mutation after publication and direct completed_at stamping outside the RPC, and the RPC
// re-verifies counts AND content digest of the target and every other complete run before
// pruning anything -- an invalid complete marker can no longer displace a good snapshot.
export const BRAIN_RUN_RETENTION_KEEP = 2;

function chunk(array, size) {
  const chunks = [];
  for (let i = 0; i < array.length; i += size) chunks.push(array.slice(i, i + size));
  return chunks;
}

// Same env vars and client options as the established CLI-script pattern
// (scripts/scheduling/verifyCpmEngineAgainstRealProjects.mjs) -- a plain service-role client, not
// the cookie-based Next.js SSR client (src/lib/supabase/server.js), since this runs outside any
// request context.
export function createSupabaseServiceClient({ url = process.env.NEXT_PUBLIC_SUPABASE_URL, serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY } = {}) {
  if (!url || !serviceRoleKey) {
    throw new Error("Requires NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.");
  }
  return createClient(url, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
}

export function loadManifestFromDisk(manifestPath) {
  return JSON.parse(fs.readFileSync(manifestPath, "utf8"));
}

// Idempotent identity check: the migration's unique (commit_sha, index_content_hash) constraint
// is what actually enforces one parent per exact manifest at the database level. NOTE: finding a
// parent does NOT prove the snapshot is complete -- the parent is inserted before its children.
// Callers that need completeness must use findExistingRunRecord and check completed_at (the
// sync path does; verifySync independently re-counts children).
export async function findExistingRun(supabaseClient, { commitSha, indexContentHash }) {
  const { data, error } = await supabaseClient
    .from("engineering_brain_runs")
    .select("id")
    .eq("commit_sha", commitSha)
    .eq("index_content_hash", indexContentHash)
    .maybeSingle();
  if (error) throw new Error(`Failed to check for an existing run: ${error.message}`);
  return data?.id ?? null;
}

// The existing parent row with its completion marker and expected child counts, or null.
// completed_at null means partial / in-progress / legacy-unverified: the run must be repaired
// and published before it may count toward retention or be skipped as already-synced.
export async function findExistingRunRecord(supabaseClient, { commitSha, indexContentHash }) {
  const { data, error } = await supabaseClient
    .from("engineering_brain_runs")
    .select("id, completed_at, expected_record_count, expected_excluded_count, expected_bug_fix_count, child_content_digest, bug_catalog_digest, bug_catalog_head")
    .eq("commit_sha", commitSha)
    .eq("index_content_hash", indexContentHash)
    .maybeSingle();
  if (error) throw new Error(`Failed to check for an existing run: ${error.message}`);
  return data ?? null;
}

export function manifestToRunRow(manifest, runId, expectedCounts, identity) {
  if (
    !expectedCounts
    || !Number.isInteger(expectedCounts.recordCount) || expectedCounts.recordCount < 0
    || !Number.isInteger(expectedCounts.excludedCount) || expectedCounts.excludedCount < 0
    || !Number.isInteger(expectedCounts.bugFixCount) || expectedCounts.bugFixCount < 0
  ) {
    throw new Error("Refusing to insert a brain run without exact expected child counts: publication could never verify completeness.");
  }
  if (!identity || !/^[0-9a-f]{32}$/.test(identity.childContentDigest ?? "") || !/^[0-9a-f]{32}$/.test(identity.bugCatalogDigest ?? "")) {
    throw new Error("Refusing to insert a brain run without its immutable source identity (child content digest + bug catalog digest): a concurrent writer with divergent content could adopt and mutate it.");
  }
  return {
    id: runId,
    commit_sha: manifest.commit_sha,
    extractor_version: manifest.extractor_version,
    schema_version: manifest.schema_version,
    index_content_hash: manifest.index_content_hash,
    generated_at: manifest.generated_at,
    counts: manifest.counts,
    // Durable completion marker starts null; only the publish RPC sets it, after verifying
    // child counts and the content digest in the same transaction as the prune.
    completed_at: null,
    expected_record_count: expectedCounts.recordCount,
    expected_excluded_count: expectedCounts.excludedCount,
    expected_bug_fix_count: expectedCounts.bugFixCount,
    child_content_digest: identity.childContentDigest,
    bug_catalog_digest: identity.bugCatalogDigest,
    bug_catalog_head: identity.bugCatalogHead ?? null,
  };
}

export function manifestRecordToRow(record, runId, index) {
  return {
    run_id: runId,
    id: `record_${index}`,
    source_path: record.source_path,
    source_type: record.source_type,
    symbol_or_section: record.symbol_or_section,
    commit_sha: record.commit_sha,
    content_hash: record.content_hash,
    // Bounded retrieval tokens (see extractContentTokens.mjs). Null for runs mined before
    // the extractor emitted them -- the query path treats missing tokens as metadata-only.
    content_tokens: Array.isArray(record.content_tokens) ? record.content_tokens : null,
    authority_level: record.authority_level,
    version: record.version,
    details: record.details,
  };
}

export function manifestExcludedToRow(excluded, runId, index) {
  return {
    run_id: runId,
    id: `excluded_${index}`,
    source_path: excluded.source_path,
    reason: excluded.reason,
  };
}

export function bugRecordToRow(record, runId, index) {
  return {
    run_id: runId,
    id: `bugfix_${index}`,
    sha: record.sha,
    date: record.date,
    subject: record.subject,
    pr: record.pr,
    class: record.class,
    files: record.files || [],
  };
}


/* ------------------------------------------------------------------ */
/* Immutable source identity: canonical child-content digest.          */
/* The serialization below is mirrored field-for-field by              */
/* engineering_brain_child_content_digest() in migration               */
/* 20261228220000, so the publish RPC can recompute the digest from    */
/* the rows actually stored and refuse publication/prune on any        */
/* divergence -- exact content, not just counts. Fields are            */
/* length-prefixed (UTF-8 byte length; -1 for SQL NULL) so no value    */
/* can alias a field boundary. jsonb fields use Postgres's canonical   */
/* jsonb text form. Bug dates serialize as epoch milliseconds, the     */
/* one representation JS and timestamptz agree on exactly.             */
/* ------------------------------------------------------------------ */

function encodeField(value) {
  if (value === null || value === undefined) return "-1:";
  const text = String(value);
  return `${Buffer.byteLength(text, "utf8")}:${text}`;
}

function encodeRow(fields) {
  return fields.map(encodeField).join("\u001f");
}

// Postgres jsonb text output: object keys ordered by (key length, then bytewise),
// `{"k": v, ...}` / `[a, b]` spacing, strings JSON-escaped. Numbers: jsonb stores
// numeric; integers render bare, non-integers keep their decimal digits. The
// extractor emits strings/ints/bools/null/arrays/objects; anything else (non-finite
// numbers, bigint, undefined nested) throws rather than digesting ambiguously.
export function pgJsonbText(value) {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Cannot digest non-finite number ${value} in brain child content.`);
    if (Number.isInteger(value)) {
      if (Math.abs(value) >= 1e21) throw new Error(`Cannot digest out-of-range integer ${value} in brain child content.`);
      return String(value);
    }
    const text = String(value);
    if (/[eE]/.test(text)) {
      // Expand exponent form to the plain decimal Postgres numeric renders.
      return value.toFixed(20).replace(/0+$/, "").replace(/\.$/, "");
    }
    return text;
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(pgJsonbText).join(", ")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value).sort((a, b) => {
      const lenDiff = Buffer.byteLength(a, "utf8") - Buffer.byteLength(b, "utf8");
      if (lenDiff !== 0) return lenDiff;
      return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
    });
    return `{${keys.map((key) => `${JSON.stringify(key)}: ${pgJsonbText(value[key])}`).join(", ")}}`;
  }
  throw new Error(`Cannot digest value of type ${typeof value} in brain child content.`);
}

function bugDateEpochMs(date) {
  if (date === null || date === undefined) return null;
  const ms = Date.parse(date);
  if (!Number.isFinite(ms)) throw new Error(`Cannot digest unparseable bug-catalog date ${JSON.stringify(date)}.`);
  return String(ms);
}

function recordDigestLine(row) {
  return encodeRow([
    row.id, row.source_path, row.source_type, row.symbol_or_section, row.commit_sha,
    row.content_hash, row.authority_level, row.version,
    row.content_tokens === null || row.content_tokens === undefined ? null : pgJsonbText(row.content_tokens),
    row.details === null || row.details === undefined ? null : pgJsonbText(row.details),
  ]);
}

function excludedDigestLine(row) {
  return encodeRow([row.id, row.source_path, row.reason]);
}

function bugDigestLine(row) {
  const files = row.files || [];
  return encodeRow([
    row.id, row.sha, bugDateEpochMs(row.date), row.subject,
    row.pr === null || row.pr === undefined ? null : String(row.pr), row.class,
    `${files.length}|${files.map(encodeField).join("\u001f")}`,
  ]);
}

function byIdLexical(rows) {
  return [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function md5Hex(text) {
  return createHash("md5").update(text, "utf8").digest("hex");
}

/** Digest of the bug catalog alone, bound to the checkout HEAD it was mined from. */
export function computeBugCatalogDigest({ bugRows, bugCatalogHead = null }) {
  const lines = ["forge-brain-bug-catalog-v1", encodeRow([bugCatalogHead])];
  for (const row of byIdLexical(bugRows)) lines.push(bugDigestLine(row));
  return md5Hex(lines.join("\n"));
}

/**
 * Digest of ALL child content of a run, bound to the manifest identity
 * (commit_sha + index_content_hash) and the bug catalog's checkout HEAD.
 * Rows are the exact row objects written to Supabase (run_id excluded --
 * it is the container, not the content).
 */
export function computeChildContentDigest({ commitSha, indexContentHash, bugCatalogHead = null, recordRows, excludedRows, bugRows }) {
  const lines = [
    "forge-brain-child-content-v1",
    encodeRow([commitSha, indexContentHash, bugCatalogHead]),
    "records",
    ...byIdLexical(recordRows).map(recordDigestLine),
    "excluded",
    ...byIdLexical(excludedRows).map(excludedDigestLine),
    "bug_fixes",
    ...byIdLexical(bugRows).map(bugDigestLine),
  ];
  return md5Hex(lines.join("\n"));
}

/**
 * Build the bug catalog for a repository checkout. Throws loudly when git
 * history is unreadable -- a sync that silently writes zero bug rows would
 * look successful while leaving the Brain's failure memory empty.
 */
export function buildBugCatalogRecords(repositoryRoot) {
  return buildCatalog({ root: repositoryRoot }).records;
}

/**
 * Bug catalog plus the actual checkout HEAD it was mined from. The catalog is a
 * function of git history at HEAD, NOT of the manifest -- binding the head into
 * the run identity is what stops a writer from a moved checkout adopting (and
 * mutating) a run claimed by a writer at a different head.
 */
export function buildBugCatalogWithHead(repositoryRoot) {
  const catalog = buildCatalog({ root: repositoryRoot });
  if (!catalog.repoHead) throw new Error("Bug catalog build returned no checkout HEAD; refusing to sync without a bound source identity.");
  return { records: catalog.records, repoHead: catalog.repoHead };
}

/**
 * Atomically publish a run and prune older complete runs beyond the newest keepCount.
 * All of it happens inside the engineering_brain_publish_and_prune RPC (one transaction,
 * advisory-lock serialized across concurrent syncs): child counts are verified against the
 * expected counts stamped on the parent, completed_at is stamped, and only complete runs
 * beyond the keep window are deleted (the just-published run is always protected;
 * incomplete runs are neither counted nor deleted). A count mismatch raises in SQL, so a
 * partial snapshot can never publish and no prune happens on that path. keepCount below 2
 * is refused here and again in SQL.
 */
export async function publishAndPruneBrainRun(supabaseClient, { runId, keepCount = BRAIN_RUN_RETENTION_KEEP } = {}) {
  if (!Number.isInteger(keepCount) || keepCount < 2) {
    throw new Error(`Refusing brain-sync retention prune with keepCount ${keepCount}: at least the newest 2 complete runs must be kept.`);
  }
  if (typeof runId !== "string" || runId.length === 0) {
    throw new Error("Refusing to publish a brain run without a run id.");
  }
  const { data, error } = await supabaseClient.rpc("engineering_brain_publish_and_prune", {
    p_run_id: runId,
    p_keep_count: keepCount,
  });
  if (error) throw new Error(`Failed to publish brain run ${runId} and prune old complete runs: ${error.message}`);
  if (!data || !Array.isArray(data.pruned_run_ids) || !data.pruned_run_ids.every((id) => typeof id === "string")) {
    throw new Error(`Failed to publish brain run ${runId}: publish RPC returned a malformed result.`);
  }
  return { prunedRunIds: data.pruned_run_ids, keptCompleteCount: data.kept_complete_count ?? null };
}

function isUniqueViolation(error) {
  return error?.code === "23505" || /duplicate key|unique constraint/i.test(error?.message ?? "");
}

async function writeChildRows(supabaseClient, { runId, recordRows, excludedRows, bugRows, repair }) {
  // Fresh runs insert (a duplicate child id would be a real bug and must throw). Repair of a
  // partial run upserts every child row: deterministic ids make it idempotent, concurrent
  // repairers write identical rows, and rows left by the interrupted attempt are overwritten
  // with the manifest's exact content rather than trusted. Children are never deleted here,
  // so a repair can only move a run toward completeness.
  const tables = [
    ["engineering_brain_records", recordRows, "records"],
    ["engineering_brain_excluded", excludedRows, "excluded rows"],
    ["engineering_brain_bug_fixes", bugRows, "bug-fix rows"],
  ];
  for (const [table, rows, label] of tables) {
    for (const batch of chunk(rows, BATCH_SIZE)) {
      let { error } = repair
        ? await supabaseClient.from(table).upsert(batch, { onConflict: "run_id,id" })
        : await supabaseClient.from(table).insert(batch);
      if (error && !repair && isUniqueViolation(error)) {
        // A concurrent sync of the exact same manifest adopted this run and is repairing it;
        // its identical rows landed first. Upsert the same batch instead of failing -- the
        // content is deterministic, and publication still verifies exact counts.
        ({ error } = await supabaseClient.from(table).upsert(batch, { onConflict: "run_id,id" }));
      }
      if (error) throw new Error(`Failed to ${repair ? "repair" : "insert"} a batch of ${label} for run ${runId}: ${error.message}`);
    }
    if (repair) {
      // Remove child rows the manifest does not contain (e.g. bug rows from a larger catalog
      // on the interrupted attempt): upsert alone can never shrink an excess back to the
      // expected count, and publication rightly refuses any count mismatch. Only rows of
      // this unpublished run are touched; complete snapshots are never repaired.
      const expectedIds = new Set(rows.map((row) => row.id));
      const existingIds = [];
      for (let from = 0; ; from += BATCH_SIZE) {
        const { data, error } = await supabaseClient
          .from(table)
          .select("id")
          .eq("run_id", runId)
          .order("id", { ascending: true })
          .range(from, from + BATCH_SIZE - 1);
        if (error) throw new Error(`Failed to list ${label} while repairing run ${runId}: ${error.message}`);
        if (!Array.isArray(data)) throw new Error(`Failed to list ${label} while repairing run ${runId}: response was not a list.`);
        existingIds.push(...data.map((row) => row.id));
        if (data.length < BATCH_SIZE) break;
      }
      const excessIds = existingIds.filter((id) => !expectedIds.has(id));
      for (const batch of chunk(excessIds, BATCH_SIZE)) {
        const { error } = await supabaseClient.from(table).delete().eq("run_id", runId).in("id", batch);
        if (error) throw new Error(`Failed to remove excess ${label} while repairing run ${runId}: ${error.message}`);
      }
    }
  }
}

function isPublishedImmutableError(error) {
  return /BRAIN_PUBLISHED_IMMUTABLE/.test(error?.message ?? "");
}

function identityMismatchError(existing, identity) {
  return new Error(
    `BRAIN_IDENTITY_MISMATCH: run ${existing.id} is already claimed by different child content `
    + `(stored digest ${existing.child_content_digest ?? "none"}, bug catalog head ${existing.bug_catalog_head ?? "none"}; `
    + `this writer digest ${identity.childContentDigest}, bug catalog head ${identity.bugCatalogHead ?? "none"}). `
    + "Refusing to adopt, mutate, publish, or prune it -- re-sync from a fresh manifest at the current checkout instead.",
  );
}

export async function syncManifestToSupabase({ supabaseClient, manifest, repositoryRoot = process.cwd(), bugCatalogRecords = null, bugCatalogHead = null }) {
  // Build everything (including the bug catalog and its checkout HEAD) before touching the
  // database, so the parent row can be stamped with exact expected counts and the immutable
  // source identity, and a catalog failure leaves no partial parent behind.
  let bugRecords = bugCatalogRecords;
  let catalogHead = bugCatalogHead;
  if (bugRecords === null) {
    const built = buildBugCatalogWithHead(repositoryRoot);
    bugRecords = built.records;
    catalogHead = built.repoHead;
  }
  const recordRowsFor = (runId) => manifest.records.map((record, index) => manifestRecordToRow(record, runId, index));
  const excludedRowsFor = (runId) => (manifest.excluded || []).map((excluded, index) => manifestExcludedToRow(excluded, runId, index));
  const bugRowsFor = (runId) => bugRecords.map((record, index) => bugRecordToRow(record, runId, index));
  const expectedCounts = {
    recordCount: manifest.records.length,
    excludedCount: (manifest.excluded || []).length,
    bugFixCount: bugRecords.length,
  };
  // Identity is computed over rows with a placeholder run id (run_id is excluded from the
  // digest), so it is known before the parent exists and identical for every writer that
  // holds the same manifest + catalog.
  const identity = {
    bugCatalogHead: catalogHead,
    bugCatalogDigest: computeBugCatalogDigest({ bugRows: bugRowsFor(""), bugCatalogHead: catalogHead }),
    childContentDigest: computeChildContentDigest({
      commitSha: manifest.commit_sha,
      indexContentHash: manifest.index_content_hash,
      bugCatalogHead: catalogHead,
      recordRows: recordRowsFor(""),
      excludedRows: excludedRowsFor(""),
      bugRows: bugRowsFor(""),
    }),
  };
  const context = { expectedCounts, identity, recordRowsFor, excludedRowsFor, bugRowsFor, manifest };

  const existing = await findExistingRunRecord(supabaseClient, {
    commitSha: manifest.commit_sha,
    indexContentHash: manifest.index_content_hash,
  });
  if (existing) return finishExistingRun(supabaseClient, existing, context);

  const runId = `engbrain_run_${manifest.commit_sha.slice(0, 12)}_${Date.now()}`;
  const runRow = manifestToRunRow(manifest, runId, expectedCounts, identity);
  const { error: runError } = await supabaseClient.from("engineering_brain_runs").insert(runRow);
  if (runError) {
    // A concurrent sync of the exact same manifest won the parent insert. Adopt its run only
    // through the identity-checked completion path -- if its catalog/head diverged from ours,
    // finishExistingRun refuses instead of mutating its children.
    if (isUniqueViolation(runError)) {
      const raced = await findExistingRunRecord(supabaseClient, {
        commitSha: manifest.commit_sha,
        indexContentHash: manifest.index_content_hash,
      });
      if (raced) return finishExistingRun(supabaseClient, raced, context);
    }
    throw new Error(`Failed to insert run: ${runError.message}`);
  }

  try {
    await writeChildRows(supabaseClient, {
      runId,
      recordRows: recordRowsFor(runId),
      excludedRows: excludedRowsFor(runId),
      bugRows: bugRowsFor(runId),
      repair: false,
    });
  } catch (error) {
    // A same-identity adopter repaired and published this run while we were paused; the DB
    // fence now refuses our late child writes. That is success, not failure -- but only if
    // the published identity is exactly ours.
    if (isPublishedImmutableError(error)) {
      const current = await findExistingRunRecord(supabaseClient, {
        commitSha: manifest.commit_sha,
        indexContentHash: manifest.index_content_hash,
      });
      if (current?.completed_at && current.child_content_digest === identity.childContentDigest) {
        const prune = await publishAndPruneBrainRun(supabaseClient, { runId: current.id });
        return { skipped: true, repaired: false, runId: current.id, reason: "This exact manifest + bug catalog was published complete by a concurrent sync; late child writes were fenced.", prunedRunIds: prune.prunedRunIds };
      }
    }
    throw error;
  }

  // Publication + retention prune last, atomically in the RPC, only after every child batch
  // succeeded -- and the RPC re-verifies counts and the content digest under the fence before
  // stamping completed_at or deleting anything. A failure here throws loudly; the run stays
  // unpublished (completed_at null), so an exact retry repairs/publishes instead of skipping.
  const prune = await publishAndPruneBrainRun(supabaseClient, { runId });

  return {
    skipped: false,
    repaired: false,
    runId,
    recordCount: expectedCounts.recordCount,
    excludedCount: expectedCounts.excludedCount,
    bugFixCount: expectedCounts.bugFixCount,
    prunedRunIds: prune.prunedRunIds,
  };
}

async function finishExistingRun(supabaseClient, existing, context) {
  const { expectedCounts, identity, recordRowsFor, excludedRowsFor, bugRowsFor, manifest } = context;
  if (existing.completed_at) {
    // Published snapshots are immutable (DB trigger). A writer holding divergent content for
    // the same manifest must not skip-prune on its behalf or touch it: fail loudly. A legacy
    // published run with no stored digest (published before the fencing migration) may still
    // retry the prune -- the RPC re-verifies its counts and the trigger freezes its children
    // from now on -- but its identity is reported as unverified, never silently assumed ours.
    if (existing.child_content_digest && existing.child_content_digest !== identity.childContentDigest) {
      throw identityMismatchError(existing, identity);
    }
    const prune = await publishAndPruneBrainRun(supabaseClient, { runId: existing.id });
    return {
      skipped: true,
      repaired: false,
      runId: existing.id,
      reason: existing.child_content_digest
        ? "This exact commit + index content hash + bug catalog is already synced and published complete."
        : "This exact commit + index content hash is published complete from before source-identity fencing; identity unverified, counts re-verified by the publish RPC.",
      identityUnverified: !existing.child_content_digest,
      prunedRunIds: prune.prunedRunIds,
    };
  }

  // Partial / in-progress / legacy-unverified parent: NEVER skip and NEVER prune on its
  // behalf until it is repaired and published. Claim it by stamping expected counts + source
  // identity in ONE conditional update that only matches an unpublished run whose stored
  // identity is absent (legacy, not yet claimed) or identical to ours. A divergent writer --
  // e.g. same manifest, bug catalog mined from a moved checkout -- matches zero rows and
  // fails below without writing a single child row.
  const { data: stamped, error: stampError } = await supabaseClient
    .from("engineering_brain_runs")
    .update({
      expected_record_count: expectedCounts.recordCount,
      expected_excluded_count: expectedCounts.excludedCount,
      expected_bug_fix_count: expectedCounts.bugFixCount,
      child_content_digest: identity.childContentDigest,
      bug_catalog_digest: identity.bugCatalogDigest,
      bug_catalog_head: identity.bugCatalogHead,
    })
    .eq("id", existing.id)
    .is("completed_at", null)
    .or(`child_content_digest.is.null,child_content_digest.eq.${identity.childContentDigest}`)
    .select("id");
  if (stampError) throw new Error(`Failed to claim partial run ${existing.id}: ${stampError.message}`);
  if (!Array.isArray(stamped) || stamped.length === 0) {
    // Zero rows: a concurrent sync either published this run, or claimed it with divergent
    // content, between our check and the claim. Re-read and decide on evidence.
    const current = await findExistingRunRecord(supabaseClient, {
      commitSha: manifest.commit_sha,
      indexContentHash: manifest.index_content_hash,
    });
    if (current?.completed_at && (!current.child_content_digest || current.child_content_digest === identity.childContentDigest)) {
      const prune = await publishAndPruneBrainRun(supabaseClient, { runId: current.id });
      return { skipped: true, repaired: false, runId: current.id, reason: "This exact manifest + bug catalog was published complete by a concurrent sync.", prunedRunIds: prune.prunedRunIds };
    }
    throw identityMismatchError(current ?? existing, identity);
  }

  try {
    await writeChildRows(supabaseClient, {
      runId: existing.id,
      recordRows: recordRowsFor(existing.id),
      excludedRows: excludedRowsFor(existing.id),
      bugRows: bugRowsFor(existing.id),
      repair: true,
    });
  } catch (error) {
    // Same-identity concurrent repairer published first; the fence refuses our late writes.
    if (isPublishedImmutableError(error)) {
      const current = await findExistingRunRecord(supabaseClient, {
        commitSha: manifest.commit_sha,
        indexContentHash: manifest.index_content_hash,
      });
      if (current?.completed_at && current.child_content_digest === identity.childContentDigest) {
        const prune = await publishAndPruneBrainRun(supabaseClient, { runId: current.id });
        return { skipped: true, repaired: false, runId: current.id, reason: "This exact manifest + bug catalog was published complete by a concurrent sync; late child writes were fenced.", prunedRunIds: prune.prunedRunIds };
      }
    }
    throw error;
  }

  const prune = await publishAndPruneBrainRun(supabaseClient, { runId: existing.id });
  return {
    skipped: false,
    repaired: true,
    runId: existing.id,
    recordCount: expectedCounts.recordCount,
    excludedCount: expectedCounts.excludedCount,
    bugFixCount: expectedCounts.bugFixCount,
    prunedRunIds: prune.prunedRunIds,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const manifestPath = process.argv[2] || DEFAULT_MANIFEST_PATH;
  const manifest = loadManifestFromDisk(manifestPath);
  const supabaseClient = createSupabaseServiceClient();
  syncManifestToSupabase({ supabaseClient, manifest, repositoryRoot: process.cwd() })
    .then((result) => {
      if (result.skipped) {
        console.log(`Skipped: ${result.reason} (run ${result.runId})`);
      } else if (result.repaired) {
        console.log(`Repaired and published partial run ${result.runId}: ${result.recordCount} records, ${result.excludedCount} excluded, ${result.bugFixCount} bug fixes.`);
      } else {
        console.log(`Synced run ${result.runId}: ${result.recordCount} records, ${result.excludedCount} excluded, ${result.bugFixCount} bug fixes.`);
      }
      if (result.prunedRunIds?.length) {
        console.log(`Retention prune: deleted ${result.prunedRunIds.length} old complete run(s) beyond the newest ${BRAIN_RUN_RETENTION_KEEP} complete: ${result.prunedRunIds.join(", ")}`);
      }
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
