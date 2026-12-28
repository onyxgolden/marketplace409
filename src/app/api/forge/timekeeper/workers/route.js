import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { parseRosterCsv, validateWorkerInput } from "@/domains/timekeeper/timekeeper";
import {
  callTkRpc, loadRow, loadTable, newId, notAppliedResponse,
} from "../timekeeperRouteShared";

// One worker, or a whole roster CSV (inspect -> import; the domain parser
// refuses duplicates / unknown crafts / SSN-shaped IDs before anything
// writes, and the RPC inserts the batch atomically or not at all).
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
    const jobCrafts = await loadTable(
      authenticated.supabaseClient, ownerId, "tk_crafts", { job_id: jobId });
    if (!jobCrafts) return notAppliedResponse();
    const craftByCode = new Map(jobCrafts.map((craft) => [craft.code, craft]));

    if (typeof body.rosterCsv === "string") {
      const parsed = parseRosterCsv(body.rosterCsv, new Set(craftByCode.keys()));
      if (!parsed.ok) {
        return NextResponse.json(
          { error: parsed.errors[0], errors: parsed.errors }, { status: 400 });
      }
      const rows = parsed.workers.map((worker) => ({
        id: newId("tk_worker"),
        craft_id: craftByCode.get(worker.craft_code).id,
        full_name: worker.full_name,
        payroll_employee_id: worker.payroll_employee_id,
        badge_ref: worker.badge_ref,
        per_diem_eligible: worker.per_diem_eligible,
      }));
      const { data, response } = await callTkRpc(
        authenticated.supabaseClient, "tk_create_workers",
        { p_owner_id: ownerId, p_job_id: jobId, p_workers: rows },
        { duplicateMessage: "One of those payroll employee IDs is already on this job. Nothing was imported." });
      if (response) return response;
      return NextResponse.json({
        success: true, imported: data.imported,
        message: `Imported ${data.imported} worker(s) onto ${job.row.name}.`,
      });
    }

    const { ok, errors, value } = validateWorkerInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (!jobCrafts.some((craft) => craft.id === value.craft_id)) {
      return NextResponse.json({ error: "That craft is not on this job." }, { status: 400 });
    }
    const worker = { id: newId("tk_worker"), ...value };
    const { response } = await callTkRpc(
      authenticated.supabaseClient, "tk_create_workers",
      { p_owner_id: ownerId, p_job_id: jobId, p_workers: [worker] },
      { duplicateMessage: `Payroll employee ID ${value.payroll_employee_id} is already on this job.` });
    if (response) return response;
    return NextResponse.json({
      success: true, workerId: worker.id, message: `Saved worker ${value.full_name}.`,
    });
  } catch (error) {
    console.error("Timekeeper worker create error", error);
    return NextResponse.json({ error: "Unable to save this worker." }, { status: 500 });
  }
}
