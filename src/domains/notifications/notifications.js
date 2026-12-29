// FORGE Notifications slice 1 -- inbox domain logic (pure, no I/O).
//
// Design reference: Novu (MIT) entity shape -- subscribers,
// notifications, preferences, delivery status; no code copied, and the
// enterprise folder is out. Rows come from notification_subscribers /
// notifications / notification_preferences / notification_deliveries
// (owner-scoped by RLS); the API routes and the screen share these
// definitions of validity, labels, ordering, search, and delivery
// planning so they can never drift apart.
//
// Slice 1 sent nothing outside the app. Slice 2 wires the email channel
// to the existing Resend sender behind an explicit enable gate
// (FORGE_NOTIFICATIONS_EMAIL_ENABLED, default off -- no production
// behavior change until Jason flips it after the migration is applied):
// email plans as a queued row, dispatch attempts it, and the delivery
// log transitions queued -> delivered/failed/suppressed with the
// provider detail. SMS/push remain queued log-only rows. Preferences
// are overrides only -- no row means enabled, and they are re-checked
// at send time, not just at plan time. Transactional categories
// (payment_failed, tenant_invite) are still suppressible by preference
// -- flagged for a Claude/Jason ruling, not silently changed.

export const SUBSCRIBER_KINDS = [
  "owner",
  "tenant",
  "vendor",
  "professional",
  "other",
];

export const SUBSCRIBER_KIND_LABELS = {
  owner: "Owner",
  tenant: "Tenant",
  vendor: "Vendor",
  professional: "Professional",
  other: "Other",
};

export const NOTIFICATION_CATEGORIES = [
  "rent_due",
  "rent_paid",
  "rent_late",
  "tenant_invite",
  "maintenance",
  "deal_stage",
  "task_due",
  "payment_failed",
  "system",
  "other",
];

export const NOTIFICATION_CATEGORY_LABELS = {
  rent_due: "Rent due",
  rent_paid: "Rent paid",
  rent_late: "Rent late",
  tenant_invite: "Tenant invite",
  maintenance: "Maintenance",
  deal_stage: "Deal stage",
  task_due: "Task due",
  payment_failed: "Payment failed",
  system: "System",
  other: "Other",
};

export const NOTIFICATION_CHANNELS = ["in_app", "email", "sms", "push"];

export const NOTIFICATION_CHANNEL_LABELS = {
  in_app: "In-app",
  email: "Email",
  sms: "Text message",
  push: "Push",
};

export const DELIVERY_STATUSES = ["queued", "delivered", "failed", "suppressed", "unknown", "not_sent"];

export const DELIVERY_STATUS_LABELS = {
  queued: "Queued",
  delivered: "Delivered",
  failed: "Failed",
  suppressed: "Suppressed",
  unknown: "Unknown — handed to the mail provider, outcome not confirmed",
  not_sent: "Quarantined — provider had no record when checked, original send unresolved and may still complete (do not resend or replace)",
};

// Columns a workspace session may read on notification_deliveries
// (#966 boundary migration 20261228251000): claim/handoff tokens are
// server secrets and are not granted to authenticated, so owner
// reads must name columns explicitly -- select("*") is refused.
export const DELIVERY_READ_COLUMNS = [
  "owner_id", "id", "notification_id", "channel", "status", "detail",
  "attempted_at", "created_at", "attempts", "provider_message_id",
  "claim_expires_at", "provider_handoff_at",
  "resolution_evidence", "resolved_at", "resolved_by",
].join(",");

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

// Optional text field: present in input -> trimmed value or null when
// blank. Absent on create -> null default; absent on PATCH -> untouched.
function optionalText(body, camel, snake, maxLength, label, errors, value, partial) {
  if (!(camel in body) && !(snake in body)) {
    if (!partial) value[snake] = null;
    return;
  }
  const text = trimmed(body[camel] ?? body[snake]);
  if (text.length > maxLength) {
    errors[camel] = `${label} is too long (${maxLength} characters max).`;
  } else {
    value[snake] = text || null;
  }
}

// Optional link id (subscriber): present -> trimmed id or null when
// blank/cleared. Absent on create -> null; absent on PATCH -> untouched.
function optionalLinkId(body, camel, snake, label, errors, value, partial) {
  if (!(camel in body) && !(snake in body)) {
    if (!partial) value[snake] = null;
    return;
  }
  const id = body[camel] ?? body[snake] ?? null;
  if (id !== null && id !== "" && (typeof id !== "string" || !id.trim())) {
    errors[camel] = `${label} must be a ${label.toLowerCase()} or none.`;
  } else {
    value[snake] = id === null || id === "" ? null : id.trim();
  }
}

// Validate a subscriber create/edit payload. Returns { ok, errors,
// value }; value holds only fields present in the input when
// partial=true (PATCH). Unknown fields are ignored, never passed
// through. userId is a plain text link to an auth user (no FK) and may
// stay blank for people without a FORGE login.
export function validateSubscriberInput(input, { partial = false } = {}) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};

  if (!partial || "displayName" in body || "display_name" in body) {
    const name = trimmed(body.displayName ?? body.display_name);
    if (!name) errors.displayName = "A subscriber name is required.";
    else if (name.length > 200) {
      errors.displayName = "Subscriber name is too long (200 characters max).";
    } else value.display_name = name;
  }
  if (!partial || "kind" in body) {
    const kind = body.kind ?? "other";
    if (!SUBSCRIBER_KINDS.includes(kind)) {
      errors.kind = `Kind must be one of: ${SUBSCRIBER_KINDS.join(", ")}.`;
    } else {
      value.kind = kind;
    }
  }
  if ("email" in body) {
    const email = trimmed(body.email).toLowerCase();
    if (email && !EMAIL_PATTERN.test(email)) {
      errors.email = "That email address does not look right.";
    } else {
      value.email = email || null;
    }
  } else if (!partial) {
    value.email = null;
  }
  optionalText(body, "phone", "phone", 40, "Phone", errors, value, partial);
  optionalText(body, "userId", "user_id", 200, "User ID", errors, value, partial);

  return { ok: Object.keys(errors).length === 0, errors, value };
}

// Channels requested for a new notification: absent -> in-app only.
// Present must be a list of known channels; in-app is always delivered
// (the inbox row), so it is added back even if the caller omitted it.
// Canonical channel order, deduped.
export function validateChannels(body, errors) {
  if (!("channels" in body) || body.channels === undefined) return ["in_app"];
  const raw = body.channels;
  if (!Array.isArray(raw) || raw.some((channel) => !NOTIFICATION_CHANNELS.includes(channel))) {
    errors.channels = `Channels must be chosen from: ${NOTIFICATION_CHANNELS.join(", ")}.`;
    return ["in_app"];
  }
  const wanted = new Set(["in_app", ...raw]);
  return NOTIFICATION_CHANNELS.filter((channel) => wanted.has(channel));
}

// Validate a notification create/edit payload. Returns { ok, errors,
// value, channels, read } -- channels only drives delivery planning on
// create; read (true/false, PATCH only) marks read/unread and is
// undefined when absent. linkPath must be an in-app path starting
// with "/" so a stored link can never leave FORGE.
export function validateNotificationInput(input, { partial = false } = {}) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};

  if (!partial || "title" in body) {
    const title = trimmed(body.title);
    if (!title) errors.title = "A notification title is required.";
    else if (title.length > 300) {
      errors.title = "Title is too long (300 characters max).";
    } else value.title = title;
  }
  optionalText(body, "body", "body", 5000, "Message", errors, value, partial);
  if (!partial || "category" in body) {
    const category = body.category ?? "other";
    if (!NOTIFICATION_CATEGORIES.includes(category)) {
      errors.category = `Category must be one of: ${NOTIFICATION_CATEGORIES.join(", ")}.`;
    } else {
      value.category = category;
    }
  }
  optionalLinkId(body, "subscriberId", "subscriber_id", "Subscriber", errors, value, partial);
  if ("linkPath" in body || "link_path" in body) {
    const linkPath = trimmed(body.linkPath ?? body.link_path);
    if (linkPath && (!linkPath.startsWith("/") || /\s/.test(linkPath))) {
      errors.linkPath = "The link must be a FORGE path starting with / (for example /forge/rental).";
    } else {
      value.link_path = linkPath || null;
    }
  } else if (!partial) {
    value.link_path = null;
  }
  const channels = validateChannels(body, errors);
  let read;
  if ("read" in body) {
    if (typeof body.read !== "boolean") {
      errors.read = "Read must be true or false.";
    } else {
      read = body.read;
    }
  }
  let hidden;
  if ("hidden" in body) {
    if (typeof body.hidden !== "boolean") {
      errors.hidden = "Hidden must be true or false.";
    } else {
      hidden = body.hidden;
    }
  }

  return { ok: Object.keys(errors).length === 0, errors, value, channels, read, hidden };
}

// Validate one preference upsert: subscriber + category + channel +
// enabled. Enabled defaults true when absent; a non-boolean is refused
// so a stray string can never silently flip a channel.
export function validatePreferenceInput(input) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};

  const subscriberId = trimmed(body.subscriberId ?? body.subscriber_id);
  if (!subscriberId) errors.subscriberId = "Choose a subscriber first.";
  else value.subscriber_id = subscriberId;

  if (!NOTIFICATION_CATEGORIES.includes(body.category)) {
    errors.category = `Category must be one of: ${NOTIFICATION_CATEGORIES.join(", ")}.`;
  } else {
    value.category = body.category;
  }
  if (!NOTIFICATION_CHANNELS.includes(body.channel)) {
    errors.channel = `Channel must be one of: ${NOTIFICATION_CHANNELS.join(", ")}.`;
  } else {
    value.channel = body.channel;
  }
  if ("enabled" in body && typeof body.enabled !== "boolean") {
    errors.enabled = "Enabled must be true or false.";
  } else {
    value.enabled = body.enabled ?? true;
  }

  return { ok: Object.keys(errors).length === 0, errors, value };
}

// Default-on: a channel is enabled for a category unless an explicit
// preference row (for this subscriber) turns it off.
export function isChannelEnabled(preferences, category, channel) {
  const row = (preferences || []).find(
    (preference) => preference.category === category && preference.channel === channel,
  );
  return row ? row.enabled !== false : true;
}

// The full category x channel matrix with defaults filled in, for the
// preferences screen/API. explicit marks rows the subscriber actually
// set (vs the default-on fill).
export function effectivePreferences(preferences) {
  const rows = preferences || [];
  const matrix = [];
  for (const category of NOTIFICATION_CATEGORIES) {
    for (const channel of NOTIFICATION_CHANNELS) {
      const row = rows.find(
        (preference) => preference.category === category && preference.channel === channel,
      );
      matrix.push({
        category,
        channel,
        enabled: row ? row.enabled !== false : true,
        explicit: Boolean(row),
      });
    }
  }
  return matrix;
}

// Bounded email retry: at most this many send attempts per delivery
// row, ever. A row that hits the cap stays failed in the log (fails
// loud) until a person deletes/recreates it -- nothing retries
// silently or forever. An 'unknown' row (handed to the provider,
// outcome unconfirmed, #958) is never retryable automatically or by
// hand: acceptance was not disproved, so only a provider-checked
// manual resolution moves it. A 'not_sent' resolution is terminal/
// quarantined (#966/#971): lease expiry never proved the handed-off
// worker could not resume, so the row is never attempted again and
// no replacement is advised (the original may still complete). A
// legacy 'failed' row
// carrying a handoff stamp is quarantined the same way.
export const MAX_EMAIL_ATTEMPTS = 3;

export function canRetryDelivery(delivery) {
  return Boolean(delivery)
    && delivery.channel === "email"
    && (delivery.status === "failed" || delivery.status === "queued")
    && !delivery.provider_handoff_at
    && (delivery.attempts || 0) < MAX_EMAIL_ATTEMPTS;
}

// Plain editable email template per category. Placeholders:
// {{title}}, {{body}}, {{category}}, {{subscriber_name}}. Unknown
// placeholders are left as-is so a typo is visible, never silent.
export const DEFAULT_EMAIL_TEMPLATE = {
  subject: "{{title}}",
  body: "{{body}}",
};

export function renderEmailTemplate(template, notification, subscriber) {
  const source = template && (template.subject || template.body)
    ? template
    : DEFAULT_EMAIL_TEMPLATE;
  const values = {
    title: notification?.title || "",
    body: notification?.body || notification?.title || "",
    category: NOTIFICATION_CATEGORY_LABELS[notification?.category]
      || notification?.category || "",
    subscriber_name: subscriber?.display_name || "",
  };
  const fill = (text) => String(text || "").replace(
    /\{\{\s*([a-z_]+)\s*\}\}/g,
    (match, key) => (key in values ? values[key] : match),
  );
  const subject = fill(source.subject).trim() || values.title || "FORGE notification";
  const bodyText = fill(source.body).trim() || values.body;
  return { subject, bodyText };
}

// Validate one template upsert: category + subject + body.
export function validateTemplateInput(input) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};
  if (!NOTIFICATION_CATEGORIES.includes(body.category)) {
    errors.category = `Category must be one of: ${NOTIFICATION_CATEGORIES.join(", ")}.`;
  } else {
    value.category = body.category;
  }
  const subject = trimmed(body.subject);
  if (!subject) errors.subject = "An email subject is required.";
  else if (subject.length > 300) {
    errors.subject = "Subject is too long (300 characters max).";
  } else value.subject = subject;
  const text = trimmed(body.body);
  if (!text) errors.body = "An email message is required.";
  else if (text.length > 5000) {
    errors.body = "Message is too long (5000 characters max).";
  } else value.body = text;
  return { ok: Object.keys(errors).length === 0, errors, value };
}

// First trigger (slice 2): a Stripe payment failure. The dedupe key is
// the provider event id per subscriber, so the same webhook delivered
// twice creates exactly one notification (unique index in the slice-2
// migration enforces it in the database, not just in code).
export function paymentFailedDedupeKey(providerEventId, subscriberId) {
  return `payment_failed:${providerEventId}:${subscriberId}`;
}

export function paymentFailedNotificationContent({
  amountCents = null,
  failureCode = null,
  tenantName = null,
  propertyLabel = null,
} = {}) {
  const amount = Number.isSafeInteger(amountCents)
    ? `$${(amountCents / 100).toFixed(2)}`
    : null;
  const who = [tenantName, propertyLabel].filter(Boolean).join(" at ");
  const parts = [
    amount ? `A ${amount} payment failed` : "A payment failed",
    who ? `for ${who}` : null,
    failureCode ? `(reason: ${failureCode})` : null,
  ].filter(Boolean);
  return {
    category: "payment_failed",
    title: amount ? `Payment failed: ${amount}` : "Payment failed",
    body: `${parts.join(" ")}. Open Rental to check the charge and follow up.`,
    link_path: "/forge/rental",
  };
}

// Plan the delivery-log rows for a new notification. In-app is always
// planned (delivered, or suppressed if the subscriber turned in-app
// off for this category -- the inbox row still exists, the log says it
// was suppressed). Email/sms/push are planned only when requested.
// Email queues for real dispatch when sending is enabled; while the
// gate is off the row stays queued and the detail says sending is not
// turned on yet. SMS/push are queued log-only (no provider).
export function planDeliveries(notification, preferences, channels, nowIso, { emailEnabled = false } = {}) {
  const now = nowIso || new Date().toISOString();
  const wanted = new Set(["in_app", ...(channels || [])]);
  const category = notification?.category || "other";
  return NOTIFICATION_CHANNELS
    .filter((channel) => wanted.has(channel))
    .map((channel) => {
      const channelLabel = NOTIFICATION_CHANNEL_LABELS[channel];
      const categoryLabel = NOTIFICATION_CATEGORY_LABELS[category] || category;
      if (!isChannelEnabled(preferences, category, channel)) {
        return {
          channel,
          status: "suppressed",
          detail: `Suppressed: ${channelLabel.toLowerCase()} is turned off for ${categoryLabel.toLowerCase()} in this subscriber's preferences. Nothing was sent.`,
          attempted_at: null,
        };
      }
      if (channel === "in_app") {
        return {
          channel,
          status: "delivered",
          detail: "Delivered to the in-app inbox.",
          attempted_at: now,
        };
      }
      if (channel === "email") {
        return {
          channel,
          status: "queued",
          detail: emailEnabled
            ? "Queued for email delivery."
            : "Queued: email sending is not turned on yet, so nothing was sent.",
          attempted_at: null,
        };
      }
      return {
        channel,
        status: "queued",
        detail: `Queued (log only): no ${channelLabel.toLowerCase()} provider is connected yet, so nothing was sent.`,
        attempted_at: null,
      };
    });
}

export function unreadCount(notifications) {
  return (notifications || []).filter((notification) => !notification.read_at).length;
}

// Unread first, then newest; id tiebreak keeps the order stable.
export function sortNotifications(notifications) {
  return [...(notifications || [])].sort((a, b) => {
    const unreadA = a.read_at ? 1 : 0;
    const unreadB = b.read_at ? 1 : 0;
    if (unreadA !== unreadB) return unreadA - unreadB;
    const byCreated = String(b.created_at || "").localeCompare(String(a.created_at || ""));
    if (byCreated !== 0) return byCreated;
    return String(a.id).localeCompare(String(b.id));
  });
}

export function filterNotifications(notifications, { search = "", category = "", unreadOnly = false, includeHidden = false } = {}) {
  const query = trimmed(search).toLowerCase();
  return (notifications || []).filter((notification) => {
    // Hidden (#971 safe hide path) rows leave the inbox view but
    // keep their delivery log/identity; ?hidden=1 reveals them.
    if (!includeHidden && notification.hidden_at) return false;
    if (unreadOnly && notification.read_at) return false;
    if (category && notification.category !== category) return false;
    if (!query) return true;
    const haystack = [
      notification.title,
      notification.body,
      NOTIFICATION_CATEGORY_LABELS[notification.category] || notification.category,
      notification.subscriber_name,
    ].filter(Boolean).join(" ").toLowerCase();
    return haystack.includes(query);
  });
}

export function withSubscriberNames(notifications, subscribers) {
  const names = new Map((subscribers || []).map((row) => [row.id, row.display_name]));
  return (notifications || []).map((notification) => ({
    ...notification,
    subscriber_name: notification.subscriber_id
      ? names.get(notification.subscriber_id) || null
      : null,
  }));
}

export function sortSubscribers(subscribers) {
  return [...(subscribers || [])].sort((a, b) =>
    String(a.display_name || "").localeCompare(String(b.display_name || ""))
    || String(a.id).localeCompare(String(b.id)));
}

export function filterSubscribers(subscribers, search = "") {
  const query = trimmed(search).toLowerCase();
  if (!query) return [...(subscribers || [])];
  return (subscribers || []).filter((subscriber) => [
    subscriber.display_name,
    subscriber.email,
    subscriber.phone,
    SUBSCRIBER_KIND_LABELS[subscriber.kind] || subscriber.kind,
  ].filter(Boolean).join(" ").toLowerCase().includes(query));
}

export function sortDeliveries(deliveries) {
  return [...(deliveries || [])].sort((a, b) =>
    String(b.created_at || "").localeCompare(String(a.created_at || ""))
    || String(a.id).localeCompare(String(b.id)));
}

export function withNotificationTitles(deliveries, notifications) {
  const titles = new Map((notifications || []).map((row) => [row.id, row.title]));
  return (deliveries || []).map((delivery) => ({
    ...delivery,
    notification_title: titles.get(delivery.notification_id) || null,
  }));
}
