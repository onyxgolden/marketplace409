// Minimal read-back layer proving the persisted index is genuinely queryable by application code,
// not just the sync script. Deliberately thin: Phase 2's actual query engine (ranking, matching,
// excerpt resolution) still reads the local JSON manifest and is unchanged by this phase -- unifying
// the two is a real design decision left for a later phase, not assumed here (see the Phase 3 report).
//
// Read-back correctness (#960 fix-forward, ChatGPT post-merge re-review Dec 28):
//  1. A non-null completed_at alone is NOT proof of a verified run. The pre-fence publisher
//     (migration 20261228150000) could stamp that marker before child immutability/content
//     verification existed, and the fencing migration (20261228220000, file-only until Jason
//     applies it) deliberately leaves such rows with null digests. Freezing them later does not
//     retrospectively verify them. Only positive fenced evidence -- completed_at PLUS the
//     child-content and bug-catalog digests PLUS exact expected child counts, all stamped by
//     the fenced publish path -- may be presented as the verified published index. A marked
//     row without that evidence is "legacy-unverified": never served, but left in place for
//     the existing retention/recovery policy. If the fencing schema is not applied yet, the
//     digest columns do not exist and read-back reports "schema-not-ready" explicitly instead
//     of falling back to marker-only selection.
//  2. Selecting a run and reading its children are separate REST requests, and the retention
//     prune can cascade-delete the selected run between them (enough newer generations
//     publishing mid-read). Missing/short pages must never be labelled complete.
//     fetchVerifiedRunSnapshot binds the consumed data to the selected generation: exact
//     fetched lengths, then a post-read re-verification of the run's identity/existence and
//     exact child counts, with a bounded restart (reselect the newest verified run) and an
//     explicit degraded refusal when no attempt verifies.

const DIGEST_PATTERN = /^[0-9a-f]{32}$/;
const IDENTITY_COLUMNS = ["child_content_digest", "bug_catalog_digest"];

/** The fencing migration (20261228220000) is not applied: identity columns absent. */
export class BrainSchemaNotReadyError extends Error {
  constructor(message) {
    super(message);
    this.name = "BrainSchemaNotReadyError";
    this.code = "BRAIN_SCHEMA_NOT_READY";
    this.status = "schema-not-ready";
  }
}

/** No bounded attempt produced a snapshot that re-verified after reading. */
export class BrainSnapshotDegradedError extends Error {
  constructor(message, attempts) {
    super(message);
    this.name = "BrainSnapshotDegradedError";
    this.code = "BRAIN_SNAPSHOT_DEGRADED";
    this.status = "degraded";
    this.attempts = attempts;
  }
}

// Internal: the selected generation changed/vanished/short-read mid-snapshot; restartable.
class SnapshotMismatchError extends Error {}

function isMissingIdentityColumnError(error) {
  if (!error) return false;
  const message = String(error.message ?? "");
  const mentionsIdentityColumn = IDENTITY_COLUMNS.some((column) => message.includes(column));
  if (!mentionsIdentityColumn) return false;
  return error.code === "42703" // Postgres undefined_column
    || error.code === "PGRST204" // PostgREST schema-cache miss
    || /does not exist|schema cache|could not find/i.test(message);
}

/**
 * Positive fenced/verified evidence for a run row: published by the fenced path, which
 * stamps completed_at only after count + content-digest verification and freezes children.
 * bug_catalog_head is bound inside child_content_digest and may legitimately be null, so
 * it is not required separately. Anything less -- including a pre-fence completed_at with
 * null digests -- is unverified, however complete it looks.
 */
export function isVerifiedFencedRun(run) {
  if (!run || !run.completed_at) return false;
  if (!DIGEST_PATTERN.test(run.child_content_digest ?? "")) return false;
  if (!DIGEST_PATTERN.test(run.bug_catalog_digest ?? "")) return false;
  return [run.expected_record_count, run.expected_excluded_count, run.expected_bug_fix_count]
    .every((count) => Number.isInteger(count) && count >= 0);
}

// The latest VERIFIED COMPLETE run: positive fenced evidence only (see header), never a
// bare completed_at marker. Ordering matches the retention ranking (generated_at,
// created_at, id -- all descending), so a newer pre-fence marked row is skipped in favour
// of the newest fenced row behind it. Returns null when no fenced run exists; throws
// BrainSchemaNotReadyError when the fencing columns are absent (migration not applied) so
// callers can say so explicitly instead of silently serving marker-only rows.
export async function fetchLatestRun(supabaseClient) {
  const { data, error } = await supabaseClient
    .from("engineering_brain_runs")
    .select("*")
    .not("completed_at", "is", null)
    .not("child_content_digest", "is", null)
    .not("bug_catalog_digest", "is", null)
    .not("expected_record_count", "is", null)
    .not("expected_excluded_count", "is", null)
    .not("expected_bug_fix_count", "is", null)
    .order("generated_at", { ascending: false })
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    if (isMissingIdentityColumnError(error)) {
      throw new BrainSchemaNotReadyError(
        `Engineering brain fencing schema is not applied yet (${error.message}); ` +
        "refusing to treat a bare completed_at marker as verified.",
      );
    }
    throw new Error(`Failed to fetch the latest run: ${error.message}`);
  }
  // Defence in depth: the filters above should make this unreachable against a real
  // database, but a row that somehow lacks positive evidence is never served as verified.
  if (data && !isVerifiedFencedRun(data)) return null;
  return data;
}

async function fetchLatestAnyRun(supabaseClient) {
  const { data, error } = await supabaseClient
    .from("engineering_brain_runs")
    .select("*")
    .order("generated_at", { ascending: false })
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`Failed to fetch the latest run: ${error.message}`);
  return data;
}

function classifyUnverifiedRun(run) {
  if (!run) return null;
  if (isVerifiedFencedRun(run)) return null;
  // A completion marker without fenced evidence is a pre-fence mark: legacy-unverified,
  // distinct from a run still being written. Neither may be presented as published.
  if (run.completed_at) return "legacy-unverified";
  // Legacy = written before completion markers/expected counts existed; in-progress =
  // claimed by a sync (expected counts stamped) but not yet published.
  const legacy = run.expected_record_count == null
    && run.expected_excluded_count == null
    && run.expected_bug_fix_count == null;
  return legacy ? "legacy-unverified" : "in-progress";
}

/**
 * Read-back status distinguishing the last verified fenced run from any newer
 * legacy/in-progress run. `run` is the fenced run to serve (or null); `status` is
 * "complete" when one exists, otherwise "legacy-unverified" / "in-progress" / "none" /
 * "schema-not-ready" describing why nothing may be served. The newest unverified run is
 * returned separately and must be labelled as such -- never silently served as published.
 */
export async function fetchLatestRunStatus(supabaseClient) {
  let completeRun = null;
  let schemaNotReady = false;
  try {
    completeRun = await fetchLatestRun(supabaseClient);
  } catch (error) {
    if (!(error instanceof BrainSchemaNotReadyError)) throw error;
    schemaNotReady = true;
  }
  const latestAnyRun = await fetchLatestAnyRun(supabaseClient);
  const newerUnverifiedRun = latestAnyRun
    && latestAnyRun.id !== completeRun?.id
    && !isVerifiedFencedRun(latestAnyRun)
    ? latestAnyRun
    : null;
  if (completeRun) {
    return {
      run: completeRun,
      status: "complete",
      newerUnverifiedRun,
      newerUnverifiedStatus: classifyUnverifiedRun(newerUnverifiedRun),
    };
  }
  if (schemaNotReady) {
    return {
      run: null,
      status: "schema-not-ready",
      newerUnverifiedRun: latestAnyRun,
      newerUnverifiedStatus: classifyUnverifiedRun(latestAnyRun),
    };
  }
  return {
    run: null,
    status: classifyUnverifiedRun(latestAnyRun) ?? "none",
    newerUnverifiedRun: latestAnyRun,
    newerUnverifiedStatus: classifyUnverifiedRun(latestAnyRun),
  };
}

export async function fetchRecordsForRun(supabaseClient, runId, { sourceType, authorityLevel, symbolOrSection, limit = 1000 } = {}) {
  let query = supabaseClient.from("engineering_brain_records").select("*").eq("run_id", runId).limit(limit);
  if (sourceType) query = query.eq("source_type", sourceType);
  if (authorityLevel) query = query.eq("authority_level", authorityLevel);
  if (symbolOrSection) query = query.eq("symbol_or_section", symbolOrSection);
  const { data, error } = await query;
  if (error) throw new Error(`Failed to fetch records: ${error.message}`);
  return data;
}

const DEFAULT_PAGE_SIZE = 1000;

// Supabase/PostgREST silently caps a response at its own server-side row limit regardless of the
// `.limit(n)` requested in the query -- a plain single-page fetch with a large `limit` looks correct
// locally (small test fixtures never hit the cap) but truncates real data, dropping whichever
// source_types happen to sync after the cap in insertion order. Paginate with `.range()` instead,
// ordered by the table's own `id` for a stable cursor, until a short page proves there's no more.
export async function fetchAllRecordsForRun(supabaseClient, runId, { sourceType, authorityLevel, symbolOrSection, columns = "*", pageSize = DEFAULT_PAGE_SIZE } = {}) {
  const records = [];
  let from = 0;
  for (;;) {
    let query = supabaseClient
      .from("engineering_brain_records")
      .select(columns)
      .eq("run_id", runId)
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (sourceType) query = query.eq("source_type", sourceType);
    if (authorityLevel) query = query.eq("authority_level", authorityLevel);
    if (symbolOrSection) query = query.eq("symbol_or_section", symbolOrSection);
    const { data, error } = await query;
    if (error) throw new Error(`Failed to fetch records: ${error.message}`);
    records.push(...data);
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return records;
}

export async function fetchExcludedForRun(supabaseClient, runId, { pageSize = DEFAULT_PAGE_SIZE } = {}) {
  const excluded = [];
  let from = 0;
  for (;;) {
    const { data, error } = await supabaseClient
      .from("engineering_brain_excluded")
      .select("*")
      .eq("run_id", runId)
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`Failed to fetch excluded rows: ${error.message}`);
    excluded.push(...data);
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return excluded;
}

// Paginated like records: a single fetch would silently truncate at the PostgREST row
// cap, and a truncated catalog must never pass as the complete one. Ordered newest
// first (date desc, id asc tiebreak) for a stable cursor across pages.
export async function fetchBugFixesForRun(supabaseClient, runId, { pageSize = DEFAULT_PAGE_SIZE } = {}) {
  const bugFixes = [];
  let from = 0;
  for (;;) {
    const { data, error } = await supabaseClient
      .from("engineering_brain_bug_fixes")
      .select("*")
      .eq("run_id", runId)
      .order("date", { ascending: false })
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`Failed to fetch bug fixes: ${error.message}`);
    bugFixes.push(...data);
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return bugFixes;
}

// Exact row counts via Postgres's own count, not by fetching rows and measuring the array length --
// fetchRecordsForRun's default `limit: 1000` would silently undercount this repo's 4,400+ records,
// which is exactly the kind of "looked successful, was actually wrong" failure a sync verification
// step exists to catch. `{ head: true }` means Postgres never sends the rows themselves, just the count.
export async function countRecordsForRun(supabaseClient, runId) {
  const { count, error } = await supabaseClient
    .from("engineering_brain_records")
    .select("*", { count: "exact", head: true })
    .eq("run_id", runId);
  if (error) throw new Error(`Failed to count records: ${error.message}`);
  return count;
}

export async function countExcludedForRun(supabaseClient, runId) {
  const { count, error } = await supabaseClient
    .from("engineering_brain_excluded")
    .select("*", { count: "exact", head: true })
    .eq("run_id", runId);
  if (error) throw new Error(`Failed to count excluded rows: ${error.message}`);
  return count;
}

export async function countBugFixesForRun(supabaseClient, runId) {
  const { count, error } = await supabaseClient
    .from("engineering_brain_bug_fixes")
    .select("*", { count: "exact", head: true })
    .eq("run_id", runId);
  if (error) throw new Error(`Failed to count bug fixes: ${error.message}`);
  return count;
}

const RUN_IDENTITY_FIELDS = [
  "id",
  "commit_sha",
  "index_content_hash",
  "generated_at",
  "completed_at",
  "child_content_digest",
  "bug_catalog_digest",
  "bug_catalog_head",
  "expected_record_count",
  "expected_excluded_count",
  "expected_bug_fix_count",
];

// Post-read generation check: the exact selected run must still exist with identical
// identity, and the exact counts of every consumed child set must still match the
// expected counts stamped at publish. Children of a fenced run are trigger-immutable
// while the run exists and the prune cascade removes the whole generation at once, so
// exact fetched lengths + this re-verification prove the data in hand is the complete
// selected snapshot -- a prune before/during pagination shows up as a short read, a
// missing run, or a count mismatch, never as a silently complete partial answer.
async function verifyRunGenerationAfterRead(supabaseClient, run, consumed) {
  const { data: current, error } = await supabaseClient
    .from("engineering_brain_runs")
    .select("*")
    .eq("id", run.id)
    .maybeSingle();
  if (error) throw new Error(`Failed to re-verify the selected run: ${error.message}`);
  if (!current) {
    throw new SnapshotMismatchError(`run ${run.id} no longer exists (pruned during read-back)`);
  }
  if (!isVerifiedFencedRun(current)
    || RUN_IDENTITY_FIELDS.some((field) => (current[field] ?? null) !== (run[field] ?? null))) {
    throw new SnapshotMismatchError(`run ${run.id} identity changed during read-back`);
  }
  const checks = [];
  if (consumed.records) checks.push(["records", countRecordsForRun(supabaseClient, run.id), run.expected_record_count]);
  if (consumed.excluded) checks.push(["excluded", countExcludedForRun(supabaseClient, run.id), run.expected_excluded_count]);
  if (consumed.bugFixes) checks.push(["bug fixes", countBugFixesForRun(supabaseClient, run.id), run.expected_bug_fix_count]);
  for (const [label, countPromise, expected] of checks) {
    const count = await countPromise;
    if (count !== expected) {
      throw new SnapshotMismatchError(
        `run ${run.id} ${label} count ${count} no longer matches expected ${expected} (pruned during read-back)`,
      );
    }
  }
}

function requireExactLength(label, rows, expected, runId) {
  if (!Array.isArray(rows) || rows.length !== expected) {
    throw new SnapshotMismatchError(
      `run ${runId} ${label} read returned ${Array.isArray(rows) ? rows.length : "no"} rows, expected exactly ${expected} (pruned or truncated during read-back)`,
    );
  }
}

/**
 * One consistent, verified snapshot of the newest fenced run and the child sets the
 * caller consumes. Each attempt selects the newest verified run, reads the requested
 * children, and re-verifies generation/existence/counts after the read. A mismatch
 * (retention prune landing before or during pagination) restarts from selection, up to
 * `maxAttempts`; exhausting them throws BrainSnapshotDegradedError -- an explicit
 * degraded refusal, never a partial answer labelled complete.
 *
 * `optionalBugFixes` is for enrichment-only catalogs (query route): the required sets
 * verify first, then the catalog is read and verified separately; any catalog failure
 * yields `bugFixes: []` with `bugCatalogStatus: "degraded"` instead of silently empty.
 *
 * When no verified run may be served, returns the fetchLatestRunStatus result with
 * null child sets and status "legacy-unverified" / "in-progress" / "none" /
 * "schema-not-ready".
 */
export async function fetchVerifiedRunSnapshot(supabaseClient, {
  recordColumns = "*",
  pageSize = DEFAULT_PAGE_SIZE,
  maxAttempts = 3,
  includeRecords = true,
  includeExcluded = false,
  includeBugFixes = false,
  optionalBugFixes = false,
} = {}) {
  const attempts = Math.max(1, Math.floor(maxAttempts) || 1);
  let lastMismatch = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const runStatus = await fetchLatestRunStatus(supabaseClient);
    const run = runStatus.run;
    if (!run) {
      return {
        ...runStatus,
        records: null,
        excluded: null,
        bugFixes: null,
        bugCatalogStatus: null,
        attempts: attempt,
      };
    }
    try {
      const records = includeRecords
        ? await fetchAllRecordsForRun(supabaseClient, run.id, { columns: recordColumns, pageSize })
        : null;
      if (records) requireExactLength("records", records, run.expected_record_count, run.id);
      const excluded = includeExcluded
        ? await fetchExcludedForRun(supabaseClient, run.id, { pageSize })
        : null;
      if (excluded) requireExactLength("excluded", excluded, run.expected_excluded_count, run.id);
      const bugFixes = includeBugFixes && !optionalBugFixes
        ? await fetchBugFixesForRun(supabaseClient, run.id, { pageSize })
        : null;
      if (bugFixes) requireExactLength("bug fixes", bugFixes, run.expected_bug_fix_count, run.id);
      await verifyRunGenerationAfterRead(supabaseClient, run, {
        records: Boolean(records),
        excluded: Boolean(excluded),
        bugFixes: Boolean(bugFixes),
      });

      let optionalCatalog = null;
      let bugCatalogStatus = bugFixes ? "complete" : null;
      if (includeBugFixes && optionalBugFixes) {
        try {
          optionalCatalog = await fetchBugFixesForRun(supabaseClient, run.id, { pageSize });
          requireExactLength("bug fixes", optionalCatalog, run.expected_bug_fix_count, run.id);
          await verifyRunGenerationAfterRead(supabaseClient, run, { bugFixes: true });
          bugCatalogStatus = "complete";
        } catch {
          // Enrichment only: the required snapshot above already verified complete.
          // Say the catalog is degraded; never present empty as a complete catalog.
          optionalCatalog = [];
          bugCatalogStatus = "degraded";
        }
      }
      return {
        ...runStatus,
        records,
        excluded,
        bugFixes: bugFixes ?? optionalCatalog,
        bugCatalogStatus,
        attempts: attempt,
      };
    } catch (error) {
      if (!(error instanceof SnapshotMismatchError)) throw error;
      lastMismatch = error;
      // Bounded restart: reselect the newest verified generation and read it whole.
    }
  }
  throw new BrainSnapshotDegradedError(
    `Engineering brain read-back could not verify a complete snapshot after ${attempts} attempt(s): ${lastMismatch?.message ?? "snapshot changed during read"}`,
    attempts,
  );
}
