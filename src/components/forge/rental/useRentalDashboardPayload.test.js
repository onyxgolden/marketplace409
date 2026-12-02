// Slice 2B — dashboard payload SWR key (v3, date-scoped).
//
// Proves the key versions the aggregate contract and isolates dates:
//   - The key is v3 (never v2 — a v2 raw entry can never hydrate as an
//     aggregate, and a v3 entry is never read as a v2 entry).
//   - The key carries the Chicago reference date: a new day is a new key,
//     so a stale-date entry can never hydrate.
//   - The module-level constant is today's v3 key (the existing panel and
//     priorities tests seed under it, and the hook reads under the same
//     helper with today's date).
import { describe, expect, it } from "vitest";
import {
  RENTAL_DASHBOARD_PAYLOAD_SWR_KEY,
  getRentalDashboardPayloadSwrKey,
} from "./useRentalDashboardPayload";
import { rentalReferenceDate } from "@/application/rental/rentalReferenceDate";

describe("getRentalDashboardPayloadSwrKey", () => {
  it("is v3 with the Chicago date, and differs across dates", () => {
    const today = rentalReferenceDate();
    expect(getRentalDashboardPayloadSwrKey()).toBe(`rental:dashboard-summary:v3:${today}`);
    expect(getRentalDashboardPayloadSwrKey("2026-12-02")).toBe("rental:dashboard-summary:v3:2026-12-02");
    expect(getRentalDashboardPayloadSwrKey("2026-12-03")).toBe("rental:dashboard-summary:v3:2026-12-03");
    expect(getRentalDashboardPayloadSwrKey("2026-12-02")).not.toBe(getRentalDashboardPayloadSwrKey("2026-12-03"));
    expect(getRentalDashboardPayloadSwrKey("2026-12-02")).not.toContain("v2");
  });

  it("exports today's v3 key as the shared constant", () => {
    expect(RENTAL_DASHBOARD_PAYLOAD_SWR_KEY).toBe(`rental:dashboard-summary:v3:${rentalReferenceDate()}`);
  });
});
