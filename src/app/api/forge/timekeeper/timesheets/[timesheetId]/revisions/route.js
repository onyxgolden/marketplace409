import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateRevisionInput } from "@/domains/timekeeper/timekeeper";
import {
  callTkRpc, loadRow, newId, notAppliedResponse,
} from "../../../timekeeperRouteShared";

// Append-only correction record on a locked day. The RPC takes the
// before snapshot in the database, pins the entry to the sheet, and
// stamps auth.uid() attribution (#919). Applying a correction to
// hours and re-exporting the delta is the next slice (scope section 3).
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
    const revision = {
      id: newId("tk_revision"), timesheet_id: timesheetId,
      entry_id: typeof body.entryId === "string" ? body.entryId : null,
      reason: validated.value.reason,
      after_json: body.after ?? null,
      actor_name: typeof body.actorName === "string" && body.actorName.trim()
        ? body.actorName.trim() : null,
    };
    const { response } = await callTkRpc(
      authenticated.supabaseClient, "tk_record_revision",
      { p_owner_id: ownerId, p_revision: revision });
    if (response) return response;
    return NextResponse.json({
      success: true, revisionId: revision.id,
      message: `Recorded revision on locked ${found.row.crew_name} ${found.row.work_date}: ${validated.value.reason}`,
    });
  } catch (error) {
    console.error("Timekeeper revision error", error);
    return NextResponse.json({ error: "Unable to record this revision." }, { status: 500 });
  }
}
