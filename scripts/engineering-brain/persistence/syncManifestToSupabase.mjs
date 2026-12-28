import fs from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";

import { buildCatalog } from "../buildBugCatalog.mjs";

const DEFAULT_MANIFEST_PATH = path.join("engineering-brain", "index-manifest.json");
const BATCH_SIZE = 500;

// Retention: each sync appends a full snapshot (~16MB of records), and nothing ever removed the
// old ones -- by Dec 27, 2026 engineering_brain_records held 58 snapshots / 931MB and blew the
// Supabase quota; it was trimmed by hand to the newest 2 runs. Keep that bound automatically:
// after every sync, delete all but the newest BRAIN_RUN_RETENTION_KEEP runs. Deleting a run row
// cascades to its records/excluded/bug-fix rows (on delete cascade in the persistence
// migrations), so the prune only ever deletes from engineering_brain_runs -- it never touches
// tenant, ledger, or any other table.
export const BRAIN_RUN_RETENTION_KEEP = 2;
const PRUNE_LIST_PAGE_SIZE = 1000;
const PRUNE_DELETE_BATCH_SIZE = 10;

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

// Idempotent: re-syncing the same commit+index_content_hash is a safe no-op. The migration's unique
// (commit_sha, index_content_hash) constraint is what actually enforces this at the database level;
// this check just avoids a wasted round-trip preparing thousands of rows only to have Postgres
// reject the insert.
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

export function manifestToRunRow(manifest, runId) {
  return {
    id: runId,
    commit_sha: manifest.commit_sha,
    extractor_version: manifest.extractor_version,
    schema_version: manifest.schema_version,
    index_content_hash: manifest.index_content_hash,
    generated_at: manifest.generated_at,
    counts: manifest.counts,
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

function runTimestamp(value) {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Pure selection of which runs a retention prune may delete. Fail-safe by construction:
 * - keepCount below 2 is refused outright, so a bad caller can never prune down to (or past)
 *   the newest run;
 * - the newest run (by generated_at, the same ordering fetchLatestRun reads with) is always
 *   kept, as is protectRunId (the run this sync just wrote or found) even if an out-of-order
 *   manifest ranks it below the keep window;
 * - any row with a missing/duplicate id or an unparseable generated_at aborts the whole
 *   selection (throws) rather than deleting based on data we cannot order reliably.
 */
export function selectRunsToPrune(runs, { keepCount = BRAIN_RUN_RETENTION_KEEP, protectRunId = null } = {}) {
  if (!Number.isInteger(keepCount) || keepCount < 2) {
    throw new Error(`Refusing brain-sync retention prune with keepCount ${keepCount}: at least the newest 2 runs must be kept.`);
  }
  if (!Array.isArray(runs)) {
    throw new Error("Refusing brain-sync retention prune: run list is not an array.");
  }
  const seenIds = new Set();
  for (const run of runs) {
    if (!run || typeof run.id !== "string" || run.id.length === 0) {
      throw new Error("Refusing brain-sync retention prune: a run row has no id.");
    }
    if (seenIds.has(run.id)) {
      throw new Error(`Refusing brain-sync retention prune: duplicate run id ${run.id} in run list.`);
    }
    seenIds.add(run.id);
    if (runTimestamp(run.generated_at) === null) {
      throw new Error(`Refusing brain-sync retention prune: run ${run.id} has an unparseable generated_at.`);
    }
  }
  if (protectRunId !== null && !seenIds.has(protectRunId)) {
    throw new Error(`Refusing brain-sync retention prune: protected run ${protectRunId} is not in the run list.`);
  }

  const newestFirst = [...runs].sort((a, b) => {
    const byGenerated = runTimestamp(b.generated_at) - runTimestamp(a.generated_at);
    if (byGenerated !== 0) return byGenerated;
    const byCreated = (runTimestamp(b.created_at) ?? -Infinity) - (runTimestamp(a.created_at) ?? -Infinity);
    if (byCreated !== 0) return byCreated;
    return b.id.localeCompare(a.id);
  });

  const keepIds = new Set(newestFirst.slice(0, keepCount).map((run) => run.id));
  if (newestFirst.length > 0) keepIds.add(newestFirst[0].id);
  if (protectRunId !== null) keepIds.add(protectRunId);
  return newestFirst.filter((run) => !keepIds.has(run.id)).map((run) => run.id);
}

/**
 * Delete every engineering_brain_runs row beyond the newest keepCount (plus protectRunId).
 * Child rows go with it via on-delete-cascade; no other table is written. The run list is
 * paginated with .range() because PostgREST caps a response at its server-side row limit --
 * a single fetch would silently miss older runs once the table outgrew the cap.
 */
export async function pruneOldBrainRuns(supabaseClient, { keepCount = BRAIN_RUN_RETENTION_KEEP, protectRunId = null, pageSize = PRUNE_LIST_PAGE_SIZE } = {}) {
  const runs = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabaseClient
      .from("engineering_brain_runs")
      .select("id, generated_at, created_at")
      .order("generated_at", { ascending: false })
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`Failed to list runs for retention prune: ${error.message}`);
    if (!Array.isArray(data)) throw new Error("Failed to list runs for retention prune: response was not a list.");
    runs.push(...data);
    if (data.length < pageSize) break;
  }

  const pruneIds = selectRunsToPrune(runs, { keepCount, protectRunId });
  for (const batch of chunk(pruneIds, PRUNE_DELETE_BATCH_SIZE)) {
    const { error } = await supabaseClient.from("engineering_brain_runs").delete().in("id", batch);
    if (error) throw new Error(`Failed to prune old brain runs (${batch.join(", ")}): ${error.message}`);
  }
  return { keptRunCount: runs.length - pruneIds.length, prunedRunIds: pruneIds };
}

export async function syncManifestToSupabase({ supabaseClient, manifest, repositoryRoot = process.cwd(), bugCatalogRecords = null }) {
  const existingRunId = await findExistingRun(supabaseClient, {
    commitSha: manifest.commit_sha,
    indexContentHash: manifest.index_content_hash,
  });
  if (existingRunId) {
    // Still prune on the skipped path: if a previous sync inserted its run but its prune
    // failed (or predates retention), a re-sync of the same commit must retry the prune
    // instead of skipping past the backlog forever. The existing run is protected, so a
    // skipped sync never deletes the run it just reported.
    const prune = await pruneOldBrainRuns(supabaseClient, { protectRunId: existingRunId });
    return { skipped: true, runId: existingRunId, reason: "This exact commit + index content hash is already synced.", prunedRunIds: prune.prunedRunIds };
  }

  const runId = `engbrain_run_${manifest.commit_sha.slice(0, 12)}_${Date.now()}`;
  const runRow = manifestToRunRow(manifest, runId);
  const { error: runError } = await supabaseClient.from("engineering_brain_runs").insert(runRow);
  if (runError) throw new Error(`Failed to insert run: ${runError.message}`);

  const recordRows = manifest.records.map((record, index) => manifestRecordToRow(record, runId, index));
  for (const batch of chunk(recordRows, BATCH_SIZE)) {
    const { error } = await supabaseClient.from("engineering_brain_records").insert(batch);
    if (error) throw new Error(`Failed to insert a batch of records: ${error.message}`);
  }

  const excludedRows = (manifest.excluded || []).map((excluded, index) => manifestExcludedToRow(excluded, runId, index));
  for (const batch of chunk(excludedRows, BATCH_SIZE)) {
    const { error } = await supabaseClient.from("engineering_brain_excluded").insert(batch);
    if (error) throw new Error(`Failed to insert a batch of excluded rows: ${error.message}`);
  }

  const bugRecords = bugCatalogRecords === null ? buildBugCatalogRecords(repositoryRoot) : bugCatalogRecords;
  const bugRows = bugRecords.map((record, index) => bugRecordToRow(record, runId, index));
  for (const batch of chunk(bugRows, BATCH_SIZE)) {
    const { error } = await supabaseClient.from("engineering_brain_bug_fixes").insert(batch);
    if (error) throw new Error(`Failed to insert a batch of bug-fix rows: ${error.message}`);
  }

  // Retention prune last, only after the new snapshot is fully written, and never deleting
  // the run just synced. A prune failure throws loudly (the run itself is safely synced and
  // a re-sync will skip the insert and retry the prune) rather than letting the table grow
  // back into the quota silently.
  const prune = await pruneOldBrainRuns(supabaseClient, { protectRunId: runId });

  return { skipped: false, runId, recordCount: recordRows.length, excludedCount: excludedRows.length, bugFixCount: bugRows.length, prunedRunIds: prune.prunedRunIds };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const manifestPath = process.argv[2] || DEFAULT_MANIFEST_PATH;
  const manifest = loadManifestFromDisk(manifestPath);
  const supabaseClient = createSupabaseServiceClient();
  syncManifestToSupabase({ supabaseClient, manifest, repositoryRoot: process.cwd() })
    .then((result) => {
      if (result.skipped) {
        console.log(`Skipped: ${result.reason} (run ${result.runId})`);
      } else {
        console.log(`Synced run ${result.runId}: ${result.recordCount} records, ${result.excludedCount} excluded, ${result.bugFixCount} bug fixes.`);
      }
      if (result.prunedRunIds?.length) {
        console.log(`Retention prune: deleted ${result.prunedRunIds.length} old run(s) beyond the newest ${BRAIN_RUN_RETENTION_KEEP}: ${result.prunedRunIds.join(", ")}`);
      }
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
