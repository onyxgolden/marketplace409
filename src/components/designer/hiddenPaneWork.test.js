// hiddenPaneWork — the rebuild-deferral policy behind the phone
// scroll-freeze fix (FCCU Designer, Jason's live report 2026-11-21:
// scrolling to the 3D picker froze four times, 10-15s each).
//
// Two main-thread hogs were verified in DesignerViewport3D: (a) the
// animate loop rendered the full FCCU scene 60x/s into a hidden pane
// (since subsumed by the D2 hidden-pane render skip and PR #850's
// paint gate — the original PR #851 shouldRenderFrame gate and its 4
// tests were dropped in the transplant for exactly that reason, not
// as removed coverage; the render guard's behavior is covered by the
// framing harness's no-hidden-render regression); (b) every design
// change ran a synchronous buildThreeScene rebuild (120ms debounce)
// on the main thread, hidden or not. This module is the narrowest
// testable boundary for (b)'s fix:
//
// - createDeferredRebuild: a rebuild requested while the pane is
//   hidden is deferred (not run); becoming visible makes exactly one
//   rebuild due, however many requests piled up while hidden
//   (coalesced).
//
// The component wires the deferred-rebuild machine into the rebuild
// effect (fire-time visibility check) + the ResizeObserver's
// hidden->visible transition. Those wirings are covered by the
// mounted-viewport deferral tests in
// DesignerViewport3D.framing.test.jsx.

import { describe, expect, it } from "vitest";
import { createDeferredRebuild } from "./hiddenPaneWork";

describe("createDeferredRebuild", () => {
  it("a rebuild requested while visible runs immediately and never defers", () => {
    const rebuild = createDeferredRebuild();
    expect(rebuild.requestRebuild(true)).toBe("run");
    expect(rebuild.isDeferred()).toBe(false);
    expect(rebuild.noteBecameVisible()).toBe(false);
  });

  it("a rebuild requested while hidden defers, and becoming visible makes exactly one rebuild due", () => {
    const rebuild = createDeferredRebuild();
    expect(rebuild.requestRebuild(false)).toBe("defer");
    expect(rebuild.isDeferred()).toBe(true);
    expect(rebuild.noteBecameVisible()).toBe(true);
    // One-shot: the due rebuild is consumed, not re-reported.
    expect(rebuild.isDeferred()).toBe(false);
    expect(rebuild.noteBecameVisible()).toBe(false);
  });

  it("many requests while hidden coalesce into a single rebuild on show", () => {
    const rebuild = createDeferredRebuild();
    expect(rebuild.requestRebuild(false)).toBe("defer");
    expect(rebuild.requestRebuild(false)).toBe("defer");
    expect(rebuild.requestRebuild(false)).toBe("defer");
    expect(rebuild.noteBecameVisible()).toBe(true);
    expect(rebuild.noteBecameVisible()).toBe(false);
  });

  it("becoming visible with nothing deferred makes no rebuild due", () => {
    const rebuild = createDeferredRebuild();
    expect(rebuild.noteBecameVisible()).toBe(false);
    expect(rebuild.noteBecameVisible()).toBe(false);
  });

  it("a hide-show cycle with no intervening request makes no rebuild due", () => {
    const rebuild = createDeferredRebuild();
    expect(rebuild.requestRebuild(true)).toBe("run");
    expect(rebuild.noteBecameVisible()).toBe(false);
  });

  it("a request while visible clears a stale deferred flag", () => {
    const rebuild = createDeferredRebuild();
    expect(rebuild.requestRebuild(false)).toBe("defer");
    expect(rebuild.isDeferred()).toBe(true);
    // The pane became visible through a path that already ran the build
    // (e.g. a fresh effect run): a later visible request must not leave a
    // stale deferred flag behind to fire a duplicate build.
    expect(rebuild.requestRebuild(true)).toBe("run");
    expect(rebuild.isDeferred()).toBe(false);
    expect(rebuild.noteBecameVisible()).toBe(false);
  });
});
