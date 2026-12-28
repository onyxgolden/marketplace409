// FORGE Notifications repair sweep -- durable recovery for
// payment_failed delivery plans, independent of the settled Stripe
// event (Stripe will not redeliver after a 200, and the webhook
// route early-returns settled duplicates).
//
// Three recovery sources, oldest gap first:
//   1. Settled-event reconciliation (#939 fix-forward): processed
//      payment_intent.payment_failed webhook events with no outbox
//      intent -- the intent write itself failed, or the event
//      settled before the outbox existed -- get an intent from the
//      webhook record joined to the CURRENT rental payment, bounded
//      to a recent window. Delimited (#958): this is NOT exact-event
//      recovery. It requires rental_payments.status = 'failed' at
//      sweep time, so if the intent write failed and the payment
//      later succeeded before the sweep, that historical failure is
//      superseded by the success and intentionally not recreated.
//   2. Pending outbox intents (#939/#958): the queue RPC rolled back
//      before commit, the subscriber lookup failed, or no owner
//      subscriber was recorded yet. Each DUE intent is converged by
//      exact event for every current owner subscriber and completed
//      only when all of them converge; a non-converged intent is
//      deferred with bounded persisted backoff (attempts +
//      next_attempt_at) so a batch of permanently ineligible old
//      intents rotates out of the window instead of starving newer
//      valid events forever.
//   3. Incomplete plans (#899): legacy partial plans (dedupe-bearing
//      notification with missing delivery rows) and email rows
//      queued but never attempted (crash between commit and
//      dispatch), finished through the atomic queue-or-repair RPC.
// Complete plans are never touched, so overlapping sweeps cannot
// double-plan (unique channel index) or double-send (delivery claim
// + durable handoff serialize provider calls; a delivered or
// 'unknown' handed-off row is never redispatched).
//
// Gate: with FORGE_NOTIFICATIONS_EMAIL_ENABLED off this is a no-op
// (nothing scanned, written, or sent) -- merging/scheduling the
// sweep activates nothing. Pre-migration the outbox RPCs are
// missing and the sweep reports not_applied instead of failing loud
// in cron logs.

import { emailSendingEnabled } from "./deliverNotificationEmail";
import {
  completePaymentFailedIntent,
  convergePaymentFailedEvent,
  deferPaymentFailedIntent,
  queuePaymentFailedForSubscriber,
} from "./queuePaymentFailedNotification";

// PostgREST reports a missing function as PGRST202 (schema cache);
// direct Postgres is 42883 (undefined_function). Either means the
// fix-forward migration has not been applied yet.
function isMissingRpc(error) {
  return Boolean(error) && (error.code === "PGRST202" || error.code === "42883");
}

const NOT_APPLIED = {
  scanned: 0, repaired: 0, dispatched: 0, failures: 0,
  reconciled: 0, outboxScanned: 0, outboxRecovered: 0, outboxDeferred: 0,
  skipped: "not_applied",
};

export async function repairIncompletePaymentFailedNotifications(db, {
  provider = null,
  env = process.env,
  nowIso = null,
  limit = 100,
  queuedOlderThanMinutes = 15,
  reconcileWindowDays = 7,
  dryRun = false,
} = {}) {
  if (!emailSendingEnabled(env)) {
    return {
      scanned: 0, repaired: 0, dispatched: 0, failures: 0,
      reconciled: 0, outboxScanned: 0, outboxRecovered: 0, outboxDeferred: 0,
      skipped: "email_sending_disabled",
    };
  }
  const now = nowIso || new Date().toISOString();
  // Only queued email rows older than this are dispatch-eligible, so
  // the sweep never races a live webhook dispatch of a fresh row.
  // (Pending intents need no age guard: convergence is idempotent
  // and the delivery claim serializes any racing dispatch.)
  const queuedBefore = new Date(
    new Date(now).getTime() - queuedOlderThanMinutes * 60 * 1000,
  ).toISOString();
  const reconcileSince = new Date(
    new Date(now).getTime() - reconcileWindowDays * 24 * 60 * 60 * 1000,
  ).toISOString();

  // 1. Reconcile settled events with no intent (count-only on
  // dryRun). Pre-migration this is the first missing RPC.
  const reconcile = await db.rpc("reconcile_settled_payment_failed_events", {
    p_limit: limit,
    p_since: reconcileSince,
    p_dry_run: dryRun,
  });
  if (reconcile.error) {
    if (isMissingRpc(reconcile.error)) return { ...NOT_APPLIED };
    throw reconcile.error;
  }
  const reconciled = reconcile.data?.reconciled || 0;
  const wouldReconcile = reconcile.data?.would_reconcile || 0;

  // 2. Pending exact-event intents.
  const pending = await db.rpc(
    "list_pending_payment_failed_notification_outbox",
    { p_limit: limit },
  );
  if (pending.error) {
    if (isMissingRpc(pending.error)) return { ...NOT_APPLIED };
    throw pending.error;
  }
  const intents = pending.data || [];

  // 3. Incomplete plans / stale queued email.
  const { data, error } = await db.rpc(
    "list_incomplete_payment_failed_notifications",
    { p_limit: limit, p_queued_before: queuedBefore },
  );
  if (error) {
    if (isMissingRpc(error)) return { ...NOT_APPLIED };
    throw error;
  }
  const incomplete = data || [];

  if (dryRun) {
    return {
      scanned: incomplete.length, repaired: 0, dispatched: 0, failures: 0,
      reconciled: 0, wouldReconcile,
      outboxScanned: intents.length, outboxRecovered: 0, outboxDeferred: 0,
      dryRun: true,
    };
  }

  let repaired = 0;
  let dispatched = 0;
  let failures = 0;
  let outboxRecovered = 0;
  let outboxDeferred = 0;

  for (const intent of intents) {
    let converged = false;
    try {
      const outcome = await convergePaymentFailedEvent(db, {
        ownerId: intent.owner_id,
        providerEventId: intent.provider_event_id,
        content: {
          title: intent.title,
          body: intent.body,
          link_path: intent.link_path,
        },
        provider,
        nowIso: now,
      });
      repaired += outcome.queued + outcome.repaired;
      dispatched += outcome.dispatched;
      failures += outcome.failures;
      if (outcome.subscribers > 0 && outcome.failures === 0) {
        await completePaymentFailedIntent(db, {
          ownerId: intent.owner_id,
          providerEventId: intent.provider_event_id,
        });
        outboxRecovered += 1;
        converged = true;
      }
    } catch (intentError) {
      // Subscriber lookup or completion failed: intent stays
      // pending and is deferred below, so the next sweep window
      // rotates to later intents instead of starving them (#958).
      failures += 1;
      console.error("Payment-failed notification outbox recovery failed", {
        name: intentError?.name || "Error",
        code: intentError?.code || null,
        ownerId: intent.owner_id,
      });
    }
    if (!converged) {
      // No-subscriber, retryable failure, or a thrown lookup all
      // record bounded backoff progress. A failed defer is loud in
      // the failure count -- without it the same window would
      // return, which must never pass silently.
      try {
        if (await deferPaymentFailedIntent(db, {
          ownerId: intent.owner_id,
          providerEventId: intent.provider_event_id,
        })) {
          outboxDeferred += 1;
        }
      } catch (deferError) {
        failures += 1;
        console.error("Payment-failed notification outbox defer failed", {
          name: deferError?.name || "Error",
          code: deferError?.code || null,
          ownerId: intent.owner_id,
        });
      }
    }
  }

  for (const row of incomplete) {
    try {
      const outcome = await queuePaymentFailedForSubscriber(db, {
        ownerId: row.owner_id,
        subscriberId: row.subscriber_id,
        dedupeKey: row.dedupe_key,
        title: row.title,
        body: row.body,
        linkPath: row.link_path,
        provider,
        nowIso: now,
      });
      if (outcome.repaired || outcome.created) repaired += 1;
      if (outcome.dispatchOutcome
        && outcome.dispatchOutcome.status !== "skipped") {
        dispatched += 1;
      }
    } catch (rowError) {
      failures += 1;
      console.error("Payment-failed notification repair failed", {
        name: rowError?.name || "Error",
        code: rowError?.code || null,
        ownerId: row.owner_id,
      });
    }
  }
  return {
    scanned: incomplete.length,
    repaired,
    dispatched,
    failures,
    reconciled,
    outboxScanned: intents.length,
    outboxRecovered,
    outboxDeferred,
  };
}
