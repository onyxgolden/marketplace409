// Shared live-data client for the Rental dashboard surface.
//
// RentalOverviewPanel and RentalTodaysPrioritiesPanel (via useTodaysPrioritiesSession)
// both need the same two payloads (/api/rental and /api/rental/reports). They used to fetch
// them independently, so a transient network blip could fail one panel while the other's
// identical request succeeded -- exactly the "Failed to fetch" Jason saw on Today's Priorities
// while the dashboard cards above it rendered fine.
//
// This module fixes that two ways:
//   1. In-flight dedup: concurrent callers share a single network pair. The overview and the
//      priorities panel mount together, so they now issue ONE /api/rental + ONE /api/rental/reports.
//   2. Retry on network-level failures only: a rejected fetch (TypeError "Failed to fetch") or a
//      body that won't parse as JSON is retried with a short backoff. An HTTP !ok is the server's
//      definitive answer and is never retried.
//
// FR1 (P1.3): the dedup is keyed by the requested Chicago reference date AND
// the SWR identity epoch — never a single module-global promise. A request
// for a new date (midnight rollover) or a new identity (account switch)
// never joins an old in-flight pair: it starts its own fetch, and a
// resolution that arrives after the date/epoch moved is rejected as stale
// instead of being handed to the new caller. The response is validated
// (identity + date) before it is cached or displayed, so no persistent
// stale financial data is ever accepted as current.

import { rentalReferenceDate } from "@/application/rental/rentalReferenceDate";
import { getIdentityEpoch } from "@/hooks/swrCache";
//
// Endpoint contract (unchanged from the two previous call sites, except the
// rental read is now the Slice-1 Summary projection, not the monolith):
//   - /api/rental?surface=summary is a hard requirement: !ok throws
//     Error(body.error || "Rental summary could not be loaded."). The body
//     carries exactly the fields buildRentalDashboardSummary reads, plus
//     actingUserId/canonicalOwnerId for the priorities session — no
//     collectionSummary (nothing reads it) and no unrelated section rows.
//   - /api/rental/reports is soft: it never throws. Failure is reported as
//     { available: false, report: null, error } so callers keep their existing semantics -- the
//     overview treats an unavailable report as fatal, the priorities hook keeps the other
//     categories working and marks report-dependent steps unavailable.

const RENTAL_SUMMARY_URL = "/api/rental?surface=summary";
const RENTAL_REPORTS_URL = "/api/rental/reports";

// Two backoff steps => three total attempts per endpoint, under a second of added latency
// in the worst transient case.
const DEFAULT_RETRY_DELAYS_MS = [250, 750];

let inflightPayloads = new Map(); // key `${date}|${identityEpoch}` -> Promise

function dedupKey(date, epoch) {
  return `${date}|${epoch}`;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Fetches one endpoint and parses its JSON body, retrying network-level failures only.
// A rejected fetch (e.g. TypeError "Failed to fetch") or a 2xx body that won't parse as JSON
// is retried; an HTTP !ok response is returned as-is -- the server gave a definitive answer.
async function fetchJsonWithNetworkRetry(url, delaysMs) {
  let attempt = 0;
  for (;;) {
    try {
      const response = await fetch(url);
      if (!response.ok) {
        // Definitive server answer: parse the error body if we can, never retry.
        // A literal `null` (or other non-object) JSON body parses fine, so the
        // .catch fallback never applies -- normalize it here instead of letting
        // callers crash on `.error` of null and mask the default message.
        const parsed = await response.json().catch(() => ({}));
        const body = parsed && typeof parsed === "object" ? parsed : {};
        return { response, body };
      }
      const body = await response.json();
      return { response, body };
    } catch (error) {
      if (attempt >= delaysMs.length) throw error;
      await delay(delaysMs[attempt]);
      attempt += 1;
    }
  }
}

// Validates the summary response BEFORE it is cached or displayed:
// the payload must belong to a signed-in acting user and the effective
// owner, and an aggregate payload must be for the date that was requested.
// A response that arrives after a date rollover or an identity switch is
// stale — reject it so the caller refetches fresh instead of displaying
// another identity's (or yesterday's) numbers. The reports half stays
// soft (its failure is reported, never thrown), but a summary validation
// failure rejects the whole pair — an unavailable report must never mask
// a bad summary, and a bad summary must never ride along with a good
// report.
function validateRentalSummaryResponse(rentalBody, date, epoch) {
  if (rentalBody === null || typeof rentalBody !== "object" || Array.isArray(rentalBody)) {
    throw new Error("Rental summary response is malformed.");
  }
  if (typeof rentalBody.actingUserId !== "string" || rentalBody.actingUserId.length === 0
    || typeof rentalBody.canonicalOwnerId !== "string" || rentalBody.canonicalOwnerId.length === 0) {
    throw new Error("Rental summary response is missing its acting user or effective owner.");
  }
  if (Object.hasOwn(rentalBody, "financialAggregate")) {
    const aggregate = rentalBody.financialAggregate;
    if (aggregate === null || typeof aggregate !== "object" || Array.isArray(aggregate)) {
      throw new Error("Rental summary aggregate is malformed.");
    }
    if (aggregate.referenceDate !== date) {
      throw new Error(`Rental summary aggregate is for ${aggregate.referenceDate}, not the requested date ${date}.`);
    }
  }
  if (getIdentityEpoch() !== epoch || rentalReferenceDate() !== date) {
    throw new Error("Rental summary response arrived after an identity or date change; refetch it.");
  }
}

async function loadRentalSummaryPayload(retryDelaysMs, date, epoch) {
  const { response: rentalResponse, body: rentalBody } = await fetchJsonWithNetworkRetry(RENTAL_SUMMARY_URL, retryDelaysMs);
  if (!rentalResponse.ok) throw new Error(rentalBody.error || "Rental summary could not be loaded.");
  validateRentalSummaryResponse(rentalBody, date, epoch);

  // Reports stays soft, exactly as the priorities hook treated it before: only the two
  // report-dependent needs-attention categories need it, so its failure must not fail the
  // whole payload -- the caller decides what an unavailable report means.
  const reports = await fetchJsonWithNetworkRetry(RENTAL_REPORTS_URL, retryDelaysMs)
    .then(({ response, body }) => {
      if (!response.ok) throw new Error(body.error || "Rental report could not be loaded.");
      return { available: true, report: body.report, error: "" };
    })
    .catch((reason) => ({ available: false, report: null, error: reason?.message || "Rental report could not be loaded." }));

  // Re-check after the reports fetch: the identity/date may have moved
  // while the second request was in flight, and the pair must not resolve
  // with a summary that is stale for the caller who will display it.
  if (getIdentityEpoch() !== epoch || rentalReferenceDate() !== date) {
    throw new Error("Rental summary response arrived after an identity or date change; refetch it.");
  }
  return { rentalBody, reports };
}

// Returns { rentalBody, reports: { available, report, error } }.
//
// Concurrent callers for the SAME date and identity share the in-flight
// network pair; a caller for a different date or identity starts its own
// fetch and never joins the old pair. The entry is cleared on settle so
// the next call fetches fresh. Pass { refresh: true } to bypass a shared
// in-flight pair and force a fresh fetch (used by the priorities
// "Next"/"Retry" paths, which must always evaluate against current
// authoritative state). retryDelaysMs is configurable for tests.
export function getRentalSummaryPayload({ refresh = false, retryDelaysMs = DEFAULT_RETRY_DELAYS_MS } = {}) {
  const date = rentalReferenceDate();
  const epoch = getIdentityEpoch();
  const key = dedupKey(date, epoch);
  if (!refresh && inflightPayloads.has(key)) return inflightPayloads.get(key);
  const pending = loadRentalSummaryPayload(retryDelaysMs, date, epoch);
  const tracked = pending.finally(() => {
    if (inflightPayloads.get(key) === tracked) inflightPayloads.delete(key);
  });
  if (!refresh) inflightPayloads.set(key, tracked);
  return tracked;
}

// Test-only escape hatch: drops the in-flight entries so tests never share network state.
export function resetRentalSummaryClient() {
  inflightPayloads.clear();
}
