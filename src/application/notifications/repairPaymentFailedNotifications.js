// FORGE Notifications #899 fix-forward -- durable recovery sweep for
// payment_failed delivery plans.
//
// The webhook path can no longer leave a partial plan (the queue RPC
// is atomic), but two gaps remain by design and this sweep closes
// both, independent of the settled Stripe event (Stripe will not
// redeliver after a 200, and the webhook route early-returns settled
// duplicates):
//   1. legacy partial plans written before the atomic RPC -- a
//      dedupe-bearing notification with missing delivery rows;
//   2. email rows queued but never attempted -- a crash between the
//      atomic commit and the dispatch.
// The scan (list_incomplete_payment_failed_notifications) only
// returns those rows; each is finished through the same atomic
// queue-or-repair RPC by exact owner + dedupe_key + subscriber, then
// its queued email is dispatched. Complete plans are never touched,
// so overlapping sweeps cannot double-plan (unique channel index)
// or double-send (deterministic delivery id = provider idempotency
// key; a delivered row is not queued, so it is never redispatched).
//
// Gate: with FORGE_NOTIFICATIONS_EMAIL_ENABLED off this is a no-op
// (nothing scanned, written, or sent) -- merging/scheduling the
// sweep activates nothing. Pre-migration the scan RPC is missing and
// the sweep reports not_applied instead of failing loud in cron logs.

import { emailSendingEnabled } from "./deliverNotificationEmail";
import { queuePaymentFailedForSubscriber } from "./queuePaymentFailedNotification";

// PostgREST reports a missing function as PGRST202 (schema cache);
// direct Postgres is 42883 (undefined_function). Either means the
// fix-forward migration has not been applied yet.
function isMissingRpc(error) {
  return Boolean(error) && (error.code === "PGRST202" || error.code === "42883");
}

export async function repairIncompletePaymentFailedNotifications(db, {
  provider = null,
  env = process.env,
  nowIso = null,
  limit = 100,
  queuedOlderThanMinutes = 15,
  dryRun = false,
} = {}) {
  if (!emailSendingEnabled(env)) {
    return {
      scanned: 0, repaired: 0, dispatched: 0, failures: 0,
      skipped: "email_sending_disabled",
    };
  }
  const now = nowIso || new Date().toISOString();
  // Only queued email rows older than this are dispatch-eligible, so
  // the sweep never races a live webhook dispatch of a fresh row.
  const queuedBefore = new Date(
    new Date(now).getTime() - queuedOlderThanMinutes * 60 * 1000,
  ).toISOString();

  const { data, error } = await db.rpc(
    "list_incomplete_payment_failed_notifications",
    { p_limit: limit, p_queued_before: queuedBefore },
  );
  if (error) {
    if (isMissingRpc(error)) {
      return {
        scanned: 0, repaired: 0, dispatched: 0, failures: 0,
        skipped: "not_applied",
      };
    }
    throw error;
  }

  const incomplete = data || [];
  if (dryRun) {
    return {
      scanned: incomplete.length, repaired: 0, dispatched: 0, failures: 0,
      dryRun: true,
    };
  }

  let repaired = 0;
  let dispatched = 0;
  let failures = 0;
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
      if (outcome.dispatchOutcome) dispatched += 1;
    } catch (rowError) {
      failures += 1;
      console.error("Payment-failed notification repair failed", {
        name: rowError?.name || "Error",
        code: rowError?.code || null,
        ownerId: row.owner_id,
      });
    }
  }
  return { scanned: incomplete.length, repaired, dispatched, failures };
}
