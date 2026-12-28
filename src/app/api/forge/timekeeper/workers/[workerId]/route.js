import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateWorkerInput } from "@/domains/timekeeper/timekeeper";
import {
  callTkRpc, loadRow, notAppliedResponse,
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
    const { response } = await callTkRpc(
      authenticated.supabaseClient, "tk_update_worker",
      { p_owner_id: ownerId, p_worker_id: workerId, p_worker: { ...value, status } },
      { duplicateMessage: `Payroll employee ID ${value.payroll_employee_id} is already on this job.` });
    if (response) return response;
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
    const { data, response } = await callTkRpc(
      authenticated.supabaseClient, "tk_delete_worker",
      { p_owner_id: authenticated.effectiveOwnerId, p_worker_id: workerId });
    if (response) return response;
    return NextResponse.json({
      success: true, message: `Deleted worker ${data.full_name}.`,
    });
  } catch (error) {
    console.error("Timekeeper worker delete error", error);
    return NextResponse.json({ error: "Unable to delete this worker." }, { status: 500 });
  }
}
