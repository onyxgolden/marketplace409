// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearSWRCache } from "../../../hooks/swrCache";
import UiImprovementManagerPanel from "./UiImprovementManagerPanel.jsx";

function mount(ui) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(ui));
  return { container, root };
}
function unmount(mounted) {
  act(() => mounted.root.unmount());
  mounted.container.remove();
}
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}
const response = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

const deterministicFinding = {
  findingId: "finding_abc", ruleId: "undersized-touch-target", category: "undersized_touch_target",
  findingClass: "deterministic", application: "409 Marketplace FORGE", routeId: "forge-financial-overview",
  routePath: "/forge/financial", viewport: "mobile", screenshotHash: `sha256:${"a".repeat(64)}`,
  probableSourceFiles: ["src/components/forge/financial/FinancialAccountBalancesPanel.jsx"],
  affectedComponent: "button#add-account", severity: "medium", confidence: "high",
  explanation: "The control measures 18x18px, below the 24x24px minimum.",
  proposedImprovement: "Increase padding to reach the minimum target size.",
  validationRequirements: ["Re-measure after the fix."], prohibitedScope: ["Must not change financial calculations."],
  rollbackDescription: "Revert the padding change.", status: "new", detectedAt: "2026-09-01T00:00:00.000Z",
  contentRevision: "rev-abc123",
};

describe("UiImprovementManagerPanel", () => {
  let mounted;
  afterEach(() => { if (mounted) unmount(mounted); mounted = null; vi.unstubAllGlobals(); clearSWRCache(); });

  it("loads and renders a deterministic finding with its severity and confidence", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(200, { success: true, findings: [deterministicFinding] })));
    mounted = mount(<UiImprovementManagerPanel />);
    await flush();
    expect(mounted.container.textContent).toContain("Undersized touch target");
    expect(mounted.container.textContent).toContain("medium");
    expect(mounted.container.textContent).toContain("confidence: high");
  });

  it("shows the empty-state message when there are no findings", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(200, { success: true, findings: [] })));
    mounted = mount(<UiImprovementManagerPanel />);
    await flush();
    expect(mounted.container.textContent).toContain("No findings yet.");
  });

  it("shows an error message when the load fails (e.g. Vercel refusal)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(403, { error: "The UI Improvement Manager review panel is disabled on Vercel." })));
    mounted = mount(<UiImprovementManagerPanel />);
    await flush();
    expect(mounted.container.textContent).toContain("disabled on Vercel");
  });

  it("expands to show full finding detail including validation requirements and rollback description", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(200, { success: true, findings: [deterministicFinding] })));
    mounted = mount(<UiImprovementManagerPanel />);
    await flush();
    const showDetail = [...mounted.container.querySelectorAll("button")].find((b) => b.textContent === "Show detail");
    act(() => showDetail.click());
    expect(mounted.container.textContent).toContain("Re-measure after the fix.");
    expect(mounted.container.textContent).toContain("Revert the padding change.");
    expect(mounted.container.textContent).toContain("Must not change financial calculations.");
  });

  it("renders all four required review actions for a finding", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(200, { success: true, findings: [deterministicFinding] })));
    mounted = mount(<UiImprovementManagerPanel />);
    await flush();
    const labels = [...mounted.container.querySelectorAll("button")].map((b) => b.textContent);
    for (const expected of ["Review", "Reject", "Request revision", "Approve preview"]) expect(labels).toContain(expected);
  });

  it("disables every review action button while a request is pending, and re-enables them once it resolves", async () => {
    let resolveAction;
    const actionPromise = new Promise((resolve) => { resolveAction = resolve; });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(200, { success: true, findings: [deterministicFinding] }))
      .mockImplementationOnce(() => actionPromise);
    vi.stubGlobal("fetch", fetchMock);
    mounted = mount(<UiImprovementManagerPanel />);
    await flush();

    const rejectButton = [...mounted.container.querySelectorAll("button")].find((b) => b.textContent === "Reject");
    act(() => { rejectButton.click(); });
    await flush();
    const actionButtonsWhilePending = [...mounted.container.querySelectorAll("button")].filter((b) => ["Review", "Reject", "Request revision", "Approve preview"].includes(b.textContent));
    expect(actionButtonsWhilePending.every((b) => b.disabled)).toBe(true);

    await act(async () => { resolveAction(response(200, { success: true, finding: { ...deterministicFinding, status: "rejected" } })); await Promise.resolve(); await Promise.resolve(); });
    const actionButtonsAfter = [...mounted.container.querySelectorAll("button")].filter((b) => ["Review", "Reject", "Request revision", "Approve preview"].includes(b.textContent));
    expect(actionButtonsAfter.every((b) => !b.disabled)).toBe(true);
  });

  it("posts the correct findingId and action, and updates the displayed status, when Approve preview is clicked", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(200, { success: true, findings: [deterministicFinding] }))
      .mockResolvedValueOnce(response(200, { success: true, finding: { ...deterministicFinding, status: "preview_approved" } }));
    vi.stubGlobal("fetch", fetchMock);
    mounted = mount(<UiImprovementManagerPanel />);
    await flush();

    const approveButton = [...mounted.container.querySelectorAll("button")].find((b) => b.textContent === "Approve preview");
    await act(async () => { approveButton.click(); await Promise.resolve(); await Promise.resolve(); });

    const [, [url, options]] = fetchMock.mock.calls;
    expect(url).toBe("/api/forge/developer/ui-improvement-manager/proposals");
    expect(JSON.parse(options.body)).toEqual({ findingId: "finding_abc", action: "approve_preview", expectedRevision: "rev-abc123" });
    expect(mounted.container.textContent).toContain("Preview approved");
  });

  it("never renders an action that implies commit/push/PR/merge/deploy/migration", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(200, { success: true, findings: [deterministicFinding] })));
    mounted = mount(<UiImprovementManagerPanel />);
    await flush();
    const labels = [...mounted.container.querySelectorAll("button")].map((b) => b.textContent.toLowerCase());
    for (const forbidden of ["commit", "push", "merge", "deploy", "migrate", "pull request"]) {
      expect(labels.some((label) => label.includes(forbidden))).toBe(false);
    }
  });

  it("separates a subjective suggestion from deterministic findings and never shows it with a severity badge", async () => {
    const subjective = { ...deterministicFinding, findingId: "finding_subjective", findingClass: "subjective", severity: null, ruleId: "style-opinion", category: "inconsistent_spacing" };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(200, { success: true, findings: [deterministicFinding, subjective] })));
    mounted = mount(<UiImprovementManagerPanel />);
    await flush();
    expect(mounted.container.textContent).toContain("Deterministic findings (1)");
    expect(mounted.container.textContent).toContain("Subjective suggestions (1) — not defects");
  });

  it("reconciles to another device's later decision on refresh -- no stale overlay masks server truth (fix979)", async () => {
    // Phone A approves; the background revalidate then returns the
    // workstation's later rejection with refreshed evidence. The old
    // statusOverrides overlay kept showing A's approved row forever.
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(200, { success: true, findings: [deterministicFinding] }))
      .mockResolvedValueOnce(response(200, { success: true, finding: { ...deterministicFinding, status: "preview_approved" } }))
      .mockResolvedValueOnce(response(200, {
        success: true,
        findings: [{ ...deterministicFinding, status: "rejected", explanation: "Rejected on the workstation." }],
      }));
    vi.stubGlobal("fetch", fetchMock);
    mounted = mount(<UiImprovementManagerPanel />);
    await flush();

    const approveButton = [...mounted.container.querySelectorAll("button")].find((b) => b.textContent === "Approve preview");
    await act(async () => { approveButton.click(); await Promise.resolve(); await Promise.resolve(); });
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(mounted.container.textContent).toContain("Rejected");
    expect(mounted.container.textContent).not.toContain("Preview approved");
    const showDetail = [...mounted.container.querySelectorAll("button")].find((b) => b.textContent === "Show detail");
    act(() => showDetail.click());
    expect(mounted.container.textContent).toContain("Rejected on the workstation.");
  });

  it("a stale-revision 409 shows the refresh message and reloads server truth (fix980)", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(200, { success: true, findings: [deterministicFinding] }))
      .mockResolvedValueOnce(response(409, {
        error: "This proposal changed since you loaded it. Refresh and review the current version before deciding.",
      }))
      .mockResolvedValueOnce(response(200, {
        success: true,
        findings: [{ ...deterministicFinding, explanation: "Updated content.", contentRevision: "rev-def456" }],
      }));
    vi.stubGlobal("fetch", fetchMock);
    mounted = mount(<UiImprovementManagerPanel />);
    await flush();

    const approveButton = [...mounted.container.querySelectorAll("button")].find((b) => b.textContent === "Approve preview");
    await act(async () => { approveButton.click(); await Promise.resolve(); await Promise.resolve(); });
    await flush();

    expect(mounted.container.textContent).toContain("changed since you loaded it");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const showDetail = [...mounted.container.querySelectorAll("button")].find((b) => b.textContent === "Show detail");
    act(() => showDetail.click());
    expect(mounted.container.textContent).toContain("Updated content.");
  });

  it("a malformed legacy row missing evidence arrays renders without crashing Show detail (fix979)", async () => {
    const malformed = { findingId: "bad_1", status: "new", findingClass: "deterministic" };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(200, { success: true, findings: [malformed, null, "junk"] })));
    mounted = mount(<UiImprovementManagerPanel />);
    await flush();
    expect(mounted.container.textContent).toContain("Deterministic findings (1)");
    const showDetail = [...mounted.container.querySelectorAll("button")].find((b) => b.textContent === "Show detail");
    act(() => showDetail.click());
    expect(mounted.container.textContent).toContain("Probable source files");
  });
});
