import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateJobInput } from "@/domains/timekeeper/timekeeper";
import {
  callTkRpc, loadRow, notAppliedResponse,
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
    // The RPC re-checks under the job row lock and refuses rule
    // changes once approved/locked hours exist (#919).
    const { response } = await callTkRpc(
      authenticated.supabaseClient, "tk_update_job",
      { p_owner_id: ownerId, p_job_id: jobId, p_job: value });
    if (response) return response;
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
    // The RPC refuses when approved/locked sheets, revisions or
    // exports exist (demo job excepted) and deletes children
    // explicitly -- no cascade can destroy payroll audit (#919).
    const { data, response } = await callTkRpc(
      authenticated.supabaseClient, "tk_delete_job",
      { p_owner_id: ownerId, p_job_id: jobId });
    if (response) return response;
    return NextResponse.json({
      success: true,
      message: `Deleted job ${data.name} with ${data.worker_count} worker(s) and ${data.sheet_count} crew sheet(s).`,
    });
  } catch (error) {
    console.error("Timekeeper job delete error", error);
    return NextResponse.json({ error: "Unable to delete this job." }, { status: 500 });
  }
}
