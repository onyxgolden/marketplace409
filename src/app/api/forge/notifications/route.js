import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  NOTIFICATION_CHANNEL_LABELS,
  filterNotifications,
  planDeliveries,
  sortNotifications,
  unreadCount,
  validateNotificationInput,
  withSubscriberNames,
} from "@/domains/notifications/notifications";
import {
  findSubscriber,
  isMissing,
  notAppliedResponse,
} from "./notificationsRouteShared";

// FORGE Notifications slice 1 -- inbox (route /forge/notifications).
// Auth + RLS gate, no appKey entitlement yet (flagged, same as CRM).
// Creating a notification writes the inbox row plus delivery-log rows:
// in-app delivered; email/sms/push queued log-only when requested in
// `channels`, suppressed when the subscriber's preference disables
// them. Nothing is sent outside the app in slice 1 -- no provider is
// connected, and every queued row's detail says so.

export async function GET(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const params = new URL(request.url).searchParams;

    const { data: notifications, error } = await authenticated.supabaseClient
      .from("notifications")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    const { data: subscribers, error: subscribersError } = await authenticated.supabaseClient
      .from("notification_subscribers")
      .select("id, display_name")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (subscribersError) {
      if (isMissing(subscribersError)) return notAppliedResponse();
      throw subscribersError;
    }
    const enriched = withSubscriberNames(notifications || [], subscribers || []);
    const visible = sortNotifications(filterNotifications(enriched, {
      search: params.get("q") || "",
      category: params.get("category") || "",
      unreadOnly: params.get("unread") === "1",
    }));
    return NextResponse.json({
      success: true,
      notifications: visible,
      // Badge count is the whole inbox, not the filtered view.
      unreadCount: unreadCount(enriched),
    });
  } catch (error) {
    console.error("Notifications list error", error);
    return NextResponse.json({ error: "Unable to load notifications." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value, channels } = validateNotificationInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });

    let subscriberName = null;
    let preferences = [];
    if (value.subscriber_id) {
      const found = await findSubscriber(
        authenticated.supabaseClient,
        authenticated.effectiveOwnerId,
        value.subscriber_id,
      );
      if (found.response) return found.response;
      if (!found.subscriber) {
        return NextResponse.json({ error: "That subscriber was not found." }, { status: 400 });
      }
      subscriberName = found.subscriber.display_name;
      const { data, error } = await authenticated.supabaseClient
        .from("notification_preferences")
        .select("*")
        .eq("owner_id", authenticated.effectiveOwnerId)
        .eq("subscriber_id", value.subscriber_id);
      if (error) {
        if (isMissing(error)) return notAppliedResponse();
        throw error;
      }
      preferences = data || [];
    }

    const now = new Date().toISOString();
    const notification = {
      owner_id: authenticated.effectiveOwnerId,
      id: `notification_${crypto.randomUUID()}`,
      ...value,
      read_at: null,
      created_at: now,
      updated_at: now,
    };
    const { error: insertError } = await authenticated.supabaseClient
      .from("notifications")
      .insert(notification);
    if (insertError) {
      if (isMissing(insertError)) return notAppliedResponse();
      throw insertError;
    }

    const planned = planDeliveries(notification, preferences, channels, now);
    const deliveryRows = planned.map((row) => ({
      owner_id: authenticated.effectiveOwnerId,
      id: `notification_delivery_${crypto.randomUUID()}`,
      notification_id: notification.id,
      ...row,
      created_at: now,
    }));
    const { error: deliveryError } = await authenticated.supabaseClient
      .from("notification_deliveries")
      .insert(deliveryRows);
    if (deliveryError) {
      if (isMissing(deliveryError)) return notAppliedResponse();
      throw deliveryError;
    }

    const summary = planned.map((row) => {
      const label = NOTIFICATION_CHANNEL_LABELS[row.channel];
      if (row.status === "delivered") return `${label} delivered`;
      if (row.status === "suppressed") return `${label} suppressed by preferences`;
      return `${label} queued (log only — no provider connected, nothing sent)`;
    }).join("; ");
    const forWhom = subscriberName ? ` for ${subscriberName}` : "";
    return NextResponse.json({
      success: true,
      notificationId: notification.id,
      deliveries: planned,
      message: `Saved notification "${notification.title}"${forWhom}. ${summary}.`,
    });
  } catch (error) {
    console.error("Notification create error", error);
    return NextResponse.json({ error: "Unable to create this notification." }, { status: 500 });
  }
}
