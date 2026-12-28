import { NextResponse } from "next/server";

import { createClient } from "@/lib/supabase/server";
import { ProgrammerAuthorizationApplication } from "@/application/developer/ProgrammerAuthorizationApplication";

import { fetchVerifiedRunSnapshot, BrainSnapshotDegradedError } from "../../../../../../scripts/engineering-brain/persistence/readEngineeringBrainFromSupabase.mjs";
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

  // Serve only a verified fenced snapshot (#960 read-back): positive digest evidence,
  // never a bare completed_at marker (pre-fence marks are legacy-unverified, an
  // unapplied fencing migration is schema-not-ready), and the records are re-verified
  // against the selected generation after reading so a retention prune landing
  // mid-read restarts or refuses degraded instead of answering from a partial index.
  // The bug catalog is enrichment-only here: if it cannot verify, the answer still
  // goes out with bugCatalogStatus "degraded", never silently empty-as-complete.
  let snapshot;
  try {
    snapshot = await fetchVerifiedRunSnapshot(supabase, {
      recordColumns: RECORD_COLUMNS,
      includeRecords: true,
      includeBugFixes: true,
      optionalBugFixes: true,
    });
  } catch (error) {
    if (error instanceof BrainSnapshotDegradedError) {
      return NextResponse.json({
        error: "The indexed run changed during read-back; retry shortly.",
        runStatus: "degraded",
      }, { status: 503 });
    }
    return NextResponse.json({ error: "Unable to load the index." }, { status: 500 });
  }
  const latestRun = snapshot.run;
  if (!latestRun) {
    return NextResponse.json({
      error: snapshot.status === "none"
        ? "No indexed run found yet. Run the sync workflow first."
        : `No verified complete indexed run yet (newest run is ${snapshot.status}). Run the sync workflow to publish one.`,
      runStatus: snapshot.status,
    }, { status: 404 });
  }
  const records = snapshot.records;

  const manifest = {
    schema_version: "1.0",
    commit_sha: latestRun.commit_sha,
    index_content_hash: latestRun.index_content_hash,
    records,
  };

  const result = runQuery({ manifest, queryText, filters, maxResults, resolveExcerpts: false });

  const bugRecords = (snapshot.bugFixes ?? []).map((row) => ({
    sha: row.sha,
    date: row.date,
    subject: row.subject,
    pr: row.pr,
    class: row.class,
    files: row.files || [],
  }));
  const relatedFixes = snapshot.bugCatalogStatus === "complete"
    ? searchBugCatalog({ records: bugRecords, queryText, maxResults: 5 })
    : [];

  return NextResponse.json({
    success: true,
    latestRun: {
      generatedAt: latestRun.generated_at,
      commitSha: latestRun.commit_sha,
      extractorVersion: latestRun.extractor_version,
      status: "complete",
      completedAt: latestRun.completed_at ?? null,
      newerUnverifiedStatus: snapshot.newerUnverifiedStatus,
    },
    ...result,
    related_fixes: relatedFixes,
    bugCatalogStatus: snapshot.bugCatalogStatus,
  });
}
