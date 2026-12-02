"use client";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import { invalidatePrefix } from "@/hooks/swrCache";
import { rentalReferenceDate } from "@/application/rental/rentalReferenceDate";
import { getRentalSummaryPayload, resetRentalSummaryClient } from "./rentalSummaryClient";

// Shared SWR key for the rental dashboard payload (/api/rental?surface=summary + /api/rental/reports).
// RentalOverviewPanel and the Today's Priorities session both consume it, so a full
// page reload hydrates both from the localStorage disk cache instantly and they
// revalidate in the background -- no more "Loading..." flash on the dashboard.
//
// Slice 1: the `:v2` suffix versions the key because the cached value changed
// shape — v1 held the monolithic /api/rental body, v2 holds the Summary
// projection body. An old full-payload disk entry must never satisfy a
// projection key, so the projection gets its own key.
//
// Slice 2B: the `:v3` key versions the aggregate contract — v3 entries hold
// either the legacy raw projection or the v1 aggregate payload (the consumer
// selects the path by the payload's own financialAggregate marker, never by
// the key), and a v2 raw entry can never hydrate as an aggregate because it
// lives under a different key. The key carries the Chicago reference date:
// the aggregate is a snapshot for that date, so a new day is a new key and
// a stale-date entry can never hydrate. Acting-user / effective-owner
// isolation comes from the SWR identity namespace (SWRIdentityBridge sets
// the identity from the session; disk entries are namespaced per identity
// and unreachable after a switch, wiped on sign-out).
//
// FR1 (P1.3): the key is computed from the CURRENT date on every call —
// there is deliberately no module-level exported constant holding "today's"
// key. A module-time constant freezes the date at import and goes stale at
// midnight (the old key would keep hydrating yesterday's snapshot); callers
// that need the key call getRentalDashboardPayloadSwrKey() at use time.
// The hook reads under the same helper, so the rendered key and the
// fetched date always agree.
export function getRentalDashboardPayloadSwrKey(date = rentalReferenceDate()) {
  return `rental:dashboard-summary:v3:${date}`;
}

const DASHBOARD_PAYLOAD_TTL_MS = 30000;

// The key prefix covering every date's dashboard entry. Invalidation is by
// prefix (not today's key): a mutation must drop yesterday's cached entry
// too, so a date rollover can never resurrect a pre-mutation snapshot.
export const RENTAL_DASHBOARD_PAYLOAD_SWR_KEY_PREFIX = "rental:dashboard-summary:v3:";

// Drop every cached dashboard entry (all dates) and the shared in-flight
// pair, so the next read refetches from the server. Call after any
// confirmed Summary-input mutation (see the audit below).
//
// Mutation-invalidation audit (FR1 P1.3) — callers that invalidate:
//   - ManualFinancialEventForm (manual event posted/edited) — a confirmed
//     write to financial_events, the Summary's largest input.
//   - PropertyFinancialSetupPanel save — setup cash feeds investmentCents.
//   - RentecFinancialHistoryImportPanel approval with completed rows —
//     bulk import into financial_events.
//   - BatchExpenseForm success with created rows > 0 — batch writes.
//   - PropertyLedgerPage / BankLedgerPage delete + contractor-payment +
//     correct-payment handlers — confirmed financial-event writes.
//   Deliberately NOT invalidated here (no Summary effect, documented):
//   - Cleared-flag toggles — the Summary builders never read `cleared`.
//   - Fund transfers (/api/rental/transfers) — the create_fund_transfer
//     RPC moves bank-account legs, not Summary financial events.
//   Backstop for anything the audit missed: the 30s TTL plus background
//   revalidation bounds staleness, and the rollback path (server returns
//   legacy after an aggregate) is distinguished by the payload's own
//   financialAggregate marker, never by the key.
export function invalidateRentalDashboardPayload() {
  invalidatePrefix(RENTAL_DASHBOARD_PAYLOAD_SWR_KEY_PREFIX);
  resetRentalSummaryClient();
}

// Reports stay soft in the fetcher: it never throws for an unavailable report.
// Each consumer keeps its own semantics -- the overview treats an unavailable
// report as fatal, priorities keeps the other categories working and marks report-dependent steps unavailable.
function fetchDashboardPayload() {
  return getRentalSummaryPayload();
}

/**
 * useRentalDashboardPayload({ disabled })
 *
 * Shared stale-while-revalidate binding for the dashboard payload. Pass
 * { disabled: true } when the caller already has server-provided data (the
 * overview's initialData path) -- the hook then never fetches.
 */
export function useRentalDashboardPayload({ disabled = false } = {}) {
  return useStaleWhileRevalidate(
    disabled ? null : getRentalDashboardPayloadSwrKey(),
    fetchDashboardPayload,
    { ttlMs: DASHBOARD_PAYLOAD_TTL_MS },
  );
}

export default useRentalDashboardPayload;
