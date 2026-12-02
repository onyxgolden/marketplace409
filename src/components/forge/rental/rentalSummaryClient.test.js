import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRentalSummaryPayload, resetRentalSummaryClient } from "./rentalSummaryClient";
import { clearSWRCache, setCacheIdentity } from "@/hooks/swrCache";

// FR1 (P1.3): pin the Chicago reference date for the identity/date tests
// below, so a rollover can be simulated by moving it mid-flight.
const mockDateState = vi.hoisted(() => ({ date: "2026-12-02" }));
vi.mock("@/application/rental/rentalReferenceDate", () => ({
  RENTAL_TIME_ZONE: "America/Chicago",
  rentalReferenceDate: () => mockDateState.date,
}));

const RENTAL_URL = "/api/rental?surface=summary";
const REPORTS_URL = "/api/rental/reports";
const NO_DELAY = [0, 0];

function okJson(body) {
  return { ok: true, json: async () => body };
}

function rentalBody(overrides = {}) {
  return { actingUserId: "user_1", canonicalOwnerId: "owner_1", units: [], ...overrides };
}

function stubFetch(handler) {
  const fetch = vi.fn(async (url) => handler(url));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

beforeEach(() => {
  resetRentalSummaryClient();
  mockDateState.date = "2026-12-02";
  setCacheIdentity(null);
  clearSWRCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetRentalSummaryClient();
  mockDateState.date = "2026-12-02";
  setCacheIdentity(null);
  clearSWRCache();
});

describe("getRentalSummaryPayload", () => {
  it("fetches /api/rental then /api/rental/reports and returns both payloads", async () => {
    const rental = rentalBody();
    const report = { report: { summary: {} } };
    stubFetch((url) => (url === RENTAL_URL ? okJson(rental) : okJson(report)));
    const payload = await getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    expect(payload.rentalBody).toBe(rental);
    expect(payload.reports).toEqual({ available: true, report: report.report, error: "" });
  });

  it("dedups concurrent callers into one network pair", async () => {
    const fetch = stubFetch((url) => (url === RENTAL_URL ? okJson(rentalBody()) : okJson({ report: null })));
    const [first, second] = await Promise.all([
      getRentalSummaryPayload({ retryDelaysMs: NO_DELAY }),
      getRentalSummaryPayload({ retryDelaysMs: NO_DELAY }),
    ]);
    expect(first).toBe(second);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.map(([url]) => url).sort()).toEqual([REPORTS_URL, RENTAL_URL]);
  });

  it("fetches fresh again once the previous pair has settled", async () => {
    const fetch = stubFetch((url) => (url === RENTAL_URL ? okJson(rentalBody()) : okJson({ report: null })));
    await getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    await getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("retries a transient network failure and then succeeds", async () => {
    let rentalCalls = 0;
    const fetch = stubFetch((url) => {
      if (url === RENTAL_URL) {
        rentalCalls += 1;
        if (rentalCalls < 3) return Promise.reject(new TypeError("Failed to fetch"));
        return okJson(rentalBody());
      }
      return okJson({ report: null });
    });
    const payload = await getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    expect(payload.rentalBody.actingUserId).toBe("user_1");
    expect(fetch.mock.calls.filter(([url]) => url === RENTAL_URL)).toHaveLength(3);
  });

  it("gives up after three total attempts and surfaces the network error", async () => {
    const fetch = stubFetch(() => Promise.reject(new TypeError("Failed to fetch")));
    await expect(getRentalSummaryPayload({ retryDelaysMs: NO_DELAY })).rejects.toThrow("Failed to fetch");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not retry an HTTP !ok on /api/rental and throws the server's error", async () => {
    const fetch = stubFetch((url) =>
      url === RENTAL_URL ? { ok: false, json: async () => ({ error: "Workspace not found." }) } : okJson({ report: null }),
    );
    await expect(getRentalSummaryPayload({ retryDelaysMs: NO_DELAY })).rejects.toThrow("Workspace not found.");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("falls back to a default message when /api/rental !ok carries no error", async () => {
    stubFetch((url) => (url === RENTAL_URL ? { ok: false, json: async () => ({}) } : okJson({ report: null })));
    await expect(getRentalSummaryPayload({ retryDelaysMs: NO_DELAY })).rejects.toThrow(
      "Rental summary could not be loaded.",
    );
  });

  it("falls back to a default message when /api/rental !ok carries a null JSON body", async () => {
    stubFetch((url) => (url === RENTAL_URL ? { ok: false, json: async () => null } : okJson({ report: null })));
    await expect(getRentalSummaryPayload({ retryDelaysMs: NO_DELAY })).rejects.toThrow(
      "Rental summary could not be loaded.",
    );
  });

  it("handles a null JSON body without retrying", async () => {
    const fetch = stubFetch((url) =>
      url === RENTAL_URL
        ? { ok: false, json: async () => { throw new SyntaxError("Unexpected token"); } }
        : okJson({ report: null }),
    );
    await expect(getRentalSummaryPayload({ retryDelaysMs: NO_DELAY })).rejects.toThrow(
      "Rental summary could not be loaded.",
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("never throws for reports: an HTTP !ok becomes a soft unavailable result", async () => {
    const fetch = stubFetch((url) =>
      url === RENTAL_URL
        ? okJson(rentalBody())
        : { ok: false, json: async () => ({ error: "Reports service unavailable." }) },
    );
    const payload = await getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    expect(payload.reports).toEqual({ available: false, report: null, error: "Reports service unavailable." });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("never throws for a null JSON reports body: soft unavailable result, no crash", async () => {
    stubFetch((url) =>
      url === RENTAL_URL ? okJson(rentalBody()) : { ok: false, json: async () => null },
    );
    const payload = await getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    expect(payload.reports).toEqual({ available: false, report: null, error: "Rental report could not be loaded." });
  });

  it("retries a transient reports network failure, then reports available", async () => {
    let reportsCalls = 0;
    stubFetch((url) => {
      if (url === REPORTS_URL) {
        reportsCalls += 1;
        if (reportsCalls === 1) return Promise.reject(new TypeError("Failed to fetch"));
        return okJson({ report: { summary: {} } });
      }
      return okJson(rentalBody());
    });
    const payload = await getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    expect(payload.reports.available).toBe(true);
    expect(reportsCalls).toBe(2);
  });

  it("refresh:true bypasses an in-flight pair and forces a fresh fetch", async () => {
    let releaseRental;
    const gate = new Promise((resolve) => { releaseRental = resolve; });
    const fetch = stubFetch((url) => {
      if (url === RENTAL_URL) return gate.then(() => okJson(rentalBody()));
      return okJson({ report: null });
    });
    const first = getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    const second = getRentalSummaryPayload({ refresh: true, retryDelaysMs: NO_DELAY });
    releaseRental();
    await Promise.all([first, second]);
    expect(fetch.mock.calls.filter(([url]) => url === RENTAL_URL)).toHaveLength(2);
  });
});

// FR1 (P1.3) — the response is validated (identity + date) before it is
// cached or displayed, and the in-flight dedup is keyed by date + identity
// epoch: a request for a new date or identity never joins an old pair, and
// a resolution that arrives after the date/epoch moved is rejected as stale.
describe("getRentalSummaryPayload — identity and date binding", () => {
  it("rejects a response whose aggregate is for a different date than requested", async () => {
    const body = rentalBody({ financialAggregate: { referenceDate: "2026-12-01" } });
    stubFetch((url) => (url === RENTAL_URL ? okJson(body) : okJson({ report: null })));
    await expect(getRentalSummaryPayload({ retryDelaysMs: NO_DELAY })).rejects.toThrow(
      /not the requested date/,
    );
  });

  it("rejects a response missing its acting user or effective owner", async () => {
    for (const overrides of [{ actingUserId: "" }, { canonicalOwnerId: "" }, { actingUserId: undefined }]) {
      stubFetch((url) => (url === RENTAL_URL ? okJson(rentalBody(overrides)) : okJson({ report: null })));
      await expect(getRentalSummaryPayload({ retryDelaysMs: NO_DELAY })).rejects.toThrow(
        /missing its acting user or effective owner/,
      );
      resetRentalSummaryClient();
    }
  });

  it("rejects a malformed summary body and a malformed aggregate marker", async () => {
    for (const body of [null, "nope", [], rentalBody({ financialAggregate: null }), rentalBody({ financialAggregate: "nope" })]) {
      stubFetch((url) => (url === RENTAL_URL ? okJson(body) : okJson({ report: null })));
      await expect(getRentalSummaryPayload({ retryDelaysMs: NO_DELAY })).rejects.toThrow(/malformed/);
      resetRentalSummaryClient();
    }
  });

  it("a deferred old-identity request rejects as stale; the new-identity request fetches fresh and never joins the old pair", async () => {
    let releaseRental;
    const gate = new Promise((resolve) => { releaseRental = resolve; });
    const fetch = stubFetch((url) => {
      if (url === RENTAL_URL) return gate.then(() => okJson(rentalBody()));
      return okJson({ report: null });
    });
    // Request A starts under the initial identity (epoch 0) and stalls on
    // the rental fetch.
    const oldRequest = getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    // The identity switches while A is in flight: A is now stale, and a
    // new request must start its own fetch instead of joining A's pair.
    setCacheIdentity("user_2");
    const newRequest = getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    releaseRental();
    const [oldResult, newResult] = await Promise.allSettled([oldRequest, newRequest]);
    expect(oldResult.status).toBe("rejected");
    expect(oldResult.reason.message).toMatch(/identity or date change/);
    expect(newResult.status).toBe("fulfilled");
    expect(newResult.value.rentalBody.actingUserId).toBe("user_1");
    // Two rental fetches (one per identity) + one reports fetch (the new
    // request's; the stale one never reaches reports).
    expect(fetch.mock.calls.filter(([url]) => url === RENTAL_URL)).toHaveLength(2);
    expect(fetch.mock.calls.filter(([url]) => url === REPORTS_URL)).toHaveLength(1);
  });

  it("a midnight rollover while in flight rejects as stale; the next request fetches for the new date", async () => {
    let releaseRental;
    const gate = new Promise((resolve) => { releaseRental = resolve; });
    const fetch = stubFetch((url) => {
      if (url === RENTAL_URL) return gate.then(() => okJson(rentalBody()));
      return okJson({ report: null });
    });
    const beforeMidnight = getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    mockDateState.date = "2026-12-03"; // the Chicago date rolls over mid-flight
    releaseRental();
    await expect(beforeMidnight).rejects.toThrow(/identity or date change/);
    // The next request is for the new date and fetches fresh.
    const afterMidnight = await getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    expect(afterMidnight.rentalBody.actingUserId).toBe("user_1");
    expect(fetch.mock.calls.filter(([url]) => url === RENTAL_URL)).toHaveLength(2);
  });

  it("re-checks identity after the reports fetch: a switch during reports rejects the pair", async () => {
    let releaseReports;
    const reportsGate = new Promise((resolve) => { releaseReports = resolve; });
    stubFetch((url) => {
      if (url === RENTAL_URL) return okJson(rentalBody());
      return reportsGate.then(() => okJson({ report: null }));
    });
    const pending = getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    // The rental half already resolved; the identity switches while the
    // reports half is still in flight.
    setCacheIdentity("user_2");
    releaseReports();
    await expect(pending).rejects.toThrow(/identity or date change/);
  });
});
