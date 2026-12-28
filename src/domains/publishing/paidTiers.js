// FORGE Publishing slice 5 -- paid tiers domain (pure, no I/O).
//
// Design reference: Ghost (MIT) tier/member shape; no code copied.
// Money lane, gates OFF: nothing here charges anyone. The checkout
// route refuses unless FORGE_PUBLISHING_PAID_ENABLED is exactly
// "true" (zero Stripe calls while off), and the webhook only ever
// projects Stripe's state into our tables -- it never moves money.
//
// Access rule (mirrored in SQL publishing_member_bundle; either layer
// alone stops a leak):
//   * comped member -> paid posts open (owner's gift, no Stripe).
//   * paid member -> paid posts open only while their subscription
//     is active, or past_due / canceled but still inside the paid
//     period (current_period_end in the future). Plainly: past_due
//     keeps access until the period ends (grace while Stripe
//     retries the card); canceled keeps access until the period
//     ends, then loses it immediately at period end. Expired and
//     incomplete never open paid posts.
//   * free member -> public + members posts only, never paid.
//   * unsubscribed/suppressed -> nothing (slice 3 rule stands).
//
// Webhook projection is idempotent by Stripe event id: applying the
// same event twice changes nothing the second time (Stripe retries
// deliveries; a replay must never double-grant).
//
// Fix-forward #917 (ChatGPT NEEDS CHANGES Dec 27, 2 P1s):
//   * Ordering: distinct events can arrive out of order. The
//     projection carries Stripe's event.created; an event older
//     than the last applied one for the member (or same-second and
//     re-granting over a revocation) is stale and changes nothing.
//     A checkout completion's null period end grants only inside a
//     bounded provisional window, never indefinitely.
//   * One subscription per member: checkout first reserves ONE
//     durable intent (publishing_reserve_checkout_intent); retries
//     and parallel POSTs reuse it and its Stripe idempotency key,
//     an already-subscribed member gets no second payable link.
//
// Fix-forward #920 (ChatGPT post-merge NEEDS CHANGES Dec 28):
//   * Local expires_at passing is NOT proof the prior session did
//     not pay -- it may have completed just before expiry with the
//     webhook delayed. Reserve parks such an intent in the durable
//     settlement_unknown state (still occupying the one slot); only
//     an authoritative Stripe read of that session releases it
//     (expired+unpaid) or settles it paid. Anything else blocks a
//     second payable link.
//   * A record outcome other than recorded/reuse-with-URL refuses;
//     the route never falls back to the unrecorded session.url.
//   * A retry whose remaining window is below Stripe's expires_at
//     minimum is ambiguous and mints nothing.
//
// Fix-forward #936 (ChatGPT post-merge NEEDS CHANGES Dec 28):
//   * Recording a provider session is service-role only and
//     identity-bound: an authenticated caller must not plant an
//     unrelated session id/URL onto an intent (lost-record case).
//   * Reconciliation requires POSITIVE exact metadata binding
//     (owner+member+tier+intent) on the retrieved session --
//     missing metadata is unbound/legacy and stays unknown, never
//     released. A genuine read of an unrelated session proves
//     nothing about this intent.
//   * Checkout URLs handed out must be Stripe-hosted provenance.
//   * The reconciliation subscription upsert is fenced against
//     newer signed projections (snapshot timestamp + exact
//     subscription identity) in SQL.

export const SUBSCRIPTION_STATUSES = [
  "active", "past_due", "canceled", "expired", "incomplete",
];
export const SUBSCRIPTION_STATUS_LABELS = {
  active: "Paying",
  past_due: "Payment past due",
  canceled: "Canceled",
  expired: "Expired",
  incomplete: "Checkout not finished",
};

export function isPaidGateEnabled(env = process.env) {
  return env?.FORGE_PUBLISHING_PAID_ENABLED === "true";
}

// ---- Checkout settlement (#920) ------------------------------------------
// Classify an authoritative Stripe Checkout Session read (retrieve,
// never a local timestamp) for a settlement_unknown intent:
//   paid           -> money moved / no payment required; block any
//                     second link and settle the intent paid.
//   expired_unpaid -> the ONLY outcome that releases the slot.
//   open           -> session A is still payable; reuse A, mint none.
//   unknown        -> complete-but-unpaid (async payment pending),
//                     junk, or no read at all; block, mint none.
export function classifyCheckoutSessionSettlement(session) {
  if (!session || typeof session !== "object") return "unknown";
  if (session.payment_status === "paid"
    || session.payment_status === "no_payment_required") {
    return "paid";
  }
  if (session.status === "expired"
    && session.payment_status === "unpaid") {
    return "expired_unpaid";
  }
  if (session.status === "open") return "open";
  return "unknown";
}

// Stripe requires checkout expires_at at least 30 minutes in the
// future at creation. A reserved/reused intent with no recorded URL
// and less than that (plus a minute of transit) left cannot mint a
// session at the reservation expiry -- ambiguous, never a new link
// at a made-up expiry. Missing/invalid expiry is ambiguous too.
export const CHECKOUT_MIN_REMAINING_MS = 31 * 60 * 1000;
export function checkoutExpiryTooSoon(expiresAt, now = new Date()) {
  const expiryMs = expiresAt ? new Date(expiresAt).getTime() : NaN;
  if (!Number.isFinite(expiryMs)) return true;
  return expiryMs - now.getTime() < CHECKOUT_MIN_REMAINING_MS;
}

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

// Positive exact metadata binding (#936): the provider object must
// carry ALL FOUR forge ids, exactly equal to the intent being
// recorded/reconciled. Missing, blank, or mismatched any field =
// unbound (legacy sessions included) -- callers must stay
// settlement_unknown, never release or hand out a URL on it.
export function providerMetadataBound(metadata, expected) {
  if (!metadata || typeof metadata !== "object" || !expected) return false;
  const pairs = [
    [metadata.forge_owner_id, expected.ownerId],
    [metadata.forge_member_id, expected.memberId],
    [metadata.forge_tier_id, expected.tierId],
    [metadata.forge_intent_id, expected.intentId],
  ];
  return pairs.every(([actual, want]) =>
    trimmed(actual) !== "" && trimmed(want) !== ""
    && trimmed(actual) === trimmed(want));
}

// URL provenance (#936): only a Stripe-hosted checkout URL may be
// recorded or handed out -- never a caller-supplied lookalike.
export function isStripeCheckoutUrl(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:"
      && url.hostname === "checkout.stripe.com"
      && url.pathname.startsWith("/c/pay/");
  } catch {
    return false;
  }
}

// Dollars typed by a person ("10", "10.50", "$10.5") -> integer cents,
// or null when it is not a plain positive amount. No floats survive:
// cents are computed from the string parts.
export function dollarsToCents(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    const cents = Math.round(value * 100);
    return cents > 0 ? cents : null;
  }
  const text = trimmed(String(value ?? "")).replace(/^\$/, "").replace(/,/g, "");
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) return null;
  const cents = Number(match[1]) * 100
    + Number((match[2] || "").padEnd(2, "0") || 0);
  return cents > 0 ? cents : null;
}

export function centsToDollarsInput(cents) {
  if (!Number.isInteger(cents) || cents <= 0) return "";
  return (cents / 100).toFixed(2).replace(/\.00$/, "");
}

export function formatCents(cents, currency = "usd") {
  if (!Number.isInteger(cents)) return "";
  const amount = (cents / 100).toFixed(2).replace(/\.00$/, "");
  return currency === "usd" ? `$${amount}` : `${amount} ${currency.toUpperCase()}`;
}

// "$10/month" or "$10/month · $100/year", plain words for the UI.
export function formatTierPrice(tier) {
  if (!tier) return "";
  const parts = [];
  if (Number.isInteger(tier.monthly_cents)) {
    parts.push(`${formatCents(tier.monthly_cents, tier.currency)}/month`);
  }
  if (Number.isInteger(tier.yearly_cents)) {
    parts.push(`${formatCents(tier.yearly_cents, tier.currency)}/year`);
  }
  return parts.join(" · ");
}

function centsField(body, camel, snake, label, errors, value, { required }) {
  const present = camel in body || snake in body
    || `${camel.replace(/Cents$/, "")}Dollars` in body;
  if (!present) {
    if (required) errors[camel] = `Give the ${label} price.`;
    return;
  }
  const raw = body[camel] ?? body[snake];
  const dollarsRaw = body[`${camel.replace(/Cents$/, "")}Dollars`];
  if ((raw === null || raw === "") && (dollarsRaw === null || dollarsRaw === "" || dollarsRaw === undefined)) {
    if (required) errors[camel] = `Give the ${label} price.`;
    else value[snake] = null;
    return;
  }
  let cents = null;
  if (raw !== undefined && raw !== null && raw !== "") {
    cents = Number.isInteger(raw) && raw > 0 ? raw : null;
  } else if (dollarsRaw !== undefined && dollarsRaw !== null && dollarsRaw !== "") {
    cents = dollarsToCents(dollarsRaw);
  }
  if (!cents) {
    errors[camel] = `The ${label} price must be more than $0, like 10 or 10.50.`;
  } else value[snake] = cents;
}

function stripeIdField(body, camel, snake, prefix, label, errors, value) {
  if (!(camel in body) && !(snake in body)) return;
  const id = trimmed(body[camel] ?? body[snake]);
  if (!id) {
    value[snake] = null;
    return;
  }
  if (!id.startsWith(prefix) || id.length > 200) {
    errors[camel] = `That ${label} does not look like a Stripe id (starts with ${prefix}).`;
  } else value[snake] = id;
}

// Validate a tier create (partial=false) or PATCH (partial=true).
// Prices are integer cents; dollar strings are accepted and converted
// here so the API and UI share one rule. Stripe ids are optional
// until Jason creates the products/prices in Stripe (test mode
// first) -- a tier without a price id simply cannot check out yet.
export function validateTierInput(body = {}, { partial = false } = {}) {
  const errors = {};
  const value = {};

  if (!partial || "name" in body) {
    const name = trimmed(body.name);
    if (!name) errors.name = "Give the tier a name.";
    else if (name.length > 120) errors.name = "Tier name is too long (120 characters max).";
    else value.name = name;
  }
  if ("description" in body) {
    const description = trimmed(body.description);
    if (description.length > 1000) {
      errors.description = "Description is too long (1,000 characters max).";
    } else value.description = description || null;
  } else if (!partial) value.description = null;

  centsField(body, "monthlyCents", "monthly_cents", "monthly", errors, value,
    { required: !partial });
  centsField(body, "yearlyCents", "yearly_cents", "yearly", errors, value,
    { required: false });
  if (!partial && !("yearly_cents" in value) && !errors.yearlyCents) {
    value.yearly_cents = null;
  }

  if ("currency" in body) {
    const currency = trimmed(body.currency).toLowerCase();
    if (!/^[a-z]{3}$/.test(currency)) {
      errors.currency = "Currency must be a 3-letter code like usd.";
    } else value.currency = currency;
  } else if (!partial) value.currency = "usd";

  stripeIdField(body, "stripeProductId", "stripe_product_id", "prod_",
    "Stripe product id", errors, value);
  stripeIdField(body, "stripeMonthlyPriceId", "stripe_monthly_price_id",
    "price_", "Stripe monthly price id", errors, value);
  stripeIdField(body, "stripeYearlyPriceId", "stripe_yearly_price_id",
    "price_", "Stripe yearly price id", errors, value);
  if (!partial) {
    for (const field of [
      "stripe_product_id", "stripe_monthly_price_id", "stripe_yearly_price_id",
    ]) {
      if (!(field in value)) value[field] = null;
    }
  }

  if ("active" in body) {
    if (typeof body.active !== "boolean") {
      errors.active = "Active must be yes or no.";
    } else value.active = body.active;
  } else if (!partial) value.active = true;

  if ("sortOrder" in body || "sort_order" in body) {
    const sort = body.sortOrder ?? body.sort_order;
    if (!Number.isInteger(sort) || sort < 0 || sort > 10000) {
      errors.sortOrder = "Sort order must be a whole number, 0 or more.";
    } else value.sort_order = sort;
  } else if (!partial) value.sort_order = 0;

  return { ok: Object.keys(errors).length === 0, errors, value };
}

// The paid-access decision. `subscription` is the member's projected
// subscription row (or null). See the header for the plain-words rule.
export function memberHasPaidAccess(member, subscription, now = new Date()) {
  if (!member) return false;
  if (member.unsubscribed_at || member.suppressed_at) return false;
  if (member.status === "comped") return true;
  if (member.status !== "paid") return false;
  if (!subscription) return false;
  const periodEnd = subscription.current_period_end
    ? new Date(subscription.current_period_end).getTime()
    : null;
  const insidePeriod = periodEnd !== null
    && Number.isFinite(periodEnd) && periodEnd > now.getTime();
  if (subscription.status === "active") {
    if (periodEnd !== null) return insidePeriod;
    // Active with no period end on file (checkout just completed,
    // subscription event not landed yet) opens ONLY inside the
    // bounded provisional window stamped at checkout completion --
    // a null period is never an indefinite grant (#917 P1).
    const provisionalUntil = subscription.provisional_until
      ? new Date(subscription.provisional_until).getTime()
      : null;
    return provisionalUntil !== null && Number.isFinite(provisionalUntil)
      && provisionalUntil > now.getTime();
  }
  if (subscription.status === "past_due" || subscription.status === "canceled") {
    return insidePeriod;
  }
  return false; // expired, incomplete, anything unknown
}

// What member.status the projection should carry for a subscription
// state. Comped is never downgraded by Stripe events (caller checks).
export function memberStatusForSubscription(subscription, now = new Date()) {
  if (!subscription) return "free";
  const probe = { status: "paid" };
  return memberHasPaidAccess(probe, subscription, now) ? "paid" : "free";
}

// ---- Stripe event projection (pure) ---------------------------------------
// Real Stripe event shapes (test-mode fixtures in tests):
//   checkout.session.completed        data.object = Checkout Session
//   customer.subscription.created/updated/deleted
//                                     data.object = Subscription
//   invoice.payment_failed / invoice.paid
//                                     data.object = Invoice
// Our metadata rides on the checkout session AND the subscription
// (subscription_data.metadata at checkout): forge_owner_id,
// forge_member_id, forge_tier_id. Events without our metadata and
// without a known subscription id project to nothing.

function metadataOf(object) {
  const metadata = object?.metadata || {};
  return {
    ownerId: trimmed(metadata.forge_owner_id) || null,
    memberId: trimmed(metadata.forge_member_id) || null,
    tierId: trimmed(metadata.forge_tier_id) || null,
    intentId: trimmed(metadata.forge_intent_id) || null,
  };
}

function stripeId(value) {
  if (typeof value === "string") return value;
  return value?.id || null;
}

function unixToIso(seconds) {
  return Number.isFinite(seconds)
    ? new Date(seconds * 1000).toISOString().replace(/\.000Z$/, "Z")
    : null;
}

const STRIPE_STATUS_MAP = {
  active: "active",
  trialing: "active",
  past_due: "past_due",
  canceled: "canceled",
  unpaid: "expired",
  incomplete: "incomplete",
  incomplete_expired: "expired",
  paused: "past_due",
};

export function mapStripeSubscriptionStatus(stripeStatus) {
  return STRIPE_STATUS_MAP[stripeStatus] || "incomplete";
}

// Project one Stripe event into a subscription upsert, or null when
// the event is not ours / carries nothing to project. `existing` is
// the current projected row (for invoice events, which may not carry
// metadata -- the subscription id is the join key).
export function projectStripeEvent(event, existing = null, now = new Date()) {
  if (!event?.id || !event?.type) return null;
  const object = event.data?.object || {};
  const meta = metadataOf(object);
  const base = {
    eventId: event.id,
    eventType: event.type,
    // Stripe's own event timestamp (unix seconds) -- the ordering
    // key the durable boundary compares before applying (#917 P1).
    eventCreated: Number.isFinite(event.created) ? event.created : null,
    intentId: meta.intentId || null,
    stripeSessionId: null,
    ownerId: meta.ownerId || existing?.owner_id || null,
    memberId: meta.memberId || existing?.member_id || null,
    tierId: meta.tierId || existing?.tier_id || null,
    stripeCustomerId: stripeId(object.customer)
      || existing?.stripe_customer_id || null,
    stripeSubscriptionId: null,
    status: null,
    currentPeriodEnd: existing?.current_period_end || null,
    cancelAtPeriodEnd: Boolean(existing?.cancel_at_period_end),
    canceledAt: existing?.canceled_at || null,
    provisionalUntil: existing?.provisional_until || null,
  };

  if (event.type === "checkout.session.expired") {
    // Intent-only: frees the member's one checkout slot; never
    // touches subscription state.
    base.stripeSessionId = object.id || null;
    if (!base.ownerId || !base.memberId) return null;
    base.intentOnly = true;
    base.intentStatus = "expired";
    base.memberStatus = null;
    return base;
  }

  if (event.type === "checkout.session.completed") {
    base.stripeSubscriptionId = stripeId(object.subscription);
    base.stripeSessionId = object.id || null;
    if (!base.ownerId || !base.memberId || !base.stripeSubscriptionId) return null;
    const sameSubscription = existing
      && existing.stripe_subscription_id === base.stripeSubscriptionId;
    // Paid checkout opens access now; the subscription.created event
    // that follows fills in the period end. Unpaid sessions wait.
    // A completion for the SAME subscription never erases a known
    // period end or cancellation (#917 P1); a new subscription
    // (legitimate re-subscribe) starts provisional, bounded 24h.
    base.status = object.payment_status === "paid" ? "active" : "incomplete";
    if (!sameSubscription) {
      base.currentPeriodEnd = null;
      base.cancelAtPeriodEnd = false;
      base.canceledAt = null;
      const baseMs = base.eventCreated !== null
        ? base.eventCreated * 1000 : now.getTime();
      base.provisionalUntil = base.status === "active"
        ? new Date(baseMs + 24 * 60 * 60 * 1000).toISOString()
        : null;
    }
  } else if (event.type.startsWith("customer.subscription.")) {
    base.stripeSubscriptionId = object.id || null;
    if (!base.stripeSubscriptionId) return null;
    if (!base.ownerId || !base.memberId) {
      if (!existing) return null;
    }
    if (event.type === "customer.subscription.deleted") {
      base.status = "canceled";
      base.canceledAt = unixToIso(object.ended_at)
        || unixToIso(object.canceled_at) || now.toISOString();
    } else {
      base.status = mapStripeSubscriptionStatus(object.status);
      base.canceledAt = unixToIso(object.canceled_at);
    }
    // Newer Stripe API versions move the period onto items; support both.
    const itemPeriodEnd = object.items?.data?.[0]?.current_period_end;
    base.currentPeriodEnd = unixToIso(object.current_period_end)
      || unixToIso(itemPeriodEnd) || base.currentPeriodEnd;
    base.cancelAtPeriodEnd = Boolean(object.cancel_at_period_end);
  } else if (event.type === "invoice.payment_failed"
    || event.type === "invoice.paid"
    || event.type === "invoice.payment_succeeded") {
    const subscriptionDetails = object.parent?.subscription_details;
    base.stripeSubscriptionId = stripeId(object.subscription)
      || stripeId(subscriptionDetails?.subscription)
      || existing?.stripe_subscription_id || null;
    if (!base.stripeSubscriptionId) return null;
    const invoiceMeta = metadataOf(subscriptionDetails || {});
    base.ownerId = base.ownerId || invoiceMeta.ownerId;
    base.memberId = base.memberId || invoiceMeta.memberId;
    base.tierId = base.tierId || invoiceMeta.tierId;
    if (!base.ownerId || !base.memberId) {
      if (!existing) return null;
    }
    if (event.type === "invoice.payment_failed") {
      base.status = "past_due";
    } else {
      base.status = "active";
      base.canceledAt = null;
      const linePeriodEnd = object.lines?.data?.[0]?.period?.end;
      base.currentPeriodEnd = unixToIso(linePeriodEnd)
        || base.currentPeriodEnd;
    }
  } else {
    return null;
  }

  if (base.currentPeriodEnd) base.provisionalUntil = null;
  base.memberStatus = memberStatusForSubscription({
    status: base.status,
    current_period_end: base.currentPeriodEnd,
    provisional_until: base.provisionalUntil,
  }, now);
  return base;
}

// Idempotent apply over an in-memory state (the DB RPC enforces the
// same rule with the webhook-events primary key). Same event id
// twice = second apply is a no-op: state unchanged, no double grant.
export function applyStripeEvent(state, event, now = new Date()) {
  const processed = state?.processedEventIds || [];
  if (event?.id && processed.includes(event.id)) {
    return { state, applied: false, duplicate: true, projection: null };
  }
  const projection = projectStripeEvent(event, state?.subscription || null, now);
  if (!projection) {
    return { state, applied: false, duplicate: false, projection: null };
  }
  // Ordering guard (#917 P1): a distinct event older than the last
  // applied one is stale -- recorded as processed, changes nothing.
  // Same-second re-grant over a revocation is stale too (Stripe
  // created has second granularity; a deletion and the checkout it
  // revokes cannot legitimately share a second in that order).
  // The SQL RPC enforces the identical rule atomically.
  const lastCreated = state?.subscription?.last_event_created ?? null;
  if (!projection.intentOnly && lastCreated !== null
    && (projection.eventCreated === null
      || projection.eventCreated < lastCreated
      || (projection.eventCreated === lastCreated
        && projection.memberStatus === "paid"
        && ["canceled", "expired"].includes(state.subscription.status)))) {
    return {
      state: { ...state, processedEventIds: [...processed, event.id] },
      applied: false, duplicate: false, stale: true, projection,
    };
  }
  if (projection.intentOnly) {
    return {
      state: { ...state, processedEventIds: [...processed, event.id] },
      applied: true, duplicate: false, projection,
    };
  }
  const subscription = {
    owner_id: projection.ownerId,
    member_id: projection.memberId,
    tier_id: projection.tierId,
    stripe_customer_id: projection.stripeCustomerId,
    stripe_subscription_id: projection.stripeSubscriptionId,
    status: projection.status,
    current_period_end: projection.currentPeriodEnd,
    cancel_at_period_end: projection.cancelAtPeriodEnd,
    canceled_at: projection.canceledAt,
    provisional_until: projection.provisionalUntil,
    last_event_created: projection.eventCreated
      ?? state?.subscription?.last_event_created ?? null,
    last_event_id: event.id,
  };
  const member = state?.member
    ? {
      ...state.member,
      // Comped is the owner's gift; Stripe events never downgrade it.
      status: state.member.status === "comped"
        ? "comped"
        : projection.memberStatus,
    }
    : state?.member || null;
  return {
    state: {
      ...state,
      member,
      subscription,
      processedEventIds: [...processed, event.id],
    },
    applied: true,
    duplicate: false,
    projection,
  };
}

// Tier delete rule, plain words: a tier with subscribers who are
// paying / past due / mid-checkout is archived (hidden from new
// checkouts, existing subscribers keep their tier), never deleted
// out from under them. Otherwise delete states the kept counts.
export function tierDeleteDecision(tier, subscriptions) {
  const rows = (subscriptions || []).filter((row) => row.tier_id === tier.id);
  const live = rows.filter(
    (row) => ["active", "past_due", "incomplete"].includes(row.status));
  if (live.length) {
    return {
      action: "archive",
      liveCount: live.length,
      totalCount: rows.length,
      message: `Archived tier "${tier.name}" instead of deleting it: `
        + `${live.length} subscriber${live.length === 1 ? " is" : "s are"} `
        + "still on it. New checkouts are closed; existing subscribers "
        + "keep their access.",
    };
  }
  return {
    action: "delete",
    liveCount: 0,
    totalCount: rows.length,
    message: `Deleted tier "${tier.name}". `
      + (rows.length
        ? `${rows.length} past subscription record${rows.length === 1 ? " was" : "s were"} kept without a tier.`
        : "It had no subscribers."),
  };
}
