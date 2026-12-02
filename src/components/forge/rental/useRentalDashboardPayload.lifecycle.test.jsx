// @vitest-environment jsdom
// Slice 2B — dashboard payload lifecycle (FR2 P1.3).
//
// Proves the hook's behavior while MOUNTED, not just through a direct
// client call:
//   - Mounted midnight rollover: a dashboard left open across midnight
//     re-renders with the new day's key and fetches the new day's
//     payload (the 60 s rollover interval), instead of keeping
//     yesterday's snapshot until an unrelated re-render.
//   - Rollback: an aggregate payload, then invalidate + refresh, serves
//     the legacy payload under the same key (the server rollback is not
//     signaled, so the cache is not auto-invalidated; the invalidate +
//     refresh path picks it up immediately and the consumer selects by
//     the payload's own financialAggregate marker, never by the key).
//   - Mounted persisted hydration: a fresh entry already on disk renders
//     on the first paint with no network fetch (cold-boot instant render).
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRentalDashboardPayload, getRentalDashboardPayloadSwrKey, invalidateRentalDashboardPayload } from "./useRentalDashboardPayload";
import { clearSWRCache, getCacheEntry, setCacheIdentity } from "@/hooks/swrCache";

// The Chicago reference date is mocked so a rollover can be simulated by
// moving it mid-mount; the fetch client is mocked so the payload per date
// and per mode (aggregate vs legacy rollback) is controlled.
const mockState = vi.hoisted(() => ({ date: "2026-12-02", mode: "aggregate", calls: 0 }));
vi.mock("@/application/rental/rentalReferenceDate", () => ({
  RENTAL_TIME_ZONE: "America/Chicago",
  rentalReferenceDate: () => mockState.date,
}));
vi.mock("./rentalSummaryClient", () => ({
  getRentalSummaryPayload: vi.fn(async () => {
    mockState.calls += 1;
    const rentalBody = mockState.mode === "aggregate"
      ? { marker: `aggregate-${mockState.date}`, financialAggregate: { referenceDate: mockState.date } }
      : { marker: `legacy-${mockState.date}` };
    return { rentalBody, reports: { available: true, report: null, actingUserId: "user_1", canonicalOwnerId: "owner_1", error: "" } };
  }),
  resetRentalSummaryClient: vi.fn(() => {}),
}));

function installLocalStorageStub() {
  const store = new Map();
  const stub = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(String(key), String(value)); },
    removeItem: (key) => { store.delete(key); },
    clear: () => { store.clear(); },
    key: (index) => [...store.keys()][index] ?? null,
    get length() { return store.size; },
  };
  vi.stubGlobal("window", { localStorage: stub });
  return { store, stub };
}

function mount(ui) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => { root.render(ui); });
  return { container, root };
}
function unmount({ container, root }) {
  act(() => { root.unmount(); });
  container.remove();
}
async function flushEffects() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
}

// Probe: renders the hook and records the latest state on every render.
function Probe({ onState }) {
  const state = useRentalDashboardPayload();
  onState(state);
  return null;
}

beforeEach(() => {
  clearSWRCache();
  mockState.date = "2026-12-02";
  mockState.mode = "aggregate";
  mockState.calls = 0;
  vi.useRealTimers();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  clearSWRCache();
});

describe("useRentalDashboardPayload lifecycle (FR2 P1.3)", () => {
  it("mounted midnight rollover: the hook re-renders with the new day's key and fetches the new day's payload", async () => {
    vi.useFakeTimers();
    let latest = null;
    const mounted = mount(<Probe onState={(state) => { latest = state; }} />);
    try {
      await flushEffects();
      expect(latest.data?.rentalBody.marker).toBe("aggregate-2026-12-02");
      expect(mockState.calls).toBe(1);
      // Midnight passes while mounted: the date moves, then the 60 s
      // rollover interval fires and notices the key changed.
      mockState.date = "2026-12-03";
      act(() => { vi.advanceTimersByTime(60000); });
      await flushEffects();
      expect(latest.data?.rentalBody.marker).toBe("aggregate-2026-12-03");
      expect(mockState.calls).toBe(2);
      // The new day's key is a different key: yesterday's entry is still
      // cached under yesterday's key, never served for today.
      expect(getCacheEntry(getRentalDashboardPayloadSwrKey("2026-12-02"))?.data.rentalBody.marker).toBe("aggregate-2026-12-02");
      expect(getCacheEntry(getRentalDashboardPayloadSwrKey("2026-12-03"))?.data.rentalBody.marker).toBe("aggregate-2026-12-03");
    } finally {
      unmount(mounted);
    }
  });

  it("rollback: invalidate + refresh serves the legacy payload under the same key after an aggregate one", async () => {
    let latest = null;
    const mounted = mount(<Probe onState={(state) => { latest = state; }} />);
    try {
      await flushEffects();
      expect(latest.data?.rentalBody.marker).toBe("aggregate-2026-12-02");
      expect(latest.data?.rentalBody.financialAggregate).toBeTruthy();
      // The server rolls back (FORGE_RENTAL_SUMMARY_AGGREGATES flipped
      // off): the server does not signal it, so the cached aggregate
      // entry is NOT auto-invalidated — it stays until a mutation or a
      // refresh picks the rollback up.
      mockState.mode = "legacy";
      expect(latest.data?.rentalBody.marker).toBe("aggregate-2026-12-02");
      // A confirmed mutation invalidates, and the refresh refetches
      // authoritative state: the legacy payload lands under the SAME key.
      act(() => { invalidateRentalDashboardPayload(); });
      await act(async () => { await latest.refresh(); });
      await flushEffects();
      expect(latest.data?.rentalBody.marker).toBe("legacy-2026-12-02");
      expect(latest.data?.rentalBody.financialAggregate).toBeUndefined();
      expect(getCacheEntry(getRentalDashboardPayloadSwrKey())?.data.rentalBody.marker).toBe("legacy-2026-12-02");
    } finally {
      unmount(mounted);
    }
  });

  it("mounted persisted hydration: a fresh entry already on disk renders on the first paint with no network fetch", async () => {
    const { store } = installLocalStorageStub();
    setCacheIdentity("user_1");
    const key = getRentalDashboardPayloadSwrKey();
    const pair = { rentalBody: { marker: "persisted-2026-12-02", financialAggregate: { referenceDate: "2026-12-02" } }, reports: { available: true, report: null, actingUserId: "user_1", canonicalOwnerId: "owner_1", error: "" } };
    // A previous session persisted the pair to disk; this session's
    // memory cache is empty (clearSWRCache in beforeEach) — the hook
    // must hydrate from disk, not fetch.
    store.set(`forge.swr.v1:user_1:${key}`, JSON.stringify({ data: pair, error: "", updatedAt: Date.now() }));
    // (getCacheEntry would hydrate from disk itself, so there is no
    // memory-only read to assert here — the proof is below: the mount
    // renders the persisted pair with zero network fetches.)
    let latest = null;
    const mounted = mount(<Probe onState={(state) => { latest = state; }} />);
    try {
      await flushEffects();
      expect(latest.data?.rentalBody.marker).toBe("persisted-2026-12-02");
      expect(latest.isLoading).toBe(false);
      // The entry was fresh (30 s TTL), so the mount fetched nothing.
      expect(mockState.calls).toBe(0);
    } finally {
      unmount(mounted);
    }
  });
});
