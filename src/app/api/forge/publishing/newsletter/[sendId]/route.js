import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { isMissing, loadTable, notAppliedResponse } from "../../publishingRouteShared";

// Delete one newsletter send and its delivery log (cascade). The post
// and the members are kept; the confirmation states the counts.

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const client = authenticated.supabaseClient;
    const { sendId } = await params;
    const sends = await loadTable(client, ownerId, "publishing_newsletter_sends");
    if (!sends) return notAppliedResponse();
    const send = sends.find((row) => row.id === sendId);
    if (!send) {
      return NextResponse.json(
        { error: "That newsletter send was not found." }, { status: 404 });
    }
    const deliveries = await loadTable(
      client, ownerId, "publishing_newsletter_deliveries");
    if (!deliveries) return notAppliedResponse();
    const logCount = deliveries.filter((row) => row.send_id === sendId).length;
    const { error } = await client.from("publishing_newsletter_sends")
      .delete().eq("owner_id", ownerId).eq("id", sendId);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      message: `Deleted the "${send.post_title}" send and its ${logCount} `
        + `log row${logCount === 1 ? "" : "s"}. The post and members were kept.`,
    });
  } catch (error) {
    console.error("Publishing newsletter delete error", error);
    return NextResponse.json(
      { error: "Unable to delete this newsletter send." }, { status: 500 });
  }
}
