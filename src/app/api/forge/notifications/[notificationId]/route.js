import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateNotificationInput } from "@/domains/notifications/notifications";
import {
  findSubscriber,
  isMissing,
  notAppliedResponse,
} from "../notificationsRouteShared";

// Edit a notification (title/body/category/link/subscriber) and/or mark
// it read/unread via { read: true|false }. Owner-scoped; another
// workspace's notification is a plain 404.

export async function PATCH(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { notificationId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value, read } = validateNotificationInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0 && read === undefined) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }

    if ("subscriber_id" in value && value.subscriber_id) {
      const found = await findSubscriber(
        authenticated.supabaseClient,
        authenticated.effectiveOwnerId,
        value.subscriber_id,
      );
      if (found.response) return found.response;
      if (!found.subscriber) {
        return NextResponse.json({ error: "That subscriber was not found." }, { status: 400 });
      }
    }

    const now = new Date().toISOString();
    const patch = { ...value, updated_at: now };
    if (read !== undefined) patch.read_at = read ? now : null;
    const { data, error } = await authenticated.supabaseClient
      .from("notifications")
      .update(patch)
      .eq("id", notificationId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, title, read_at")
      .maybeSingle();
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Notification not found." }, { status: 404 });
    const onlyRead = Object.keys(value).length === 0 && read !== undefined;
    return NextResponse.json({
      success: true,
      message: onlyRead
        ? `Marked "${data.title}" as ${read ? "read" : "unread"}.`
        : `Saved notification "${data.title}".`,
    });
  } catch (error) {
    console.error("Notification update error", error);
    return NextResponse.json({ error: "Unable to update this notification." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { notificationId } = await params;

    const { data, error } = await authenticated.supabaseClient
      .from("notifications")
      .delete()
      .eq("id", notificationId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, title")
      .maybeSingle();
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Notification not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Deleted notification "${data.title}". Its delivery log went with it.`,
    });
  } catch (error) {
    console.error("Notification delete error", error);
    return NextResponse.json({ error: "Unable to delete this notification." }, { status: 500 });
  }
}
