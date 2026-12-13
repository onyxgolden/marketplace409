"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCatalogEntry } from "@/domains/roomDesigner/furnitureCatalog";
import { findSymbol } from "@/domains/roomDesigner/symbolRegistry";
import {
  DEFAULT_GRID_IN,
  GRID_SPACING_OPTIONS,
  MAJOR_GRID_EVERY,
  crosshairHudBox,
  crosshairHudLines,
  crosshairReadout,
  dimensionGeometry,
  distancePointToSegment,
  feetInchesLabel,
  ghostOpeningSpan,
  ghostRoomPolygon,
  gridSpacingLabel,
  offsetAlongWall,
  pointInPolygon,
  rotatedFootprintCorners,
  rotatePoint,
  snapPoint,
  snapScalar,
  PHONE_AUTO_FIT_BREAKPOINT_PX,
  PHONE_OVERVIEW_TAG_FONT_PX,
  PHONE_OVERVIEW_TAG_MAX,
  estimateTextWidthPx,
  fitViewToBounds,
  phoneLabelScreenRectForAnchor,
  phoneOverviewTagCandidates,
  phonePolicySuppressesIndustrialText,
  polygonArea,
  selectPhoneLabels,
  showPlanDetailLabels,
  showPlanTagLabels,
  underlayContainsPoint,
  underlayDisplaySizeIn,
  underlayRotationDeg,
  wallLength,
} from "@/domains/roomDesigner/designerGeometry";
import {
  applyOrthoSnap,
  longestPipeSegment,
  pipeRunLengthIn,
} from "@/domains/roomDesigner/pipingGeometry";
import { measureAreaSummary } from "@/domains/roomDesigner/measureArea";
import { formatArea } from "@/domains/roomDesigner/homeQuantities";
import { splitWallByOpenings } from "@/domains/roomDesigner/designerThreeModel";
import { renderSymbol2D, centroid, drawOrgChart } from "./symbolDrawRoutines";
import {
  TIER_FONT_PX,
  createTextMeasurer,
  layoutPlotPlanLabels,
  maxTierForRelativeZoom,
  tierForRelativeZoom,
} from "@/domains/roomDesigner/plotPlanLabelLayout";
import { tierForEquipmentTag } from "@/domains/roomDesigner/fccuLabelTierOverrides";
import { effectiveColor, systemLegend } from "@/domains/roomDesigner/designSystems";
import { nearestVisibleConnectionAnchor } from "@/domains/roomDesigner/temaInstances";
import { connectionFlangesByRun, segmentElevationsForDesign } from "@/domains/roomDesigner/pipeCrossings";
import { flangeDims } from "@/domains/roomDesigner/flangeGeometry";
import { finalPipeColor } from "@/domains/roomDesigner/pipeColorPolicy";
import { FlangePairGlyph } from "./flangeDraw";
import { ORG_CHART_METRICS, layoutOrgChart } from "@/domains/roomDesigner/orgChartLayout";
import {
  FURNITURE_MAX_SIZE_IN,
  FURNITURE_MIN_SIZE_IN,
  OPENING_DEFAULTS,
  designContentBounds,
  designStructuralBounds,
  fitScaleLabel,
  getRoomTemplate,
  pieceSize,
  sheetPlanBounds,
  DECK_MATERIALS,
  DECK_MIN_SIDE_IN,
  decksOf,
  deckOverlapsExisting,
} from "@/domains/roomDesigner/designerDocument";
import { scopeOfSelection } from "@/domains/roomDesigner/designerObjectOps";
import { getSheetSize } from "@/domains/roomDesigner/sheetCatalog";
import {
  ROTATION_SNAP_DEG,
  angleFromPointer,
  doorHandlePoints,
  doorSwingFrame,
  rotationHandlePoint,
} from "@/domains/roomDesigner/designerHandles";

const MIN_SCALE = 0.35;
const MAX_SCALE = 12;
/** The view a canvas opens with, and the view a phone-sized canvas
 * returns to when the open design/level has no content to auto-fit. */
const DEFAULT_VIEW = { scale: 1.6, ox: 60, oy: 60 };
const HIT_TOLERANCE_PX = 10;
// Tools that commit on tap (pointerdown) instead of starting a drag. For
// touch, the tap commits on pointerup instead, so a second finger landing
// first can still turn the gesture into a pinch — which discards the tap
// rather than mutating the document underneath it.
const TAP_COMMIT_TOOLS = new Set([
  "calibrate",
  "measure",
  "measure-area",
  "room",
  "door",
  "window",
  "furniture",
  "pipe",
  "piping",
  "symbol",
  "orgchart",
  "custom-shape",
  "erase",
]);
/**
 * Minimum opening width enforced by the on-canvas resize handles (the
 * inspector slider starts at 18"; the domain backstops the structural
 * minimum). Below this the handle drag is ignored so an opening can
 * never be inverted or collapsed by a handle.
 */
const OPENING_MIN_WIDTH_IN = 12;
// Plan items that move with a selected house (openings ride their walls).
const HOUSE_HIT_KINDS = new Set(["wall", "opening", "room", "furniture", "symbol", "pipe", "orgchart", "deck"]);
// Which scope list a hit belongs to, for a group selection (openings are checked through their wall).
const GROUP_SCOPE_KEY = { wall: "walls", room: "rooms", furniture: "furniture", symbol: "symbols", pipe: "pipes", orgchart: "orgCharts", deck: "decks", annotation: "annotations" };

/** Whether a plan hit moves with the current house or group selection. */
function hitMovesWithSelection(design, selection, hit) {
  if (!hit || !HOUSE_HIT_KINDS.has(hit.kind)) return false;
  if (selection?.kind === "house") return true;
  if (selection?.kind !== "group") return false;
  const scope = selection.scope || {};
  if (hit.kind === "opening") {
    const opening = (design.openings || []).find((o) => o.id === hit.id);
    return Boolean(opening) && (scope.walls || []).includes(opening.wallId);
  }
  const key = GROUP_SCOPE_KEY[hit.kind];
  return Boolean(key) && (scope[key] || []).includes(hit.id);
}

/**
 * SVG 2D floor-plan editor. All plan math is inches; the component maps
 * plan <-> screen with a pan/zoom transform kept in local state.
 */
// Screen-pixel radius within which the pipe tool snaps to a nozzle anchor.
const ANCHOR_SNAP_PX = 12;

export function autoPanViewForPoint(point, size, view, margin = 16) {
  if (!(size.w > 0) || !(size.h > 0)) return null;
  const sx = view.ox + point.x * view.scale;
  const sy = view.oy + point.y * view.scale;
  const tx = sx < margin ? margin : sx > size.w - margin ? size.w - margin : null;
  const ty = sy < margin ? margin : sy > size.h - margin ? size.h - margin : null;
  if (tx === null && ty === null) return null;
  return {
    ox: tx !== null ? tx - point.x * view.scale : view.ox,
    oy: ty !== null ? ty - point.y * view.scale : view.oy,
  };
}

export default function PlanCanvas({ design, tool, selection, multiSelection, calibration, pendingCatalogId, pendingRoomTemplate, pendingPipe, pendingSymbol, pendingCustomShape, orthoSnap, layerVisibility, dispatch, zoomRequest, autoFitKey = null, onViewCenterChange = null, labelSourceProjectId = null, immersive = false, onZoomedChange = null }) {
  const svgRef = useRef(null);
  const wrapRef = useRef(null);
  const [view, setView] = useState({ ...DEFAULT_VIEW });
  const [drawPreview, setDrawPreview] = useState(null); // {kind: "wall"|"wall-rect", a, b} plan inches while drawing
  const [measureStart, setMeasureStart] = useState(null); // plan-inch point once the Measure tool's first click lands; null = waiting for it
  const [measureLivePoint, setMeasureLivePoint] = useState(null); // live second point while measureStart is set, follows the cursor
  const [measurement, setMeasurement] = useState(null); // {a, b} plan inches — the last COMPLETED measurement, stays visible until a new one starts or the tool changes
  // Measure tool, Area mode: the corners traced so far (plan inches), the live
  // corner following the cursor, and the last CLOSED polygon. Like distance,
  // this is a pure read and never dispatches.
  const [areaPoints, setAreaPoints] = useState([]);
  const [areaLivePoint, setAreaLivePoint] = useState(null);
  const [areaResult, setAreaResult] = useState(null);
  const [pipePreview, setPipePreview] = useState(null); // [points] plan inches while drawing a pipe run
  const [hoverPoint, setHoverPoint] = useState(null); // rubber-band cursor point for the pipe tool
  const [ghost, setGhost] = useState(null); // placement ghost preview (component-local only; never dispatched)
  const [drag, setDrag] = useState(null); // active drag descriptor
  // Two-finger touch gestures (pinch zoom + two-finger pan). The canvas sets
  // touch-action: none, so the browser never pinch-zooms for us — this tracks
  // the active touch pointers and applies the gesture manually. Kept in refs
  // (never state): gestures are high-frequency and never affect rendering
  // except through the view transform.
  const touchPointers = useRef(new Map()); // pointerId -> {x, y} screen px
  const pinch = useRef(null); // {dist, mid:{x,y}} of the previous move, or null
  // Last screen point of the active pan drag (D2 fix round 3 — FR2
  // verdict reverse-test concern): the wheel-to-pan rebase must use the
  // ACTUAL pointer position, not the wheel event's screen coordinate.
  // In supported hardware (single mouse pointer) a wheel event fires at
  // the cursor, which IS the drag pointer during a left-drag, so the two
  // coincide; but a synthetic (or multi-input) wheel at a different
  // anchor must not silently invent a pan delta. Updated at pan-drag
  // start and on every pan move; null when no pan drag is active.
  const lastPanPointRef = useRef(null);
  // Pointerdown point on a phone-overview tag, so a drag starting on a
  // tag can still pan: the tag's pointerdown is swallowed for tap-select
  // (see renderPhoneOverviewTags). A pan-intent press arms the drag at
  // the down point immediately; any other press arms on move, once it
  // passes the 6px threshold — both anchored at this down point.
  // {pointerId, x, y} (client px) or null.
  const tagDragStart = useRef(null);
  // Whether the tag-recorded pointer has already armed its pan (single
  // arming per pointer): set synchronously on arm, so a second move in
  // the same burst — before the drag state lands after a re-render —
  // cannot re-arm and reset the origin. Cleared on pointerup/cancel and
  // when a pinch takes over (the surviving finger then starts fresh,
  // exactly like a non-tag drag after a pinch). pointerId or null.
  const tagPanArmedRef = useRef(null);
  // FR1 (capture lifecycle, C2 live-check finding) + FR2 (residual touch
  // capture lifecycle): the set of pointerIds whose capture was lost
  // mid-gesture. Set SYNCHRONOUSLY by the lostpointercapture handler —
  // the browser delivers that event lazily (with the next move, not at
  // release time), and the React `drag` state still shows the old drag
  // until the next render, so without this ref the first move after the
  // loss pans one step on the stale drag (measured live: +8,+6 on a
  // +40,+30 move). Every pointer handler bails for a dead pointer
  // before doing anything; a fresh pointerdown for the same id clears
  // it (pointerIds are reused after release, so a stale flag must never
  // outlive the gesture). A SET on purpose (FR2): one scalar cannot
  // invalidate several pointers — losing one pointer's capture must not
  // nuke a pinch driven by the others, and a dead touch must never
  // drive a pinch through the capture-phase move path.
  const deadPointersRef = useRef(new Set());
  // FR3: bound the dead-pointer tombstones. PointerIds are small ints
  // the browser reuses quickly, so a handful of live tombstones is the
  // norm; cap the set so a long mobile session cannot grow it without
  // bound. Evicting the oldest is safe: a stale move for a lost pointer
  // arrives with the next move after the loss (lazy delivery is one
  // move), so a tombstone old enough to be evicted can no longer
  // produce a stale event — and any id that comes back is cleared by a
  // fresh pointerdown anyway (see trackTouchDown).
  const markPointerDead = (id) => {
    deadPointersRef.current.add(id);
    if (deadPointersRef.current.size > 16) {
      const oldest = deadPointersRef.current.values().next().value;
      deadPointersRef.current.delete(oldest);
    }
  };
  // FR2: the pointerId that owns the current single-pointer drag (the
  // most recent pointerdown whose gesture has not closed), or null.
  // The drag state itself carries no pointerId, so without this the
  // loss handler cannot tell a loss for the drag's own pointer from a
  // late loss for an unrelated id that must never tear down a newer
  // drag. Set on every pointerdown (svg-level and tag-level); cleared
  // on up/cancel/leave, when a pinch takes over, and when the loss
  // handler tears the drag down.
  const dragPointerRef = useRef(null);
  // A touch tap whose commit is deferred to pointerup, so a second finger can
  // still turn the gesture into a pinch (which discards the tap instead of
  // committing it). {pointerId, run} or null.
  const pendingTap = useRef(null);
  // Raw cursor position in screen px for the CAD crosshair overlay. Null
  // when the pointer is off the canvas. Screen-space only — never plan
  // data, never dispatched, so it can't touch the document or undo stack.
  // Declared ahead of the gesture scheduler: the final flush commits the
  // stashed gesture cursor.
  const [cursorScreen, setCursorScreen] = useState(null);
  // ---- gesture view-commit scheduler ----
  // Pinch steps and the touch pan drag used to call setView on EVERY
  // pointermove, and each commit re-renders the whole SVG (every scene
  // point's screen coords are recomputed in JS). On a phone with a heavy
  // scene the render queue falls behind the fingers and the gesture feels
  // dead. Gesture handlers now compute each next view from refs — the
  // pending view while a gesture is coalescing, else the last committed
  // view — using the exact same step math as before, stash it here, and a
  // single animation frame flushes it to state: at most one commit per
  // frame. Coalescing changes only WHEN renders happen, never the math.
  // Gesture end flushes synchronously (see flushGestureView callers), so
  // release commits the exact final view with no trailing one-frame lag.
  const pendingViewRef = useRef(null); // latest gesture-computed view awaiting its frame
  // The cursor position a gesture's moves would have written per event.
  // Written only at the gesture's final flush — never once per move — so a
  // touch burst commits the canvas at the frame cadence, not the input
  // cadence. The crosshair is not the user's focus mid-gesture; what
  // matters is that it lands exactly where the fingers ended up.
  // null = nothing pending (a stashed cursor is always an {x, y} object).
  // Declared with the other gesture refs, ahead of the callbacks that
  // use it.
  const gestureCursorRef = useRef(null);
  const viewFrameRef = useRef(null); // { id } token of the scheduled animation frame, or null
  const committedViewRef = useRef(view); // last committed view; gesture math's fallback base
  useEffect(() => {
    committedViewRef.current = view;
  }, [view]);
  // ---- dev-only gesture trace (FCCU freeze D2 fix round 3) ----
  // Gated on window.__FCCU_GESTURE_TRACE: the diagnosis driver sets it
  // true via addInitScript before the mixed legs. Zero cost and zero
  // behavior change when off — production never sets the flag, and every
  // call site is a bare function call guarded by the flag. Entries go to
  // window.__fccuGestureTrace (an array the driver drains per leg),
  // capped so a long session cannot grow it without bound. The trace
  // exists to answer one question the outside-React probes could not:
  // why the expected view never appears in live mixed legs — it logs
  // every gesture event, every scheduler transition, every other setView
  // writer, and every committed view, each tagged with the mount id so
  // a remount is visible as a new id.
  const mountIdRef = useRef(null);
  if (mountIdRef.current === null) {
    mountIdRef.current = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }
  const gestureTrace = (event, data) => {
    if (typeof window === "undefined" || !window.__FCCU_GESTURE_TRACE) return;
    const arr = (window.__fccuGestureTrace = window.__fccuGestureTrace || []);
    if (arr.length > 5000) arr.shift();
    arr.push({ t: Math.round(performance.now() * 100) / 100, mount: mountIdRef.current, event, ...(data || {}) });
  };
  // Mount identity + committed-view history: a useEffect on [view] logs
  // every committed view after its render (the layout-effect committed
  // state the FR2 verdict asks for), and the mount/unmount pair proves
  // whether the canvas remounted mid-gesture (which would reset the view
  // to DEFAULT_VIEW and re-apply the open-time fit).
  useEffect(() => {
    gestureTrace("mount", { identity: autoFitIdentity });
    return () => gestureTrace("unmount", {});
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only log; gestureTrace touches refs only.
  }, []);
  useEffect(() => {
    gestureTrace("view-committed", { view: { ...view }, userNav: userNavRef.current, fitSettled: fitSettledIdentity, identity: autoFitIdentity });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- committed-view history; gestureTrace touches refs only.
  }, [view]);
  const commitPendingView = () => {
    if (pendingViewRef.current === null) {
      gestureTrace("commit", { value: null });
      return;
    }
    const next = pendingViewRef.current;
    pendingViewRef.current = null;
    committedViewRef.current = next;
    gestureTrace("commit", { value: { ...next } });
    setView(next);
  };
  // Both scheduler callbacks are stable for the component's life: they
  // only touch refs and the stable setView (via commitPendingView).
  const flushGestureView = useCallback(() => {
    gestureTrace("flush", { pending: pendingViewRef.current ? { ...pendingViewRef.current } : null, frameScheduled: viewFrameRef.current !== null });
    if (viewFrameRef.current !== null) {
      cancelAnimationFrame(viewFrameRef.current.id);
      viewFrameRef.current = null;
    }
    commitPendingView();
    // The gesture's moves stashed their cursor positions (see
    // onPointerMove): the final one commits once here — batched with the
    // view commit above — so the crosshair still lands exactly where the
    // fingers ended up, without one render per input event.
    if (gestureCursorRef.current !== null) {
      setCursorScreen(gestureCursorRef.current);
      gestureCursorRef.current = null;
    }
  }, []);
  const scheduleGestureView = useCallback((next) => {
    const hadFrame = viewFrameRef.current !== null;
    pendingViewRef.current = next;
    gestureTrace("schedule", { next: { ...next }, hadFrame });
    if (viewFrameRef.current === null) {
      // A token, not the bare frame id: the slot is claimed BEFORE
      // requestAnimationFrame runs, so a callback that fires before the
      // id assignment lands (mocked/synchronous rAF) still clears its own
      // slot, and a stale callback can never clear a newer frame's slot.
      const frame = { id: 0 };
      viewFrameRef.current = frame;
      frame.id = requestAnimationFrame(() => {
        gestureTrace("raf-fire", { tokenMatch: viewFrameRef.current === frame, pending: pendingViewRef.current ? { ...pendingViewRef.current } : null });
        if (viewFrameRef.current === frame) viewFrameRef.current = null;
        commitPendingView();
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stable for life: refs + stable setView only; gestureTrace touches refs only.
  }, []);
  // The view gesture math starts from: the pending view while a gesture is
  // coalescing (so a step never applies against a stale committed view —
  // e.g. when a pinch pair rebases mid-gesture), else the committed view.
  const gestureView = () => pendingViewRef.current ?? committedViewRef.current;
  // Stable stash for the gesture cursor (same shape as scheduleGestureView:
  // the assignment lives in the callback, not the render body).
  const stashGestureCursor = useCallback((screen) => {
    gestureCursorRef.current = screen;
  }, []);
  // Unmounting mid-gesture: flush whatever is pending and cancel the frame,
  // so the final view is not lost and no commit fires after teardown.
  useEffect(() => flushGestureView, [flushGestureView]);
  const [spaceDown, setSpaceDown] = useState(false);
  const [canvasSize, setCanvasSize] = useState({ w: 0, h: 0 });
  // The bounds, canvas size, and view the open-time fit last framed,
  // for the resize reframe below: when the canvas changes size after
  // the fit lands while the view is still the fit's, the same bounds
  // are reframed at the new size so the plan stays in view. Cleared on
  // identity change and when a zoom request takes over the view.
  // State, not a ref: the fit blocks read and write it during render
  // (the same adjust-state-during-render pattern as the fit itself).
  const [fitFrame, setFitFrame] = useState(null);
  // Interactive zoom floor while an open-time fit is in effect: a fitted
  // scale can sit far below MIN_SCALE (a very large drawing on a small
  // canvas), and flooring the first wheel zoom at MIN_SCALE would snap
  // the view. Null when no fit is in effect / after a fit at or above
  // MIN_SCALE, where the floor is exactly MIN_SCALE as before. Declared
  // here (ahead of the zoom-request block) because that block now sets
  // it too.
  const [fitFloor, setFitFloor] = useState(null);
  // Scale of the most recent fit (open-time fit, resize reframe, or a
  // zoom-to-rect request). Unlike fitFrame it survives a zoom request
  // taking over the view, so "zoomed past fit" stays measurable after
  // Zoom Extents. Drives the phone immersive trigger below: past-fit
  // zoom enters at fitScale × 1.25 and exits at fitScale × 1.08
  // (hysteresis, so hovering at the boundary cannot flicker chrome).
  const [fitScale, setFitScale] = useState(null);
  const [pastFitZoom, setPastFitZoom] = useState(false);
  // The most recent deliberate zoom-to-rect fit (Zoom Extents / zoom
  // to sheet): {bounds, size, view, whileImmersive}. A zoom request
  // made WHILE immersive is computed against the tall
  // collapsed-chrome canvas; the request itself exits past-fit zoom,
  // chrome returns, and the canvas shrinks out from under the fit —
  // the rect would crop (center visible, edges cut: the #862
  // stranded-center rescue cannot see it). So a fit made while
  // immersive is reframed at the post-chrome size, keeping the
  // rect's containment promise. A zoom request made with chrome up
  // never reframes on resize — the #862 contract stands (a resize
  // after a zoom request does not move the deliberate view).
  // Cleared on identity change; any pan/zoom ends it via the
  // view-equality gate.
  const [rectFitFrame, setRectFitFrame] = useState(null);
  // Immersive overlay state: the Hidden-labels chip expands back into
  // the existing disclosure on tap. Reset whenever immersive ends so
  // re-entering immersive starts from the chip again.
  const [hiddenChipOpen, setHiddenChipOpen] = useState(false);
  if (!immersive && hiddenChipOpen) setHiddenChipOpen(false);
  // Hysteresis band around the fit scale. Render-adjust pattern (the
  // same one the fit blocks use): setState with an unchanged value is
  // a no-op, so gesture bursts stay commit-free unless the band is
  // actually crossed.
  if (fitScale !== null && fitScale > 0) {
    if (!pastFitZoom && view.scale > fitScale * 1.25) setPastFitZoom(true);
    else if (pastFitZoom && view.scale <= fitScale * 1.08) setPastFitZoom(false);
  } else if (pastFitZoom) {
    setPastFitZoom(false);
  }
  const reportedZoomedRef = useRef(null);
  useEffect(() => {
    if (reportedZoomedRef.current !== pastFitZoom) {
      reportedZoomedRef.current = pastFitZoom;
      onZoomedChange?.(pastFitZoom);
    }
  }, [pastFitZoom, onZoomedChange]);

  // Leaving the pipe tool abandons the in-progress run. React's sanctioned
  // "adjust state during render" pattern (no effect) so we don't set state
  // inside an effect body.
  const [prevTool, setPrevTool] = useState(tool);
  if (prevTool !== tool) {
    setPrevTool(tool);
    setGhost(null);
    if (tool !== "pipe") {
      setPipePreview(null);
      setHoverPoint(null);
    }
  }

  // Discipline layers (Visio-style seed): pipes and piping symbols carry a
  // layer; hidden layers are skipped in rendering and hit-testing.
  const layerVisible = useCallback(
    (layer) => (layerVisibility || {})[layer] !== false,
    [layerVisibility],
  );

  // Leaving the Area mode drops any half-traced polygon and the last closed one.
  useEffect(() => {
    if (tool !== "measure-area") {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clearing component-local UI state (never design data) when the active tool changes away from Area, not syncing a derived value.
      setAreaPoints([]);
      setAreaLivePoint(null);
      setAreaResult(null);
    }
  }, [tool]);

  // Leaving the Measure tool clears any in-progress first click and the
  // last completed result. Without this, switching away mid-measurement and
  // back would let a stale measureStart from a different tool session get
  // silently used as the first point of the next measurement.
  useEffect(() => {
    if (tool !== "measure") {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clearing component-local UI state (never design data) when the active tool changes away from Measure, not syncing a derived value.
      setMeasureStart(null);
      setMeasureLivePoint(null);
      setMeasurement(null);
    }
  }, [tool]);


  // Track the visible canvas size so the rulers can track pan/zoom.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => setCanvasSize({ w: el.clientWidth, h: el.clientHeight });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // External "zoom to sheet" requests from the Paper sheets panel: fit the
  // sheet's plan rect in the viewport. React's sanctioned "adjust state
  // during render" pattern (no effect); the nonce makes each request apply
  // once. Waits until the canvas has been measured.
  const [appliedZoomNonce, setAppliedZoomNonce] = useState(0);
  if (zoomRequest && zoomRequest.nonce !== appliedZoomNonce && canvasSize.w > 0 && canvasSize.h > 0) {
    setAppliedZoomNonce(zoomRequest.nonce);
    // Containment-safe floor (fitViewToBounds), never MIN_SCALE: Zoom
    // Extents on a large plan (the FCCU sample needs ~0.12-0.19, below
    // MIN_SCALE) must frame the whole plan, not crop to its center at
    // MIN_SCALE (#862 Check 1). fitViewToBounds derives its floor from
    // the rect itself, so the scale can never clamp above containment.
    const zoomed = fitViewToBounds(zoomRequest.rect, canvasSize, {
      paddingPx: 48,
      maxScale: MAX_SCALE,
    });
    if (zoomed) {
      gestureTrace("setview-zoom-request", { value: { ...zoomed } });
      // A deliberate zoom request takes over the view: the open-time
      // fit's resize reframe (below) must not yank it back.
      setFitFrame(null);
      setRectFitFrame({ bounds: zoomRequest.rect, size: { ...canvasSize }, view: zoomed, whileImmersive: immersive });
      setFitScale(zoomed.scale);
      setView(zoomed);
      // Same interactive-floor bookkeeping as the open-time fit: an
      // extents scale below MIN_SCALE must not snap on first wheel zoom.
      setFitFloor(zoomed.scale < MIN_SCALE ? zoomed.scale : null);
    }
  }

  // Open-time auto-fit: when a design opens (or the open design/level
  // switches), fit the whole drawing in view once instead of opening at
  // the default view cropped to a corner. This applies on ALL viewport
  // sizes — phone and desktop alike (desktop previously never fit, so a
  // large drawing opened showing only its top-left corner). The canvas
  // itself is never remounted on a level switch (its pan/zoom state is
  // deliberately kept alive), so the trigger is the autoFitKey identity
  // threaded down from the screen — it changes on open/switch and is
  // stable across edits. Without a key (standalone mounts) the fit applies
  // once on mount. Same "adjust state during render" pattern as the
  // zoom-to-sheet block above; waits until the canvas has been measured,
  // and a user interaction before it applies cancels it for this identity.
  //
  // Settling rule: an identity settles ONLY when a fit actually lands on
  // non-empty content. An attempt against empty bounds (the design loads
  // asynchronously after mount, so the first measured render usually has
  // nothing to fit) establishes the default view but leaves the identity
  // pending, so content arriving later under the same identity — the
  // async load landing, not an edit — still fits once. Once settled,
  // edits never refit: the view is the user's from then on. A user
  // interaction that MOVES THE VIEW (pan, pinch step, wheel) before the
  // fit lands cancels it for this identity, so a late fit can never yank
  // the view away from work already in progress; a tap/select that
  // leaves the view untouched does not cancel it.
  const autoFitIdentity = autoFitKey ?? "__mount__";
  // Set by the first view-changing gesture on the canvas (pan, pinch
  // step, wheel). An open-time fit that has not applied yet is cancelled
  // by it, so a late fit can never yank the view away from work already
  // in progress. Reset when the auto-fit identity changes (a new
  // design/level opened).
  // Whether the user has taken control of the view (a pan, pinch step,
  // or wheel zoom). A plain tap/select does not set it — the pending
  // open-time fit must still land when the design arrives. A ref, not
  // state: flipping it must never cost a render (the gesture coalescing
  // contract allows zero commits mid-burst), and the fit block below
  // reads it on every render anyway.
  const userNavRef = useRef(false);
  // Settlement belongs to the current activation of an identity, not to a
  // remembered matching string: returning to an earlier identity after a
  // pending one (empty, unmeasured, or cancelled) must fit again, even
  // though that identity settled once before. The marker is invalidated
  // on every identity transition below, alongside the view/floor/
  // navigation reset.
  const [fitSettledIdentity, setFitSettledIdentity] = useState(null);
  const [prevAutoFitIdentity, setPrevAutoFitIdentity] = useState(autoFitIdentity);
  if (prevAutoFitIdentity !== autoFitIdentity) {
    gestureTrace("setview-identity-change", { from: prevAutoFitIdentity, to: autoFitIdentity, viewBefore: { ...view } });
    setPrevAutoFitIdentity(autoFitIdentity);
    userNavRef.current = false;
    // Identity-scoped fit state never leaks into the next design/level:
    // the previous identity's fitted zoom floor belongs to its drawing,
    // not this one. The view returns to the default on every identity
    // change, so a following identity with no fit of its own — empty
    // content, or a fit cancelled before the canvas was measured —
    // cannot inherit the previous fitted view. Settlement is invalidated
    // with it: a later return to this identity is a fresh activation and
    // fits again, instead of being skipped as "already settled".
    setFitSettledIdentity(null);
    setFitFloor(null);
    setFitFrame(null);
    setRectFitFrame(null);
    setFitScale(null);
    setView({ ...DEFAULT_VIEW });
  }
  // Read once per render (after the identity-change reset above) for
  // the fit condition and its trace below.
  const userNav = userNavRef.current;
  if (
    fitSettledIdentity !== autoFitIdentity &&
    prevAutoFitIdentity === autoFitIdentity &&
    canvasSize.w > 0 &&
    canvasSize.h > 0 &&
    !userNav
  ) {
    const fitBounds =
      // Phone only: on a phone-width pane the fit must include deck/platform
      // outlines, or a deck past the walls on the limiting axis hangs
      // outside the visible pane. Desktop keeps designContentBounds so the
      // desktop fit is byte-identical — the structural bounds shrink it
      // (the bottom deck extends the height) and that introduced a desktop
      // deck-label x 720" collision.
      canvasSize.w < PHONE_AUTO_FIT_BREAKPOINT_PX ? designStructuralBounds(design) : designContentBounds(design);
    const fitted = fitViewToBounds(fitBounds, canvasSize, {
      paddingPx: canvasSize.w < PHONE_AUTO_FIT_BREAKPOINT_PX ? 24 : 48,
      maxScale: MAX_SCALE,
    });
    if (fitted) {
      gestureTrace("setview-fit-apply", { fitted: { ...fitted }, userNav, identity: autoFitIdentity, fitSettledBefore: fitSettledIdentity });
      setFitSettledIdentity(autoFitIdentity);
      setFitFrame({ bounds: fitBounds, size: { ...canvasSize }, view: fitted });
      setFitScale(fitted.scale);
      setView(fitted);
      setFitFloor(fitted.scale < MIN_SCALE ? fitted.scale : null);
    } else if (
      view.scale !== DEFAULT_VIEW.scale ||
      view.ox !== DEFAULT_VIEW.ox ||
      view.oy !== DEFAULT_VIEW.oy
    ) {
      // Nothing to fit yet (e.g. an empty level, or the design still
      // loading): establish the default view WITHOUT settling, so content
      // arriving later under this identity still fits once. The guard
      // keeps this from re-setting state on every render while pending.
      setView({ ...DEFAULT_VIEW });
      setFitFloor(null);
    }
  }

  // Resize rescue: the settled fit framed its bounds at the canvas
  // size measured when it landed. If the canvas changes size afterward
  // (layout settling, split toggle, window resize) and the change
  // strands the plan — its center outside the new viewport — reframe
  // the SAME bounds at the new size so the plan is back in view: a fit
  // computed against a pre-settle size otherwise leaves the plan
  // off-screen (#862 Check 1). A resize that keeps the plan's center
  // visible never reframes (the v1 contract: orientation changes and
  // window resizes do not refit), and edits never reframe either: the
  // stored bounds are the fit-time bounds. The view-equality gate is
  // what ends the rescue: any pan, zoom, or zoom request moves the
  // view off the fit's, and from then on the view is the user's. (No
  // ref read or handler state write needed, so gesture bursts keep
  // their zero-commit cadence.)
  const fitCenterScreen = fitFrame
    ? {
        x: view.ox + (fitFrame.bounds.x + fitFrame.bounds.widthIn / 2) * view.scale,
        y: view.oy + (fitFrame.bounds.y + fitFrame.bounds.heightIn / 2) * view.scale,
      }
    : null;
  if (
    fitSettledIdentity === autoFitIdentity &&
    prevAutoFitIdentity === autoFitIdentity &&
    fitFrame &&
    view.scale === fitFrame.view.scale &&
    view.ox === fitFrame.view.ox &&
    view.oy === fitFrame.view.oy &&
    canvasSize.w > 0 &&
    canvasSize.h > 0 &&
    (fitFrame.size.w !== canvasSize.w || fitFrame.size.h !== canvasSize.h) &&
    (fitCenterScreen.x < 0 || fitCenterScreen.x > canvasSize.w || fitCenterScreen.y < 0 || fitCenterScreen.y > canvasSize.h)
  ) {
    const reframed = fitViewToBounds(fitFrame.bounds, canvasSize, {
      paddingPx: canvasSize.w < PHONE_AUTO_FIT_BREAKPOINT_PX ? 24 : 48,
      maxScale: MAX_SCALE,
    });
    if (reframed) {
      setFitFrame({ bounds: fitFrame.bounds, size: { ...canvasSize }, view: reframed });
      setFitScale(reframed.scale);
      setView(reframed);
      setFitFloor(reframed.scale < MIN_SCALE ? reframed.scale : null);
    }
  }

  // Rect-fit containment reframe (immersive only): a zoom-to-rect
  // fit made while immersive promised the whole rect on screen at
  // the tall collapsed-chrome canvas. When chrome returns and the
  // canvas shrinks, reframe the SAME rect at the new size so the
  // promise holds instead of cropping the edges. Fires repeatedly
  // through the 300ms chrome transition (each step keeps the rect
  // contained; the last one lands the final fit). Never fires for a
  // fit made with chrome up, and any pan/zoom ends it via the
  // view-equality gate — from then on the view is the user's.
  if (
    rectFitFrame &&
    rectFitFrame.whileImmersive &&
    !immersive &&
    view.scale === rectFitFrame.view.scale &&
    view.ox === rectFitFrame.view.ox &&
    view.oy === rectFitFrame.view.oy &&
    canvasSize.w > 0 &&
    canvasSize.h > 0 &&
    (rectFitFrame.size.w !== canvasSize.w || rectFitFrame.size.h !== canvasSize.h)
  ) {
    const rectLeft = view.ox + rectFitFrame.bounds.x * view.scale;
    const rectTop = view.oy + rectFitFrame.bounds.y * view.scale;
    const rectRight = rectLeft + rectFitFrame.bounds.widthIn * view.scale;
    const rectBottom = rectTop + rectFitFrame.bounds.heightIn * view.scale;
    if (rectLeft < 0 || rectTop < 0 || rectRight > canvasSize.w || rectBottom > canvasSize.h) {
      const reframed = fitViewToBounds(rectFitFrame.bounds, canvasSize, {
        paddingPx: 48,
        maxScale: MAX_SCALE,
      });
      if (reframed) {
        setRectFitFrame({ bounds: rectFitFrame.bounds, size: { ...canvasSize }, view: reframed, whileImmersive: true });
        setFitScale(reframed.scale);
        setView(reframed);
        setFitFloor(reframed.scale < MIN_SCALE ? reframed.scale : null);
      }
    }
  }

  const toScreen = useCallback(
    (p) => ({ x: view.ox + p.x * view.scale, y: view.oy + p.y * view.scale }),
    [view],
  );
  // Report the plan point at the middle of the visible viewport, so a
  // one-tap Favorites placement lands where the user is looking.
  useEffect(() => {
    if (!onViewCenterChange || !(canvasSize.w > 0) || !(canvasSize.h > 0)) return;
    onViewCenterChange({
      x: (canvasSize.w / 2 - view.ox) / view.scale,
      y: (canvasSize.h / 2 - view.oy) / view.scale,
    });
  }, [onViewCenterChange, view, canvasSize]);

    // Pointing policy (D2 fix round 2 — mixed-gesture audit): toPlan maps
    // through the COMMITTED (rendered) view, never the pending gesture
    // view. The user aims at what they can see, and the pending view is
    // not painted yet — mapping a click through it would silently shift
    // hit-testing and drawing coordinates under the cursor (a hidden
    // coordinate change). A pointerdown therefore does NOT flush a pending
    // wheel/pinch zoom first. The pan drag origin is the exception: it is
    // captured from the effective view (see handlePointerDownAction)
    // because a pan is a view gesture whose own moves chain through
    // gestureView(), not a pointing gesture.
    const toPlan = useCallback(
      (s) => ({ x: (s.x - view.ox) / view.scale, y: (s.y - view.oy) / view.scale }),
      [view],
    );

  const snapTargets = useMemo(() => {
    const pts = [];
    for (const w of design.walls) pts.push(w.a, w.b);
    return pts;
  }, [design.walls]);

  const snapTargetsExcluding = useCallback(
    (excludeIds) => snapTargets.filter((_, i) => !excludeIds.has(Math.floor(i / 2))),
    [snapTargets],
  );

  // Midpoint object-snap (TrueView parity, scoped 2026-09-30): every place
  // endpoint snapping already applies also offers each wall's midpoint —
  // one entry per wall, so the same per-wall exclude-by-index trick used
  // for endpoints (two entries per wall) works here unchanged.
  const midpointTargets = useMemo(
    () => design.walls.map((w) => ({ x: (w.a.x + w.b.x) / 2, y: (w.a.y + w.b.y) / 2 })),
    [design.walls],
  );

  const midpointTargetsExcluding = useCallback(
    (excludeIds) => midpointTargets.filter((_, i) => !excludeIds.has(i)),
    [midpointTargets],
  );

  const eventPoint = useCallback(
    (e) => {
      const rect = svgRef.current.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    },
    [],
  );

  // Visio-style grid: spacing comes from the design settings, snapping is
  // on unless the user turned it off. Documents saved before the toggle
  // existed get snap enabled via the `!== false` fallback.
  const gridIn = design.settings.gridIn > 0 ? design.settings.gridIn : DEFAULT_GRID_IN;
  const snapEnabled = design.settings.snapEnabled !== false;
  const snapOptions = useMemo(
    () => ({ gridIn, snapToGrid: snapEnabled }),
    [gridIn, snapEnabled],
  );

  // ---- hit testing (plan inches) ----
  // Point-in-rotated-rectangle test shared by furniture and symbol hits.
  const pointInFootprint = useCallback((plan, x, y, widthIn, depthIn, rotationDeg) => {
    const corners = rotatedFootprintCorners({ x, y, widthIn, depthIn, rotationDeg });
    for (let k = 0; k < 4; k += 1) {
      const p1 = corners[k];
      const p2 = corners[(k + 1) % 4];
      const cross = (p2.x - p1.x) * (plan.y - p1.y) - (p2.y - p1.y) * (plan.x - p1.x);
      if (cross < 0) return false;
    }
    return true;
  }, []);

  // Repeated clicks at the same spot cycle through a placed opening and the
  // wall it sits in, so either one can be picked without moving the cursor.
  const stackCycleRef = useRef(null);
  const houseMoveRef = useRef(null);
  const houseMoveSeqRef = useRef(0);
  const cycleStackedHit = useCallback(
    (plan, hit) => {
      const stack = [];
      if (hit?.kind === "opening" || hit?.kind === "wall") {
        const tolIn = HIT_TOLERANCE_PX / view.scale;
        const opening = design.openings.find((o) => o.id === hit.id);
        const openingSpan = opening && openingEndpoints(opening, design.walls);
        if (openingSpan) {
          stack.push({ kind: "opening", id: opening.id });
          const wall = openingSpan.wall;
          if (distancePointToSegment(plan, wall.a, wall.b) < tolIn) stack.push({ kind: "wall", id: wall.id });
        } else if (hit.kind === "wall") {
          const wall = design.walls.find((w) => w.id === hit.id);
          if (wall) stack.push({ kind: "wall", id: wall.id });
        }
      }
      if (stack.length < 2) {
        stackCycleRef.current = null;
        return hit;
      }
      const key = stack.map((s) => `${s.kind}:${s.id}`).join("|");
      const prev = stackCycleRef.current;
      const tolIn = HIT_TOLERANCE_PX / view.scale;
      const sameSpot = prev && prev.key === key && Math.hypot(prev.x - plan.x, prev.y - plan.y) < tolIn;
      const index = sameSpot ? (prev.index + 1) % stack.length : 0;
      stackCycleRef.current = { key, x: plan.x, y: plan.y, index };
      return stack[index];
    },
    [design, view.scale],
  );

  const hitTest = useCallback(
    (plan) => {
      const tolIn = HIT_TOLERANCE_PX / view.scale;
      // furniture first (topmost)
      for (let i = design.furniture.length - 1; i >= 0; i -= 1) {
        const f = design.furniture[i];
        const entry = getCatalogEntry(f.catalogId);
        if (!entry) continue;
        const { widthIn, depthIn } = pieceSize(f);
        if (pointInFootprint(plan, f.x, f.y, widthIn, depthIn, f.rotationDeg)) {
          return { kind: "furniture", id: f.id };
        }
      }
      // piping symbols (hidden layers are skipped)
      for (let i = (design.symbols || []).length - 1; i >= 0; i -= 1) {
        const s = design.symbols[i];
        if (!layerVisible(s.layer)) continue;
        const symbol = findSymbol(s.domain, s.symbolId);
        if (!symbol || symbol.rack) continue; // racks are hit last (see below)
        if (pointInFootprint(plan, s.x, s.y, s.widthIn ?? symbol.widthIn, s.depthIn ?? symbol.depthIn, s.rotationDeg)) {
          return { kind: "symbol", id: s.id };
        }
      }
      // pipe runs
      for (let i = (design.pipes || []).length - 1; i >= 0; i -= 1) {
        const run = design.pipes[i];
        if (!layerVisible(run.layer)) continue;
        const pts = run.points || [];
        for (let k = 1; k < pts.length; k += 1) {
          if (distancePointToSegment(plan, pts[k - 1], pts[k]) < tolIn + 4) {
            return { kind: "pipe", id: run.id };
          }
        }
      }
      // Racks carry pipes and stand over equipment, so anything on or under
      // a rack wins; the rack itself is hit only where nothing else is.
      for (let i = (design.symbols || []).length - 1; i >= 0; i -= 1) {
        const s = design.symbols[i];
        if (!layerVisible(s.layer)) continue;
        const symbol = findSymbol(s.domain, s.symbolId);
        if (!symbol?.rack) continue;
        if (pointInFootprint(plan, s.x, s.y, s.widthIn ?? symbol.widthIn, s.depthIn ?? symbol.depthIn, s.rotationDeg)) {
          return { kind: "symbol", id: s.id };
        }
      }
      // Phase 3: org charts — hit the laid-out bounding box. The anchor is
      // the top-center of the tree, so the box spans chart.x ± width/2.
      for (let i = (design.orgCharts || []).length - 1; i >= 0; i -= 1) {
        const chart = design.orgCharts[i];
        const layout = layoutOrgChart(chart.nodes);
        const w = Math.max(layout.widthIn, ORG_CHART_METRICS.boxWidthIn);
        const h = Math.max(layout.heightIn, ORG_CHART_METRICS.boxHeightIn);
        if (
          plan.x >= chart.x - w / 2 - tolIn &&
          plan.x <= chart.x + w / 2 + tolIn &&
          plan.y >= chart.y - tolIn &&
          plan.y <= chart.y + h + tolIn
        ) {
          return { kind: "orgchart", id: chart.id };
        }
      }
      // Printable sheets: hit the frame edges only (not the interior), so a
      // sheet covering the plan never swallows clicks meant for the content
      // inside it. Sheets sit below walls/openings in hit priority.
      for (let i = (design.sheets || []).length - 1; i >= 0; i -= 1) {
        const sheet = design.sheets[i];
        const b = sheetPlanBounds(sheet);
        const corners = [
          { x: b.x, y: b.y },
          { x: b.x + b.widthIn, y: b.y },
          { x: b.x + b.widthIn, y: b.y + b.heightIn },
          { x: b.x, y: b.y + b.heightIn },
        ];
        for (let k = 1; k <= 4; k += 1) {
          if (distancePointToSegment(plan, corners[k - 1], corners[k % 4]) < tolIn + 4) {
            return { kind: "sheet", id: sheet.id };
          }
        }
      }
      for (let i = decksOf(design).length - 1; i >= 0; i -= 1) {
        const deck = decksOf(design)[i];
        const x0 = Math.min(deck.a.x, deck.b.x);
        const x1 = Math.max(deck.a.x, deck.b.x);
        const y0 = Math.min(deck.a.y, deck.b.y);
        const y1 = Math.max(deck.a.y, deck.b.y);
        const edges = [
          [{ x: x0, y: y0 }, { x: x1, y: y0 }],
          [{ x: x1, y: y0 }, { x: x1, y: y1 }],
          [{ x: x1, y: y1 }, { x: x0, y: y1 }],
          [{ x: x0, y: y1 }, { x: x0, y: y0 }],
        ];
        if (edges.some(([p, q]) => distancePointToSegment(plan, p, q) < tolIn + 4)) {
          return { kind: "deck", id: deck.id };
        }
      }
      // openings (gaps on walls) beat the wall line they sit on, so a
      // placed door or window stays selectable; wall endpoint handles are
      // checked before hit-testing, so wall stretching is unaffected.
      let bestOpening = null;
      let bestOpeningD = tolIn + 6;
      for (const opening of design.openings) {
        const span = openingEndpoints(opening, design.walls);
        if (!span) continue;
        const d = distancePointToSegment(plan, span.g1, span.g2);
        if (d < bestOpeningD) { bestOpeningD = d; bestOpening = opening; }
      }
      if (bestOpening) return { kind: "opening", id: bestOpening.id };
      let best = null;
      let bestD = tolIn;
      for (const wall of design.walls) {
        const d = distancePointToSegment(plan, wall.a, wall.b);
        if (d < bestD) { bestD = d; best = wall; }
      }
      if (best) return { kind: "wall", id: best.id };
      // rooms — the interior selects the room; walls still win on the
      // shared edges above, so wall editing is unaffected.
      for (let i = design.rooms.length - 1; i >= 0; i -= 1) {
        const room = design.rooms[i];
        if (
          pointInPolygon(plan, room.polygon) ||
          distancePointToPolygonEdge(plan, room.polygon) < tolIn
        ) {
          return { kind: "room", id: room.id };
        }
      }
      return null;
    },
    [design, view.scale, layerVisible, pointInFootprint],
  );

  // ---- pointer handlers ----
  // Mouse-following placement ghost: a semi-transparent preview of the
  // object the active tool would place at the cursor, snapped exactly like
  // the click-commit path. Preview-only state — never dispatched, so
  // cursor tracking can never write to the design document or the undo
  // stack. Walls draw their segment preview during the drag instead, so
  // the ghost only marks the snapped anchor where the wall would start.
  const computeGhost = (screen) => {
    const plan = toPlan(screen);
    if (tool === "room") {
      const template = getRoomTemplate(pendingRoomTemplate);
      if (!template) return null;
      const { point } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      return {
        kind: "room",
        label: template.label,
        widthIn: template.widthIn,
        depthIn: template.depthIn,
        polygon: ghostRoomPolygon(template, point),
      };
    }
    if (tool === "door" || tool === "window") {
      const span = ghostOpeningSpan(design.walls, plan, {
        widthIn: OPENING_DEFAULTS[tool].widthIn,
        gridIn,
        snapOffset: snapEnabled,
        tolIn: HIT_TOLERANCE_PX / view.scale + 6,
        type: tool,
      });
      if (!span) return null;
      return { kind: "opening", type: tool, ...span };
    }
    if (tool === "furniture") {
      if (!pendingCatalogId) return null;
      const entry = getCatalogEntry(pendingCatalogId);
      if (!entry) return null;
      const { point } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      return {
        kind: "footprint",
        label: entry.label,
        x: point.x,
        y: point.y,
        widthIn: entry.widthIn,
        depthIn: entry.depthIn,
        rotationDeg: 0,
      };
    }
    if (tool === "piping" || tool === "symbol") {
      if (!pendingSymbol) return null;
      const symbol = findSymbol(pendingSymbol.domain, pendingSymbol.symbolId);
      if (!symbol) return null;
      const { point } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      return {
        kind: "footprint",
        label: symbol.label,
        x: point.x,
        y: point.y,
        widthIn: symbol.widthIn,
        depthIn: symbol.depthIn,
        rotationDeg: 0,
      };
    }
    if (tool === "orgchart") {
      const { point } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      return { kind: "orgchart", x: point.x, y: point.y };
    }
    if (tool === "custom-shape" && pendingCustomShape) {
      const { point } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      const widthIn = pendingCustomShape.bounds?.widthIn || 0;
      const heightIn = pendingCustomShape.bounds?.heightIn || 0;
      return {
        kind: "custom-shape",
        x: point.x - widthIn / 2,
        y: point.y - heightIn / 2,
        widthIn,
        heightIn,
        label: pendingCustomShape.name,
      };
    }
    if (tool === "wall" || tool === "wallrect" || tool === "deck") {
      const { point } = snapPoint(plan, { ...snapOptions, snapTargets, snapMidpoints: midpointTargets, snapRadiusIn: 9 });
      return { kind: "anchor", x: point.x, y: point.y };
    }
    return null;
  };
  // Commit the in-progress pipe run (double-click / Enter). Near-duplicate
  // consecutive vertices are collapsed by the document operation.
  const commitPipeRun = useCallback(() => {
    if (!pipePreview || pipePreview.length < 2) {
      setPipePreview(null);
      setHoverPoint(null);
      return;
    }
    try {
      dispatch({ type: "ADD_PIPE_RUN", points: pipePreview });
    } catch {
      // too short / invalid — drop it silently like short walls
    }
    setPipePreview(null);
    setHoverPoint(null);
  }, [pipePreview, dispatch]);

  // Deferred-tap dispatcher. Touch taps on tap-commit tools wait for
  // pointerup: if a second finger lands first, trackTouchDown starts a pinch
  // and discards the tap. Only a value snapshot is held, never the event.
  const onPointerDown = (e) => {
    // FR1/FR2: a fresh press starts a new gesture for this pointer —
    // clear a stale capture-loss flag (pointerIds are reused after
    // release).
    deadPointersRef.current.delete(e.pointerId);
    gestureTrace("pointerdown", {
      trusted: e.isTrusted, button: e.button, pointerId: e.pointerId, pointerType: e.pointerType,
      x: e.clientX, y: e.clientY, target: e.target ? `${e.target.tagName}${e.target.getAttribute?.("data-testid") ? `#${e.target.getAttribute("data-testid")}` : ""}` : null,
      tool, spaceDown, dragKind: drag?.kind ?? null, gestureView: { ...gestureView() },
    });
    // Only a drawing/placement tool claims the view on pointerdown: a
    // shape started on the empty canvas must not be yanked by a late
    // fit. A select/pan tap does not move the view, so it must not cancel
    // the pending open-time fit either — the fit still lands when the
    // design arrives (Jason's S26+ report, 2026-11-23: the canvas "opens
    // zoomed in" because his first tap cancelled the fit before the
    // design loaded). A gesture that actually moves the view (pinch step,
    // pan drag, wheel) sets userNavRef where the view changes, below.
    if (tool !== "select" && tool !== "pan") userNavRef.current = true;
    // Capture the pointer to the canvas so move/up keep flowing when the
    // pointer leaves the element mid-gesture (edge-following while drawing,
    // releasing outside after a drag). Touch already has implicit capture;
    // this covers the mouse.
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Not implemented (jsdom) or a stale pointer id — gestures still work,
      // just without off-element tracking.
    }
    if (trackTouchDown(e)) return;
    // FR2: this down owns whatever single-pointer gesture follows
    // (pan, draw, tap) — see dragPointerRef. Set after the pinch
    // check: a pinch finger returns above and owns no single drag.
    dragPointerRef.current = e.pointerId;
    if (e.pointerType === "touch" && TAP_COMMIT_TOOLS.has(tool)) {
      // Snapshot the tap; the action body only needs these fields.
      const snap = { clientX: e.clientX, clientY: e.clientY, button: e.button, shiftKey: e.shiftKey };
      pendingTap.current = { pointerId: e.pointerId, run: () => handlePointerDownAction(snap) };
      return;
    }
    handlePointerDownAction(e);
  };

  const handlePointerDownAction = (e) => {
    if (e.button === 1 || tool === "pan" || spaceDown) {
      // D2 fix round 2 (mixed-gesture P1): the pan origin is captured
      // from the EFFECTIVE view (gestureView), not the committed view.
      // A wheel zoom may be pending (scheduled, not yet committed) when
      // the pointer lands; capturing the committed offsets would bake the
      // stale origin into the drag, and the next move would overwrite the
      // wheel's anchor correction with ox = staleOx + dx. The effective
      // view is the pending zoom when one exists, so the pan chains
      // exactly from it — no jump, no lost anchor.
      const gv = gestureView();
      const start = eventPoint(e);
      setDrag({ kind: "pan", start, ox: gv.ox, oy: gv.oy });
      lastPanPointRef.current = start;
      gestureTrace("pan-start", { drag: { kind: "pan", start: { ...start }, ox: gv.ox, oy: gv.oy }, gestureView: { ...gv } });
      return;
    }
    if (e.button !== 0) return;
    const plan = toPlan(eventPoint(e));

    // Scale calibration: record raw clicks on the background image (no snapping).
    if (tool === "calibrate") {
      if (design.underlay) dispatch({ type: "ADD_CALIBRATION_POINT", point: plan });
      return;
    }
    // Measure, Area mode: each click adds a corner; a click on the first
    // corner (once there are three) closes the shape. A click after a closed
    // shape starts a new one. Never dispatched.
    if (tool === "measure-area") {
      const { point } = snapPoint(plan, { ...snapOptions, snapTargets, snapMidpoints: midpointTargets, snapRadiusIn: 9 });
      if (areaPoints.length >= 3 && Math.hypot(point.x - areaPoints[0].x, point.y - areaPoints[0].y) <= 9) {
        setAreaResult(areaPoints);
        setAreaPoints([]);
        setAreaLivePoint(null);
      } else {
        setAreaResult(null);
        setAreaPoints([...areaPoints, point]);
        setAreaLivePoint(point);
      }
      return;
    }
    // Measure: click two points, see the distance. Never dispatched — a
    // pure read, nothing in the design document changes. A third click
    // starts a brand-new measurement rather than chaining off the last
    // point, matching TrueView's MEASUREGEOM Distance behavior.
    if (tool === "measure") {
      const { point } = snapPoint(plan, { ...snapOptions, snapTargets, snapMidpoints: midpointTargets, snapRadiusIn: 9 });
      if (!measureStart) {
        setMeasureStart(point);
        setMeasureLivePoint(point);
        setMeasurement(null);
      } else {
        setMeasurement({ a: measureStart, b: point });
        setMeasureStart(null);
        setMeasureLivePoint(null);
      }
      return;
    }
    if (tool === "wall") {
      const exclude = new Set();
      const { point } = snapPoint(plan, { ...snapOptions, snapTargets, snapMidpoints: midpointTargets, snapRadiusIn: 9 });
      setDrag({ kind: "draw-wall", a: point, exclude });
      setDrawPreview({ kind: "wall", a: point, b: point });
      return;
    }
    if (tool === "wallrect") {
      const exclude = new Set();
      const { point } = snapPoint(plan, { ...snapOptions, snapTargets, snapMidpoints: midpointTargets, snapRadiusIn: 9 });
      setDrag({ kind: "draw-wall-rect", a: point, exclude });
      setDrawPreview({ kind: "wall-rect", a: point, b: point });
      return;
    }
    if (tool === "deck") {
      const { point } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      setDrag({ kind: "draw-deck", a: point });
      setDrawPreview({ kind: "wall-rect", a: point, b: point });
      return;
    }
    if (tool === "room") {
      const { point } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      dispatch({ type: "ADD_ROOM", templateId: pendingRoomTemplate, at: point });
      return;
    }
    if (tool === "door" || tool === "window") {
      const tolIn = HIT_TOLERANCE_PX / view.scale + 6;
      let best = null;
      let bestD = tolIn;
      for (const wall of design.walls) {
        const d = distancePointToSegment(plan, wall.a, wall.b);
        // <= (not <): when walls overlap, the opening must land on the
        // topmost one — walls paint in array order, so an opening on a
        // lower duplicate would be painted over by the upper wall's solid
        // line and never be visible (yet still count in the summary).
        if (d <= bestD) { bestD = d; best = wall; }
      }
      if (best) {
        const rawOffset = offsetAlongWall(plan, best);
        dispatch({
          type: "ADD_OPENING",
          wallId: best.id,
          openingType: tool,
          // Visio-style: the opening's position along the wall rounds to
          // the grid when snapping is on.
          offsetIn: snapEnabled ? snapScalar(rawOffset, gridIn) : rawOffset,
        });
      }
      return;
    }
    if (tool === "furniture") {
      if (!pendingCatalogId) return;
      const { point } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      dispatch({ type: "PLACE_FURNITURE", catalogId: pendingCatalogId, x: point.x, y: point.y });
      return;
    }
    // Phase 2: piping mode — click to append polyline vertices (grid
    // snapped, then orthogonally locked to the previous vertex when the
    // ortho option is on). Double-click or Enter commits the run.
    if (tool === "pipe") {
      const { point } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      // A nearby equipment nozzle wins over grid/ortho snapping so the run
      // ends exactly on the connection anchor.
      const nozzle = nearestVisibleConnectionAnchor(design, plan, ANCHOR_SNAP_PX / view.scale, layerVisible);
      setPipePreview((prev) => {
        const next = prev ? [...prev] : [];
        const last = next[next.length - 1];
        const snapped = nozzle
          ? { x: nozzle.x, y: nozzle.y }
          : last && orthoSnap ? applyOrthoSnap(last, point) : point;
        return [...next, snapped];
      });
      return;
    }
    if (tool === "piping" || tool === "symbol") {
      if (!pendingSymbol) return;
      const { point } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      dispatch({ type: "PLACE_SYMBOL", x: point.x, y: point.y });
      return;
    }
    // Phase 3: org chart — click to place a new chart (it starts with one
    // placeholder person; the panel edits people and reporting lines).
    if (tool === "orgchart") {
      const { point } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      dispatch({ type: "ADD_ORG_CHART", x: point.x, y: point.y });
      return;
    }
    // Saved shape from the user's library: click to drop a copy, centered on
    // the click the way any other drop-in shape behaves.
    if (tool === "custom-shape") {
      const { point } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      dispatch({ type: "PLACE_CUSTOM_SHAPE", x: point.x, y: point.y });
      return;
    }
    if (tool === "erase") {
      const hit = hitTest(plan);
      if (hit) dispatch({ type: "DELETE_OBJECT", target: hit });
      return;
    }
    // select tool
    // shift-click toggles furniture in the multi-selection (Visio-style)
    if (e.shiftKey) {
      const hit = hitTest(plan);
      if (hit?.kind === "furniture") {
        dispatch({ type: "TOGGLE_MULTI_SELECT", target: hit });
      } else {
        dispatch({ type: "CLEAR_SELECTION" });
      }
      return;
    }
    // endpoint handles first
    if (selection?.kind === "wall") {
      const wall = design.walls.find((w) => w.id === selection.id);
      if (wall) {
        const tolIn = HIT_TOLERANCE_PX / view.scale;
        for (const end of ["a", "b"]) {
          if (Math.hypot(plan.x - wall[end].x, plan.y - wall[end].y) < tolIn) {
            const otherEnd = end === "a" ? wall.b : wall.a;
            setDrag({
              kind: "wall-endpoint", wallId: wall.id, end,
              exclude: new Set([design.walls.indexOf(wall)]),
              fixed: otherEnd,
            });
            return;
          }
        }
      }
    }
    // Visio-style rotation handle on the selected piece or symbol
    const rotatable = rotatableSelection();
    if (rotatable) {
      const h = rotationHandlePoint(rotatable, view.scale);
      if (Math.hypot(plan.x - h.x, plan.y - h.y) < HIT_TOLERANCE_PX / view.scale) {
        setDrag({ kind: "rotate", target: rotatable.kind, id: rotatable.id, center: { x: rotatable.x, y: rotatable.y } });
        return;
      }
    }
    // door flip handles (checked before the opening's end resize handles)
    const doorSel = selectedDoorFrame();
    if (doorSel) {
      const pts = doorHandlePoints(doorSel.frame, view.scale);
      const tolIn = 9 / view.scale;
      for (const [part, p] of [["swing", pts.flipSwing], ["hinge", pts.flipHinge]]) {
        if (Math.hypot(plan.x - p.x, plan.y - p.y) < tolIn) {
          dispatch({ type: "FLIP_DOOR", openingId: doorSel.door.id, part });
          return;
        }
      }
    }
    // corner resize handles on the selected furniture piece (centered resize)
    if (selection?.kind === "furniture") {
      const piece = design.furniture.find((f) => f.id === selection.id);
      if (piece) {
        const { widthIn, depthIn } = pieceSize(piece);
        const corners = rotatedFootprintCorners({
          x: piece.x, y: piece.y, widthIn, depthIn, rotationDeg: piece.rotationDeg,
        });
        const tolIn = HIT_TOLERANCE_PX / view.scale;
        if (corners.some((c) => Math.hypot(plan.x - c.x, plan.y - c.y) < tolIn)) {
          setDrag({ kind: "resize-furniture", id: piece.id });
          return;
        }
      }
    }
    // end handles on the selected opening: the dragged edge follows the
    // pointer while the far edge stays anchored
    if (selection?.kind === "opening") {
      const opening = design.openings.find((o) => o.id === selection.id);
      const span = opening && openingEndpoints(opening, design.walls);
      if (span) {
        const tolIn = HIT_TOLERANCE_PX / view.scale;
        const nearStart = Math.hypot(plan.x - span.g1.x, plan.y - span.g1.y) < tolIn;
        const nearEnd = !nearStart && Math.hypot(plan.x - span.g2.x, plan.y - span.g2.y) < tolIn;
        if (nearStart || nearEnd) {
          const edge = nearStart ? "start" : "end";
          const edgeOffset = nearStart ? opening.offsetIn : opening.offsetIn + opening.widthIn;
          setDrag({
            kind: "resize-opening",
            id: opening.id,
            edge,
            moved: false,
            // pointer-to-handle offset along the wall, preserved so the
            // handle never jumps to the cursor when the drag starts.
            grab: offsetAlongWall(plan, span.wall) - edgeOffset,
          });
          return;
        }
      }
    }
    const hit = cycleStackedHit(plan, hitTest(plan));
    // Touch: a drag pans unless it starts on the already-selected entity —
    // tap selects first, then drag the selection to move it. On a phone
    // the fitted plot leaves almost no empty background to start a pan
    // from, so letting any unselected hit start a move-drag makes "drag
    // to pan" (the HUD's promise, and Jason's S26+ report 2026-11-23)
    // unreachable. Mouse behavior is unchanged.
    if (
      e.pointerType === "touch" &&
      hit &&
      !hitMovesWithSelection(design, selection, hit) &&
      !(selection && hit.kind === selection.kind && hit.id === selection.id)
    ) {
      // Same effective-view origin as the mouse pan branch above (D2 fix
      // round 2): a pending wheel zoom must not be overwritten by the
      // drag's first move.
      const gv = gestureView();
      const touchPanStart = eventPoint(e);
      setDrag({ kind: "pan", start: touchPanStart, ox: gv.ox, oy: gv.oy });
      lastPanPointRef.current = touchPanStart;
      gestureTrace("pan-start", { drag: { kind: "pan", start: { ...touchPanStart }, ox: gv.ox, oy: gv.oy }, gestureView: { ...gv }, touch: true });
      dispatch({ type: "SELECT", selection: hit });
      return;
    }
    if (hitMovesWithSelection(design, selection, hit)) {
      houseMoveSeqRef.current += 1;
      houseMoveRef.current = { origin: plan, applied: { x: 0, y: 0 }, key: `move-house:${houseMoveSeqRef.current}` };
      setDrag({ kind: "move-house" });
      return;
    }
    if (hit?.kind === "furniture") {
      dispatch({ type: "SELECT", selection: hit });
      setDrag({ kind: "move-furniture", id: hit.id, moved: false });
      return;
    }
    // Phase 2: piping symbol — click to select, drag to move.
    if (hit?.kind === "symbol") {
      dispatch({ type: "SELECT", selection: hit });
      setDrag({ kind: "move-symbol", id: hit.id, moved: false });
      return;
    }
    // Phase 3: org chart — click to select, drag to move the whole diagram.
    if (hit?.kind === "orgchart") {
      dispatch({ type: "SELECT", selection: hit });
      setDrag({ kind: "move-orgchart", id: hit.id, moved: false });
      return;
    }
    // Printable sheet — click to select, drag the frame edges to reposition.
    if (hit?.kind === "sheet") {
      const sheet = (design.sheets || []).find((s) => s.id === hit.id);
      dispatch({ type: "SELECT", selection: hit });
      if (sheet) {
        setDrag({ kind: "move-sheet", id: hit.id, dx: plan.x - sheet.x, dy: plan.y - sheet.y });
      }
      return;
    }
    if (hit?.kind === "deck") {
      dispatch({ type: "SELECT", selection: hit });
      return;
    }
    // Placed opening — click to select, drag along its wall to reposition.
    if (hit?.kind === "opening") {
      const opening = design.openings.find((o) => o.id === hit.id);
      dispatch({ type: "SELECT", selection: hit });
      const span = opening && openingEndpoints(opening, design.walls);
      if (span) {
        setDrag({
          kind: "move-opening",
          id: hit.id,
          moved: false,
          // pointer-to-opening-start offset along the wall, preserved so
          // the opening never jumps to the cursor when the drag starts.
          grab: offsetAlongWall(plan, span.wall) - opening.offsetIn,
        });
      }
      return;
    }
    // Wall body — click to select, drag to move the whole wall rigidly.
    // This sits AFTER the endpoint-handle check above, so grabbing an
    // endpoint still stretches the wall; only a hit on the body translates
    // it. The grab offset is kept (as with rooms) so the wall never jumps
    // its endpoint to the cursor when the drag starts.
    if (hit?.kind === "wall") {
      const wall = design.walls.find((w) => w.id === hit.id);
      dispatch({ type: "SELECT", selection: hit });
      if (wall) {
        setDrag({
          kind: "move-wall",
          id: hit.id,
          moved: false,
          grabX: plan.x - wall.a.x,
          grabY: plan.y - wall.a.y,
          last: { x: wall.a.x, y: wall.a.y },
        });
      }
      return;
    }
    // Placed room — click to select, drag to move the room and its walls.
    if (hit?.kind === "room") {
      const room = (design.rooms || []).find((r) => r.id === hit.id);
      dispatch({ type: "SELECT", selection: hit });
      if (room) {
        const anchor = roomAnchor(room.polygon);
        setDrag({
          kind: "move-room",
          id: hit.id,
          moved: false,
          grabX: plan.x - anchor.x,
          grabY: plan.y - anchor.y,
          last: anchor,
        });
      }
      return;
    }
    // Phase 2: pipe vertex handles — drag a vertex of the selected run.
    if (selection?.kind === "pipe") {
      const run = (design.pipes || []).find((p) => p.id === selection.id);
      if (run) {
        const tolIn = HIT_TOLERANCE_PX / view.scale + 2;
        const index = (run.points || []).findIndex(
          (v) => Math.hypot(plan.x - v.x, plan.y - v.y) < tolIn,
        );
        if (index >= 0) {
          setDrag({ kind: "move-pipe-vertex", pipeId: run.id, index });
          return;
        }
      }
    }
    // Background underlay: drag to reposition when unlocked. The image sits
    // beneath everything, so plan objects take precedence in hit-testing.
    if (design.underlay && !design.underlay.locked && underlayContainsPoint(design.underlay, plan)) {
      dispatch({ type: "SELECT", selection: null });
      setDrag({
        kind: "move-underlay",
        dx: plan.x - design.underlay.x,
        dy: plan.y - design.underlay.y,
      });
      return;
    }
    // Touch: a drag starting on empty background pans the canvas — the phone
    // equivalent of space+drag / the Pan tool on desktop. (Tap behavior is
    // unchanged: the SELECT below still fires on pointerdown.)
    if (e.pointerType === "touch" && !hit) {
      // Effective-view origin (D2 fix round 2) — see the mouse pan branch.
      const gv = gestureView();
      const touchPanStart = eventPoint(e);
      setDrag({ kind: "pan", start: touchPanStart, ox: gv.ox, oy: gv.oy });
      lastPanPointRef.current = touchPanStart;
      gestureTrace("pan-start", { drag: { kind: "pan", start: { ...touchPanStart }, ox: gv.ox, oy: gv.oy }, gestureView: { ...gv }, touch: true, emptyBackground: true });
    }
    dispatch({ type: "SELECT", selection: hit });
  };

  const onPointerMove = (e) => {
    // FR1/FR2: a pointer whose capture was lost mid-gesture is dead —
    // its drag was torn down, but the `drag` state below still shows
    // the old drag until the next render (see deadPointersRef). Bail
    // before arming or panning so no move after the loss can move the
    // view.
    if (deadPointersRef.current.has(e.pointerId)) return;
    const screen = eventPoint(e);
    // A move consumed by an active pinch stashes its cursor instead of
    // writing state: the view already rides the coalesced frame, and a
    // cursor write here would re-render the whole canvas once per input
    // event — the production defect this gesture work exists to kill.
    if (trackTouchMove(e)) {
      stashGestureCursor(screen);
      return;
    }
    // FR1: a move from a phone-overview tag press arms the pan here —
    // pointer capture lives on the svg, so tag moves retarget to the
    // svg and never reach the tag's own move handler in a real
    // browser. (No-op unless a tag press is waiting to arm.)
    maybeArmTagPan(e);
    // One-finger touch pan: same treatment — the crosshair is suppressed
    // during pan anyway, so only the view needs the frame cadence.
    if (e.pointerType === "touch" && drag?.kind === "pan") {
      stashGestureCursor(screen);
      userNavRef.current = true; // a pan moves the view: cancels the pending fit
      lastPanPointRef.current = screen;
      const v = gestureView();
      const next = { ...v, ox: drag.ox + (screen.x - drag.start.x), oy: drag.oy + (screen.y - drag.start.y) };
      gestureTrace("pan-move", { touch: true, drag: { start: { ...drag.start }, ox: drag.ox, oy: drag.oy }, screen: { ...screen }, gestureView: { ...v }, scheduled: { ...next } });
      scheduleGestureView(next);
      return;
    }
    setCursorScreen(screen); // CAD crosshair follows every move
    // Pipe tool rubber band: track the cursor even without a drag so the
    // in-progress run previews the next segment and its length.
    if (tool === "pipe" && !drag) {
      const plan = toPlan(screen);
      const { point } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      const nozzle = nearestVisibleConnectionAnchor(design, plan, ANCHOR_SNAP_PX / view.scale, layerVisible);
      const last = pipePreview?.[pipePreview.length - 1];
      setHoverPoint(nozzle ? { x: nozzle.x, y: nozzle.y } : last && orthoSnap ? applyOrthoSnap(last, point) : point);
      return;
    }
    // Measure, Area mode: the live corner follows the cursor while a shape is open.
    if (tool === "measure-area" && areaPoints.length > 0 && !drag) {
      const plan = toPlan(screen);
      const { point } = snapPoint(plan, { ...snapOptions, snapTargets, snapMidpoints: midpointTargets, snapRadiusIn: 9 });
      setAreaLivePoint(point);
      return;
    }
    // Measure tool: after the first click, the live second point follows
    // the cursor (snapped the same way the first click was) until the
    // second click commits it.
    if (tool === "measure" && measureStart && !drag) {
      const plan = toPlan(screen);
      const { point } = snapPoint(plan, { ...snapOptions, snapTargets, snapMidpoints: midpointTargets, snapRadiusIn: 9 });
      setMeasureLivePoint(point);
      return;
    }
    // Placement ghost follows the mouse while a placement tool is active.
    if (!drag) {
      setGhost(computeGhost(screen));
      return;
    }
    if (drag.kind === "pan") {
      // D2 fix round, Gate 5: the mouse pan drag used to call setView on
      // every pointermove, re-rendering the whole SVG per move — the same
      // fall-behind-the-pointer failure the touch pan had before PR #675.
      // It now rides the gesture frame scheduler like touch pan (and wheel):
      // the offsets are absolute from the drag origin, so each move
      // recomputes the same view the direct commit produced, with at most
      // one commit per frame. onPointerUp flushes synchronously, so release
      // lands the exact final view with no trailing lag.
      userNavRef.current = true; // a pan moves the view: cancels the pending fit
      lastPanPointRef.current = screen;
      const v = gestureView();
      const next = { ...v, ox: drag.ox + (screen.x - drag.start.x), oy: drag.oy + (screen.y - drag.start.y) };
      gestureTrace("pan-move", { drag: { start: { ...drag.start }, ox: drag.ox, oy: drag.oy }, screen: { ...screen }, gestureView: { ...v }, scheduled: { ...next } });
      scheduleGestureView(next);
      return;
    }
    const plan = toPlan(screen);
    // Auto-pan while drawing: anchor the FINAL snapped endpoint (computed
    // per draw branch below) so it renders inside the viewport with a
    // margin — the endpoint stays visible while the canvas scrolls beneath
    // it, even when snapping moves it after the pointer left.
    const anchorEndpoint = (point) => {
      const anchored = autoPanViewForPoint(point, canvasSize, view);
      if (anchored) {
        gestureTrace("setview-autopan-anchor", { anchored: { ...anchored }, viewBefore: { ...view } });
        setView((v) => ({ ...v, ox: anchored.ox, oy: anchored.oy }));
      }
    };
    if (drag.kind === "draw-wall") {
      const { point } = snapPoint(plan, {
        ...snapOptions,
        snapTargets: snapTargetsExcluding(drag.exclude),
        snapMidpoints: midpointTargetsExcluding(drag.exclude),
        snapRadiusIn: 9,
      });
      setDrawPreview({ kind: "wall", a: drag.a, b: point });
      anchorEndpoint(point);
      return;
    }
    if (drag.kind === "draw-wall-rect") {
      const { point } = snapPoint(plan, {
        ...snapOptions,
        snapTargets: snapTargetsExcluding(drag.exclude),
        snapMidpoints: midpointTargetsExcluding(drag.exclude),
        snapRadiusIn: 9,
      });
      setDrawPreview({ kind: "wall-rect", a: drag.a, b: point });
      anchorEndpoint(point);
      return;
    }
    if (drag.kind === "move-house") {
      const ref = houseMoveRef.current;
      const raw = { x: plan.x - ref.origin.x, y: plan.y - ref.origin.y };
      const target = snapEnabled
        ? { x: snapScalar(raw.x, gridIn), y: snapScalar(raw.y, gridIn) }
        : raw;
      const dx = target.x - ref.applied.x;
      const dy = target.y - ref.applied.y;
      if (dx || dy) {
        ref.applied = target;
        dispatch({ type: "TRANSLATE_HOUSE", dx, dy, coalesce: ref.key });
      }
      return;
    }
    if (drag.kind === "draw-deck") {
      const { point } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      setDrawPreview({ kind: "wall-rect", a: drag.a, b: point });
      anchorEndpoint(point);
      return;
    }
    if (drag.kind === "wall-endpoint") {
      const { point } = snapPoint(plan, {
        ...snapOptions,
        snapTargets: snapTargetsExcluding(drag.exclude),
        snapMidpoints: midpointTargetsExcluding(drag.exclude),
        snapRadiusIn: 9,
      });
      dispatch({ type: "MOVE_WALL_ENDPOINT", wallId: drag.wallId, end: drag.end, point, coalesce: `move-wall-endpoint:${drag.wallId}:${drag.end}` });
      return;
    }
    if (drag.kind === "rotate") {
      const rotationDeg = angleFromPointer(drag.center, plan, { snapDeg: e.shiftKey ? 45 : ROTATION_SNAP_DEG });
      if (rotationDeg == null) return;
      dispatch(drag.target === "furniture"
        ? { type: "ROTATE_FURNITURE", furnitureId: drag.id, rotationDeg, coalesce: `rotate:${drag.id}` }
        : { type: "ROTATE_SYMBOL", symbolId: drag.id, rotationDeg, coalesce: `rotate:${drag.id}` });
      return;
    }
    if (drag.kind === "move-furniture") {
      const { point } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      dispatch({ type: "MOVE_FURNITURE", furnitureId: drag.id, x: point.x, y: point.y, coalesce: `move-furniture:${drag.id}` });
      setDrag({ ...drag, moved: true });
    }
    // Placed opening drag — the grab offset is preserved and the pointer's
    // projection onto the wall (snapped when snap is on) drives the
    // opening's offset, so the opening follows the cursor without jumping.
    // The domain clamps the offset to the wall bounds.
    if (drag.kind === "move-opening") {
      const opening = design.openings.find((o) => o.id === drag.id);
      const wall = opening && design.walls.find((w) => w.id === opening.wallId);
      if (opening && wall) {
        const raw = offsetAlongWall(plan, wall) - drag.grab;
        const target = snapEnabled ? snapScalar(raw, gridIn) : raw;
        dispatch({ type: "MOVE_OPENING", openingId: drag.id, offsetIn: target, coalesce: `move-opening:${drag.id}` });
        setDrag({ ...drag, moved: true });
      }
      return;
    }
    // Opening resize handles — the dragged edge follows the pointer's wall
    // projection; the far edge stays anchored (the end handle matches the
    // inspector's anchored-start width semantics). Widths under 12" are
    // ignored so the handle never inverts the opening; the domain
    // backstops the structural min/max and wall clearance.
    if (drag.kind === "resize-opening") {
      const opening = design.openings.find((o) => o.id === drag.id);
      const wall = opening && design.walls.find((w) => w.id === opening.wallId);
      if (opening && wall) {
        const raw = offsetAlongWall(plan, wall) - drag.grab;
        const target = snapEnabled ? snapScalar(raw, gridIn) : raw;
        if (drag.edge === "end") {
          const widthIn = target - opening.offsetIn;
          // Start edge stays anchored: 1" end clearance caps the width.
          const maxWidth = wallLength(wall) - opening.offsetIn - 1;
          if (widthIn < OPENING_MIN_WIDTH_IN || widthIn > maxWidth) return;
          dispatch({ type: "RESIZE_OPENING", openingId: drag.id, widthIn, coalesce: `resize-opening:${drag.id}` });
        } else {
          const end = opening.offsetIn + opening.widthIn;
          if (end - target < OPENING_MIN_WIDTH_IN) return;
          // Pin the start at the 1" wall clearance; the end edge stays put.
          dispatch({ type: "MOVE_OPENING_START", openingId: drag.id, offsetIn: Math.max(target, 1), coalesce: `resize-opening:${drag.id}` });
        }
        setDrag({ ...drag, moved: true });
      }
      return;
    }
    // Phase 2: piping mode drags.
    if (drag.kind === "move-pipe-vertex") {
      const { point: gridPoint } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      // An END vertex dropped near a nozzle lands exactly on it (and attaches).
      const run = (design.pipes || []).find((p) => p.id === drag.pipeId);
      const isEnd = run && (drag.index === 0 || drag.index === run.points.length - 1);
      const nozzle = isEnd ? nearestVisibleConnectionAnchor(design, plan, ANCHOR_SNAP_PX / view.scale, layerVisible) : null;
      const point = nozzle ? { x: nozzle.x, y: nozzle.y } : gridPoint;
      dispatch({ type: "MOVE_PIPE_VERTEX", pipeId: drag.pipeId, index: drag.index, point, coalesce: `move-pipe-vertex:${drag.pipeId}:${drag.index}` });
    }
    if (drag.kind === "move-symbol") {
      const { point } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      dispatch({ type: "MOVE_SYMBOL", symbolId: drag.id, x: point.x, y: point.y, coalesce: `move-symbol:${drag.id}` });
      setDrag({ ...drag, moved: true });
    }
    // Phase 3: org chart drag — the whole diagram moves; people keep their
    // tree positions (layout is derived, never stored).
    if (drag.kind === "move-orgchart") {
      const { point } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      dispatch({ type: "MOVE_ORG_CHART", chartId: drag.id, x: point.x, y: point.y, coalesce: `move-orgchart:${drag.id}` });
      setDrag({ ...drag, moved: true });
    }
    // Printable sheet drag — the frame's plan region and fit scale stay fixed
    // while it moves; the anchor snaps to the grid on move (see moveSheet)
    // unless the user turned snap off.
    if (drag.kind === "move-sheet") {
      dispatch({ type: "MOVE_SHEET", sheetId: drag.id, x: plan.x - drag.dx, y: plan.y - drag.dy, coalesce: `move-sheet:${drag.id}` });
      setDrag({ ...drag, moved: true });
    }
    // Wall body drag — the grab offset is preserved and the wall's `a`
    // endpoint follows the snapped pointer, so the wall moves on grid
    // increments while the pointer stays where it grabbed. Deltas are
    // dispatched (not absolute points) so both endpoints translate equally
    // and the wall's length and angle are preserved exactly.
    if (drag.kind === "move-wall") {
      const { point } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      const anchor = { x: point.x - drag.grabX, y: point.y - drag.grabY };
      const dx = anchor.x - drag.last.x;
      const dy = anchor.y - drag.last.y;
      if (dx !== 0 || dy !== 0) {
        dispatch({ type: "MOVE_WALL", wallId: drag.id, dx, dy, coalesce: `move-wall:${drag.id}` });
      }
      setDrag({ ...drag, last: anchor, moved: true });
    }
    // Placed room drag — the grab offset is preserved and the room anchor
    // follows the snapped pointer, so the room moves on grid increments
    // while the pointer stays where it grabbed.
    if (drag.kind === "move-room") {
      const { point } = snapPoint(plan, { ...snapOptions, snapRadiusIn: 9 });
      const anchor = { x: point.x - drag.grabX, y: point.y - drag.grabY };
      const dx = anchor.x - drag.last.x;
      const dy = anchor.y - drag.last.y;
      if (dx !== 0 || dy !== 0) {
        dispatch({ type: "MOVE_ROOM", roomId: drag.id, dx, dy, coalesce: `move-room:${drag.id}` });
      }
      setDrag({ ...drag, last: anchor, moved: true });
    }
    if (drag.kind === "resize-furniture") {
      const piece = design.furniture.find((f) => f.id === drag.id);
      if (piece) {
        // plan point -> piece-local frame (un-rotate), then centered resize:
        // half-width / half-depth are the local |x| / |y| from the center.
        const local = rotatePoint(plan, { x: piece.x, y: piece.y }, -(piece.rotationDeg || 0));
        let widthIn = 2 * Math.abs(local.x - piece.x);
        let depthIn = 2 * Math.abs(local.y - piece.y);
        if (getCatalogEntry(piece.catalogId)?.symbol === "circle") {
          // round pieces stay round: both axes follow the larger drag
          const s = Math.max(widthIn, depthIn);
          widthIn = s;
          depthIn = s;
        }
        // A try/catch around dispatch() can't catch a reducer throw, so guard
        // the footprint bounds here: out-of-range drags are ignored until the
        // pointer returns inside 1"–480". The domain still validates as the
        // backstop for every other dispatch path.
        if (
          widthIn < FURNITURE_MIN_SIZE_IN ||
          widthIn > FURNITURE_MAX_SIZE_IN ||
          depthIn < FURNITURE_MIN_SIZE_IN ||
          depthIn > FURNITURE_MAX_SIZE_IN
        ) {
          return;
        }
        dispatch({ type: "RESIZE_FURNITURE", furnitureId: piece.id, widthIn, depthIn, coalesce: `resize-furniture:${piece.id}` });
      }
    }
    if (drag.kind === "move-underlay") {
      // Raw position (no snap) so the image can be aligned to its own features.
      dispatch({ type: "MOVE_UNDERLAY", x: plan.x - drag.dx, y: plan.y - drag.dy, coalesce: "move-underlay" });
    }
  };

  const onPointerUp = (e) => {
    gestureTrace("pointerup", {
      trusted: e.isTrusted, button: e.button, pointerId: e.pointerId, pointerType: e.pointerType,
      x: e.clientX, y: e.clientY, dragKind: drag?.kind ?? null,
      pending: pendingViewRef.current ? { ...pendingViewRef.current } : null,
    });
    // FR2: a pointer whose capture was lost mid-gesture is dead — the
    // loss handler already tore its gesture down synchronously. A
    // pointerup arriving for it (in the same batch as the loss, or
    // late) must commit nothing: no deferred tap, no draw. Retire any
    // surviving touch tracking (a no-op when the loss handler already
    // retired it) and return before any commit path.
    if (deadPointersRef.current.has(e.pointerId)) {
      trackTouchEnd(e);
      deadPointersRef.current.delete(e.pointerId);
      return;
    }
    // Release touch tracking (ends a pinch when fewer than 2 remain). The
    // drag/commit logic below is a no-op during a pinch: the second finger
    // landing already cleared drag and the draw preview.
    trackTouchEnd(e);
    // When no pinch survives this lift, the gesture is over: a touch pan
    // drag ending here commits its exact final view now, not on the
    // pending frame. (A pinch end already flushed inside trackTouchEnd;
    // a lift that merely rebases a live pinch must NOT flush — its later
    // steps keep chaining from the pending view. No-op when idle.)
    if (!pinch.current) flushGestureView();
    // A deferred touch tap commits on lift — but only for its own pointer,
    // and never when a pinch is in progress (the pinch discarded the tap).
    const tap = pendingTap.current;
    if (tap && e.pointerId === tap.pointerId && !pinch.current) {
      pendingTap.current = null;
      tap.run();
      return;
    }
    if (drag?.kind === "draw-wall" && drawPreview) {
      const len = Math.hypot(drawPreview.b.x - drawPreview.a.x, drawPreview.b.y - drawPreview.a.y);
      if (len >= 1) {
        try {
          dispatch({ type: "ADD_WALL", a: drawPreview.a, b: drawPreview.b });
        } catch {
          // too short — ignore
        }
      }
    }
    if (drag?.kind === "draw-wall-rect" && drawPreview) {
      const width = Math.abs(drawPreview.b.x - drawPreview.a.x);
      const height = Math.abs(drawPreview.b.y - drawPreview.a.y);
      if (width >= 1 && height >= 1) {
        try {
          dispatch({ type: "ADD_WALL_RECT", a: drawPreview.a, b: drawPreview.b });
        } catch {
          // too small — ignore
        }
      }
    }
    if (drag?.kind === "draw-deck" && drawPreview) {
      const width = Math.abs(drawPreview.b.x - drawPreview.a.x);
      const depth = Math.abs(drawPreview.b.y - drawPreview.a.y);
      if (
        width >= DECK_MIN_SIDE_IN &&
        depth >= DECK_MIN_SIDE_IN &&
        !deckOverlapsExisting(design, drawPreview.a, drawPreview.b)
      ) {
        dispatch({ type: "ADD_DECK", a: drawPreview.a, b: drawPreview.b });
      }
    }
    // Guard the no-op clears: in this tree a setter call schedules a
    // commit even when the value is unchanged (measured on an idle
    // pointerup), so skip the call when there is nothing to clear. A
    // skipped clear renders nothing new — identical state, identical
    // output — it only saves the wasted commit.
    if (drag !== null) setDrag(null);
    lastPanPointRef.current = null;
    tagDragStart.current = null;
    tagPanArmedRef.current = null;
    dragPointerRef.current = null;
    if (drawPreview !== null) setDrawPreview(null);
  };

  // A cancelled pointer aborts the gesture: never commit a pending shape or
  // tap. (Separate from onPointerUp, which commits completed drags.)
  const onPointerCancel = (e) => {
    gestureTrace("pointercancel", { trusted: e.isTrusted, pointerId: e.pointerId, dragKind: drag?.kind ?? null });
    // FR2: a cancel for a pointer whose capture was already lost is
    // stale — its gesture was retired by the loss handler. Retire any
    // surviving tracking, clear the flag, and return instead of tearing
    // down whatever gesture (if any) a newer pointer has since started.
    if (deadPointersRef.current.has(e.pointerId)) {
      trackTouchEnd(e);
      deadPointersRef.current.delete(e.pointerId);
      return;
    }
    trackTouchEnd(e);
    // A cancelled gesture keeps the last computed view (the old per-move
    // commits had already landed it); when no pinch survives the cancel,
    // flush it synchronously like a lift.
    if (!pinch.current) flushGestureView();
    pendingTap.current = null;
    setDrag(null);
    lastPanPointRef.current = null;
    tagDragStart.current = null;
    tagPanArmedRef.current = null;
    dragPointerRef.current = null;
    setDrawPreview(null);
  };

  // ---- two-finger pinch zoom / pan (touch) ----
  // Zoom around the fingers' midpoint and pan with their midpoint drift, in
  // one step so the plan content sticks to the fingers. Same MIN/MAX_SCALE
  // clamp as wheel zoom. The driving pair is tracked explicitly: if a
  // driving finger lifts while a third is down, the baseline rebases onto
  // the new pair with no zoom step, so the view never jumps.
  const pairGeom = (idA, idB) => {
    const a = touchPointers.current.get(idA);
    const b = touchPointers.current.get(idB);
    if (!a || !b) return null;
    return {
      dist: Math.hypot(b.x - a.x, b.y - a.y),
      mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    };
  };
  const applyPinchStep = (prevDist, prevMid, dist, mid) => {
    if (!(prevDist > 0) || !(dist > 0)) return;
    const factor = dist / prevDist;
    const dx = mid.x - prevMid.x;
    const dy = mid.y - prevMid.y;
    // Identical math to the old per-move setView updater, applied to the
    // gesture view (the pending view while coalescing) and committed via
    // the frame scheduler instead of on every move. Steps chain through
    // the pending view, so a burst of moves within one frame lands on
    // exactly the view the old step-by-step commits produced.
    const v = gestureView();
    // Same floor as wheel zoom (see onWheel): while a below-MIN_SCALE
    // open-time fit is in effect, the floor drops to the fitted scale.
    // Flooring the first pinch step at MIN_SCALE snapped a fitted phone
    // view ~10x closer on the first move — the FCCU plot flew thousands
    // of pixels off-screen (Jason's S26+ report, 2026-11-23: pinch
    // "totally non-responsive").
    const floor = fitFloor !== null ? Math.min(MIN_SCALE, fitFloor) : MIN_SCALE;
    const scale = Math.min(MAX_SCALE, Math.max(floor, v.scale * factor));
    const applied = scale / v.scale;
    // A pinch step moves the view, so it cancels the pending open-time
    // fit (a tap that never moves the view must not — see onPointerDown).
    userNavRef.current = true;
    scheduleGestureView({
      scale,
      ox: mid.x - (mid.x - (v.ox + dx)) * applied,
      oy: mid.y - (mid.y - (v.oy + dy)) * applied,
    });
  };

  const pinchPoints = () => {
    const ids = [...touchPointers.current.keys()];
    if (ids.length < 2) return null;
    const g = pairGeom(ids[0], ids[1]);
    return g ? { ids: [ids[0], ids[1]], ...g } : null;
  };

  // A second touch pointer landing starts (or continues) a pinch gesture and
  // takes over from any single-pointer drag in progress. Returns true when
  // the event was consumed by gesture tracking.
  const trackTouchDown = (e) => {
    if (e.pointerType !== "touch") return false;
    // FR3 (residual P1: reused dead touch id): a fresh pointerdown for
    // an id is a NEW gesture — clear any stale capture-loss flag HERE,
    // before tracking/consumption. The capture-phase down handler
    // consumes a pinch finger (returns true → stopPropagation), so the
    // bubble onPointerDown — the only other place the flag was cleared
    // — never runs for it; without this, a browser-reused id stays dead
    // and its moves are ignored even though it is a fresh active
    // driving finger (one-sided pinch). This is the single chokepoint:
    // every touch down passes through here, capture-phase or bubble.
    deadPointersRef.current.delete(e.pointerId);
    touchPointers.current.set(e.pointerId, eventPoint(e));
    const n = touchPointers.current.size;
    if (n === 2) {
      // Pinch takes over: cancel any in-progress single-finger drag so a
      // half-drawn wall/room never commits when the second finger lands,
      // and discard any deferred tap — the gesture is a pinch, not a tap.
      // A tag-armed pan is cancelled the same way, and its recorded down
      // point is dropped so the surviving finger cannot silently re-arm
      // from a stale origin: after a pinch a pan starts fresh, exactly
      // like a non-tag drag (whose state was just cleared above).
      setDrag(null);
      setDrawPreview(null);
      pendingTap.current = null;
      tagDragStart.current = null;
      tagPanArmedRef.current = null;
      // FR2: a pinch takes over the single-pointer gesture — its owner
      // is gone with the drag (see dragPointerRef).
      dragPointerRef.current = null;
      // FR1: a cancelled pan must not leave a stale origin behind —
      // the surviving finger starts fresh after a pinch, exactly
      // like a non-tag drag (whose state was just cleared above).
      lastPanPointRef.current = null;
      pinch.current = pinchPoints();
      return true;
    }
    return n > 2; // third+ finger: swallow, keep the first two driving
  };

  // Advances an in-progress pinch. Returns true when consumed.
  const trackTouchMove = (e) => {
    if (e.pointerType !== "touch") return false;
    // FR2: a pointer whose capture was lost is dead — it was retired
    // from tracking by the loss handler, and a move arriving for it
    // (the browser delivers the loss lazily, with the next move) must
    // never update the stored point or drive a pinch. The capture-phase
    // move handler calls this BEFORE the bubble-phase dead guard, so
    // the check lives here, not only in onPointerMove.
    if (deadPointersRef.current.has(e.pointerId)) return false;
    if (!touchPointers.current.has(e.pointerId)) return false;
    // Keep the stored position fresh even before the second finger lands, so
    // the pinch baseline never uses a stale first-finger coordinate (which
    // would make the view jump on the first pinch move).
    touchPointers.current.set(e.pointerId, eventPoint(e));
    if (!pinch.current) return false;
    // The driving pair is fixed for the life of the pinch: a finger that was
    // never driving can't hijack the baseline mid-gesture.
    const [idA, idB] = pinch.current.ids;
    const cur = pairGeom(idA, idB);
    if (cur) {
      applyPinchStep(pinch.current.dist, pinch.current.mid, cur.dist, cur.mid);
      pinch.current = { ids: [idA, idB], ...cur };
    }
    return true;
  };

  // FR2: retire one touch pointer from tracking, with the same pair
  // rebase/end semantics as a lift: a driving finger's loss rebases the
  // pinch onto the surviving pair (or ends it); a non-driving (third+)
  // finger's loss leaves the pinch untouched. Called by trackTouchEnd
  // AND by the lostpointercapture handler — a finger that lifts outside
  // the svg after losing capture never sends pointerup/cancel, so
  // without this its stale id stays in touchPointers and the NEXT touch
  // pairs with it into a phantom pinch. Returns true when the pointer
  // was being tracked.
  const retireTouchPointer = (id) => {
    const had = touchPointers.current.delete(id);
    if (pinch.current && pinch.current.ids.includes(id)) {
      // A driving finger lifted: rebase the baseline onto the remaining
      // pair with no zoom step, so the gesture continues without a jump —
      // or end the pinch if fewer than two fingers remain. Lifting a
      // non-driving (third+) finger leaves the pinch untouched.
      const rest = [...touchPointers.current.keys()];
      if (rest.length >= 2) {
        const g = pairGeom(rest[0], rest[1]);
        pinch.current = g ? { ids: [rest[0], rest[1]], ...g } : null;
      } else {
        pinch.current = null;
      }
      // The pinch just ended: commit the exact final view synchronously,
      // not on the pending frame — no trailing one-frame lag on release.
      // A rebase onto a remaining pair leaves pinch.current set and does
      // NOT flush: the gesture is still running, and its later steps keep
      // chaining from the pending view.
      if (!pinch.current) flushGestureView();
    }
    return had;
  };

  // Ends touch tracking for a lifted/cancelled pointer. Returns true when
  // the pointer was being tracked.
  const trackTouchEnd = (e) => {
    if (e.pointerType !== "touch") return false;
    return retireTouchPointer(e.pointerId);
  };

  const onWheel = (e) => {
    userNavRef.current = true;
    const screen = eventPoint(e);
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    // Its floor drops to the fitted scale while a below-MIN_SCALE
    // open-time fit is in effect (see fitFloor above); otherwise it is
    // exactly MIN_SCALE, as before. The pinch step (applyPinchStep)
    // uses the same floor.
    const floor = fitFloor !== null ? Math.min(MIN_SCALE, fitFloor) : MIN_SCALE;
    // D2 fix round, Gate 5: wheel zoom used to call setView on EVERY wheel
    // event, and a fast scroll fires dozens — each commit re-renders the
    // whole SVG (and re-runs validation) while the 3D loop burns the same
    // thread. Wheel steps now ride the gesture frame scheduler like pinch
    // and touch pan: identical step math, chained from the pending view
    // (gestureView) so a burst lands on exactly the view the old
    // step-by-step commits produced — no step lost, anchor preserved —
    // with at most one commit per frame. userNavRef is set synchronously
    // above, so the open-time fit cancellation is unaffected by the
    // one-frame commit lag; pointerup/pinch-end flush covers gesture end.
    const v = gestureView();
    const scale = Math.min(MAX_SCALE, Math.max(floor, v.scale * factor));
    const applied = scale / v.scale;
    const next = {
      scale,
      ox: screen.x - (screen.x - v.ox) * applied,
      oy: screen.y - (screen.y - v.oy) * applied,
    };
    // D2 fix round 2 (mixed-gesture P1): rebase an in-progress pan drag
    // onto the zoomed view. A pan move recomputes its offsets ABSOLUTELY
    // from the drag origin captured at pointerdown, so a wheel step
    // landing mid-drag would be overwritten by the next move (which
    // recomputes ox/oy from the stale origin) — the zoom's anchor
    // correction would be lost and the view would jump. Folding the
    // zoomed offsets into the origin keeps the pan exact: at the drag
    // pointer's position the rebased formula yields the zoomed view,
    // so no jump and no lost input. The functional update chains
    // correctly across back-to-back wheel events within one frame, and
    // returns the drag unchanged when no pan is active (no extra render).
    //
    // D2 fix round 3 (FR2 verdict — reverse-test concern): the rebase
    // anchors on the ACTUAL last pan pointer (lastPanPointRef), NOT on
    // the wheel event's screen coordinate. In supported hardware (a
    // single mouse pointer) a wheel event fires at the cursor, which IS
    // the drag pointer during a left-drag, so the two coincide and the
    // rebase is identical either way. But a synthetic (or multi-input)
    // wheel at a different anchor must not silently invent a pan delta:
    // rebasing around the wheel point would shift the drag origin by
    // (wheel − pointer) and the next move would jump by that invented
    // delta. The wheel's own zoom still anchors at its cursor (the
    // `next` view above) — only the drag-origin rebase uses the pointer.
    // With no pan move yet, the last pan point is the drag start, so the
    // rebase yields exactly the zoomed view (no invented delta).
    const rebaseAnchor = lastPanPointRef.current ?? screen;
    gestureTrace("wheel", {
      trusted: e.isTrusted, deltaY: e.deltaY, x: screen.x, y: screen.y,
      pointerType: e.pointerType, viewBefore: { ...v }, next: { ...next },
      dragKind: drag?.kind ?? null, dragStart: drag?.start ? { ...drag.start } : null,
      lastPanPoint: lastPanPointRef.current ? { ...lastPanPointRef.current } : null,
      rebaseAnchor: { ...rebaseAnchor },
    });
    setDrag((d) =>
      d?.kind === "pan"
        ? { ...d, ox: next.ox - (rebaseAnchor.x - d.start.x), oy: next.oy - (rebaseAnchor.y - d.start.y) }
        : d,
    );
    scheduleGestureView(next);
  };

  const onDoubleClick = (e) => {
    // Phase 2: double-click finishes the in-progress pipe run.
    if (tool === "pipe") {
      commitPipeRun();
      return;
    }
    if (tool !== "select") return;
    const plan = toPlan(eventPoint(e));
    const hit = hitTest(plan);
    if (hit?.kind === "furniture") {
      const piece = design.furniture.find((f) => f.id === hit.id);
      if (piece) {
        dispatch({ type: "ROTATE_FURNITURE", furnitureId: hit.id, rotationDeg: piece.rotationDeg + 45 });
      }
    }
    if (hit?.kind === "symbol") {
      const inst = (design.symbols || []).find((s) => s.id === hit.id);
      if (inst) {
        dispatch({ type: "ROTATE_SYMBOL", symbolId: hit.id, rotationDeg: inst.rotationDeg + 45 });
      }
    }
  };

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === " ") setSpaceDown(true);
      // Delete/Backspace deletes the selection — but never while the user is
      // typing in a field (e.g. editing an org-chart person's name in the
      // panel input), or it would destroy the selection out from under them.
      if ((e.key === "Delete" || e.key === "Backspace") && tool === "select") {
        const tag = e.target?.tagName;
        if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
          dispatch({ type: "DELETE_SELECTION" });
        }
      }
      // Enter commits the in-progress pipe run (not while typing in a field).
      if (e.key === "Enter" && tool === "pipe") {
        const tag = e.target?.tagName;
        if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
          e.preventDefault();
          commitPipeRun();
        }
      }
      // Arrow keys nudge the selection one grid square. Skipped while typing
      // in a field, with modifier keys (Alt+arrow reorders favorites), and
      // when a focused control already used the key (split-view divider).
      const NUDGE = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
      if (NUDGE[e.key] && tool === "select" && !e.defaultPrevented && !e.altKey && !e.ctrlKey && !e.metaKey) {
        const tag = e.target?.tagName;
        const hasSelection = Boolean(selection) || (multiSelection?.length || 0) > 0;
        if (hasSelection && tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
          e.preventDefault(); // don't scroll the page
          const [dx, dy] = NUDGE[e.key];
          dispatch({ type: "NUDGE_SELECTION", dx, dy });
        }
      }
      if (e.key === "Escape") {
        dispatch({ type: "CLEAR_SELECTION" });
        setDrawPreview(null);
        setPipePreview(null);
        setHoverPoint(null);
        setGhost(null);
        setDrag(null);
        dragPointerRef.current = null; // Escape aborts the drag (FR2)
        setMeasureStart(null);
        setMeasureLivePoint(null);
        setMeasurement(null);
        setAreaPoints([]);
        setAreaLivePoint(null);
        setAreaResult(null);
      }
    };
    const onKeyUp = (e) => {
      if (e.key === " ") setSpaceDown(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [tool, dispatch, commitPipeRun, selection, multiSelection]);

  // ---- rendering ----
  const thicknessPx = Math.max(3, design.settings.wallThicknessIn * view.scale);

  // Scale-gated plan labels (FCCU label-overlap fix): canvas labels render
  // at a fixed screen size while the geometry shrinks with the view, so at
  // a fit-to-view scale the long "detail" labels pile into an unreadable
  // mass. Below 0.25 the detail labels hide. Interactive zoom never goes
  // below 0.35, so normal working zoom is unchanged and labels return as
  // the user zooms in. The short tags are gated the same way inside the
  // symbol routines (see symbolDrawRoutines.jsx), which receive `scale`.
  const showDetailLabels = showPlanDetailLabels(view.scale);

  // The plot-plan label engine is active for EVERY industrial design
  // on a phone-width pane (defined here, ahead of the legacy wall/deck
  // selector, because the engine owns ALL industrial labels while
  // active — Finding C, PR #862 fix round 1). The full engine comment
  // lives below with the collector; this is the same condition.
  const labelEngineActive =
    design?.mode === "industrial" &&
    canvasSize.w > 0 &&
    canvasSize.w < PHONE_AUTO_FIT_BREAKPOINT_PX;

  // Phone label deconfliction (Phone Slice 5): on a phone-width pane the
  // fit scale (~0.35-0.7) stays ABOVE the 0.25 hide gate, so the fixed-size
  // labels of adjacent walls still pile up (144/216/168/24/60/84/72 and the
  // Wood platform labels in Jason's S26+ walkthrough). The pure selector
  // admits only labels whose whole screen rect sits inside the pane and
  // collides with nothing already accepted — selected first, then longest
  // span first, deterministic id tie-break. A withheld label is never
  // lost: tapping its wall/deck selects it (selected-first) and the
  // selection panel shows its length/material. Null on non-phone panes
  // and when detail labels are hidden — desktop behavior is untouched.
  // Null also while the label engine is active (Finding C): the engine
  // owns every industrial label then, and the legacy wall/deck pass
  // must not paint a second, independently collision-free set that can
  // overlap the engine's labels. Wall/deck identities stay recoverable
  // by tapping the wall/deck itself (selection panel).
  const phoneLabelAccepted = useMemo(() => {
    if (labelEngineActive) return null;
    if (!showDetailLabels) return null;
    if (!(canvasSize.w > 0 && canvasSize.w < PHONE_AUTO_FIT_BREAKPOINT_PX)) return null;
    const candidates = [];
    for (const wall of design.walls || []) {
      const dim = dimensionGeometry(wall, design.settings.wallThicknessIn / 2 + 10);
      if (!dim) continue;
      const text = feetInchesLabel(dim.length);
      const lp = toScreen(dim.labelPos);
      candidates.push({
        id: `wall:${wall.id}`,
        // The label rotates about its anchor (lp), not its box center —
        // use the anchor-aware rect or a vertical label's AABB center
        // lands ~4px off and a label poking past the pane edge slips
        // through the containment check.
        rect: phoneLabelScreenRectForAnchor({
          anchorX: lp.x,
          anchorY: lp.y,
          widthPx: estimateTextWidthPx(text, 12),
          heightPx: 14.4,
          angleDeg: dim.labelAngle,
          baselineOffsetPx: 4.2,
        }),
        priority: dim.length,
        selected: selection?.kind === "wall" && selection.id === wall.id,
      });
    }
    for (const deck of decksOf(design)) {
      const a = toScreen(deck.a);
      const b = toScreen(deck.b);
      const x = Math.min(a.x, b.x);
      const y = Math.min(a.y, b.y);
      const text = `${DECK_MATERIALS[deck.material]?.label || "Deck"}, top ${deck.dropIn}″ below threshold`;
      candidates.push({
        id: `deck:${deck.id}`,
        // Deck text is left-anchored at (x + 6, baseline y + 16), same
        // corners renderDeck uses; box ~12px above the baseline, ~3 below.
        rect: { left: x + 6, top: y + 16 - 12, right: x + 6 + estimateTextWidthPx(text, 13), bottom: y + 16 + 3 },
        priority: 0,
        selected: selection?.kind === "deck" && selection.id === deck.id,
      });
    }
    return selectPhoneLabels(candidates, { left: 0, top: 0, right: canvasSize.w, bottom: canvasSize.h });
  }, [labelEngineActive, showDetailLabels, canvasSize, design, toScreen, selection]);

  // Phone whole-plot overview equipment tags (Phone Slice 5 follow-up):
  // on a phone-width pane at far-out plot scale the in-glyph symbol tags
  // are hidden by the 0.09 scale gate, so an industrial plot renders as
  // an anonymous glyph mass with no readable identity. The single phone
  // presentation policy: while the overview is active, PlanCanvas renders
  // a bounded, non-colliding set of short equipment tags (one per
  // accepted tag, chosen by the same deterministic selector as the
  // wall/deck labels — selected first, then equipment priority, then tag
  // order) and the symbol routines render NO industrial text of their
  // own. The policy object is threaded into renderSymbol2D's context so
  // the routines coordinate with it instead of deciding independently.
  // Desktop is untouched: the policy is null unless the pane is
  // phone-width AND the scale is below the tag gate.
  //
  // The plot-plan label engine (below) takes precedence for industrial
  // designs on a phone-width pane: it owns ALL industrial labels
  // (equipment, piping, pipes, annotations, rooms) with ranked tiers
  // and greedy deconfliction, so the overview's 12-tag kind-priority
  // set never runs alongside it. Non-industrial designs keep the
  // overview exactly as before. (labelEngineActive is defined above,
  // ahead of the legacy wall/deck selector — Finding C.)
  const phoneOverviewActive =
    !labelEngineActive &&
    !showPlanTagLabels(view.scale) &&
    canvasSize.w > 0 &&
    canvasSize.w < PHONE_AUTO_FIT_BREAKPOINT_PX;
  const phoneLabelPolicy = labelEngineActive
    ? { mode: "label-engine" }
    : phoneOverviewActive
      ? { mode: "phone-overview" }
      : undefined;
  const phoneOverviewTags = useMemo(() => {
    if (!phoneOverviewActive) return null;
    const equipment = (design.symbols || []).filter((s) => s.layer === "equipment" && s.tag);
    if (equipment.length === 0) return null;
    const candidates = phoneOverviewTagCandidates({
      equipment,
      toScreen,
      scale: view.scale,
      selectedId: selection?.kind === "symbol" ? selection.id : null,
    });
    const accepted = selectPhoneLabels(candidates, {
      left: 0,
      top: 0,
      right: canvasSize.w,
      bottom: canvasSize.h,
    });
    const byPriority = [...candidates]
      .filter((c) => accepted.has(c.id))
      .sort((a, b) => {
        if (Boolean(a.selected) !== Boolean(b.selected)) return a.selected ? -1 : 1;
        if (a.priority !== b.priority) return b.priority - a.priority;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
    return byPriority.slice(0, PHONE_OVERVIEW_TAG_MAX);
  }, [phoneOverviewActive, canvasSize, design, toScreen, selection, view.scale]);

  // Arm a pan from a phone-overview tag press. FR1: this lives at
  // component level and is called from the canvas-level onPointerMove
  // because pointer capture now lives on the stable svg — moves
  // retarget to the svg and never pass through the tag <g>, so the
  // tag's own onPointerMove cannot arm them in a real browser. (The
  // tag's onPointerMove calls the same helper as the no-capture
  // fallback, e.g. jsdom where setPointerCapture throws.) Idempotent:
  // single arming per pointer via tagPanArmedRef — a second move in
  // the same burst, before the drag state lands after a re-render,
  // cannot re-arm and reset the origin.
  const maybeArmTagPan = (e) => {
    // FR3: the no-capture tag fallback (tag onPointerMove) must never
    // arm a dead pointer — a move arriving for a pointer whose capture
    // was lost is stale, even if it still targets the tag. (The
    // canvas-level move handler already bails for dead pointers before
    // calling this; this guards the tag's own move path.)
    if (deadPointersRef.current.has(e.pointerId)) return;
    // A drag already armed (or owned by the canvas handler) takes over
    // from here: the canvas move handler pans from the drag state
    // from the next move.
    if (drag || tagPanArmedRef.current === e.pointerId) return;
    const start = tagDragStart.current;
    if (!start || start.pointerId !== e.pointerId) return;
    if (e.pointerType === "touch") {
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < 6) return;
    } else {
      // Mouse: only explicit pan intent arms from a tag (middle
      // button held, Pan tool, or Space held) — a plain
      // left-button press stays tap-select, exactly like the
      // canvas-level pan branch.
      const middleHeld = (e.buttons & 4) !== 0;
      if (!middleHeld && tool !== "pan" && !spaceDown) return;
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < 6) return;
    }
    // Effective-view origin (D2 fix round 2) — see the mouse pan
    // branch in handlePointerDownAction. The drag starts at the
    // DOWN point, not the arming move: the pan delta is absolute
    // from the down point, so the down→threshold distance is
    // applied in full. The old code armed at the arming move and
    // silently lost it — a 60x40 touch drag came out 52.5x35.
    const gv = gestureView();
    const downPoint = eventPoint({ clientX: start.x, clientY: start.y });
    tagPanArmedRef.current = e.pointerId;
    setDrag({ kind: "pan", start: downPoint, ox: gv.ox, oy: gv.oy });
    // The wheel-rebase anchor (D2 fix round 3): with no pan move
    // yet, the last pan point IS the drag start, so a wheel
    // arriving before the first move rebases onto the zoomed
    // view with no invented delta.
    lastPanPointRef.current = downPoint;
    gestureTrace("pan-start", { drag: { kind: "pan", start: { ...downPoint }, ox: gv.ox, oy: gv.oy }, gestureView: { ...gv }, tag: true });
    // The arming move itself already displaced the pointer:
    // schedule its view now (absolute from the down point, so
    // the next canvas-handled move recomputes the identical
    // view — no double application), or a drag with a single
    // move would arm and move nothing.
    const screen = eventPoint(e);
    userNavRef.current = true; // a pan moves the view: cancels the pending fit
    lastPanPointRef.current = screen;
    scheduleGestureView({ ...gv, ox: gv.ox + (screen.x - downPoint.x), oy: gv.oy + (screen.y - downPoint.y) });
  };
  // ---- Plot-plan label layout engine ----
  // On a phone-width pane an industrial design's labels are owned by
  // one deterministic, screen-space ranked greedy layout (see
  // src/domains/roomDesigner/plotPlanLabelLayout.js): Tier 1 key
  // equipment at fit, Tier 2 at 1.5x, Tier 3 details at 2.5x, ~5%
  // hysteresis at the transitions. The collector below is the ONLY
  // producer of engine candidates — never scraped from rendered SVG.
  // The symbol routines render NO industrial text of their own while
  // the engine is active (phoneLabelPolicy.mode === "label-engine");
  // the engine overlay below renders the placed labels instead.
  const [textMeasurer] = useState(() => createTextMeasurer());
  const [labelMode, setLabelMode] = useState("all"); // "all" | "key" (session-only)
  const [labelSearch, setLabelSearch] = useState("");
  // Hidden-labels disclosure (Finding B, PR #862 fix round 1): the
  // browser owns the <details> open state — no `open` prop and no
  // onToggle state sync. A controlled `open` prop plus onToggle
  // re-sync loses to the toggle event's timing: a summary-click
  // toggle queued before a programmatic close re-opens the panel
  // after Close/Find/Escape set state false (proven in jsdom, and
  // the toggle event is queued the same way in Chromium). Escape,
  // Close and Find therefore close the panel imperatively through
  // this ref and return focus to the summary trigger.
  const labelHiddenDetailsRef = useRef(null);
  const labelHiddenSummaryRef = useRef(null);
  const hiddenChipRef = useRef(null);
  // Focus round-trips across the chip<->disclosure swap (PR #883 FR1
  // advisory): closing to the chip unmounts the summary the Finding B
  // contract focuses, which would drop keyboard focus to <body>.
  // labelFocusTarget carries the focus intent across the remount —
  // "chip" after a close, "summary" after an open — and the effect
  // below lands it once the target element exists.
  const [labelFocusTarget, setLabelFocusTarget] = useState(null);
  const closeLabelHidden = useCallback(() => {
    if (labelHiddenDetailsRef.current) labelHiddenDetailsRef.current.open = false;
    if (immersive) {
      // The disclosure unmounts and the chip takes its place: focus
      // must land on the chip, not the about-to-unmount summary.
      setLabelFocusTarget("chip");
      setHiddenChipOpen(false);
    } else {
      labelHiddenSummaryRef.current?.focus();
    }
  }, [immersive]);
  // Immersive chip tap: the disclosure mounts in place of the chip;
  // open it imperatively (the same browser-owns-open-state contract
  // as the imperative close above — no `open` prop, no onToggle sync)
  // and land the pending focus intent on whichever element the swap
  // produced.
  useEffect(() => {
    if (hiddenChipOpen && labelHiddenDetailsRef.current) {
      labelHiddenDetailsRef.current.open = true;
    }
    if (labelFocusTarget === "chip" && immersive && !hiddenChipOpen && hiddenChipRef.current) {
      setLabelFocusTarget(null);
      hiddenChipRef.current.focus();
    } else if (labelFocusTarget === "summary" && labelHiddenSummaryRef.current) {
      setLabelFocusTarget(null);
      labelHiddenSummaryRef.current.focus();
    }
  }, [immersive, hiddenChipOpen, labelFocusTarget]);
  // Immersive engage/disengage must not strand focus either: engaging
  // with the panel OPEN keeps it open (chip-expanded state) so focus
  // inside survives; engaging with the closed summary focused hands
  // focus to the chip; disengaging with the chip focused hands it to
  // the summary. Render-adjust (the prevAutoFitIdentity pattern):
  // the focus read must happen before the swap unmounts the holder.
  /* eslint-disable react-hooks/refs -- deliberate (PR #883 FR1): the engage decision derives during render from the last COMMITTED DOM state (details.open, document.activeElement against the ref'd nodes), exactly like the accepted label-tier derivation below; the refs are only read, never written, and an effect would run after the swap already unmounted the focus holder. */
  const [prevImmersive, setPrevImmersive] = useState(immersive);
  if (prevImmersive !== immersive) {
    setPrevImmersive(immersive);
    if (immersive) {
      if (labelHiddenDetailsRef.current?.open) {
        setHiddenChipOpen(true);
      } else if (
        typeof document !== "undefined" &&
        labelHiddenSummaryRef.current &&
        document.activeElement === labelHiddenSummaryRef.current
      ) {
        setLabelFocusTarget("chip");
      }
    } else if (
      typeof document !== "undefined" &&
      hiddenChipRef.current &&
      document.activeElement === hiddenChipRef.current
    ) {
      setLabelFocusTarget("summary");
    }
  }
  /* eslint-enable react-hooks/refs */
  // Read-only identity disclosure for a hidden label whose source has
  // no selection kind (annotations — Finding A, PR #862 fix round 1):
  // { id, kind, tag, fullLabel, reason, unavailable } | null. It is
  // set by Find, never by selection, and shows the exact full source
  // text whether or not the layout can place the label.
  const [labelFoundDetail, setLabelFoundDetail] = useState(null);
  const labelFoundDetailRef = useRef(null);
  // A recovered identity belongs to the design/level it was found
  // under: it renders only while that autoFitKey is current, so a
  // design switch hides it without a render-phase state clear
  // (PR #862 fix round 2 — render-phase setState on this canvas
  // multiplies full render passes).
  const labelFoundDetailVisible =
    labelFoundDetail && labelFoundDetail.forKey === autoFitKey ? labelFoundDetail : null;
  // Permanent dismissal on a committed key change: the forKey check
  // above only HIDES the disclosure under another design/level —
  // without destroying the state, switching back (A->B->A) would
  // resurrect a recovery the user never re-asked for, possibly for a
  // label whose state changed in the meantime. Destroy it with
  // React's sanctioned render-phase adjustment (the prevTool pattern
  // above): it re-renders once before commit, and only on a design/
  // level switch — never per frame, so it cannot multiply the
  // per-pass cost the tier derivation below avoids.
  const [labelFoundKeySeen, setLabelFoundKeySeen] = useState(autoFitKey);
  if (labelFoundKeySeen !== autoFitKey) {
    setLabelFoundKeySeen(autoFitKey);
    setLabelFoundDetail(null);
  }
  // Focus the identity disclosure as soon as Find opens it, so a
  // keyboard/screen-reader user lands on the recovered text.
  useEffect(() => {
    if (labelFoundDetailVisible && labelFoundDetailRef.current) labelFoundDetailRef.current.focus();
  }, [labelFoundDetailVisible]);
  // The fit scale this pane's open-time auto-fit computes (same bounds,
  // padding and maxScale as the auto-fit above): the tier thresholds
  // are relative to it, so a resize re-derives them from the new fit.
  const labelFitScale = useMemo(() => {
    if (!labelEngineActive) return null;
    const bounds = designStructuralBounds(design);
    if (!bounds || !(canvasSize.w > 0) || !(canvasSize.h > 0)) return null;
    return fitViewToBounds(bounds, canvasSize, { paddingPx: 24, maxScale: MAX_SCALE })?.scale ?? null;
  }, [labelEngineActive, design, canvasSize]);
  const labelRelativeZoom = labelFitScale && view.scale > 0 ? view.scale / labelFitScale : 1;
  // Hysteresis-aware settled tier. The hysteresis memory lives in a
  // ref synced after commit, NOT in render-phase setState: the tier
  // is derived during render from the last committed tier, so a tier
  // transition costs no extra render pass. (The previous render-time
  // setState adjustment forced a second full pass on mount and on
  // every transition; multiplied by this canvas's per-pass cost, the
  // fitted paint starved in the 2026-12-12 live check — blank
  // canvas, PR #862 fix round 2.) Semantics unchanged: a new
  // design/level starts from Tier 1, then the tier moves only across
  // the 5% hysteresis bands, so a pinch settling near a threshold
  // does not flicker tiers.
  /* eslint-disable react-hooks/refs -- deliberate (PR #862 FR2, accepted at review): the tier derives during render from the last COMMITTED tier. The ref is written only in the effect below (post-commit), so the read is stable across re-renders; holding the tier in state instead would cost an extra render pass on every tier transition — multiplied by this canvas's per-pass cost, that starved the fitted paint in the 2026-12-12 live check. */
  const labelTierRef = useRef({ key: null, tier: 1 });
  const committedLabelTier = labelTierRef.current;
  const labelPrevTier = committedLabelTier.key === autoFitKey ? committedLabelTier.tier : 1;
  const labelMaxTier =
    labelEngineActive && labelFitScale
      ? tierForRelativeZoom(labelRelativeZoom, labelPrevTier)
      : labelPrevTier;
  useEffect(() => {
    labelTierRef.current = { key: autoFitKey, tier: labelMaxTier };
  }, [autoFitKey, labelMaxTier]);
  const labelEffectiveMaxTier = labelMode === "key" ? Math.min(labelMaxTier, 1) : labelMaxTier;
  /* eslint-enable react-hooks/refs */
  // One collector for every eligible industrial label. Candidate shape
  // follows plotPlanLabelLayout.js; the stable id is kind + source id +
  // role, never display text. Excluded, by design: ruler/HUD text,
  // drag ghosts, selection hints and transient drafting overlays (none
  // of those are industrial labels). Furniture/building/site/MEP text
  // is not collected — those routines never check the policy and keep
  // rendering their own labels (house plans are not industrial).
  const labelCandidates = useMemo(() => {
    if (!labelEngineActive) return [];
    const list = [];
    const glyphAnchor = (inst, symbol) => {
      const c = toScreen({ x: inst.x, y: inst.y });
      return {
        x: c.x,
        y: c.y,
        halfW: (((inst.widthIn ?? symbol.widthIn ?? 24) * view.scale) / 2) || 0,
        halfH: (((inst.depthIn ?? symbol.depthIn ?? 24) * view.scale) / 2) || 0,
      };
    };
    for (const inst of design.symbols || []) {
      if (!layerVisible(inst.layer)) continue;
      const symbol = findSymbol(inst.domain, inst.symbolId) || {
        id: inst.symbolId || "unknown",
        label: inst.symbolId || "Unknown",
        widthIn: 24,
        depthIn: 24,
      };
      const anchor = glyphAnchor(inst, symbol);
      const plan = { x: inst.x, y: inst.y };
      if (inst.layer === "equipment" && inst.tag) {
        const { tier, rank } = tierForEquipmentTag({ sourceProjectId: labelSourceProjectId, tag: inst.tag });
        const fullLabel = `${inst.tag} — ${symbol.label || inst.symbolId}`;
        list.push({
          id: `equipment-tag:${inst.id}`,
          kind: "equipment-tag",
          tier,
          rank,
          tag: inst.tag,
          fullLabel,
          text: inst.tag,
          fontSizePx: TIER_FONT_PX[tier] || 12,
          fontWeight: 700,
          anchor,
          segment: null,
          sourceId: inst.id,
          sourceKind: "symbol",
          source: { plan },
        });
        if (symbol.label && symbol.label !== inst.tag) {
          list.push({
            id: `symbol-caption:${inst.id}`,
            kind: "symbol-caption",
            tier: 3,
            rank: 0,
            tag: inst.tag,
            fullLabel,
            text: symbol.label,
            fontSizePx: 12,
            fontWeight: 400,
            anchor,
            segment: null,
            sourceId: inst.id,
            sourceKind: "symbol",
            source: { plan },
          });
        }
      } else if (inst.tag) {
        // Piping symbol (valve, hydrant, reducer…): Tier 3 tag + caption.
        const fullLabel = `${inst.tag} — ${symbol.label || inst.symbolId}`;
        list.push({
          id: `symbol-tag:${inst.id}`,
          kind: "symbol-tag",
          tier: 3,
          rank: 0,
          tag: inst.tag,
          fullLabel,
          text: inst.tag.slice(0, 12),
          fontSizePx: 12,
          fontWeight: 700,
          anchor,
          segment: null,
          sourceId: inst.id,
          sourceKind: "symbol",
          source: { plan },
        });
        if (symbol.label && symbol.label !== inst.tag) {
          list.push({
            id: `symbol-caption:${inst.id}`,
            kind: "symbol-caption",
            tier: 3,
            rank: 0,
            tag: inst.tag,
            fullLabel,
            text: symbol.label,
            fontSizePx: 12,
            fontWeight: 400,
            anchor,
            segment: null,
            sourceId: inst.id,
            sourceKind: "symbol",
            source: { plan },
          });
        }
      }
    }
    for (const run of design.pipes || []) {
      if (!layerVisible(run.layer)) continue;
      const seg = longestPipeSegment(run.points);
      if (!seg || seg.length < 1) continue;
      const a = toScreen(seg.a);
      const b = toScreen(seg.b);
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      let angle = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
      if (angle > 90) angle -= 180;
      if (angle < -90) angle += 180;
      const text = `${run.underground ? "UG · " : ""}${feetInchesLabel(seg.length)} ⌀${run.diameterIn}″`;
      list.push({
        id: `pipe-label:${run.id}`,
        kind: "pipe-label",
        tier: 3,
        rank: 0,
        tag: run.id,
        fullLabel: `Pipe ${run.id} — ${run.service || "pipe"} · ⌀${run.diameterIn ?? "?"}″`,
        text,
        fontSizePx: 12,
        fontWeight: 600,
        anchor: { x: mid.x, y: mid.y, halfW: 0, halfH: 0 },
        segment: { angleDeg: angle, lengthPx: Math.hypot(b.x - a.x, b.y - a.y) },
        sourceId: run.id,
        sourceKind: "pipe",
        source: { plan: { x: (seg.a.x + seg.b.x) / 2, y: (seg.a.y + seg.b.y) / 2 } },
      });
    }
    for (const a of design.annotations || []) {
      if (!a || a.kind !== "label" || !Array.isArray(a.points) || a.points.length === 0) continue;
      const p = toScreen(a.points[0]);
      list.push({
        id: `annotation:${a.id}`,
        kind: "annotation",
        tier: 3,
        rank: 0,
        tag: a.text || "",
        fullLabel: a.text || a.id,
        text: a.text || "",
        fontSizePx: 13,
        fontWeight: 400,
        anchor: { x: p.x, y: p.y, halfW: 0, halfH: 0 },
        segment: null,
        sourceId: a.id,
        sourceKind: "annotation",
        source: { plan: a.points[0] },
      });
    }
    for (const room of design.rooms || []) {
      if (!room || !Array.isArray(room.polygon) || room.polygon.length < 3) continue;
      const c = toScreen(centroid(room.polygon));
      const area = polygonArea(room.polygon) / 144;
      const plan = centroid(room.polygon);
      list.push({
        id: `room-label:${room.id}`,
        kind: "room-label",
        tier: 3,
        rank: 0,
        tag: room.label,
        fullLabel: room.label,
        text: room.label,
        fontSizePx: 13,
        fontWeight: 600,
        anchor: { x: c.x, y: c.y, halfW: 0, halfH: 0 },
        segment: null,
        sourceId: room.id,
        sourceKind: "room",
        source: { plan },
      });
      list.push({
        id: `room-area:${room.id}`,
        kind: "room-area",
        tier: 3,
        rank: 0,
        tag: room.label,
        fullLabel: `${room.label} — ${area.toFixed(0)} sq ft`,
        text: `${area.toFixed(0)} sq ft`,
        fontSizePx: 12,
        fontWeight: 400,
        anchor: { x: c.x, y: c.y + 16, halfW: 0, halfH: 0 },
        segment: null,
        sourceId: room.id,
        sourceKind: "room",
        source: { plan },
      });
    }
    return list;
  }, [labelEngineActive, design, toScreen, view.scale, labelSourceProjectId, layerVisible]);
  /* eslint-disable react-hooks/refs -- no ref is read here; the compiler's taint tracking carries the committed-tier derivation above (see its disable) into labelEffectiveMaxTier. */
  const labelLayout = useMemo(() => {
    if (!labelEngineActive || labelCandidates.length === 0) return null;
    return layoutPlotPlanLabels({
      candidates: labelCandidates,
      viewport: { left: 0, top: 0, right: canvasSize.w, bottom: canvasSize.h },
      maxTier: labelEffectiveMaxTier,
      measureTextWidth: textMeasurer.measure,
    });
  }, [labelEngineActive, labelCandidates, canvasSize, labelEffectiveMaxTier, textMeasurer]);
  /* eslint-enable react-hooks/refs */
  // Every label the layout did not place, with the reason it was
  // withheld — "collision" (eligible at this zoom, no legal spot) or
  // "tier" (not eligible at this zoom). The disclosure lists exactly
  // these, never a count of labels that merely do not exist; the two
  // reasons are shown separately so a Tier 2 tag hidden by zoom is
  // never confused with a Tier 1 tag hidden by collision.
  const labelHidden = useMemo(() => {
    if (!labelLayout) return [];
    return [...labelLayout.withheld, ...labelLayout.tierHidden];
  }, [labelLayout]);
  const labelHiddenByCollision = useMemo(
    () => labelHidden.filter((h) => h.reason === "collision"),
    [labelHidden],
  );
  const labelHiddenByTier = useMemo(
    () => labelHidden.filter((h) => h.reason === "tier"),
    [labelHidden],
  );
  const labelHiddenFiltered = useMemo(() => {
    const q = labelSearch.trim().toLowerCase();
    if (!q) return labelHidden;
    return labelHidden.filter((h) => `${h.fullLabel || ""} ${h.tag || ""}`.toLowerCase().includes(q));
  }, [labelHidden, labelSearch]);
  // Find (read-only): select the hidden label's source object and centre
  // it at a scale that reveals its tier — fit for Tier 1, 1.6x fit for
  // Tier 2, 2.6x fit for Tier 3 — clamped to [fitScale, MAX_SCALE].
  // Marks user navigation so the open-time auto-fit never re-fits over
  // it. No design mutation, no undo entry.
  //
  // Finding A (PR #862 fix round 1): not every persistent label has
  // a selection kind. Annotations have no reducer SELECT kind (do not
  // invent one), so for them — and any other nonselectable persistent
  // label — Find shows a read-only identity disclosure with the exact
  // full source text instead of selecting, whether or not the layout
  // can place the label. If the source is gone from the design, the
  // disclosure says so honestly and nothing is selected: a
  // missing-source label never resolves to a different object.
  const findLabel = (candidate) => {
      const plan = candidate?.source?.plan;
      if (!plan || !labelFitScale) return;
      const factor = candidate.tier === 3 ? 2.6 : candidate.tier === 2 ? 1.6 : 1.0;
      const scale = Math.min(MAX_SCALE, Math.max(labelFitScale, labelFitScale * factor));
      setView({
        scale,
        ox: canvasSize.w / 2 - plan.x * scale,
        oy: canvasSize.h / 2 - plan.y * scale,
      });
      // eslint-disable-next-line react-hooks/immutability -- gesture bookkeeping ref, written from event handlers exactly like onWheel's userNavRef write; Find centres the view, so it must cancel the pending fit the same way.
      userNavRef.current = true;
      if (candidate.sourceKind === "symbol" || candidate.sourceKind === "pipe" || candidate.sourceKind === "room") {
        dispatch({ type: "SELECT", selection: { kind: candidate.sourceKind, id: candidate.sourceId } });
        setLabelFoundDetail(null);
        return;
      }
      const stillExists =
        candidate.sourceKind === "annotation"
          ? (design.annotations || []).some((a) => a.id === candidate.sourceId)
          : false;
      setLabelFoundDetail({
        id: candidate.id,
        kind: candidate.kind,
        tag: candidate.tag,
        fullLabel: candidate.fullLabel || candidate.tag,
        reason: candidate.reason,
        unavailable: !stillExists,
        forKey: autoFitKey,
      });
  };
  // Shared pointer handlers for EVERY tappable tag on this canvas —
  // phone-overview tags and label-engine tags alike (#869 contract,
  // unified at the PR #862 transplant so the two tag kinds can never
  // drift apart): the tag is the touch target, tapping selects its
  // object, and a drag starting on the tag pans from the DOWN point.
  // Explicit pan intent (middle button, Pan tool, Space held) is
  // navigation, not selection: it arms the pan at the down point
  // without dispatching SELECT (dispatching first would silently
  // reselect under a drag that only meant to move the view). A plain
  // left-button / touch press selects at down — the preexisting
  // canvas policy, so a touch drag from a tag keeps its object
  // selected — and arms its pan on move via maybeArmTagPan
  // (canvas-level move handler with svg capture; the tag's own
  // onPointerMove is the no-capture fallback). A fresh press clears
  // any stale capture-loss flag for its pointerId (ids are reused
  // after release; the svg-level down handler never fires for a tag
  // press) and records the drag owner. Pointer capture lives on the
  // stable svg, not the transient tag <g>: the tag can disappear
  // mid-drag (threshold, collision filtering, selection change) and
  // removal would release a tag-owned capture, losing pointerup
  // outside the canvas and stranding the drag refs. Read-only:
  // selection only, no edits.
  // Plain function (not useCallback): the handlers must see the
  // current render's drag/tool/spaceDown state through
  // maybeArmTagPan — a memoized binder could arm a pan against a
  // stale drag.
  const bindTagPointerHandlers = (selection) => ({
      onPointerDown: (e) => {
        e.stopPropagation();
        deadPointersRef.current.delete(e.pointerId);
        dragPointerRef.current = e.pointerId;
        tagDragStart.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY };
        tagPanArmedRef.current = null;
        const explicitPan = e.button === 1 || tool === "pan" || spaceDown;
        if (!explicitPan) {
          dispatch({ type: "SELECT", selection });
        }
        if (explicitPan) {
          const gv = gestureView();
          const start = eventPoint(e);
          tagPanArmedRef.current = e.pointerId;
          setDrag({ kind: "pan", start, ox: gv.ox, oy: gv.oy });
          lastPanPointRef.current = start;
          gestureTrace("pan-start", { drag: { kind: "pan", start: { ...start }, ox: gv.ox, oy: gv.oy }, gestureView: { ...gv }, tag: true });
        }
        try {
          svgRef.current?.setPointerCapture(e.pointerId);
        } catch {
          // Not implemented (jsdom) — the tag's own onPointerMove
          // remains as the no-capture fallback arming path.
        }
      },
      onPointerMove: (e) => {
        maybeArmTagPan(e);
      },
  });

  // Render the accepted overview tags above the glyphs: one short tag per
  // accepted equipment symbol, on a dark halo so it stays legible over the
  // dense cluster. data-label-kind classifies each text for the geometry
  // guard (equipment-tag = eligible industrial label); a withheld tag is
  // never lost — tapping its glyph selects it (selected-first) and the
  // selection panel/disclosure shows its full tag.
  //
  // The tags are themselves the touch target: tapping a tag selects its
  // equipment (the halo is a ~45x15px target, far larger than the 1-2px
  // glyph underneath at fit scale, where a pixel-perfect glyph tap is
  // not reliably possible). The handler stops propagation so the canvas
  // hit-test underneath does not re-select whatever pipe the tag happens
  // to sit over. Read-only: selection only, no edits.
  const renderPhoneOverviewTags = () => {
    if (!phoneOverviewTags || phoneOverviewTags.length === 0) return null;
    return (
      <g key="phone-overview-tags" data-phone-overview-tags>
        {phoneOverviewTags.map((t) => (
          <g
            key={t.id}
            style={{ cursor: "pointer" }}
            {...bindTagPointerHandlers({ kind: "symbol", id: t.symbolId })}
          >
            <rect
              x={t.screenX - t.widthPx / 2}
              y={t.screenY - 12}
              width={t.widthPx}
              height={15}
              rx={3}
              fill="rgba(2,6,23,0.78)"
              stroke="rgba(148,163,184,0.4)"
              strokeWidth={0.5}
            />
            <text
              x={t.screenX}
              y={t.screenY}
              textAnchor="middle"
              fontSize={PHONE_OVERVIEW_TAG_FONT_PX}
              fontWeight={600}
              fill="#fde68a"
              data-label-kind="equipment-tag"
              data-symbol-id={t.symbolId}
            >
              {t.tag}
            </text>
          </g>
        ))}
      </g>
    );
  };

  // Render the engine's placed labels above the glyphs. Each label is
  // the text the layout computed, at the font size its tier requires
  // (Tier 1 13px, Tier 2/3 12px — never smaller), with a narrow ~2px
  // halo (paintOrder="stroke") so it stays legible over the dense
  // cluster. data-label-kind classifies each text for the geometry
  // guard, exactly like the routines' own labels did; data-tier records
  // the tier that placed it. A label placed below its glyph carries a
  // thin leader back to a small dot on the glyph's edge (at most four
  // leaders per viewport — the layout enforces the cap). Rotated pipe
  // labels carry their angle as an SVG rotate about the text anchor.
  // Tap behaviour is bindTagPointerHandlers above (shared with the
  // overview tags);
  // annotations are not selectable, so they carry no handlers.
  const renderLabelEngineTags = () => {
    if (!labelLayout || labelLayout.placed.length === 0) return null;
    return (
      <g key="label-engine-tags" data-label-engine-tags>
        {labelLayout.placed.map((p) => {
          const selectable =
            p.sourceKind === "symbol" || p.sourceKind === "pipe" || p.sourceKind === "room";
          const tap = selectable
            ? bindTagPointerHandlers({ kind: p.sourceKind, id: p.sourceId })
            : {};
          return (
            <g key={p.id} style={selectable ? { cursor: "pointer" } : undefined} {...tap}>
              {p.leader && (
                <g pointerEvents="none">
                  <line
                    x1={p.leader.x1}
                    y1={p.leader.y1}
                    x2={p.leader.x2}
                    y2={p.leader.y2}
                    stroke="#e2e8f0"
                    strokeWidth={1}
                  />
                  <circle cx={p.leader.dotX} cy={p.leader.dotY} r={1.5} fill="#e2e8f0" />
                </g>
              )}
              <text
                x={p.textX}
                y={p.textY}
                textAnchor="middle"
                fontSize={p.fontSizePx}
                fontWeight={p.fontWeight}
                fill={p.kind === "equipment-tag" ? "#fde68a" : p.kind === "annotation" ? "#94a3b8" : "#e0f2fe"}
                stroke="#0f172a"
                strokeWidth={2}
                paintOrder="stroke"
                strokeLinejoin="round"
                data-label-kind={p.kind}
                data-tier={p.tier}
                data-symbol-id={p.sourceKind === "symbol" ? p.sourceId : undefined}
                data-run-id={p.sourceKind === "pipe" ? p.sourceId : undefined}
                data-room-id={p.sourceKind === "room" ? p.sourceId : undefined}
                data-annotation-id={p.sourceKind === "annotation" ? p.sourceId : undefined}
                transform={
                  p.position === "rotated" && Number.isFinite(p.angleDeg)
                    ? `rotate(${p.angleDeg.toFixed(1)} ${p.textX} ${p.textY})`
                    : undefined
                }
              >
                {p.text}
              </text>
            </g>
          );
        })}
      </g>
    );
  };

  // Visio-style grid: light minor lines every gridIn, emphasized major
  // lines every MAJOR_GRID_EVERY minor lines (every 30″ on the 6″ default).
  const minorPx = gridIn * view.scale;
  const majorPx = minorPx * MAJOR_GRID_EVERY;
  let minorGridPath = "";
  for (let i = 1; i < MAJOR_GRID_EVERY; i += 1) {
    const p = (i * minorPx).toFixed(2);
    minorGridPath += `M ${p} 0 L ${p} ${majorPx.toFixed(2)} M 0 ${p} L ${majorPx.toFixed(2)} ${p} `;
  }

  const renderHouseSelection = () => {
    if (selection?.kind !== "house" && selection?.kind !== "group") return null;
    const scope = scopeOfSelection(design, selection, []);
    if (!scope) return null;
    const inScope = (list, key) => {
      const ids = new Set(scope[key]);
      return (list || []).filter((x) => ids.has(x.id));
    };
    const points = [
      ...inScope(design.walls, "walls").flatMap((w) => [w.a, w.b]),
      ...inScope(design.rooms, "rooms").flatMap((r) => r.polygon),
      ...inScope(decksOf(design), "decks").flatMap((d) => [d.a, d.b]),
      // A group can be furniture or symbols alone, so their positions count too.
      ...(selection.kind === "group"
        ? [...inScope(design.furniture, "furniture"), ...inScope(design.symbols, "symbols")].map((p) => ({ x: p.x, y: p.y }))
        : []),
    ];
    if (points.length === 0) return null;
    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    const a = toScreen({ x: Math.min(...xs) - 12, y: Math.min(...ys) - 12 });
    const b = toScreen({ x: Math.max(...xs) + 12, y: Math.max(...ys) + 12 });
    const label = selection.kind === "house"
      ? "House selected: drag to move, arrow keys nudge"
      : "Selected: drag to move, arrow keys nudge";
    return (
      <g pointerEvents="none" data-testid="house-selection">
        <rect x={a.x} y={a.y} width={b.x - a.x} height={b.y - a.y} fill="none"
          stroke="#f59e0b" strokeWidth={thicknessPx} strokeDasharray="12 6" />
        <text x={a.x} y={a.y - 8} fontSize={13} fontWeight={600} fill="#f59e0b" data-label-kind="selection-hint">
          {label}
        </text>
      </g>
    );
  };

  const renderDeck = (deck) => {
    const a = toScreen(deck.a);
    const b = toScreen(deck.b);
    const selected = selection?.kind === "deck" && selection.id === deck.id;
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    const color = selected ? "#f59e0b" : "#a0744a";
    return (
      <g key={deck.id} pointerEvents="none">
        <rect x={x} y={y} width={Math.abs(b.x - a.x)} height={Math.abs(b.y - a.y)}
          fill="rgba(160,116,74,0.12)" stroke={color} strokeWidth={thicknessPx} strokeDasharray="10 6" />
        {/* Deck label — a detail label, hidden at fit-to-view scales; on a
            phone pane the selector may withhold it when it would collide or
            clip (tapping the deck selects it, selected-first). While the
            label engine is active the deck text stays off entirely
            (Finding C): the engine owns every industrial label and the
            legacy pass must not paint a second set that can overlap it. */}
        {showDetailLabels && !labelEngineActive && (!phoneLabelAccepted || phoneLabelAccepted.has(`deck:${deck.id}`)) && (
          <text x={x + 6} y={y + 16} fontSize={13} fontWeight={600} fill={color} data-label-kind="deck-label" data-deck-id={deck.id}>
            {`${DECK_MATERIALS[deck.material]?.label || "Deck"}, top ${deck.dropIn}″ below threshold`}
          </text>
        )}
      </g>
    );
  };

  const renderWall = (wall) => {
    const isSelected = selection?.kind === "wall" && selection?.id === wall.id;
    const segments = splitWallByOpenings(wall, design.openings, {
      wallHeightIn: design.settings.wallHeightIn,
    });
    const solids = segments.filter((s) => s.kind === "wall");
    // Architectural dimension line (Visio-style): offset past the wall face,
    // with 45° slash ticks and the measurement. Updates as the wall resizes.
    const dim = dimensionGeometry(wall, design.settings.wallThicknessIn / 2 + 10);
    const { stroke: wallStroke, pattern: coveringPattern } = wallCoveringStroke(wall, { isSelected, scale: view.scale });
    return (
      <g key={wall.id}>
        {coveringPattern && (
          <defs>
            <pattern id={coveringPattern.id} patternUnits="userSpaceOnUse" width={coveringPattern.tilePx} height={coveringPattern.tilePx}>
              <image href={coveringPattern.dataUrl} x={0} y={0} width={coveringPattern.tilePx} height={coveringPattern.tilePx} preserveAspectRatio="xMidYMid slice" />
            </pattern>
          </defs>
        )}
        {solids.map((s, i) => {
          const a = toScreen(s.a);
          const b = toScreen(s.b);
          return (
            <line
              key={i}
              x1={a.x} y1={a.y} x2={b.x} y2={b.y}
              stroke={wallStroke}
              strokeWidth={thicknessPx}
              strokeLinecap="round"
            />
          );
        })}
        {renderOpenings(wall, isSelected)}
        {/* Dimension label — a detail label, hidden at fit-to-view scales. */}
        {dim && showDetailLabels && (() => {
          const a = toScreen(dim.lineA);
          const b = toScreen(dim.lineB);
          const t1a = toScreen(dim.tickA.a);
          const t1b = toScreen(dim.tickA.b);
          const t2a = toScreen(dim.tickB.a);
          const t2b = toScreen(dim.tickB.b);
          const lp = toScreen(dim.labelPos);
          return (
            <g stroke="#9ca3af" strokeWidth={1}>
              <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} />
              <line x1={t1a.x} y1={t1a.y} x2={t1b.x} y2={t1b.y} strokeWidth={1.5} />
              <line x1={t2a.x} y1={t2a.y} x2={t2b.x} y2={t2b.y} strokeWidth={1.5} />
              {/* Dimension text — on a phone pane the selector may withhold
                  it when it would collide or clip; the line stays, and
                  tapping the wall selects it (selected-first). While the
                  label engine is active the dimension text stays off
                  entirely (Finding C): the engine owns every industrial
                  label and the legacy pass must not paint a second set
                  that can overlap it. */}
              {!labelEngineActive && (!phoneLabelAccepted || phoneLabelAccepted.has(`wall:${wall.id}`)) && (
              <text
                x={lp.x} y={lp.y}
                textAnchor="middle"
                fontSize={12}
                data-label-kind="wall-label" data-wall-id={wall.id}
                fill="#9ca3af"
                stroke="none"
                transform={`rotate(${dim.labelAngle} ${lp.x} ${lp.y})`}
              >
                {feetInchesLabel(dim.length)}
              </text>
              )}
            </g>
          );
        })()}
        {isSelected && ["a", "b"].map((end) => {
          const p = toScreen(wall[end]);
          return (
            <circle
              key={end} cx={p.x} cy={p.y} r={7}
              fill="#f59e0b" stroke="#fff" strokeWidth={2}
              style={{ cursor: "grab" }}
            />
          );
        })}
      </g>
    );
  };

  const renderOpenings = (wall, wallSelected) => {
    const len = wallLength(wall);
    if (len === 0) return null;
    const dir = { x: (wall.b.x - wall.a.x) / len, y: (wall.b.y - wall.a.y) / len };
    const normal = { x: dir.y, y: -dir.x };
    return design.openings
      .filter((o) => o.wallId === wall.id)
      .map((o) => {
        const isSelected = selection?.kind === "opening" && selection?.id === o.id;
        const g1 = { x: wall.a.x + dir.x * o.offsetIn, y: wall.a.y + dir.y * o.offsetIn };
        const g2 = { x: wall.a.x + dir.x * (o.offsetIn + o.widthIn), y: wall.a.y + dir.y * (o.offsetIn + o.widthIn) };
        const s1 = toScreen(g1);
        const s2 = toScreen(g2);
        const color = isSelected ? "#f59e0b" : o.type === "door" ? "#34d399" : "#60a5fa";
        if (o.type === "door") {
          // swing arc: quarter circle of radius = gap width around the
          // stored hinge, from the open leaf to the closed position.
          const frame = doorSwingFrame(wall, o);
          const hinge = toScreen(frame.hinge);
          const latch = toScreen(frame.latch);
          const r = Math.max(8, Math.hypot(latch.x - hinge.x, latch.y - hinge.y));
          const aOpen = Math.atan2(frame.openDir.y, frame.openDir.x);
          const aClosed = Math.atan2(latch.y - hinge.y, latch.x - hinge.x);
          let sweep = aClosed - aOpen;
          while (sweep > Math.PI) sweep -= 2 * Math.PI;
          while (sweep < -Math.PI) sweep += 2 * Math.PI;
          const steps = 12;
          let arc = `M ${hinge.x + r * Math.cos(aOpen)} ${hinge.y + r * Math.sin(aOpen)}`;
          for (let i = 1; i <= steps; i += 1) {
            const a = aOpen + (sweep * i) / steps;
            arc += ` L ${hinge.x + r * Math.cos(a)} ${hinge.y + r * Math.sin(a)}`;
          }
          const leafEnd = { x: hinge.x + frame.openDir.x * r, y: hinge.y + frame.openDir.y * r };
          return (
            <g key={o.id}>
              <line x1={s1.x} y1={s1.y} x2={s2.x} y2={s2.y} stroke="#111827" strokeWidth={thicknessPx + 2} />
              <line x1={hinge.x} y1={hinge.y} x2={leafEnd.x} y2={leafEnd.y} stroke={color} strokeWidth={2} />
              <path d={arc} fill="none" stroke={color} strokeWidth={1.5} strokeDasharray="4 3" />
              <rect
                x={Math.min(s1.x, s2.x) - 8} y={Math.min(s1.y, s2.y) - 8}
                width={Math.abs(s2.x - s1.x) + 16} height={Math.abs(s2.y - s1.y) + 16}
                fill="transparent"
              />
            </g>
          );
        }
        // window: double line across the gap
        const off = (thicknessPx / 4) * 1;
        const w1a = { x: s1.x + normal.x * off, y: s1.y + normal.y * off };
        const w1b = { x: s2.x + normal.x * off, y: s2.y + normal.y * off };
        const w2a = { x: s1.x - normal.x * off, y: s1.y - normal.y * off };
        const w2b = { x: s2.x - normal.x * off, y: s2.y - normal.y * off };
        return (
          <g key={o.id}>
            <line x1={s1.x} y1={s1.y} x2={s2.x} y2={s2.y} stroke="#111827" strokeWidth={thicknessPx + 2} />
            <line x1={w1a.x} y1={w1a.y} x2={w1b.x} y2={w1b.y} stroke={color} strokeWidth={2.5} />
            <line x1={w2a.x} y1={w2a.y} x2={w2b.x} y2={w2b.y} stroke={color} strokeWidth={2.5} />
            <line x1={s1.x} y1={s1.y} x2={w1a.x} y2={w1a.y} stroke={color} strokeWidth={2} />
            <line x1={s2.x} y1={s2.y} x2={w1b.x} y2={w1b.y} stroke={color} strokeWidth={2} />
            <line x1={s1.x} y1={s1.y} x2={w2a.x} y2={w2a.y} stroke={color} strokeWidth={2} />
            <line x1={s2.x} y1={s2.y} x2={w2b.x} y2={w2b.y} stroke={color} strokeWidth={2} />
          </g>
        );
      });
  };

  // Furniture and rooms render through the domain-extensible symbol
  // registry: new symbol domains draw with zero canvas changes.
  const renderFurniture = (piece) => {
    const isSelected = selection?.kind === "furniture" && selection?.id === piece.id;
    const isMulti = (multiSelection || []).some((m) => m.id === piece.id);
    return renderSymbol2D("furniture", piece.catalogId, piece, {
      toScreen,
      scale: view.scale,
      highlighted: isSelected || isMulti,
    });
  };

  const renderRoom = (room) => renderSymbol2D("rooms", null, room, {
    toScreen,
    scale: view.scale,
    highlighted: selection?.kind === "room" && selection?.id === room.id,
    phoneLabelPolicy,
  });

  // ---- Phase 2: piping mode ----
  // Pipe run: polyline with width from the nominal diameter, plus a
  // D2 (c): flanges grouped by run ONCE per render. connectionFlanges
  // scans the whole design (every pipe, every junction) and renderPipe
  // used to run it per pipe — 91 full scans per render of the FCCU plan.
  // The grouped map lives in the domain layer's WeakMap
  // (connectionFlangesByRun, keyed on design identity + registry
  // generation), so this call is an O(1) lookup on a hit and a single
  // grouping on a miss — it is deliberately NOT wrapped in useMemo:
  // useMemo([design]) bypassed the registry-generation guard, so a
  // re-render of the SAME design object after a registration/reset
  // served the old flange geometry while the memoized elevation path
  // already used the new generation (D2 fix-round Gate 3). Calling the
  // domain function directly every render keeps the two paths in lockstep.
  // Same flange objects, same order. (The per-pipe scan this replaced
  // measured ~930ms/pass on the FCCU plot and starved the fitted
  // paint in the 2026-12-12 live check — PR #862 fix round 2; the
  // in-branch useMemo hoist from that round was retired in favour of
  // this domain-level grouping at transplant.)
  const flangesByRun = connectionFlangesByRun(design);
  // dimension label (length + diameter) on its longest segment. Selected
  // runs show draggable vertex handles.
  const renderPipe = (run) => {
    if (!layerVisible(run.layer)) return null;
    const isSelected = selection?.kind === "pipe" && selection?.id === run.id;
    const pts = (run.points || []).map(toScreen).map((p) => `${p.x},${p.y}`).join(" ");
    const widthPx = Math.max(2.5, (run.diameterIn || 2) * view.scale * 0.6);
    const seg = longestPipeSegment(run.points);
    let label = null;
    if (seg && seg.length >= 1) {
      const a = toScreen(seg.a);
      const b = toScreen(seg.b);
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      let angle = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
      if (angle > 90) angle -= 180;
      if (angle < -90) angle += 180;
      label = (
        <text
          x={mid.x} y={mid.y - 8} textAnchor="middle" fontSize={11} fontWeight={600}
          fill="#e0f2fe" transform={`rotate(${angle.toFixed(1)} ${mid.x} ${mid.y})`}
          data-label-kind="pipe-label" data-run-id={run.id}
        >
          {run.underground ? "UG · " : ""}{feetInchesLabel(seg.length)} ⌀{run.diameterIn}″
        </text>
      );
    }
    // Flanged connections (equipment nozzles + pipe-to-pipe junctions)
    // and the plan break indication where the run steps in elevation to
    // cross another pipe — both from the shared domain models.
    const flanges = flangesByRun.get(run.id) ?? [];
    const segElevs = segmentElevationsForDesign(design, run);
    const jogTicks = [];
    for (let i = 1; i + 1 < (run.points || []).length; i += 1) {
      if (segElevs[i] === segElevs[i - 1]) continue;
      const v = toScreen(run.points[i]);
      const a = toScreen(run.points[i - 1]);
      const len = Math.hypot(v.x - a.x, v.y - a.y) || 1;
      const ux = (v.x - a.x) / len;
      const uy = (v.y - a.y) / len;
      for (const off of [-4, 4]) {
        jogTicks.push(
          <line
            key={`jog-${i}-${off}`}
            x1={v.x + ux * off - uy * 7}
            y1={v.y + uy * off + ux * 7}
            x2={v.x + ux * off + uy * 7}
            y2={v.y + uy * off - ux * 7}
            stroke="#f8fafc"
            strokeWidth={1.75}
            data-jog="true"
          />,
        );
      }
    }
    return (
      <g key={run.id}>
        <polyline
          points={pts}
          fill="none"
          stroke={isSelected ? "#f59e0b" : finalPipeColor(design, run)}
          strokeWidth={widthPx}
          strokeLinecap={run.underground ? "butt" : "round"}
          strokeLinejoin="round"
          strokeDasharray={run.underground ? `${widthPx * 3} ${widthPx * 1.5}` : undefined}
          opacity={0.9}
          data-underground={run.underground ? "true" : undefined}
        />
        {jogTicks}
        {flanges.map((f) => {
          const s = toScreen(f);
          const dims = flangeDims(f.sizeIn);
          return (
            <FlangePairGlyph
              key={`flange-${f.end}`}
              x={s.x}
              y={s.y}
              angleDeg={f.axisDeg}
              od={dims.odIn * view.scale}
              thickness={dims.thicknessIn * view.scale}
              pair
              stroke="#f8fafc"
              testId={`pipe-flange-${run.id}-${f.end}`}
            />
          );
        })}
        {/* Pipe dimension label — a detail label, hidden at fit-to-view
            scales, where dozens of them stack into an unreadable pile.
            While a phone label policy owns industrial text, the policy's
            overlay renders it deconflicted instead. */}
        {showDetailLabels && !phonePolicySuppressesIndustrialText(phoneLabelPolicy) && label}
        {isSelected &&
          (run.points || []).map((v, i) => {
            const s = toScreen(v);
            return (
              <circle key={i} cx={s.x} cy={s.y} r={6} fill="#f59e0b" stroke="#fff" strokeWidth={1.5} />
            );
          })}
      </g>
    );
  };

  const renderPipingSymbol = (inst) => {
    if (!layerVisible(inst.layer)) return null;
    const isSelected = selection?.kind === "symbol" && selection?.id === inst.id;
    return renderSymbol2D(inst.domain, inst.symbolId, inst, {
      toScreen,
      scale: view.scale,
      highlighted: isSelected,
      color: effectiveColor(design, inst, undefined),
      phoneLabelPolicy,
    });
  };

  // Phase 3: org chart — people hierarchy diagram. The tree layout derives
  // from the chart's nodes at render time (see drawOrgChart).
  const renderOrgChart = (chart) => {
    const isSelected = selection?.kind === "orgchart" && selection?.id === chart.id;
    return drawOrgChart({
      chart,
      toScreen,
      scale: view.scale,
      highlighted: isSelected,
    });
  };

  // Printable paper sheet — WYSIWYG frame: dashed outline at the exact plan
  // region the sheet will print, with its size/orientation/fit-scale label.
  // pointerEvents="none": hit-testing is done manually in plan space so the
  // frame never swallows clicks meant for content inside it.
  const renderSheet = (sheet) => {
    const isSelected = selection?.kind === "sheet" && selection?.id === sheet.id;
    const b = sheetPlanBounds(sheet);
    const tl = toScreen({ x: b.x, y: b.y });
    const w = b.widthIn * view.scale;
    const h = b.heightIn * view.scale;
    const stroke = isSelected ? "#f59e0b" : "#22d3ee";
    return (
      <g key={sheet.id} pointerEvents="none">
        <rect
          x={tl.x} y={tl.y} width={w} height={h}
          fill="none" stroke={stroke} strokeWidth={isSelected ? 3 : 2}
          strokeDasharray="12 8"
        />
        {/* Sheet label — a detail label, hidden at fit-to-view scales. */}
        {showDetailLabels && (
          <text x={tl.x + 10} y={tl.y - 10} fontSize={13} fontWeight={700} fill={stroke} data-label-kind="sheet-label" data-sheet-id={sheet.id}>
            {`${getSheetSize(sheet.sizeId).label} · ${sheet.orientation} · ${fitScaleLabel(sheet.fitScale)}`}
          </text>
        )}
      </g>
    );
  };

  // In-progress pipe run: committed vertices, rubber band to the cursor,
  // and the running centerline length.
  // ---- VSDX import: read-only annotation paths/labels ----
  // Generic strokes Visio geometry maps to when no semantic match exists.
  // Rendered non-interactive (pointerEvents none); no editing tools in V1.
  const renderAnnotations = () => {
    const list = design.annotations || [];
    if (list.length === 0) return null;
    return (
      <g key="vsdx-annotations" pointerEvents="none">
        {list.map((a) => {
          if (!a || !Array.isArray(a.points) || a.points.length === 0) return null;
          const pts = a.points.map(toScreen);
          const strokeW = Math.max(1, (a.strokeWidthIn || 0.75) * view.scale * 0.6);
          if (a.kind === "label") {
            const p = pts[0];
            // VSDX annotation label — a detail label, hidden at
            // fit-to-view scales; the annotation path itself still draws.
            // While a phone label policy owns industrial text, the
            // policy's overlay renders it deconflicted instead.
            return showDetailLabels && !phonePolicySuppressesIndustrialText(phoneLabelPolicy) ? (
              <text key={a.id} x={p.x} y={p.y} fontSize={13} fill="#94a3b8" textAnchor="middle" data-label-kind="annotation" data-annotation-id={a.id}>
                {a.text || ""}
              </text>
            ) : null;
          }
          const path = pts.map((pt, i) => `${i === 0 ? "M" : "L"}${pt.x.toFixed(2)},${pt.y.toFixed(2)}`).join(" ");
          return (
            <path
              key={a.id}
              d={a.closed ? `${path} Z` : path}
              fill={a.closed ? "rgba(148,163,184,0.08)" : "none"}
              stroke="#8fa3bf"
              strokeWidth={strokeW}
              strokeDasharray="7 5"
            />
          );
        })}
      </g>
    );
  };

  const renderPipePreview = () => {
    if (tool !== "pipe" || !pipePreview || pipePreview.length === 0) return null;
    const all = hoverPoint ? [...pipePreview, hoverPoint] : pipePreview;
    const pts = all.map(toScreen).map((p) => `${p.x},${p.y}`).join(" ");
    const end = toScreen(all[all.length - 1]);
    return (
      <g pointerEvents="none">
        <polyline
          points={pts} fill="none" stroke="#38bdf8" strokeWidth={3}
          strokeDasharray="10 6" strokeLinecap="round"
        />
        {pipePreview.map((v, i) => {
          const s = toScreen(v);
          return <circle key={i} cx={s.x} cy={s.y} r={4} fill="#38bdf8" />;
        })}
        <text x={end.x} y={end.y - 12} textAnchor="middle" fontSize={13} fontWeight={600} fill="#38bdf8">
          {feetInchesLabel(pipeRunLengthIn(all))} · double-click or Enter to finish
        </text>
      </g>
    );
  };

  // Visio-style rotation handle: the selected furniture piece or symbol, as
  // { kind, id, x, y, widthIn, depthIn, rotationDeg }, or null.
  const rotatableSelection = () => {
    if (selection?.kind === "furniture") {
      const piece = design.furniture.find((f) => f.id === selection.id);
      if (!piece) return null;
      return { kind: "furniture", id: piece.id, x: piece.x, y: piece.y, rotationDeg: piece.rotationDeg || 0, ...pieceSize(piece) };
    }
    if (selection?.kind === "symbol") {
      const inst = (design.symbols || []).find((s) => s.id === selection.id);
      const symbol = inst && layerVisible(inst.layer) && findSymbol(inst.domain, inst.symbolId);
      if (!symbol) return null;
      return {
        kind: "symbol", id: inst.id, x: inst.x, y: inst.y, rotationDeg: inst.rotationDeg || 0,
        widthIn: inst.widthIn ?? symbol.widthIn, depthIn: inst.depthIn ?? symbol.depthIn,
      };
    }
    return null;
  };

  const renderRotationHandle = () => {
    const target = rotatableSelection();
    if (!target) return null;
    const h = toScreen(rotationHandlePoint(target, view.scale));
    const rad = (target.rotationDeg * Math.PI) / 180;
    const edge = toScreen({ x: target.x + Math.sin(rad) * (target.depthIn / 2), y: target.y - Math.cos(rad) * (target.depthIn / 2) });
    const turning = drag?.kind === "rotate";
    return (
      <g key={`rotate-${target.id}`} pointerEvents="none" data-testid="rotation-handle">
        <line x1={edge.x} y1={edge.y} x2={h.x} y2={h.y} stroke="#f59e0b" strokeWidth={1.5} />
        <circle cx={h.x} cy={h.y} r={7} fill={turning ? "#f59e0b" : "#111827"} stroke="#f59e0b" strokeWidth={2} />
        <path
          d={`M ${h.x - 3.2} ${h.y - 1.5} A 3.5 3.5 0 1 0 ${h.x + 1.5} ${h.y - 3.2}`}
          fill="none" stroke={turning ? "#111827" : "#f59e0b"} strokeWidth={1.4}
        />
        {turning && (
          <text x={h.x} y={h.y - 14} textAnchor="middle" fontSize={11} fontWeight={600} fill="#fbbf24">
            {Math.round(target.rotationDeg)}°
          </text>
        )}
      </g>
    );
  };

  // Door flip handles on the selected door: ⇅ on the other face flips the
  // swing, ⇄ past the latch moves the hinge ("click where you want it").
  const selectedDoorFrame = () => {
    if (selection?.kind !== "opening") return null;
    const door = design.openings.find((o) => o.id === selection.id && o.type === "door");
    const wall = door && design.walls.find((w) => w.id === door.wallId);
    const frame = wall && doorSwingFrame(wall, door);
    return frame ? { door, frame } : null;
  };

  const renderDoorFlipHandles = () => {
    const sel = selectedDoorFrame();
    if (!sel) return null;
    const pts = doorHandlePoints(sel.frame, view.scale);
    const handle = (p, glyph, label) => {
      const c = toScreen(p);
      return (
        <g key={label}>
          <title>{label}</title>
          <circle cx={c.x} cy={c.y} r={8} fill="#111827" stroke="#34d399" strokeWidth={1.5} />
          <text x={c.x} y={c.y + 4} textAnchor="middle" fontSize={11} fontWeight={700} fill="#34d399">{glyph}</text>
        </g>
      );
    };
    return (
      <g key={`door-flip-${sel.door.id}`} pointerEvents="none" data-testid="door-flip-handles">
        {handle(pts.flipSwing, "⇅", "Flip swing (open to the other side)")}
        {handle(pts.flipHinge, "⇄", "Flip hinge side")}
      </g>
    );
  };

  // Corner resize handles on the selected furniture piece (screen-space
  // squares; hit-testing happens in plan space in onPointerDown).
  const renderResizeHandles = () => {
    if (selection?.kind !== "furniture") return null;
    const piece = design.furniture.find((f) => f.id === selection.id);
    if (!piece) return null;
    const { widthIn, depthIn } = pieceSize(piece);
    const corners = rotatedFootprintCorners({
      x: piece.x, y: piece.y, widthIn, depthIn, rotationDeg: piece.rotationDeg,
    }).map(toScreen);
    const s = 10;
    return (
      <g key={`handles-${piece.id}`} pointerEvents="none">
        {corners.map((c, i) => (
          <rect key={i} x={c.x - s / 2} y={c.y - s / 2} width={s} height={s}
            fill="#f59e0b" stroke="#ffffff" strokeWidth={1.5} />
        ))}
      </g>
    );
  };

  // End resize handles on the selected opening (screen-space squares at
  // the gap's two edges; hit-testing happens in plan space in
  // onPointerDown).
  const renderOpeningResizeHandles = () => {
    if (selection?.kind !== "opening") return null;
    const opening = design.openings.find((o) => o.id === selection.id);
    const span = opening && openingEndpoints(opening, design.walls);
    if (!span) return null;
    const s = 10;
    return (
      <g key={`opening-handles-${opening.id}`} pointerEvents="none">
        {[span.g1, span.g2].map((p, i) => {
          const c = toScreen(p);
          return (
            <rect key={i} x={c.x - s / 2} y={c.y - s / 2} width={s} height={s}
              fill="#f59e0b" stroke="#ffffff" strokeWidth={1.5} />
          );
        })}
      </g>
    );
  };
  // Placement ghost: semi-transparent preview of what the active tool
  // would place at the cursor. Renders on the preview layer only
  // (pointerEvents="none") — it is never committed to the design document.
  const GHOST = "#a78bfa";
  const renderGhost = () => {
    if (!ghost || drag) return null;
    if (ghost.kind === "room") {
      const pts = ghost.polygon.map(toScreen).map((p) => `${p.x},${p.y}`).join(" ");
      const c = toScreen({
        x: (ghost.polygon[0].x + ghost.polygon[2].x) / 2,
        y: (ghost.polygon[0].y + ghost.polygon[2].y) / 2,
      });
      return (
        <g pointerEvents="none" data-testid="placement-ghost">
          <polygon points={pts} fill={GHOST} fillOpacity={0.22}
            stroke={GHOST} strokeWidth={2} strokeDasharray="8 5" />
          <text x={c.x} y={c.y} textAnchor="middle" fontSize={13} fontWeight={600} fill={GHOST}>
            {ghost.label} · {feetInchesLabel(ghost.widthIn)} × {feetInchesLabel(ghost.depthIn)}
          </text>
        </g>
      );
    }
    if (ghost.kind === "opening") {
      const g1 = toScreen(ghost.g1);
      const g2 = toScreen(ghost.g2);
      return (
        <g pointerEvents="none" data-testid="placement-ghost">
          <line x1={g1.x} y1={g1.y} x2={g2.x} y2={g2.y}
            stroke={GHOST} strokeWidth={thicknessPx} strokeLinecap="butt"
            strokeDasharray="8 5" opacity={0.55} />
          <text x={(g1.x + g2.x) / 2} y={(g1.y + g2.y) / 2 - 12}
            textAnchor="middle" fontSize={13} fontWeight={600} fill={GHOST}>
            {ghost.type} · {feetInchesLabel(ghost.widthIn)}
          </text>
        </g>
      );
    }
    if (ghost.kind === "footprint") {
      const pts = rotatedFootprintCorners(ghost).map(toScreen).map((p) => `${p.x},${p.y}`).join(" ");
      const c = toScreen(ghost);
      return (
        <g pointerEvents="none" data-testid="placement-ghost">
          <polygon points={pts} fill={GHOST} fillOpacity={0.22}
            stroke={GHOST} strokeWidth={2} strokeDasharray="8 5" />
          <text x={c.x} y={c.y} textAnchor="middle" fontSize={13} fontWeight={600} fill={GHOST}>
            {ghost.label}
          </text>
        </g>
      );
    }
    if (ghost.kind === "orgchart") {
      // New charts anchor top-center, like the hit test and renderer.
      const w = ORG_CHART_METRICS.boxWidthIn;
      const h = ORG_CHART_METRICS.boxHeightIn;
      const tl = toScreen({ x: ghost.x - w / 2, y: ghost.y });
      return (
        <g pointerEvents="none" data-testid="placement-ghost">
          <rect x={tl.x} y={tl.y} width={w * view.scale} height={h * view.scale}
            fill={GHOST} fillOpacity={0.22}
            stroke={GHOST} strokeWidth={2} strokeDasharray="8 5" />
          <text x={tl.x + (w * view.scale) / 2} y={tl.y + (h * view.scale) / 2}
            textAnchor="middle" fontSize={13} fontWeight={600} fill={GHOST}>
            Org chart
          </text>
        </g>
      );
    }
    if (ghost.kind === "custom-shape") {
      const topLeft = toScreen({ x: ghost.x, y: ghost.y });
      const wPx = ghost.widthIn * view.scale;
      const hPx = ghost.heightIn * view.scale;
      return (
        <g pointerEvents="none" data-testid="placement-ghost">
          <rect x={topLeft.x} y={topLeft.y} width={wPx} height={hPx}
            fill={GHOST} fillOpacity={0.18}
            stroke={GHOST} strokeWidth={2} strokeDasharray="8 5" />
          <text x={topLeft.x + wPx / 2} y={topLeft.y + hPx / 2}
            textAnchor="middle" fontSize={13} fontWeight={600} fill={GHOST}>
            {ghost.label}
          </text>
        </g>
      );
    }
    if (ghost.kind === "anchor") {
      const s = toScreen(ghost);
      return (
        <g pointerEvents="none" data-testid="placement-ghost">
          <circle cx={s.x} cy={s.y} r={7} fill="none"
            stroke={GHOST} strokeWidth={2} strokeDasharray="4 3" />
          <line x1={s.x - 12} y1={s.y} x2={s.x + 12} y2={s.y} stroke={GHOST} strokeWidth={1.5} />
          <line x1={s.x} y1={s.y - 12} x2={s.x} y2={s.y + 12} stroke={GHOST} strokeWidth={1.5} />
        </g>
      );
    }
    return null;
  };
  const cursorForTool = {
    select: "default", wall: "crosshair", wallrect: "crosshair", deck: "crosshair", room: "copy", door: "crosshair",
    window: "crosshair", furniture: "copy", pipe: "crosshair", piping: "copy",
    orgchart: "copy", "custom-shape": "copy",
    erase: "not-allowed", pan: spaceDown ? "grabbing" : "grab",
    calibrate: "crosshair",
  }[tool] || "default";

  // ---- Visio-style rulers: thin strips along the top and left edges,
  // showing feet/inches and tracking pan/zoom ----
  const RULER_PX = 22;

  const renderRulers = () => {
    const { w, h } = canvasSize;
    if (w < 80 || h < 80) return null;
    // Minor ticks follow the grid spacing; widen when zoomed far out.
    let minorStep = gridIn;
    while (minorStep * view.scale < 12) minorStep *= 2;
    const isFootMark = (v) => Math.abs(v / 12 - Math.round(v / 12)) < 1e-9;
    const topTicks = [];
    const firstX = Math.floor(((RULER_PX - view.ox) / view.scale) / minorStep) * minorStep;
    for (let x = firstX; ; x += minorStep) {
      const sx = view.ox + x * view.scale;
      if (sx > w) break;
      if (sx < RULER_PX - 0.5) continue;
      const isFoot = isFootMark(x);
      topTicks.push({ pos: sx, isFoot, label: isFoot ? `${Math.round(x / 12)}′` : null });
    }
    const leftTicks = [];
    const firstY = Math.floor(((RULER_PX - view.oy) / view.scale) / minorStep) * minorStep;
    for (let y = firstY; ; y += minorStep) {
      const sy = view.oy + y * view.scale;
      if (sy > h) break;
      if (sy < RULER_PX - 0.5) continue;
      const isFoot = isFootMark(y);
      leftTicks.push({ pos: sy, isFoot, label: isFoot ? `${Math.round(y / 12)}′` : null });
    }
    return (
      <g onPointerDown={(e) => e.stopPropagation()} style={{ cursor: "default" }} data-ruler="true">
        <rect x={0} y={0} width={w} height={RULER_PX} fill="#0d1420" />
        <rect x={0} y={0} width={RULER_PX} height={h} fill="#0d1420" />
        {topTicks.map((t, i) => (
          <g key={`t${i}`}>
            <line x1={t.pos} y1={t.isFoot ? 5 : 12} x2={t.pos} y2={RULER_PX} stroke="#6b7280" strokeWidth={1} />
            {t.label && <text x={t.pos + 3} y={11} fontSize={9} fill="#9ca3af">{t.label}</text>}
          </g>
        ))}
        {leftTicks.map((t, i) => (
          <g key={`l${i}`}>
            <line x1={t.isFoot ? 5 : 12} y1={t.pos} x2={RULER_PX} y2={t.pos} stroke="#6b7280" strokeWidth={1} />
            {t.label && <text x={3} y={t.pos - 2} fontSize={9} fill="#9ca3af">{t.label}</text>}
          </g>
        ))}
        <rect x={0} y={0} width={RULER_PX} height={RULER_PX} fill="#1a2333" />
        <line x1={0} y1={RULER_PX} x2={w} y2={RULER_PX} stroke="#2b3648" strokeWidth={1} />
        <line x1={RULER_PX} y1={0} x2={RULER_PX} y2={h} stroke="#2b3648" strokeWidth={1} />
      </g>
    );
  };

  // CAD-style precision crosshair: full-viewport lines through the cursor
  // plus a live position/dimension HUD. Screen-space and pointer-transparent
  // so it never interferes with drawing; hidden while panning.
  const renderCrosshair = () => {
    if (!cursorScreen || drag?.kind === "pan") return null;
    const { w, h } = canvasSize;
    if (w < 80 || h < 80) return null;
    const cx = cursorScreen.x;
    const cy = cursorScreen.y;
    // The readout reports the snapped point the click would commit (see
    // crosshairReadout): the live draw endpoint while drawing, the pipe
    // rubber-band point for the pipe tool, the placement ghost's anchor when
    // one is showing, and the grid snap otherwise.
    const plan = toPlan(cursorScreen);
    const { point, dimLabel } = crosshairReadout({
      plan,
      ghost,
      drawPreview,
      tool,
      hoverPoint,
      pipePreview,
      snapOptions,
      pipeLengthIn: pipeRunLengthIn,
    });
    const lines = crosshairHudLines(point, dimLabel);
    // HUD box parks by the cursor, flips inside the viewport at the edges,
    // and hides when the viewport is too small to hold it (the crosshair
    // lines still render).
    const boxW = 172;
    const rowH = 17;
    const pad = 9;
    const boxH = lines.length * rowH + pad * 2 - 5;
    const box = crosshairHudBox({ cx, cy, w, h, boxW, boxH });
    return (
      <g pointerEvents="none" data-hud="crosshair">
        <line x1={cx} y1={0} x2={cx} y2={h} stroke="#7dd3fc" strokeOpacity={0.28} strokeWidth={1} />
        <line x1={0} y1={cy} x2={w} y2={cy} stroke="#7dd3fc" strokeOpacity={0.28} strokeWidth={1} />
        <rect x={cx - 5} y={cy - 5} width={10} height={10} fill="none" stroke="#7dd3fc" strokeWidth={1.5} />
        {box && (
          <>
            <rect x={box.bx} y={box.by} width={boxW} height={boxH} rx={4} fill="#0b1220" fillOpacity={0.92} stroke="#334155" strokeWidth={1} />
            {lines.map((ln, i) => (
              <text
                key={i}
                x={box.bx + pad}
                y={box.by + pad + 12 + i * rowH}
                fontSize={12}
                fontFamily="ui-monospace, SFMono-Regular, monospace"
                fill={i === 0 ? "#e2e8f0" : "#6ee7b7"}
              >
                {ln}
              </text>
            ))}
          </>
        )}
      </g>
    );
  };

  // Furniture counts too: a furniture-only plan (e.g. a set dropped from
  // Favorites onto a blank plan) must not stay hidden under the prompt.
  const isEmpty = design.walls.length === 0 && design.rooms.length === 0
    && (design.furniture || []).length === 0
    && (design.pipes || []).length === 0 && (design.symbols || []).length === 0
    && (design.orgCharts || []).length === 0 && (design.annotations || []).length === 0
    // A placed background (scan / plan image to trace) is the starting point.
    && !design.underlay;

  // ---- Background underlay: drawn beneath the grid and the plan,
  // scaling/panning with the canvas transform ----
  // H1/G5: hidden means drawn nowhere (not deleted); a quarter-turn
  // rotation renders about the image center, matching the plan-space
  // registration the calibration helpers use.
  const renderUnderlay = () => {
    const u = design.underlay;
    if (!u || u.visible === false) return null;
    const deg = underlayRotationDeg(u);
    const { widthIn, heightIn } = underlayDisplaySizeIn(u);
    const topLeft = toScreen({ x: u.x, y: u.y });
    const w = widthIn * view.scale;
    const h = heightIn * view.scale;
    if (!(w > 0) || !(h > 0)) return null;
    const transform = deg === 0 ? undefined : `rotate(${deg} ${topLeft.x + w / 2} ${topLeft.y + h / 2})`;
    return (
      <image
        href={u.dataUrl}
        x={topLeft.x}
        y={topLeft.y}
        width={w}
        height={h}
        opacity={u.opacity}
        preserveAspectRatio="none"
        transform={transform}
      />
    );
  };

  // ---- Scale-calibration markers: the two clicked points + dashed span ----
  const renderCalibrationMarkers = () => {
    if (tool !== "calibrate" || !calibration) return null;
    const pts = [calibration.a, calibration.b].filter(Boolean).map(toScreen);
    if (pts.length === 0) return null;
    return (
      <g pointerEvents="none">
        {pts.length === 2 && (
          <line
            x1={pts[0].x} y1={pts[0].y} x2={pts[1].x} y2={pts[1].y}
            stroke="#22d3ee" strokeWidth={2} strokeDasharray="6 4"
          />
        )}
        {pts.map((p, i) => (
          <g key={i}>
            <circle cx={p.x} cy={p.y} r={8} fill="none" stroke="#22d3ee" strokeWidth={2.5} />
            <circle cx={p.x} cy={p.y} r={2.5} fill="#22d3ee" />
            <text x={p.x + 12} y={p.y - 10} fontSize={12} fontWeight={700} fill="#22d3ee">
              {i + 1}
            </text>
          </g>
        ))}
      </g>
    );
  };

  return (
    <div ref={wrapRef} className="relative h-full w-full overflow-hidden bg-[#111827]">
      <svg
        ref={svgRef}
        className="h-full w-full touch-none select-none"
        style={{ cursor: drag?.kind === "resize-furniture" ? "nwse-resize" : drag?.kind ? "grabbing" : cursorForTool }}
        // Gesture tracking runs in the capture phase so a child handler
        // that stops propagation (the phone-overview tag labels) can
        // never hide a touch pointer from pinch tracking: a pinch whose
        // finger lands on a tag must still engage (Jason's S26+ report,
        // 2026-11-23: pinch dead whenever a finger started on a tag).
        // The bubble-phase handlers below still run for the first finger
        // (capture returns false); for a pinch finger they are skipped
        // (capture returns true + stops propagation), so no step is ever
        // applied twice. A lift is swallowed only when it ends a pinch —
        // a single-finger tap or drag still needs its bubble-phase
        // commit below.
        onPointerDownCapture={(e) => {
          if (trackTouchDown(e)) e.stopPropagation();
        }}
        onPointerMoveCapture={(e) => {
          if (trackTouchMove(e)) {
            stashGestureCursor(eventPoint(e));
            e.stopPropagation();
          }
        }}
        onPointerUpCapture={(e) => {
          const wasPinch = pinch.current !== null;
          if (trackTouchEnd(e) && wasPinch) e.stopPropagation();
        }}
        onPointerCancelCapture={(e) => {
          const wasPinch = pinch.current !== null;
          if (trackTouchEnd(e) && wasPinch) e.stopPropagation();
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onPointerLeave={(e) => {
          // With pointer capture set on pointerdown, the browser suppresses
          // leave mid-gesture; this guards browsers that fire it anyway so
          // a drag is never torn down while its pointer is still captured.
          if (e.currentTarget.hasPointerCapture?.(e.pointerId)) return;
          // FR2: a leave for a pointer whose capture was already lost
          // is stale — its gesture was retired by the loss handler.
          // Without this, the unconditional teardown below would nuke
          // a newer gesture a different pointer has since started.
          if (deadPointersRef.current.has(e.pointerId)) return;
          flushGestureView(); setDrag(null); setDrawPreview(null); setGhost(null); setCursorScreen(null); touchPointers.current.clear(); pinch.current = null; pendingTap.current = null; tagDragStart.current = null; tagPanArmedRef.current = null; lastPanPointRef.current = null;
          dragPointerRef.current = null;
        }}
        onLostPointerCapture={(e) => {
          // FR2 (residual touch capture lifecycle): a lost capture must
          // retire the lost pointer from touch tracking SYNCHRONOUSLY,
          // with the same pair rebase/end semantics as a lift — the
          // browser delivers lostpointercapture lazily, and a finger
          // that lifts outside the svg after losing capture never sends
          // pointerup/cancel, so without this its stale id stays in
          // touchPointers and the NEXT touch pairs with it into a
          // phantom pinch. A normal active pinch has drag===null and no
          // tagDragStart, so the old idle guard returned early for
          // exactly the case that needs retiring — the guard is now an
          // ownership check instead (below).
          //
          // Ownership: only act on a pointer that belongs to live
          // gesture state — touch tracking, a deferred tap, a tag press
          // waiting to arm, or the current drag. A late loss for an id
          // that owns nothing (its gesture already ended, or a newer
          // gesture owns the drag) must never tear down a newer drag.
          // And if the svg currently holds capture for this id, a newer
          // gesture re-captured it after this loss was queued (the
          // browser delivers the loss lazily) — the loss is stale.
          const id = e.pointerId;
          const ownsTouch = touchPointers.current.has(id);
          const ownsTap = pendingTap.current?.pointerId === id;
          const ownsTag = tagDragStart.current?.pointerId === id;
          const ownsDrag = drag !== null && dragPointerRef.current === id;
          if (!ownsTouch && !ownsTap && !ownsTag && !ownsDrag) return;
          if (svgRef.current?.hasPointerCapture?.(id)) return;
          // Mark the pointer dead FIRST, synchronously: a move/up
          // arriving in the same batch (the loss is delivered with the
          // next move) must see the flag before any commit path runs.
          // The flag is per-pointer (a Set, FR2): losing one pointer
          // must not nuke a pinch driven by the others. Tombstones are
          // bounded (FR3 markPointerDead): the set never grows past 16.
          markPointerDead(id);
          gestureTrace("lostpointercapture", { pointerId: id, dragKind: drag?.kind ?? null });
          if (ownsTouch) retireTouchPointer(id);
          if (ownsDrag) {
            if (!pinch.current) flushGestureView();
            setDrag(null);
            lastPanPointRef.current = null;
            dragPointerRef.current = null;
            setDrawPreview(null);
          }
          if (ownsTag) {
            tagDragStart.current = null;
            tagPanArmedRef.current = null;
          }
          if (ownsTap) pendingTap.current = null;
        }}
        onWheel={onWheel}
        onDoubleClick={onDoubleClick}
      >
        <defs>
          <pattern id="designer-grid" width={majorPx} height={majorPx} patternUnits="userSpaceOnUse">
            <path d={minorGridPath} fill="none" stroke="#1f2937" strokeWidth={1} />
            <path d={`M ${majorPx.toFixed(2)} 0 L 0 0 0 ${majorPx.toFixed(2)}`} fill="none" stroke="#3b4763" strokeWidth={1.25} />
          </pattern>
        </defs>
        {renderUnderlay()}
        <rect x={-5000} y={-5000} width={10000} height={10000} fill="url(#designer-grid)"
          transform={`translate(${view.ox % majorPx} ${view.oy % majorPx})`} />
        {design.rooms.map(renderRoom)}
        {renderAnnotations()}
        {decksOf(design).map(renderDeck)}
        {design.walls.map(renderWall)}
        {renderHouseSelection()}
        {(design.pipes || []).map(renderPipe)}
        {design.furniture.map(renderFurniture)}
        {(design.symbols || []).map(renderPipingSymbol)}
        {(design.orgCharts || []).map(renderOrgChart)}
        {(design.sheets || []).map(renderSheet)}
        {renderPhoneOverviewTags()}
        {renderLabelEngineTags()}
        {renderPipePreview()}
        {renderGhost()}
        {renderResizeHandles()}
        {renderOpeningResizeHandles()}
        {renderDoorFlipHandles()}
        {renderRotationHandle()}
        {renderCalibrationMarkers()}
        {drawPreview && (() => {
          const a = toScreen(drawPreview.a);
          const b = toScreen(drawPreview.b);
          if (drawPreview.kind === "wall-rect") {
            const x = Math.min(a.x, b.x);
            const y = Math.min(a.y, b.y);
            const w = Math.abs(b.x - a.x);
            const h = Math.abs(b.y - a.y);
            const widthIn = Math.abs(drawPreview.b.x - drawPreview.a.x);
            const heightIn = Math.abs(drawPreview.b.y - drawPreview.a.y);
            return (
              <g>
                <rect x={x} y={y} width={w} height={h} fill="none" stroke="#34d399" strokeWidth={thicknessPx} strokeDasharray="10 6" />
                <text x={(a.x + b.x) / 2} y={y - 12} textAnchor="middle" fontSize={13} fontWeight={600} fill="#34d399">
                  {feetInchesLabel(widthIn)}
                </text>
                <text x={x + w + 12} y={(a.y + b.y) / 2} textAnchor="start" fontSize={13} fontWeight={600} fill="#34d399">
                  {feetInchesLabel(heightIn)}
                </text>
              </g>
            );
          }
          return (
            <g>
              <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#34d399" strokeWidth={thicknessPx} strokeLinecap="round" strokeDasharray="10 6" />
              <text x={(a.x + b.x) / 2} y={(a.y + b.y) / 2 - 12} textAnchor="middle" fontSize={13} fontWeight={600} fill="#34d399">
                {feetInchesLabel(Math.hypot(drawPreview.b.x - drawPreview.a.x, drawPreview.b.y - drawPreview.a.y))}
              </text>
            </g>
          );
        })()}
        {(() => {
          // Measure tool: a dashed in-progress line while the second point
          // is still being aimed, or a solid line for the last completed
          // result — sky blue, distinct from the emerald draw/placement
          // previews above, since this never changes the design.
          // Gated on the tool, not just the state: switching away from
          // Measure must stop showing the last result immediately, without
          // needing an effect to proactively clear state on tool change.
          if (tool !== "measure") return null;
          const live = measureStart && measureLivePoint ? { a: measureStart, b: measureLivePoint } : null;
          const shown = live || measurement;
          if (!shown) return null;
          const a = toScreen(shown.a);
          const b = toScreen(shown.b);
          const distanceIn = Math.hypot(shown.b.x - shown.a.x, shown.b.y - shown.a.y);
          return (
            <g>
              <line
                x1={a.x} y1={a.y} x2={b.x} y2={b.y}
                stroke="#38bdf8" strokeWidth={2} strokeLinecap="round"
                strokeDasharray={live ? "8 5" : undefined}
              />
              <circle cx={a.x} cy={a.y} r={4} fill="#38bdf8" />
              <circle cx={b.x} cy={b.y} r={4} fill="#38bdf8" />
              <text x={(a.x + b.x) / 2} y={(a.y + b.y) / 2 - 12} textAnchor="middle" fontSize={13} fontWeight={600} fill="#38bdf8">
                {feetInchesLabel(distanceIn)}
              </text>
            </g>
          );
        })()}
        {(() => {
          // Measure, Area mode. The traced corners and the live corner are a
          // dashed outline; a closed shape is a filled polygon. Sky blue, like
          // distance, and never written to the design.
          if (tool !== "measure-area") return null;
          const traced = areaPoints.length > 0 ? areaPoints : null;
          const shape = areaResult;
          if (!traced && !shape) return null;
          const corners = shape ?? traced;
          const outline = shape ? shape : [...traced, ...(areaLivePoint ? [areaLivePoint] : [])];
          const pts = outline.map((p) => toScreen(p)).map((p) => `${p.x},${p.y}`).join(" ");
          const summary = measureAreaSummary(corners);
          const cx = corners.reduce((sum, p) => sum + p.x, 0) / corners.length;
          const cy = corners.reduce((sum, p) => sum + p.y, 0) / corners.length;
          const labelAt = toScreen({ x: cx, y: cy });
          return (
            <g>
              {shape ? (
                <polygon points={pts} fill="#38bdf8" fillOpacity={0.15} stroke="#38bdf8" strokeWidth={2} />
              ) : (
                <polyline points={pts} fill="none" stroke="#38bdf8" strokeWidth={2} strokeLinecap="round" strokeDasharray="8 5" />
              )}
              {outline.map((p, i) => {
                const s = toScreen(p);
                return <circle key={i} cx={s.x} cy={s.y} r={4} fill="#38bdf8" />;
              })}
              {summary && (
                <text x={labelAt.x} y={labelAt.y} textAnchor="middle" fontSize={13} fontWeight={600} fill="#38bdf8">
                  {`${formatArea(summary.areaSqFt)} · perimeter ${feetInchesLabel(summary.perimeterIn)}`}
                </text>
              )}
            </g>
          );
        })()}
        {renderRulers()}
        {renderCrosshair()}
      </svg>
      <SystemsLegend design={design} narrow={canvasSize.w > 0 && canvasSize.w < PHONE_AUTO_FIT_BREAKPOINT_PX} />
      {labelEngineActive && labelLayout && (
        <div
          className={`pointer-events-none absolute right-3 top-3 z-10 flex flex-col items-end transition-all duration-300 ${immersive ? "gap-1" : "gap-2"}`}
          data-testid="label-engine-controls"
          data-immersive={immersive ? "true" : undefined}
        >
          <div
            role="group"
            aria-label="Label tiers"
            className={`pointer-events-auto flex items-center rounded bg-gray-900/85 text-gray-300 transition-all duration-300 ${immersive ? "gap-0.5 px-1.5 py-0.5 text-[11px]" : "gap-1 px-2 py-1 text-xs"}`}
          >
            {!immersive && <span className="font-semibold">Labels:</span>}
            <button
              onClick={() => setLabelMode("all")}
              aria-pressed={labelMode === "all"}
              title="Show all label tiers allowed at this zoom"
              className={`min-h-[44px] rounded font-semibold ${immersive ? "min-w-[44px] px-2" : "px-3"} ${
                labelMode === "all" ? "bg-emerald-600 text-white" : "bg-gray-700 text-gray-300 hover:bg-gray-600"
              }`}
            >
              All
            </button>
            <button
              onClick={() => setLabelMode("key")}
              aria-pressed={labelMode === "key"}
              title="Show key (Tier 1) labels only"
              className={`min-h-[44px] rounded font-semibold ${immersive ? "min-w-[44px] px-2" : "px-3"} ${
                labelMode === "key" ? "bg-emerald-600 text-white" : "bg-gray-700 text-gray-300 hover:bg-gray-600"
              }`}
            >
              Key only
            </button>
          </div>
          {labelHidden.length > 0 && immersive && !hiddenChipOpen ? (
            // Phone immersive: the closed disclosure box is a 256px
            // band over the plan; zoomed in, it collapses to this
            // count chip. Tapping mounts the SAME disclosure below
            // (opened imperatively) — the panel itself is not rebuilt.
            <button
              type="button"
              ref={hiddenChipRef}
              data-testid="hidden-labels-chip"
              onClick={() => {
                setLabelFocusTarget("summary");
                setHiddenChipOpen(true);
              }}
              aria-label={`Show ${labelHidden.length} hidden labels`}
              className="pointer-events-auto flex min-h-[44px] items-center gap-1.5 rounded-full bg-gray-900/90 px-3 text-xs font-semibold text-gray-200 shadow transition-all duration-300 hover:bg-gray-800"
            >
              {labelHidden.length} hidden
              <span aria-hidden="true">▾</span>
            </button>
          ) : labelHidden.length > 0 && (
            // Finding B (PR #862 fix round 1): the disclosure is
            // closed imperatively — Escape and the Close button shut it
            // and return focus to the summary trigger, and Find closes
            // it so the panel never obstructs the newly centred object.
            // Every tap target in it is ≥44px. The panel is
            // width/height capped so it stays inside a 360px pane and
            // scrolls. (The browser owns the open state — see the
            // closeLabelHidden comment above — so there is no `open`
            // prop and no onToggle here.)
            <details
              ref={labelHiddenDetailsRef}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  closeLabelHidden();
                }
              }}
              className="pointer-events-auto max-h-[min(22rem,62vh)] w-[min(16rem,calc(100vw-5rem))] overflow-y-auto rounded bg-gray-900/90 px-3 py-2 text-xs text-gray-200 shadow"
            >
              <summary
                ref={labelHiddenSummaryRef}
                onClick={(e) => {
                  // Immersive: a summary tap that closes the panel
                  // returns to the chip, and the chip inherits the
                  // summary's focus. The click fires before the
                  // native toggle, so `open` here is the pre-toggle
                  // state; this syncs chip visibility only and never
                  // drives the browser-owned open state.
                  if (immersive && e.currentTarget.parentElement?.open) {
                    setLabelFocusTarget("chip");
                    setHiddenChipOpen(false);
                  }
                }}
                className="flex min-h-[44px] cursor-pointer items-center font-semibold"
              >
                Hidden labels ({labelHidden.length})
              </summary>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={closeLabelHidden}
                  aria-label="Close hidden labels"
                  className="min-h-[44px] rounded bg-gray-700 px-3 font-semibold text-gray-200 hover:bg-gray-600"
                >
                  Close
                </button>
              </div>
              <p className="mt-1 text-gray-400">
                {labelHiddenByCollision.length} hidden by collision · {labelHiddenByTier.length} hidden by zoom tier
              </p>
              <input
                value={labelSearch}
                onChange={(e) => setLabelSearch(e.target.value)}
                placeholder="Search hidden labels"
                aria-label="Search hidden labels"
                className="mt-2 min-h-[44px] w-full rounded bg-gray-800 px-2 py-1 text-xs text-gray-100 placeholder:text-gray-500"
              />
              <ul className="mt-2 max-h-80 space-y-1 overflow-y-auto">
                {labelHiddenFiltered.map((h) => (
                  <li key={h.id} className="flex min-h-[44px] items-center gap-2">
                    <button
                      onClick={() => {
                        findLabel(h);
                        // Close the panel so it never obstructs the
                        // newly centred object. Selectable kinds return
                        // focus to the disclosure trigger; annotations
                        // open the identity disclosure instead, which
                        // the focus effect above moves focus into.
                        if (h.sourceKind === "symbol" || h.sourceKind === "pipe" || h.sourceKind === "room") {
                          closeLabelHidden();
                        } else {
                          // Annotations: the identity disclosure takes
                          // focus (effect above). In immersive the
                          // panel also returns to the chip so the
                          // closed 256px box does not linger over the
                          // plan next to the identity disclosure.
                          if (labelHiddenDetailsRef.current) {
                            labelHiddenDetailsRef.current.open = false;
                          }
                          if (immersive) setHiddenChipOpen(false);
                        }
                      }}
                      title={`Find ${h.fullLabel || h.tag} on the plan`}
                      className="min-h-[44px] shrink-0 rounded bg-gray-700 px-3 font-semibold text-gray-200 hover:bg-gray-600"
                    >
                      Find
                    </button>
                    <span className="min-w-0 flex-1 truncate" title={h.fullLabel || h.tag}>
                      {h.fullLabel || h.tag}
                    </span>
                    <span className="shrink-0 text-gray-500">
                      {h.reason === "tier" ? "zoom" : "collision"}
                    </span>
                  </li>
                ))}
                {labelHiddenFiltered.length === 0 && (
                  <li className="text-gray-500">No hidden labels match “{labelSearch}”.</li>
                )}
              </ul>
            </details>
          )}
          {labelFoundDetailVisible && (
            // Finding A (PR #862 fix round 1): read-only identity
            // disclosure for a hidden label whose source has no
            // selection kind (annotations). Shows the exact full source
            // text immediately on Find, whether or not the layout can
            // place the label; the drawing is untouched and no SELECT
            // is ever dispatched for it.
            <div
              ref={labelFoundDetailRef}
              tabIndex={-1}
              role="status"
              data-testid="label-found-detail"
              className="pointer-events-auto w-[min(16rem,calc(100vw-5rem))] rounded bg-gray-900/90 px-3 py-2 text-xs text-gray-200 shadow outline-none"
            >
              {labelFoundDetailVisible.unavailable ? (
                <p className="break-words">
                  “{labelFoundDetailVisible.fullLabel}” is no longer in the design — nothing was selected.
                </p>
              ) : (
                <>
                  <p className="font-semibold break-words">{labelFoundDetailVisible.fullLabel}</p>
                  <p className="mt-1 text-gray-400">
                    {labelFoundDetailVisible.kind} · hidden by {labelFoundDetailVisible.reason === "tier" ? "zoom tier" : "collision"}
                  </p>
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  setLabelFoundDetail(null);
                  // Focus returns to the disclosure trigger — the chip
                  // in immersive, the summary otherwise — instead of
                  // dropping to <body> with this button's unmount.
                  setLabelFocusTarget(immersive ? "chip" : "summary");
                }}
                aria-label="Close label detail"
                className="mt-2 min-h-[44px] rounded bg-gray-700 px-3 font-semibold text-gray-200 hover:bg-gray-600"
              >
                Close
              </button>
            </div>
          )}
        </div>
      )}
      {isEmpty && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="max-w-md rounded-lg bg-gray-900/90 p-6 text-center shadow-xl">
            <p className="text-lg font-semibold text-gray-100">Start your floor plan</p>
            <p className="mt-2 text-sm text-gray-400">
              Pick the <span className="text-emerald-300">Wall</span> tool and drag to draw walls,
              or drop a pre-shaped <span className="text-emerald-300">Room</span> to begin.
              Drag to move around, scroll or pinch to zoom.
            </p>
          </div>
        </div>
      )}
      <div className="absolute bottom-3 left-3 flex items-center gap-2 rounded bg-gray-900/85 px-2 py-1 text-xs text-gray-300">
        <button
          onClick={() => dispatch({ type: "UPDATE_SETTINGS", settings: { snapEnabled: !snapEnabled } })}
          title="Snap walls, rooms, openings, and furniture to the grid (Visio-style)"
          className={`rounded px-2 py-0.5 font-semibold ${
            snapEnabled ? "bg-emerald-600 text-white" : "bg-gray-700 text-gray-300 hover:bg-gray-600"
          }`}
        >
          Snap {snapEnabled ? "on" : "off"}
        </button>
        <span className="text-gray-600">|</span>
        {GRID_SPACING_OPTIONS.map((opt) => (
          <button
            key={opt}
            onClick={() => dispatch({ type: "UPDATE_SETTINGS", settings: { gridIn: opt } })}
            title={`Grid spacing ${gridSpacingLabel(opt)}`}
            className={`rounded px-2 py-0.5 ${
              gridIn === opt ? "bg-emerald-600 text-white" : "bg-gray-700 text-gray-300 hover:bg-gray-600"
            }`}
          >
            {gridSpacingLabel(opt)}
          </button>
        ))}
        <span className="text-gray-500">
          {"ontouchstart" in window ? "drag to pan · pinch to zoom · " : "scroll to zoom · "}
          double-click furniture to rotate
        </span>
      </div>
    </div>
  );
}

function distancePointToPolygonEdge(plan, polygon) {
  if (!polygon || polygon.length < 2) return Infinity;
  let best = Infinity;
  for (let i = 0; i < polygon.length; i += 1) {
    const a = polygon[i];
    const q = polygon[(i + 1) % polygon.length];
    best = Math.min(best, distancePointToSegment(plan, a, q));
  }
  return best;
}

/**
 * A wall's stroke — the selection amber, an extracted flat color, a
 * wallpaper pattern tiled in SCREEN pixels (tileIn * scale, so it re-tiles
 * as the user zooms, matching the plan geometry itself), or the plain
 * default gray. Selection amber always wins, regardless of covering — you
 * need to see what's selected no matter what it's covered in. Exported as
 * a pure function (no JSX) specifically so this logic is unit-testable
 * without mounting the whole PlanCanvas component.
 *
 * Returns `{ stroke, pattern }`: `pattern` is `{ id, dataUrl, tilePx }` when
 * a `<defs><pattern>` needs to be rendered for this wall, or `null`
 * otherwise (a color, the default, or a missing/invalid scale — never a
 * zero-size pattern, which SVG treats as an error).
 */
export function wallCoveringStroke(wall, { isSelected, scale }) {
  if (isSelected) return { stroke: "#f59e0b", pattern: null };
  const covering = wall.wallCovering;
  if (covering?.kind === "color") return { stroke: covering.color, pattern: null };
  if (covering?.kind === "pattern" && covering.dataUrl && scale > 0) {
    const tilePx = (covering.tileIn || 24) * scale;
    if (tilePx > 0) {
      const pattern = { id: `wall-covering-${wall.id}`, dataUrl: covering.dataUrl, tilePx };
      return { stroke: `url(#${pattern.id})`, pattern };
    }
  }
  return { stroke: "#e5e7eb", pattern: null };
}

/** Top-left (min x, min y) corner of a room polygon — the drag anchor. */
function roomAnchor(polygon) {
  let x = Infinity;
  let y = Infinity;
  for (const p of polygon || []) {
    if (Number.isFinite(p?.x) && p.x < x) x = p.x;
    if (Number.isFinite(p?.y) && p.y < y) y = p.y;
  }
  return { x: Number.isFinite(x) ? x : 0, y: Number.isFinite(y) ? y : 0 };
}

/**
 * Plan-space gap endpoints of an opening on its wall: g1 is the start edge
 * (wall.a + offsetIn along the wall), g2 the end edge. Returns null when
 * the wall is missing or degenerate. Shared by hit-testing, the resize
 * handles, and the drag handlers.
 */
function openingEndpoints(opening, walls) {
  const wall = (walls || []).find((w) => w.id === opening?.wallId);
  if (!wall) return null;
  const len = wallLength(wall);
  if (len === 0) return null;
  const dir = { x: (wall.b.x - wall.a.x) / len, y: (wall.b.y - wall.a.y) / len };
  return {
    wall,
    g1: { x: wall.a.x + dir.x * opening.offsetIn, y: wall.a.y + dir.y * opening.offsetIn },
    g2: {
      x: wall.a.x + dir.x * (opening.offsetIn + opening.widthIn),
      y: wall.a.y + dir.y * (opening.offsetIn + opening.widthIn),
    },
  };
}

// Plan legend: one swatch per system that has members (bottom-left, never
// intercepts the pointer). Underground pipe is explained when present.
function SystemsLegend({ design, narrow }) {
  const entries = systemLegend(design);
  const underground = (design.pipes || []).some((p) => p.underground);
  // Secondary panels are closed by default: on a narrow (phone) canvas
  // the always-open legend covers the bottom-left of the drawing. The
  // user can still open it (and close it again) — the toggle is their
  // explicit choice, so it wins over the default from then on.
  const [userOpen, setUserOpen] = useState(null);
  const open = userOpen ?? !narrow;
  if (!entries.length && !underground) return null;
  if (!open) {
    return (
      <button
        type="button"
        data-testid="systems-legend-toggle"
        onClick={() => setUserOpen(true)}
        className="pointer-events-auto absolute bottom-12 left-3 rounded bg-gray-900/90 px-3 py-1.5 text-[11px] font-semibold text-gray-200 shadow"
      >
        Systems
      </button>
    );
  }
  return (
    <div className="pointer-events-none absolute bottom-12 left-3 rounded bg-gray-900/90 px-3 py-2 text-[11px] text-gray-200 shadow" data-testid="systems-legend">
      <p className="mb-1 flex items-center justify-between gap-4 font-semibold uppercase tracking-wide text-gray-400">
        Systems
        <button
          type="button"
          onClick={() => setUserOpen(false)}
          aria-label="Collapse systems legend"
          className="pointer-events-auto rounded px-1 text-gray-400 hover:bg-gray-700 hover:text-gray-200"
        >
          ✕
        </button>
      </p>
      {entries.map((e) => (
        <p key={e.id} className="flex items-center gap-2">
          <span className="inline-block h-2.5 w-5 rounded-sm" style={{ background: e.color }} />
          {e.name}
        </p>
      ))}
      {underground && (
        <p className="mt-1 flex items-center gap-2 text-gray-400">
          <span className="inline-block w-5 border-t-2 border-dashed border-gray-300" />
          UG = underground
        </p>
      )}
    </div>
  );
}
