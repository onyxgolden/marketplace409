// @vitest-environment jsdom

// Phone immersive mode, screen half (Jason's S26+ report 2026-12-13:
// "top banner takes up 25% of the screen — reduce that upon zoom";
// his pick: full immersive, header rows collapse too). Contract:
// - useDesignerImmersive: phone viewport (<1024px) + zoomed past fit
//   → immersive; restore button overrides until zoom returns to fit;
//   desktop viewport never engages; the shell signal event mirrors
//   the state and unmount always clears it.
// - ImmersiveCollapsible: collapsed rows take zero height
//   (grid-rows-[0fr]) and leave hit-testing/tab order; expanded rows
//   are full height.
// - ImmersiveRestoreButton: one tap restores; ≥44px target.

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  IMMERSIVE_CHROME_EVENT,
  ImmersiveCollapsible,
  ImmersiveRestoreButton,
  ToolHint,
  useDesignerImmersive,
} from "./DesignerScreen";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function stubMatchMedia(phone) {
  window.matchMedia = (query) => ({
    matches: phone,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  });
}

describe("useDesignerImmersive", () => {
  let container;
  let root;
  let hook;
  let events;

  function renderHook() {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    events = [];
    const listener = (e) => events.push(e.detail.active);
    window.addEventListener(IMMERSIVE_CHROME_EVENT, listener);
    function Probe() {
      hook = useDesignerImmersive();
      return null;
    }
    act(() => {
      root.render(<Probe />);
    });
    return () => window.removeEventListener(IMMERSIVE_CHROME_EVENT, listener);
  }

  afterEach(() => {
    if (root) act(() => root.unmount());
    container?.remove();
    root = null;
    container = null;
    delete window.matchMedia;
  });

  it("phone + zoomed past fit → immersive, shell signal on", () => {
    stubMatchMedia(true);
    const cleanup = renderHook();
    expect(hook.phoneViewport).toBe(true);
    expect(hook.immersive).toBe(false);
    act(() => hook.onZoomedChange(true));
    expect(hook.immersive).toBe(true);
    expect(events).toContain(true);
    cleanup();
  });

  it("restore overrides until zoom returns to fit, then the next zoom re-engages", () => {
    stubMatchMedia(true);
    const cleanup = renderHook();
    act(() => hook.onZoomedChange(true));
    expect(hook.immersive).toBe(true);
    act(() => hook.restoreChrome());
    expect(hook.immersive).toBe(false);
    expect(events.at(-1)).toBe(false);
    // Still zoomed: override holds.
    act(() => hook.onZoomedChange(true));
    expect(hook.immersive).toBe(false);
    // Back to fit clears the override; zooming again re-engages.
    act(() => hook.onZoomedChange(false));
    act(() => hook.onZoomedChange(true));
    expect(hook.immersive).toBe(true);
    cleanup();
  });

  it("desktop viewport never engages, even zoomed", () => {
    stubMatchMedia(false);
    const cleanup = renderHook();
    act(() => hook.onZoomedChange(true));
    expect(hook.phoneViewport).toBe(false);
    expect(hook.immersive).toBe(false);
    expect(events).not.toContain(true);
    cleanup();
  });

  it("unmount clears the shell signal", () => {
    stubMatchMedia(true);
    const cleanup = renderHook();
    act(() => hook.onZoomedChange(true));
    expect(events.at(-1)).toBe(true);
    act(() => root.unmount());
    root = null;
    expect(events.at(-1)).toBe(false);
    cleanup();
  });
});

describe("ImmersiveCollapsible", () => {
  let container;
  let root;

  function renderCollapsible(collapsed) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <ImmersiveCollapsible collapsed={collapsed} testId="chrome-row">
          <button type="button">Row action</button>
        </ImmersiveCollapsible>,
      );
    });
    return container.querySelector('[data-testid="chrome-row"]');
  }

  afterEach(() => {
    if (root) act(() => root.unmount());
    container?.remove();
    root = null;
    container = null;
  });

  it("expanded: full height row, content interactive", () => {
    const row = renderCollapsible(false);
    expect(row.className).toContain("grid-rows-[1fr]");
    expect(row.getAttribute("data-collapsed")).toBeNull();
    expect(row.textContent).toContain("Row action");
    expect(row.firstChild.className).not.toContain("invisible");
  });

  it("collapsed: zero-height row, out of hit-testing and tab order", () => {
    const row = renderCollapsible(true);
    expect(row.className).toContain("grid-rows-[0fr]");
    expect(row.getAttribute("data-collapsed")).toBe("true");
    expect(row.getAttribute("aria-hidden")).toBe("true");
    expect(row.firstChild.className).toContain("invisible");
    expect(row.firstChild.className).toContain("pointer-events-none");
    // Children stay mounted (row state survives collapse/expand).
    expect(row.textContent).toContain("Row action");
  });

  // FR1 advisory: the collapse wrapper must not clip popovers inside
  // the EXPANDED row. Overflow is hidden only while collapsed or
  // animating; once the expand transition settles it goes visible.
  // (jsdom cannot measure paint clipping, so the class contract is
  // the verifiable proxy: overflow-visible on the wrapper is what
  // lets an absolutely-positioned popover paint below the row.)
  it("expanded and settled: wrapper is overflow-visible so row popovers are not clipped", () => {
    const row = renderCollapsible(false);
    expect(row.firstChild.className).toContain("overflow-visible");
    expect(row.firstChild.className).not.toContain("overflow-hidden");
  });

  it("collapse clips immediately; expand clips until the transition settles, then releases", () => {
    const row = renderCollapsible(false);
    expect(row.firstChild.className).toContain("overflow-visible");
    act(() => {
      root.render(
        <ImmersiveCollapsible collapsed testId="chrome-row">
          <button type="button">Row action</button>
        </ImmersiveCollapsible>,
      );
    });
    expect(row.firstChild.className).toContain("overflow-hidden");
    act(() => {
      root.render(
        <ImmersiveCollapsible collapsed={false} testId="chrome-row">
          <button type="button">Row action</button>
        </ImmersiveCollapsible>,
      );
    });
    // Mid-expand: still clipping (content must not spill over the
    // canvas while the row animates open).
    expect(row.firstChild.className).toContain("overflow-hidden");
    act(() => {
      const event = new window.Event("transitionend", { bubbles: true });
      Object.defineProperty(event, "propertyName", { value: "grid-template-rows" });
      row.dispatchEvent(event);
    });
    expect(row.firstChild.className).toContain("overflow-visible");
    expect(row.firstChild.className).not.toContain("overflow-hidden");
  });

  it("expand settles via the timeout fallback if transitionend never fires", () => {
    vi.useFakeTimers();
    try {
      const row = renderCollapsible(true);
      act(() => {
        root.render(
          <ImmersiveCollapsible collapsed={false} testId="chrome-row">
            <button type="button">Row action</button>
          </ImmersiveCollapsible>,
        );
      });
      expect(row.firstChild.className).toContain("overflow-hidden");
      act(() => {
        vi.advanceTimersByTime(350);
      });
      expect(row.firstChild.className).toContain("overflow-visible");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ToolHint", () => {
  const tool = { label: "Select", hint: "Click to select · drag endpoints & furniture" };

  function renderHint(immersive) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(<ToolHint tool={tool} immersive={immersive} />);
    });
    return { container, root };
  }

  it("visible at fit view with the tool's hint text", () => {
    const { container, root } = renderHint(false);
    const hint = container.querySelector('[data-testid="tool-hint"]');
    expect(hint).not.toBeNull();
    expect(hint.className).toContain("opacity-100");
    expect(hint.textContent).toContain("Select:");
    expect(hint.textContent).toContain("Click to select");
    act(() => root.unmount());
    container.remove();
  });

  it("hidden in immersive mode (no overlap under the Labels control)", () => {
    const { container, root } = renderHint(true);
    const hint = container.querySelector('[data-testid="tool-hint"]');
    expect(hint.className).toContain("opacity-0");
    expect(hint.className).toContain("pointer-events-none");
    expect(hint.getAttribute("aria-hidden")).toBe("true");
    act(() => root.unmount());
    container.remove();
  });
});

describe("ImmersiveRestoreButton", () => {
  it("one tap restores; target is ≥44px", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const onRestore = vi.fn();
    act(() => {
      root.render(<ImmersiveRestoreButton onRestore={onRestore} />);
    });
    const btn = container.querySelector('[data-testid="immersive-restore"]');
    expect(btn).not.toBeNull();
    expect(btn.className).toContain("min-h-[44px]");
    act(() => {
      btn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    expect(onRestore).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
    container.remove();
  });
});
