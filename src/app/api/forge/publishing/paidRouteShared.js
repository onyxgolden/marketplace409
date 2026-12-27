import Stripe from "stripe";
import { createClient } from "@supabase/supabase-js";
import { isPaidGateEnabled } from "@/domains/publishing/paidTiers";
import { resolveStripeMode } from "@/infrastructure/billing/stripeMode";
import { loadTable } from "./publishingRouteShared";

// Shared plumbing for slice 5 paid-tier routes. MONEY GATE: the
// Stripe client is constructed ONLY when FORGE_PUBLISHING_PAID_ENABLED
// is exactly "true" -- gate off means zero Stripe calls, by
// construction, not by an if around each call. When the gate is on,
// the existing platform mode check applies (STRIPE_MODE must match
// the secret key prefix; test keys in test mode, live keys only
// when Jason flips both). The webhook is the one exception: it must
// keep projecting cancellations even if the gate is flipped back
// off, so it verifies signatures with its own secret instead.

export function publishingStripeClient(env = process.env) {
  if (!isPaidGateEnabled(env)) return null;
  const { secretKey } = resolveStripeMode(env);
  return new Stripe(secretKey);
}

// Webhook signature verification needs a Stripe instance but no API
// calls; constructEvent is local crypto. Secret required -- without
// FORGE_PUBLISHING_STRIPE_WEBHOOK_SECRET the route refuses outright.
export function webhookStripeClient(env = process.env) {
  const secret = typeof env.FORGE_PUBLISHING_STRIPE_WEBHOOK_SECRET === "string"
    ? env.FORGE_PUBLISHING_STRIPE_WEBHOOK_SECRET.trim() : "";
  if (!secret) return null;
  const { secretKey } = resolveStripeMode(env);
  return { stripe: new Stripe(secretKey), secret };
}

export function publishingServiceClient(env = process.env) {
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) return null;
  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export function publishingSiteUrl(env = process.env) {
  const raw = env?.FORGE_PUBLISHING_SITE_URL || env?.NEXT_PUBLIC_SITE_URL || "";
  const trimmed = typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
  return trimmed || "https://409marketplace.online";
}

// Tiers + subscriptions + members for the admin Tiers tab. Returns
// null when the slice 5 migration is not applied (plain-words 503).
export async function loadPaidState(supabaseClient, ownerId) {
  const [tiers, subscriptions, members] = await Promise.all([
    loadTable(supabaseClient, ownerId, "publishing_tiers"),
    loadTable(supabaseClient, ownerId, "publishing_subscriptions"),
    loadTable(supabaseClient, ownerId, "publishing_members"),
  ]);
  if (!tiers || !subscriptions || !members) return null;
  return { tiers, subscriptions, members };
}
