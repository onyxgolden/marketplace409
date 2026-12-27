import { describe, expect, it } from "vitest";
import {
  RENTAL_QUIZ_QUESTIONS,
  isHoneypotTripped,
  isRentalQuizGateEnabled,
  rentalQuizConfig,
  rentalQuizLeadNote,
  sanitizeUtm,
  utmFromSearchParams,
  validateRentalQuizSubmission,
} from "./rentalQuiz";

const goodAnswers = Object.fromEntries(
  RENTAL_QUIZ_QUESTIONS.map((q) => [q.id, q.options[0]]),
);

describe("rental quiz gate", () => {
  it("OFF by default and for anything but exactly 'true'", () => {
    expect(isRentalQuizGateEnabled({})).toBe(false);
    expect(isRentalQuizGateEnabled({ FORGE_RENTAL_QUIZ_ENABLED: "1" })).toBe(false);
    expect(isRentalQuizGateEnabled({ FORGE_RENTAL_QUIZ_ENABLED: "TRUE" })).toBe(false);
    expect(isRentalQuizGateEnabled({ FORGE_RENTAL_QUIZ_ENABLED: "true" })).toBe(true);
  });

  it("config fail-closed: gate on but owner unpinned or env missing = null", () => {
    const base = {
      FORGE_RENTAL_QUIZ_ENABLED: "true",
      NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "service-key",
    };
    expect(rentalQuizConfig(base)).toBeNull();
    expect(rentalQuizConfig({ ...base, FORGE_RENTAL_QUIZ_OWNER_ID: "  " })).toBeNull();
    expect(rentalQuizConfig({ ...base, FORGE_RENTAL_QUIZ_OWNER_ID: "owner-1" }))
      .toEqual({ ownerId: "owner-1", url: base.NEXT_PUBLIC_SUPABASE_URL, key: "service-key" });
    expect(rentalQuizConfig({ ...base, FORGE_RENTAL_QUIZ_ENABLED: "false", FORGE_RENTAL_QUIZ_OWNER_ID: "owner-1" }))
      .toBeNull();
    // Negative control (#918): publishable/anon key alone never
    // configures -- the RPC is service_role-only.
    const { SUPABASE_SERVICE_ROLE_KEY, ...noService } = base;
    expect(rentalQuizConfig({
      ...noService,
      FORGE_RENTAL_QUIZ_OWNER_ID: "owner-1",
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "anon-key",
    })).toBeNull();
  });
});

describe("validateRentalQuizSubmission", () => {
  it("accepts a complete allowlisted submission, normalizes email, sanitizes UTM", () => {
    const { errors, value } = validateRentalQuizSubmission({
      email: "  Landlord@Example.COM ",
      answers: goodAnswers,
      utm: { utm_source: "facebook", evil: "drop me", utm_campaign: "x".repeat(300) },
    });
    expect(errors).toEqual([]);
    expect(value.email).toBe("landlord@example.com");
    expect(value.answers).toEqual(goodAnswers);
    expect(value.utm.utm_source).toBe("facebook");
    expect(value.utm.evil).toBeUndefined();
    expect(value.utm.utm_campaign).toHaveLength(200);
  });

  // Negative controls: each of these must be refused.
  it.each([
    ["bad email", { email: "not-an-email", answers: goodAnswers }],
    ["missing email", { answers: goodAnswers }],
    ["missing answers", { email: "a@b.co" }],
    ["one unanswered question", {
      email: "a@b.co",
      answers: { ...goodAnswers, doors: undefined },
    }],
    ["option not on the allowlist", {
      email: "a@b.co",
      answers: { ...goodAnswers, doors: "10000" },
    }],
    ["unknown extra question", {
      email: "a@b.co",
      answers: { ...goodAnswers, ssn: "123-45-6789" },
    }],
    ["answers as array", { email: "a@b.co", answers: ["1"] }],
    ["null body", null],
  ])("refuses %s", (_label, body) => {
    const { errors, value } = validateRentalQuizSubmission(body);
    expect(errors.length).toBeGreaterThan(0);
    expect(value).toBeNull();
  });
});

describe("utm + honeypot + note", () => {
  it("utmFromSearchParams keeps known keys only", () => {
    const params = new URLSearchParams("utm_source=facebook&ref=aff1&admin=true");
    expect(utmFromSearchParams(params)).toEqual({ utm_source: "facebook", ref: "aff1" });
    expect(sanitizeUtm(null)).toEqual({});
    expect(sanitizeUtm({ utm_source: 42 })).toEqual({});
  });

  it("honeypot trips only on a filled company field", () => {
    expect(isHoneypotTripped({ company: "Spam LLC" })).toBe(true);
    expect(isHoneypotTripped({ company: "  " })).toBe(false);
    expect(isHoneypotTripped({})).toBe(false);
    expect(isHoneypotTripped(null)).toBe(false);
  });

  it("lead note carries every answer and source, plain words", () => {
    const note = rentalQuizLeadNote({
      answers: goodAnswers,
      utm: { utm_source: "facebook" },
    });
    for (const q of RENTAL_QUIZ_QUESTIONS) {
      expect(note).toContain(q.prompt);
      expect(note).toContain(goodAnswers[q.id]);
    }
    expect(note).toContain("utm_source=facebook");
  });

  it("exactly 5 questions, each with options (plan contract)", () => {
    expect(RENTAL_QUIZ_QUESTIONS).toHaveLength(5);
    for (const q of RENTAL_QUIZ_QUESTIONS) expect(q.options.length).toBeGreaterThan(1);
  });
});
