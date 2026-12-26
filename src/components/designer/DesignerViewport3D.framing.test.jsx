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
// FR13: controllable build-failure injection. buildThreeScene is the
// real builder unless failBuilds is set, in which case it throws the
// way a construction failure would — driving runOwnedBuild's onError
// (noteBuildFailed + visible error/Retry) exactly as production does.
const buildControl = vi.hoisted(() => ({ failBuilds: false, calls: [] }));
vi.mock("@/domains/roomDesigner/designerThreeModel", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    buildThreeScene: (design) => {
      // PR #851: record every build execution (by design identity)
      // so the deferral tests can count hidden vs visible builds.
      // Test-side expectedFit calls pass their own design objects;
      // counts are taken as deltas per design identity.
      buildControl.calls.push(design);
      if (buildControl.failBuilds) throw new Error("injected build failure (FR13 test)");
      return actual.buildThreeScene(design);
    },
  };
});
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
      // Real three's setSize writes the canvas CSS size synchronously,
      // so getBoundingClientRect after a setSize reflects the NEW
      // size — and before it, the PREVIOUS one. FR11's stale-measure
      // defect lives in that gap; the stub must reproduce it.
      this.domElement.style.width = `${w}px`;
      this.domElement.style.height = `${h}px`;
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
  fitDistanceForRadius,
  boundsRadiusFromTarget,
  walkStartPose,
} from "./DesignerViewport3D.jsx";
import { buildThreeScene } from "@/domains/roomDesigner/designerThreeModel";
import { createEmptyDesign, addWall, placeSymbol } from "@/domains/roomDesigner/designerDocument";
import { buildFccuPlotPlan } from "@/domains/roomDesigner/fccuPlotPlanSample";

// DesignerCanvasArea loads the viewport via next/dynamic; resolve it
// synchronously (same passthrough as DesignerCanvasArea.test.jsx) so
// the FR11 composition test mounts the REAL viewport through the
// production view-switch path.
vi.mock("next/dynamic", () => ({
  default: (loader) => {
    let Resolved = null;
    loader().then((mod) => {
      Resolved = mod.default || mod;
    });
    return function DynamicPassthrough(props) {
      if (!Resolved) return null;
      return <Resolved {...props} />;
    };
  },
}));

import DesignerCanvasArea from "./DesignerCanvasArea.jsx";

let roCallback = null;
const roObservers = new Set();
let roots = [];

beforeAll(() => {
  window.localStorage.setItem("forge-3d-quality", "low");
  window.ResizeObserver = class {
    constructor(cb) {
      this.cb = cb;
      this.targets = new Set();
      roObservers.add(this);
      roCallback = cb;
    }
    observe(t) {
      this.targets.add(t);
    }
    unobserve(t) {
      this.targets.delete(t);
    }
    disconnect() {
      roObservers.delete(this);
    }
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
  buildControl.failBuilds = false;
  buildControl.calls.length = 0;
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
    for (const o of [...roObservers]) {
      const targets = o.targets.size ? [...o.targets] : [null];
      o.cb(targets.map((t) => ({ target: t, contentRect: { width, height } })));
    }
  });
}

/** Fire only the observers watching `el` (or an ancestor/descendant of it). */
function fireResizeFor(el, width, height) {
  act(() => {
    for (const o of [...roObservers]) {
      const targets = [...o.targets].filter(
        (t) => t === el || t?.contains?.(el) || el?.contains?.(t),
      );
      if (targets.length) {
        o.cb(targets.map((t) => ({ target: t, contentRect: { width, height } })));
      }
    }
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

// PR #851: build executions recorded by design identity (see the
// buildThreeScene mock). Tests take baselines per design object so
// test-side expectedFit calls never pollute component counts.
const buildsOf = (design) => buildControl.calls.filter((d) => d === design).length;
// The camera's creation pose before any framing lands.
const CREATION_POSE = new THREE.Vector3(360, 360, 360);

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

// ---------------------------------------------------------------------------
// FR11 (Jason acceptance FAIL 2026-12-13 22:16 CST): switching to 3D he
// couldn't see the unit; Walk showed nothing. Mechanism (code-verified):
// framing is one-shot per autoFitKey at the first non-empty build commit,
// which normally lands while the 3D pane is hidden behind 2D — fitted at
// the 800/600 fallback aspect. The hidden->visible refit then measured
// the visible strip from the canvas rect BEFORE renderer.setSize ran
// (stale 800x600), fitted distance at the stale aspect (or skipped via
// its 5% gate), and consumed wasHidden; the animate loop later synced
// the true aspect but never refit distance. At a 430x790 strip the
// camera sat at 58% of the needed distance and bounds corners projected
// to |x| ~1.63 — the unit cropped out. Full-width desktop was inert
// (both aspects share the 25deg vertical half-angle), which is why the
// GPU recheck passed. Jason's "zoom in on 2D first fixed it" is a
// sequence artifact: his first entry ran setSize at real size, so his
// second entry measured the true rect and self-healed. No 2D view state
// reaches the 3D camera (DesignerCanvasArea passes no scale/offset).
//
// These tests drive the production sequence with a faithful layout
// model: the canvas rect follows the last setSize (StubRenderer now
// writes style size like real three), display:none reports a zero
// rect, and the ResizeObserver reports 0x0 while hidden. The FR7
// fixture stubbed the final rect before fireResize and mounted
// visible, omitting the stale-canvas mechanism — that gap is why the
// suite passed while production failed.
// ---------------------------------------------------------------------------

/** Mutable layout model: mount size + canvas rect follow production rules. */
function installLayout(canvas, mount, layout) {
  Object.defineProperty(mount, "clientWidth", { get: () => layout.mountW, configurable: true });
  Object.defineProperty(mount, "clientHeight", { get: () => layout.mountH, configurable: true });
  canvas.getBoundingClientRect = () => {
    if (layout.hidden) {
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
    }
    const w = parseFloat(canvas.style.width) || 0;
    const h = parseFloat(canvas.style.height) || 0;
    return {
      left: layout.left, top: layout.top,
      right: layout.left + w, bottom: layout.top + h,
      width: w, height: h, x: layout.left, y: layout.top,
    };
  };
}

function mountHiddenViewport(design, autoFitKey, onFloorCenterChange) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push({ root });
  act(() => {
    root.render(viewportEl(design, autoFitKey, onFloorCenterChange));
  });
  const canvas = container.querySelector("canvas");
  const mount = canvas.parentElement;
  const layout = { hidden: true, left: 0, top: 0, mountW: 0, mountH: 0 };
  installLayout(canvas, mount, layout);
  fireResizeFor(mount, 0, 0);
  return { root, container, canvas, mount, layout };
}

function showPane(mount, layout, w, h, { left = 0, top = 0 } = {}) {
  layout.hidden = false;
  layout.left = left;
  layout.top = top;
  layout.mountW = w;
  layout.mountH = h;
  fireResizeFor(mount, w, h);
}

function hidePane(mount, layout) {
  layout.hidden = true;
  layout.mountW = 0;
  layout.mountH = 0;
  fireResizeFor(mount, 0, 0);
}

/** The target/radius/distance frameCameraOnModel produces for `built` at `aspect`. */
function expectedFit(built, aspect) {
  const f = built.floor;
  const floorSize = Math.max(f.maxX - f.minX, f.maxZ - f.minZ, 240);
  const target = {
    x: (f.minX + f.maxX) / 2,
    y: Math.min(builtTallestIn(built), floorSize) * 0.3,
    z: (f.minZ + f.maxZ) / 2,
  };
  const radius = boundsRadiusFromTarget(built, target);
  return { target, radius, dist: fitDistanceForRadius(radius, 50, aspect) };
}

const camDistTo = (camera, target) =>
  camera.position.distanceTo(new THREE.Vector3(target.x, target.y, target.z));

const settle = (ms = 800) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

describe("FR11 hidden-framing show refit (Jason acceptance FAIL)", () => {
  it("first build defers while hidden; show at 430x790 builds once and frames the whole plant", { timeout: 30000 }, async () => {
    const design = buildFccuPlotPlan().levels[0].design;
    const built = buildThreeScene(design);
    const onCenter = vi.fn();
    Object.defineProperty(window, "innerWidth", { value: 960, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 900, configurable: true });
    const { mount, layout } = mountHiddenViewport(design, "fccu-fr11:level_1", onCenter);
    const camera = capturedCameras[capturedCameras.length - 1];

    // PR #851: the first build defers while hidden — no
    // buildThreeScene execution, camera still at its creation
    // pose (pre-#851 this build ran hidden and framed at the
    // 800/600 fallback aspect; the show assertions below are the
    // FR11 regression, unchanged).
    const buildsAtMount = buildsOf(design);
    await settle(1500);
    expect(buildsOf(design)).toBe(buildsAtMount);
    expect(camera.position.distanceTo(CREATION_POSE)).toBeLessThan(5);

    // 2D -> 3D switch into a half-window strip. The canvas rect is
    // still the stale 800x600 at ResizeObserver time.
    showPane(mount, layout, 430, 790);
    // Exactly one catch-up build on show (waited, not settled: the
    // deferred build starts at the show, so under suite load it
    // needs longer than a fixed settle).
    expect(await waitFor(() => buildsOf(design) === buildsAtMount + 1)).toBe(true);

    const stripFit = expectedFit(built, 430 / 790);
    expect(camera.aspect).toBeCloseTo(430 / 790, 3);
    expect(
      await waitFor(() => Math.abs(camDistTo(camera, stripFit.target) - stripFit.dist) < stripFit.dist * 0.02),
    ).toBe(true);
    for (const ndc of boundsCornersNdc(camera, built)) {
      expect(Math.abs(ndc.x)).toBeLessThanOrEqual(1.001);
      expect(Math.abs(ndc.y)).toBeLessThanOrEqual(1.001);
      expect(ndc.z).toBeLessThan(1);
    }
  });

  it("show at 360px phone width frames the whole plant on first entry", { timeout: 30000 }, async () => {
    const design = buildFccuPlotPlan().levels[0].design;
    const built = buildThreeScene(design);
    const onCenter = vi.fn();
    Object.defineProperty(window, "innerWidth", { value: 360, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 640, configurable: true });
    const { mount, layout } = mountHiddenViewport(design, "fccu-fr11-phone:level_1", onCenter);
    const camera = capturedCameras[capturedCameras.length - 1];

    // PR #851: first build defers while hidden (see the 430x790
    // case); the phone-width entry assertions are unchanged.
    const buildsAtMount = buildsOf(design);
    await settle(1500);
    expect(buildsOf(design)).toBe(buildsAtMount);
    expect(camera.position.distanceTo(CREATION_POSE)).toBeLessThan(5);

    showPane(mount, layout, 360, 640);
    expect(await waitFor(() => buildsOf(design) === buildsAtMount + 1)).toBe(true);

    const phoneFit = expectedFit(built, 360 / 640);
    expect(
      await waitFor(() => Math.abs(camDistTo(camera, phoneFit.target) - phoneFit.dist) < phoneFit.dist * 0.02),
    ).toBe(true);
    for (const ndc of boundsCornersNdc(camera, built)) {
      expect(Math.abs(ndc.x)).toBeLessThanOrEqual(1.001);
      expect(Math.abs(ndc.y)).toBeLessThanOrEqual(1.001);
    }
  });

  it("bounds moved by a same-identity edit while hidden: show reframes on the new bounds", { timeout: 30000 }, async () => {
    const onCenter = vi.fn();
    Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
    const initial = roomDesign();
    const { root, mount, layout } = mountHiddenViewport(initial, "fr11-bounds:level_1", onCenter);
    const camera = capturedCameras[capturedCameras.length - 1];

    // PR #851: the first build defers while hidden — the camera
    // never leaves its creation pose in 2D (pre-#851 it framed
    // hidden at the fallback aspect; the entry assertions below
    // are unchanged).
    await settle(1500);
    expect(buildsOf(initial)).toBe(0);
    expect(camera.position.distanceTo(CREATION_POSE)).toBeLessThan(5);

    // Same identity, bounds-moving edit while still in 2D: a far wall
    // extends the floor from 0..240 to 0..2240 in x.
    let edited = roomDesign();
    edited = addWall(edited, { x: 2000, y: 0 }, { x: 2240, y: 0 });
    edited = addWall(edited, { x: 2240, y: 0 }, { x: 2240, y: 240 });
    edited = addWall(edited, { x: 2240, y: 240 }, { x: 2000, y: 240 });
    const editedBuilt = buildThreeScene(edited);
    const newCx = (editedBuilt.floor.minX + editedBuilt.floor.maxX) / 2;
    const newCz = (editedBuilt.floor.minZ + editedBuilt.floor.maxZ) / 2;
    const editedBuildsBefore = buildsOf(edited);
    act(() => {
      root.render(viewportEl(edited, "fr11-bounds:level_1", onCenter));
    });
    await settle(2500); // PR #851: the rebuild defers — no hidden build
    expect(buildsOf(edited)).toBe(editedBuildsBefore);

    showPane(mount, layout, 1024, 640);
    // Entry must frame the CURRENT bounds: the orbit target moves to
    // the new center instead of staying on the pre-edit room center.
    expect(await waitFor(() => centeredOn(onCenter, newCx, newCz))).toBe(true);
    const fit = expectedFit(editedBuilt, 1024 / 640);
    expect(Math.abs(camDistTo(camera, fit.target) - fit.dist)).toBeLessThan(fit.dist * 0.02);
    for (const ndc of boundsCornersNdc(camera, editedBuilt)) {
      expect(Math.abs(ndc.x)).toBeLessThanOrEqual(1.001);
      expect(Math.abs(ndc.y)).toBeLessThanOrEqual(1.001);
    }
  });

  it("camera touched by the user: show never yanks the target after a bounds-moving edit", { timeout: 30000 }, async () => {
    const onCenter = vi.fn();
    const { root, canvas, mount } = mountViewport(roomDesign(), "fr11-touched:level_1", onCenter);
    const layout = { hidden: false, left: 0, top: 0, mountW: 1024, mountH: 640 };
    installLayout(canvas, mount, layout);
    for (const el of [canvas, mount]) {
      el.setPointerCapture = () => {};
      el.releasePointerCapture = () => {};
      el.hasPointerCapture = () => false;
    }
    Object.defineProperty(canvas, "clientWidth", { value: 1024, configurable: true });
    Object.defineProperty(canvas, "clientHeight", { value: 640, configurable: true });
    fireResize(1024, 640);
    expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);
    const camera = capturedCameras[capturedCameras.length - 1];

    // The user pans: target leaves the framed center.
    const pointer = (type, init) => new window.PointerEvent(type, { bubbles: true, ...init });
    onCenter.mockClear();
    act(() => {
      canvas.dispatchEvent(pointer("pointerdown", { pointerId: 1, button: 2, buttons: 2, clientX: 512, clientY: 320 }));
      canvas.dispatchEvent(pointer("pointermove", { pointerId: 1, button: 2, buttons: 2, clientX: 612, clientY: 320 }));
      canvas.dispatchEvent(pointer("pointerup", { pointerId: 1, button: 2, buttons: 0, clientX: 612, clientY: 320 }));
    });
    const panned = () =>
      onCenter.mock.calls.some((c) => Math.abs(c[0].x - 120) > 5 || Math.abs(c[0].y - 120) > 5);
    expect(await waitFor(panned)).toBe(true);
    const userTarget = onCenter.mock.calls[onCenter.mock.calls.length - 1][0];
    const userPos = camera.position.clone();

    // Hide, move the bounds under the same identity, show again.
    hidePane(mount, layout);
    let edited = roomDesign();
    edited = addWall(edited, { x: 2000, y: 0 }, { x: 2240, y: 0 });
    edited = addWall(edited, { x: 2240, y: 0 }, { x: 2240, y: 240 });
    act(() => {
      root.render(viewportEl(edited, "fr11-touched:level_1", onCenter));
    });
    await settle(2500);
    showPane(mount, layout, 1024, 640);
    await settle();

    // The show must not reframe: the new bounds center (1120, 120)
    // is never reported as the target, and the camera stays where
    // the user left it (aspect is unchanged across this hide/show,
    // so not even a distance refit may move it).
    expect(centeredOn(onCenter, 1120, 120)).toBe(false);
    expect(camera.position.distanceTo(userPos)).toBeLessThan(2);
    // Force a fresh target report with a 2px pan: it must still be
    // the user's target, nowhere near the new bounds center.
    onCenter.mockClear();
    act(() => {
      canvas.dispatchEvent(pointer("pointerdown", { pointerId: 9, button: 2, buttons: 2, clientX: 512, clientY: 320 }));
      canvas.dispatchEvent(pointer("pointermove", { pointerId: 9, button: 2, buttons: 2, clientX: 514, clientY: 320 }));
      canvas.dispatchEvent(pointer("pointerup", { pointerId: 9, button: 2, buttons: 0, clientX: 514, clientY: 320 }));
    });
    expect(await waitFor(() => onCenter.mock.calls.length > 0)).toBe(true);
    const reported = onCenter.mock.calls[onCenter.mock.calls.length - 1][0];
    expect(Math.abs(reported.x - userTarget.x)).toBeLessThan(20);
    expect(Math.abs(reported.y - userTarget.y)).toBeLessThan(20);
  });

  it("composition: DesignerCanvasArea 2d -> 3d switch frames the plant in the strip", { timeout: 30000 }, async () => {
    const design = buildFccuPlotPlan().levels[0].design;
    const built = buildThreeScene(design);
    const onCenter = vi.fn();
    Object.defineProperty(window, "innerWidth", { value: 960, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 900, configurable: true });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push({ root });
    const areaEl = (view) => (
      <DesignerCanvasArea
        view={view}
        design={design}
        tool="select"
        selection={null}
        multiSelection={[]}
        calibration={null}
        pendingCatalogId={null}
        pendingRoomTemplate="bedroom"
        pendingPipe={{ diameterIn: 2 }}
        pendingSymbol={null}
        pendingCustomShape={null}
        orthoSnap
        layerVisibility={{}}
        dispatch={vi.fn()}
        zoomRequest={null}
        autoFitKey="fccu-fr11-area:level_1"
        onFloorCenterChange={onCenter}
      />
    );
    act(() => {
      root.render(areaEl("2d"));
    });
    await settle(300); // dynamic passthrough resolves
    const pane3d = container.querySelector('[data-testid="canvas-pane-3d"]');
    const canvas = pane3d.querySelector("canvas");
    const mount = canvas.parentElement;
    const layout = { hidden: true, left: 0, top: 0, mountW: 0, mountH: 0 };
    installLayout(canvas, mount, layout);
    fireResizeFor(mount, 0, 0);
    const camera = capturedCameras[capturedCameras.length - 1];
    // PR #851: mounted in 2D, the first build defers — no hidden
    // build through the production view-switch composition either.
    const buildsAtMount = buildsOf(design);
    await settle(1500);
    expect(buildsOf(design)).toBe(buildsAtMount);
    expect(camera.position.distanceTo(CREATION_POSE)).toBeLessThan(5);

    act(() => {
      root.render(areaEl("3d"));
    });
    showPane(mount, layout, 430, 790);

    const stripFit = expectedFit(built, 430 / 790);
    expect(
      await waitFor(() => Math.abs(camDistTo(camera, stripFit.target) - stripFit.dist) < stripFit.dist * 0.02),
    ).toBe(true);
    for (const ndc of boundsCornersNdc(camera, built)) {
      expect(Math.abs(ndc.x)).toBeLessThanOrEqual(1.001);
      expect(Math.abs(ndc.y)).toBeLessThanOrEqual(1.001);
    }
  });
});


  it("repeat entries stay framed: show, hide, show again at the strip", { timeout: 30000 }, async () => {
    const design = buildFccuPlotPlan().levels[0].design;
    const built = buildThreeScene(design);
    const onCenter = vi.fn();
    Object.defineProperty(window, "innerWidth", { value: 960, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 900, configurable: true });
    const { mount, layout } = mountHiddenViewport(design, "fccu-probe:level_1", onCenter);
    const camera = capturedCameras[capturedCameras.length - 1];
    // PR #851: first build defers while hidden.
    const buildsAtMount = buildsOf(design);
    await settle(1500);
    expect(buildsOf(design)).toBe(buildsAtMount);
    const maxAbsX = () => Math.max(...boundsCornersNdc(camera, built).map((n) => Math.abs(n.x)));
    const stripFit = expectedFit(built, 430 / 790);
    // First entry must already be framed (pre-FR11 it cropped at
    // |x| 1.754 and only a second entry self-healed — Jason's
    // "zoom in on 2D first" sequence).
    showPane(mount, layout, 430, 790);
    expect(await waitFor(() => maxAbsX() <= 1.001)).toBe(true);
    expect(Math.abs(camDistTo(camera, stripFit.target) - stripFit.dist)).toBeLessThan(stripFit.dist * 0.02);
    expect(buildsOf(design)).toBe(buildsAtMount + 1);
    hidePane(mount, layout);
    await settle(300);
    showPane(mount, layout, 430, 790);
    await settle();
    // PR #851: a show with no intervening edit builds nothing.
    expect(buildsOf(design)).toBe(buildsAtMount + 1);
    expect(maxAbsX()).toBeLessThanOrEqual(1.001);
    expect(Math.abs(camDistTo(camera, stripFit.target) - stripFit.dist)).toBeLessThan(stripFit.dist * 0.02);
  });

describe("FR11 Walk spawn faces the unit", () => {
  function offsetUnitDesign() {
    let d = plotDesign();
    d = placeSymbol(d, "processEquipment", "centrifugal-pump", 1200, 700);
    d = placeSymbol(d, "processEquipment", "centrifugal-pump", 1400, 700);
    d = placeSymbol(d, "processEquipment", "centrifugal-pump", 1200, 900);
    return d;
  }

  function equipmentCentroid(built) {
    let sx = 0;
    let sz = 0;
    let sw = 0;
    for (const e of built.equipment) {
      const w = Math.max(e.widthIn * e.depthIn, 1);
      sx += e.x * w;
      sz += e.z * w;
      sw += w;
    }
    return { x: sx / sw, z: sz / sw };
  }

  it("offset unit in a large plot: spawn looks at the equipment centroid, inside the frustum", () => {
    const built = buildThreeScene(offsetUnitDesign());
    expect(built.equipment.length).toBe(3);
    const centroid = equipmentCentroid(built);
    const pose = walkStartPose(built);
    expect(pose).toBeTruthy();
    // Spawn stays on the plot.
    expect(pose.position.x).toBeGreaterThanOrEqual(built.floor.minX);
    expect(pose.position.x).toBeLessThanOrEqual(built.floor.maxX);
    expect(pose.position.z).toBeGreaterThanOrEqual(built.floor.minZ);
    expect(pose.position.z).toBeLessThanOrEqual(built.floor.maxZ);
    const camera = new THREE.PerspectiveCamera(50, 430 / 790, 1, 24000);
    camera.position.set(pose.position.x, pose.position.y, pose.position.z);
    camera.lookAt(pose.lookAt.x, pose.lookAt.y, pose.lookAt.z);
    camera.updateMatrixWorld();
    const ndc = new THREE.Vector3(centroid.x, 12, centroid.z).project(camera);
    expect(Math.abs(ndc.x)).toBeLessThanOrEqual(0.35);
    expect(Math.abs(ndc.y)).toBeLessThanOrEqual(0.6);
    expect(ndc.z).toBeLessThan(1);
    // Facing the unit, not merely containing it at the frame edge.
    const forward = new THREE.Vector3();
    camera.getWorldDirection(forward);
    const toCentroid = new THREE.Vector3(
      centroid.x - pose.position.x, 0, centroid.z - pose.position.z,
    ).normalize();
    expect(forward.x * toCentroid.x + forward.z * toCentroid.z).toBeGreaterThan(0.9);
  });

  it("room design: spawn stays in the room facing across it (no regression)", () => {
    const built = buildThreeScene(roomDesign());
    const pose = walkStartPose(built);
    expect(pose).toBeTruthy();
    expect(pose.position.x).toBeGreaterThan(built.floor.minX);
    expect(pose.position.x).toBeLessThan(built.floor.maxX);
    expect(pose.position.z).toBeGreaterThan(built.floor.minZ);
    expect(pose.position.z).toBeLessThan(built.floor.maxZ);
    const camera = new THREE.PerspectiveCamera(50, 16 / 9, 1, 24000);
    camera.position.set(pose.position.x, pose.position.y, pose.position.z);
    camera.lookAt(pose.lookAt.x, pose.lookAt.y, pose.lookAt.z);
    camera.updateMatrixWorld();
    const center = new THREE.Vector3(120, 66, 120).project(camera);
    expect(Math.abs(center.x)).toBeLessThanOrEqual(0.35);
    expect(center.z).toBeLessThan(1);
  });
});

// FR12 (FR11 verdict P2-1/P2-2, drop 5cc85f08d): the show transition
// judges the PREVIOUS committed build, so a same-identity edit whose
// rebuild was still pending at show committed afterwards without any
// entry reframe (build-commit framing requires a changed identity) —
// the first frame showed current bounds unframed. And cameraTouched
// missed explicit user positioning that never fires OrbitControls'
// 'start' (named-view recall, ViewCube), so a deliberately recalled
// view could be reframed away on show. FR12 carries a
// generation-bound entry obligation through the pending build and
// marks explicit positioning as touched. Negative controls on
// 03be9c6e: scenarios 1, 4, 5 fail (3 also fails; 2 is a guard).
describe("FR12 pending-build entry obligation (FR11 P2-1)", () => {
  function boundsMovingEdit(base) {
    let edited = base;
    edited = addWall(edited, { x: 2000, y: 0 }, { x: 2240, y: 0 });
    edited = addWall(edited, { x: 2240, y: 0 }, { x: 2240, y: 240 });
    edited = addWall(edited, { x: 2240, y: 240 }, { x: 2000, y: 240 });
    return edited;
  }

  async function mountHiddenRoomFramed(key, onCenter, onFirstFrameRendered = vi.fn()) {
    Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push({ root });
    const el = (design) => (
      <DesignerViewport3D
        design={design}
        autoFitKey={key}
        selection={null}
        multiSelection={[]}
        dispatch={vi.fn()}
        onFloorCenterChange={onCenter}
        onFirstFrameRendered={onFirstFrameRendered}
        onSceneBuildError={vi.fn()}
      />
    );
    const initial = roomDesign();
    act(() => {
      root.render(el(initial));
    });
    const canvas = container.querySelector("canvas");
    const mount = canvas.parentElement;
    const layout = { hidden: true, left: 0, top: 0, mountW: 0, mountH: 0 };
    installLayout(canvas, mount, layout);
    fireResizeFor(mount, 0, 0);
    const camera = capturedCameras[capturedCameras.length - 1];
    // PR #851: mounted hidden, the first build defers. Show once
    // to land the framed room these scenarios start from, then
    // hide again — the framed previous build is the FR12 premise.
    await settle(1200);
    expect(buildsOf(initial)).toBe(0);
    showPane(mount, layout, 1024, 640);
    const roomFit = expectedFit(buildThreeScene(roomDesign()), 1024 / 640);
    expect(
      await waitFor(
        () =>
          camera.position.distanceTo(CREATION_POSE) > 5 &&
          Math.abs(camDistTo(camera, roomFit.target) - roomFit.dist) < roomFit.dist * 0.02,
      ),
    ).toBe(true);
    hidePane(mount, layout);
    await settle(300);
    return { root, el, canvas, mount, layout, camera };
  }

  it("hidden edit -> show -> pending build commits: entry reframe resolves on current bounds at first frame", { timeout: 30000 }, async () => {
    const onCenter = vi.fn();
    const firstFrameDists = [];
    let cameraRef = null;
    const onFirstFrameRendered = () => {
      if (cameraRef) firstFrameDists.push(cameraRef.position.clone());
    };
    const { root, el, mount, layout, camera } = await mountHiddenRoomFramed(
      "fr12-pending:level_1",
      onCenter,
      onFirstFrameRendered,
    );
    cameraRef = camera;

    // Edit in 2D (bounds 0..240 -> 0..2240), then switch to 3D
    // BEFORE the rebuild commits (120ms debounce + async build):
    // the show transition can only judge the previous build.
    const edited = boundsMovingEdit(roomDesign());
    const editedBuilt = buildThreeScene(edited);
    const fit = expectedFit(editedBuilt, 1024 / 640);
    act(() => {
      root.render(el(edited));
    });
    showPane(mount, layout, 1024, 640);

    // The pending build commits: the entry obligation resolves
    // against the CURRENT bounds — target moves to the new center
    // and the whole edited design fits the frustum.
    expect(await waitFor(() => centeredOn(onCenter, 1120, 120))).toBe(true);
    expect(Math.abs(camDistTo(camera, fit.target) - fit.dist)).toBeLessThan(fit.dist * 0.02);
    for (const ndc of boundsCornersNdc(camera, editedBuilt)) {
      expect(Math.abs(ndc.x)).toBeLessThanOrEqual(1.001);
      expect(Math.abs(ndc.y)).toBeLessThanOrEqual(1.001);
    }
    // First frame of the new scene was already framed (resolution
    // precedes the first-frame signal).
    expect(firstFrameDists.length).toBeGreaterThan(0);
    const firstDist = firstFrameDists[0].distanceTo(new THREE.Vector3(fit.target.x, fit.target.y, fit.target.z));
    expect(Math.abs(firstDist - fit.dist)).toBeLessThan(fit.dist * 0.02);
  });

  it("user positions the camera while the build is pending: commit does not yank it", { timeout: 30000 }, async () => {
    const onCenter = vi.fn();
    const { root, el, canvas, mount, layout, camera } = await mountHiddenRoomFramed(
      "fr12-pending-touched:level_1",
      onCenter,
    );
    for (const el2 of [canvas, mount]) {
      el2.setPointerCapture = () => {};
      el2.releasePointerCapture = () => {};
      el2.hasPointerCapture = () => false;
    }
    Object.defineProperty(canvas, "clientWidth", { value: 1024, configurable: true });
    Object.defineProperty(canvas, "clientHeight", { value: 640, configurable: true });

    const edited = boundsMovingEdit(roomDesign());
    act(() => {
      root.render(el(edited));
    });
    showPane(mount, layout, 1024, 640);
    // Pan immediately — the build is still pending (debounce has
    // not fired), so this positioning intervenes before commit.
    const pointer = (type, init) => new window.PointerEvent(type, { bubbles: true, ...init });
    onCenter.mockClear();
    act(() => {
      canvas.dispatchEvent(pointer("pointerdown", { pointerId: 1, button: 2, buttons: 2, clientX: 512, clientY: 320 }));
      canvas.dispatchEvent(pointer("pointermove", { pointerId: 1, button: 2, buttons: 2, clientX: 612, clientY: 320 }));
      canvas.dispatchEvent(pointer("pointerup", { pointerId: 1, button: 2, buttons: 0, clientX: 612, clientY: 320 }));
    });
    const panned = () =>
      onCenter.mock.calls.some((c) => Math.abs(c[0].x - 120) > 5 || Math.abs(c[0].y - 120) > 5);
    expect(await waitFor(panned)).toBe(true);
    const userPos = camera.position.clone();

    await settle(2500); // pending build commits under the user's camera
    expect(centeredOn(onCenter, 1120, 120)).toBe(false);
    expect(camera.position.distanceTo(userPos)).toBeLessThan(2);
  });

  it("superseded pending build: obligation resolves against the surviving build only", { timeout: 30000 }, async () => {
    const onCenter = vi.fn();
    const { root, el, mount, layout, camera } = await mountHiddenRoomFramed(
      "fr12-superseded:level_1",
      onCenter,
    );

    // Edit A moves bounds to 2240 (center 1120); show; edit B
    // supersedes A before A commits, moving bounds to 4240
    // (center 2120).
    const editA = boundsMovingEdit(roomDesign());
    act(() => {
      root.render(el(editA));
    });
    showPane(mount, layout, 1024, 640);
    let editB = editA;
    editB = addWall(editB, { x: 4000, y: 0 }, { x: 4240, y: 0 });
    editB = addWall(editB, { x: 4240, y: 0 }, { x: 4240, y: 240 });
    editB = addWall(editB, { x: 4240, y: 240 }, { x: 4000, y: 240 });
    const builtB = buildThreeScene(editB);
    act(() => {
      root.render(el(editB));
    });

    expect(await waitFor(() => centeredOn(onCenter, 2120, 120))).toBe(true);
    // A's bounds were never framed: its build never committed.
    expect(centeredOn(onCenter, 1120, 120)).toBe(false);
    const fit = expectedFit(builtB, 1024 / 640);
    expect(Math.abs(camDistTo(camera, fit.target) - fit.dist)).toBeLessThan(fit.dist * 0.02);
    for (const ndc of boundsCornersNdc(camera, builtB)) {
      expect(Math.abs(ndc.x)).toBeLessThanOrEqual(1.001);
      expect(Math.abs(ndc.y)).toBeLessThanOrEqual(1.001);
    }
  });
});

describe("FR12 explicit positioning provenance (FR11 P2-2)", () => {
  function mountVisibleRoom(design, key, onCenter) {
    Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
    const { root, container, canvas, mount } = mountViewport(design, key, onCenter);
    const layout = { hidden: false, left: 0, top: 0, mountW: 1024, mountH: 640 };
    installLayout(canvas, mount, layout);
    for (const el of [canvas, mount]) {
      el.setPointerCapture = () => {};
      el.releasePointerCapture = () => {};
      el.hasPointerCapture = () => false;
    }
    Object.defineProperty(canvas, "clientWidth", { value: 1024, configurable: true });
    Object.defineProperty(canvas, "clientHeight", { value: 640, configurable: true });
    fireResize(1024, 640);
    return { root, container, canvas, mount, layout };
  }

  function boundsMovingEdit(base) {
    let edited = base;
    edited = addWall(edited, { x: 2000, y: 0 }, { x: 2240, y: 0 });
    edited = addWall(edited, { x: 2240, y: 0 }, { x: 2240, y: 240 });
    edited = addWall(edited, { x: 2240, y: 240 }, { x: 2000, y: 240 });
    return edited;
  }

  it("saved-view recall -> bounds-moving edit -> hide/show: recalled view is preserved", { timeout: 30000 }, async () => {
    const onCenter = vi.fn();
    const design = roomDesign();
    design.cameraViews = [
      {
        id: "v1",
        name: "View 1",
        pose: { position: { x: 700, y: 400, z: 700 }, target: { x: 60, y: 30, z: 60 } },
      },
    ];
    const { root, container, mount, layout } = mountVisibleRoom(design, "fr12-recall:level_1", onCenter);
    expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);
    const camera = capturedCameras[capturedCameras.length - 1];

    // Recall the saved view: explicit positioning with no
    // OrbitControls 'start' event.
    const recallBtn = container.querySelector('button[title="Return to View 1"]');
    expect(recallBtn).toBeTruthy();
    onCenter.mockClear();
    act(() => {
      recallBtn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    expect(await waitFor(() => centeredOn(onCenter, 60, 60))).toBe(true);
    await settle(300);
    const recalledPos = camera.position.clone();
    expect(recalledPos.distanceTo(new THREE.Vector3(700, 400, 700))).toBeLessThan(2);

    // Hide, move the bounds under the same identity, show: the
    // entry reframe must not overwrite the recalled view.
    hidePane(mount, layout);
    const edited = boundsMovingEdit(design);
    edited.cameraViews = design.cameraViews;
    act(() => {
      root.render(viewportEl(edited, "fr12-recall:level_1", onCenter));
    });
    await settle(2500); // rebuild commits while hidden
    onCenter.mockClear();
    showPane(mount, layout, 1024, 640);
    await settle();
    expect(centeredOn(onCenter, 1120, 120)).toBe(false);
    expect(camera.position.distanceTo(recalledPos)).toBeLessThan(2);
  });

  it("ViewCube navigation -> bounds-moving edit -> hide/show: ViewCube pose is preserved", { timeout: 30000 }, async () => {
    const onCenter = vi.fn();
    const { root, canvas, mount, layout } = mountVisibleRoom(roomDesign(), "fr12-viewcube:level_1", onCenter);
    expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);
    const camera = capturedCameras[capturedCameras.length - 1];
    await settle(300);
    const framedPos = camera.position.clone();

    // Drag the ViewCube (box at 1024x640: left 922, top 12, size
    // 90): explicit orbiting with no OrbitControls 'start'.
    const pointer = (type, init) => new window.PointerEvent(type, { bubbles: true, ...init });
    act(() => {
      canvas.dispatchEvent(pointer("pointerdown", { pointerId: 1, button: 0, buttons: 1, clientX: 967, clientY: 57 }));
      canvas.dispatchEvent(pointer("pointermove", { pointerId: 1, button: 0, buttons: 1, clientX: 1017, clientY: 57 }));
      canvas.dispatchEvent(pointer("pointerup", { pointerId: 1, button: 0, buttons: 0, clientX: 1017, clientY: 57 }));
    });
    expect(await waitFor(() => camera.position.distanceTo(framedPos) > 10)).toBe(true);
    await settle(300);
    const cubePos = camera.position.clone();

    hidePane(mount, layout);
    const edited = boundsMovingEdit(roomDesign());
    act(() => {
      root.render(viewportEl(edited, "fr12-viewcube:level_1", onCenter));
    });
    await settle(2500);
    onCenter.mockClear();
    showPane(mount, layout, 1024, 640);
    await settle();
    expect(centeredOn(onCenter, 1120, 120)).toBe(false);
    expect(camera.position.distanceTo(cubePos)).toBeLessThan(2);
  });
});

// FR13 (FR12 verdict residual P2, drop 4066ceeb8): FR12 preserved an
// entry obligation across a build failure only when the obligation
// already existed. A same-identity build that FAILED BEFORE the show
// transition created no obligation: onError cleared pendingBuildRef,
// the show saw no pending build, and the Retry handler never restored
// the pending marker — so the successful same-identity recovery
// commit had neither an identity change nor an obligation and the
// updated geometry rendered with stale bounds. FR13 retains the
// latest unresolved build (generation + identity + pending/failed
// state) across failure, Retry mirrors pending status again, and the
// show records the entry obligation for the unresolved current
// build; the successful recovery commit discharges it before the
// first-frame signal. Negative controls on 0838b539: scenarios 1, 2
// and 4 fail (3 is a touched-camera guard).
describe("FR13 failed-build/Retry entry obligation (FR12 residual P2)", () => {
  function boundsMovingEdit(base) {
    let edited = base;
    edited = addWall(edited, { x: 2000, y: 0 }, { x: 2240, y: 0 });
    edited = addWall(edited, { x: 2240, y: 0 }, { x: 2240, y: 240 });
    edited = addWall(edited, { x: 2240, y: 240 }, { x: 2000, y: 240 });
    return edited;
  }

  async function mountHiddenRoomFramed(key, onCenter, onError, onFirstFrameRendered = vi.fn()) {
    Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push({ root });
    const el = (design) => (
      <DesignerViewport3D
        design={design}
        autoFitKey={key}
        selection={null}
        multiSelection={[]}
        dispatch={vi.fn()}
        onFloorCenterChange={onCenter}
        onFirstFrameRendered={onFirstFrameRendered}
        onSceneBuildError={onError}
      />
    );
    const initial = roomDesign();
    act(() => {
      root.render(el(initial));
    });
    const canvas = container.querySelector("canvas");
    const mount = canvas.parentElement;
    const layout = { hidden: true, left: 0, top: 0, mountW: 0, mountH: 0 };
    installLayout(canvas, mount, layout);
    fireResizeFor(mount, 0, 0);
    const camera = capturedCameras[capturedCameras.length - 1];
    // PR #851: mounted hidden, the first build defers. Show once
    // to land the framed room these scenarios start from, then
    // hide again.
    await settle(1200);
    expect(buildsOf(initial)).toBe(0);
    showPane(mount, layout, 1024, 640);
    const roomFit = expectedFit(buildThreeScene(roomDesign()), 1024 / 640);
    expect(
      await waitFor(
        () =>
          camera.position.distanceTo(CREATION_POSE) > 5 &&
          Math.abs(camDistTo(camera, roomFit.target) - roomFit.dist) < roomFit.dist * 0.02,
      ),
    ).toBe(true);
    hidePane(mount, layout);
    await settle(300);
    return { root, el, canvas, mount, layout, camera };
  }

  const retryHandle = (onError) =>
    [...onError.mock.calls].reverse().find((c) => typeof c[0]?.retry === "function")?.[0].retry;

  // PR #851: a hidden edit's build defers, so its failure surfaces
  // at the show that fires the deferred build. Renders the edit
  // hidden (asserting no build and no error while hidden), shows,
  // and resolves with the production Retry handle.
  async function failEditAtShow(root, el, edited, mount, layout, onError) {
    buildControl.failBuilds = true;
    const buildsBefore = buildsOf(edited);
    act(() => {
      root.render(el(edited));
    });
    await settle(800);
    expect(buildsOf(edited)).toBe(buildsBefore);
    expect(retryHandle(onError)).toBeUndefined();
    showPane(mount, layout, 1024, 640);
    const failed = await waitFor(() => typeof retryHandle(onError) === "function");
    expect(failed).toBe(true);
    return retryHandle(onError);
  }

  // The FR13 scenario under deferral: a build that started visible
  // is still in flight when the pane hides, and fails while
  // hidden — the failed generation must stay unresolved so the
  // next show records the entry obligation against it. Assumes
  // the pane is visible on entry.
  async function failEditInFlightHide(root, el, edited, mount, layout, onError) {
    buildControl.failBuilds = true;
    act(() => {
      root.render(el(edited));
    });
    await settle(200); // debounce fired; build is in its paint yield
    hidePane(mount, layout);
    const failed = await waitFor(() => typeof retryHandle(onError) === "function");
    expect(failed).toBe(true);
    return retryHandle(onError);
  }

  function expectFramed(camera, built, fit) {
    expect(Math.abs(camDistTo(camera, fit.target) - fit.dist)).toBeLessThan(fit.dist * 0.02);
    for (const ndc of boundsCornersNdc(camera, built)) {
      expect(Math.abs(ndc.x)).toBeLessThanOrEqual(1.001);
      expect(Math.abs(ndc.y)).toBeLessThanOrEqual(1.001);
    }
  }

  it("hidden edit -> build failure -> show -> Retry: current geometry framed at first frame", { timeout: 30000 }, async () => {
    const onCenter = vi.fn();
    const onError = vi.fn();
    const firstFramePositions = [];
    let cameraRef = null;
    const onFirstFrameRendered = () => {
      if (cameraRef) firstFramePositions.push(cameraRef.position.clone());
    };
    const { root, el, mount, layout, camera } = await mountHiddenRoomFramed(
      "fr13-fail-show-retry:level_1",
      onCenter,
      onError,
      onFirstFrameRendered,
    );
    cameraRef = camera;

    // Edit (bounds 0..240 -> 0..2240); the rebuild starts visible,
    // the pane hides mid-flight, and the build FAILS while hidden
    // (the FR13 failure-before-show path under PR #851 deferral).
    // The last good build stays on screen.
    const edited = boundsMovingEdit(roomDesign());
    const editedBuilt = buildThreeScene(edited);
    const fit = expectedFit(editedBuilt, 1024 / 640);
    showPane(mount, layout, 1024, 640);
    await settle(300);
    // This show's first frame is the pre-failure room frame; the
    // assertion below is about the recovery show's first frame.
    firstFramePositions.length = 0;
    const retry = await failEditInFlightHide(root, el, edited, mount, layout, onError);
    expect(centeredOn(onCenter, 1120, 120)).toBe(false);

    // Switch to 3D with the build failed: entry framing can only
    // judge the previous committed build.
    showPane(mount, layout, 1024, 640);
    await settle(300);
    expect(centeredOn(onCenter, 1120, 120)).toBe(false);

    // Retry succeeds: the same-identity recovery commit must
    // discharge the entry obligation against the CURRENT bounds
    // before the first-frame signal.
    buildControl.failBuilds = false;
    act(() => {
      retry();
    });
    expect(await waitFor(() => centeredOn(onCenter, 1120, 120))).toBe(true);
    expectFramed(camera, editedBuilt, fit);
    expect(firstFramePositions.length).toBeGreaterThan(0);
    const firstDist = firstFramePositions[0].distanceTo(
      new THREE.Vector3(fit.target.x, fit.target.y, fit.target.z),
    );
    expect(Math.abs(firstDist - fit.dist)).toBeLessThan(fit.dist * 0.02);
  });

  it("hidden Retry -> show -> successful commit: entry obligation resolved", { timeout: 30000 }, async () => {
    const onCenter = vi.fn();
    const onError = vi.fn();
    const { root, el, mount, layout, camera } = await mountHiddenRoomFramed(
      "fr13-retry-show:level_1",
      onCenter,
      onError,
    );

    const edited = boundsMovingEdit(roomDesign());
    const editedBuilt = buildThreeScene(edited);
    const fit = expectedFit(editedBuilt, 1024 / 640);
    showPane(mount, layout, 1024, 640);
    await settle(300);
    const retry = await failEditInFlightHide(root, el, edited, mount, layout, onError);

    // Retry while still hidden: PR #851 routes the retry through
    // the same fire-time check, so it defers instead of building
    // hidden. The show then recognizes the unresolved current
    // build and carries the obligation to its commit.
    buildControl.failBuilds = false;
    const buildsBeforeRetry = buildsOf(edited);
    act(() => {
      retry();
    });
    await settle(800);
    expect(buildsOf(edited)).toBe(buildsBeforeRetry);
    showPane(mount, layout, 1024, 640);

    expect(await waitFor(() => centeredOn(onCenter, 1120, 120))).toBe(true);
    expectFramed(camera, editedBuilt, fit);
  });

  it("user positions the camera during recovery: positioning preserved", { timeout: 30000 }, async () => {
    const onCenter = vi.fn();
    const onError = vi.fn();
    const { root, el, canvas, mount, layout, camera } = await mountHiddenRoomFramed(
      "fr13-touched-recovery:level_1",
      onCenter,
      onError,
    );
    for (const el2 of [canvas, mount]) {
      el2.setPointerCapture = () => {};
      el2.releasePointerCapture = () => {};
      el2.hasPointerCapture = () => false;
    }
    Object.defineProperty(canvas, "clientWidth", { value: 1024, configurable: true });
    Object.defineProperty(canvas, "clientHeight", { value: 640, configurable: true });

    const edited = boundsMovingEdit(roomDesign());
    // The deferred build fires at the show and fails there.
    const retry = await failEditAtShow(root, el, edited, mount, layout, onError);

    // Pan while the build is still failed: the user's aim is
    // deliberate positioning the recovery commit must not yank.
    const pointer = (type, init) => new window.PointerEvent(type, { bubbles: true, ...init });
    onCenter.mockClear();
    act(() => {
      canvas.dispatchEvent(pointer("pointerdown", { pointerId: 1, button: 2, buttons: 2, clientX: 512, clientY: 320 }));
      canvas.dispatchEvent(pointer("pointermove", { pointerId: 1, button: 2, buttons: 2, clientX: 612, clientY: 320 }));
      canvas.dispatchEvent(pointer("pointerup", { pointerId: 1, button: 2, buttons: 0, clientX: 612, clientY: 320 }));
    });
    const panned = () =>
      onCenter.mock.calls.some((c) => Math.abs(c[0].x - 120) > 5 || Math.abs(c[0].y - 120) > 5);
    expect(await waitFor(panned)).toBe(true);
    const userPos = camera.position.clone();

    buildControl.failBuilds = false;
    act(() => {
      retry();
    });
    await settle(2500); // recovery build commits under the user's camera
    expect(centeredOn(onCenter, 1120, 120)).toBe(false);
    expect(camera.position.distanceTo(userPos)).toBeLessThan(2);
  });

  it("failed generation superseded: only the surviving generation resolves the obligation", { timeout: 30000 }, async () => {
    const onCenter = vi.fn();
    const onError = vi.fn();
    const { root, el, mount, layout, camera } = await mountHiddenRoomFramed(
      "fr13-superseded-failure:level_1",
      onCenter,
      onError,
    );

    // Edit A (bounds to 2240, center 1120) fails while hidden
    // (in flight at the hide — the FR13 path under deferral).
    const editA = boundsMovingEdit(roomDesign());
    showPane(mount, layout, 1024, 640);
    await settle(300);
    await failEditInFlightHide(root, el, editA, mount, layout, onError);
    showPane(mount, layout, 1024, 640);
    await settle(300);

    // Edit B supersedes the failed generation before any Retry,
    // moving bounds to 4240 (center 2120); B builds successfully.
    buildControl.failBuilds = false;
    let editB = editA;
    editB = addWall(editB, { x: 4000, y: 0 }, { x: 4240, y: 0 });
    editB = addWall(editB, { x: 4240, y: 0 }, { x: 4240, y: 240 });
    editB = addWall(editB, { x: 4240, y: 240 }, { x: 4000, y: 240 });
    const builtB = buildThreeScene(editB);
    const fit = expectedFit(builtB, 1024 / 640);
    act(() => {
      root.render(el(editB));
    });

    expect(await waitFor(() => centeredOn(onCenter, 2120, 120))).toBe(true);
    // A's bounds were never framed: its generation never committed.
    expect(centeredOn(onCenter, 1120, 120)).toBe(false);
    expectFramed(camera, builtB, fit);
  });
});

// PR #851 (phone scroll freeze, Jason 2026-11-21): rebuilds
// requested while the 3D pane is hidden defer until it shows —
// exactly one catch-up build of the latest design. The render-loop
// half of the original PR was subsumed by the D2 hidden-pane skip
// and #850's paint gate; these tests cover the deferral wiring and
// its composition with the FR11-FR13 framing/overlay contracts.
// Negative controls (run on pre-transplant main): tests 1, 2, 3
// fail there — builds run hidden; tests 4 and 5 are guards on the
// #850 gate the transplant must preserve.
describe("PR #851 hidden-pane rebuild deferral", () => {
  function boundsMovingEdit(base, x0 = 2000) {
    let edited = base;
    edited = addWall(edited, { x: x0, y: 0 }, { x: x0 + 240, y: 0 });
    edited = addWall(edited, { x: x0 + 240, y: 0 }, { x: x0 + 240, y: 240 });
    edited = addWall(edited, { x: x0 + 240, y: 240 }, { x: x0, y: 240 });
    return edited;
  }

  async function mountVisibleFramedRoom(key, onCenter, onError = vi.fn(), onFirstFrameRendered = vi.fn()) {
    Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push({ root });
    const el = (design) => (
      <DesignerViewport3D
        design={design}
        autoFitKey={key}
        selection={null}
        multiSelection={[]}
        dispatch={vi.fn()}
        onFloorCenterChange={onCenter}
        onFirstFrameRendered={onFirstFrameRendered}
        onSceneBuildError={onError}
      />
    );
    const initial = roomDesign();
    act(() => {
      root.render(el(initial));
    });
    const canvas = container.querySelector("canvas");
    const mount = canvas.parentElement;
    const layout = { hidden: false, left: 0, top: 0, mountW: 1024, mountH: 640 };
    installLayout(canvas, mount, layout);
    fireResizeFor(mount, 1024, 640);
    expect(await waitFor(() => centeredOn(onCenter, 120, 120))).toBe(true);
    const camera = capturedCameras[capturedCameras.length - 1];
    // The mount's own first frame already fired; scenarios count
    // signals from their own show onward.
    onFirstFrameRendered.mockClear?.();
    return { root, el, canvas, mount, layout, camera, initial };
  }

  it("hidden edit runs no build; show builds exactly once and frames the new bounds", { timeout: 30000 }, async () => {
    const onCenter = vi.fn();
    const { root, el, mount, layout, camera } = await mountVisibleFramedRoom("851-hidden-edit:level_1", onCenter);

    hidePane(mount, layout);
    const edited = boundsMovingEdit(roomDesign());
    const editedBuilt = buildThreeScene(edited);
    const buildsBefore = buildsOf(edited);
    act(() => {
      root.render(el(edited));
    });
    await settle(2000);
    // No hidden build: the scroll path pays nothing.
    expect(buildsOf(edited)).toBe(buildsBefore);
    expect(centeredOn(onCenter, 1120, 120)).toBe(false);

    showPane(mount, layout, 1024, 640);
    expect(await waitFor(() => centeredOn(onCenter, 1120, 120))).toBe(true);
    expect(buildsOf(edited)).toBe(buildsBefore + 1);
    const fit = expectedFit(editedBuilt, 1024 / 640);
    expect(Math.abs(camDistTo(camera, fit.target) - fit.dist)).toBeLessThan(fit.dist * 0.02);
    for (const ndc of boundsCornersNdc(camera, editedBuilt)) {
      expect(Math.abs(ndc.x)).toBeLessThanOrEqual(1.001);
      expect(Math.abs(ndc.y)).toBeLessThanOrEqual(1.001);
    }
  });

  it("burst of 5 hidden edits coalesces into one build of the latest design", { timeout: 30000 }, async () => {
    const onCenter = vi.fn();
    const { root, el, mount, layout } = await mountVisibleFramedRoom("851-burst:level_1", onCenter);

    hidePane(mount, layout);
    const edits = [];
    let current = roomDesign();
    for (let i = 0; i < 5; i += 1) {
      current = boundsMovingEdit(current, 2000 + i * 1000);
      edits.push(current);
      act(() => {
        root.render(el(current));
      });
      await settle(300);
    }
    await settle(1500);
    for (const e of edits) expect(buildsOf(e)).toBe(0);

    showPane(mount, layout, 1024, 640);
    // Latest bounds: floor 0..6240 -> center 3120.
    expect(await waitFor(() => centeredOn(onCenter, 3120, 120))).toBe(true);
    await settle(800);
    expect(buildsOf(edits[4])).toBe(1);
    for (const e of edits.slice(0, 4)) expect(buildsOf(e)).toBe(0);
  });

  it("hide during the debounce defers; show during the debounce builds", { timeout: 30000 }, async () => {
    const onCenter = vi.fn();
    const { root, el, mount, layout } = await mountVisibleFramedRoom("851-debounce:level_1", onCenter);

    // Edit visible, hide before the 120ms debounce fires: the
    // fire-time check defers.
    const edit1 = boundsMovingEdit(roomDesign());
    act(() => {
      root.render(el(edit1));
    });
    hidePane(mount, layout);
    await settle(1500);
    expect(buildsOf(edit1)).toBe(0);

    showPane(mount, layout, 1024, 640);
    expect(await waitFor(() => buildsOf(edit1) === 1)).toBe(true);
    expect(await waitFor(() => centeredOn(onCenter, 1120, 120))).toBe(true);

    // Edit hidden, show before the debounce fires: the fire-time
    // check builds (visibility judged at fire time, both ways).
    hidePane(mount, layout);
    await settle(300);
    const edit2 = boundsMovingEdit(edit1, 4000);
    act(() => {
      root.render(el(edit2));
    });
    showPane(mount, layout, 1024, 640);
    expect(await waitFor(() => buildsOf(edit2) === 1)).toBe(true);
    expect(await waitFor(() => centeredOn(onCenter, 2120, 120))).toBe(true);
  });

  it("deferred build commits before the first-frame signal (no stale-scene dismissal)", { timeout: 30000 }, async () => {
    const onCenter = vi.fn();
    const firstFrameEvidence = [];
    let cameraRef = null;
    let editedRef = null;
    const onFirstFrameRendered = () => {
      if (cameraRef && editedRef) {
        firstFrameEvidence.push({
          builds: buildsOf(editedRef),
          pos: cameraRef.position.clone(),
        });
      }
    };
    const { root, el, mount, layout, camera } = await mountVisibleFramedRoom(
      "851-gate:level_1",
      onCenter,
      vi.fn(),
      onFirstFrameRendered,
    );
    cameraRef = camera;

    hidePane(mount, layout);
    const edited = boundsMovingEdit(roomDesign());
    editedRef = edited;
    const editedBuilt = buildThreeScene(edited);
    const fit = expectedFit(editedBuilt, 1024 / 640);
    const buildsBefore = buildsOf(edited);
    firstFrameEvidence.length = 0;
    act(() => {
      root.render(el(edited));
    });
    await settle(1200);
    expect(buildsOf(edited)).toBe(buildsBefore);
    expect(firstFrameEvidence.length).toBe(0);

    showPane(mount, layout, 1024, 640);
    expect(await waitFor(() => firstFrameEvidence.length > 0)).toBe(true);
    // At signal time the deferred build had committed and the
    // camera already framed the current bounds.
    expect(firstFrameEvidence[0].builds).toBe(buildsBefore + 1);
    const firstDist = firstFrameEvidence[0].pos.distanceTo(
      new THREE.Vector3(fit.target.x, fit.target.y, fit.target.z),
    );
    expect(Math.abs(firstDist - fit.dist)).toBeLessThan(fit.dist * 0.02);
  });

  it("deferred build failure keeps the gate closed; Retry discharges the framing", { timeout: 30000 }, async () => {
    const onCenter = vi.fn();
    const onError = vi.fn();
    const onFirstFrameRendered = vi.fn();
    const { root, el, mount, layout, camera } = await mountVisibleFramedRoom(
      "851-fail:level_1",
      onCenter,
      onError,
      onFirstFrameRendered,
    );

    hidePane(mount, layout);
    const edited = boundsMovingEdit(roomDesign());
    const editedBuilt = buildThreeScene(edited);
    const fit = expectedFit(editedBuilt, 1024 / 640);
    buildControl.failBuilds = true;
    act(() => {
      root.render(el(edited));
    });
    await settle(1000);
    expect(onError.mock.calls.some((c) => typeof c[0]?.retry === "function")).toBe(false);

    showPane(mount, layout, 1024, 640);
    const failed = await waitFor(() =>
      onError.mock.calls.some((c) => typeof c[0]?.retry === "function"),
    );
    expect(failed).toBe(true);
    await settle(800);
    // Gate stayed closed: no first-frame signal for the failed
    // build, last good scene (room center) still the framed one.
    expect(onFirstFrameRendered.mock.calls.length).toBe(0);
    expect(centeredOn(onCenter, 1120, 120)).toBe(false);

    buildControl.failBuilds = false;
    const retry = [...onError.mock.calls].reverse().find((c) => typeof c[0]?.retry === "function")[0].retry;
    act(() => {
      retry();
    });
    expect(await waitFor(() => centeredOn(onCenter, 1120, 120))).toBe(true);
    expect(Math.abs(camDistTo(camera, fit.target) - fit.dist)).toBeLessThan(fit.dist * 0.02);
    expect(await waitFor(() => onFirstFrameRendered.mock.calls.length > 0)).toBe(true);
  });

  it("no renderer.render while hidden; rendering resumes on show", { timeout: 30000 }, async () => {
    const onCenter = vi.fn();
    const { mount, layout } = await mountVisibleFramedRoom("851-norender:level_1", onCenter);
    await settle(500);
    expect(stubRenderLog.viewports.length).toBeGreaterThan(0);

    hidePane(mount, layout);
    await settle(400); // let any in-flight frame land
    const hiddenCount = stubRenderLog.viewports.length;
    await settle(1000);
    expect(stubRenderLog.viewports.length).toBe(hiddenCount);

    showPane(mount, layout, 1024, 640);
    expect(await waitFor(() => stubRenderLog.viewports.length > hiddenCount)).toBe(true);
  });
});
