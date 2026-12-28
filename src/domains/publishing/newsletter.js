// FORGE Publishing slice 4 -- newsletter email domain (pure, no I/O).
//
// Design reference: Ghost (MIT) newsletter shape; no code copied. Send
// pattern mirrors Novu slice 2 (#899): existing Resend provider,
// per-owner rental_email_settings identity, env gate OFF by default,
// send-time suppression, retry bounded at 3 attempts, editable
// templates with a built-in default. No new provider, credential, or
// spend. Nothing sends to real people until Jason flips
// FORGE_PUBLISHING_EMAIL_ENABLED to exactly "true" (and applies the
// migration) -- the first send is his word.
//
// Sender-reputation note (scope decision 5, NOT configured here):
// before the first real send, put newsletter mail on a SEPARATE
// sending subdomain/identity (e.g. news.<domain>) so newsletter
// complaints cannot hurt tenant-email deliverability on the
// transactional Resend identity. That is a DNS/Resend decision for
// Jason; this slice only records the recommendation.
//
// CAN-SPAM: every rendered body carries an unsubscribe link and a
// physical mailing address (appended automatically when the template
// omits the placeholders). The physical address itself is Jason's
// decision -- the built-in default ships an obvious placeholder and
// dispatch refuses, with zero provider calls, until a real address is
// saved on the template.

export const MAX_NEWSLETTER_ATTEMPTS = 3;
// A claimed delivery is owned by one dispatcher until this long after
// the PER-ROW claim instant (the database clock at claim time, #938 --
// never dispatch start, so a slow batch cannot install an
// already-expired lease on a later row). Ownership is renewed at the
// provider handoff and while the provider call is in flight; after
// expiry a crashed dispatcher's claim may be reclaimed. The provider
// idempotency key is the delivery id, so a reclaim after an unknown
// outcome re-presents the same key, never a fresh send.
export const NEWSLETTER_CLAIM_TTL_MS = 10 * 60 * 1000;
// "unknown": handed to the provider (attempt counted at handoff) but
// acceptance could not be resolved -- provider error after possible
// acceptance, or the outcome write never landed. It is NOT "failed":
// a retry after the claim expires re-presents the same idempotency id
// to resolve it, and at the attempt cap it stays unknown for a human
// to check with the provider rather than claiming a definite failure.
// #955 fix-forward: an eligibility refusal on a later pass (recipient
// unsubscribed / suppressed / changed address after the lost ack)
// must NOT overwrite unknown as "suppressed -- not emailed": the
// provider may already have accepted that email. The row stays
// unknown (the delivery outcome) and records a SEPARATE
// no_further_attempt_reason/at (why no retry will ever be made), so
// it is terminal without claiming the email never happened.
export const DELIVERY_STATUSES = [
  "queued", "delivered", "failed", "suppressed", "unknown",
];
export const DELIVERY_STATUS_LABELS = {
  queued: "Queued — not sent yet",
  delivered: "Delivered to the mail provider",
  failed: "Failed — see the note",
  suppressed: "Suppressed — not emailed",
  unknown: "Unknown — handed to the mail provider, outcome not confirmed",
};
export const SEND_STATUSES = ["queued", "sending", "completed"];
export const PHYSICAL_ADDRESS_PLACEHOLDER =
  "[Add your physical mailing address — required before the first send]";
export const NEWSLETTER_PLACEHOLDERS = [
  "{{post_title}}", "{{post_excerpt}}", "{{post_url}}",
  "{{member_name}}", "{{unsubscribe_url}}", "{{physical_address}}",
];

export function isNewsletterEmailGateEnabled(env = process.env) {
  return env?.FORGE_PUBLISHING_EMAIL_ENABLED === "true";
}

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

// Why a member must not be emailed, or null when they may be. Checked
// at queue time AND again at send time (a member who unsubscribes or
// is suppressed after queueing is excluded at dispatch).
export function memberEmailBlock(member) {
  if (!member) return "Member no longer exists — not emailed.";
  if (member.suppressed_at) {
    return `Suppressed${member.suppression_reason ? `: ${member.suppression_reason}` : ""} — not emailed.`;
  }
  if (member.unsubscribed_at) return "Unsubscribed — not emailed.";
  if (!["free", "comped", "paid"].includes(member.status)) {
    return "Not a free, comped, or paid member — not emailed.";
  }
  return null;
}

export function selectRecipients(members) {
  const eligible = [];
  const excluded = [];
  for (const member of members || []) {
    const block = memberEmailBlock(member);
    if (block) excluded.push({ member, reason: block });
    else eligible.push(member);
  }
  return { eligible, excluded };
}

// A post may be emailed only when it is a published, due post (not a
// page, draft, scheduled, or future post) and not paid-visibility
// (paid tiers are slice 5, Jason's word). Returns plain-words refusal
// or null.
export function newsletterPostRefusal(post, now = new Date()) {
  if (!post) return "That post was not found.";
  if (post.kind !== "post") return "Only posts can be emailed, not pages.";
  if (post.visibility === "paid") {
    return "Paid-only posts cannot be emailed yet — paid tiers are a later step.";
  }
  if (post.status !== "published" || !post.published_at) {
    return "Publish the post first — only published posts can be emailed.";
  }
  if (new Date(post.published_at).getTime() > now.getTime()) {
    return "That post is dated in the future — it cannot be emailed yet.";
  }
  return null;
}

export const BUILT_IN_NEWSLETTER_TEMPLATE = {
  name: "Built-in default",
  subject: "{{post_title}}",
  body: [
    "Hi {{member_name}},",
    "",
    "{{post_title}}",
    "",
    "{{post_excerpt}}",
    "",
    "Read it here: {{post_url}}",
    "",
    "---",
    "You are receiving this because you subscribed to these updates.",
    "Unsubscribe: {{unsubscribe_url}}",
    "{{physical_address}}",
  ].join("\n"),
  physical_address: null,
  is_default: false,
  built_in: true,
};

export function validateNewsletterTemplateInput(body = {}, { partial = false } = {}) {
  const errors = {};
  const value = {};
  const fields = [
    ["name", "name", "Give the template a name.", 120],
    ["subject", "subject", "Give the email a subject line.", 300],
    ["body", "body", "Write the email body.", 20000],
  ];
  for (const [camel, snake, message, max] of fields) {
    if (camel in body || snake in body) {
      const text = trimmed(body[camel] ?? body[snake]);
      if (!text) errors[camel] = message;
      else if (text.length > max) errors[camel] = `That is too long (${max} characters max).`;
      else value[snake] = text;
    } else if (!partial) errors[camel] = message;
  }
  if ("physicalAddress" in body || "physical_address" in body) {
    const address = trimmed(body.physicalAddress ?? body.physical_address);
    if (address.length > 500) {
      errors.physicalAddress = "That mailing address is too long (500 characters max).";
    } else value.physical_address = address || null;
  } else if (!partial) value.physical_address = null;
  if ("isDefault" in body || "is_default" in body) {
    value.is_default = Boolean(body.isDefault ?? body.is_default);
  } else if (!partial) value.is_default = false;
  return { ok: Object.keys(errors).length === 0, errors, value };
}

// Resolve which template a send uses: the picked one, else the saved
// default, else the built-in. Always returns subject/body/address.
export function resolveNewsletterTemplate(templates, templateId) {
  const rows = templates || [];
  const picked = templateId
    ? rows.find((row) => row.id === templateId)
    : rows.find((row) => row.is_default);
  if (templateId && !picked) return null;
  const template = picked || BUILT_IN_NEWSLETTER_TEMPLATE;
  return {
    templateId: picked ? picked.id : null,
    name: template.name,
    subject: template.subject,
    body: template.body,
    physicalAddress: trimmed(template.physical_address) || null,
    builtIn: !picked,
  };
}

// CAN-SPAM footer guarantee: whatever the template says, the rendered
// body ends with an unsubscribe link and the physical address. When
// the template already places both placeholders, it is left alone.
export function ensureNewsletterFooter(body) {
  const text = String(body || "");
  const missing = [];
  if (!text.includes("{{unsubscribe_url}}")) {
    missing.push("Unsubscribe: {{unsubscribe_url}}");
  }
  if (!text.includes("{{physical_address}}")) {
    missing.push("{{physical_address}}");
  }
  if (!missing.length) return text;
  return `${text}\n\n---\n${missing.join("\n")}`;
}

// Render placeholders; unknown placeholders stay visible (Novu pattern)
// so a typo is seen, not silently swallowed.
export function renderNewsletterText(text, values) {
  return String(text || "").replace(/\{\{([a-z_]+)\}\}/g, (match, key) => {
    const value = values?.[key];
    return value === undefined || value === null ? match : String(value);
  });
}

export function renderNewsletterEmail({ subject, body, physicalAddress, post, member, postUrl, unsubscribeUrl }) {
  const values = {
    post_title: post?.title || "",
    post_excerpt: post?.excerpt || "",
    post_url: postUrl || "",
    member_name: member?.name || "there",
    unsubscribe_url: unsubscribeUrl || "",
    physical_address: physicalAddress || PHYSICAL_ADDRESS_PLACEHOLDER,
  };
  return {
    subject: renderNewsletterText(subject, values),
    bodyText: renderNewsletterText(ensureNewsletterFooter(body), values),
  };
}

// Dispatch may not proceed without a real physical address (CAN-SPAM);
// the placeholder counts as missing. Returns plain-words refusal/null.
export function newsletterDispatchRefusal({ physicalAddress } = {}) {
  const address = trimmed(physicalAddress);
  if (!address || address === PHYSICAL_ADDRESS_PLACEHOLDER) {
    return "Add a physical mailing address to the email template before sending — "
      + "the law requires it in every newsletter. Nothing was sent.";
  }
  return null;
}

export function deliveryCounts(deliveries) {
  const rows = deliveries || [];
  const counts = {
    total: rows.length, queued: 0, delivered: 0, failed: 0,
    suppressed: 0, unknown: 0,
    // Subset of unknown: unresolved acceptance that will never be
    // retried (recipient became ineligible after the lost ack, #955).
    // Counted inside `unknown` too -- never as suppressed.
    unknownClosed: 0,
  };
  for (const row of rows) {
    if (row.status in counts) counts[row.status] += 1;
    if (isUnknownNoFurtherAttempt(row)) counts.unknownClosed += 1;
  }
  return counts;
}

// Unknown AND closed to any further attempt (#955): the provider may
// have accepted the email, then the recipient unsubscribed / was
// suppressed / changed address before a retry could resolve it. The
// delivery outcome stays unknown; only the retry is closed.
export function isUnknownNoFurtherAttempt(delivery) {
  return delivery?.status === "unknown"
    && Boolean(delivery.no_further_attempt_reason);
}

// Unknown that a later dispatch may still resolve by re-presenting
// the same provider idempotency id (under the cap, not closed).
export function isRetryableUnknownDelivery(delivery) {
  return delivery?.status === "unknown"
    && (delivery.attempts || 0) < MAX_NEWSLETTER_ATTEMPTS
    && !delivery.no_further_attempt_reason;
}

// Truthful log wording for closing an unknown row (#955): never
// "suppressed -- not emailed", because acceptance is unresolved. The
// block reason's own "not emailed" claim is stripped from the summary
// (the verbatim reason is stored separately in
// no_further_attempt_reason).
export function unknownNoFurtherAttemptDetail(blockReason) {
  const summary = String(blockReason || "Recipient is no longer eligible.")
    .replace(/\s*— not emailed[^.]*\..*$/s, "")
    .replace(/\.$/, "");
  return "Outcome unknown — the mail provider may have accepted this "
    + "email before the recipient became ineligible, so this row stays "
    + `unknown rather than suppressed. No further attempt will be made (${summary}). `
    + "Check with the provider before resending.";
}

// True while another dispatcher holds an unexpired claim. A claim
// token with no expiry is corrupt -- fail closed and treat it as held.
export function isDeliveryClaimed(delivery, now = new Date()) {
  if (!delivery?.claim_token) return false;
  if (!delivery.claim_expires_at) return true;
  return new Date(delivery.claim_expires_at).getTime() > now.getTime();
}

export function canRetryDelivery(delivery, now = new Date()) {
  return Boolean(delivery)
    && ["queued", "failed", "unknown"].includes(delivery.status)
    && (delivery.attempts || 0) < MAX_NEWSLETTER_ATTEMPTS
    // #955: a closed unknown (no-further-attempt reason recorded) is
    // terminal even under the cap -- the recipient opted out or
    // changed address after a possible acceptance, so the provider
    // must never be called again for this row.
    && !delivery.no_further_attempt_reason
    && !isDeliveryClaimed(delivery, now);
}

// The queued delivery is addressed to the email captured at queue
// time. If the member's address has since changed, that queued email
// must not go to the old address (and its unsubscribe token must not
// suppress the member's new identity): refuse as stale and let the
// operator queue a fresh send to the current address.
export function staleRecipientRefusal(delivery, member) {
  if (!member) return null; // memberEmailBlock already covers missing
  const queued = trimmed(delivery?.email).toLowerCase();
  const current = trimmed(member.email).toLowerCase();
  if (queued && current && queued !== current) {
    return "Email address changed since this send was queued — "
      + "not emailed at the old address. Queue a new send to reach "
      + "the current address.";
  }
  return null;
}
