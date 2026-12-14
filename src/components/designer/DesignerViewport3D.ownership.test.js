// DesignerViewport3D.ownership.test.js — PR #850 fix round 4 (ChatGPT
// FR3 verdict P2): a construction throw after partial allocation must
// dispose the owned partial group (shared caches preserved), a
// superseded build must dispose without swapping, and a committed
// build's resources must survive with no double disposal. Real
// Three.js objects, no React/DOM/WebGL — same approach as
// DesignerViewport3D.swap.test.js. The pure discipline half is in
// buildOwnership.test.js.

import * as THREE from "three";
import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  buildEquipmentComponentsGroup,
  buildEquipmentGroup,
  buildFittingsGroup,
  buildPipeGroup,
  disposeContentGroup,
  swapContentGroup,
} from "./DesignerViewport3D";
import { runOwnedBuild } from "./buildOwnership";
import { buildThreeScene } from "@/domains/roomDesigner/designerThreeModel";
import {
  addPipeRun,
  createEmptyDesign,
  placeSymbol,
  resetDesignerIds,
} from "@/domains/roomDesigner/designerDocument";

const stdMaterial = (opts) =>
  new THREE.MeshStandardMaterial({ color: opts.color, roughness: opts.roughness ?? 0.8 });
const shadowed = (mesh) => {
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
};

/** shadowed stub that records every mesh it sees, then throws on call N. */
function throwingShadowed(throwOnCall) {
  const seen = [];
  let calls = 0;
  const fn = (mesh) => {
    calls += 1;
    // Spy at first sight: disposal happens during the throw, before
    // the test regains control.
    vi.spyOn(mesh.geometry, "dispose");
    seen.push(mesh);
    if (calls === throwOnCall) throw new Error(`injected construction failure at mesh ${calls}`);
    return shadowed(mesh);
  };
  return { fn, seen };
}

beforeEach(() => {
  resetDesignerIds();
});

describe("builder partial-allocation disposal (FR3 P2)", () => {
  it("buildEquipmentGroup disposes attached meshes when label creation throws", () => {
    const materials = [];
    const recordingStdMaterial = (opts) => {
      const mat = stdMaterial(opts);
      vi.spyOn(mat, "dispose");
      materials.push(mat);
      return mat;
    };
    const seen = [];
    const recordingShadowed = (mesh) => {
      vi.spyOn(mesh.geometry, "dispose");
      seen.push(mesh);
      return shadowed(mesh);
    };
    expect(() =>
      buildEquipmentGroup(
        { shape: "vcyl", widthIn: 96, depthIn: 96, heightIn: 360, color: "#b45309", tag: "T-101", symbolId: "distillation-column" },
        {
          stdMaterial: recordingStdMaterial,
          shadowed: recordingShadowed,
          makeLabel: () => {
            throw new Error("canvas label exploded");
          },
        },
      ),
    ).toThrow("canvas label exploded");
    // The tower's skirt/shell/head were allocated and attached before
    // the label throw; the wrapper disposed each geometry once.
    expect(seen.length).toBeGreaterThanOrEqual(3);
    for (const mesh of seen) expect(mesh.geometry.dispose).toHaveBeenCalledTimes(1);
    // Materials are cache-owned in production: never disposed per-build.
    for (const mat of materials) expect(mat.dispose).not.toHaveBeenCalled();
  });

  it("buildEquipmentGroup geometry is disposed exactly once on a mid-build throw", () => {
    const { fn, seen } = throwingShadowed(2);
    expect(() =>
      buildEquipmentGroup(
        { shape: "vcyl", widthIn: 96, depthIn: 96, heightIn: 360, color: "#b45309", tag: "T-101", symbolId: "distillation-column" },
        { stdMaterial, shadowed: fn, makeLabel: null },
      ),
    ).toThrow("injected construction failure");
    expect(seen.length).toBeGreaterThanOrEqual(1);
    // Every mesh the builder attached before the throw is disposed
    // once. The mesh inside the throwing shadowed() call was created
    // by the builder's inline shadowed(new Mesh(...)) — equipment
    // sites attach right after creation, so assert on the first mesh,
    // which was fully attached before the second was attempted.
    expect(seen[0].geometry.dispose).toHaveBeenCalledTimes(1);
  });

  it("buildPipeGroup disposes the first cylinder when the second construction throws", () => {
    const built = buildThreeScene(
      addPipeRun(createEmptyDesign("P"), [{ x: 0, y: 0 }, { x: 120, y: 0 }, { x: 120, y: 120 }], {
        id: "p1",
        diameterIn: 4,
      }),
    );
    const { fn, seen } = throwingShadowed(2);
    expect(() => buildPipeGroup(built.pipes[0], { stdMaterial, shadowed: fn })).toThrow(
      "injected construction failure",
    );
    expect(seen).toHaveLength(2);
    // cylinderBetween attaches before shadowed() (fix round 4), so
    // both cylinders are under the group and both are disposed once.
    for (const mesh of seen) expect(mesh.geometry.dispose).toHaveBeenCalledTimes(1);
  });

  it("buildFittingsGroup disposes attached discs when a later fitting throws", () => {
    let design = createEmptyDesign("fittings ownership");
    design = placeSymbol(design, "piping", "flanged-joint", 100, 100, { id: "fj-1" });
    design = placeSymbol(design, "piping", "blind-flange", 200, 100, { id: "bf-1" });
    const { fn, seen } = throwingShadowed(2);
    expect(() => buildFittingsGroup(design, { stdMaterial, shadowed: fn })).toThrow(
      "injected construction failure",
    );
    expect(seen.length).toBeGreaterThanOrEqual(1);
    for (const mesh of seen) expect(mesh.geometry.dispose).toHaveBeenCalledTimes(1);
  });

  it("buildEquipmentComponentsGroup disposes attached parts when construction throws", () => {
    let design = createEmptyDesign("column ownership");
    design = placeSymbol(design, "processEquipment", "column", 500, 500, {
      id: "t-101",
      tag: "T-101",
      heightIn: 360,
    });
    const { fn, seen } = throwingShadowed(2);
    expect(() => buildEquipmentComponentsGroup(design, "t-101", { stdMaterial, shadowed: fn })).toThrow(
      "injected construction failure",
    );
    expect(seen.length).toBeGreaterThanOrEqual(1);
    expect(seen[0].geometry.dispose).toHaveBeenCalledTimes(1);
  });

  it("successful builders dispose nothing", () => {
    const seen = [];
    const recording = (mesh) => {
      vi.spyOn(mesh.geometry, "dispose");
      seen.push(mesh);
      return shadowed(mesh);
    };
    const built = buildThreeScene(
      addPipeRun(createEmptyDesign("P"), [{ x: 0, y: 0 }, { x: 120, y: 0 }], { id: "p1", diameterIn: 4 }),
    );
    const group = buildPipeGroup(built.pipes[0], { stdMaterial, shadowed: recording });
    expect(group.children.length).toBeGreaterThan(0);
    for (const mesh of seen) expect(mesh.geometry.dispose).not.toHaveBeenCalled();
  });
});

describe("runOwnedBuild with real disposal (FR3 P2)", () => {
  function contentMesh({ shared = false } = {}) {
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const material = new THREE.MeshStandardMaterial();
    const mesh = new THREE.Mesh(geometry, material);
    if (shared) mesh.userData.sharedAsset = true;
    return { mesh, geometry, material };
  }

  it("(a) failure after partial allocation: per-rebuild geometry disposed once, shared cache preserved, error reported", async () => {
    const onError = vi.fn();
    const owned = contentMesh();
    const shared = contentMesh({ shared: true });
    const ownedDispose = vi.spyOn(owned.geometry, "dispose");
    const sharedDispose = vi.spyOn(shared.geometry, "dispose");
    const materialDispose = vi.spyOn(owned.material, "dispose");
    const result = await runOwnedBuild({
      createRoot: () => new THREE.Group(),
      disposeGroup: disposeContentGroup,
      isStale: () => false,
      onError,
      build: async (ownership) => {
        ownership.root.add(owned.mesh);
        ownership.root.add(shared.mesh);
        throw new Error("construction failed after allocation");
      },
    });
    expect(result).toBe("failed");
    expect(ownedDispose).toHaveBeenCalledTimes(1);
    expect(sharedDispose).not.toHaveBeenCalled(); // model-cache geometry survives
    expect(materialDispose).not.toHaveBeenCalled(); // material cache survives
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0].message).toBe("construction failed after allocation");
  });

  it("(b) superseded rejection: partial group disposed, scene keeps the old group, no error surface", async () => {
    const scene = new THREE.Scene();
    const old = contentMesh();
    let current = swapContentGroup(scene, null, (() => {
      const g = new THREE.Group();
      g.add(old.mesh);
      return g;
    })());
    const oldDispose = vi.spyOn(old.geometry, "dispose");
    const partial = contentMesh();
    const partialDispose = vi.spyOn(partial.geometry, "dispose");
    const onError = vi.fn();
    let stale = false;
    const result = await runOwnedBuild({
      createRoot: () => new THREE.Group(),
      disposeGroup: disposeContentGroup,
      isStale: () => stale,
      onError,
      build: async (ownership) => {
        ownership.root.add(partial.mesh);
        await Promise.resolve();
        stale = true;
        throw new Error("superseded build rejected");
      },
    });
    expect(result).toBe("failed");
    expect(partialDispose).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    // No stale swap: the scene still holds exactly the old group.
    expect(scene.children).toEqual([current]);
    expect(oldDispose).not.toHaveBeenCalled();
    current = null;
  });

  it("(c) committed build: new resources survive the swap, old disposed once, no double disposal", async () => {
    const scene = new THREE.Scene();
    const old = contentMesh();
    const oldGroup = new THREE.Group();
    oldGroup.add(old.mesh);
    let current = swapContentGroup(scene, null, oldGroup);
    const oldDispose = vi.spyOn(old.geometry, "dispose");
    const fresh = contentMesh();
    const freshDispose = vi.spyOn(fresh.geometry, "dispose");
    const result = await runOwnedBuild({
      createRoot: () => new THREE.Group(),
      disposeGroup: disposeContentGroup,
      isStale: () => false,
      onError: vi.fn(),
      build: async (ownership) => {
        ownership.root.add(fresh.mesh);
        current = swapContentGroup(scene, current, ownership.root);
        ownership.transfer();
      },
    });
    expect(result).toBe("committed");
    expect(freshDispose).not.toHaveBeenCalled(); // live in the scene
    expect(oldDispose).toHaveBeenCalledTimes(1); // swapped out exactly once
    expect(scene.children).toEqual([current]);
    // Unmount path disposes the live group once — and only once.
    swapContentGroup(scene, current, null);
    expect(freshDispose).toHaveBeenCalledTimes(1);
  });
});
