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
//   - provider error after handoff -> 'unknown' (acceptance not
//     disproved), attempt already counted at handoff, never
//     auto-resent; known pre-handoff failures -> failed, counted.
// Retry is bounded by MAX_EMAIL_ATTEMPTS (domain): a row at the cap is
// never attempted again and stays failed until a person acts. Nothing
// here sends unless the caller passes a provider AND the enable gate
// (FORGE_NOTIFICATIONS_EMAIL_ENABLED) is on -- see
// notificationsRouteShared / the trigger. Tests inject a provider
// double; no test sends to a real person.
//
// Delivery claim + durable handoff (#939/#958/#966 fix-forwards):
// every transition is server-only (service_role RPCs; a workspace
// session can only read safe columns and insert plan rows --
// migration 20261228251000), so dispatch must run on the server
// client, never the authenticated browser session. Every
// attempt first wins the atomic claim_notification_email_delivery
// RPC (token + expiry from the database clock at the claim instant,
// migration 20261228211000), so webhook, sweep, create, and retry
// racing one row cannot invoke the provider twice -- plan uniqueness
// alone was not serialization. Immediately before the provider call
// the attempt must also win begin_notification_email_handoff
// (20261228242000): one conditional update that re-checks the claim
// token is still unexpired at that last moment, counts the attempt,
// and persists status 'unknown' (handed off, outcome unconfirmed)
// BEFORE the provider is invoked. A stale owner never reaches the
// provider; a crash after acceptance or a lost outcome write leaves
// a counted 'unknown' row that expiry/reclaim can never resend --
// a stable idempotency key is not proof of indefinite provider
// retention, so unknown is resolved only by a person who checked
// with the provider (resolve_notification_email_outcome_unknown),
// never automatically. Outcome writes are fenced by the claim token
// and clear it; a lost claim makes the outcome write record nothing
// and throw instead of overwriting the new holder's row, and the row
// stays 'unknown' either way. Outcome recording is itself a
// validated RPC (record_notification_email_outcome): 'failed' can
// never be recorded after a handoff and attempts cannot be
// rewritten. Immediately before the provider call the attempt
// re-confirms handoff ownership (confirm RPC): a worker held past
// lease expiry or past a manual resolution resumes to a refusal and
// never invokes the provider. A manual 'not_sent' resolution is
// terminal/quarantined -- lease expiry is not proof the handed-off
// worker cannot resume, so that row is never claimable again, and
// no replacement is advised: a worker held after the final confirm
// may still complete the original invocation (#971 P1-B), so a
// not_sent check is unresolved/quarantine, never proof of no-send.
// The handed-off identity is tombstoned (20261228260000): the
// parent cannot be cascade-deleted to erase it, the delivery id
// cannot be recreated, and a tombstoned row is never claimable;
// hiding the notification is the safe inbox path.
// Pre-migration the claim lacks boundary_version 3 (or an RPC is
// missing) and the attempt fails closed (skipped, provider never
// called): no unclaimed, unrecorded dispatch.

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
    boundaryVersion: data?.boundary_version ?? null,
    delivery: data?.delivery || null,
    claimToken: data?.claimed ? claimToken : null,
  };
}

// Persist the fenced attempt + honest 'unknown' outcome immediately
// before the provider call, re-checking at that last moment that the
// claim token still owns an unexpired lease. Returns
// { begun, reason, delivery }; begun=false means a stale/lost owner
// (or an already-unknown row) and the provider must NOT be called.
// Pre-migration the RPC is missing: reason 'not_applied', fail
// closed -- no unrecorded handoff.
export async function beginEmailHandoff(db, { ownerId, delivery, claimToken }) {
  const { data, error } = await db.rpc("begin_notification_email_handoff", {
    p_owner_id: ownerId,
    p_delivery_id: delivery.id,
    p_claim_token: claimToken,
    p_ttl_seconds: EMAIL_CLAIM_TTL_SECONDS,
  });
  if (error) {
    if (isMissingRpc(error)) {
      return { begun: false, reason: "not_applied", delivery: null };
    }
    throw error;
  }
  return {
    begun: Boolean(data?.begun),
    reason: data?.reason || null,
    delivery: data?.delivery || null,
  };
}

// Token-fenced, validated outcome write (server-only RPC,
// 20261228251000): only real state-machine transitions record --
// pre-handoff suppressed/counted-failed/release, post-handoff
// delivered/still-unknown -- and recording clears the claim.
// recorded=false means the claim was lost, the row was resolved
// terminal, or the transition is invalid: throw rather than
// overwrite; a handed-off row stays 'unknown' (never auto-resent)
// whether or not this write lands.
async function recordOutcome(db, ownerId, delivery, fields, claimToken) {
  const { data, error } = await db.rpc("record_notification_email_outcome", {
    p_owner_id: ownerId,
    p_delivery_id: delivery.id,
    p_claim_token: claimToken,
    p_status: fields.status,
    p_detail: fields.detail,
    p_attempts: fields.attempts ?? delivery.attempts ?? 0,
    p_provider_message_id: fields.provider_message_id ?? null,
    p_attempted_at: fields.attempted_at ?? null,
  });
  if (error) throw error;
  if (!data?.recorded) {
    const lost = new Error("Notification email delivery claim was lost before the outcome was recorded.");
    lost.code = data?.reason || "claim_lost";
    throw lost;
  }
  return { ...delivery, ...fields };
}

// Pre-call ownership re-confirmation: still 'unknown' under this
// exact token with an unexpired lease, checked immediately before
// the provider invocation. A worker held past expiry/resolution
// must not call the provider.
export async function confirmEmailHandoff(db, { ownerId, delivery, claimToken }) {
  const { data, error } = await db.rpc("confirm_notification_email_handoff", {
    p_owner_id: ownerId,
    p_delivery_id: delivery.id,
    p_claim_token: claimToken,
  });
  if (error) {
    if (isMissingRpc(error)) {
      return { confirmed: false, reason: "not_applied", delivery: null };
    }
    throw error;
  }
  return {
    confirmed: Boolean(data?.confirmed),
    reason: data?.reason || null,
    delivery: data?.delivery || null,
  };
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
      outcome_unknown: "This email was already handed to the provider and its outcome is not confirmed. It will not be sent again automatically -- check with the provider before resolving it.",
      not_sent_terminal: "This email is quarantined after an unconfirmed handoff: the provider had no record when checked, but the original send is unresolved and may still complete, so that is not proof it was not sent. Do not resend it and do not create a replacement -- that could send a duplicate. It will not be sent again automatically.",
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
  if (claim.boundaryVersion !== 3) {
    // Tombstone migration (20261228260000) not applied yet: the
    // handoff-identity tombstone guard may not exist, so do not hand
    // off. The claim expires on its own; nothing was sent and the
    // attempt count is untouched.
    return {
      status: "skipped",
      reason: "not_applied",
      attempts: claim.delivery?.attempts ?? delivery.attempts ?? 0,
      detail: "Email delivery safeguards are not set up yet, so nothing was sent.",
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

  // Durable handoff BEFORE the provider call (#958): counts the
  // attempt and persists 'unknown' only while this claim is still
  // unexpired at this last moment. A stale owner (lease lapsed
  // during the reads above, or reclaimed) never calls the provider.
  const handoff = await beginEmailHandoff(db, {
    ownerId, delivery: claimedDelivery, claimToken: claim.claimToken,
  });
  if (!handoff.begun) {
    if (handoff.reason === "not_applied") {
      // Handoff migration not applied yet: release the claim with
      // the pre-attempt status/attempts untouched, send nothing.
      await recordOutcome(db, ownerId, claimedDelivery, {
        status: claimedDelivery.status,
        detail: "Email provider handoff recording is not set up yet, so nothing was sent.",
        attempts,
        attempted_at: claimedDelivery.attempted_at ?? null,
      }, claim.claimToken);
      return {
        status: "skipped", reason: "not_applied", attempts,
        detail: "Email provider handoff recording is not set up yet, so nothing was sent.",
      };
    }
    const freshAttempts = handoff.delivery?.attempts ?? attempts;
    const details = {
      claim_lost: "This send attempt lost its claim before reaching the provider. Nothing was sent by this attempt.",
      outcome_unknown: "This email was already handed to the provider and its outcome is not confirmed. It will not be sent again automatically -- check with the provider before resolving it.",
      not_sent_terminal: "This email is quarantined after an unconfirmed handoff: the provider had no record when checked, but the original send is unresolved and may still complete, so that is not proof it was not sent. Do not resend it and do not create a replacement -- that could send a duplicate. It will not be sent again automatically.",
      already_delivered: "This email was already delivered. Nothing was sent again.",
      suppressed: "This email was suppressed by the subscriber's preferences. Nothing was sent.",
      not_found: "The delivery no longer exists. Nothing was sent.",
    };
    if (handoff.reason === "capped") {
      return {
        status: "failed", capped: true, attempts: freshAttempts,
        detail: `Retry limit reached (${MAX_EMAIL_ATTEMPTS} attempts). This email will not be retried automatically.`,
      };
    }
    return {
      status: "skipped",
      reason: handoff.reason,
      attempts: freshAttempts,
      detail: details[handoff.reason] || "This email was not handed to the provider. Nothing was sent.",
    };
  }
  const handoffAttempts = handoff.delivery?.attempts ?? attempts + 1;

  // Re-confirm ownership at the last moment (#966 rendezvous): if
  // this invocation was held past lease expiry or past a manual
  // resolution, it no longer owns the send and must not invoke the
  // provider. The row stays 'unknown'/'not_sent' either way.
  const confirmation = await confirmEmailHandoff(db, {
    ownerId, delivery: claimedDelivery, claimToken: claim.claimToken,
  });
  if (!confirmation.confirmed) {
    const details = {
      claim_lost: "This send attempt lost its claim before reaching the provider. Nothing was sent by this attempt.",
      outcome_unknown: "This email was already handed to the provider and its outcome is not confirmed. It will not be sent again automatically -- check with the provider before resolving it.",
      not_sent_terminal: "This email is quarantined after an unconfirmed handoff: the provider had no record when checked, but the original send is unresolved and may still complete, so that is not proof it was not sent. Do not resend it and do not create a replacement -- that could send a duplicate. It will not be sent again automatically.",
      not_applied: "Email delivery safeguards are not set up yet, so nothing was sent.",
      not_found: "The delivery no longer exists. Nothing was sent.",
    };
    return {
      status: "skipped",
      reason: confirmation.reason,
      attempts: handoffAttempts,
      detail: details[confirmation.reason]
        || "This email was not handed to the provider. Nothing was sent.",
    };
  }

  let sent;
  try {
    sent = await provider.send({
      id: claimedDelivery.id,
      ownerId,
      senderName: resolvedSender.senderName,
      senderEmail: resolvedSender.senderEmail,
      recipient: subscriber.email,
      subject,
      bodyText,
    });
  } catch (error) {
    // A provider-call error after handoff does not prove the email
    // was not accepted (no proved provider semantics in this stack),
    // so the outcome stays honestly 'unknown': record the error
    // detail and release the claim, but never mark it retryable
    // 'failed' and never resend automatically. A person who checked
    // with the provider resolves it.
    const reason = error instanceof Error && error.message
      ? error.message
      : "Provider delivery failed.";
    const detail = `Unknown: handed to the email provider, but the outcome is not confirmed (${reason}). `
      + "It will not be sent again automatically -- check with the provider before resolving it.";
    await recordOutcome(db, ownerId, claimedDelivery, {
      status: "unknown",
      detail,
      attempts: handoffAttempts,
      attempted_at: now,
    }, claim.claimToken);
    return { status: "unknown", detail, attempts: handoffAttempts };
  }
  const detail = `Delivered by email to ${subscriber.email}.`;
  // The attempt was already counted at handoff; recording the
  // confirmed outcome must not count it again. If this write is
  // lost (claim_lost throw), the row stays 'unknown' and is never
  // auto-resent.
  await recordOutcome(db, ownerId, claimedDelivery, {
    status: "delivered",
    detail,
    attempts: handoffAttempts,
    provider_message_id: sent?.messageId ? String(sent.messageId) : null,
    attempted_at: now,
  }, claim.claimToken);
  return { status: "delivered", detail, attempts: handoffAttempts };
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
