import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { dispatchNewsletterSend } from "@/application/publishing/newsletterSend";
import { isMissing, notAppliedResponse } from "../../../publishingRouteShared";
import { newsletterProvider, refusalResponse } from "../../newsletterRouteShared";

// Dispatch (or resume) one queued newsletter send. Gate OFF refuses
// honestly with zero provider calls; send-time unsubscribe/suppression
// is re-checked per member inside the dispatcher.

export async function POST(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { sendId } = await params;
    const result = await dispatchNewsletterSend({
      client: authenticated.supabaseClient,
      ownerId: authenticated.effectiveOwnerId,
      sendId,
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
    console.error("Publishing newsletter dispatch error", error);
    return NextResponse.json(
      { error: "Unable to dispatch this newsletter send." }, { status: 500 });
  }
}
