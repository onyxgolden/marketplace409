import { NextResponse } from "next/server";
import { createResendRentalEmailProvider } from "@/infrastructure/notifications/ResendRentalEmailProvider";
import { isNewsletterEmailGateEnabled } from "@/domains/publishing/newsletter";
import { isMissing, loadTable, notAppliedResponse } from "../publishingRouteShared";

// Shared plumbing for slice 4 newsletter routes. The provider is the
// EXISTING Resend sender (same stack as Rental email); it is only
// constructed when the email gate is ON, so a missing RESEND_API_KEY
// can never break queueing while the gate is off, and gate-on without
// a key fails loud in the send log instead of throwing a 500.

export function newsletterProvider(env = process.env) {
  if (!isNewsletterEmailGateEnabled(env)) return null;
  try {
    return createResendRentalEmailProvider(env);
  } catch {
    return null;
  }
}

// Admin responses never carry unsubscribe tokens or claim tokens.
export function publicDelivery(row) {
  const {
    unsubscribe_token, unsubscribe_token_hash,
    claim_token, claimed_at, claim_expires_at,
    provider_handoff_token, ...rest
  } = row;
  return rest;
}

export async function loadNewsletterState(supabaseClient, ownerId) {
  const [templates, sends, deliveries] = await Promise.all([
    loadTable(supabaseClient, ownerId, "publishing_newsletter_templates"),
    loadTable(supabaseClient, ownerId, "publishing_newsletter_sends"),
    loadTable(supabaseClient, ownerId, "publishing_newsletter_deliveries"),
  ]);
  if (!templates || !sends || !deliveries) return null;
  return { templates, sends, deliveries };
}

export function refusalResponse(error) {
  if (error?.refusal) {
    return NextResponse.json(
      { error: error.refusal }, { status: error.status || 400 });
  }
  if (isMissing(error)) return notAppliedResponse();
  return null;
}
