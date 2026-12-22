"use client";
import { useState } from "react";
import Link from "next/link";
import { usePersistedBoard } from "./usePersistedBoard";
import { assignBlockToWbs } from "./schedulingBoardState";
import { flattenWbsNodes } from "./activitiesView";
import {
  ACTIVITY_STATUS_LABELS, MAX_WBS_DEPTH, activitiesInSubtree, addWbsNode, blocksForWbsNode, deleteWbsNode, moveActivity, moveWbsNode,
  renameWbsNode, renameWbsNodeCode, reorderWbsNode, unassignedActivityBlocks, validReparentTargetIds, wbsNodeRollup, wbsSubtreeNodeIds, wbsTree,
} from "./wbsState";
import { deriveActivityStatus, remainingDurationWeeks } from "./schedulingBoardState";

function NavTabs({ projectId, active }) {
  const tabs = [
    { key: "gantt", label: "Gantt Chart", href: `/forge/scheduling/${projectId}` },
    { key: "wbs", label: "WBS", href: `/forge/scheduling/${projectId}/wbs` },
    { key: "activities", label: "Activities", href: `/forge/scheduling/${projectId}/activities` },
  ];
  return (
    <div className="flex items-center gap-1" data-scheduling-wbs-nav>
      {tabs.map((tab) => (
        <Link key={tab.key} href={tab.href}
          className={`rounded border px-3 py-1.5 text-sm font-bold ${tab.key === active
            ? "border-amber-500 bg-amber-500 text-slate-950" : "border-slate-700 text-white hover:bg-slate-800"}`}>
          {tab.label}
        </Link>
      ))}
    </div>
  );
}

// Compact summary chip shown on every node row -- "activity count / weighted % complete /
// earliest start -> latest finish" rolled up over the node's whole subtree (see
// wbsState.js's wbsNodeRollup for exactly what's summed and why). Rendered right in the
// outline (not a separate panel) since it's small, always-relevant context, not a
// research-only audit view -- the "secondary panels default closed" rule is about things like
// logs/history, not a one-line live summary of the row itself.
function RollupChip({ rollup }) {
  if (rollup.activityCount === 0) return null;
  const dateRange = rollup.earliestStart || rollup.latestFinish
    ? `${rollup.earliestStart || "—"} \u2192 ${rollup.latestFinish || "—"}` : null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-bold text-indigo-700" data-scheduling-wbs-rollup>
      {rollup.activityCount} activit{rollup.activityCount === 1 ? "y" : "ies"} · {rollup.percentComplete}% complete
      {" · "}{ACTIVITY_STATUS_LABELS[rollup.status]}
      {rollup.remainingDurationWeeks != null && rollup.remainingDurationWeeks > 0 && ` · ${rollup.remainingDurationWeeks}wk remaining`}
      {dateRange ? ` · ${dateRange}` : ""}
    </span>
  );
}

function ScheduledBadge({ activity }) {
  return activity.laneId != null ? (
    <span className="rounded-full bg-emerald-100 px-1.5 py-0.5 text-[9px] font-bold text-emerald-700">Scheduled</span>
  ) : (
    <span className="rounded-full bg-slate-100 px-1.5 py-0.5 text-[9px] font-bold text-slate-500">Not on Gantt</span>
  );
}

// Shared by a node's own activity rows and the Unassigned tray -- one control that both
// assigns (tray -> a node), reassigns (node -> a different node), and unassigns (node ->
// null, back to the tray). The target list is every real WBS node, so there is never an
// option here that silently fails when chosen.
function AssignmentControl({ activity, wbsNodeOptions, onAssign }) {
  const [target, setTarget] = useState(activity.wbsId ?? "");
  const unchanged = (target || null) === (activity.wbsId ?? null);
  return (
    <div className="flex items-center gap-1.5">
      <select value={target} onChange={(e) => setTarget(e.target.value)}
        className="rounded border border-slate-300 px-1.5 py-1 text-xs font-normal" data-scheduling-wbs-assign-select={activity.id}>
        <option value="">Unassigned (tray)</option>
        {wbsNodeOptions.map((node) => (<option key={node.id} value={node.id}>{"— ".repeat(node.depth)}{node.code} {node.name}</option>))}
      </select>
      <button type="button" disabled={unchanged} onClick={() => onAssign(activity.id, target || null)}
        className="rounded px-2 py-1 text-xs font-bold text-indigo-600 hover:bg-indigo-50 disabled:opacity-30" data-scheduling-wbs-assign-button={activity.id}>
        Move
      </button>
    </div>
  );
}

const STATUS_BADGE_CLASSES = Object.freeze({
  not_started: "bg-slate-100 text-slate-500",
  in_progress: "bg-amber-100 text-amber-700",
  complete: "bg-emerald-100 text-emerald-700",
});

// Read-only here -- editing percent complete / actual dates happens on the Activities page (and
// the Gantt drawer, for a placed block), same as before this slice; the WBS outline has always
// been a summary view of the same unified record, never its own separate edit surface for these
// fields, so adding one here would be a second place these could drift apart from a single typo.
function ActivityStatusBadge({ activity }) {
  const status = deriveActivityStatus(activity);
  return (
    <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[9px] font-bold ${STATUS_BADGE_CLASSES[status]}`} data-scheduling-wbs-activity-status={activity.id}>
      {ACTIVITY_STATUS_LABELS[status]}
    </span>
  );
}

function ActivityRow({ activity, wbsNodeOptions, onAssign }) {
  const remaining = remainingDurationWeeks(activity);
  return (
    <li className="flex flex-wrap items-center gap-2 rounded px-2 py-1.5 text-xs" data-scheduling-wbs-activity-row={activity.id}>
      <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-slate-400" />
      <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 font-mono font-bold text-slate-600">{activity.taskCode}</span>
      <span className="min-w-0 flex-1 truncate font-semibold text-slate-800">{activity.label}</span>
      <ScheduledBadge activity={activity} />
      <ActivityStatusBadge activity={activity} />
      <span className="shrink-0 text-slate-500">{activity.percentComplete ?? 0}%</span>
      {remaining > 0 && <span className="shrink-0 text-slate-400" data-scheduling-wbs-activity-remaining={activity.id}>{remaining}wk left</span>}
      <AssignmentControl activity={activity} wbsNodeOptions={wbsNodeOptions} onAssign={onAssign} />
    </li>
  );
}

// Every activity with no WBS element yet -- a plain Gantt block nobody has filed into the
// breakdown counts too (see wbsState.js's unassignedActivityBlocks), not just ones created
// from this screen. A simple name/code filter keeps a long tray usable without pagination
// (teens of items in the real seeded project; a much bigger real project would want more,
// but that's new scope, not this slice's).
function UnassignedTray({ activities, wbsNodeOptions, onAssign }) {
  const [search, setSearch] = useState("");
  const needle = search.trim().toLowerCase();
  const visible = needle
    ? activities.filter((a) => a.label.toLowerCase().includes(needle) || (a.taskCode || "").toLowerCase().includes(needle))
    : activities;
  return (
    <section className="mt-4 rounded-xl border border-dashed border-amber-300 bg-amber-50/40 p-3" data-scheduling-wbs-tray>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-black text-slate-950">Unassigned activities ({activities.length})</h2>
        {activities.length > 4 && (
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search name or ID"
            className="w-44 rounded border border-slate-300 px-2 py-1 text-xs font-normal" data-scheduling-wbs-tray-search />
        )}
      </div>
      {activities.length === 0 ? (
        <p className="mt-1.5 text-xs text-slate-500">Every activity is filed into the WBS. Nothing to assign.</p>
      ) : (
        <ul className="mt-1.5 divide-y divide-amber-200/60" data-scheduling-wbs-tray-list>
          {visible.map((activity) => (
            <ActivityRow key={activity.id} activity={activity} wbsNodeOptions={wbsNodeOptions} onAssign={onAssign} />
          ))}
          {visible.length === 0 && <li className="py-2 text-xs text-slate-500">No unassigned activity matches &quot;{search}&quot;.</li>}
        </ul>
      )}
    </section>
  );
}

// Delete asks what happens to any activity assigned anywhere in the node's subtree BEFORE
// the node goes away -- "unassign" (send to the tray, the always-safe default) or "reassign"
// (move to a surviving node the user picks) -- never a silent cascade delete of the activity
// itself. `survivorOptions` already excludes the whole doomed subtree, so every reassign
// target offered here is guaranteed to exist after the delete.
function DeleteNodeModal({ node, impactCount, descendantNodeCount, survivorOptions, onCancel, onConfirm }) {
  const [mode, setMode] = useState("unassign");
  const [targetWbsId, setTargetWbsId] = useState("");
  if (!node) return null;
  const canConfirm = impactCount === 0 || mode === "unassign" || (mode === "reassign" && targetWbsId);
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4" onClick={onCancel} data-scheduling-wbs-delete-confirm>
      <div className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <h3 className="text-sm font-black text-slate-950">Delete &quot;{node.name}&quot;?</h3>
        <p className="mt-2 text-sm text-slate-600">
          {descendantNodeCount > 0 && `This also deletes ${descendantNodeCount} sub-element${descendantNodeCount === 1 ? "" : "s"}. `}
          This can&apos;t be undone.
        </p>
        {impactCount > 0 && (
          <div className="mt-3 rounded-lg border border-slate-200 p-3">
            <p className="text-xs font-bold text-slate-700">
              {impactCount} activit{impactCount === 1 ? "y" : "ies"} {impactCount === 1 ? "is" : "are"} assigned under it. What happens to{impactCount === 1 ? " it" : " them"}?
            </p>
            <label className="mt-2 flex items-center gap-2 text-xs font-semibold text-slate-700">
              <input type="radio" name="delete-resolution" checked={mode === "unassign"} onChange={() => setMode("unassign")} data-scheduling-wbs-delete-unassign />
              Leave {impactCount === 1 ? "it" : "them"} unassigned (send to the Unassigned tray)
            </label>
            <label className="mt-1.5 flex items-center gap-2 text-xs font-semibold text-slate-700">
              <input type="radio" name="delete-resolution" checked={mode === "reassign"} onChange={() => setMode("reassign")} data-scheduling-wbs-delete-reassign />
              Move {impactCount === 1 ? "it" : "them"} to another WBS element
            </label>
            {mode === "reassign" && (
              <select value={targetWbsId} onChange={(e) => setTargetWbsId(e.target.value)}
                className="mt-2 w-full rounded border border-slate-300 px-2 py-1.5 text-xs font-normal" data-scheduling-wbs-delete-reassign-select>
                <option value="">— choose a WBS element —</option>
                {survivorOptions.map((option) => (<option key={option.id} value={option.id}>{"— ".repeat(option.depth)}{option.code} {option.name}</option>))}
              </select>
            )}
          </div>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={onCancel} className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-bold hover:bg-slate-100">Cancel</button>
          <button type="button" disabled={!canConfirm} onClick={() => onConfirm({ mode, targetWbsId })}
            className="rounded-lg bg-red-600 px-3 py-1.5 text-sm font-bold text-white hover:bg-red-700 disabled:opacity-40" data-scheduling-wbs-delete-confirm-button>
            Delete {node.name}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function WbsPage({ projectId }) {
  const { board, setBoard, isOwner, loadError, saveStatus } = usePersistedBoard(projectId);
  const [collapsedIds, setCollapsedIds] = useState(() => new Set());
  const [nodePendingDelete, setNodePendingDelete] = useState(null);

  function mutate(fn) {
    setBoard((current) => fn(current));
  }

  function handleAddRootNode() {
    const name = window.prompt("New WBS element name", "New Phase");
    if (name) mutate((current) => addWbsNode(current, { name, parentId: null }));
  }
  function handleAddChildNode(parentId) {
    const name = window.prompt("New WBS element name", "New Sub-phase");
    if (name) mutate((current) => addWbsNode(current, { name, parentId }));
  }
  function handleRenameNode(node) {
    const name = window.prompt("Rename WBS element", node.name);
    if (name) mutate((current) => renameWbsNode(current, node.id, name));
  }
  function handleEditCode(node) {
    const code = window.prompt("WBS code (e.g. 1.2, or your own scheme)", node.code);
    if (code) mutate((current) => renameWbsNodeCode(current, node.id, code));
  }
  function handleDeleteRequest(node) {
    setNodePendingDelete(node);
  }
  function handleConfirmDelete({ mode, targetWbsId }) {
    const resolution = mode === "reassign" ? { mode: "reassign", targetWbsId } : { mode: "unassign" };
    mutate((current) => deleteWbsNode(current, nodePendingDelete.id, resolution));
    setNodePendingDelete(null);
  }
  function handleIndent(node, precedingSiblingId) {
    if (!precedingSiblingId) return;
    mutate((current) => moveWbsNode(current, node.id, precedingSiblingId));
  }
  function handleOutdent(node, grandparentId) {
    mutate((current) => moveWbsNode(current, node.id, grandparentId));
  }
  function handleMoveUnder(node, newParentId) {
    mutate((current) => moveWbsNode(current, node.id, newParentId === "root" ? null : newParentId));
  }
  function handleToggleCollapse(nodeId) {
    setCollapsedIds((current) => {
      const next = new Set(current);
      if (next.has(nodeId)) next.delete(nodeId); else next.add(nodeId);
      return next;
    });
  }
  function handleAssign(activityId, targetWbsId) {
    mutate((current) => (targetWbsId === null ? assignBlockToWbs(current, activityId, null) : moveActivity(current, activityId, targetWbsId)));
  }

  if (loadError) {
    return (
      <section className="flex h-[calc(100vh-4rem)] flex-col items-center justify-center gap-3 rounded-2xl border border-slate-200 bg-white shadow-sm" data-scheduling-wbs data-scheduling-load-error>
        <p className="text-sm font-bold text-slate-600">{loadError}</p>
        <Link href="/forge/scheduling" className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-bold hover:bg-slate-100">Back to Projects</Link>
      </section>
    );
  }

  const tree = wbsTree(board);
  const wbsNodeOptions = flattenWbsNodes(board);
  const unassigned = unassignedActivityBlocks(board);
  const doomed = nodePendingDelete ? wbsSubtreeNodeIds(board, nodePendingDelete.id) : null;
  const survivorOptions = doomed ? wbsNodeOptions.filter((option) => !doomed.has(option.id)) : [];
  const impactCount = nodePendingDelete ? activitiesInSubtree(board, nodePendingDelete.id).length : 0;
  const descendantNodeCount = doomed ? doomed.size - 1 : 0;

  return (
    <section className="flex h-[calc(100vh-4rem)] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm" data-scheduling-wbs>
      <div className="flex flex-wrap items-center gap-4 border-b border-slate-200 bg-slate-950 px-4 py-3 text-white">
        <div className="mr-2">
          <h1 className="text-base font-black">{board.projectName}</h1>
          <span className="font-mono text-[11px] text-slate-400">work breakdown structure</span>
        </div>
        <NavTabs projectId={projectId} active="wbs" />
        <div className="flex-1" />
        <span role="status" className="min-w-[70px] font-mono text-xs text-emerald-400">{saveStatus}</span>
        {!isOwner && (
          <span title="A shared reference example -- your edits here won't be saved" data-scheduling-readonly-badge
            className="rounded-full bg-amber-900/60 px-2.5 py-1 text-[11px] font-bold text-amber-200">Read-only example</span>
        )}
        <button type="button" onClick={handleAddRootNode} className="rounded bg-slate-950 border border-slate-700 px-3 py-1.5 text-sm font-bold hover:bg-slate-800">+ Add WBS element</button>
      </div>

      <div className="flex-1 overflow-auto p-4">
        {tree.length === 0 && (
          <div className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-500">
            No WBS elements yet. Click &quot;+ Add WBS element&quot; to start breaking the project down into phases.
          </div>
        )}
        <ul>
          {tree.map((node, index) => (
            <WbsNodeRow key={node.id} node={node} depth={0} board={board} wbsNodeOptions={wbsNodeOptions}
              precedingSiblingId={index > 0 ? tree[index - 1].id : null} grandparentId={null}
              collapsedIds={collapsedIds} onToggleCollapse={handleToggleCollapse}
              onAddChild={handleAddChildNode} onRename={handleRenameNode} onEditCode={handleEditCode} onDelete={handleDeleteRequest}
              onReorder={(n, direction) => mutate((current) => reorderWbsNode(current, n.id, direction))}
              onIndent={handleIndent} onOutdent={handleOutdent} onMoveUnder={handleMoveUnder} onAssign={handleAssign} />
          ))}
        </ul>
        <UnassignedTray activities={unassigned} wbsNodeOptions={wbsNodeOptions} onAssign={handleAssign} />
      </div>

      <DeleteNodeModal node={nodePendingDelete} impactCount={impactCount} descendantNodeCount={descendantNodeCount}
        survivorOptions={survivorOptions} onCancel={() => setNodePendingDelete(null)} onConfirm={handleConfirmDelete} />
    </section>
  );
}

function WbsNodeRow({
  node, depth, board, wbsNodeOptions, precedingSiblingId, grandparentId, collapsedIds, onToggleCollapse,
  onAddChild, onRename, onEditCode, onDelete, onReorder, onIndent, onOutdent, onMoveUnder, onAssign,
}) {
  const atMaxDepth = depth + 1 >= MAX_WBS_DEPTH;
  const collapsed = collapsedIds.has(node.id);
  const directActivities = blocksForWbsNode(board, node.id);
  const hasContent = node.children.length > 0 || directActivities.length > 0;
  const rollup = wbsNodeRollup(board, node.id);
  const reparentTargets = validReparentTargetIds(board, node.id);
  const reparentOptions = wbsNodeOptions.filter((option) => reparentTargets.includes(option.id));
  const canMoveToRoot = reparentTargets.includes(null);

  return (
    <li>
      <div className="flex flex-wrap items-center gap-1.5 rounded px-2 py-1.5 text-sm hover:bg-slate-50" style={{ paddingLeft: depth * 24 + 8 }} data-scheduling-wbs-node-row={node.id}>
        <button type="button" onClick={() => onToggleCollapse(node.id)} disabled={!hasContent} title={collapsed ? "Expand" : "Collapse"}
          className="w-4 shrink-0 text-xs font-bold text-slate-400 hover:text-slate-700 disabled:opacity-0" data-scheduling-wbs-toggle={node.id}>
          {hasContent ? (collapsed ? "\u25B8" : "\u25BE") : ""}
        </button>
        <span className="inline-block h-2 w-2 shrink-0 rotate-45 rounded-sm bg-indigo-500" />
        <span onDoubleClick={() => onEditCode(node)} title="Double-click to edit the WBS code"
          className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] font-bold text-slate-600">{node.code}</span>
        <span onDoubleClick={() => onRename(node)} title="Double-click to rename" className="min-w-[80px] flex-1 cursor-text truncate font-bold text-slate-950">
          {node.name}
        </span>
        <RollupChip rollup={rollup} />
        <button type="button" onClick={() => onOutdent(node, grandparentId)} disabled={depth === 0} title="Outdent (move up a level)"
          className="rounded px-1.5 text-xs font-bold text-slate-400 hover:text-slate-700 disabled:opacity-30">&larr;</button>
        <button type="button" onClick={() => onIndent(node, precedingSiblingId)} disabled={!precedingSiblingId} title="Indent (move under the element above)"
          className="rounded px-1.5 text-xs font-bold text-slate-400 hover:text-slate-700 disabled:opacity-30">&rarr;</button>
        <button type="button" onClick={() => onReorder(node, -1)} title="Move up" className="rounded px-1.5 text-xs font-bold text-slate-400 hover:text-slate-700">&uarr;</button>
        <button type="button" onClick={() => onReorder(node, 1)} title="Move down" className="rounded px-1.5 text-xs font-bold text-slate-400 hover:text-slate-700">&darr;</button>
        {(reparentOptions.length > 0 || canMoveToRoot) && (
          <select defaultValue="" onChange={(e) => { if (e.target.value) { onMoveUnder(node, e.target.value); e.target.value = ""; } }}
            title="Move under a different WBS element" className="rounded border border-slate-300 px-1 py-1 text-[11px] font-normal text-slate-600" data-scheduling-wbs-move-under={node.id}>
            <option value="">Move under…</option>
            {canMoveToRoot && <option value="root">— Top level —</option>}
            {reparentOptions.map((option) => (<option key={option.id} value={option.id}>{"— ".repeat(option.depth)}{option.code} {option.name}</option>))}
          </select>
        )}
        <button type="button" onClick={() => onAddChild(node.id)} disabled={atMaxDepth} title={atMaxDepth ? `Sub-elements are limited to ${MAX_WBS_DEPTH} levels deep` : "Add sub-element"}
          className="rounded px-1.5 text-xs font-bold text-emerald-600 hover:bg-emerald-50 disabled:opacity-30">+</button>
        <button type="button" onClick={() => onDelete(node)} title="Delete" className="rounded px-1.5 text-xs font-bold text-red-500 hover:bg-red-50">&#10005;</button>
      </div>
      {!collapsed && directActivities.length > 0 && (
        <ul className="ml-6" style={{ paddingLeft: depth * 24 + 8 }} data-scheduling-wbs-node-activities={node.id}>
          {directActivities.map((activity) => (
            <ActivityRow key={activity.id} activity={activity} wbsNodeOptions={wbsNodeOptions} onAssign={onAssign} />
          ))}
        </ul>
      )}
      {!collapsed && node.children.length > 0 && (
        <ul>
          {node.children.map((child, index) => (
            <WbsNodeRow key={child.id} node={child} depth={depth + 1} board={board} wbsNodeOptions={wbsNodeOptions}
              precedingSiblingId={index > 0 ? node.children[index - 1].id : null} grandparentId={node.parentId}
              collapsedIds={collapsedIds} onToggleCollapse={onToggleCollapse}
              onAddChild={onAddChild} onRename={onRename} onEditCode={onEditCode} onDelete={onDelete}
              onReorder={onReorder} onIndent={onIndent} onOutdent={onOutdent} onMoveUnder={onMoveUnder} onAssign={onAssign} />
          ))}
        </ul>
      )}
    </li>
  );
}
