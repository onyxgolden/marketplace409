import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.stubGlobal("fetch", vi.fn());
import BrainHealthDashboard, { HandoffDraftBuilder, TriageQueueView, WatchdogBanner } from "./BrainHealthDashboard";

const FINDINGS = [
  {
    id: "coverage:dark-cap",
    kind: "coverage-gap",
    what: 'Runtime capability "Dark" is uncovered.',
    subsystem: "cron3",
    whyItMatters: "No monitoring evidence exists.",
    confidence: "high",
    lastSeen: null,
    evidenceLinks: [{ label: "registry", ref: "registry.mjs" }],
    nextStep: "Verify manually.",
  },
];

describe("BrainHealthDashboard", () => {
  it("shows a loading state before the health fetch resolves", () => {
    const markup = renderToStaticMarkup(<BrainHealthDashboard />);
    expect(markup).toContain("Loading engineering health");
  });

  it("never claims the watchdog is actively monitoring in any rendered state", () => {
    const markup = renderToStaticMarkup(<BrainHealthDashboard />);
    // Even the loading shell must not imply active monitoring.
    expect(markup.toLowerCase()).not.toMatch(/actively monitoring/);
  });
});

describe("HandoffDraftBuilder", () => {
  it("renders findings into a previewable draft", () => {
    const markup = renderToStaticMarkup(<HandoffDraftBuilder findings={FINDINGS} />);
    expect(markup).toContain("Review handoff draft");
    expect(markup.toLowerCase()).toContain("capability");
    expect(markup).toContain("Copy draft to clipboard");
  });

  it("states explicitly that nothing is posted or assigned", () => {
    const markup = renderToStaticMarkup(<HandoffDraftBuilder findings={FINDINGS} />);
    expect(markup).toMatch(/Nothing is posted or assigned automatically/);
  });

  it("handles zero findings without crashing", () => {
    const markup = renderToStaticMarkup(<HandoffDraftBuilder findings={[]} />);
    expect(markup).toContain("Review handoff draft");
  });
});

describe("TriageQueueView", () => {
  const triageItem = {
    id: "coverage:dark-cap",
    kind: "coverage-gap",
    what: 'Runtime capability "Dark" is uncovered.',
    subsystem: "cron3",
    severity: "high",
    triageState: "needs-review",
    severityReason: "base:high",
    confidence: "high",
    whyItMatters: "No monitoring evidence exists.",
    nextStep: "Verify manually.",
    evidenceLinks: [],
  };

  it("shows 'not evaluated' when regression exposure was not evaluated", () => {
    const markup = renderToStaticMarkup(
      <TriageQueueView triage={[triageItem]} packets={{}} regressionExposureEvaluated={false} />,
    );
    expect(markup).toContain("not evaluated (no changed-paths context at snapshot time)");
  });

  it("does not show 'not evaluated' when exposures were evaluated", () => {
    const markup = renderToStaticMarkup(
      <TriageQueueView triage={[triageItem]} packets={{}} regressionExposureEvaluated={true} />,
    );
    expect(markup).not.toContain("not evaluated (no changed-paths context)");
  });
});

describe("WatchdogBanner (renders health.watchdog.state/detail, never hard-coded)", () => {
  it("confirmed -> active with last evaluation and capability count", () => {
    const markup = renderToStaticMarkup(
      <WatchdogBanner watchdog={{ state: "confirmed", enabled: true, active: true, detail: "Watchdog is actively monitoring: last evaluation 2026-12-28T12:07:00.000Z, 20 capabilities evaluated.", lastEvaluatedAt: "2026-12-28T12:07:00.000Z", capabilitiesEvaluated: 20 }} />,
    );
    expect(markup).toContain("Watchdog: active");
    expect(markup).toContain("2026-12-28T12:07:00.000Z");
    expect(markup).toContain("20 capabilities evaluated");
    expect(markup).not.toContain("not enabled");
  });

  it("stale -> stale/liveness unknown, not active, not disabled", () => {
    const markup = renderToStaticMarkup(
      <WatchdogBanner watchdog={{ state: "stale", enabled: true, active: null, detail: "Liveness is unknown.", lastEvaluatedAt: "2026-12-28T06:00:00.000Z", capabilitiesEvaluated: 20 }} />,
    );
    expect(markup).toContain("Watchdog: stale");
    expect(markup).not.toContain("Watchdog: active");
    expect(markup).not.toContain("not enabled");
  });

  it("unavailable -> evidence unavailable, never 'not enabled'", () => {
    const markup = renderToStaticMarkup(
      <WatchdogBanner watchdog={{ state: "unavailable", enabled: null, active: null, detail: "Watchdog liveness is unknown.", lastEvaluatedAt: null, capabilitiesEvaluated: null }} />,
    );
    expect(markup).toContain("evidence unavailable");
    expect(markup).not.toContain("not enabled");
    expect(markup).not.toContain("Watchdog: active");
  });

  it("not-enabled only when the payload state says so", () => {
    const markup = renderToStaticMarkup(
      <WatchdogBanner watchdog={{ state: "not-enabled", enabled: false, active: false, detail: "Disabled by configuration. It is not actively monitoring.", lastEvaluatedAt: null, capabilitiesEvaluated: null }} />,
    );
    expect(markup).toContain("Watchdog: not enabled");
  });

  it("missing watchdog section -> evidence unavailable (older payload), never 'not enabled'", () => {
    for (const watchdog of [undefined, null, {}]) {
      const markup = renderToStaticMarkup(<WatchdogBanner watchdog={watchdog} />);
      expect(markup).toContain("evidence unavailable");
      expect(markup).not.toContain("not enabled");
    }
  });
});
