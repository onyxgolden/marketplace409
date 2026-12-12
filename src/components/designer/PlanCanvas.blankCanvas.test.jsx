// @vitest-environment jsdom

// Blank-canvas regression (PR #862 fix round 2, live check 2026-12-12
// Leg 5): the 2D plot-plan canvas rendered completely blank (grid
// only) for the FCCU design. Root cause was render-cost
// multiplication, not missing draw code: renderPipe recomputed the
// whole-design connectionFlanges scan for every pipe run on every
// render pass (~930ms/pass on the 91-run FCCU plot), and the label
// engine's render-phase tier setState doubled the passes. The mount
// frame (DEFAULT_VIEW, content off-screen) painted, but the fitted
// content commit starved behind multi-second render cycles.
//
// This test pins both halves of the fix:
//  1. Plan content (pipes, rooms, glyphs) is present in the DOM with
//     finite coordinates landing on the pane after auto-fit, at
//     desktop and phone pane widths — the exact thing the live check
//     found missing.
//  2. The flange grouping is computed O(1) times per mount, never
//     once per pipe — a deterministic guard on the cost root cause
//     that cannot flake like a timing assertion. Since the PR #862
//     transplant, the grouping lives in the domain cache
//     (connectionFlangesByRun, #868): the guard reads the domain's
//     own computation counter (elevationCacheStats) after a cache
//     reset, and also asserts PlanCanvas never calls the raw
//     connectionFlanges scan directly.

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const flangeCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/domains/roomDesigner/pipeCrossings", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    connectionFlanges: (...args) => {
      flangeCalls.count += 1;
      return actual.connectionFlanges(...args);
    },
  };
});

import PlanCanvas from "./PlanCanvas";
import {
  connectionFlanges as realConnectionFlanges,
  elevationCacheStats,
  __resetElevationCache,
} from "@/domains/roomDesigner/pipeCrossings";
import fccuDesign from "../../../public/phone-fixture/fccu-design-snapshot.json";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let mockSize = { w: 0, h: 0 };
window.ResizeObserver = class {
  constructor() {}
  observe() {}
  unobserve() {}
  disconnect() {}
};
const widthDesc = Object.getOwnPropertyDescriptor(window.Element.prototype, "clientWidth");
const heightDesc = Object.getOwnPropertyDescriptor(window.Element.prototype, "clientHeight");
Object.defineProperty(window.Element.prototype, "clientWidth", {
  configurable: true,
  get() {
    return mockSize.w;
  },
});
Object.defineProperty(window.Element.prototype, "clientHeight", {
  configurable: true,
  get() {
    return mockSize.h;
  },
});
afterAll(() => {
  if (widthDesc) Object.defineProperty(window.Element.prototype, "clientWidth", widthDesc);
  else delete window.Element.prototype.clientWidth;
  if (heightDesc) Object.defineProperty(window.Element.prototype, "clientHeight", heightDesc);
  else delete window.Element.prototype.clientHeight;
});

const parsePoints = (pointsAttr) =>
  (pointsAttr || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((pair) => pair.split(",").map(Number));

describe("PlanCanvas blank-canvas regression (PR #862 fix round 2)", () => {
  let container;
  let root;

  const renderCanvas = () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    flangeCalls.count = 0;
    act(() => {
      root.render(
        <PlanCanvas
          design={fccuDesign}
          tool="select"
          selection={null}
          dispatch={vi.fn()}
          autoFitKey="fccu-fixture:level_1"
          labelSourceProjectId="design_mwjvt635_lmexii"
        />,
      );
    });
  };

  afterEach(() => {
    if (root) act(() => root.unmount());
    root = null;
    container?.remove();
    container = null;
    mockSize = { w: 0, h: 0 };
  });

  const assertPlanContentVisible = () => {
    const polylines = [...container.querySelectorAll("polyline")];
    const polygons = [...container.querySelectorAll("polygon")];
    const grid = container.querySelector('rect[fill="url(#designer-grid)"]');
    expect(grid, "grid rect present").not.toBeNull();
    // 91 pipe runs in the fixture; every run draws a polyline.
    expect(polylines.length, "pipe polylines rendered").toBeGreaterThan(50);
    // 4 rooms render as polygons (room glyphs add more).
    expect(polygons.length, "room polygons rendered").toBeGreaterThanOrEqual(4);
    // Coordinates finite, and after auto-fit the bulk of pipe points
    // land inside the pane (a DEFAULT_VIEW-only frame — the live
    // symptom — puts them thousands of px off-screen).
    let finite = 0;
    let onPane = 0;
    let total = 0;
    for (const pl of polylines) {
      for (const [x, y] of parsePoints(pl.getAttribute("points"))) {
        total += 1;
        if (Number.isFinite(x) && Number.isFinite(y)) {
          finite += 1;
          if (x >= -50 && x <= mockSize.w + 50 && y >= -50 && y <= mockSize.h + 50) onPane += 1;
        }
      }
    }
    expect(finite, "all pipe points finite").toBe(total);
    expect(onPane / total, "most pipe points on pane after fit").toBeGreaterThan(0.5);
    // Flange glyphs survive the hoist: one glyph per flange the
    // domain model reports for layer-visible runs.
    const expectedFlanges = realConnectionFlanges(fccuDesign).length;
    const glyphs = container.querySelectorAll('[data-testid^="pipe-flange-"]');
    expect(glyphs.length, "flange glyphs rendered").toBe(expectedFlanges);
  };

  it("renders plan content at desktop width (1200x800)", () => {
    mockSize = { w: 1200, h: 800 };
    renderCanvas();
    assertPlanContentVisible();
  }, 30000);

  it("renders plan content at phone width (360x640)", () => {
    mockSize = { w: 360, h: 640 };
    renderCanvas();
    assertPlanContentVisible();
  }, 30000);

  it("computes connection flanges once per design, not once per pipe", () => {
    mockSize = { w: 360, h: 640 };
    // Cold cache: the mount must pay exactly one grouping
    // computation through connectionFlangesByRun (allow one spare
    // for a double-invoked render under test act flushing). The
    // regression scanned per pipe per pass: ~91 computations per
    // pass, several passes per mount.
    __resetElevationCache();
    renderCanvas();
    const stats = elevationCacheStats();
    expect(stats.flangeComputations).toBeGreaterThanOrEqual(1);
    expect(stats.flangeComputations).toBeLessThanOrEqual(2);
    // PlanCanvas itself never calls the raw whole-design scan —
    // renderPipe reads the grouped map. A regression to per-pipe
    // direct calls would spike this counter past 90.
    expect(flangeCalls.count).toBeLessThanOrEqual(2);
  }, 30000);
});
