import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateWorkerInput } from "@/domains/timekeeper/timekeeper";
import {
  FK_VIOLATION, UNIQUE_VIOLATION, isMissing, loadRow, loadTable, notAppliedResponse,
} from "../../timekeeperRouteShared";

export async function PATCH(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { workerId } = await params;
    const ownerId = authenticated.effectiveOwnerId;
    const found = await loadRow(authenticated.supabaseClient, ownerId, "tk_workers", workerId);
    if (found.missing) return notAppliedResponse();
    if (!found.row) return NextResponse.json({ error: "That worker was not found." }, { status: 404 });
    const body = await request.json().catch(() => ({}));
    const merged = {
      fullName: found.row.full_name,
      payrollEmployeeId: found.row.payroll_employee_id,
      badgeRef: found.row.badge_ref,
      perDiemEligible: found.row.per_diem_eligible,
      craftId: found.row.craft_id,
      ...body,
    };
    const { ok, errors, value } = validateWorkerInput(merged);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    const status = body.status === "demobed" || body.status === "active"
      ? body.status : found.row.status;
    const { error } = await authenticated.supabaseClient
      .from("tk_workers")
      .update({ ...value, status, updated_at: new Date().toISOString() })
      .eq("owner_id", ownerId)
      .eq("id", workerId);
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json({
          error: `Payroll employee ID ${value.payroll_employee_id} is already on this job.`,
        }, { status: 409 });
      }
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({ success: true, message: `Saved worker ${value.full_name}.` });
  } catch (error) {
    console.error("Timekeeper worker update error", error);
    return NextResponse.json({ error: "Unable to save this worker." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { workerId } = await params;
    const ownerId = authenticated.effectiveOwnerId;
    const found = await loadRow(authenticated.supabaseClient, ownerId, "tk_workers", workerId);
    if (found.missing) return notAppliedResponse();
    if (!found.row) return NextResponse.json({ error: "That worker was not found." }, { status: 404 });
    const entries = await loadTable(authenticated.supabaseClient, ownerId, "tk_time_entries");
    if (!entries) return notAppliedResponse();
    const entryCount = entries.filter((row) => row.worker_id === workerId).length;
    if (entryCount) {
      return NextResponse.json({
        error: `${found.row.full_name} has ${entryCount} time entr${entryCount === 1 ? "y" : "ies"}, so they cannot be deleted. Mark them demobed instead.`,
      }, { status: 409 });
    }
    const { error } = await authenticated.supabaseClient
      .from("tk_workers")
      .delete()
      .eq("owner_id", ownerId)
      .eq("id", workerId);
    if (error) {
      if (error.code === FK_VIOLATION) {
        return NextResponse.json(
          { error: "Time entries still reference this worker, so they cannot be deleted." },
          { status: 409 });
      }
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true, message: `Deleted worker ${found.row.full_name}.`,
    });
  } catch (error) {
    console.error("Timekeeper worker delete error", error);
    return NextResponse.json({ error: "Unable to delete this worker." }, { status: 500 });
  }
}
