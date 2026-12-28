import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  buildAdpExportRows, buildClientHoursRows, isValidDateString, toCsv,
} from "@/domains/timekeeper/timekeeper";
import { callTkRpc, newId } from "../timekeeperRouteShared";

// ADP-shaped payroll CSV (REG/OT/DT/PD earning codes) or client T&M
// hours CSV for a period. Only approved/locked crew sheets export --
// draft hours never reach payroll. The read + batch record is one
// transactional snapshot RPC with deterministic ordering and verified
// completeness counts (#919); this route re-verifies every entry's
// worker/craft reference and the CSV row count against the database
// count before reporting success, so a partial export can never be
// labeled successful. Re-exporting a period is a new batch.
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

    const exportId = newId("tk_export");
    const { data, response } = await callTkRpc(
      authenticated.supabaseClient, "tk_export_snapshot",
      {
        p_owner_id: ownerId,
        p_export: {
          id: exportId, job_id: jobId, format,
          period_start: periodStart, period_end: periodEnd,
          actor_name: typeof body.actorName === "string" && body.actorName.trim()
            ? body.actorName.trim() : null,
        },
      });
    if (response) return response;

    const { job, crafts, workers, timesheets, entries, counts } = data;
    const workerIds = new Set(workers.map((worker) => worker.id));
    const craftById = new Map(crafts.map((craft) => [craft.id, craft]));
    const sheetIds = new Set(timesheets.map((sheet) => sheet.id));
    const complete = entries.length === counts.entries
      && timesheets.length === counts.sheets
      && new Set(entries.map((entry) => entry.worker_id)).size === counts.referenced_workers
      && new Set(entries.map((entry) => entry.craft_id)).size === counts.referenced_crafts
      && entries.every((entry) => workerIds.has(entry.worker_id)
        && craftById.has(entry.craft_id) && sheetIds.has(entry.timesheet_id));
    if (!complete) {
      console.error("Timekeeper export completeness check failed", {
        counts, entries: entries.length, timesheets: timesheets.length,
      });
      return NextResponse.json({
        error: "Export stopped: the payroll data read back incomplete, so nothing was exported. Try again.",
      }, { status: 500 });
    }

    const periodEntries = entries.map((entry) => ({
      ...entry,
      hours: Number(entry.hours),
      craft_code: craftById.get(entry.craft_id).code,
    }));
    const jobForMath = {
      ...job,
      daily_st_cap: Number(job.daily_st_cap),
      daily_dt_after: Number(job.daily_dt_after),
      weekly_st_cap: Number(job.weekly_st_cap),
    };
    const rows = format === "adp_csv"
      ? buildAdpExportRows({
        workers, entries: periodEntries, job: jobForMath,
        periodStart, periodEnd,
      })
      : buildClientHoursRows({ entries: periodEntries, crafts });
    if (rows.length - 1 !== data.row_count) {
      console.error("Timekeeper export row-count mismatch", {
        csvRows: rows.length - 1, databaseRows: data.row_count,
      });
      return NextResponse.json({
        error: "Export stopped: the export rows did not reconcile with the database count, so nothing was exported. Try again.",
      }, { status: 500 });
    }
    const csv = toCsv(rows);
    return NextResponse.json({
      success: true, exportId: data.export_id, format,
      filename: `timekeeper-${format === "adp_csv" ? "adp" : "client-hours"}-${periodStart}-to-${periodEnd}.csv`,
      csv, rowCount: data.row_count,
      completeness: counts,
      message: `Exported ${data.row_count} row(s) for ${periodStart} to ${periodEnd}.`,
    });
  } catch (error) {
    console.error("Timekeeper export error", error);
    return NextResponse.json({ error: "Unable to build this export." }, { status: 500 });
  }
}
