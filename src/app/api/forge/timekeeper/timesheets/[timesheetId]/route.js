import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  canEditEntries, validateStatusTransition,
} from "@/domains/timekeeper/timekeeper";
import {
  callTkRpc, loadRow, loadTable, notAppliedResponse,
} from "../../timekeeperRouteShared";
import { validateEntryList } from "../route";

// PATCH does one of two things: replace the day's entries (draft only),
// or move status draft -> approved -> locked (approved may return to
// draft). A locked day refuses both; corrections are revisions. The
// route checks are for plain-words errors only -- the RPC re-checks
// status under the workweek + sheet locks in one transaction, so a
// concurrent lock cannot be raced and a failed replacement rolls
// back whole (#919).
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
    const body = await request.json().catch(() => ({}));

    if (Array.isArray(body.entries)) {
      if (!canEditEntries(sheet.status)) {
        return NextResponse.json({
          error: sheet.status === "locked"
            ? "This day is locked. Corrections are recorded as revisions, never silent edits."
            : "This crew sheet is approved. Send it back to draft before editing entries.",
        }, { status: 409 });
      }
      const [workers, crafts] = await Promise.all([
        loadTable(authenticated.supabaseClient, ownerId, "tk_workers", { job_id: sheet.job_id }),
        loadTable(authenticated.supabaseClient, ownerId, "tk_crafts", { job_id: sheet.job_id }),
      ]);
      if (!workers || !crafts) return notAppliedResponse();
      const validated = validateEntryList(body.entries, {
        workers, crafts, workDate: sheet.work_date,
      });
      if (validated.error) return NextResponse.json({ error: validated.error }, { status: 400 });
      const { response } = await callTkRpc(
        authenticated.supabaseClient, "tk_replace_timesheet_entries",
        { p_owner_id: ownerId, p_timesheet_id: timesheetId, p_entries: validated.rows });
      if (response) return response;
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
      const { response } = await callTkRpc(
        authenticated.supabaseClient, "tk_transition_timesheet",
        {
          p_owner_id: ownerId, p_timesheet_id: timesheetId,
          p_status: body.status, p_actor_name: actor,
        });
      if (response) return response;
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
    // Draft-only delete + affected-week recompute in one transaction
    // (#919): deleting earlier draft hours drops the inflated weekly
    // OT from a later approved sheet; approved/locked refuse.
    const { data, response } = await callTkRpc(
      authenticated.supabaseClient, "tk_delete_timesheet",
      { p_owner_id: ownerId, p_timesheet_id: timesheetId });
    if (response) return response;
    return NextResponse.json({
      success: true,
      message: `Deleted ${data.crew_name} crew sheet for ${data.work_date} with ${data.entry_count} entr${data.entry_count === 1 ? "y" : "ies"}.`,
    });
  } catch (error) {
    console.error("Timekeeper timesheet delete error", error);
    return NextResponse.json({ error: "Unable to delete this crew sheet." }, { status: 500 });
  }
}
