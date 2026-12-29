import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateNotificationInput } from "@/domains/notifications/notifications";
import {
  findSubscriber,
  isMissing,
  notAppliedResponse,
} from "../notificationsRouteShared";

// Edit a notification (title/body/category/link/subscriber), mark it
// read/unread via { read: true|false }, and/or hide/unhide it via
// { hidden: true|false } -- hide is the safe inbox path for a
// handed-off/quarantined notification that cannot be deleted
// (#971). Owner-scoped; another workspace's notification is a 404.

export async function PATCH(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { notificationId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value, read, hidden } = validateNotificationInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0 && read === undefined && hidden === undefined) {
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
    if (hidden !== undefined) patch.hidden_at = hidden ? now : null;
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
    const onlyRead = Object.keys(value).length === 0 && read !== undefined && hidden === undefined;
    const onlyHidden = Object.keys(value).length === 0 && hidden !== undefined && read === undefined;
    return NextResponse.json({
      success: true,
      message: onlyRead
        ? `Marked "${data.title}" as ${read ? "read" : "unread"}.`
        : onlyHidden
          ? hidden
            ? `Hid notification "${data.title}". Its delivery log is kept.`
            : `Unhid notification "${data.title}".`
          : `Saved notification "${data.title}".`,
    });
  } catch (error) {
    console.error("Notification update error", error);
    return NextResponse.json({ error: "Unable to update this notification." }, { status: 500 });
  }
}

const QUARANTINED_DELETE_ERROR =
  "This notification has an email that was handed to the provider and is quarantined, so it cannot be deleted -- deleting it would erase the delivery record. Hide it instead; the delivery log is kept.";

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { notificationId } = await params;

    // #971 P1-A: a handed-off/unknown/not_sent delivery identity is
    // tombstoned and cannot be cascade-erased (the database trigger
    // in 20261228260000 refuses too, covering races). Refuse here
    // in plain words and point at hide. Never-handed-off
    // notifications delete with their log as before.
    const { data: deliveries, error: deliveriesError } = await authenticated.supabaseClient
      .from("notification_deliveries")
      .select("id, status, provider_handoff_at")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("notification_id", notificationId);
    if (deliveriesError) {
      if (isMissing(deliveriesError)) return notAppliedResponse();
      throw deliveriesError;
    }
    const quarantined = (deliveries || []).some((row) =>
      row.provider_handoff_at || row.status === "unknown" || row.status === "not_sent");
    if (quarantined) {
      return NextResponse.json({ error: QUARANTINED_DELETE_ERROR }, { status: 409 });
    }

    const { data, error } = await authenticated.supabaseClient
      .from("notifications")
      .delete()
      .eq("id", notificationId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, title")
      .maybeSingle();
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      // Database tombstone guard won a race (handoff landed between
      // the check above and the delete): same plain refusal.
      if (/cannot be deleted|quarantin/i.test(error.message || "")) {
        return NextResponse.json({ error: QUARANTINED_DELETE_ERROR }, { status: 409 });
      }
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
