import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  BUILT_IN_NEWSLETTER_TEMPLATE, NEWSLETTER_PLACEHOLDERS,
  deliveryCounts, isNewsletterEmailGateEnabled, selectRecipients,
} from "@/domains/publishing/newsletter";
import {
  dispatchNewsletterSend, queueNewsletterSend,
} from "@/application/publishing/newsletterSend";
import { isMissing, loadTable, notAppliedResponse } from "../publishingRouteShared";
import {
  loadNewsletterState, newsletterProvider, publicDelivery, refusalResponse,
} from "./newsletterRouteShared";

// FORGE Publishing slice 4 -- newsletter send panel data + queue/send.
// Gate OFF (default): queueing works, dispatch refuses honestly, zero
// provider calls, nothing sends. Gate ON: queue then dispatch in the
// same request (Novu manual-create pattern), send-time suppression
// re-checked per member. Re-sending a post that already has a send
// needs confirmResend so a double click cannot double-email.

export async function GET() {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const state = await loadNewsletterState(authenticated.supabaseClient, ownerId);
    if (!state) return notAppliedResponse();
    const members = await loadTable(
      authenticated.supabaseClient, ownerId, "publishing_members");
    if (!members) return notAppliedResponse();
    const { eligible, excluded } = selectRecipients(members);
    const sends = [...state.sends]
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .map((send) => ({
        ...send,
        counts: deliveryCounts(
          state.deliveries.filter((row) => row.send_id === send.id)),
      }));
    const deliveries = [...state.deliveries]
      .sort((a, b) => String(b.queued_at).localeCompare(String(a.queued_at)))
      .map(publicDelivery);
    return NextResponse.json({
      success: true,
      emailGateEnabled: isNewsletterEmailGateEnabled(),
      recipientCounts: { eligible: eligible.length, excluded: excluded.length },
      templates: state.templates,
      builtInTemplate: BUILT_IN_NEWSLETTER_TEMPLATE,
      placeholders: NEWSLETTER_PLACEHOLDERS,
      sends,
      deliveries,
    });
  } catch (error) {
    console.error("Publishing newsletter load error", error);
    return NextResponse.json(
      { error: "Unable to load the newsletter panel." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const client = authenticated.supabaseClient;
    const body = await request.json().catch(() => ({}));
    const state = await loadNewsletterState(client, ownerId);
    if (!state) return notAppliedResponse();
    const [posts, members] = await Promise.all([
      loadTable(client, ownerId, "publishing_posts"),
      loadTable(client, ownerId, "publishing_members"),
    ]);
    if (!posts || !members) return notAppliedResponse();
    const post = posts.find((row) => row.id === body.postId);
    if (!post) {
      return NextResponse.json({ error: "That post was not found." }, { status: 404 });
    }
    const priorSends = state.sends.filter((row) => row.post_id === post.id);
    if (priorSends.length && body.confirmResend !== true) {
      return NextResponse.json({
        error: `"${post.title}" already has ${priorSends.length} newsletter `
          + `send${priorSends.length === 1 ? "" : "s"}. Confirm to email it again.`,
        needsConfirmResend: true,
      }, { status: 409 });
    }
    const queued = await queueNewsletterSend({
      client, ownerId, post, members,
      templates: state.templates,
      templateId: body.templateId || null,
    });
    const result = await dispatchNewsletterSend({
      client, ownerId, sendId: queued.send.id,
      provider: newsletterProvider(),
    });
    return NextResponse.json({
      success: true,
      sendId: queued.send.id,
      gateOff: result.gateOff,
      counts: result.counts,
      message: result.gateOff
        ? `Queued "${post.title}" for ${queued.counts.queued} member`
          + `${queued.counts.queued === 1 ? "" : "s"}`
          + `${queued.counts.suppressed ? ` (${queued.counts.suppressed} suppressed)` : ""}. `
          + result.message
        : result.message,
    });
  } catch (error) {
    const refusal = refusalResponse(error);
    if (refusal) return refusal;
    if (isMissing(error)) return notAppliedResponse();
    console.error("Publishing newsletter send error", error);
    return NextResponse.json(
      { error: "Unable to queue this newsletter send." }, { status: 500 });
  }
}
