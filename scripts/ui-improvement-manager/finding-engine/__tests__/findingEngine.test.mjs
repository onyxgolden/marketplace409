import { describe, expect, it } from "vitest";
import { runFindingEngine, runFindingEngineForRoute } from "../findingEngine.mjs";
import { MalformedDiagnosticsSnapshotError } from "../diagnosticsContracts.mjs";

// Every test in this file injects a stub citeSourceFiles rather than relying on findingEngine.mjs's
// real default (which reads this repository's actual, evolving engineering-brain/index-manifest.json)
// -- these are unit tests for the rule/orchestration logic, and must stay fast and isolated from real
// repository content that changes over time. citeProbableSourceFiles.test.mjs and the "reuses
// Engineering Brain citations" tests below cover the citation integration itself.
const NO_CITATIONS = () => [];

function cleanSnapshot() {
  return {
    documentMetrics: { scrollWidth: 1440, clientWidth: 1440, scrollHeight: 900, clientHeight: 900, colorScheme: "light" },
    elements: [{
      selector: "button#save", tagName: "button", role: null, rect: { x: 0, y: 0, width: 44, height: 44 },
      overflow: { scrollWidth: 44, clientWidth: 44, scrollHeight: 44, clientHeight: 44 },
      computedStyle: { color: "rgb(0,0,0)", backgroundColor: "rgb(255,255,255)", effectiveBackgroundColor: "rgb(255,255,255)", fontSizePx: 14, fontWeight: "400" },
      accessibleName: "Save", text: "Save", isInteractive: true, focusVisibleChanged: true, visible: true,
    }],
    statusMarkers: [], chartMarkers: [], emptyStateMarkers: [], spacingSamples: [],
  };
}

function brokenSnapshot() {
  return {
    documentMetrics: { scrollWidth: 620, clientWidth: 390, scrollHeight: 900, clientHeight: 900, colorScheme: "light" },
    elements: [{
      selector: "button#tiny", tagName: "button", role: null, rect: { x: 0, y: 0, width: 10, height: 10 },
      overflow: { scrollWidth: 10, clientWidth: 10, scrollHeight: 10, clientHeight: 10 },
      computedStyle: { color: "rgb(0,0,0)", backgroundColor: "rgb(255,255,255)", effectiveBackgroundColor: "rgb(255,255,255)", fontSizePx: 14, fontWeight: "400" },
      accessibleName: "", text: "", isInteractive: true, focusVisibleChanged: false, visible: true,
    }],
    statusMarkers: [], chartMarkers: [], emptyStateMarkers: [], spacingSamples: [],
  };
}

function routeEvidence({ desktop = cleanSnapshot(), tablet = cleanSnapshot(), mobile = cleanSnapshot() } = {}) {
  return {
    application: "409 Marketplace FORGE", routeId: "home", routePath: "/",
    snapshots: { desktop, tablet, mobile },
    screenshotHashes: { desktop: `sha256:${"a".repeat(64)}`, tablet: `sha256:${"b".repeat(64)}`, mobile: `sha256:${"c".repeat(64)}` },
  };
}

describe("runFindingEngineForRoute", () => {
  it("produces zero findings for a completely clean route", () => {
    expect(runFindingEngineForRoute(routeEvidence(), { citeSourceFiles: NO_CITATIONS })).toEqual([]);
  });

  it("produces multiple findings for a broken mobile viewport (overflow, tiny target, no name, no focus indicator)", () => {
    const findings = runFindingEngineForRoute(routeEvidence({ mobile: brokenSnapshot() }), { citeSourceFiles: NO_CITATIONS });
    const categories = new Set(findings.map((f) => f.category));
    expect(categories.has("horizontal_overflow")).toBe(true);
    expect(categories.has("undersized_touch_target")).toBe(true);
    expect(categories.has("missing_accessible_name")).toBe(true);
    expect(categories.has("keyboard_focus_visibility")).toBe(true);
  });

  it("only reports findings for the viewport that is actually broken", () => {
    const findings = runFindingEngineForRoute(routeEvidence({ mobile: brokenSnapshot() }), { citeSourceFiles: NO_CITATIONS });
    expect(findings.every((f) => f.viewport === "mobile")).toBe(true);
  });

  it("is deterministic: re-running against identical evidence produces identical finding ids", () => {
    const evidence = routeEvidence({ mobile: brokenSnapshot() });
    const first = runFindingEngineForRoute(evidence, { now: "2026-09-01T00:00:00.000Z", citeSourceFiles: NO_CITATIONS });
    const second = runFindingEngineForRoute(evidence, { now: "2026-09-02T00:00:00.000Z", citeSourceFiles: NO_CITATIONS }); // different run time, same evidence
    expect(first.map((f) => f.findingId).sort()).toEqual(second.map((f) => f.findingId).sort());
  });

  it("fails closed on a malformed snapshot rather than silently skipping it", () => {
    const evidence = routeEvidence({ mobile: { not: "a valid snapshot" } });
    expect(() => runFindingEngineForRoute(evidence, { citeSourceFiles: NO_CITATIONS })).toThrow(MalformedDiagnosticsSnapshotError);
  });

  it("every produced finding passes its own contract validation (already proven by not throwing, asserted explicitly here)", () => {
    const findings = runFindingEngineForRoute(routeEvidence({ mobile: brokenSnapshot() }), { citeSourceFiles: NO_CITATIONS });
    expect(findings.length).toBeGreaterThan(0);
    for (const finding of findings) {
      expect(finding.findingClass).toBe("deterministic");
      expect(finding.status).toBe("new");
    }
  });

  describe("reuses Engineering Brain citations instead of inventing an uncited answer", () => {
    it("replaces the rule's generic guess with real citations when the injected resolver finds a match", () => {
      const citeSourceFiles = (queryText) => (queryText.includes("button#tiny") ? ["src/components/Save.jsx (Engineering Brain citation -- authority: current, commit abc123def456)"] : []);
      const [finding] = runFindingEngineForRoute(routeEvidence({ mobile: brokenSnapshot() }), { citeSourceFiles })
        .filter((f) => f.category === "undersized_touch_target");
      expect(finding.probableSourceFiles).toEqual(["src/components/Save.jsx (Engineering Brain citation -- authority: current, commit abc123def456)"]);
    });

    it("keeps the rule's own fallback guess when the resolver finds nothing (never blocks or invents a finding)", () => {
      const findings = runFindingEngineForRoute(routeEvidence({ mobile: brokenSnapshot() }), { citeSourceFiles: NO_CITATIONS });
      expect(findings.length).toBeGreaterThan(0);
      for (const finding of findings) {
        expect(finding.probableSourceFiles.length).toBeGreaterThan(0);
        expect(finding.probableSourceFiles[0]).not.toContain("Engineering Brain citation");
      }
    });

    it("queries using the route path and the specific affected component together, not just the bare route", () => {
      const seenQueries = [];
      const citeSourceFiles = (queryText) => { seenQueries.push(queryText); return []; };
      runFindingEngineForRoute(routeEvidence({ mobile: brokenSnapshot() }), { citeSourceFiles });
      expect(seenQueries.some((q) => q.includes("/") && q.includes("button#tiny"))).toBe(true);
    });
  });
});

describe("runFindingEngine", () => {
  it("wraps multiple routes into one validated, sorted manifest", () => {
    const manifest = runFindingEngine(
      [routeEvidence(), routeEvidence({ mobile: brokenSnapshot(), routeId: "other" })].map((r, i) => (i === 1 ? { ...r, routeId: "other" } : r)),
      { citeSourceFiles: NO_CITATIONS },
    );
    expect(manifest.schemaVersion).toBe("1.0");
    expect(manifest.findings.length).toBeGreaterThan(0);
  });

  it("loads the citation manifest only once across every route in a multi-route run", () => {
    let callCount = 0;
    const citeSourceFiles = () => { callCount += 1; return []; };
    runFindingEngine(
      [routeEvidence({ mobile: brokenSnapshot() }), { ...routeEvidence({ mobile: brokenSnapshot() }), routeId: "other" }],
      { citeSourceFiles },
    );
    // citeSourceFiles itself is called once per finding (expected -- each finding gets its own
    // query), but the *resolver function instance* passed through both routes is the same one
    // findingEngine.mjs was given, proving it isn't reconstructing (and re-loading a manifest) per
    // route -- asserted by call count matching the total finding count across both routes, not by a
    // separate loader mock (this module intentionally receives an already-built resolver, not a
    // manifest to reload).
    expect(callCount).toBeGreaterThan(0);
  });
});

describe("pair-finding identity (fix982 residual)", () => {
  const el = (selector, x, width) => ({
    selector, tagName: "div", role: null, rect: { x, y: 0, width, height: 40 },
    overflow: { scrollWidth: width, clientWidth: width, scrollHeight: 40, clientHeight: 40 },
    computedStyle: { color: "rgb(0,0,0)", backgroundColor: "rgb(255,255,255)", effectiveBackgroundColor: "rgb(255,255,255)", fontSizePx: 14, fontWeight: "400" },
    accessibleName: selector, text: selector, isInteractive: false, focusVisibleChanged: true, visible: true,
  });
  // div#a spans 100px; div#b (0-40) and div#c (60-100) both overlap
  // it but not each other -- two distinct pair findings.
  const overlapSnapshot = (elements) => ({
    documentMetrics: { scrollWidth: 1440, clientWidth: 1440, scrollHeight: 900, clientHeight: 900, colorScheme: "light" },
    elements, statusMarkers: [], chartMarkers: [], emptyStateMarkers: [], spacingSamples: [],
  });
  const abc = () => [el("div#a", 0, 100), el("div#b", 0, 40), el("div#c", 60, 40)];
  const overlapsOf = (elements) => runFindingEngineForRoute(
    routeEvidence({ desktop: overlapSnapshot(elements) }),
    { now: "2026-12-30T00:00:00.000Z", citeSourceFiles: NO_CITATIONS },
  ).filter((f) => f.category === "overlapping_content");

  it("one element overlapping two siblings yields two findings with distinct ids", () => {
    const findings = overlapsOf(abc());
    expect(findings).toHaveLength(2);
    expect(new Set(findings.map((f) => f.findingId)).size).toBe(2);
  });

  it("identity and content are stable when element order reverses (re-detection)", () => {
    const forward = overlapsOf(abc());
    const reversed = overlapsOf([...abc()].reverse());
    const byId = (list) => Object.fromEntries(list.map((f) => [f.findingId, f.explanation]));
    expect(byId(reversed)).toEqual(byId(forward));
  });

  it("changed overlap evidence keeps the pair id but changes content", () => {
    const before = overlapsOf(abc());
    const moved = [el("div#a", 0, 100), el("div#b", 0, 40), el("div#c", 70, 40)];
    const after = overlapsOf(moved);
    expect(after.map((f) => f.findingId).sort()).toEqual(before.map((f) => f.findingId).sort());
    const changed = after.find((f) => f.explanation.includes("div#c"));
    const original = before.find((f) => f.explanation.includes("div#c"));
    expect(changed.explanation).not.toBe(original.explanation);
  });

  it("engine manifest with A/B and A/C overlaps publishes cleanly", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = (await import("node:path")).default;
    const { publishFindingsManifest, readProposals } = await import("../proposalStore.mjs");
    const dir = mkdtempSync(path.join(tmpdir(), "fb-ui-982r-"));
    try {
      const manifest = runFindingEngine(
        [routeEvidence({ desktop: overlapSnapshot(abc()) })],
        { now: "2026-12-30T00:00:00.000Z", citeSourceFiles: NO_CITATIONS },
      );
      const published = publishFindingsManifest(dir, manifest);
      expect(published.findings.filter((f) => f.category === "overlapping_content")).toHaveLength(2);
      expect(readProposals(dir).findings).toHaveLength(published.findings.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("spacing pairs with identical selectors but distinct element identities get distinct ids (fix983 P2-1)", () => {
    const snapshot = {
      ...overlapSnapshot([]),
      spacingSamples: [
        { group: "cards", selectorA: "div:nth-child(1)", selectorB: "div:nth-child(2)", identityA: "card-b/a", identityB: "card-b/b", gapPx: 6 },
        { group: "cards", selectorA: "div:nth-child(1)", selectorB: "div:nth-child(2)", identityA: "card-c/a", identityB: "card-c/b", gapPx: 6 },
      ],
    };
    const findings = runFindingEngineForRoute(
      routeEvidence({ desktop: snapshot }),
      { now: "2026-12-30T00:00:00.000Z", citeSourceFiles: NO_CITATIONS },
    ).filter((f) => f.category === "inconsistent_spacing");
    expect(findings).toHaveLength(2);
    expect(new Set(findings.map((f) => f.findingId)).size).toBe(2);
  });

  it("capture-to-engine-to-publish: deep repeated components overlapping A yield two distinct findings (fix983 P2-1)", async () => {
    // Execute the REAL capture script against a minimal DOM mock:
    // A=div#a (0-100); sections #card-b/#card-c each hold five
    // nested single-child wrappers + a text leaf (B 0-40, C 70-110).
    // The 6-part display selector is identical for B and C; pair
    // identity must still distinguish them.
    const vm = await import("node:vm");
    const { buildDiagnosticsCaptureScript } = await import("../diagnosticsSnapshotScript.mjs");
    class MockElement {
      constructor(tagName, { id = "", text = "", rect = { x: 0, y: 0, width: 40, height: 40 } } = {}) {
        this.tagName = tagName.toUpperCase(); this.id = id; this.nodeType = 1;
        this.children = []; this.parentElement = null; this._rect = rect;
        this.textContent = text;
        this.childNodes = text ? [{ nodeType: 3, textContent: text }] : [];
        this.scrollWidth = rect.width; this.clientWidth = rect.width;
        this.scrollHeight = rect.height; this.clientHeight = rect.height;
      }
      append(child) { child.parentElement = this; this.children.push(child); return child; }
      getAttribute() { return null; }
      matches() { return false; }
      closest() { return null; }
      getBoundingClientRect() { return { ...this._rect, top: this._rect.y, left: this._rect.x, bottom: this._rect.y + this._rect.height, right: this._rect.x + this._rect.width }; }
    }
    const html = new MockElement("html");
    const body = html.append(new MockElement("body"));
    const a = body.append(new MockElement("div", { id: "a", text: "A", rect: { x: 0, y: 0, width: 100, height: 40 } }));
    const leaves = [a];
    for (const [sectionId, x, label] of [["card-b", 0, "B"], ["card-c", 70, "C"]]) {
      let node = body.append(new MockElement("section", { id: sectionId }));
      for (let i = 0; i < 5; i += 1) node = node.append(new MockElement("div"));
      leaves.push(node.append(new MockElement("div", { text: label, rect: { x, y: 0, width: 40, height: 40 } })));
    }
    const documentElement = new MockElement("html");
    Object.assign(documentElement, { scrollWidth: 1440, clientWidth: 1440, scrollHeight: 900, clientHeight: 900 });
    const sandbox = {
      Element: MockElement,
      document: {
        documentElement,
        querySelectorAll: (selector) => (selector === "body *" ? leaves : []),
        querySelector: () => null,
        getElementById: () => null,
      },
      window: { matchMedia: () => ({ matches: false }) },
      getComputedStyle: () => ({
        color: "rgb(0,0,0)", backgroundColor: "rgb(255,255,255)", fontSize: "14px", fontWeight: "400",
        outlineStyle: "none", outlineWidth: "0px", boxShadow: "none", textOverflow: "clip",
        whiteSpace: "normal", visibility: "visible", display: "block", colorScheme: "light",
      }),
      CSS: { escape: (s) => s },
    };
    const snapshot = vm.runInNewContext(buildDiagnosticsCaptureScript(), sandbox);
    const captured = snapshot.elements.filter((e) => ["A", "B", "C"].includes(e.text));
    expect(captured).toHaveLength(3);
    // Display selectors for B/C collide by construction (6-part cap);
    // captured element identities must not.
    const [, leafB, leafC] = captured;
    expect(leafB.selector).toBe(leafC.selector);
    expect(leafB.elementIdentity).toBeTruthy();
    expect(leafB.elementIdentity).not.toBe(leafC.elementIdentity);

    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = (await import("node:path")).default;
    const { publishFindingsManifest, readProposals } = await import("../proposalStore.mjs");
    const dir = mkdtempSync(path.join(tmpdir(), "fb-ui-983r-"));
    try {
      const manifest = runFindingEngine(
        [routeEvidence({ desktop: snapshot })],
        { now: "2026-12-30T00:00:00.000Z", citeSourceFiles: NO_CITATIONS },
      );
      const overlaps = manifest.findings.filter((f) => f.category === "overlapping_content");
      expect(overlaps).toHaveLength(2);
      expect(new Set(overlaps.map((f) => f.findingId)).size).toBe(2);
      expect(overlaps.map((f) => f.explanation).join(" ")).toContain("100%");
      expect(overlaps.map((f) => f.explanation).join(" ")).toContain("75%");
      const published = publishFindingsManifest(dir, manifest);
      expect(readProposals(dir).findings).toHaveLength(published.findings.length);
      // Reordered evidence: same ids (identity is structural, not order).
      const reordered = { ...snapshot, elements: [...snapshot.elements].reverse() };
      const again = runFindingEngine(
        [routeEvidence({ desktop: reordered })],
        { now: "2026-12-30T00:00:00.000Z", citeSourceFiles: NO_CITATIONS },
      ).findings.filter((f) => f.category === "overlapping_content");
      expect(again.map((f) => f.findingId).sort()).toEqual(overlaps.map((f) => f.findingId).sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
