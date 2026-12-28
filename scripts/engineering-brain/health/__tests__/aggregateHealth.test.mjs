import { describe, expect, it } from "vitest";
import { aggregateHealth, HEALTH_STATES } from "../aggregateHealth.mjs";

const NOW = Date.parse("2026-10-08T12:00:00.000Z");

const caps = [
  { id: "a", name: "A", monitoring_status: "covered", execution_path: "x", expected_cadence: "daily" },
  { id: "b", name: "B", monitoring_status: "partially-covered", monitoring_note: "note", execution_path: "y" },
  { id: "c", name: "C", monitoring_status: "uncovered", execution_path: "z" },
];

const freshRun = {
  generated_at: "2026-10-08T10:00:00.000Z",
  commit_sha: "abc123",
  extractor_version: "9",
};

describe("aggregateHealth", () => {
  it("aggregates coverage counts by monitoring status", () => {
    const h = aggregateHealth({ capabilities: caps, latestRun: freshRun, bugFixCount: 5, now: NOW });
    expect(h.runtimeCoverage.totalCapabilities).toBe(3);
    expect(h.runtimeCoverage.byMonitoringStatus).toEqual({
      covered: 1,
      "partially-covered": 1,
      uncovered: 1,
    });
    expect(h.runtimeCoverage.state).toBe("confirmed");
  });

  it("marks index stale when older than 36h", () => {
    const oldRun = { ...freshRun, generated_at: "2026-10-06T10:00:00.000Z" };
    const h = aggregateHealth({ capabilities: caps, latestRun: oldRun, bugFixCount: 5, now: NOW });
    expect(h.index.state).toBe("stale");
  });

  it("marks index unavailable when no run exists", () => {
    const h = aggregateHealth({ capabilities: caps, latestRun: null, bugFixCount: null, now: NOW });
    expect(h.index.state).toBe("unavailable");
    expect(h.index.generatedAt).toBeNull();
    expect(h.bugCatalog.state).toBe("unavailable");
  });

  it("reports watchdog evidence-unavailable (never disabled-by-default) with no evidence input", () => {
    const h = aggregateHealth({ capabilities: caps, latestRun: freshRun, bugFixCount: 1, now: NOW });
    expect(h.watchdog.state).toBe("unavailable");
    expect(h.watchdog.enabled).toBeNull();
    expect(h.watchdog.active).toBeNull();
    expect(h.watchdog.detail).toMatch(/unknown/i);
    expect(h.watchdog.detail).not.toMatch(/is disabled/i);
  });

  it("handles empty capabilities without fabricating", () => {
    const h = aggregateHealth({ capabilities: [], latestRun: freshRun, bugFixCount: 0, now: NOW });
    expect(h.runtimeCoverage.state).toBe("unavailable");
    expect(h.runtimeCoverage.totalCapabilities).toBe(0);
  });

  it("exposes all documented health states", () => {
    expect(HEALTH_STATES).toEqual(
      expect.arrayContaining(["confirmed", "suspected", "unavailable", "stale", "not-enabled"]),
    );
  });

  it("marks index unavailable on invalid timestamp (never fresh/confirmed)", () => {
    const badRun = { ...freshRun, generated_at: "not-a-timestamp" };
    const h = aggregateHealth({ capabilities: caps, latestRun: badRun, bugFixCount: 5, now: NOW });
    expect(h.index.state).toBe("unavailable");
    expect(h.index.state).not.toBe("confirmed");
    expect(h.index.detail).toMatch(/invalid/i);
  });

  it("marks index unavailable on empty timestamp string", () => {
    const badRun = { ...freshRun, generated_at: "" };
    // empty string is falsy -> hits the !latestRun.generated_at branch
    const h = aggregateHealth({ capabilities: caps, latestRun: badRun, bugFixCount: 5, now: NOW });
    expect(h.index.state).toBe("unavailable");
    expect(h.index.state).not.toBe("confirmed");
  });

  it("marks index stale (never confirmed) on future-dated timestamp", () => {
    const futureRun = { ...freshRun, generated_at: "2026-10-09T12:00:00.000Z" }; // 24h after NOW
    const h = aggregateHealth({ capabilities: caps, latestRun: futureRun, bugFixCount: 5, now: NOW });
    expect(h.index.state).not.toBe("confirmed");
    expect(h.index.state).toBe("stale");
    expect(h.index.detail).toMatch(/future/i);
  });

  it("marks bug catalog unavailable when count succeeds but rows fail (never 'no defects')", () => {
    const h = aggregateHealth({
      capabilities: caps, latestRun: freshRun, bugFixCount: 5, bugFixRowsOk: false, now: NOW,
    });
    expect(h.bugCatalog.state).toBe("unavailable");
    expect(h.bugCatalog.state).not.toBe("confirmed");
    expect(h.bugCatalog.count).toBe(5);
    expect(h.bugCatalog.rowsOk).toBe(false);
    expect(h.bugCatalog.detail).toMatch(/unknown/i);
    expect(h.bugCatalog.detail).not.toMatch(/no .*defect/i);
  });

  it("marks bug catalog unavailable when count is unknown", () => {
    const h = aggregateHealth({
      capabilities: caps, latestRun: freshRun, bugFixCount: null, bugFixRowsOk: false, now: NOW,
    });
    expect(h.bugCatalog.state).toBe("unavailable");
    expect(h.bugCatalog.count).toBeNull();
  });

  it("confirms bug catalog when count is zero and rows loaded OK (genuinely empty)", () => {
    const h = aggregateHealth({
      capabilities: caps, latestRun: freshRun, bugFixCount: 0, bugFixRowsOk: true, now: NOW,
    });
    expect(h.bugCatalog.state).toBe("confirmed");
    expect(h.bugCatalog.count).toBe(0);
    expect(h.bugCatalog.rowsOk).toBe(true);
  });

  it("defaults bugFixRowsOk to true for backward compatibility", () => {
    const h = aggregateHealth({ capabilities: caps, latestRun: freshRun, bugFixCount: 3, now: NOW });
    expect(h.bugCatalog.state).toBe("confirmed");
    expect(h.bugCatalog.rowsOk).toBe(true);
  });
});

describe("aggregateHealth watchdog state derivation (Part A honesty fix)", () => {
  const base = { capabilities: caps, latestRun: freshRun, bugFixCount: 1, now: NOW };
  const evidence = (overrides = {}) => ({
    configuredEnabled: true,
    lastEvaluatedAt: "2026-10-08T11:30:00.000Z", // 30 min before NOW
    capabilitiesEvaluated: 20,
    source: "test:persisted-watchdog-evidence",
    ...overrides,
  });

  it("config-disabled -> not-enabled / enabled:false", () => {
    const h = aggregateHealth({ ...base, watchdogEvidence: evidence({ configuredEnabled: false, lastEvaluatedAt: null, capabilitiesEvaluated: null }) });
    expect(h.watchdog.state).toBe("not-enabled");
    expect(h.watchdog.enabled).toBe(false);
    expect(h.watchdog.active).toBe(false);
    expect(h.watchdog.detail).toMatch(/not actively monitoring/i);
  });

  it("enabled + fresh evidence (<=90 min) -> confirmed/active with last-run payload", () => {
    const h = aggregateHealth({ ...base, watchdogEvidence: evidence() });
    expect(h.watchdog.state).toBe("confirmed");
    expect(h.watchdog.enabled).toBe(true);
    expect(h.watchdog.active).toBe(true);
    expect(h.watchdog.lastEvaluatedAt).toBe("2026-10-08T11:30:00.000Z");
    expect(h.watchdog.capabilitiesEvaluated).toBe(20);
    expect(h.watchdog.provenance).toMatch(/test:persisted-watchdog-evidence/);
  });

  it("enabled + evidence exactly 90 min old is still fresh; 90 min + 1s is stale", () => {
    const at90 = aggregateHealth({ ...base, watchdogEvidence: evidence({ lastEvaluatedAt: "2026-10-08T10:30:00.000Z" }) });
    expect(at90.watchdog.state).toBe("confirmed");
    const past90 = aggregateHealth({ ...base, watchdogEvidence: evidence({ lastEvaluatedAt: "2026-10-08T10:29:59.000Z" }) });
    expect(past90.watchdog.state).toBe("stale");
    expect(past90.watchdog.active).toBeNull();
  });

  it("enabled + stale evidence -> stale (configured, liveness unknown, not disabled)", () => {
    const h = aggregateHealth({ ...base, watchdogEvidence: evidence({ lastEvaluatedAt: "2026-10-08T06:00:00.000Z" }) });
    expect(h.watchdog.state).toBe("stale");
    expect(h.watchdog.enabled).toBe(true);
    expect(h.watchdog.lastEvaluatedAt).toBe("2026-10-08T06:00:00.000Z");
    expect(h.watchdog.detail).toMatch(/liveness.*unknown|unknown.*liveness/i);
    expect(h.watchdog.detail).not.toMatch(/is disabled/i);
  });

  it("enabled + missing last-run evidence -> unavailable, never disabled, never active", () => {
    const h = aggregateHealth({ ...base, watchdogEvidence: evidence({ lastEvaluatedAt: null, capabilitiesEvaluated: null }) });
    expect(h.watchdog.state).toBe("unavailable");
    expect(h.watchdog.enabled).toBe(true); // configuration is known; liveness is not
    expect(h.watchdog.configuredEnabled).toBe(true);
    expect(h.watchdog.active).toBeNull();
    expect(h.watchdog.detail).not.toMatch(/is disabled|actively monitoring/i);
  });

  it("missing/unreadable evidence object -> unavailable / enabled:null (never false-by-default)", () => {
    for (const watchdogEvidence of [null, undefined, "garbage", 42, []]) {
      const h = aggregateHealth({ ...base, watchdogEvidence });
      expect(h.watchdog.state).toBe("unavailable");
      expect(h.watchdog.enabled).toBeNull();
      expect(h.watchdog.active).toBeNull();
    }
  });

  it("unknown configuration + no last-run evidence -> unavailable / enabled:null", () => {
    const h = aggregateHealth({ ...base, watchdogEvidence: evidence({ configuredEnabled: null, lastEvaluatedAt: null, capabilitiesEvaluated: null }) });
    expect(h.watchdog.state).toBe("unavailable");
    expect(h.watchdog.enabled).toBeNull();
  });

  it("enabled + invalid timestamp -> unavailable (never confirmed)", () => {
    const h = aggregateHealth({ ...base, watchdogEvidence: evidence({ lastEvaluatedAt: "not-a-timestamp" }) });
    expect(h.watchdog.state).toBe("unavailable");
    expect(h.watchdog.active).toBeNull();
    expect(h.watchdog.detail).toMatch(/invalid/i);
  });

  it("enabled + future-dated evidence -> not confirmed (untrustworthy clock claim)", () => {
    const h = aggregateHealth({ ...base, watchdogEvidence: evidence({ lastEvaluatedAt: "2026-10-08T13:00:00.000Z" }) });
    expect(h.watchdog.state).not.toBe("confirmed");
    expect(h.watchdog.state).toBe("unavailable");
    expect(h.watchdog.active).toBeNull();
    expect(h.watchdog.detail).toMatch(/future/i);
  });

  it("enabled + fresh timestamp but zero capabilities evaluated -> unavailable (aborted run is not monitoring)", () => {
    const h = aggregateHealth({ ...base, watchdogEvidence: evidence({ capabilitiesEvaluated: 0 }) });
    expect(h.watchdog.state).toBe("unavailable");
    expect(h.watchdog.active).toBeNull();
  });

  it("config-disabled contradicted by fresh run evidence -> suspected conflict, never silently not-enabled", () => {
    const h = aggregateHealth({ ...base, watchdogEvidence: evidence({ configuredEnabled: false }) });
    expect(h.watchdog.state).toBe("suspected");
    expect(h.watchdog.enabled).toBe(false);
    expect(h.watchdog.active).toBeNull();
    expect(h.watchdog.detail).toMatch(/conflict|contradict/i);
  });

  it("unknown configuration + fresh run evidence -> confirmed from evidence, configuredEnabled stays null", () => {
    const h = aggregateHealth({ ...base, watchdogEvidence: evidence({ configuredEnabled: null }) });
    expect(h.watchdog.state).toBe("confirmed");
    expect(h.watchdog.enabled).toBe(true);
    expect(h.watchdog.configuredEnabled).toBeNull();
  });
});
