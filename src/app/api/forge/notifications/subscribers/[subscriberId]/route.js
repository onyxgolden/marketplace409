import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateSubscriberInput } from "@/domains/notifications/notifications";
import {
  findSubscriber,
  isMissing,
  notAppliedResponse,
} from "../../notificationsRouteShared";

// Edit/delete one subscriber. Deleting keeps their notifications in the
// inbox, unassigned (FK SET NULL), removes their preferences (CASCADE),
// and states the kept count in plain words.

export async function PATCH(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { subscriberId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateSubscriberInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }

    const patch = { ...value, updated_at: new Date().toISOString() };
    const { data, error } = await authenticated.supabaseClient
      .from("notification_subscribers")
      .update(patch)
      .eq("id", subscriberId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, display_name")
      .maybeSingle();
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Subscriber not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Saved subscriber ${data.display_name}.`,
    });
  } catch (error) {
    console.error("Subscriber update error", error);
    return NextResponse.json({ error: "Unable to update this subscriber." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { subscriberId } = await params;

    const found = await findSubscriber(
      authenticated.supabaseClient,
      authenticated.effectiveOwnerId,
      subscriberId,
    );
    if (found.response) return found.response;
    if (!found.subscriber) {
      return NextResponse.json({ error: "Subscriber not found." }, { status: 404 });
    }
    const { data: kept, error: keptError } = await authenticated.supabaseClient
      .from("notifications")
      .select("id")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("subscriber_id", subscriberId);
    if (keptError) {
      if (isMissing(keptError)) return notAppliedResponse();
      throw keptError;
    }
    const keptCount = (kept || []).length;

    const { data, error } = await authenticated.supabaseClient
      .from("notification_subscribers")
      .delete()
      .eq("id", subscriberId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, display_name")
      .maybeSingle();
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Subscriber not found." }, { status: 404 });
    const keptWords = keptCount === 0
      ? "They had no notifications."
      : keptCount === 1
        ? "Their 1 notification stays in the inbox, now unassigned."
        : `Their ${keptCount} notifications stay in the inbox, now unassigned.`;
    return NextResponse.json({
      success: true,
      message: `Deleted subscriber ${data.display_name}. ${keptWords} Their channel preferences were removed.`,
    });
  } catch (error) {
    console.error("Subscriber delete error", error);
    return NextResponse.json({ error: "Unable to delete this subscriber." }, { status: 500 });
  }
}
