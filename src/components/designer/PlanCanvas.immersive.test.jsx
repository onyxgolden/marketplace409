// @vitest-environment jsdom

// Phone immersive mode, canvas half (Jason's S26+ report 2026-12-13:
// the top chrome eats ~25% of the phone screen; zooming in should
// get it out of the way). PlanCanvas owns the trigger: it tracks the
// last fit scale and reports "zoomed past fit" with hysteresis
// (enter > fit × 1.25, exit ≤ fit × 1.08) so chrome cannot flicker
// at the boundary. When the screen passes immersive=true, the label
// overlays compact: the Hidden-labels disclosure collapses to a
// count chip (tap reopens the SAME disclosure), the Labels control
// shrinks (tap targets stay ≥44px). Framing integrity: a canvas
// resize while zoomed (chrome collapsing grows the canvas) never
// reframes — the user's view is untouched (#862 contract).

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import PlanCanvas from "./PlanCanvas";
import fccuDesign from "../../../public/phone-fixture/fccu-design-snapshot.json";
import { createEmptyDesign, addWall } from "@/domains/roomDesigner/designerDocument";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// Same size-stub harness as PlanCanvas.labelEngine.test.jsx.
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

// Wheel zoom commits on the next animation frame (gesture scheduler).
let rafQueue = new Map();
let rafSeq = 0;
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

function wheel(container, ticks) {
  const svg = container.querySelector("svg");
  for (let i = 0; i < Math.abs(ticks); i += 1) {
    act(() => {
      svg.dispatchEvent(
        new window.WheelEvent("wheel", {
          bubbles: true,
          deltaY: ticks > 0 ? -100 : 100,
          clientX: 150,
          clientY: 300,
        }),
      );
    });
    fireFrames();
  }
}

describe("PlanCanvas phone immersive trigger + overlays", () => {
  let container;
  let root;
  let onZoomedChange;

  const renderCanvas = (props = {}) => {
    if (!root) {
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      onZoomedChange = vi.fn();
    }
    act(() => {
      root.render(
        <PlanCanvas
          design={fccuDesign}
          tool="select"
          selection={null}
          dispatch={vi.fn()}
          autoFitKey="immersive-fixture:level1"
          onZoomedChange={onZoomedChange}
          {...props}
        />,
      );
    });
  };

  afterEach(() => {
    if (root) act(() => root.unmount());
    container?.remove();
    root = null;
    container = null;
  });

  it("at fit view: not zoomed, full Hidden-labels disclosure, no chip", () => {
    installRafMock();
    mockSize = { w: 300, h: 600 };
    renderCanvas();
    expect(onZoomedChange).not.toHaveBeenCalledWith(true);
    const controls = container.querySelector('[data-testid="label-engine-controls"]');
    expect(controls).not.toBeNull();
    expect(controls.getAttribute("data-immersive")).toBeNull();
    expect(container.querySelector('[data-testid="hidden-labels-chip"]')).toBeNull();
    const details = container.querySelector("details");
    expect(details).not.toBeNull();
    expect(details.textContent).toMatch(/Hidden labels \(\d+\)/);
    // The Labels caption is present in the expanded control.
    expect(controls.textContent).toContain("Labels:");
  });

  it("zooming past fit ×1.25 reports zoomed; hysteresis holds until ≤ fit ×1.08", () => {
    installRafMock();
    mockSize = { w: 300, h: 600 };
    renderCanvas();
    onZoomedChange.mockClear();
    // One wheel tick = ×1.12. Two ticks = ×1.2544 — just past the
    // 1.25 enter threshold.
    wheel(container, 2);
    expect(onZoomedChange).toHaveBeenCalledWith(true);
    onZoomedChange.mockClear();
    // One tick back out (×1.12 net) is inside the hysteresis band:
    // still zoomed, no flicker report.
    wheel(container, -1);
    expect(onZoomedChange).not.toHaveBeenCalledWith(false);
    // Back to fit scale: exits.
    wheel(container, -1);
    expect(onZoomedChange).toHaveBeenCalledWith(false);
  });

  it("immersive: chip replaces the disclosure; tap reopens the same disclosure; Close returns to the chip", () => {
    installRafMock();
    mockSize = { w: 300, h: 600 };
    renderCanvas({ immersive: true });
    const chip = container.querySelector('[data-testid="hidden-labels-chip"]');
    expect(chip).not.toBeNull();
    expect(chip.textContent).toMatch(/\d+ hidden/);
    expect(chip.className).toContain("min-h-[44px]");
    expect(container.querySelector("details")).toBeNull();
    // Compact Labels control: caption gone, tap targets stay ≥44px.
    const controls = container.querySelector('[data-testid="label-engine-controls"]');
    expect(controls.getAttribute("data-immersive")).toBe("true");
    expect(controls.textContent).not.toContain("Labels:");
    for (const btn of controls.querySelectorAll("button")) {
      expect(btn.className).toContain("min-h-[44px]");
    }
    // Tap the chip: the existing disclosure mounts and opens.
    act(() => {
      chip.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    const details = container.querySelector("details");
    expect(details).not.toBeNull();
    expect(details.open).toBe(true);
    expect(details.textContent).toMatch(/Hidden labels \(\d+\)/);
    expect(container.querySelector('[data-testid="hidden-labels-chip"]')).toBeNull();
    // Close returns to the chip, not the closed 256px box.
    const closeBtn = details.querySelector('button[aria-label="Close hidden labels"]');
    act(() => {
      closeBtn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector("details")).toBeNull();
    expect(container.querySelector('[data-testid="hidden-labels-chip"]')).not.toBeNull();
  });

  it("immersive: closing via the summary also returns to the chip", () => {
    installRafMock();
    mockSize = { w: 300, h: 600 };
    renderCanvas({ immersive: true });
    const chip = container.querySelector('[data-testid="hidden-labels-chip"]');
    act(() => {
      chip.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    const details = container.querySelector("details");
    expect(details.open).toBe(true);
    act(() => {
      details.querySelector("summary").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector("details")).toBeNull();
    expect(container.querySelector('[data-testid="hidden-labels-chip"]')).not.toBeNull();
  });

  it("leaving immersive restores the full disclosure (chip state resets)", () => {
    installRafMock();
    mockSize = { w: 300, h: 600 };
    renderCanvas({ immersive: true });
    expect(container.querySelector('[data-testid="hidden-labels-chip"]')).not.toBeNull();
    renderCanvas({ immersive: false });
    expect(container.querySelector('[data-testid="hidden-labels-chip"]')).toBeNull();
    expect(container.querySelector("details")).not.toBeNull();
  });

  it("framing integrity: canvas growth while zoomed (chrome collapse) never reframes the user's view", () => {    installRafMock();
    mockSize = { w: 300, h: 600 };
    let design = addWall(createEmptyDesign(), { x: 0, y: 0 }, { x: 240, y: 120 });
    if (!root) {
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      onZoomedChange = vi.fn();
    }
    act(() => {
      root.render(
        <PlanCanvas design={design} tool="select" selection={null} dispatch={vi.fn()} autoFitKey="imm:1" onZoomedChange={onZoomedChange} />,
      );
    });
    const wall = () =>
      [...container.querySelectorAll("line")].find((l) => l.getAttribute("stroke") === "#e5e7eb");
    wheel(container, 3);
    expect(onZoomedChange).toHaveBeenCalledWith(true);
    const before = { x1: wall().getAttribute("x1"), y1: wall().getAttribute("y1") };
    // Chrome collapses: the canvas grows taller. The zoomed view is
    // the user's — origin must not move (no reframe, no yank).
    mockSize = { w: 300, h: 760 };
    triggerResize();
    expect(wall().getAttribute("x1")).toBe(before.x1);
    expect(wall().getAttribute("y1")).toBe(before.y1);
  });

  it("framing integrity: Zoom Extents at the tall immersive canvas reframes when chrome returns and the canvas shrinks", () => {
    installRafMock();
    // Tall canvas = chrome collapsed (immersive). A deliberate
    // zoom-to-rect fit here is a containment promise: when chrome
    // returns and the canvas shrinks, the rect must be reframed,
    // not left cropped (the #862 stranded-center rescue cannot see
    // this case — the center stays visible while edges crop).
    mockSize = { w: 300, h: 760 };
    const design = addWall(createEmptyDesign(), { x: 0, y: 0 }, { x: 100, y: 600 });
    if (!root) {
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      onZoomedChange = vi.fn();
    }
    const renderWithZoom = (zoomRequest, immersive) => {
      act(() => {
        root.render(
          <PlanCanvas
            design={design}
            tool="select"
            selection={null}
            dispatch={vi.fn()}
            autoFitKey="imm-rect:1"
            zoomRequest={zoomRequest}
            immersive={immersive}
            onZoomedChange={onZoomedChange}
          />,
        );
      });
    };
    renderWithZoom(null, true);
    renderWithZoom({ rect: { x: 0, y: 0, widthIn: 100, heightIn: 600 }, nonce: 1 }, true);
    const wall = () =>
      [...container.querySelectorAll("line")].find((l) => l.getAttribute("stroke") === "#e5e7eb");
    const tallBottom = Number(wall().getAttribute("y2"));
    expect(tallBottom).toBeGreaterThan(600); // fitted against the 760px canvas
    expect(tallBottom).toBeLessThanOrEqual(760);
    // The zoom request exits past-fit zoom → chrome returns →
    // canvas shrinks to 600px tall.
    renderWithZoom({ rect: { x: 0, y: 0, widthIn: 100, heightIn: 600 }, nonce: 1 }, false);
    mockSize = { w: 300, h: 600 };
    triggerResize();
    const y1 = Number(wall().getAttribute("y1"));
    const y2 = Number(wall().getAttribute("y2"));
    expect(y1).toBeGreaterThanOrEqual(0);
    expect(y2).toBeLessThanOrEqual(600);
    // The reframed view IS the new fit: not past-fit zoom.
    expect(onZoomedChange).not.toHaveBeenCalledWith(true);
  });
});
