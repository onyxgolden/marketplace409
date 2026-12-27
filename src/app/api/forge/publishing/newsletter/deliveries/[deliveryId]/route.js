import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  isMissing, loadTable, notAppliedResponse,
} from "../../../publishingRouteShared";

// Delete one email log row. The member and the send are kept.

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const client = authenticated.supabaseClient;
    const { deliveryId } = await params;
    const deliveries = await loadTable(
      client, ownerId, "publishing_newsletter_deliveries");
    if (!deliveries) return notAppliedResponse();
    const delivery = deliveries.find((row) => row.id === deliveryId);
    if (!delivery) {
      return NextResponse.json(
        { error: "That email log row was not found." }, { status: 404 });
    }
    const { error } = await client.from("publishing_newsletter_deliveries")
      .delete().eq("owner_id", ownerId).eq("id", deliveryId);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      message: `Deleted the log row for ${delivery.email}. The member was kept.`,
    });
  } catch (error) {
    console.error("Publishing newsletter log delete error", error);
    return NextResponse.json(
      { error: "Unable to delete this log row." }, { status: 500 });
  }
}
