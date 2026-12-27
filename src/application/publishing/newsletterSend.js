// FORGE Publishing slice 4 -- newsletter queue + dispatch.
//
// Mirrors the Novu slice 2 email pattern: existing Resend provider
// (createResendRentalEmailProvider), sender identity from the owner's
// active rental_email_settings, env gate OFF by default
// (FORGE_PUBLISHING_EMAIL_ENABLED exactly "true"), preference
// suppression re-checked AT SEND TIME, retry bounded at 3 attempts,
// per-member send log queued/delivered/failed/suppressed.
//
// Gate OFF: queueing works and dispatch refuses honestly -- deliveries
// stay queued, the provider is never called, zero sends. The same
// zero-call refusal applies when the CAN-SPAM physical address is
// missing or no active sender identity exists (failed loud in the log
// for the identity case, so fixing settings + Retry recovers it).
//
// Unsubscribe tokens: one random token per delivery; the raw token is
// stored on the owner-scoped delivery row (anon revoked, never
// returned by the admin API) so dispatch can build the link, and its
// SHA-256 hash is what the service-role unsubscribe RPC matches.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  MAX_NEWSLETTER_ATTEMPTS, canRetryDelivery, deliveryCounts,
  isNewsletterEmailGateEnabled, memberEmailBlock,
  newsletterDispatchRefusal, newsletterPostRefusal,
  renderNewsletterEmail, resolveNewsletterTemplate, selectRecipients,
} from "@/domains/publishing/newsletter";

export function hashUnsubscribeToken(token) {
  return createHash("sha256").update(String(token || "")).digest("hex");
}

export function makeUnsubscribeToken() {
  return randomBytes(32).toString("base64url");
}

export function newsletterSiteUrl(env = process.env) {
  const raw = env?.FORGE_PUBLISHING_SITE_URL || env?.NEXT_PUBLIC_SITE_URL || "";
  const trimmed = typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
  // /blog on the production domain is the scope recommendation; the
  // env override wins when Jason pins a different public home.
  return trimmed || "https://409marketplace.online";
}

async function loadRows(client, ownerId, table, filters = {}) {
  let query = client.from(table).select("*").eq("owner_id", ownerId);
  for (const [field, value] of Object.entries(filters)) {
    query = query.eq(field, value);
  }
  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

async function updateRow(client, ownerId, table, id, patch) {
  const { error } = await client.from(table).update(patch)
    .eq("owner_id", ownerId).eq("id", id);
  if (error) throw error;
}

// Queue one send of `post` to the workspace's members. Eligible
// (free/comped, subscribed, unsuppressed) members get queued rows;
// ineligible members get suppressed log rows stating why, so the log
// shows the whole list decision. Template subject/body/address are
// snapshotted onto the send so later template edits cannot change a
// queued email. Throws { refusal } plain-words errors the route maps
// to 400/409; database errors propagate (route maps missing-table).
export async function queueNewsletterSend({
  client, ownerId, post, members, templates, templateId = null,
  now = new Date(), makeId = () => randomUUID(),
  makeToken = makeUnsubscribeToken,
}) {
  const refusal = newsletterPostRefusal(post, now);
  if (refusal) throw Object.assign(new Error(refusal), { refusal });
  const template = resolveNewsletterTemplate(templates, templateId);
  if (!template) {
    const message = "That email template was not found.";
    throw Object.assign(new Error(message), { refusal: message });
  }
  const { eligible, excluded } = selectRecipients(members);
  const at = now.toISOString();
  const send = {
    owner_id: ownerId,
    id: `publishing_send_${makeId()}`,
    post_id: post.id,
    post_title: post.title,
    post_slug: post.slug,
    template_id: template.templateId,
    subject_template: template.subject,
    body_template: template.body,
    physical_address: template.physicalAddress,
    status: "queued",
    detail: null,
    created_at: at,
    updated_at: at,
    dispatched_at: null,
  };
  const { error: sendError } = await client
    .from("publishing_newsletter_sends").insert(send);
  if (sendError) throw sendError;
  const deliveries = [
    ...eligible.map((member) => {
      const token = makeToken();
      return {
        owner_id: ownerId,
        id: `publishing_delivery_${makeId()}`,
        send_id: send.id,
        member_id: member.id,
        email: member.email,
        status: "queued",
        attempts: 0,
        provider_message_id: null,
        detail: null,
        unsubscribe_token: token,
        unsubscribe_token_hash: hashUnsubscribeToken(token),
        queued_at: at,
        sent_at: null,
        created_at: at,
        updated_at: at,
      };
    }),
    ...excluded.map(({ member, reason }) => ({
      owner_id: ownerId,
      id: `publishing_delivery_${makeId()}`,
      send_id: send.id,
      member_id: member.id,
      email: member.email,
      status: "suppressed",
      attempts: 0,
      provider_message_id: null,
      detail: reason,
      unsubscribe_token: null,
      unsubscribe_token_hash: null,
      queued_at: at,
      sent_at: null,
      created_at: at,
      updated_at: at,
    })),
  ];
  if (deliveries.length) {
    const { error } = await client
      .from("publishing_newsletter_deliveries").insert(deliveries);
    if (error) throw error;
  }
  return { send, deliveries, counts: deliveryCounts(deliveries) };
}

async function loadSenderIdentity(client, ownerId) {
  const { data, error } = await client.from("rental_email_settings")
    .select("provider,sender_name,sender_email,status")
    .eq("owner_id", ownerId).eq("status", "active");
  if (error) throw error;
  const row = (data || [])[0];
  if (!row?.sender_name || !row?.sender_email) return null;
  return { senderName: row.sender_name, senderEmail: row.sender_email };
}

// Dispatch queued/failed-under-cap deliveries of one send (or a
// single delivery when deliveryId is set, the Retry path). Returns a
// plain-words summary; providerCalls counts real provider attempts.
export async function dispatchNewsletterSend({
  client, ownerId, sendId, deliveryId = null, provider = null,
  env = process.env, now = new Date(),
}) {
  const sends = await loadRows(client, ownerId, "publishing_newsletter_sends", { id: sendId });
  const send = sends[0];
  if (!send) {
    const message = "That newsletter send was not found.";
    throw Object.assign(new Error(message), { refusal: message, status: 404 });
  }
  let deliveries = await loadRows(
    client, ownerId, "publishing_newsletter_deliveries", { send_id: sendId });
  if (deliveryId) deliveries = deliveries.filter((row) => row.id === deliveryId);
  const pending = deliveries.filter(canRetryDelivery);
  const at = now.toISOString();

  if (!isNewsletterEmailGateEnabled(env)) {
    const message = "Email sending is not turned on yet — "
      + `${pending.length} email${pending.length === 1 ? "" : "s"} stay queued and nothing was sent.`;
    await updateRow(client, ownerId, "publishing_newsletter_sends", sendId, {
      detail: message, updated_at: at,
    });
    return {
      gateOff: true, providerCalls: 0, message,
      counts: deliveryCounts(deliveries),
    };
  }
  const addressRefusal = newsletterDispatchRefusal(
    { physicalAddress: send.physical_address });
  if (addressRefusal) {
    await updateRow(client, ownerId, "publishing_newsletter_sends", sendId, {
      detail: addressRefusal, updated_at: at,
    });
    return {
      gateOff: false, refused: true, providerCalls: 0,
      message: addressRefusal, counts: deliveryCounts(deliveries),
    };
  }
  if (!pending.length) {
    return {
      gateOff: false, providerCalls: 0,
      message: "Nothing left to send — every email is delivered, suppressed, or out of retries.",
      counts: deliveryCounts(deliveries),
    };
  }

  const identity = await loadSenderIdentity(client, ownerId);
  if (!identity || !provider) {
    const detail = !identity
      ? "No active sender email settings for this workspace — set up Rental email settings, then Retry."
      : "The mail provider is not configured — nothing was sent.";
    for (const delivery of pending) {
      await updateRow(client, ownerId, "publishing_newsletter_deliveries", delivery.id, {
        status: "failed", detail, updated_at: at,
      });
      delivery.status = "failed";
      delivery.detail = detail;
    }
    await updateRow(client, ownerId, "publishing_newsletter_sends", sendId, {
      status: "completed", detail, dispatched_at: at, updated_at: at,
    });
    return {
      gateOff: false, providerCalls: 0, message: detail,
      counts: deliveryCounts(deliveries),
    };
  }

  await updateRow(client, ownerId, "publishing_newsletter_sends", sendId, {
    status: "sending", updated_at: at,
  });
  const members = await loadRows(client, ownerId, "publishing_members");
  const memberById = new Map(members.map((member) => [member.id, member]));
  const posts = send.post_id
    ? await loadRows(client, ownerId, "publishing_posts", { id: send.post_id })
    : [];
  const post = posts[0] || { title: send.post_title, slug: send.post_slug, excerpt: null };
  const siteUrl = newsletterSiteUrl(env);
  let providerCalls = 0;

  for (const delivery of pending) {
    // Send-time re-check: queued while subscribed is not enough.
    const member = delivery.member_id ? memberById.get(delivery.member_id) : null;
    const block = memberEmailBlock(member);
    if (block) {
      await updateRow(client, ownerId, "publishing_newsletter_deliveries", delivery.id, {
        status: "suppressed", detail: block, updated_at: at,
      });
      delivery.status = "suppressed";
      delivery.detail = block;
      continue;
    }
    const rendered = renderNewsletterEmail({
      subject: send.subject_template,
      body: send.body_template,
      physicalAddress: send.physical_address,
      post,
      member,
      postUrl: `${siteUrl}/blog/${post.slug}`,
      unsubscribeUrl: `${siteUrl}/api/blog/unsubscribe?token=${delivery.unsubscribe_token}`,
    });
    providerCalls += 1;
    try {
      const sent = await provider.send({
        id: delivery.id,
        ownerId,
        senderName: identity.senderName,
        senderEmail: identity.senderEmail,
        recipient: delivery.email,
        subject: rendered.subject,
        bodyText: rendered.bodyText,
      });
      const patch = {
        status: "delivered",
        attempts: (delivery.attempts || 0) + 1,
        provider_message_id: sent.messageId,
        detail: null,
        sent_at: at,
        updated_at: at,
      };
      await updateRow(client, ownerId, "publishing_newsletter_deliveries", delivery.id, patch);
      Object.assign(delivery, patch);
    } catch (error) {
      const attempts = (delivery.attempts || 0) + 1;
      const patch = {
        status: "failed",
        attempts,
        detail: attempts >= MAX_NEWSLETTER_ATTEMPTS
          ? `Mail provider failed ${attempts} times — no more automatic retries. ${error.message}`
          : `Mail provider failed (attempt ${attempts} of ${MAX_NEWSLETTER_ATTEMPTS}). ${error.message}`,
        updated_at: at,
      };
      await updateRow(client, ownerId, "publishing_newsletter_deliveries", delivery.id, patch);
      Object.assign(delivery, patch);
    }
  }

  const counts = deliveryCounts(deliveries);
  const stillQueued = counts.queued;
  const message = `Sent ${counts.delivered} of ${counts.total} `
    + `(${counts.suppressed} suppressed, ${counts.failed} failed`
    + `${stillQueued ? `, ${stillQueued} still queued` : ""}).`;
  await updateRow(client, ownerId, "publishing_newsletter_sends", sendId, {
    status: stillQueued ? "queued" : "completed",
    detail: message, dispatched_at: at, updated_at: at,
  });
  return { gateOff: false, providerCalls, message, counts };
}
