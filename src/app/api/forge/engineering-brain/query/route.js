import { NextResponse } from "next/server";

import { createClient } from "@/lib/supabase/server";
import { ProgrammerAuthorizationApplication } from "@/application/developer/ProgrammerAuthorizationApplication";

import { fetchLatestRunStatus, fetchAllRecordsForRun, fetchBugFixesForRun } from "../../../../../../scripts/engineering-brain/persistence/readEngineeringBrainFromSupabase.mjs";
import { runQuery } from "../../../../../../scripts/engineering-brain/query/runQuery.mjs";
import { searchBugCatalog } from "../../../../../../scripts/engineering-brain/query/searchBugCatalog.mjs";

const RECORD_COLUMNS = "source_path, source_type, symbol_or_section, commit_sha, content_hash, content_tokens, authority_level, version, details";

// Uses the caller's own cookie-based session (not a service-role key) -- RLS's is_forge_programmer()
// check does the real enforcement here, the same predicate Postgres itself trusts, so this route
// can never grant more than the database already would. 404, not 403, on an unauthorized request:
// same "don't reveal this exists" behavior as /forge/developer's own page-level notFound() gate.
//
// Excerpts are never resolved here (resolveExcerpts: false) -- excerpt resolution re-fetches source
// via `git show` against the local repository, which a deployed Vercel function has no access to.
// Results carry full citations (path, symbol, authority, commit, hash) but no inline content
// preview; that trade was made explicitly rather than extending the schema to store raw source text
// a second time.
export async function GET(request) {
  const supabase = await createClient();
  const authorization = await new ProgrammerAuthorizationApplication({ supabase }).loadAuthorization();
  if (!authorization.ok || !authorization.authorized) {
    return NextResponse.json({ error: "Not found." }, { status: 404 });
  }

  const { searchParams } = new URL(request.url);
  const queryText = searchParams.get("q") || "";
  const filters = {};
  if (searchParams.get("sourceType")) filters.sourceType = searchParams.get("sourceType");
  if (searchParams.get("authorityLevel")) filters.authorityLevel = searchParams.get("authorityLevel");
  if (searchParams.get("table")) filters.table = searchParams.get("table");
  const maxResultsParam = Number(searchParams.get("maxResults"));
  const maxResults = Number.isFinite(maxResultsParam) && maxResultsParam > 0 ? Math.min(maxResultsParam, 100) : 30;

  // Serve only the last verified complete run (#944 fencing): a partial or legacy
  // latest run is labelled as such, never silently presented as the published index.
  const runStatus = await fetchLatestRunStatus(supabase);
  const latestRun = runStatus.run;
  if (!latestRun) {
    return NextResponse.json({
      error: runStatus.status === "none"
        ? "No indexed run found yet. Run the sync workflow first."
        : `No verified complete indexed run yet (newest run is ${runStatus.status}). Run the sync workflow to publish one.`,
      runStatus: runStatus.status,
    }, { status: 404 });
  }

  let records;
  try {
    records = await fetchAllRecordsForRun(supabase, latestRun.id, { columns: RECORD_COLUMNS });
  } catch {
    return NextResponse.json({ error: "Unable to load the index." }, { status: 500 });
  }

  const manifest = {
    schema_version: "1.0",
    commit_sha: latestRun.commit_sha,
    index_content_hash: latestRun.index_content_hash,
    records,
  };

  const result = runQuery({ manifest, queryText, filters, maxResults, resolveExcerpts: false });

  // Related past fixes from the per-run bug catalog. Best-effort enrichment:
  // if the catalog table is missing (migration not yet applied) or unreadable,
  // the code-index answer still goes out rather than failing the whole query.
  let relatedFixes = [];
  try {
    const bugRows = await fetchBugFixesForRun(supabase, latestRun.id);
    const bugRecords = bugRows.map((row) => ({
      sha: row.sha,
      date: row.date,
      subject: row.subject,
      pr: row.pr,
      class: row.class,
      files: row.files || [],
    }));
    relatedFixes = searchBugCatalog({ records: bugRecords, queryText, maxResults: 5 });
  } catch {
    relatedFixes = [];
  }

  return NextResponse.json({
    success: true,
    latestRun: {
      generatedAt: latestRun.generated_at,
      commitSha: latestRun.commit_sha,
      extractorVersion: latestRun.extractor_version,
      status: "complete",
      completedAt: latestRun.completed_at ?? null,
      newerUnverifiedStatus: runStatus.newerUnverifiedStatus,
    },
    ...result,
    related_fixes: relatedFixes,
  });
}
