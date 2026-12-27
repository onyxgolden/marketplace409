import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RENTAL_QUIZ_QUESTIONS } from "@/domains/quiz/rentalQuiz";

const rpcMock = vi.fn();
vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(() => ({ rpc: rpcMock })),
}));

import { POST } from "./route.js";

const goodAnswers = Object.fromEntries(
  RENTAL_QUIZ_QUESTIONS.map((q) => [q.id, q.options[0]]),
);
const goodBody = {
  email: "landlord@example.com",
  answers: goodAnswers,
  utm: { utm_source: "facebook", utm_campaign: "rental-launch" },
};

function request(body, headers = {}) {
  return new Request("https://t/api/public/rental-quiz", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-real-ip": "203.0.113.7", ...headers },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  rpcMock.mockReset();
  rpcMock.mockResolvedValue({ data: { rate_limited: false, created: true }, error: null });
});
afterEach(() => {
  delete process.env.FORGE_RENTAL_QUIZ_ENABLED;
  delete process.env.FORGE_RENTAL_QUIZ_OWNER_ID;
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

function enableGate() {
  process.env.FORGE_RENTAL_QUIZ_ENABLED = "true";
  process.env.FORGE_RENTAL_QUIZ_OWNER_ID = "owner-1";
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
}

describe("POST /api/public/rental-quiz", () => {
  it("gate OFF (default) 404s and never touches the DB", async () => {
    const response = await POST(request(goodBody));
    expect(response.status).toBe(404);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("gate ON but owner unpinned still 404s (fail-closed)", async () => {
    process.env.FORGE_RENTAL_QUIZ_ENABLED = "true";
    const response = await POST(request(goodBody));
    expect(response.status).toBe(404);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("honeypot gets a silent 200 and stores nothing", async () => {
    enableGate();
    const response = await POST(request({ ...goodBody, company: "Spam LLC" }));
    expect(response.status).toBe(200);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("invalid submission 400s before any DB call (negative control)", async () => {
    enableGate();
    const response = await POST(request({
      email: "not-an-email",
      answers: { ...goodAnswers, doors: "10000" },
    }));
    expect(response.status).toBe(400);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("valid submission calls the RPC once with pinned owner, note, IP hash", async () => {
    enableGate();
    const response = await POST(request(goodBody));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(rpcMock).toHaveBeenCalledTimes(1);
    const [fn, args] = rpcMock.mock.calls[0];
    expect(fn).toBe("rental_quiz_submit");
    expect(args.p_owner_id).toBe("owner-1");
    expect(args.p_email).toBe("landlord@example.com");
    expect(args.p_note).toContain("utm_source=facebook");
    expect(args.p_ip_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(args.p_ip_hash).not.toContain("203.0.113.7");
    // #918: limits are hardcoded in SQL, never caller parameters.
    expect(args).not.toHaveProperty("p_window_seconds");
    expect(args).not.toHaveProperty("p_max_submissions");
  });

  it("forged x-forwarded-for cannot mint a fresh rate-limit bucket", async () => {
    enableGate();
    await POST(request(goodBody, { "x-forwarded-for": "198.51.100.99" }));
    await POST(request(goodBody, { "x-forwarded-for": "198.51.100.100" }));
    expect(rpcMock.mock.calls[0][1].p_ip_hash)
      .toBe(rpcMock.mock.calls[1][1].p_ip_hash);
  });

  it("RPC rate_limited maps to 429", async () => {
    enableGate();
    rpcMock.mockResolvedValue({ data: { rate_limited: true, created: false }, error: null });
    const response = await POST(request(goodBody));
    expect(response.status).toBe(429);
  });

  it("RPC error (e.g. migration not applied) maps to 500, no success claim", async () => {
    enableGate();
    rpcMock.mockResolvedValue({ data: null, error: new Error("function missing") });
    const response = await POST(request(goodBody));
    expect(response.status).toBe(500);
  });
});
