import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  filterSubscribers,
  sortSubscribers,
  validateSubscriberInput,
} from "@/domains/notifications/notifications";
import { isMissing, notAppliedResponse } from "../notificationsRouteShared";

// Subscribers: the people notifications are for (owner/tenant/vendor/
// professional/other). user_id optionally links an auth user; people
// without a FORGE login can still be subscribers.

export async function GET(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const query = new URL(request.url).searchParams.get("q") || "";

    const { data: subscribers, error } = await authenticated.supabaseClient
      .from("notification_subscribers")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    const { data: notifications, error: notificationsError } = await authenticated.supabaseClient
      .from("notifications")
      .select("subscriber_id, read_at")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (notificationsError) {
      if (isMissing(notificationsError)) return notAppliedResponse();
      throw notificationsError;
    }
    const counts = new Map();
    for (const row of notifications || []) {
      if (!row.subscriber_id) continue;
      const entry = counts.get(row.subscriber_id) || { total: 0, unread: 0 };
      entry.total += 1;
      if (!row.read_at) entry.unread += 1;
      counts.set(row.subscriber_id, entry);
    }
    const enriched = (subscribers || []).map((subscriber) => ({
      ...subscriber,
      notificationCount: counts.get(subscriber.id)?.total || 0,
      unreadCount: counts.get(subscriber.id)?.unread || 0,
    }));
    return NextResponse.json({
      success: true,
      subscribers: filterSubscribers(sortSubscribers(enriched), query),
    });
  } catch (error) {
    console.error("Subscriber list error", error);
    return NextResponse.json({ error: "Unable to load subscribers." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateSubscriberInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });

    const now = new Date().toISOString();
    const subscriber = {
      owner_id: authenticated.effectiveOwnerId,
      id: `notification_subscriber_${crypto.randomUUID()}`,
      ...value,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient
      .from("notification_subscribers")
      .insert(subscriber);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      subscriberId: subscriber.id,
      message: `Saved subscriber ${subscriber.display_name}.`,
    });
  } catch (error) {
    console.error("Subscriber create error", error);
    return NextResponse.json({ error: "Unable to create this subscriber." }, { status: 500 });
  }
}
