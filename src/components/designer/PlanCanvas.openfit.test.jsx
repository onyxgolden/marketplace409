// @vitest-environment jsdom

// Open-time auto-fit, all viewport sizes: the Designer starts with the
// full drawing visible on computer AND phone. Covers the cases the
// phone-only fit missed: desktop open/switch, and content arriving after
// first render under an identity whose fit never landed (the async
// project load landing after an empty first render). Once a fit lands,
// edits never refit, and a user interaction that MOVES THE VIEW before
// the fit cancels it for that identity — the view is the user's from
// then on. A tap/select that leaves the view untouched does NOT cancel
// it: the fit still lands when the design arrives (a phone tap on the
// zoomed-in pre-fit view must not strand the canvas — Jason's S26+
// report, 2026-11-23).

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PlanCanvas from "./PlanCanvas";
import {
  addWall,
  createEmptyDesign,
} from "@/domains/roomDesigner/designerDocument";

// PlanCanvas measures its wrapper via clientWidth/clientHeight (read once
// in an effect) and a ResizeObserver callback. jsdom reports 0 for every
// element, so both are stubbed: the size comes from a mutable mock the
// tests set before rendering, and ResizeObserver callbacks are captured
// so a test can fire a "resize" by hand.
let mockSize = { w: 0, h: 0 };
const roCallbacks = [];
window.ResizeObserver = class {
  constructor(cb) {
    roCallbacks.push(cb);
  }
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

function triggerResize() {
  act(() => {
    for (const cb of roCallbacks) cb();
  });
}

// Wheel zoom now commits via the gesture frame scheduler (D2 Gate 5):
// a dispatched wheel event lands on the next animation frame, not
// synchronously. Tests queue frames manually (same shape as
// PlanCanvas.pinchRaf.test.jsx) and call fireFrames() after wheel
// dispatches before reading post-wheel geometry.
let rafQueue = new Map();
let rafSeq = 0;
const realRaf = window.requestAnimationFrame;
const realCancelRaf = window.cancelAnimationFrame;

function installRafMock() {
  rafQueue = new Map();
  rafSeq = 0;
  window.requestAnimationFrame = (cb) => {
    const id = ++rafSeq;
    rafQueue.set(id, cb);
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    rafQueue.delete(id);
  };
}

function fireFrames() {
  const pending = [...rafQueue.values()];
  rafQueue.clear();
  act(() => {
    for (const cb of pending) cb(0);
  });
}

// The wall's solid segment: stroke #e5e7eb (dimension lines use #9ca3af).
function wallLine(container, index = 0) {
  const lines = [...container.querySelectorAll("line")].filter(
    (l) => l.getAttribute("stroke") === "#e5e7eb",
  );
  return lines[index];
}
const coords = (line) => ({
  x1: Number(line.getAttribute("x1")),
  y1: Number(line.getAttribute("y1")),
  x2: Number(line.getAttribute("x2")),
  y2: Number(line.getAttribute("y2")),
});

// 7680 x 5280 in of content: two horizontal walls at the extremes.
function largeDesign() {
  let design = addWall(createEmptyDesign(), { x: 0, y: 0 }, { x: 7680, y: 0 });
  design = addWall(design, { x: 0, y: 5280 }, { x: 7680, y: 5280 });
  return design;
}

describe("PlanCanvas open-time fit (all sizes)", () => {
  let container;
  let root;

  const renderCanvas = (design, props = {}) => {
    if (!root) {
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
    }
    act(() => {
      root.render(
        <PlanCanvas design={design} tool="select" selection={null} dispatch={vi.fn()} {...props} />,
      );
    });
  };

  beforeEach(() => {
    installRafMock();
  });

  afterEach(() => {
    if (root) act(() => root.unmount());
    root = null;
    container?.remove();
    container = null;
    roCallbacks.length = 0;
    mockSize = { w: 0, h: 0 };
    window.requestAnimationFrame = realRaf;
    window.cancelAnimationFrame = realCancelRaf;
  });

  it("fits a large drawing on a desktop canvas, 48px margin", () => {
    mockSize = { w: 1200, h: 800 };
    renderCanvas(largeDesign(), { autoFitKey: "p1:level1" });
    // avail = 1104 x 704; height limits: scale = 704 / 5280.
    const scale = 704 / 5280;
    const first = coords(wallLine(container, 0));
    expect(first.x1).toBeCloseTo(88, 6);
    expect(first.x2).toBeCloseTo(1112, 6);
    expect(first.y1).toBeCloseTo(48, 6);
    const second = coords(wallLine(container, 1));
    expect(second.y1).toBeCloseTo(752, 6);
    for (const c of [first, second]) {
      expect(c.x1).toBeGreaterThanOrEqual(0);
      expect(c.x2).toBeLessThanOrEqual(1200);
      expect(c.y1).toBeGreaterThanOrEqual(0);
      expect(c.y1).toBeLessThanOrEqual(800);
    }
  });

  it("fits on a desktop level switch", () => {
    mockSize = { w: 1200, h: 800 };
    const small = addWall(createEmptyDesign(), { x: 0, y: 0 }, { x: 200, y: 100 });
    renderCanvas(small, { autoFitKey: "p1:level1" });
    renderCanvas(largeDesign(), { autoFitKey: "p1:level2" });
    const first = coords(wallLine(container, 0));
    expect(first.x1).toBeCloseTo(88, 6);
    expect(first.x2).toBeCloseTo(1112, 6);
  });

  it("fits the async load: empty mount, then content under the same identity", () => {
    mockSize = { w: 390, h: 700 };
    renderCanvas(createEmptyDesign(), { autoFitKey: "p1:level1" });
    // The empty attempt leaves the identity pending, not settled.
    expect(container.textContent).toContain("Start your floor plan");
    renderCanvas(largeDesign(), { autoFitKey: "p1:level1" });
    const first = coords(wallLine(container, 0));
    expect(first.x1).toBeCloseTo(24, 6);
    expect(first.x2).toBeCloseTo(366, 6);
  });

  it("fits the async load on desktop under the same identity", () => {
    mockSize = { w: 1200, h: 800 };
    renderCanvas(createEmptyDesign(), { autoFitKey: "p1:level1" });
    renderCanvas(largeDesign(), { autoFitKey: "p1:level1" });
    const first = coords(wallLine(container, 0));
    expect(first.x1).toBeCloseTo(88, 6);
    expect(first.x2).toBeCloseTo(1112, 6);
  });

  it("does not refit once settled, even as content grows under the same identity", () => {
    mockSize = { w: 1200, h: 800 };
    let design = addWall(createEmptyDesign(), { x: 0, y: 0 }, { x: 200, y: 100 });
    renderCanvas(design, { autoFitKey: "p1:level1" });
    // Settled fit: scale = 1104 / 200 = 5.52, ox = 48, oy = 124.
    expect(coords(wallLine(container))).toEqual({ x1: 48, y1: 124, x2: 1152, y2: 676 });
    design = addWall(design, { x: 2000, y: 0 }, { x: 2240, y: 120 });
    renderCanvas(design, { autoFitKey: "p1:level1" });
    expect(coords(wallLine(container, 0))).toEqual({ x1: 48, y1: 124, x2: 1152, y2: 676 });
  });

  it("a view-changing interaction before the fit cancels it on desktop too", () => {
    mockSize = { w: 0, h: 0 };
    const design = addWall(createEmptyDesign(), { x: 0, y: 0 }, { x: 240, y: 120 });
    renderCanvas(design, { autoFitKey: "p1:level1" });
    const svg = container.querySelector("svg");
    // Wheel-zoom moves the view before the canvas is measured: the fit
    // is cancelled and the view stays the user's (wheeled) one, no yank.
    act(() => {
      svg.dispatchEvent(
        new window.WheelEvent("wheel", {
          bubbles: true,
          deltaY: -100,
          clientX: 100,
          clientY: 100,
        }),
      );
    });
    // Wheel zoom commits on the next frame (D2 Gate 5 scheduler).
    fireFrames();
    mockSize = { w: 1200, h: 800 };
    triggerResize();
    // Wheeled view: scale 1.6 * 1.12 = 1.792 around (100, 100) →
    // ox = oy = 100 - 40 * 1.12 = 55.2.
    const wheeled = coords(wallLine(container));
    expect(wheeled.x1).toBeCloseTo(55.2, 3);
    expect(wheeled.y1).toBeCloseTo(55.2, 3);
    expect(wheeled.x2).toBeCloseTo(485.28, 3);
    expect(wheeled.y2).toBeCloseTo(270.24, 3);
  });

  it("a bare pointerdown that does not move the view does not cancel the fit", () => {
    mockSize = { w: 0, h: 0 };
    const design = addWall(createEmptyDesign(), { x: 0, y: 0 }, { x: 240, y: 120 });
    renderCanvas(design, { autoFitKey: "p1:level1" });
    const svg = container.querySelector("svg");
    act(() => {
      svg.dispatchEvent(
        new window.PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          clientX: 100,
          clientY: 100,
        }),
      );
    });
    mockSize = { w: 1200, h: 800 };
    triggerResize();
    // A tap selects nothing and moves nothing, so the fit still lands:
    // avail 1104 x 704 over 240 x 120 → scale 1104/240 = 4.6, ox = 48.
    expect(coords(wallLine(container)).x1).toBeCloseTo(48, 6);
    expect(coords(wallLine(container)).x2).toBeCloseTo(1152, 6);
  });

  it("phone open sequence: empty mount, load with a new identity, still fits", () => {
    mockSize = { w: 390, h: 700 };
    renderCanvas(createEmptyDesign(), { autoFitKey: "p1:pending" });
    renderCanvas(largeDesign(), { autoFitKey: "p1:level1" });
    const first = coords(wallLine(container, 0));
    expect(first.x1).toBeCloseTo(24, 6);
    expect(first.x2).toBeCloseTo(366, 6);
  });

  // P689-001: settlement belongs to the current activation of an identity,
  // not a remembered matching string. A → B(pending) → A must fit again on
  // the return, on desktop and phone, whatever made B pending.
  it("fits A again after an empty B on desktop", () => {
    mockSize = { w: 1200, h: 800 };
    renderCanvas(largeDesign(), { autoFitKey: "A" });
    expect(coords(wallLine(container)).x1).toBeCloseTo(88, 6);
    renderCanvas(createEmptyDesign(), { autoFitKey: "B" });
    renderCanvas(largeDesign(), { autoFitKey: "A" });
    expect(coords(wallLine(container)).x1).toBeCloseTo(88, 6);
  });

  it("fits A again after an empty B on phone", () => {
    mockSize = { w: 390, h: 700 };
    renderCanvas(largeDesign(), { autoFitKey: "A" });
    expect(coords(wallLine(container)).x1).toBeCloseTo(24, 6);
    renderCanvas(createEmptyDesign(), { autoFitKey: "B" });
    renderCanvas(largeDesign(), { autoFitKey: "A" });
    const first = coords(wallLine(container));
    expect(first.x1).toBeCloseTo(24, 6);
    expect(first.x2).toBeCloseTo(366, 6);
  });

  it("fits A again after a cancelled B on desktop", () => {
    mockSize = { w: 1200, h: 800 };
    renderCanvas(largeDesign(), { autoFitKey: "A" });
    expect(coords(wallLine(container)).x1).toBeCloseTo(88, 6);
    // Drive the canvas unmeasured, then let B arrive and be cancelled by
    // a view-changing interaction (wheel zoom) before any fit can land.
    mockSize = { w: 0, h: 0 };
    triggerResize();
    renderCanvas(largeDesign(), { autoFitKey: "B" });
    const svg = container.querySelector("svg");
    act(() => {
      svg.dispatchEvent(
        new window.WheelEvent("wheel", {
          bubbles: true,
          deltaY: -100,
          clientX: 100,
          clientY: 100,
        }),
      );
    });
    // Wheel zoom commits on the next frame (D2 Gate 5 scheduler).
    fireFrames();
    mockSize = { w: 1200, h: 800 };
    triggerResize();
    // B stays on the wheeled view (scale 1.792 around (100, 100) →
    // ox = 55.2), not fitted.
    expect(coords(wallLine(container)).x1).toBeCloseTo(55.2, 3);
    // Returning to A is a fresh activation: it fits again, and B's
    // cancellation does not poison it.
    renderCanvas(largeDesign(), { autoFitKey: "A" });
    expect(coords(wallLine(container)).x1).toBeCloseTo(88, 6);
  });

  it("fits A again after an unmeasured B on desktop", () => {
    mockSize = { w: 1200, h: 800 };
    renderCanvas(largeDesign(), { autoFitKey: "A" });
    expect(coords(wallLine(container)).x1).toBeCloseTo(88, 6);
    // B arrives while the canvas is unmeasured, so no fit can land for
    // it; A returns while still unmeasured, and only then is the canvas
    // measured — the pending return-to-A fit must land on measurement.
    mockSize = { w: 0, h: 0 };
    triggerResize();
    renderCanvas(largeDesign(), { autoFitKey: "B" });
    renderCanvas(largeDesign(), { autoFitKey: "A" });
    mockSize = { w: 1200, h: 800 };
    triggerResize();
    expect(coords(wallLine(container)).x1).toBeCloseTo(88, 6);
  });

  // #862 Check 1: a fit that lands against a pre-settle canvas size
  // (the wrapper measured far taller than its visible size while the
  // layout chain was content-driven) framed the plan in the tall
  // virtual canvas; at the settled size the plan sat below the fold.
  // When a resize strands the plan's center off-screen, the settled
  // fit reframes its stored bounds at the new size.
  it("reframes the settled fit when a resize strands the plan off-screen", () => {
    mockSize = { w: 1200, h: 2900 };
    renderCanvas(largeDesign(), { autoFitKey: "p1:level1" });
    // Fit at the tall size: scale = 1104 / 7680, second wall far below
    // an 800px fold.
    expect(coords(wallLine(container, 1)).y1).toBeGreaterThan(800);
    mockSize = { w: 1200, h: 800 };
    triggerResize();
    // Reframed at the settled size: identical to a fit computed there.
    const first = coords(wallLine(container, 0));
    expect(first.x1).toBeCloseTo(88, 6);
    expect(first.x2).toBeCloseTo(1112, 6);
    expect(first.y1).toBeCloseTo(48, 6);
    expect(coords(wallLine(container, 1)).y1).toBeCloseTo(752, 6);
  });

  // The v1 contract (pinned by PlanCanvas.phonefit): a resize that
  // keeps the plan visible does not refit — orientation changes and
  // window resizes leave the settled framing alone.
  it("a resize that keeps the plan's center visible does not reframe", () => {
    mockSize = { w: 1200, h: 800 };
    renderCanvas(largeDesign(), { autoFitKey: "p1:level1" });
    // Fit: scale 704 / 5280, plan center on screen at (600, 400).
    mockSize = { w: 1200, h: 600 };
    triggerResize();
    const first = coords(wallLine(container, 0));
    expect(first.x1).toBeCloseTo(88, 6);
    expect(first.y1).toBeCloseTo(48, 6);
    expect(coords(wallLine(container, 1)).y1).toBeCloseTo(752, 6);
  });

  it("a resize after a user wheel-zoom does not reframe (the view is the user's)", () => {
    mockSize = { w: 1200, h: 800 };
    renderCanvas(largeDesign(), { autoFitKey: "p1:level1" });
    const svg = container.querySelector("svg");
    act(() => {
      svg.dispatchEvent(
        new window.WheelEvent("wheel", {
          bubbles: true,
          deltaY: -100,
          clientX: 100,
          clientY: 100,
        }),
      );
    });
    fireFrames();
    // Wheeled: scale 704/5280 * 1.12 around (100, 100) → ox 86.56, oy 41.76.
    expect(coords(wallLine(container)).x1).toBeCloseTo(86.56, 3);
    expect(coords(wallLine(container)).y1).toBeCloseTo(41.76, 3);
    mockSize = { w: 1200, h: 600 };
    triggerResize();
    // No reframe: the wheeled view is untouched by the resize.
    expect(coords(wallLine(container)).x1).toBeCloseTo(86.56, 3);
    expect(coords(wallLine(container)).y1).toBeCloseTo(41.76, 3);
  });

  // #862 Check 1: Zoom Extents clamped its scale to MIN_SCALE (0.35),
  // so a plan needing a smaller fit scale could never be framed — it
  // cropped to the plan center. The zoom-request path must use the
  // containment-safe floor and frame the whole rect.
  it("Zoom Extents frames a plan larger than MIN_SCALE allows", () => {
    mockSize = { w: 1200, h: 800 };
    renderCanvas(largeDesign(), { autoFitKey: "p1:level1" });
    renderCanvas(largeDesign(), {
      autoFitKey: "p1:level1",
      zoomRequest: { rect: { x: 0, y: 0, widthIn: 7680, heightIn: 5280 }, nonce: 1 },
    });
    const first = coords(wallLine(container, 0));
    expect(first.x1).toBeCloseTo(88, 6);
    expect(first.x2).toBeCloseTo(1112, 6);
    expect(first.y1).toBeCloseTo(48, 6);
    expect(coords(wallLine(container, 1)).y1).toBeCloseTo(752, 6);
  });

  it("a resize after a zoom request does not yank the view back to the open-time fit", () => {
    mockSize = { w: 1200, h: 800 };
    renderCanvas(largeDesign(), { autoFitKey: "p1:level1" });
    renderCanvas(largeDesign(), {
      autoFitKey: "p1:level1",
      zoomRequest: { rect: { x: 0, y: 0, widthIn: 240, heightIn: 120 }, nonce: 1 },
    });
    // Zoomed to the small rect: scale 1104 / 240 = 4.6, ox 48, oy 124.
    expect(coords(wallLine(container)).x1).toBeCloseTo(48, 6);
    expect(coords(wallLine(container)).y1).toBeCloseTo(124, 6);
    mockSize = { w: 1200, h: 600 };
    triggerResize();
    // The deliberate zoom survives the resize (no fit reframe).
    expect(coords(wallLine(container)).x1).toBeCloseTo(48, 6);
    expect(coords(wallLine(container)).y1).toBeCloseTo(124, 6);
  });

  it("a refit after returning to A settles the new activation: later edits do not refit", () => {
    mockSize = { w: 1200, h: 800 };
    renderCanvas(largeDesign(), { autoFitKey: "A" });
    renderCanvas(createEmptyDesign(), { autoFitKey: "B" });
    renderCanvas(largeDesign(), { autoFitKey: "A" });
    expect(coords(wallLine(container)).x1).toBeCloseTo(88, 6);
    // Growing the drawing under the returned activation must not refit:
    // a refit would move x1 to 150 (scale 704/6000 on the taller content).
    let design = largeDesign();
    design = addWall(design, { x: 0, y: 6000 }, { x: 7680, y: 6000 });
    renderCanvas(design, { autoFitKey: "A" });
    expect(coords(wallLine(container)).x1).toBeCloseTo(88, 6);
  });
});
