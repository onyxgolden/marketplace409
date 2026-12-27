import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateRevisionInput } from "@/domains/timekeeper/timekeeper";
import {
  isMissing, loadRow, loadTable, newId, notAppliedResponse,
} from "../../../timekeeperRouteShared";

// Append-only correction record on a locked day. Slice 1 records the
// revision with before/after snapshots; applying a correction to hours
// and re-exporting the delta is the next slice (scope section 3).
export async function POST(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { timesheetId } = await params;
    const ownerId = authenticated.effectiveOwnerId;
    const found = await loadRow(
      authenticated.supabaseClient, ownerId, "tk_timesheets", timesheetId);
    if (found.missing) return notAppliedResponse();
    if (!found.row) return NextResponse.json({ error: "That crew sheet was not found." }, { status: 404 });
    if (found.row.status !== "locked") {
      return NextResponse.json({
        error: "Revisions are for locked days. Edit the draft crew sheet directly.",
      }, { status: 409 });
    }
    const body = await request.json().catch(() => ({}));
    const validated = validateRevisionInput(body);
    if (!validated.ok) return NextResponse.json({ error: validated.error }, { status: 400 });
    const entries = await loadTable(authenticated.supabaseClient, ownerId, "tk_time_entries");
    if (!entries) return notAppliedResponse();
    const before = entries.filter((row) => row.timesheet_id === timesheetId);
    const revision = {
      owner_id: ownerId, id: newId("tk_revision"), timesheet_id: timesheetId,
      entry_id: typeof body.entryId === "string" ? body.entryId : null,
      reason: validated.value.reason,
      before_json: before,
      after_json: body.after ?? null,
      created_by: typeof body.actorName === "string" && body.actorName.trim()
        ? body.actorName.trim() : null,
      created_at: new Date().toISOString(),
    };
    const { error } = await authenticated.supabaseClient
      .from("tk_revisions").insert(revision);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true, revisionId: revision.id,
      message: `Recorded revision on locked ${found.row.crew_name} ${found.row.work_date}: ${validated.value.reason}`,
    });
  } catch (error) {
    console.error("Timekeeper revision error", error);
    return NextResponse.json({ error: "Unable to record this revision." }, { status: 500 });
  }
}
