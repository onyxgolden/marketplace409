"use client";

import Link from "next/link";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  BookOpen,
  Box,
  DoorOpen,
  Download,
  Eraser,
  Hand,
  HelpCircle,
  Home,
  ImagePlus,
  Lock,
  LockOpen,
  Maximize,
  MousePointer2,
  Network,
  PanelRight,
  Plus,
  Printer,
  Puzzle,
  Redo2,
  RotateCw,
  Ruler,
  Save,
  Shapes,
  Factory,
  LayoutGrid,
  Move,
  Sofa,
  Spline,
  Square,
  SquareDashed,
  Trash2,
  Type,
  Undo2,
  Upload,
  X,
  ZoomIn,
} from "lucide-react";
import PdfImportPanel from "./PdfImportPanel";
import HomePlanImportPanel from "./HomePlanImportPanel";
import DesignerCanvasArea from "./DesignerCanvasArea";
import PrintSheetOverlay from "./PrintSheetOverlay";
import {
  ACTIVE_CONTENT_REFUSAL,
  decodeUnderlayFile,
  isActiveContentFile,
  UNDERLAY_ACCEPT,
  UNDERLAY_ACCEPT_LABEL,
} from "./underlayImage";
import {
  checkUnderlayScale,
  UNDERLAY_SCALE_CHECK_WARNING,
  underlayRotationDeg,
} from "@/domains/roomDesigner/designerGeometry";
import HousePlansPanel from "./HousePlansPanel";
import { isHousePlansEnabled } from "@/lib/housePlans/housePlansFlags";
import { createSaveScheduler } from "./saveScheduler";
import DesignerErrorBoundary from "./DesignerErrorBoundary";
import {
  deleteDraft,
  isNewerDraft,
  readDraft,
  readSavedRecord,
  writeDraft,
  writeSavedRecord,
} from "./designerDraft";
import OrgChartPanel from "./OrgChartPanel";
import ObjectLibraryPanel from "./ObjectLibraryPanel";
import PhotoFinishField from "./PhotoFinishField";
import RotateButtons, { RotateToAngle } from "./RotateButtons";
import SelectionActions from "./SelectionActions";
import TemaSymbolSection from "./TemaSymbolSection";
import DxfImportSection from "./DxfImportSection";
import { SystemMembershipSection, SystemsSection } from "./SystemsPanels";
import RackSection from "./RackSection";
import DowncomerSection from "./DowncomerSection";
import HeadNozzleScheduleSection from "./HeadNozzleScheduleSection";
import {
  CONNECTION_FACE_TOLERANCE_IN,
  developedRunLengthIn,
} from "@/domains/roomDesigner/pipeCrossings";
import { manwaySpec, accessPackageLocal } from "@/domains/roomDesigner/vesselAccess";
import { isVesselSymbol, UTILITY_SERVICES } from "@/domains/roomDesigner/utilityPiping";
import { isReducerInstance } from "@/domains/roomDesigner/pipeReducerModel";
import { anchorsOf } from "@/domains/roomDesigner/pipeAttachments";
import { unitBoundaryValid } from "@/domains/roomDesigner/firewater";
import EquipmentScheduleSection from "./EquipmentScheduleSection";
import { MobileDrawer } from "./MobileDrawer";
import FurnitureSizeEditor from "./FurnitureSizeEditor";
import CabinetEstimateSection from "./CabinetEstimateSection";
import CabinetPriceLine from "./CabinetPriceLine";
import usePriceBooks from "./usePriceBooks";
import { createInitialState, designerReducer } from "./designerReducer";
import {
  createEmptyLibrary,
  favoriteShapes,
  moveFavorite,
  removeShape,
  renameShape,
  setShapeFavorite,
  toggleShapeFavorite,
} from "@/domains/roomDesigner/customShapes/customShapeLibrary";
import { seedStarterFavorites } from "@/domains/roomDesigner/customShapes/starterShapes";
import { oneTapPlacementPoint } from "@/domains/roomDesigner/customShapes/customShapePlacement";
import ShapeFavoritesSection from "./ShapeFavoritesSection";
import { addShape as addShapeToLibrary } from "@/domains/roomDesigner/customShapes/customShapeLibrary";
import { captureSelection } from "@/domains/roomDesigner/customShapes/customShapeCapture";
import { CustomShapeError } from "@/domains/roomDesigner/customShapes/customShapeErrors";
import { loadLibrary, saveLibrary } from "@/domains/roomDesigner/customShapes/customShapeStorage";
import {
  customShapeToolDefs,
  registerCustomShapeCategory,
  shapeIdFromToolId,
} from "@/domains/roomDesigner/customShapes/customShapeTools";
// HOME DESIGNER slice 2: the screen edits the current level of a HomeProject.
// The full envelope (levels[], currentLevelId, building metadata) persists
// to designer_projects.design — see the slice 2 API. Legacy rows wrap
// transparently on load; the switcher below manages levels.
import {
  addLevel,
  ensureHomeProject,
  getCurrentDesign,
  removeLevel,
  renameLevel,
  renameProject,
  setCurrentLevel,
  switchLevel,
  updateLevelDesign,
} from "@/domains/roomDesigner/homeProject";
import { FURNITURE_CATALOG, getCatalogEntry } from "@/domains/roomDesigner/furnitureCatalog";
import { getSymbolSet, findSymbol } from "@/domains/roomDesigner/symbolRegistry";
import { DECK_MATERIALS, DECK_MAX_DROP_IN, ROOM_TEMPLATES, STRUCTURE_TEMPLATES, SHEET_LOGO_MAX_BYTES, SHEET_PNG_DATA_URL_PREFIX, decksOf, fitScaleLabel, patchSheet, pieceSize, sheetFooterOf, sheetHeaderOf, sheetPlanBounds, validateDesign, zoomExtentsRect } from "@/domains/roomDesigner/designerDocument";
import { SHEET_CATALOG, SHEET_ORIENTATIONS, sheetSizeLabel } from "@/domains/roomDesigner/sheetCatalog";
import {
  feetInchesLabel,
  getDisplayUnits,
  parseDimensionInput,
  setDisplayUnits,
  wallLength,
} from "@/domains/roomDesigner/designerGeometry";
import { DOOR_HINGES, DOOR_SWINGS } from "@/domains/roomDesigner/designerHandles";
import {
  PIPE_DIAMETERS_IN,
  PIPE_LAYERS,
  PIPE_MATERIALS,
  PIPE_SERVICES,
  pipeRunLengthIn,
} from "@/domains/roomDesigner/pipingGeometry";
import { summarizeDesignForEstimating } from "@/domains/roomDesigner/designerExports";
import {
  formatArea,
  formatLength,
  measureHomeProject,
  measureLevelDesign,
  projectWithEditedDesign,
} from "@/domains/roomDesigner/homeQuantities";
// HOME DESIGNER slice 4: remodel estimating — pure geometry -> quantities ->
// assemblies -> estimates. Unit costs are user-entered, stored as integer
// cents in the project envelope; nothing here invents prices.
import {
  estimateProject,
  formatUSD,
  parseUnitCostInput,
  setUnitCost,
  unitCostLabel,
} from "@/domains/roomDesigner/homeEstimate";
import ProposalPrintOverlay from "./ProposalPrintOverlay";
import {
  ELEVATION_DIRECTIONS,
  buildElevation,
  buildStackedElevation,
} from "@/domains/roomDesigner/homeSections";
import ElevationSvg from "./ElevationSvg";
import ElevationPrintOverlay from "./ElevationPrintOverlay";
import DxfExportDialog from "./DxfExportDialog";
import GlbExportDialog from "./GlbExportDialog";
import DesignerHelpModal from "./DesignerHelpModal";
import { FIXTURE_TOOL_PREFIX, HOUSE_FIXTURE_CATEGORIES, PINNED_TOOL_IDS, getToolCategories, groupToolsByCategory } from "@/domains/roomDesigner/designerToolbar";
import {
  DESIGNER_MODE_IDS,
  categoryVisibleInMode,
  designModeOf,
  modeConfig,
  normalizeDesignMode,
} from "@/domains/roomDesigner/designerModes";
import ToolPalette from "./ToolPalette";

// Exported for catalog-integrity tests: every roomTemplate referenced by a
// palette entry must resolve via getRoomTemplate().
const FIXTURE_TOOL_DEFS = FURNITURE_CATALOG
  .filter((item) => HOUSE_FIXTURE_CATEGORIES.some((c) => c.category === item.category))
  .map((item) => ({
    id: `${FIXTURE_TOOL_PREFIX}${item.id}`,
    label: item.label,
    icon: Sofa,
    hint: `Click the plan to place a ${item.label.toLowerCase()}`,
    catalogId: item.id,
  }));

export const TOOL_DEFS = [
  { id: "select", label: "Select", icon: MousePointer2, hint: "Click to select · drag endpoints & furniture · double-click furniture to rotate" },
  { id: "wall", label: "Wall", icon: Square, hint: "Drag on the plan to draw a wall (snaps to the grid)" },
  { id: "wallrect", label: "Wall rect", icon: SquareDashed, hint: "Drag on the plan to draw a rectangular wall outline (snaps to the grid)" },
  { id: "deck", label: "Deck", icon: LayoutGrid, hint: "Drag on the plan to draw a deck (wood platform or concrete pad, set in the panel). Its top sits 4″ below the door threshold." },
  { id: "door", label: "Door", icon: DoorOpen, hint: "Click a wall to cut a door opening. Select it afterward to set its width." },
  { id: "window", label: "Window", icon: Box, hint: "Click a wall to cut a window opening. Select it afterward to set its width." },
  // Pre-shaped rooms: one palette entry per template. Selecting one arms
  // the room tool with that template pending (see onSelect below); the
  // right panel still shows the full "Room shapes" picker.
  { id: "room-living-room", label: "Living room", icon: Home, hint: "Drop a 16' × 20' living room", roomTemplate: "living-room" },
  { id: "room-bedroom", label: "Bedroom", icon: Home, hint: "Drop a 12' × 12' bedroom", roomTemplate: "bedroom" },
  { id: "room-bedroom-small", label: "Bedroom (small)", icon: Home, hint: "Drop a 10' × 12' bedroom", roomTemplate: "bedroom-small" },
  { id: "room-bedroom-12x14", label: "Bedroom 12×14", icon: Home, hint: "Drop a 12' × 14' bedroom", roomTemplate: "bedroom-12x14" },
  { id: "room-kitchen", label: "Kitchen", icon: Home, hint: "Drop a 10' × 12' kitchen", roomTemplate: "kitchen" },
  { id: "room-kitchen-12x14", label: "Kitchen 12×14", icon: Home, hint: "Drop a 12' × 14' kitchen", roomTemplate: "kitchen-12x14" },
  { id: "room-dining-room", label: "Dining room", icon: Home, hint: "Drop a 12' × 14' dining room", roomTemplate: "dining-room" },
  { id: "room-master-bedroom", label: "Master bedroom", icon: Home, hint: "Drop a 14' × 18' master bedroom", roomTemplate: "master-bedroom" },
  { id: "room-bathroom", label: "Bathroom", icon: Home, hint: "Drop an 8' × 6' bathroom", roomTemplate: "bathroom" },
  { id: "room-bathroom-small", label: "Bathroom (small)", icon: Home, hint: "Drop a 5' × 8' bathroom", roomTemplate: "bathroom-small" },
  { id: "room-garage", label: "Garage", icon: Home, hint: "Drop a 20' × 20' garage", roomTemplate: "garage" },
  { id: "room-office", label: "Office", icon: Home, hint: "Drop a 10' × 10' office", roomTemplate: "office" },
  // Drop-in structures: labeled rectangular footprints (shipping
  // containers) placed through the room-drop pipeline.
  { id: "structure-container-20", label: "Container 20'", icon: Box, hint: "Drop a 20' × 8' shipping container", roomTemplate: "container-20" },
  { id: "structure-container-40", label: "Container 40'", icon: Box, hint: "Drop a 40' × 8' shipping container", roomTemplate: "container-40" },
  ...FIXTURE_TOOL_DEFS,
  { id: "furniture", label: "Furniture", icon: Sofa, hint: "Pick a piece, then click the plan to place it", leftPalette: false },
  { id: "pipe", label: "Pipe", icon: Spline, hint: "Click to add pipe vertices · double-click or Enter to finish · Esc cancels" },
  { id: "piping", label: "Piping", icon: Shapes, hint: "Pick a valve, fitting, or equipment symbol, then click the plan to place it" },
  // Process category: opens the object library on the process-equipment
  // catalog (pumps, vessels, exchangers, ...). Each placed piece is auto-
  // tagged with the next number for its letter code (P-101, V-101, ...).
  { id: "process-equipment", label: "Equipment", icon: Factory, hint: "Pick process equipment, then click the plan to place it · tags number themselves (P-101, P-102…)", symbolDomain: "processEquipment" },
  { id: "orgchart", label: "Org chart", icon: Network, hint: "Click the plan to place an org chart, then add people and reporting lines" },
  { id: "erase", label: "Erase", icon: Eraser, hint: "Click anything to delete it" },
  { id: "measure", label: "Measure", icon: Ruler, hint: "Click two points to see the distance between them · Esc cancels" },
  { id: "measure-area", label: "Area", icon: Ruler, hint: "Click the corners of a space, then click the first corner to close it and see its area and perimeter · Esc cancels" },
  { id: "pan", label: "Pan", icon: Hand, hint: "Drag to pan · scroll to zoom (or hold Space anytime)" },
  { id: "calibrate", label: "Calibrate", icon: Ruler, hint: "Set the background image scale: click two points on it, then enter the real distance", needsUnderlay: true },
];

import {
  clampSidebarWidth,
  readSidebarWidth,
  writeSidebarWidth,
} from "@/domains/roomDesigner/designerSidebarWidth";

// Phone immersive mode (Jason's S26+ report, 2026-12-13: "top banner
// takes up 25% of the screen — reduce that upon zoom"). Below the lg
// breakpoint (where the shell's mobile header shows), zooming past
// fit view collapses the chrome rows — shell mobile header, this
// screen's header, the LEVELS bar — and compacts the canvas overlays
// (PlanCanvas), so the plan gets the screen. Zooming back to fit view
// restores everything; the floating restore button brings it back in
// one tap without changing the zoom. Desktop (lg+) never engages:
// phoneViewport gates the whole mechanism, and the shell header it
// collapses is lg:hidden anyway.
//
// The shell half of the signal is a window CustomEvent — opt-in and
// Designer-scoped: WorkspaceShell defaults to expanded and only
// collapses while this event says active. No other app dispatches it,
// so every other app's header renders exactly as before. Unmount
// always clears the signal.
export const IMMERSIVE_CHROME_EVENT = "forge:immersive-chrome";

export function useDesignerImmersive() {
  const [pastFitZoom, setPastFitZoom] = useState(false);
  const [restoreOverride, setRestoreOverride] = useState(false);
  const [phoneViewport, setPhoneViewport] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia("(max-width: 1023px)");
    const apply = () => setPhoneViewport(mq.matches);
    apply();
    mq.addEventListener?.("change", apply);
    return () => mq.removeEventListener?.("change", apply);
  }, []);
  const onZoomedChange = useCallback((zoomed) => {
    setPastFitZoom(zoomed);
    // Returning to fit view ends the manual-restore override: the
    // next zoom past fit collapses chrome again.
    if (!zoomed) setRestoreOverride(false);
  }, []);
  const immersive = phoneViewport && pastFitZoom && !restoreOverride;
  useEffect(() => {
    if (typeof window === "undefined") return;
    window.dispatchEvent(
      new CustomEvent(IMMERSIVE_CHROME_EVENT, { detail: { active: immersive, source: "designer" } }),
    );
  }, [immersive]);
  useEffect(
    () => () => {
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent(IMMERSIVE_CHROME_EVENT, { detail: { active: false, source: "designer" } }),
        );
      }
    },
    [],
  );
  const restoreChrome = useCallback(() => setRestoreOverride(true), []);
  return { immersive, phoneViewport, pastFitZoom, onZoomedChange, restoreChrome };
}

// One chrome row that collapses to zero height in immersive mode.
// The grid-rows 1fr→0fr transition animates the real height (no
// max-height guesswork); the inner overflow-hidden + invisible keeps
// collapsed controls out of hit-testing and the tab order while
// mounted, so no row state is lost across a collapse/expand cycle.
// The canvas below is flex-1, so every collapsed pixel goes to the
// plan, and PlanCanvas remeasures through its ResizeObserver —
// framing always uses the new visible geometry (#862's resize
// rescue still guards the fit view).
//
// Overflow is hidden only while the row is collapsed or animating:
// once the expand transition settles, the inner wrapper goes
// overflow-visible so popovers/focus rings inside the expanded row
// are never clipped by the collapse wrapper (PR #883 FR1 advisory).
// A timeout fallback settles the row if transitionend is ever
// missed (interrupted transition), so clipping can never stick.
//
// The column track is minmax(0,1fr) and the inner wrapper min-w-0:
// without them the grid item's automatic minimum width is its
// min-content when settled (overflow-visible), so the track sizes
// to the Designer header's ~1130px min-content instead of the
// container — defeating the header's overflow-x-auto, giving the
// page a 1130px scrollable overflow width, and Chrome fits that
// width on pinch-out, shrinking the whole app to the top-left
// (Jason's S26+ FR3 check, 2026-12-13). min-w-0 is the width twin
// of the min-h-0 the row animation already relies on.
export function ImmersiveCollapsible({ collapsed, testId, children }) {
  const [settled, setSettled] = useState(!collapsed);
  // Collapsing clips immediately (the shrink must hide content);
  // expanding clips until the transition ends.
  if (collapsed && settled) setSettled(false);
  useEffect(() => {
    if (collapsed || settled) return undefined;
    const timer = setTimeout(() => setSettled(true), 350);
    return () => clearTimeout(timer);
  }, [collapsed, settled]);
  const clipping = collapsed || !settled;
  return (
    <div
      data-testid={testId}
      data-collapsed={collapsed ? "true" : undefined}
      aria-hidden={collapsed || undefined}
      onTransitionEnd={(event) => {
        if (!collapsed && event.propertyName === "grid-template-rows") setSettled(true);
      }}
      className={`grid shrink-0 grid-cols-[minmax(0,1fr)] transition-[grid-template-rows,opacity] duration-300 ${
        collapsed ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100"
      }`}
    >
      <div
        className={`min-h-0 min-w-0 ${clipping ? "overflow-hidden" : "overflow-visible"} ${
          collapsed ? "invisible pointer-events-none" : ""
        }`}
      >
        {children}
      </div>
    </div>
  );
}

// The active-tool hint overlay (canvas top-left). In immersive mode
// it fades out — at 360px it also ran underneath the Labels control
// (Jason's S26+ screenshots), so hiding it fixes that overlap too.
export function ToolHint({ tool, immersive = false }) {
  if (!tool) return null;
  return (
    <div
      data-testid="tool-hint"
      aria-hidden={immersive || undefined}
      className={`absolute left-3 top-3 max-w-md rounded bg-gray-900/85 px-3 py-1.5 text-xs text-gray-300 transition-opacity duration-300 ${immersive ? "pointer-events-none opacity-0" : "opacity-100"}`}
    >
      <span className="font-semibold text-white">{tool.label}:</span> {tool.hint}
    </div>
  );
}

// The one-tap way back: visible whenever chrome is collapsed, in the
// hint line's spot. Apps navigation and account access are one tap
// away through it at all times — immersive never traps the user.
export function ImmersiveRestoreButton({ onRestore }) {
  return (
    <button
      type="button"
      data-testid="immersive-restore"
      onClick={onRestore}
      aria-label="Show toolbars"
      className="absolute left-3 top-3 z-40 flex min-h-[44px] items-center gap-1.5 rounded-full bg-gray-900/90 px-3 text-xs font-semibold text-white shadow transition-all duration-300 hover:bg-gray-800"
    >
      <span aria-hidden="true">▾</span> Show bars
    </button>
  );
}

export default function DesignerScreen({ projectId, initialName, userId = null }) {
  const [state, dispatch] = useReducer(designerReducer, undefined, () => createInitialState());
  // Tool-palette (left sidebar) width in px, or null for the default.
  // Persisted per signed-in user (D647-004) so users sharing one browser
  // never overwrite each other. Restored after mount (never a lazy
  // initializer) for the same hydration reason as the shape library below:
  // localStorage is client-only.
  //
  // The loaded width and the identity it was loaded for are ONE state value.
  // That closes the user-switch write race: the restore effect and the
  // identity it restores for commit atomically, so the persist effect can
  // never write the previous user's width under the new user's key (D647-004
  // fix round 3 — a separate ref set in the same effect flush runs ahead of
  // the scheduled restore state update).
  const [sidebarWidth, setSidebarWidth] = useState({ userId: undefined, widthPx: null });
  // Update only the width, keeping the owner identity it was loaded for.
  const setSidebarWidthPx = (valueOrUpdater) =>
    setSidebarWidth((s) => ({
      userId: s.userId,
      widthPx:
        typeof valueOrUpdater === "function"
          ? valueOrUpdater(s.widthPx)
          : valueOrUpdater,
    }));
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time restore of a value from an external store (localStorage) on mount / user change.
    setSidebarWidth({ userId: userId ?? null, widthPx: readSidebarWidth(userId) });
  }, [userId]);
  useEffect(() => {
    // Persist only when this render's width was loaded for the CURRENT
    // user. After a user switch, the first flush still carries the old
    // { userId, widthPx } pair, so the guard below skips the write and the
    // new user's stored width is never overwritten by the old user's value.
    if (sidebarWidth.userId === undefined || sidebarWidth.userId !== (userId ?? null)) return;
    writeSidebarWidth(userId, sidebarWidth.widthPx);
  }, [sidebarWidth, userId]);
  // A fixed width can exceed the 50%-viewport maximum after the viewport
  // shrinks (window resize, tablet orientation change): re-clamp the live
  // width so the palette never eats the canvas (D647-004). The palette also
  // carries a CSS max-width guard as a second layer.
  useEffect(() => {
    const onResize = () =>
      setSidebarWidthPx((w) => (w == null ? w : clampSidebarWidth(w)));
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
    };
  }, []);
  // Drag the handle on the palette's right edge to resize. Pointer capture
  // on the handle keeps the drag alive outside its hit area; the canvas
  // reflows because the palette is shrink-0 in the flex row.
  const startSidebarResize = (e) => {
    const handle = e.currentTarget;
    const paletteEl = handle.previousElementSibling;
    if (!paletteEl) return;
    e.preventDefault();
    try {
      handle.setPointerCapture(e.pointerId);
    } catch {
      // Older browsers: the window-level listeners below still track the drag.
    }
    const startX = e.clientX;
    const startWidth = paletteEl.getBoundingClientRect().width;
    const onMove = (ev) => {
      setSidebarWidthPx(clampSidebarWidth(Math.round(startWidth + (ev.clientX - startX))));
    };
    const onUp = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  };
  // Personal custom-shape library: local-only, per signed-in user (keyed by
  // `userId` in localStorage), not part of the design document (a shape
  // belongs to the DESIGNER, not to any one plan). Starter favorites are
  // seeded into it once per user.
  // Lazily read on mount so SSR never touches localStorage.
  // Restored after mount (not via a lazy useState initializer), the same
  // way ThemeProvider restores its stored preference — see that component
  // for the rationale. ToolPalette's own localStorage reads use a lazy
  // initializer instead, which works there because favorites/collapse state
  // never add or remove a whole DOM subtree by themselves; a saved shape
  // does (a new "My shapes" category, with its own button), so starting
  // from the real library on the very first client render would make that
  // render disagree with the server-rendered (library-less) markup — a
  // hydration mismatch verified live: it forced a full remount and, in the
  // window before that remount, the newly-added palette buttons did not
  // respond to clicks at all.
  const [shapeLibrary, setShapeLibrary] = useState(createEmptyLibrary);
  useEffect(() => {
    // Seeding is a no-op for a library that already had its starters, so
    // this is still a plain restore for returning users. The persist effect
    // below then writes the seeded (and, for a pre-per-user library,
    // migrated) library back under this user's key.
    const stored = seedStarterFavorites(loadLibrary(undefined, userId));
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time restore of a value from an external store (localStorage) on mount.
    setShapeLibrary(stored);
  }, [userId]);
  // Persist on every change EXCEPT the mount commit. Skipping it there
  // matters, not just tidiness: the restore effect above and this one both
  // run in that same first commit, in declaration order, against the SAME
  // (still-empty) `shapeLibrary` closure — the restore's setShapeLibrary
  // only takes effect on the NEXT commit. Persisting unconditionally would
  // therefore overwrite a real saved library with the empty one on every
  // single page load, before the restore had a chance to matter.
  const mountedShapeLibraryRef = useRef(false);
  useEffect(() => {
    if (!mountedShapeLibraryRef.current) {
      mountedShapeLibraryRef.current = true;
      return;
    }
    saveLibrary(shapeLibrary, undefined, userId);
  }, [shapeLibrary, userId]);
  // Supplier cabinet price books: private to the signed-in user's account
  // (designer_price_books), cached locally — see usePriceBooks.
  const priceBookSync = usePriceBooks(userId);

  // Pure, synchronous: capture + addShapeToLibrary either both succeed or
  // both throw, so the library state never updates on a half-failed save.
  // Throws CustomShapeError, which the button component below catches and
  // shows inline — this function does not touch UI state itself.
  const saveSelectionAsShape = useCallback(
    (name) => {
      const captured = captureSelection(state.design, state.selection, state.multiSelection);
      setShapeLibrary((lib) => addShapeToLibrary(lib, captured, name));
    },
    [state.design, state.selection, state.multiSelection],
  );

  // Registered DURING render, not in an effect: registerToolCategory only
  // mutates a module-level registry (no React state involved), and
  // groupedToolDefs below is computed in this SAME render from that registry
  // via getToolCategories()'s default parameter. If registration ran in an
  // effect instead, the render that just added a shape would compute
  // groupedToolDefs BEFORE the effect had a chance to run, so the
  // freshly-saved shape would land in `ungrouped` instead of "My shapes"
  // until some unrelated re-render happened to follow — verified live: this
  // was exactly the bug before this fix.
  registerCustomShapeCategory(shapeLibrary);

  // Pinned tools first, then Visio-style collapsible categories in the left
  // tool palette. Recomputed as the library changes (unlike the other
  // categories, this one is genuinely dynamic).
  //
  // Home vs Industrial mode (designerModes.js): only the current mode's
  // tool categories are shown. The defs themselves are filtered too — not
  // just the categories — because groupToolsByCategory surfaces any
  // uncategorized def in `ungrouped`, so category-only filtering would leak
  // the other mode's tools back into the palette. Custom shapes (the user's
  // own library) stay visible in both modes.
  const designMode = designModeOf(state.design);
  const modeToolCategories = getToolCategories().filter((c) =>
    categoryVisibleInMode(c.id, designMode),
  );
  const modeToolIds = new Set(PINNED_TOOL_IDS);
  for (const c of modeToolCategories) for (const id of c.toolIds) modeToolIds.add(id);
  const groupedToolDefs = groupToolsByCategory(
    [...TOOL_DEFS, ...customShapeToolDefs(shapeLibrary, Puzzle)].filter(
      (t) => t.customShapeId || modeToolIds.has(t.id),
    ),
    modeToolCategories,
  );
  // One-tap placement from Favorites: each pane reports the plan point at
  // the middle of what it shows (refs — updated on every pan/zoom/orbit
  // without re-rendering the screen), and the tap drops the shape there.
  const planCenterRef = useRef(null);
  const floorCenterRef = useRef(null);
  const reportPlanCenter = useCallback((p) => {
    planCenterRef.current = p;
  }, []);
  const reportFloorCenter = useCallback((p) => {
    floorCenterRef.current = p;
  }, []);
  const placeFavoriteShape = (shapeId) => {
    const shape = shapeLibrary.shapes.find((s) => s.id === shapeId);
    if (!shape) return;
    const at = oneTapPlacementPoint({
      view: state.view,
      planCenter: planCenterRef.current,
      floorCenter: floorCenterRef.current,
      design: state.design,
    });
    dispatch({ type: "PLACE_CUSTOM_SHAPE", shape, x: at.x, y: at.y, selectPlaced: true });
  };

  const [name, setName] = useState(initialName || "Untitled design");
  const [status, setStatus] = useState({ kind: "loading", message: "Loading design…" });
  const [saving, setSaving] = useState(false);
  // HOUSE PLANS (HP-L0): docked reference panel, gated behind the feature flag.
  const [housePlansOpen, setHousePlansOpen] = useState(false);
  // Measurement display preference (ft-in default, or inches-only). Lives in
  // localStorage via getDisplayUnits/setDisplayUnits (designerGeometry.js) —
  // this state exists ONLY to force a re-render when it changes; every
  // feetInchesLabel(...) call across the Designer UI reads the preference
  // fresh from storage on its own, so nothing else needs to change to honor
  // a flip. Lazy-initialized so the very first render already reflects
  // whatever was saved from a prior session.
  const [displayUnits, setDisplayUnitsState] = useState(() => getDisplayUnits());
  const toggleDisplayUnits = () => {
    const next = displayUnits === "in" ? "ft-in" : "in";
    setDisplayUnits(next);
    setDisplayUnitsState(next);
  };
  // Phone layout: below md the docked panels leave the dock and become
  // slide-over drawers. Exactly one drawer is open at a time (null | "panel"
  // | "tools"); the House Plans drawer shares the housePlansOpen flag, which
  // drives the docked rail on desktop.
  const [mobileDrawer, setMobileDrawer] = useState(null);
  const housePlansEnabled = isHousePlansEnabled();
  // Printable sheets: overlay state for the single print flow.
  const [printOpen, setPrintOpen] = useState(false);
  const [printSheetId, setPrintSheetId] = useState(null);
  // H1/G5: the prominent home-mode "Import existing plan" action.
  const [homeImportOpen, setHomeImportOpen] = useState(false);
  const openPrint = (sheetId) => {
    setPrintSheetId(sheetId || null);
    setPrintOpen(true);
  };
  // HOME DESIGNER slice 4: proposal print overlay state.
  const [proposalOpen, setProposalOpen] = useState(false);
  const [proposalEstimate, setProposalEstimate] = useState(null);
  // HOME DESIGNER slice 5: elevation print overlay state.
  const [elevationOpen, setElevationOpen] = useState(false);
  const [elevationView, setElevationView] = useState(null);
  // HOME DESIGNER slice 6: DXF export dialog state.
  const [dxfOpen, setDxfOpen] = useState(false);
  const [glbOpen, setGlbOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  // A file dropped on the drawing canvas, routed to the matching import
  // panel below (PdfImportPanel / DxfImportSection / VsdxImportSection),
  // which pick it up via their externalFile prop exactly as if the user had
  // used that panel's own file picker.
  const [pendingDropFile, setPendingDropFile] = useState(null);

  const onCanvasFileImport = useCallback((file, kind) => {
    setPendingDropFile({ file, kind });
    // On a narrow viewport the import panels live in the slide-over drawer,
    // which starts closed — open it so the user actually sees the staged
    // preview the drop just triggered. On md+ the panel is already visible
    // in the docked sidebar, so this is a no-op there in practice.
    if (typeof window !== "undefined" && !window.matchMedia?.("(min-width: 768px)").matches) {
      setMobileDrawer("panel");
      setHousePlansOpen(false);
    }
  }, []);

  const onDropFileHandled = useCallback(() => setPendingDropFile(null), []);

  // Latest snapshots for saves: a queued save must capture the document and
  // name at the moment it actually sends, not when save() was invoked.
  const stateRef = useRef(state);
  useEffect(() => { stateRef.current = state; }, [state]);
  // HOME DESIGNER slice 2: the in-memory HomeProject. The designer edits the
  // current level's document; `project` state mirrors projectRef so the
  // level switcher re-renders on add/rename/switch/delete.
  const projectRef = useRef(null);
  const [project, setProject] = useState(null);
  // Stable identity: only touches a ref and a setState, so callbacks and
  // effects can depend on it without re-running.
  const syncProject = useCallback((next) => {
    projectRef.current = next;
    setProject(next);
  }, []);
  // Level tab UI state: which tab is being renamed / armed for delete.
  const [renamingLevelId, setRenamingLevelId] = useState(null);
  const [confirmDeleteLevelId, setConfirmDeleteLevelId] = useState(null);
  const nameRef = useRef(name);
  useEffect(() => { nameRef.current = name; }, [name]);
  const saveSchedulerRef = useRef(null);
  if (saveSchedulerRef.current === null) saveSchedulerRef.current = createSaveScheduler();
  // Crash-resilience autosave: metadata of the last completed localStorage
  // draft write, shown in the header so it is always visible which work
  // exists only in this browser.
  const [draftInfo, setDraftInfo] = useState(null);
  // Crash recovery offer: { draft, serverProject } when an autosave draft is
  // newer than the last server save. The user chooses explicitly; nothing
  // is ever applied silently.
  const [recovery, setRecovery] = useState(null);
  // Highest designRevision covered by a completed draft write. beforeunload
  // warns only when the current revision is NOT covered.
  const lastDraftedRevisionRef = useRef(-1);

  // Load a server revision into the screen (shared by the normal load
  // path and by "discard draft" recovery).
  const loadServerProject = useCallback((serverProject) => {
    // Legacy single designs migrate transparently into a one-level
    // project ("Level 1 Floor Plan"); the reducer keeps editing the
    // current level's document exactly as before.
    const project = ensureHomeProject(serverProject.design, serverProject.name);
    syncProject(project);
    dispatch({ type: "LOAD_DESIGN", design: getCurrentDesign(project) });
    setName(serverProject.name);
    setStatus({ kind: "ready" });
  }, [syncProject]);

  // Apply the recovered autosave draft (explicit user choice only).
  const recoverDraft = () => {
    if (!recovery) return;
    const { draft, serverProject } = recovery;
    const project = ensureHomeProject(
      draft.envelope,
      draft.envelope.name || serverProject.name,
    );
    syncProject(project);
    dispatch({ type: "LOAD_DESIGN", design: getCurrentDesign(project) });
    setName(draft.envelope.name || serverProject.name);
    setRecovery(null);
    lastDraftedRevisionRef.current = draft.designRevision;
    setDraftInfo({
      savedAt: draft.savedAt,
      designRevision: draft.designRevision,
      underlayOmitted: !!draft.underlayOmitted,
    });
    setStatus({ kind: "ready" });
  };

  const discardDraftAndLoad = () => {
    if (!recovery) return;
    deleteDraft(projectId);
    const { serverProject } = recovery;
    setRecovery(null);
    setDraftInfo(null);
    loadServerProject(serverProject);
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/forge/designer/${projectId}`);
        if (!res.ok) throw new Error(`Load failed (${res.status})`);
        const body = await res.json();
        if (cancelled) return;
        // Crash-resilience: recovery authority is REVISION comparison — a
        // draft newer than the last server save is offered explicitly.
        // Timestamps are display-only. Incompatible drafts are rejected by
        // readDraft and fall through to the normal load.
        const draft = readDraft(projectId);
        const serverRevision = readSavedRecord(projectId)?.designRevision ?? 0;
        if (isNewerDraft(draft, serverRevision)) {
          setRecovery({ draft, serverProject: body.project });
          setStatus({ kind: "ready" });
          return;
        }
        loadServerProject(body.project);
      } catch (error) {
        if (!cancelled) setStatus({ kind: "error", message: error.message });
      }
    })();
    return () => { cancelled = true; };
  }, [projectId, loadServerProject]);

  // --- Level switcher (HOME DESIGNER slice 2) ---------------------------
  // Every handler syncs the currently edited document back into the envelope
  // first, so no level's edits are lost when switching/adding/removing.
  // All wrapped in try/catch: a corrupt level surfaces as a status error,
  // never an unhandled rejection or a crashed screen.
  //
  // The switch itself is centralized in the domain function
  // switchLevel(project, currentDesign, targetId): the screen keeps two
  // sources of truth (the envelope in projectRef, the edited document in
  // the reducer), and the domain function takes all three inputs explicitly
  // so the "sync-before-switch" order can never drift apart across handlers.
  const syncCurrentDocInto = (proj) =>
    updateLevelDesign(proj, proj.currentLevelId, () => stateRef.current.design);

  const requestLevelSwitch = (levelId) => {
    const current = projectRef.current;
    if (!current || current.currentLevelId === levelId) return;
    try {
      const { project: switched, design } = switchLevel(
        current,
        stateRef.current.design,
        levelId,
      );
      syncProject(switched);
      setConfirmDeleteLevelId(null);
      setRenamingLevelId(null);
      dispatch({ type: "LOAD_DESIGN", design });
    } catch (error) {
      setStatus({ kind: "error", message: error.message });
    }
  };

  const addLevelUi = () => {
    const current = projectRef.current;
    if (!current) return;
    try {
      const synced = syncCurrentDocInto(current);
      const added = addLevel(synced);
      const newId = added.levels[added.levels.length - 1].id;
      const switched = setCurrentLevel(added, newId);
      syncProject(switched);
      dispatch({ type: "LOAD_DESIGN", design: getCurrentDesign(switched) });
      dispatch({ type: "TOUCH" }); // the new empty level must persist on next save
    } catch (error) {
      setStatus({ kind: "error", message: error.message });
    }
  };

  const commitLevelRename = (levelId, rawName) => {
    setRenamingLevelId(null);
    const name = (rawName || "").trim();
    const current = projectRef.current;
    if (!current || name === "") return;
    const level = current.levels.find((l) => l.id === levelId);
    if (!level || level.name === name) return;
    try {
      syncProject(renameLevel(current, levelId, name));
      dispatch({ type: "TOUCH" });
    } catch (error) {
      setStatus({ kind: "error", message: error.message });
    }
  };

  const deleteLevelUi = (levelId) => {
    const decision = levelDeleteClick(confirmDeleteLevelId, levelId);
    if (decision.armed) {
      // First click arms the delete on THIS level only; nothing is deleted.
      // The second click must land on the same armed level to confirm.
      setConfirmDeleteLevelId(decision.armed);
      return;
    }
    const current = projectRef.current;
    if (!current) return;
    try {
      const synced = syncCurrentDocInto(current);
      const removed = removeLevel(synced, levelId);
      syncProject(removed);
      setConfirmDeleteLevelId(null);
      dispatch({ type: "LOAD_DESIGN", design: getCurrentDesign(removed) });
      dispatch({ type: "TOUCH" });
    } catch (error) {
      setStatus({ kind: "error", message: error.message });
    }
  };

  // Build the exact envelope the server PUT persists (levels[],
  // currentLevelId, building metadata, header name). Shared by the manual
  // save and the autosave draft so recovery restores byte-identical state.
  // Pure: reads refs, never mutates.
  const buildEnvelope = () => {
    const current = projectRef.current;
    let payload = stateRef.current.design;
    if (current) {
      const updated = updateLevelDesign(
        current,
        current.currentLevelId,
        () => stateRef.current.design,
      );
      const headerName = (nameRef.current || "").trim();
      payload =
        headerName !== "" && headerName !== updated.name
          ? renameProject(updated, headerName)
          : updated;
    }
    return payload;
  };

  const save = useCallback(() => {
    // Serialize saves: only one PUT may be in flight at a time, so a slow
    // earlier save can never persist a stale revision over a newer one. A
    // save requested while another is in flight waits its turn and snapshots
    // the latest document and revision when it starts; the revision-guarded
    // MARK_SAVED below still clears dirty only for the revision that was
    // actually persisted.
    return saveSchedulerRef.current(async () => {
      const { design: designToSave, designRevision: savedRevision } = stateRef.current;
      setSaving(true);
      try {
        // Sync the edited document back into the project envelope, then
        // persist the whole envelope (levels[], currentLevelId, building).
        // Inside try/catch so an (unexpected) invalid design surfaces as a
        // save error, never an unhandled rejection.
        const project = projectRef.current;
        let designPayload = designToSave;
        if (project) {
          const updated = updateLevelDesign(
            project,
            project.currentLevelId,
            () => designToSave,
          );
          // Keep the envelope name in step with the header input; a blank
          // header keeps the existing project name (renameProject rejects
          // blanks, and the API falls back to design.name anyway).
          const headerName = (nameRef.current || "").trim();
          const renamed =
            headerName !== "" && headerName !== updated.name
              ? renameProject(updated, headerName)
              : updated;
          syncProject(renamed);
          designPayload = renamed;
        }
        const res = await fetch(`/api/forge/designer/${projectId}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: nameRef.current, design: designPayload }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `Save failed (${res.status})`);
        dispatch({ type: "MARK_SAVED", savedRevision });
        // Crash-resilience race guard: delete the autosave draft ONLY when
        // the completed save covered it (savedRevision >= draft revision).
        // A save of an older revision must never nuke newer browser work.
        // The saved-record keeps the server's revision for recovery
        // comparison on the next load.
        try {
          const draft = readDraft(projectId);
          if (!draft || savedRevision >= draft.designRevision) {
            deleteDraft(projectId);
            if (draft) setDraftInfo(null);
          }
          writeSavedRecord(projectId, savedRevision);
        } catch {
          // Draft bookkeeping must never break the save flow.
        }
        setStatus({ kind: "saved", message: "Saved." });
        setTimeout(() => setStatus((s) => (s.kind === "saved" ? { kind: "ready" } : s)), 2500);
      } catch (error) {
        setStatus({ kind: "error", message: error.message });
      } finally {
        setSaving(false);
      }
    });
    // syncProject is a stable useCallback; including it keeps save() stable.
  }, [projectId, syncProject]);

  // --- Remodel estimating (HOME DESIGNER slice 4) -----------------------
  // Unit-cost edits are project-metadata ops — NOT undoable (same documented
  // rule as level management). TOUCH marks the project dirty so the cost
  // persists through the existing save flow.
  const commitUnitCost = (assemblyId, centsOrNull) => {
    const current = projectRef.current;
    if (!current) return;
    try {
      syncProject(setUnitCost(current, assemblyId, centsOrNull));
      dispatch({ type: "TOUCH" });
    } catch (error) {
      setStatus({ kind: "error", message: error.message });
    }
  };

  const openProposal = (estimate) => {
    setProposalEstimate(estimate);
    setProposalOpen(true);
  };

  // "Save and print": persist first, then print the freshly saved state.
  const saveAndPrintProposal = async () => {
    await save();
    const current = projectRef.current;
    if (!current) return;
    const result = estimateProject(current, stateRef.current.design);
    if (!result.ok) {
      setStatus({ kind: "error", message: result.error });
      return;
    }
    openProposal(result);
  };

  // HOME DESIGNER slice 5: elevation printing follows the same print the
  // live on-screen view contract as the proposal — the sheet always matches
  // what the designer is showing.
  const openElevation = (elevation) => {
    setElevationView(elevation);
    setElevationOpen(true);
  };

  // "Save and print" for elevations: persist first, then rebuild the view
  // from the saved project plus the on-screen design.
  const saveAndPrintElevation = async (direction, scope) => {
    await save();
    const current = projectRef.current;
    if (!current) return;
    const build = scope === "stacked" ? buildStackedElevation : buildElevation;
    const result = build(current, {
      direction,
      editedDesign: stateRef.current.design,
    });
    if (!result.ok) {
      setStatus({ kind: "error", message: result.error });
      return;
    }
    openElevation(result);
  };

  useEffect(() => {
    const isField = (el) =>
      el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT");
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        save();
        return;
      }
      // Undo/redo (Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y); never hijack typing.
      if ((e.ctrlKey || e.metaKey) && !isField(e.target)) {
        const key = e.key.toLowerCase();
        if (key === "z" && !e.shiftKey) {
          e.preventDefault();
          dispatch({ type: "UNDO" });
        } else if ((key === "z" && e.shiftKey) || key === "y") {
          e.preventDefault();
          dispatch({ type: "REDO" });
        } else if (key === "a") {
          e.preventDefault();
          dispatch({ type: "SELECT_HOUSE" });
        } else if (key === "c") {
          // Copy keeps the browser's own copy working when nothing is selected here.
          dispatch({ type: "COPY_SELECTION" });
        } else if (key === "v") {
          dispatch({ type: "PASTE_CLIPBOARD" });
        } else if (key === "d") {
          e.preventDefault(); // Ctrl+D is the browser's bookmark shortcut
          dispatch({ type: "DUPLICATE_SELECTION" });
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [save]);

  // Crash-resilience autosave: ~2s after edits stop, snapshot the envelope
  // to localStorage. Client-side only — no API, no cost, no migrations.
  // The draft is the recovery source after a crash or accidental tab close.
  useEffect(() => {
    if (!state.dirty || recovery) return undefined;
    const timer = setTimeout(() => {
      const { designRevision } = stateRef.current;
      if (!stateRef.current.dirty) return;
      try {
        const envelope = buildEnvelope();
        const result = writeDraft(projectId, { designRevision, envelope });
        if (result.ok) {
          lastDraftedRevisionRef.current = designRevision;
          setDraftInfo({
            savedAt: result.savedAt,
            designRevision,
            underlayOmitted: result.underlayOmitted,
          });
        } else {
          // H1/G5 §5.5: a failed save must NEVER be silent. A draft that
          // cannot be written (e.g. browser storage quota) surfaces as a
          // visible named error instead of a supposedly saved plan that
          // quietly lost its reference image.
          setStatus({
            kind: "error",
            message:
              result.error === "quota"
                ? "Local autosave failed: browser storage limit reached — the reference image may be missing after recovery. Save to the server or re-import the plan."
                : "Local autosave failed — your latest edits may not be recoverable after a crash. Save to the server.",
          });
        }
      } catch {
        // Autosave must never break the editor.
      }
    }, 2000);
    return () => clearTimeout(timer);
  }, [projectId, recovery, state.design, state.designRevision, state.dirty, project, name]);

  // Warn on tab close only when there is work the autosave has not captured
  // yet. After a completed draft write there is nothing to warn about.
  useEffect(() => {
    const onBeforeUnload = (e) => {
      const current = stateRef.current;
      if (current.dirty && lastDraftedRevisionRef.current < current.designRevision) {
        e.preventDefault();
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  const { design, tool, selection, multiSelection, pendingCatalogId, pendingRoomTemplate, pendingPipe, pendingSymbol, pendingCustomShape, orthoSnap, layerVisibility, view, dirty, past, future } = state;
  const summary = summarizeDesignForEstimating(design);
  const activeTool = TOOL_DEFS.find((t) => t.id === tool);
  // Home | Industrial mode switch (designerModes.js). The mode persists on
  // the design document (SET_MODE -> touch -> autosave). The reducer clears
  // any armed tool / pending placement state the target mode cannot show
  // atomically with the mode change (D647-002), so one dispatch is enough.
  const switchDesignMode = (nextMode) => {
    const target = normalizeDesignMode(nextMode);
    if (target === designMode) return;
    dispatch({ type: "SET_MODE", mode: target });
  };
  // "Zoom to sheet" requests from the Paper sheets panel: consumed by PlanCanvas.
  const [zoomRequest, setZoomRequest] = useState(null);
  // Loading-feedback fix (Jason's live report, 2026-11-21): true while
  // DesignerCanvasArea's 3D pane is un-hiding and has not yet rendered a
  // real frame. Drives the view-switch buttons' busy state below — fix
  // round 1 (verdict P2): only the ACTIVE view's button is disabled while
  // true, so a repeat click on the load trigger is ignored without
  // trapping the user (2D stays an explicit escape).
  const [isSwitchingTo3D, setIsSwitchingTo3D] = useState(false);
  const zoomSeq = useRef(0);
  // Phone immersive mode: PlanCanvas reports zoomed-past-fit; this
  // hook turns it into chrome collapse + the shell signal.
  const { immersive, onZoomedChange, restoreChrome } = useDesignerImmersive();
  // Open-time auto-fit identity for PlanCanvas: the open project + current
  // level. It changes when a design opens or the level switches (the
  // canvas is never remounted for either — its view state is deliberately
  // kept alive — so the fit needs this explicit signal), and it is stable
  // across edits, whose dispatches never touch the project id or the
  // current level id.
  const autoFitKey = `${projectId}:${project?.currentLevelId ?? "pending"}`;

  // Zoom Extents: fit the whole plan's current content in view. A silent
  // no-op on an empty design — there's nothing to zoom to yet.
  const onZoomExtents = useCallback(() => {
    const rect = zoomExtentsRect(design);
    if (!rect) return;
    setZoomRequest({ rect, nonce: (zoomSeq.current += 1) });
  }, [design]);

  return (
    // md:max-h-screen caps the Designer at the viewport height. Without
    // a definite-height link, the height chain (shell min-h-screen ->
    // content column -> this root -> the palette/canvas/panel row) is
    // content-driven: the row takes the tallest child's content height
    // (the tool palette / right panel run ~2900px in process mode), so
    // the canvas wrapper measures ~2900px tall while only ~790px is
    // visible. The open-time fit and Zoom Extents then center the plan
    // in the tall virtual canvas and the plan opens below the fold
    // (#862 Check 1). The cap makes the row height definite; the
    // palette and right panel scroll internally (overflow-y-auto) and
    // the canvas measures exactly the visible size. Below md the
    // slim-rail phone layout already fits via flex-1, untouched.
    <div className="flex min-h-0 flex-1 flex-col bg-gray-950 text-gray-100 md:max-h-screen">
      {/* top bar: scrolls horizontally on phones so the canvas keeps its width.
          Phone immersive collapses it (with the LEVELS bar and the shell
          header) when zoomed past fit; the restore button brings it back. */}
      <ImmersiveCollapsible collapsed={immersive} testId="designer-header-chrome">
      <header className="flex items-center gap-2 overflow-x-auto border-b border-gray-800 bg-gray-900 px-3 py-2 md:gap-3 md:px-4">
        <Link href="/forge/designer" className="shrink-0 text-sm text-gray-400 hover:text-white">← Designs</Link>
        <input
          value={name}
          onChange={(e) => { setName(e.target.value); dispatch({ type: "RENAME", name: e.target.value }); }}
          className="w-32 shrink-0 rounded bg-gray-800 px-2 py-1 text-sm font-semibold text-white outline-none focus:ring-2 focus:ring-emerald-500 md:w-64"
          aria-label="Design name"
        />
        {dirty && <span className="text-xs text-amber-400">● unsaved</span>}
        {draftInfo && (
          <span
            className="text-xs text-gray-500"
            title="Kept in this browser only — press Ctrl+S to save to the server"
          >
            Autosaved locally {new Date(draftInfo.savedAt).toLocaleTimeString()}
            {draftInfo.underlayOmitted ? " (background image omitted)" : ""}
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {/* Phone layout: opens the right panel as a slide-over drawer. */}
          <button
            type="button"
            onClick={() => {
              setMobileDrawer((d) => toggleExclusiveDrawer(d, "panel"));
              setHousePlansOpen(false);
            }}
            aria-pressed={mobileDrawer === "panel"}
            aria-label="Toggle design panels"
            title="Design panels"
            className={`flex items-center gap-1 rounded px-2 py-1 text-sm md:hidden ${
              mobileDrawer === "panel" ? "bg-emerald-600 text-white" : "bg-gray-800 text-gray-300 hover:bg-gray-700"
            }`}
          >
            <PanelRight size={15} aria-hidden="true" />
          </button>
          {housePlansEnabled && (
            <button
              // Phone layout: opening the House Plans drawer closes any other
              // phone drawer (exclusive drawers).
              onClick={() => {
                setHousePlansOpen((open) => !open);
                setMobileDrawer(null);
              }}
              aria-pressed={housePlansOpen}
              title="Open the HOUSE PLANS reference library"
              className={`flex items-center gap-1 rounded px-3 py-1 text-sm font-semibold ${
                housePlansOpen
                  ? "bg-emerald-600 text-white"
                  : "bg-gray-800 text-gray-300 hover:bg-gray-700"
              }`}
            >
              <BookOpen size={15} /> House Plans
            </button>
          )}
          <div className="flex overflow-hidden rounded border border-gray-700" role="group" aria-label="Designer mode">
            {DESIGNER_MODE_IDS.map((m) => (
              <button
                key={m}
                onClick={() => switchDesignMode(m)}
                aria-pressed={designMode === m}
                title={m === "home" ? "Home design workspace" : "Industrial plant workspace"}
                className={`px-3 py-1 text-sm ${designMode === m ? "bg-emerald-600 text-white" : "bg-gray-800 text-gray-300 hover:bg-gray-700"}`}
              >
                {modeConfig(m).label}
              </button>
            ))}
          </div>
          <div className="flex overflow-hidden rounded border border-gray-700" aria-busy={isSwitchingTo3D}>
            {(["2d", "split", "3d"]).map((v) => (
              <button
                key={v}
                onClick={() => dispatch({ type: "SET_VIEW", view: v })}
                // Fix round 1 (PR #850, verdict P2): while the 3D pane is
                // un-hiding, disable ONLY the active view's button — the
                // load trigger, so a repeat click is ignored. The 2D button
                // stays enabled as an explicit escape (the dispatch never
                // required trapping the user in the loading view), and Split
                // stays available; either clears or carries the switch
                // without a second rebuild (rebuilds key off design, not
                // view). Disabling all three made the "switch back to 2D
                // while loading clears the overlay" path unreachable in the
                // assembled screen.
                disabled={isSwitchingTo3D && view === v}
                className={`px-3 py-1 text-sm disabled:cursor-wait disabled:opacity-60 ${view === v ? "bg-emerald-600 text-white" : "bg-gray-800 text-gray-300 hover:bg-gray-700"}`}
              >
                {v === "2d" ? "2D Plan" : v === "split" ? "Split" : "3D View"}
                {isSwitchingTo3D && view === v && "…"}
              </button>
            ))}
          </div>
          <button
            onClick={toggleDisplayUnits}
            title={displayUnits === "in" ? "Switch to feet and inches" : "Switch to inches only"}
            aria-pressed={displayUnits === "in"}
            className="rounded border border-gray-700 bg-gray-800 px-2 py-1 text-sm text-gray-300 hover:bg-gray-700"
          >
            {displayUnits === "in" ? "in" : "ft-in"}
          </button>
          <button
            onClick={() => dispatch({ type: "SELECT_HOUSE" })}
            title="Select the whole house (Ctrl+A), then drag or use arrow keys to move it"
            className="flex items-center gap-1 rounded bg-gray-800 px-2 py-1 text-sm text-gray-300 hover:bg-gray-700"
          >
            <Move size={15} />
          </button>
          <button
            onClick={onZoomExtents}
            title="Zoom Extents: fit the whole plan in view"
            className="flex items-center gap-1 rounded bg-gray-800 px-2 py-1 text-sm text-gray-300 hover:bg-gray-700"
          >
            <Maximize size={15} />
          </button>
          <button
            onClick={() => dispatch({ type: "UNDO" })}
            disabled={(past || []).length === 0}
            title="Undo (Ctrl+Z)"
            className="flex items-center gap-1 rounded bg-gray-800 px-2 py-1 text-sm text-gray-300 hover:bg-gray-700 disabled:opacity-40"
          >
            <Undo2 size={15} />
          </button>
          <button
            onClick={() => dispatch({ type: "REDO" })}
            disabled={(future || []).length === 0}
            title="Redo (Ctrl+Shift+Z)"
            className="flex items-center gap-1 rounded bg-gray-800 px-2 py-1 text-sm text-gray-300 hover:bg-gray-700 disabled:opacity-40"
          >
            <Redo2 size={15} />
          </button>
          {designMode === "home" && (
            <button
              onClick={() => setHomeImportOpen(true)}
              title="Import an existing home plan as a calibrated reference image — it stays reference artwork, never editable walls"
              className="flex items-center gap-1 rounded bg-emerald-700 px-3 py-1 text-sm font-semibold text-white hover:bg-emerald-600"
            >
              <ImagePlus size={15} /> Import existing plan
            </button>
          )}
          <button
            onClick={() => openPrint(selection?.kind === "sheet" ? selection.id : null)}
            disabled={(design.sheets || []).length === 0}
            title="Print a sheet…"
            className="flex items-center gap-1 rounded bg-gray-800 px-3 py-1 text-sm font-semibold text-gray-200 hover:bg-gray-700 disabled:opacity-40"
          >
            <Printer size={15} /> Print
          </button>
          <button
            onClick={() => setDxfOpen(true)}
            disabled={!project}
            title="Export the plan as DXF (CAD)…"
            className="flex items-center gap-1 rounded bg-gray-800 px-3 py-1 text-sm font-semibold text-gray-200 hover:bg-gray-700 disabled:opacity-40"
          >
            <Download size={15} /> DXF
          </button>
          <button
            onClick={() => setGlbOpen(true)}
            disabled={!project}
            title="Export the 3D model as GLB…"
            className="flex items-center gap-1 rounded bg-gray-800 px-3 py-1 text-sm font-semibold text-gray-200 hover:bg-gray-700 disabled:opacity-40"
          >
            <Download size={15} /> GLB
          </button>
          <button
            onClick={save}
            disabled={saving}
            className="flex items-center gap-1 rounded bg-emerald-600 px-3 py-1 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            <Save size={15} /> {saving ? "Saving…" : "Save"}
          </button>
          <button
            onClick={() => setHelpOpen(true)}
            title="Designer help & keyboard shortcuts"
            aria-haspopup="dialog"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-gray-700 bg-gray-800 text-gray-300 hover:bg-gray-700"
          >
            <HelpCircle size={15} />
          </button>
        </div>
      </header>
      </ImmersiveCollapsible>

      {/* HOME DESIGNER slice 2: level switcher. One slim tab bar — no extra
          toolbars, no competing coordinate systems. Double-click a tab to
          rename; the × needs two clicks so geometry is never one click away
          from disappearing. Level management (add/rename/delete) is project
          metadata and is NOT undoable — see the TOUCH reducer note and the
          "Levels" label tooltip. */}
      {project && (
        <ImmersiveCollapsible collapsed={immersive} testId="designer-levels-chrome">
        <LevelTabBar
          project={project}
          renamingLevelId={renamingLevelId}
          confirmDeleteLevelId={confirmDeleteLevelId}
          onSwitchLevel={requestLevelSwitch}
          onAddLevel={addLevelUi}
          onStartRename={setRenamingLevelId}
          onCommitRename={commitLevelRename}
          onCancelRename={() => setRenamingLevelId(null)}
          onDeleteLevel={deleteLevelUi}
        />
        </ImmersiveCollapsible>
      )}
      {status.kind === "error" && (
        <div className="bg-red-900/60 px-4 py-2 text-sm text-red-200">{status.message}</div>
      )}
      {draftInfo?.underlayOmitted && (
        <div className="bg-amber-900/60 px-4 py-2 text-sm text-amber-200">
          Autosave notice: the reference image was omitted from the local autosave (browser storage
          limit). The plan itself is saved, but the image is not in this draft — re-import the
          reference plan if it is missing after recovery.
        </div>
      )}
      {status.kind === "saved" && (
        <div className="bg-emerald-900/60 px-4 py-1 text-sm text-emerald-200">{status.message}</div>
      )}

      <div className="flex min-h-0 flex-1">
        {/* tool palette: pinned tools, then collapsible Visio-style categories */}
        <ToolPalette
          grouped={groupedToolDefs}
          // Shape search honors the same mode allowlist as the palette and
          // object library (D647-001).
          mode={designMode}
          // The Equipment tool IS the symbol tool on the process domain;
          // light its palette button while that library is in use.
          activeToolId={
            tool === "symbol" && (pendingSymbol?.domain ?? state.libraryDomain) === "processEquipment"
              ? "process-equipment"
              : tool
          }
          hasUnderlay={Boolean(design.underlay)}
          // Shape search: arm a furniture piece or symbol exactly as the
          // object library would (click the plan to place it).
          onPickShape={(result) => {
            if (result.domain === "furniture") dispatch({ type: "SET_PENDING_CATALOG", catalogId: result.id });
            else dispatch({ type: "SET_PENDING_SYMBOL", domain: result.domain, symbolId: result.id });
          }}
          onSelect={(toolId) => {
            // Room/structure presets are palette shortcuts: they arm the
            // room tool with that template pending instead of switching to
            // a (nonexistent) per-preset tool.
            const def = TOOL_DEFS.find((t) => t.id === toolId);
            const shapeId = shapeIdFromToolId(toolId);
            if (def?.roomTemplate) {
              dispatch({ type: "SET_PENDING_ROOM", templateId: def.roomTemplate });
            } else if (def?.catalogId) {
              dispatch({ type: "SET_PENDING_CATALOG", catalogId: def.catalogId });
            } else if (def?.symbolDomain) {
              dispatch({ type: "OPEN_OBJECT_LIBRARY", domain: def.symbolDomain });
            } else if (shapeId) {
              const shape = shapeLibrary.shapes.find((s) => s.id === shapeId);
              if (shape) dispatch({ type: "SET_PENDING_CUSTOM_SHAPE", shape });
            } else {
              dispatch({ type: "SET_TOOL", tool: toolId });
            }
          }}
          // A shape's star lives on the shape record, not in the palette's
          // own favorite-tool-ids list, so it survives the shape being
          // deleted and re-saved and travels with the library.
          externalFavorites={
            new Map(shapeLibrary.shapes.map((s) => [`custom-shape-${s.id}`, s.favorite]))
          }
          onToggleExternalFavorite={(toolId) => {
            const shapeId = shapeIdFromToolId(toolId);
            if (shapeId) setShapeLibrary((lib) => toggleShapeFavorite(lib, shapeId));
          }}
          favoritesSection={
            <ShapeFavoritesSection
              shapes={favoriteShapes(shapeLibrary)}
              onPlace={placeFavoriteShape}
              onMove={(shapeId, delta) => setShapeLibrary((lib) => moveFavorite(lib, shapeId, delta))}
              onRemove={(shapeId) => setShapeLibrary((lib) => setShapeFavorite(lib, shapeId, false))}
            />
          }
          // Phone layout: the full tool library lives in a left-anchored
          // drawer below md. Drawers are exclusive: opening it closes the
          // right-panel and House Plans drawers.
          mobileToolsOpen={mobileDrawer === "tools"}
          onToggleMobileTools={() => {
            setMobileDrawer((d) => toggleExclusiveDrawer(d, "tools"));
            setHousePlansOpen(false);
          }}
          // Desktop (md+): the palette is width-adjustable via the handle
          // below; the width persists in localStorage.
          widthPx={sidebarWidth.widthPx}
        />
        {/* tool-palette resize handle: desktop only. Drag to resize the
            left sidebar between 240px and half the viewport; double-click
            resets to the default width. */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize tool panel"
          title="Drag to resize the tool panel · double-click to reset"
          onPointerDown={startSidebarResize}
          onDoubleClick={() => setSidebarWidthPx(null)}
          className="hidden w-2 shrink-0 cursor-ew-resize touch-none bg-transparent hover:bg-emerald-600/50 active:bg-emerald-600/70 md:block"
        />

        {/* canvas */}
        <main className="relative min-w-0 flex-1">
          <DesignerErrorBoundary projectId={projectId}>
          {status.kind === "loading" ? (
            <div className="flex h-full items-center justify-center text-gray-400">Loading design…</div>
          ) : (
            <DesignerCanvasArea
              view={view}
              design={design}
              tool={tool}
              selection={selection}
              multiSelection={multiSelection}
              calibration={state.calibration}
              pendingCatalogId={pendingCatalogId}
              pendingRoomTemplate={pendingRoomTemplate}
              pendingPipe={pendingPipe}
              pendingSymbol={pendingSymbol}
              pendingCustomShape={pendingCustomShape}
              orthoSnap={orthoSnap}
              layerVisibility={layerVisibility}
              dispatch={dispatch}
              zoomRequest={zoomRequest}
              autoFitKey={autoFitKey}
              labelSourceProjectId={projectId}
              onPlanCenterChange={reportPlanCenter}
              onFloorCenterChange={reportFloorCenter}
              onFileImport={onCanvasFileImport}
              immersive={immersive}
              onZoomedChange={onZoomedChange}
              onSwitchingChange={setIsSwitchingTo3D}
            />
          )}
          </DesignerErrorBoundary>
          {activeTool && <ToolHint tool={activeTool} immersive={immersive} />}
          {immersive && <ImmersiveRestoreButton onRestore={restoreChrome} />}
        </main>

        {/* right panel: docked at md+, slide-over drawer below md */}
        <aside className="hidden w-72 shrink-0 overflow-y-auto border-l border-gray-800 bg-gray-900 p-3 md:block">
          {/* dropFileForPanel ensures exactly one of this RightPanel and the
              drawer's copy below ever receives pendingDropFile, even though
              both are mounted simultaneously whenever the drawer is open —
              see its own doc comment above RightPanel for why that matters. */}
          <RightPanel state={state} dispatch={dispatch} summary={summary} project={project} onPrint={openPrint} onSetUnitCost={commitUnitCost} onPrintProposal={openProposal} onSaveAndPrint={saveAndPrintProposal} onPrintElevation={openElevation} onSaveAndPrintElevation={saveAndPrintElevation} onZoomToSheet={(sheet) => setZoomRequest({ rect: sheetPlanBounds(sheet), nonce: (zoomSeq.current += 1) })} onSaveShape={saveSelectionAsShape} priceBooks={priceBookSync.books} priceBookSync={priceBookSync} pendingDropFile={dropFileForPanel(pendingDropFile, mobileDrawer, "aside")} onDropFileHandled={onDropFileHandled} mode={designMode} onOpenHomeImport={() => setHomeImportOpen(true)} />
        </aside>
        <MobileDrawer open={mobileDrawer === "panel"} onClose={() => setMobileDrawer(null)} label="Design panels">
          <RightPanel state={state} dispatch={dispatch} summary={summary} project={project} onPrint={openPrint} onSetUnitCost={commitUnitCost} onPrintProposal={openProposal} onSaveAndPrint={saveAndPrintProposal} onPrintElevation={openElevation} onSaveAndPrintElevation={saveAndPrintElevation} onZoomToSheet={(sheet) => setZoomRequest({ rect: sheetPlanBounds(sheet), nonce: (zoomSeq.current += 1) })} onSaveShape={saveSelectionAsShape} priceBooks={priceBookSync.books} priceBookSync={priceBookSync} pendingDropFile={dropFileForPanel(pendingDropFile, mobileDrawer, "drawer")} onDropFileHandled={onDropFileHandled} mode={designMode} onOpenHomeImport={() => setHomeImportOpen(true)} />
        </MobileDrawer>

        {/* HOUSE PLANS (HP-L0): docked reference panel. The canvas stays
            primary; this rail only exists behind the feature flag. */}
        {housePlansEnabled && housePlansOpen && (
          <aside
            className="hidden w-80 shrink-0 overflow-hidden border-l border-gray-800 bg-gray-900 md:block"
            aria-label="House Plans reference library"
          >
            <HousePlansPanel
              onClose={() => setHousePlansOpen(false)}
              projectId={projectId}
            />
          </aside>
        )}
        {housePlansEnabled && housePlansOpen && (
          <MobileDrawer open label="House Plans reference library" onClose={() => setHousePlansOpen(false)}>
            <HousePlansPanel
              onClose={() => setHousePlansOpen(false)}
              projectId={projectId}
            />
          </MobileDrawer>
        )}
      </div>
      {printOpen && (design.sheets || []).length > 0 && (
        <PrintSheetOverlay
          design={design}
          sheets={design.sheets}
          initialSheetId={printSheetId}
          onClose={() => setPrintOpen(false)}
        />
      )}
      {homeImportOpen && designMode === "home" && (
        <HomePlanImportPanel
          design={design}
          dispatch={dispatch}
          onClose={() => setHomeImportOpen(false)}
        />
      )}
      {/* HOME DESIGNER slice 4: the printable remodel proposal. */}
      {proposalOpen && proposalEstimate && (
        <ProposalPrintOverlay
          estimate={proposalEstimate}
          onClose={() => setProposalOpen(false)}
        />
      )}
      {/* HOME DESIGNER slice 5: the printable elevation sheet. */}
      {elevationOpen && elevationView && (
        <ElevationPrintOverlay
          elevation={elevationView}
          onClose={() => setElevationOpen(false)}
        />
      )}
      {/* Crash-resilience: autosave recovery offer. Explicit choice only —
          the draft is never applied silently. */}
      {recovery && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Recover unsaved work"
        >
          <div className="w-full max-w-md rounded-lg bg-gray-900 p-6 shadow-xl">
            <h2 className="text-lg font-semibold text-white">Unsaved work found</h2>
            <p className="mt-2 text-sm text-gray-300">
              This project has autosaved work from{" "}
              {new Date(recovery.draft.savedAt).toLocaleString()} that was never
              saved to the server.
              {recovery.draft.underlayOmitted &&
                " The background image was omitted from the autosave (browser storage limit)."}
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={discardDraftAndLoad}
                className="rounded bg-gray-700 px-4 py-2 text-sm font-semibold text-gray-200 hover:bg-gray-600"
              >
                Discard and load saved version
              </button>
              <button
                type="button"
                onClick={recoverDraft}
                className="rounded bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-500"
              >
                Recover unsaved work
              </button>
            </div>
          </div>
        </div>
      )}
      {/* HOME DESIGNER slice 6: the DXF export dialog. */}
      {dxfOpen && project && (
        <DxfExportDialog
          project={project}
          design={design}
          currentLevelId={project.currentLevelId}
          onClose={() => setDxfOpen(false)}
        />
      )}
      {/* Room Designer .glb export (Phase 1): the GLB export dialog. */}
      {glbOpen && project && (
        <GlbExportDialog
          project={project}
          design={design}
          onClose={() => setGlbOpen(false)}
        />
      )}
      {helpOpen && <DesignerHelpModal onClose={() => setHelpOpen(false)} />}
    </div>
  );
}

/**
 * Phone layout drawer (focus-trapped modal below md). Lives in its own module
 * so the tool palette can use it without a circular import; re-exported here
 * to keep the existing `./DesignerScreen` import path working for tests.
 */
export { MobileDrawer };

/**
 * Exclusive toggle for the phone drawers: null | "panel" | "tools".
 * Opening one drawer closes the other (toggling the open one closes it).
 * Exported for unit tests.
 */
export function toggleExclusiveDrawer(current, which) {
  return current === which ? null : which;
}

/**
 * RightPanel is mounted TWICE simultaneously whenever the mobile drawer is
 * open: the desktop aside stays mounted (just CSS-hidden below md), and the
 * drawer mounts its own second copy. A canvas file drop must reach exactly
 * one of the two mounted import-section trees — never both, or the same
 * dropped file gets parsed twice by two independent staged-import states
 * (ChatGPT review of PR #499, finding 1). `panel` is "aside" or "drawer";
 * exactly one of the two calls (one per panel) ever returns the file.
 * Exported for unit tests.
 */
export function dropFileForPanel(pendingDropFile, mobileDrawer, panel) {
  const drawerIsVisible = mobileDrawer === "panel";
  const thisPanelIsVisible = panel === "drawer" ? drawerIsVisible : !drawerIsVisible;
  return thisPanelIsVisible ? pendingDropFile : null;
}

function RightPanel({ state, dispatch, summary, project, onPrint, onZoomToSheet, onSetUnitCost, onPrintProposal, onSaveAndPrint, onPrintElevation, onSaveAndPrintElevation, onSaveShape, priceBooks = [], priceBookSync = null, pendingDropFile = null, onDropFileHandled = null, mode = "home", onOpenHomeImport = null }) {
  const { design, tool, selection, multiSelection, pendingCatalogId, pendingRoomTemplate, pendingSymbol } = state;

  // Scale calibration for the background underlay (Visio trace-over workflow).
  if (tool === "calibrate") {
    return <CalibrationPanel state={state} dispatch={dispatch} mode={mode} />;
  }

  // Phase 2: piping mode — run defaults, symbol palette, ortho + layers.
  if (tool === "pipe" || tool === "piping") {
    return <PipingPanel state={state} dispatch={dispatch} />;
  }

  // Phase 3: people org charts — tool panel while placing, person editor
  // once a chart is selected.
  if (tool === "orgchart" || selection?.kind === "orgchart") {
    return <OrgChartPanel state={state} dispatch={dispatch} />;
  }

  // Visio-style arrange: shift-click 2+ furniture pieces on the plan.
  if (multiSelection.length >= 2) {
    return <ArrangePanel state={state} dispatch={dispatch} onSaveShape={onSaveShape} />;
  }

  // Object library: one Domain dropdown -> Category dropdown -> icon grid.
  // Furniture keeps its existing placement contract (SET_PENDING_CATALOG);
  // the building/site/MEP symbol domains arm through SET_PENDING_SYMBOL
  // ("symbol" tool). Room templates and piping keep their own panels.
  if (tool === "furniture" || tool === "symbol") {
    return (
      <ObjectLibraryPanel
        dispatch={dispatch}
        pendingCatalogId={pendingCatalogId}
        pendingSymbol={pendingSymbol}
        initialDomain={tool === "symbol" ? pendingSymbol?.domain ?? state.libraryDomain : "furniture"}
        // The current designer mode decides which symbol domains the
        // library offers (Home hides process equipment/piping; Industrial
        // hides home furniture). Remount on mode change so a domain the new
        // mode hides can never stay selected.
        domains={modeConfig(mode).libraryDomains}
        // Remount when a palette tool switches domains, so the panel opens on it.
        key={`${mode}:${tool === "symbol" ? state.libraryDomain ?? "symbol" : "furniture"}`}
      />
    );
  }

  if (tool === "room") {
    const templateButton = (t) => (
      <button
        key={t.id}
        onClick={() => dispatch({ type: "SET_PENDING_ROOM", templateId: t.id })}
        className={`rounded border p-2 text-left text-xs ${
          pendingRoomTemplate === t.id
            ? "border-emerald-500 bg-emerald-900/40 text-white"
            : "border-gray-700 bg-gray-800 text-gray-300 hover:border-gray-500"
        }`}
      >
        <span className="font-semibold">{t.label}</span>
        <span className="block text-[10px] text-gray-500">
          {feetInchesLabel(t.widthIn)} × {feetInchesLabel(t.depthIn)}
        </span>
      </button>
    );
    return (
      <div>
        <h2 className="mb-2 text-sm font-semibold text-white">Room shapes</h2>
        <p className="mb-3 text-xs text-gray-400">Pick a shape, then click the plan to drop it.</p>
        <div className="grid grid-cols-1 gap-1">
          {ROOM_TEMPLATES.map(templateButton)}
        </div>
        <h2 className="mb-2 mt-4 text-sm font-semibold text-white">Structure shapes</h2>
        <div className="grid grid-cols-1 gap-1">
          {STRUCTURE_TEMPLATES.map(templateButton)}
        </div>
      </div>
    );
  }

  if (!selection && state.multiSelection?.length > 0) {
    return (
      <div>
        <h2 className="mb-2 text-sm font-semibold text-white">
          {state.multiSelection.length} pieces selected
        </h2>
        <div className="mb-3">
          <SelectionActions dispatch={dispatch} canPaste={Boolean(state.clipboard)} />
        </div>
        <button
          onClick={() => dispatch({ type: "DELETE_SELECTION" })}
          className="flex items-center gap-1 rounded bg-red-900/60 px-2 py-1 text-xs text-red-200 hover:bg-red-800"
        >
          <Trash2 size={13} /> Delete
        </button>
      </div>
    );
  }

  if (selection) {
    return (
      <div>
        <SelectionPanel state={state} dispatch={dispatch} onPrint={onPrint} priceBooks={priceBooks} />
        {SAVEABLE_SELECTION_KINDS.has(selection.kind) && (
          <div className="mt-3 border-t border-gray-800 pt-3">
            <SaveAsShapeButton onSave={onSaveShape} />
          </div>
        )}
      </div>
    );
  }

  // default: design summary + settings
  return (
    <div>
      <h2 className="mb-2 text-sm font-semibold text-white">Design summary</h2>
      <dl className="mb-4 space-y-1 text-xs text-gray-300">
        <div className="flex justify-between"><dt>Rooms</dt><dd>{summary.roomCount} ({summary.totalRoomAreaSqFt} sq ft)</dd></div>
        <div className="flex justify-between"><dt>Walls</dt><dd>{summary.wallCount} ({feetInchesLabel(summary.totalWallLengthIn)} total)</dd></div>
        <div className="flex justify-between"><dt>Doors / windows</dt><dd>{summary.doorCount} / {summary.windowCount}</dd></div>
        <div className="flex justify-between"><dt>Furniture</dt><dd>{summary.furnitureCount}</dd></div>
        <div className="flex justify-between"><dt>Pipe runs</dt><dd>{summary.pipeRunCount}</dd></div>
        {Object.entries(summary.pipeLengthByDiameterIn).map(([diameter, lengthIn]) => (
          <div key={diameter} className="flex justify-between pl-3 text-gray-400">
            <dt>⌀{diameter}″ pipe</dt>
            <dd>{feetInchesLabel(lengthIn)}</dd>
          </div>
        ))}
        <div className="flex justify-between"><dt title="Every placed symbol: piping, fixtures, building elements, process equipment">Symbols</dt><dd>{summary.pipingSymbolCount}</dd></div>
      </dl>
      <EquipmentScheduleSection design={design} dispatch={dispatch} />
      <CabinetEstimateSection
        design={design}
        dispatch={dispatch}
        books={priceBooks}
        status={priceBookSync?.status}
        onSaveBook={priceBookSync?.saveBook}
        onDeleteBook={priceBookSync?.deleteBook}
      />
      {/* HOME DESIGNER slice 3: construction intelligence — project-wide
          measurements derived from geometry. */}
      <MeasurementsSection project={project} design={design} />
      {/* HOME DESIGNER slice 4: remodel estimating — quantities x your unit
          costs, then a printable proposal. */}
      <EstimateSection
        project={project}
        design={design}
        dirty={state.dirty}
        onSetUnitCost={onSetUnitCost}
        onPrintProposal={onPrintProposal}
        onSaveAndPrint={onSaveAndPrint}
      />
      {/* HOME DESIGNER slice 5: read-only orthographic elevations — the
          remodel seen vertically, derived from the same plan geometry. */}
      <ElevationSection
        project={project}
        design={design}
        dirty={state.dirty}
        onPrintElevation={onPrintElevation}
        onSaveAndPrintElevation={onSaveAndPrintElevation}
      />
      <LayerToggles state={state} dispatch={dispatch} />
      <SheetsSection
        design={design}
        dispatch={dispatch}
        selection={selection}
        onPrint={onPrint}
        onZoomToSheet={onZoomToSheet}
      />
      <h2 className="mb-2 text-sm font-semibold text-white">Settings</h2>
      <label className="mb-2 block text-xs text-gray-400">
        Wall height
        <select
          value={design.settings.wallHeightIn}
          onChange={(e) => dispatch({ type: "UPDATE_SETTINGS", settings: { wallHeightIn: Number(e.target.value) } })}
          className="mt-1 block w-full rounded bg-gray-800 px-2 py-1 text-white"
        >
          {[96, 108, 120].map((h) => (
            <option key={h} value={h}>{h / 12} ft ({h}″)</option>
          ))}
        </select>
      </label>
      <label className="block text-xs text-gray-400">
        Wall thickness
        <select
          value={design.settings.wallThicknessIn}
          onChange={(e) => dispatch({ type: "UPDATE_SETTINGS", settings: { wallThicknessIn: Number(e.target.value) } })}
          className="mt-1 block w-full rounded bg-gray-800 px-2 py-1 text-white"
        >
          {[3.5, 4.5, 5.5, 7.5].map((t) => (
            <option key={t} value={t}>{t}″</option>
          ))}
        </select>
      </label>
      <p className="mt-4 text-[11px] leading-relaxed text-gray-500">
        Rooms, areas, and wall lengths are available as plain data for future
        scheduling and cost tools — nothing is locked inside the editor.
      </p>
      <SystemsSection design={design} dispatch={dispatch} />
      <VsdxImportSection
        dispatch={dispatch}
        externalFile={pendingDropFile?.kind === "vsdx" ? pendingDropFile.file : null}
        onExternalFileHandled={onDropFileHandled}
      />
      <DxfImportSection
        dispatch={dispatch}
        design={design}
        externalFile={pendingDropFile?.kind === "dxf" ? pendingDropFile.file : null}
        onExternalFileHandled={onDropFileHandled}
      />
      <PdfImportPanel
        design={design}
        dispatch={dispatch}
        externalFile={pendingDropFile?.kind === "pdf" ? pendingDropFile.file : null}
        onExternalFileHandled={onDropFileHandled}
      />
      <UnderlaySection design={design} dispatch={dispatch} mode={mode} onOpenHomeImport={onOpenHomeImport} />
    </div>
  );
}

// Phase 2: piping mode panel — defaults for new pipe runs, the piping
// symbol palette, orthogonal snapping, and discipline layer visibility.
function PipingPanel({ state, dispatch }) {
  const { pendingPipe, pendingSymbol, orthoSnap, tool } = state;
  const set = getSymbolSet("piping");
  const symbols = set ? set.symbols : [];
  const selectClass = "mt-1 block w-full rounded bg-gray-800 px-2 py-1 text-white";

  return (
    <div>
      <h2 className="mb-2 text-sm font-semibold text-white">Piping</h2>
      <div className="mb-3 flex gap-1">
        <button
          onClick={() => dispatch({ type: "SET_TOOL", tool: "pipe" })}
          className={`flex-1 rounded px-2 py-1.5 text-xs font-semibold ${
            tool === "pipe" ? "bg-sky-600 text-white" : "bg-gray-800 text-gray-300 hover:bg-gray-700"
          }`}
        >
          Draw pipe
        </button>
        <button
          onClick={() => dispatch({ type: "SET_TOOL", tool: "piping" })}
          className={`flex-1 rounded px-2 py-1.5 text-xs font-semibold ${
            tool === "piping" ? "bg-sky-600 text-white" : "bg-gray-800 text-gray-300 hover:bg-gray-700"
          }`}
        >
          Symbols
        </button>
      </div>

      <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">Unit boundary</h3>
      <div className="mb-3 space-y-2">
        <p className="text-[11px] text-gray-500">
          {Array.isArray(state.design.unitBoundary)
            ? unitBoundaryValid(state.design)
              ? "Boundary authored — a simple polygon (firewater stationing is measured along it)."
              : "Boundary authored but INVALID — it must be a simple polygon with nonzero area."
            : "No boundary authored — hydrant stationing along the firewater loop is unavailable."}
        </p>
        <button
          onClick={() => {
            const syms = state.design.symbols || [];
            if (syms.length === 0) return;
            let minX = Infinity;
            let minY = Infinity;
            let maxX = -Infinity;
            let maxY = -Infinity;
            for (const inst of syms) {
              const sym = findSymbol(inst.domain, inst.symbolId);
              const hw = (inst.widthIn ?? sym?.widthIn ?? 24) / 2;
              const hh = (inst.depthIn ?? sym?.depthIn ?? 24) / 2;
              minX = Math.min(minX, inst.x - hw);
              maxX = Math.max(maxX, inst.x + hw);
              minY = Math.min(minY, inst.y - hh);
              maxY = Math.max(maxY, inst.y + hh);
            }
            const M = 600;
            dispatch({
              type: "SET_UNIT_BOUNDARY",
              polygon: [
                { x: minX - M, y: minY - M },
                { x: maxX + M, y: minY - M },
                { x: maxX + M, y: maxY + M },
                { x: minX - M, y: maxY + M },
              ],
            });
          }}
          className="w-full rounded bg-gray-800 px-2 py-1 text-xs text-gray-200 hover:bg-gray-700"
        >
          Set boundary around equipment (50 ft margin)
        </button>
        {Array.isArray(state.design.unitBoundary) && (
          <button
            onClick={() => dispatch({ type: "SET_UNIT_BOUNDARY", polygon: null })}
            className="w-full rounded bg-gray-800 px-2 py-1 text-xs text-gray-200 hover:bg-gray-700"
          >
            Clear boundary
          </button>
        )}
      </div>

      <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">New pipe runs</h3>
      <div className="mb-3 space-y-2">
        <label className="block text-xs text-gray-400">
          Diameter
          <select
            value={pendingPipe.diameterIn}
            onChange={(e) => dispatch({ type: "SET_PENDING_PIPE", pipe: { diameterIn: Number(e.target.value) } })}
            className={selectClass}
          >
            {PIPE_DIAMETERS_IN.map((d) => (
              <option key={d} value={d}>⌀{d}″</option>
            ))}
          </select>
        </label>
        <label className="block text-xs text-gray-400">
          Material
          <select
            value={pendingPipe.material}
            onChange={(e) => dispatch({ type: "SET_PENDING_PIPE", pipe: { material: e.target.value } })}
            className={selectClass}
          >
            {PIPE_MATERIALS.map((m) => (
              <option key={m} value={m}>{m}</option>
            ))}
          </select>
        </label>
        <label className="block text-xs text-gray-400">
          Service
          <input
            type="text"
            value={pendingPipe.service}
            onChange={(e) => dispatch({ type: "SET_PENDING_PIPE", pipe: { service: e.target.value } })}
            placeholder="e.g. Process"
            className={`${selectClass} placeholder:text-gray-600`}
          />
        </label>
        <label className="block text-xs text-gray-400">
          Layer for new objects
          <select
            value={pendingPipe.layer}
            onChange={(e) => dispatch({ type: "SET_PENDING_PIPE", pipe: { layer: e.target.value } })}
            className={selectClass}
          >
            <option value="auto">Auto (symbol default)</option>
            {PIPE_LAYERS.map((l) => (
              <option key={l} value={l}>{l}</option>
            ))}
          </select>
        </label>
        <button
          onClick={() => dispatch({ type: "TOGGLE_ORTHO_SNAP" })}
          title="Lock each new pipe vertex to horizontal/vertical from the previous one"
          className={`w-full rounded px-2 py-1.5 text-xs font-semibold ${
            orthoSnap ? "bg-sky-600 text-white" : "bg-gray-800 text-gray-300 hover:bg-gray-700"
          }`}
        >
          Ortho 90° snap {orthoSnap ? "on" : "off"}
        </button>
      </div>

      <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">Symbols</h3>
      <p className="mb-2 text-[11px] text-gray-500">Pick a symbol, then click the plan to place it.</p>
      <div className="mb-3 grid grid-cols-2 gap-1">
        {symbols.map((s) => (
          <button
            key={s.id}
            onClick={() => dispatch({ type: "SET_PENDING_SYMBOL", domain: "piping", symbolId: s.id })}
            className={`rounded border p-1.5 text-left text-xs ${
              pendingSymbol?.symbolId === s.id
                ? "border-sky-500 bg-sky-900/40 text-white"
                : "border-gray-700 bg-gray-800 text-gray-300 hover:border-gray-500"
            }`}
          >
            {s.label}
            <span className="block text-[10px] text-gray-500">
              {s.widthIn}″ × {s.depthIn}″ · {s.defaultLayer}
            </span>
          </button>
        ))}
      </div>

      <LayerToggles state={state} dispatch={dispatch} />

      <p className="mt-3 text-[11px] leading-relaxed text-gray-500">
        Pipe tool: click to add vertices, double-click or press Enter to finish,
        Esc cancels. Select a run to drag its vertices or edit its diameter,
        material, and service.
      </p>
    </div>
  );
}

// Discipline layers, Visio-style seed: toggle visibility of the piping,
// equipment, and annotation layers on the plan.
function LayerToggles({ state, dispatch }) {
  const { layerVisibility } = state;
  return (
    <div className="mb-4">
      <h2 className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">Layers</h2>
      <div className="flex gap-1">
        {PIPE_LAYERS.map((layer) => {
          const visible = layerVisibility[layer] !== false;
          return (
            <button
              key={layer}
              onClick={() => dispatch({ type: "TOGGLE_LAYER", layer })}
              title={visible ? `Hide the ${layer} layer` : `Show the ${layer} layer`}
              className={`flex-1 rounded px-1 py-1 text-[11px] font-semibold capitalize ${
                visible ? "bg-sky-600 text-white" : "bg-gray-800 text-gray-500 hover:bg-gray-700"
              }`}
            >
              {layer}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// Background underlay: import a PNG/JPG/WebP/GIF/TIFF/BMP plot plan as a trace-over image,
// with opacity, lock, scale calibration, and removal. Stored in the design
// document as a data URL (Phase 1); a Supabase Storage migration is the
// follow-up if images get large.
/** Printable paper sheets: add/select/print/delete sheet frames. */
function SheetsSection({ design, dispatch, selection, onPrint, onZoomToSheet }) {
  const sheets = design.sheets || [];
  const [sizeId, setSizeId] = useState("letter");
  const [orientation, setOrientation] = useState("portrait");
  return (
    <div className="mb-4">
      <h2 className="mb-2 text-sm font-semibold text-white">Paper sheets</h2>
      <p className="mb-2 text-[11px] text-gray-500">
        WYSIWYG print area. Frames snap to the grid — drag the dashed frame to
        reposition it, or zoom to a sheet to draw inside its border.
      </p>
      <div className="mb-2 flex gap-2">
        <select
          value={sizeId}
          onChange={(e) => setSizeId(e.target.value)}
          className="min-w-0 flex-1 rounded bg-gray-800 px-2 py-1 text-xs text-white"
          aria-label="Sheet size"
        >
          {SHEET_CATALOG.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label} {s.widthIn}″ × {s.heightIn}″
            </option>
          ))}
        </select>
        <div className="flex shrink-0 overflow-hidden rounded border border-gray-700">
          {SHEET_ORIENTATIONS.map((o) => (
            <button
              key={o}
              onClick={() => setOrientation(o)}
              className={`px-2 py-1 text-xs capitalize ${
                orientation === o ? "bg-emerald-600 text-white" : "bg-gray-800 text-gray-300 hover:bg-gray-700"
              }`}
            >
              {o}
            </button>
          ))}
        </div>
      </div>
      <button
        onClick={() => dispatch({ type: "ADD_SHEET", sizeId, orientation })}
        className="mb-2 flex w-full items-center justify-center gap-1 rounded bg-gray-800 px-3 py-1.5 text-xs font-semibold text-white hover:bg-gray-700"
      >
        <SquareDashed size={14} /> Add sheet
      </button>
      {sheets.length === 0 ? (
        <p className="text-[11px] text-gray-600">No sheets yet — add one to print this design.</p>
      ) : (
        <ul className="space-y-1">
          {sheets.map((s) => {
            const active = selection?.kind === "sheet" && selection?.id === s.id;
            return (
              <li
                key={s.id}
                className={`rounded border ${
                  active ? "border-cyan-500 bg-cyan-900/30" : "border-gray-700 bg-gray-800"
                }`}
              >
                <div className="flex items-center gap-1 px-2 py-1">
                <button
                  onClick={() => dispatch({ type: "SELECT", selection: { kind: "sheet", id: s.id } })}
                  className="min-w-0 flex-1 truncate text-left text-xs text-gray-200"
                  title={`${sheetSizeLabel(s.sizeId, s.orientation)} · ${fitScaleLabel(s.fitScale)}`}
                >
                  {sheetSizeLabel(s.sizeId, s.orientation)}
                  <span className="block text-[10px] text-gray-500">{fitScaleLabel(s.fitScale)}</span>
                </button>
                <button
                  onClick={() => onPrint(s.id)}
                  title="Print this sheet"
                  className="rounded p-1 text-gray-400 hover:bg-gray-700 hover:text-white"
                >
                  <Printer size={13} />
                </button>
                <button
                  onClick={() => onZoomToSheet(s)}
                  title="Zoom to sheet"
                  className="rounded p-1 text-gray-400 hover:bg-gray-700 hover:text-white"
                >
                  <ZoomIn size={13} />
                </button>
                <button
                  onClick={() =>
                    dispatch({
                      type: "UPDATE_SHEET_FORMAT",
                      sheetId: s.id,
                      orientation: s.orientation === "portrait" ? "landscape" : "portrait",
                    })
                  }
                  title="Rotate orientation"
                  className="rounded p-1 text-gray-400 hover:bg-gray-700 hover:text-white"
                >
                  <RotateCw size={13} />
                </button>
                <button
                  onClick={() => dispatch({ type: "DELETE_SHEET", sheetId: s.id })}
                  title="Delete sheet"
                  className="rounded p-1 text-gray-400 hover:bg-red-900 hover:text-red-200"
                >
                  <Trash2 size={13} />
                </button>
                </div>
                {active && (
                  <SheetHeaderFooterEditor
                    design={design}
                    sheet={s}
                    onPatch={(patch) => dispatch({ type: "UPDATE_SHEET", sheetId: s.id, patch })}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

// Per-sheet header/footer editor: title, subtitle, optional PNG logo, and
// left/center/right footer labels. Collapsible inside the selected sheet row.
// Label edits commit on blur (one undo step per edit); the logo is picked
// from a local PNG file, validated before it ever reaches the document.
function SheetHeaderFooterEditor({ design, sheet, onPatch }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState(null);
  const [draft, setDraft] = useState(null); // { kind, field, value } while typing
  const fileRef = useRef(null);
  const header = sheetHeaderOf(sheet);
  const footer = sheetFooterOf(sheet);

  // Validate against the domain rules without persisting: reducer errors
  // surface during render, so check first and only dispatch valid patches.
  const applyPatch = (patch) => {
    try {
      patchSheet(design, sheet.id, patch);
    } catch (e) {
      setError(e.message);
      return;
    }
    setError(null);
    onPatch(patch);
  };

  const storedValue = (kind, field) => (kind === "header" ? header[field] : footer[field]);
  const fieldValue = (kind, field) =>
    draft && draft.kind === kind && draft.field === field
      ? draft.value
      : storedValue(kind, field);

  const commitField = (kind, field) => {
    if (!draft || draft.kind !== kind || draft.field !== field) return;
    setDraft(null);
    if (draft.value === storedValue(kind, field)) return;
    applyPatch({ [kind]: { [field]: draft.value } });
  };

  const fieldProps = (kind, field) => ({
    value: fieldValue(kind, field),
    onChange: (e) => setDraft({ kind, field, value: e.target.value }),
    onBlur: () => commitField(kind, field),
    onKeyDown: (e) => {
      if (e.key === "Enter") e.currentTarget.blur();
    },
  });

  const inputClass =
    "w-full rounded bg-gray-900 px-2 py-1 text-xs text-white placeholder-gray-600 outline-none focus:ring-1 focus:ring-cyan-600";

  const onLogoFile = (e) => {
    const file = e.target.files?.[0];
    e.target.value = ""; // allow re-picking the same file
    if (!file) return;
    if (file.type !== "image/png") {
      setError("Logo must be a PNG file.");
      return;
    }
    if (file.size > SHEET_LOGO_MAX_BYTES) {
      setError("Logo must be under 1.5 MB \u2014 pick a smaller PNG.");
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => setError("Couldn\u2019t read that PNG file.");
    reader.onload = () => applyPatch({ header: { logo: reader.result } });
    reader.readAsDataURL(file);
  };

  return (
    <div className="border-t border-gray-700 px-2 py-1.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-1 text-[11px] font-semibold text-gray-300 hover:text-white"
      >
        <Type size={12} />
        Header &amp; footer
        <span className="text-gray-500">{open ? "\u25be" : "\u25b8"}</span>
      </button>
      {open && (
        <div className="mt-1.5 space-y-1.5">
          {error && (
            <p role="alert" className="text-[11px] text-red-400">
              {error}
            </p>
          )}
          <label className="block text-[11px] text-gray-400">
            Header title
            <input
              className={inputClass}
              placeholder="e.g. Site Plan"
              maxLength={200}
              {...fieldProps("header", "title")}
            />
          </label>
          <label className="block text-[11px] text-gray-400">
            Header subtitle
            <input
              className={inputClass}
              placeholder="e.g. 123 Main St \u2014 Lot 4"
              maxLength={200}
              {...fieldProps("header", "subtitle")}
            />
          </label>
          <div>
            <div className="mb-1 text-[11px] text-gray-400">Header logo (PNG)</div>
            {header.logo ? (
              <div className="flex items-center gap-2">
                {/* eslint-disable-next-line @next/next/no-img-element -- data-URL logo cannot use the Next image optimizer */}
                <img
                  src={header.logo}
                  alt="Sheet logo"
                  className="h-8 max-w-[120px] rounded bg-white object-contain px-1"
                />
                <button
                  type="button"
                  onClick={() => applyPatch({ header: { logo: null } })}
                  className="rounded bg-gray-800 px-2 py-1 text-[11px] text-gray-300 hover:bg-gray-700 hover:text-white"
                >
                  Remove logo
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className="rounded bg-gray-800 px-2 py-1 text-[11px] text-gray-300 hover:bg-gray-700 hover:text-white"
              >
                Choose PNG\u2026
              </button>
            )}
            <input
              ref={fileRef}
              type="file"
              accept="image/png"
              className="hidden"
              aria-label="Upload PNG logo"
              onChange={onLogoFile}
            />
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            {["left", "center", "right"].map((col) => (
              <label key={col} className="block text-[11px] capitalize text-gray-400">
                Footer {col}
                <input
                  className={inputClass}
                  placeholder={col === "left" ? "Drawn by" : col === "center" ? "Page" : "Date"}
                  maxLength={200}
                  {...fieldProps("footer", col)}
                />
              </label>
            ))}
          </div>
          <p className="text-[10px] leading-relaxed text-gray-600">
            Header and footer print in the sheet margins. Empty fields keep the
            standard strips.
          </p>
        </div>
      )}
    </div>
  );
}


// Background underlay: import a PNG/JPG/WebP/GIF/TIFF/BMP plot plan as a trace-over image,
// with opacity, lock, scale calibration, and removal. Stored in the design
// document. H1/G5 home-mode additions (industrial rendering untouched):
// home imports commit LOCKED by default, and home controls add show/hide,
// an explicit print-inclusion toggle, and quarter-turn rotation. The
// imported plan stays reference artwork in every mode: it never becomes
// editable walls/rooms and nothing is computed from it.
function UnderlaySection({ design, dispatch, mode = "home", onOpenHomeImport = null }) {
  const u = design.underlay;  const [importError, setImportError] = useState(null);
  const isHome = mode === "home";

  const onFile = async (file) => {
    setImportError(null);
    if (!file) return;
    if (isActiveContentFile(file)) {
      setImportError(ACTIVE_CONTENT_REFUSAL);
      return;
    }
    if (!file.type.startsWith("image/")) {
      setImportError("Please choose an image file (PNG, JPG, WebP, GIF, TIFF, or BMP).");
      return;
    }
    try {
      // The single underlay import path: every format decodes to a PNG data
      // URL + pixel dimensions (TIFF via UTIF, the rest natively).
      const decoded = await decodeUnderlayFile(file);
      dispatch({
        type: "SET_UNDERLAY",
        // H1/G5: a home import starts locked; the industrial default
        // (unlocked, draggable at once) is unchanged.
        underlay: isHome ? { name: file.name, ...decoded, locked: true } : { name: file.name, ...decoded },
      });
    } catch (err) {
      setImportError(err?.message || "Could not read that image.");
    }
  };

  const rotation = u ? underlayRotationDeg(u) : 0;

  return (
    <div className="mt-4 border-t border-gray-800 pt-3">
      <h2 className="mb-2 text-sm font-semibold text-white">Background underlay</h2>
      {isHome && (
        <p className="mb-2 text-[11px] leading-relaxed text-gray-500">
          Reference artwork only — a plan imported here stays a picture. It never becomes editable
          FORGE walls or rooms, and no area or dimension is computed from it.
        </p>
      )}
      {!u ? (
        <div>
          {isHome && onOpenHomeImport ? (
            <button
              onClick={onOpenHomeImport}
              className="inline-flex items-center gap-2 rounded bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-600"
            >
              <ImagePlus size={14} />
              Import existing plan
            </button>
          ) : (
            <label className="inline-flex cursor-pointer items-center gap-2 rounded bg-gray-800 px-3 py-1.5 text-xs text-white hover:bg-gray-700">
              <Upload size={14} />
              Import background
              <input
                type="file"
                accept={UNDERLAY_ACCEPT}
                className="hidden"
                onChange={(e) => onFile(e.target.files?.[0])}
              />
            </label>
          )}
          <p className="mt-1 text-[11px] text-gray-500">
            {UNDERLAY_ACCEPT_LABEL} plot plan to trace over (screen-capture exports included).
            Calibrate its scale after importing.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          <p className="truncate text-xs text-gray-300" title={u.name}>{u.name}</p>
          <p className="text-[11px] text-gray-500">
            {u.widthPx} × {u.heightPx} px · {feetInchesLabel(u.widthPx / u.pxPerIn)} wide on the plan
            {rotation !== 0 && ` · rotated ${rotation}°`}
            {u.visible === false && " · hidden"}
            {u.printInclude === false && " · excluded from print"}
          </p>
          <label className="block text-xs text-gray-400">
            Opacity
            <input
              type="range"
              min={isHome ? 0 : 10}
              max={100}
              value={Math.round(u.opacity * 100)}
              onChange={(e) => dispatch({ type: "UPDATE_UNDERLAY", patch: { opacity: Number(e.target.value) / 100 } })}
              className="mt-1 block w-full"
            />
          </label>
          <div className="flex flex-wrap gap-1">
            <button
              onClick={() => dispatch({ type: "UPDATE_UNDERLAY", patch: { locked: !u.locked } })}
              title={u.locked ? "Unlock to drag the image into position" : "Lock the image in place"}
              className="inline-flex items-center gap-1 rounded bg-gray-800 px-2 py-1 text-xs text-white hover:bg-gray-700"
            >
              {u.locked ? <Lock size={14} /> : <LockOpen size={14} />}
              {u.locked ? "Locked" : "Unlocked"}
            </button>
            {isHome && (
              <button
                onClick={() => dispatch({ type: "UPDATE_UNDERLAY", patch: { visible: u.visible === false } })}
                title={u.visible === false ? "Show the reference image again" : "Hide the reference image (it is not deleted)"}
                className="inline-flex items-center gap-1 rounded bg-gray-800 px-2 py-1 text-xs text-white hover:bg-gray-700"
              >
                {u.visible === false ? "Show" : "Hide"}
              </button>
            )}
            {isHome && (
              <button
                onClick={() => dispatch({ type: "UPDATE_UNDERLAY", patch: { printInclude: u.printInclude === false } })}
                title="Whether this reference image appears on printed sheets"
                className="inline-flex items-center gap-1 rounded bg-gray-800 px-2 py-1 text-xs text-white hover:bg-gray-700"
              >
                {u.printInclude === false ? "Print: off" : "Print: on"}
              </button>
            )}
            <button
              onClick={() => dispatch({ type: "SET_TOOL", tool: "calibrate" })}
              className="inline-flex items-center gap-1 rounded bg-gray-800 px-2 py-1 text-xs text-white hover:bg-gray-700"
            >
              <Ruler size={14} />
              Calibrate scale
            </button>
            <button
              onClick={() => dispatch({ type: "REMOVE_UNDERLAY" })}
              className="inline-flex items-center gap-1 rounded bg-gray-800 px-2 py-1 text-xs text-red-300 hover:bg-gray-700"
            >
              <Trash2 size={14} />
              Remove
            </button>
          </div>
          {isHome && (
            <div className="flex items-center gap-1">
              <span className="text-[11px] text-gray-500">Rotate:</span>
              {[0, 90, 180, 270].map((deg) => (
                <button
                  key={deg}
                  onClick={() => dispatch({ type: "UPDATE_UNDERLAY", patch: { rotationDeg: deg } })}
                  title={`Rotate the reference image ${deg}° (quarter turns only; the image rotates about its center)`}
                  className={`rounded px-2 py-1 text-[11px] ${rotation === deg ? "bg-emerald-700 text-white" : "bg-gray-800 text-gray-300 hover:bg-gray-700"}`}
                >
                  {deg}°
                </button>
              ))}
            </div>
          )}
          {!u.locked && (
            <p className="text-[11px] text-gray-500">Tip: drag the image on the plan to position it, then lock it.</p>
          )}
          {isHome && u.visible === false && (
            <p className="text-[11px] text-gray-500">Hidden: the image shows on neither the canvas nor the print preview. It is not deleted — press Show to bring it back.</p>
          )}
        </div>
      )}
      {importError && <p className="mt-1 text-xs text-red-400">{importError}</p>}
    </div>
  );
}

// Visio import: staged .vsdx import — choose file → (page picker) →
// prepare → preview → explicit commit. Everything runs locally in the
// browser; nothing is uploaded.
const VSDX_PHASE_LABELS = {
  opening: "Opening drawing",
  "reading-pages": "Reading pages",
  "resolving-shapes": "Resolving shapes",
  "converting-geometry": "Converting geometry",
  classifying: "Classifying shapes",
  preparing: "Preparing import",
};

function summarizeVsdxImport(prepared) {
  const c = prepared.counts;
  const semantic = c.mapped - c.annotationShapes;
  return `Imported ${prepared.shapeCount} shapes from page '${prepared.page.name}': ${semantic} mapped, ${c.annotationShapes} as annotations, ${c.skipped} skipped.`;
}

// HOME DESIGNER slice 2: level switcher tab bar + delete-confirm state
// machine. Extracted as exported pieces so the two-click delete contract is
// unit-testable without mounting the whole screen.
//
// HOME DESIGNER slice 3: construction intelligence. A read-only measurements
// readout derived purely from Room Designer geometry (never pixels, never
// invented prices). The edited (possibly unsaved) design is swapped into the
// current level so the numbers reflect what is on screen. A damaged project
// renders a status line, never a crash. Defaulted construction parameters
// are surfaced as an assumptions line — never presented as measured.

function buildMeasurementView(project, design) {
  if (project) {
    const measured = measureHomeProject(projectWithEditedDesign(project, design));
    if (!measured.ok) return { error: measured.error };
    return {
      units: measured.units,
      totals: measured.totals,
      levels: measured.levels,
      levelCount: measured.levelCount,
      multi: true,
    };
  }
  if (design) {
    const level = measureLevelDesign(design);
    if (!level) return { error: "The current design could not be measured." };
    return { units: "in", totals: level, levels: null, levelCount: 1, multi: false };
  }
  return null;
}

export function MeasurementsSection({ project, design }) {
  const view = buildMeasurementView(project, design);
  if (!view) return null;
  if (view.error) {
    return (
      <div className="mb-4">
        <h2 className="mb-2 text-sm font-semibold text-white">Measurements</h2>
        <p className="rounded bg-red-900/40 px-2 py-1 text-xs text-red-200">
          Measurements unavailable: {view.error}
        </p>
      </div>
    );
  }
  const t = view.totals;
  const units = view.units;
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  return (
    <div className="mb-4">
      <h2 className="mb-2 text-sm font-semibold text-white">
        Measurements{view.multi ? ` · ${view.levelCount} levels` : ""}
      </h2>
      <dl className="mb-2 space-y-1 text-xs text-gray-300">
        <div className="flex justify-between"><dt>Floor area (gross)</dt><dd>{formatArea(t.grossRoomAreaSqFt, units)}</dd></div>
        <div className="flex justify-between"><dt>Floor area (net)</dt><dd>{formatArea(t.netRoomAreaSqFt, units)}</dd></div>
        <div className="flex justify-between"><dt>Wall length</dt><dd>{formatLength(t.totalWallLengthIn, units)}</dd></div>
        <div className="flex justify-between"><dt>Wall length (net of openings)</dt><dd>{formatLength(t.netWallLengthIn, units)}</dd></div>
        <div className="flex justify-between"><dt>Wall surface (one face)</dt><dd>{formatArea(t.wallSurfaceAreaSqFt, units)}</dd></div>
        <div className="flex justify-between"><dt>Openings</dt><dd>{plural(t.doorCount, "door")} / {plural(t.windowCount, "window")}</dd></div>
      </dl>
      {view.multi &&
        view.levels.map((level) => (
          <div key={level.id} className="flex justify-between py-0.5 text-xs text-gray-400">
            <span className="truncate pr-2">{level.name}</span>
            <span className="whitespace-nowrap">
              {formatArea(level.grossRoomAreaSqFt, units)} · {formatLength(level.totalWallLengthIn, units)}
            </span>
          </div>
        ))}
      <p className="mt-1 text-[11px] leading-relaxed text-gray-500">
        From plan geometry; net floor area subtracts wall footprints (a planning
        number, not a survey). Quantities only — no pricing.
      </p>
      {t.assumptions && t.assumptions.length > 0 && (
        <p className="mt-1 text-[11px] leading-relaxed text-amber-200/70">
          Assumptions: {t.assumptions.join("; ")}.
        </p>
      )}
    </div>
  );
}

// HOME DESIGNER slice 4: remodel estimating. One row per assembly — live
// geometry quantity, a unit-cost $ input, and the extended cost. Costs are
// user-entered only and stored as integer cents in the project envelope;
// nothing here invents prices. Unit-cost edits are project-metadata ops and
// are NOT undoable (same documented rule as level management in slice 2).
// The proposal prints the live on-screen estimate; when the project is dirty
// the print button first shows the unsaved-changes warning (print current /
// save and print / cancel) — printing is never blocked, the state is just
// made visible.

function estimateQuantityLabel(item, units) {
  if (item.unit === "each") return String(item.quantity);
  if (item.unit === "linft") return formatLength(item.quantity * 12, units);
  return formatArea(item.quantity, units);
}

function AssemblyCostRow({ item, units, onCommit }) {
  const inputRef = useRef(null);
  const [error, setError] = useState(null);
  const committed =
    item.unitCostCents === null ? "" : (item.unitCostCents / 100).toFixed(2);
  const commit = () => {
    const el = inputRef.current;
    if (!el) return;
    const parsed = parseUnitCostInput(el.value);
    if (parsed.invalid) {
      // Invalid input is never committed — revert to the stored value.
      setError("Enter a non-negative cost, or clear the field.");
      el.value = committed;
      return;
    }
    setError(null);
    onCommit(item.assemblyId, parsed.clear ? null : parsed.cents);
  };
  return (
    <div className="py-1">
      <div className="flex items-center gap-2 text-xs">
        <span className="min-w-0 flex-1 truncate text-gray-200" title={item.name}>
          {item.name}
        </span>
        <span className="w-24 shrink-0 text-right text-gray-400">
          {estimateQuantityLabel(item, units)}
        </span>
        <span className="flex w-24 shrink-0 items-center gap-1">
          <span className="text-gray-500">$</span>
          <input
            key={`${item.assemblyId}:${item.unitCostCents === null ? "pending" : item.unitCostCents}`}
            ref={inputRef}
            defaultValue={committed}
            inputMode="decimal"
            aria-label={`Unit cost for ${item.name} (${unitCostLabel(item.unit)})`}
            placeholder="0.00"
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
            className="w-full rounded bg-gray-800 px-1.5 py-0.5 text-right text-white placeholder:text-gray-600"
          />
        </span>
        <span className="w-20 shrink-0 text-right text-gray-200">
          {item.extendedCents === null ? (
            <span className="text-gray-600">—</span>
          ) : (
            formatUSD(item.extendedCents)
          )}
        </span>
      </div>
      <div className="text-[10px] text-gray-600">{unitCostLabel(item.unit)}</div>
      {error && <p className="text-[11px] text-red-300">{error}</p>}
    </div>
  );
}

export function EstimateSection({
  project,
  design,
  dirty,
  onSetUnitCost,
  onPrintProposal,
  onSaveAndPrint,
}) {
  const [showDirtyWarning, setShowDirtyWarning] = useState(false);
  if (!project) return null;
  const estimate = estimateProject(projectWithEditedDesign(project, design));
  if (!estimate.ok) {
    return (
      <div className="mb-4">
        <h2 className="mb-2 text-sm font-semibold text-white">Estimate</h2>
        <p className="rounded bg-red-900/40 px-2 py-1 text-xs text-red-200">
          Estimate unavailable: {estimate.error}
        </p>
      </div>
    );
  }
  const requestPrint = () => {
    if (dirty) {
      setShowDirtyWarning(true);
      return;
    }
    onPrintProposal(estimate);
  };
  return (
    <div className="mb-4">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-sm font-semibold text-white">Estimate</h2>
        <button
          onClick={requestPrint}
          className="rounded bg-blue-600 px-2 py-1 text-xs font-semibold text-white hover:bg-blue-500"
        >
          Print proposal
        </button>
      </div>
      {estimate.pricedCount === 0 ? (
        <p className="rounded bg-gray-800/60 px-2 py-2 text-xs leading-relaxed text-gray-400">
          Enter your unit costs to price this estimate. Nothing here is priced
          until you type a cost — no placeholder prices.
        </p>
      ) : (
        <p className="mb-1 text-[11px] text-gray-500">
          {estimate.pendingCount} of {estimate.items.length} items to be priced
        </p>
      )}
      <div className="divide-y divide-gray-800">
        {estimate.items.map((item) => (
          <AssemblyCostRow
            key={item.assemblyId}
            item={item}
            units={estimate.units}
            onCommit={onSetUnitCost}
          />
        ))}
      </div>
      {estimate.pricedCount > 0 && (
        <div className="flex justify-between border-t border-gray-700 pt-1 text-xs font-semibold text-white">
          <span>Subtotal</span>
          <span>{formatUSD(estimate.subtotalCents)}</span>
        </div>
      )}
      <p className="mt-1 text-[11px] leading-relaxed text-gray-500">
        From plan geometry; costs are yours — quantities update live as the
        plan changes.
      </p>
      {estimate.assumptions && estimate.assumptions.length > 0 && (
        <p className="mt-1 text-[11px] leading-relaxed text-amber-200/70">
          Assumptions: {estimate.assumptions.join("; ")}.
        </p>
      )}
      {showDirtyWarning && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          role="alertdialog"
          aria-label="Unsaved changes"
        >
          <div className="w-full max-w-sm rounded-lg bg-gray-800 p-4 shadow-xl">
            <h3 className="mb-2 text-sm font-semibold text-white">Unsaved changes</h3>
            <p className="mb-4 text-xs leading-relaxed text-gray-300">
              This proposal uses current unsaved changes. Save first if you want
              the proposal tied to the saved project.
            </p>
            <div className="flex flex-col gap-2">
              <button
                onClick={() => {
                  setShowDirtyWarning(false);
                  onPrintProposal(estimate);
                }}
                className="rounded bg-blue-600 px-3 py-2 text-sm font-semibold text-white hover:bg-blue-500"
              >
                Print current version
              </button>
              <button
                onClick={() => {
                  setShowDirtyWarning(false);
                  onSaveAndPrint();
                }}
                className="rounded bg-emerald-600 px-3 py-2 text-sm font-semibold text-white hover:bg-emerald-500"
              >
                Save and print
              </button>
              <button
                onClick={() => setShowDirtyWarning(false)}
                className="rounded bg-gray-700 px-3 py-2 text-sm text-gray-200 hover:bg-gray-600"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// HOME DESIGNER slice 5: read-only orthographic elevations of the plan
// geometry. The viewer builds the elevation from the on-screen design
// (projectWithEditedDesign, like Measurements and Estimate) and renders it
// as SVG; printing goes through the shared ElevationPrintOverlay flow. The
// viewer is deliberately named "Elevations" — true cut-through sections are
// a later slice, and the UI should not imply a capability that does not
// exist yet.
export function ElevationSection({
  project,
  design,
  dirty,
  onPrintElevation,
  onSaveAndPrintElevation,
}) {
  const [direction, setDirection] = useState("N");
  const [scope, setScope] = useState("level");
  const [showDirtyWarning, setShowDirtyWarning] = useState(false);
  if (!project) return null;
  const build = scope === "stacked" ? buildStackedElevation : buildElevation;
  const elevation = build(projectWithEditedDesign(project, design), {
    direction,
  });
  if (!elevation.ok) {
    return (
      <div className="mb-4">
        <h2 className="mb-2 text-sm font-semibold text-white">Elevations</h2>
        <p className="rounded bg-red-900/40 px-2 py-1 text-xs text-red-200">
          Elevation unavailable: {elevation.error}
        </p>
      </div>
    );
  }
  const requestPrint = () => {
    if (dirty) {
      setShowDirtyWarning(true);
      return;
    }
    onPrintElevation(elevation);
  };
  const wallCount = elevation.levels.reduce((n, l) => n + l.wallCount, 0);
  const multiLevel = project.levels && project.levels.length > 1;
  return (
    <div className="mb-4">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-sm font-semibold text-white">Elevations</h2>
        <button
          onClick={requestPrint}
          className="rounded bg-blue-600 px-2 py-1 text-xs font-semibold text-white hover:bg-blue-500"
        >
          Print elevation
        </button>
      </div>
      <p className="mb-2 text-[11px] text-gray-500">
        Read-only orthographic views from plan geometry. Sections (coming
        later).
      </p>
      <div className="mb-2 flex flex-wrap gap-1" role="group" aria-label="Elevation direction">
        {ELEVATION_DIRECTIONS.map((d) => (
          <button
            key={d}
            onClick={() => setDirection(d)}
            aria-pressed={direction === d}
            className={`rounded px-2 py-1 text-xs font-semibold ${
              direction === d
                ? "bg-emerald-700 text-white"
                : "bg-gray-800 text-gray-300 hover:bg-gray-700"
            }`}
          >
            {d}
          </button>
        ))}
        {multiLevel && (
          <>
            <span className="mx-1 self-center text-[11px] text-gray-600">·</span>
            <button
              onClick={() => setScope("level")}
              aria-pressed={scope === "level"}
              className={`rounded px-2 py-1 text-xs font-semibold ${
                scope === "level"
                  ? "bg-emerald-700 text-white"
                  : "bg-gray-800 text-gray-300 hover:bg-gray-700"
              }`}
            >
              Current level
            </button>
            <button
              onClick={() => setScope("stacked")}
              aria-pressed={scope === "stacked"}
              className={`rounded px-2 py-1 text-xs font-semibold ${
                scope === "stacked"
                  ? "bg-emerald-700 text-white"
                  : "bg-gray-800 text-gray-300 hover:bg-gray-700"
              }`}
            >
              All levels stacked
            </button>
          </>
        )}
      </div>
      {wallCount === 0 ? (
        <p className="rounded bg-gray-800/60 px-2 py-2 text-xs leading-relaxed text-gray-400">
          Draw walls on the plan to see an elevation.
        </p>
      ) : (
        <div className="rounded bg-gray-950/60 px-1 py-2">
          <ElevationSvg elevation={elevation} dark={true} id="panel" />
        </div>
      )}
      {elevation.assumptions && elevation.assumptions.length > 0 && (
        <p className="mt-1 text-[11px] leading-relaxed text-amber-200/70">
          <span className="rounded bg-amber-900/50 px-1 py-0.5 font-semibold text-amber-200">
            Partial view
          </span>{" "}
          Assumptions: {elevation.assumptions.join("; ")}.
        </p>
      )}
      {showDirtyWarning && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          role="alertdialog"
          aria-label="Unsaved changes"
        >
          <div className="w-full max-w-sm rounded-lg bg-gray-800 p-4 shadow-xl">
            <h3 className="mb-2 text-sm font-semibold text-white">Unsaved changes</h3>
            <p className="mb-4 text-xs leading-relaxed text-gray-300">
              This elevation sheet uses current unsaved changes. Save first if
              you want the sheet tied to the saved project.
            </p>
            <div className="flex flex-col gap-2">
              <button
                onClick={() => {
                  setShowDirtyWarning(false);
                  onPrintElevation(elevation);
                }}
                className="rounded bg-blue-600 px-3 py-2 text-sm font-semibold text-white hover:bg-blue-500"
              >
                Print current version
              </button>
              <button
                onClick={() => {
                  setShowDirtyWarning(false);
                  onSaveAndPrintElevation(direction, scope);
                }}
                className="rounded bg-emerald-600 px-3 py-2 text-sm text-gray-200 hover:bg-gray-600"
              >
                Save and print
              </button>
              <button
                onClick={() => setShowDirtyWarning(false)}
                className="rounded bg-gray-700 px-3 py-2 text-sm text-gray-200 hover:bg-gray-600"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// Delete contract (enforced by levelDeleteClick, rendered by LevelTabBar):
// - The first click on a level's × only ARMS that level (shows "Sure?").
//   Nothing is deleted.
// - Only a second click on the SAME armed level deletes it.
// - Clicking × on a different level re-arms that level instead — the armed
//   level can never be deleted by clicking elsewhere.
// - The × is hidden entirely when one level remains (last level can't go).
//
// Level management (add/rename/delete) are project-metadata operations,
// not canvas edits — they bypass the undo history (see the TOUCH reducer)
// and are intentionally NOT undoable. The "Levels" label tooltip says so.

/**
 * Pure two-click delete state machine.
 * @returns {{ armed: string } | { delete: string }}
 */
export function levelDeleteClick(confirmDeleteLevelId, levelId) {
  return confirmDeleteLevelId === levelId
    ? { delete: levelId }
    : { armed: levelId };
}

export function LevelTabBar({
  project,
  renamingLevelId,
  confirmDeleteLevelId,
  onSwitchLevel,
  onAddLevel,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onDeleteLevel,
}) {
  return (
    <div className="flex items-center gap-1 border-b border-gray-800 bg-gray-900 px-4 py-1.5" role="tablist" aria-label="Levels">
      <span
        className="mr-1 select-none text-[11px] font-semibold uppercase tracking-wide text-gray-500"
        title="Level management (add / rename / delete) is project metadata and is not undoable"
      >
        Levels
      </span>
      {project.levels.map((level) => {
        const active = level.id === project.currentLevelId;
        const renaming = renamingLevelId === level.id;
        const armed = confirmDeleteLevelId === level.id;
        return (
          <div
            key={level.id}
            role="tab"
            aria-selected={active}
            className={`flex items-center rounded ${
              active ? "bg-emerald-700" : "bg-gray-800 hover:bg-gray-700"
            }`}
          >
            {renaming ? (
              <input
                autoFocus
                defaultValue={level.name}
                aria-label="Level name"
                className="w-28 rounded bg-gray-950 px-2 py-1 text-sm text-white outline-none"
                onKeyDown={(e) => {
                  if (e.key === "Enter") onCommitRename(level.id, e.target.value);
                  else if (e.key === "Escape") onCancelRename();
                }}
                onBlur={(e) => onCommitRename(level.id, e.target.value)}
              />
            ) : (
              <button
                onClick={() => onSwitchLevel(level.id)}
                onDoubleClick={() => onStartRename(level.id)}
                title="Switch level · double-click to rename"
                className={`px-3 py-1 text-sm font-medium ${
                  active ? "text-white" : "text-gray-300"
                }`}
              >
                {level.name}
              </button>
            )}
            {!renaming && project.levels.length > 1 && (
              <button
                onClick={() => onDeleteLevel(level.id)}
                title={armed ? "Click again to delete this level" : "Delete level"}
                aria-label={armed ? `Confirm delete ${level.name}` : `Delete ${level.name}`}
                className={`mr-1 rounded px-1.5 py-0.5 text-xs font-semibold ${
                  armed
                    ? "bg-red-600 text-white"
                    : "text-gray-500 hover:bg-gray-700 hover:text-red-300"
                }`}
              >
                {armed ? "Sure?" : <X size={12} />}
              </button>
            )}
          </div>
        );
      })}
      <button
        onClick={onAddLevel}
        title="Add a level"
        className="flex items-center gap-1 rounded bg-gray-800 px-2 py-1 text-sm text-gray-300 hover:bg-gray-700"
      >
        <Plus size={14} /> Add level
      </button>
    </div>
  );
}

export function VsdxImportSection({ dispatch, externalFile = null, onExternalFileHandled = null }) {
  const [stage, setStage] = useState("idle");
  const [file, setFile] = useState(null);
  const [pages, setPages] = useState([]);
  const [phase, setPhase] = useState(null);
  const [prepared, setPrepared] = useState(null);
  const [error, setError] = useState(null);
  const [lastReport, setLastReport] = useState(null);
  const [lastIssues, setLastIssues] = useState([]);

  const reset = () => {
    setStage("idle");
    setFile(null);
    setPages([]);
    setPrepared(null);
    setError(null);
    setPhase(null);
  };

  const fail = (err) => {
    setError(err?.message || "Could not import that file.");
    setStage("error");
  };

  const runPrepare = async (f, pageIndex) => {
    setStage("preparing");
    setPhase(null);
    try {
      const { prepareVsdxImport } = await import("@/domains/roomDesigner/importers/vsdx/visioImporter");
      const result = await prepareVsdxImport(f, { pageIndex, onPhase: setPhase });
      setPrepared(result);
      setStage("preview");
    } catch (err) {
      fail(err);
    }
  };

  const onFile = async (f) => {
    setError(null);
    setLastReport(null);
    if (!f) return;
    if (!/\.vsdx$/i.test(f.name || "")) {
      setError("Only .vsdx files are supported — not the legacy binary .vsd format.");
      setStage("error");
      return;
    }
    setFile(f);
    setStage("reading");
    try {
      const { listVsdxPages } = await import("@/domains/roomDesigner/importers/vsdx/visioImporter");
      const list = await listVsdxPages(f);
      if (list.length <= 1) {
        await runPrepare(f, 0);
      } else {
        setPages(list);
        setStage("pages");
      }
    } catch (err) {
      fail(err);
    }
  };

  // Canvas-drop wiring: see PdfImportPanel's identical effect for why
  // externalFile/onExternalFileHandled aren't in the dep array.
  useEffect(() => {
    if (!externalFile) return;
    // Deferred a tick: onFile's own setState calls must not run synchronously
    // inside this effect's body (react-hooks/set-state-in-effect).
    queueMicrotask(() => {
      void onFile(externalFile);
      onExternalFileHandled?.();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalFile]);

  const commit = () => {
    setStage("committing");
    try {
      dispatch({ type: "IMPORT_VSDX_RESULT", importResult: prepared });
      setLastReport(summarizeVsdxImport(prepared));
      setLastIssues(prepared.issues || []);
      setPrepared(null);
      setStage("done");
    } catch (err) {
      fail(err);
    }
  };

  const recordCounts = (r) =>
    [
      ["Walls", r.walls.length],
      ["Rooms", r.rooms.length],
      ["Openings", r.openings.length],
      ["Pipes", r.pipes.length],
      ["Symbols", r.symbols.length],
      ["Furniture", r.furniture.length],
      ["Annotations", r.annotations.length],
    ].filter(([, n]) => n > 0);

  const issueList = (issues, cap = 12) => (
    <div className="mt-2">
      <p className="text-[11px] font-semibold text-amber-300">
        {issues.length} note{issues.length === 1 ? "" : "s"} — review before building on this import
      </p>
      <ul className="mt-1 max-h-40 space-y-1 overflow-y-auto text-[11px] text-gray-400">
        {issues.slice(0, cap).map((issue, i) => (
          <li key={i}>
            <span className="text-gray-500">{issue.provenance}: </span>
            {issue.message}
          </li>
        ))}
        {issues.length > cap && <li className="text-gray-500">…and {issues.length - cap} more.</li>}
      </ul>
    </div>
  );

  return (
    <div className="mt-4 border-t border-gray-800 pt-3">
      <h2 className="mb-2 text-sm font-semibold text-white">Import Visio (.vsdx)</h2>

      {stage === "idle" && (
        <div>
          <label className="inline-flex cursor-pointer items-center gap-2 rounded bg-gray-800 px-3 py-1.5 text-xs text-white hover:bg-gray-700">
            <Upload size={14} />
            Choose .vsdx file
            <input
              type="file"
              accept=".vsdx"
              className="hidden"
              onChange={(e) => onFile(e.target.files?.[0])}
            />
          </label>
          <p className="mt-1 text-[11px] leading-relaxed text-gray-500">
            One page per import. Walls, rooms, doors, pipes, and furniture map
            when the drawing gives strong evidence; everything else becomes a
            read-only annotation. Fully local — nothing is uploaded.
          </p>
          <p className="mt-1 text-[11px] leading-relaxed text-gray-600">
            Limits: .vsdx only (not legacy .vsd) · no formula engine · no
            macros/OLE · no exact themes or data graphics. The import is an
            approximation — review it before building on it.
          </p>
        </div>
      )}

      {stage === "reading" && (
        <p className="text-xs text-gray-400">Opening drawing…</p>
      )}

      {stage === "pages" && (
        <div>
          <p className="mb-1 text-xs text-gray-300">
            <span className="font-medium text-white">{file?.name}</span> has {pages.length} pages — which one should be imported?
          </p>
          <ul className="mb-2 max-h-40 space-y-1 overflow-y-auto">
            {pages.map((p) => (
              <li key={p.id}>
                <button
                  onClick={() => runPrepare(file, p.index)}
                  className="w-full rounded bg-gray-800 px-2 py-1.5 text-left text-xs text-white hover:bg-gray-700"
                >
                  <span className="text-gray-500">{p.index + 1}.</span> {p.name}
                </button>
              </li>
            ))}
          </ul>
          <button onClick={reset} className="text-[11px] text-gray-500 hover:text-gray-300">
            Cancel
          </button>
        </div>
      )}

      {stage === "preparing" && (
        <p className="text-xs text-gray-400">
          {VSDX_PHASE_LABELS[phase] || "Working"}…
        </p>
      )}

      {stage === "preview" && prepared && (
        <div>
          <p className="text-xs text-gray-300">
            <span className="font-medium text-white">Page &apos;{prepared.page.name}&apos;</span>
            {" "}— {prepared.shapeCount} shapes resolved.
          </p>
          <dl className="mt-2 space-y-0.5 text-xs text-gray-400">
            {recordCounts(prepared.records).map(([label, n]) => (
              <div key={label} className="flex justify-between">
                <dt>{label}</dt>
                <dd className="text-gray-200">{n}</dd>
              </div>
            ))}
          </dl>
          {prepared.issues.length > 0 && issueList(prepared.issues)}
          <div className="mt-3 flex gap-2">
            <button
              onClick={commit}
              className="rounded bg-emerald-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-600"
            >
              Import this page
            </button>
            <button
              onClick={reset}
              className="rounded bg-gray-800 px-3 py-1.5 text-xs text-gray-300 hover:bg-gray-700"
            >
              Discard
            </button>
          </div>
        </div>
      )}

      {stage === "committing" && (
        <p className="text-xs text-gray-400">Applying import…</p>
      )}

      {stage === "done" && (
        <div>
          <p className="text-xs text-emerald-300">{lastReport}</p>
          {lastIssues.length > 0 && issueList(lastIssues)}
          <button
            onClick={reset}
            className="mt-2 rounded bg-gray-800 px-3 py-1.5 text-xs text-gray-300 hover:bg-gray-700"
          >
            Import another file
          </button>
        </div>
      )}

      {stage === "error" && (
        <div>
          <p className="text-xs text-red-400">{error}</p>
          <button
            onClick={reset}
            className="mt-2 rounded bg-gray-800 px-3 py-1.5 text-xs text-gray-300 hover:bg-gray-700"
          >
            Try another file
          </button>
        </div>
      )}
    </div>
  );
}

// Scale calibration: with an underlay present, click two points on the
// image and enter the real-world distance between them. The canvas scale
// factor updates so walls drawn over the image measure correctly.
// H1/G5 home-mode addition: a second independent check length for the
// same two points. Disagreement above 1% warns WITHOUT changing the
// scale; the result is recorded on the underlay, never applied.
function CalibrationPanel({ state, dispatch, mode = "home" }) {
  const { calibration, design } = state;
  const [distance, setDistance] = useState("");
  const [checkDistance, setCheckDistance] = useState("");
  const [checkResult, setCheckResult] = useState(null);
  const [error, setError] = useState(null);
  const points = [calibration?.a, calibration?.b].filter(Boolean);
  const isHome = mode === "home";

  const apply = () => {
    const inches = parseDimensionInput(distance);
    if (!(inches > 0)) {
      setError("Enter the real distance, e.g. 12' 6\" or 150\".");
      return;
    }
    setError(null);
    try {
      dispatch({ type: "APPLY_CALIBRATION", realDistanceIn: inches });
    } catch (err) {
      // Named refusals (zero-distance, nonfinite, oversized) surface here
      // instead of throwing out of the click handler.
      setError(err?.message || "That distance could not be applied.");
    }
  };

  const runCheck = () => {
    const inches = parseDimensionInput(checkDistance);
    if (!(inches > 0) || points.length < 2 || !design.underlay) {
      setError("Pick two points and enter a second, independently sourced length to check.");
      return;
    }
    try {
      const result = checkUnderlayScale(design.underlay, calibration.a, calibration.b, inches);
      setCheckResult(result);
      setError(null);
      dispatch({ type: "UPDATE_UNDERLAY", patch: { scaleCheck: result } });
    } catch (err) {
      setError(err?.message || "That check length could not be used.");
    }
  };

  const recordedCheck = design.underlay?.scaleCheck || null;

  return (
    <div>
      <h2 className="mb-2 text-sm font-semibold text-white">Calibrate scale</h2>
      <p className="mb-2 text-xs text-gray-400">
        Click two points on the background image, then enter the real-world distance between them.
      </p>
      <p className="mb-3 text-xs text-gray-300">
        Points set: <span className="font-semibold text-cyan-300">{points.length} / 2</span>
      </p>
      {design.underlay && (
        <p className="mb-3 text-[11px] text-gray-500">
          Current: image is {feetInchesLabel(design.underlay.widthPx / design.underlay.pxPerIn)} wide on the plan.
        </p>
      )}
      <label className="block text-xs text-gray-400">
        Real distance between the points
        <input
          value={distance}
          onChange={(e) => setDistance(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") apply(); }}
          placeholder="e.g. 12' 6&quot;"
          className="mt-1 block w-full rounded bg-gray-800 px-2 py-1 text-white"
        />
      </label>
      {error && <p className="mt-1 text-xs text-red-400">{error}</p>}
      <div className="mt-3 flex gap-1">
        <button
          onClick={apply}
          disabled={points.length < 2}
          className="rounded bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
        >
          Apply scale
        </button>
        <button
          onClick={() => dispatch({ type: "SET_TOOL", tool: "select" })}
          className="rounded bg-gray-800 px-3 py-1.5 text-xs text-gray-300 hover:bg-gray-700"
        >
          Cancel
        </button>
      </div>
      {isHome && design.underlay && (
        <div className="mt-4 border-t border-gray-800 pt-3">
          <h3 className="mb-1 text-xs font-semibold text-white">Second check (optional)</h3>
          <p className="mb-2 text-[11px] text-gray-500">
            Enter a second, independently sourced length for the same two points. If it disagrees
            with the calibrated scale by more than 1%, you get a warning and the scale stays
            exactly as it is — a check never re-scales the plan.
          </p>
          <label className="block text-xs text-gray-400">
            Second length for these points
            <input
              value={checkDistance}
              onChange={(e) => setCheckDistance(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") runCheck(); }}
              placeholder="e.g. 52' 4 7/8&quot;"
              className="mt-1 block w-full rounded bg-gray-800 px-2 py-1 text-white"
            />
          </label>
          <button
            onClick={runCheck}
            disabled={points.length < 2}
            className="mt-2 rounded bg-gray-800 px-3 py-1.5 text-xs text-white hover:bg-gray-700 disabled:opacity-40"
          >
            Record check
          </button>
          {(checkResult || recordedCheck) && (
            <div className="mt-2 text-[11px] text-gray-400">
              <p>
                Check length {feetInchesLabel((checkResult || recordedCheck).checkLengthIn)} vs
                calibrated span {feetInchesLabel((checkResult || recordedCheck).impliedLengthIn)}
                {" "}({(checkResult || recordedCheck).differencePct.toFixed(2)}% apart).
              </p>
              {(checkResult || recordedCheck).warning ? (
                <p className="mt-1 font-semibold text-amber-300">
                  {UNDERLAY_SCALE_CHECK_WARNING}
                </p>
              ) : (
                <p className="mt-1 text-emerald-300">Check agrees within 1% — scale unchanged.</p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ArrangePanel({ state, dispatch, onSaveShape }) {
  const { multiSelection } = state;
  const count = multiSelection.length;
  const btn = "rounded bg-gray-800 px-2 py-1 text-xs text-white hover:bg-gray-700 disabled:opacity-40";
  return (
    <div>
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-sm font-semibold text-white">Arrange ({count})</h2>
        <button
          onClick={() => dispatch({ type: "CLEAR_SELECTION" })}
          className="rounded bg-gray-800 px-2 py-1 text-xs text-gray-300 hover:bg-gray-700"
        >
          Deselect
        </button>
      </div>
      <p className="mb-2 text-[11px] text-gray-500">
        Shift-click furniture on the plan to add or remove pieces.
      </p>
      <div className="mb-2 grid grid-cols-3 gap-1">
        <button className={btn} onClick={() => dispatch({ type: "ALIGN_FURNITURE", mode: "left" })}>
          Align left
        </button>
        <button className={btn} onClick={() => dispatch({ type: "ALIGN_FURNITURE", mode: "center" })}>
          Center
        </button>
        <button className={btn} onClick={() => dispatch({ type: "ALIGN_FURNITURE", mode: "right" })}>
          Align right
        </button>
      </div>
      <button
        className={`${btn} w-full`}
        disabled={count < 3}
        onClick={() => dispatch({ type: "DISTRIBUTE_FURNITURE" })}
      >
        Distribute evenly
      </button>
      {count < 3 && (
        <p className="mt-1 text-[11px] text-gray-500">Select 3 or more pieces to distribute.</p>
      )}
      <div className="mt-2 border-t border-gray-800 pt-2">
        <SaveAsShapeButton onSave={onSaveShape} />
      </div>
      <button
        onClick={() => dispatch({ type: "DELETE_SELECTION" })}
        className="mt-3 flex items-center gap-1 rounded bg-red-900/60 px-2 py-1 text-xs text-red-200 hover:bg-red-800"
      >
        <Trash2 size={13} /> Delete selected
      </button>
    </div>
  );
}

/** Selection kinds captureSelection can turn into a reusable shape. */
const SAVEABLE_SELECTION_KINDS = new Set(["wall", "furniture", "room", "pipe", "symbol"]);

/**
 * "Save as shape" affordance: a button that opens an inline name prompt.
 * `onSave(name)` is expected to throw CustomShapeError on failure (bad name,
 * duplicate, full library, nothing capturable) — this component's only job
 * is to show that message inline and keep the prompt open so the user can
 * fix it, never to decide what is or is not saveable.
 */
export function SaveAsShapeButton({ onSave }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [error, setError] = useState(null);

  if (!open) {
    return (
      <button
        onClick={() => {
          setOpen(true);
          setName("");
          setError(null);
        }}
        className="flex items-center gap-1 rounded bg-gray-800 px-2 py-1 text-xs text-white hover:bg-gray-700"
      >
        <Puzzle size={13} /> Save as shape…
      </button>
    );
  }

  const submit = () => {
    try {
      onSave(name);
      setOpen(false);
    } catch (err) {
      setError(err?.message || "Could not save that shape.");
    }
  };

  return (
    <div className="rounded border border-gray-700 bg-gray-800/60 p-2">
      <label className="block text-[11px] text-gray-400">
        Shape name
        <input
          type="text"
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
            if (e.key === "Escape") setOpen(false);
          }}
          placeholder="e.g. Bay window nook"
          className="mt-1 block w-full rounded bg-gray-900 px-2 py-1 text-white placeholder:text-gray-600"
        />
      </label>
      {error && <p className="mt-1 text-[11px] text-red-300">{error}</p>}
      <div className="mt-2 flex gap-1">
        <button
          onClick={submit}
          className="rounded bg-emerald-700 px-2 py-1 text-[11px] font-medium text-white hover:bg-emerald-600"
        >
          Save
        </button>
        <button
          onClick={() => setOpen(false)}
          className="rounded bg-gray-800 px-2 py-1 text-[11px] text-gray-300 hover:bg-gray-700"
        >
          Cancel
        </button>
      </div>
      <p className="mt-1 text-[10px] leading-relaxed text-gray-500">
        Saved locally to your browser. It appears in the left palette under
        &ldquo;My shapes&rdquo; — star it there for quick access.
      </p>
    </div>
  );
}

/**
 * Room name field.
 *
 * The stored label is trimmed (renameRoom's contract), but a field bound
 * straight to it cannot be typed into: after "Great " the store holds
 * "Great", so the next keystroke produces "Greatr" and a space can never be
 * entered. The field therefore keeps the raw text being typed in local state
 * and re-syncs from the store only when the two genuinely diverge — which
 * happens on a different room being selected, or on undo — never mid-word.
 */
export function RoomNameField({ room, dispatch }) {
  const stored = room.label || "";
  const [text, setText] = useState(stored);
  const [synced, setSynced] = useState({ id: room.id, label: stored });

  // Adjusting state during render is React's documented way to derive state
  // from props; an effect would run a render late and fight the keystroke.
  if (synced.id !== room.id || synced.label !== stored) {
    setSynced({ id: room.id, label: stored });
    // While typing, the store holds the trimmed form of what is on screen, so
    // these agree and the field is left alone. They diverge only on a real
    // external change (a different room selected, or undo).
    if (stored !== text.trim()) setText(stored);
  }

  return (
    <label className="block text-xs text-gray-400">
      Name
      <input
        type="text"
        value={text}
        placeholder="e.g. Primary bedroom"
        onChange={(e) => {
          setText(e.target.value);
          dispatch({
            type: "RENAME_ROOM",
            roomId: room.id,
            label: e.target.value,
            coalesce: `rename-room:${room.id}`,
          });
        }}
        className="mt-1 block w-full rounded bg-gray-800 px-2 py-1 text-white placeholder:text-gray-600"
      />
    </label>
  );
}

/**
 * Width editor for a door/window opening: one tap picks a standard size,
 * or type any width in inches. Drag-resize stays on the plan itself (the
 * opening's end handles); this panel is the exact-size path.
 */
const STANDARD_OPENING_WIDTHS = {
  door: [24, 28, 30, 32, 36],
  window: [24, 36, 48, 60, 72],
};

export function OpeningWidthFields({ opening, dispatch }) {
  const presets = STANDARD_OPENING_WIDTHS[opening.type] || STANDARD_OPENING_WIDTHS.door;
  const commitTypedWidth = (raw) => {
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) return;
    dispatch({ type: "RESIZE_OPENING", openingId: opening.id, widthIn: value });
  };
  const chipClass = (active) =>
    `rounded border px-2 py-1 text-xs ${active
      ? "border-emerald-600 bg-emerald-600 text-white"
      : "border-gray-700 bg-gray-800 text-gray-300 hover:bg-gray-700"}`;
  return (
    <div className="mb-2">
      <span className="block text-xs text-gray-400">Width ({opening.widthIn}″)</span>
      <div className="mt-1 flex flex-wrap gap-1" role="group" aria-label="Standard widths">
        {presets.map((size) => (
          <button key={size} type="button" aria-pressed={opening.widthIn === size}
            title={`Set width to ${size} inches`} className={chipClass(opening.widthIn === size)}
            onClick={() => dispatch({ type: "RESIZE_OPENING", openingId: opening.id, widthIn: size })}>
            {size}″
          </button>
        ))}
      </div>
      <label className="mt-1.5 flex items-center gap-2 text-xs text-gray-400">
        Custom
        <input
          key={opening.id}
          type="number" min={6} step={1} defaultValue={opening.widthIn}
          aria-label="Custom width in inches"
          onBlur={(e) => commitTypedWidth(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") commitTypedWidth(e.target.value); }}
          className="w-20 rounded border border-gray-700 bg-gray-800 px-2 py-1 text-xs text-gray-100"
        />
        ″
      </label>
      <p className="mt-1 text-[11px] text-gray-500">Tip: drag the opening&apos;s end handles on the plan to resize by hand.</p>
    </div>
  );
}

/**
 * Plain-language companion to the ⇄/⇅ on-canvas door handles, for anyone
 * who wouldn't recognize those icons. Deliberately neutral geometric
 * wording ("Start edge" / "End edge", "Side A" / "Side B") rather than
 * LH/RH or in/out: both values are relative to the WALL's own arbitrary
 * drawn direction (see designerHandles.js's doorSwingOf), and reversing
 * that drawn direction swaps start/end and the wall's normal without the
 * physical door changing at all. This data model has no room-side/
 * interior-side datum, so there is no true "left/right hand" or "in/out"
 * to report — labeling it that way would assert a physical meaning the
 * model doesn't contain.
 *
 * Clicking a button that's already active is a no-op; only a genuine
 * change dispatches FLIP_DOOR — the only mutation this data model offers,
 * always toggling between exactly the two values, so "set to X" here is
 * "flip, only if not already X".
 */
export function DoorHandednessFields({ opening, dispatch }) {
  const hinge = DOOR_HINGES.includes(opening.hinge) ? opening.hinge : "start";
  const swing = DOOR_SWINGS.includes(opening.swing) ? opening.swing : "positive";
  const flipIfNeeded = (part, current, target) => {
    if (current !== target) dispatch({ type: "FLIP_DOOR", openingId: opening.id, part });
  };
  const toggleClass = (active) =>
    `flex-1 px-2 py-1 text-xs ${active ? "bg-emerald-600 text-white" : "bg-gray-800 text-gray-300 hover:bg-gray-700"}`;
  return (
    <div className="mt-2 space-y-2">
      <div className="text-xs text-gray-400">
        Hinge edge
        <div className="mt-1 flex overflow-hidden rounded border border-gray-700" role="group" aria-label="Hinge edge">
          <button type="button" aria-pressed={hinge === "start"} className={toggleClass(hinge === "start")}
            onClick={() => flipIfNeeded("hinge", hinge, "start")}>
            Start edge
          </button>
          <button type="button" aria-pressed={hinge === "end"} className={toggleClass(hinge === "end")}
            onClick={() => flipIfNeeded("hinge", hinge, "end")}>
            End edge
          </button>
        </div>
      </div>
      <div className="text-xs text-gray-400">
        Swing side
        <div className="mt-1 flex overflow-hidden rounded border border-gray-700" role="group" aria-label="Swing side">
          <button type="button" aria-pressed={swing === "positive"} className={toggleClass(swing === "positive")}
            onClick={() => flipIfNeeded("swing", swing, "positive")}>
            Side A
          </button>
          <button type="button" aria-pressed={swing === "negative"} className={toggleClass(swing === "negative")}
            onClick={() => flipIfNeeded("swing", swing, "negative")}>
            Side B
          </button>
        </div>
      </div>
    </div>
  );
}

// Selections the copy/paste/flip actions apply to. Sheets and openings have their own panels.
const ACTIONABLE_SELECTION_KINDS = new Set(["wall", "room", "furniture", "symbol", "pipe", "orgchart", "deck", "house", "group"]);

// R9: reducer transition editor — the placed reducer's declared
// inlet/outlet sizes, editable after placement (the bound-interface
// model re-validates the transition against its connections).
function ReducerSection({ symbol, instance: inst, dispatch }) {
  if (!isReducerInstance(inst)) return null;
  const selectClass = "mt-1 block w-full rounded bg-gray-800 px-2 py-1 text-white";
  const inlet = inst.inletSizeIn ?? 12;
  const outlet = inst.outletSizeIn ?? 6;
  return (
    <div className="space-y-2">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500">Reducer</h3>
      <label className="block text-xs text-gray-400">
        Inlet size
        <select
          value={inlet}
          onChange={(e) =>
            dispatch({
              type: "SET_REDUCER_SIZES",
              symbolId: inst.id,
              inletSizeIn: Number(e.target.value),
              outletSizeIn: outlet,
            })
          }
          className={selectClass}
        >
          {PIPE_DIAMETERS_IN.map((d) => (
            <option key={d} value={d}>⌀{d}″</option>
          ))}
        </select>
      </label>
      <label className="block text-xs text-gray-400">
        Outlet size
        <select
          value={outlet}
          onChange={(e) =>
            dispatch({
              type: "SET_REDUCER_SIZES",
              symbolId: inst.id,
              inletSizeIn: inlet,
              outletSizeIn: Number(e.target.value),
            })
          }
          className={selectClass}
        >
          {PIPE_DIAMETERS_IN.map((d) => (
            <option key={d} value={d}>⌀{d}″</option>
          ))}
        </select>
      </label>
    </div>
  );
}

// R9: directed-spray authoring — the protected-vessel assignment and
// the authored aim point (the 3D barrel follows the aim; an un-aimed
// assembly renders its named unresolved state). F3.1 adds the
// authored inlet connection (SET_SPRAY_INLET) below.
function SpraySection({ design, symbol, instance: inst, dispatch }) {
  const [aimX, setAimX] = useState(inst.aimAt ? String(inst.aimAt.x) : "");
  const [aimY, setAimY] = useState(inst.aimAt ? String(inst.aimAt.y) : "");
  if (inst.domain !== "piping" || inst.symbolId !== "spray-nozzle") return null;
  const selectClass = "mt-1 block w-full rounded bg-gray-800 px-2 py-1 text-white";
  const vessels = (design.symbols || []).filter((s) => s.domain === "processEquipment");
  const target = vessels.find((s) => s.id === inst.protects);
  // F3.1: the authored inlet connection. Supply verification demands
  // a firewater branch end AUTHORED onto the assembly inlet
  // (inletRunId/inletEnd) — until this control existed the domain
  // command was unreachable, so a non-seed monitor could never
  // satisfy the requirement. Candidates are the firewater branch
  // ends that land on the inlet face; the command re-validates.
  const inletCandidates = [];
  for (const r of design.pipes || []) {
    if (r.utility !== "firewater" || !Array.isArray(r.points) || r.points.length < 2) continue;
    for (const end of ["start", "end"]) {
      const pt = end === "start" ? r.points[0] : r.points[r.points.length - 1];
      if (Math.hypot(pt.x - inst.x, pt.y - inst.y) <= CONNECTION_FACE_TOLERANCE_IN) {
        inletCandidates.push({ runId: r.id, end });
      }
    }
  }
  const inletValue = inst.inletRunId ? JSON.stringify([inst.inletRunId, inst.inletEnd]) : "";
  const applyAim = () => {
    const x = Number(aimX);
    const y = Number(aimY);
    if (aimX !== "" && aimY !== "" && Number.isFinite(x) && Number.isFinite(y)) {
      dispatch({ type: "SET_SPRAY_AIM", symbolId: inst.id, aimAt: { x, y } });
    }
  };
  return (
    <div className="space-y-2">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500">Directed spray</h3>
      <label className="block text-xs text-gray-400">
        Protects (assigned vessel)
        <select
          value={inst.protects || ""}
          onChange={(e) =>
            dispatch({ type: "ASSIGN_SPRAY_TARGET", symbolId: inst.id, vesselId: e.target.value || null })
          }
          className={selectClass}
        >
          <option value="">No assigned target</option>
          {vessels.map((v) => (
            <option key={v.id} value={v.id}>{v.tag || v.id}</option>
          ))}
        </select>
      </label>
      <label className="block text-xs text-gray-400">
        Inlet connection (firewater branch end)
        <select
          value={inletValue}
          onChange={(e) => {
            if (!e.target.value) {
              dispatch({ type: "SET_SPRAY_INLET", symbolId: inst.id, runId: null });
            } else {
              const [runId, end] = JSON.parse(e.target.value);
              dispatch({ type: "SET_SPRAY_INLET", symbolId: inst.id, runId, end });
            }
          }}
          className={selectClass}
        >
          <option value="">No authored inlet connection</option>
          {inletCandidates.map((c) => (
            <option key={JSON.stringify([c.runId, c.end])} value={JSON.stringify([c.runId, c.end])}>
              Run {c.runId} ({c.end})
            </option>
          ))}
        </select>
      </label>
      {inst.inletRunId && !inletCandidates.some((c) => c.runId === inst.inletRunId && c.end === inst.inletEnd) && (
        <p className="text-xs text-amber-400">
          Authored inlet: run {inst.inletRunId} ({inst.inletEnd}) — its end no longer lands on the
          inlet face; supply verification will report it until repaired or cleared.
        </p>
      )}
      <div className="flex gap-2">
        <label className="block flex-1 text-xs text-gray-400">
          Aim X (in)
          <input
            type="number"
            step="any"
            value={aimX}
            onChange={(e) => setAimX(e.target.value)}
            onBlur={applyAim}
            className={selectClass}
          />
        </label>
        <label className="block flex-1 text-xs text-gray-400">
          Aim Y (in)
          <input
            type="number"
            step="any"
            value={aimY}
            onChange={(e) => setAimY(e.target.value)}
            onBlur={applyAim}
            className={selectClass}
          />
        </label>
      </div>
      {target && (
        <button
          onClick={() => {
            setAimX(String(target.x));
            setAimY(String(target.y));
            dispatch({ type: "SET_SPRAY_AIM", symbolId: inst.id, aimAt: { x: target.x, y: target.y } });
          }}
          className="w-full rounded bg-gray-800 px-2 py-1 text-xs text-gray-200 hover:bg-gray-700"
        >
          Aim at {target.tag || target.id} center
        </button>
      )}
      {inst.aimAt && (
        <button
          onClick={() => {
            setAimX("");
            setAimY("");
            dispatch({ type: "SET_SPRAY_AIM", symbolId: inst.id, aimAt: null });
          }}
          className="w-full rounded bg-gray-800 px-2 py-1 text-xs text-gray-200 hover:bg-gray-700"
        >
          Clear aim (renders unresolved)
        </button>
      )}
    </div>
  );
}

// R8/R9: generated-component lifecycle on process equipment — the
// legacy retrofit (one undoable action enables a pre-marker
// document's components) and per-nozzle tombstone delete/restore.
function ComponentsSection({ design, symbol, instance: inst, dispatch }) {
  if (inst.domain !== "processEquipment") return null;
  if (inst.legacyComponents === true) {
    return (
      <div className="space-y-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500">Components</h3>
        <p className="text-[11px] text-gray-500">
          This document predates the component model: generated nozzles, manways, and access are
          switched off for its equipment. Retrofitting enables them in one undoable step; authored
          geometry is never moved.
        </p>
        <button
          onClick={() => dispatch({ type: "RETROFIT_COMPONENTS" })}
          className="w-full rounded bg-sky-700 px-2 py-1 text-xs text-white hover:bg-sky-600"
        >
          Retrofit generated components
        </button>
      </div>
    );
  }
  if (symbol?.tema) return null; // TEMA faces stay byte-identical (R8 gate exemption)
  const all = anchorsOf({ ...inst, nozzleTombstones: undefined });
  if (all.length === 0) return null;
  const live = new Set(anchorsOf(inst).map((a) => a.id));
  return (
    <div className="space-y-1">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500">Nozzles</h3>
      {all.map((a) => {
        const deleted = !live.has(a.id);
        return (
          <div key={a.id} className="flex items-center justify-between text-xs text-gray-300">
            <span>
              {a.id} · ⌀{a.sizeIn}″{deleted ? " (deleted)" : ""}
            </span>
            <button
              onClick={() =>
                dispatch({
                  type: "SET_SYMBOL_NOZZLE_TOMBSTONE",
                  symbolId: inst.id,
                  anchorId: a.id,
                  deleted: !deleted,
                })
              }
              className="rounded bg-gray-800 px-2 py-0.5 text-[11px] text-gray-200 hover:bg-gray-700"
            >
              {deleted ? "Restore" : "Delete"}
            </button>
          </div>
        );
      })}
    </div>
  );
}

function SelectionPanel(props) {
  const kind = props.state.selection?.kind;
  return (
    <div>
      {ACTIONABLE_SELECTION_KINDS.has(kind) && (
        <div className="mb-3 border-b border-gray-800 pb-3">
          <SelectionActions dispatch={props.dispatch} canPaste={Boolean(props.state.clipboard)} />
        </div>
      )}
      <SelectionPanelContent {...props} />
    </div>
  );
}

function SelectionPanelContent({ state, dispatch, onPrint, priceBooks = [] }) {
  const { design, selection } = state;
  if (selection.kind === "house" || selection.kind === "group") {
    return (
      <PanelShell
        title={selection.kind === "house" ? "Whole house" : "Selected pieces"}
        onDelete={() => dispatch({ type: "DELETE_SELECTION" })}
      >
        <p className="text-[11px] text-gray-500">
          Drag any part of it on the plan, or press the arrow keys, to move it all together.
        </p>
      </PanelShell>
    );
  }
  if (selection.kind === "sheet") {
    const sheet = (design.sheets || []).find((s) => s.id === selection.id);
    if (!sheet) return null;
    const bounds = sheetPlanBounds(sheet);
    return (
      <PanelShell title="Paper sheet" onDelete={() => dispatch({ type: "DELETE_SELECTION" })}>
        <Row label="Size" value={sheetSizeLabel(sheet.sizeId, sheet.orientation)} />
        <Row
          label="Plan area"
          value={`${Math.round(bounds.widthIn)}″ × ${Math.round(bounds.heightIn)}″`}
        />
        <p className="text-xs text-gray-300">{fitScaleLabel(sheet.fitScale)}</p>
        <div className="flex gap-2">
          <button
            onClick={() => onPrint(sheet.id)}
            className="flex items-center gap-1 rounded bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500"
          >
            <Printer size={13} /> Print sheet…
          </button>
          <button
            onClick={() =>
              dispatch({
                type: "UPDATE_SHEET_FORMAT",
                sheetId: sheet.id,
                orientation: sheet.orientation === "portrait" ? "landscape" : "portrait",
              })
            }
            className="flex items-center gap-1 rounded bg-gray-800 px-3 py-1.5 text-xs text-white hover:bg-gray-700"
          >
            <RotateCw size={13} /> Rotate
          </button>
        </div>
        <p className="text-[11px] text-gray-500">
          Drag the dashed frame on the plan to reposition it. The frame&apos;s area and scale are
          fixed — only content inside the frame prints.
        </p>
      </PanelShell>
    );
  }
  if (selection.kind === "wall") {
    const wall = design.walls.find((w) => w.id === selection.id);
    if (!wall) return null;
    return (
      <PanelShell title="Wall" onDelete={() => dispatch({ type: "DELETE_SELECTION" })}>
        <Row label="Length" value={feetInchesLabel(wallLength(wall))} />
        <label className="block text-xs text-gray-400">
          Material
          <input
            type="text"
            value={wall.material || ""}
            placeholder="e.g. 2×4 stud"
            onChange={(e) => dispatch({ type: "SET_WALL_MATERIAL", wallId: wall.id, material: e.target.value })}
            className="mt-1 block w-full rounded bg-gray-800 px-2 py-1 text-white placeholder:text-gray-600"
          />
        </label>
        <div className="mt-3 border-t border-gray-800 pt-3">
          <PhotoFinishField
            label="Wallpaper or color"
            value={wall.wallCovering}
            allowColorChoice
            onChange={(wallCovering) => dispatch({ type: "SET_WALL_COVERING", wallId: wall.id, wallCovering })}
            onClear={() => dispatch({ type: "SET_WALL_COVERING", wallId: wall.id, wallCovering: null })}
          />
        </div>
        <p className="text-[11px] text-gray-500">Drag the orange endpoints on the plan to resize.</p>
      </PanelShell>
    );
  }
  if (selection.kind === "opening") {
    const opening = design.openings.find((o) => o.id === selection.id);
    if (!opening) return null;
    return (
      <PanelShell title={opening.type === "door" ? "Door" : "Window"} onDelete={() => dispatch({ type: "DELETE_SELECTION" })}>
        <OpeningWidthFields opening={opening} dispatch={dispatch} />
        <p className="mb-2 text-[11px] text-gray-500">Pick a width above, type one, or drag the orange endpoints on the plan.</p>
        <label className="block text-xs text-gray-400">
          Position along wall ({Math.round(opening.offsetIn)}″)
          <input
            type="range" min={0} max={240} step={1} value={opening.offsetIn}
            onChange={(e) => dispatch({ type: "MOVE_OPENING", openingId: opening.id, offsetIn: Number(e.target.value) })}
            className="w-full"
          />
        </label>
        {opening.type === "door" && <DoorHandednessFields opening={opening} dispatch={dispatch} />}
        {opening.type === "door" && (
          <p className="mt-2 text-[11px] text-gray-500">Tip: or click the ⇄ / ⇅ handles next to the door on the plan. A door follows its wall&apos;s angle — draw the wall at 45° to angle the door.</p>
        )}
      </PanelShell>
    );
  }
  if (selection.kind === "deck") {
    const deck = decksOf(design).find((d) => d.id === selection.id);
    if (!deck) return null;
    return (
      <PanelShell title="Deck" onDelete={() => dispatch({ type: "DELETE_SELECTION" })}>
        <div className="mb-2" role="group" aria-label="Deck material">
          <span className="block text-xs text-gray-400">Material</span>
          <div className="mt-1 flex gap-1">
            {Object.entries(DECK_MATERIALS).map(([key, spec]) => (
              <button
                key={key} type="button" aria-pressed={deck.material === key}
                onClick={() => dispatch({ type: "SET_DECK_MATERIAL", deckId: deck.id, material: key })}
                className={`flex-1 rounded border px-2 py-1 text-xs ${deck.material === key
                  ? "border-emerald-600 bg-emerald-600 text-white"
                  : "border-gray-700 bg-gray-800 text-gray-300 hover:bg-gray-700"}`}
              >
                {spec.label}
              </button>
            ))}
          </div>
        </div>
        <label className="block text-xs text-gray-400">
          Top below door threshold (inches)
          <input
            type="number" min={0} max={DECK_MAX_DROP_IN} step={0.5} value={deck.dropIn}
            onChange={(e) => {
              if (e.target.value !== "") dispatch({ type: "SET_DECK_DROP", deckId: deck.id, dropIn: e.target.value });
            }}
            className="mt-1 block w-full rounded bg-gray-800 px-2 py-1 text-white"
          />
        </label>
        <p className="mt-2 text-[11px] text-gray-500">The 3D view shows the deck top this far below the threshold. Change it to match your code or inspector&apos;s requirement. A patio or driveway is usually set near 0 (at grade).</p>
      </PanelShell>
    );
  }
  if (selection.kind === "furniture") {
    const piece = design.furniture.find((f) => f.id === selection.id);
    const entry = piece && getCatalogEntry(piece.catalogId);
    if (!piece || !entry) return null;
    return (
      <PanelShell title={entry.label} onDelete={() => dispatch({ type: "DELETE_SELECTION" })}>
        <FurnitureSizeEditor piece={piece} entry={entry} dispatch={dispatch} />
        <CabinetPriceLine piece={piece} design={design} dispatch={dispatch} books={priceBooks} />
        <label className="block text-xs text-gray-400">
          Unit cost ($)
          <input
            type="number"
            min={0}
            step={0.01}
            value={piece.costPerUnit ?? ""}
            placeholder="e.g. 499.99"
            onChange={(e) => dispatch({
              type: "SET_FURNITURE_COST",
              furnitureId: piece.id,
              costPerUnit: e.target.value === "" ? undefined : Number(e.target.value),
            })}
            className="mt-1 block w-full rounded bg-gray-800 px-2 py-1 text-white placeholder:text-gray-600"
          />
        </label>
        <RotateButtons
          rotationDeg={piece.rotationDeg}
          onRotate={(rotationDeg) => dispatch({ type: "ROTATE_FURNITURE", furnitureId: piece.id, rotationDeg })}
        />
        <RotateToAngle
          rotationDeg={piece.rotationDeg}
          onRotate={(rotationDeg) => dispatch({ type: "ROTATE_FURNITURE", furnitureId: piece.id, rotationDeg })}
        />
        <p className="mt-2 text-[11px] text-gray-500">Tip: drag the round handle above the piece to rotate it (15° steps, hold Shift for 45°), double-click to turn it, or drag its corner handles to resize.</p>
      </PanelShell>
    );
  }
  if (selection.kind === "room") {
    const room = design.rooms.find((r) => r.id === selection.id);
    if (!room) return null;
    return (
      <PanelShell
        title={room.label || "Unnamed room"}
        onDelete={() => dispatch({ type: "DELETE_SELECTION" })}
      >
        <RoomNameField room={room} dispatch={dispatch} />
        <label className="block text-xs text-gray-400">
          Finish
          <input
            type="text"
            value={room.finish || ""}
            placeholder="e.g. hardwood, tile"
            onChange={(e) => dispatch({ type: "SET_ROOM_FINISH", roomId: room.id, finish: e.target.value })}
            className="mt-1 block w-full rounded bg-gray-800 px-2 py-1 text-white placeholder:text-gray-600"
          />
        </label>
        <div className="mt-3 border-t border-gray-800 pt-3">
          <PhotoFinishField
            label="Flooring photo"
            value={room.floorImage}
            onChange={(floorImage) => dispatch({ type: "SET_ROOM_FLOOR_IMAGE", roomId: room.id, floorImage })}
            onClear={() => dispatch({ type: "SET_ROOM_FLOOR_IMAGE", roomId: room.id, floorImage: null })}
          />
        </div>
        <p className="text-[11px] text-gray-500">Deleting a room also removes its four walls.</p>
      </PanelShell>
    );
  }
  if (selection.kind === "pipe") {
    const run = (design.pipes || []).find((p) => p.id === selection.id);
    if (!run) return null;
    const selectClass = "mt-1 block w-full rounded bg-gray-800 px-2 py-1 text-white";
    return (
      <PanelShell title="Pipe run" onDelete={() => dispatch({ type: "DELETE_SELECTION" })}>
        <Row label="Length" value={feetInchesLabel(pipeRunLengthIn(run.points))} />
        <Row label="Developed length" value={feetInchesLabel(developedRunLengthIn(design, run))} />
        <Row label="Vertices" value={String((run.points || []).length)} />
        <label className="block text-xs text-gray-400">
          Elevation (in, blank = auto)
          <input
            type="number"
            step="any"
            value={run.elevationIn ?? ""}
            placeholder="auto"
            onChange={(e) =>
              dispatch({
                type: "SET_PIPE_FIELDS",
                pipeId: run.id,
                fields: { elevationIn: e.target.value === "" ? null : Number(e.target.value) },
              })
            }
            className={`${selectClass} placeholder:text-gray-600`}
          />
        </label>
        <label className="block text-xs text-gray-400">
          Diameter
          <select
            value={run.diameterIn}
            onChange={(e) => dispatch({ type: "SET_PIPE_FIELDS", pipeId: run.id, fields: { diameterIn: Number(e.target.value) } })}
            className={selectClass}
          >
            {PIPE_DIAMETERS_IN.map((d) => (
              <option key={d} value={d}>⌀{d}″</option>
            ))}
          </select>
        </label>
        <label className="block text-xs text-gray-400">
          Material
          <select
            value={run.material || ""}
            onChange={(e) => dispatch({ type: "SET_PIPE_FIELDS", pipeId: run.id, fields: { material: e.target.value } })}
            className={selectClass}
          >
            <option value="">—</option>
            {PIPE_MATERIALS.map((m) => (
              <option key={m} value={m}>{m}</option>
            ))}
          </select>
        </label>
        <label className="block text-xs text-gray-400">
          Service
          <input
            type="text"
            value={run.service || ""}
            placeholder="e.g. Process"
            onChange={(e) => dispatch({ type: "SET_PIPE_FIELDS", pipeId: run.id, fields: { service: e.target.value } })}
            className={`${selectClass} placeholder:text-gray-600`}
          />
        </label>
        <label className="block text-xs text-gray-400">
          Layer
          <select
            value={run.layer}
            onChange={(e) => dispatch({ type: "SET_PIPE_FIELDS", pipeId: run.id, fields: { layer: e.target.value } })}
            className={selectClass}
          >
            {PIPE_LAYERS.map((l) => (
              <option key={l} value={l}>{l}</option>
            ))}
          </select>
        </label>
        <label className="block text-xs text-gray-400">
          Utility identity
          <select
            value={run.utility || ""}
            onChange={(e) =>
              dispatch({ type: "SET_PIPE_UTILITY", pipeId: run.id, utility: e.target.value || null })
            }
            className={selectClass}
          >
            <option value="">None (process / unassigned)</option>
            {UTILITY_SERVICES.map((s) => (
              <option key={s.id} value={s.id}>{s.label}</option>
            ))}
            <option value="firewater">Firewater</option>
          </select>
        </label>
        {run.utility && (
          <label className="block text-xs text-gray-400">
            Source designation
            <select
              value={run.sourceOf || ""}
              onChange={(e) =>
                dispatch({ type: "SET_PIPE_SOURCE", pipeId: run.id, serviceId: e.target.value || null })
              }
              className={selectClass}
            >
              <option value="">Not a designated source</option>
              <option value={run.utility}>Designated {run.utility} source / boundary inlet</option>
            </select>
          </label>
        )}
        <SystemMembershipSection design={design} kind="pipe" member={run} fallbackColor="#7dd3fc" dispatch={dispatch} />
        {["start", "end"].map((end) => {
          const ref = run.attachments?.[end];
          const target = ref && (design.symbols || []).find((s) => s.id === ref.symbolId);
          const label = target ? `${target.tag || "equipment"} · ${ref.anchorId} (flanged)` : "not connected";
          return <Row key={end} label={end === "start" ? "Start connection" : "End connection"} value={label} />;
        })}
        {["start", "end"].map((end) => {
          const ref = run.junctions?.[end];
          if (!ref) return null;
          const host = (design.pipes || []).find((p) => p.id === ref.runId);
          return (
            <Row
              key={`junction-${end}`}
              label={end === "start" ? "Start junction" : "End junction"}
              value={host ? `flanged tee on ${host.service || "pipe run"}` : "flanged tee"}
            />
          );
        })}
        <p className="text-[11px] text-gray-500">Drag the orange vertices on the plan to reshape the run. Drop an end on an equipment nozzle to connect it; connected ends follow the equipment. Every connection is flanged. Where a run crosses another pipe it steps up or down in elevation — the double tick on the plan marks the step.</p>
        <button
          onClick={() => dispatch({ type: "UPGRADE_CONNECTIONS" })}
          className="w-full rounded bg-gray-800 px-2 py-1 text-xs text-gray-200 hover:bg-gray-700"
        >
          Re-derive all connections (upgrade)
        </button>
        <p className="text-[11px] text-gray-500">For designs saved before the full nozzle catalog: re-derives nozzle attachments and flanged junctions across the whole design without moving any geometry. Undoable.</p>
      </PanelShell>
    );
  }
  if (selection.kind === "symbol") {
    const inst = (design.symbols || []).find((s) => s.id === selection.id);
    const symbol = inst && findSymbol(inst.domain, inst.symbolId);
    if (!inst || !symbol) return null;
    const selectClass = "mt-1 block w-full rounded bg-gray-800 px-2 py-1 text-white";
    return (
      <PanelShell title={symbol.label} onDelete={() => dispatch({ type: "DELETE_SELECTION" })}>
        <Row label="Size" value={`${symbol.widthIn}″ × ${symbol.depthIn}″`} />
        <label className="block text-xs text-gray-400">
          Equipment tag
          <input
            type="text"
            value={inst.tag || ""}
            placeholder="e.g. P-101"
            onChange={(e) => dispatch({ type: "SET_SYMBOL_TAG", symbolId: inst.id, tag: e.target.value })}
            className={`${selectClass} placeholder:text-gray-600`}
          />
        </label>
        <label className="block text-xs text-gray-400">
          Layer
          <select
            value={inst.layer}
            onChange={(e) => dispatch({ type: "SET_SYMBOL_LAYER", symbolId: inst.id, layer: e.target.value })}
            className={selectClass}
          >
            {PIPE_LAYERS.map((l) => (
              <option key={l} value={l}>{l}</option>
            ))}
          </select>
        </label>
        <SystemMembershipSection design={design} kind="symbol" member={inst} fallbackColor={symbol.color || "#60a5fa"} dispatch={dispatch} />
        {symbol.manway && manwaySpec(symbol, inst) && (
          <>
            <Row label="Manway sill" value={feetInchesLabel(manwaySpec(symbol, inst).sillIn)} />
            <Row
              label="Access"
              value={accessPackageLocal(symbol, inst, design) ? "Steel catwalk + ladder" : "Grade (sill ≤ 2′-0″)"}
            />
            <button
              onClick={() => dispatch({ type: "SET_SYMBOL_MANWAY_DELETED", symbolId: inst.id, deleted: true })}
              className="w-full rounded bg-gray-800 px-2 py-1 text-xs text-gray-200 hover:bg-gray-700"
            >
              Delete manway
            </button>
          </>
        )}
        {symbol.manway && !manwaySpec(symbol, inst) && (
          <>
            <Row label="Manway" value="Deleted (tombstone)" />
            <button
              onClick={() => dispatch({ type: "SET_SYMBOL_MANWAY_DELETED", symbolId: inst.id, deleted: false })}
              className="w-full rounded bg-gray-800 px-2 py-1 text-xs text-gray-200 hover:bg-gray-700"
            >
              Restore manway
            </button>
          </>
        )}
        {isVesselSymbol(symbol) && (
          <label className="block text-xs text-gray-400">
            Flammability
            <select
              value={inst.flammable === true ? "high" : inst.flammable === "unknown" ? "unknown" : "none"}
              onChange={(e) =>
                dispatch({
                  type: "SET_SYMBOL_FLAMMABLE",
                  symbolId: inst.id,
                  flammable:
                    e.target.value === "high" ? true : e.target.value === "unknown" ? "unknown" : false,
                })
              }
              className={selectClass}
            >
              <option value="high">Highly flammable — needs a fixed directed-spray assembly</option>
              <option value="unknown">Unknown — treated as needing one until designated</option>
              <option value="none">Not flammable</option>
            </select>
          </label>
        )}
        <ReducerSection symbol={symbol} instance={inst} dispatch={dispatch} />
        <SpraySection design={design} symbol={symbol} instance={inst} dispatch={dispatch} />
        <ComponentsSection design={design} symbol={symbol} instance={inst} dispatch={dispatch} />
        <HeadNozzleScheduleSection design={design} symbol={symbol} instance={inst} dispatch={dispatch} />
        <DowncomerSection symbol={symbol} instance={inst} dispatch={dispatch} />
        <TemaSymbolSection symbol={symbol} instance={inst} dispatch={dispatch} />
        <RackSection symbol={symbol} instance={inst} dispatch={dispatch} />
        <RotateButtons
          rotationDeg={inst.rotationDeg}
          onRotate={(rotationDeg) => dispatch({ type: "ROTATE_SYMBOL", symbolId: inst.id, rotationDeg })}
        />
        <RotateToAngle
          rotationDeg={inst.rotationDeg}
          onRotate={(rotationDeg) => dispatch({ type: "ROTATE_SYMBOL", symbolId: inst.id, rotationDeg })}
        />
        <p className="mt-2 text-[11px] text-gray-500">Tip: double-click the symbol on the plan to rotate it too.</p>
      </PanelShell>
    );
  }
  return null;
}

function PanelShell({ title, onDelete, children }) {
  return (
    <div>
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-sm font-semibold text-white">{title}</h2>
        <button
          onClick={onDelete}
          className="flex items-center gap-1 rounded bg-red-900/60 px-2 py-1 text-xs text-red-200 hover:bg-red-800"
        >
          <Trash2 size={13} /> Delete
        </button>
      </div>
      <div className="space-y-2">{children}</div>
    </div>
  );
}

function Row({ label, value }) {
  return (
    <div className="flex justify-between text-xs text-gray-300">
      <dt>{label}</dt>
      <dd className="font-semibold text-white">{value}</dd>
    </div>
  );
}
