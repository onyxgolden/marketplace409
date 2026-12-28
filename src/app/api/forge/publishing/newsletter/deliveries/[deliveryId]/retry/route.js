import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  canRetryDelivery, isDeliveryClaimed, isUnknownNoFurtherAttempt,
} from "@/domains/publishing/newsletter";
import { dispatchNewsletterSend } from "@/application/publishing/newsletterSend";
import {
  isMissing, loadTable, notAppliedResponse,
} from "../../../../publishingRouteShared";
import { newsletterProvider, refusalResponse } from "../../../newsletterRouteShared";

// Retry one queued/failed/unknown delivery (bounded at 3 attempts;
// unknown retries re-present the same provider idempotency id after
// the claim expires). Gate OFF
// refuses in plain words with zero provider calls; send-time
// unsubscribe/suppression is re-checked inside the dispatcher.

export async function POST(request, { params }) {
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
    if (!canRetryDelivery(delivery)) {
      return NextResponse.json({
        error: isDeliveryClaimed(delivery)
          ? "That email is already being sent by another dispatch — nothing was sent twice."
          : delivery.status === "delivered"
            ? "That email was already delivered."
            : delivery.status === "suppressed"
              ? "That member is suppressed or unsubscribed — the email will not be sent."
              : isUnknownNoFurtherAttempt(delivery)
                // #955: unresolved acceptance, closed to retries --
                // never claim it was not emailed.
                ? "That email's outcome is unknown and no further attempt will be made — the provider may have accepted it before the recipient opted out or changed address. Check with the provider before resending."
                : delivery.status === "unknown"
                  ? "That email's outcome is unknown after 3 attempts — the provider may have accepted it. Check with the provider before resending."
                  : "That email already failed 3 times — no more retries.",
      }, { status: 409 });
    }
    const result = await dispatchNewsletterSend({
      client, ownerId, sendId: delivery.send_id, deliveryId,
      provider: newsletterProvider(),
    });
    return NextResponse.json({
      success: true,
      gateOff: result.gateOff,
      counts: result.counts,
      message: result.message,
    });
  } catch (error) {
    const refusal = refusalResponse(error);
    if (refusal) return refusal;
    if (isMissing(error)) return notAppliedResponse();
    console.error("Publishing newsletter retry error", error);
    return NextResponse.json(
      { error: "Unable to retry this email." }, { status: 500 });
  }
}
