import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateJobInput } from "@/domains/timekeeper/timekeeper";
import { callTkRpc, newId } from "../timekeeperRouteShared";

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateJobInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    const job = { id: newId("tk_job"), ...value };
    const { response } = await callTkRpc(
      authenticated.supabaseClient, "tk_create_job",
      { p_owner_id: authenticated.effectiveOwnerId, p_job: job });
    if (response) return response;
    return NextResponse.json({
      success: true, jobId: job.id, message: `Saved job ${value.name}.`,
    });
  } catch (error) {
    console.error("Timekeeper job create error", error);
    return NextResponse.json({ error: "Unable to create this job." }, { status: 500 });
  }
}
