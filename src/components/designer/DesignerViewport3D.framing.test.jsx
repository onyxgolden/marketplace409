// @vitest-environment jsdom
//
// DesignerViewport3D framing + escape-path regressions (PR #850 fix
// round 5, live-check defects 2026-12-12):
//
// 1. Sky-only default Orbit framing: the one-time camera framing was
//    keyed to the MOUNT, so a design loaded into an already-framed
//    viewport (project switch, level switch, recovery load) kept the
//    previous design's camera — on the FCCU plot plan (bounds center
//    ~3918,2710) that left the creation pose looking at empty sky.
//    Framing is now keyed to the design identity (autoFitKey): a
//    replaced design re-frames on its own bounds; edits within one
//    identity never move the camera.
//
// 2. Escape-mid-build console errors: OrbitControls stayed enabled
//    while the pane was hidden and in first-person modes, so a
//    pointer event racing the view switch reached three.js's
//    unguarded setPointerCapture with a cancelled pointer id
//    (InvalidStateError). Controls are now inert while hidden and
//    in Walk/Fly (orbitControlsEnabledFor), drags end on hide, and
//    first-person presses never reach OrbitControls.
//
// Fix round 6 (FR5 verdict P2 + advisories): the "not framed yet"
// state was null, which is also the omitted-autoFitKey identity —
// null !== null is false, so an omitted-key viewport never framed
// its first non-empty build. A distinct UNFRAMED sentinel restores
// the once-per-mount fallback. Drag-end restores now go through
// orbitControlsEnabledFor (never a bare true), the app pointer
// handlers return early while the pane is hidden, and the escape
// fixture covers visible-to-hidden active drags, not only a
// starts-hidden pane.
//
// Fix round 8 (FR7 verdict P2): requestPointerLock resolves
// asynchronously, and FR7 fenced only rejection — a delayed lock
// SUCCESS landing after Escape/hide/mode-switch was accepted
// unconditionally, trapping the cursor in a mode the user had
// left. Requests now carry a generation token; mode changes and
// hides invalidate the pending generation, and the acquisition
// handler releases a lock that no longer answers a pending
// generation in a state that wants it. The FR8 tests drive real
// delayed acquisitions through PointerLockControls (stubbed
// document.pointerLockElement + pointerlockchange), which the
// FR7 rejecting fixture never exercised.
//
// The viewport needs a WebGL context jsdom lacks, so THREE's
// WebGLRenderer/PMREMGenerator are stubbed; everything else (scene
// build, OrbitControls, framing math) is the real code. Camera
// framing is observed through onFloorCenterChange, which reports
// the orbit target whenever it moves.

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";

const capturedCameras = [];
const stubRenderLog = { viewports: [] };
vi.mock("three", async (importOriginal) => {
  const actual = await importOriginal();
  class StubRenderer {
    constructor() {
      this.domElement = document.createElement("canvas");
      this.shadowMap = {};
      this.toneMapping = 0;
      this.toneMappingExposure = 1;
      this.outputColorSpace = "";
      this._w = 1024;
      this._h = 640;
      this._viewport = null;
    }
    setPixelRatio() {}
    setSize(w, h) {
      this._w = w;
      this._h = h;
    }
    getSize(v) {
      v.set(this._w, this._h);
      return v;
    }
    setScissorTest() {}
    setScissor() {}
    setViewport(x, y, w, h) {
      this._viewport = { x, y, w, h };
    }
    render() {
      stubRenderLog.viewports.push(this._viewport ? { ...this._viewport } : null);
    }
    dispose() {}
  }
  class StubPMREM {
    fromScene() {
      return { texture: new actual.Texture() };
    }
    dispose() {}
  }
  class ProbingCamera extends actual.PerspectiveCamera {
    constructor(...args) {
      super(...args);
      capturedCameras.push(this);
    }
  }
  return { ...actual, WebGLRenderer: StubRenderer, PMREMGenerator: StubPMREM, PerspectiveCamera: ProbingCamera };
});

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import DesignerViewport3D, {
  frameCameraOnModel,
  orbitControlsEnabledFor,
  visibleRectFrom,
  builtTallestIn,
} from "./DesignerViewport3D.jsx";
import { buildThreeScene } from "@/domains/roomDesigner/designerThreeModel";
import { createEmptyDesign, addWall } from "@/domains/roomDesigner/designerDocument";
import { buildFccuPlotPlan } from "@/domains/roomDesigner/fccuPlotPlanSample";

let roCallback = null;
let roots = [];

beforeAll(() => {
  window.localStorage.setItem("forge-3d-quality", "low");
  window.ResizeObserver = class {
    constructor(cb) {
      roCallback = cb;
    }
    observe() {}
    disconnect() {}
  };
  const grad = { addColorStop() {} };
  const ctxStub = new Proxy(
    {},
    {
      get: (t, p) => {
        if (p === "createLinearGradient" || p === "createRadialGradient") return () => grad;
        if (p === "measureText") return () => ({ width: 10 });
        return typeof p === "string" ? () => {} : undefined;
      },
      set: () => true,
    },
  );
  HTMLCanvasElement.prototype.getContext = function () {
    return ctxStub;
  };
});

afterEach(() => {
  for (const r of roots) act(() => r.root.unmount());
  roots = [];
  document.body.innerHTML = "";
  capturedCameras.length = 0;
  stubRenderLog.viewports.length = 0;
  Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
  Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
});

/** A 20ft x 20ft room at the origin: floor center (120, 120). */
function roomDesign() {
  let d = createEmptyDesign("room");
  d = addWall(d, { x: 0, y: 0 }, { x: 240, y: 0 });
  d = addWall(d, { x: 240, y: 0 }, { x: 240, y: 240 });
  d = addWall(d, { x: 240, y: 240 }, { x: 0, y: 240 });
  d = addWall(d, { x: 0, y: 240 }, { x: 0, y: 0 });
  return d;
}

/** Plot-plan-scale bounds (the FCCU sample's extents): center (3918, 2710.5). */
function plotDesign() {
  let d = createEmptyDesign("plot");
  d = addWall(d, { x: 978, y: 426 }, { x: 6858, y: 426 });
  d = addWall(d, { x: 6858, y: 426 }, { x: 6858, y: 4995 });
  d = addWall(d, { x: 6858, y: 4995 }, { x: 978, y: 4995 });
  d = addWall(d, { x: 978, y: 4995 }, { x: 978, y: 426 });
  return d;
}

function viewportEl(design, autoFitKey, onFloorCenterChange) {
  return (
    <DesignerViewport3D
      design={design}
      autoFitKey={autoFitKey}
      selection={null}
      multiSelection={[]}
      dispatch={vi.fn()}
      onFloorCenterChange={onFloorCenterChange}
      onFirstFrameRendered={vi.fn()}
      onSceneBuildError={vi.fn()}
    />
  );
}

function mountViewport(design, autoFitKey, onFloorCenterChange) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push({ root });
  act(() => {
    root.render(viewportEl(design, autoFitKey, onFloorCenterChange));
  });
  const canvas = container.querySelector("canvas");
  const mount = canvas.parentElement;
  Object.defineProperty(mount, "clientWidth", { value: 1024, configurable: true });
  Object.defineProperty(mount, "clientHeight", { value: 640, configurable: true });
  return { root, container, canvas, mount };
}

function fireResize(width, height) {
  act(() => {
    roCallback?.([{ contentRect: { width, height } }]);
  });
}

async function waitFor(fn, timeoutMs = 9000) {
  const start = Date.now();
  for (;;) {
    let ok = false;
    try {
      ok = fn();
    } catch {
      ok = false;
    }
    if (ok) return true;
    if (Date.now() - start > timeoutMs) return false;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });
  }
}

const centeredOn = (onCenter, x, y) =>
  onCenter.mock.calls.some((c) => Math.abs(c[0].x - x) < 1 && Math.abs(c[0].y - y) < 1);

describe("orbitControlsEnabledFor", () => {
  it("enables OrbitControls only in orbit-driven modes while visible", () => {
    expect(orbitControlsEnabledFor("orbit", true)).toBe(true);
    expect(orbitControlsEnabledFor("dollhouse", true)).toBe(true);
    expect(orbitControlsEnabledFor("walk", true)).toBe(false);
    expect(orbitControlsEnabledFor("fly", true)).toBe(false);
    expect(orbitControlsEnabledFor("orbit", false)).toBe(false);
    expect(orbitControlsEnabledFor("dollhouse", false)).toBe(false);
    expect(orbitControlsEnabledFor("walk", false)).toBe(false);
  });
});

describe("frameCameraOnModel on plot-scale bounds", () => {
  it("frames the design: bounds center projects inside the view", () => {
    const built = buildThreeScene(plotDesign());
    const camera = new THREE.PerspectiveCamera(50, 16 / 9, 1, 24000);
    camera.position.set(360, 360, 360);
    const dom = document.createElement("canvas");
    document.body.appendChild(dom);
    const controls = new OrbitControls(camera, dom);
    controls.maxPolarAngle = Math.PI / 2 - 0.02;
    controls.update();

    expect(frameCameraOnModel(camera, controls, built)).toBe(true);
    camera.updateMatrixWorld();
    const f = built.floor;
    const center = new THREE.Vector3((f.minX + f.maxX) / 2, 0, (f.minZ + f.maxZ) / 2).project(camera);
    expect(Math.abs(center.x)).toBeLessThan(0.2);
    expect(Math.abs(center.y)).toBeLessThan(0.5);
    // The unframed creation pose misses the plot entirely (sky-only):
    const creation = new THREE.PerspectiveCamera(50, 16 / 9, 1, 24000);
    creation.position.set(360, 360, 360);
    creation.lookAt(0, 0, 0);
    creation.updateMatrixWorld();
    const missed = new THREE.Vector3((f.minX + f.maxX) / 2, 0, (f.minZ + f.maxZ) / 2).project(creation);
    expect(Math.abs(missed.y)).toBeGreaterThan(1);
  });
});

describe("identity-keyed framing (mounted viewport)", () => {
  it("frames the first design, re-frames a replaced design, ignores same-identity edits", async () => {
    const onCenter = vi.fn();
    const { root } = mountViewport(roomDesign(), "proj-a:level_1", onCenter);
    fireResize(1024, 640);
    expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);

    // Replace the design (project switch): new identity must re-frame
    // on the plot bounds instead of keeping the room's camera.
    onCenter.mockClear();
    act(() => {
      root.render(viewportEl(plotDesign(), "proj-b:level_1", onCenter));
    });
    expect(await waitFor(() => centeredOn(onCenter, 3918, 2710.5))).toBe(true);

    // An edit within the same identity rebuilds but never re-frames:
    // the orbit target does not move, so no new center is reported.
    onCenter.mockClear();
    const edited = addWall(plotDesign(), { x: 1000, y: 500 }, { x: 1200, y: 500 });
    act(() => {
      root.render(viewportEl(edited, "proj-b:level_1", onCenter));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 2500));
    });
    expect(onCenter.mock.calls.length).toBe(0);
  }, 30000);

  it("omitted autoFitKey: empty-to-nonempty frames exactly once, later designs keep the mount framing", async () => {
    const onCenter = vi.fn();
    // autoFitKey omitted (undefined -> the null default identity).
    const { root } = mountViewport(createEmptyDesign("empty"), undefined, onCenter);
    fireResize(1024, 640);
    // The empty build commits with no floor: nothing frames.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 2500));
    });
    expect(centeredOn(onCenter, 120, 120)).toBe(false);

    // First non-empty build, key still omitted: must frame (FR5 P2 —
    // the null sentinel collided with the omitted identity, so this
    // never fired and the once-per-mount fallback was dead).
    onCenter.mockClear();
    act(() => {
      root.render(viewportEl(roomDesign(), undefined, onCenter));
    });
    expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);

    // Same omitted identity: even a replaced design does not
    // re-frame — framing happened once for this mount.
    onCenter.mockClear();
    act(() => {
      root.render(viewportEl(plotDesign(), undefined, onCenter));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 2500));
    });
    expect(onCenter.mock.calls.length).toBe(0);
  }, 30000);

  it("escape mid-build: hide before the build commits, stray pointer input throws nothing, framing still lands on show", async () => {
    const onCenter = vi.fn();
    const errors = [];
    const onError = (e) => errors.push(e.message || String(e.error || e));
    window.addEventListener("error", onError);
    try {
      const { canvas } = mountViewport(plotDesign(), "proj-c:level_1", onCenter);
      // Hide immediately: the first build is still in flight
      // (debounce + paint yield), so this is the escape-mid-build path.
      fireResize(0, 0);
      // A pointer event with an inactive id racing the hide must not
      // reach OrbitControls' setPointerCapture.
      const stray = new window.PointerEvent("pointerdown", {
        pointerId: 999,
        button: 0,
        bubbles: true,
        clientX: 10,
        clientY: 10,
      });
      expect(() => canvas.dispatchEvent(stray)).not.toThrow();
      // Show again: the build commits and framing lands.
      fireResize(1024, 640);
      expect(await waitFor(() => centeredOn(onCenter, 3918, 2710.5))).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      window.removeEventListener("error", onError);
    }
  }, 30000);

  it("visible-to-hidden mid-drag: active Orbit and gizmo drags end cleanly, controls inert while hidden, restored on show", async () => {
    const onCenter = vi.fn();
    const errors = [];
    const onError = (e) => errors.push(e.message || String(e.error || e));
    window.addEventListener("error", onError);
    try {
      const { canvas, mount } = mountViewport(roomDesign(), "proj-d:level_1", onCenter);
      // jsdom lacks pointer capture; stub it so OrbitControls can
      // hold a real active drag (the app's own capture calls are
      // already try/caught).
      for (const el of [canvas, mount]) {
        el.setPointerCapture = () => {};
        el.releasePointerCapture = () => {};
        el.hasPointerCapture = () => false;
      }
      // OrbitControls scales pan/rotate by domElement.clientHeight,
      // which jsdom reports as 0 (NaN target) — give the canvas the
      // same real size the mount already gets.
      Object.defineProperty(canvas, "clientWidth", { value: 1024, configurable: true });
      Object.defineProperty(canvas, "clientHeight", { value: 640, configurable: true });
      fireResize(1024, 640);
      expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);

      const pointer = (type, init) => new window.PointerEvent(type, { bubbles: true, ...init });
      const panDrag = (pointerId) => {
        canvas.dispatchEvent(pointer("pointerdown", { pointerId, button: 2, buttons: 2, clientX: 512, clientY: 320 }));
        canvas.dispatchEvent(pointer("pointermove", { pointerId, button: 2, buttons: 2, clientX: 612, clientY: 320 }));
        canvas.dispatchEvent(pointer("pointerup", { pointerId, button: 2, buttons: 0, clientX: 612, clientY: 320 }));
      };
      const panned = () =>
        onCenter.mock.calls.some((c) => Math.abs(c[0].x - 120) > 5 || Math.abs(c[0].y - 120) > 5);

      // Controls live while visible: a right-drag pan moves the target.
      onCenter.mockClear();
      act(() => panDrag(1));
      expect(await waitFor(panned)).toBe(true);

      // Start another pan drag and hide MID-DRAG (escape to 2D with
      // the pointer still down and captured).
      act(() => {
        canvas.dispatchEvent(pointer("pointerdown", { pointerId: 2, button: 2, buttons: 2, clientX: 512, clientY: 320 }));
        canvas.dispatchEvent(pointer("pointermove", { pointerId: 2, button: 2, buttons: 2, clientX: 562, clientY: 320 }));
      });
      fireResize(0, 0);
      // Late move/up for the interrupted pointer: no throw, no errors.
      act(() => {
        canvas.dispatchEvent(pointer("pointermove", { pointerId: 2, button: 2, buttons: 2, clientX: 662, clientY: 320 }));
        canvas.dispatchEvent(pointer("pointerup", { pointerId: 2, button: 2, buttons: 0, clientX: 662, clientY: 320 }));
      });
      // Let the interrupted drag's already-queued pan land before
      // measuring: the assertion below is that a FRESH pan attempt
      // while hidden moves nothing.
      await act(async () => {
        await new Promise((r) => setTimeout(r, 400));
      });
      // Controls inert while hidden: a fresh pan attempt moves nothing.
      onCenter.mockClear();
      act(() => panDrag(3));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 400));
      });
      expect(onCenter.mock.calls.length).toBe(0);

      // Show: controls restored — pan works again.
      fireResize(1024, 640);
      onCenter.mockClear();
      act(() => panDrag(4));
      expect(await waitFor(panned)).toBe(true);

      // Gizmo drag interrupted by a hide: press inside the ViewCube
      // box (top-right at 1024x640: left 922, top 12, size 90), drag,
      // hide, release. The drag's cleanup must not leave controls
      // stuck disabled or wrongly enabled — after show, pan works.
      act(() => {
        canvas.dispatchEvent(pointer("pointerdown", { pointerId: 5, button: 0, buttons: 1, clientX: 967, clientY: 57 }));
        canvas.dispatchEvent(pointer("pointermove", { pointerId: 5, button: 0, buttons: 1, clientX: 987, clientY: 57 }));
      });
      fireResize(0, 0);
      act(() => {
        canvas.dispatchEvent(pointer("pointerup", { pointerId: 5, button: 0, buttons: 0, clientX: 987, clientY: 57 }));
      });
      fireResize(1024, 640);
      onCenter.mockClear();
      act(() => panDrag(6));
      expect(await waitFor(panned)).toBe(true);

      expect(errors).toEqual([]);
    } finally {
      window.removeEventListener("error", onError);
    }
  }, 30000);
});

// ---- Fix round 7 (FR6 GPU recheck failures, 2026-12-13) ----
//
// Defect 1: entry/reset framing showed only sky on the FCCU plot plan
// (3/3 copies; Maplewood control fine). Root cause: on current main
// the designer layout row is ~2950px tall in process mode, so the 3D
// canvas extends far below the window — framing centered the plant
// in the full canvas, below the fold, and the visible top strip
// showed sky. The old distance heuristic also cropped the near
// corner (NDC y -1.63) even when the whole canvas was visible. Fix:
// bounding-sphere fit at the VISIBLE strip's aspect + strip-confined
// rendering. These tests derive bounds the production way
// (buildThreeScene on the real FCCU seed design) — hand-picked floor
// bounds are how the crop slipped through FR5.
//
// Defect 2: once Walk was entered, mode buttons stopped responding —
// the pointer-lock prompt overlay (z-20, full pane) covered the mode
// switcher (z-10), so every Orbit click re-attempted the failing
// lock. Fix: chrome above the overlay, caught lock failures, and
// Escape leaves Walk for Orbit.

function boundsCornersNdc(camera, built) {
  camera.updateMatrixWorld();
  const f = built.floor;
  const top = builtTallestIn(built);
  const out = [];
  for (const x of [f.minX, f.maxX]) {
    for (const z of [f.minZ, f.maxZ]) {
      for (const y of [0, top]) {
        out.push(new THREE.Vector3(x, y, z).project(camera));
      }
    }
  }
  return out;
}

describe("FR7 framing fit contains the whole model", () => {
  it("real FCCU design: all bounds corners project inside the frustum at wide, tall, and strip aspects", { timeout: 30000 }, () => {
    const built = buildThreeScene(buildFccuPlotPlan().levels[0].design);
    for (const aspect of [16 / 9, 0.5, 2.5, 1400 / 790]) {
      const camera = new THREE.PerspectiveCamera(50, aspect, 1, 24000);
      camera.position.set(360, 360, 360);
      const dom = document.createElement("canvas");
      document.body.appendChild(dom);
      const controls = new OrbitControls(camera, dom);
      controls.maxPolarAngle = Math.PI / 2 - 0.02;
      controls.update();
      expect(frameCameraOnModel(camera, controls, built)).toBe(true);
      for (const ndc of boundsCornersNdc(camera, built)) {
        expect(Math.abs(ndc.x)).toBeLessThanOrEqual(1.001);
        expect(Math.abs(ndc.y)).toBeLessThanOrEqual(1.001);
        expect(ndc.z).toBeLessThan(1);
      }
      controls.dispose();
      dom.remove();
    }
  });

  it("room-scale design: corners contained (Maplewood-scale framing stays correct)", () => {
    const built = buildThreeScene(roomDesign());
    const camera = new THREE.PerspectiveCamera(50, 16 / 9, 1, 24000);
    camera.position.set(360, 360, 360);
    const dom = document.createElement("canvas");
    document.body.appendChild(dom);
    const controls = new OrbitControls(camera, dom);
    controls.maxPolarAngle = Math.PI / 2 - 0.02;
    controls.update();
    expect(frameCameraOnModel(camera, controls, built)).toBe(true);
    for (const ndc of boundsCornersNdc(camera, built)) {
      expect(Math.abs(ndc.x)).toBeLessThanOrEqual(1.001);
      expect(Math.abs(ndc.y)).toBeLessThanOrEqual(1.001);
    }
    controls.dispose();
    dom.remove();
  });
});

describe("visibleRectFrom", () => {
  it("tall canvas: visible strip is the window intersection, y from bottom", () => {
    const vis = visibleRectFrom({ left: 0, top: 0, right: 1400, bottom: 2950, width: 1400, height: 2950 }, 1400, 790);
    expect(vis).toEqual({ x: 0, y: 2160, w: 1400, h: 790, fullW: 1400, fullH: 2950 });
  });

  it("scrolled canvas: strip follows the window", () => {
    const vis = visibleRectFrom({ left: 0, top: -1000, right: 1400, bottom: 1950, width: 1400, height: 2950 }, 1400, 790);
    expect(vis).toEqual({ x: 0, y: 1160, w: 1400, h: 790, fullW: 1400, fullH: 2950 });
  });

  it("fully visible canvas: strip is the whole canvas", () => {
    const vis = visibleRectFrom({ left: 10, top: 20, right: 810, bottom: 620, width: 800, height: 600 }, 1024, 768);
    expect(vis).toEqual({ x: 0, y: 0, w: 800, h: 600, fullW: 800, fullH: 600 });
  });

  it("offscreen and degenerate rects are distinguished", () => {
    expect(visibleRectFrom({ left: 0, top: 900, right: 800, bottom: 1500, width: 800, height: 600 }, 1024, 768)).toEqual({ offscreen: true });
    expect(visibleRectFrom({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }, 1024, 768)).toBeNull();
    expect(visibleRectFrom(null, 1024, 768)).toBeNull();
  });
});

describe("FR7 mounted viewport on a taller-than-window canvas", () => {
  it("frames the FCCU plant inside the visible strip and renders into it", { timeout: 30000 }, async () => {
    const design = buildFccuPlotPlan().levels[0].design;
    const built = buildThreeScene(design);
    const onCenter = vi.fn();
    const { container, canvas, mount } = mountViewport(design, "fccu:level_1", onCenter);
    Object.defineProperty(mount, "clientWidth", { value: 1400, configurable: true });
    Object.defineProperty(mount, "clientHeight", { value: 2950, configurable: true });
    Object.defineProperty(window, "innerWidth", { value: 1400, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 790, configurable: true });
    canvas.getBoundingClientRect = () => ({
      left: 0, top: 0, right: 1400, bottom: 2950, width: 1400, height: 2950, x: 0, y: 0,
    });
    fireResize(1400, 2950);
    expect(await waitFor(() => centeredOn(onCenter, 3918, 2710.5))).toBe(true);
    // Let animate frames run so the strip viewport is exercised.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 600));
    });
    const camera = capturedCameras[capturedCameras.length - 1];
    expect(camera.aspect).toBeCloseTo(1400 / 790, 3);
    for (const ndc of boundsCornersNdc(camera, built)) {
      expect(Math.abs(ndc.x)).toBeLessThanOrEqual(1.001);
      expect(Math.abs(ndc.y)).toBeLessThanOrEqual(1.001);
    }
    // The main render ran inside the visible strip (height 790), not
    // the full 2950px canvas.
    expect(stubRenderLog.viewports.some((v) => v && v.h === 790 && v.w === 1400)).toBe(true);
    void container;
  }, 30000);
});

describe("FR7 Walk mode can always be left", () => {
  const modeButton = (container, label) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === label);

  it("mode buttons switch out of Walk even when pointer lock fails; Escape leaves Walk too", async () => {
    const onCenter = vi.fn();
    const errors = [];
    const onError = (e) => errors.push(e.message || String(e.error || e));
    window.addEventListener("error", onError);
    try {
      const { container, canvas } = mountViewport(roomDesign(), "walk:level_1", onCenter);
      fireResize(1024, 640);
      expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);

      // Enter Walk: the lock prompt overlay appears.
      act(() => {
        modeButton(container, "Walk").click();
      });
      expect(modeButton(container, "Walk").getAttribute("aria-pressed")).toBe("true");
      const overlay = [...container.querySelectorAll("button")].find((b) => b.textContent.includes("Click to look around"));
      expect(overlay).toBeTruthy();
      // Stacking: mode chrome must paint ABOVE the overlay, or real
      // pointer hit-testing routes Orbit clicks into the overlay
      // (jsdom clicks bypass hit-testing, so assert the classes).
      expect(overlay.className).toContain("z-20");
      expect(modeButton(container, "Orbit").closest("div.z-30")).toBeTruthy();

      // Pointer lock unavailable (the live WrongDocumentError path):
      // clicking the overlay records the failure, throws nothing,
      // and Walk remains leavable.
      canvas.requestPointerLock = () => Promise.reject(new Error("WrongDocumentError"));
      await act(async () => {
        overlay.click();
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(container.textContent).toContain("Pointer lock unavailable");
      expect(modeButton(container, "Walk").getAttribute("aria-pressed")).toBe("true");

      // The Orbit button (above the overlay) switches modes.
      act(() => {
        modeButton(container, "Orbit").click();
      });
      expect(modeButton(container, "Orbit").getAttribute("aria-pressed")).toBe("true");
      expect(container.textContent).not.toContain("Pointer lock unavailable");

      // Re-enter Walk, leave via Escape.
      act(() => {
        modeButton(container, "Walk").click();
      });
      expect(modeButton(container, "Walk").getAttribute("aria-pressed")).toBe("true");
      act(() => {
        window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(modeButton(container, "Orbit").getAttribute("aria-pressed")).toBe("true");

      // Fly -> Escape -> Orbit as well.
      act(() => {
        modeButton(container, "Fly").click();
      });
      expect(modeButton(container, "Fly").getAttribute("aria-pressed")).toBe("true");
      act(() => {
        window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(modeButton(container, "Orbit").getAttribute("aria-pressed")).toBe("true");

      expect(errors).toEqual([]);
    } finally {
      window.removeEventListener("error", onError);
    }
  }, 30000);
});

// ---- Fix round 8 (FR7 verdict P2, delayed pointer-lock acquisition) ----
//
// requestPointerLock settles asynchronously. FR7 caught rejection
// only and accepted every acquisition, so a success landing after
// Escape/hide trapped the cursor. FR8 fences acquisition with a
// request generation: mode changes and hides invalidate the
// pending generation, and a lock that no longer answers a pending
// generation (or lands in a mode/visibility that does not want
// it) is released on the spot. These tests drive delayed
// acquisitions through the real PointerLockControls listener via
// a stubbed document.pointerLockElement — the success race the
// FR7 rejecting fixture could not reach. Each delayed-success
// case fails against FR7 source (no exitPointerLock, lock
// retained).

const modeButton = (container, label) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent === label);
const lockPrompt = (container) =>
  [...container.querySelectorAll("button")].find(
    (b) => b.textContent.includes("Click to look around") || b.textContent.includes("Pointer lock unavailable"),
  );

// Controllable pointer-lock environment: requestPointerLock
// returns deferred promises the test settles by hand (by index —
// FR9 settles individual requests, not only the latest);
// acquire() performs the browser's half of a successful lock
// (pointerLockElement set + pointerlockchange, which drives
// PointerLockControls' real listener); exitPointerLock records
// releases and performs the browser's unlock half. With
// { legacy: true }, requestPointerLock returns undefined and
// failure arrives via pointerlockerror, as in older browsers.
function installLockHarness(canvas, { legacy = false } = {}) {
  let lockEl = null;
  let exitCalls = 0;
  let requestCalls = 0;
  const deferreds = [];
  Object.defineProperty(document, "pointerLockElement", {
    configurable: true,
    get: () => lockEl,
  });
  document.exitPointerLock = () => {
    exitCalls += 1;
    if (lockEl) {
      lockEl = null;
      // Browsers queue pointerlockchange asynchronously;
      // dispatching it synchronously here would nest inside
      // PointerLockControls' lock dispatch, which sets
      // isLocked=true only AFTER dispatching — the nested
      // unlock would be overwritten and isLocked would stick
      // true. A microtask models the real ordering.
      queueMicrotask(() => document.dispatchEvent(new window.Event("pointerlockchange")));
    }
  };
  canvas.requestPointerLock = () => {
    requestCalls += 1;
    if (legacy) return undefined;
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    deferreds.push({ resolve, reject });
    return promise;
  };
  const tick = () => new Promise((r) => setTimeout(r, 20));
  return {
    deferreds,
    get exitCalls() {
      return exitCalls;
    },
    get requestCalls() {
      return requestCalls;
    },
    // Browser grants the lock: element set + change event, no
    // promise settlement (the test settles separately).
    async acquire() {
      await act(async () => {
        lockEl = canvas;
        document.dispatchEvent(new window.Event("pointerlockchange"));
        await tick();
      });
    },
    // Browser sets the lock element but the change event has
    // not been delivered yet (promise resolution can be
    // observed first).
    async grantSilently() {
      await act(async () => {
        lockEl = canvas;
        await tick();
      });
    },
    async settleResolve(i) {
      await act(async () => {
        deferreds[i].resolve();
        await tick();
      });
    },
    async settleReject(i) {
      await act(async () => {
        deferreds[i].reject(new Error("WrongDocumentError"));
        await tick();
      });
    },
    async acquireAndSettle(i = deferreds.length - 1) {
      await act(async () => {
        lockEl = canvas;
        document.dispatchEvent(new window.Event("pointerlockchange"));
        deferreds[i].resolve();
        await tick();
      });
    },
    async rejectLatest() {
      await act(async () => {
        deferreds[deferreds.length - 1].reject(new Error("WrongDocumentError"));
        await tick();
      });
    },
    // Browser-initiated exit (the Esc the browser consumes):
    // element cleared + change event, mode untouched.
    async browserExit() {
      await act(async () => {
        lockEl = null;
        document.dispatchEvent(new window.Event("pointerlockchange"));
        await tick();
      });
    },
    // Duplicate/stale change notification delivered with the
    // current lock element (a delayed release notification
    // arriving after a newer lock was accepted presents this
    // way through PointerLockControls).
    async redispatchChange() {
      await act(async () => {
        document.dispatchEvent(new window.Event("pointerlockchange"));
        await tick();
      });
    },
    async failWithErrorEvent() {
      await act(async () => {
        document.dispatchEvent(new window.Event("pointerlockerror"));
        await tick();
      });
    },
    restore() {
      delete document.pointerLockElement;
      // jsdom has no native exitPointerLock; leave a harmless
      // stub so the viewport's unmount cleanup (which unlocks
      // a still-held lock) cannot throw after restore.
      document.exitPointerLock = () => {};
    },
  };
}

function stubCapture(canvas, mount) {
  for (const el of [canvas, mount]) {
    el.setPointerCapture = () => {};
    el.releasePointerCapture = () => {};
    el.hasPointerCapture = () => false;
  }
  Object.defineProperty(canvas, "clientWidth", { value: 1024, configurable: true });
  Object.defineProperty(canvas, "clientHeight", { value: 640, configurable: true });
}

const pointer = (type, init) => new window.PointerEvent(type, { bubbles: true, ...init });
const panDrag = (canvas, pointerId) => {
  canvas.dispatchEvent(pointer("pointerdown", { pointerId, button: 2, buttons: 2, clientX: 512, clientY: 320 }));
  canvas.dispatchEvent(pointer("pointermove", { pointerId, button: 2, buttons: 2, clientX: 612, clientY: 320 }));
  canvas.dispatchEvent(pointer("pointerup", { pointerId, button: 2, buttons: 0, clientX: 612, clientY: 320 }));
};
const pannedFrom120 = (onCenter) =>
  onCenter.mock.calls.some((c) => Math.abs(c[0].x - 120) > 5 || Math.abs(c[0].y - 120) > 5);

describe("FR8 delayed pointer-lock acquisition fence", () => {

  it("Escape to Orbit before a delayed acquisition resolves: lock released, Orbit controls live, no trap", async () => {
    const onCenter = vi.fn();
    const errors = [];
    const onError = (e) => errors.push(e.message || String(e.error || e));
    window.addEventListener("error", onError);
    let harness;
    try {
      const { container, canvas, mount } = mountViewport(roomDesign(), "fr8a:level_1", onCenter);
      stubCapture(canvas, mount);
      harness = installLockHarness(canvas);
      fireResize(1024, 640);
      expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);

      // Enter Walk and request lock; the request stays in flight.
      act(() => modeButton(container, "Walk").click());
      expect(lockPrompt(container)).toBeTruthy();
      act(() => lockPrompt(container).click());
      expect(harness.deferreds.length).toBe(1);

      // Escape leaves Walk BEFORE the acquisition lands.
      act(() => {
        window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(modeButton(container, "Orbit").getAttribute("aria-pressed")).toBe("true");

      // The delayed success lands in Orbit: it must be released,
      // never accepted.
      await harness.acquireAndSettle();
      expect(harness.exitCalls).toBe(1);
      expect(document.pointerLockElement).toBeNull();
      expect(modeButton(container, "Orbit").getAttribute("aria-pressed")).toBe("true");

      // Orbit controls restored: a pan drag moves the target.
      onCenter.mockClear();
      act(() => panDrag(canvas, 11));
      expect(await waitFor(() => pannedFrom120(onCenter))).toBe(true);

      expect(errors).toEqual([]);
    } finally {
      harness?.restore();
      window.removeEventListener("error", onError);
    }
  }, 30000);

  it("hide before a delayed acquisition resolves: lock released; re-lock after show is retained", async () => {
    const onCenter = vi.fn();
    const errors = [];
    const onError = (e) => errors.push(e.message || String(e.error || e));
    window.addEventListener("error", onError);
    let harness;
    try {
      const { container, canvas, mount } = mountViewport(roomDesign(), "fr8b:level_1", onCenter);
      stubCapture(canvas, mount);
      harness = installLockHarness(canvas);
      fireResize(1024, 640);
      expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);

      act(() => modeButton(container, "Walk").click());
      act(() => lockPrompt(container).click());
      expect(harness.deferreds.length).toBe(1);

      // Hide (switch to 2D) while the request is in flight, then
      // the acquisition lands: released, not accepted hidden.
      fireResize(0, 0);
      await harness.acquireAndSettle();
      expect(harness.exitCalls).toBe(1);
      expect(document.pointerLockElement).toBeNull();

      // Show again: still Walk, prompt back (not locked), and a
      // fresh request that lands while visible is retained.
      fireResize(1024, 640);
      expect(modeButton(container, "Walk").getAttribute("aria-pressed")).toBe("true");
      expect(lockPrompt(container)?.textContent).toContain("Click to look around");
      act(() => lockPrompt(container).click());
      expect(harness.deferreds.length).toBe(2);
      await harness.acquireAndSettle();
      expect(harness.exitCalls).toBe(1);
      expect(document.pointerLockElement).toBe(canvas);
      expect(lockPrompt(container)).toBeFalsy();

      expect(errors).toEqual([]);
    } finally {
      harness?.restore();
      window.removeEventListener("error", onError);
    }
  }, 30000);

  it("acquisition while still in Walk and visible is retained (normal path unchanged)", async () => {
    const onCenter = vi.fn();
    const errors = [];
    const onError = (e) => errors.push(e.message || String(e.error || e));
    window.addEventListener("error", onError);
    let harness;
    try {
      const { container, canvas, mount } = mountViewport(roomDesign(), "fr8c:level_1", onCenter);
      stubCapture(canvas, mount);
      harness = installLockHarness(canvas);
      fireResize(1024, 640);
      expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);

      act(() => modeButton(container, "Walk").click());
      act(() => lockPrompt(container).click());
      await harness.acquireAndSettle();
      expect(harness.exitCalls).toBe(0);
      expect(document.pointerLockElement).toBe(canvas);
      expect(lockPrompt(container)).toBeFalsy();

      // Escape (the press that reaches the page after the
      // browser's own lock-exit) switches to Orbit and releases.
      act(() => {
        window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(modeButton(container, "Orbit").getAttribute("aria-pressed")).toBe("true");
      expect(harness.exitCalls).toBe(1);
      expect(document.pointerLockElement).toBeNull();

      // Orbit pan live after the round trip.
      onCenter.mockClear();
      act(() => panDrag(canvas, 12));
      expect(await waitFor(() => pannedFrom120(onCenter))).toBe(true);

      expect(errors).toEqual([]);
    } finally {
      harness?.restore();
      window.removeEventListener("error", onError);
    }
  }, 30000);

  it("stale rejection after leaving Walk does not brand the next Walk entry unavailable", async () => {
    const onCenter = vi.fn();
    const errors = [];
    const onError = (e) => errors.push(e.message || String(e.error || e));
    window.addEventListener("error", onError);
    let harness;
    try {
      const { container, canvas, mount } = mountViewport(roomDesign(), "fr8d:level_1", onCenter);
      stubCapture(canvas, mount);
      harness = installLockHarness(canvas);
      fireResize(1024, 640);
      expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);

      // Request in Walk, leave via Escape, THEN the request
      // rejects: the stale rejection is fenced.
      act(() => modeButton(container, "Walk").click());
      act(() => lockPrompt(container).click());
      act(() => {
        window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(modeButton(container, "Orbit").getAttribute("aria-pressed")).toBe("true");
      await harness.rejectLatest();

      // Re-enter Walk: the prompt offers lock, not the failure
      // state (a rejection while still in Walk still lands in
      // "Pointer lock unavailable" — covered by the FR7 test).
      act(() => modeButton(container, "Walk").click());
      expect(lockPrompt(container)?.textContent).toContain("Click to look around");
      expect(container.textContent).not.toContain("Pointer lock unavailable");

      expect(errors).toEqual([]);
    } finally {
      harness?.restore();
      window.removeEventListener("error", onError);
    }
  }, 30000);
});

// ---- Fix round 9 (FR8 verdict P2, overlapping request ownership) ----
//
// FR8 fenced a single outstanding request, but requestLock let a
// newer intent issue a second native request while an older one
// was still outstanding. The acquisition event carries no
// generation, so FR8 attributed whichever lock landed to
// whichever generation was pending — and the older request's
// resolve-side belt could unlock a newer valid lock. FR9
// serializes native requests through terminal settlement /
// acquisition-release reconciliation: at most one native request
// is outstanding, a newer intent queues and issues only when the
// slot reconciles, and stale settlements are no-ops. These tests
// settle individual deferreds by index (the FR8 harness settled
// latest only); each overlap case fails against FR8 source.

describe("FR9 pointer-lock request serialization", () => {
  it("duplicate request while one is outstanding is coalesced into it", async () => {
    const onCenter = vi.fn();
    const errors = [];
    const onError = (e) => errors.push(e.message || String(e.error || e));
    window.addEventListener("error", onError);
    let harness;
    try {
      const { container, canvas, mount } = mountViewport(roomDesign(), "fr9a:level_1", onCenter);
      stubCapture(canvas, mount);
      harness = installLockHarness(canvas);
      fireResize(1024, 640);
      expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);

      act(() => modeButton(container, "Walk").click());
      act(() => lockPrompt(container).click());
      expect(harness.deferreds.length).toBe(1);

      // Second click while the request is still outstanding:
      // no second native request (FR8 issued one here).
      act(() => lockPrompt(container).click());
      expect(harness.requestCalls).toBe(1);
      expect(harness.deferreds.length).toBe(1);

      // The single outstanding request acquires and is retained.
      await harness.acquireAndSettle(0);
      expect(harness.exitCalls).toBe(0);
      expect(document.pointerLockElement).toBe(canvas);
      expect(lockPrompt(container)).toBeFalsy();

      expect(errors).toEqual([]);
    } finally {
      harness?.restore();
      window.removeEventListener("error", onError);
    }
  }, 30000);

  it("exit and reentry before the old request settles: new intent queues, stale rejection reconciles without branding", async () => {
    const onCenter = vi.fn();
    const errors = [];
    const onError = (e) => errors.push(e.message || String(e.error || e));
    window.addEventListener("error", onError);
    let harness;
    try {
      const { container, canvas, mount } = mountViewport(roomDesign(), "fr9b:level_1", onCenter);
      stubCapture(canvas, mount);
      harness = installLockHarness(canvas);
      fireResize(1024, 640);
      expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);

      // Request A in Walk; Escape before it settles; re-enter
      // Walk and request again. The new intent must QUEUE — no
      // overlapping native request while A is outstanding.
      act(() => modeButton(container, "Walk").click());
      act(() => lockPrompt(container).click());
      expect(harness.deferreds.length).toBe(1);
      act(() => {
        window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(modeButton(container, "Orbit").getAttribute("aria-pressed")).toBe("true");
      act(() => modeButton(container, "Walk").click());
      act(() => lockPrompt(container).click());
      expect(harness.requestCalls).toBe(1);
      expect(harness.deferreds.length).toBe(1);

      // A's stale rejection reconciles the slot and issues the
      // queued intent — without branding it unavailable.
      await harness.settleReject(0);
      expect(harness.deferreds.length).toBe(2);
      expect(container.textContent).not.toContain("Pointer lock unavailable");

      // B acquires and is retained.
      await harness.acquireAndSettle(1);
      expect(harness.exitCalls).toBe(0);
      expect(document.pointerLockElement).toBe(canvas);
      expect(lockPrompt(container)).toBeFalsy();

      expect(errors).toEqual([]);
    } finally {
      harness?.restore();
      window.removeEventListener("error", onError);
    }
  }, 30000);

  it("stale success after newer acceptance: the older resolve cannot release the newer lock", async () => {
    const onCenter = vi.fn();
    const errors = [];
    const onError = (e) => errors.push(e.message || String(e.error || e));
    window.addEventListener("error", onError);
    let harness;
    try {
      const { container, canvas, mount } = mountViewport(roomDesign(), "fr9c:level_1", onCenter);
      stubCapture(canvas, mount);
      harness = installLockHarness(canvas);
      fireResize(1024, 640);
      expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);

      // A requested, invalidated by Escape, B queued on reentry.
      act(() => modeButton(container, "Walk").click());
      act(() => lockPrompt(container).click());
      act(() => {
        window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      act(() => modeButton(container, "Walk").click());
      act(() => lockPrompt(container).click());
      expect(harness.deferreds.length).toBe(1);

      // A's delayed acquisition lands: judged against A's own
      // (invalidated) generation and released; the unlock
      // observation reconciles the slot and issues B.
      await harness.acquire();
      expect(harness.exitCalls).toBe(1);
      expect(document.pointerLockElement).toBeNull();
      expect(harness.deferreds.length).toBe(2);

      // B acquires and is accepted.
      await harness.acquire();
      expect(document.pointerLockElement).toBe(canvas);
      expect(lockPrompt(container)).toBeFalsy();

      // NOW A's promise resolves — the FR8 belt unlocked the
      // canvas here (neither pending nor accepted was A). B's
      // valid lock must survive untouched.
      await harness.settleResolve(0);
      expect(harness.exitCalls).toBe(1);
      expect(document.pointerLockElement).toBe(canvas);
      expect(lockPrompt(container)).toBeFalsy();

      await harness.settleResolve(1);
      expect(harness.exitCalls).toBe(1);
      expect(document.pointerLockElement).toBe(canvas);

      expect(errors).toEqual([]);
    } finally {
      harness?.restore();
      window.removeEventListener("error", onError);
    }
  }, 30000);

  it("delayed release notification after a newer lock is accepted does not reset it", async () => {
    const onCenter = vi.fn();
    const errors = [];
    const onError = (e) => errors.push(e.message || String(e.error || e));
    window.addEventListener("error", onError);
    let harness;
    try {
      const { container, canvas, mount } = mountViewport(roomDesign(), "fr9d:level_1", onCenter);
      stubCapture(canvas, mount);
      harness = installLockHarness(canvas);
      fireResize(1024, 640);
      expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);

      // Lock 1 acquired, then the browser exits it (its own Esc
      // consumption): prompt returns, still in Walk.
      act(() => modeButton(container, "Walk").click());
      act(() => lockPrompt(container).click());
      await harness.acquireAndSettle(0);
      expect(document.pointerLockElement).toBe(canvas);
      await harness.browserExit();
      expect(document.pointerLockElement).toBeNull();
      expect(lockPrompt(container)?.textContent).toContain("Click to look around");

      // Lock 2 acquired and accepted.
      act(() => lockPrompt(container).click());
      await harness.acquire();
      expect(document.pointerLockElement).toBe(canvas);
      expect(lockPrompt(container)).toBeFalsy();

      // Lock 1's release notification delivered late (a change
      // event with the canvas still locked): FR8 read pending
      // null and released the held lock; FR9 recognizes the
      // lock it already owns and leaves it standing.
      await harness.redispatchChange();
      expect(harness.exitCalls).toBe(0);
      expect(document.pointerLockElement).toBe(canvas);
      expect(lockPrompt(container)).toBeFalsy();

      await harness.settleResolve(1);
      expect(harness.exitCalls).toBe(0);
      expect(document.pointerLockElement).toBe(canvas);

      // A genuine exit still resets state.
      await harness.browserExit();
      expect(document.pointerLockElement).toBeNull();
      expect(lockPrompt(container)?.textContent).toContain("Click to look around");

      expect(errors).toEqual([]);
    } finally {
      harness?.restore();
      window.removeEventListener("error", onError);
    }
  }, 30000);

  it("legacy void return: pointerlockerror settles the slot and the next request proceeds", async () => {
    const onCenter = vi.fn();
    const errors = [];
    const onError = (e) => errors.push(e.message || String(e.error || e));
    window.addEventListener("error", onError);
    const consoleErrors = [];
    const consoleSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      consoleErrors.push(args.map(String).join(" "));
    });
    let harness;
    try {
      const { container, canvas, mount } = mountViewport(roomDesign(), "fr9e:level_1", onCenter);
      stubCapture(canvas, mount);
      harness = installLockHarness(canvas, { legacy: true });
      fireResize(1024, 640);
      expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);

      // Void-return request outstanding; a duplicate click
      // coalesces (no second native request).
      act(() => modeButton(container, "Walk").click());
      act(() => lockPrompt(container).click());
      expect(harness.requestCalls).toBe(1);
      act(() => lockPrompt(container).click());
      expect(harness.requestCalls).toBe(1);

      // pointerlockerror is the legacy failure signal: it must
      // settle the slot (failure branded, serialization freed).
      await harness.failWithErrorEvent();
      expect(lockPrompt(container)?.textContent).toContain("Pointer lock unavailable");

      // The next request proceeds and its change-event
      // acquisition is accepted on the legacy path.
      act(() => lockPrompt(container).click());
      expect(harness.requestCalls).toBe(2);
      await harness.acquire();
      expect(document.pointerLockElement).toBe(canvas);
      expect(lockPrompt(container)).toBeFalsy();
      expect(container.textContent).not.toContain("Pointer lock unavailable");

      // PointerLockControls logs its own pointerlockerror line;
      // nothing else may error (no unmounted/state warnings).
      expect(consoleErrors.some((m) => m.includes("Pointer Lock"))).toBe(true);
      expect(consoleErrors.some((m) => m.includes("unmounted"))).toBe(false);
      expect(errors).toEqual([]);
    } finally {
      harness?.restore();
      consoleSpy.mockRestore();
      window.removeEventListener("error", onError);
    }
  }, 30000);

  it("unmount releases a resolve-judged lock by document ownership (isLocked still lagging)", async () => {
    const onCenter = vi.fn();
    const errors = [];
    const onError = (e) => errors.push(e.message || String(e.error || e));
    window.addEventListener("error", onError);
    let harness;
    try {
      const { root, container, canvas, mount } = mountViewport(roomDesign(), "fr9f:level_1", onCenter);
      stubCapture(canvas, mount);
      harness = installLockHarness(canvas);
      fireResize(1024, 640);
      expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);

      act(() => modeButton(container, "Walk").click());
      act(() => lockPrompt(container).click());
      // Browser sets the lock element; the promise resolves
      // before the change event is delivered. FR9 judges the
      // acquisition at resolve (accepted; prompt gone) while
      // PointerLockControls.isLocked is still false.
      await harness.grantSilently();
      await harness.settleResolve(0);
      expect(lockPrompt(container)).toBeFalsy();
      expect(document.pointerLockElement).toBe(canvas);

      // Unmount must release by document ownership — FR8's
      // isLocked-gated cleanup leaked this lock.
      roots = roots.filter((r) => r.root !== root);
      act(() => root.unmount());
      expect(harness.exitCalls).toBe(1);
      expect(document.pointerLockElement).toBeNull();

      expect(errors).toEqual([]);
    } finally {
      harness?.restore();
      window.removeEventListener("error", onError);
    }
  }, 30000);

  it("unmount with a request outstanding: late settlement writes no state and leaks no lock", async () => {
    const onCenter = vi.fn();
    const errors = [];
    const onError = (e) => errors.push(e.message || String(e.error || e));
    window.addEventListener("error", onError);
    const consoleErrors = [];
    const consoleSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      consoleErrors.push(args.map(String).join(" "));
    });
    let harness;
    try {
      const { root, container, canvas, mount } = mountViewport(roomDesign(), "fr9g:level_1", onCenter);
      stubCapture(canvas, mount);
      harness = installLockHarness(canvas);
      fireResize(1024, 640);
      expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);

      act(() => modeButton(container, "Walk").click());
      act(() => lockPrompt(container).click());
      expect(harness.deferreds.length).toBe(1);

      roots = roots.filter((r) => r.root !== root);
      act(() => root.unmount());

      // The browser grants the lock to the detached canvas and
      // the promise resolves after unmount: the settlement must
      // release the lock and write no state.
      await harness.acquire();
      await harness.settleResolve(0);
      expect(harness.exitCalls).toBe(1);
      expect(document.pointerLockElement).toBeNull();

      // Late notifications reach no listener (cleanup removed
      // them): nothing further happens.
      await harness.redispatchChange();
      await harness.failWithErrorEvent();
      expect(harness.exitCalls).toBe(1);

      expect(consoleErrors.some((m) => m.includes("unmounted"))).toBe(false);
      expect(errors).toEqual([]);
    } finally {
      harness?.restore();
      consoleSpy.mockRestore();
      window.removeEventListener("error", onError);
    }
  }, 30000);
});

// ---- Fix round 10 (FR9 verdict P2, redundant error settles the
// wrong generation) ----
//
// A promise-backed requestPointerLock emits two failure signals:
// the promise rejection AND a generation-less pointerlockerror.
// FR9 settled A on its rejection and pumped queued B immediately;
// A's redundant error then read B's slot and settled B, leaving
// B's native request outstanding without ownership. FR10 records
// the settlement kind in the slot: promise-backed requests settle
// on their promise alone (their error settles nothing), and only
// an event-settled (legacy void) request outstanding at an
// error's arrival — not already settled by a change event — is
// settled by it. The rejection-then-old-error case fails against
// FR9 source (B branded unavailable, slot freed under it).

describe("FR10 pointer-lock settlement attribution", () => {
  it("rejection settles A and pumps B; A's redundant pointerlockerror cannot settle B", async () => {
    const onCenter = vi.fn();
    const errors = [];
    const onError = (e) => errors.push(e.message || String(e.error || e));
    window.addEventListener("error", onError);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let harness;
    try {
      const { container, canvas, mount } = mountViewport(roomDesign(), "fr10a:level_1", onCenter);
      stubCapture(canvas, mount);
      harness = installLockHarness(canvas);
      fireResize(1024, 640);
      expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);

      // A requested in Walk; Escape invalidates it; reentry
      // queues B behind A's outstanding native request.
      act(() => modeButton(container, "Walk").click());
      act(() => lockPrompt(container).click());
      expect(harness.deferreds.length).toBe(1);
      act(() => {
        window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      act(() => modeButton(container, "Walk").click());
      act(() => lockPrompt(container).click());
      expect(harness.requestCalls).toBe(1);

      // A's rejection settles A and pumps B immediately.
      await harness.settleReject(0);
      expect(harness.deferreds.length).toBe(2);
      expect(container.textContent).not.toContain("Pointer lock unavailable");

      // NOW A's redundant pointerlockerror arrives. B is
      // promise-backed: the error is A's second signal and must
      // settle nothing — B stays owned and unbranded. (FR9
      // settled B here: branded unavailable, slot freed.)
      await harness.failWithErrorEvent();
      expect(container.textContent).not.toContain("Pointer lock unavailable");
      expect(lockPrompt(container)?.textContent).toContain("Click to look around");

      // B succeeds and is judged normally.
      await harness.acquireAndSettle(1);
      expect(harness.exitCalls).toBe(0);
      expect(document.pointerLockElement).toBe(canvas);
      expect(lockPrompt(container)).toBeFalsy();

      expect(errors).toEqual([]);
    } finally {
      harness?.restore();
      consoleSpy.mockRestore();
      window.removeEventListener("error", onError);
    }
  }, 30000);

  it("error before rejection on the same promise-backed request settles exactly once", async () => {
    const onCenter = vi.fn();
    const errors = [];
    const onError = (e) => errors.push(e.message || String(e.error || e));
    window.addEventListener("error", onError);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let harness;
    try {
      const { container, canvas, mount } = mountViewport(roomDesign(), "fr10b:level_1", onCenter);
      stubCapture(canvas, mount);
      harness = installLockHarness(canvas);
      fireResize(1024, 640);
      expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);

      act(() => modeButton(container, "Walk").click());
      act(() => lockPrompt(container).click());
      expect(harness.requestCalls).toBe(1);

      // The error arrives FIRST. The request is promise-backed,
      // so the error settles nothing: the slot still owns the
      // request (a duplicate click coalesces, no branding).
      await harness.failWithErrorEvent();
      expect(container.textContent).not.toContain("Pointer lock unavailable");
      act(() => lockPrompt(container).click());
      expect(harness.requestCalls).toBe(1);

      // The rejection then settles it — once. Failure branded,
      // no automatic retry issued.
      await harness.settleReject(0);
      expect(lockPrompt(container)?.textContent).toContain("Pointer lock unavailable");
      expect(harness.requestCalls).toBe(1);

      // A further redundant error after settlement is a no-op,
      // and the user's retry proceeds normally.
      await harness.failWithErrorEvent();
      expect(harness.requestCalls).toBe(1);
      act(() => lockPrompt(container).click());
      expect(harness.requestCalls).toBe(2);
      await harness.acquireAndSettle(1);
      expect(document.pointerLockElement).toBe(canvas);
      expect(lockPrompt(container)).toBeFalsy();

      expect(errors).toEqual([]);
    } finally {
      harness?.restore();
      consoleSpy.mockRestore();
      window.removeEventListener("error", onError);
    }
  }, 30000);

  it("legacy void: error settles only the outstanding unsettled void request; a change-settled successor is immune", async () => {
    const onCenter = vi.fn();
    const errors = [];
    const onError = (e) => errors.push(e.message || String(e.error || e));
    window.addEventListener("error", onError);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let harness;
    try {
      const { container, canvas, mount } = mountViewport(roomDesign(), "fr10c:level_1", onCenter);
      stubCapture(canvas, mount);
      harness = installLockHarness(canvas, { legacy: true });
      fireResize(1024, 640);
      expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);

      // Void A: the error is its only failure signal and
      // settles it.
      act(() => modeButton(container, "Walk").click());
      act(() => lockPrompt(container).click());
      expect(harness.requestCalls).toBe(1);
      await harness.failWithErrorEvent();
      expect(lockPrompt(container)?.textContent).toContain("Pointer lock unavailable");

      // Void B starts and is settled by its change event
      // (acquisition accepted).
      act(() => lockPrompt(container).click());
      expect(harness.requestCalls).toBe(2);
      await harness.acquire();
      expect(document.pointerLockElement).toBe(canvas);
      expect(lockPrompt(container)).toBeFalsy();

      // A stale second error now arrives: B was already settled
      // by its change event, so the error settles nothing — the
      // held lock stands untouched.
      await harness.failWithErrorEvent();
      expect(harness.exitCalls).toBe(0);
      expect(document.pointerLockElement).toBe(canvas);
      expect(lockPrompt(container)).toBeFalsy();
      expect(container.textContent).not.toContain("Pointer lock unavailable");

      // Consecutive genuine void failures still settle (the
      // legacy path is retained, never wedged): exit, request
      // C, its own error settles it as a failure.
      await harness.browserExit();
      expect(lockPrompt(container)?.textContent).toContain("Click to look around");
      act(() => lockPrompt(container).click());
      expect(harness.requestCalls).toBe(3);
      await harness.failWithErrorEvent();
      expect(lockPrompt(container)?.textContent).toContain("Pointer lock unavailable");

      // And the next void request proceeds and acquires.
      act(() => lockPrompt(container).click());
      expect(harness.requestCalls).toBe(4);
      await harness.acquire();
      expect(document.pointerLockElement).toBe(canvas);
      expect(lockPrompt(container)).toBeFalsy();

      expect(errors).toEqual([]);
    } finally {
      harness?.restore();
      consoleSpy.mockRestore();
      window.removeEventListener("error", onError);
    }
  }, 30000);

  it("pumped request failing for lack of user activation lands in the user-retryable state, no retry loop", async () => {
    const onCenter = vi.fn();
    const errors = [];
    const onError = (e) => errors.push(e.message || String(e.error || e));
    window.addEventListener("error", onError);
    let harness;
    try {
      const { container, canvas, mount } = mountViewport(roomDesign(), "fr10d:level_1", onCenter);
      stubCapture(canvas, mount);
      harness = installLockHarness(canvas);
      fireResize(1024, 640);
      expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);

      // A outstanding; Escape + reentry queues B. A's rejection
      // pumps B — issued from a settlement callback, not a user
      // gesture, so it may lack transient activation.
      act(() => modeButton(container, "Walk").click());
      act(() => lockPrompt(container).click());
      act(() => {
        window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      act(() => modeButton(container, "Walk").click());
      act(() => lockPrompt(container).click());
      expect(harness.requestCalls).toBe(1);
      await harness.settleReject(0);
      expect(harness.requestCalls).toBe(2);

      // B rejects (activation failure): same user-retryable
      // state as a direct rejection — prompt present and
      // clickable — and the native request count stays bounded
      // (no automatic retry loop).
      await harness.settleReject(1);
      expect(lockPrompt(container)?.textContent).toContain("Pointer lock unavailable");
      expect(harness.requestCalls).toBe(2);

      // The user's click (a fresh gesture) retries and locks.
      act(() => lockPrompt(container).click());
      expect(harness.requestCalls).toBe(3);
      await harness.acquireAndSettle(2);
      expect(document.pointerLockElement).toBe(canvas);
      expect(lockPrompt(container)).toBeFalsy();
      expect(harness.requestCalls).toBe(3);

      expect(errors).toEqual([]);
    } finally {
      harness?.restore();
      window.removeEventListener("error", onError);
    }
  }, 30000);
});
