import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { createTimekeeperExportServiceClient } from "@/lib/supabase/createTimekeeperExportServiceClient";
import {
  buildAdpExportRows, buildClientHoursRows, isValidDateString, toCsv,
} from "@/domains/timekeeper/timekeeper";
import { callTkRpc, newId } from "../timekeeperRouteShared";

// ADP-shaped payroll CSV (REG/OT/DT/PD earning codes) or client T&M
// hours CSV for a period. Only approved/locked crew sheets export --
// draft hours never reach payroll. Two-phase export (#940): phase 1
// (tk_begin_export_snapshot) is one transactional snapshot read with
// deterministic ordering and verified completeness counts that
// records a PENDING export whose snapshot_sha256 binds the snapshot
// JSON only -- file_sha256 stays null. This route re-verifies every
// entry's worker/craft reference and the CSV row count, formats the
// CSV, hashes the exact CSV bytes, and only then phase 2
// (tk_finalize_export) binds file_sha256 to those bytes and marks
// the export finalized. Finalization is trusted-only (#961): the
// RPC is granted to service_role alone, never to authenticated, so
// a workspace client cannot manufacture a finalized audit from the
// begin RPC's returned count and snapshot digest. This route calls
// it through the service client after verification, passing the
// actor from the verified session (never the request body); the
// database refuses unless that actor began the pending export. A
// refusal at any verification step leaves a pending row, never a
// completed export, and no CSV is returned. Without the service
// key the route fails closed before any export row exists. Until
// the #940/#961 migrations are applied the RPC names fail closed
// with the plain-words 503 and finalize nothing. Finalized attests
// the verified rendered bytes only -- it does not prove the
// browser received or downloaded the file. Re-exporting a period
// is a new batch.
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

    // Trusted finalizer preflight (#961): without the service-role
    // client (or a verified actor to attribute) there is no way to
    // finalize, so refuse before a pending export row is created.
    // The actor comes from the verified session only.
    const actorUserId = authenticated.user?.id || null;
    const serviceClient = createTimekeeperExportServiceClient();
    if (!serviceClient || !actorUserId) {
      console.error("Timekeeper export finalizer unavailable", {
        serviceClient: Boolean(serviceClient), actor: Boolean(actorUserId),
      });
      return NextResponse.json({
        error: "Export is not available yet — the trusted export finalizer is not configured, so nothing was exported. No completed export was recorded.",
      }, { status: 503 });
    }

    const exportId = newId("tk_export");
    const { data, response } = await callTkRpc(
      authenticated.supabaseClient, "tk_begin_export_snapshot",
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
    if (!complete || data.status !== "pending" || !data.snapshot_sha256) {
      console.error("Timekeeper export completeness check failed", {
        counts, entries: entries.length, timesheets: timesheets.length,
        status: data.status,
      });
      return NextResponse.json({
        error: "Export stopped: the payroll data read back incomplete, so nothing was exported. No completed export was recorded. Try again.",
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
        error: "Export stopped: the export rows did not reconcile with the database count, so nothing was exported. No completed export was recorded. Try again.",
      }, { status: 500 });
    }
    const csv = toCsv(rows);
    // Phase 2: bind file_sha256 to the exact CSV bytes being
    // returned, through the trusted service-role finalizer (#961)
    // -- never the authenticated client. Success is reported only
    // after finalization commits; a finalize refusal leaves the
    // export pending and no CSV is returned.
    const fileSha256 = createHash("sha256").update(csv, "utf8").digest("hex");
    const finalized = await callTkRpc(
      serviceClient, "tk_finalize_export",
      {
        p_owner_id: ownerId,
        p_export_id: data.export_id,
        p_file_sha256: fileSha256,
        p_row_count: data.row_count,
        p_snapshot_sha256: data.snapshot_sha256,
        p_actor_user_id: actorUserId,
      });
    if (finalized.response) return finalized.response;
    if (finalized.data?.status !== "finalized"
      || finalized.data?.file_sha256 !== fileSha256
      || finalized.data?.snapshot_sha256 !== data.snapshot_sha256
      || finalized.data?.row_count !== data.row_count) {
      console.error("Timekeeper export finalization mismatch", {
        finalized: finalized.data,
      });
      return NextResponse.json({
        error: "Export stopped: finalization did not confirm the verified file, so nothing was exported. No completed export was recorded. Try again.",
      }, { status: 500 });
    }
    return NextResponse.json({
      success: true, exportId: data.export_id, format,
      exportStatus: "finalized",
      fileSha256, snapshotSha256: data.snapshot_sha256,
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
