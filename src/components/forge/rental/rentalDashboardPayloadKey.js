// Shared SWR key for the rental dashboard payload (/api/rental?surface=summary + /api/rental/reports).
// RentalOverviewPanel and the Today's Priorities session both consume it, so a full
// page reload hydrates both from the localStorage disk cache instantly and they
// revalidate in the background -- no more "Loading..." flash on the dashboard.
//
// This module owns the key format so BOTH the hook (which builds the key) and the
// fetch client (which needs the key prefix as its mutation-invalidation channel —
// see swrCache.getChannelGeneration) agree on it from one definition, with no
// import cycle: the hook already imports the client, so the client cannot import
// the hook. useRentalDashboardPayload re-exports both names for existing importers.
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
// FR2 (P1.2): the `:v4` key versions the v1 aggregate contract's firstSeen
// addition — v4 entries hold aggregates whose category entries carry the
// firstSeen provenance the adapter sorts full ties by. A v3 entry (no
// firstSeen) must never satisfy a v4 read: the adapter fails closed on a
// missing firstSeen, so the version bump keeps a stale v3 entry from
// surfacing as a validation error instead of a fresh fetch.
import { rentalReferenceDate } from "@/application/rental/rentalReferenceDate";

// FR1 (P1.3): the key is computed from the CURRENT date on every call —
// there is deliberately no module-level exported constant holding "today's"
// key. A module-time constant freezes the date at import and goes stale at
// midnight (the old key would keep hydrating yesterday's snapshot); callers
// that need the key call getRentalDashboardPayloadSwrKey() at use time.
// The hook reads under the same helper, so the rendered key and the
// fetched date always agree.
export function getRentalDashboardPayloadSwrKey(date = rentalReferenceDate()) {
  return `rental:dashboard-summary:v4:${date}`;
}

// The key prefix covering every date's dashboard entry. Invalidation is by
// prefix (not today's key): a mutation must drop yesterday's cached entry
// too, so a date rollover can never resurrect a pre-mutation snapshot.
// It is also the client's mutation-invalidation channel: the fetch client
// keys its in-flight dedup by the channel generation for this prefix, so
// an SWR invalidation retires the client's in-flight pair too (shared
// authority — neither layer can resurrect the other's stale work).
export const RENTAL_DASHBOARD_PAYLOAD_SWR_KEY_PREFIX = "rental:dashboard-summary:v4:";
