"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { PointerLockControls } from "three/examples/jsm/controls/PointerLockControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import {
  MAX_NAMED_VIEWS,
  addNamedView,
  nextViewName,
  poseFromCamera,
  removeNamedView,
} from "@/domains/roomDesigner/namedCameraViews";
import {
  buildThreeScene,
  highlightKeysForSelection,
  highlightRegistryKey,
} from "@/domains/roomDesigner/designerThreeModel";
import { furnitureParts } from "@/domains/roomDesigner/designerFurnitureParts";
import { findSymbol } from "@/domains/roomDesigner/symbolRegistry";
import { nozzleFlangeDescriptors, fittingDescriptors } from "@/domains/roomDesigner/designerThreeModel";
import { flangeDims, NOZZLE_NECK_LENGTH_IN } from "@/domains/roomDesigner/flangeGeometry";
import { manwayWorld, accessPackageWorld, baseElevationIn } from "@/domains/roomDesigner/vesselAccess";
import { downcomerLevels } from "@/domains/roomDesigner/downcomers";
import { resolveFurnitureRepresentation } from "@/domains/roomDesigner/furnitureAssetManifest";
import {
  beginDrag3D,
  dragStep3D,
  hoverCursorForPick,
  isClickGesture,
  planPointFromWorld,
  popupAnchorForSelection,
  selectionFromPick,
} from "@/domains/roomDesigner/designer3DEditing";
import Viewport3DSizePopup from "./Viewport3DSizePopup";
import { createFurnitureModelCache, furniturePartGeometry } from "./furnitureModelCache";
// Fix round 1 (PR #850, verdict P1): the "first frame rendered" signal is a
// one-shot visibility generation, fired from the actual render path — see
// firstFrameSignal.js.
import { createFirstFrameSignal } from "./firstFrameSignal";
// PR #851 (phone scroll freeze): rebuilds requested while the 3D pane
// is hidden defer until it shows — see hiddenPaneWork.js.
import { createDeferredRebuild } from "./hiddenPaneWork";
// Fix round 3 (PR #850, live-check defect 2026-12-12): the rebuild yields
// for a paint before its synchronous heavy work and between construction
// categories — see paintYield.js.
import { waitForNextPaint, yieldToMainThread } from "./paintYield";
// Fix round 4 (PR #850, FR3 verdict P2): every unsuccessful build exit
// disposes its partial allocations through one ownership record — see
// buildOwnership.js.
import { runOwnedBuild } from "./buildOwnership";
import {
  acquireTextureCaches,
  plasterTexture,
  releaseTextureCaches,
  skyTexture,
  woodFloorTexture,
} from "./designerThreeTextures";
import { createTagSpriteCache } from "@/domains/roomDesigner/tagSpriteCache";

const IN = 1; // scene units are inches; camera distances derived from floor size

// Quality tiers (arch review: degrade gracefully on integrated GPUs).
// High: full PBR ambience + 2048 shadows + textures.
// Balanced: PBR ambience + 1024 shadows + textures.
// Low: no environment map + 1024 shadows + flat colors.
const TIERS = {
  high: { env: true, shadowSize: 2048, textured: true },
  balanced: { env: true, shadowSize: 1024, textured: true },
  low: { env: false, shadowSize: 1024, textured: false },
};

function pickQualityTier() {
  try {
    const override = window.localStorage.getItem("forge-3d-quality");
    if (override && TIERS[override]) return override;
  } catch {
    // storage unavailable — fall through to capability detection
  }
  const cores = window.navigator.hardwareConcurrency || 8;
  const coarse = window.matchMedia?.("(pointer: coarse)").matches;
  if (coarse || cores <= 4) return "low";
  if (cores <= 8) return "balanced";
  return "high";
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

const EMPTY_MULTI = Object.freeze([]);

/** Debounce for content rebuilds: rapid drags/keystrokes coalesce into one rebuild. */
const REBUILD_DEBOUNCE_MS = 120;

/** Highlight tint applied to the selected entity's meshes. Cheap: a per-mesh material clone, not a scene rebuild. */
const HIGHLIGHT_COLOR = 0x2dd4bf; // emerald/teal, distinct from the warm interior palette
const HIGHLIGHT_INTENSITY = 0.85;

/**
 * Tallest scene content in inches: equipment heights and pipe tops
 * (centerline elevation + radius — a run riding a tall rack or a riser
 * can be the tallest thing in the scene even with no equipment).
 */
export function builtTallestIn(built) {
  const pipeTopIn = (built?.pipes || []).reduce((top, pipe) => {
    const r = pipe.radiusIn ?? (pipe.diameterIn ?? 0) / 2;
    let pipeTop = top;
    for (const seg of pipe.segments || []) pipeTop = Math.max(pipeTop, (seg.yIn ?? 0) + r);
    for (const joint of pipe.joints || []) pipeTop = Math.max(pipeTop, (joint.yIn ?? 0) + r);
    for (const riser of pipe.risers || []) pipeTop = Math.max(pipeTop, (riser.y1In ?? 0) + r);
    return pipeTop;
  }, 0);
  return Math.max(0, pipeTopIn, ...(built?.equipment || []).map((e) => e.heightIn));
}

/**
 * Distance at which a sphere of `radius` around the orbit target fits
 * inside the frustum for the given vertical FOV and aspect: the sphere
 * must fit the SMALLER of the vertical/horizontal half-angles, so a
 * narrow (tall-canvas) aspect pushes the camera back instead of
 * cropping the model's sides. 2% margin keeps geometry off the very
 * edge. Pure, for tests.
 */
export function fitDistanceForRadius(radius, fovDeg, aspect) {
  const vHalf = ((fovDeg > 0 ? fovDeg : 50) * Math.PI) / 360;
  const a = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const hHalf = Math.atan(Math.tan(vHalf) * a);
  return (radius / Math.sin(Math.min(vHalf, hHalf))) * 1.02;
}

/**
 * Radius of the model's bounding box around `target`: the farthest of
 * the 8 floor-rectangle corners (ground and top-of-tallest). Fitting
 * this sphere guarantees every corner projects inside the frustum —
 * the previous frame-size heuristic (distance ≈ floor width) cropped
 * the near corner of plot-scale designs clean off-screen (FCCU near
 * corner projected to NDC y −1.63 in the FR7 diagnosis).
 */
export function boundsRadiusFromTarget(built, target) {
  const f = built.floor;
  const top = builtTallestIn(built);
  let radius = 0;
  for (const x of [f.minX, f.maxX]) {
    for (const z of [f.minZ, f.maxZ]) {
      for (const y of [0, top]) {
        radius = Math.max(radius, Math.hypot(x - target.x, y - target.y, z - target.z));
      }
    }
  }
  // Floor at the old framing's minimum frame (240in across): a
  // degenerate point-sized floor must still frame from a sane
  // distance, never from the target itself.
  return Math.max(radius, 120);
}

/**
 * TrueView-style camera framing, extracted so the reset-view button re-runs
 * exactly what the first build does. Pure w.r.t. the design: the same `built`
 * scene descriptor always lands the camera in the same spot. Returns false
 * when there is nothing to frame (so callers can retry on the next build).
 *
 * The camera distance fits the model's bounding sphere to the camera's
 * CURRENT aspect — which the viewport keeps synced to the VISIBLE
 * region of the canvas (see visibleRectFrom): on layouts where the
 * canvas is taller than the window (process-mode palette height), the
 * plant must land in the strip the user can actually see, not the
 * center of a mostly off-screen canvas (FR7 live defect: sky-only
 * entry frame on the FCCU plot plan).
 */
export function frameCameraOnModel(camera, controls, built) {
  if (!camera || !controls || !built?.floor) return false;
  const floorSize = Math.max(
    built.floor.maxX - built.floor.minX,
    built.floor.maxZ - built.floor.minZ,
    240,
  );
  const cx = (built.floor.minX + built.floor.maxX) / 2;
  const cz = (built.floor.minZ + built.floor.maxZ) / 2;
  const tallest = builtTallestIn(built);
  const target = { x: cx, y: Math.min(tallest, floorSize) * 0.3, z: cz };
  const radius = boundsRadiusFromTarget(built, target);
  const dist = fitDistanceForRadius(radius, camera.fov, camera.aspect);
  const dirLen = Math.hypot(0.55, 0.75, 0.55);
  camera.position.set(
    target.x + (0.55 / dirLen) * dist,
    target.y + (0.75 / dirLen) * dist,
    target.z + (0.55 / dirLen) * dist,
  );
  camera.far = Math.max(24000, (dist + radius) * 4);
  camera.updateProjectionMatrix();
  controls.target.set(target.x, target.y, target.z);
  controls.update();
  return true;
}

/**
 * The sub-rectangle of a canvas that is actually inside the window,
 * in canvas CSS pixels with `y` measured from the BOTTOM (three.js
 * viewport/scissor convention), plus the canvas's full size. Returns
 * null for a degenerate rect (no layout size — jsdom, or a canvas not
 * yet laid out: callers fall back to the full canvas) and
 * `{ offscreen: true }` for a laid-out canvas with no intersection
 * (scrolled fully out of view: nothing to render). Pure, for tests.
 */
export function visibleRectFrom(rect, innerW, innerH) {
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
  const left = Math.max(rect.left, 0);
  const top = Math.max(rect.top, 0);
  const right = Math.min(rect.right, innerW);
  const bottom = Math.min(rect.bottom, innerH);
  const w = right - left;
  const h = bottom - top;
  if (!(w > 0) || !(h > 0)) return { offscreen: true };
  return {
    x: left - rect.left,
    y: rect.height - (top - rect.top) - h,
    w,
    h,
    fullW: rect.width,
    fullH: rect.height,
  };
}

/**
 * Whether OrbitControls may accept input: only in the orbit-driven
 * modes (Orbit/Dollhouse) and only while the pane is visible. A
 * disabled OrbitControls returns from its pointerdown handler before
 * calling setPointerCapture — three.js calls it unguarded, and an
 * inactive pointer id (a gesture interrupted by the pane hiding
 * mid-switch) throws InvalidStateError. Keeping controls inert while
 * hidden and in first-person modes makes the escape/cancel path
 * error-clean at our layer. Pure, for tests.
 */
export function orbitControlsEnabledFor(mode, paneVisible) {
  return paneVisible === true && (mode === "orbit" || mode === "dollhouse");
}

/**
 * "Camera not framed yet" marker for framedForKeyRef. It must be a
 * value no autoFitKey can equal: null cannot serve, because null is
 * also the omitted-autoFitKey identity — with null as the initial
 * state, the commit check `framedForKey !== buildAutoFitKey` is
 * false for an omitted key (null !== null), so the first non-empty
 * build would never frame and the documented once-per-mount
 * fallback would silently never fire (FR5 verdict P2).
 */
const UNFRAMED = Symbol("unframed");

// ---- Walk / Fly / Dollhouse camera modes ----
//
// Orbit (existing) and Dollhouse both drive the camera through OrbitControls;
// Walk and Fly both drive it through PointerLockControls (mouse-look +
// keyboard movement). Only ONE controls object is ever "live" at a time —
// see the `cameraMode` state in the component below — but both instances
// exist for the life of the viewport so switching modes never re-attaches
// event listeners or reconstructs the camera.

/** Eye height for Walk mode: ~5'6", the standard architectural walkthrough height. */
export const WALK_EYE_HEIGHT_IN = 66;

/** Starting height for Fly mode: high enough to see over most interior walls. */
export const FLY_START_HEIGHT_IN = 96;

/**
 * Starting camera pose for Walk/Fly mode: at a fixed height, standing
 * off from the design's content centroid (equipment first, then
 * furniture, then the floor center) and looking straight at it — so
 * the user spawns facing the unit instead of empty plot or the
 * nearest wall (FR11). Pure (same `built` descriptor
 * frameCameraOnModel uses); returns null when there's no floor to
 * stand on.
 */
export function walkStartPose(built, { heightIn = WALK_EYE_HEIGHT_IN } = {}) {
  if (!built?.floor) return null;
  const f = built.floor;
  // FR11: spawn facing the unit, not the plot rectangle. The floor
  // rect spans walls + furniture + equipment + outdoor + pipe
  // extremes, so its center can be empty plot thousands of inches
  // from the equipment — Walk opened facing nothing (Jason's
  // 2026-12-13 acceptance fail). The spawn target is the content
  // centroid (equipment first, then furniture, then floor center);
  // the spawn stands off far enough for the whole unit to fit a
  // narrow (phone) frustum, clamped inside the floor.
  const centroid = contentCentroid(built);
  const tx = centroid ? centroid.x : (f.minX + f.maxX) / 2;
  const tz = centroid ? centroid.z : (f.minZ + f.maxZ) / 2;
  const radius = centroid
    ? centroid.radius
    : Math.max(f.maxX - f.minX, f.maxZ - f.minZ) / 4;
  const margin = Math.min(12, Math.max(0, Math.min(f.maxX - f.minX, f.maxZ - f.minZ) / 2 - 1));
  const want = Math.max(96, fitDistanceForRadius(radius, 50, 0.55));
  const southRoom = f.maxZ - margin - tz;
  const northRoom = tz - (f.minZ + margin);
  // FR12 advisory: prefer the side that fits the desired stand-off
  // (south on ties, the historic default); when neither fits, take
  // the larger room. The FR11 rule took south whenever it had 96in
  // even with several times that room to the north, spawning closer
  // than the fit needs. The margin shrinks on floors narrower than
  // twice the margin so the x clamp below can never invert and
  // spawn outside the floor.
  const southFits = southRoom >= want;
  const northFits = northRoom >= want;
  let pz;
  if (southFits || (!northFits && southRoom >= northRoom)) {
    pz = tz + Math.min(want, Math.max(southRoom, 0));
  } else {
    pz = tz - Math.min(want, Math.max(northRoom, 0));
  }
  if (Math.abs(pz - tz) < 24) {
    // Degenerate: centroid hard against both edges (tiny floor).
    // Keep a minimum stand-off toward whichever side has room so
    // lookAt never coincides with the spawn point.
    pz = southRoom >= northRoom
      ? tz + Math.min(24, Math.max(southRoom, 1))
      : tz - Math.min(24, Math.max(northRoom, 1));
  }
  const px = Math.min(Math.max(tx, f.minX + margin), f.maxX - margin);
  return {
    position: { x: px, y: heightIn, z: pz },
    lookAt: { x: tx, y: heightIn, z: tz },
  };
}

/**
 * Area-weighted centroid of the design's placed content in plan
 * coordinates, with the content's plan radius around it: equipment
 * first (the unit), then furniture. Null when neither exists (a
 * bare room — the caller falls back to the floor center).
 */
export function contentCentroid(built) {
  const groups = [built?.equipment, built?.furniture];
  for (const group of groups) {
    if (!Array.isArray(group) || group.length === 0) continue;
    let weightSum = 0;
    let xSum = 0;
    let zSum = 0;
    const items = [];
    for (const item of group) {
      if (!item || !Number.isFinite(item.x) || !Number.isFinite(item.z)) continue;
      const w = Math.max((item.widthIn || 0) * (item.depthIn || 0), 1);
      weightSum += w;
      xSum += item.x * w;
      zSum += item.z * w;
      items.push(item);
    }
    if (items.length === 0 || weightSum <= 0) continue;
    const cx = xSum / weightSum;
    const cz = zSum / weightSum;
    let radius = 0;
    for (const item of items) {
      const hw = (item.widthIn || 0) / 2;
      const hd = (item.depthIn || 0) / 2;
      for (const dx of [-hw, hw]) {
        for (const dz of [-hd, hd]) {
          radius = Math.max(radius, Math.hypot(item.x + dx - cx, item.z + dz - cz));
        }
      }
    }
    return { x: cx, z: cz, radius };
  }
  return null;
}

/**
 * Snapshot of the bounds a framing was computed from (floor rect +
 * tallest content), and the moved-since check the show transition
 * uses to decide whether entry must reframe (FR11).
 */
export function boundsSnapshot(built) {
  if (!built?.floor) return null;
  const f = built.floor;
  return { minX: f.minX, maxX: f.maxX, minZ: f.minZ, maxZ: f.maxZ, top: builtTallestIn(built) };
}

export function boundsMovedSince(snapshot, built) {
  if (!snapshot || !built?.floor) return false;
  const now = boundsSnapshot(built);
  const moved = (a, b) => Math.abs(a - b) > 0.5;
  return (
    moved(now.minX, snapshot.minX) ||
    moved(now.maxX, snapshot.maxX) ||
    moved(now.minZ, snapshot.minZ) ||
    moved(now.maxZ, snapshot.maxZ) ||
    moved(now.top, snapshot.top)
  );
}

/** Orbit polar-angle range Dollhouse mode is constrained to (radians from straight up). */
export const DOLLHOUSE_POLAR_RANGE = Object.freeze({ min: 0.35, max: 1.15 });

/**
 * Dollhouse camera framing: an elevated 3/4 angle, steeper than Orbit's
 * default, so the room reads as an open-top overview from the first frame.
 * The caller additionally clamps OrbitControls' min/maxPolarAngle to
 * DOLLHOUSE_POLAR_RANGE — that's what actually keeps the user "up top"
 * while still allowing a full spin around the model; this only sets the
 * starting position. Pure math in, camera/controls mutation out — same
 * shape as frameCameraOnModel.
 */
export function frameDollhouseOnModel(camera, controls, built) {
  if (!camera || !controls || !built?.floor) return false;
  const cx = (built.floor.minX + built.floor.maxX) / 2;
  const cz = (built.floor.minZ + built.floor.maxZ) / 2;
  const target = { x: cx, y: 0, z: cz };
  // Same bounding-sphere fit as Orbit framing (FR7): the old fixed
  // 1.3x-floor-width radius cropped plot-scale models at narrow
  // aspects and overshot small rooms at wide ones.
  const boundsRadius = boundsRadiusFromTarget(built, target);
  const radius = fitDistanceForRadius(boundsRadius, camera.fov, camera.aspect);
  const polar = (DOLLHOUSE_POLAR_RANGE.min + DOLLHOUSE_POLAR_RANGE.max) / 2;
  const azimuth = Math.PI / 4;
  camera.position.set(
    cx + radius * Math.sin(polar) * Math.sin(azimuth),
    radius * Math.cos(polar),
    cz + radius * Math.sin(polar) * Math.cos(azimuth),
  );
  camera.far = Math.max(24000, (radius + boundsRadius) * 4);
  camera.updateProjectionMatrix();
  controls.target.set(cx, 0, cz);
  controls.update();
  return true;
}

/** Walking pace, in inches/second (~30 ft/s — 3x the original 120, per Jason's
 * 2026-09-30 request: arrow-key navigation was much too slow). */
export const WALK_SPEED_IN_PER_S = 360;
/** Fly mode is faster — covering a whole plant footprint on foot would be
 * tedious. Also tripled from 260, in step with Walk. */
export const FLY_SPEED_IN_PER_S = 780;
/** Exponential velocity decay constant (1/s) applied every frame, key held or not. */
export const MOVE_DAMPING = 8;

/**
 * One frame of first-person movement. `velocity` and the return value are
 * plain {forward, right, up} objects in the controls' OWN local frame, not
 * world axes — the caller applies forwardDistance/rightDistance via
 * PointerLockControls.moveForward/moveRight (which already rotate by camera
 * facing) and upDistance as a direct world-Y delta. Pure arithmetic, no
 * THREE dependency, so it's testable without a renderer or a camera.
 *
 * `verticalLock` is Walk mode: up/down input and any residual vertical
 * velocity are zeroed every frame, so gravity-drift never accumulates and
 * releasing Space can never leave the camera settling mid-air.
 */
export function computeFlyStep(velocity, moveState, delta, options = {}) {
  const { speed = WALK_SPEED_IN_PER_S, damping = MOVE_DAMPING, verticalLock = false } = options;
  const decay = Math.max(0, 1 - damping * delta);
  let forwardV = (velocity?.forward || 0) * decay;
  let rightV = (velocity?.right || 0) * decay;
  let upV = verticalLock ? 0 : (velocity?.up || 0) * decay;

  const forwardInput = (moveState?.forward ? 1 : 0) - (moveState?.backward ? 1 : 0);
  const rightInput = (moveState?.right ? 1 : 0) - (moveState?.left ? 1 : 0);
  const upInput = verticalLock ? 0 : (moveState?.up ? 1 : 0) - (moveState?.down ? 1 : 0);
  const planarLen = Math.hypot(forwardInput, rightInput) || 1;

  if (forwardInput) forwardV += (forwardInput / planarLen) * speed * delta;
  if (rightInput) rightV += (rightInput / planarLen) * speed * delta;
  if (upInput) upV += upInput * speed * delta;

  const velocityOut = { forward: forwardV, right: rightV, up: verticalLock ? 0 : upV };
  return {
    velocity: velocityOut,
    forwardDistance: velocityOut.forward * delta,
    rightDistance: velocityOut.right * delta,
    upDistance: velocityOut.up * delta,
  };
}

/** Seconds of continuous Space-hold to reach the sprint speed cap. */
export const SPRINT_RAMP_SECONDS = 3;
/** Sprint multiplier at (and beyond) the ramp cap — "at least 3x" per Jason's request. */
export const SPRINT_MAX_MULTIPLIER = 3;

/**
 * Space-bar sprint in Walk/Fly: holding Space ramps movement speed linearly
 * from 1x up to SPRINT_MAX_MULTIPLIER over SPRINT_RAMP_SECONDS, then holds
 * at the cap for as long as it's held. Releasing Space (tracked by the
 * caller resetting its own held-since timestamp) drops it back to 1x
 * immediately — no decel ramp, so the next sprint always starts from a
 * clean full 3 seconds, not wherever the last one left off.
 */
export function sprintMultiplier(heldForSeconds) {
  if (!(heldForSeconds > 0)) return 1;
  const t = Math.min(heldForSeconds / SPRINT_RAMP_SECONDS, 1);
  return 1 + t * (SPRINT_MAX_MULTIPLIER - 1);
}

// ---- ViewCube gizmo ----
//
// The actual control Jason meant by "the TrueView 360 toggle": a persistent
// compass-and-cube widget (Autodesk's ViewCube, seen in DWG TrueView) fixed
// in the viewport's corner — not a button, not an auto-spinning turntable.
// Drag it to orbit, click a compass letter to snap to a cardinal facing,
// click a cube face for a preset view, click Home to reset. Only meaningful
// alongside OrbitControls, so it's active in Orbit/Dollhouse only — Walk/Fly
// have their own fixed first-person camera and a hidden, pointer-locked
// cursor, neither of which a clickable on-screen widget fits.
//
// v1 scope, disclosed rather than silently dropped: 6 face-click preset
// views (not the full 26 faces/edges/corners a real ViewCube offers), no
// roll arrows, no per-region hover highlight, no screen-reader semantics
// (it's drawn into the WebGL canvas, not a real DOM control).

/** On-screen size (CSS px) of the square the gizmo renders into, and its margin from the viewport's edges. */
export const VIEWCUBE_SIZE_PX = 90;
export const VIEWCUBE_MARGIN_PX = 12;

/** This cube's own render distance from the origin — arbitrary; only its direction (not position) is used against the main camera. */
export const VIEWCUBE_CAMERA_DISTANCE = 4.2;

/** The camera's offset from `target` as {radius, azimuth, polar} — polar measured from +Y, azimuth from +Z toward +X. */
export function sphericalFromCamera(camera, target) {
  const dx = camera.position.x - target.x;
  const dy = camera.position.y - target.y;
  const dz = camera.position.z - target.z;
  const radius = Math.hypot(dx, dy, dz) || 1;
  const polar = Math.acos(clamp(dy / radius, -1, 1));
  const azimuth = Math.atan2(dx, dz);
  return { radius, azimuth, polar };
}

/** Places `camera` at the given spherical offset from `target`, looking at it, and re-targets `controls` to match. */
export function applySphericalToCamera(camera, controls, target, { radius, azimuth, polar }) {
  const sinPolar = Math.sin(polar);
  camera.position.set(
    target.x + radius * sinPolar * Math.sin(azimuth),
    target.y + radius * Math.cos(polar),
    target.z + radius * sinPolar * Math.cos(azimuth),
  );
  camera.lookAt(target.x, target.y, target.z);
  if (controls?.target) controls.target.set(target.x, target.y, target.z);
  controls?.update?.();
}

/**
 * The compass ring's four snap directions: azimuth only (radians). These are
 * viewport-relative — around the model's own world-Y axis — not tied to true
 * site/building north, since nothing in this codebase's geometry carries a
 * real-world heading.
 */
export const COMPASS_AZIMUTH = Object.freeze({ N: 0, E: Math.PI / 2, S: Math.PI, W: -Math.PI / 2 });

const MIN_POLAR = 0.05;
const MAX_POLAR = Math.PI - 0.05;

/**
 * The polar-angle band to clamp into: `controls.minPolarAngle`/`maxPolarAngle`
 * when the controls object actually sets them (Dollhouse constrains these to
 * DOLLHOUSE_POLAR_RANGE — see setCameraMode), otherwise the plain MIN_POLAR/
 * MAX_POLAR default. Reading it off `controls` itself, rather than requiring
 * every caller to know which mode is active, keeps this in one place: it's
 * the same clamp OrbitControls.update() would already apply on the next
 * orbit drag, so the gizmo can never push the camera somewhere a normal
 * mouse-drag orbit couldn't also reach.
 */
function polarBounds(controls) {
  const min = Number.isFinite(controls?.minPolarAngle) ? controls.minPolarAngle : MIN_POLAR;
  const max = Number.isFinite(controls?.maxPolarAngle) ? controls.maxPolarAngle : MAX_POLAR;
  return { min, max };
}

/** Snap to a compass direction: same radius and tilt (polar angle) as now, azimuth only changes. */
export function snapToCompassDirection(camera, controls, target, direction) {
  const azimuth = COMPASS_AZIMUTH[direction];
  if (azimuth === undefined) return false;
  const { radius, polar } = sphericalFromCamera(camera, target);
  const { min, max } = polarBounds(controls);
  applySphericalToCamera(camera, controls, target, { radius, azimuth, polar: clamp(polar, min, max) });
  return true;
}

/** Snap to look squarely along a face normal (the ViewCube's face-click preset views), at the current distance from target. */
export function snapToFaceNormal(camera, controls, target, normal) {
  const { radius } = sphericalFromCamera(camera, target);
  const polar = Math.acos(clamp(normal.y, -1, 1));
  const azimuth = Math.atan2(normal.x, normal.z);
  const { min, max } = polarBounds(controls);
  applySphericalToCamera(camera, controls, target, { radius, azimuth, polar: clamp(polar, min, max) });
  return true;
}

/** Radians of orbit per pixel of drag on the gizmo. */
export const GIZMO_DRAG_SENSITIVITY = 0.012;

/** One incremental drag step on the gizmo: orbits the camera by a pixel delta, same math OrbitControls itself uses. */
export function orbitCameraByDrag(camera, controls, target, dxPx, dyPx, sensitivity = GIZMO_DRAG_SENSITIVITY) {
  const { radius, azimuth, polar } = sphericalFromCamera(camera, target);
  const { min, max } = polarBounds(controls);
  applySphericalToCamera(camera, controls, target, {
    radius,
    azimuth: azimuth - dxPx * sensitivity,
    polar: clamp(polar - dyPx * sensitivity, min, max),
  });
}

/**
 * Fresh, fully-released Walk/Fly input state. Used both when leaving
 * Walk/Fly outright (setCameraMode) and — the case this exists to make
 * testable in isolation — when pointer lock is merely LOST while still in
 * Walk/Fly (Escape, alt-tab, the OS stealing focus). None of those reliably
 * deliver a matching keyup for whatever was physically held; without this,
 * re-locking would resume movement instantly, potentially already at full
 * sprint speed, with no key actually pressed. Mutates the three refs'
 * `.current` in place; takes plain `{current}`-shaped objects (not real
 * React refs) so it's testable with no React/DOM involved.
 */
export function resetFirstPersonInputState(moveStateRef, flyVelocityRef, sprintHeldSinceMsRef) {
  moveStateRef.current = { forward: false, backward: false, left: false, right: false, up: false, down: false };
  flyVelocityRef.current = { forward: 0, right: 0, up: 0 };
  sprintHeldSinceMsRef.current = null;
}

/**
 * Floating tag labels (P-101, E-102, …) above equipment so the 3D reads like
 * a plot plan. Canvas textures are cached per unique tag at module scope and
 * shared by every sprite; the cache is reference-counted (see
 * domains/roomDesigner/tagSpriteCache) so eviction and unmount never dispose
 * GPU resources out from under live sprites, and nothing module-scoped
 * outlives the viewport.
 */
function createTagLabelCanvas(text) {
  const font = "600 46px system-ui, -apple-system, sans-serif";
  const measurer = document.createElement("canvas").getContext("2d");
  measurer.font = font;
  const textW = Math.ceil(measurer.measureText(text).width);
  const padX = 26;
  const canvas = document.createElement("canvas");
  canvas.width = textW + padX * 2;
  canvas.height = 84;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "rgba(15, 23, 42, 0.85)";
  pillPath(ctx, 2, 2, canvas.width - 4, canvas.height - 4, 24);
  ctx.fill();
  ctx.font = font;
  ctx.fillStyle = "#f1f5f9";
  ctx.textBaseline = "middle";
  ctx.fillText(text, padX, canvas.height / 2 + 2);
  return { canvas, aspect: canvas.width / canvas.height };
}

const tagSpriteCache = createTagSpriteCache({ THREE, createLabelCanvas: createTagLabelCanvas });

export function makeTagSprite(tag) {
  if (typeof document === "undefined") return null;
  const acquired = tagSpriteCache.acquire(tag);
  if (!acquired) return null;
  const sprite = new THREE.Sprite(acquired.material);
  // Marks this sprite as one reference on the shared cache entry; the
  // rebuild disposer consumes it via releaseTagSprite().
  sprite.userData.tagCacheKey = acquired.key;
  const worldW = 120; // inches — readable without dominating the equipment
  sprite.scale.set(worldW, worldW / acquired.aspect, 1);
  sprite.center.set(0.5, 0); // bottom-center anchored, so position.y is the label's base
  return sprite;
}

/** Release one sprite's reference on its shared cache entry (idempotent). */
export function releaseTagSprite(sprite) {
  return tagSpriteCache.release(sprite);
}

/**
 * Dispose every cache entry with no live sprite references. Called on
 * viewport unmount (after the content group's sprites are released) so the
 * module-scoped GPU resources don't leak. Returns the entry count disposed.
 */
export function sweepTagSpriteCache() {
  return tagSpriteCache.sweep();
}

function pillPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/**
 * Recognizable process-equipment assemblies from the primitive shape
 * descriptors. Towers get dished heads + a support skirt, tall slender
 * shapes read as stacks with a tip band, horizontal vessels get dished ends
 * on saddles, pumps read as skid + casing + motor, spheres keep their legs
 * and gain a top nozzle. Composed from plain Three.js geometry — no model
 * files, no new dependencies. `makeLabel` is injected (canvas sprites need
 * DOM, so tests pass a stub or null).
 */
export function buildEquipmentGroup(eq, deps) {
  // Fix round 4 (FR3 verdict P2): a throw after partial allocation must
  // not leak the meshes already added — dispose the partial group, then
  // let the error propagate to the build's error/Retry path.
  const group = new THREE.Group();
  try {
    return buildEquipmentGroupInto(group, eq, deps);
  } catch (err) {
    disposeContentGroup(group);
    throw err;
  }
}

function buildEquipmentGroupInto(group, eq, { stdMaterial, shadowed, makeLabel = null }) {
  const mat = stdMaterial({ color: eq.color, roughness: 0.55 });
  const darkMetal = stdMaterial({ color: "#64748b", roughness: 0.7 });
  const w = eq.widthIn;
  const d = eq.depthIn;
  const h = eq.heightIn;

  const addLabel = (labelY) => {
    if (!makeLabel || !eq.tag) return;
    const sprite = makeLabel(eq.tag);
    if (!sprite) return;
    sprite.position.y = labelY;
    // Tag labels are hidden by default -- the viewport's Labels toggle flips
    // them on. userData.isTagLabel lets the component collect them per build.
    sprite.visible = false;
    sprite.userData.isTagLabel = true;
    group.add(sprite);
  };

  if (eq.shape === "vcyl") {
    const r = Math.min(w, d) / 2;
    if (h / (2 * r) > 8) {
      // Stack (flare, vent): tapered shell with a slightly wider tip band.
      const shell = shadowed(new THREE.Mesh(new THREE.CylinderGeometry(r * 0.82, r, h, 24), mat));
      shell.position.y = h / 2;
      group.add(shell);
      const tipH = Math.min(48, h * 0.06);
      const tip = shadowed(new THREE.Mesh(new THREE.CylinderGeometry(r * 1.08, r * 1.02, tipH, 24), darkMetal));
      tip.position.y = h - tipH / 2;
      group.add(tip);
      // An AUTHORED head on a tall form (descriptor headIn > 0, R4)
      // renders as a dished cap at the tip radius.
      if (eq.headIn > 0) {
        const headR = r * 0.82;
        const head = shadowed(
          new THREE.Mesh(new THREE.SphereGeometry(headR, 24, 12, 0, Math.PI * 2, 0, Math.PI / 2), mat),
        );
        head.scale.y = eq.headIn / headR;
        head.position.y = h;
        group.add(head);
      }
      addLabel(h + (eq.headIn ?? 0) + 40);
    } else {
      // Tower / column / vertical vessel: skirt + shell + dished heads.
      const skirtH = clamp(h * 0.12, 12, 72);
      const skirt = shadowed(new THREE.Mesh(new THREE.CylinderGeometry(r * 1.04, r * 1.08, skirtH, 24), darkMetal));
      skirt.position.y = skirtH / 2;
      group.add(skirt);
      const shellH = Math.max(1, h - skirtH);
      const shell = shadowed(new THREE.Mesh(new THREE.CylinderGeometry(r, r, shellH, 24), mat));
      shell.position.y = skirtH + shellH / 2;
      group.add(shell);
      // The head height is the MODELED head the descriptor carries
      // (R4): validation binds terminal assemblies to this same head.
      // A modeled head of 0 is a flat top — a cap, not a dome.
      const headH = eq.headIn ?? r * 0.55;
      if (headH > 0) {
        const topHead = shadowed(
          new THREE.Mesh(new THREE.SphereGeometry(r, 24, 12, 0, Math.PI * 2, 0, Math.PI / 2), mat),
        );
        topHead.scale.y = headH / r; // dished head, not a full dome
        topHead.position.y = skirtH + shellH;
        group.add(topHead);
      } else {
        const cap = shadowed(new THREE.Mesh(new THREE.CylinderGeometry(r, r, 2, 24), mat));
        cap.position.y = skirtH + shellH + 1;
        group.add(cap);
      }
      addLabel(h + headH + 40);
    }
  } else if (eq.shape === "hcyl") {
    // Horizontal vessel: shell + dished ends, riding on two saddles.
    const r = d / 2;
    const shellL = Math.max(1, w - r);
    const saddleH = Math.max(0, h - d);
    const shell = shadowed(new THREE.Mesh(new THREE.CylinderGeometry(r, r, shellL, 24), mat));
    shell.rotation.z = Math.PI / 2;
    shell.position.y = saddleH + r;
    group.add(shell);
    const endGeo = new THREE.SphereGeometry(r, 20, 12, 0, Math.PI * 2, 0, Math.PI / 2);
    for (const side of [-1, 1]) {
      const end = shadowed(new THREE.Mesh(endGeo, mat));
      end.scale.y = 0.45; // flatten the dome along its own axis first…
      end.rotation.z = side > 0 ? -Math.PI / 2 : Math.PI / 2; // …then aim it outward
      end.position.set((side * shellL) / 2, saddleH + r, 0);
      group.add(end);
    }
    if (saddleH > 0.5) {
      const saddleW = Math.min(24, w * 0.12);
      for (const side of [-1, 1]) {
        const saddle = shadowed(
          new THREE.Mesh(new THREE.BoxGeometry(saddleW, saddleH, d * 0.7), darkMetal),
        );
        saddle.position.set(side * w * 0.3, saddleH / 2, 0);
        group.add(saddle);
      }
    }
    addLabel(h + r * 0.45 + 40);
  } else if (eq.shape === "box") {
    // Skid-mounted block. Pumps read as casing + motor side by side.
    const skidH = 5;
    const skid = shadowed(new THREE.Mesh(new THREE.BoxGeometry(w * 1.06, skidH, d * 1.06), darkMetal));
    skid.position.y = skidH / 2;
    group.add(skid);
    const bodyH = Math.max(1, h - skidH);
    if (/pump/i.test(eq.symbolId || "")) {
      const casingW = w * 0.45;
      const casing = shadowed(new THREE.Mesh(new THREE.BoxGeometry(casingW, bodyH, d), mat));
      casing.position.set(-w / 2 + casingW / 2, skidH + bodyH / 2, 0);
      group.add(casing);
      const volute = shadowed(
        new THREE.Mesh(new THREE.CylinderGeometry(bodyH * 0.3, bodyH * 0.3, d * 1.2, 20), mat),
      );
      volute.rotation.x = Math.PI / 2;
      volute.position.set(-w / 2 + casingW / 2, skidH + bodyH * 0.45, 0);
      group.add(volute);
      const motorW = w * 0.42;
      const motorH = bodyH * 0.72;
      const motor = shadowed(new THREE.Mesh(new THREE.BoxGeometry(motorW, motorH, d * 0.72), darkMetal));
      motor.position.set(w / 2 - motorW / 2, skidH + motorH / 2, 0);
      group.add(motor);
    } else {
      const body = shadowed(new THREE.Mesh(new THREE.BoxGeometry(w, bodyH, d), mat));
      body.position.y = skidH + bodyH / 2;
      group.add(body);
    }
    addLabel(h + 40);
  } else if (eq.shape === "rack" && Array.isArray(eq.members)) {
    // Parametric pipe rack / sleeper rack (rackGeometry.rackMembers3D):
    // columns, beams, struts and knee braces in steel; sleeper piers in
    // concrete. One shared geometry per member size keeps it light.
    const concrete = stdMaterial({ color: "#9ca3af", roughness: 0.9 });
    const geos = new Map();
    for (const m of eq.members) {
      const key = `${m.sx}|${m.sy}|${m.sz}`;
      if (!geos.has(key)) geos.set(key, new THREE.BoxGeometry(m.sx, m.sy, m.sz));
      const mesh = shadowed(new THREE.Mesh(geos.get(key), m.kind === "pier" ? concrete : mat));
      mesh.position.set(m.x, m.y, m.z);
      if (m.rotX) mesh.rotation.x = m.rotX;
      mesh.userData.rackMember = m.kind;
      group.add(mesh);
    }
    addLabel(h + 40);
  } else {
    // sphere: pressure sphere on legs, with a top nozzle.
    const r = Math.min(w, d) / 2;
    const legH = Math.max(0, h - 2 * r);
    const ball = shadowed(new THREE.Mesh(new THREE.SphereGeometry(r, 28, 20), mat));
    ball.position.y = legH + r;
    group.add(ball);
    const legGeo = new THREE.CylinderGeometry(3, 3, Math.max(legH, 0.5), 10);
    for (let i = 0; i < 6 && legH > 0.5; i++) {
      const a = (i / 6) * Math.PI * 2;
      const leg = shadowed(new THREE.Mesh(legGeo, darkMetal));
      leg.position.set(Math.cos(a) * r * 0.7, legH / 2, Math.sin(a) * r * 0.7);
      group.add(leg);
    }
    const nozzle = shadowed(new THREE.Mesh(new THREE.CylinderGeometry(r * 0.14, r * 0.14, r * 0.5, 12), darkMetal));
    nozzle.position.y = legH + 2 * r + r * 0.2;
    group.add(nozzle);
    addLabel(h + r * 0.5 + 40);
  }

  return group;
}

/**
 * One pipe run as a group of plain Three.js meshes, from its pure
 * descriptor (designerThreeModel.pipeDescriptors). Descriptors already
 * carry world plan coordinates, so the meshes sit in world space inside
 * a group at the origin: plan x -> x, plan y -> z, elevation -> y. One
 * cylinder per segment, one sphere per joint, one vertical cylinder per
 * riser, all at the descriptor's radius and color. The group is tagged
 * as its pipe run so picking and highlighting work like equipment.
 */
export function buildPipeGroup(pipe, deps) {
  // Fix round 4 (FR3 verdict P2): dispose the partial group on a
  // mid-build throw, then rethrow (see buildEquipmentGroup).
  const group = new THREE.Group();
  try {
    return buildPipeGroupInto(group, pipe, deps);
  } catch (err) {
    disposeContentGroup(group);
    throw err;
  }
}

function buildPipeGroupInto(group, pipe, { stdMaterial, shadowed }) {
  const mat = stdMaterial({ color: pipe.color, roughness: 0.55 });
  const radius = pipe.radiusIn ?? (pipe.diameterIn ?? 2) / 2;

  const cylinderBetween = (p1, p2) => {
    const dir = new THREE.Vector3(p2.x - p1.x, p2.y - p1.y, p2.z - p1.z);
    const len = dir.length();
    if (len < 0.01) return;
    // Fix round 4: attach before transforming, so a throw below still
    // finds the geometry under the group the wrapper disposes.
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, len, 16), mat);
    group.add(mesh);
    shadowed(mesh);
    mesh.position.set((p1.x + p2.x) / 2, (p1.y + p2.y) / 2, (p1.z + p2.z) / 2);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  };

  // Flat segments render at their yIn elevation (rack/grade/step
  // level); authored steps render from the risers list. An authored
  // SLOPE (descriptor `sloped`, R3) renders as a sloped cylinder
  // between the segment's TRUE endpoint elevations — the same
  // physical profile validation reads, never flattened.
  for (const seg of pipe.segments || []) {
    // Zero-plan-length segments are vertical steps; the risers list
    // draws them (never twice).
    if (Math.hypot(seg.b.x - seg.a.x, seg.b.z - seg.a.z) < 1e-9) continue;
    if (seg.sloped) {
      cylinderBetween(
        { x: seg.a.x, y: seg.y0In ?? seg.yIn, z: seg.a.z },
        { x: seg.b.x, y: seg.y1In ?? seg.yIn, z: seg.b.z },
      );
    } else {
      cylinderBetween(
        { x: seg.a.x, y: seg.yIn, z: seg.a.z },
        { x: seg.b.x, y: seg.yIn, z: seg.b.z },
      );
    }
  }
  for (const joint of pipe.joints || []) {
    const mesh = shadowed(new THREE.Mesh(new THREE.SphereGeometry(radius, 16, 12), mat));
    mesh.position.set(joint.x, joint.yIn, joint.z);
    group.add(mesh);
  }
  for (const riser of pipe.risers || []) {
    cylinderBetween(
      { x: riser.x, y: riser.y0In, z: riser.z },
      { x: riser.x, y: riser.y1In, z: riser.z },
    );
  }
  // Flanged connections: a mating flange pair (two discs back to back
  // across the connection plane) at every attached/junctioned end.
  if (Array.isArray(pipe.flanges) && pipe.flanges.length > 0) {
    const flangeMat = stdMaterial({ color: "#d6d9de", roughness: 0.35 });
    for (const f of pipe.flanges) {
      const dims = flangeDims(f.sizeIn);
      const rad = (f.axisDeg * Math.PI) / 180;
      const dir = new THREE.Vector3(Math.cos(rad), 0, Math.sin(rad));
      for (const s of [-1, 1]) {
        const disc = shadowed(
          new THREE.Mesh(
            new THREE.CylinderGeometry(dims.odIn / 2, dims.odIn / 2, dims.thicknessIn, 20),
            flangeMat,
          ),
        );
        disc.position.set(
          f.x + dir.x * (s * dims.thicknessIn) / 2,
          f.yIn,
          f.z + dir.z * (s * dims.thicknessIn) / 2,
        );
        disc.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
        group.add(disc);
      }
    }
  }

  group.userData.entityKind = "pipe";
  group.userData.entityId = pipe.id;
  return group;
}

/**
 * 3D group for piping-domain fitting instances (D668-010): standalone
 * flanged-joint, blind-flange, fire-hydrant, spray-nozzle, and reducer
 * instances, plus the modeled tee fittings (body + ports from
 * PR668-005). Every mesh carries userData.fittingId so selection and
 * tests can click through to the instance. Schematic scale, world
 * coordinates (plan x -> x, plan y -> z, height -> y).
 */
export function buildFittingsGroup(design, deps) {
  // Fix round 4 (FR3 verdict P2): dispose the partial group on a
  // mid-build throw, then rethrow (see buildEquipmentGroup).
  const group = new THREE.Group();
  try {
    return buildFittingsGroupInto(group, design, deps);
  } catch (err) {
    disposeContentGroup(group);
    throw err;
  }
}

function buildFittingsGroupInto(group, design, { stdMaterial, shadowed }) {
  const steel = stdMaterial({ color: "#c8ccd2", roughness: 0.35 });
  const hydrantRed = stdMaterial({ color: "#dc2626", roughness: 0.55 });
  const brass = stdMaterial({ color: "#b45309", roughness: 0.4 });

  const tag = (mesh, fittingId) => {
    mesh.userData.fittingId = fittingId;
    return shadowed(mesh);
  };
  const addDisc = (fittingId, x, y, z, r, thickness, dir, mat) => {
    // Fix round 4: attach before tagging/transforming (see
    // buildPipeGroup's cylinderBetween).
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, thickness, 20), mat);
    group.add(mesh);
    tag(mesh, fittingId);
    mesh.position.set(x, y, z);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
  };
  const addBarrel = (fittingId, p1, p2, r, mat) => {
    const dir = new THREE.Vector3(p2.x - p1.x, p2.y - p1.y, p2.z - p1.z);
    const len = dir.length();
    if (len < 0.01) return;
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 16), mat);
    group.add(mesh);
    tag(mesh, fittingId);
    mesh.position.set((p1.x + p2.x) / 2, (p1.y + p2.y) / 2, (p1.z + p2.z) / 2);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  };
  const flangePair = (fittingId, x, y, z, sizeIn, axisRad) => {
    const dims = flangeDims(sizeIn);
    const dir = new THREE.Vector3(Math.cos(axisRad), 0, Math.sin(axisRad));
    for (const s of [-1, 1]) {
      addDisc(
        fittingId,
        x + (dir.x * s * dims.thicknessIn) / 2,
        y,
        z + (dir.z * s * dims.thicknessIn) / 2,
        dims.odIn / 2,
        dims.thicknessIn,
        dir,
        steel,
      );
    }
  };

  for (const f of fittingDescriptors(design)) {
    const y = f.elevationIn ?? 0;
    if (f.symbolId === "flanged-joint") {
      // A mated flange pair on the run axis.
      flangePair(f.id, f.x, y, f.z, 2, f.rotY);
    } else if (f.symbolId === "blind-flange") {
      // One flange disc capping a short stub.
      addBarrel(f.id, { x: f.x, y, z: f.z }, { x: f.x, y: y + 4, z: f.z }, 3, steel);
      const dims = flangeDims(2);
      addDisc(f.id, f.x, y + 4, f.z, dims.odIn / 2, dims.thicknessIn, new THREE.Vector3(0, 1, 0), steel);
    } else if (f.symbolId === "fire-hydrant") {
      // Barrel above grade + bonnet + side caps: reads as a hydrant.
      addBarrel(f.id, { x: f.x, y: 0, z: f.z }, { x: f.x, y: 30, z: f.z }, 5, hydrantRed);
      const bonnet = tag(new THREE.Mesh(new THREE.SphereGeometry(5, 16, 12), hydrantRed), f.id);
      bonnet.position.set(f.x, 32, f.z);
      group.add(bonnet);
      addBarrel(f.id, { x: f.x - 7, y: 22, z: f.z }, { x: f.x + 7, y: 22, z: f.z }, 2.5, brass);
    } else if (f.symbolId === "spray-nozzle") {
      // Monitor: base riser + a barrel along the AUTHORED discharge
      // direction (R7) — the descriptor's dischargeDir, derived from
      // the same origin/target model validation checks. An un-aimed
      // assembly is the named unresolved state: riser only, NO
      // invented barrel direction.
      addBarrel(f.id, { x: f.x, y: 0, z: f.z }, { x: f.x, y: 18, z: f.z }, 3, steel);
      if (f.aimResolved && f.dischargeDir) {
        addBarrel(
          f.id,
          { x: f.x, y: 18, z: f.z },
          { x: f.x + f.dischargeDir.x * 24, y: 18, z: f.z + f.dischargeDir.y * 24 },
          2,
          brass,
        );
      }
    } else if (f.symbolId === "reducer") {
      // Concentric transition along the reducer's OWNED axis (R1):
      // the frustum runs from the inlet port to the outlet port at
      // the fitting's elevation — the inlet face (rotation + 180°)
      // takes the inlet radius, the outlet face (rotation direction)
      // the outlet radius — never a vertical stack at bare elevation.
      const inR = Math.max(1, (f.inletSizeIn ?? 2) / 2);
      const outR = Math.max(1, (f.outletSizeIn ?? 1) / 2);
      const len = 12;
      const axisRad = ((f.rotationDeg || 0) * Math.PI) / 180;
      const axis = new THREE.Vector3(Math.cos(axisRad), 0, Math.sin(axisRad));
      const center = new THREE.Vector3(f.x, y, f.z);
      const mesh = tag(new THREE.Mesh(new THREE.CylinderGeometry(outR, inR, len, 20), steel), f.id);
      mesh.position.copy(center);
      mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), axis);
      group.add(mesh);
      const inDims = flangeDims(f.inletSizeIn ?? 2);
      const inC = center.clone().addScaledVector(axis, -len / 2);
      addDisc(f.id, inC.x, inC.y, inC.z, inDims.odIn / 2, inDims.thicknessIn, axis, steel);
      const outDims = flangeDims(f.outletSizeIn ?? 1);
      const outC = center.clone().addScaledVector(axis, len / 2);
      addDisc(f.id, outC.x, outC.y, outC.z, outDims.odIn / 2, outDims.thicknessIn, axis, steel);
    } else if (f.symbolId === "tee-fitting") {
      // The modeled tee body (PR668-005): host barrel + branch stub +
      // a flange disc on every port — never just a flange pair.
      const hostRad = (f.hostAxisDeg * Math.PI) / 180;
      const hostDir = new THREE.Vector3(Math.cos(hostRad), 0, Math.sin(hostRad));
      const hostR = Math.max(1, (f.hostSizeIn ?? 2) / 2);
      addBarrel(
        f.id,
        { x: f.x - hostDir.x * 8, y, z: f.z - hostDir.z * 8 },
        { x: f.x + hostDir.x * 8, y, z: f.z + hostDir.z * 8 },
        hostR,
        steel,
      );
      const branchRad = (f.branchAxisDeg * Math.PI) / 180;
      const branchDir = new THREE.Vector3(Math.cos(branchRad), 0, Math.sin(branchRad));
      const branchR = Math.max(1, (f.branchSizeIn ?? 2) / 2);
      addBarrel(
        f.id,
        { x: f.x, y, z: f.z },
        { x: f.x + branchDir.x * 10, y, z: f.z + branchDir.z * 10 },
        branchR,
        steel,
      );
      for (const port of f.ports || []) {
        const portRad = ((port.axisDeg || 0) * Math.PI) / 180;
        const dims = flangeDims(port.sizeIn ?? 2);
        const dir = new THREE.Vector3(Math.cos(portRad), 0, Math.sin(portRad));
        addDisc(f.id, port.x, port.elevationIn ?? y, port.y, dims.odIn / 2, dims.thicknessIn, dir, steel);
      }
    }
  }

  group.userData.entityKind = "fittings";
  return group;
}

/**
 * 3D overlays for the equipment components the plan model derives:
 * nozzle flange discs at every connection anchor (vertical necks on
 * top nozzles), the manway neck + hinged cover, the access package
 * (grating deck on legs + ladder), and per-downcomer-level platforms
 * and manways on columns. World coordinates (plan x -> x, plan y -> z,
 * height -> y), schematic scale — it reads the same domain models the
 * plan, print, and elevation views read.
 */
export function buildEquipmentComponentsGroup(design, instanceId, deps) {
  // Fix round 4 (FR3 verdict P2): dispose the partial group on a
  // mid-build throw, then rethrow (see buildEquipmentGroup). The
  // null returns below happen before any allocation.
  const group = new THREE.Group();
  try {
    return buildEquipmentComponentsGroupInto(group, design, instanceId, deps);
  } catch (err) {
    disposeContentGroup(group);
    throw err;
  }
}

function buildEquipmentComponentsGroupInto(group, design, instanceId, { stdMaterial, shadowed }) {
  const inst = (design?.symbols || []).find((s) => s.id === instanceId);
  if (!inst) return null;
  const symbol = findSymbol(inst.domain, inst.symbolId);
  if (!symbol) return null;
  const steel = stdMaterial({ color: "#c8ccd2", roughness: 0.35 });
  const grating = stdMaterial({ color: "#6b7280", roughness: 0.8 });
  const coverMat = stdMaterial({ color: "#9ca3af", roughness: 0.5 });

  const addCylinder = (p1, p2, r, mat) => {
    const dir = new THREE.Vector3(p2.x - p1.x, p2.y - p1.y, p2.z - p1.z);
    const len = dir.length();
    if (len < 0.01) return;
    // Fix round 4: attach before transforming (see buildPipeGroup).
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 16), mat);
    group.add(mesh);
    shadowed(mesh);
    mesh.position.set((p1.x + p2.x) / 2, (p1.y + p2.y) / 2, (p1.z + p2.z) / 2);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  };
  const addDisc = (cx, cy, cz, r, thickness, dir3, mat) => {
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, thickness, 20), mat);
    group.add(mesh);
    shadowed(mesh);
    mesh.position.set(cx, cy, cz);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir3.clone().normalize());
  };
  const addAccessPackage = (pkg) => {
    if (!pkg) return;
    const rad = (pkg.deck.angleDeg * Math.PI) / 180;
    const deck = shadowed(
      new THREE.Mesh(new THREE.BoxGeometry(pkg.deck.depthIn, 2, pkg.deck.widthIn), grating),
    );
    deck.position.set(pkg.deck.cx, pkg.deck.elevationIn - 1, pkg.deck.cy);
    deck.rotation.y = -rad;
    group.add(deck);
    for (const c of pkg.deck.corners) {
      const leg = shadowed(new THREE.Mesh(new THREE.BoxGeometry(2, pkg.deck.elevationIn, 2), steel));
      leg.position.set(c.x, pkg.deck.elevationIn / 2, c.y);
      group.add(leg);
    }
    const lad = pkg.ladder;
    const tx = -Math.sin(rad);
    const tz = Math.cos(rad);
    const midY = (lad.fromIn + lad.toIn) / 2;
    const railH = lad.toIn - lad.fromIn;
    for (const s of [-1, 1]) {
      const rail = shadowed(new THREE.Mesh(new THREE.BoxGeometry(1.5, railH, 1.5), steel));
      rail.position.set(lad.cx + tx * s * (lad.widthIn / 2 - 1), midY, lad.cy + tz * s * (lad.widthIn / 2 - 1));
      group.add(rail);
    }
    for (let y = lad.fromIn + 12; y < lad.toIn; y += 12) {
      const rung = shadowed(new THREE.Mesh(new THREE.BoxGeometry(1, 0.75, lad.widthIn - 2), steel));
      rung.position.set(lad.cx, y, lad.cy);
      rung.rotation.y = -rad;
      group.add(rung);
    }
  };

  // Nozzle flange discs at every anchor, from the SHARED face model
  // (D668-005): the disc sits exactly at the flange face validation
  // checks. Top nozzles get a neck stub up from the roof; side nozzles
  // a disc facing the outward normal; scheduled head nozzles (D10-04)
  // a neck stub from the modeled tangent line to the face, along the
  // axial normal.
  for (const flange of nozzleFlangeDescriptors(design, inst.id)) {
    const dims = flangeDims(flange.sizeIn);
    if (flange.vertical) {
      // Top nozzle: neck stub up from the roof + horizontal flange at
      // the face elevation.
      const neckBase = Math.max(0, flange.yIn - NOZZLE_NECK_LENGTH_IN);
      addCylinder(
        { x: flange.x, y: neckBase, z: flange.z },
        { x: flange.x, y: flange.yIn, z: flange.z },
        Math.max(1, (flange.sizeIn ?? 2) / 2),
        steel,
      );
      addDisc(flange.x, flange.yIn, flange.z, dims.odIn / 2, dims.thicknessIn, new THREE.Vector3(0, 1, 0), steel);
    } else if (flange.normal) {
      if (flange.kind === "head" && flange.neckBase) {
        // Head nozzle: neck stub from the tangent line to the face.
        addCylinder(
          { x: flange.neckBase.x, y: flange.neckBase.elevationIn, z: flange.neckBase.y },
          { x: flange.x, y: flange.yIn, z: flange.z },
          Math.max(1, (flange.sizeIn ?? 2) / 2),
          steel,
        );
      }
      const dir = new THREE.Vector3(flange.normal.x, 0, flange.normal.y);
      addDisc(flange.x, flange.yIn, flange.z, dims.odIn / 2, dims.thicknessIn, dir, steel);
    }
  }

  // Manway: neck ring + hinged cover on the shell at sill height.
  // manwayWorld's sill is base-LOCAL; the rendered center elevation
  // is the WORLD datum (R4): base + sill + radius — the same frame
  // validation and the sections read.
  const mw = manwayWorld(symbol, inst);
  if (mw) {
    const dir = new THREE.Vector3(mw.dirX, 0, mw.dirY);
    const cy = baseElevationIn(inst) + mw.sillIn + mw.diameterIn / 2;
    addCylinder(
      { x: mw.x, y: cy, z: mw.y },
      { x: mw.x + dir.x * 4, y: cy, z: mw.y + dir.z * 4 },
      mw.diameterIn / 2,
      steel,
    );
    addDisc(mw.x + dir.x * 4.75, cy, mw.y + dir.z * 4.75, mw.diameterIn / 2, 1.5, dir, coverMat);
    const hinge = shadowed(new THREE.Mesh(new THREE.BoxGeometry(6, 2, 3), coverMat));
    hinge.position.set(mw.x + dir.x * 4.75, cy + mw.diameterIn / 2 + 1, mw.y + dir.z * 4.75);
    group.add(hinge);
  }
  // The design rides along (R4): the access package's grade datum
  // comes from the design, so a raised-grade design renders its
  // platforms and ladders at the same datum validation reads.
  addAccessPackage(accessPackageWorld(symbol, inst, design));

  // Downcomer levels on columns: platform + ladder chain + level manway.
  for (const level of downcomerLevels(symbol, inst, design)) {
    addAccessPackage(level.platform);
    if (level.manway) {
      const dir = new THREE.Vector3(level.manway.dirX, 0, level.manway.dirY);
      const cy = level.manway.sillIn + level.manway.diameterIn / 2;
      addDisc(
        level.manway.x + dir.x * 2,
        cy,
        level.manway.y + dir.z * 2,
        level.manway.diameterIn / 2,
        1.5,
        dir,
        coverMat,
      );
    }
  }

  if (group.children.length === 0) return null;
  group.userData.entityKind = "symbol";
  group.userData.entityId = inst.id;
  return group;
}

// Selection -> highlight-registry-key mapping now lives in designerThreeModel.js
// (highlightKeysForSelection / highlightRegistryKey) — the pure domain layer,
// unit-tested there against plain design objects with no Three.js involved.

/**
 * 3D view of the design: extruded walls (with real door/window gaps and
 * glass), composed furniture, sun shadows, and PBR ambience.
 *
 * Three independent effects, deliberately not one:
 *   - setup      (mount only)   renderer, camera, controls, lights, resize.
 *                Never re-runs, so orbit position and the WebGL context
 *                survive every design edit and every view-mode switch.
 *   - rebuild    (on `design`)  regenerates just the geometry, debounced so
 *                a rapid 2D drag does not thrash the renderer with a fresh
 *                scene every frame. The camera is centered automatically
 *                ONLY on the first non-empty build; edits after that never
 *                move it out from under the user.
 *   - highlight  (on `selection`) swaps a per-mesh material clone in and
 *                out via a mesh registry built during rebuild. No geometry
 *                is touched and no rebuild happens — selecting is cheap
 *                by construction, not by accident.
 *
 * P1-B editing (only when `dispatch` is passed): click an entity to select
 * it; press-drag an ALREADY-selected wall, opening or furniture piece to
 * move it (anything else still orbits); type new dimensions into the popup
 * pinned above the selection. The gesture math lives in designer3DEditing.js;
 * this component only raycasts and dispatches.
 */
export default function DesignerViewport3D({
  design,
  // Identity of the design being shown (project + level, the same key
  // PlanCanvas auto-fits on). The one-time camera framing is keyed to
  // this identity, not to the mount: a design REPLACED in a live
  // viewport (project switch, level switch, recovery load) must frame
  // on its own bounds, while edits within one design never move the
  // camera. Null = no identity supplied; framing then happens once
  // per mount, as before.
  autoFitKey = null,
  selection = null,
  multiSelection = EMPTY_MULTI,
  dispatch = null,
  // Called with { x, y } — the plan point under the camera's orbit target
  // (the floor spot the view is centered on) — whenever it moves. One-tap
  // shape placement in 3D drops the shape there.
  onFloorCenterChange = null,
  // Loading-feedback fix (Jason's live report, 2026-11-21), fix round 1
  // (verdict P1): called once after this pane's ResizeObserver reports a
  // real (non-zero) size following a hidden (0x0) one AND the animation
  // loop has then run a real renderer.render(threeScene, camera) — the
  // signal that a first 3D frame actually reached the canvas, so the
  // parent's overlay can clear. One-shot per visibility generation
  // (firstFrameSignal.js): a hide before any render discards the pending
  // generation, so a stale callback can never clear a later switch.
  // Fix round 2 (re-review finding A): the signal is additionally gated
  // on scene readiness — it fires only once the scene for the CURRENT
  // design/modelEpoch has committed and rendered, never from an older or
  // empty scene.
  onFirstFrameRendered = null,
  // Fix round 2 (verdict finding A): called when a scene build fails, with
  // { message, retry } — and with null when a later build commits
  // successfully, clearing a previously reported failure. The parent shows
  // a visible error + Retry instead of letting the loading overlay spin
  // forever on a design that can never build; the overlay must never claim
  // success for a failed build. retry re-runs the build for the current
  // design (the same debounced commit the rebuild effect runs).
  onSceneBuildError = null,
}) {
  const mountRef = useRef(null);

  // Cross-effect handles. Refs, not state: none of this should ever trigger
  // a React re-render — the render loop and Three.js own their own updates.
  const rendererRef = useRef(null);
  const sceneRef = useRef(null);
  const cameraRef = useRef(null);
  const controlsRef = useRef(null);
  const sunRef = useRef(null);
  const contentGroupRef = useRef(null);
  const materialCacheRef = useRef(null);
  // CC0 furniture models: loaded once per viewport; a model arriving (or
  // failing) bumps modelEpoch so the scene rebuilds with it.
  const modelCacheRef = useRef(null);
  const [modelEpoch, setModelEpoch] = useState(0);
  const registryRef = useRef(new Map());
  const highlightedRef = useRef([]); // [{ mesh, originalMaterial }]
  const tierRef = useRef(TIERS.balanced);
  const tierNameRef = useRef("balanced");
  // The autoFitKey identity the camera was last framed for (UNFRAMED =
  // not framed yet; null is a real identity — the omitted-key
  // once-per-mount fallback — so it cannot double as "not framed").
  // Framing re-runs when a commit's identity differs — a replaced
  // design frames on its own bounds instead of inheriting the
  // previous design's camera (the sky-only default view on the FCCU
  // plot plan: framed once for a prior design near the origin, never
  // re-framed for the plot plan thousands of inches away).
  const framedForKeyRef = useRef(UNFRAMED);
  // Aspect the last framing fit was computed for. Framing can land
  // while the pane is hidden (full-canvas aspect), but the user sees
  // only the canvas's visible strip (visibleRectFrom) — on the
  // hidden->visible transition, if the visible aspect differs
  // materially, the camera DISTANCE (never target/direction) is
  // refit so the framed model actually fits what is on screen (FR7).
  const framedAspectRef = useRef(null);
  // FR11 framing provenance. Framing normally lands while the 3D
  // pane is hidden behind 2D (the rebuild commits before the user
  // ever switches), fitted at the fallback 800x600 aspect; same-
  // identity 2D edits can also move the bounds after framing. On
  // the hidden->visible transition the entry reframes fully when
  // the framing is stale (landed hidden, or bounds moved since)
  // AND the user has not moved the camera since framing — a
  // touched camera is never yanked, it keeps the FR7 distance-only
  // refit. cameraTouched is set by OrbitControls' own 'start'
  // event (user gesture only; programmatic update() never fires it).
  const framedWhileHiddenRef = useRef(false);
  const framedBoundsRef = useRef(null);
  const cameraTouchedRef = useRef(false);
  // FR12 framing provenance (FR11 verdict P2-1/P2-2). P2-1: the
  // show transition can only judge the PREVIOUS committed build —
  // a same-identity edit whose rebuild is still pending at show
  // commits afterwards, and build-commit framing requires a changed
  // identity, so the entry reframe never resolved against the
  // current bounds and the first frame showed them unframed.
  // pendingBuildRef tracks the latest UNRESOLVED build
  // ({ generation, autoFitKey, state: "pending" | "failed" }); at
  // show, an untouched entry with a same-identity build unresolved
  // records an entry obligation
  // ({ generation, autoFitKey, staleAtShow }) that the build commit
  // resolves against the CURRENT bounds before the first-frame
  // signal — generation-bound, so a superseded build never resolves
  // it and the surviving build does; intervening user positioning
  // (cameraTouched) or a hide cancels the yank, never the record.
  // FR13 (FR12 verdict residual P2): a build that FAILS stays
  // unresolved — onError retains its generation/identity as
  // state "failed" instead of clearing the marker, and Retry
  // (runBuild) mirrors it back to "pending". Without this, a
  // failure before the show left no marker for the show to record
  // an obligation against, and the same-identity recovery commit
  // rendered current geometry with stale bounds. The marker clears
  // only when its generation commits (or a newer request
  // overwrites it).
  // P2-2: cameraTouched is also set by explicit user camera
  // positioning that never fires OrbitControls' 'start' —
  // named-view recall, ViewCube snap/drag, and Walk/Fly look/move —
  // so a deliberately positioned camera is never reframed away.
  const pendingBuildRef = useRef(null);
  const pendingEntryFramingRef = useRef(null);
  // setCameraMode is defined below the setup effect; the effect's
  // Escape handler reaches it through this ref (synced every render).
  const setCameraModeRef = useRef(null);
  // Safe pointer-lock request (installed by the setup effect): the
  // overlay button outside the effect calls it through this ref.
  const requestLockRef = useRef(null);
  // True after a pointer-lock request failed (unsupported document,
  // permissions): the Walk/Fly overlay says so instead of silently
  // re-failing on every click, and mode buttons stay reachable above
  // the overlay so Walk can always be left (FR7).
  const [lockFailed, setLockFailed] = useState(false);
  // Whether the pane currently has a real size (ResizeObserver). Drives
  // OrbitControls enablement: controls must be inert while hidden so
  // a late pointer event can never reach three.js's unguarded
  // setPointerCapture during a view switch.
  const paneVisibleRef = useRef(false);
  // PR #851: rebuild deferral. deferredRebuildRef holds the
  // hidden-pane policy (a build requested while hidden waits;
  // becoming visible makes exactly one due). showBuildSeq bumps on
  // a show with a rebuild due, re-running the rebuild effect so the
  // catch-up build carries a fresh closure and generation — a
  // superseded generation never resurrects.
  const deferredRebuildRef = useRef(createDeferredRebuild());
  const [showBuildSeq, setShowBuildSeq] = useState(0);
  const rebuildTimerRef = useRef(null);
  const builtRef = useRef(null); // last buildThreeScene descriptor, for reset-view
  // Records that the camera was just framed/posed on `built`:
  // aspect fitted, bounds snapshot, whether the pane was hidden at
  // the time, and a clean touched flag. Every framing site calls
  // this so the show transition can tell a stale framing from a
  // user-positioned camera (FR11).
  const recordFraming = (built) => {
    if (cameraRef.current) framedAspectRef.current = cameraRef.current.aspect;
    framedBoundsRef.current = boundsSnapshot(built);
    framedWhileHiddenRef.current = !paneVisibleRef.current;
    cameraTouchedRef.current = false;
  };
  // Camera mode: 'orbit' (default, existing behavior) | 'dollhouse' (OrbitControls,
  // constrained to an elevated overview) | 'walk' | 'fly' (PointerLockControls,
  // first-person). Only one controls object is ever active; see the setup
  // effect and setCameraModeAndSync below.
  const [cameraMode, setCameraModeState] = useState("orbit");
  // Named camera views live in the design document (cameraViews), so they
  // save with the design and undo like any edit. Saving and recalling need an
  // orbit target, so they are offered in Orbit and Dollhouse, never Walk or
  // Fly (PointerLockControls has no target to return to).
  const namedViews = design.cameraViews || [];
  const canUseNamedViews = cameraMode === "orbit" || cameraMode === "dollhouse";
  const saveNamedView = useCallback(() => {
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    if (!camera || !controls?.target || !dispatch) return;
    const views = design.cameraViews || [];
    dispatch({
      type: "SET_CAMERA_VIEWS",
      views: addNamedView(views, nextViewName(views), poseFromCamera(camera, controls.target)),
    });
  }, [design.cameraViews, dispatch]);
  const recallNamedView = useCallback((view) => {
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    if (!camera || !controls?.target) return;
    const { position, target } = view.pose;
    camera.position.set(position.x, position.y, position.z);
    controls.target.set(target.x, target.y, target.z);
    controls.update();
    // FR12 (FR11 verdict P2-2): recalling a saved view is explicit
    // user camera positioning, but it moves the camera
    // programmatically — OrbitControls' 'start' never fires, so
    // without this the entry reframe could overwrite the recalled
    // view on a later hide/show. Mark it touched like a gesture.
    cameraTouchedRef.current = true;
  }, []);
  const deleteNamedView = useCallback(
    (id) => dispatch?.({ type: "SET_CAMERA_VIEWS", views: removeNamedView(design.cameraViews || [], id) }),
    [design.cameraViews, dispatch],
  );
  const cameraModeRef = useRef("orbit");
  const pointerLockControlsRef = useRef(null);
  const [pointerLocked, setPointerLocked] = useState(false);
  const pointerLockedRef = useRef(false);
  // Pointer-lock acquisition fence (FR8) + request serialization
  // (FR9, FR8 verdict P2): requestPointerLock resolves
  // asynchronously, so a lock can land AFTER the user already
  // left Walk/Fly (Escape, mode switch) or hid the pane —
  // accepting it would trap the cursor in a mode the user
  // exited. Every lock intent takes a generation token.
  // wantedLockGenRef holds the generation of the standing intent
  // to be locked (null once invalidated by a mode change, hide,
  // or unmount, and once its request reconciles);
  // acceptedLockGenRef the generation owning the lock currently
  // held. FR8 let a newer intent issue a second native request
  // while an older one was still outstanding, and the
  // generation-less acquisition event then attributed whichever
  // lock landed to whichever generation was pending — a stale
  // settlement could release a newer valid lock. FR9 serializes
  // native requests: lockSlotRef is the single native-request
  // slot ({ state: "outstanding" | "releasing", gen, settlement }
  // or null; settlement "promise" | "event" on outstanding slots).
  // A new intent while the slot is busy only updates
  // wantedLockGenRef; its native request issues when the slot
  // reconciles (terminal settlement: acquisition judged, promise
  // settled, pointerlockerror, or sync throw — legacy void
  // returns settle on the change/error events). With at most
  // one native request outstanding, any lock that lands is
  // attributable to that request alone, so a stale callback can
  // never release a newer lock. FR10 (FR9 verdict P2): the slot
  // also records HOW its request settles — "promise" (modern
  // requestPointerLock return value) or "event" (legacy void
  // return). A promise-backed request emits TWO failure signals
  // (rejection AND a generation-less pointerlockerror); settling
  // it on the rejection pumps the next intent immediately, and
  // the redundant error then arrived with the NEXT generation
  // in the slot and settled that instead, leaving its native
  // request outstanding without ownership. So a promise-backed
  // request settles on its promise alone and its redundant
  // error settles nothing; only an event-settled (void) request
  // outstanding at the error's arrival — and not already
  // settled by a change event — is settled by it. Mode exit and hide never wait
  // on the slot: they clear the intent and release a held lock
  // immediately; the outstanding request reconciles whenever it
  // settles. Component-level refs (not effect closures) so
  // setCameraMode, defined outside the setup effect, can
  // invalidate too.
  const lockGenRef = useRef(0);
  const wantedLockGenRef = useRef(null);
  const lockSlotRef = useRef(null);
  const acceptedLockGenRef = useRef(null);
  // False after the setup effect's cleanup: settlement callbacks
  // that outlive the effect must write no state, only release a
  // lock the browser granted to the detached canvas.
  const lockEffectAliveRef = useRef(false);
  const moveStateRef = useRef({ forward: false, backward: false, left: false, right: false, up: false, down: false });
  const flyVelocityRef = useRef({ forward: 0, right: 0, up: 0 });
  const sprintHeldSinceMsRef = useRef(null); // performance.now() timestamp Space was last pressed, or null while released
  const lastFrameTimeRef = useRef(0);
  // { state, plane, pointerId } while an entity drag (P1-B editing) is in
  // progress; a ref (not a plain closure var) specifically so setCameraMode
  // — defined outside the setup effect — can force-clear a drag that's still
  // active when the user switches into Walk/Fly mid-drag.
  const dragRef = useRef(null);
  // Manual free-roam video capture of the live canvas.
  const [isRecording, setIsRecording] = useState(false);
  const mediaRecorderRef = useRef(null);
  const recordedChunksRef = useRef([]);
  const recordingStreamRef = useRef(null); // captureStream()'s MediaStream, so its tracks can be stopped explicitly
  const recordingErroredRef = useRef(false); // set by the recorder's own error event; tells a later onstop to skip the download
  // ViewCube gizmo: its own tiny scene/camera, rendered into a scissored
  // corner of the SAME canvas/renderer every frame (no second WebGL
  // context). See the pure helpers above for the math; these refs hold the
  // live Three.js objects and interaction state.
  const gizmoSceneRef = useRef(null);
  const gizmoCameraRef = useRef(null);
  const gizmoHitObjectsRef = useRef([]); // meshes/sprites raycast against, each carrying userData.gizmoAction
  const gizmoDragRef = useRef(null); // { x, y, moved, action } while a gizmo press is down
  // Equipment tag labels (P-101, E-102, …): hidden by default, flipped by the
  // Labels toggle in the button cluster. Sprites are collected per scene
  // build (they're rebuilt with the scene); the ref mirror avoids rebuilding
  // the whole scene just to flip visibility.
  const [showLabels, setShowLabels] = useState(false);
  const showLabelsRef = useRef(false);
  const selectionRef = useRef(selection);
  const multiSelectionRef = useRef(multiSelection);
  const onFloorCenterChangeRef = useRef(onFloorCenterChange);
  const onFirstFrameRenderedRef = useRef(onFirstFrameRendered);
  const onSceneBuildErrorRef = useRef(onSceneBuildError);
  // Fix round 2 (verdict finding A): the first-frame signal is shared by
  // the setup effect (visibility + animation loop) and the rebuild effect
  // (build generations), so it lives at component level — one signal per
  // mount, reset by the mount itself. The rebuild effect calls
  // noteBuildRequested() on every run and noteBuildCommitted() only when
  // a build actually lands; the loop fires the signal only from a render
  // of the committed current scene.
  const firstFrameSignalRef = useRef(createFirstFrameSignal());
  // Fix round 3: the latest requested build generation, mirrored here so
  // an in-flight async build can tell it has been superseded (a newer
  // design/modelEpoch arrived, or the viewport unmounted — the setup
  // cleanup bumps it) and abort instead of committing a stale scene.
  const latestBuildGenerationRef = useRef(0);
  // Fix round 2: re-runs the latest scheduled build (the error-retry
  // handle handed to the parent with a build failure). The rebuild effect
  // assigns it on every run, so it always builds the current design.
  const retryBuildRef = useRef(null);
  // Fix round 2: the latest failed build ({ generation, message }) or null.
  // A successful commit clears it and notifies the parent with null, so
  // the parent's error state is never stale.
  const lastBuildErrorRef = useRef(null);
  const designRef = useRef(design);
  const dispatchRef = useRef(dispatch);
  const popupRef = useRef(null);
  const popupAnchorRef = useRef(null);
  useEffect(() => {
    selectionRef.current = selection;
    multiSelectionRef.current = multiSelection;
    onFloorCenterChangeRef.current = onFloorCenterChange;
    onFirstFrameRenderedRef.current = onFirstFrameRendered;
    onSceneBuildErrorRef.current = onSceneBuildError;
    designRef.current = design;
    dispatchRef.current = dispatch;
    popupAnchorRef.current = popupAnchorForSelection(selection, design);
  }, [selection, multiSelection, design, dispatch, onFloorCenterChange, onFirstFrameRendered, onSceneBuildError]);
  // ---- setup: once per mount ----
  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return undefined;
    acquireTextureCaches();

    const tierName = pickQualityTier();
    tierNameRef.current = tierName;
    const tier = TIERS[tierName];
    tierRef.current = tier;

    const width = mount.clientWidth || 800;
    const height = mount.clientHeight || 600;

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.1;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    mount.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const threeScene = new THREE.Scene();
    threeScene.background = skyTexture();
    threeScene.fog = new THREE.Fog(0xe9e2d0, 480, 1600);
    sceneRef.current = threeScene;

    let pmrem = null;
    let envRT = null;
    if (tier.env) {
      pmrem = new THREE.PMREMGenerator(renderer);
      envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
      threeScene.environment = envRT.texture;
      threeScene.environmentIntensity = 0.45;
    }

    const camera = new THREE.PerspectiveCamera(50, width / height, 1, 24000);
    camera.position.set(360, 360, 360);
    cameraRef.current = camera;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.maxPolarAngle = Math.PI / 2 - 0.02;
    // Inert until the ResizeObserver reports a real size (applySize
    // enables it for orbit-driven modes on show): the pane may start
    // hidden, and a hidden pane's controls must never capture a
    // pointer (orbitControlsEnabledFor).
    controls.enabled = false;
    controls.update();
    controlsRef.current = controls;
    // FR11: any user camera gesture marks the camera touched, so
    // the hidden->visible transition never yanks a camera the user
    // positioned. OrbitControls fires 'start' only from its pointer
    // handlers — programmatic update()/framing never fires it.
    const markCameraTouched = () => {
      cameraTouchedRef.current = true;
    };
    controls.addEventListener("start", markCameraTouched);

    // Walk/Fly's mouse-look + keyboard movement. Lives alongside OrbitControls
    // for the whole mount; only one of the two is ever driven per frame (see
    // animate() below), selected by cameraModeRef.
    const pointerLockControls = new PointerLockControls(camera, renderer.domElement);
    pointerLockControlsRef.current = pointerLockControls;
    lockEffectAliveRef.current = true;

    // Release the canvas lock without ever throwing out of the
    // lock path. exitPointerLock is document-wide, but this is
    // only called when our canvas holds the lock (or is believed
    // to by the authoritative pointerLockElement read), so it
    // can only release our own lock.
    const releaseLock = () => {
      try {
        pointerLockControls.unlock();
      } catch {
        // exitPointerLock unavailable — the browser's own Esc
        // exit still settles the slot via the unlock observation.
      }
    };

    // Judge a lock the browser actually granted. Serialization
    // (FR9) makes attribution sound: with at most one native
    // request outstanding, a lock landing while `gen` is the
    // outstanding request can only be that request's
    // acquisition. Accept only if the standing intent is still
    // this generation AND the current state still wants it
    // (Walk/Fly, pane visible). A delayed success landing after
    // Escape, a mode switch, or a hide finds its intent
    // invalidated or superseded — release it and hold the slot
    // in "releasing" until the unlock is observed, so a queued
    // intent never issues a native request into a half-released
    // lock (acquisition-release reconciliation). The unlock
    // observation that follows resets first-person input state.
    const judgeAcquisition = (gen) => {
      const mode = cameraModeRef.current;
      const eligible =
        wantedLockGenRef.current === gen && (mode === "walk" || mode === "fly") && paneVisibleRef.current;
      if (wantedLockGenRef.current === gen) wantedLockGenRef.current = null;
      if (eligible) {
        lockSlotRef.current = null;
        acceptedLockGenRef.current = gen;
        pointerLockedRef.current = true;
        setPointerLocked(true);
        setLockFailed(false);
        return;
      }
      lockSlotRef.current = { state: "releasing", gen };
      releaseLock();
    };

    // Issue the standing intent's native request when the slot
    // is free. Called after every reconciliation; a no-op while
    // a request is outstanding/releasing, while a lock is held,
    // or when the current state would reject the acquisition.
    const pumpLockQueue = () => {
      if (lockSlotRef.current !== null) return;
      if (acceptedLockGenRef.current !== null) return;
      const gen = wantedLockGenRef.current;
      if (gen === null) return;
      const mode = cameraModeRef.current;
      if ((mode !== "walk" && mode !== "fly") || !paneVisibleRef.current) return;
      issueNativeRequest(gen);
    };

    // Terminal failure settlement (promise rejection,
    // pointerlockerror on an event-settled request, sync throw):
    // free the slot, report failure only if this generation is
    // still the standing intent (a stale rejection must not
    // brand the next Walk entry "unavailable"), then issue any
    // queued intent. A pumped request can fail for lack of
    // transient user activation (the click that queued it is
    // spent by the time it issues): it lands here exactly like
    // a direct rejection — standing intent branded unavailable,
    // prompt left clickable for a user retry, and no automatic
    // retry loop (the pump only issues while an intent stands,
    // and failure clears it).
    const settleRequestFailure = (gen) => {
      const slot = lockSlotRef.current;
      if (slot?.state !== "outstanding" || slot.gen !== gen) return;
      lockSlotRef.current = null;
      if (wantedLockGenRef.current === gen) {
        wantedLockGenRef.current = null;
        setLockFailed(true);
      }
      pumpLockQueue();
    };

    // Promise resolution: the acquisition is judged here if the
    // change event has not judged it yet (the browser sets
    // pointerLockElement before either signal is delivered, so
    // a held lock at resolve time is this request's). A resolve
    // with no lock held reconciles as no-acquisition (already
    // exited — not a failure). A resolve for an
    // already-reconciled generation is a no-op, so a stale
    // success can never release a newer lock.
    const onRequestResolved = (gen) => {
      if (!lockEffectAliveRef.current) {
        // Post-unmount settlement: write no state; release a
        // lock the browser granted to the detached canvas.
        if (renderer.domElement.ownerDocument.pointerLockElement === renderer.domElement) releaseLock();
        return;
      }
      const slot = lockSlotRef.current;
      if (slot?.state !== "outstanding" || slot.gen !== gen) return;
      if (renderer.domElement.ownerDocument.pointerLockElement === renderer.domElement) {
        judgeAcquisition(gen);
        return;
      }
      lockSlotRef.current = null;
      if (wantedLockGenRef.current === gen) wantedLockGenRef.current = null;
      pumpLockQueue();
    };

    // Pointer-lock request that can never trap the user or throw:
    // requestPointerLock returns a promise in modern Chrome, and
    // PointerLockControls.lock() discards it — a rejection (wrong
    // document, permissions, automation) surfaced as an uncaught
    // WrongDocumentError and, with the prompt overlay covering the
    // mode buttons, left Walk un-leavable (FR7 live defect). Request
    // directly on the same element PointerLockControls watches, catch
    // the rejection, and record the failure so the overlay can say
    // lock is unavailable while mode switching stays reachable.
    // Legacy browsers return undefined and signal failure via
    // pointerlockerror instead — the error listener below settles
    // the slot on that path too, so serialization never wedges.
    // FR10: the slot records the settlement kind. It starts as
    // "event" and is upgraded to "promise" synchronously when
    // the call returns a promise — no event can interleave
    // synchronous JS, so the kind is always settled before any
    // pointerlockerror could be delivered. A promise-backed
    // request then settles on its promise alone; the redundant
    // pointerlockerror the browser also fires for it must not
    // settle it early, nor the next generation pumped by its
    // rejection.
    const issueNativeRequest = (gen) => {
      lockSlotRef.current = { state: "outstanding", gen, settlement: "event" };
      try {
        const pending = renderer.domElement.requestPointerLock();
        if (pending && typeof pending.then === "function") {
          const slot = lockSlotRef.current;
          if (slot?.state === "outstanding" && slot.gen === gen) slot.settlement = "promise";
          pending.then(
            () => onRequestResolved(gen),
            () => settleRequestFailure(gen),
          );
        }
      } catch {
        settleRequestFailure(gen);
      }
    };

    const onPointerLockChange = () => {
      // Authoritative acquisition state is the document's lock
      // element, not event ordering (FR8): PointerLockControls
      // dispatches lock/unlock BEFORE assigning isLocked, so
      // reading isLocked inside this handler observes the
      // pre-transition value — the fence below must judge the
      // element the browser actually locked.
      const locked = renderer.domElement.ownerDocument.pointerLockElement === renderer.domElement;
      if (locked) {
        const slot = lockSlotRef.current;
        if (slot?.state === "outstanding") {
          judgeAcquisition(slot.gen);
        } else if (slot?.state === "releasing") {
          // Notification for an acquisition already judged and
          // being released; the unlock observation frees the slot.
        } else if (acceptedLockGenRef.current !== null) {
          // Duplicate or stale notification for the lock already
          // owned (e.g. a delayed release notification delivered
          // after a newer lock was accepted): the held lock
          // stands — never reset or release it here.
        } else if (wantedLockGenRef.current !== null) {
          // Defensive: a lock with no outstanding request (a
          // late acquisition whose request reconciled early).
          // Attribute it to the standing intent and judge it;
          // serialization makes this unreachable in spec order.
          judgeAcquisition(wantedLockGenRef.current);
        } else {
          // A lock nobody here asked for: release it rather than
          // trap the cursor, reconciling through the unlock
          // observation like any judged release.
          lockSlotRef.current = { state: "releasing", gen: null };
          releaseLock();
        }
        return;
      }
      acceptedLockGenRef.current = null;
      pointerLockedRef.current = false;
      setPointerLocked(false);
      // See resetFirstPersonInputState's own doc comment: losing lock while
      // still in Walk/Fly can't rely on a matching keyup ever arriving for
      // whatever was held.
      resetFirstPersonInputState(moveStateRef, flyVelocityRef, sprintHeldSinceMsRef);
      // An unlock observation reconciles a judged release. An
      // outstanding request is NOT reconciled here: a delayed
      // release notification for an older lock can arrive while
      // a newer request is in flight, and that request's own
      // settlement decides its outcome.
      if (lockSlotRef.current?.state === "releasing") lockSlotRef.current = null;
      pumpLockQueue();
    };
    pointerLockControls.addEventListener("lock", onPointerLockChange);
    pointerLockControls.addEventListener("unlock", onPointerLockChange);

    // Legacy failure signal. Attribution rule (FR10): the
    // generation-less error settles ONLY a currently-outstanding
    // request that is awaiting event settlement (legacy void
    // return) and has not already been settled by a change
    // event — a change-settled request is no longer outstanding,
    // so its slot state already fences it. A promise-backed
    // request is never settled here: its error is the redundant
    // second signal of a request whose promise is the sole
    // settlement authority, and attributing it to whatever
    // generation occupies the slot at arrival is exactly the
    // FR9 P2 (rejection settles A, pumps B, A's error settles
    // B). For void requests the attribution is sound by
    // serialization: at most one native request is outstanding,
    // a void request emits exactly one failure signal, and
    // signals arrive in request order — an error arriving while
    // void request B is outstanding is B's own, never a leftover
    // from A (A's single signal was consumed settling A).
    const onPointerLockError = () => {
      const slot = lockSlotRef.current;
      if (slot?.state === "outstanding" && slot.settlement === "event") settleRequestFailure(slot.gen);
    };
    renderer.domElement.ownerDocument.addEventListener("pointerlockerror", onPointerLockError);

    const requestLock = () => {
      if (pointerLockControls.isLocked || acceptedLockGenRef.current !== null) return;
      // Never even ask from a state that would reject the
      // acquisition: first-person mode + visible pane only.
      const mode = cameraModeRef.current;
      if ((mode !== "walk" && mode !== "fly") || !paneVisibleRef.current) return;
      // Coalesce a duplicate intent: if the outstanding native
      // request already answers the standing intent, there is
      // nothing new to ask for (FR9 serialization).
      const slot = lockSlotRef.current;
      if (slot?.state === "outstanding" && wantedLockGenRef.current === slot.gen) return;
      // New intent generation. If the slot is busy (an older
      // request still outstanding or releasing), the intent
      // queues and pumpLockQueue issues it at reconciliation —
      // never a second overlapping native request.
      wantedLockGenRef.current = ++lockGenRef.current;
      pumpLockQueue();
    };
    requestLockRef.current = requestLock;

    // WASD + arrows drive Walk/Fly movement; Space/Shift move up/down in Fly.
    // Window-level (not mount-level) so releasing a key never gets "stuck" if
    // focus moved, but a no-op unless a camera mode is actually active AND
    // the user isn't typing into the size popup's inputs.
    const isTypingTarget = (el) => {
      const tag = el?.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || el?.isContentEditable;
    };
    const setMoveKey = (code, value) => {
      const move = moveStateRef.current;
      if (code === "KeyW" || code === "ArrowUp") move.forward = value;
      else if (code === "KeyS" || code === "ArrowDown") move.backward = value;
      else if (code === "KeyA" || code === "ArrowLeft") move.left = value;
      else if (code === "KeyD" || code === "ArrowRight") move.right = value;
      else if (code === "Space") {
        move.up = value;
        // Sprint ramp start time: only set on the true false->true edge, not
        // on every auto-repeated keydown the browser fires while a key is
        // held — otherwise the ramp would restart from 0 every ~30ms and
        // never actually reach speed.
        if (value) {
          if (sprintHeldSinceMsRef.current == null) sprintHeldSinceMsRef.current = performance.now();
        } else {
          sprintHeldSinceMsRef.current = null;
        }
      } else if (code === "ShiftLeft" || code === "ShiftRight") move.down = value;
      else return false;
      return true;
    };
    const onKeyDown = (e) => {
      const mode = cameraModeRef.current;
      // Escape always leaves Walk/Fly for Orbit (FR7): while locked,
      // the browser consumes the first Escape to exit pointer lock;
      // the next Escape reaches here and switches modes, so Walk can
      // never be a dead end even when lock is unavailable. Mode
      // switching must never depend on lock success/exit events.
      if (e.key === "Escape" && (mode === "walk" || mode === "fly")) {
        setCameraModeRef.current?.("orbit");
        return;
      }
      if ((mode !== "walk" && mode !== "fly") || !pointerLockedRef.current) return;
      if (isTypingTarget(document.activeElement)) return;
      if (setMoveKey(e.code, true)) {
        e.preventDefault();
        // Capture phase + stopPropagation: movement keys must win outright
        // over any other page-level shortcut while Walk/Fly is active and
        // locked — e.g. the 2D plan's own arrow-key selection-nudge handler,
        // which otherwise sits on the same window/keydown and would
        // otherwise get a look at (and could consume) the same event first.
        e.stopPropagation();
      }
    };
    const onKeyUp = (e) => {
      // Always clears moveState (never gated on mode/lock) so a key that was
      // held while switching away from Walk/Fly can't leave it stuck
      // "pressed" if the mode is re-entered later. Only claims the event
      // (stopPropagation) when Walk/Fly is what actually would have consumed
      // it, so an arrow-key release in Orbit/2D never gets swallowed.
      const claimed = setMoveKey(e.code, false);
      const mode = cameraModeRef.current;
      if (claimed && (mode === "walk" || mode === "fly")) e.stopPropagation();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);

    threeScene.add(new THREE.HemisphereLight(0xbdd5f2, 0x8a7f6a, 0.5));

    const sun = new THREE.DirectionalLight(0xfff1dc, 2.4);
    sun.position.set(500, 700, 350);
    sun.castShadow = true;
    sun.shadow.mapSize.set(tier.shadowSize, tier.shadowSize);
    sun.shadow.camera.near = 10;
    sun.shadow.camera.far = 3000;
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 1.5;
    threeScene.add(sun);
    threeScene.add(sun.target);
    sunRef.current = sun;

    materialCacheRef.current = new Map();
    modelCacheRef.current = createFurnitureModelCache({ onChange: () => setModelEpoch((n) => n + 1) });

    // ---- ViewCube gizmo: its own tiny scene, rendered into a scissored
    // corner of this SAME renderer every frame (see animate() below) ----
    const gizmoScene = new THREE.Scene();
    gizmoScene.background = new THREE.Color(0x0f172a); // slate-900, matches the button cluster's dark chrome
    const gizmoHitObjects = [];

    const makeGizmoLabelSprite = (text) => {
      const size = 64;
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "rgba(30, 41, 59, 0.95)"; // slate-800
      ctx.beginPath();
      ctx.arc(size / 2, size / 2, size / 2 - 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#e2e8f0"; // slate-200
      ctx.font = "600 30px system-ui, -apple-system, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(text, size / 2, size / 2 + 1);
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      return new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, depthTest: false, depthWrite: false }));
    };

    const cubeGeometry = new THREE.BoxGeometry(1, 1, 1);
    const cubeMaterial = new THREE.MeshBasicMaterial({ color: 0x334155 }); // slate-700
    const cubeMesh = new THREE.Mesh(cubeGeometry, cubeMaterial);
    // Which face was hit is resolved from the raycast's own face normal at
    // click time (buildGizmoActionFromHit below) — one mesh, six faces,
    // rather than six separately-tagged meshes.
    cubeMesh.userData.gizmoAction = { type: "cube" };
    gizmoScene.add(cubeMesh);
    gizmoHitObjects.push(cubeMesh);

    const cubeEdges = new THREE.LineSegments(
      new THREE.EdgesGeometry(cubeGeometry),
      new THREE.LineBasicMaterial({ color: 0x94a3b8 }), // slate-400
    );
    gizmoScene.add(cubeEdges);

    // Compass ring: fixed in the gizmo's own world space (NOT screen space),
    // same as a real ViewCube — as the gizmo camera orbits to track the main
    // camera's facing, different letters rotate into view, exactly like
    // standing in the model and watching which compass direction faces you.
    const COMPASS_RING_RADIUS = 1.55;
    for (const [direction, azimuth] of Object.entries(COMPASS_AZIMUTH)) {
      const sprite = makeGizmoLabelSprite(direction);
      sprite.scale.set(0.5, 0.5, 1);
      sprite.position.set(Math.sin(azimuth) * COMPASS_RING_RADIUS, 0, Math.cos(azimuth) * COMPASS_RING_RADIUS);
      sprite.userData.gizmoAction = { type: "compass", direction };
      gizmoScene.add(sprite);
      gizmoHitObjects.push(sprite);
    }

    gizmoScene.add(new THREE.AmbientLight(0xffffff, 1));

    gizmoSceneRef.current = gizmoScene;
    gizmoHitObjectsRef.current = gizmoHitObjects;

    const gizmoCamera = new THREE.OrthographicCamera(-1.9, 1.9, 1.9, -1.9, 0.1, 20);
    gizmoCameraRef.current = gizmoCamera;

    const gizmoRaycaster = new THREE.Raycaster();
    const gizmoNdc = new THREE.Vector2();
    // Reused every call — renderer.getSize() returns "logical pixels" (its
    // own documented term for CSS pixels, independent of pixel ratio), the
    // SAME unit setViewport/setScissor take (they multiply by pixelRatio
    // internally). Reading size from the renderer itself, rather than a
    // second value tracked in a ref alongside it, means there is only ever
    // one number for "how big is this canvas" to go stale.
    const rendererSizeVec = new THREE.Vector2();

    /**
     * The canvas sub-rectangle currently on screen (FR7), in canvas
     * CSS px with y from the BOTTOM (three convention), or the full
     * canvas when the rect is degenerate/offscreen — picking and the
     * gizmo must agree with the strip the animate loop renders into.
     */
    const currentVisibleRect = () => {
      const vis = visibleRectFrom(
        renderer.domElement.getBoundingClientRect(),
        window.innerWidth,
        window.innerHeight,
      );
      if (vis && !vis.offscreen) return vis;
      renderer.getSize(rendererSizeVec);
      const w = rendererSizeVec.x;
      const h = rendererSizeVec.y;
      return { x: 0, y: 0, w, h, fullW: w, fullH: h };
    };

    /** Screen-space (canvas-relative CSS px) box the gizmo currently renders into, or null before the first resize. */
    const gizmoScreenRect = () => {
      const vis = currentVisibleRect();
      if (!(vis.w > 0) || !(vis.h > 0)) return null;
      const topFromCanvasTop = vis.fullH - vis.y - vis.h;
      return {
        left: vis.x + vis.w - VIEWCUBE_SIZE_PX - VIEWCUBE_MARGIN_PX,
        top: topFromCanvasTop + VIEWCUBE_MARGIN_PX,
        size: VIEWCUBE_SIZE_PX,
      };
    };

    /**
     * Resolves a pointer event to a gizmo action, or null if the event
     * didn't land inside the gizmo's on-screen box at all (the caller should
     * then fall through to normal entity-pick/orbit handling). A hit inside
     * the box with nothing under the cursor (its dark background) resolves
     * to `{ action: null }` — truthy, so the caller still claims the event
     * instead of letting it orbit the model behind the widget, but there's
     * nothing to actually do on release.
     */
    const hitTestGizmo = (e) => {
      if (cameraModeRef.current !== "orbit" && cameraModeRef.current !== "dollhouse") return null;
      const rect = gizmoScreenRect();
      if (!rect) return null;
      const canvasRect = renderer.domElement.getBoundingClientRect();
      const px = e.clientX - canvasRect.left;
      const py = e.clientY - canvasRect.top;
      if (px < rect.left || px > rect.left + rect.size || py < rect.top || py > rect.top + rect.size) return null;
      gizmoNdc.set(((px - rect.left) / rect.size) * 2 - 1, -((py - rect.top) / rect.size) * 2 + 1);
      gizmoRaycaster.setFromCamera(gizmoNdc, gizmoCamera);
      const hits = gizmoRaycaster.intersectObjects(gizmoHitObjectsRef.current, false);
      if (hits.length === 0) return { action: null };
      const hit = hits[0];
      const tag = hit.object.userData.gizmoAction;
      if (tag?.type === "cube") {
        const normal = hit.face.normal.clone().transformDirection(hit.object.matrixWorld).round();
        return { action: { type: "face", normal } };
      }
      return { action: tag ?? null };
    };

    /** Applies a resolved gizmo action (a clean click, not a drag) to the main camera. */
    const applyGizmoAction = (action) => {
      if (!action) return;
      const target = controls.target;
      // FR12 (FR11 verdict P2-2): a ViewCube snap is explicit user
      // camera positioning that never fires OrbitControls' 'start'
      // — mark it touched so the entry reframe cannot overwrite
      // the snapped pose on a later hide/show.
      if (action.type === "compass") {
        if (snapToCompassDirection(camera, controls, target, action.direction)) {
          cameraTouchedRef.current = true;
        }
      } else if (action.type === "face") {
        if (snapToFaceNormal(camera, controls, target, action.normal)) {
          cameraTouchedRef.current = true;
        }
      }
    };

    // Pin the size popup above the selection: project its world anchor to
    // pane pixels every frame and move the element directly — orbiting must
    // not re-render React.
    const anchorVec = new THREE.Vector3();
    const placePopup = () => {
      const el = popupRef.current;
      if (!el) return;
      const anchor = popupAnchorRef.current;
      const w = mount.clientWidth;
      const h = mount.clientHeight;
      if (!anchor || !(w > 0) || !(h > 0)) {
        el.style.visibility = "hidden";
        return;
      }
      anchorVec.set(anchor.x, anchor.y, anchor.z).project(camera);
      const onScreen = anchorVec.z < 1 && Math.abs(anchorVec.x) <= 1 && Math.abs(anchorVec.y) <= 1;
      el.style.visibility = onScreen ? "visible" : "hidden";
      // NDC maps to the VISIBLE strip (FR7): the camera aspect and
      // viewport track the on-screen sub-rectangle, so pane pixels
      // are strip-relative, offset by the strip's canvas position.
      const vis = currentVisibleRect();
      const px = vis.x + ((anchorVec.x + 1) / 2) * vis.w;
      const py = vis.fullH - vis.y - vis.h + ((1 - anchorVec.y) / 2) * vis.h;
      el.style.transform = `translate(${px}px, ${py}px) translate(-50%, -100%)`;
    };

    // Fix round 1 (PR #850, verdict P1), extended in fix round 2 with
    // scene-ready gating (re-review finding A): one-shot visibility
    // generation for the "first frame rendered" signal. Armed by the
    // ResizeObserver below when the pane becomes visible; fired from the
    // animate loop right after a real renderer.render() — never on a
    // timer, and a stale generation (hidden again before any frame
    // rendered) can never clear a later switch's overlay. Fix round 2:
    // the signal additionally waits for the scene for the CURRENT
    // design/modelEpoch to have committed (noteBuildRequested /
    // noteBuildCommitted in the rebuild effect below), so a render of an
    // older/empty scene stays silent. Shared with the rebuild effect via
    // firstFrameSignalRef (one signal per mount).
    const firstFrameSignal = firstFrameSignalRef.current;

    const lastTarget = { x: NaN, z: NaN };
    lastFrameTimeRef.current = performance.now();
    let raf = 0;
    const animate = () => {
      raf = requestAnimationFrame(animate);
      const now = performance.now();
      // Clamp delta: a backgrounded tab (or a debugger pause) resuming after
      // seconds away must not fling the camera through the model in one step.
      const delta = Math.min((now - lastFrameTimeRef.current) / 1000, 0.1);
      lastFrameTimeRef.current = now;

      // D2 fix round, Gate 5 (D1 reopen, trace-warranted): both panes stay
      // mounted in every view mode (DesignerCanvasArea toggles CSS
      // visibility), so this loop ran even while the 3D pane was hidden —
      // a hidden (display:none) pane reports a 0x0 mount. A post-D2
      // CDP profile of the rapid-10 pinch freeze put 90.3% of main-thread
      // samples under this loop (three.js software-WebGL render every
      // frame, SwiftShader), while the 2D work it was competing with was
      // in the noise — input coalescing alone cannot clear a freeze whose
      // cost is a loop that runs regardless of input. Skip the render
      // while hidden; the rAF chain stays alive, so the first frame after
      // the pane reappears renders immediately, with camera/controls
      // state untouched (damping simply resumes — delta is clamped).
      // This is the D1 teardown/visibility slice the D0 verdict left
      // reopenable "if actual post-D2 trace warrants it" — this trace does.
      if (mount.clientWidth === 0 || mount.clientHeight === 0) return;

      // Fix round 7 (FR6 live recheck defect 1): the canvas can be
      // TALLER than the window — on current main the designer layout
      // row takes the tallest child's height (~2950px in process
      // mode), so only the top strip of the canvas is on screen and a
      // plant framed at canvas center sits below the fold (sky-only
      // entry frame on the FCCU plot plan; Maplewood's shorter
      // home-mode palette fit the window, so it framed fine). Render
      // into the canvas's VISIBLE sub-rectangle and keep the camera
      // aspect synced to it, so framing, picking, and the gizmo all
      // agree with what the user can actually see. A degenerate rect
      // (no layout size yet) falls back to the full canvas; a canvas
      // scrolled fully off-screen skips the render like a hidden pane
      // (before the paint gate, so the skip is never consumed).
      const visRect = visibleRectFrom(
        renderer.domElement.getBoundingClientRect(),
        window.innerWidth,
        window.innerHeight,
      );
      if (visRect?.offscreen) return;
      const vis = visRect || {
        x: 0,
        y: 0,
        w: mount.clientWidth,
        h: mount.clientHeight,
        fullW: mount.clientWidth,
        fullH: mount.clientHeight,
      };
      const visAspect = vis.w / vis.h;
      if (Math.abs(camera.aspect - visAspect) > 1e-6) {
        camera.aspect = visAspect;
        camera.updateProjectionMatrix();
      }

      // Fix round 3 (PR #850, live-check defect 2026-12-12): paint gate.
      // The first animation frame after the pane becomes visible must
      // not render: animation callbacks run BEFORE the frame's paint, so
      // rendering here (first full-size render = seconds of shader
      // compiles/uploads) blocked the very paint that would have shown
      // the loading overlay, and the first-frame signal then removed it
      // unseen. Skipping this one frame lets it reach its paint step
      // with the overlay in the DOM — a paint opportunity, not proof a
      // paint reached the screen (see paintYield.js); rendering resumes
      // next frame. The gate sits AFTER the hidden-pane
      // return above, so frames skipped while hidden never consume the
      // paint skip (#851 composition: keep this ordering).
      if (!firstFrameSignal.noteAnimationFrame()) return;

      const mode = cameraModeRef.current;
      if (mode === "walk" || mode === "fly") {
        if (pointerLockedRef.current) {
          // Space-bar sprint: ramps 1x -> SPRINT_MAX_MULTIPLIER over
          // SPRINT_RAMP_SECONDS of continuous hold, in both Walk and Fly —
          // Space's other role (ascend in Fly; a no-op in Walk, which zeroes
          // vertical velocity outright) is unaffected, so holding Space in
          // Fly both lifts you and sprints your horizontal motion.
          const heldForSeconds = sprintHeldSinceMsRef.current != null
            ? (now - sprintHeldSinceMsRef.current) / 1000
            : 0;
          const speedMultiplier = sprintMultiplier(heldForSeconds);
          const step = computeFlyStep(flyVelocityRef.current, moveStateRef.current, delta, {
            speed: (mode === "fly" ? FLY_SPEED_IN_PER_S : WALK_SPEED_IN_PER_S) * speedMultiplier,
            verticalLock: mode === "walk",
          });
          flyVelocityRef.current = step.velocity;
          pointerLockControls.moveForward(step.forwardDistance);
          pointerLockControls.moveRight(step.rightDistance);
          if (mode === "walk") camera.position.y = WALK_EYE_HEIGHT_IN;
          else camera.position.y += step.upDistance;
          // FR12 (FR11 verdict P2-2): first-person movement is user
          // camera positioning — a pending entry obligation must
          // not re-pose a camera the user has walked somewhere.
          if (step.forwardDistance !== 0 || step.rightDistance !== 0 || step.upDistance !== 0) {
            cameraTouchedRef.current = true;
          }
        }
      } else {
        controls.update();
      }
      // Render into the visible strip only (FR7): viewport + scissor
      // confine the frame to the on-screen sub-rectangle, so the
      // framed model lands where the user is looking even when the
      // canvas extends past the window. Full-canvas when the whole
      // canvas is visible (vis == full), which keeps the common case
      // byte-identical to the pre-FR7 render.
      const stripActive = vis.w < vis.fullW || vis.h < vis.fullH;
      if (stripActive) {
        renderer.setScissorTest(true);
        renderer.setScissor(vis.x, vis.y, vis.w, vis.h);
        renderer.setViewport(vis.x, vis.y, vis.w, vis.h);
      }
      renderer.render(threeScene, camera);
      // Fix round 1 (PR #850, verdict P1), gated on scene readiness in
      // fix round 2 (re-review finding A): the overlay clears from THIS
      // render — a real frame reached the canvas after the pane became
      // visible — not from elapsed frame opportunities, and only when the
      // rendered frame shows the scene for the CURRENT design/modelEpoch:
      // the signal stays silent while a rebuild is pending or has failed,
      // so an older/empty scene can never clear a later switch. The
      // one-shot generation makes the signal fire at most once per
      // visibility.
      firstFrameSignal.noteFrameRendered(() => onFirstFrameRenderedRef.current?.());
      // ViewCube gizmo, Orbit/Dollhouse only — Walk/Fly have no on-screen
      // widget to click while the pointer is locked. Scissored into a corner
      // of the SAME renderer/canvas rather than a second WebGL context; the
      // gizmo camera mirrors the main camera's VIEWING DIRECTION (not its
      // position) from a fixed distance, so the cube shows current facing.
      renderer.getSize(rendererSizeVec);
      const mw = rendererSizeVec.x;
      const mh = rendererSizeVec.y;
      if ((mode === "orbit" || mode === "dollhouse") && mw > 0 && mh > 0) {
        const gizmoCamera = gizmoCameraRef.current;
        const gizmoScene = gizmoSceneRef.current;
        if (gizmoCamera && gizmoScene) {
          const dir = camera.position.clone().sub(controls.target).normalize();
          gizmoCamera.position.copy(dir.multiplyScalar(VIEWCUBE_CAMERA_DISTANCE));
          gizmoCamera.up.copy(camera.up);
          gizmoCamera.lookAt(0, 0, 0);
          // Gizmo sits in the VISIBLE strip's top-right (FR7), which
          // is the canvas top-right when the whole canvas is visible.
          const vx = vis.x + vis.w - VIEWCUBE_SIZE_PX - VIEWCUBE_MARGIN_PX;
          const vy = vis.y + vis.h - VIEWCUBE_SIZE_PX - VIEWCUBE_MARGIN_PX; // Three.js viewport/scissor Y is measured from the BOTTOM
          renderer.setScissorTest(true);
          renderer.setScissor(vx, vy, VIEWCUBE_SIZE_PX, VIEWCUBE_SIZE_PX);
          renderer.setViewport(vx, vy, VIEWCUBE_SIZE_PX, VIEWCUBE_SIZE_PX);
          renderer.render(gizmoScene, gizmoCamera); // autoClear wipes color+depth within the scissor rect only
          renderer.setScissorTest(false);
          renderer.setViewport(0, 0, mw, mh);
        } else if (stripActive) {
          renderer.setScissorTest(false);
          renderer.setViewport(0, 0, mw, mh);
        }
      } else if (stripActive) {
        renderer.setScissorTest(false);
        renderer.setViewport(0, 0, mw, mh);
      }
      placePopup();
      // Report the orbit target only when it actually moves (not every frame).
      const t = controls.target;
      if (onFloorCenterChangeRef.current && (t.x !== lastTarget.x || t.z !== lastTarget.z)) {
        lastTarget.x = t.x;
        lastTarget.z = t.z;
        onFloorCenterChangeRef.current({ x: t.x, y: t.z });
      }
    };
    animate();

    // ---- P1-B: pick / drag from the 3D view ----
    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    const planeHit = new THREE.Vector3();
    const castFrom = (e) => {
      const r = renderer.domElement.getBoundingClientRect();
      if (!(r.width > 0) || !(r.height > 0)) return false;
      // Strip-relative NDC (FR7): the render viewport is the canvas's
      // visible sub-rectangle, so pointer pixels map through it, not
      // the full canvas — otherwise picks land offset by the strip.
      const vis = currentVisibleRect();
      const px = e.clientX - r.left - vis.x;
      const py = e.clientY - r.top - (vis.fullH - vis.y - vis.h);
      ndc.set((px / vis.w) * 2 - 1, -(py / vis.h) * 2 + 1);
      camera.updateMatrixWorld(); // see pickAt: never trust last frame's matrices
      raycaster.setFromCamera(ndc, camera);
      return true;
    };
    /** Nearest hit in the content group, with the entity tag of its tagged ancestor (or null). */
    const pickAt = (e) => {
      const group = contentGroupRef.current;
      if (!group || !castFrom(e)) return null;
      // Rebuilds (and the first-build camera placement) land in a timeout,
      // not a frame: a click before the next render would otherwise raycast
      // against stale world matrices and miss everything.
      group.updateMatrixWorld();
      const [hit] = raycaster.intersectObject(group, true);
      if (!hit) return null;
      let obj = hit.object;
      while (obj && obj !== group && !obj.userData?.entityKind) obj = obj.parent;
      const tag = obj && obj !== group ? obj.userData : null;
      return { tag, point: hit.point };
    };
    const sameEntity = (p, q) => !!p && !!q && p.kind === q.kind && p.id === q.id;

    let pressAt = null; // { x, y } of the primary-button press, for click detection

    // Capture phase on the mount element: runs before OrbitControls' own
    // listener on the canvas, so an entity drag can claim the gesture
    // (stopPropagation) before the camera starts orbiting.
    const onPointerDown = (e) => {
      // Hidden pane: the ResizeObserver is asynchronous, so a late
      // event can arrive after a hide was processed. In-flight drags
      // were already ended by endActiveDragsOnHide, so returning
      // loses no cleanup — and no gesture (or pointer-lock request)
      // may start on a hidden pane.
      if (!paneVisibleRef.current) return;
      // Walk/Fly are navigation-only: no entity picking or dragging while
      // first-person controls are active. A click either requests pointer
      // lock (mouse-look starts) or, if already locked, does nothing — the
      // pointer is hidden and pinned to the pane center, so a "click" no
      // longer corresponds to a screen position a raycast should trust.
      if (cameraModeRef.current === "walk" || cameraModeRef.current === "fly") {
        if (!pointerLockedRef.current && e.button === 0) requestLock();
        // Never let a first-person press reach OrbitControls: it is
        // disabled in these modes, and claiming the event here keeps
        // its pointer-capture path out of the gesture entirely.
        e.stopPropagation();
        return;
      }
      // ViewCube gizmo claims any press inside its on-screen box before
      // entity-pick/orbit ever sees it — including a miss on its background,
      // so a click meant for the widget can never fall through and orbit the
      // model underneath it.
      if (e.button === 0) {
        const gizmoHit = hitTestGizmo(e);
        if (gizmoHit) {
          gizmoDragRef.current = { x: e.clientX, y: e.clientY, moved: false, action: gizmoHit.action };
          controls.enabled = false;
          try {
            mount.setPointerCapture(e.pointerId);
          } catch {
            // capture is a nicety; never fatal
          }
          e.stopPropagation();
          return;
        }
      }
      if (e.button !== 0 || !dispatchRef.current) return;
      pressAt = { x: e.clientX, y: e.clientY };
      const picked = pickAt(e);
      const target = selectionFromPick(picked?.tag);
      if (!sameEntity(target, selectionRef.current)) return; // not the selection: let it orbit
      const state = beginDrag3D(target, designRef.current, planPointFromWorld(picked.point));
      if (!state) return;
      // Drag on the horizontal plane at the grab height, so the entity
      // tracks the cursor exactly instead of the floor point far behind it.
      const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -picked.point.y);
      dragRef.current = { state, plane, pointerId: e.pointerId };
      controls.enabled = false;
      try {
        mount.setPointerCapture(e.pointerId);
      } catch {
        // capture is a nicety (drag continues outside the pane); never fatal
      }
      e.stopPropagation();
    };
    const onPointerMove = (e) => {
      if (!paneVisibleRef.current) return;
      if (cameraModeRef.current === "walk" || cameraModeRef.current === "fly") return;
      if (gizmoDragRef.current) {
        const gd = gizmoDragRef.current;
        const dx = e.clientX - gd.x;
        const dy = e.clientY - gd.y;
        // A small dead zone before a press counts as a drag rather than a
        // click — a real click always jitters a pixel or two.
        if (!gd.moved && Math.hypot(dx, dy) > 3) gd.moved = true;
        if (gd.moved) {
          orbitCameraByDrag(camera, controls, controls.target, dx, dy);
          // FR12 (FR11 verdict P2-2): orbiting via the ViewCube is
          // user camera positioning with no OrbitControls 'start'.
          cameraTouchedRef.current = true;
          gd.x = e.clientX;
          gd.y = e.clientY;
        }
        return;
      }
      if (dragRef.current) {
        if (!castFrom(e) || !raycaster.ray.intersectPlane(dragRef.current.plane, planeHit)) return;
        const step = dragStep3D(dragRef.current.state, designRef.current, planPointFromWorld(planeHit));
        dragRef.current.state = step.drag;
        if (step.action) dispatchRef.current?.(step.action);
        return;
      }
      if (e.buttons !== 0 || !dispatchRef.current) return;
      // Hover affordance: "move" over the draggable selection, "pointer"
      // over anything selectable (a selected pipe included — it is
      // selectable but not draggable), default (orbit) elsewhere.
      const target = selectionFromPick(pickAt(e)?.tag);
      mount.style.cursor = hoverCursorForPick(target, selectionRef.current);
    };
    const endEntityDrag = (e) => {
      if (!dragRef.current) return false;
      try {
        mount.releasePointerCapture(dragRef.current.pointerId);
      } catch {
        // already released (or never captured); nothing to undo
      }
      dragRef.current = null;
      // Restore through the helper, never a bare true: a drag ending
      // after a hide or mode change must not re-enable controls the
      // helper says stay inert (FR5 verdict advisory).
      controls.enabled = orbitControlsEnabledFor(cameraModeRef.current, paneVisibleRef.current);
      e.stopPropagation();
      return true;
    };
    const onPointerUp = (e) => {
      if (!paneVisibleRef.current) return;
      if (cameraModeRef.current === "walk" || cameraModeRef.current === "fly") return;
      if (gizmoDragRef.current) {
        const gd = gizmoDragRef.current;
        gizmoDragRef.current = null;
        try {
          mount.releasePointerCapture(e.pointerId);
        } catch {
          // already released (or never captured); nothing to undo
        }
        controls.enabled = orbitControlsEnabledFor(cameraModeRef.current, paneVisibleRef.current);
        if (!gd.moved) applyGizmoAction(gd.action);
        e.stopPropagation();
        return;
      }
      const press = pressAt;
      pressAt = null;
      if (endEntityDrag(e)) return;
      if (e.button !== 0 || !dispatchRef.current) return;
      if (!isClickGesture(press, { x: e.clientX, y: e.clientY })) return; // it was an orbit
      const target = selectionFromPick(pickAt(e)?.tag);
      if (target) {
        if (!sameEntity(target, selectionRef.current)) dispatchRef.current({ type: "SELECT", selection: target });
      } else if (selectionRef.current) {
        dispatchRef.current({ type: "CLEAR_SELECTION" });
      }
    };
    const onPointerCancel = (e) => {
      if (!paneVisibleRef.current) return;
      pressAt = null;
      if (gizmoDragRef.current) {
        gizmoDragRef.current = null;
        controls.enabled = orbitControlsEnabledFor(cameraModeRef.current, paneVisibleRef.current);
      }
      endEntityDrag(e);
    };
    mount.addEventListener("pointerdown", onPointerDown, true);
    mount.addEventListener("pointermove", onPointerMove);
    mount.addEventListener("pointerup", onPointerUp, true);
    mount.addEventListener("pointercancel", onPointerCancel, true);
    // FR12 (FR11 verdict P2-2): pointer-lock mouse-look rotates the
    // camera inside PointerLockControls, invisible to the
    // OrbitControls 'start' provenance. Any mouse movement while
    // locked is the user aiming the camera — mark it touched so a
    // pending entry obligation never re-poses over their aim.
    const onLockedMouseMove = () => {
      if (pointerLockedRef.current) cameraTouchedRef.current = true;
    };
    renderer.domElement.ownerDocument.addEventListener("mousemove", onLockedMouseMove);

    // A ResizeObserver, not a window resize listener: toggling this pane's
    // CSS visibility (2D-only <-> split <-> 3D-only) and dragging the split
    // divider both change this element's size without the window itself
    // resizing, and a window-only listener would miss both.
    let wasHidden = true; // the pane may start hidden (2D-only on mount)
    // End any in-flight entity/gizmo drag without throwing: a hide
    // mid-gesture (escape to 2D during a build) must not leave a drag
    // armed or a pointer captured on a display:none element.
    const endActiveDragsOnHide = () => {
      pressAt = null;
      if (dragRef.current) {
        try {
          mount.releasePointerCapture(dragRef.current.pointerId);
        } catch {
          // already released (or never captured); nothing to undo
        }
        dragRef.current = null;
      }
      gizmoDragRef.current = null;
    };
    const applySize = (w, h) => {
      if (!(w > 0) || !(h > 0)) {
        wasHidden = true; // a hidden (display:none) pane reports 0x0 — skip, don't corrupt the camera
        paneVisibleRef.current = false;
        // Inert while hidden: a late pointer event must never reach
        // OrbitControls' unguarded setPointerCapture with a pointer
        // the hide already cancelled (the escape-mid-build
        // InvalidStateErrors). Drags end here, not on some later
        // pointerup that may never arrive.
        endActiveDragsOnHide();
        // A hide ends any pointer-lock session (FR8 fence): the
        // standing intent is invalidated so an acquisition still
        // in flight is released when it lands, not accepted into
        // a hidden pane (FR9: the outstanding native request
        // itself is not cancelled — it reconciles on settlement,
        // and hiding never waits on it); a lock already held is
        // released now rather than left to whatever the browser
        // does with a display:none element. The unlock event
        // resets input state.
        wantedLockGenRef.current = null;
        // Release by document ownership, not isLocked: a
        // resolve-judged acquisition (FR9) sets accepted before
        // the change event that flips isLocked, so isLocked can
        // read false while the canvas genuinely holds the lock.
        if (renderer.domElement.ownerDocument.pointerLockElement === renderer.domElement) releaseLock();
        controls.enabled = false;
        // Fix round 1 (PR #850, verdict P1): a hide discards any pending
        // first-frame generation, so a stale callback can never clear a
        // later switch's overlay.
        firstFrameSignal.noteBecameHidden();
        return;
      }
      paneVisibleRef.current = true;
      // FR11: setSize BEFORE measuring. Real three writes the
      // canvas CSS size synchronously, so the rect measured after
      // setSize is the pane the user actually sees. Measuring first
      // read the stale pre-show canvas (the 800x600 fallback the
      // hidden pane was created at), fitted distance at that wrong
      // aspect, then consumed wasHidden — the animate loop synced
      // aspect afterwards but never refit distance, leaving the
      // unit cropped out on first entry (Jason's 2026-12-13 fail).
      renderer.setSize(w, h);
      // Aspect tracks the VISIBLE strip (FR7), matching the animate
      // loop's per-frame sync: framing fits what the user can see.
      const vis = visibleRectFrom(
        renderer.domElement.getBoundingClientRect(),
        window.innerWidth,
        window.innerHeight,
      );
      camera.aspect = vis && !vis.offscreen ? vis.w / vis.h : w / h;
      camera.updateProjectionMatrix();
      if (wasHidden) {
        controls.enabled = orbitControlsEnabledFor(cameraModeRef.current, true);
        const entryMode = cameraModeRef.current;
        const entryBuilt = builtRef.current;
        if (entryBuilt?.floor && framedForKeyRef.current !== UNFRAMED) {
          const staleFraming =
            framedWhileHiddenRef.current || boundsMovedSince(framedBoundsRef.current, entryBuilt);
          if (entryMode === "orbit" || entryMode === "dollhouse") {
            if (staleFraming && !cameraTouchedRef.current) {
              // Entry reframe (FR11): the framing landed hidden at
              // the fallback aspect, or same-identity edits moved
              // the bounds since framing, and the user has not
              // moved the camera since. Frame the CURRENT bounds
              // at the true visible aspect so the whole design is
              // in the frustum on first paint. A touched camera
              // falls through to the FR7 distance-only refit.
              const framedEntry =
                entryMode === "dollhouse"
                  ? frameDollhouseOnModel(camera, controls, entryBuilt)
                  : frameCameraOnModel(camera, controls, entryBuilt);
              if (framedEntry) recordFraming(entryBuilt);
            }
          } else if (framedWhileHiddenRef.current) {
            // Walk/Fly pose was applied while hidden — the user
            // never saw or moved in it (controls are inert hidden,
            // pointer lock releases on hide). Re-pose on current
            // bounds so Walk starts facing the unit (FR11).
            const pose = walkStartPose(entryBuilt, {
              heightIn: entryMode === "fly" ? FLY_START_HEIGHT_IN : WALK_EYE_HEIGHT_IN,
            });
            if (pose) {
              camera.position.set(pose.position.x, pose.position.y, pose.position.z);
              camera.lookAt(pose.lookAt.x, pose.lookAt.y, pose.lookAt.z);
              recordFraming(entryBuilt);
            }
          }
          // FR12 (FR11 verdict P2-1): everything above judged the
          // PREVIOUS committed build. If a same-identity rebuild is
          // still unresolved (the user edited in 2D and switched
          // before it committed), the entry obligation is not
          // discharged by framing stale bounds — carry it to the
          // build commit, which resolves it against the current
          // bounds before the first-frame signal. Generation-bound:
          // a superseded build never resolves it, the surviving
          // build does. A touched camera records no obligation.
          // FR13: "unresolved" includes a build that already FAILED
          // (state "failed") — its recovery commit is still owed
          // the entry framing, so the show records the obligation
          // against the failed generation and the Retry (or a
          // superseding build) discharges it.
          const unresolvedBuild = pendingBuildRef.current;
          if (
            unresolvedBuild &&
            unresolvedBuild.autoFitKey === framedForKeyRef.current &&
            !cameraTouchedRef.current
          ) {
            pendingEntryFramingRef.current = {
              generation: unresolvedBuild.generation,
              autoFitKey: unresolvedBuild.autoFitKey,
              staleAtShow: staleFraming,
            };
          }
        }
        // Framing may have landed while hidden, fitted to the
        // full-canvas aspect. If the visible aspect differs
        // materially, refit the camera DISTANCE along its current
        // view direction (target and direction untouched) so the
        // framed model fits the strip now on screen (FR7). Orbit
        // modes only — Walk/Fly poses are eye-height spawns, not
        // fits. Runs only on the hidden->visible transition, never
        // on plain resizes, so it cannot fight a user's zoom.
        const mode = cameraModeRef.current;
        if (
          (mode === "orbit" || mode === "dollhouse") &&
          framedForKeyRef.current !== UNFRAMED &&
          framedAspectRef.current != null &&
          builtRef.current?.floor &&
          Math.abs(camera.aspect - framedAspectRef.current) / framedAspectRef.current > 0.05
        ) {
          const built = builtRef.current;
          const target = controls.target;
          const radius = boundsRadiusFromTarget(built, target);
          const dist = fitDistanceForRadius(radius, camera.fov, camera.aspect);
          const dir = camera.position.clone().sub(target).normalize();
          camera.position.copy(target).addScaledVector(dir, dist);
          camera.far = Math.max(24000, (dist + radius) * 4);
          camera.updateProjectionMatrix();
          controls.update();
          framedAspectRef.current = camera.aspect;
        }
        framedWhileHiddenRef.current = false;
        // This pane just became visible (2D -> 3D or 2D -> Split). Arm a
        // new one-shot generation; the animate loop fires it from the
        // first renderer.render() after this point. (The previous
        // implementation inferred "rendered" from two bare
        // requestAnimationFrame callbacks, which prove only that frame
        // opportunities elapsed — not that the scene reached the canvas.)
        wasHidden = false;
        firstFrameSignal.noteBecameVisible();
        // PR #851: a rebuild deferred while hidden is due now —
        // bump the sequence so the rebuild effect re-runs and
        // builds the latest design exactly once. Ordered after
        // noteBecameVisible above (the paint gate arms first; the
        // effect's noteBuildRequested then keeps the overlay up
        // until this build commits — never a stale-scene
        // dismissal). The entry obligation recorded earlier in
        // this block resolves at that commit (generation-bound,
        // the surviving build discharges it).
        if (deferredRebuildRef.current.noteBecameVisible()) {
          setShowBuildSeq((seq) => seq + 1);
        }
      }
    };
    const resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const { width: w, height: h } = entry.contentRect;
      applySize(w, h);
    });
    resizeObserver.observe(mount);

    return () => {
      cancelAnimationFrame(raf);
      resizeObserver.disconnect();
      mount.removeEventListener("pointerdown", onPointerDown, true);
      mount.removeEventListener("pointermove", onPointerMove);
      mount.removeEventListener("pointerup", onPointerUp, true);
      mount.removeEventListener("pointercancel", onPointerCancel, true);
      renderer.domElement.ownerDocument.removeEventListener("mousemove", onLockedMouseMove);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      pointerLockControls.removeEventListener("lock", onPointerLockChange);
      pointerLockControls.removeEventListener("unlock", onPointerLockChange);
      renderer.domElement.ownerDocument.removeEventListener("pointerlockerror", onPointerLockError);
      // Fence any request still in flight and release by actual
      // document ownership (FR9 advisory): isLocked can lag the
      // browser's state (a resolve-judged acquisition precedes
      // the change event that sets it), so judge
      // pointerLockElement directly. Clear every lock ref so no
      // stale accepted state survives the effect lifetime; a
      // late settlement finds the effect dead and touches no
      // state (onRequestResolved still releases a lock granted
      // to the detached canvas).
      lockEffectAliveRef.current = false;
      wantedLockGenRef.current = null;
      lockSlotRef.current = null;
      acceptedLockGenRef.current = null;
      pointerLockedRef.current = false;
      setPointerLocked(false);
      if (renderer.domElement.ownerDocument.pointerLockElement === renderer.domElement) releaseLock();
      pointerLockControls.dispose();
      pointerLockControlsRef.current = null;
      // recorder.stop() (below) triggers the same onstop handler that stops
      // the stream's tracks — but if the recorder never actually reached a
      // running state (construction/start failed after captureStream already
      // handed back a live stream), onstop never fires, so the tracks are
      // also stopped directly here as a fallback.
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
        mediaRecorderRef.current.stop();
      } else if (recordingStreamRef.current) {
        for (const track of recordingStreamRef.current.getTracks()) track.stop();
        recordingStreamRef.current = null;
      }
      if (rebuildTimerRef.current) clearTimeout(rebuildTimerRef.current);
      // Fix round 3: invalidate any in-flight async build — its next
      // staleness check aborts it instead of committing into a torn-down
      // scene.
      latestBuildGenerationRef.current += 1;
      controls.dispose();
      // ViewCube gizmo: dispose the cube's geometry/material, its edge lines,
      // and every compass sprite's canvas texture + material — nothing here
      // is shared with the material cache above, so it's all this scene's own.
      gizmoScene.traverse((obj) => {
        if (obj.isSprite) {
          obj.material.map?.dispose();
          obj.material.dispose();
        } else if (obj.isLineSegments || obj.isMesh) {
          obj.geometry?.dispose();
          obj.material?.dispose();
        }
      });
      gizmoSceneRef.current = null;
      gizmoCameraRef.current = null;
      gizmoHitObjectsRef.current = [];
      gizmoDragRef.current = null;
      contentGroupRef.current = swapContentGroup(threeScene, contentGroupRef.current, null);
      // The swap released every tag sprite's cache reference; reap the now-
      // unreferenced entries so module-scoped GPU resources don't outlive the
      // viewport.
      sweepTagSpriteCache();
      for (const m of materialCacheRef.current.values()) m.dispose();
      materialCacheRef.current.clear();
      modelCacheRef.current?.dispose();
      modelCacheRef.current = null;
      for (const { originalMaterial } of highlightedRef.current) {
        // The clone that stood in for the original is on the (now-disposed)
        // mesh; nothing further to release here besides the bookkeeping.
        void originalMaterial;
      }
      highlightedRef.current = [];
      registryRef.current = new Map();
      controls.removeEventListener("start", markCameraTouched);
      framedForKeyRef.current = UNFRAMED;
      framedAspectRef.current = null;
      framedWhileHiddenRef.current = false;
      framedBoundsRef.current = null;
      cameraTouchedRef.current = false;
      pendingBuildRef.current = null;
      pendingEntryFramingRef.current = null;
      requestLockRef.current = null;
      envRT?.dispose();
      pmrem?.dispose();
      releaseTextureCaches();
      renderer.dispose();
      const canvasEl = renderer.domElement;
      if (canvasEl?.parentNode === mount) mount.removeChild(canvasEl);
      rendererRef.current = null;
      sceneRef.current = null;
      cameraRef.current = null;
      controlsRef.current = null;
      sunRef.current = null;
    };
    // Intentionally empty deps: this effect must run exactly once per mount.
  }, []);

  // ---- rebuild: on design change, debounced ----
  useEffect(() => {
    if (rebuildTimerRef.current) clearTimeout(rebuildTimerRef.current);
    // Fix round 2 (verdict finding A): a build for this design/modelEpoch
    // is now pending — the first-frame signal must wait for it to commit
    // and render, never fire from the older/empty scene still on screen.
    // Requested on every effect run, even when the build is deferred
    // (#851): the gate tracks the request, not the commit.
    const requestedBuildGeneration = firstFrameSignalRef.current.noteBuildRequested();
    // The design identity THIS build is for, captured with the design
    // itself: the commit below frames only if the camera was not yet
    // framed for this identity (see framedForKeyRef).
    const buildAutoFitKey = autoFitKey;
    // FR12 (FR11 verdict P2-1): mirror the unresolved build so the
    // show transition can tell a same-identity rebuild is still
    // owed a commit and carry the entry obligation to it. FR13:
    // the marker carries a lifecycle state — "pending" here, and
    // "failed" after onError retains it (see below). Cleared only
    // when this generation commits; a newer request overwrites it
    // (the superseded build never commits).
    pendingBuildRef.current = {
      generation: requestedBuildGeneration,
      autoFitKey: buildAutoFitKey,
      state: "pending",
    };
    // Fix round 3: mirror the generation so the async build below can
    // detect that a newer request (or unmount) has superseded it.
    latestBuildGenerationRef.current = requestedBuildGeneration;
    // Named (not an anonymous timer callback) so the build-failure retry
    // can re-run it: retryBuildRef always holds the latest scheduled
    // build, i.e. the current design. Calling it directly clears any
    // pending debounce timer first, so a retry never double-builds.
    //
    // Fix round 3 (live-check defect 2026-12-12): the build is ASYNC. It
    // first yields for a browser paint opportunity — so the loading
    // overlay / busy button committed by the view switch can reach a
    // paint step before any synchronous heavy work starts — then yields
    // between construction categories so the overlay's spinner and
    // elapsed timer get chances to update during the build. The scene
    // group is built off-scene and swapped in only at the end, exactly
    // as before, so chunking changes nothing about the final render. A
    // build superseded mid-flight (newer design, or unmount) aborts at
    // its next yield; the commit below is guarded by the same staleness
    // check with no await between check and swap, so a stale build can
    // never overwrite a newer scene. Honesty bound: buildThreeScene and
    // each category loop below are still synchronous and unbounded —
    // chunking bounds the gaps BETWEEN categories, not the work inside
    // one, so live responsiveness is a measurement (Finding B), not
    // something the yields prove.
    //
    // Fix round 4 (FR3 verdict P2): disposal is owned by runOwnedBuild
    // (buildOwnership.js), not by the staleness exits. Every
    // unsuccessful exit — construction throw, stale abort, superseded
    // rejection, early return — disposes the partial group in a
    // finally; ownership transfers to the scene at the swap below, and
    // only then. Subgroups attach to the root BEFORE they are
    // populated, and the subgroup builders dispose their own partial
    // group on a throw, so no allocation escapes the record.
    const runBuildAsync = async (ownership, { scene, materialCache, isStale }) => {
      if (rebuildTimerRef.current) {
        clearTimeout(rebuildTimerRef.current);
        rebuildTimerRef.current = null;
      }

      // Paint opportunity before heavy work: buildThreeScene + mesh
      // construction can block the main thread for seconds on a big
      // design; the loading feedback committed by the click gets its
      // chance to paint first (a double rAF is an opportunity, not
      // proof a paint reached the screen — see paintYield.js).
      await waitForNextPaint();
      if (isStale()) return;

      // A buildThreeScene failure throws into runOwnedBuild's onError,
      // which applies the fix-round-2 contract: noteBuildFailed (the
      // first-frame gate stays closed, the overlay never claims
      // success) plus a visible error + Retry; the last good build
      // stays on screen.
      const built = buildThreeScene(design);

      const group = ownership.root;
      const registry = new Map();
      const register = (key, mesh) => {
        const list = registry.get(key);
        if (list) list.push(mesh);
        else registry.set(key, [mesh]);
      };

      const stdMaterial = ({ color, map = null, roughness = 0.85, transparent = false, opacity = 1, depthWrite = true }) => {
        const key = `${color}|${roughness}|${transparent}|${map ? "map" : ""}`;
        if (!materialCache.has(key)) {
          materialCache.set(
            key,
            new THREE.MeshStandardMaterial({
              color,
              map,
              roughness,
              metalness: 0,
              ...(transparent ? { transparent: true, opacity, depthWrite } : {}),
            }),
          );
        }
        return materialCache.get(key);
      };
      const shadowed = (mesh) => {
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        return mesh;
      };

      const tier = tierRef.current;
      const tierName = tierNameRef.current;

      // Fix round 3: yield between construction categories so the
      // loading overlay stays alive during the build; abort if a newer
      // build superseded this one while it was yielded. Returns false
      // when the build aborted. Disposal is NOT done here — fix round 4
      // moved it to runOwnedBuild's finally, which covers this abort
      // and every other unsuccessful exit exactly once.
      const continueUnlessStale = async () => {
        await yieldToMainThread();
        return !isStale();
      };

      // floor
      if (built.floor) {
        const fw = built.floor.maxX - built.floor.minX;
        const fd = built.floor.maxZ - built.floor.minZ;
        const floorMat = tier.textured
          ? stdMaterial({ color: "#ffffff", map: woodFloorTexture(fw / 96, fd / 96), roughness: 0.7 })
          : stdMaterial({ color: "#a98f66", roughness: 0.9 });
        // Shape in (x, -z) so the -90 degree turn lands it on the XZ plane;
        // deck footprints are holes so decks below the floor stay visible.
        const toShapePath = (r) => {
          const path = new THREE.Path();
          path.moveTo(r.minX, -r.minZ);
          path.lineTo(r.maxX, -r.minZ);
          path.lineTo(r.maxX, -r.maxZ);
          path.lineTo(r.minX, -r.maxZ);
          path.closePath();
          return path;
        };
        const floorShape = new THREE.Shape(toShapePath(built.floor).getPoints());
        for (const hole of built.floor.deckHoles || []) floorShape.holes.push(toShapePath(hole));
        const floorGeometry = new THREE.ShapeGeometry(floorShape);
        const floorMesh = new THREE.Mesh(floorGeometry, floorMat);
        // Fix round 4: attach before the UV fixup loop — a throw there
        // must still find the geometry under the owned root.
        group.add(floorMesh);
        const uv = floorGeometry.attributes.uv;
        const pos = floorGeometry.attributes.position;
        for (let i = 0; i < pos.count; i += 1) {
          uv.setXY(i, (pos.getX(i) - built.floor.minX) / fw, (-pos.getY(i) - built.floor.minZ) / fd);
        }
        uv.needsUpdate = true;
        floorMesh.rotation.x = -Math.PI / 2;
        floorMesh.position.set(0, -0.5, 0);
        floorMesh.receiveShadow = true;
      }

      if (!(await continueUnlessStale())) return;

      // decks: wood boards over joists or a concrete pad, top at the drop below the threshold
      for (const deck of built.decks || []) {
        const mesh = shadowed(
          new THREE.Mesh(
            new THREE.BoxGeometry(deck.maxX - deck.minX, deck.thicknessIn, deck.maxZ - deck.minZ),
            stdMaterial({ color: deck.color, roughness: 0.8 }),
          ),
        );
        mesh.position.set(
          (deck.minX + deck.maxX) / 2,
          deck.topYIn - deck.thicknessIn / 2,
          (deck.minZ + deck.maxZ) / 2,
        );
        group.add(mesh);
      }

      if (!(await continueUnlessStale())) return;

      // walls (+ window sills/headers)
      const wallMaterial = tier.textured
        ? stdMaterial({ color: "#ffffff", map: plasterTexture(3, 1.5), roughness: 0.95 })
        : stdMaterial({ color: "#ece8dc", roughness: 0.95 });
      const trimMaterial = stdMaterial({ color: "#d9d2c2", roughness: 0.9 });
      const glassMaterial = stdMaterial({
        color: "#bcd6e8", roughness: 0.1, transparent: true, opacity: 0.22, depthWrite: false,
      });
      for (const seg of built.walls) {
        const length = Math.hypot(seg.b.x - seg.a.x, seg.b.y - seg.a.y);
        if (length < 0.5) continue;
        const height = seg.y1In - seg.y0In;
        if (height < 0.5) continue;
        const mesh = shadowed(
          new THREE.Mesh(
            new THREE.BoxGeometry(length, height, seg.thicknessIn * IN),
            seg.kind === "wall" ? wallMaterial : trimMaterial,
          ),
        );
        const angle = Math.atan2(seg.b.y - seg.a.y, seg.b.x - seg.a.x);
        mesh.position.set((seg.a.x + seg.b.x) / 2, seg.y0In + height / 2, (seg.a.y + seg.b.y) / 2);
        mesh.rotation.y = -angle;
        group.add(mesh);
        // A window's sill/header belongs to the opening, not the wall: a
        // click on it should select (and a drag slide) the window.
        mesh.userData.entityKind = seg.openingId ? "opening" : "wall";
        mesh.userData.entityId = seg.openingId || seg.wallId;
        register(highlightRegistryKey("wall", seg.wallId), mesh);
        if (seg.openingId) register(highlightRegistryKey("opening", seg.openingId), mesh);
      }

      if (!(await continueUnlessStale())) return;

      // window glass
      for (const pane of built.glass || []) {
        const length = Math.hypot(pane.b.x - pane.a.x, pane.b.y - pane.a.y);
        if (length < 0.5) continue;
        const height = pane.y1In - pane.y0In;
        if (height < 0.5) continue;
        const mesh = new THREE.Mesh(new THREE.PlaneGeometry(length, height), glassMaterial);
        const angle = Math.atan2(pane.b.y - pane.a.y, pane.b.x - pane.a.x);
        mesh.position.set((pane.a.x + pane.b.x) / 2, pane.y0In + height / 2, (pane.a.y + pane.b.y) / 2);
        mesh.rotation.y = -angle;
        group.add(mesh);
        mesh.userData.entityKind = "opening";
        mesh.userData.entityId = pane.openingId;
        if (pane.openingId) register(highlightRegistryKey("opening", pane.openingId), mesh);
      }

      if (!(await continueUnlessStale())) return;

      // furniture: a vendored CC0 model when one fits the piece's footprint
      // and has loaded, otherwise composed groups from pure part descriptors
      for (const item of built.furniture) {
        const fGroup = new THREE.Group();
        // Fix round 4: attach before populating — a throw while
        // resolving/instantiating this piece must find its partial
        // allocations under the owned root.
        group.add(fGroup);
        const rep = resolveFurnitureRepresentation(item.catalogId, item);
        const model = rep.kind === "model" ? modelCacheRef.current?.instantiate(rep.asset, rep.fit, item.color) : null;
        if (model) {
          fGroup.add(model);
        } else {
          const parts = furnitureParts(item.catalogId || "unknown", {
            widthIn: item.widthIn, depthIn: item.depthIn, heightIn: item.heightIn, color: item.color,
          });
          for (const part of parts) {
            const mat = stdMaterial({ color: part.color || item.color, roughness: 0.8 });
            const mesh = shadowed(new THREE.Mesh(furniturePartGeometry(part), mat));
            mesh.position.set(part.dx, part.dy, part.dz);
            if (part.rotX) mesh.rotation.x = part.rotX;
            if (part.rotY) mesh.rotation.y = part.rotY;
            fGroup.add(mesh);
          }
        }
        fGroup.position.set(item.x, item.elevationIn || 0, item.z);
        fGroup.rotation.y = item.rotY;
        fGroup.userData.entityKind = "furniture";
        fGroup.userData.entityId = item.id;
        register(highlightRegistryKey("furniture", item.id), fGroup);
      }

      if (!(await continueUnlessStale())) return;

      // process equipment: composed assemblies (heads, skirts, saddles,
      // skids, tag labels) — selectable like furniture.
      for (const eq of built.equipment || []) {
        const eGroup = buildEquipmentGroup(eq, { stdMaterial, shadowed, makeLabel: makeTagSprite });
        // Fix round 4: attach the moment the builder returns (the
        // builder disposes its own partial group if it throws).
        group.add(eGroup);
        // The body sits on its modeled base elevation (R4) — the
        // same datum its components and faces are computed in.
        eGroup.position.set(eq.x, eq.baseElevationIn ?? 0, eq.z);
        eGroup.rotation.y = eq.rotY;
        eGroup.userData.entityKind = "symbol";
        eGroup.userData.entityId = eq.id;
        register(highlightRegistryKey("symbol", eq.id), eGroup);
        // Derived components (nozzle flanges, manway, catwalks,
        // downcomer platforms) ride along in world coordinates.
        const components = buildEquipmentComponentsGroup(design, eq.id, { stdMaterial, shadowed });
        if (components) group.add(components);
      }

      if (!(await continueUnlessStale())) return;

      // site/outdoor symbols (deck, patio, driveway, walkway, fence, shed,
      // garden bed, pool): flat slabs at grade or low boxes — selectable
      // like the other symbol placements.
      for (const so of built.siteOutdoor || []) {
        const mesh = shadowed(
          new THREE.Mesh(
            new THREE.BoxGeometry(so.widthIn, so.heightIn, so.depthIn),
            stdMaterial({ color: so.color, roughness: 0.85 }),
          ),
        );
        mesh.position.set(so.x, so.baseYIn + so.heightIn / 2, so.z);
        mesh.rotation.y = so.rotY;
        mesh.userData.entityKind = "symbol";
        mesh.userData.entityId = so.id;
        group.add(mesh);
        register(highlightRegistryKey("symbol", so.id), mesh);
      }
      if (!(await continueUnlessStale())) return;

      // pipe runs: cylinders, joint spheres and risers from the pure
      // descriptors (world plan coordinates, elevation as y) — selectable
      // like equipment.
      for (const pipe of built.pipes || []) {
        const pGroup = buildPipeGroup(pipe, { stdMaterial, shadowed });
        // Fix round 4: attach the moment the builder returns.
        group.add(pGroup);
        pGroup.userData.entityKind = "pipe";
        pGroup.userData.entityId = pipe.id;
        register(highlightRegistryKey("pipe", pipe.id), pGroup);
      }
      // Piping-domain fittings: standalone instances + modeled tee
      // bodies (D668-010) — selectable like pipes.
      const fittingsGroup = buildFittingsGroup(design, { stdMaterial, shadowed });
      group.add(fittingsGroup);
      for (const f of fittingDescriptors(design)) {
        register(highlightRegistryKey("symbol", f.id), fittingsGroup);
      }
      // Labels are hidden by default; re-apply the toggle state after every
      // rebuild (new sprites are born hidden).
      group.traverse((o) => { if (o.isSprite && o.userData.isTagLabel) o.visible = showLabelsRef.current; });

      if (!(await continueUnlessStale())) return;

      // stairs: composed runs + landings from pure descriptors, with railings.
      const stairWood = stdMaterial({ color: "#8f6f4b", roughness: 0.75 });
      const stairRailMat = stdMaterial({ color: "#6b5138", roughness: 0.7 });
      const RAIL_HEIGHT_IN = 36;
      const balusterEveryIn = tierName === "high" ? 8 : tierName === "balanced" ? 12 : 18;
      const v3 = (x, y, z) => new THREE.Vector3(x, y, z);
      const beamBetween = (g, p1, p2, thickness, mat) => {
        const dir = v3(p2.x - p1.x, p2.y - p1.y, p2.z - p1.z);
        const len = dir.length();
        if (len < 1) return;
        const mesh = shadowed(new THREE.Mesh(new THREE.BoxGeometry(thickness, thickness, len), mat));
        mesh.position.set((p1.x + p2.x) / 2, (p1.y + p2.y) / 2, (p1.z + p2.z) / 2);
        mesh.quaternion.setFromUnitVectors(v3(0, 0, 1), dir.normalize());
        g.add(mesh);
      };
      const postAt = (g, x, yBase, z, height, mat) => {
        const mesh = shadowed(new THREE.Mesh(new THREE.BoxGeometry(2, height, 2), mat));
        mesh.position.set(x, yBase + height / 2, z);
        g.add(mesh);
      };
      const runFrame = (part) => {
        const alongX = part.dir === "positive-x" || part.dir === "negative-x";
        const ax = part.x0;
        const az = part.z0;
        const bx = alongX ? part.x0 + part.dx : part.x0;
        const bz = alongX ? part.z0 : part.z0 + part.dz;
        return {
          ax, az, bx, bz,
          width: Math.abs(alongX ? part.dz : part.dx),
          px: alongX ? 0 : 1, pz: alongX ? 1 : 0,
          y0: part.y0, rise: part.riseIn, steps: part.steps, treadIn: part.treadIn, riserIn: part.riserIn,
        };
      };
      const runRect = (f) => {
        const xs = [f.ax, f.bx, f.ax + f.px * f.width, f.bx + f.px * f.width];
        const zs = [f.az, f.bz, f.az + f.pz * f.width, f.bz + f.pz * f.width];
        return { x1: Math.min(...xs), x2: Math.max(...xs), z1: Math.min(...zs), z2: Math.max(...zs) };
      };
      for (const stair of built.stairs || []) {
        const sGroup = new THREE.Group();
        // Fix round 4: attach before populating — the per-stair loops
        // below are the heaviest allocation site in the build.
        group.add(sGroup);
        const yBase = stair.baseElevationIn || 0;
        const runRects = (stair.parts || []).filter((p) => p.kind === "run").map((p) => runRect(runFrame(p)));
        for (const part of stair.parts || []) {
          if (part.kind === "run") {
            const f = runFrame(part);
            const len = Math.hypot(f.bx - f.ax, f.bz - f.az);
            if (len < 1 || f.steps < 1) continue;
            const at = (s, perpOff, y) => ({
              x: f.ax + ((f.bx - f.ax) * s) / len + f.px * perpOff,
              z: f.az + ((f.bz - f.az) * s) / len + f.pz * perpOff,
              y,
            });
            const alongX = Math.abs(f.bx - f.ax) >= Math.abs(f.bz - f.az);
            for (let i = 0; i < f.steps; i += 1) {
              const h = (i + 1) * f.riserIn;
              const c = at((i + 0.5) * f.treadIn, f.width / 2, yBase + f.y0 + h / 2);
              const mesh = shadowed(
                new THREE.Mesh(
                  new THREE.BoxGeometry(alongX ? f.treadIn : f.width, h, alongX ? f.width : f.treadIn),
                  stairWood,
                ),
              );
              mesh.position.set(c.x, c.y, c.z);
              sGroup.add(mesh);
            }
            for (const edgeOff of [0, f.width]) {
              const p1 = at(0, edgeOff, yBase + f.y0 + RAIL_HEIGHT_IN);
              const p2 = at(len, edgeOff, yBase + f.y0 + f.rise + RAIL_HEIGHT_IN);
              beamBetween(sGroup, p1, p2, 3, stairRailMat);
              for (let s = 0; s <= len + 0.01; s += balusterEveryIn) {
                const b = at(Math.min(s, len), edgeOff, 0);
                postAt(sGroup, b.x, yBase + f.y0 + (Math.min(s, len) / len) * f.rise, b.z, RAIL_HEIGHT_IN, stairRailMat);
              }
            }
          } else if (part.kind === "landing") {
            const lx1 = Math.min(part.x0, part.x0 + part.dx);
            const lx2 = Math.max(part.x0, part.x0 + part.dx);
            const lz1 = Math.min(part.z0, part.z0 + part.dz);
            const lz2 = Math.max(part.z0, part.z0 + part.dz);
            const mesh = shadowed(
              new THREE.Mesh(new THREE.BoxGeometry(lx2 - lx1, part.thicknessIn, lz2 - lz1), stairWood),
            );
            mesh.position.set((lx1 + lx2) / 2, yBase + part.y0 - part.thicknessIn / 2, (lz1 + lz2) / 2);
            sGroup.add(mesh);
            const edges = [
              [{ x: lx1, z: lz1 }, { x: lx2, z: lz1 }],
              [{ x: lx2, z: lz1 }, { x: lx2, z: lz2 }],
              [{ x: lx2, z: lz2 }, { x: lx1, z: lz2 }],
              [{ x: lx1, z: lz2 }, { x: lx1, z: lz1 }],
            ];
            for (const [e1, e2] of edges) {
              const mx = (e1.x + e2.x) / 2;
              const mz = (e1.z + e2.z) / 2;
              const touchesRun = runRects.some(
                (r) => mx > r.x1 - 1 && mx < r.x2 + 1 && mz > r.z1 - 1 && mz < r.z2 + 1,
              );
              if (touchesRun) continue;
              const q1 = { x: e1.x, y: yBase + part.y0 + RAIL_HEIGHT_IN, z: e1.z };
              const q2 = { x: e2.x, y: yBase + part.y0 + RAIL_HEIGHT_IN, z: e2.z };
              beamBetween(sGroup, q1, q2, 3, stairRailMat);
              const edgeLen = Math.hypot(e2.x - e1.x, e2.z - e1.z);
              for (let s = 0; s <= edgeLen + 0.01; s += balusterEveryIn) {
                const t = edgeLen < 0.01 ? 0 : s / edgeLen;
                postAt(sGroup, e1.x + (e2.x - e1.x) * t, yBase + part.y0, e1.z + (e2.z - e1.z) * t, RAIL_HEIGHT_IN, stairRailMat);
              }
            }
          }
        }
        sGroup.position.set(stair.x, yBase, stair.z);
        sGroup.rotation.y = stair.rotY;
        // Stairs are the heaviest per-item loop (steps + balusters);
        // yield per stair so the overlay stays alive through them.
        if (!(await continueUnlessStale())) return;
      }

      // Fix round 3: final staleness guard with no await between check
      // and swap — a build superseded during its last yield must never
      // overwrite the newer scene. (Fix round 4: the abort's disposal
      // is runOwnedBuild's finally, not this guard.)
      if (isStale()) return;
      contentGroupRef.current = swapContentGroup(scene, contentGroupRef.current, group);
      // Fix round 4: ownership transfers to the scene at the swap —
      // from here the build's finally must not dispose; the group is
      // live and swapContentGroup owns its eventual disposal.
      ownership.transfer();
      registryRef.current = registry;

      // Fog and shadow frustum track the model's footprint; the camera does
      // not — only the very first build centers it.
      const floorSize = built.floor
        ? Math.max(built.floor.maxX - built.floor.minX, built.floor.maxZ - built.floor.minZ, 240)
        : 480;
      if (scene.fog) {
        scene.fog.near = floorSize * 1.5;
        scene.fog.far = floorSize * 5;
      }
      const sun = sunRef.current;
      if (sun) {
        const cx = built.floor ? (built.floor.minX + built.floor.maxX) / 2 : 0;
        const cz = built.floor ? (built.floor.minZ + built.floor.maxZ) / 2 : 0;
        const ext = built.floor ? clamp(Math.max(floorSize, 240) / 2, 120, 1200) : 480;
        sun.position.set(cx + ext * 1.1, ext * 1.5, cz + ext * 0.7);
        sun.target.position.set(cx, 0, cz);
        sun.shadow.camera.left = -ext;
        sun.shadow.camera.right = ext;
        sun.shadow.camera.top = ext;
        sun.shadow.camera.bottom = -ext;
        sun.shadow.camera.far = ext * 4 + 500;
        sun.shadow.camera.updateProjectionMatrix();
      }

      const camera = cameraRef.current;
      const controls = controlsRef.current;
      // Framing is once per DESIGN IDENTITY (autoFitKey: project +
      // level), not once per mount. "First build" still means the
      // first one with something in it: a design that starts empty
      // (the placeholder shown before "Recover unsaved work", or a
      // fresh design before its first wall) must not use up the
      // framing on nothing and leave the real house off-screen — a
      // build with no floor frames nothing and records nothing, so
      // the first non-empty build for the identity still frames.
      // Edits within one identity never move the camera out from
      // under the user. But a REPLACED design (project switch, level
      // switch, recovery load — LOAD_DESIGN into this live viewport)
      // carries a new identity, so its first commit re-frames on its
      // own bounds; the mount-scoped flag this replaces left the
      // camera framed on the previous design, which read as a
      // sky-only default view on any design whose bounds sit far
      // from the previous one's. The reset-view button re-runs this
      // same framing on demand.
      //
      // Which framing depends on whatever camera mode is CURRENT at
      // the moment the build lands — not always Orbit's. A user can
      // pick Walk before the model finishes its first build (a
      // fresh/empty design, or a slow initial load); without this
      // branch, the framing would always call frameCameraOnModel and
      // silently teleport them back to the elevated Orbit view the
      // instant real geometry arrives.
      if (framedForKeyRef.current !== buildAutoFitKey) {
        const mode = cameraModeRef.current;
        let framed = false;
        if (mode === "dollhouse") {
          framed = frameDollhouseOnModel(camera, controls, built);
        } else if (mode === "walk" || mode === "fly") {
          const pose = walkStartPose(built, { heightIn: mode === "fly" ? FLY_START_HEIGHT_IN : WALK_EYE_HEIGHT_IN });
          if (pose) {
            camera.position.set(pose.position.x, pose.position.y, pose.position.z);
            camera.lookAt(pose.lookAt.x, pose.lookAt.y, pose.lookAt.z);
            framed = true;
          }
        } else {
          framed = frameCameraOnModel(camera, controls, built);
        }
        if (framed) {
          framedForKeyRef.current = buildAutoFitKey;
          recordFraming(built);
          // Identity framing just framed the current bounds — any
          // carried entry obligation predates it and is discharged.
          pendingEntryFramingRef.current = null;
        }
      } else {
        // FR12 (FR11 verdict P2-1): same-identity commit — identity
        // framing above does not run, so resolve any entry
        // obligation the show transition carried through this
        // unresolved build (FR13: pending, or failed-then-retried).
        // Resolve only for the surviving build of
        // the obligation's identity (generation at or past the
        // obligation's: a superseded build never reaches here, its
        // replacement does), only while the pane is visible and
        // the camera untouched since entry, and only when the
        // framing is actually stale for the CURRENT bounds —
        // framing was stale at show, or this build moved the
        // bounds past the framed snapshot. Runs before
        // noteBuildCommitted below so the first frame of the new
        // scene is already framed. A hide in between leaves the
        // snapshot stale, so the next show reframes instead; an
        // identity change takes the framing branch above and the
        // obligation is dropped with it.
        const obligation = pendingEntryFramingRef.current;
        if (
          obligation &&
          obligation.autoFitKey === buildAutoFitKey &&
          requestedBuildGeneration >= obligation.generation
        ) {
          pendingEntryFramingRef.current = null;
          if (
            !cameraTouchedRef.current &&
            paneVisibleRef.current &&
            (obligation.staleAtShow || boundsMovedSince(framedBoundsRef.current, built))
          ) {
            const mode = cameraModeRef.current;
            let resolved = false;
            if (mode === "dollhouse") {
              resolved = frameDollhouseOnModel(camera, controls, built);
            } else if (mode === "walk" || mode === "fly") {
              const pose = walkStartPose(built, {
                heightIn: mode === "fly" ? FLY_START_HEIGHT_IN : WALK_EYE_HEIGHT_IN,
              });
              if (pose) {
                camera.position.set(pose.position.x, pose.position.y, pose.position.z);
                camera.lookAt(pose.lookAt.x, pose.lookAt.y, pose.lookAt.z);
                resolved = true;
              }
            } else {
              resolved = frameCameraOnModel(camera, controls, built);
            }
            if (resolved) recordFraming(built);
          }
        }
      }
      if (pendingBuildRef.current?.generation === requestedBuildGeneration) {
        pendingBuildRef.current = null;
      }
      builtRef.current = built;

      // A rebuild replaces every mesh, so a live highlight would otherwise
      // vanish on the next keystroke; re-apply it against the new registry.
      applyHighlight(selectionRef.current, design, registryRef, highlightedRef, multiSelectionRef.current);

      // Fix round 2 (verdict finding A): this build committed — the scene
      // on screen is now the current design, so the first-frame signal may
      // fire from the next render after a show. A successful commit also
      // clears a previously reported build failure.
      firstFrameSignalRef.current.noteBuildCommitted(requestedBuildGeneration);
      if (lastBuildErrorRef.current !== null) {
        lastBuildErrorRef.current = null;
        onSceneBuildErrorRef.current?.(null);
      }
    };
    // Fix round 3: one in-flight build per generation — a double Retry
    // click must not run two concurrent builds of the same design (the
    // synchronous build could never overlap itself). A construction-time
    // throw gets the same visible error + Retry contract as a build
    // failure, never a silent forever-spin.
    //
    // Fix round 4 (FR3 verdict P2): the run goes through runOwnedBuild,
    // whose finally disposes the partial group on EVERY unsuccessful
    // exit — construction throw, stale abort, and the superseded
    // rejection this catch used to return early from without disposing.
    // onError below is the old rejection handler verbatim: a stale
    // build stays silent (the newer build owns the error surface), a
    // current one reports noteBuildFailed + visible error/Retry.
    let buildInFlight = false;
    const runBuild = () => {
      if (buildInFlight) return;
      const scene = sceneRef.current;
      const materialCache = materialCacheRef.current;
      if (!scene || !materialCache) return; // setup effect has not run yet (or has torn down)
      // PR #851: visibility is judged at build-fire time, both
      // directions — a hide inside the debounce window defers, a
      // show inside it builds. Deferring leaves pendingBuildRef
      // untouched: the build is still unresolved ("pending", or
      // "failed" on a Retry that raced a hide), so the show
      // transition records the FR12/FR13 entry obligation against
      // it and the catch-up commit discharges it. The Retry path
      // routes through this same check — a retry can never build
      // hidden. A visible fire clears any stale deferred flag.
      if (deferredRebuildRef.current.requestRebuild(paneVisibleRef.current) === "defer") {
        rebuildTimerRef.current = null;
        return;
      }
      buildInFlight = true;
      // FR13: running the build mirrors it as pending again. On
      // the Retry path this restores the marker onError retained
      // as "failed", so a show during recovery records the entry
      // obligation against this generation (the initial scheduled
      // run already holds "pending" — this is a no-op there).
      if (pendingBuildRef.current?.generation === requestedBuildGeneration) {
        pendingBuildRef.current = { ...pendingBuildRef.current, state: "pending" };
      }
      const isStale = () =>
        latestBuildGenerationRef.current !== requestedBuildGeneration || sceneRef.current !== scene;
      runOwnedBuild({
        createRoot: () => new THREE.Group(),
        disposeGroup: disposeContentGroup,
        isStale,
        onError: (err) => {
          firstFrameSignalRef.current.noteBuildFailed(requestedBuildGeneration, err);
          // FR13: this generation failed but stays UNRESOLVED —
          // retain its marker as "failed" instead of clearing it.
          // The entry obligation (if any) survives, and a show
          // after this failure still records one against this
          // generation: a Retry re-runs it (mirroring "pending"
          // in runBuild) and its commit resolves the obligation;
          // a superseding edit overwrites the marker and resolves
          // at its own commit. runOwnedBuild calls onError only
          // for the current generation, and the generation guard
          // keeps a late error from touching a newer marker.
          if (pendingBuildRef.current?.generation === requestedBuildGeneration) {
            pendingBuildRef.current = {
              generation: requestedBuildGeneration,
              autoFitKey: buildAutoFitKey,
              state: "failed",
            };
          }
          const message = err instanceof Error ? err.message : String(err);
          lastBuildErrorRef.current = { generation: requestedBuildGeneration, message };
          onSceneBuildErrorRef.current?.({
            message,
            retry: () => retryBuildRef.current?.(),
          });
        },
        build: (ownership) => runBuildAsync(ownership, { scene, materialCache, isStale }),
      }).finally(() => {
        buildInFlight = false;
      });
    };
    // The retry handle always runs the latest scheduled build.
    retryBuildRef.current = runBuild;
    rebuildTimerRef.current = setTimeout(runBuild, REBUILD_DEBOUNCE_MS);

    return () => {
      if (rebuildTimerRef.current) {
        clearTimeout(rebuildTimerRef.current);
        rebuildTimerRef.current = null;
      }
    };
    // showBuildSeq: bumped by the show transition when a deferred
    // rebuild comes due (#851) — the re-run schedules the catch-up
    // build with a fresh generation.
  }, [design, modelEpoch, autoFitKey, showBuildSeq]);

  // ---- highlight: on selection change, cheap ----
  useEffect(() => {
    applyHighlight(selection, design, registryRef, highlightedRef, multiSelection);
  }, [selection, multiSelection, design]);

  const resetView = () => {
    const mode = cameraModeRef.current;
    if (mode === "dollhouse") frameDollhouseOnModel(cameraRef.current, controlsRef.current, builtRef.current);
    else if (mode === "walk" || mode === "fly") applyWalkStartPose(mode);
    else frameCameraOnModel(cameraRef.current, controlsRef.current, builtRef.current);
    // The reset fit used the current (visible-strip) aspect; record
    // the framing so the show-transition refit doesn't redo it.
    recordFraming(builtRef.current);
  };

  /** Places the camera at the model's center at the mode's start height, facing into the room. */
  const applyWalkStartPose = (mode) => {
    const camera = cameraRef.current;
    const pose = walkStartPose(builtRef.current, {
      heightIn: mode === "fly" ? FLY_START_HEIGHT_IN : WALK_EYE_HEIGHT_IN,
    });
    if (!camera || !pose) return;
    camera.position.set(pose.position.x, pose.position.y, pose.position.z);
    camera.lookAt(pose.lookAt.x, pose.lookAt.y, pose.lookAt.z);
  };

  // A camera-mode switch can land mid entity-drag (P1-B editing) or mid
  // gizmo-drag (dragging the ViewCube): the user pressed down, which set
  // dragRef/gizmoDragRef and disabled OrbitControls, then clicked a mode
  // button (a separate DOM element the pointer capture doesn't block) before
  // releasing. onPointerUp will never fire either drag's own cleanup in that
  // case — in Walk/Fly it's guarded off entirely, and even switching straight
  // back to Orbit doesn't reach it, since the original press/release pair is
  // long since over. Left alone, `controls.enabled` stays false until some
  // LATER, unrelated pointerup happens to call the stale drag's cleanup.
  // Force both closed here instead, on every mode switch, regardless of
  // direction.
  const forceEndActiveDrag = () => {
    const mount = mountRef.current;
    const drag = dragRef.current;
    if (drag) {
      if (mount) {
        try {
          mount.releasePointerCapture(drag.pointerId);
        } catch {
          // already released (or never captured); nothing to undo
        }
      }
      dragRef.current = null;
    }
    gizmoDragRef.current = null;
    // Idempotent either way (a no-op if nothing was dragging): always
    // restore enablement for the CURRENT mode + visibility, rather
    // than only when one of the two drag refs was actually set.
    // (setCameraMode assigns cameraModeRef before calling this, so
    // the helper sees the incoming mode.)
    if (controlsRef.current) {
      controlsRef.current.enabled = orbitControlsEnabledFor(cameraModeRef.current, paneVisibleRef.current);
    }
  };

  // Switches which controls object drives the camera. Orbit and Dollhouse
  // both use OrbitControls (Dollhouse just constrains its polar angle);
  // Walk and Fly both use PointerLockControls. Leaving Walk/Fly always
  // releases the pointer lock and zeroes any residual movement velocity, so
  // re-entering later (or switching to Orbit) never inherits stale motion.
  const setCameraMode = (mode) => {
    if (mode === cameraModeRef.current) return;
    // Any mode change invalidates the standing pointer-lock
    // intent (FR8 fence): a delayed success must not land in
    // the incoming mode — Escape to Orbit, a Walk<->Fly switch,
    // and button switches all pass through here. FR9: the
    // outstanding native request is not cancelled and mode exit
    // never waits on it; it reconciles on settlement and its
    // late success is released. A lock already held is
    // released below when leaving first person.
    wantedLockGenRef.current = null;
    const wasFirstPerson = cameraModeRef.current === "walk" || cameraModeRef.current === "fly";
    if (wasFirstPerson) {
      resetFirstPersonInputState(moveStateRef, flyVelocityRef, sprintHeldSinceMsRef);
      // Release by document ownership, not isLocked (FR9): a
      // resolve-judged acquisition sets accepted before the
      // change event that flips isLocked, so an Escape in that
      // window must still release the lock the canvas holds.
      // The unlock observation clears accepted/input state.
      const plc = pointerLockControlsRef.current;
      const canvasEl = rendererRef.current?.domElement;
      if (plc && canvasEl && canvasEl.ownerDocument.pointerLockElement === canvasEl) {
        try {
          plc.unlock();
        } catch {
          // never throw out of the lock path
        }
      }
    }
    cameraModeRef.current = mode;
    setCameraModeState(mode);
    // After the mode assignment, so the enablement restore inside
    // forceEndActiveDrag keys off the incoming mode: OrbitControls
    // is inert in Walk/Fly and while hidden (orbitControlsEnabledFor).
    forceEndActiveDrag();

    const controls = controlsRef.current;
    if (mode === "dollhouse") {
      if (controls) {
        controls.minPolarAngle = DOLLHOUSE_POLAR_RANGE.min;
        controls.maxPolarAngle = DOLLHOUSE_POLAR_RANGE.max;
      }
      frameDollhouseOnModel(cameraRef.current, controls, builtRef.current);
      recordFraming(builtRef.current);
    } else if (mode === "orbit") {
      if (controls) {
        controls.minPolarAngle = 0;
        controls.maxPolarAngle = Math.PI / 2 - 0.02;
      }
      if (wasFirstPerson) {
        frameCameraOnModel(cameraRef.current, controls, builtRef.current);
        recordFraming(builtRef.current);
      }
    } else if (mode === "walk" || mode === "fly") {
      applyWalkStartPose(mode);
      recordFraming(builtRef.current);
    }
  };

  // Keep the setup effect's Escape handler pointed at the current
  // setCameraMode (defined here, below the effect that uses it).
  useEffect(() => {
    setCameraModeRef.current = setCameraMode;
  });

  // Equipment tag labels: hidden by default, toggled from the button cluster.
  // Flips sprite visibility in place -- no scene rebuild.
  const toggleLabels = () => {
    const next = !showLabelsRef.current;
    showLabelsRef.current = next;
    setShowLabels(next);
    const group = contentGroupRef.current;
    if (group) group.traverse((o) => { if (o.isSprite && o.userData.isTagLabel) o.visible = next; });
  };

  // Manual free-roam walkthrough recording: captures exactly what's on
  // screen (any camera mode) to a downloadable video. Requires
  // HTMLCanvasElement.captureStream + MediaRecorder — both are Chrome/
  // Firefox/Edge baseline but not guaranteed everywhere, so the button
  // disables itself rather than throwing when either is missing.
  // Feature-detected once from globals (not from rendererRef, which is only
  // populated after the setup effect runs — checking the ref here would show
  // the Record button as unsupported on every first render, in every browser,
  // until something unrelated happened to trigger a re-render).
  const recordingSupported =
    typeof window !== "undefined" &&
    typeof window.MediaRecorder !== "undefined" &&
    typeof HTMLCanvasElement !== "undefined" &&
    typeof HTMLCanvasElement.prototype.captureStream === "function";

  /** Stops every track on the live recording stream (idempotent — safe to call with nothing active). */
  const releaseRecordingStream = () => {
    const stream = recordingStreamRef.current;
    recordingStreamRef.current = null;
    if (stream) for (const track of stream.getTracks()) track.stop();
  };

  const startRecording = () => {
    const canvas = rendererRef.current?.domElement;
    if (!canvas || !recordingSupported) return;

    let stream;
    let recorder;
    try {
      stream = canvas.captureStream(30);
      recordingStreamRef.current = stream;
      const mimeType = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"].find(
        (t) => window.MediaRecorder.isTypeSupported?.(t),
      );
      recorder = new window.MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    } catch {
      // Synchronous startup failure (e.g. an unsupported mimeType slipped past
      // isTypeSupported, or captureStream itself threw). Release whatever got
      // created and leave the UI in "not recording" — never leave a stream
      // running with no button reflecting that it's live.
      releaseRecordingStream();
      return;
    }

    recordedChunksRef.current = [];
    recordingErroredRef.current = false;
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) recordedChunksRef.current.push(e.data);
    };
    // An in-progress recording can fail asynchronously (the underlying track
    // ends unexpectedly, an encoder error, etc). Whether `stop` also fires
    // after `error` is browser/error-dependent per spec — clean up here
    // unconditionally rather than relying on it, and mark errored so onstop
    // (if it does still fire) skips the download instead of offering a
    // corrupt/incomplete file.
    recorder.onerror = () => {
      recordingErroredRef.current = true;
      releaseRecordingStream();
      recordedChunksRef.current = [];
      mediaRecorderRef.current = null;
      setIsRecording(false);
    };
    recorder.onstop = () => {
      const blob = new Blob(recordedChunksRef.current, { type: "video/webm" });
      recordedChunksRef.current = [];
      // Explicitly stop every track now that the recorder has fully flushed
      // (stop() fires a final dataavailable before this event, so the blob
      // above already has everything) — otherwise the canvas capture keeps
      // running, tied only to the stream's own GC lifetime, not to the user
      // having pressed Stop. A no-op if onerror already released it.
      releaseRecordingStream();
      // Skip the download if this stop followed a recording error, or if
      // nothing was actually captured (Stop pressed the instant after Start)
      // — either way there's nothing a user should be handed as a video file.
      if (recordingErroredRef.current || blob.size === 0) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `forge-walkthrough-${Date.now()}.webm`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    };

    try {
      recorder.start();
    } catch {
      // start() itself threw synchronously — same cleanup as the constructor
      // failure above; none of the event handlers above will ever fire.
      releaseRecordingStream();
      return;
    }
    mediaRecorderRef.current = recorder;
    setIsRecording(true);
  };

  const stopRecording = () => {
    const recorder = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    setIsRecording(false);
    if (recorder && recorder.state !== "inactive") recorder.stop();
  };

  const toggleRecording = () => {
    if (isRecording) stopRecording();
    else startRecording();
  };

  const showPointerLockPrompt = (cameraMode === "walk" || cameraMode === "fly") && !pointerLocked;

  return (
    <div className="relative h-full w-full overflow-hidden">
      <div ref={mountRef} className="h-full w-full" />
      {/* Camera-mode switcher (TrueView-style: Orbit / Walk / Fly / Dollhouse).
          Same pill-group pattern as the 2D/Split/3D toggle elsewhere in the
          designer toolbar. */}
      {/* z-30: the mode switcher must stay ABOVE the pointer-lock
          prompt overlay (z-20) — when lock is unavailable the overlay
          covers the pane, and covering these buttons trapped the
          user in Walk with no way out (FR7 live defect). */}
      <div className="pointer-events-none absolute left-3 top-3 z-30">
        <div className="pointer-events-auto flex overflow-hidden rounded-lg border border-slate-700 shadow-lg">
          {[
            { mode: "orbit", label: "Orbit" },
            { mode: "walk", label: "Walk" },
            { mode: "fly", label: "Fly" },
            { mode: "dollhouse", label: "Dollhouse" },
          ].map(({ mode, label }) => (
            <button
              key={mode}
              type="button"
              onClick={() => setCameraMode(mode)}
              aria-pressed={cameraMode === mode}
              className={`px-2.5 py-1.5 text-xs font-medium transition-colors ${
                cameraMode === mode
                  ? "bg-emerald-500 text-white"
                  : "bg-slate-900/80 text-slate-200 hover:bg-slate-800/90"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {/* Named camera views: save the current angle, return to it later.
          Bottom-left, away from the mode switcher and the navigation cluster.
          Hidden in Walk and Fly, where there is no orbit target to return to. */}
      {canUseNamedViews && (
        <div className="pointer-events-none absolute bottom-3 left-3 z-30 flex max-w-[60%] flex-col gap-1">
          <div className="pointer-events-auto flex flex-wrap items-center gap-1 rounded-lg border border-slate-700 bg-slate-900/80 p-1.5 shadow-lg">
            <button
              type="button"
              onClick={saveNamedView}
              disabled={namedViews.length >= MAX_NAMED_VIEWS}
              title={namedViews.length >= MAX_NAMED_VIEWS ? "Saved view limit reached" : "Save this camera angle"}
              className="rounded px-2 py-1 text-xs font-medium text-slate-200 hover:bg-slate-800/90 disabled:opacity-40"
            >
              Save view
            </button>
            {namedViews.map((view) => (
              <span key={view.id} className="flex items-center rounded bg-slate-800/90">
                <button
                  type="button"
                  onClick={() => recallNamedView(view)}
                  title={`Return to ${view.name}`}
                  className="px-2 py-1 text-xs text-slate-100 hover:text-white"
                >
                  {view.name}
                </button>
                <button
                  type="button"
                  onClick={() => deleteNamedView(view.id)}
                  aria-label={`Delete ${view.name}`}
                  title={`Delete ${view.name}`}
                  className="px-1.5 py-1 text-xs text-slate-400 hover:text-rose-300"
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        </div>
      )}
      {/* On-screen navigation cluster: labels, record, reset view. Sits BELOW
          the ViewCube gizmo (rendered into the canvas itself, top-right
          corner) so the two never overlap. pointer-events-none on the
          wrapper so drags pass through everywhere except the buttons. */}
      <div className="pointer-events-none absolute right-3 top-[112px] z-30 flex flex-col gap-2">
        <button
          type="button"
          onClick={toggleLabels}
          title={showLabels ? "Hide equipment labels" : "Show equipment labels"}
          aria-label={showLabels ? "Hide equipment labels" : "Show equipment labels"}
          aria-pressed={showLabels}
          className={`pointer-events-auto rounded-lg p-2.5 shadow-lg transition-colors ${
            showLabels
              ? "bg-emerald-500 text-white"
              : "bg-slate-900/80 text-slate-200 hover:bg-slate-800/90"
          }`}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z" />
            <circle cx="7" cy="7" r="1.5" />
          </svg>
        </button>
        {recordingSupported && (
          <button
            type="button"
            onClick={toggleRecording}
            title={isRecording ? "Stop recording" : "Record this walkthrough as a video"}
            aria-label={isRecording ? "Stop recording walkthrough" : "Start recording walkthrough"}
            aria-pressed={isRecording}
            className={`pointer-events-auto rounded-lg p-2.5 shadow-lg transition-colors ${
              isRecording
                ? "bg-red-600 text-white"
                : "bg-slate-900/80 text-slate-200 hover:bg-slate-800/90"
            }`}
          >
            {isRecording ? (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <rect x="6" y="6" width="12" height="12" rx="2" />
              </svg>
            ) : (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <circle cx="12" cy="12" r="8" />
                <circle cx="12" cy="12" r="3" fill="currentColor" stroke="none" />
              </svg>
            )}
          </button>
        )}
        <button
          type="button"
          onClick={resetView}
          title="Reset the view"
          aria-label="Reset 3D view"
          className="pointer-events-auto rounded-lg bg-slate-900/80 p-2.5 text-slate-200 shadow-lg transition-colors hover:bg-slate-800/90"
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 12l9-9 9 9" />
            <path d="M5 10v10h14V10" />
          </svg>
        </button>
      </div>
      {isRecording && (
        <div className="pointer-events-none absolute left-1/2 top-3 z-10 flex -translate-x-1/2 items-center gap-2 rounded-lg bg-red-600/90 px-3 py-1.5 text-xs font-medium text-white shadow-lg">
          <span className="h-2 w-2 animate-pulse rounded-full bg-white" />
          Recording walkthrough
        </div>
      )}
      {showPointerLockPrompt && (
        <button
          type="button"
          onClick={() => requestLockRef.current?.()}
          className="pointer-events-auto absolute inset-0 z-20 flex flex-col items-center justify-center gap-1 bg-slate-950/60 text-center text-slate-100"
        >
          <span className="text-sm font-semibold">
            {lockFailed ? "Pointer lock unavailable here" : "Click to look around"}
          </span>
          <span className="text-xs text-slate-300">
            {lockFailed
              ? "Click to retry · Esc or the Orbit button above leaves Walk"
              : `WASD or arrow keys to move${cameraMode === "fly" ? " · Space / Shift for up / down" : ""} · Esc to release the pointer`}
          </span>
        </button>
      )}
      {dispatch && selection && (
        <div
          ref={popupRef}
          className="pointer-events-auto absolute left-0 top-0 z-10"
          style={{ visibility: "hidden" }}
        >
          <Viewport3DSizePopup selection={selection} design={design} dispatch={dispatch} />
        </div>
      )}
    </div>
  );
}

/** Revert any previously highlighted meshes, then tint the newly selected ones. */
export function applyHighlight(selection, design, registryRef, highlightedRef, multiSelection = []) {
  for (const { mesh, originalMaterial } of highlightedRef.current) {
    mesh.material = originalMaterial;
  }
  highlightedRef.current = [];

  // A multi-selection (e.g. a furniture set just placed from Favorites)
  // lights up every piece, not just the single selection.
  const keys = [
    ...highlightKeysForSelection(selection, design),
    ...(multiSelection || []).flatMap((m) => highlightKeysForSelection(m, design)),
  ];
  if (keys.length === 0) return;
  const registry = registryRef.current;
  const seen = new Set();
  for (const key of keys) {
    for (const entry of registry.get(key) || []) {
      // Furniture is registered as its composed THREE.Group (a piece is
      // several parts — legs, seat, back — not one mesh), which has no
      // `.material` of its own. Highlighting it means walking down to the
      // real meshes inside and tinting each of THEIR materials; a wall or
      // glass pane, by contrast, is registered as the mesh itself and needs
      // no walk. Either way, only actual Mesh objects ever reach the tint
      // step below — a Group is never handed to cloneWithHighlight, which
      // is exactly the crash this guards against (a Group has no material
      // to clone).
      const meshes = entry.isMesh ? [entry] : collectMeshes(entry);
      for (const mesh of meshes) {
        if (seen.has(mesh)) continue;
        seen.add(mesh);
        const originalMaterial = mesh.material;
        if (!originalMaterial) continue;
        // Clone rather than mutate: many meshes share one cached material
        // instance, and mutating it in place would highlight every wall in
        // the house, not the one the user selected.
        const highlightMaterial = Array.isArray(originalMaterial)
          ? originalMaterial.map(cloneWithHighlight)
          : cloneWithHighlight(originalMaterial);
        mesh.material = highlightMaterial;
        highlightedRef.current.push({ mesh, originalMaterial });
      }
    }
  }
}

/** Every Mesh inside a Group (or a lone Mesh itself), for highlighting composed furniture. */
function collectMeshes(object) {
  const meshes = [];
  object.traverse?.((child) => {
    if (child.isMesh) meshes.push(child);
  });
  return meshes;
}

export function cloneWithHighlight(material) {
  const clone = material.clone();
  clone.emissive = new THREE.Color(HIGHLIGHT_COLOR);
  clone.emissiveIntensity = HIGHLIGHT_INTENSITY;
  // Flags this instance as owned by the highlight system (not the shared
  // material cache), so disposeContentGroup knows to free it — the cache's
  // own materials are disposed once, at unmount, not per rebuild.
  clone.userData.__isHighlightClone = true;
  return clone;
}

/**
 * Replace the scene's content group: add the new one, then REMOVE the old
 * one from the scene and dispose it. Returns the group now in the scene.
 *
 * Removal is the part that matters. Disposing alone leaves the old group in
 * the scene graph, and three.js silently re-uploads a disposed geometry the
 * next time it is rendered — so every rebuild (each step of a drag) left a
 * ghost copy of the house behind and grew GPU memory without bound.
 */
export function swapContentGroup(scene, oldGroup, newGroup) {
  if (newGroup) scene.add(newGroup);
  if (oldGroup && oldGroup !== newGroup) {
    scene.remove(oldGroup);
    disposeContentGroup(oldGroup);
  }
  return newGroup;
}

/** Dispose every geometry (and any per-mesh highlight clone) in a content group. */
export function disposeContentGroup(group) {
  if (!group) return;
  group.traverse((obj) => {
    // Tag-label sprites share reference-counted cache textures/materials:
    // release this sprite's reference here. The cache disposes the GPU
    // resources once the last referencing sprite is gone — never per-rebuild
    // while other sprites still use them, and sweepTagSpriteCache() reaps the
    // leftovers on unmount.
    if (obj.isSprite) {
      releaseTagSprite(obj);
      return;
    }
    // Furniture model clones share their template's geometry (owned by the
    // model cache, disposed at unmount); everything else is per-rebuild.
    if (obj.geometry && !obj.userData?.sharedAsset) obj.geometry.dispose();
    // Materials are cache-owned and disposed once at unmount, EXCEPT a
    // highlight clone or a per-instance furniture color tint (see
    // cloneWithHighlight below and furnitureModelCache.js's
    // tintedMaterialClone) — both belong to no cache and must go here, or
    // they leak GPU resources on every rebuild. A multi-material mesh
    // (Kenney's models can have several) carries an ARRAY here, which has
    // no `.userData` of its own — check each material individually rather
    // than the array itself.
    for (const mat of Array.isArray(obj.material) ? obj.material : obj.material ? [obj.material] : []) {
      if (mat.userData?.__isHighlightClone || mat.userData?.__isFurnitureColorClone) mat.dispose();
    }
  });
}
