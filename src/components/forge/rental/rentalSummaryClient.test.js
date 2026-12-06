import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRentalSummaryPayload, resetRentalSummaryClient } from "./rentalSummaryClient";
import {
  clearSWRCache,
  getEffectiveOwnerId,
  invalidatePrefix,
  setCacheIdentity,
} from "@/hooks/swrCache";
import { RENTAL_DASHBOARD_PAYLOAD_SWR_KEY_PREFIX } from "./rentalDashboardPayloadKey";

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

// The reports endpoint returns the same provenance as the summary (FR2
// P1.3): the client validates the two halves agree. A reports body
// without provenance is rejected, never trusted.
function reportsBody(overrides = {}) {
  return { report: null, actingUserId: "user_1", canonicalOwnerId: "owner_1", ...overrides };
}

function stubFetch(handler) {
  const fetch = vi.fn(async (url) => handler(url));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

beforeEach(() => {
  resetRentalSummaryClient();
  mockDateState.date = "2026-12-02";
  // FR2 (P1.3): the client validates the response's acting user against
  // the trusted actor, so the test session signs in as the stub's user.
  // (The delayed-bridge test below overrides this back to null.)
  clearSWRCache();
  setCacheIdentity("user_1");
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
    const report = reportsBody({ report: { summary: {} } });
    stubFetch((url) => (url === RENTAL_URL ? okJson(rental) : okJson(report)));
    const payload = await getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    expect(payload.rentalBody).toBe(rental);
    expect(payload.reports).toEqual({
      available: true, report: report.report, actingUserId: "user_1", canonicalOwnerId: "owner_1", error: "",
    });
  });

  it("dedups concurrent callers into one network pair", async () => {
    const fetch = stubFetch((url) => (url === RENTAL_URL ? okJson(rentalBody()) : okJson(reportsBody())));
    const [first, second] = await Promise.all([
      getRentalSummaryPayload({ retryDelaysMs: NO_DELAY }),
      getRentalSummaryPayload({ retryDelaysMs: NO_DELAY }),
    ]);
    expect(first).toBe(second);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.map(([url]) => url).sort()).toEqual([REPORTS_URL, RENTAL_URL]);
  });

  it("fetches fresh again once the previous pair has settled", async () => {
    const fetch = stubFetch((url) => (url === RENTAL_URL ? okJson(rentalBody()) : okJson(reportsBody())));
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
      return okJson(reportsBody());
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
    expect(payload.reports).toEqual({
      available: false, report: null, actingUserId: null, canonicalOwnerId: null,
      error: "Reports service unavailable.",
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("never throws for a null JSON reports body: soft unavailable result, no crash", async () => {
    stubFetch((url) =>
      url === RENTAL_URL ? okJson(rentalBody()) : { ok: false, json: async () => null },
    );
    const payload = await getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    expect(payload.reports).toEqual({
      available: false, report: null, actingUserId: null, canonicalOwnerId: null,
      error: "Rental report could not be loaded.",
    });
  });

  it("retries a transient reports network failure, then reports available", async () => {
    let reportsCalls = 0;
    stubFetch((url) => {
      if (url === REPORTS_URL) {
        reportsCalls += 1;
        if (reportsCalls === 1) return Promise.reject(new TypeError("Failed to fetch"));
        return okJson(reportsBody({ report: { summary: {} } }));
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
      return okJson(reportsBody());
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
    let rentalCalls = 0;
    const fetch = stubFetch((url) => {
      if (url === RENTAL_URL) {
        rentalCalls += 1;
        // The first (stale) fetch returns the old actor's body; the
        // second (fresh) fetch returns the new actor's body — as the
        // server would for the new session.
        const body = rentalCalls === 1 ? rentalBody() : rentalBody({ actingUserId: "user_2" });
        return gate.then(() => okJson(body));
      }
      return okJson(reportsBody({ actingUserId: "user_2" }));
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
    expect(oldResult.reason.code).toBe("rental-summary-identity-mismatch");
    expect(oldResult.reason.message).toMatch(/not the signed-in user/);
    expect(newResult.status).toBe("fulfilled");
    expect(newResult.value.rentalBody.actingUserId).toBe("user_2");
    // Two rental fetches (one per identity) + one reports fetch (the new
    // request's; the stale one never reaches reports — it fails the actor
    // equality check first).
    expect(fetch.mock.calls.filter(([url]) => url === RENTAL_URL)).toHaveLength(2);
    expect(fetch.mock.calls.filter(([url]) => url === REPORTS_URL)).toHaveLength(1);
  });

  it("a midnight rollover while in flight rejects as stale; the next request fetches for the new date", async () => {
    let releaseRental;
    const gate = new Promise((resolve) => { releaseRental = resolve; });
    const fetch = stubFetch((url) => {
      if (url === RENTAL_URL) return gate.then(() => okJson(rentalBody()));
      return okJson(reportsBody());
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
    let releaseRental;
    const rentalGate = new Promise((resolve) => { releaseRental = resolve; });
    let releaseReports;
    const reportsGate = new Promise((resolve) => { releaseReports = resolve; });
    stubFetch((url) => {
      if (url === RENTAL_URL) return rentalGate.then(() => okJson(rentalBody()));
      return reportsGate.then(() => okJson(reportsBody()));
    });
    const pending = getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    // Let the rental half resolve (and validate) before switching: the
    // gate release + a macrotask tick flush the rental validation and
    // start the reports fetch. (Without the tick the switch lands before
    // the rental validation runs, and the actor-equality check — not the
    // post-reports re-check — rejects the pair, which the actor tests
    // below already prove.)
    releaseRental();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The rental half resolved; the identity switches while the reports
    // half is still in flight.
    setCacheIdentity("user_2");
    releaseReports();
    await expect(pending).rejects.toThrow(/identity or date change/);
  });
});

// FR2 (P1.3) — the trusted actor and the effective owner are bound to the
// cache/dedup/response by EQUALITY, not presence: a mismatched actor or a
// same-actor owner change fails closed, the reports half carries
// provenance that must match the summary, and a mutation that invalidates
// the SWR cache retires the client's own in-flight pair through the
// shared invalidation generation.
describe("getRentalSummaryPayload — effective-owner and mutation generation", () => {
  it("rejects a response for a different nonempty actor, without retrying", async () => {
    const fetch = stubFetch((url) =>
      url === RENTAL_URL ? okJson(rentalBody({ actingUserId: "user_2" })) : okJson(reportsBody()),
    );
    await expect(getRentalSummaryPayload({ retryDelaysMs: NO_DELAY })).rejects.toMatchObject({
      code: "rental-summary-identity-mismatch",
    });
    await expect(getRentalSummaryPayload({ retryDelaysMs: NO_DELAY })).rejects.toThrow(/not the signed-in user/);
    // One rental fetch per attempt: the mismatch is a validation failure,
    // never retried as a network error.
    expect(fetch.mock.calls.filter(([url]) => url === RENTAL_URL)).toHaveLength(2);
    expect(fetch.mock.calls.filter(([url]) => url === REPORTS_URL)).toHaveLength(0);
  });

  it("rejects when the identity bridge has not established a trusted actor yet (delayed bridge)", async () => {
    // The bridge has not set an identity: no response is trusted, even
    // one for the user who will sign in a moment later.
    setCacheIdentity(null);
    stubFetch((url) => (url === RENTAL_URL ? okJson(rentalBody()) : okJson(reportsBody())));
    await expect(getRentalSummaryPayload({ retryDelaysMs: NO_DELAY })).rejects.toMatchObject({
      code: "rental-summary-identity-mismatch",
    });
    // Once the bridge sets the actor, the same response is accepted.
    setCacheIdentity("user_1");
    const payload = await getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    expect(payload.rentalBody.actingUserId).toBe("user_1");
  });

  it("rejects after revocation: a signed-out session trusts no response", async () => {
    stubFetch((url) => (url === RENTAL_URL ? okJson(rentalBody()) : okJson(reportsBody())));
    const payload = await getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    expect(payload.rentalBody.actingUserId).toBe("user_1");
    // The session ends (sign-out / revocation): the identity clears and
    // the old scope is gone. A response for the old user must not display.
    setCacheIdentity(null);
    await expect(getRentalSummaryPayload({ retryDelaysMs: NO_DELAY })).rejects.toMatchObject({
      code: "rental-summary-identity-mismatch",
    });
  });

  it("same-actor owner change fails closed, invalidates the old scope, and re-establishes on a fresh fetch", async () => {
    let rentalCalls = 0;
    stubFetch((url) => {
      if (url === RENTAL_URL) {
        rentalCalls += 1;
        // Fetch 1 establishes owner_1; fetch 2 is the same actor under a
        // new workspace (owner_2); fetch 3 is the fresh fetch under owner_2.
        const owner = rentalCalls === 1 ? "owner_1" : "owner_2";
        return okJson(rentalBody({ canonicalOwnerId: owner }));
      }
      const owner = rentalCalls === 1 ? "owner_1" : "owner_2";
      return okJson(reportsBody({ canonicalOwnerId: owner }));
    });
    const first = await getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    expect(first.rentalBody.canonicalOwnerId).toBe("owner_1");
    expect(getEffectiveOwnerId()).toBe("owner_1");
    // The owner changes under the same actor: the detecting response is
    // rejected, never committed, and the scope moves to the new owner.
    await expect(getRentalSummaryPayload({ retryDelaysMs: NO_DELAY })).rejects.toMatchObject({
      code: "rental-summary-owner-changed",
    });
    expect(getEffectiveOwnerId()).toBe("owner_2");
    // A fresh fetch under the new owner succeeds and establishes it.
    const third = await getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    expect(third.rentalBody.canonicalOwnerId).toBe("owner_2");
    expect(getEffectiveOwnerId()).toBe("owner_2");
  });

  it("rejects a reports half for a different owner than the summary", async () => {
    stubFetch((url) =>
      url === RENTAL_URL
        ? okJson(rentalBody())
        : okJson(reportsBody({ canonicalOwnerId: "owner_2" })),
    );
    await expect(getRentalSummaryPayload({ retryDelaysMs: NO_DELAY })).rejects.toMatchObject({
      code: "rental-summary-identity-mismatch",
    });
  });

  it("rejects a reports half for a different actor than the summary", async () => {
    stubFetch((url) =>
      url === RENTAL_URL
        ? okJson(rentalBody())
        : okJson(reportsBody({ actingUserId: "user_2" })),
    );
    await expect(getRentalSummaryPayload({ retryDelaysMs: NO_DELAY })).rejects.toThrow(
      /not the summary's/,
    );
  });

  it("rejects a reports half with no provenance (fail closed, never assume it matches)", async () => {
    stubFetch((url) => (url === RENTAL_URL ? okJson(rentalBody()) : okJson({ report: { summary: {} } })));
    await expect(getRentalSummaryPayload({ retryDelaysMs: NO_DELAY })).rejects.toThrow(
      /missing its acting user or effective owner/,
    );
  });

  it("mutation race: a deferred old summary cannot populate the cache after a confirmed mutation", async () => {
    let releaseOld;
    const oldGate = new Promise((resolve) => { releaseOld = resolve; });
    let rentalCalls = 0;
    const fetch = stubFetch((url) => {
      if (url === RENTAL_URL) {
        rentalCalls += 1;
        // The pre-mutation fetch stalls; the post-mutation fetch resolves
        // immediately with new data.
        if (rentalCalls === 1) return oldGate.then(() => okJson(rentalBody({ marker: "old" })));
        return okJson(rentalBody({ marker: "new" }));
      }
      return okJson(reportsBody());
    });
    // The old pair starts before the mutation and stalls on the rental fetch.
    const oldRequest = getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    // A mutation confirms and invalidates the SWR cache (the SWR-only
    // path a direct invalidatePrefix takes): the channel generation moves.
    invalidatePrefix(RENTAL_DASHBOARD_PAYLOAD_SWR_KEY_PREFIX);
    // The new fetch must NOT join the old pre-mutation promise: it starts
    // its own fetch under the new generation and resolves with new data.
    const newRequest = getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    const newPayload = await newRequest;
    expect(newPayload.rentalBody.marker).toBe("new");
    // The old completion arrives late: it is rejected as stale, never
    // committed under the new generation.
    releaseOld();
    await expect(oldRequest).rejects.toMatchObject({ code: "rental-summary-stale" });
    expect(fetch.mock.calls.filter(([url]) => url === RENTAL_URL)).toHaveLength(2);
  });

  it("refresh after a mutation fetches fresh and never joins the pre-mutation pair", async () => {
    let releaseOld;
    const oldGate = new Promise((resolve) => { releaseOld = resolve; });
    let rentalCalls = 0;
    const fetch = stubFetch((url) => {
      if (url === RENTAL_URL) {
        rentalCalls += 1;
        if (rentalCalls === 1) return oldGate.then(() => okJson(rentalBody({ marker: "old" })));
        return okJson(rentalBody({ marker: "new" }));
      }
      return okJson(reportsBody());
    });
    const oldRequest = getRentalSummaryPayload({ retryDelaysMs: NO_DELAY });
    invalidatePrefix(RENTAL_DASHBOARD_PAYLOAD_SWR_KEY_PREFIX);
    // The priorities "Next"/"Retry" path: refresh bypasses the in-flight
    // pair AND the new generation means it can never join the old one.
    const refreshed = await getRentalSummaryPayload({ refresh: true, retryDelaysMs: NO_DELAY });
    expect(refreshed.rentalBody.marker).toBe("new");
    releaseOld();
    await expect(oldRequest).rejects.toMatchObject({ code: "rental-summary-stale" });
    expect(fetch.mock.calls.filter(([url]) => url === RENTAL_URL)).toHaveLength(2);
  });
});
