import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  DELIVERY_READ_COLUMNS,
  MAX_EMAIL_ATTEMPTS,
  canRetryDelivery,
} from "@/domains/notifications/notifications";
import { createRentalWebhookClient } from "@/lib/supabase/createRentalWebhookClient";
import { dispatchEmailDelivery } from "@/application/notifications/deliverNotificationEmail";
import { createResendRentalEmailProvider } from "@/infrastructure/notifications/ResendRentalEmailProvider";
import {
  emailSendingEnabled,
  isMissing,
  notAppliedResponse,
} from "../../../notificationsRouteShared";

// Retry one failed/queued email delivery by hand. Bounded: a row at
// MAX_EMAIL_ATTEMPTS is refused in plain words and stays failed in
// the log. Preference gating is re-checked at send time inside the
// dispatch, so retrying after an opt-out suppresses instead of
// sending. With the email gate off, retry is refused honestly --
// nothing sends until Jason turns sending on.

export async function POST(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { deliveryId } = await params;

    const { data: delivery, error } = await authenticated.supabaseClient
      .from("notification_deliveries")
      .select(DELIVERY_READ_COLUMNS)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("id", deliveryId)
      .maybeSingle();
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    if (!delivery) {
      return NextResponse.json({ error: "That delivery was not found." }, { status: 404 });
    }
    if (delivery.channel !== "email") {
      return NextResponse.json(
        { error: "Only email deliveries can be retried." },
        { status: 400 },
      );
    }
    if (delivery.status === "delivered") {
      return NextResponse.json(
        { error: "This email was already delivered. Nothing was sent again." },
        { status: 409 },
      );
    }
    if (delivery.status === "suppressed") {
      return NextResponse.json(
        { error: "This email was suppressed by the subscriber's preferences. Turn email back on for this category first." },
        { status: 409 },
      );
    }
    if (delivery.status === "unknown") {
      return NextResponse.json(
        { error: "This email was already handed to the provider and its outcome is not confirmed. It will not be sent again -- check with the provider, then resolve it as delivered or confirmed not sent." },
        { status: 409 },
      );
    }
    if (delivery.status === "not_sent" || delivery.provider_handoff_at) {
      // Terminal/quarantined (#966): a confirmed-not-sent resolution
      // (or a legacy failed row with a handoff stamp) never re-enables
      // this row -- lease expiry does not prove the handed-off worker
      // cannot resume.
      return NextResponse.json(
        { error: "This email was confirmed not sent after an unconfirmed handoff and is closed. It will not be sent again -- create a new notification if it is still needed." },
        { status: 409 },
      );
    }
    if (!canRetryDelivery(delivery)) {
      return NextResponse.json(
        { error: `Retry limit reached (${MAX_EMAIL_ATTEMPTS} attempts). This email will not be retried again.` },
        { status: 409 },
      );
    }
    if (!emailSendingEnabled()) {
      return NextResponse.json(
        { error: "Email sending is not turned on yet, so nothing was sent." },
        { status: 409 },
      );
    }

    let provider;
    try {
      provider = createResendRentalEmailProvider();
    } catch {
      return NextResponse.json(
        { error: "No email provider is connected, so nothing was sent." },
        { status: 409 },
      );
    }

    // Dispatch on the SERVER client (#966 boundary): transitions are
    // service-only RPCs; the authenticated check above fixed the owner.
    let serverClient;
    try {
      serverClient = createRentalWebhookClient();
    } catch {
      return NextResponse.json(
        { error: "Email delivery is not set up on the server yet, so nothing was sent." },
        { status: 409 },
      );
    }
    const outcome = await dispatchEmailDelivery(serverClient, {
      ownerId: authenticated.effectiveOwnerId,
      delivery,
      provider,
    });
    return NextResponse.json({
      success: outcome.status === "delivered",
      status: outcome.status,
      attempts: outcome.attempts,
      message: outcome.detail,
    });
  } catch (error) {
    console.error("Notification delivery retry error", error);
    return NextResponse.json({ error: "Unable to retry this email." }, { status: 500 });
  }
}
