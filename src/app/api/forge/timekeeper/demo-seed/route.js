import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { buildDemoSeed, isValidDateString } from "@/domains/timekeeper/timekeeper";
import { callTkRpc, newId } from "../timekeeperRouteShared";

// Synthetic 40-man demo crew + one 7x12 week (scope slice 1). Every name
// is labeled Demo; no real person and no employer data. One demo job per
// workspace -- delete it to reseed. The seed RPC re-checks the synthetic
// markers in the database and inserts atomically (#919).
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
    const seed = buildDemoSeed({
      ownerId, workweekStart, idFactory: (prefix) => newId(prefix),
    });
    const { data, response } = await callTkRpc(
      authenticated.supabaseClient, "tk_seed_demo",
      { p_owner_id: ownerId, p_seed: seed });
    if (response) return response;
    return NextResponse.json({
      success: true, jobId: data.job_id,
      message: `Seeded synthetic demo: 40 workers, 6 crafts, 7 crew sheets starting ${workweekStart}. No real people, no employer data.`,
    });
  } catch (error) {
    console.error("Timekeeper demo seed error", error);
    return NextResponse.json({ error: "Unable to seed the demo crew." }, { status: 500 });
  }
}
