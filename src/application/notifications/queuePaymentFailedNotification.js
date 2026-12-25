// FORGE Notifications slice 2 -- first trigger: Stripe payment_failed.
//
// Called from the Stripe webhook route AFTER the payment projection
// succeeds, alongside the existing owner-payment notification queue.
// NEVER throws: notification queueing must not break webhook
// processing -- a failure is logged coarse and the webhook still
// returns 200 (same guarantee as queueOwnerPaymentNotification).
//
// No production behavior change until BOTH the slice-1+2 migrations
// are applied AND Jason flips FORGE_NOTIFICATIONS_EMAIL_ENABLED=true:
// with the gate off this returns immediately; pre-migration the
// inserts fail soft into the catch. Recipients are the workspace's
// owner-kind subscribers (Jason + Brandy shape); with none recorded
// the trigger no-ops and logs, it never invents a recipient.
//
// Idempotency: dedupe_key = payment_failed:{providerEventId}:
// {subscriberId} under a partial unique index -- the same webhook
// delivered twice creates exactly one notification per subscriber,
// proven by test and enforced by the database.

import {
  paymentFailedDedupeKey,
  paymentFailedNotificationContent,
  planDeliveries,
} from "@/domains/notifications/notifications";
import {
  dispatchEmailDelivery,
  emailSendingEnabled,
} from "./deliverNotificationEmail";

const UNIQUE_VIOLATION = "23505";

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

    for (const subscriber of subscribers) {
      const notification = {
        owner_id: ownerId,
        id: `notification_${crypto.randomUUID()}`,
        subscriber_id: subscriber.id,
        category: content.category,
        title: content.title,
        body: content.body,
        link_path: content.link_path,
        dedupe_key: paymentFailedDedupeKey(providerEventId, subscriber.id),
        read_at: null,
        created_at: now,
        updated_at: now,
      };
      const { error: insertError } = await db
        .from("notifications")
        .insert(notification);
      if (insertError) {
        if (insertError.code === UNIQUE_VIOLATION) {
          duplicates += 1;
          continue;
        }
        throw insertError;
      }

      const { data: preferences, error: preferenceError } = await db
        .from("notification_preferences")
        .select("*")
        .eq("owner_id", ownerId)
        .eq("subscriber_id", subscriber.id);
      if (preferenceError) throw preferenceError;

      const planned = planDeliveries(
        notification,
        preferences || [],
        ["in_app", "email"],
        now,
        { emailEnabled: true },
      );
      const deliveryRows = planned.map((row) => ({
        owner_id: ownerId,
        id: `notification_delivery_${crypto.randomUUID()}`,
        notification_id: notification.id,
        ...row,
        created_at: now,
      }));
      const { error: deliveryError } = await db
        .from("notification_deliveries")
        .insert(deliveryRows);
      if (deliveryError) throw deliveryError;

      const emailRow = deliveryRows.find((row) => row.channel === "email");
      if (emailRow && emailRow.status === "queued" && provider) {
        // Dispatch failures are recorded on the delivery row itself
        // (failed + detail); a dispatch throw must not lose the
        // notification or break the webhook.
        try {
          await dispatchEmailDelivery(db, {
            ownerId,
            delivery: emailRow,
            provider,
            nowIso: now,
          });
        } catch (error) {
          console.error("Payment-failed email dispatch failed", {
            name: error?.name || "Error",
            ownerId,
          });
        }
      }
      queued += 1;
    }

    return { queued, duplicates };
  } catch (error) {
    console.error("Payment-failed notification queue failed", {
      name: error?.name || "Error",
      ownerId: ownerId || null,
    });
    return { queued: 0, skipped: "error" };
  }
}
