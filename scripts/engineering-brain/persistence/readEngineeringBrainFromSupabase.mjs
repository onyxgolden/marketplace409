// Minimal read-back layer proving the persisted index is genuinely queryable by application code,
// not just the sync script. Deliberately thin: Phase 2's actual query engine (ranking, matching,
// excerpt resolution) still reads the local JSON manifest and is unchanged by this phase -- unifying
// the two is a real design decision left for a later phase, not assumed here (see the Phase 3 report).

// The latest VERIFIED COMPLETE run (#944 fix-forward): completed_at is stamped only by the
// publish RPC after count + content-digest verification, and published children are
// trigger-frozen, so this is the only run read-back may present as the published index.
// Ordering matches the retention ranking (generated_at, created_at, id -- all descending).
// Returns null when no complete run exists yet; callers that need to explain why use
// fetchLatestRunStatus instead of silently presenting a partial/legacy latest run.
export async function fetchLatestRun(supabaseClient) {
  const { data, error } = await supabaseClient
    .from("engineering_brain_runs")
    .select("*")
    .not("completed_at", "is", null)
    .order("generated_at", { ascending: false })
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`Failed to fetch the latest run: ${error.message}`);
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
  // Legacy = written before completion markers/expected counts existed; in-progress =
  // claimed by a sync (expected counts stamped) but not yet published. Neither may be
  // presented as the published index.
  const legacy = run.expected_record_count == null
    && run.expected_excluded_count == null
    && run.expected_bug_fix_count == null;
  return legacy ? "legacy-unverified" : "in-progress";
}

/**
 * Read-back status distinguishing the last verified complete run from any newer
 * legacy/in-progress run. `run` is the complete run to serve (or null); `status` is
 * "complete" when one exists, otherwise "legacy-unverified" / "in-progress" / "none"
 * describing the newest unverified run, which is returned separately and must be
 * labelled as such -- never silently served as published.
 */
export async function fetchLatestRunStatus(supabaseClient) {
  const [completeRun, latestAnyRun] = await Promise.all([
    fetchLatestRun(supabaseClient),
    fetchLatestAnyRun(supabaseClient),
  ]);
  const newerUnverifiedRun = latestAnyRun && !latestAnyRun.completed_at ? latestAnyRun : null;
  if (completeRun) {
    return {
      run: completeRun,
      status: "complete",
      newerUnverifiedRun,
      newerUnverifiedStatus: classifyUnverifiedRun(newerUnverifiedRun),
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

export async function fetchExcludedForRun(supabaseClient, runId) {
  const { data, error } = await supabaseClient.from("engineering_brain_excluded").select("*").eq("run_id", runId);
  if (error) throw new Error(`Failed to fetch excluded rows: ${error.message}`);
  return data;
}

// The bug catalog is small (tens to low hundreds of rows): a single ordered
// fetch is fine, no pagination needed.
export async function fetchBugFixesForRun(supabaseClient, runId) {
  const { data, error } = await supabaseClient
    .from("engineering_brain_bug_fixes")
    .select("*")
    .eq("run_id", runId)
    .order("date", { ascending: false });
  if (error) throw new Error(`Failed to fetch bug fixes: ${error.message}`);
  return data;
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
