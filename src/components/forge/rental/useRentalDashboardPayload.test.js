// Slice 2B — dashboard payload SWR key (v4, date-scoped) — FR2 (P1.2/P1.3).
//
// Proves the key versions the aggregate contract and isolates dates, and
// that the midnight rollover cannot resurrect a stale snapshot:
//   - The key is v4 (never v3 — a v3 entry carries no firstSeen
//     provenance and would fail closed as a validation error instead of
//     a fresh fetch; a v4 entry is never read as a v3 entry).
//   - The key carries the Chicago reference date: a new day is a new key,
//     so a stale-date entry can never hydrate.
//   - There is NO module-level constant holding today's key. FR1 removed
//     RENTAL_DASHBOARD_PAYLOAD_SWR_KEY: it froze the date at import and
//     went stale at midnight. The key is computed per call via
//     getRentalDashboardPayloadSwrKey(); callers that invalidate use the
//     prefix constant, never a frozen date.
//   - invalidateRentalDashboardPayload() drops entries for EVERY date
//     (prefix invalidation), so a mutation can never leave yesterday's
//     snapshot behind for a rollover to resurrect.
//   - The key is mode-agnostic: a legacy payload and an aggregate payload
//     share one key per date — the rollback is distinguished by the
//     payload's own financialAggregate marker, never by the key.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  RENTAL_DASHBOARD_PAYLOAD_SWR_KEY_PREFIX,
  getRentalDashboardPayloadSwrKey,
  invalidateRentalDashboardPayload,
} from "./useRentalDashboardPayload";
import { clearSWRCache, getCacheEntry, seedCacheEntry } from "@/hooks/swrCache";
import { rentalReferenceDate } from "@/application/rental/rentalReferenceDate";

beforeEach(() => {
  clearSWRCache();
});

afterEach(() => {
  clearSWRCache();
});

describe("getRentalDashboardPayloadSwrKey", () => {
  it("is v4 with the Chicago date, and differs across dates", () => {
    const today = rentalReferenceDate();
    expect(getRentalDashboardPayloadSwrKey()).toBe(`rental:dashboard-summary:v4:${today}`);
    expect(getRentalDashboardPayloadSwrKey("2026-12-02")).toBe("rental:dashboard-summary:v4:2026-12-02");
    expect(getRentalDashboardPayloadSwrKey("2026-12-03")).toBe("rental:dashboard-summary:v4:2026-12-03");
    expect(getRentalDashboardPayloadSwrKey("2026-12-02")).not.toBe(getRentalDashboardPayloadSwrKey("2026-12-03"));
    expect(getRentalDashboardPayloadSwrKey("2026-12-02")).not.toContain("v3");
  });

  it("has no module-level constant holding today's key — the key is computed per call", async () => {
    const mod = await import("./useRentalDashboardPayload");
    expect(mod).not.toHaveProperty("RENTAL_DASHBOARD_PAYLOAD_SWR_KEY");
    // The prefix constant is the only key-shaped export: callers that
    // invalidate use the prefix, never a frozen date.
    expect(RENTAL_DASHBOARD_PAYLOAD_SWR_KEY_PREFIX).toBe("rental:dashboard-summary:v4:");
    // Two calls for two dates give two keys — nothing is frozen at import.
    expect(getRentalDashboardPayloadSwrKey("2026-12-02")).not.toBe(getRentalDashboardPayloadSwrKey("2026-12-03"));
  });
});

describe("invalidateRentalDashboardPayload", () => {
  it("drops cached entries for every date, not just today", () => {
    const todayKey = getRentalDashboardPayloadSwrKey("2026-12-02");
    const yesterdayKey = getRentalDashboardPayloadSwrKey("2026-12-01");
    seedCacheEntry(todayKey, { rentalBody: { units: [] } });
    seedCacheEntry(yesterdayKey, { rentalBody: { units: [] } });
    expect(getCacheEntry(todayKey)?.data).toBeDefined();
    expect(getCacheEntry(yesterdayKey)?.data).toBeDefined();
    invalidateRentalDashboardPayload();
    expect(getCacheEntry(todayKey)).toBeFalsy();
    expect(getCacheEntry(yesterdayKey)).toBeFalsy();
  });

  it("leaves entries under other prefixes alone", () => {
    const otherKey = "rental:tenants:v1:2026-12-02";
    seedCacheEntry(otherKey, { tenants: [] });
    seedCacheEntry(getRentalDashboardPayloadSwrKey("2026-12-02"), { rentalBody: {} });
    invalidateRentalDashboardPayload();
    expect(getCacheEntry(otherKey)?.data).toEqual({ tenants: [] });
    expect(getCacheEntry(getRentalDashboardPayloadSwrKey("2026-12-02"))).toBeFalsy();
  });

  it("the key is mode-agnostic: legacy and aggregate payloads share one key per date", () => {
    const key = getRentalDashboardPayloadSwrKey("2026-12-02");
    const legacy = { rentalBody: { actingUserId: "u", canonicalOwnerId: "o", units: [] } };
    const aggregate = {
      rentalBody: {
        actingUserId: "u", canonicalOwnerId: "o", units: [],
        financialAggregate: { referenceDate: "2026-12-02" },
      },
    };
    seedCacheEntry(key, legacy);
    expect(getCacheEntry(key)?.data).toBe(legacy);
    // Same key for the aggregate payload: the rollback is distinguished by
    // the payload's own financialAggregate marker, never by the key.
    expect(getRentalDashboardPayloadSwrKey("2026-12-02")).toBe(key);
    clearSWRCache();
    seedCacheEntry(key, aggregate);
    expect(getCacheEntry(key)?.data).toBe(aggregate);
  });
});
