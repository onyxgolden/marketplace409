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
// The viewport needs a WebGL context jsdom lacks, so THREE's
// WebGLRenderer/PMREMGenerator are stubbed; everything else (scene
// build, OrbitControls, framing math) is the real code. Camera
// framing is observed through onFloorCenterChange, which reports
// the orbit target whenever it moves.

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";

vi.mock("three", async (importOriginal) => {
  const actual = await importOriginal();
  class StubRenderer {
    constructor() {
      this.domElement = document.createElement("canvas");
      this.shadowMap = {};
      this.toneMapping = 0;
      this.toneMappingExposure = 1;
      this.outputColorSpace = "";
    }
    setPixelRatio() {}
    setSize() {}
    getSize(v) {
      v.set(1024, 640);
      return v;
    }
    setScissorTest() {}
    setScissor() {}
    setViewport() {}
    render() {}
    dispose() {}
  }
  class StubPMREM {
    fromScene() {
      return { texture: new actual.Texture() };
    }
    dispose() {}
  }
  return { ...actual, WebGLRenderer: StubRenderer, PMREMGenerator: StubPMREM };
});

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import DesignerViewport3D, {
  frameCameraOnModel,
  orbitControlsEnabledFor,
} from "./DesignerViewport3D.jsx";
import { buildThreeScene } from "@/domains/roomDesigner/designerThreeModel";
import { createEmptyDesign, addWall } from "@/domains/roomDesigner/designerDocument";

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
