"use client";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import { rentalReferenceDate } from "@/application/rental/rentalReferenceDate";
import { getRentalSummaryPayload } from "./rentalSummaryClient";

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
// Reports stay soft in the fetcher: it never throws for an unavailable report.
// Each consumer keeps its own semantics -- the overview treats an unavailable
// report as fatal, priorities keeps the other categories working.
export function getRentalDashboardPayloadSwrKey(date = rentalReferenceDate()) {
  return `rental:dashboard-summary:v3:${date}`;
}

export const RENTAL_DASHBOARD_PAYLOAD_SWR_KEY = getRentalDashboardPayloadSwrKey();

const DASHBOARD_PAYLOAD_TTL_MS = 30000;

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
