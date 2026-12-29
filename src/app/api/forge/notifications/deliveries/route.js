import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  DELIVERY_READ_COLUMNS,
  sortDeliveries,
  withNotificationTitles,
} from "@/domains/notifications/notifications";
import { isMissing, notAppliedResponse } from "../notificationsRouteShared";

// Delivery log, newest first. Slice 1 rows are in-app delivered plus
// email/sms/push queued (log only, no provider connected) or suppressed
// by preference. ?notificationId= and ?status= narrow the list.

export async function GET(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const params = new URL(request.url).searchParams;

    const { data: deliveries, error } = await authenticated.supabaseClient
      .from("notification_deliveries")
      // Safe columns only (#966): claim/handoff tokens are server
      // secrets not granted to authenticated; select("*") is refused.
      .select(DELIVERY_READ_COLUMNS)
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    const { data: notifications, error: notificationsError } = await authenticated.supabaseClient
      .from("notifications")
      .select("id, title")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (notificationsError) {
      if (isMissing(notificationsError)) return notAppliedResponse();
      throw notificationsError;
    }
    let visible = withNotificationTitles(deliveries || [], notifications || []);
    const notificationId = params.get("notificationId") || "";
    const status = params.get("status") || "";
    if (notificationId) {
      visible = visible.filter((row) => row.notification_id === notificationId);
    }
    if (status) visible = visible.filter((row) => row.status === status);
    return NextResponse.json({
      success: true,
      deliveries: sortDeliveries(visible),
    });
  } catch (error) {
    console.error("Delivery list error", error);
    return NextResponse.json({ error: "Unable to load the delivery log." }, { status: 500 });
  }
}
