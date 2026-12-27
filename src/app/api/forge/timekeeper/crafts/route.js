import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateCraftInput } from "@/domains/timekeeper/timekeeper";
import {
  UNIQUE_VIOLATION, isMissing, loadRow, newId, notAppliedResponse,
} from "../timekeeperRouteShared";

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const body = await request.json().catch(() => ({}));
    const jobId = typeof body.jobId === "string" ? body.jobId.trim() : "";
    if (!jobId) return NextResponse.json({ error: "Pick the job first." }, { status: 400 });
    const job = await loadRow(authenticated.supabaseClient, ownerId, "tk_jobs", jobId);
    if (job.missing) return notAppliedResponse();
    if (!job.row) return NextResponse.json({ error: "That job was not found." }, { status: 404 });
    const { ok, errors, value } = validateCraftInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    const now = new Date().toISOString();
    const craft = {
      owner_id: ownerId, id: newId("tk_craft"), job_id: jobId,
      ...value, created_at: now, updated_at: now,
    };
    const { error } = await authenticated.supabaseClient.from("tk_crafts").insert(craft);
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: `Craft ${value.code} already exists on this job.` }, { status: 409 });
      }
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true, craftId: craft.id, message: `Saved craft ${value.code} ${value.name}.`,
    });
  } catch (error) {
    console.error("Timekeeper craft create error", error);
    return NextResponse.json({ error: "Unable to create this craft." }, { status: 500 });
  }
}
