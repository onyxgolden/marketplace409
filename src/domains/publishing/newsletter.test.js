import { describe, expect, it } from "vitest";
import {
  BUILT_IN_NEWSLETTER_TEMPLATE, PHYSICAL_ADDRESS_PLACEHOLDER,
  canRetryDelivery, deliveryCounts, ensureNewsletterFooter,
  isDeliveryClaimed, isRetryableUnknownDelivery,
  isUnknownNoFurtherAttempt, staleRecipientRefusal,
  unknownNoFurtherAttemptDetail,
  isNewsletterEmailGateEnabled, memberEmailBlock,
  newsletterDispatchRefusal, newsletterPostRefusal,
  renderNewsletterEmail, resolveNewsletterTemplate, selectRecipients,
  validateNewsletterTemplateInput,
} from "./newsletter";

const member = (extra = {}) => ({
  id: "m1", email: "a@example.com", name: "Ann", status: "free",
  unsubscribed_at: null, suppressed_at: null, suppression_reason: null,
  ...extra,
});
const post = (extra = {}) => ({
  id: "p1", kind: "post", title: "Hello", slug: "hello", excerpt: "Intro",
  status: "published", visibility: "public",
  published_at: "2026-12-26T12:00:00Z", ...extra,
});

describe("newsletter gate", () => {
  it("is OFF unless exactly 'true'", () => {
    expect(isNewsletterEmailGateEnabled({})).toBe(false);
    expect(isNewsletterEmailGateEnabled(
      { FORGE_PUBLISHING_EMAIL_ENABLED: "TRUE" })).toBe(false);
    expect(isNewsletterEmailGateEnabled(
      { FORGE_PUBLISHING_EMAIL_ENABLED: "1" })).toBe(false);
    expect(isNewsletterEmailGateEnabled(
      { FORGE_PUBLISHING_EMAIL_ENABLED: "true" })).toBe(true);
  });
});

describe("recipient selection", () => {
  it("free and comped subscribed members are eligible", () => {
    expect(memberEmailBlock(member())).toBeNull();
    expect(memberEmailBlock(member({ status: "comped" }))).toBeNull();
  });
  it("unsubscribed and suppressed members are blocked with reasons", () => {
    expect(memberEmailBlock(member({ unsubscribed_at: "2026-12-26T00:00:00Z" })))
      .toMatch(/Unsubscribed/);
    expect(memberEmailBlock(member({
      suppressed_at: "2026-12-26T00:00:00Z", suppression_reason: "bounced",
    }))).toMatch(/Suppressed: bounced/);
    expect(memberEmailBlock(null)).toMatch(/no longer exists/);
  });
  it("selectRecipients splits eligible and excluded", () => {
    const { eligible, excluded } = selectRecipients([
      member(), member({ id: "m2", unsubscribed_at: "2026-12-26T00:00:00Z" }),
    ]);
    expect(eligible).toHaveLength(1);
    expect(excluded).toHaveLength(1);
    expect(excluded[0].reason).toMatch(/Unsubscribed/);
  });
});

describe("post eligibility", () => {
  const now = new Date("2026-12-26T18:00:00Z");
  it("published due public/members posts may be emailed", () => {
    expect(newsletterPostRefusal(post(), now)).toBeNull();
    expect(newsletterPostRefusal(post({ visibility: "members" }), now)).toBeNull();
  });
  it("draft, page, future, and paid posts are refused in plain words", () => {
    expect(newsletterPostRefusal(post({ status: "draft", published_at: null }), now))
      .toMatch(/Publish the post first/);
    expect(newsletterPostRefusal(post({ kind: "page" }), now)).toMatch(/Only posts/);
    expect(newsletterPostRefusal(
      post({ published_at: "2026-12-27T12:00:00Z" }), now)).toMatch(/future/);
    expect(newsletterPostRefusal(post({ visibility: "paid" }), now))
      .toMatch(/Paid-only/);
  });
});

describe("templates", () => {
  it("validates name/subject/body/address", () => {
    expect(validateNewsletterTemplateInput({}).ok).toBe(false);
    const good = validateNewsletterTemplateInput({
      name: "Main", subject: "{{post_title}}", body: "Hi",
      physicalAddress: "1 Main St", isDefault: true,
    });
    expect(good.ok).toBe(true);
    expect(good.value).toMatchObject({
      name: "Main", physical_address: "1 Main St", is_default: true,
    });
  });
  it("resolves picked, then default, then built-in", () => {
    const rows = [
      { id: "t1", name: "A", subject: "S1", body: "B1", physical_address: "X", is_default: false },
      { id: "t2", name: "B", subject: "S2", body: "B2", physical_address: null, is_default: true },
    ];
    expect(resolveNewsletterTemplate(rows, "t1").name).toBe("A");
    expect(resolveNewsletterTemplate(rows, null).name).toBe("B");
    expect(resolveNewsletterTemplate([], null).builtIn).toBe(true);
    expect(resolveNewsletterTemplate(rows, "nope")).toBeNull();
  });
  it("built-in default carries unsubscribe + address placeholders", () => {
    expect(BUILT_IN_NEWSLETTER_TEMPLATE.body).toContain("{{unsubscribe_url}}");
    expect(BUILT_IN_NEWSLETTER_TEMPLATE.body).toContain("{{physical_address}}");
    expect(BUILT_IN_NEWSLETTER_TEMPLATE.physical_address).toBeNull();
  });
});

describe("rendering + CAN-SPAM footer", () => {
  it("appends the footer when the template omits it", () => {
    const body = ensureNewsletterFooter("Hello");
    expect(body).toContain("Unsubscribe: {{unsubscribe_url}}");
    expect(body).toContain("{{physical_address}}");
    expect(ensureNewsletterFooter("x {{unsubscribe_url}} {{physical_address}}"))
      .toBe("x {{unsubscribe_url}} {{physical_address}}");
  });
  it("renders placeholders and leaves unknown ones visible", () => {
    const rendered = renderNewsletterEmail({
      subject: "{{post_title}} {{nope}}",
      body: "Hi {{member_name}}: {{post_url}}",
      physicalAddress: "1 Main St, Orange, TX",
      post: post(), member: member(),
      postUrl: "https://example.com/blog/hello",
      unsubscribeUrl: "https://example.com/api/blog/unsubscribe?token=t",
    });
    expect(rendered.subject).toBe("Hello {{nope}}");
    expect(rendered.bodyText).toContain("Hi Ann: https://example.com/blog/hello");
    expect(rendered.bodyText).toContain("token=t");
    expect(rendered.bodyText).toContain("1 Main St, Orange, TX");
  });
  it("missing address renders the placeholder and blocks dispatch", () => {
    const rendered = renderNewsletterEmail({
      subject: "S", body: "B", physicalAddress: null,
      post: post(), member: member(), postUrl: "u", unsubscribeUrl: "x",
    });
    expect(rendered.bodyText).toContain(PHYSICAL_ADDRESS_PLACEHOLDER);
    expect(newsletterDispatchRefusal({ physicalAddress: null }))
      .toMatch(/physical mailing address/);
    expect(newsletterDispatchRefusal(
      { physicalAddress: PHYSICAL_ADDRESS_PLACEHOLDER })).toMatch(/Nothing was sent/);
    expect(newsletterDispatchRefusal({ physicalAddress: "1 Main St" })).toBeNull();
  });
});

describe("delivery counts + retry bound", () => {
  it("counts by status", () => {
    expect(deliveryCounts([
      { status: "queued" }, { status: "delivered" },
      { status: "failed" }, { status: "suppressed" }, { status: "queued" },
    ])).toEqual({
      total: 5, queued: 2, delivered: 1, failed: 1, suppressed: 1,
      unknown: 0, unknownClosed: 0,
    });
    expect(deliveryCounts([{ status: "unknown" }]).unknown).toBe(1);
    // #955: a closed unknown counts inside unknown, never suppressed.
    expect(deliveryCounts([
      { status: "unknown", no_further_attempt_reason: "Unsubscribed" },
      { status: "unknown" },
    ])).toMatchObject({ unknown: 2, unknownClosed: 1, suppressed: 0 });
  });
  it("retry stops at 3 attempts and never retries delivered/suppressed", () => {
    expect(canRetryDelivery({ status: "failed", attempts: 2 })).toBe(true);
    expect(canRetryDelivery({ status: "failed", attempts: 3 })).toBe(false);
    expect(canRetryDelivery({ status: "queued", attempts: 0 })).toBe(true);
    // #938: unknown (handed off, acceptance unresolved) retries under
    // the cap once unclaimed; at the cap it stays unknown.
    expect(canRetryDelivery({ status: "unknown", attempts: 1 })).toBe(true);
    expect(canRetryDelivery({ status: "unknown", attempts: 3 })).toBe(false);
    // #955: a closed unknown is terminal even under the cap.
    const closed = {
      status: "unknown", attempts: 1,
      no_further_attempt_reason: "Unsubscribed — not emailed.",
      no_further_attempt_at: "2026-12-28T13:00:00Z",
    };
    expect(canRetryDelivery(closed)).toBe(false);
    expect(isUnknownNoFurtherAttempt(closed)).toBe(true);
    expect(isRetryableUnknownDelivery(closed)).toBe(false);
    expect(isRetryableUnknownDelivery({ status: "unknown", attempts: 1 }))
      .toBe(true);
    expect(isRetryableUnknownDelivery({ status: "unknown", attempts: 3 }))
      .toBe(false);
    // Truthful wording: unresolved acceptance, no "not emailed" claim.
    for (const reason of [
      "Unsubscribed — not emailed.",
      "Suppressed: bounced — not emailed.",
      "Email address changed since this send was queued — not emailed "
        + "at the old address. Queue a new send to reach the current address.",
    ]) {
      const detail = unknownNoFurtherAttemptDetail(reason);
      expect(detail).toMatch(/Outcome unknown/);
      expect(detail).toMatch(/No further attempt will be made/);
      expect(detail).not.toMatch(/not emailed/i);
    }
    expect(unknownNoFurtherAttemptDetail("Unsubscribed — not emailed."))
      .toMatch(/\(Unsubscribed\)/);
    expect(canRetryDelivery({ status: "delivered", attempts: 1 })).toBe(false);
    expect(canRetryDelivery({ status: "suppressed", attempts: 0 })).toBe(false);
  });
  it("an unexpired claim blocks retry; an expired claim may be reclaimed", () => {
    const now = new Date("2026-12-28T12:00:00Z");
    const claimed = {
      status: "queued", attempts: 0, claim_token: "tok",
      claimed_at: "2026-12-28T11:55:00Z",
      claim_expires_at: "2026-12-28T12:05:00Z",
    };
    expect(isDeliveryClaimed(claimed, now)).toBe(true);
    expect(canRetryDelivery(claimed, now)).toBe(false);
    const expired = { ...claimed, claim_expires_at: "2026-12-28T11:59:00Z" };
    expect(isDeliveryClaimed(expired, now)).toBe(false);
    expect(canRetryDelivery(expired, now)).toBe(true);
    // Corrupt claim (token, no expiry) fails closed.
    expect(isDeliveryClaimed({ claim_token: "tok" }, now)).toBe(true);
    expect(isDeliveryClaimed({ status: "queued" }, now)).toBe(false);
  });
  it("stale recipient refusal fires only on an address change", () => {
    const delivery = { email: "old@example.com" };
    expect(staleRecipientRefusal(delivery, member({ email: "new@example.com" })))
      .toMatch(/address changed/i);
    expect(staleRecipientRefusal(delivery, member({ email: "OLD@example.com" })))
      .toBeNull();
    expect(staleRecipientRefusal(delivery, null)).toBeNull();
  });
});
