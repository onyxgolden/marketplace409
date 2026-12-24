import { NextResponse } from "next/server";
import {
  authenticatedContext,
  isMissingTable,
  money,
  notAppliedResponse,
} from "../../costRouteShared";

// A pinned projection is a snapshot: it is not edited in place (that
// would break the pin). Delete it and run a new projection to reprice.

export async function DELETE(request, { params }) {
  try {
    const authenticated = await authenticatedContext();
    if (authenticated.response) return authenticated.response;
    const { projectionId } = await params;
    const { data, error } = await authenticated.supabaseClient
      .from("cost_projections")
      .delete()
      .eq("id", projectionId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, etc_amount, etc_source")
      .maybeSingle();
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Projection not found." }, { status: 404 });
    const label = data.etc_source === "manual_override" ? "manual ETC" : "ETC";
    return NextResponse.json({
      success: true,
      message: `Deleted the pinned projection (${label} ${money(data.etc_amount)}). Run a new projection to reprice.`,
    });
  } catch (error) {
    console.error("Cost projection delete error", error);
    return NextResponse.json({ error: "Unable to delete this projection." }, { status: 500 });
  }
}
