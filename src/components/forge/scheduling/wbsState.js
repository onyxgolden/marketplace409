// Pure, framework-agnostic state helpers for a project's Work Breakdown Structure -- a
// separate view of the same project (see WbsPage.jsx) for tracking activities in an
// outline, distinct from the lane-based Gantt chart (SchedulingBoard.jsx). The WBS itself
// lives on the board object (board.wbs = { nodes, activities }), so these helpers take and
// return the whole `board`, matching the pattern in schedulingBoardState.js -- every
// function here returns a new board object, never mutates the one it's given.
import {
  ACTIVITY_STATUS_LABELS, ACTIVITY_STATUSES, FIRST_TASK_NUMBER, TASK_NUMBER_STEP, WBS_ACTIVITY_CATEGORY,
  deriveActivityStatus, remainingDurationWeeks, withDerivedWbsActivities, removeBlock,
} from "./schedulingBoardState";

// Re-exported for backward compatibility with any existing import of these from wbsState.js --
// schedulingBoardState.js is the canonical home now (slice 4), since activityViewFromBlock and
// the Gantt drawer both need the same derivation and wbsState.js already imports from there.
export { ACTIVITY_STATUS_LABELS, ACTIVITY_STATUSES };

// P6 itself doesn't hard-cap WBS depth, but an unbounded outline is easy to lose track of
// and hard to read once nested past a handful of levels -- 7 (depths 0-6) matches the
// deepest breakdowns commonly seen in practice while keeping the outline navigable.
export const MAX_WBS_DEPTH = 7;

export function defaultActivityDraft() {
  return { name: "", durationWeeks: 1, percentComplete: 0, actualStart: null, actualFinish: null };
}

export function wbsChildren(board, parentId = null) {
  return board.wbs.nodes.filter((node) => node.parentId === parentId).sort((a, b) => a.order - b.order);
}

export function activitiesForWbsNode(board, wbsId) {
  return board.wbs.activities.filter((activity) => activity.wbsId === wbsId).sort((a, b) => a.order - b.order);
}

// Same set as activitiesForWbsNode, but the raw unified block (taskCode/label/laneId/
// percentComplete/duration) rather than the activityViewFromBlock projection -- what
// WbsPage.jsx's own activity rows need (they also render a block's Gantt placement, which
// the projected view doesn't carry), and the same shape unassignedActivityBlocks already
// returns, so one row component can render either list.
export function blocksForWbsNode(board, wbsId) {
  return board.blocks.filter((block) => block.wbsId === wbsId).sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
}

// Every block (Gantt-placed or not) that has never been filed into the WBS -- the Unassigned
// tray's contents. This is every project activity with no WBS element yet, not just the ones
// created from the WBS screen itself: a plain Gantt block nobody has WBS-assigned also belongs
// here, since assigning it from this tray is the concrete action that files it into the
// breakdown (schedulingBoardState.js's assignBlockToWbs is the mutation that does it).
export function unassignedActivityBlocks(board) {
  return board.blocks.filter((block) => block.wbsId == null).sort((a, b) => (a.taskCode || "").localeCompare(b.taskCode || ""));
}

// Builds a nested tree (each node gets a `children` array of nodes and an `activities`
// array) for rendering the outline -- a read-only projection, not part of the persisted
// shape, so callers never need to keep it in sync themselves.
export function wbsTree(board, parentId = null) {
  return wbsChildren(board, parentId).map((node) => Object.freeze({
    ...node,
    children: wbsTree(board, node.id),
    activities: activitiesForWbsNode(board, node.id),
  }));
}

function nextOrder(items, filterFn) {
  const siblings = items.filter(filterFn);
  return siblings.length ? Math.max(...siblings.map((item) => item.order)) + 1 : 0;
}

// -1 for the root ("no parent"), so a top-level node's own depth (parentDepth + 1) comes
// out to 0, matching depth being the number of ancestors above a node.
export function wbsNodeDepth(board, parentId) {
  if (parentId === null) return -1;
  const parent = board.wbs.nodes.find((n) => n.id === parentId);
  if (!parent) return -1;
  return wbsNodeDepth(board, parent.parentId) + 1;
}

// How many additional levels hang below this node already (0 for a leaf) -- needed when
// reparenting: moving a node with its own descendants can push those descendants past the
// depth limit even if the node itself would still be within it.
export function subtreeHeight(board, nodeId) {
  const children = wbsChildren(board, nodeId);
  if (!children.length) return 0;
  return 1 + Math.max(...children.map((child) => subtreeHeight(board, child.id)));
}

// Every node at any depth below nodeId -- NOT including nodeId itself. Shared by moveWbsNode's
// cycle guard (can't move a node under its own descendant) and validReparentTargetIds below.
export function wbsDescendantNodeIds(board, nodeId) {
  const descendants = new Set();
  let grew = true;
  while (grew) {
    grew = false;
    for (const node of board.wbs.nodes) {
      if (node.id === nodeId || descendants.has(node.id)) continue;
      if (node.parentId === nodeId || descendants.has(node.parentId)) { descendants.add(node.id); grew = true; }
    }
  }
  return descendants;
}

// nodeId plus every descendant at any depth -- the whole subtree a node deletion or a rollup
// needs to consider as one unit.
export function wbsSubtreeNodeIds(board, nodeId) {
  return new Set([nodeId, ...wbsDescendantNodeIds(board, nodeId)]);
}

// Every activity (unified block) assigned anywhere in this node's subtree -- a WBS summary
// element's rollup and delete-impact both operate over the whole subtree, not just activities
// assigned directly to this exact node (matching how a P6 WBS summary row rolls up its
// children too).
export function activitiesInSubtree(board, nodeId) {
  const subtreeIds = wbsSubtreeNodeIds(board, nodeId);
  return board.blocks.filter((block) => subtreeIds.has(block.wbsId));
}

// Every node a given node could be validly reparented under right now (button-based
// reorder/reparent, not drag-and-drop) -- excludes itself, its own current parent (a no-op),
// any of its own descendants (would disconnect that branch from the tree), and any parent that
// would push the node -- or the deepest of whatever descendants it's carrying with it -- past
// MAX_WBS_DEPTH. `null` (move to the top level) is included when it's a real, valid move.
// Every id this returns is guaranteed to actually work if passed to moveWbsNode -- a WBS
// picker is never allowed to offer an option that silently does nothing.
export function validReparentTargetIds(board, nodeId) {
  const node = board.wbs.nodes.find((n) => n.id === nodeId);
  if (!node) return [];
  const descendants = wbsDescendantNodeIds(board, nodeId);
  const height = subtreeHeight(board, nodeId);
  return [null, ...board.wbs.nodes.map((n) => n.id)].filter((candidateId) => {
    if (candidateId === nodeId || candidateId === node.parentId) return false;
    if (candidateId !== null && descendants.has(candidateId)) return false;
    const newDepth = wbsNodeDepth(board, candidateId) + 1;
    return newDepth + height < MAX_WBS_DEPTH;
  });
}

// Weighted (by duration -- an EVM-style weight, not a literal P6 field; INFERRED, not from a
// supplied screenshot) roll-up of every activity in a node's subtree: how many activities,
// their combined % complete, and the earliest/latest dates among whichever of them are
// Gantt-placed (board.cpm.byTaskCode is the server-computed CPM result -- read-only here,
// exactly like activitiesView.js's buildActivityRows already reads it for the Activities
// table). percentComplete reads block.percentComplete -- the SAME field the Activities table
// itself displays (buildActivityRows -> activityViewFromBlock), not board.cpm's own
// percentComplete snapshot -- so the WBS rollup and the Activities table can never disagree
// about the same activity's percent complete. This is a deliberate continuation of slice 1's
// disclosed percent_complete-ownership limitation (a Gantt-placed, WBS-assigned block's
// board.percentComplete can lag the server-authoritative schedule_blocks.percent_complete
// between a direct Gantt-progress edit and the next full board save) -- not resolved here,
// and not silently worked around: the rollup reads the existing field, never writes to it or
// to the relational column.
// Slice 4 adds a rollup status (not_started only when EVERY activity in the subtree is
// not_started, complete only when EVERY one is complete, in_progress otherwise -- the same
// "any started, not all finished" reading a P6 WBS summary row's own status implies) and the
// subtree's total remaining duration (summed, same unit as each activity's own -- weeks).
// Both are derived from the same per-activity percentComplete/actualStart/actualFinish this
// rollup already reads for its weighted % complete, via the single shared derivation in
// schedulingBoardState.js -- never a second, competing status/remaining calculation.
export function wbsNodeRollup(board, nodeId) {
  const activities = activitiesInSubtree(board, nodeId);
  if (activities.length === 0) {
    return Object.freeze({
      activityCount: 0, percentComplete: null, earliestStart: null, latestFinish: null,
      status: null, statusCounts: Object.freeze({ not_started: 0, in_progress: 0, complete: 0 }),
      remainingDurationWeeks: null,
    });
  }
  const totalWeight = activities.reduce((sum, a) => sum + Math.max(a.duration || 0, 0), 0);
  const percentComplete = totalWeight > 0
    ? Math.round(activities.reduce((sum, a) => sum + (a.percentComplete ?? 0) * Math.max(a.duration || 0, 0), 0) / totalWeight)
    : Math.round(activities.reduce((sum, a) => sum + (a.percentComplete ?? 0), 0) / activities.length);
  const starts = activities.map((a) => board.cpm?.byTaskCode?.[a.taskCode]?.earlyStart).filter(Boolean);
  const finishes = activities.map((a) => board.cpm?.byTaskCode?.[a.taskCode]?.earlyFinish).filter(Boolean);
  const statusCounts = { not_started: 0, in_progress: 0, complete: 0 };
  let remainingTotal = 0;
  for (const activity of activities) {
    statusCounts[deriveActivityStatus(activity)] += 1;
    remainingTotal += remainingDurationWeeks(activity);
  }
  const status = statusCounts.complete === activities.length ? "complete"
    : statusCounts.not_started === activities.length ? "not_started" : "in_progress";
  return Object.freeze({
    activityCount: activities.length,
    percentComplete,
    earliestStart: starts.length ? starts.reduce((min, d) => (d < min ? d : min)) : null,
    latestFinish: finishes.length ? finishes.reduce((max, d) => (d > max ? d : max)) : null,
    status, statusCounts: Object.freeze(statusCounts),
    remainingDurationWeeks: Math.round(remainingTotal * 10) / 10,
  });
}

// Mirrors how a P6-style WBS code is usually built: the next sibling number, dotted onto
// the parent's own code ("1", "1.1", "1.2", "2", ...). Just a sensible starting point --
// renameWbsNodeCode lets it be overwritten with anything.
function autoWbsCode(board, parentId) {
  const position = wbsChildren(board, parentId).length + 1;
  if (parentId === null) return String(position);
  const parent = board.wbs.nodes.find((n) => n.id === parentId);
  return `${parent?.code || "?"}.${position}`;
}

export function addWbsNode(board, { name, parentId = null }) {
  const trimmed = name?.trim();
  if (!trimmed) return board;
  if (wbsNodeDepth(board, parentId) + 1 >= MAX_WBS_DEPTH) return board;
  const node = Object.freeze({
    id: `wbs_${board.nextId}`, code: autoWbsCode(board, parentId), name: trimmed, parentId,
    order: nextOrder(board.wbs.nodes, (n) => n.parentId === parentId),
  });
  return Object.freeze({
    ...board, nextId: board.nextId + 1,
    wbs: Object.freeze({ ...board.wbs, nodes: Object.freeze([...board.wbs.nodes, node]) }),
  });
}

export function renameWbsNode(board, nodeId, name) {
  const trimmed = name?.trim();
  if (!trimmed) return board;
  return Object.freeze({
    ...board,
    wbs: Object.freeze({
      ...board.wbs,
      nodes: Object.freeze(board.wbs.nodes.map((node) => (node.id === nodeId ? Object.freeze({ ...node, name: trimmed }) : node))),
    }),
  });
}

// The WBS code is deliberately just a user-owned label, not derived from position in the
// tree -- no uniqueness or format is enforced, so it can be set to whatever numbering
// scheme (or non-numbering scheme) actually matches the project.
export function renameWbsNodeCode(board, nodeId, code) {
  const trimmed = code?.trim();
  if (!trimmed) return board;
  return Object.freeze({
    ...board,
    wbs: Object.freeze({
      ...board.wbs,
      nodes: Object.freeze(board.wbs.nodes.map((node) => (node.id === nodeId ? Object.freeze({ ...node, code: trimmed }) : node))),
    }),
  });
}

// Cascades to every descendant node at any depth -- a WBS node left standing with its parent
// gone would break the tree it's meant to represent. Slice 3: an activity assigned anywhere in
// the doomed subtree is NEVER deleted or left pointing at a node that no longer exists --
// WbsPage.jsx asks the caller to resolve every affected activity first, either to "unassign"
// (wbsId -> null, the activity survives in the Unassigned tray) or "reassign" (wbsId -> a
// surviving node the caller picked). The default (no resolution passed) is the always-safe
// "unassign" -- deleting a WBS node can never silently orphan or silently delete an activity.
// This intentionally replaces slice 1/2's own cascade-delete-the-activities-too behavior
// (`deleteWbsNode removes the unified block entirely` in wbsState.test.js's old slice-1
// coverage) -- this slice's brief explicitly asks for the reassign-or-unassign choice instead.
export function deleteWbsNode(board, nodeId, resolution = { mode: "unassign" }) {
  const doomed = wbsSubtreeNodeIds(board, nodeId);
  if (resolution.mode === "reassign") {
    const targetId = resolution.targetWbsId;
    if (targetId == null || doomed.has(targetId) || !board.wbs.nodes.some((n) => n.id === targetId)) return board;
  }
  const resolvedWbsId = resolution.mode === "reassign" ? resolution.targetWbsId : null;
  const next = Object.freeze({
    ...board,
    wbs: Object.freeze({ ...board.wbs, nodes: Object.freeze(board.wbs.nodes.filter((node) => !doomed.has(node.id))) }),
    blocks: Object.freeze(board.blocks.map((block) => (doomed.has(block.wbsId)
      ? Object.freeze({ ...block, wbsId: resolvedWbsId })
      : block))),
  });
  return withDerivedWbsActivities(next);
}

// Reparents a node under a new parent (or to the root with null) -- refuses to move a node
// under itself or under one of its own descendants (would disconnect that whole branch from
// the tree, a cycle with no path back to the root), and refuses a move that would push the
// node -- or the deepest of whatever descendants it's carrying with it -- past MAX_WBS_DEPTH.
export function moveWbsNode(board, nodeId, newParentId) {
  if (nodeId === newParentId) return board;
  const descendants = wbsDescendantNodeIds(board, nodeId);
  if (newParentId !== null && descendants.has(newParentId)) return board;
  const newDepth = wbsNodeDepth(board, newParentId) + 1;
  if (newDepth + subtreeHeight(board, nodeId) >= MAX_WBS_DEPTH) return board;
  return Object.freeze({
    ...board,
    wbs: Object.freeze({
      ...board.wbs,
      nodes: Object.freeze(board.wbs.nodes.map((node) => (node.id === nodeId
        ? Object.freeze({ ...node, parentId: newParentId, order: nextOrder(board.wbs.nodes, (n) => n.parentId === newParentId) })
        : node))),
    }),
  });
}

// Swaps this node's order with the sibling immediately before/after it -- the simple
// up/down reordering the outline UI exposes, rather than free-form drag-and-drop.
export function reorderWbsNode(board, nodeId, direction) {
  const node = board.wbs.nodes.find((n) => n.id === nodeId);
  if (!node) return board;
  const siblings = wbsChildren(board, node.parentId);
  const index = siblings.findIndex((n) => n.id === nodeId);
  const swapWith = siblings[index + direction];
  if (!swapWith) return board;
  return Object.freeze({
    ...board,
    wbs: Object.freeze({
      ...board.wbs,
      nodes: Object.freeze(board.wbs.nodes.map((n) => {
        if (n.id === node.id) return Object.freeze({ ...n, order: swapWith.order });
        if (n.id === swapWith.id) return Object.freeze({ ...n, order: node.order });
        return n;
      })),
    }),
  });
}

// Slice 1: an "activity" is a unified block with wbsId set (laneId stays null until/unless it's
// also placed on the Gantt -- see assignBlockToWbs in schedulingBoardState.js for that direction).
// board.wbs.activities itself is never written directly anymore -- withDerivedWbsActivities
// recomputes it from board.blocks after every mutation below, so it's always a live mirror.
export function addActivity(board, wbsId, { name, durationWeeks = 1 }) {
  const trimmed = name?.trim();
  if (!trimmed || !board.wbs.nodes.some((node) => node.id === wbsId)) return board;
  const nextTaskNumber = Number.isInteger(board.nextTaskNumber) ? board.nextTaskNumber : FIRST_TASK_NUMBER;
  const block = Object.freeze({
    id: `activity_${board.nextId}`, taskCode: `A${nextTaskNumber}`, label: trimmed,
    category: WBS_ACTIVITY_CATEGORY, milestone: false, duration: Math.max(1, durationWeeks || 1),
    startIdx: 0, laneId: null, wbsId, percentComplete: 0, actualStart: null, actualFinish: null,
    fontSize: null, textColor: null, bold: true,
    sortOrder: nextOrder(board.wbs.activities, (a) => a.wbsId === wbsId),
  });
  const next = Object.freeze({
    ...board, nextId: board.nextId + 1, nextTaskNumber: nextTaskNumber + TASK_NUMBER_STEP,
    blocks: Object.freeze([...board.blocks, block]),
  });
  return withDerivedWbsActivities(next);
}

export function updateActivity(board, activityId, patch) {
  const next = Object.freeze({
    ...board,
    blocks: Object.freeze(board.blocks.map((block) => {
      if (block.id !== activityId) return block;
      const nextBlock = { ...block };
      if (patch.name !== undefined && patch.name.trim()) nextBlock.label = patch.name.trim();
      if (patch.code !== undefined && patch.code.trim()) nextBlock.taskCode = patch.code.trim();
      if (patch.durationWeeks !== undefined) nextBlock.duration = Math.max(1, Number(patch.durationWeeks) || 1);
      if (patch.percentComplete !== undefined) nextBlock.percentComplete = Math.max(0, Math.min(100, Number(patch.percentComplete) || 0));
      return Object.freeze(nextBlock);
    })),
  });
  return withDerivedWbsActivities(next);
}

// Full unified-record removal (reuses removeBlock -- same cascade cleanup of dependencies a
// Gantt-side delete gets, in case this activity was also placed on the Gantt).
export function removeActivity(board, activityId) {
  return withDerivedWbsActivities(removeBlock(board, activityId));
}

// Reassigns an activity to a different WBS node -- e.g. after realizing it belongs under a
// different phase of the breakdown.
export function moveActivity(board, activityId, newWbsId) {
  if (!board.wbs.nodes.some((node) => node.id === newWbsId)) return board;
  const next = Object.freeze({
    ...board,
    blocks: Object.freeze(board.blocks.map((block) => (block.id === activityId
      ? Object.freeze({ ...block, wbsId: newWbsId, sortOrder: nextOrder(board.wbs.activities, (a) => a.wbsId === newWbsId) })
      : block))),
  });
  return withDerivedWbsActivities(next);
}
