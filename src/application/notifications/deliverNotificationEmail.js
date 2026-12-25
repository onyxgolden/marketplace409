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

async function recordOutcome(db, ownerId, delivery, fields) {
  const { error } = await db
    .from("notification_deliveries")
    .update(fields)
    .eq("owner_id", ownerId)
    .eq("id", delivery.id);
  if (error) throw error;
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
  const attempts = delivery.attempts || 0;

  if (!isChannelEnabled(preferences, notification.category, "email")) {
    const categoryLabel = NOTIFICATION_CATEGORY_LABELS[notification.category]
      || notification.category;
    const detail = `Suppressed at send time: email is turned off for ${categoryLabel.toLowerCase()} in this subscriber's preferences. Nothing was sent.`;
    await recordOutcome(db, ownerId, delivery, {
      status: "suppressed",
      detail,
      attempted_at: null,
    });
    return { status: "suppressed", detail, attempts };
  }

  if (attempts >= MAX_EMAIL_ATTEMPTS) {
    return {
      status: "failed",
      capped: true,
      attempts,
      detail: `Retry limit reached (${MAX_EMAIL_ATTEMPTS} attempts). This email will not be retried automatically.`,
    };
  }

  const fail = async (detail) => {
    const nextAttempts = attempts + 1;
    const cappedNote = nextAttempts >= MAX_EMAIL_ATTEMPTS
      ? ` Retry limit reached (${MAX_EMAIL_ATTEMPTS} attempts).`
      : "";
    const fullDetail = `${detail}${cappedNote}`;
    await recordOutcome(db, ownerId, delivery, {
      status: "failed",
      detail: fullDetail,
      attempts: nextAttempts,
      attempted_at: now,
    });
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
      id: delivery.id,
      ownerId,
      senderName: resolvedSender.senderName,
      senderEmail: resolvedSender.senderEmail,
      recipient: subscriber.email,
      subject,
      bodyText,
    });
    const detail = `Delivered by email to ${subscriber.email}.`;
    await recordOutcome(db, ownerId, delivery, {
      status: "delivered",
      detail,
      attempts: attempts + 1,
      provider_message_id: sent?.messageId ? String(sent.messageId) : null,
      attempted_at: now,
    });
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
