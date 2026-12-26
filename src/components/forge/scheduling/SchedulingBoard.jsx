"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import SchedulingInspector, { visibleInspectorTabs } from "./SchedulingInspector";
import { usePersistedBoard } from "./usePersistedBoard";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import {
  ACTIVITY_STATUS_LABELS, AVG_CHAR_WIDTH_RATIO, BASE_BLOCK_FONT_SIZE_PX, LANE_LABEL_WIDTH_PX, MAX_ZOOM_PX, MIN_ZOOM_PX, MILESTONE_COLOR,
  PHONE_ZOOM_PRESETS, RELATIONSHIP_TYPES, ROW_HEIGHT_PX, TEXT_COLOR_OPTIONS, TEXT_SIZE_OPTIONS,
  addBlackoutWindow, addBlock, addCalendar, addCustomChip, addDependency, addLane, applyImportedActivities, assignBlockToWbs, blackoutDayRuns,
  blockToChip, calendarById, calendarForLane, chipsByCategory, clampIndex, colorForCategory,
  computeWeeks, dataDateOffset, deriveActivityStatus, dependenciesForBlock, dependencyArrowPoints, deserializeBoardState,
  deleteLane, emptyHistory, fitBlockFontSizePx, fitWeekWidthPx, laneIndexOf, linkBlocksInOrder, moveBlock,
  moveBlocksBy, nonWorkingDayRuns, pixelToIndex, recordHistory, redoHistory, remainingDurationWeeks, removeBlackoutWindow,
  removeBlock, removeCalendar, removeDependency, renameBlock, renameLane, resetBoard, resizeBlock, resizeBlockFromStart,
  serializeBoardState, setBlockTextStyle, setDefaultCalendar, setLaneCalendar, setProjectDates, suggestPredecessors,
  suggestSuccessors, todayISO, undoHistory, validateCustomChipDraft, visibleWeekIndices,
} from "./schedulingBoardState";
import { buildNextStartColumnLookup } from "./successorLookup";

function isTypingTarget(el) {
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
}

// Phone viewing-and-navigation mode (Slice 1) is driven by a media query, never
// user-agent sniffing. SSR-safe: the first render is the shared desktop structure;
// the effect below switches to compact after mount, so there is no hydration
// mismatch. renderToStaticMarkup (used by most board tests) never runs effects,
// so those tests keep seeing the desktop layout.
const COMPACT_VIEW_QUERY = "(max-width: 640px)";
// Phone Slice 2 (Slice 1 wart): 104px left "Governance"/"Engineering" exactly
// at the fit boundary -- 83px of text in 83px of label space -- so any wider
// font rendering truncated them to "Gov"/"Eng" on Jason's phone. 120px is the
// top of the brief's "~96-120px where practical" range: Governance/Engineering
// (and Field Execution) fit with room to spare, the timeline keeps a genuine
// nonzero viewport at 360px (~240px), and the desktop 170px column is untouched.
// The two longest names ("Field Execution (cont.)", "Shutdown & Startup")
// still truncate with a title fallback -- a wider column would eat the timeline.
const COMPACT_LANE_LABEL_WIDTH_PX = 120;

// Phone Gantt readability floor (2026-12-06, Jason's S26+ catch on the
// home-construction example): at 360px the 12-month project rendered unreadable --
// the biweekly date labels overlapped into a jumble and bar labels wrapped
// vertically inside ~5px bars. A week column narrower than this can't carry a
// monthly date label (4 weeks x 16px = 64px of clear space for a ~38px "M/D/YY")
// or a tappable bar, so compact view never renders below it -- a stored
// weekWidth saved from a desktop fit and Fit-to-project are both clamped to it,
// in local state only, never persisted.
const COMPACT_MIN_WEEK_WIDTH_PX = 16;

// Phone Gantt slice 5: Jason's touch-target floor for every new or resized interactive
// control introduced for the phone editor/view-options -- inline style (not a Tailwind
// class) so a layout-math test can read it straight off the DOM without a real browser's
// computed-style pass (jsdom has no layout engine).
const COMPACT_TOUCH_TARGET_PX = 44;

function useCompactView() {
  const [isCompact, setIsCompact] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    const query = window.matchMedia(COMPACT_VIEW_QUERY);
    const update = () => setIsCompact(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return isCompact;
}

// The inspector-tab buttons in the toolbar's Data cluster keep the toolbar's historic
// labels ("Cost Codes", "EVM & DCMA", "Level Resources"); visibleInspectorTabs supplies
// the owner gating so non-owners never see the owner-only tabs.
const DATA_TAB_LABELS = {
  ask: "Ask",
  drift: "Drift",
  checks: "Checks",
  calendars: "Calendars",
  baselines: "Baselines",
  resources: "Resources",
  "cost-accounts": "Cost Codes",
  costs: "Costs",
  "evm-dcma": "EVM & DCMA",
  leveling: "Level Resources",
};

// One labeled cluster of the scheduling toolbar: Build / View / Data. The small
// uppercase tag names the cluster; a left divider separates it from its neighbor.
function ToolbarCluster({ label, children }) {
  return (
    <div className="flex items-center gap-2 border-l border-slate-700 pl-4" data-toolbar-cluster={label.toLowerCase()}>
      <span className="text-[10px] font-black uppercase tracking-widest text-slate-500">{label}</span>
      {children}
    </div>
  );
}

const PALETTE_COLLAPSE_STORAGE_KEY = "forge-scheduling-palette-collapsed";

function loadPaletteCollapsed() {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(PALETTE_COLLAPSE_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function formatWeek(iso) {
  const [y, m, d] = iso.split("-");
  return `${Number(m)}/${Number(d)}/${y.slice(2)}`;
}

export default function SchedulingBoard({ projectId }) {
  const { board, setBoard, isOwner, isLoading, loadError, saveStatus, conflict, conflictMessage, reload } = usePersistedBoard(projectId);
  // Phone viewing-and-navigation mode (Slice 1): at phone width the board is
  // strictly read-only -- the timeline shows, nothing can be edited. Every
  // content edit funnels through commitBoard / updateBlockProgress, so the
  // commitBoard guard below is the single choke point; the pointer-entry
  // handlers are gated too, so a drag never even starts on a phone.
  const isCompactView = useCompactView();
  // Phone-only view state: zoom/fit on a phone must never call setBoard --
  // autosave would persist the view change as a board edit. While compact,
  // weekWidth lives only in this local state; desktop keeps board.weekWidth.
  const [compactWeekWidth, setCompactWeekWidth] = useState(null);
  const [viewOptionsOpen, setViewOptionsOpen] = useState(false);
  const viewOptionsTriggerRef = useRef(null);
  // Stable identity so the drawer's focus-trap effect doesn't re-run (and steal
  // focus back) on every parent re-render while the drawer is open.
  const closeViewOptions = useCallback(() => setViewOptionsOpen(false), []);
  const effectiveWeekWidth = isCompactView && compactWeekWidth != null ? compactWeekWidth : board.weekWidth;
  // Phone floor (see COMPACT_MIN_WEEK_WIDTH_PX): a stored weekWidth from a desktop
  // fit of a long project can be a few px, which crushes the phone chart exactly
  // the way Jason's screenshot showed. Desktop keeps the stored width verbatim.
  const weekWidth = isCompactView ? Math.max(effectiveWeekWidth, COMPACT_MIN_WEEK_WIDTH_PX) : effectiveWeekWidth;
  const laneLabelWidth = isCompactView ? COMPACT_LANE_LABEL_WIDTH_PX : LANE_LABEL_WIDTH_PX;
  const [clipboardStatus, setClipboardStatus] = useState("");
  const [importExcelStatus, setImportExcelStatus] = useState(null); // { type: "success" | "error", message } | null
  // Ordered, not a Set: Ctrl/Cmd+click appends to build up a chain, and "Link in order"
  // connects consecutive pairs in exactly this order (see handleLinkSelectedInOrder).
  const [selectedBlockIds, setSelectedBlockIds] = useState([]);
  const [customChipDraft, setCustomChipDraft] = useState({ label: "", category: "gov", durationWeeks: 4, milestone: false });
  // Tracks which custom-chip fields the user has interacted with, so inline validation
  // feedback appears on blur / as they type rather than on first render.
  const [customChipTouched, setCustomChipTouched] = useState({ label: false, durationWeeks: false });
  const customChipErrors = validateCustomChipDraft(customChipDraft);
  const customChipValid = Object.keys(customChipErrors).length === 0;
  const [paletteCollapsed, setPaletteCollapsed] = useState(loadPaletteCollapsed);
  const [hideEmptyWeeks, setHideEmptyWeeks] = useState(false);
  const [history, setHistory] = useState(emptyHistory);
  // The docked inspector rail (right side): one tab per scheduling workspace.
  // null = rail collapsed, giving the timeline full width. Opening any toolbar
  // button opens the rail to that tab instead of a centered modal.
  const [inspectorTab, setInspectorTab] = useState(null);
  // The inspector rail toggle reopens the last-used tab.
  const lastInspectorTabRef = useRef("calendars");
  useEffect(() => {
    if (inspectorTab) lastInspectorTabRef.current = inspectorTab;
  }, [inspectorTab]);
  // The owner-global resource dictionary (SCHED-06) -- fetched for the drawer's per-block
  // assignment picker, stale-while-revalidate under one shared key (the Resources panel
  // writes through the same key, so the pickers update without a refetch). Owner-only:
  // a non-owner viewing the shared example project can't see or create assignments on
  // it regardless (schedule_resource_assignments has no public-select policy -- see the
  // SCHED-05 migration), so there's nothing useful to fetch for them here.
  const { data: resourcesData, refresh: refreshResources } = useStaleWhileRevalidate(
    isOwner ? "scheduling:resources" : null,
    async () => {
      const response = await fetch("/api/forge/scheduling/resources");
      const result = await response.json().catch(() => ({}));
      return result.resources || [];
    },
    { ttlMs: 60_000 },
  );
  const resources = resourcesData ?? [];
  // SCHED-19: same owner-only, shared-key shape as resources above.
  const { data: costAccountsData, refresh: refreshCostAccounts } = useStaleWhileRevalidate(
    isOwner ? "scheduling:cost-accounts" : null,
    async () => {
      const response = await fetch("/api/forge/scheduling/cost-accounts");
      const result = await response.json().catch(() => ({}));
      return result.costAccounts || [];
    },
    { ttlMs: 60_000 },
  );
  const costAccounts = costAccountsData ?? [];
  // Local overrides for progress fields (percent complete, actual start/finish) edited this
  // session, layered over board.cpm.byTaskCode's server-computed values -- these fields live only
  // on schedule_blocks (see scheduleProjectAssembly.js), never on the board jsonb, so there's no
  // commitBoard/undo-history path for them; this is a small, deliberately separate write path.
  const [progressOverrides, setProgressOverrides] = useState({});
  const [contextMenu, setContextMenu] = useState(null); // { x, y } in viewport coords, or null when hidden
  // Drag-to-measure a day span on the header row -- view-only, not undoable, cleared on
  // the next measurement or an empty-canvas click. Real (uncompressed) week indices, so
  // the day count stays correct even while "hide empty weeks" is compressing the timeline.
  const [measure, setMeasure] = useState(null); // { anchorRealIdx, hoverRealIdx } | null
  const canvasRef = useRef(null);
  const boardScrollRef = useRef(null);
  const laneListRef = useRef(null);
  const clipboardRef = useRef(null);
  // Set by startMeasure's own mousemove handler, so the canvas's empty-click handler (which
  // otherwise clears any active measurement) can tell a genuine drag-to-measure gesture on
  // the canvas itself apart from a plain click -- a plain click never fires mousemove.
  const measureDraggedRef = useRef(false);

  // The lane-label column lives outside the horizontally-scrolling grid entirely (see the
  // render below) so it can't be affected by position:sticky failing in that nested
  // scroll context. Its vertical position is mirrored from the main scroll area directly
  // via a DOM mutation, not React state, so scrolling doesn't re-render the whole board.
  function syncLaneListScroll() {
    if (laneListRef.current && boardScrollRef.current) {
      laneListRef.current.style.transform = `translateY(-${boardScrollRef.current.scrollTop}px)`;
    }
  }

  // Routes a discrete content edit (placing/moving/resizing/deleting a block, lane or
  // dependency changes, text style, project dates, import/reset) through undo history.
  // Continuous view-only changes -- the zoom slider, typing the project name, "Fit to
  // project" -- call setBoard directly instead, so undo stays about content, not every
  // pixel of a drag or keystroke.
  // Phone Gantt slice 5: most desktop-only write paths (drag move/resize, chip drop,
  // drag-to-measure, the toolbar's lane/import/reset/text-style controls) stay gated off
  // on phone -- their own entry points (onMouseDown, onDrop, etc.) are already conditioned
  // on isCompactView independently of this function, so they never even construct an
  // updater to pass in here. The tap-a-bar editor (DependencyDrawer, now rendered on phone
  // too) is the one deliberate exception: duration, dependency add/remove, delete, and WBS
  // assignment are the brief's explicit "everything editable incl. delete" ask, so those
  // call sites opt in with allowWhileCompact.
  function commitBoard(updater, { allowWhileCompact = false } = {}) {
    if (isCompactView && !allowWhileCompact) return;
    setBoard((current) => {
      const next = typeof updater === "function" ? updater(current) : updater;
      if (next !== current) setHistory((h) => recordHistory(h, current));
      return next;
    });
  }
  // Optimistic: applied to progressOverrides immediately, PATCHed in the background. On failure
  // the override is rolled back and a console error logged -- matching this API's established
  // best-effort-with-logging philosophy for everything that isn't the board save itself.
  // Returns whether the PATCH succeeded, so a caller (the drawer's own plain-words save
  // confirmation on phone) can report it without re-deriving success from a side effect.
  async function updateBlockProgress(taskCode, patch) {
    const previous = progressOverrides[taskCode];
    setProgressOverrides((current) => ({ ...current, [taskCode]: { ...current[taskCode], ...patch } }));
    // #895 fix-forward: a rejected fetch (phone network loss) throws instead of
    // resolving non-OK. Catch it like the HTTP failure below -- roll back and
    // return false so the drawer reports plain-words failure instead of the
    // optimistic edit standing unacknowledged. Rollback is field-scoped: only
    // fields still holding this patch's optimistic value revert, so a sibling
    // edit that landed meanwhile is never erased. No silent retry: a transport
    // failure is unconfirmed, and the status tells the user to try again.
    const rollbackPatch = () => setProgressOverrides((current) => {
      const override = { ...current[taskCode] };
      for (const field of Object.keys(patch)) {
        if (override[field] === patch[field]) {
          if (previous && field in previous) override[field] = previous[field];
          else delete override[field];
        }
      }
      return { ...current, [taskCode]: override };
    });
    let response;
    try {
      response = await fetch(`/api/forge/scheduling/${projectId}/blocks/${encodeURIComponent(taskCode)}`, {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch),
      });
    } catch (error) {
      console.error("Unable to update progress for", taskCode, error);
      rollbackPatch();
      return false;
    }
    if (!response.ok) {
      console.error("Unable to update progress for", taskCode);
      rollbackPatch();
      return false;
    }
    // Progress (percent complete / actual dates) feeds the drift report's
    // completed-item exclusion and actual-date preference -- refresh the badge.
    refreshDriftBadge();
    return true;
  }
  const [showCriticalPath, setShowCriticalPath] = useState(false);
  // Baseline drift badge: read-only count of drifted activities (major count for
  // the badge color). Drift is computed from dates/CPM/baselines, which non-owners
  // can already see, so this fetch is not owner-gated. A null badge means "not
  // loaded yet" -- never render a stale count.
  const [driftBadge, setDriftBadge] = useState(null);
  // Monotonic request id: a slow response for a previous project or an earlier
  // refresh can never overwrite the current project's badge.
  const driftRequestSeq = useRef(0);
  const loadDriftBadge = useCallback(async (targetProjectId) => {
    const seq = ++driftRequestSeq.current;
    try {
      const response = await fetch(`/api/forge/scheduling/${targetProjectId}/drift`);
      const result = await response.json().catch(() => ({}));
      if (driftRequestSeq.current !== seq) return;
      if (!response.ok || !result.success) {
        setDriftBadge(null);
        return;
      }
      setDriftBadge({
        total: result.summary?.driftedCount ?? 0,
        major: result.summary?.majorCount ?? 0,
      });
    } catch {
      if (driftRequestSeq.current === seq) setDriftBadge(null);
    }
  }, [setDriftBadge]);
  const refreshDriftBadge = useCallback(() => {
    if (projectId) loadDriftBadge(projectId);
  }, [projectId, loadDriftBadge]);
  useEffect(() => {
    // Clear immediately on project switch so the old project's count is never
    // shown while the new project's badge loads. Synchronous clear is
    // intentional here -- a deferred clear would flash the stale count.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (projectId) { setDriftBadge(null); loadDriftBadge(projectId); }
    else setDriftBadge(null);
  }, [projectId, loadDriftBadge]);
  // Refresh the badge after the autosave persists a schedule change (date moves,
  // dependency links, deletes) -- the badge must not go stale until the next
  // page reload.
  useEffect(() => {
    if (saveStatus === "Saved") refreshDriftBadge();
  }, [saveStatus, refreshDriftBadge]);

  function handleUndo() {
    if (isCompactView) return; // undo is a write; phone viewing mode is read-only
    setHistory((h) => {
      const result = undoHistory(h, board);
      if (result.board !== board) setBoard(result.board);
      return result.history;
    });
  }
  function handleRedo() {
    if (isCompactView) return; // redo is a write; phone viewing mode is read-only
    setHistory((h) => {
      const result = redoHistory(h, board);
      if (result.board !== board) setBoard(result.board);
      return result.history;
    });
  }

  function togglePaletteCollapsed() {
    setPaletteCollapsed((current) => {
      const next = !current;
      if (typeof window !== "undefined") {
        try { window.localStorage.setItem(PALETTE_COLLAPSE_STORAGE_KEY, String(next)); } catch {}
      }
      return next;
    });
  }

  const weeks = useMemo(() => computeWeeks(board.startDate, board.endDate), [board.startDate, board.endDate]);
  const groupedChips = useMemo(() => chipsByCategory(board), [board]);
  const selectedBlock = selectedBlockIds.length === 1
    ? board.blocks.find((block) => block.id === selectedBlockIds[0]) || null : null;

  // Slice 1 (unify activity populations): board.blocks can now include WBS-only activities
  // that have never been placed on the Gantt (laneId null, no real startIdx/lane). Every
  // Gantt-rendering/positioning concern below operates on placedBlocks, not the raw array.
  const placedBlocks = useMemo(() => board.blocks.filter((block) => block.laneId != null), [board.blocks]);

  // Which real week indices actually render as columns. Hiding empty weeks compresses the
  // timeline (no gap columns for weeks nothing is scheduled in) without touching any
  // block's real startIdx -- that stays real-week-indexed everywhere in `board`.
  const rawVisibleIndices = useMemo(() => visibleWeekIndices(board, weeks.length), [board, weeks.length]);
  const displayIndices = useMemo(() => (
    hideEmptyWeeks && rawVisibleIndices.length > 0 ? rawVisibleIndices : weeks.map((_, i) => i)
  ), [hideEmptyWeeks, rawVisibleIndices, weeks]);
  const columnForWeekIdx = useMemo(() => new Map(displayIndices.map((real, compressed) => [real, compressed])), [displayIndices]);
  const resolveColumn = (realIdx) => columnForWeekIdx.get(realIdx) ?? realIdx;

  // FR2: the successor lookup behind the phone overflow-label bound is
  // precomputed once per render, compact view only. The FR1 nested scan
  // inside board.blocks.map was O(n^2) per render and ran on desktop too,
  // even though only the phone overflow-label branch in BlockElement
  // consumes nextStartColumn. Outside compact view the lookup is an empty
  // Map, so desktop/TV pays nothing for it -- and the map callback below
  // reads it in O(1) per block instead of re-scanning the block list.
  // The resolver is defined inside the memo from columnForWeekIdx (the
  // board's resolveColumn is a fresh closure every render, so depending on
  // it would defeat the memo).
  const nextStartColumnByBlockId = useMemo(() => {
    if (!isCompactView) return new Map();
    const resolve = (realIdx) => columnForWeekIdx.get(realIdx) ?? realIdx;
    return buildNextStartColumnLookup(placedBlocks, resolve);
  }, [placedBlocks, columnForWeekIdx, isCompactView]);

  // Phone date labels: one per month, not one per week. At the phone floor a week
  // column is 16px but "M/D/YY" needs ~38px, so weekly labels overlap into a
  // jumble; the first displayed week of each month carries the label and the rest
  // of the month's cells stay empty, giving each label ~4 columns of clear space.
  // Desktop is untouched -- every week column keeps its label.
  const monthStartRealIndices = useMemo(() => {
    const starts = new Set();
    let prevMonth = null;
    for (const realIdx of displayIndices) {
      const month = weeks[realIdx]?.slice(0, 7) ?? null;
      if (month !== prevMonth) { starts.add(realIdx); prevMonth = month; }
    }
    return starts;
  }, [displayIndices, weeks]);

  // Real (uncompressed) week indices, so the day count stays accurate to actual calendar
  // time spanned even while "hide empty weeks" is compressing which columns render.
  const measureBounds = measure
    ? { minRealIdx: Math.min(measure.anchorRealIdx, measure.hoverRealIdx), maxRealIdx: Math.max(measure.anchorRealIdx, measure.hoverRealIdx) }
    : null;
  const measureDays = measureBounds ? (measureBounds.maxRealIdx - measureBounds.minRealIdx + 1) * 7 : 0;

  const arrowSegments = useMemo(() => board.dependencies
    .map((dependency) => ({ dependency, points: dependencyArrowPoints(board, dependency, weekWidth, resolveColumn) }))
    .filter((segment) => segment.points), [board, columnForWeekIdx, weekWidth]);

  // Calendar off-days recur identically in every week column (see nonWorkingDayRuns' doc
  // comment -- every column runs Monday through Sunday for this purpose), so this is
  // computed once per lane rather than once per lane per column.
  const calendarShadingRects = useMemo(() => {
    const dayWidth = weekWidth / 7;
    const rects = [];
    board.lanes.forEach((lane, laneIdx) => {
      const runs = nonWorkingDayRuns(calendarForLane(board, lane.id));
      if (!runs.length) return;
      displayIndices.forEach((realIdx) => {
        const colX = resolveColumn(realIdx) * weekWidth;
        runs.forEach(([start, end]) => {
          rects.push({
            key: `cal-${lane.id}-${realIdx}-${start}`, x: colX + start * dayWidth,
            y: laneIdx * ROW_HEIGHT_PX, width: (end - start + 1) * dayWidth,
          });
        });
      });
    });
    return rects;
  }, [board, displayIndices, columnForWeekIdx, weekWidth]);

  // Blackout windows are one-off date ranges, not a recurring weekly pattern, so (unlike
  // calendar shading) this does need each column's own real date.
  const blackoutShadingRects = useMemo(() => {
    if (!board.blackoutWindows.length) return [];
    const dayWidth = weekWidth / 7;
    const rects = [];
    displayIndices.forEach((realIdx) => {
      const runs = blackoutDayRuns(board, weeks[realIdx]);
      const colX = resolveColumn(realIdx) * weekWidth;
      runs.forEach(([start, end]) => {
        rects.push({ key: `blackout-${realIdx}-${start}`, x: colX + start * dayWidth, width: (end - start + 1) * dayWidth });
      });
    });
    return rects;
  }, [board, displayIndices, weeks, columnForWeekIdx, weekWidth]);

  // The data date line's x position -- null (nothing rendered) when today is outside the
  // project's date range, or its week has been compressed away by "hide empty weeks".
  const dataDateLineX = useMemo(() => {
    const offset = dataDateOffset(board.startDate, board.endDate);
    if (!offset || !columnForWeekIdx.has(offset.realIdx)) return null;
    const dayWidth = weekWidth / 7;
    return resolveColumn(offset.realIdx) * weekWidth + offset.dayOffset * dayWidth;
  }, [board.startDate, board.endDate, weekWidth, columnForWeekIdx]);

  // board.cpm comes from the server's real CPM engine (calendars, lag, relationship types,
  // constraints -- see src/domains/scheduling/schedulingCpmEngine.js), keyed by taskCode rather
  // than block id since taskCode is never namespaced. A dependency is drawn critical when both
  // ends are -- real schedules often have several parallel critical paths, not just one, so this
  // highlights the whole critical sub-network rather than a single arbitrary longest chain.
  const criticalTaskCodes = useMemo(() => new Set(showCriticalPath ? board.cpm?.criticalTaskCodes || [] : []), [board.cpm, showCriticalPath]);
  const criticalBlockIds = useMemo(
    () => new Set(board.blocks.filter((block) => criticalTaskCodes.has(block.taskCode)).map((block) => block.id)),
    [board.blocks, criticalTaskCodes],
  );

  // Phone entry point: open at the data date (or the first scheduled work) instead
  // of the project's first week, so the chart is in view on load. "Today" re-runs
  // the same scroll. Never rewrites schedule dates or the stored zoom.
  const scrollToDataDate = useCallback(() => {
    const el = boardScrollRef.current;
    if (!el) return;
    let target = dataDateLineX;
    if (target == null) {
      const firstStart = placedBlocks.reduce(
        (min, block) => Math.min(min, columnForWeekIdx.get(block.startIdx) ?? block.startIdx), Infinity);
      target = Number.isFinite(firstStart) ? firstStart * weekWidth : 0;
    }
    el.scrollLeft = Math.max(0, target - el.clientWidth / 3);
  }, [dataDateLineX, placedBlocks, columnForWeekIdx, weekWidth]);

  // Runs once per project when the compact layout first has a loaded board; the
  // ref guard (not a consumed flag) survives Strict Mode's double-effect run.
  const initialCompactScrollDoneForRef = useRef(null);
  useEffect(() => {
    if (!isCompactView || isLoading || initialCompactScrollDoneForRef.current === projectId) return;
    initialCompactScrollDoneForRef.current = projectId;
    scrollToDataDate();
  }, [isCompactView, isLoading, projectId, scrollToDataDate]);

  // A phone that grows back to desktop width must not leave the view-options
  // drawer open behind the desktop toolbar.
  useEffect(() => {
    if (!isCompactView) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setViewOptionsOpen(false);
    }
  }, [isCompactView]);
  const criticalDependencyIds = useMemo(() => {
    const blocksById = new Map(board.blocks.map((block) => [block.id, block]));
    return new Set(board.dependencies
      .filter((dependency) => {
        const predecessor = blocksById.get(dependency.predecessorId);
        const successor = blocksById.get(dependency.successorId);
        return predecessor && successor && criticalTaskCodes.has(predecessor.taskCode) && criticalTaskCodes.has(successor.taskCode);
      })
      .map((dependency) => dependency.id));
  }, [board.blocks, board.dependencies, criticalTaskCodes]);

  function pixelToRealWeekIdx(px) {
    const compressed = clampIndex(pixelToIndex(px, weekWidth), 0, displayIndices.length - 1);
    return displayIndices[compressed];
  }
  // Same idea but snapping to the nearest column (rounding) rather than the containing one
  // (flooring) -- used when a drag ends mid-column and should settle on the closest week.
  function roundedPixelToRealWeekIdx(px) {
    const compressed = clampIndex(Math.round(px / weekWidth), 0, displayIndices.length - 1);
    return displayIndices[compressed];
  }

  function startMeasure(event, realIdx) {
    // Drag-to-measure is a desktop mouse gesture; on a phone the same drag must
    // scroll the timeline instead. Gated so it can never start while compact.
    if (isCompactView) return;
    if (event.button !== 0) return;
    event.preventDefault();
    measureDraggedRef.current = false;
    setMeasure({ anchorRealIdx: realIdx, hoverRealIdx: realIdx });
    function onMove(ev) {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return;
      const hoverRealIdx = pixelToRealWeekIdx(ev.clientX - rect.left);
      // Compared directly against the closed-over anchor (not against measure state read
      // inside the setMeasure updater below) so this flips synchronously, in the same tick
      // as the native mousemove -- the updater only runs when React gets around to flushing
      // it, which can land after the click that follows mouseup, too late for that click's
      // handler to see it. A plain click's own mouseup can still dispatch a same-spot
      // mousemove (a physical mouse's sub-pixel jitter, or a trackpad/automation click),
      // which shouldn't be enough to make the canvas's empty-click-clears-it logic misfire.
      if (hoverRealIdx !== realIdx) measureDraggedRef.current = true;
      setMeasure((current) => (current ? { ...current, hoverRealIdx } : current));
    }
    function onUp() {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    }
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }
  // Lets dragging on the empty grid body (not just the header row) measure a day span too --
  // computes the starting column from the click's own x position, then reuses startMeasure
  // exactly as the header cells do.
  function startMeasureOnCanvas(event) {
    if (isCompactView) return;
    if (event.target !== event.currentTarget) return;
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    startMeasure(event, pixelToRealWeekIdx(event.clientX - rect.left));
  }

  function handleFitToProject() {
    const viewportWidth = boardScrollRef.current?.clientWidth || 0;
    // Desktop keeps the historic behavior (viewport minus the lane column) exactly.
    // Phone measures the timeline viewport directly: the lane column is a sibling
    // outside the scroller, so subtracting it again crushed 52 weeks into ~120px
    // (2px/week) -- the squeeze in Jason's screenshot. And the phone result never
    // goes below the readability floor: a 12-month project cannot fit legibly in
    // ~240px, so on phone "fit" means smallest readable, scroll for the rest.
    const availableWidth = isCompactView ? viewportWidth : viewportWidth - laneLabelWidth;
    const fitted = isCompactView
      ? fitWeekWidthPx(availableWidth, displayIndices.length, COMPACT_MIN_WEEK_WIDTH_PX)
      : fitWeekWidthPx(availableWidth, displayIndices.length, 1);
    // Phone fit is a view-only change: local state only, never setBoard (autosave
    // would persist it as a board edit). Desktop keeps the existing behavior.
    if (isCompactView) setCompactWeekWidth(fitted);
    else setBoard((current) => ({ ...current, weekWidth: fitted }));
  }

  function dropChipOnCanvas(event) {
    if (isCompactView) return; // dropping a palette chip places a block -- a write
    event.preventDefault();
    const raw = event.dataTransfer.getData("application/json");
    if (!raw) return;
    const chip = JSON.parse(raw);
    const rect = canvasRef.current.getBoundingClientRect();
    const weekIdx = pixelToRealWeekIdx(event.clientX - rect.left);
    const laneIdx = clampIndex(pixelToIndex(event.clientY - rect.top, ROW_HEIGHT_PX), 0, board.lanes.length - 1);
    commitBoard((current) => addBlock(current, chip, weekIdx, laneIdx));
  }

  function toggleMultiSelect(blockId) {
    setSelectedBlockIds((current) => (current.includes(blockId) ? current.filter((id) => id !== blockId) : [...current, blockId]));
  }

  function startMoveBlock(event, block) {
    // No drag may start while compact: a tap selects (read-only detail) instead.
    // Without this gate, the mouseup alone would commit a move and autosave it.
    if (isCompactView) return;
    if (["resize-handle", "resize-handle-start", "delete"].includes(event.target.dataset.role)) return;
    // Ctrl/Cmd+click never drags -- it's purely a multi-select toggle, so the click order
    // (what "Link in order" chains through) stays exactly what the user clicked.
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      toggleMultiSelect(block.id);
      return;
    }
    event.preventDefault();
    // Dragging a block that's already part of a multi-selection moves the whole group
    // together, preserving everyone's relative offset; dragging any other block is a plain
    // single-block move and (as before) collapses the selection down to just that block.
    const isGroupDrag = selectedBlockIds.length > 1 && selectedBlockIds.includes(block.id);
    const groupIds = isGroupDrag ? selectedBlockIds : [block.id];
    const groupOrigins = groupIds
      .map((id) => canvasRef.current?.querySelector(`[data-block-id="${id}"]`))
      .filter(Boolean)
      .map((el) => { el.classList.add("opacity-75", "z-20"); return { el, left: parseFloat(el.style.left), top: parseFloat(el.style.top) }; });
    const anchor = groupOrigins.find((origin) => origin.el.dataset.blockId === block.id) || groupOrigins[0];
    const startX = event.clientX, startY = event.clientY;
    const scrollEl = boardScrollRef.current;
    const initialScrollLeft = scrollEl?.scrollLeft || 0;
    let lastDx = 0, lastDy = 0;
    let autoScrollDirection = 0;
    let autoScrollStartedAt = 0;
    let autoScrollFrame = null;

    // Canvas-relative movement = raw mouse delta plus however far auto-scroll has since
    // shifted the content -- without adding scrollDelta back in, the dragged block would
    // visually lag behind while the timeline scrolls out from under a stationary cursor.
    function applyPositions() {
      const scrollDelta = (scrollEl?.scrollLeft || 0) - initialScrollLeft;
      for (const origin of groupOrigins) {
        origin.el.style.left = `${origin.left + lastDx + scrollDelta}px`;
        origin.el.style.top = `${origin.top + lastDy}px`;
      }
    }
    function stepAutoScroll(now) {
      if (autoScrollDirection === 0 || !scrollEl) { autoScrollFrame = null; return; }
      // Slow to start, ramping up to full speed after ~2s of continuous edge-holding.
      const speed = now - autoScrollStartedAt < 2000 ? 3 : 14;
      scrollEl.scrollLeft += autoScrollDirection * speed;
      applyPositions();
      autoScrollFrame = requestAnimationFrame(stepAutoScroll);
    }
    function updateAutoScrollDirection(clientX) {
      if (!scrollEl) return;
      const rect = scrollEl.getBoundingClientRect();
      const EDGE_ZONE_PX = 48;
      let direction = 0;
      if (clientX < rect.left + EDGE_ZONE_PX) direction = -1;
      else if (clientX > rect.right - EDGE_ZONE_PX) direction = 1;
      if (direction === autoScrollDirection) return;
      autoScrollDirection = direction;
      autoScrollStartedAt = performance.now();
      if (direction !== 0 && autoScrollFrame === null) autoScrollFrame = requestAnimationFrame(stepAutoScroll);
    }
    function onMove(ev) {
      lastDx = ev.clientX - startX;
      lastDy = ev.clientY - startY;
      applyPositions();
      updateAutoScrollDirection(ev.clientX);
    }
    function onUp() {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      if (autoScrollFrame !== null) cancelAnimationFrame(autoScrollFrame);
      for (const origin of groupOrigins) origin.el.classList.remove("opacity-75", "z-20");
      const scrollDelta = (scrollEl?.scrollLeft || 0) - initialScrollLeft;
      const totalDx = lastDx + scrollDelta;
      const anchorWeekIdx = roundedPixelToRealWeekIdx(anchor.left + totalDx);
      const anchorLaneIdx = clampIndex(Math.round((anchor.top + lastDy) / ROW_HEIGHT_PX), 0, board.lanes.length - 1);
      if (isGroupDrag) {
        const weekDelta = anchorWeekIdx - block.startIdx;
        const laneDelta = anchorLaneIdx - laneIndexOf(board, block.laneId);
        commitBoard((current) => moveBlocksBy(current, groupIds, weekDelta, laneDelta));
      } else {
        commitBoard((current) => moveBlock(current, block.id, anchorWeekIdx, anchorLaneIdx));
        setSelectedBlockIds([block.id]);
      }
    }
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }

  function handleLinkSelectedInOrder() {
    if (selectedBlockIds.length < 2) return;
    commitBoard((current) => linkBlocksInOrder(current, selectedBlockIds));
    setSelectedBlockIds([]);
  }

  function flashClipboardStatus(text) {
    setClipboardStatus(text);
    setTimeout(() => setClipboardStatus((current) => (current === text ? "" : current)), 1200);
  }
  function copyBlockToClipboard(block) {
    clipboardRef.current = { chip: blockToChip(block), laneId: block.laneId, nextStartIdx: block.startIdx + Math.max(1, block.duration) };
    setSelectedBlockIds([block.id]);
    flashClipboardStatus("Copied");
  }
  // Right-clicking a block that's part of the current multi-selection opens a menu for
  // the whole group (currently just "Link activities"); right-clicking any other block
  // keeps the plain single-block copy behavior, same as before multi-select existed.
  function handleBlockContextMenu(event, block) {
    if (selectedBlockIds.length > 1 && selectedBlockIds.includes(block.id)) {
      setContextMenu({ x: event.clientX, y: event.clientY });
    } else {
      copyBlockToClipboard(block);
    }
  }
  function pasteFromClipboard() {
    const clip = clipboardRef.current;
    if (!clip) return;
    const laneIdx = laneIndexOf(board, clip.laneId);
    if (laneIdx < 0) return;
    commitBoard((current) => addBlock(current, clip.chip, clip.nextStartIdx, laneIdx));
    clipboardRef.current = { ...clip, nextStartIdx: clip.nextStartIdx + Math.max(1, clip.chip.durationWeeks) };
    flashClipboardStatus("Pasted");
  }

  useEffect(() => {
    function onKeyDown(event) {
      // Phone viewing mode is read-only: no undo/redo/copy/paste writes.
      if (isCompactView) return;
      if (!(event.ctrlKey || event.metaKey) || isTypingTarget(document.activeElement)) return;
      if (event.key === "z" || event.key === "Z") {
        event.preventDefault();
        if (event.shiftKey) handleRedo(); else handleUndo();
      } else if (event.key === "y" || event.key === "Y") {
        event.preventDefault();
        handleRedo();
      } else if (event.key === "c" || event.key === "C") {
        if (selectedBlockIds.length !== 1) return; // ambiguous with a multi-selection -- use the Link button instead
        const block = board.blocks.find((b) => b.id === selectedBlockIds[0]);
        if (block) { event.preventDefault(); copyBlockToClipboard(block); }
      } else if (event.key === "v" || event.key === "V") {
        if (clipboardRef.current) { event.preventDefault(); pasteFromClipboard(); }
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [board, selectedBlockIds, history, isCompactView]);

  function startResizeBlock(event, block) {
    if (isCompactView) return; // resizing a block is a write
    event.preventDefault();
    event.stopPropagation();
    const el = event.currentTarget.parentElement;
    const startX = event.clientX;
    const origDuration = block.duration;
    function onMove(ev) {
      const proposed = Math.max(1, origDuration + Math.round((ev.clientX - startX) / weekWidth));
      el.style.width = `${proposed * weekWidth - 4}px`;
    }
    function onUp(ev) {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      const proposed = Math.max(1, origDuration + Math.round((ev.clientX - startX) / weekWidth));
      commitBoard((current) => resizeBlock(current, block.id, proposed));
    }
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }

  // Left-edge resize: the finish week stays put, the start moves -- mirrors
  // startResizeBlock but grows/shrinks from the other end (see resizeBlockFromStart).
  function startResizeBlockFromStart(event, block) {
    if (isCompactView) return; // resizing a block is a write
    event.preventDefault();
    event.stopPropagation();
    const el = event.currentTarget.parentElement;
    const startX = event.clientX;
    const origLeft = parseFloat(el.style.left);
    const origWidth = parseFloat(el.style.width);
    const origDuration = block.duration;
    function onMove(ev) {
      const deltaColumns = Math.round((ev.clientX - startX) / weekWidth);
      const proposedDuration = Math.max(1, origDuration - deltaColumns);
      const widthDelta = (origDuration - proposedDuration) * weekWidth;
      el.style.left = `${origLeft + widthDelta}px`;
      el.style.width = `${origWidth - widthDelta}px`;
    }
    function onUp(ev) {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      const deltaColumns = Math.round((ev.clientX - startX) / weekWidth);
      commitBoard((current) => resizeBlockFromStart(current, block.id, block.startIdx + deltaColumns));
    }
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }

  function handleAddLane() {
    const name = window.prompt("New lane name", "New Lane");
    if (name) commitBoard((current) => addLane(current, name));
  }
  function handleInsertLaneBefore(lane) {
    const name = window.prompt(`New lane name (inserted above "${lane.name}")`, "New Lane");
    if (name) commitBoard((current) => addLane(current, name, laneIndexOf(current, lane.id)));
  }
  function handleRenameLane(lane) {
    const name = window.prompt("Rename lane", lane.name);
    if (name) commitBoard((current) => renameLane(current, lane.id, name));
  }
  function handleDeleteLane(lane) {
    if (window.confirm(`Delete lane "${lane.name}" and any blocks placed on it?`)) {
      const removedIds = new Set(board.blocks.filter((block) => block.laneId === lane.id).map((block) => block.id));
      commitBoard((current) => deleteLane(current, lane.id));
      setSelectedBlockIds((current) => current.filter((id) => !removedIds.has(id)));
    }
  }
  // Phone Gantt slice 5: this is the SAME delete the desktop bar's hover icon has always
  // called, with no confirmation (desktop has Undo). The phone editor calls it too, but
  // only after its own confirm step -- Undo/Redo stay desktop-only (see handleUndo/
  // handleRedo below), so a phone delete needs a confirm in front of it instead.
  function handleRemoveBlock(block) {
    commitBoard((current) => removeBlock(current, block.id), { allowWhileCompact: true });
    setSelectedBlockIds((current) => current.filter((id) => id !== block.id));
  }
  function handleRenameBlock(block) {
    const label = window.prompt("Rename block", block.label);
    if (label) commitBoard((current) => renameBlock(current, block.id, label));
  }
  function handleApplyDates(event) {
    const form = new FormData(event.currentTarget);
    const next = setProjectDates(board, form.get("startDate"), form.get("endDate"));
    if (next === board) window.alert("End date must be after start date.");
    commitBoard(next);
  }
  function handleAddCustomChip() {
    // Defensive: the Add button is disabled while the draft is invalid, so this only
    // triggers for programmatic calls. Inline feedback (not an alert) covers the UI path.
    if (!customChipValid) return;
    commitBoard((current) => addCustomChip(current, customChipDraft));
    setCustomChipDraft((current) => ({ ...current, label: "" }));
    setCustomChipTouched({ label: false, durationWeeks: false });
  }
  function handleExport() {
    const blob = new Blob([serializeBoardState(board)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(board.projectName || "schedule").replace(/[^a-z0-9-_]+/gi, "_")}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }
  function handleImport(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        commitBoard(deserializeBoardState(reader.result));
      } catch {
        window.alert("That file could not be read as a schedule JSON export.");
      }
    };
    reader.readAsText(file);
    event.target.value = "";
  }
  // Structural fields (label, category, milestone, duration, lane, predecessors) apply to the
  // in-memory board via commitBoard, same as any other undoable edit -- the normal autosave then
  // persists them. Progress fields (percentComplete/actualStart/actualFinish) never lived in the
  // board-jsonb shape (see scheduleProjectAssembly.js), so those go through the same per-activity
  // PATCH updateBlockProgress already uses for manual drawer edits.
  //
  // Status renders as a dismissible banner (see importExcelStatus), not window.alert -- a blocking
  // dialog is out of step with the rest of this app (every other action here uses an inline status
  // message) and a validation failure can legitimately be a long list, which a banner's own scroll
  // handles far better than a single alert() string ever could.
  async function handleImportExcel(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setImportExcelStatus(null);
    const response = await fetch(`/api/forge/scheduling/${projectId}/import/excel`, { method: "POST", body: file });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = result.errors?.length ? `${result.error} ${result.errors.join(" ")}` : (result.error || "Unable to import this Excel file.");
      setImportExcelStatus({ type: "error", message, errors: result.errors || [] });
      return;
    }
    const patches = result.patches || [];
    commitBoard((current) => applyImportedActivities(current, patches));
    await Promise.all(patches.map((patch) => {
      const progressPatch = {};
      if ("percentComplete" in patch) progressPatch.percentComplete = patch.percentComplete;
      if ("actualStart" in patch) progressPatch.actualStart = patch.actualStart;
      if ("actualFinish" in patch) progressPatch.actualFinish = patch.actualFinish;
      return Object.keys(progressPatch).length ? updateBlockProgress(patch.taskCode, progressPatch) : null;
    }));
    const message = `Updated ${patches.length} ${patches.length === 1 ? "activity" : "activities"} from the imported file.`;
    setImportExcelStatus({ type: "success", message });
    setTimeout(() => setImportExcelStatus((current) => (current?.message === message ? null : current)), 5000);
  }
  function handleReset() {
    if (window.confirm("Reset the board? This clears all placed blocks, lanes, and custom chips.")) {
      commitBoard(resetBoard(board));
    }
  }

  if (isLoading) {
    return (
      <section className="flex h-[calc(100vh-4rem)] flex-col items-center justify-center gap-3 rounded-2xl border border-slate-200 bg-white shadow-sm" data-scheduling-board data-scheduling-loading
        data-compact-view={isCompactView ? "true" : undefined}
        style={isCompactView ? { height: "calc(100dvh - 4rem)" } : undefined}>
        <p className="text-sm font-bold text-slate-500">Loading project…</p>
      </section>
    );
  }

  if (loadError) {
    return (
      <section className="flex h-[calc(100vh-4rem)] flex-col items-center justify-center gap-3 rounded-2xl border border-slate-200 bg-white shadow-sm" data-scheduling-board data-scheduling-load-error
        data-compact-view={isCompactView ? "true" : undefined}
        style={isCompactView ? { height: "calc(100dvh - 4rem)" } : undefined}>
        <p className="text-sm font-bold text-slate-600">{loadError}</p>
        <Link href="/forge/scheduling" className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-bold hover:bg-slate-100">Back to Projects</Link>
      </section>
    );
  }

  return (
    // Phone: 100dvh (with the 100vh class as the fallback for browsers without
    // dvh) so mobile browser chrome doesn't swallow the timeline; the compact
    // header is bounded so the chart starts in the initial viewport.
    <section className="flex h-[calc(100vh-4rem)] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm" data-scheduling-board
      data-compact-view={isCompactView ? "true" : undefined}
      style={isCompactView ? { height: "calc(100dvh - 4rem)" } : undefined}>
      {isCompactView ? (
        <CompactHeader
          projectId={projectId}
          projectName={board.projectName}
          startDate={board.startDate}
          endDate={board.endDate}
          onOpenViewOptions={() => setViewOptionsOpen(true)}
          viewOptionsOpen={viewOptionsOpen}
          triggerRef={viewOptionsTriggerRef}
          onGoToDataDate={scrollToDataDate}
          isOwner={isOwner}
          saveStatus={saveStatus}
        />
      ) : (
      <div className="flex flex-wrap items-center gap-4 border-b border-slate-200 bg-slate-950 px-4 py-3 text-white">
        <div className="mr-2">
          <h1 className="text-base font-black">Gantt Chart</h1>
          <span className="font-mono text-[11px] text-slate-400">drag-and-drop timeline · Click a bar to edit it</span>
          <nav aria-label="Schedule screens" className="mt-1 flex items-center gap-2 text-xs font-bold">
            <span aria-current="page" className="rounded bg-amber-500 px-2 py-0.5 text-slate-950">Gantt</span>
            <Link href={`/forge/scheduling/${projectId}/activities`} className="rounded border border-slate-700 px-2 py-0.5 hover:bg-slate-800">Activities</Link>
            <Link href={`/forge/scheduling/${projectId}/wbs`} className="rounded border border-slate-700 px-2 py-0.5 hover:bg-slate-800">WBS</Link>
          </nav>
        </div>
        <Field label="Project"><input value={board.projectName} onChange={(e) => setBoard((c) => ({ ...c, projectName: e.target.value }))}
          className="min-w-[180px] rounded border border-slate-700 bg-slate-800 px-2 py-1 text-sm text-white" /></Field>
        <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); handleApplyDates(e); }}>
          <Field label="Start date"><input key={`start-${board.startDate}`} name="startDate" type="date" defaultValue={board.startDate}
            className="rounded border border-slate-700 bg-slate-800 px-2 py-1 font-mono text-xs text-white" /></Field>
          <Field label="End date"><input key={`end-${board.endDate}`} name="endDate" type="date" defaultValue={board.endDate}
            className="rounded border border-slate-700 bg-slate-800 px-2 py-1 font-mono text-xs text-white" /></Field>
          <button type="submit" className="rounded bg-amber-500 px-3 py-1.5 text-sm font-bold text-slate-950">Apply dates</button>
        </form>
        <ToolbarCluster label="Build">
          <TextStyleToolbar
            disabled={selectedBlockIds.length === 0}
            activeBlock={selectedBlockIds.length ? board.blocks.find((block) => block.id === selectedBlockIds[0]) : null}
            onChange={(patch) => selectedBlockIds.length && commitBoard((current) => setBlockTextStyle(current, selectedBlockIds, patch))} />
        </ToolbarCluster>
        <ToolbarCluster label="View">
          <Field label="Zoom"><input type="range" min={MIN_ZOOM_PX} max={MAX_ZOOM_PX} value={board.weekWidth}
            onChange={(e) => setBoard((c) => ({ ...c, weekWidth: Number(e.target.value) }))} /></Field>
          <Field label="Project view">
            <div className="flex items-center gap-2">
              <button type="button" onClick={handleFitToProject}
                className="rounded border border-slate-700 px-2.5 py-1 text-xs font-bold" title="Shrink the board so the whole project fits on screen">
                Fit to project
              </button>
              <label className="flex items-center gap-1 text-xs text-slate-300">
                <input type="checkbox" checked={hideEmptyWeeks} onChange={(e) => setHideEmptyWeeks(e.target.checked)} />
                Hide empty weeks
              </label>
              <label className="flex items-center gap-1 text-xs text-slate-300" title="Real CPM: calendars, lag, relationship types and constraints all factored in. Highlights every block on a critical path, not just one.">
                <input type="checkbox" checked={showCriticalPath} onChange={(e) => setShowCriticalPath(e.target.checked)} />
                Critical path
              </label>
            </div>
          </Field>
          <button type="button" onClick={togglePaletteCollapsed} aria-expanded={!paletteCollapsed}
            title="Show or hide the activity palette"
            className="rounded border border-slate-700 px-2.5 py-1 text-xs font-bold hover:bg-slate-800">
            {paletteCollapsed ? "Show" : "Hide"}
          </button>
          <button type="button" onClick={() => setInspectorTab((current) => (current ? null : lastInspectorTabRef.current))}
            aria-pressed={inspectorTab !== null} title="Toggle the inspector panel"
            className={`rounded border px-2.5 py-1 text-xs font-bold ${inspectorTab ? "border-amber-400 bg-amber-500 text-slate-950" : "border-slate-700 hover:bg-slate-800"}`}>
            Inspector
          </button>
        </ToolbarCluster>
        <div className="flex-1" />
        <ToolbarCluster label="Data">
        <span role="status" className="min-w-[60px] font-mono text-xs text-sky-400">{clipboardStatus}</span>
        <span role="status" className="min-w-[70px] font-mono text-xs text-emerald-400">{saveStatus}</span>
        {!isOwner && (
          <span title="A shared reference example -- your edits here won't be saved" data-scheduling-readonly-badge
            className="rounded-full bg-amber-900/60 px-2.5 py-1 text-[11px] font-bold text-amber-200">Read-only example</span>
        )}
        <div className="flex items-center gap-1">
          <button type="button" onClick={handleUndo} disabled={history.past.length === 0} title="Undo (Ctrl+Z)" aria-label="Undo"
            className="flex h-8 w-8 items-center justify-center rounded border border-slate-700 text-base font-bold disabled:opacity-40">↺</button>
          <button type="button" onClick={handleRedo} disabled={history.future.length === 0} title="Redo (Ctrl+Shift+Z)" aria-label="Redo"
            className="flex h-8 w-8 items-center justify-center rounded border border-slate-700 text-base font-bold disabled:opacity-40">↻</button>
        </div>
        <details className="relative" data-scheduling-menu>
          <summary className="cursor-pointer list-none rounded border border-slate-700 px-3 py-1.5 text-sm font-bold">Menu</summary>
          <div className="absolute left-0 z-50 mt-2 w-52 rounded-xl border border-slate-200 bg-white p-2 text-slate-950 shadow-xl">
            <Link href="/forge/scheduling" className="block rounded-lg px-3 py-2 text-left text-sm font-bold hover:bg-slate-100">All Projects</Link>
            <Link href={`/forge/scheduling/${projectId}/activities`} className="block rounded-lg px-3 py-2 text-left text-sm font-bold hover:bg-slate-100">Activities</Link>
            <Link href={`/forge/scheduling/${projectId}/wbs`} className="block rounded-lg px-3 py-2 text-left text-sm font-bold hover:bg-slate-100">WBS</Link>
            {isOwner && (
              // Cost data is owner/co-owner-only, same as the scheduling:resources/scheduling:cost-accounts
              // fetches above -- a read-only viewer of the shared example project never sees this link.
              <Link href={`/forge/scheduling/${projectId}/cost`} className="block rounded-lg px-3 py-2 text-left text-sm font-bold hover:bg-slate-100">Cost</Link>
            )}
            <div className="my-1 border-t border-slate-200" />
            <button type="button" onClick={handleExport} className="block w-full rounded-lg px-3 py-2 text-left text-sm font-bold hover:bg-slate-100">Export JSON</button>
            <label className="block cursor-pointer rounded-lg px-3 py-2 text-left text-sm font-bold hover:bg-slate-100">
              Import JSON<input type="file" accept="application/json" className="hidden" onChange={handleImport} />
            </label>
            {isOwner && (
              // A plain navigation, not a fetch+blob dance -- the route's Content-Disposition header
              // triggers the browser's own download handling, same as Export JSON needs none of this
              // server-round-trip machinery at all (it's pure client-side board serialization).
              <>
                <button type="button" onClick={() => { window.location.href = `/api/forge/scheduling/${projectId}/export/xer`; }}
                  className="block w-full rounded-lg px-3 py-2 text-left text-sm font-bold hover:bg-slate-100" data-scheduling-export-xer>Export XER</button>
                <button type="button" onClick={() => { window.location.href = `/api/forge/scheduling/${projectId}/export/project-xml`; }}
                  className="block w-full rounded-lg px-3 py-2 text-left text-sm font-bold hover:bg-slate-100" data-scheduling-export-project-xml>Export Project XML</button>
                <button type="button" onClick={() => { window.location.href = `/api/forge/scheduling/${projectId}/export/excel`; }}
                  className="block w-full rounded-lg px-3 py-2 text-left text-sm font-bold hover:bg-slate-100" data-scheduling-export-excel>Export Excel</button>
                <label className="block cursor-pointer rounded-lg px-3 py-2 text-left text-sm font-bold hover:bg-slate-100" data-scheduling-import-excel>
                  Import Excel<input type="file" accept=".xlsx" className="hidden" onChange={handleImportExcel} />
                </label>
              </>
            )}
            <div className="my-1 border-t border-slate-200" />
            <button type="button" onClick={handleReset} className="block w-full rounded-lg px-3 py-2 text-left text-sm font-bold text-red-700 hover:bg-red-50">Reset board</button>
          </div>
        </details>
        {visibleInspectorTabs(isOwner).filter((tab) => tab.id !== "help").map((tab) => (
          <button key={tab.id} type="button" onClick={() => setInspectorTab(tab.id)}
            aria-pressed={inspectorTab === tab.id} title={`Open ${DATA_TAB_LABELS[tab.id]} in the inspector`}
            className={`flex items-center gap-1.5 rounded border px-2 py-1 text-xs font-bold ${inspectorTab === tab.id ? "border-amber-400 bg-amber-500 text-slate-950" : "border-slate-700 hover:bg-slate-800"}`}>
            {DATA_TAB_LABELS[tab.id]}
            {tab.id === "drift" && driftBadge && driftBadge.total > 0 && (
              <span aria-label={`${driftBadge.total} drifted activities`}
                className={`rounded-full px-1.5 py-0.5 text-[10px] font-black ${driftBadge.major > 0 ? "bg-red-600 text-white" : "bg-slate-600 text-white"}`}>
                {driftBadge.total}
              </span>
            )}
          </button>
        ))}
        <button type="button" onClick={() => setInspectorTab("help")} title="Help & keyboard shortcuts"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-slate-700 text-sm font-black hover:bg-slate-800">?</button>
      </ToolbarCluster>
      </div>
      )}

      {isCompactView && viewOptionsOpen && (
        <CompactViewOptions
          weekWidth={weekWidth}
          onZoomChange={setCompactWeekWidth}
          onFit={handleFitToProject}
          hideEmptyWeeks={hideEmptyWeeks}
          onHideEmptyWeeksChange={setHideEmptyWeeks}
          showCriticalPath={showCriticalPath}
          onShowCriticalPathChange={setShowCriticalPath}
          onClose={closeViewOptions}
          triggerRef={viewOptionsTriggerRef}
        />
      )}

      {conflict && (
        <SaveConflictBanner message={conflictMessage} onReload={reload} />
      )}

      {importExcelStatus && (
        <ImportExcelStatusBanner status={importExcelStatus} onDismiss={() => setImportExcelStatus(null)} />
      )}

      {board.cpm?.cycleDiagnoses?.length > 0 && (
        <CycleConflictBanner cycleDiagnoses={board.cpm.cycleDiagnoses} isOwner={isOwner && !isCompactView}
          onRemoveDependency={(dependencyId) => commitBoard((current) => removeDependency(current, dependencyId))} />
      )}

      <div className="flex min-w-0 flex-1 overflow-hidden">
        {!isCompactView && (
        <div className="w-60 shrink-0 overflow-y-auto border-r border-slate-200 bg-slate-50 p-3">
          <div className="mb-2 px-1">
            <p className="text-[10px] font-black uppercase tracking-widest text-slate-400">Build</p>
            <h2 className="text-xs font-black uppercase tracking-widest text-slate-500">Starter objects — drag onto the board</h2>
          </div>
          {!paletteCollapsed && Object.keys(board.categoryNames).map((category) => (
            <details key={category} open className="mb-1.5 overflow-hidden rounded-lg">
              <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg bg-slate-200 px-2.5 py-2 text-xs font-bold">
                <span className="inline-block h-2.5 w-2.5 rotate-45 rounded-sm" style={{ background: colorForCategory(category) }} />
                {board.categoryNames[category]}
              </summary>
              <div className="flex flex-col gap-1.5 bg-slate-100 p-2">
                {groupedChips[category].map((chip) => (
                  <div key={chip.label} draggable
                    onDragStart={(e) => { e.dataTransfer.setData("application/json", JSON.stringify(chip)); e.dataTransfer.effectAllowed = "copy"; }}
                    className="flex cursor-grab items-center gap-1.5 rounded px-2 py-1.5 text-xs font-bold text-slate-950"
                    style={{ background: colorForCategory(category) }}>
                    {chip.milestone && <span className="h-2 w-2 rotate-45 rounded-sm bg-black/35" />}
                    <span>{chip.label}</span>
                  </div>
                ))}
              </div>
            </details>
          ))}

          <button type="button" onClick={handleAddLane} className="mt-3 w-full rounded-lg bg-slate-950 px-3 py-2 text-sm font-bold text-white">+ Add lane</button>

          <div className="mt-4 flex flex-col gap-2 rounded-lg bg-slate-200 p-3">
            <label className="text-[10px] font-bold uppercase tracking-wide text-slate-500">Add a custom block to the palette</label>
            <input id="custom-chip-label" value={customChipDraft.label}
              onChange={(e) => setCustomChipDraft((c) => ({ ...c, label: e.target.value }))}
              onBlur={() => setCustomChipTouched((t) => ({ ...t, label: true }))}
              placeholder="Block label" aria-invalid={Boolean(customChipTouched.label && customChipErrors.label)}
              aria-describedby={customChipTouched.label && customChipErrors.label ? "custom-chip-label-error" : undefined}
              className={`rounded border px-2 py-1.5 text-xs ${customChipTouched.label && customChipErrors.label ? "border-red-500 bg-red-50" : "border-slate-300"}`} />
            {customChipTouched.label && customChipErrors.label && (
              <p id="custom-chip-label-error" role="alert" className="text-[11px] font-bold text-red-600">{customChipErrors.label}</p>
            )}
            <div className="flex items-center gap-1.5">
              <select value={customChipDraft.category} onChange={(e) => setCustomChipDraft((c) => ({ ...c, category: e.target.value }))}
                className="rounded border border-slate-300 px-2 py-1.5 text-xs">
                {Object.entries(board.categoryNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
              </select>
              <input id="custom-chip-duration" type="number" min={0} max={52} value={customChipDraft.durationWeeks} title="Default duration (weeks)"
                onChange={(e) => setCustomChipDraft((c) => ({ ...c, durationWeeks: Number(e.target.value) }))}
                onBlur={() => setCustomChipTouched((t) => ({ ...t, durationWeeks: true }))}
                aria-invalid={Boolean(customChipTouched.durationWeeks && customChipErrors.durationWeeks)}
                aria-describedby={customChipTouched.durationWeeks && customChipErrors.durationWeeks ? "custom-chip-duration-error" : undefined}
                className={`w-14 rounded border px-2 py-1.5 text-xs ${customChipTouched.durationWeeks && customChipErrors.durationWeeks ? "border-red-500 bg-red-50" : "border-slate-300"}`} />
            </div>
            {customChipTouched.durationWeeks && customChipErrors.durationWeeks && (
              <p id="custom-chip-duration-error" role="alert" className="text-[11px] font-bold text-red-600">{customChipErrors.durationWeeks}</p>
            )}
            <label className="flex items-center gap-1.5 text-xs text-slate-600">
              <input type="checkbox" checked={customChipDraft.milestone} onChange={(e) => setCustomChipDraft((c) => ({ ...c, milestone: e.target.checked }))} />
              Milestone (0-duration)
            </label>
            <button type="button" onClick={handleAddCustomChip} disabled={!customChipValid}
              className="rounded bg-slate-950 px-3 py-2 text-xs font-bold text-white disabled:cursor-not-allowed disabled:opacity-40">Add to palette</button>
          </div>
        </div>
        )}

        {/* Frozen lane-label column: a real sibling outside the horizontally-scrolling grid,
            not a sticky item inside it. position:sticky on a grid item is confined to its own
            grid track's width (170px here) -- once scrollLeft passes that, there's no room
            left for it to "stick" within and it scrolls away with everything else. Living
            outside the scroller entirely sidesteps that limit rather than fighting it. */}
        <div className="flex shrink-0 flex-col border-r border-slate-300" style={{ width: laneLabelWidth }}>
          <div style={{ height: 40 }} className="shrink-0 border-b border-slate-800 bg-slate-950" />
          <div className="flex-1 overflow-hidden">
            <div ref={laneListRef}>
              {board.lanes.map((lane) => (
                <div key={lane.id} style={{ height: ROW_HEIGHT_PX }} className="flex flex-col justify-center gap-0.5 border-b border-slate-300 bg-slate-200 px-2.5 text-xs font-bold">
                  {isCompactView ? (
                    // Phone: the name wraps to two lines instead of truncating --
                    // "Design & Engineering" and "Interior & Exterior Finishes"
                    // both fit in two lines at 120px, and the title attribute
                    // keeps the full name for anything longer than that.
                    <span data-scheduling-lane-label className="line-clamp-2 leading-tight" title={lane.name}>{lane.name}</span>
                  ) : (
                    <>
                  <div className="flex items-center justify-between">
                    <span onDoubleClick={() => handleRenameLane(lane)} title="Double-click to rename">{lane.name}</span>
                    <span className="flex items-center gap-1">
                      <span onClick={() => handleInsertLaneBefore(lane)} title="Insert lane above" className="cursor-pointer px-1 text-slate-400 hover:text-emerald-600">+</span>
                      <span onClick={() => handleDeleteLane(lane)} title="Delete lane" className="cursor-pointer px-1 text-slate-400 hover:text-red-600">✕</span>
                    </span>
                  </div>
                  <select value={lane.calendarId || ""} title="Work calendar for this lane" data-scheduling-lane-calendar
                    onChange={(e) => commitBoard((current) => setLaneCalendar(current, lane.id, e.target.value || null))}
                    className="w-full rounded border border-slate-400 bg-white px-1 text-[9.5px] font-semibold text-slate-600">
                    <option value="">Default ({calendarById(board, board.defaultCalendarId)?.name})</option>
                    {board.calendars.map((calendar) => (<option key={calendar.id} value={calendar.id}>{calendar.name}</option>))}
                  </select>
                    </>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>

        <div ref={boardScrollRef} className="min-w-0 flex-1 overflow-auto bg-slate-100" onScroll={syncLaneListScroll}>
          <div style={{ display: "grid", gridTemplateColumns: `${displayIndices.map(() => `${weekWidth}px`).join(" ")}`, gridTemplateRows: `40px ${board.lanes.map(() => `${ROW_HEIGHT_PX}px`).join(" ")}` }}>
            {displayIndices.map((realIdx) => {
              const isMeasured = measureBounds && realIdx >= measureBounds.minRealIdx && realIdx <= measureBounds.maxRealIdx;
              return (
                <div key={weeks[realIdx]} onMouseDown={(e) => startMeasure(e, realIdx)} title="Drag to measure a day span"
                  className={`sticky top-0 z-30 flex cursor-crosshair items-center justify-center border-r border-b border-slate-800 font-mono text-[10.5px] whitespace-nowrap select-none ${isMeasured ? "bg-amber-600 text-slate-950" : "bg-slate-950 text-slate-300"}`}>
                  {!isCompactView || monthStartRealIndices.has(realIdx) ? formatWeek(weeks[realIdx]) : null}
                </div>
              );
            })}
            {measureBounds && (
              <div style={{ gridRow: "1", gridColumn: `${resolveColumn(measureBounds.minRealIdx) + 1} / ${resolveColumn(measureBounds.maxRealIdx) + 2}` }}
                className="pointer-events-none sticky top-0 z-40 flex items-center justify-center" data-scheduling-measure-badge>
                <span className="rounded-full bg-amber-400 px-2.5 py-1 text-[11px] font-black text-slate-950 shadow">{measureDays} days</span>
              </div>
            )}
            <div ref={canvasRef} data-scheduling-canvas
              style={{
                gridRow: `2 / span ${board.lanes.length}`, gridColumn: `1 / span ${displayIndices.length}`,
                width: displayIndices.length * weekWidth, height: board.lanes.length * ROW_HEIGHT_PX,
                backgroundImage: `repeating-linear-gradient(to right, #cbd5e1 0, #cbd5e1 1px, transparent 1px, transparent ${weekWidth}px), repeating-linear-gradient(to bottom, #cbd5e1 0, #cbd5e1 1px, transparent 1px, transparent ${ROW_HEIGHT_PX}px)`,
              }}
              className="relative cursor-crosshair"
              onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; }}
              onDrop={dropChipOnCanvas}
              onMouseDown={startMeasureOnCanvas}
              onClick={(e) => {
                if (e.target !== e.currentTarget) return;
                setSelectedBlockIds([]);
                if (measureDraggedRef.current) { measureDraggedRef.current = false; return; }
                setMeasure(null);
              }}>
              {placedBlocks.length === 0 && (
                <div className="pointer-events-none absolute top-3 left-3 rounded bg-white/85 px-2.5 py-1.5 text-xs text-slate-500">
                  Drag a block from the left panel onto the grid to place it.
                </div>
              )}
              {calendarShadingRects.map((rect) => (
                <div key={rect.key} className="pointer-events-none absolute bg-slate-400/30" data-scheduling-calendar-band
                  style={{ left: rect.x, top: rect.y, width: rect.width, height: ROW_HEIGHT_PX }} />
              ))}
              {blackoutShadingRects.map((rect) => (
                <div key={rect.key} className="pointer-events-none absolute top-0 bg-red-400/20" data-scheduling-blackout-band
                  style={{ left: rect.x, width: rect.width, height: board.lanes.length * ROW_HEIGHT_PX }} />
              ))}
              {measureBounds && (
                <div className="pointer-events-none absolute top-0 bottom-0 bg-amber-400/25" data-scheduling-measure-band
                  style={{
                    left: resolveColumn(measureBounds.minRealIdx) * weekWidth,
                    width: (resolveColumn(measureBounds.maxRealIdx) - resolveColumn(measureBounds.minRealIdx) + 1) * weekWidth,
                  }} />
              )}
              <svg className="pointer-events-none absolute inset-0" width={displayIndices.length * weekWidth} height={board.lanes.length * ROW_HEIGHT_PX}>
                <defs>
                  <marker id="scheduling-dependency-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                    <path d="M0,0 L10,5 L0,10 z" fill="#64748b" />
                  </marker>
                  <marker id="scheduling-dependency-arrow-critical" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                    <path d="M0,0 L10,5 L0,10 z" fill="#dc2626" />
                  </marker>
                </defs>
                {arrowSegments.map(({ dependency, points }) => {
                  const isCritical = criticalDependencyIds.has(dependency.id);
                  return (
                    <path key={dependency.id} d={points.d} fill="none"
                      stroke={isCritical ? "#dc2626" : "#64748b"} strokeWidth={isCritical ? "2.5" : "1.5"}
                      markerEnd={`url(#scheduling-dependency-arrow${isCritical ? "-critical" : ""})`} />
                  );
                })}
              </svg>
              {placedBlocks.map((block) => {
                const selectionIndex = selectedBlockIds.indexOf(block.id);
                const startColumn = resolveColumn(block.startIdx);
                // FR1/FR2: the next activity starting after this one in the
                // same lane bounds its overflow label -- the pill may extend
                // into empty lane space but must stop before the following
                // bar or diamond (see BlockElement). The value comes from the
                // precomputed nextStartColumnByBlockId lookup (O(1) read);
                // null means no successor, so the pill is unbounded.
                const nextStartColumn = nextStartColumnByBlockId.get(block.id) ?? null;
                // Phone Gantt slice 5: "progress on bars" -- the same merged progress
                // object the editor drawer reads (server CPM snapshot + any
                // this-session override), passed down so BlockElement can paint a
                // percent-complete fill without a second source of truth.
                const progress = { ...board.cpm?.byTaskCode?.[block.taskCode], ...progressOverrides[block.taskCode] };
                return (
                  <BlockElement key={block.id} block={block} weekWidth={weekWidth} laneIdx={laneIndexOf(board, block.laneId)}
                    startColumn={startColumn} nextStartColumn={nextStartColumn} onCriticalPath={criticalBlockIds.has(block.id)}
                    selected={selectionIndex !== -1} selectionOrder={selectedBlockIds.length > 1 && selectionIndex !== -1 ? selectionIndex + 1 : null}
                    readOnly={isCompactView} onSelect={() => setSelectedBlockIds([block.id])} progress={progress}
                    onMouseDownMove={(e) => startMoveBlock(e, block)} onMouseDownResize={(e) => startResizeBlock(e, block)}
                    onMouseDownResizeStart={(e) => startResizeBlockFromStart(e, block)}
                    onRename={() => handleRenameBlock(block)} onDelete={() => handleRemoveBlock(block)}
                    onContextMenu={(event) => handleBlockContextMenu(event, block)} />
                );
              })}
              {dataDateLineX !== null && (
                <div className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-blue-600" data-scheduling-data-date-line
                  title={`Data date: ${formatWeek(todayISO(0))}`} style={{ left: dataDateLineX }} />
              )}
            </div>
          </div>
        </div>
        {/* The inspector rail docks inside the main flex row so the timeline keeps
            the remaining width beside it; collapsing it gives the timeline full width.
            Phone viewing mode never renders it -- every inspector tab is an editor. */}
        {inspectorTab && !isCompactView && (
          <SchedulingInspector activeTab={inspectorTab} onSelectTab={setInspectorTab} onCollapse={() => setInspectorTab(null)}
            isOwner={isOwner} board={board} projectId={projectId} driftBadge={driftBadge}
            onBaselineCaptured={refreshDriftBadge}
            onAddCalendar={(input) => commitBoard((current) => addCalendar(current, input))}
            onRemoveCalendar={(calendarId) => commitBoard((current) => removeCalendar(current, calendarId))}
            onSetDefaultCalendar={(calendarId) => commitBoard((current) => setDefaultCalendar(current, calendarId))}
            onAddBlackout={(input) => commitBoard((current) => addBlackoutWindow(current, input))}
            onRemoveBlackout={(blackoutId) => commitBoard((current) => removeBlackoutWindow(current, blackoutId))}
            onResourcesChanged={refreshResources} onCostAccountsChanged={refreshCostAccounts} />
        )}
      </div>

      {selectedBlockIds.length > 1 && !isCompactView && (
        <MultiSelectLinkBar board={board} selectedBlockIds={selectedBlockIds}
          onLink={handleLinkSelectedInOrder} onClear={() => setSelectedBlockIds([])} />
      )}
      {selectedBlock && (
        // Phone Gantt slice 5: a tap now opens the SAME editor desktop uses (duration, %
        // complete, actual dates, dependency add/remove, WBS assignment, delete) -- never
        // the old Slice-1 read-only BlockDetailSheet, which is removed. `compact` only
        // changes layout/touch sizing inside DependencyDrawer; every handler below is the
        // identical one desktop already wires up, with allowWhileCompact added to the
        // commitBoard calls this editor itself is responsible for (drag/resize/palette-drop
        // remain blocked on phone through their own independent gates).
        <DependencyDrawer board={board} block={selectedBlock} onClose={() => setSelectedBlockIds([])}
          compact={isCompactView}
          onAddDependency={(predecessorId, successorId, relationshipType, lagDays) =>
            commitBoard((current) => addDependency(current, predecessorId, successorId, relationshipType, lagDays), { allowWhileCompact: true })}
          onRemoveDependency={(dependencyId) => commitBoard((current) => removeDependency(current, dependencyId), { allowWhileCompact: true })}
          onChangeDuration={(duration) => commitBoard((current) => resizeBlock(current, selectedBlock.id, duration), { allowWhileCompact: true })}
          onSelectBlock={(id) => setSelectedBlockIds([id])}
          progress={{ ...board.cpm?.byTaskCode?.[selectedBlock.taskCode], ...progressOverrides[selectedBlock.taskCode] }}
          onUpdateProgress={(patch) => updateBlockProgress(selectedBlock.taskCode, patch)}
          onAssignWbs={(wbsId) => commitBoard((current) => assignBlockToWbs(current, selectedBlock.id, wbsId), { allowWhileCompact: true })}
          onDeleteBlock={() => handleRemoveBlock(selectedBlock)}
          projectId={projectId} isOwner={isOwner} resources={resources} costAccounts={costAccounts} />
      )}
      {contextMenu && (
        <div className="fixed inset-0 z-[90]" onClick={() => setContextMenu(null)}
          onContextMenu={(e) => { e.preventDefault(); setContextMenu(null); }} data-scheduling-context-menu>
          <div style={{ left: contextMenu.x, top: contextMenu.y }} className="fixed z-[91] w-52 rounded-xl border border-slate-200 bg-white p-2 shadow-xl"
            onClick={(e) => e.stopPropagation()}>
            <button type="button" onClick={() => { handleLinkSelectedInOrder(); setContextMenu(null); }}
              className="block w-full rounded-lg px-3 py-2 text-left text-sm font-bold text-slate-950 hover:bg-slate-100">
              Link activities ({selectedBlockIds.length})
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

function Field({ label, children }) {
  return <div className="flex flex-col gap-0.5"><label className="text-[10px] font-bold uppercase tracking-wide text-slate-400">{label}</label>{children}</div>;
}

// Phone header (Slice 1, layout fixed Slice 3; Slice 5: tapping a bar now opens a real
// editor, so the blanket "View-only" pill would be a lie -- it's replaced by the exact
// same "Read-only example" badge and Saving…/Saved status desktop already shows, both
// conditioned on the same isOwner/saveStatus desktop reads). The name is text, not an
// input, and the date form stays on desktop -- nothing in the header itself writes.
function CompactHeader({ projectId, projectName, startDate, endDate, onOpenViewOptions, viewOptionsOpen, triggerRef, onGoToDataDate, isOwner, saveStatus }) {
  return (
    <div className="shrink-0 border-b border-slate-200 bg-slate-950 px-3 py-2 text-white" data-scheduling-compact-header>
      <h1 className="text-sm leading-tight font-black" title={projectName}>{projectName}</h1>
      <div className="mt-1.5 flex flex-wrap items-center gap-2">
        {!isOwner && (
          <span title="A shared reference example -- your edits here won't be saved" data-scheduling-readonly-badge
            className="shrink-0 rounded-full bg-amber-900/60 px-2.5 py-1 text-[10px] font-bold text-amber-200">Read-only example</span>
        )}
        <button type="button" onClick={onGoToDataDate} title="Scroll the timeline to today" style={{ minHeight: COMPACT_TOUCH_TARGET_PX }}
          className="shrink-0 rounded border border-slate-700 px-3 text-xs font-bold">Today</button>
        <button ref={triggerRef} type="button" onClick={onOpenViewOptions} aria-expanded={viewOptionsOpen} aria-controls="scheduling-view-options"
          style={{ minHeight: COMPACT_TOUCH_TARGET_PX }} className="shrink-0 rounded border border-slate-700 px-3 text-xs font-bold">View options</button>
        <Link href={`/forge/scheduling/${projectId}/activities`} style={{ minHeight: COMPACT_TOUCH_TARGET_PX }}
          className="flex shrink-0 items-center rounded border border-slate-700 px-3 text-xs font-bold">Activities</Link>
        <Link href={`/forge/scheduling/${projectId}/wbs`} style={{ minHeight: COMPACT_TOUCH_TARGET_PX }}
          className="flex shrink-0 items-center rounded border border-slate-700 px-3 text-xs font-bold">WBS</Link>
        {saveStatus && <span role="status" className="shrink-0 font-mono text-[11px] text-emerald-400">{saveStatus}</span>}
      </div>
      <p className="mt-1 truncate text-[11px] text-slate-400">
        {formatWeek(startDate)} – {formatWeek(endDate)} · Data date {formatWeek(todayISO())}
      </p>
      <p className="mt-0.5 text-[11px] font-bold text-slate-300">Tap a bar to edit it</p>
    </div>
  );
}

// Phone view-options drawer (Slice 1; Slice 5 adds button zoom): these controls are still
// view-only -- zoom, Fit to project, hide empty weeks, critical path, back to Projects.
// Editing an activity now happens by tapping its bar, not from here. A bottom sheet over
// the board; Escape or Close dismisses it and returns focus to the trigger. Every control
// here writes local state only (see handleFitToProject) -- never a board save.
function CompactViewOptions({ weekWidth, onZoomChange, onFit, hideEmptyWeeks, onHideEmptyWeeksChange, showCriticalPath, onShowCriticalPathChange, onClose, triggerRef }) {
  const panelRef = useRef(null);
  useEffect(() => {
    const panel = panelRef.current;
    // Capture the trigger node now: triggerRef.current may point elsewhere by
    // the time the cleanup runs, and reading a ref in cleanup is a lint error.
    const trigger = triggerRef?.current;
    panel?.querySelector("button, input, select, a[href]")?.focus();
    function onKeyDown(event) {
      if (event.key === "Escape") { event.preventDefault(); onClose(); return; }
      if (event.key !== "Tab" || !panel) return;
      const focusables = [...panel.querySelectorAll("button, input, select, a[href]")].filter((el) => !el.disabled);
      if (!focusables.length) return;
      const firstEl = focusables[0];
      const lastEl = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === firstEl) { event.preventDefault(); lastEl.focus(); }
      else if (!event.shiftKey && document.activeElement === lastEl) { event.preventDefault(); firstEl.focus(); }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      trigger?.focus();
    };
  }, [onClose, triggerRef]);
  return (
    <>
      <div className="fixed inset-0 z-40 bg-slate-950/40" onClick={onClose} aria-hidden="true" />
      <div ref={panelRef} id="scheduling-view-options" role="dialog" aria-modal="true" aria-label="View options"
        data-scheduling-view-options
        className="fixed inset-x-0 bottom-0 z-50 rounded-t-2xl border border-slate-200 bg-white p-4 shadow-xl">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-black">View options</h2>
          <button type="button" onClick={onClose} style={{ minHeight: COMPACT_TOUCH_TARGET_PX, minWidth: COMPACT_TOUCH_TARGET_PX }}
            className="rounded border border-slate-300 px-2.5 text-xs font-bold">Close ✕</button>
        </div>
        <p className="mt-1 text-xs text-slate-500">These settings only change what you see — tap a bar on the chart to edit an activity.</p>
        <div className="mt-3 flex flex-col gap-3">
          <div>
            <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500">Zoom</p>
            <div className="mt-1.5 flex items-center gap-2" data-scheduling-zoom-presets>
              {Object.entries(PHONE_ZOOM_PRESETS).map(([presetName, presetWidth]) => (
                <button key={presetName} type="button" onClick={() => onZoomChange(presetWidth)} aria-pressed={weekWidth === presetWidth}
                  style={{ minHeight: COMPACT_TOUCH_TARGET_PX, minWidth: COMPACT_TOUCH_TARGET_PX }}
                  className={`flex-1 rounded-lg border px-3 text-sm font-bold capitalize ${weekWidth === presetWidth ? "border-sky-600 bg-sky-50 text-sky-800" : "border-slate-300 text-slate-700"}`}>
                  {presetName}
                </button>
              ))}
            </div>
            <label className="mt-2 flex items-center gap-2 text-xs font-bold text-slate-600">
              Fine-tune
              <input type="range" min={MIN_ZOOM_PX} max={MAX_ZOOM_PX} value={weekWidth}
                onChange={(e) => onZoomChange(Number(e.target.value))} className="min-w-0 flex-1" style={{ minHeight: COMPACT_TOUCH_TARGET_PX }} />
              <span className="font-mono text-slate-500">{weekWidth}px</span>
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={onFit} style={{ minHeight: COMPACT_TOUCH_TARGET_PX }} className="rounded border border-slate-300 px-3 text-xs font-bold">Fit to project</button>
            <label className="flex items-center gap-1.5 text-xs font-bold text-slate-600" style={{ minHeight: COMPACT_TOUCH_TARGET_PX }}>
              <input type="checkbox" checked={hideEmptyWeeks} onChange={(e) => onHideEmptyWeeksChange(e.target.checked)} style={{ width: 20, height: 20 }} />
              Hide empty weeks
            </label>
            <label className="flex items-center gap-1.5 text-xs font-bold text-slate-600" style={{ minHeight: COMPACT_TOUCH_TARGET_PX }}
              title="Real CPM: calendars, lag, relationship types and constraints all factored in. Highlights every block on a critical path, not just one.">
              <input type="checkbox" checked={showCriticalPath} onChange={(e) => onShowCriticalPathChange(e.target.checked)} style={{ width: 20, height: 20 }} />
              Critical path
            </label>
          </div>
          <Link href="/forge/scheduling" style={{ minHeight: COMPACT_TOUCH_TARGET_PX }}
            className="flex items-center justify-center rounded-lg bg-slate-950 px-3 text-center text-sm font-bold text-white">← Back to Projects</Link>
        </div>
      </div>
    </>
  );
}

// SCHED-11: schedulingCycleDiagnosis.js already traced the loop and ranked which link to remove --
// this just renders that verdict. Visible to every viewer (a non-owner can already see dependencies/
// critical path), but the actual "remove this link" action is owner-gated, same as every other write
// in this board.
// Success auto-dismisses after 5s (see handleImportExcel); an error stays until the user
// dismisses it or tries another import -- a validation failure can be a long list (one entry per
// bad row/cell), which needs to stay readable, not flash by like a toast.
// SCHED-20: shown once usePersistedBoard flags a 409 (someone else -- another tab, another
// user -- saved this project after the copy the browser currently has). No dismiss button:
// autosave is already stopped at this point (see usePersistedBoard), so silently dismissing
// this without reloading would leave the user editing a board that can never save again.
function SaveConflictBanner({ message, onReload }) {
  return (
    <div className="border-b border-red-200 bg-red-50 px-4 py-2.5" data-scheduling-conflict-banner>
      <div className="flex items-center justify-between gap-4">
        <p className="text-xs font-black text-red-800">{message}</p>
        <button type="button" onClick={onReload}
          className="shrink-0 rounded border border-red-300 bg-white px-3 py-1 text-xs font-bold text-red-800 hover:bg-red-100">
          Reload
        </button>
      </div>
    </div>
  );
}

function ImportExcelStatusBanner({ status, onDismiss }) {
  const isError = status.type === "error";
  return (
    <div className={`border-b px-4 py-2.5 ${isError ? "border-red-200 bg-red-50" : "border-emerald-200 bg-emerald-50"}`} data-scheduling-import-excel-status>
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className={`text-xs font-black ${isError ? "text-red-800" : "text-emerald-800"}`}>{isError ? status.errors[0] ?? status.message : status.message}</p>
          {isError && status.errors.length > 1 && (
            <ul className="mt-1 list-inside list-disc space-y-0.5 text-xs text-red-700">
              {status.errors.slice(1).map((error) => <li key={error}>{error}</li>)}
            </ul>
          )}
        </div>
        <button type="button" onClick={onDismiss}
          className={`shrink-0 text-xs font-bold ${isError ? "text-red-700 hover:text-red-900" : "text-emerald-700 hover:text-emerald-900"}`}>
          Dismiss
        </button>
      </div>
    </div>
  );
}

function CycleConflictBanner({ cycleDiagnoses, isOwner, onRemoveDependency }) {
  return (
    <div className="border-b border-red-200 bg-red-50 px-4 py-2.5" data-scheduling-cycle-banner>
      {cycleDiagnoses.map((cycle, index) => (
        <div key={cycle.edges.map((edge) => edge.id).join(",")} className={index > 0 ? "mt-2" : ""}>
          <p className="text-xs font-black text-red-800">
            Circular dependency: {cycle.taskCodes.join(" → ")} — these activities are excluded from schedule calculation until it&apos;s broken.
          </p>
          {cycle.suggestion && (
            <p className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-red-700">
              <span>Suggested fix: remove {cycle.suggestion.dependency.predecessor_task_code} → {cycle.suggestion.dependency.successor_task_code} ({cycle.suggestion.reason})</span>
              {isOwner && (
                <button type="button" onClick={() => onRemoveDependency(cycle.suggestion.dependency.id)}
                  className="rounded-full border border-red-300 bg-white px-2.5 py-0.5 text-xs font-bold text-red-800 hover:bg-red-100">
                  Remove this link
                </button>
              )}
            </p>
          )}
        </div>
      ))}
    </div>
  );
}

// Sits to the right of Zoom in the topbar. Dropdowns (not a full swatch grid or a size
// stepper) to keep it compact -- applies to every currently selected block at once.
function TextStyleToolbar({ disabled, activeBlock, onChange }) {
  const activeFontSize = activeBlock?.fontSize ?? "";
  const activeColor = activeBlock?.textColor ?? "";
  const activeBold = activeBlock?.bold ?? true;
  const selectClass = "rounded border border-slate-700 bg-slate-800 px-2 py-1 text-xs text-white disabled:opacity-40";
  return (
    <Field label="Text">
      <div className="flex items-center gap-1.5">
        <select disabled={disabled} value={activeFontSize} title="Text size"
          onChange={(e) => onChange({ fontSize: e.target.value === "" ? null : Number(e.target.value) })} className={selectClass}>
          <option value="">Size…</option>
          {TEXT_SIZE_OPTIONS.map((option) => <option key={option.label} value={option.value}>{option.label}</option>)}
        </select>
        <select disabled={disabled} value={activeColor} title="Text color"
          onChange={(e) => onChange({ textColor: e.target.value === "" ? null : e.target.value })} className={selectClass}>
          {TEXT_COLOR_OPTIONS.map((option) => <option key={option.label} value={option.value ?? ""}>{option.label}</option>)}
        </select>
        <button type="button" disabled={disabled} title="Toggle bold" aria-pressed={activeBold}
          onClick={() => onChange({ bold: !activeBold })}
          className={`rounded border px-2.5 py-1 text-xs font-black disabled:opacity-40 ${activeBold ? "border-amber-400 bg-amber-500 text-slate-950" : "border-slate-700 bg-slate-800 text-white"}`}>
          B
        </button>
      </div>
    </Field>
  );
}

function MultiSelectLinkBar({ board, selectedBlockIds, onLink, onClear }) {
  const blockById = (id) => board.blocks.find((candidate) => candidate.id === id);
  const chain = selectedBlockIds.map((id) => blockById(id)).filter(Boolean);
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-3 border-t border-slate-200 bg-slate-50 px-4 py-2.5" data-scheduling-multi-select-bar>
      <span className="text-xs font-bold text-slate-600">{chain.length} blocks selected in order:</span>
      <span className="flex flex-wrap items-center gap-1 font-mono text-xs text-slate-500">
        {chain.map((block, index) => (
          <span key={block.id}>{block.taskCode}{index < chain.length - 1 ? " →" : ""}</span>
        ))}
      </span>
      <div className="flex-1" />
      <button type="button" onClick={onLink} className="rounded bg-slate-950 px-3 py-1.5 text-xs font-bold text-white">Link in order (FS)</button>
      <button type="button" onClick={onClear} className="text-xs font-bold text-slate-400 hover:text-slate-700">Clear selection</button>
    </div>
  );
}

function BlockElement({ block, weekWidth, laneIdx, startColumn, nextStartColumn, selected, selectionOrder, onCriticalPath, onMouseDownMove, onMouseDownResize, onMouseDownResizeStart, onRename, onDelete, onContextMenu, readOnly, onSelect, progress }) {
  const selectedRing = selected ? "ring-2 ring-sky-500 ring-offset-1" : "";
  const criticalBorder = onCriticalPath ? "border-red-600" : "border-slate-900";
  // Phone Gantt slice 5: "progress visible on bars" -- the same percent-complete/actual-date
  // fields the editor drawer and ProgressStatusChip already derive status from, painted
  // directly on the bar/diamond so progress reads at a glance without opening the editor.
  // Desktop keeps its existing chrome untouched (gated on readOnly, i.e. compact-only) --
  // this is additive to the phone Gantt this slice is about, not a desktop redesign.
  const progressStatus = readOnly ? deriveActivityStatus({ percentComplete: progress?.percentComplete, actualStart: progress?.actualStart, actualFinish: progress?.actualFinish, milestone: block.milestone }) : null;
  const progressPercent = Math.max(0, Math.min(100, Number(progress?.percentComplete) || 0));
  function handleContextMenu(event) {
    event.preventDefault();
    // Phone viewing mode has no context menu -- a long-press must never copy or
    // open the link-activities menu (both are writes or write-adjacent).
    if (!readOnly) onContextMenu(event);
  }
  if (block.milestone) {
    return (
      <div data-block-id={block.id} onMouseDown={readOnly ? undefined : onMouseDownMove} onClick={readOnly ? onSelect : undefined} onContextMenu={handleContextMenu}
        className={`group absolute flex items-center justify-center ${readOnly ? "cursor-pointer" : "cursor-grab"}`}
        style={{ left: startColumn * weekWidth, top: laneIdx * ROW_HEIGHT_PX, width: weekWidth, height: ROW_HEIGHT_PX }}>
        <div data-scheduling-progress-fill data-progress-status={progressStatus || undefined}
          className={`h-5 w-5 rotate-45 rounded-[1px] border-2 ${criticalBorder} shadow ${selectedRing}`}
          style={{ background: progressStatus === "complete" ? PROGRESS_FILL_COLORS.complete : MILESTONE_COLOR }} />
        <div onDoubleClick={readOnly ? undefined : onRename} className="absolute left-[26px] rounded bg-white/85 px-1 whitespace-nowrap"
          style={{ fontSize: `${block.fontSize || 11}px`, fontWeight: block.bold ? 700 : 400, color: block.textColor || "#1e293b" }}>
          <span className="mr-1 font-mono opacity-70">{block.taskCode}</span>{block.label}
        </div>
        {selectionOrder && <SelectionOrderBadge order={selectionOrder} />}
        {!readOnly && (
        <span data-role="delete" onClick={(e) => { e.stopPropagation(); onDelete(); }}
          className="absolute -top-1.5 -right-1.5 hidden h-4 w-4 cursor-pointer rounded-full bg-slate-800 text-center text-[11px] leading-4 text-white group-hover:block">✕</span>
        )}
      </div>
    );
  }
  const barWidth = block.duration * weekWidth - 4;
  const barHeight = ROW_HEIGHT_PX - 10;
  const fontSize = fitBlockFontSizePx(block.label, barWidth, barHeight, block.fontSize);
  // Phone: a label that can't fit inside its bar at the fitted size used to wrap
  // vertically inside a ~5px bar ("A 1 0 1 0 L o t ..."). On phone it renders
  // horizontally beside the bar instead, on the same white pill milestone labels
  // use, at the base size -- the bar itself and the tap-to-view behavior are
  // unchanged. Desktop keeps the in-bar wrapping exactly as before.
  const labelText = `${block.taskCode} ${block.label}`;
  const labelOverflowsBar = readOnly && labelText.length * fontSize * AVG_CHAR_WIDTH_RATIO > barWidth - 16;
  const labelFontSize = labelOverflowsBar ? (block.fontSize || BASE_BLOCK_FONT_SIZE_PX) : fontSize;
  // FR1: an overflow pill is bounded by the gap to the next same-lane
  // activity. The pill starts 8px inside the bar (the bar's px-2) and must
  // stop 2px short of the next block's left edge, so it can never paint over
  // the following bar, diamond, or label. No successor means no bound, and
  // the full pill shows as before. A pill narrower than a 5-character task
  // code plus an ellipsis carries no information, so it is suppressed
  // entirely -- the full name stays available in the tap-to-view detail
  // sheet. Desktop never reaches this branch: labelOverflowsBar is false
  // there (readOnly is the compact view).
  const labelMaxWidthPx = labelOverflowsBar && nextStartColumn !== null && nextStartColumn !== undefined
    ? Math.max(0, (nextStartColumn - startColumn) * weekWidth - 12)
    : null;
  const minPillWidthPx = Math.ceil(6 * labelFontSize * AVG_CHAR_WIDTH_RATIO) + 8;
  const suppressOverflowLabel = labelMaxWidthPx !== null && labelMaxWidthPx < minPillWidthPx;
  return (
    <div data-block-id={block.id} onMouseDown={readOnly ? undefined : onMouseDownMove} onClick={readOnly ? onSelect : undefined} onContextMenu={handleContextMenu}
      className={`group absolute flex items-center rounded-md px-2 text-slate-950 shadow ${readOnly ? "cursor-pointer" : "cursor-grab"} ${onCriticalPath ? "border-2 border-red-600" : "border border-black/15"} ${selectedRing}`}
      style={{ left: startColumn * weekWidth + 2, top: laneIdx * ROW_HEIGHT_PX + 5, width: barWidth, height: barHeight, background: colorForCategory(block.category) }}>
      {/* min-w-0 lets this flex child actually shrink below its unwrapped text width -- without it,
          flexbox's default min-width:auto keeps it at max-content size and text never wraps. */}
      {/* The overflow pill needs shrink-0 as well: with overflow-hidden its automatic minimum
          size is 0, so flex-shrink would otherwise clip it to the bar instead of letting it
          extend into the gap up to maxWidth. */}
      {!suppressOverflowLabel && (
      <span data-scheduling-block-label onDoubleClick={readOnly ? undefined : onRename} title={labelMaxWidthPx !== null ? labelText : undefined}
        className={labelOverflowsBar ? "rounded bg-white/85 px-1 whitespace-nowrap overflow-hidden text-ellipsis shrink-0" : "min-w-0 break-words"}
        style={{ fontSize: `${labelFontSize}px`, lineHeight: 1.15, fontWeight: block.bold ? 700 : 400, color: block.textColor || undefined, ...(labelMaxWidthPx !== null ? { maxWidth: `${labelMaxWidthPx}px` } : {}) }}>
        <span className="mr-1 font-mono opacity-60">{block.taskCode}</span>{block.label}
      </span>
      )}
      {!readOnly && (
      <>
      <div data-role="resize-handle-start" onMouseDown={onMouseDownResizeStart} className="absolute top-0 bottom-0 left-0 w-2.5 cursor-ew-resize" />
      <div data-role="resize-handle" onMouseDown={onMouseDownResize} className="absolute top-0 right-0 bottom-0 w-2.5 cursor-ew-resize" />
      </>
      )}
      {selectionOrder && <SelectionOrderBadge order={selectionOrder} />}
      {readOnly && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[3px] overflow-hidden rounded-b-md bg-black/10" data-scheduling-progress-fill-track>
          <div data-scheduling-progress-fill data-progress-status={progressStatus} data-progress-percent={progressPercent}
            className="h-full" style={{ width: `${progressPercent}%`, background: PROGRESS_FILL_COLORS[progressStatus] }} />
        </div>
      )}
      {!readOnly && (
      <span data-role="delete" onClick={(e) => { e.stopPropagation(); onDelete(); }}
        className="absolute -top-1.5 -right-1.5 hidden h-4 w-4 cursor-pointer rounded-full bg-slate-800 text-center text-[11px] leading-4 text-white group-hover:block">✕</span>
      )}
    </div>
  );
}

const PROGRESS_FILL_COLORS = Object.freeze({
  not_started: "#94a3b8",
  in_progress: "#f59e0b",
  complete: "#10b981",
});

function SelectionOrderBadge({ order }) {
  return (
    <span className="absolute -top-1.5 -left-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-sky-600 text-[10px] font-black text-white">
      {order}
    </span>
  );
}

// Flat, depth-prefixed WBS node list for the assignment dropdown below -- same flattening
// ActivitiesPage.jsx already does locally for its own WBS-element select.
function flattenWbsNodesForSelect(nodes, parentId = null, depth = 0) {
  return nodes.filter((node) => node.parentId === parentId).sort((a, b) => a.order - b.order)
    .flatMap((node) => [{ id: node.id, name: node.name, depth }, ...flattenWbsNodesForSelect(nodes, node.id, depth + 1)]);
}

const PROGRESS_STATUS_BADGE_CLASSES = Object.freeze({
  not_started: "bg-slate-100 text-slate-500",
  in_progress: "bg-amber-100 text-amber-700",
  complete: "bg-emerald-100 text-emerald-700",
});

function ProgressStatusChip({ block, progress }) {
  const basis = { percentComplete: progress?.percentComplete, actualStart: progress?.actualStart, actualFinish: progress?.actualFinish, milestone: block.milestone };
  const status = deriveActivityStatus(basis);
  const remaining = remainingDurationWeeks({ ...basis, duration: block.duration });
  return (
    <span className="flex items-center gap-1.5 text-xs font-bold text-slate-600" data-scheduling-progress-status>
      <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${PROGRESS_STATUS_BADGE_CLASSES[status]}`}>{ACTIVITY_STATUS_LABELS[status]}</span>
      {remaining > 0 && <span className="text-slate-400">{remaining}wk remaining</span>}
    </span>
  );
}

function DependencyDrawer({ board, block, onClose, onAddDependency, onRemoveDependency, onChangeDuration, onSelectBlock, progress, onUpdateProgress, onAssignWbs, onDeleteBlock, compact, projectId, isOwner, resources, costAccounts }) {
  const [direction, setDirection] = useState("predecessor");
  const [targetId, setTargetId] = useState("");
  const [relationshipType, setRelationshipType] = useState("FS");
  const [lagDays, setLagDays] = useState(0);
  const [durationDraft, setDurationDraft] = useState(String(block.duration));
  const [percentDraft, setPercentDraft] = useState(String(progress?.percentComplete ?? 0));
  // Phone Gantt slice 5: percent-complete/actual-date edits are a direct relational PATCH
  // with no board-jsonb round-trip (see updateBlockProgress in the parent), so they never
  // reach the board-wide Saving…/Saved indicator -- confirmed pre-existing gap, carried
  // forward on desktop (see slice 4's result notes). On phone, where this drawer is now the
  // ONLY way to make this edit, Jason's plain-words-confirmation rule applies directly, so
  // this reports success/failure by name here. compact-gated so desktop's existing,
  // already-disclosed behavior doesn't change.
  const [progressSaveStatus, setProgressSaveStatus] = useState("");
  const progressSaveTimerRef = useRef(null);
  // Phone Gantt slice 5: delete has no Undo safety net on phone (handleUndo/handleRedo stay
  // desktop-only), so the editor's own Delete button confirms by name first. Desktop's
  // existing hover-icon delete (BlockElement) is unaffected -- it keeps relying on Ctrl+Z,
  // exactly as before.
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  useEffect(() => setDurationDraft(String(block.duration)), [block.id, block.duration]);
  // Syncs the draft input when a different block is selected or its saved percent complete
  // changes elsewhere (e.g. another tab) -- matches the existing durationDraft sync effect above.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => setPercentDraft(String(progress?.percentComplete ?? 0)), [block.id, progress?.percentComplete]);
  useEffect(() => () => clearTimeout(progressSaveTimerRef.current), []);

  function reportProgressSave(ok) {
    if (!compact) return;
    setProgressSaveStatus(ok ? `Saved ${block.label}` : `Couldn't save ${block.label} — try again`);
    clearTimeout(progressSaveTimerRef.current);
    progressSaveTimerRef.current = setTimeout(() => setProgressSaveStatus(""), 2500);
  }

  async function commitPercent(nextValue) {
    const parsed = Math.max(0, Math.min(100, Math.round(Number(nextValue ?? percentDraft)) || 0));
    setPercentDraft(String(parsed));
    if (parsed === (progress?.percentComplete ?? 0)) return;
    reportProgressSave(await onUpdateProgress({ percentComplete: parsed }));
  }

  async function handleActualDateChange(field, value) {
    reportProgressSave(await onUpdateProgress({ [field]: value }));
  }

  const { predecessors, successors } = dependenciesForBlock(board, block.id);
  const suggestions = suggestPredecessors(board, block.id);
  const successorSuggestions = suggestSuccessors(board, block.id);
  const blockById = (id) => board.blocks.find((candidate) => candidate.id === id);
  const excluded = new Set((direction === "predecessor" ? predecessors : successors)
    .map((dependency) => (direction === "predecessor" ? dependency.predecessorId : dependency.successorId)));
  const candidates = board.blocks.filter((candidate) => candidate.id !== block.id && !excluded.has(candidate.id));

  function handleAdd() {
    if (!targetId) return;
    if (direction === "predecessor") onAddDependency(targetId, block.id, relationshipType, Number(lagDays) || 0);
    else onAddDependency(block.id, targetId, relationshipType, Number(lagDays) || 0);
    setTargetId("");
  }

  function commitDuration(nextValue) {
    const parsed = Math.max(1, Number(nextValue ?? durationDraft) || 1);
    setDurationDraft(String(parsed));
    if (parsed !== block.duration) onChangeDuration(parsed);
  }

  // Phone Gantt slice 5: same state, same handlers, same server calls as the desktop
  // return below -- this branch only changes layout and control sizing so every tap
  // target clears Jason's 44px floor (COMPACT_TOUCH_TARGET_PX), per the brief. Resources
  // & costs (BlockResourcesPanel) are the one capability NOT carried over here: it's a
  // dense, owner-only cost-entry grid the brief's touch-target rule would otherwise force
  // a rushed rework of, so it's marked unavailable (BUILD_CONTRACT §4) rather than shipped
  // half-sized -- open the project on desktop for that panel.
  if (compact) {
    return (
      <div className="max-h-[70dvh] shrink-0 overflow-y-auto border-t border-slate-200 bg-white p-4" data-scheduling-drawer data-scheduling-drawer-compact>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="truncate text-base font-black"><span className="mr-2 font-mono text-slate-500">{block.taskCode}</span>{block.label}</h3>
            <div className="mt-1"><ProgressStatusChip block={block} progress={progress} /></div>
          </div>
          <button type="button" onClick={onClose} style={{ minHeight: COMPACT_TOUCH_TARGET_PX, minWidth: COMPACT_TOUCH_TARGET_PX }}
            className="shrink-0 rounded border border-slate-300 text-sm font-bold text-slate-600">Close ✕</button>
        </div>

        {block.milestone ? (
          <p className="mt-3 text-xs font-bold uppercase tracking-wide text-slate-500">Milestone · 0 duration</p>
        ) : (
          <div className="mt-3">
            <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500">Duration (weeks)</p>
            <div className="mt-1.5 flex items-center gap-2">
              <button type="button" onClick={() => commitDuration(Number(durationDraft) - 1)} style={{ minHeight: COMPACT_TOUCH_TARGET_PX, minWidth: COMPACT_TOUCH_TARGET_PX }}
                className="rounded-lg border border-slate-300 text-lg font-black text-slate-700" aria-label="Decrease duration">−</button>
              <input type="number" min={1} inputMode="numeric" value={durationDraft} onChange={(e) => setDurationDraft(e.target.value)}
                onBlur={() => commitDuration()} style={{ minHeight: COMPACT_TOUCH_TARGET_PX }}
                className="w-20 flex-1 rounded border border-slate-300 px-3 text-center text-base" data-scheduling-duration-input />
              <button type="button" onClick={() => commitDuration(Number(durationDraft) + 1)} style={{ minHeight: COMPACT_TOUCH_TARGET_PX, minWidth: COMPACT_TOUCH_TARGET_PX }}
                className="rounded-lg border border-slate-300 text-lg font-black text-slate-700" aria-label="Increase duration">+</button>
            </div>
          </div>
        )}

        <div className="mt-3">
          <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500">% complete</p>
          <div className="mt-1.5 flex items-center gap-2">
            <button type="button" onClick={() => commitPercent(Math.max(0, Number(percentDraft) - 10))}
              style={{ minHeight: COMPACT_TOUCH_TARGET_PX, minWidth: COMPACT_TOUCH_TARGET_PX }}
              className="rounded-lg border border-slate-300 text-base font-black text-slate-700" aria-label="Decrease percent complete">−10</button>
            <input type="number" min={0} max={100} inputMode="numeric" value={percentDraft} onChange={(e) => setPercentDraft(e.target.value)}
              onBlur={() => commitPercent()} style={{ minHeight: COMPACT_TOUCH_TARGET_PX }}
              className="w-20 flex-1 rounded border border-slate-300 px-3 text-center text-base" data-scheduling-percent-input />
            <button type="button" onClick={() => commitPercent(Math.min(100, Number(percentDraft) + 10))}
              style={{ minHeight: COMPACT_TOUCH_TARGET_PX, minWidth: COMPACT_TOUCH_TARGET_PX }}
              className="rounded-lg border border-slate-300 text-base font-black text-slate-700" aria-label="Increase percent complete">+10</button>
          </div>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-1 text-xs font-bold text-slate-600">
            Actual start
            <input type="date" value={progress?.actualStart || ""} onChange={(e) => handleActualDateChange("actualStart", e.target.value)}
              style={{ minHeight: COMPACT_TOUCH_TARGET_PX }} className="rounded border border-slate-300 px-2 text-sm" data-scheduling-actual-start-input />
          </label>
          <label className="flex flex-col gap-1 text-xs font-bold text-slate-600">
            Actual finish
            <input type="date" value={progress?.actualFinish || ""} onChange={(e) => handleActualDateChange("actualFinish", e.target.value)}
              style={{ minHeight: COMPACT_TOUCH_TARGET_PX }} className="rounded border border-slate-300 px-2 text-sm" data-scheduling-actual-finish-input />
          </label>
        </div>
        {progressSaveStatus && <p role="status" className="mt-1.5 text-xs font-bold text-emerald-700" data-scheduling-progress-save-status>{progressSaveStatus}</p>}
        {progress?.earlyStart && (
          <p className="mt-1.5 text-[11px] text-slate-400">
            CPM: {progress.earlyStart} &rarr; {progress.earlyFinish}
            {progress.totalFloatDays != null && ` · ${progress.totalFloatDays}d float`}
            {progress.isCritical && " · critical"}
          </p>
        )}

        {board.wbs.nodes.length > 0 && (
          <label className="mt-3 flex flex-col gap-1 text-xs font-bold text-slate-600">
            WBS element
            <select value={block.wbsId || ""} onChange={(e) => onAssignWbs(e.target.value || null)}
              style={{ minHeight: COMPACT_TOUCH_TARGET_PX }} className="rounded border border-slate-300 px-2 text-sm" data-scheduling-wbs-assign-select>
              <option value="">Not WBS-assigned</option>
              {flattenWbsNodesForSelect(board.wbs.nodes).map((node) => (
                <option key={node.id} value={node.id}>{"— ".repeat(node.depth)}{node.name}</option>
              ))}
            </select>
          </label>
        )}

        {isOwner && (
          <p className="mt-3 rounded-lg bg-slate-50 p-2.5 text-[11px] text-slate-500" data-scheduling-resources-unavailable-phone>
            Resources &amp; costs aren&apos;t shown on phone yet — open this project on desktop to manage them.
          </p>
        )}

        <div className="mt-3 grid gap-3">
          <CompactDependencyList title="Predecessors" dependencies={predecessors} blockById={blockById} idField="predecessorId" onRemove={onRemoveDependency} onGoTo={onSelectBlock} />
          <CompactDependencyList title="Successors" dependencies={successors} blockById={blockById} idField="successorId" onRemove={onRemoveDependency} onGoTo={onSelectBlock} />
        </div>

        {(suggestions.length > 0 || successorSuggestions.length > 0) && (
          <div className="mt-3 flex flex-col gap-2">
            {suggestions.length > 0 && (
              <div>
                <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500">Suggested predecessors</p>
                <div className="mt-1.5 flex flex-col gap-1.5">
                  {suggestions.map((candidate) => (
                    <button key={candidate.id} type="button" onClick={() => onAddDependency(candidate.id, block.id, "FS", 0)}
                      style={{ minHeight: COMPACT_TOUCH_TARGET_PX }}
                      className="rounded-lg border border-emerald-300 bg-emerald-50 px-3 text-left text-sm font-bold text-emerald-800">
                      + {candidate.taskCode} {candidate.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {successorSuggestions.length > 0 && (
              <div>
                <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500">Suggested successors</p>
                <div className="mt-1.5 flex flex-col gap-1.5">
                  {successorSuggestions.map((candidate) => (
                    <button key={candidate.id} type="button" onClick={() => onAddDependency(block.id, candidate.id, "FS", 0)}
                      style={{ minHeight: COMPACT_TOUCH_TARGET_PX }}
                      className="rounded-lg border border-emerald-300 bg-emerald-50 px-3 text-left text-sm font-bold text-emerald-800">
                      + {candidate.taskCode} {candidate.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        <div className="mt-3 flex flex-col gap-2 rounded-lg bg-slate-50 p-2.5">
          <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500">Add a link</p>
          <select value={direction} onChange={(e) => setDirection(e.target.value)} style={{ minHeight: COMPACT_TOUCH_TARGET_PX }} className="rounded border border-slate-300 px-2 text-sm">
            <option value="predecessor">Predecessor of this</option>
            <option value="successor">Successor of this</option>
          </select>
          <select value={targetId} onChange={(e) => setTargetId(e.target.value)} style={{ minHeight: COMPACT_TOUCH_TARGET_PX }} className="rounded border border-slate-300 px-2 text-sm">
            <option value="">Select a block…</option>
            {candidates.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.taskCode} {candidate.label}</option>)}
          </select>
          <div className="flex gap-2">
            <select value={relationshipType} onChange={(e) => setRelationshipType(e.target.value)} style={{ minHeight: COMPACT_TOUCH_TARGET_PX }}
              className="flex-1 rounded border border-slate-300 px-2 text-sm">
              {RELATIONSHIP_TYPES.map((type) => <option key={type} value={type}>{type}</option>)}
            </select>
            <input type="number" value={lagDays} onChange={(e) => setLagDays(e.target.value)} placeholder="Lag days"
              style={{ minHeight: COMPACT_TOUCH_TARGET_PX }} className="w-24 rounded border border-slate-300 px-2 text-center text-sm" />
          </div>
          <button type="button" onClick={handleAdd} disabled={!targetId} style={{ minHeight: COMPACT_TOUCH_TARGET_PX }}
            className="rounded-lg bg-slate-950 text-sm font-bold text-white disabled:opacity-50" data-scheduling-add-link-button>Add link</button>
        </div>

        <button type="button" onClick={() => setConfirmingDelete(true)} style={{ minHeight: COMPACT_TOUCH_TARGET_PX }}
          className="mt-4 w-full rounded-lg border-2 border-red-600 text-sm font-bold text-red-700" data-scheduling-delete-block-button>
          Delete this activity
        </button>

        {confirmingDelete && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4" onClick={() => setConfirmingDelete(false)} data-scheduling-delete-confirm>
            <div className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
              <h3 className="text-sm font-black text-slate-950">Delete &quot;{block.label}&quot;?</h3>
              <p className="mt-2 text-sm text-slate-600">
                This removes {block.taskCode} from the Gantt chart and any predecessor/successor links to or from it. This can&apos;t be undone.
              </p>
              <div className="mt-4 flex flex-col gap-2">
                <button type="button" onClick={() => { setConfirmingDelete(false); onDeleteBlock(); }} style={{ minHeight: COMPACT_TOUCH_TARGET_PX }}
                  className="rounded-lg bg-red-600 text-sm font-bold text-white" data-scheduling-delete-confirm-button>
                  Delete {block.label}
                </button>
                <button type="button" onClick={() => setConfirmingDelete(false)} style={{ minHeight: COMPACT_TOUCH_TARGET_PX }}
                  className="rounded-lg border border-slate-300 text-sm font-bold text-slate-700">Cancel</button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="max-h-64 shrink-0 overflow-y-auto border-t border-slate-200 bg-white p-4" data-scheduling-drawer>
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h3 className="text-sm font-black"><span className="mr-2 font-mono text-slate-500">{block.taskCode}</span>{block.label}</h3>
          {block.milestone ? (
            <span className="rounded bg-slate-100 px-2 py-1 text-[10px] font-bold uppercase tracking-wide text-slate-500">Milestone · 0 duration</span>
          ) : (
            <label className="flex items-center gap-1.5 text-xs font-bold text-slate-600">
              Duration
              <input type="number" min={1} value={durationDraft} onChange={(e) => setDurationDraft(e.target.value)}
                onBlur={() => commitDuration()}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commitDuration(); e.currentTarget.blur(); } }}
                className="w-16 rounded border border-slate-300 px-2 py-1 text-xs" data-scheduling-duration-input />
              wk
            </label>
          )}
        </div>
        <button type="button" onClick={onClose} className="text-xs font-bold text-slate-400 hover:text-slate-700">Close ✕</button>
      </div>
      <div className="mt-2 flex flex-wrap items-end gap-3 rounded-lg bg-slate-50 p-2.5" data-scheduling-progress>
        <label className="flex items-center gap-1.5 text-xs font-bold text-slate-600">
          % complete
          <input type="number" min={0} max={100} value={percentDraft} onChange={(e) => setPercentDraft(e.target.value)}
            onBlur={() => commitPercent()}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commitPercent(); e.currentTarget.blur(); } }}
            className="w-16 rounded border border-slate-300 px-2 py-1 text-xs" data-scheduling-percent-input />
        </label>
        <label className="flex items-center gap-1.5 text-xs font-bold text-slate-600">
          Actual start
          <input type="date" value={progress?.actualStart || ""} onChange={(e) => onUpdateProgress({ actualStart: e.target.value })}
            className="rounded border border-slate-300 px-2 py-1 text-xs" data-scheduling-actual-start-input />
        </label>
        <label className="flex items-center gap-1.5 text-xs font-bold text-slate-600">
          Actual finish
          <input type="date" value={progress?.actualFinish || ""} onChange={(e) => onUpdateProgress({ actualFinish: e.target.value })}
            className="rounded border border-slate-300 px-2 py-1 text-xs" data-scheduling-actual-finish-input />
        </label>
        {/* Slice 4: status/remaining duration are read-only here -- always derived from the
            three fields above (never their own editable value), the same derivation Activities
            and the WBS rollup read, so this drawer can never disagree with either screen about
            the same block's progress. */}
        <ProgressStatusChip block={block} progress={progress} />
        {/* Slice 1 (unify activity populations): assigning a WBS element here keeps this SAME
            block -- dates, lane, dependencies, CPM all untouched -- and makes it also appear on
            the Activities/WBS screens. Clearing it (back to "Not WBS-assigned") removes it from
            those screens without touching anything about its Gantt placement. */}
        {board.wbs.nodes.length > 0 && (
          <label className="flex items-center gap-1.5 text-xs font-bold text-slate-600">
            WBS element
            <select value={block.wbsId || ""} onChange={(e) => onAssignWbs(e.target.value || null)}
              className="rounded border border-slate-300 px-2 py-1 text-xs" data-scheduling-wbs-assign-select>
              <option value="">Not WBS-assigned</option>
              {flattenWbsNodesForSelect(board.wbs.nodes).map((node) => (
                <option key={node.id} value={node.id}>{"— ".repeat(node.depth)}{node.name}</option>
              ))}
            </select>
          </label>
        )}
        {progress?.earlyStart && (
          <span className="text-[10px] text-slate-400">
            CPM: {progress.earlyStart} &rarr; {progress.earlyFinish}
            {progress.totalFloatDays != null && ` · ${progress.totalFloatDays}d float`}
            {progress.isCritical && " · critical"}
          </span>
        )}
      </div>
      {isOwner && <BlockResourcesPanel projectId={projectId} taskCode={block.taskCode} resources={resources} costAccounts={costAccounts} />}
      <div className="mt-3 grid gap-4 sm:grid-cols-2">
        <DependencyList title="Predecessors" dependencies={predecessors} blockById={blockById} idField="predecessorId" onRemove={onRemoveDependency} onGoTo={onSelectBlock} />
        <DependencyList title="Successors" dependencies={successors} blockById={blockById} idField="successorId" onRemove={onRemoveDependency} onGoTo={onSelectBlock} />
      </div>
      {(suggestions.length > 0 || successorSuggestions.length > 0) && (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          {suggestions.length > 0 && (
            <div>
              <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500">Suggested predecessors</p>
              <div className="mt-1 flex flex-wrap gap-1.5">
                {suggestions.map((candidate) => (
                  <button key={candidate.id} type="button" onClick={() => onAddDependency(candidate.id, block.id, "FS", 0)}
                    className="rounded-full border border-emerald-300 bg-emerald-50 px-2.5 py-1 text-xs font-bold text-emerald-800 hover:bg-emerald-100">
                    + {candidate.taskCode} {candidate.label}
                  </button>
                ))}
              </div>
            </div>
          )}
          {successorSuggestions.length > 0 && (
            <div>
              <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500">Suggested successors</p>
              <div className="mt-1 flex flex-wrap gap-1.5">
                {successorSuggestions.map((candidate) => (
                  <button key={candidate.id} type="button" onClick={() => onAddDependency(block.id, candidate.id, "FS", 0)}
                    className="rounded-full border border-emerald-300 bg-emerald-50 px-2.5 py-1 text-xs font-bold text-emerald-800 hover:bg-emerald-100">
                    + {candidate.taskCode} {candidate.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-end gap-2 rounded-lg bg-slate-50 p-2.5">
        <Field label="Add as">
          <select value={direction} onChange={(e) => setDirection(e.target.value)} className="rounded border border-slate-300 px-2 py-1.5 text-xs">
            <option value="predecessor">Predecessor of this</option>
            <option value="successor">Successor of this</option>
          </select>
        </Field>
        <Field label="Block">
          <select value={targetId} onChange={(e) => setTargetId(e.target.value)} className="min-w-[180px] rounded border border-slate-300 px-2 py-1.5 text-xs">
            <option value="">Select a block…</option>
            {candidates.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.taskCode} {candidate.label}</option>)}
          </select>
        </Field>
        <Field label="Type">
          <select value={relationshipType} onChange={(e) => setRelationshipType(e.target.value)} className="rounded border border-slate-300 px-2 py-1.5 text-xs">
            {RELATIONSHIP_TYPES.map((type) => <option key={type} value={type}>{type}</option>)}
          </select>
        </Field>
        <Field label="Lag (days)">
          <input type="number" value={lagDays} onChange={(e) => setLagDays(e.target.value)} className="w-16 rounded border border-slate-300 px-2 py-1.5 text-xs" />
        </Field>
        <button type="button" onClick={handleAdd} disabled={!targetId} className="rounded bg-slate-950 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50">Add link</button>
      </div>
    </div>
  );
}

// SCHED-06: per-block resource assignments and expenses, fetched/edited directly against the
// relational tables (schedule_resource_assignments/schedule_expenses) -- no board-jsonb round-trip
// at all, same reasoning as the progress row above (this data never existed on board.blocks to
// begin with). Only rendered when isOwner (see DependencyDrawer) -- a non-owner can't see or write
// this project's cost data regardless (no public-select policy on either table), so there's nothing
// for this panel to usefully show them.
function BlockResourcesPanel({ projectId, taskCode, resources, costAccounts }) {
  const blockCostsKey = `scheduling:block-costs:${projectId}:${taskCode}`;
  // Per-block assignments/expenses: stale-while-revalidate. The previously
  // selected block's rows stay visible while the newly selected block's rows
  // load, instead of flashing an empty list.
  const { data: blockCosts, isRefreshing: blockCostsRefreshing, refresh: refreshBlockCosts } =
    useStaleWhileRevalidate(
      blockCostsKey,
      async () => {
        const [assignmentsResponse, expensesResponse] = await Promise.all([
          fetch(`/api/forge/scheduling/${projectId}/blocks/${encodeURIComponent(taskCode)}/assignments`),
          fetch(`/api/forge/scheduling/${projectId}/blocks/${encodeURIComponent(taskCode)}/expenses`),
        ]);
        const assignmentsResult = await assignmentsResponse.json().catch(() => ({}));
        const expensesResult = await expensesResponse.json().catch(() => ({}));
        return {
          assignments: assignmentsResult.assignments || [],
          expenses: expensesResult.expenses || [],
        };
      },
      { ttlMs: 60_000 },
    );
  // shownCosts lags the SWR key so selecting a different block keeps the
  // previous block's rows visible until the new rows arrive. Adopted during
  // render (adjust-state-during-render) -- no syncing effect.
  const [shownCosts, setShownCosts] = useState(null);
  if (blockCosts && blockCosts !== shownCosts) {
    setShownCosts(blockCosts);
  }
  const assignments = shownCosts?.assignments ?? [];
  const expenses = shownCosts?.expenses ?? [];
  const [assignDraft, setAssignDraft] = useState({ resourceId: "", budgetedUnits: "", costAccountId: "" });
  const [expenseDraft, setExpenseDraft] = useState({ name: "", budgetedCost: "", costAccountId: "" });

  async function handleAddAssignment() {
    if (!assignDraft.resourceId) return;
    const response = await fetch(`/api/forge/scheduling/${projectId}/blocks/${encodeURIComponent(taskCode)}/assignments`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ resourceId: assignDraft.resourceId, budgetedUnits: assignDraft.budgetedUnits || 0, costAccountId: assignDraft.costAccountId || null }),
    });
    if (response.ok) { setAssignDraft({ resourceId: "", budgetedUnits: "", costAccountId: "" }); await refreshBlockCosts(); }
  }
  async function handleRemoveAssignment(assignmentId) {
    await fetch(`/api/forge/scheduling/${projectId}/blocks/${encodeURIComponent(taskCode)}/assignments/${assignmentId}`, { method: "DELETE" });
    await refreshBlockCosts();
  }
  async function handleAddExpense() {
    const name = expenseDraft.name.trim();
    if (!name) return;
    const response = await fetch(`/api/forge/scheduling/${projectId}/blocks/${encodeURIComponent(taskCode)}/expenses`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, budgetedCost: expenseDraft.budgetedCost || 0, costAccountId: expenseDraft.costAccountId || null }),
    });
    if (response.ok) { setExpenseDraft({ name: "", budgetedCost: "", costAccountId: "" }); await refreshBlockCosts(); }
  }
  async function handleRemoveExpense(expenseId) {
    await fetch(`/api/forge/scheduling/${projectId}/blocks/${encodeURIComponent(taskCode)}/expenses/${expenseId}`, { method: "DELETE" });
    await refreshBlockCosts();
  }

  const resourceById = new Map(resources.map((resource) => [resource.id, resource]));
  const costAccountById = new Map(costAccounts.map((costAccount) => [costAccount.id, costAccount]));

  return (
    <div className="mt-3 rounded-lg bg-slate-50 p-2.5" data-scheduling-resources-panel>
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-black uppercase tracking-wide text-slate-500">Resources &amp; costs</p>
        {blockCostsRefreshing && <p role="status" className="text-[10px] font-bold text-slate-400">Updating…</p>}
      </div>
      <ul className="mt-1.5 space-y-1 text-xs">
        {assignments.map((assignment) => {
          const resource = resourceById.get(assignment.resource_id);
          const rate = assignment.rate_override ?? resource?.std_rate ?? 0;
          const costAccount = assignment.cost_account_id ? costAccountById.get(assignment.cost_account_id) : null;
          return (
            <li key={assignment.id} className="flex items-center justify-between gap-2">
              <span className="font-bold">
                {resource?.name || assignment.resource_id} — {assignment.budgeted_units} units @ ${rate}
                {costAccount && <span className="ml-1 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">{costAccount.code}</span>}
              </span>
              <button type="button" onClick={() => handleRemoveAssignment(assignment.id)} className="text-red-600 hover:text-red-800">Remove</button>
            </li>
          );
        })}
      </ul>
      <div className="mt-1.5 flex flex-wrap items-center gap-2">
        <select value={assignDraft.resourceId} onChange={(e) => setAssignDraft((d) => ({ ...d, resourceId: e.target.value }))} className="rounded border border-slate-300 px-2 py-1 text-xs">
          <option value="">Assign a resource…</option>
          {resources.map((resource) => <option key={resource.id} value={resource.id}>{resource.name}</option>)}
        </select>
        <input type="number" min={0} placeholder="Budgeted units" value={assignDraft.budgetedUnits} onChange={(e) => setAssignDraft((d) => ({ ...d, budgetedUnits: e.target.value }))}
          className="w-28 rounded border border-slate-300 px-2 py-1 text-xs" />
        <select value={assignDraft.costAccountId} onChange={(e) => setAssignDraft((d) => ({ ...d, costAccountId: e.target.value }))} className="rounded border border-slate-300 px-2 py-1 text-xs" data-scheduling-assignment-cost-account>
          <option value="">Cost code (optional)…</option>
          {costAccounts.map((costAccount) => <option key={costAccount.id} value={costAccount.id}>{costAccount.code}</option>)}
        </select>
        <button type="button" onClick={handleAddAssignment} disabled={!assignDraft.resourceId} className="rounded bg-slate-950 px-2.5 py-1 text-xs font-bold text-white disabled:opacity-50">Assign</button>
      </div>

      <p className="mt-3 text-[10px] font-black uppercase tracking-wide text-slate-500">Expenses</p>
      <ul className="mt-1.5 space-y-1 text-xs">
        {expenses.map((expense) => {
          const costAccount = expense.cost_account_id ? costAccountById.get(expense.cost_account_id) : null;
          return (
            <li key={expense.id} className="flex items-center justify-between gap-2">
              <span className="font-bold">
                {expense.name} — ${expense.budgeted_cost}
                {costAccount && <span className="ml-1 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">{costAccount.code}</span>}
              </span>
              <button type="button" onClick={() => handleRemoveExpense(expense.id)} className="text-red-600 hover:text-red-800">Remove</button>
            </li>
          );
        })}
      </ul>
      <div className="mt-1.5 flex flex-wrap items-center gap-2">
        <input placeholder="Expense name" value={expenseDraft.name} onChange={(e) => setExpenseDraft((d) => ({ ...d, name: e.target.value }))}
          className="rounded border border-slate-300 px-2 py-1 text-xs" />
        <input type="number" min={0} placeholder="Budgeted cost" value={expenseDraft.budgetedCost} onChange={(e) => setExpenseDraft((d) => ({ ...d, budgetedCost: e.target.value }))}
          className="w-28 rounded border border-slate-300 px-2 py-1 text-xs" />
        <select value={expenseDraft.costAccountId} onChange={(e) => setExpenseDraft((d) => ({ ...d, costAccountId: e.target.value }))} className="rounded border border-slate-300 px-2 py-1 text-xs" data-scheduling-expense-cost-account>
          <option value="">Cost code (optional)…</option>
          {costAccounts.map((costAccount) => <option key={costAccount.id} value={costAccount.id}>{costAccount.code}</option>)}
        </select>
        <button type="button" onClick={handleAddExpense} disabled={!expenseDraft.name.trim()} className="rounded bg-slate-950 px-2.5 py-1 text-xs font-bold text-white disabled:opacity-50">Add expense</button>
      </div>
    </div>
  );
}

function DependencyList({ title, dependencies, blockById, idField, onRemove, onGoTo }) {
  return (
    <div>
      <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500">{title}</p>
      {dependencies.length === 0 ? <p className="mt-1 text-xs text-slate-400">None yet.</p> : (
        <ul className="mt-1 flex flex-col gap-1">
          {dependencies.map((dependency) => {
            const linked = blockById(dependency[idField]);
            return (
              <li key={dependency.id} className="flex items-center justify-between gap-2 rounded border border-slate-200 px-2 py-1 text-xs">
                {linked ? (
                  <button type="button" onClick={() => onGoTo(linked.id)} title="Go to this block" className="text-left hover:underline">
                    <span className="font-mono text-slate-500">{linked.taskCode}</span> {linked.label} · {dependency.relationshipType}{dependency.lagDays ? ` +${dependency.lagDays}d` : ""}
                  </button>
                ) : (
                  <span className="text-slate-400">Deleted block · {dependency.relationshipType}{dependency.lagDays ? ` +${dependency.lagDays}d` : ""}</span>
                )}
                <button type="button" onClick={() => onRemove(dependency.id)} title="Remove this relationship" className="font-bold text-slate-400 hover:text-red-600">✕</button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

// Phone Gantt slice 5: same data/handlers as DependencyList above, laid out as full-width
// 44px rows instead of a dense inline list so "Go to this block" and "Remove" both clear
// the touch-target floor.
function CompactDependencyList({ title, dependencies, blockById, idField, onRemove, onGoTo }) {
  return (
    <div>
      <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500">{title}</p>
      {dependencies.length === 0 ? <p className="mt-1 text-xs text-slate-400">None yet.</p> : (
        <ul className="mt-1.5 flex flex-col gap-1.5">
          {dependencies.map((dependency) => {
            const linked = blockById(dependency[idField]);
            return (
              <li key={dependency.id} className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 px-2">
                {linked ? (
                  <button type="button" onClick={() => onGoTo(linked.id)} title="Go to this block" style={{ minHeight: COMPACT_TOUCH_TARGET_PX }}
                    className="min-w-0 flex-1 truncate py-1 text-left text-sm font-bold">
                    <span className="font-mono text-slate-500">{linked.taskCode}</span> {linked.label} · {dependency.relationshipType}{dependency.lagDays ? ` +${dependency.lagDays}d` : ""}
                  </button>
                ) : (
                  <span className="min-w-0 flex-1 truncate py-1 text-sm text-slate-400">Deleted block · {dependency.relationshipType}{dependency.lagDays ? ` +${dependency.lagDays}d` : ""}</span>
                )}
                <button type="button" onClick={() => onRemove(dependency.id)} title="Remove this relationship"
                  style={{ minHeight: COMPACT_TOUCH_TARGET_PX, minWidth: COMPACT_TOUCH_TARGET_PX }}
                  className="shrink-0 text-base font-bold text-slate-400">✕</button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
