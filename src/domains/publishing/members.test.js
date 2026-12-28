import { describe, expect, it } from "vitest";
import {
  filterMemberPosts, isMemberVisible, isSignupGateEnabled, memberCounts,
  previewMemberImport, suggestMemberColumnMap, validateMemberColumnMap,
  validateMemberInput, validateSignupInput,
} from "./members";

const NOW = new Date("2026-12-26T18:00:00Z");
const past = "2026-12-20T12:00:00Z";

describe("validateMemberInput", () => {
  it("normalizes email, defaults free/manual, stamps subscribed", () => {
    const { ok, value } = validateMemberInput(
      { email: "  Member@Example.COM ", name: " Member Person " }, { now: NOW });
    expect(ok).toBe(true);
    expect(value.email).toBe("member@example.com");
    expect(value.name).toBe("Member Person");
    expect(value.status).toBe("free");
    expect(value.source).toBe("manual");
    expect(value.subscribed_at).toBe(NOW.toISOString());
    expect(value.unsubscribed_at).toBeNull();
    expect(value.suppressed_at).toBeNull();
  });

  it("refuses paid in plain words and bad emails", () => {
    expect(validateMemberInput({ email: "a@b.co", status: "paid" }).errors.status)
      .toMatch(/Paid status comes from a Stripe subscription/);
    expect(validateMemberInput({ email: "nope" }).ok).toBe(false);
    expect(validateMemberInput({}).errors.email).toMatch(/Give the member an email/);
    expect(validateMemberInput({ email: "a@b.co", status: "comped" }).ok).toBe(true);
  });

  it("suppression reason stamps suppressed_at; clearing clears both", () => {
    const suppressed = validateMemberInput(
      { suppressionReason: "Hard bounce" },
      { partial: true, existing: {}, now: NOW });
    expect(suppressed.value.suppression_reason).toBe("Hard bounce");
    expect(suppressed.value.suppressed_at).toBe(NOW.toISOString());
    const kept = validateMemberInput(
      { suppressionReason: "Spam complaint" },
      { partial: true, existing: { suppressed_at: past }, now: NOW });
    expect(kept.value.suppressed_at).toBe(new Date(past).toISOString());
    const cleared = validateMemberInput(
      { suppressionReason: "" },
      { partial: true, existing: { suppressed_at: past }, now: NOW });
    expect(cleared.value).toEqual({ suppression_reason: null, suppressed_at: null });
  });

  it("partial PATCH only touches named fields", () => {
    const { ok, value } = validateMemberInput(
      { name: "Renamed" }, { partial: true, existing: { email: "a@b.co" } });
    expect(ok).toBe(true);
    expect(value).toEqual({ name: "Renamed" });
  });
});

describe("signup gate + input", () => {
  it("gate is OFF unless exactly true", () => {
    expect(isSignupGateEnabled({})).toBe(false);
    expect(isSignupGateEnabled({ FORGE_PUBLISHING_SIGNUP_ENABLED: "false" })).toBe(false);
    expect(isSignupGateEnabled({ FORGE_PUBLISHING_SIGNUP_ENABLED: "TRUE" })).toBe(false);
    expect(isSignupGateEnabled({ FORGE_PUBLISHING_SIGNUP_ENABLED: "true" })).toBe(true);
  });

  it("honeypot detection and email normalization", () => {
    const bot = validateSignupInput({ email: "bot@example.com", website: "http://spam" });
    expect(bot.honeypot).toBe(true);
    const human = validateSignupInput({
      email: " Human@Example.com ", name: "Human", consent: true,
    });
    expect(human).toMatchObject({
      ok: true, honeypot: false,
      value: { email: "human@example.com", name: "Human", consent: true },
    });
    expect(validateSignupInput({ email: "nope", consent: true }).ok).toBe(false);
    // #914: consent is explicit -- missing/false/string all refuse.
    for (const consent of [undefined, false, "true", 1]) {
      const refused = validateSignupInput({ email: "a@b.co", consent });
      expect(refused.ok).toBe(false);
      expect(refused.errors.consent).toMatch(/agree to member email/);
    }
  });
});

describe("members visibility rule", () => {
  const post = (visibility, extra = {}) => ({
    status: "published", visibility, published_at: past, ...extra,
  });
  it("public for anyone, members only for proven members, paid for nobody", () => {
    expect(isMemberVisible(post("public"), { isMember: false }, NOW)).toBe(true);
    expect(isMemberVisible(post("members"), { isMember: false }, NOW)).toBe(false);
    expect(isMemberVisible(post("members"), { isMember: true }, NOW)).toBe(true);
    expect(isMemberVisible(post("paid"), { isMember: true }, NOW)).toBe(false);
    expect(isMemberVisible(post("paid"), { isMember: false }, NOW)).toBe(false);
  });

  it("draft, scheduled, and future stay hidden even for members", () => {
    const member = { isMember: true };
    expect(isMemberVisible(post("members", { status: "draft", published_at: null }), member, NOW)).toBe(false);
    expect(isMemberVisible(post("members", { status: "scheduled" }), member, NOW)).toBe(false);
    expect(isMemberVisible(
      post("members", { published_at: "2026-12-27T12:00:00Z" }), member, NOW)).toBe(false);
  });

  it("filter sorts newest first and drops paid", () => {
    const rows = filterMemberPosts([
      { slug: "old", ...post("public") },
      { slug: "paid", ...post("paid", { published_at: "2026-12-25T12:00:00Z" }) },
      { slug: "new", ...post("members", { published_at: "2026-12-24T12:00:00Z" }) },
    ], { isMember: true }, NOW);
    expect(rows.map((row) => row.slug)).toEqual(["new", "old"]);
  });
});

describe("memberCounts", () => {
  it("counts states and CRM links", () => {
    expect(memberCounts([
      { status: "free", crm_contact_id: "c1" },
      { status: "comped", unsubscribed_at: past },
      { status: "free", suppressed_at: past },
    ])).toEqual({
      total: 3, free: 2, comped: 1, paid: 0, unsubscribed: 1, suppressed: 1, crmLinked: 1,
    });
  });
});

describe("CSV member import preview", () => {
  const table = {
    headers: ["Email Address", "Full Name", "Tier"],
    rows: [
      { "Email Address": "New@Example.com", "Full Name": "New Person", Tier: "free" },
      { "Email Address": "member@example.com", "Full Name": "Already", Tier: "" },
      { "Email Address": "new@example.com", "Full Name": "Repeat", Tier: "" },
      { "Email Address": "paid@example.com", "Full Name": "Paid", Tier: "paid" },
      { "Email Address": "not-an-email", "Full Name": "Bad", Tier: "" },
      { "Email Address": "comped@example.com", "Full Name": "Comped", Tier: "Comped member" },
    ],
  };
  const map = { email: "Email Address", name: "Full Name", status: "Tier" };

  it("suggests and validates the column map", () => {
    expect(suggestMemberColumnMap(table.headers)).toEqual(map);
    expect(validateMemberColumnMap(map, table.headers).ok).toBe(true);
    expect(validateMemberColumnMap({ name: "Full Name" }, table.headers).errors.email)
      .toMatch(/Map a file column to Email/);
    expect(validateMemberColumnMap({ email: "Nope" }, table.headers).ok).toBe(false);
  });

  it("dedupes existing/repeated emails, refuses paid rows, counts plainly", () => {
    const preview = previewMemberImport(table, map, {
      existing: [{ email: "member@example.com" }],
    });
    expect(preview.counts).toEqual({
      rowCount: 6, importable: 2, errors: 2, duplicates: 2, warnings: 2,
    });
    const posting = preview.rows.filter((row) => row.value && !row.duplicate);
    expect(posting.map((row) => row.value.email))
      .toEqual(["new@example.com", "comped@example.com"]);
    expect(posting[1].value.status).toBe("comped");
    expect(posting[0].value.source).toBe("import");
    expect(preview.rows[3].errors[0]).toMatch(/Paid status comes from a Stripe subscription/);
  });

  it("fingerprint dedupe: re-importing the same rows skips", () => {
    const first = previewMemberImport(table, map, { existing: [] });
    const fingerprints = new Set(
      first.rows.map((row) => row.fingerprint).filter(Boolean));
    const second = previewMemberImport(table, map, {
      existing: [], importedFingerprints: fingerprints,
    });
    expect(second.counts.importable).toBe(0);
    expect(second.rows[0].warnings[0]).toMatch(/Already imported before/);
  });
});
