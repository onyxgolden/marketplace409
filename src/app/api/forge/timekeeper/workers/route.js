import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { parseRosterCsv, validateWorkerInput } from "@/domains/timekeeper/timekeeper";
import {
  UNIQUE_VIOLATION, isMissing, loadRow, loadTable, newId, notAppliedResponse,
} from "../timekeeperRouteShared";

// One worker, or a whole roster CSV (inspect -> import; the domain parser
// refuses duplicates / unknown crafts / SSN-shaped IDs before anything
// writes, and the unique constraint is the backstop).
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
    const crafts = await loadTable(authenticated.supabaseClient, ownerId, "tk_crafts");
    if (!crafts) return notAppliedResponse();
    const jobCrafts = crafts.filter((craft) => craft.job_id === jobId);
    const craftByCode = new Map(jobCrafts.map((craft) => [craft.code, craft]));
    const now = new Date().toISOString();

    if (typeof body.rosterCsv === "string") {
      const parsed = parseRosterCsv(body.rosterCsv, new Set(craftByCode.keys()));
      if (!parsed.ok) {
        return NextResponse.json(
          { error: parsed.errors[0], errors: parsed.errors }, { status: 400 });
      }
      const rows = parsed.workers.map((worker) => ({
        owner_id: ownerId, id: newId("tk_worker"), job_id: jobId,
        craft_id: craftByCode.get(worker.craft_code).id,
        full_name: worker.full_name,
        payroll_employee_id: worker.payroll_employee_id,
        badge_ref: worker.badge_ref,
        per_diem_eligible: worker.per_diem_eligible,
        status: "active", created_at: now, updated_at: now,
      }));
      const { error } = await authenticated.supabaseClient.from("tk_workers").insert(rows);
      if (error) {
        if (error.code === UNIQUE_VIOLATION) {
          return NextResponse.json({
            error: "One of those payroll employee IDs is already on this job. Nothing was imported.",
          }, { status: 409 });
        }
        if (isMissing(error)) return notAppliedResponse();
        throw error;
      }
      return NextResponse.json({
        success: true, imported: rows.length,
        message: `Imported ${rows.length} worker(s) onto ${job.row.name}.`,
      });
    }

    const { ok, errors, value } = validateWorkerInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (!jobCrafts.some((craft) => craft.id === value.craft_id)) {
      return NextResponse.json({ error: "That craft is not on this job." }, { status: 400 });
    }
    const worker = {
      owner_id: ownerId, id: newId("tk_worker"), job_id: jobId,
      ...value, status: "active", created_at: now, updated_at: now,
    };
    const { error } = await authenticated.supabaseClient.from("tk_workers").insert(worker);
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json({
          error: `Payroll employee ID ${value.payroll_employee_id} is already on this job.`,
        }, { status: 409 });
      }
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true, workerId: worker.id, message: `Saved worker ${value.full_name}.`,
    });
  } catch (error) {
    console.error("Timekeeper worker create error", error);
    return NextResponse.json({ error: "Unable to save this worker." }, { status: 500 });
  }
}
