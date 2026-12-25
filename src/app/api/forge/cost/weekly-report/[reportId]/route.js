import { NextResponse } from "next/server";
import {
  authenticatedContext,
  isMissingTable,
  notAppliedResponse,
} from "../../costRouteShared";

// DELETE a pinned weekly report snapshot (delete + regenerate is the
// edit path; snapshots are never edited in place).

export async function DELETE(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { reportId } = await params;
    const { data, error } = await authenticated.supabaseClient
      .from("cost_weekly_reports")
      .delete()
      .eq("id", reportId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, week_start_date, week_end_date")
      .maybeSingle();
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Weekly report not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Deleted the weekly report snapshot for ${data.week_start_date} to ${data.week_end_date}.`,
    });
  } catch (error) {
    console.error("Cost weekly report delete error", error);
    return NextResponse.json({ error: "Unable to delete this weekly report." }, { status: 500 });
  }
}
