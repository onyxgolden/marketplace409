import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  buildAdpExportRows, buildClientHoursRows, isValidDateString, toCsv,
} from "@/domains/timekeeper/timekeeper";
import {
  isMissing, loadRow, loadTable, newId, notAppliedResponse,
} from "../timekeeperRouteShared";

// ADP-shaped payroll CSV (REG/OT/DT/PD earning codes) or client T&M
// hours CSV for a period. Only approved/locked crew sheets export --
// draft hours never reach payroll. Each export records a batch row with
// the file hash; re-exporting a period is a new batch.
export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const body = await request.json().catch(() => ({}));
    const jobId = typeof body.jobId === "string" ? body.jobId.trim() : "";
    if (!jobId) return NextResponse.json({ error: "Pick the job first." }, { status: 400 });
    const format = body.format === "client_hours_csv" ? "client_hours_csv" : "adp_csv";
    const periodStart = typeof body.periodStart === "string" ? body.periodStart.trim() : "";
    const periodEnd = typeof body.periodEnd === "string" ? body.periodEnd.trim() : "";
    if (!isValidDateString(periodStart) || !isValidDateString(periodEnd)
      || periodEnd < periodStart) {
      return NextResponse.json(
        { error: "Pick a real export period, start on or before end." }, { status: 400 });
    }
    const job = await loadRow(authenticated.supabaseClient, ownerId, "tk_jobs", jobId);
    if (job.missing) return notAppliedResponse();
    if (!job.row) return NextResponse.json({ error: "That job was not found." }, { status: 404 });

    const [crafts, workers, timesheets, entries] = await Promise.all([
      loadTable(authenticated.supabaseClient, ownerId, "tk_crafts"),
      loadTable(authenticated.supabaseClient, ownerId, "tk_workers"),
      loadTable(authenticated.supabaseClient, ownerId, "tk_timesheets"),
      loadTable(authenticated.supabaseClient, ownerId, "tk_time_entries"),
    ]);
    if (!crafts || !workers || !timesheets || !entries) return notAppliedResponse();

    const exportableSheets = new Set(timesheets
      .filter((sheet) => sheet.job_id === jobId
        && (sheet.status === "approved" || sheet.status === "locked")
        && sheet.work_date >= periodStart && sheet.work_date <= periodEnd)
      .map((sheet) => sheet.id));
    const jobCrafts = crafts.filter((craft) => craft.job_id === jobId);
    const craftCodeById = new Map(jobCrafts.map((craft) => [craft.id, craft.code]));
    const periodEntries = entries
      .filter((entry) => exportableSheets.has(entry.timesheet_id))
      .map((entry) => ({
        ...entry,
        hours: Number(entry.hours),
        craft_code: craftCodeById.get(entry.craft_id) || "",
      }));
    if (!periodEntries.length) {
      return NextResponse.json({
        error: "No approved or locked crew sheets in that period, so there is nothing to export.",
      }, { status: 400 });
    }
    const jobWorkers = workers.filter((worker) => worker.job_id === jobId);
    const jobForMath = {
      ...job.row,
      daily_st_cap: Number(job.row.daily_st_cap),
      daily_dt_after: Number(job.row.daily_dt_after),
      weekly_st_cap: Number(job.row.weekly_st_cap),
    };
    const rows = format === "adp_csv"
      ? buildAdpExportRows({
        workers: jobWorkers, entries: periodEntries, job: jobForMath,
        periodStart, periodEnd,
      })
      : buildClientHoursRows({ entries: periodEntries, crafts: jobCrafts });
    const csv = toCsv(rows);
    const batch = {
      owner_id: ownerId, id: newId("tk_export"), job_id: jobId, format,
      period_start: periodStart, period_end: periodEnd,
      row_count: rows.length - 1,
      file_sha256: createHash("sha256").update(csv).digest("hex"),
      generated_by: typeof body.actorName === "string" && body.actorName.trim()
        ? body.actorName.trim() : null,
      created_at: new Date().toISOString(),
    };
    const { error } = await authenticated.supabaseClient.from("tk_exports").insert(batch);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true, exportId: batch.id, format,
      filename: `timekeeper-${format === "adp_csv" ? "adp" : "client-hours"}-${periodStart}-to-${periodEnd}.csv`,
      csv, rowCount: batch.row_count,
      message: `Exported ${batch.row_count} row(s) for ${periodStart} to ${periodEnd}.`,
    });
  } catch (error) {
    console.error("Timekeeper export error", error);
    return NextResponse.json({ error: "Unable to build this export." }, { status: 500 });
  }
}
