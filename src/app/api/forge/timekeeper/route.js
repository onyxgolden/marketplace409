import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { TK_TABLES, loadTable, notAppliedResponse } from "./timekeeperRouteShared";

// FORGE Timekeeper -- one bundle read for the screen (jobs, crafts,
// workers, timesheets, entries, revisions, exports). Every table is
// paginated with an exact-count completeness check (#919), so burst
// scale can never silently truncate the crew.

export async function GET() {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const loaded = await Promise.all(
      TK_TABLES.map((table) => loadTable(authenticated.supabaseClient, ownerId, table)),
    );
    if (loaded.some((rows) => rows === null)) return notAppliedResponse();
    const [jobs, crafts, workers, timesheets, entries, revisions, exports] = loaded;
    return NextResponse.json({
      success: true, jobs, crafts, workers, timesheets, entries, revisions, exports,
      counts: {
        jobs: jobs.length, crafts: crafts.length, workers: workers.length,
        timesheets: timesheets.length, entries: entries.length,
        revisions: revisions.length, exports: exports.length,
      },
    });
  } catch (error) {
    console.error("Timekeeper bundle error", error);
    return NextResponse.json({ error: "Unable to load Timekeeper." }, { status: 500 });
  }
}
