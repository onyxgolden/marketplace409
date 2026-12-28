// FORGE Notifications slice 2 -- email dispatch on the existing sender.
//
// One attempt against one queued/failed email delivery row:
//   - preference re-checked AT SEND TIME: an opt-out recorded after the
//     row was planned still suppresses the send (suppressed log row,
//     attempts untouched, provider never called);
//   - no subscriber / no email address -> failed, loud in the log;
//   - sender identity comes from the owner's existing
//     rental_email_settings (same Resend stack as Rental email); no
//     active settings -> failed, loud, no invented from-address;
//   - provider success -> delivered + provider message id;
//   - provider failure -> failed + provider detail, attempts counted.
// Retry is bounded by MAX_EMAIL_ATTEMPTS (domain): a row at the cap is
// never attempted again and stays failed until a person acts. Nothing
// here sends unless the caller passes a provider AND the enable gate
// (FORGE_NOTIFICATIONS_EMAIL_ENABLED) is on -- see
// notificationsRouteShared / the trigger. Tests inject a provider
// double; no test sends to a real person.
//
// Delivery claim (#939 fix-forward): every attempt first wins the
// atomic claim_notification_email_delivery RPC (token + expiry from
// the database clock at the claim instant, migration
// 20261228210000), so webhook, sweep, create, and retry racing one
// row cannot invoke the provider twice -- plan uniqueness alone was
// not serialization. Outcome writes are fenced by the claim token
// and clear it; a lost claim (expiry + reclaim mid-send) makes the
// outcome write match zero rows and throw instead of overwriting
// the new owner's outcome. Pre-migration the claim RPC is missing
// and the attempt fails closed (skipped, provider never called):
// no unclaimed dispatch. An expired claim is reclaimable, and the
// deterministic delivery id keeps the provider idempotency key
// stable if the original send actually reached the provider.

import {
  MAX_EMAIL_ATTEMPTS,
  NOTIFICATION_CATEGORY_LABELS,
  isChannelEnabled,
  renderEmailTemplate,
} from "@/domains/notifications/notifications";

export function emailSendingEnabled(env = process.env) {
  return env.FORGE_NOTIFICATIONS_EMAIL_ENABLED === "true";
}

// The owner's active sender identity from the existing Rental email
// settings, or null. Never throws on a missing table (pre-migration
// rental settings always exist in production; tests may omit them).
export async function resolveEmailSender(db, ownerId) {
  const { data, error } = await db
    .from("rental_email_settings")
    .select("provider,sender_name,sender_email,status")
    .eq("owner_id", ownerId)
    .eq("status", "active")
    .maybeSingle();
  if (error || !data || data.provider !== "resend") return null;
  if (!data.sender_name || !data.sender_email) return null;
  return { senderName: data.sender_name, senderEmail: data.sender_email };
}

export const EMAIL_CLAIM_TTL_SECONDS = 600;

function isMissingRpc(error) {
  return Boolean(error) && (error.code === "PGRST202" || error.code === "42883");
}

// Win the delivery claim or explain why not. Returns
// { claimed, reason, delivery, claimToken }; the returned delivery
// is the fresh claimed row (attempts/status as of the claim), never
// the caller's possibly stale snapshot.
export async function claimEmailDelivery(db, { ownerId, delivery }) {
  const claimToken = globalThis.crypto.randomUUID();
  const { data, error } = await db.rpc("claim_notification_email_delivery", {
    p_owner_id: ownerId,
    p_delivery_id: delivery.id,
    p_claim_token: claimToken,
    p_ttl_seconds: EMAIL_CLAIM_TTL_SECONDS,
  });
  if (error) {
    if (isMissingRpc(error)) {
      return { claimed: false, reason: "not_applied", delivery: null, claimToken: null };
    }
    throw error;
  }
  return {
    claimed: Boolean(data?.claimed),
    reason: data?.reason || null,
    delivery: data?.delivery || null,
    claimToken: data?.claimed ? claimToken : null,
  };
}

// Token-fenced outcome write: only the claim holder may record the
// outcome, and recording clears the claim. Zero matched rows means
// the claim was lost (expired and reclaimed) -- throw rather than
// overwrite the new holder's row; the caller logs it and the
// deterministic provider idempotency key bounds any duplicate.
async function recordOutcome(db, ownerId, delivery, fields, claimToken) {
  const { data, error } = await db
    .from("notification_deliveries")
    .update({ ...fields, claim_token: null, claim_expires_at: null })
    .eq("owner_id", ownerId)
    .eq("id", delivery.id)
    .eq("claim_token", claimToken)
    .select();
  if (error) throw error;
  if (!data || data.length === 0) {
    const lost = new Error("Notification email delivery claim was lost before the outcome was recorded.");
    lost.code = "claim_lost";
    throw lost;
  }
  return { ...delivery, ...fields };
}

// Attempt one email delivery. `provider` is the existing Resend sender
// shape ({ send(message) -> { messageId } }); `sender` may be injected
// (tests) or resolved from rental_email_settings. Returns
// { status, detail, attempts, capped? } -- the delivery row in the
// database carries the same outcome.
export async function attemptEmailDelivery(db, {
  ownerId,
  notification,
  subscriber,
  delivery,
  preferences = [],
  template = null,
  provider,
  sender = undefined,
  nowIso = null,
}) {
  const now = nowIso || new Date().toISOString();

  // Claim before any provider call or outcome write. A refused
  // claim is an honest skip/cap, never a send: another holder is
  // dispatching (claim_held), the row already settled, the retry
  // cap is reached, or the claim migration is not applied yet.
  const claim = await claimEmailDelivery(db, { ownerId, delivery });
  if (!claim.claimed) {
    const freshAttempts = claim.delivery?.attempts ?? delivery.attempts ?? 0;
    if (claim.reason === "capped") {
      return {
        status: "failed",
        capped: true,
        attempts: freshAttempts,
        detail: `Retry limit reached (${MAX_EMAIL_ATTEMPTS} attempts). This email will not be retried automatically.`,
      };
    }
    const details = {
      claim_held: "Another send attempt is already in progress for this email. Nothing was sent again.",
      already_delivered: "This email was already delivered. Nothing was sent again.",
      suppressed: "This email was suppressed by the subscriber's preferences. Nothing was sent.",
      not_applied: "Email delivery claims are not set up yet, so nothing was sent.",
      not_found: "The delivery no longer exists. Nothing was sent.",
      not_email: "Not an email delivery.",
    };
    return {
      status: "skipped",
      reason: claim.reason,
      attempts: freshAttempts,
      detail: details[claim.reason] || "This email was not attempted. Nothing was sent.",
    };
  }
  const claimedDelivery = claim.delivery || delivery;
  const attempts = claimedDelivery.attempts || 0;

  if (!isChannelEnabled(preferences, notification.category, "email")) {
    const categoryLabel = NOTIFICATION_CATEGORY_LABELS[notification.category]
      || notification.category;
    const detail = `Suppressed at send time: email is turned off for ${categoryLabel.toLowerCase()} in this subscriber's preferences. Nothing was sent.`;
    await recordOutcome(db, ownerId, claimedDelivery, {
      status: "suppressed",
      detail,
      attempted_at: null,
    }, claim.claimToken);
    return { status: "suppressed", detail, attempts };
  }

  const fail = async (detail) => {
    const nextAttempts = attempts + 1;
    const cappedNote = nextAttempts >= MAX_EMAIL_ATTEMPTS
      ? ` Retry limit reached (${MAX_EMAIL_ATTEMPTS} attempts).`
      : "";
    const fullDetail = `${detail}${cappedNote}`;
    await recordOutcome(db, ownerId, claimedDelivery, {
      status: "failed",
      detail: fullDetail,
      attempts: nextAttempts,
      attempted_at: now,
    }, claim.claimToken);
    return { status: "failed", detail: fullDetail, attempts: nextAttempts };
  };

  if (!subscriber?.email) {
    return fail("Failed: this subscriber has no email address, so nothing was sent.");
  }
  const resolvedSender = sender === undefined
    ? await resolveEmailSender(db, ownerId)
    : sender;
  if (!resolvedSender) {
    return fail("Failed: no active email sender is set up for this workspace, so nothing was sent.");
  }
  if (!provider || typeof provider.send !== "function") {
    return fail("Failed: no email provider is connected, so nothing was sent.");
  }

  const { subject, bodyText } = renderEmailTemplate(template, notification, subscriber);
  try {
    const sent = await provider.send({
      id: claimedDelivery.id,
      ownerId,
      senderName: resolvedSender.senderName,
      senderEmail: resolvedSender.senderEmail,
      recipient: subscriber.email,
      subject,
      bodyText,
    });
    const detail = `Delivered by email to ${subscriber.email}.`;
    await recordOutcome(db, ownerId, claimedDelivery, {
      status: "delivered",
      detail,
      attempts: attempts + 1,
      provider_message_id: sent?.messageId ? String(sent.messageId) : null,
      attempted_at: now,
    }, claim.claimToken);
    return { status: "delivered", detail, attempts: attempts + 1 };
  } catch (error) {
    const reason = error instanceof Error && error.message
      ? error.message
      : "Provider delivery failed.";
    return fail(`Failed: ${reason}`);
  }
}

// Load everything one delivery attempt needs (notification, subscriber,
// preferences, category template) and attempt it. Used by the create
// route, the retry route, and the payment_failed trigger so all three
// share identical gating. Returns the attempt outcome, or
// { status: "skipped", detail } when the row is not an email row.
export async function dispatchEmailDelivery(db, {
  ownerId,
  delivery,
  provider,
  sender = undefined,
  nowIso = null,
}) {
  if (!delivery || delivery.channel !== "email") {
    return { status: "skipped", detail: "Not an email delivery.", attempts: delivery?.attempts || 0 };
  }
  const { data: notification, error: notificationError } = await db
    .from("notifications")
    .select("*")
    .eq("owner_id", ownerId)
    .eq("id", delivery.notification_id)
    .maybeSingle();
  if (notificationError) throw notificationError;
  if (!notification) {
    return { status: "skipped", detail: "The notification no longer exists.", attempts: delivery.attempts || 0 };
  }

  let subscriber = null;
  let preferences = [];
  if (notification.subscriber_id) {
    const { data, error } = await db
      .from("notification_subscribers")
      .select("*")
      .eq("owner_id", ownerId)
      .eq("id", notification.subscriber_id)
      .maybeSingle();
    if (error) throw error;
    subscriber = data || null;
    const preferenceResult = await db
      .from("notification_preferences")
      .select("*")
      .eq("owner_id", ownerId)
      .eq("subscriber_id", notification.subscriber_id);
    if (preferenceResult.error) throw preferenceResult.error;
    preferences = preferenceResult.data || [];
  }

  const templateResult = await db
    .from("notification_templates")
    .select("*")
    .eq("owner_id", ownerId)
    .eq("category", notification.category)
    .maybeSingle();
  // Pre-migration the templates table may not exist yet; the default
  // template applies instead of failing the send.
  const template = templateResult.error ? null : templateResult.data;

  return attemptEmailDelivery(db, {
    ownerId,
    notification,
    subscriber,
    delivery,
    preferences,
    template,
    provider,
    sender,
    nowIso,
  });
}
