import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateJobInput } from "@/domains/timekeeper/timekeeper";
import { isMissing, newId, notAppliedResponse } from "../timekeeperRouteShared";

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateJobInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    const now = new Date().toISOString();
    const job = {
      owner_id: authenticated.effectiveOwnerId,
      id: newId("tk_job"),
      is_demo: false,
      ...value,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient.from("tk_jobs").insert(job);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true, jobId: job.id, message: `Saved job ${value.name}.`,
    });
  } catch (error) {
    console.error("Timekeeper job create error", error);
    return NextResponse.json({ error: "Unable to create this job." }, { status: 500 });
  }
}
