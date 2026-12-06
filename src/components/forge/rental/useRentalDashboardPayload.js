"use client";
import { useEffect, useRef, useState } from "react";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import { invalidatePrefix } from "@/hooks/swrCache";
import { getRentalSummaryPayload, resetRentalSummaryClient } from "./rentalSummaryClient";

// The SWR key lives in ./rentalDashboardPayloadKey (shared with the fetch
// client, which needs the prefix as its mutation-invalidation channel).
// Re-exported here so existing importers keep working unchanged.
import { getRentalDashboardPayloadSwrKey, RENTAL_DASHBOARD_PAYLOAD_SWR_KEY_PREFIX } from "./rentalDashboardPayloadKey";

export { RENTAL_DASHBOARD_PAYLOAD_SWR_KEY_PREFIX, getRentalDashboardPayloadSwrKey };

const DASHBOARD_PAYLOAD_TTL_MS = 30000;

// How often a mounted hook re-checks the Chicago reference date. The key
// is computed on render, so a dashboard left open across midnight would
// otherwise keep yesterday's key (and yesterday's snapshot) until some
// unrelated re-render. A 60 s interval is cheap (one pure date call, no
// network) and notices the rollover within a minute; the fetch itself is
// deduped, so the tick never causes a duplicate request. FR2 (P1.3):
// mounted midnight rollover is proven by the lifecycle test, not just by
// a direct client call.
const DATE_ROLLOVER_CHECK_MS = 60000;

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
//
// Rollback cache behavior — explicit (FR2 P1.3). The server rollback switch
// (FORGE_RENTAL_SUMMARY_AGGREGATES flipped off) is a server config change:
// the server does NOT signal it, so a cached aggregate entry is NOT
// auto-invalidated on rollback. The staleness is bounded: the entry is
// served until the 30s TTL expires or the next revalidation/refresh, and
// the refetch then returns the legacy payload under the SAME key — the
// consumer (buildRentalDashboardSummary) selects the path by the payload's
// own financialAggregate marker (key presence), never by the key, so a
// legacy payload after an aggregate payload renders legacy, never a stale
// aggregate and never zeros. Any confirmed mutation also picks the
// rollback up immediately (invalidate + refresh refetches authoritative
// state). The lifecycle test proves the invalidate-then-refresh sequence
// serves the legacy payload after an aggregate one.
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
  // Mounted midnight rollover (FR2 P1.3): re-render when the Chicago date
  // changes so the key recomputes and the fetch effect runs for the new
  // day. Without this the key is computed on render only, and a hook
  // mounted across midnight keeps hydrating yesterday's snapshot.
  const [, setDateTick] = useState(0);
  const lastDateRef = useRef(null);
  useEffect(() => {
    if (disabled) return undefined;
    // Seed the ref on mount so the first interval tick compares against
    // the mount date, not null (which would bump once spuriously).
    if (lastDateRef.current == null) lastDateRef.current = getRentalDashboardPayloadSwrKey();
    const id = setInterval(() => {
      const currentKey = getRentalDashboardPayloadSwrKey();
      if (currentKey !== lastDateRef.current) {
        lastDateRef.current = currentKey;
        setDateTick((tick) => tick + 1);
      }
    }, DATE_ROLLOVER_CHECK_MS);
    return () => clearInterval(id);
  }, [disabled]);

  return useStaleWhileRevalidate(
    disabled ? null : getRentalDashboardPayloadSwrKey(),
    fetchDashboardPayload,
    { ttlMs: DASHBOARD_PAYLOAD_TTL_MS },
  );
}

export default useRentalDashboardPayload;
