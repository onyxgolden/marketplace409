import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  canEditEntries, validateStatusTransition,
} from "@/domains/timekeeper/timekeeper";
import {
  isMissing, loadRow, loadTable, newId, notAppliedResponse, recomputeWorkerWeek,
} from "../../timekeeperRouteShared";
import { validateEntryList } from "../route";

// PATCH does one of two things: replace the day's entries (draft only),
// or move status draft -> approved -> locked (approved may return to
// draft). A locked day refuses both; corrections are revisions.
export async function PATCH(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { timesheetId } = await params;
    const ownerId = authenticated.effectiveOwnerId;
    const found = await loadRow(
      authenticated.supabaseClient, ownerId, "tk_timesheets", timesheetId);
    if (found.missing) return notAppliedResponse();
    if (!found.row) return NextResponse.json({ error: "That crew sheet was not found." }, { status: 404 });
    const sheet = found.row;
    const job = await loadRow(authenticated.supabaseClient, ownerId, "tk_jobs", sheet.job_id);
    if (job.missing) return notAppliedResponse();
    if (!job.row) return NextResponse.json({ error: "That job was not found." }, { status: 404 });
    const body = await request.json().catch(() => ({}));
    const now = new Date().toISOString();

    if (Array.isArray(body.entries)) {
      if (!canEditEntries(sheet.status)) {
        return NextResponse.json({
          error: sheet.status === "locked"
            ? "This day is locked. Corrections are recorded as revisions, never silent edits."
            : "This crew sheet is approved. Send it back to draft before editing entries.",
        }, { status: 409 });
      }
      const [workers, crafts, existing] = await Promise.all([
        loadTable(authenticated.supabaseClient, ownerId, "tk_workers"),
        loadTable(authenticated.supabaseClient, ownerId, "tk_crafts"),
        loadTable(authenticated.supabaseClient, ownerId, "tk_time_entries"),
      ]);
      if (!workers || !crafts || !existing) return notAppliedResponse();
      const validated = validateEntryList(body.entries, {
        workers: workers.filter((worker) => worker.job_id === sheet.job_id),
        crafts: crafts.filter((craft) => craft.job_id === sheet.job_id),
        workDate: sheet.work_date,
      });
      if (validated.error) return NextResponse.json({ error: validated.error }, { status: 400 });
      const affectedWorkers = new Set([
        ...existing.filter((row) => row.timesheet_id === timesheetId)
          .map((row) => row.worker_id),
        ...validated.rows.map((row) => row.worker_id),
      ]);
      const { error: deleteError } = await authenticated.supabaseClient
        .from("tk_time_entries")
        .delete()
        .eq("owner_id", ownerId)
        .eq("timesheet_id", timesheetId);
      if (deleteError) {
        if (isMissing(deleteError)) return notAppliedResponse();
        throw deleteError;
      }
      if (validated.rows.length) {
        const rows = validated.rows.map((row) => ({
          owner_id: ownerId, id: newId("tk_entry"), timesheet_id: timesheetId,
          ...row, created_at: now, updated_at: now,
        }));
        const { error: insertError } = await authenticated.supabaseClient
          .from("tk_time_entries").insert(rows);
        if (insertError) {
          if (isMissing(insertError)) return notAppliedResponse();
          throw insertError;
        }
      }
      for (const workerId of affectedWorkers) {
        const recomputed = await recomputeWorkerWeek(
          authenticated.supabaseClient, ownerId, job.row, workerId, sheet.work_date);
        if (recomputed.missing) return notAppliedResponse();
      }
      return NextResponse.json({
        success: true,
        message: `Saved ${validated.rows.length} entr${validated.rows.length === 1 ? "y" : "ies"} on ${sheet.crew_name} ${sheet.work_date}.`,
      });
    }

    if (typeof body.status === "string") {
      const transition = validateStatusTransition(sheet.status, body.status);
      if (!transition.ok) {
        return NextResponse.json({ error: transition.error }, { status: 409 });
      }
      const actor = typeof body.actorName === "string" && body.actorName.trim()
        ? body.actorName.trim() : null;
      const patch = { status: body.status, updated_at: now };
      if (body.status === "approved") {
        patch.approved_by = actor;
        patch.approved_at = now;
        patch.locked_by = null;
        patch.locked_at = null;
      } else if (body.status === "locked") {
        patch.locked_by = actor;
        patch.locked_at = now;
      } else if (body.status === "draft") {
        patch.approved_by = null;
        patch.approved_at = null;
        patch.locked_by = null;
        patch.locked_at = null;
      }
      const { error } = await authenticated.supabaseClient
        .from("tk_timesheets")
        .update(patch)
        .eq("owner_id", ownerId)
        .eq("id", timesheetId);
      if (error) {
        if (isMissing(error)) return notAppliedResponse();
        throw error;
      }
      const verb = body.status === "approved" ? "Approved"
        : body.status === "locked" ? "Locked" : "Sent back to draft:";
      return NextResponse.json({
        success: true,
        message: `${verb} ${sheet.crew_name} crew sheet for ${sheet.work_date}.`,
      });
    }

    return NextResponse.json(
      { error: "Send entries to save, or a status to approve/lock." }, { status: 400 });
  } catch (error) {
    console.error("Timekeeper timesheet update error", error);
    return NextResponse.json({ error: "Unable to save this crew sheet." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { timesheetId } = await params;
    const ownerId = authenticated.effectiveOwnerId;
    const found = await loadRow(
      authenticated.supabaseClient, ownerId, "tk_timesheets", timesheetId);
    if (found.missing) return notAppliedResponse();
    if (!found.row) return NextResponse.json({ error: "That crew sheet was not found." }, { status: 404 });
    if (found.row.status === "locked") {
      return NextResponse.json({
        error: "A locked crew sheet cannot be deleted. Record a revision instead.",
      }, { status: 409 });
    }
    const entries = await loadTable(authenticated.supabaseClient, ownerId, "tk_time_entries");
    if (!entries) return notAppliedResponse();
    const entryCount = entries.filter((row) => row.timesheet_id === timesheetId).length;
    const { error } = await authenticated.supabaseClient
      .from("tk_timesheets")
      .delete()
      .eq("owner_id", ownerId)
      .eq("id", timesheetId);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      message: `Deleted ${found.row.crew_name} crew sheet for ${found.row.work_date} with ${entryCount} entr${entryCount === 1 ? "y" : "ies"}.`,
    });
  } catch (error) {
    console.error("Timekeeper timesheet delete error", error);
    return NextResponse.json({ error: "Unable to delete this crew sheet." }, { status: 500 });
  }
}
