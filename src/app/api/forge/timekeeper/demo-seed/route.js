import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { buildDemoSeed, isValidDateString } from "@/domains/timekeeper/timekeeper";
import {
  isMissing, loadTable, newId, notAppliedResponse,
} from "../timekeeperRouteShared";

// Synthetic 40-man demo crew + one 7x12 week (scope slice 1). Every name
// is labeled Demo; no real person and no employer data. One demo job per
// workspace -- delete it to reseed.
export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const body = await request.json().catch(() => ({}));
    const workweekStart = typeof body.workweekStart === "string" && body.workweekStart.trim()
      ? body.workweekStart.trim() : "2026-12-21";
    if (!isValidDateString(workweekStart)) {
      return NextResponse.json({ error: "Pick a real workweek start date." }, { status: 400 });
    }
    const jobs = await loadTable(authenticated.supabaseClient, ownerId, "tk_jobs");
    if (!jobs) return notAppliedResponse();
    if (jobs.some((job) => job.is_demo)) {
      return NextResponse.json({
        error: "The synthetic demo job already exists. Delete it first if you want a fresh seed.",
      }, { status: 409 });
    }
    const seed = buildDemoSeed({
      ownerId, workweekStart, idFactory: (prefix) => newId(prefix),
    });
    const now = new Date().toISOString();
    const stamp = (rows) => rows.map((row) => ({
      created_at: now, updated_at: now, ...row,
    }));
    const inserts = [
      ["tk_jobs", stamp([seed.job])],
      ["tk_crafts", stamp(seed.crafts)],
      ["tk_workers", stamp(seed.workers)],
      ["tk_timesheets", stamp(seed.timesheets)],
      ["tk_time_entries", stamp(seed.entries)],
    ];
    for (const [table, rows] of inserts) {
      const { error } = await authenticated.supabaseClient.from(table).insert(rows);
      if (error) {
        if (isMissing(error)) return notAppliedResponse();
        throw error;
      }
    }
    return NextResponse.json({
      success: true, jobId: seed.job.id,
      message: `Seeded synthetic demo: 40 workers, 6 crafts, 7 crew sheets starting ${workweekStart}. No real people, no employer data.`,
    });
  } catch (error) {
    console.error("Timekeeper demo seed error", error);
    return NextResponse.json({ error: "Unable to seed the demo crew." }, { status: 500 });
  }
}
