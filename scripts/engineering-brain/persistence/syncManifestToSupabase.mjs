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
    .select("id, completed_at, expected_record_count, expected_excluded_count, expected_bug_fix_count")
    .eq("commit_sha", commitSha)
    .eq("index_content_hash", indexContentHash)
    .maybeSingle();
  if (error) throw new Error(`Failed to check for an existing run: ${error.message}`);
  return data ?? null;
}

export function manifestToRunRow(manifest, runId, expectedCounts) {
  if (
    !expectedCounts
    || !Number.isInteger(expectedCounts.recordCount) || expectedCounts.recordCount < 0
    || !Number.isInteger(expectedCounts.excludedCount) || expectedCounts.excludedCount < 0
    || !Number.isInteger(expectedCounts.bugFixCount) || expectedCounts.bugFixCount < 0
  ) {
    throw new Error("Refusing to insert a brain run without exact expected child counts: publication could never verify completeness.");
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
    // child counts against these expected counts in the same transaction as the prune.
    completed_at: null,
    expected_record_count: expectedCounts.recordCount,
    expected_excluded_count: expectedCounts.excludedCount,
    expected_bug_fix_count: expectedCounts.bugFixCount,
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

/**
 * Build the bug catalog for a repository checkout. Throws loudly when git
 * history is unreadable -- a sync that silently writes zero bug rows would
 * look successful while leaving the Brain's failure memory empty.
 */
export function buildBugCatalogRecords(repositoryRoot) {
  return buildCatalog({ root: repositoryRoot }).records;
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

export async function syncManifestToSupabase({ supabaseClient, manifest, repositoryRoot = process.cwd(), bugCatalogRecords = null }) {
  // Build everything (including the bug catalog) before touching the database, so the parent
  // row can be stamped with exact expected child counts and a catalog failure leaves no
  // partial parent behind.
  const bugRecords = bugCatalogRecords === null ? buildBugCatalogRecords(repositoryRoot) : bugCatalogRecords;
  const recordRowsFor = (runId) => manifest.records.map((record, index) => manifestRecordToRow(record, runId, index));
  const excludedRowsFor = (runId) => (manifest.excluded || []).map((excluded, index) => manifestExcludedToRow(excluded, runId, index));
  const bugRowsFor = (runId) => bugRecords.map((record, index) => bugRecordToRow(record, runId, index));
  const expectedCounts = {
    recordCount: manifest.records.length,
    excludedCount: (manifest.excluded || []).length,
    bugFixCount: bugRecords.length,
  };

  const existing = await findExistingRunRecord(supabaseClient, {
    commitSha: manifest.commit_sha,
    indexContentHash: manifest.index_content_hash,
  });
  if (existing) return finishExistingRun(supabaseClient, existing, { expectedCounts, recordRowsFor, excludedRowsFor, bugRowsFor });

  const runId = `engbrain_run_${manifest.commit_sha.slice(0, 12)}_${Date.now()}`;
  const runRow = manifestToRunRow(manifest, runId, expectedCounts);
  const { error: runError } = await supabaseClient.from("engineering_brain_runs").insert(runRow);
  if (runError) {
    // A concurrent sync of the exact same manifest won the parent insert. Adopt its run and
    // go through the same completion check instead of failing or double-writing.
    if (isUniqueViolation(runError)) {
      const raced = await findExistingRunRecord(supabaseClient, {
        commitSha: manifest.commit_sha,
        indexContentHash: manifest.index_content_hash,
      });
      if (raced) return finishExistingRun(supabaseClient, raced, { expectedCounts, recordRowsFor, excludedRowsFor, bugRowsFor });
    }
    throw new Error(`Failed to insert run: ${runError.message}`);
  }

  await writeChildRows(supabaseClient, {
    runId,
    recordRows: recordRowsFor(runId),
    excludedRows: excludedRowsFor(runId),
    bugRows: bugRowsFor(runId),
    repair: false,
  });

  // Publication + retention prune last, atomically in the RPC, only after every child batch
  // succeeded -- and the RPC re-verifies counts before stamping completed_at or deleting
  // anything. A failure here throws loudly; the run stays unpublished (completed_at null),
  // so an exact retry repairs/publishes instead of skipping past it.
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

async function finishExistingRun(supabaseClient, existing, { expectedCounts, recordRowsFor, excludedRowsFor, bugRowsFor }) {
  if (existing.completed_at) {
    // Verified complete at publication. Still publish+prune (idempotent in the RPC, which
    // re-verifies counts first): if a previous sync published but its prune was interrupted
    // by a later failure, or older complete runs accumulated, a re-sync retries the prune
    // instead of skipping past the backlog forever. The existing run is protected inside
    // the RPC, so a skipped sync never deletes the run it just reported.
    const prune = await publishAndPruneBrainRun(supabaseClient, { runId: existing.id });
    return { skipped: true, repaired: false, runId: existing.id, reason: "This exact commit + index content hash is already synced and published complete.", prunedRunIds: prune.prunedRunIds };
  }

  // Partial / in-progress / legacy-unverified parent: NEVER skip and NEVER prune on its
  // behalf until it is repaired and published. Stamp the expected counts from this exact
  // manifest + catalog (records/excluded are pinned by the content hash; the bug catalog is
  // rebuilt from the checkout), upsert every child row to the manifest's exact content,
  // then publish. Only the publish RPC may prune, and only after counts verify -- so the
  // older complete recovery snapshots survive every failure on this path.
  const { data: stamped, error: stampError } = await supabaseClient
    .from("engineering_brain_runs")
    .update({
      expected_record_count: expectedCounts.recordCount,
      expected_excluded_count: expectedCounts.excludedCount,
      expected_bug_fix_count: expectedCounts.bugFixCount,
    })
    .eq("id", existing.id)
    .is("completed_at", null)
    .select("id");
  if (stampError) throw new Error(`Failed to stamp expected child counts on partial run ${existing.id}: ${stampError.message}`);
  if (!Array.isArray(stamped) || stamped.length === 0) {
    // A concurrent sync published this run between our check and the stamp (the update only
    // matches unpublished rows). Do not touch its children now that it is complete; take the
    // idempotent publish+prune path instead.
    const prune = await publishAndPruneBrainRun(supabaseClient, { runId: existing.id });
    return { skipped: true, repaired: false, runId: existing.id, reason: "This exact commit + index content hash was published complete by a concurrent sync.", prunedRunIds: prune.prunedRunIds };
  }

  await writeChildRows(supabaseClient, {
    runId: existing.id,
    recordRows: recordRowsFor(existing.id),
    excludedRows: excludedRowsFor(existing.id),
    bugRows: bugRowsFor(existing.id),
    repair: true,
  });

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
