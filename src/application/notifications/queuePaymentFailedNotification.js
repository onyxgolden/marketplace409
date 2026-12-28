// FORGE Notifications slice 2 -- first trigger: Stripe payment_failed.
//
// Called from the Stripe webhook route AFTER the payment projection
// succeeds, alongside the existing owner-payment notification queue.
// NEVER throws: notification queueing must not break webhook
// processing -- a failure is logged coarse and the webhook still
// returns 200 (same guarantee as queueOwnerPaymentNotification), so
// the payment projection is unaffected either way.
//
// No production behavior change until BOTH the slice-1+2 migrations
// (plus the atomic-delivery fix-forward migration) are applied AND
// Jason flips FORGE_NOTIFICATIONS_EMAIL_ENABLED=true: with the gate
// off this returns immediately; pre-migration the RPC is missing and
// the failure lands in the per-subscriber catch. Recipients are the
// workspace's owner-kind subscribers (Jason + Brandy shape); with
// none recorded the trigger no-ops and logs, it never invents a
// recipient.
//
// Atomicity (#899 fix-forward): the notification row, the preference
// read, and the in_app/email delivery rows are written by ONE
// database function (queue_payment_failed_notification, migration
// 20261228110000) in a single transaction, keyed by exact
// owner + dedupe_key (payment_failed:{providerEventId}:{subscriberId}).
// A transient failure rolls back everything instead of leaving a
// dedupe-bearing notification with no deliveries; a replay of the
// same event+subscriber repairs a legacy partial plan instead of
// dying on UNIQUE_VIOLATION. Durable recovery independent of the
// settled Stripe event is the repair sweep
// (repairPaymentFailedNotifications.js, cron route), which finds
// incomplete plans and queued-but-never-attempted email rows and
// finishes them -- Stripe never has to redeliver.

import {
  paymentFailedDedupeKey,
  paymentFailedNotificationContent,
} from "@/domains/notifications/notifications";
import {
  dispatchEmailDelivery,
  emailSendingEnabled,
} from "./deliverNotificationEmail";

// Queue (or repair) one exact event+subscriber plan atomically, then
// dispatch its email row if it is queued and a provider is present.
// Dispatch failures are recorded on the delivery row itself
// (failed + detail); a dispatch throw must not lose the notification
// or break the caller. A queued email row on a replay means the
// original dispatch never landed (crash between commit and send):
// dispatching it here is the repair, and the deterministic delivery
// id keeps the provider idempotency key stable if the original send
// actually reached the provider. Throws only when the atomic queue
// itself fails -- callers isolate that per subscriber.
export async function queuePaymentFailedForSubscriber(db, {
  ownerId,
  subscriberId,
  dedupeKey,
  title,
  body,
  linkPath,
  provider = null,
  nowIso = null,
}) {
  const now = nowIso || new Date().toISOString();
  const { data, error } = await db.rpc("queue_payment_failed_notification", {
    p_owner_id: ownerId,
    p_subscriber_id: subscriberId,
    p_dedupe_key: dedupeKey,
    p_title: title,
    p_body: body,
    p_link_path: linkPath,
    p_now: now,
  });
  if (error) throw error;

  const deliveries = data?.deliveries || [];
  const emailRow = deliveries.find((row) => row.channel === "email");
  let dispatchOutcome = null;
  if (emailRow && emailRow.status === "queued" && provider) {
    try {
      dispatchOutcome = await dispatchEmailDelivery(db, {
        ownerId,
        delivery: emailRow,
        provider,
        nowIso: now,
      });
    } catch (dispatchError) {
      console.error("Payment-failed email dispatch failed", {
        name: dispatchError?.name || "Error",
        ownerId,
      });
    }
  }
  return {
    notificationId: data?.notification_id || null,
    created: Boolean(data?.created),
    repaired: Boolean(data?.repaired),
    deliveries,
    dispatchOutcome,
  };
}

export async function queuePaymentFailedNotification(db, {
  ownerId,
  providerEventId,
  amountCents = null,
  failureCode = null,
  tenantName = null,
  propertyLabel = null,
  provider = null,
  env = process.env,
  nowIso = null,
} = {}) {
  try {
    if (!emailSendingEnabled(env)) {
      return { queued: 0, skipped: "email_sending_disabled" };
    }
    if (!ownerId || !providerEventId) {
      return { queued: 0, skipped: "missing_event_identity" };
    }

    const { data: subscribers, error: subscriberError } = await db
      .from("notification_subscribers")
      .select("*")
      .eq("owner_id", ownerId)
      .eq("kind", "owner");
    if (subscriberError) throw subscriberError;
    if (!subscribers || subscribers.length === 0) {
      console.error("Payment-failed notification skipped: no owner subscriber recorded", {
        ownerId,
      });
      return { queued: 0, skipped: "no_owner_subscriber" };
    }

    const content = paymentFailedNotificationContent({
      amountCents,
      failureCode,
      tenantName,
      propertyLabel,
    });
    const now = nowIso || new Date().toISOString();
    let queued = 0;
    let duplicates = 0;
    let repaired = 0;
    let failures = 0;

    // Per-subscriber isolation: one subscriber's transient failure
    // must not block the other owner subscriber's notification. The
    // failed plan rolled back atomically, so the repair sweep (or a
    // webhook replay) can finish it later by exact event+subscriber.
    for (const subscriber of subscribers) {
      try {
        const outcome = await queuePaymentFailedForSubscriber(db, {
          ownerId,
          subscriberId: subscriber.id,
          dedupeKey: paymentFailedDedupeKey(providerEventId, subscriber.id),
          title: content.title,
          body: content.body,
          linkPath: content.link_path,
          provider,
          nowIso: now,
        });
        if (outcome.created) queued += 1;
        else if (outcome.repaired) repaired += 1;
        else duplicates += 1;
      } catch (error) {
        failures += 1;
        console.error("Payment-failed notification queue failed for subscriber", {
          name: error?.name || "Error",
          code: error?.code || null,
          ownerId,
        });
      }
    }

    return { queued, duplicates, repaired, failures };
  } catch (error) {
    console.error("Payment-failed notification queue failed", {
      name: error?.name || "Error",
      ownerId: ownerId || null,
    });
    return { queued: 0, skipped: "error" };
  }
}
