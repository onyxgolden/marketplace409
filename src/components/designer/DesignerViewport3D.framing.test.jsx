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
});
