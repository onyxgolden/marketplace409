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
// SHA-256 hash is what the service-role unsubscribe RPC matches. The
// RPC only suppresses when the member's CURRENT email still equals
// the delivery email, so an old token cannot suppress a member who
// has since changed address (a different recipient identity).
//
// #916 fix-forward (Dec 28 re-review): dispatch never trusts the
// queue-time snapshot of the world.
//   * Content: title/slug/excerpt are snapshotted onto the send at
//     queue time, bound by a SHA-256 snapshot hash; dispatch renders
//     ONLY the snapshot (never the live post), refuses a missing or
//     tampered snapshot, and re-runs newsletterPostRefusal on the
//     live post per recipient -- a post flipped to paid/draft (or
//     deleted) after queueing stops the send with zero provider
//     calls for the remaining recipients.
//   * Recipient: the member row is re-read fresh per recipient
//     before the claim and again after it, immediately before the
//     provider call. Unsubscribe/suppression after dispatch starts
//     still excludes later recipients; an email-address change makes
//     the queued delivery stale -- suppressed, never sent to the old
//     address.
//   * Claim: each delivery is claimed with ONE conditional UPDATE
//     (status queued/failed + attempts unchanged + no unexpired
//     claim), so parallel dispatchers cannot both call the provider
//     or write stale attempts. Outcome writes are conditional on
//     the claim token.
// #938 fix-forward (Dec 28 post-merge re-review): the lease is dated
// from the per-row DB claim instant, never dispatch start.
//   * Claim/renew/handoff are RPCs whose lease math uses the
//     DATABASE clock at that row's claim instant -- a slow batch
//     reaching a later row at T+11 gets a full TTL from T+11, so a
//     competing dispatcher cannot immediately reclaim it.
//   * Ownership is bound through handoff: immediately before the
//     provider call, one conditional UPDATE (claim token still ours
//     AND lease unexpired) counts the attempt, renews the lease, and
//     persists status "unknown". Zero rows = ownership lost, and the
//     provider is never called. The lease is renewed on a heartbeat
//     while the provider call is in flight.
//   * A provider error (or a failed outcome write) leaves the
//     explicit "unknown" state under the held claim -- acceptance
//     cannot be resolved, so it is never relabelled "failed". After
//     the claim expires a retry re-presents the same provider
//     idempotency id (the delivery id), so the provider dedupes
//     instead of double-sending; at the attempt cap the row stays
//     unknown for a human to check with the provider.
// #955 fix-forward (Dec 28 post-merge re-review): an eligibility
// refusal must never overwrite unknown. If the provider accepted the
// email but the ack was lost, and the recipient then unsubscribes /
// is suppressed / changes address, the next pass (pre-claim or
// post-claim) correctly makes ZERO further provider calls -- but the
// row stays "unknown" (the delivery outcome), records a separate
// no_further_attempt_reason/at, and releases only the current (or
// already-expired) claim. It is never recorded "Suppressed -- not
// emailed", stays in the unknown totals, and the send's terminal
// wording says the outcome remains unresolved.
// #963 fix-forward (Dec 28 post-merge re-review): work selection is
// separate from whole-send aggregation. A single-delivery retry only
// DISPATCHES that delivery, but every send-level count, detail, and
// completion decision is computed from the FULL delivery set of the
// send -- retrying one row to a terminal state must never complete
// the parent while a sibling is still queued, retryable-unknown, or
// actively claimed by another dispatcher.
// #970 fix-forward (Dec 28 post-merge re-review): a live FOREIGN
// claim is outstanding work even at the attempt cap -- handoff
// increments attempts to the cap and stamps unknown BEFORE the
// provider call, so a final-attempt sibling is at attempts=3 under
// an unexpired claim while its provider call is still in flight.
// Only a settled capped unknown is terminal: no live claim, an
// expired claim, an explicit no-further-attempt closure, or THIS
// dispatch's own retained lease after its provider call settled
// (tracked by claim token). Capped/closed rows regain no retry
// permission; this only preserves in-flight truth for aggregation.
// #972 residual fix-forward (Dec 28 post-merge re-review): the
// aggregate parent write itself is fenced. The tail used to read
// the full delivery set, compute completed/queued, then bare-UPDATE
// the parent -- a concurrent Retry claiming + handing off another
// delivery between read and write was clobbered to "completed"
// over its live claim. Every aggregate write (tail, missing-
// identity branch, no-pending reconciliation) now goes through
// publishing_newsletter_finalize_send, which locks the parent and
// delivery rows and re-evaluates the outstanding predicate at
// write time in the database; on conflict the caller re-reads,
// re-decides status AND detail from one authoritative snapshot,
// and retries (bounded, then leaves the parent queued). If the
// RPC is missing (migration unapplied) it fails closed: parent
// left queued, never a blind "completed" write.
// #975 residual fix-forward (Dec 29 post-merge re-review): the
// Boolean fence alone let a same-Boolean stale detail/count
// overwrite a sibling's newer detail (P1-A), and claim/handoff
// never re-opened a parent a sibling had completed while a Retry
// was paused before its claim (P1-B). Finalize now also carries
// the exact parent+delivery snapshot its detail was computed
// from and the RPC refuses any write whose snapshot no longer
// matches under the locks; the exhaustion/missing-RPC fallbacks
// never write stale detail (one last fenced queued attempt from
// a fresh read, or no write at all). Claim/handoff lock the
// parent first (finalize's order) and re-open a completed parent
// to "sending" in the same transaction; the dispatcher re-asserts
// that re-open conditionally after claim and handoff so the
// repair also holds before the migration is applied.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  MAX_NEWSLETTER_ATTEMPTS, NEWSLETTER_CLAIM_TTL_MS, canRetryDelivery,
  deliveryCounts, isDeliveryClaimed, isNewsletterEmailGateEnabled,
  isRetryableUnknownDelivery, memberEmailBlock, newsletterDispatchRefusal,
  newsletterPostRefusal, renderNewsletterEmail, resolveNewsletterTemplate,
  selectRecipients, staleRecipientRefusal, unknownNoFurtherAttemptDetail,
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

// One conditional UPDATE ... RETURNING: the WHERE clause is the
// atomicity boundary (a single statement in Postgres), and the
// returned rows say whether this caller won. Used for the delivery
// claim and for every outcome write under that claim.
async function conditionalUpdate(client, ownerId, table, id, patch, refine) {
  let query = client.from(table).update(patch)
    .eq("owner_id", ownerId).eq("id", id);
  query = refine(query);
  const { data, error } = await query.select("*");
  if (error) throw error;
  return data || [];
}

// Claim RPCs (#938): the lease is computed from the database clock
// inside the single conditional UPDATE, at the per-row claim / renew
// / handoff instant. Returns the updated row, or null when the
// conditional update matched zero rows (another dispatcher owns the
// row, or ownership was lost). Database errors propagate -- a missing
// RPC (migration not applied) surfaces as the routes' plain-words 503,
// never a fallback to dispatch-start lease math.
async function claimRpc(client, name, ownerId, deliveryId, extra = {}) {
  const { data, error } = await client.rpc(name, {
    p_owner_id: ownerId, p_delivery_id: deliveryId, ...extra,
  });
  if (error) throw error;
  const rows = Array.isArray(data) ? data : (data ? [data] : []);
  return rows[0] || null;
}

// The finalize RPC ships in a file-only migration; until Jason
// applies it, PostgREST answers PGRST202 (function not in the
// schema cache) / Postgres 42883 (undefined function). That class
// -- and only that class -- fails closed in finalizeAggregate
// below; every other database error propagates.
function isMissingFinalizeRpcError(error) {
  if (!error) return false;
  if (error.code === "PGRST202" || error.code === "42883") return true;
  return /could not find the function|function .* does not exist/i
    .test(String(error.message || ""));
}

async function loadOne(client, ownerId, table, id) {
  if (!id) return null;
  const rows = await loadRows(client, ownerId, table, { id });
  return rows[0] || null;
}

// Revision binding for the queued content snapshot: dispatch refuses
// if the stored title/slug/excerpt no longer hash to the value taken
// at queue time (tampered or pre-snapshot rows are never rendered).
export function newsletterPostSnapshotHash({ title, slug, excerpt }) {
  return createHash("sha256")
    .update(JSON.stringify([title ?? null, slug ?? null, excerpt ?? null]))
    .digest("hex");
}

function snapshotRefusal(send) {
  if (!send.post_snapshot_hash) {
    return "This send was queued before post content was snapshotted — "
      + "nothing was sent. Queue a new send so the exact title and "
      + "excerpt are locked in.";
  }
  const actual = newsletterPostSnapshotHash({
    title: send.post_title, slug: send.post_slug, excerpt: send.post_excerpt,
  });
  if (actual !== send.post_snapshot_hash) {
    return "The queued post snapshot does not match its locked-in "
      + "revision — nothing was sent. Queue a new send.";
  }
  return null;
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
    post_excerpt: post.excerpt ?? null,
    post_snapshot_hash: newsletterPostSnapshotHash({
      title: post.title, slug: post.slug, excerpt: post.excerpt ?? null,
    }),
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
  env = process.env, now = null, clock = () => new Date(),
  claimRenewIntervalMs = Math.floor(NEWSLETTER_CLAIM_TTL_MS / 3),
}) {
  // `now` is only the dispatch-start instant for eligibility reads;
  // every per-row lease/eligibility bound below is computed fresh at
  // that row (DB clock inside the claim RPCs, `clock` elsewhere).
  now = now || clock();
  const send = await loadOne(
    client, ownerId, "publishing_newsletter_sends", sendId);
  if (!send) {
    const message = "That newsletter send was not found.";
    throw Object.assign(new Error(message), { refusal: message, status: 404 });
  }
  // #963: `deliveries` is ALWAYS the authoritative full delivery set
  // of the send -- every send-level count/detail/completion below is
  // derived from it. `selected`/`pending` are only the work this
  // dispatch may touch (one row on the single-delivery Retry path);
  // the filtered subset must never feed parent aggregation.
  const loadAllDeliveries = async () => loadRows(
    client, ownerId, "publishing_newsletter_deliveries", { send_id: sendId });
  let deliveries = await loadAllDeliveries();
  const selected = deliveryId
    ? deliveries.filter((row) => row.id === deliveryId) : deliveries;
  const pending = selected.filter((row) => canRetryDelivery(row, now));
  // Claim tokens THIS dispatch won. A row still carrying one at
  // aggregation time is our own settled-but-retained lease (provider
  // error / unrecorded outcome keeps the claim, #938) -- its provider
  // call has already returned, so at the cap it is terminal. Any
  // other live claim belongs to a foreign dispatcher whose provider
  // call may still be in flight, including on the final attempt:
  // handoff counted attempts up to the cap before that call (#970).
  const ownClaimTokens = new Set();
  // #977 residual: lease liveness is observed ONCE per aggregate
  // attempt (one clock instant, per-row verdicts) and that single
  // observation feeds detail text, status, the selected-claim
  // response AND the serialized snapshot. Resampling between
  // build and serialization let a lease expiring in the gap
  // publish stale "still being sent" wording under a snapshot
  // that classified it dead. Expiry after the observation now
  // mismatches the RPC's DB-clock claim_live under the locks,
  // so the attempt is refused and rebuilt -- never published.
  const observeLiveness = (rows) => {
    const at = clock();
    return new Map(rows.map((row) => [row.id, isDeliveryClaimed(row, at)]));
  };
  const isForeignLiveClaim = (row, live) => live.get(row.id)
    && ["queued", "failed", "unknown"].includes(row.status)
    && !row.no_further_attempt_reason
    && !ownClaimTokens.has(row.claim_token);
  // Outstanding whole-send work that forbids parent completion: a
  // queued sibling, an unclosed retryable unknown, or a non-terminal
  // row actively claimed by another dispatcher (claim truth, even
  // at the attempt cap -- #970). A failed-under-cap row with no live
  // claim is terminal for dispatch purposes (shown in counts,
  // recoverable via per-delivery Retry), matching whole-send
  // completion semantics; a settled capped unknown (no/expired
  // claim, explicitly closed, or our own retained lease) does not
  // block either. Our own live claim only blocks under the cap,
  // where the row is still retryable after the lease expires.
  const isOutstanding = (row, live) => row.status === "queued"
    || isRetryableUnknownDelivery(row)
    || isForeignLiveClaim(row, live)
    || (live.get(row.id)
      && ownClaimTokens.has(row.claim_token)
      && ["queued", "failed", "unknown"].includes(row.status)
      && (row.attempts || 0) < MAX_NEWSLETTER_ATTEMPTS
      && !row.no_further_attempt_reason);
  const hasOutstandingWork = (rows, live) => rows.some(
    (row) => isOutstanding(row, live));
  const at = now.toISOString();
  // Per-row eligibility bound, computed when the row is reached --
  // never the dispatch-start instant (#938). Second precision: the
  // claim OR-filter value stays unambiguous in PostgREST syntax.
  const rowAtSeconds = () => clock().toISOString()
    .replace(/\.\d{3}Z$/, "Z");

  // Fenced aggregate parent write (#972 residual, snapshot fence
  // #975 residual P1-A). `build` derives { status, detail,
  // message, counts, dispatchedAt } from ONE authoritative
  // full-set re-read; the RPC locks the parent + delivery rows
  // and writes only when BOTH the outstanding Boolean still
  // matches the desired status AND the parent+delivery snapshot
  // the detail/counts were computed from still matches reality
  // under the locks. A sibling finalize that committed a newer
  // detail under the same Boolean therefore conflicts instead of
  // being overwritten by our stale detail; we re-read, re-decide
  // status AND detail, and retry, bounded. Exhaustion makes one
  // last fenced "queued" attempt from a fresh read (only when
  // work is genuinely outstanding) and otherwise writes nothing;
  // a missing RPC (migration unapplied) also writes nothing --
  // the fallbacks never blind-write a last-known detail over a
  // possibly newer one, and never blind-write "completed".
  const snapshotOf = (parent, rows, live) => ({
    parent_status: parent?.status ?? null,
    parent_detail: parent?.detail ?? null,
    parent_updated_at: parent?.updated_at ?? null,
    deliveries: rows.map((row) => ({
      id: row.id,
      status: row.status,
      attempts: row.attempts || 0,
      claim_token: row.claim_token ?? null,
      claim_live: Boolean(live.get(row.id)),
      closed: Boolean(row.no_further_attempt_reason),
    })).sort((a, b) => String(a.id).localeCompare(String(b.id))),
  });
  const callFinalize = async (built, parent, rows, live) => {
    const { data, error } = await client.rpc(
      "publishing_newsletter_finalize_send", {
        p_owner_id: ownerId,
        p_send_id: sendId,
        p_desired_status: built.status,
        p_detail: built.detail,
        p_dispatched_at: built.dispatchedAt || null,
        p_updated_at: clock().toISOString(),
        p_own_claim_tokens: [...ownClaimTokens],
        p_expected_snapshot: snapshotOf(parent, rows, live),
      });
    if (error) return { error };
    const row = Array.isArray(data) ? data[0] : data;
    return { row };
  };
  const finalizeAggregate = async (build) => {
    let built = null;
    let parent = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      parent = await loadOne(
        client, ownerId, "publishing_newsletter_sends", sendId);
      deliveries = await loadAllDeliveries(); // full set (#963)
      const live = observeLiveness(deliveries);
      built = build(deliveries, live);
      const { row, error } = await callFinalize(
        built, parent, deliveries, live);
      if (error) {
        if (!isMissingFinalizeRpcError(error)) throw error;
        const note = " This send is left as-is until its completion "
          + "can be verified atomically — dispatch again after the "
          + "pending database update is applied to reconcile it.";
        return {
          ...built, status: parent?.status || built.status,
          applied: false, rpcMissing: true,
          detail: built.detail + note,
          message: (built.message || built.detail) + note,
        };
      }
      if (row?.applied) {
        return { ...built, status: row.send_status || built.status, applied: true };
      }
      // Conflict: the delivery set (or a sibling's newer detail)
      // changed under our snapshot. Loop re-reads and re-decides;
      // nothing was written.
    }
    const queuedNote = " This send is left queued because its deliveries "
      + "kept changing while completion was being verified — "
      + "dispatch again to reconcile it.";
    const unpublishedNote = " No aggregate result was published "
      + "because its deliveries kept changing while completion "
      + "was being verified — dispatch again to reconcile it.";
    // One last fenced attempt from a fresh read, queued only when
    // work is genuinely outstanding; if that also conflicts (or
    // nothing is outstanding, so "queued" would be untruthful),
    // write nothing rather than a stale detail (#975 P1-A).
    parent = await loadOne(
      client, ownerId, "publishing_newsletter_sends", sendId);
    deliveries = await loadAllDeliveries();
    const live = observeLiveness(deliveries);
    built = build(deliveries, live);
    if (hasOutstandingWork(deliveries, live)) {
      const fallback = {
        ...built, status: "queued", detail: built.detail + queuedNote,
      };
      const { row, error } = await callFinalize(
        fallback, parent, deliveries, live);
      if (error && !isMissingFinalizeRpcError(error)) throw error;
      if (row?.applied) {
        return {
          ...fallback, applied: false, conflictExhausted: true,
          message: (built.message || built.detail) + queuedNote,
        };
      }
    }
    // Nothing was written: do not claim "left queued" when the
    // observed parent may be completed/sending (#977 wording).
    return {
      ...built, status: parent?.status || built.status,
      applied: false, conflictExhausted: true,
      detail: built.detail + unpublishedNote,
      message: (built.message || built.detail) + unpublishedNote,
    };
  };

  if (!isNewsletterEmailGateEnabled(env)) {
    // Whole-send count (#963): the detail is written on the parent,
    // so it states every email still queued in the send, not just
    // the single retried row.
    const queuedCount = deliveries
      .filter((row) => canRetryDelivery(row, now)).length;
    const message = "Email sending is not turned on yet — "
      + `${queuedCount} email${queuedCount === 1 ? "" : "s"} stay queued and nothing was sent.`;
    await updateRow(client, ownerId, "publishing_newsletter_sends", sendId, {
      detail: message, updated_at: at,
    });
    return {
      gateOff: true, providerCalls: 0, message,
      counts: deliveryCounts(deliveries),
    };
  }
  const refuseSend = async (message) => {
    await updateRow(client, ownerId, "publishing_newsletter_sends", sendId, {
      // Never downgrade a completed send; a refused dispatch leaves
      // queued work queued.
      status: send.status === "completed" ? "completed" : "queued",
      detail: message, updated_at: at,
    });
    return {
      gateOff: false, refused: true, providerCalls: 0,
      message, counts: deliveryCounts(deliveries),
    };
  };
  const addressRefusal = newsletterDispatchRefusal(
    { physicalAddress: send.physical_address });
  if (addressRefusal) return refuseSend(addressRefusal);
  const snapshotProblem = snapshotRefusal(send);
  if (snapshotProblem) return refuseSend(snapshotProblem);
  if (!pending.length) {
    // Reconciliation through the fenced finalize (#972 residual):
    // status AND detail derive from one authoritative re-read per
    // attempt -- a parent falsely completed while siblings are
    // outstanding (#963) goes back to queued with fresh wording,
    // and a parent stranded queued/sending with every delivery
    // terminal (settled capped/closed unknown included, #970 --
    // e.g. its last dispatcher crashed after a final-attempt
    // handoff and the foreign lease has since expired) completes
    // with fresh wording instead of a stale "still being sent"
    // detail surviving the status correction.
    const finalized = await finalizeAggregate((fresh, live) => {
      // Claim truth is scoped to the selected work (#963): "that
      // email is already being sent" only when the retried row
      // itself is claimed. Counts and outstanding-work wording
      // are whole-send.
      const freshSelected = deliveryId
        ? fresh.filter((row) => row.id === deliveryId) : fresh;
      const claimed = freshSelected.some(
        (row) => live.get(row.id)
          && ["queued", "failed", "unknown"].includes(row.status));
      const counts = deliveryCounts(fresh);
      const outstanding = fresh.filter(
        (row) => isOutstanding(row, live)).length;
      const detail = outstanding
        ? `Nothing to send for that email — ${outstanding} email${outstanding === 1 ? "" : "s"} in this send ${outstanding === 1 ? "is" : "are"} still queued, awaiting an unknown-outcome retry, or being sent by another dispatch.`
        : counts.unknown
          // #955: terminal unknown rows (at the cap, or closed to
          // further attempts) are unresolved, not clean completion.
          ? `Nothing left to send — ${counts.unknown} outcome${counts.unknown === 1 ? " remains" : "s remain"} unknown (the provider may have accepted ${counts.unknown === 1 ? "it" : "them"}; check with the provider before resending), and every other email is delivered, suppressed, or out of retries.`
          : "Nothing left to send — every email is delivered, suppressed, or out of retries.";
      return {
        status: outstanding ? "queued" : "completed",
        detail,
        message: claimed
          ? "That email is already being sent by another dispatch — nothing was sent twice."
          : detail,
        counts, dispatchedAt: null,
      };
    });
    return {
      gateOff: false, providerCalls: 0,
      message: finalized.message, counts: finalized.counts,
    };
  }

  const identity = await loadSenderIdentity(client, ownerId);
  if (!identity || !provider) {
    const detail = !identity
      ? "No active sender email settings for this workspace — set up Rental email settings, then Retry."
      : "The mail provider is not configured — nothing was sent.";
    for (const delivery of pending) {
      // An unknown row was already handed to the provider; a missing
      // identity now does not resolve that handoff -- never relabel
      // it "failed" (#938). It stays unknown for idempotent retry.
      if (delivery.status === "unknown") continue;
      // Conditional: never stomp a delivery another dispatcher claimed.
      await conditionalUpdate(
        client, ownerId, "publishing_newsletter_deliveries", delivery.id,
        { status: "failed", detail, updated_at: clock().toISOString() },
        (query) => query.in("status", ["queued", "failed"])
          .or(`claim_token.is.null,claim_expires_at.lt.${rowAtSeconds()}`));
    }
    // Whole-send completion (#963) through the fenced finalize
    // (#972 residual): a closed unknown (#955) is terminal, but a
    // queued / retryable-unknown / actively claimed sibling the
    // single retry never touched keeps the send open -- including
    // one claimed between our read and the write.
    const finalized = await finalizeAggregate((fresh, live) => ({
      status: hasOutstandingWork(fresh, live) ? "queued" : "completed",
      detail, message: detail,
      counts: deliveryCounts(fresh), dispatchedAt: at,
    }));
    return {
      gateOff: false, providerCalls: 0, message: finalized.message,
      counts: finalized.counts,
    };
  }

  await updateRow(client, ownerId, "publishing_newsletter_sends", sendId, {
    status: "sending", updated_at: at,
  });
  const siteUrl = newsletterSiteUrl(env);
  // Render ONLY the locked-in snapshot, never the live post.
  const snapshotPost = {
    title: send.post_title, slug: send.post_slug, excerpt: send.post_excerpt,
  };
  let providerCalls = 0;
  let unknownOutcomes = 0;

  for (const delivery of pending) {
    // Fresh per-recipient reads BEFORE the claim: the live post must
    // still be eligible, and the member must still be the same
    // recipient at the same address. (Re-checked again after the
    // claim, immediately before the provider call.)
    const livePost = await loadOne(client, ownerId, "publishing_posts", send.post_id);
    const postProblem = newsletterPostRefusal(livePost, clock());
    if (postProblem) {
      const message = `Not sent: ${postProblem} `
        + "The remaining emails stay queued — fix the post, then dispatch again, "
        + "or delete this send and queue a new one.";
      deliveries = await loadAllDeliveries(); // full set (#963)
      await updateRow(client, ownerId, "publishing_newsletter_sends", sendId, {
        status: "queued", detail: message, dispatched_at: at, updated_at: at,
      });
      return {
        gateOff: false, refused: true, providerCalls,
        message, counts: deliveryCounts(deliveries),
      };
    }

    const memberBeforeClaim = await loadOne(
      client, ownerId, "publishing_members", delivery.member_id);
    const blockBeforeClaim = memberEmailBlock(memberBeforeClaim)
      || staleRecipientRefusal(delivery, memberBeforeClaim);
    if (blockBeforeClaim) {
      if (delivery.status === "unknown") {
        // #955: the provider may already have accepted this email
        // (lost ack) before the recipient became ineligible. Make no
        // further provider call, but NEVER overwrite unknown as
        // "suppressed -- not emailed": keep unknown as the delivery
        // outcome, record the separate no-further-attempt reason,
        // and release only an already-expired claim (the WHERE
        // clause proves no dispatcher currently holds the row; if it
        // loses, the claim holder's post-claim re-read closes it).
        const closedAt = clock().toISOString();
        await conditionalUpdate(
          client, ownerId, "publishing_newsletter_deliveries", delivery.id,
          {
            status: "unknown",
            detail: unknownNoFurtherAttemptDetail(blockBeforeClaim),
            no_further_attempt_reason: blockBeforeClaim,
            no_further_attempt_at: closedAt,
            claim_token: null, claimed_at: null, claim_expires_at: null,
            updated_at: closedAt,
          },
          (query) => query.eq("status", "unknown")
            .eq("attempts", delivery.attempts || 0)
            .is("no_further_attempt_reason", null)
            .or(`claim_token.is.null,claim_expires_at.lt.${rowAtSeconds()}`));
      } else {
        // Suppress atomically without claiming: the conditional
        // UPDATE only lands while no dispatcher holds the row. If it
        // loses, the claim holder's own post-claim re-read excludes
        // them. (Queued/failed only -- unknown is handled above.)
        await conditionalUpdate(
          client, ownerId, "publishing_newsletter_deliveries", delivery.id,
          {
            status: "suppressed", detail: blockBeforeClaim,
            updated_at: clock().toISOString(),
          },
          (query) => query.in("status", ["queued", "failed"])
            .eq("attempts", delivery.attempts || 0)
            .or(`claim_token.is.null,claim_expires_at.lt.${rowAtSeconds()}`));
      }
      continue;
    }

    // Atomic per-delivery claim via RPC: one conditional UPDATE whose
    // lease is dated from the DATABASE clock at this row's claim
    // instant (#938), however long the batch took to reach it. A
    // parallel dispatcher either loses here (zero rows) or already
    // moved attempts/status, which also fails the WHERE clause.
    const claimToken = randomUUID();
    const claimed = await claimRpc(
      client, "publishing_newsletter_claim_delivery", ownerId, delivery.id,
      {
        p_expected_attempts: delivery.attempts || 0,
        p_claim_token: claimToken,
      });
    if (!claimed) continue; // another dispatcher owns it
    ownClaimTokens.add(claimToken); // #970: distinguish our lease
    // Reverse-order repair (#975 residual P1-B): a sibling
    // finalize may have completed the parent while this dispatch
    // was paused between "set parent sending" and the claim. The
    // claim/handoff RPCs re-open a completed parent under the
    // parent lock once the migration lands; this conditional
    // re-assert (completed -> sending only, zero rows otherwise)
    // holds the same repair before it is applied. A live claim
    // must never sit under a persisted "completed".
    const reopenCompletedParent = async (detail) => {
      await conditionalUpdate(
        client, ownerId, "publishing_newsletter_sends", sendId,
        { status: "sending", detail, updated_at: clock().toISOString() },
        (query) => query.eq("status", "completed"));
    };
    await reopenCompletedParent(
      "Sending — a delivery was claimed after this send had been "
      + "marked completed; completion will be re-verified when it settles.");
    const releaseClaim = {
      claim_token: null, claimed_at: null, claim_expires_at: null,
    };
    const writeOutcome = async (patch) => {
      const rows = await conditionalUpdate(
        client, ownerId, "publishing_newsletter_deliveries", delivery.id,
        { ...patch, ...releaseClaim, updated_at: clock().toISOString() },
        (query) => query.eq("claim_token", claimToken));
      return rows.length > 0;
    };

    // Authoritative re-reads under the claim, immediately before any
    // provider call: unsubscribe/suppression/address change/post
    // change that landed after dispatch started (or during the
    // claim) still excludes this recipient.
    const member = await loadOne(
      client, ownerId, "publishing_members", claimed.member_id);
    const block = memberEmailBlock(member)
      || staleRecipientRefusal(claimed, member);
    if (block) {
      if (claimed.status === "unknown") {
        // #955: same preservation after the claim -- zero provider
        // calls, unknown stays the delivery outcome, the separate
        // no-further-attempt reason is recorded, and writeOutcome
        // releases only this dispatcher's current claim token.
        await writeOutcome({
          status: "unknown",
          detail: unknownNoFurtherAttemptDetail(block),
          no_further_attempt_reason: block,
          no_further_attempt_at: clock().toISOString(),
        });
      } else {
        await writeOutcome({ status: "suppressed", detail: block });
      }
      continue;
    }
    const livePostNow = await loadOne(
      client, ownerId, "publishing_posts", send.post_id);
    const postProblemNow = newsletterPostRefusal(livePostNow, clock());
    if (postProblemNow) {
      // Release the claim untouched; the send-level refusal below
      // (next loop turn's pre-claim check would also catch it) stops
      // the remaining recipients with zero further provider calls.
      await writeOutcome({ status: claimed.status, detail: claimed.detail });
      const message = `Not sent: ${postProblemNow} `
        + "The remaining emails stay queued — fix the post, then dispatch again, "
        + "or delete this send and queue a new one.";
      deliveries = await loadAllDeliveries(); // full set (#963)
      await updateRow(client, ownerId, "publishing_newsletter_sends", sendId, {
        status: "queued", detail: message, dispatched_at: at, updated_at: at,
      });
      return {
        gateOff: false, refused: true, providerCalls,
        message, counts: deliveryCounts(deliveries),
      };
    }

    const rendered = renderNewsletterEmail({
      subject: send.subject_template,
      body: send.body_template,
      physicalAddress: send.physical_address,
      post: snapshotPost,
      member,
      postUrl: `${siteUrl}/blog/${snapshotPost.slug}`,
      unsubscribeUrl: `${siteUrl}/api/blog/unsubscribe?token=${claimed.unsubscribe_token}`,
    });

    // Bound handoff (#938): ONE conditional UPDATE that only lands
    // while this dispatcher still owns an unexpired lease. It counts
    // the attempt, renews the lease from the DB clock, and persists
    // the explicit unknown state BEFORE the provider is called.
    // Zero rows = ownership lost/expired during the post-claim reads;
    // the provider is never called and no attempt is counted.
    const handedOff = await claimRpc(
      client, "publishing_newsletter_handoff_delivery", ownerId,
      claimed.id, { p_claim_token: claimToken });
    if (!handedOff) continue;
    // Same P1-B re-assert at handoff: the provider call is about
    // to be live, so the parent must not read "completed".
    await reopenCompletedParent(
      "Sending — a delivery was handed to the mail provider after "
      + "this send had been marked completed; completion will be "
      + "re-verified when it settles.");
    const attempts = handedOff.attempts;

    // Renew ownership while the provider call is in flight, so a
    // slow provider cannot let the lease lapse mid-call and invite a
    // competing claimant. Renewal only extends an unexpired lease
    // still held under our token; a lost lease is never resurrected
    // (the outcome write below then fails its token check and the
    // row stays unknown for an idempotent retry).
    let renewTimer = null;
    if (claimRenewIntervalMs > 0) {
      renewTimer = setInterval(() => {
        claimRpc(
          client, "publishing_newsletter_renew_delivery_claim", ownerId,
          claimed.id, { p_claim_token: claimToken },
        ).catch(() => { /* outcome write remains token-bound */ });
      }, claimRenewIntervalMs);
      if (typeof renewTimer.unref === "function") renewTimer.unref();
    }
    providerCalls += 1;
    let sent = null;
    let providerError = null;
    try {
      sent = await provider.send({
        // Stable idempotency id: a retry after an unknown outcome
        // (error after acceptance) re-presents the same key.
        id: claimed.id,
        ownerId,
        senderName: identity.senderName,
        senderEmail: identity.senderEmail,
        // Verified above: fresh member email still equals this.
        recipient: claimed.email,
        subject: rendered.subject,
        bodyText: rendered.bodyText,
      });
    } catch (error) {
      providerError = error;
    } finally {
      if (renewTimer) clearInterval(renewTimer);
    }

    if (providerError) {
      // Acceptance cannot be resolved (the error may have followed
      // acceptance): preserve the explicit unknown state under the
      // held claim, never relabel it "failed". After the lease
      // expires a retry re-presents the same idempotency id; at the
      // attempt cap it stays unknown for a human provider check.
      unknownOutcomes += 1;
      const detail = attempts >= MAX_NEWSLETTER_ATTEMPTS
        ? `Outcome unknown after ${attempts} attempts — the mail provider may have accepted this email, so no more automatic retries. Check with the provider before resending. ${providerError.message}`
        : `Outcome unknown (attempt ${attempts} of ${MAX_NEWSLETTER_ATTEMPTS}) — the mail provider may have accepted this email. It will be retried with the same idempotency id after the claim expires. ${providerError.message}`;
      try {
        await conditionalUpdate(
          client, ownerId, "publishing_newsletter_deliveries", claimed.id,
          { detail, updated_at: clock().toISOString() },
          (query) => query.eq("claim_token", claimToken)
            .eq("status", "unknown"));
      } catch {
        // Detail write failed; the unknown state + held claim from
        // handoff already preserve the honest outcome.
      }
      continue;
    }
    try {
      const written = await writeOutcome({
        status: "delivered",
        attempts,
        provider_message_id: sent.messageId,
        detail: null,
        sent_at: clock().toISOString(),
      });
      if (!written) unknownOutcomes += 1; // claim taken over mid-call
    } catch {
      // Outcome unrecorded: the row stays in the explicit unknown
      // state under the held claim instead of inviting an immediate
      // duplicate retry. The stable idempotency id protects the
      // eventual reclaim.
      unknownOutcomes += 1;
    }
  }

  // Fenced aggregate write (#972 residual): counts/detail/status
  // derive from one authoritative re-read per attempt, and the
  // RPC re-evaluates outstanding at write time under row locks --
  // a sibling claimed + handed off after our read conflicts the
  // "completed" write instead of being clobbered by it, and the
  // retry re-decides queued with fresh wording.
  const finalized = await finalizeAggregate((fresh, live) => {
    const counts = deliveryCounts(fresh);
    const stillQueued = counts.queued;
    // Unknown rows are unresolved work, not completion: the send
    // stays queued while any delivery is unknown under the
    // attempt cap and not closed (an idempotent retry after claim
    // expiry resolves it). Terminal unknowns -- at the cap, or
    // closed to further attempts because the recipient became
    // ineligible after a possible acceptance (#955) -- end the
    // dispatch but are reported honestly in the totals and
    // wording, never as suppressed or clean.
    const retryableUnknown = fresh.some(isRetryableUnknownDelivery);
    // #970: a sibling still in a foreign dispatcher's provider
    // call (final attempt included) keeps the parent open; say so
    // plainly instead of wording that reads as settled.
    const foreignInFlight = fresh.filter(
      (row) => isForeignLiveClaim(row, live)).length;
    const message = `Sent ${counts.delivered} of ${counts.total} `
      + `(${counts.suppressed} suppressed, ${counts.failed} failed`
      + `${counts.unknown ? `, ${counts.unknown} unknown` : ""}`
      + `${stillQueued ? `, ${stillQueued} still queued` : ""})`
      + `${unknownOutcomes
        ? `. ${unknownOutcomes} outcome${unknownOutcomes === 1 ? " is" : "s are"} unknown — the provider may have accepted ${unknownOutcomes === 1 ? "it" : "them"}; ${retryableUnknown ? "retried safely with the same idempotency id after the claim expires" : "check with the provider before resending"}`
        : ""}`
      + `${counts.unknownClosed
        ? `. ${counts.unknownClosed} outcome${counts.unknownClosed === 1 ? " remains" : "s remain"} unknown with no further attempt — the provider may have accepted ${counts.unknownClosed === 1 ? "it" : "them"} before the recipient opted out or changed address; check with the provider before resending`
        : ""}`
      + `${foreignInFlight
        ? `. ${foreignInFlight} email${foreignInFlight === 1 ? " is" : "s are"} still being sent by another dispatch`
        : ""}.`;
    return {
      status: hasOutstandingWork(fresh, live) ? "queued" : "completed",
      detail: message, message, counts, dispatchedAt: at,
    };
  });
  return {
    gateOff: false, providerCalls,
    message: finalized.message, counts: finalized.counts,
  };
}
