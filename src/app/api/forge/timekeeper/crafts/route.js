import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateCraftInput } from "@/domains/timekeeper/timekeeper";
import { callTkRpc, newId } from "../timekeeperRouteShared";

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const jobId = typeof body.jobId === "string" ? body.jobId.trim() : "";
    if (!jobId) return NextResponse.json({ error: "Pick the job first." }, { status: 400 });
    const { ok, errors, value } = validateCraftInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    const craft = { id: newId("tk_craft"), job_id: jobId, ...value };
    const { response } = await callTkRpc(
      authenticated.supabaseClient, "tk_create_craft",
      { p_owner_id: authenticated.effectiveOwnerId, p_craft: craft },
      { duplicateMessage: `Craft ${value.code} already exists on this job.` });
    if (response) return response;
    return NextResponse.json({
      success: true, craftId: craft.id, message: `Saved craft ${value.code} ${value.name}.`,
    });
  } catch (error) {
    console.error("Timekeeper craft create error", error);
    return NextResponse.json({ error: "Unable to create this craft." }, { status: 500 });
  }
}
