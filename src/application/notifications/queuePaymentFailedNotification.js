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
// (plus the atomic-delivery and outbox fix-forward migrations) are
// applied AND Jason flips FORGE_NOTIFICATIONS_EMAIL_ENABLED=true:
// with the gate off this returns immediately; pre-migration the
// intent RPC is missing and this fails closed without queueing.
// Recipients are the workspace's owner-kind subscribers (Jason +
// Brandy shape); with none recorded the trigger no-ops and logs, it
// never invents a recipient.
//
// Atomicity (#899 fix-forward): the notification row, the preference
// read, and the in_app/email delivery rows are written by ONE
// database function (queue_payment_failed_notification, migration
// 20261228110000) in a single transaction, keyed by exact
// owner + dedupe_key (payment_failed:{providerEventId}:{subscriberId}).
//
// Durable intent (#939 fix-forward): recovery used to start one
// record too late -- if the queue RPC rolled back before commit, or
// the subscriber lookup itself failed, no notification or recovery
// intent existed, the webhook settled, and the sweep (which starts
// FROM notifications) could never see the missing event. Now the
// exact-event outbox intent (record_payment_failed_notification_intent,
// migration 20261228211000) is persisted BEFORE the subscriber
// lookup and any queue RPC, and stays pending until every current
// owner subscriber's plan has converged. The repair sweep lists DUE
// pending intents and finishes them by exact event, deferring
// non-converged ones with bounded backoff so they cannot starve
// later events (#958). A settled-event reconciliation backstop
// covers the intent write failing only while the payment is still
// 'failed' at sweep time; if it later succeeded first, that
// historical failure is superseded and intentionally not recreated
// -- exact-event recovery is this intent path, not the backstop.
// Email dispatch itself is serialized by the delivery claim inside
// attemptEmailDelivery, so webhook/sweep races cannot double-send.

import {
  paymentFailedDedupeKey,
  paymentFailedNotificationContent,
} from "@/domains/notifications/notifications";
import {
  dispatchEmailDelivery,
  emailSendingEnabled,
} from "./deliverNotificationEmail";

function isMissingRpc(error) {
  return Boolean(error) && (error.code === "PGRST202" || error.code === "42883");
}

// Queue (or repair) one exact event+subscriber plan atomically, then
// dispatch its email row if it is queued and a provider is present.
// Dispatch failures are recorded on the delivery row itself
// (failed/unknown + detail); a dispatch throw must not lose the
// notification
// or break the caller. A queued email row on a replay means the
// original dispatch never landed (crash between commit and send):
// dispatching it here is the repair, and the delivery claim +
// durable handoff serialize it against a racing sweep/webhook: a
// row already handed off is 'unknown' (never queued), so it is
// never redispatched on an idempotency-key assumption. Throws only
// when the atomic queue itself fails -- callers isolate that per
// subscriber.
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

// Converge one exact event for every current owner subscriber:
// subscriber lookup, then the atomic queue-or-repair per subscriber
// with per-subscriber failure isolation (one subscriber's transient
// failure must not block the other's notification). Shared by the
// webhook trigger and the outbox sweep so both converge identically.
// Throws only when the subscriber lookup itself fails -- the caller
// keeps the outbox intent pending either way.
export async function convergePaymentFailedEvent(db, {
  ownerId,
  providerEventId,
  content,
  provider = null,
  nowIso = null,
}) {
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
    return {
      queued: 0, duplicates: 0, repaired: 0, failures: 0,
      subscribers: 0, dispatched: 0,
    };
  }

  const now = nowIso || new Date().toISOString();
  let queued = 0;
  let duplicates = 0;
  let repaired = 0;
  let failures = 0;
  let dispatched = 0;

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
      if (outcome.dispatchOutcome
        && outcome.dispatchOutcome.status !== "skipped") {
        dispatched += 1;
      }
    } catch (error) {
      failures += 1;
      console.error("Payment-failed notification queue failed for subscriber", {
        name: error?.name || "Error",
        code: error?.code || null,
        ownerId,
      });
    }
  }

  return {
    queued, duplicates, repaired, failures,
    subscribers: subscribers.length, dispatched,
  };
}

// Complete the outbox intent once every subscriber converged. A
// completion failure leaves the intent pending; the sweep then
// re-converges idempotently (duplicates, claim-serialized dispatch)
// and completes it -- never a double plan or double send.
export async function completePaymentFailedIntent(db, {
  ownerId,
  providerEventId,
}) {
  const { data, error } = await db.rpc(
    "complete_payment_failed_notification_outbox",
    { p_owner_id: ownerId, p_provider_event_id: providerEventId },
  );
  if (error) throw error;
  return Boolean(data?.completed);
}

// Defer a pending intent that did not converge this sweep: bounded
// exponential backoff persisted in the database (60s doubling,
// 1-hour cap, migration 20261228242000), so a batch of permanently
// ineligible intents rotates out of the sweep window instead of
// starving newer valid events forever.
export async function deferPaymentFailedIntent(db, {
  ownerId,
  providerEventId,
}) {
  const { data, error } = await db.rpc(
    "defer_payment_failed_notification_outbox",
    { p_owner_id: ownerId, p_provider_event_id: providerEventId },
  );
  if (error) throw error;
  return Boolean(data?.deferred);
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

    const content = paymentFailedNotificationContent({
      amountCents,
      failureCode,
      tenantName,
      propertyLabel,
    });

    // Durable exact-event intent FIRST, before the subscriber
    // lookup and any queue RPC: from here on, every failure below
    // (lookup, RPC rollback, crash) leaves a pending intent the
    // sweep can finish by exact event. If the intent itself cannot
    // be recorded, fail closed -- queueing without it would reopen
    // the #939 gap; the settled-event reconciliation is the
    // backstop for that case.
    const intent = await db.rpc("record_payment_failed_notification_intent", {
      p_owner_id: ownerId,
      p_provider_event_id: providerEventId,
      p_amount_cents: amountCents,
      p_failure_code: failureCode,
      p_title: content.title,
      p_body: content.body,
      p_link_path: content.link_path,
    });
    if (intent.error) {
      console.error("Payment-failed notification intent failed", {
        name: intent.error?.name || "Error",
        code: intent.error?.code || null,
        ownerId,
      });
      return {
        queued: 0,
        skipped: isMissingRpc(intent.error) ? "not_applied" : "error",
      };
    }

    const outcome = await convergePaymentFailedEvent(db, {
      ownerId,
      providerEventId,
      content,
      provider,
      nowIso,
    });
    if (outcome.subscribers === 0) {
      // Intent stays pending: recording an owner subscriber later
      // lets the sweep deliver this exact event.
      return { queued: 0, skipped: "no_owner_subscriber", outboxPending: true };
    }

    let outboxPending = outcome.failures > 0;
    if (!outboxPending) {
      try {
        await completePaymentFailedIntent(db, { ownerId, providerEventId });
      } catch (error) {
        outboxPending = true;
        console.error("Payment-failed notification intent completion failed", {
          name: error?.name || "Error",
          code: error?.code || null,
          ownerId,
        });
      }
    }

    return {
      queued: outcome.queued,
      duplicates: outcome.duplicates,
      repaired: outcome.repaired,
      failures: outcome.failures,
      outboxPending,
    };
  } catch (error) {
    console.error("Payment-failed notification queue failed", {
      name: error?.name || "Error",
      ownerId: ownerId || null,
    });
    return { queued: 0, skipped: "error", outboxPending: true };
  }
}
