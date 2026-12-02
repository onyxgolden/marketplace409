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
// FR2 (P1.3): the dedup is keyed by the requested Chicago reference date,
// the SWR identity epoch, AND the dashboard invalidation-channel
// generation — never a single module-global promise. A request for a new
// date (midnight rollover), a new identity (account switch), or a new
// generation (a mutation invalidated the SWR cache) never joins an old
// in-flight pair: it starts its own fetch, and a resolution that arrives
// after the date/epoch/generation moved is rejected as stale instead of
// being handed to the new caller. The response is validated (trusted
// actor + effective owner equality, not just presence) before it is
// cached or displayed, so no persistent stale financial data is ever
// accepted as current. The effective owner is bound to the cache on the
// first validated response and re-validated on every one after: a
// same-actor owner change (workspace switch, revoked membership) fails
// closed, invalidates the old scope's cache, and is re-established by a
// fresh fetch — never by committing the detecting response.

import { rentalReferenceDate } from "@/application/rental/rentalReferenceDate";
import {
  getCacheIdentity,
  getChannelGeneration,
  getEffectiveOwnerId,
  getIdentityEpoch,
  setEffectiveOwnerId,
} from "@/hooks/swrCache";
import { RENTAL_DASHBOARD_PAYLOAD_SWR_KEY_PREFIX } from "./rentalDashboardPayloadKey";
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

let inflightPayloads = new Map(); // key `${date}|${identityEpoch}|${invalidationGeneration}` -> Promise

function dedupKey(date, epoch, generation) {
  return `${date}|${epoch}|${generation}`;
}

function scopeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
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
// the payload must belong to the SIGNED-IN acting user and the
// ESTABLISHED effective owner — equality, not just presence — and an
// aggregate payload must be for the date that was requested. A response
// that arrives after a date rollover or an identity switch is stale —
// reject it so the caller refetches fresh instead of displaying
// another identity's (or yesterday's) numbers.
//
// Actor: the trusted actor is the SWR identity (set by SWRIdentityBridge
// from the session). A response for any other actor — or for no actor
// because the bridge has not set one yet — is rejected, never trusted.
//
// Owner: the server is the authority for the effective owner (it resolves
// it per request from the session + workspace membership). The first
// validated response ESTABLISHES the scope; every later response must
// match it. A mismatch means the owner changed under the same actor
// (workspace switch, revoked membership): the scope is updated and the
// old scope's cache invalidated (setEffectiveOwnerId does that), and
// THIS response is still rejected — the new scope is established by a
// fresh fetch, never by committing the response that detected the change.
// The reports half stays soft (its failure is reported, never thrown),
// but a summary validation failure rejects the whole pair — an
// unavailable report must never mask a bad summary, and a bad summary
// must never ride along with a good report.
function validateRentalSummaryResponse(rentalBody, date, epoch) {
  if (rentalBody === null || typeof rentalBody !== "object" || Array.isArray(rentalBody)) {
    throw new Error("Rental summary response is malformed.");
  }
  if (typeof rentalBody.actingUserId !== "string" || rentalBody.actingUserId.length === 0
    || typeof rentalBody.canonicalOwnerId !== "string" || rentalBody.canonicalOwnerId.length === 0) {
    throw scopeError("rental-summary-identity-mismatch", "Rental summary response is missing its acting user or effective owner.");
  }
  const trustedActor = getCacheIdentity();
  if (trustedActor == null || rentalBody.actingUserId !== trustedActor) {
    throw scopeError(
      "rental-summary-identity-mismatch",
      `Rental summary response is for acting user ${rentalBody.actingUserId}, not the signed-in user ${trustedActor ?? "unknown"}.`,
    );
  }
  const establishedOwner = getEffectiveOwnerId();
  if (establishedOwner == null) {
    setEffectiveOwnerId(rentalBody.canonicalOwnerId);
  } else if (establishedOwner !== rentalBody.canonicalOwnerId) {
    // Fail closed AND invalidate: the scope moves to the new owner (the
    // server is authoritative), the old owner's cache is dropped, and
    // this response is rejected so the new scope is proven by a fresh fetch.
    setEffectiveOwnerId(rentalBody.canonicalOwnerId);
    throw scopeError(
      "rental-summary-owner-changed",
      `Rental summary effective owner changed from ${establishedOwner} to ${rentalBody.canonicalOwnerId}; the cached scope was invalidated, refetch under the new owner.`,
    );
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

// Validates the reports half's provenance against the summary it rode
// with: both endpoints resolve the same session, so their actor + owner
// must agree. A reports body without provenance (or for a different
// actor/owner) is rejected — the pair must never mix owner scopes, even
// though reports stay soft when UNAVAILABLE (no data to leak, no
// provenance to check).
function validateRentalReportsResponse(reports, rentalBody) {
  if (!reports.available) return;
  if (typeof reports.actingUserId !== "string" || reports.actingUserId.length === 0
    || typeof reports.canonicalOwnerId !== "string" || reports.canonicalOwnerId.length === 0) {
    throw scopeError("rental-summary-identity-mismatch", "Rental reports response is missing its acting user or effective owner.");
  }
  if (reports.actingUserId !== rentalBody.actingUserId || reports.canonicalOwnerId !== rentalBody.canonicalOwnerId) {
    throw scopeError(
      "rental-summary-identity-mismatch",
      `Rental reports response is for ${reports.actingUserId}/${reports.canonicalOwnerId}, not the summary's ${rentalBody.actingUserId}/${rentalBody.canonicalOwnerId}.`,
    );
  }
}

async function loadRentalSummaryPayload(retryDelaysMs, date, epoch, generation) {
  const { response: rentalResponse, body: rentalBody } = await fetchJsonWithNetworkRetry(RENTAL_SUMMARY_URL, retryDelaysMs);
  if (!rentalResponse.ok) throw new Error(rentalBody.error || "Rental summary could not be loaded.");
  validateRentalSummaryResponse(rentalBody, date, epoch);

  // Reports stays soft, exactly as the priorities hook treated it before: only the two
  // report-dependent needs-attention categories need it, so its failure must not fail the
  // whole payload -- the caller decides what an unavailable report means.
  // FR2 (P1.3): the reports provenance (actingUserId/canonicalOwnerId the
  // route returns) is preserved here, not discarded — the pair is validated
  // against it below, so the two halves can never mix owner scopes.
  const reports = await fetchJsonWithNetworkRetry(RENTAL_REPORTS_URL, retryDelaysMs)
    .then(({ response, body }) => {
      if (!response.ok) throw new Error(body.error || "Rental report could not be loaded.");
      return {
        available: true,
        report: body.report,
        actingUserId: typeof body?.actingUserId === "string" ? body.actingUserId : null,
        canonicalOwnerId: typeof body?.canonicalOwnerId === "string" ? body.canonicalOwnerId : null,
        error: "",
      };
    })
    .catch((reason) => ({
      available: false, report: null, actingUserId: null, canonicalOwnerId: null,
      error: reason?.message || "Rental report could not be loaded.",
    }));

  // Re-check after the reports fetch: the identity/date may have moved
  // while the second request was in flight, and the pair must not resolve
  // with a summary that is stale for the caller who will display it.
  if (getIdentityEpoch() !== epoch || rentalReferenceDate() !== date) {
    throw new Error("Rental summary response arrived after an identity or date change; refetch it.");
  }
  // The reports half must carry the same actor + owner as the summary.
  validateRentalReportsResponse(reports, rentalBody);
  // FR2 (P1.3): shared mutation generation — a mutation that invalidated
  // the SWR cache while this pair was in flight retires it. The data may
  // be pre-mutation even though the date/epoch still match (the SWR layer
  // already dropped its own chain; this is the client's own barrier, so a
  // direct caller — not just the SWR hook — can never commit it either).
  // Never retried: the caller refetches fresh under the new generation.
  if (getChannelGeneration(RENTAL_DASHBOARD_PAYLOAD_SWR_KEY_PREFIX) !== generation) {
    throw scopeError(
      "rental-summary-stale",
      "Rental summary fetch was superseded by a cache invalidation; refetch it.",
    );
  }
  return { rentalBody, reports };
}

// Returns { rentalBody, reports: { available, report, actingUserId, canonicalOwnerId, error } }.
//
// Concurrent callers for the SAME date, identity, and invalidation
// generation share the in-flight network pair; a caller for a different
// date, identity, or generation starts its own fetch and never joins the
// old pair. The entry is cleared on settle so the next call fetches fresh.
// Pass { refresh: true } to bypass a shared in-flight pair and force a
// fresh fetch (used by the priorities "Next"/"Retry" paths, which must
// always evaluate against current authoritative state). retryDelaysMs is
// configurable for tests.
//
// The generation is the shared mutation authority with the SWR layer
// (swrCache.getChannelGeneration for the dashboard prefix): every
// invalidate()/invalidatePrefix()/patchCacheEntry() for the dashboard key
// advances it, so a post-mutation fetch can never join a pre-mutation
// pair — and a pre-mutation pair that resolves late is rejected, never
// committed under the new generation.
export function getRentalSummaryPayload({ refresh = false, retryDelaysMs = DEFAULT_RETRY_DELAYS_MS } = {}) {
  const date = rentalReferenceDate();
  const epoch = getIdentityEpoch();
  const generation = getChannelGeneration(RENTAL_DASHBOARD_PAYLOAD_SWR_KEY_PREFIX);
  const key = dedupKey(date, epoch, generation);
  if (!refresh && inflightPayloads.has(key)) return inflightPayloads.get(key);
  const pending = loadRentalSummaryPayload(retryDelaysMs, date, epoch, generation);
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
