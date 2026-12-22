// Pure, framework-agnostic view helpers for the Activities screen (slice 2: P6-style table
// parity on the slice-1 unified activity record -- see schedulingBoardState.js's "Slice 1"
// section for what a unified block is). Nothing here mutates `board`; these only PROJECT it
// into the shapes ActivitiesPage.jsx renders (rows, WBS-grouped bands, filtered subsets,
// column visibility), the same separation wbsState.js's wbsTree() already uses for the WBS
// outline view.
import { activityViewFromBlock, dependenciesForBlock } from "./schedulingBoardState";
import { wbsChildren } from "./wbsState";

// Same traversal wbsState.js's wbsTree() uses, but flat (one entry per node, in depth-first /
// WBS-code order) rather than nested -- what a grouped table needs to render one band per
// node in the right order, and what a WBS-element picker needs for its indented option list.
export function flattenWbsNodes(board, parentId = null, depth = 0) {
  return wbsChildren(board, parentId).flatMap((node) => [
    { id: node.id, code: node.code, name: node.name, depth },
    ...flattenWbsNodes(board, node.id, depth + 1),
  ]);
}

// Projects one dependency edge into the shape a row's predecessor/successor chip list
// renders: the OTHER block's own display fields, not just its id. `otherId` is whichever end
// of the edge isn't `block` itself (predecessorId when listing predecessors, successorId when
// listing successors) -- the caller picks which. A dangling edge (the other block was deleted
// without the cascade somehow missing it) still renders instead of throwing, matching
// dependencyArrowPoints' own "should never happen, but don't crash on stale data" posture.
function dependencyLinkView(dependency, otherId, blocksById) {
  const other = blocksById.get(otherId);
  return Object.freeze({
    dependencyId: dependency.id, blockId: otherId,
    taskCode: other?.taskCode ?? "?", name: other?.label ?? "(deleted)",
    relationshipType: dependency.relationshipType, lagDays: dependency.lagDays,
  });
}

// One row per unified activity (a block with wbsId set -- same population board.wbs.activities
// derives from), enriched with the two things the plain activity view doesn't carry: the
// server-computed CPM result for a Gantt-placed activity (board.cpm.byTaskCode, keyed by
// taskCode -- see usePersistedBoard's GET response) and its predecessor/successor links
// (board.dependencies, keyed by block id). An unscheduled (not-yet-Gantt-placed) activity has
// no taskCode-keyed CPM entry and no real dates -- early*/totalFloatDays/isCritical come back
// null/false for it, which the table renders as "--", never a fabricated date.
export function buildActivityRows(board) {
  const blocksById = new Map(board.blocks.map((block) => [block.id, block]));
  return board.blocks
    .filter((block) => block.wbsId != null)
    .map((block) => {
      const base = activityViewFromBlock(block);
      const cpm = board.cpm?.byTaskCode?.[block.taskCode];
      const deps = dependenciesForBlock(board, block.id);
      return Object.freeze({
        ...base,
        earlyStart: cpm?.earlyStart ?? null,
        earlyFinish: cpm?.earlyFinish ?? null,
        totalFloatDays: cpm?.totalFloatDays ?? null,
        isCritical: cpm?.isCritical ?? false,
        predecessors: Object.freeze(deps.predecessors.map((d) => dependencyLinkView(d, d.predecessorId, blocksById))),
        successors: Object.freeze(deps.successors.map((d) => dependencyLinkView(d, d.successorId, blocksById))),
      });
    });
}

// Groups rows into WBS-ordered bands (P6-style grouping) -- one band per WBS node that has at
// least one row in `rows` (so a filtered-out WBS element doesn't leave an empty band cluttering
// the view), in WBS-tree order, each band's own rows sorted by their sortOrder within it.
export function groupActivityRowsByWbs(board, rows) {
  const rowsByWbsId = new Map();
  for (const row of rows) {
    if (!rowsByWbsId.has(row.wbsId)) rowsByWbsId.set(row.wbsId, []);
    rowsByWbsId.get(row.wbsId).push(row);
  }
  const groups = [];
  for (const node of flattenWbsNodes(board)) {
    const groupRows = rowsByWbsId.get(node.id);
    if (!groupRows || groupRows.length === 0) continue;
    groups.push(Object.freeze({
      wbsId: node.id, code: node.code, name: node.name, depth: node.depth,
      rows: Object.freeze([...groupRows].sort((a, b) => a.order - b.order)),
    }));
  }
  return Object.freeze(groups);
}

export const ACTIVITY_STATUS_FILTERS = Object.freeze(["all", "scheduled", "unscheduled"]);

export function defaultActivityFilters() {
  return { search: "", wbsId: "", status: "all", criticalOnly: false };
}

// Pure predicate-based filtering over already-built rows -- search matches activity ID or
// name (case-insensitive, substring), the rest are exact/boolean matches. An empty/default
// filter set is a no-op (returns every row), so a caller can always run rows through this
// rather than branching on "are any filters active."
export function filterActivityRows(rows, filters = {}) {
  const { search = "", wbsId = "", status = "all", criticalOnly = false } = filters;
  const needle = search.trim().toLowerCase();
  return rows.filter((row) => {
    if (needle && !(row.name.toLowerCase().includes(needle) || row.code.toLowerCase().includes(needle))) return false;
    if (wbsId && row.wbsId !== wbsId) return false;
    if (status === "scheduled" && !row.scheduled) return false;
    if (status === "unscheduled" && row.scheduled) return false;
    if (criticalOnly && !row.isCritical) return false;
    return true;
  });
}

// Column chooser catalog. `required` columns are always shown (no checkbox, can't be hidden --
// Activity ID/WBS/name/duration/% complete/delete are the table's irreducible identity and
// edit surface); every other column defaults to visible but can be hidden per the project's
// own column-chooser preference (see ACTIVITY_COLUMNS_STORAGE_KEY below).
export const ACTIVITY_COLUMNS = Object.freeze([
  Object.freeze({ key: "code", label: "Activity ID", required: true }),
  Object.freeze({ key: "wbs", label: "WBS element", required: true }),
  Object.freeze({ key: "name", label: "Activity", required: true }),
  Object.freeze({ key: "duration", label: "Duration (wks)", required: true }),
  Object.freeze({ key: "percentComplete", label: "% Complete", required: true }),
  // Slice 4 (progress fields): status/remaining duration are always derived from percentComplete
  // + actualStart/actualFinish (see activityViewFromBlock), never a separately-set value, so
  // there's no risk of this column disagreeing with the % Complete column next to it.
  Object.freeze({ key: "status", label: "Status" }),
  Object.freeze({ key: "actualStart", label: "Actual Start" }),
  Object.freeze({ key: "actualFinish", label: "Actual Finish" }),
  Object.freeze({ key: "remainingDuration", label: "Remaining (wks)" }),
  Object.freeze({ key: "earlyStart", label: "Early Start" }),
  Object.freeze({ key: "earlyFinish", label: "Early Finish" }),
  Object.freeze({ key: "totalFloat", label: "Total Float" }),
  Object.freeze({ key: "critical", label: "Critical" }),
  Object.freeze({ key: "predecessors", label: "Predecessors" }),
  Object.freeze({ key: "successors", label: "Successors" }),
  Object.freeze({ key: "gantt", label: "Gantt" }),
  Object.freeze({ key: "delete", label: "", required: true }),
]);

export const OPTIONAL_ACTIVITY_COLUMN_KEYS = Object.freeze(
  ACTIVITY_COLUMNS.filter((column) => !column.required).map((column) => column.key),
);

// A per-project view preference, not board data -- it never changes what's stored/saved, only
// what this browser happens to show, so it lives in localStorage (keyed by project, so two
// projects can have different column sets) rather than round-tripping through the board PUT.
export function activityColumnsStorageKey(projectId) {
  return `scheduling:activities:columns:${projectId}`;
}

export function loadVisibleOptionalColumns(projectId) {
  if (typeof window === "undefined") return new Set(OPTIONAL_ACTIVITY_COLUMN_KEYS);
  try {
    const raw = window.localStorage.getItem(activityColumnsStorageKey(projectId));
    if (!raw) return new Set(OPTIONAL_ACTIVITY_COLUMN_KEYS);
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set(OPTIONAL_ACTIVITY_COLUMN_KEYS);
    return new Set(parsed.filter((key) => OPTIONAL_ACTIVITY_COLUMN_KEYS.includes(key)));
  } catch {
    return new Set(OPTIONAL_ACTIVITY_COLUMN_KEYS);
  }
}

export function saveVisibleOptionalColumns(projectId, visibleKeys) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(activityColumnsStorageKey(projectId), JSON.stringify([...visibleKeys]));
  } catch {
    // Best-effort only -- a full/blocked localStorage (private browsing, quota) just means the
    // column choice doesn't persist across reloads this session; it still works for the session.
  }
}
