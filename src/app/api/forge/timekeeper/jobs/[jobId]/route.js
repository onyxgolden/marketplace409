import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateJobInput } from "@/domains/timekeeper/timekeeper";
import {
  isMissing, loadRow, loadTable, notAppliedResponse,
} from "../../timekeeperRouteShared";

export async function PATCH(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { jobId } = await params;
    const ownerId = authenticated.effectiveOwnerId;
    const found = await loadRow(authenticated.supabaseClient, ownerId, "tk_jobs", jobId);
    if (found.missing) return notAppliedResponse();
    if (!found.row) return NextResponse.json({ error: "That job was not found." }, { status: 404 });
    const body = await request.json().catch(() => ({}));
    const merged = {
      name: found.row.name,
      clientName: found.row.client_name,
      siteName: found.row.site_name,
      otPreset: found.row.ot_preset,
      perDiemRule: found.row.per_diem_rule,
      perDiemRateCents: found.row.per_diem_rate_cents,
      workweekStart: found.row.workweek_start,
      ...body,
    };
    const { ok, errors, value } = validateJobInput(merged);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    const { error } = await authenticated.supabaseClient
      .from("tk_jobs")
      .update({ ...value, updated_at: new Date().toISOString() })
      .eq("owner_id", ownerId)
      .eq("id", jobId);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({ success: true, message: `Saved job ${value.name}.` });
  } catch (error) {
    console.error("Timekeeper job update error", error);
    return NextResponse.json({ error: "Unable to save this job." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { jobId } = await params;
    const ownerId = authenticated.effectiveOwnerId;
    const found = await loadRow(authenticated.supabaseClient, ownerId, "tk_jobs", jobId);
    if (found.missing) return notAppliedResponse();
    if (!found.row) return NextResponse.json({ error: "That job was not found." }, { status: 404 });
    const [workers, timesheets] = await Promise.all([
      loadTable(authenticated.supabaseClient, ownerId, "tk_workers"),
      loadTable(authenticated.supabaseClient, ownerId, "tk_timesheets"),
    ]);
    if (!workers || !timesheets) return notAppliedResponse();
    const workerCount = workers.filter((row) => row.job_id === jobId).length;
    const sheetCount = timesheets.filter((row) => row.job_id === jobId).length;
    const { error } = await authenticated.supabaseClient
      .from("tk_jobs")
      .delete()
      .eq("owner_id", ownerId)
      .eq("id", jobId);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      message: `Deleted job ${found.row.name} with ${workerCount} worker(s) and ${sheetCount} crew sheet(s).`,
    });
  } catch (error) {
    console.error("Timekeeper job delete error", error);
    return NextResponse.json({ error: "Unable to delete this job." }, { status: 500 });
  }
}
