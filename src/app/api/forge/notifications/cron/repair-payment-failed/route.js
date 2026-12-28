import { NextResponse } from "next/server";
import { createRentalWebhookClient } from "@/lib/supabase/createRentalWebhookClient";
import { createResendRentalEmailProvider } from "@/infrastructure/notifications/ResendRentalEmailProvider";
import { emailSendingEnabled } from "@/application/notifications/deliverNotificationEmail";
import { repairIncompletePaymentFailedNotifications } from "@/application/notifications/repairPaymentFailedNotifications";

export const runtime = "nodejs";

// Durable recovery sweep for payment_failed notification plans
// (#899/#939 fix-forwards): reconciles settled payment_failed
// events with no outbox intent, converges pending exact-event
// intents (queue RPC rolled back / subscriber lookup failed / no
// subscriber recorded yet), repairs legacy partial plans, and
// dispatches queued-but-never-attempted email rows -- independent
// of the settled Stripe event.
// Daily via vercel.json; Vercel Cron sends
// `Authorization: Bearer $CRON_SECRET` automatically when CRON_SECRET
// is set in the project env.
//
// No activation from scheduling alone: with
// FORGE_NOTIFICATIONS_EMAIL_ENABLED off (the default) the sweep
// returns immediately -- nothing scanned, written, or sent -- and
// pre-migration it reports not_applied. ?dryRun=true scans and
// reports counts without repairing or sending.

export async function GET(request) {
  if (!process.env.CRON_SECRET || request.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const dryRun = new URL(request.url).searchParams.get("dryRun") === "true";
  try {
    let provider = null;
    if (emailSendingEnabled() && !dryRun) {
      try {
        provider = createResendRentalEmailProvider();
      } catch {
        // No provider configured: still repair the plans; queued
        // email rows stay queued for the next sweep/retry.
        provider = null;
      }
    }
    const result = await repairIncompletePaymentFailedNotifications(
      createRentalWebhookClient(),
      { provider, dryRun },
    );
    return NextResponse.json({ success: true, dryRun, ...result });
  } catch (error) {
    console.error("Payment-failed notification repair sweep failed", {
      name: error?.name || "Error",
      code: error?.code || null,
    });
    return NextResponse.json(
      { error: "Unable to run the payment-failed notification repair sweep." },
      { status: 500 },
    );
  }
}
