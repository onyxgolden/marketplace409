"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { usePersistedBoard } from "./usePersistedBoard";
import { addDependency, removeDependency, RELATIONSHIP_TYPES } from "./schedulingBoardState";
import { addActivity, moveActivity, removeActivity, updateActivity } from "./wbsState";
import {
  ACTIVITY_COLUMNS, ACTIVITY_STATUS_FILTERS, OPTIONAL_ACTIVITY_COLUMN_KEYS,
  buildActivityRows, defaultActivityFilters, filterActivityRows, flattenWbsNodes,
  groupActivityRowsByWbs, loadVisibleOptionalColumns, saveVisibleOptionalColumns,
} from "./activitiesView";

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

const STATUS_FILTER_LABELS = Object.freeze({ all: "All", scheduled: "Scheduled", unscheduled: "Not on Gantt" });

function FiltersBar({ filters, onChange, wbsNodes }) {
  return (
    <div className="mb-3 flex flex-wrap items-end gap-2 rounded-lg border border-slate-200 bg-white p-3" data-scheduling-activities-filters>
      <label className="flex flex-col text-xs font-bold text-slate-600">
        Search
        <input value={filters.search} onChange={(e) => onChange({ ...filters, search: e.target.value })}
          placeholder="Activity ID or name" className="mt-1 w-48 rounded border border-slate-300 px-2 py-1.5 text-sm font-normal" data-scheduling-filter-search />
      </label>
      <label className="flex flex-col text-xs font-bold text-slate-600">
        WBS element
        <select value={filters.wbsId} onChange={(e) => onChange({ ...filters, wbsId: e.target.value })}
          className="mt-1 rounded border border-slate-300 px-2 py-1.5 text-sm font-normal" data-scheduling-filter-wbs>
          <option value="">All WBS elements</option>
          {wbsNodes.map((node) => (<option key={node.id} value={node.id}>{"— ".repeat(node.depth)}{node.name}</option>))}
        </select>
      </label>
      <label className="flex flex-col text-xs font-bold text-slate-600">
        Status
        <select value={filters.status} onChange={(e) => onChange({ ...filters, status: e.target.value })}
          className="mt-1 rounded border border-slate-300 px-2 py-1.5 text-sm font-normal" data-scheduling-filter-status>
          {ACTIVITY_STATUS_FILTERS.map((key) => (<option key={key} value={key}>{STATUS_FILTER_LABELS[key]}</option>))}
        </select>
      </label>
      <label className="flex items-center gap-1.5 pb-1.5 text-xs font-bold text-slate-600">
        <input type="checkbox" checked={filters.criticalOnly} onChange={(e) => onChange({ ...filters, criticalOnly: e.target.checked })}
          data-scheduling-filter-critical-only />
        Critical only
      </label>
      {(filters.search || filters.wbsId || filters.status !== "all" || filters.criticalOnly) && (
        <button type="button" onClick={() => onChange(defaultActivityFilters())}
          className="mb-0.5 rounded px-2 py-1 text-xs font-bold text-slate-500 hover:bg-slate-100">Clear filters</button>
      )}
    </div>
  );
}

function ColumnChooser({ visible, onToggleColumn, open, onToggleOpen }) {
  return (
    <div className="relative">
      <button type="button" onClick={onToggleOpen}
        className="rounded border border-slate-300 px-3 py-1.5 text-sm font-bold text-slate-700 hover:bg-slate-100" data-scheduling-column-chooser-button>
        Columns
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={onToggleOpen} aria-hidden="true" />
          <div className="absolute right-0 z-20 mt-1 w-56 rounded-lg border border-slate-200 bg-white p-2 shadow-lg" data-scheduling-column-chooser-menu>
            {ACTIVITY_COLUMNS.filter((column) => !column.required).map((column) => (
              <label key={column.key} className="flex items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-slate-50">
                <input type="checkbox" checked={visible.has(column.key)} onChange={() => onToggleColumn(column.key)}
                  data-scheduling-column-toggle={column.key} />
                {column.label}
              </label>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function DeleteConfirmModal({ activity, onCancel, onConfirm }) {
  if (!activity) return null;
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4" onClick={onCancel} data-scheduling-delete-confirm>
      <div className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <h3 className="text-sm font-black text-slate-950">Delete &quot;{activity.name}&quot;?</h3>
        <p className="mt-2 text-sm text-slate-600">
          This removes {activity.code} and any predecessor/successor links to or from it.
          {activity.scheduled && " It also removes it from the Gantt chart."} This can&apos;t be undone.
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={onCancel} className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-bold hover:bg-slate-100">Cancel</button>
          <button type="button" onClick={onConfirm} className="rounded-lg bg-red-600 px-3 py-1.5 text-sm font-bold text-white hover:bg-red-700" data-scheduling-delete-confirm-button>
            Delete {activity.name}
          </button>
        </div>
      </div>
    </div>
  );
}

function DependencyChip({ link, onRemove }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-bold text-slate-600" data-scheduling-dependency-chip>
      {link.taskCode} ({link.relationshipType}{link.lagDays ? `${link.lagDays > 0 ? "+" : ""}${link.lagDays}d` : ""})
      {onRemove && (
        <button type="button" onClick={() => onRemove(link.dependencyId)} title={`Remove link to ${link.name}`}
          className="font-bold text-slate-400 hover:text-red-600">&#10005;</button>
      )}
    </span>
  );
}

// Shared by the desktop expanded-row panel and the phone card's own "Links" section -- the
// add-a-link form is identical in both; only the surrounding layout differs. Both ends of a
// dependency must already be Gantt-placed (schedulingBoardState's addDependency enforces this
// silently); surfaced here as a plain-words disabled state instead of a control that looks
// live but does nothing when clicked.
function DependencyEditor({ row, rows, onAdd, onRemove }) {
  const [direction, setDirection] = useState("predecessor");
  const [targetId, setTargetId] = useState("");
  const [relationshipType, setRelationshipType] = useState("FS");
  const [lagDays, setLagDays] = useState(0);

  if (!row.scheduled) {
    return (
      <p className="text-xs text-slate-500" data-scheduling-links-unscheduled-notice>
        Place this activity on the Gantt chart first to link predecessors or successors.
      </p>
    );
  }

  const linkedIds = new Set([...row.predecessors.map((p) => p.blockId), ...row.successors.map((s) => s.blockId)]);
  const candidates = rows.filter((candidate) => candidate.scheduled && candidate.id !== row.id && !linkedIds.has(candidate.id));

  function handleAdd() {
    if (!targetId) return;
    if (direction === "predecessor") onAdd(targetId, row.id, relationshipType, Number(lagDays) || 0);
    else onAdd(row.id, targetId, relationshipType, Number(lagDays) || 0);
    setTargetId("");
  }

  return (
    <div className="space-y-2" data-scheduling-links-editor>
      <div>
        <span className="mr-2 text-[11px] font-black uppercase tracking-wide text-slate-500">Predecessors</span>
        {row.predecessors.length === 0 ? <span className="text-xs text-slate-400">None</span> : row.predecessors.map((link) => (
          <DependencyChip key={link.dependencyId} link={link} onRemove={onRemove} />
        ))}
      </div>
      <div>
        <span className="mr-2 text-[11px] font-black uppercase tracking-wide text-slate-500">Successors</span>
        {row.successors.length === 0 ? <span className="text-xs text-slate-400">None</span> : row.successors.map((link) => (
          <DependencyChip key={link.dependencyId} link={link} onRemove={onRemove} />
        ))}
      </div>
      <div className="flex flex-wrap items-end gap-2 rounded bg-slate-50 p-2">
        <label className="flex flex-col text-[11px] font-bold text-slate-600">
          Link as
          <select value={direction} onChange={(e) => setDirection(e.target.value)} className="mt-0.5 rounded border border-slate-300 px-1.5 py-1 text-xs">
            <option value="predecessor">Predecessor of this activity</option>
            <option value="successor">Successor of this activity</option>
          </select>
        </label>
        <label className="flex flex-col text-[11px] font-bold text-slate-600">
          Activity
          <select value={targetId} onChange={(e) => setTargetId(e.target.value)} className="mt-0.5 w-40 rounded border border-slate-300 px-1.5 py-1 text-xs" data-scheduling-link-target-select>
            <option value="">Select...</option>
            {candidates.map((candidate) => (<option key={candidate.id} value={candidate.id}>{candidate.code} {candidate.name}</option>))}
          </select>
        </label>
        <label className="flex flex-col text-[11px] font-bold text-slate-600">
          Type
          <select value={relationshipType} onChange={(e) => setRelationshipType(e.target.value)} className="mt-0.5 rounded border border-slate-300 px-1.5 py-1 text-xs">
            {RELATIONSHIP_TYPES.map((type) => (<option key={type} value={type}>{type}</option>))}
          </select>
        </label>
        <label className="flex flex-col text-[11px] font-bold text-slate-600">
          Lag (d)
          <input type="number" value={lagDays} onChange={(e) => setLagDays(e.target.value)} className="mt-0.5 w-16 rounded border border-slate-300 px-1.5 py-1 text-xs" />
        </label>
        <button type="button" onClick={handleAdd} disabled={!targetId}
          className="rounded bg-slate-950 px-2.5 py-1.5 text-xs font-bold text-white disabled:opacity-50" data-scheduling-link-add-button>+ Add link</button>
      </div>
    </div>
  );
}

function EditableText({ value, onCommit, className, placeholder, ...rest }) {
  const [draft, setDraft] = useState(value);
  // Syncs the draft when a different activity's value is handed to this same input instance
  // (or the saved value changes elsewhere) -- matches the established pattern in
  // SchedulingBoard.jsx's DependencyDrawer (durationDraft/percentDraft).
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => setDraft(value), [value]);
  function commit() {
    const trimmed = draft.trim();
    if (trimmed && trimmed !== value) onCommit(trimmed);
    else setDraft(value);
  }
  return (
    <input value={draft} placeholder={placeholder} onChange={(e) => setDraft(e.target.value)} onBlur={commit}
      onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commit(); e.currentTarget.blur(); } if (e.key === "Escape") setDraft(value); }}
      className={className} {...rest} />
  );
}

// Fields/handlers shared by the desktop table row and the phone card -- kept here once rather
// than re-derived in each render function below.
function useActivityRowEditing({ row, onUpdateName, onUpdateCode, onMoveActivity, onDurationChange, onPercentChange }) {
  return {
    code: <EditableText value={row.code} onCommit={(v) => onUpdateCode(row.id, v)} className="w-20 rounded bg-slate-100 px-1.5 py-1 font-mono text-xs font-bold text-slate-600"
      data-scheduling-activity-code-input={row.id} />,
    duration: <input type="number" min={1} max={52} value={row.durationWeeks}
      onChange={(e) => onDurationChange(row.id, e.target.value)} className="w-20 rounded border border-slate-300 px-2 py-1 text-sm" />,
    percent: <input type="number" min={0} max={100} value={row.percentComplete}
      onChange={(e) => onPercentChange(row, e.target.value)} className="w-20 rounded border border-slate-300 px-2 py-1 text-sm" data-scheduling-activity-percent-input={row.code} />,
  };
}

function WbsSelect({ row, wbsNodes, onMoveActivity }) {
  return (
    <select value={row.wbsId} onChange={(e) => onMoveActivity(row.id, e.target.value)} className="w-full rounded border border-slate-300 px-2 py-1 text-xs">
      {wbsNodes.map((node) => (<option key={node.id} value={node.id}>{"— ".repeat(node.depth)}{node.name}</option>))}
    </select>
  );
}

function StatusBadge({ row }) {
  return row.scheduled ? (
    <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-700" data-scheduling-activity-scheduled-badge>Scheduled</span>
  ) : (
    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-bold text-slate-500" data-scheduling-activity-unscheduled-badge>Not on Gantt</span>
  );
}

function CriticalBadge({ row }) {
  if (!row.isCritical) return null;
  return <span className="rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-bold text-red-700" data-scheduling-activity-critical-badge>Critical</span>;
}

function ActivityTableRow({ row, wbsNodes, rows, visibleColumns, isLinksOpen, onToggleLinks, actions }) {
  const fields = useActivityRowEditing({ row, ...actions });
  return (
    <>
      <tr className="border-b border-slate-100">
        <td className="py-2 pr-3">{fields.code}</td>
        <td className="py-2 pr-3"><WbsSelect row={row} wbsNodes={wbsNodes} onMoveActivity={actions.onMoveActivity} /></td>
        <td className="py-2 pr-3 font-bold text-slate-950">
          <EditableText value={row.name} onCommit={(v) => actions.onUpdateName(row.id, v)} className="w-full rounded px-1 py-0.5 font-bold text-slate-950"
            data-scheduling-activity-name-input={row.id} />
        </td>
        <td className="py-2 pr-3">{fields.duration}</td>
        <td className="py-2 pr-3">{fields.percent}</td>
        {visibleColumns.has("earlyStart") && <td className="py-2 pr-3 font-mono text-xs text-slate-600">{row.earlyStart || "—"}</td>}
        {visibleColumns.has("earlyFinish") && <td className="py-2 pr-3 font-mono text-xs text-slate-600">{row.earlyFinish || "—"}</td>}
        {visibleColumns.has("totalFloat") && <td className="py-2 pr-3 text-xs text-slate-600">{row.totalFloatDays != null ? `${row.totalFloatDays}d` : "—"}</td>}
        {visibleColumns.has("critical") && <td className="py-2 pr-3"><CriticalBadge row={row} /></td>}
        {visibleColumns.has("predecessors") && (
          <td className="py-2 pr-3">
            <button type="button" onClick={() => onToggleLinks(row.id)} className="mr-1 rounded px-1.5 text-xs font-bold text-slate-400 hover:text-slate-700" data-scheduling-links-toggle={row.code}>
              {isLinksOpen ? "▾" : "▸"}
            </button>
            {row.predecessors.length === 0 ? <span className="text-xs text-slate-400">None</span> : row.predecessors.map((link) => <DependencyChip key={link.dependencyId} link={link} />)}
          </td>
        )}
        {visibleColumns.has("successors") && (
          <td className="py-2 pr-3">
            {row.successors.length === 0 ? <span className="text-xs text-slate-400">None</span> : row.successors.map((link) => <DependencyChip key={link.dependencyId} link={link} />)}
          </td>
        )}
        {visibleColumns.has("gantt") && <td className="py-2 pr-3"><StatusBadge row={row} /></td>}
        <td className="py-2 text-right">
          <button type="button" onClick={() => actions.onDeleteRequest(row.id)} title={`Delete ${row.name}`}
            className="font-bold text-slate-400 hover:text-red-600">&#10005;</button>
        </td>
      </tr>
      {isLinksOpen && (
        <tr className="border-b border-slate-100 bg-slate-50/60">
          <td colSpan={14} className="px-3 py-3">
            <DependencyEditor row={row} rows={rows} onAdd={actions.onAddDependency} onRemove={actions.onRemoveDependency} />
          </td>
        </tr>
      )}
    </>
  );
}

function ActivityCard({ row, wbsNodes, rows, visibleColumns, isLinksOpen, onToggleLinks, actions }) {
  const fields = useActivityRowEditing({ row, ...actions });
  return (
    <article className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm" data-scheduling-activity-card={row.code}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="mb-1">{fields.code}</div>
          <EditableText value={row.name} onCommit={(v) => actions.onUpdateName(row.id, v)} className="w-full rounded px-1 py-0.5 font-bold text-slate-950"
            data-scheduling-activity-name-card-input={row.id} />
        </div>
        <button type="button" onClick={() => actions.onDeleteRequest(row.id)} title={`Delete ${row.name}`}
          aria-label={`Delete ${row.name}`} className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg font-bold text-slate-400 hover:text-red-600">&#10005;</button>
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
        <div className="col-span-2">
          <dt className="text-xs font-bold text-slate-500">WBS element</dt>
          <dd className="mt-0.5"><WbsSelect row={row} wbsNodes={wbsNodes} onMoveActivity={actions.onMoveActivity} /></dd>
        </div>
        <div><dt className="text-xs font-bold text-slate-500">Duration (wks)</dt><dd className="mt-0.5">{fields.duration}</dd></div>
        <div><dt className="text-xs font-bold text-slate-500">% Complete</dt><dd className="mt-0.5">{fields.percent}</dd></div>
        {visibleColumns.has("earlyStart") && <div><dt className="text-xs font-bold text-slate-500">Early Start</dt><dd className="mt-0.5 font-mono text-xs">{row.earlyStart || "—"}</dd></div>}
        {visibleColumns.has("earlyFinish") && <div><dt className="text-xs font-bold text-slate-500">Early Finish</dt><dd className="mt-0.5 font-mono text-xs">{row.earlyFinish || "—"}</dd></div>}
        {visibleColumns.has("totalFloat") && <div><dt className="text-xs font-bold text-slate-500">Total Float</dt><dd className="mt-0.5 text-xs">{row.totalFloatDays != null ? `${row.totalFloatDays}d` : "—"}</dd></div>}
        <div>
          <dt className="text-xs font-bold text-slate-500">Gantt</dt>
          <dd className="mt-0.5 flex items-center gap-1.5"><StatusBadge row={row} /><CriticalBadge row={row} /></dd>
        </div>
      </dl>
      {visibleColumns.has("predecessors") && (
        <div className="mt-3 text-sm">
          <button type="button" onClick={() => onToggleLinks(row.id)} className="text-xs font-bold text-slate-500" data-scheduling-links-toggle-card={row.code}>
            {isLinksOpen ? "▾" : "▸"} Links ({row.predecessors.length + row.successors.length})
          </button>
          {isLinksOpen && (
            <div className="mt-2"><DependencyEditor row={row} rows={rows} onAdd={actions.onAddDependency} onRemove={actions.onRemoveDependency} /></div>
          )}
        </div>
      )}
    </article>
  );
}

function WbsGroupHeader({ group }) {
  return (
    <tr className="sticky top-0 bg-slate-100" data-scheduling-wbs-group-header={group.code}>
      <td colSpan={14} className="px-2 py-1.5 text-xs font-black uppercase tracking-wide text-slate-600" style={{ paddingLeft: group.depth * 16 + 8 }}>
        {group.code} {group.name} <span className="font-normal normal-case text-slate-400">({group.rows.length})</span>
      </td>
    </tr>
  );
}

export default function ActivitiesPage({ projectId }) {
  const { board, setBoard, isOwner, loadError, saveStatus } = usePersistedBoard(projectId);
  const [draft, setDraft] = useState({ wbsId: "", name: "", durationWeeks: 1 });
  const [filters, setFilters] = useState(defaultActivityFilters());
  const [visibleColumns, setVisibleColumns] = useState(() => new Set(OPTIONAL_ACTIVITY_COLUMN_KEYS));
  const [columnChooserOpen, setColumnChooserOpen] = useState(false);
  const [editingLinksId, setEditingLinksId] = useState(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  // Local overrides for a Gantt-placed activity's % complete, layered over board.cpm.byTaskCode's
  // server-computed value -- same reasoning as SchedulingBoard.jsx's own progressOverrides: this
  // field lives on schedule_blocks (server-authoritative once Gantt-placed), not the board jsonb,
  // so editing it here has no commitBoard/undo-history path of its own.
  const [percentOverrides, setPercentOverrides] = useState({});

  // Column visibility is a per-project view preference (localStorage), not board data -- loaded
  // after mount so server-rendered markup and the first client render agree (both start from
  // "every optional column visible"), then the saved choice (if any) applies.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { setVisibleColumns(loadVisibleOptionalColumns(projectId)); }, [projectId]);

  function mutate(fn) {
    setBoard((current) => fn(current));
  }

  async function updateBlockProgress(taskCode, patch) {
    const previous = percentOverrides[taskCode];
    setPercentOverrides((current) => ({ ...current, [taskCode]: patch.percentComplete }));
    try {
      const response = await fetch(`/api/forge/scheduling/${projectId}/blocks/${encodeURIComponent(taskCode)}`, {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch),
      });
      if (!response.ok) throw new Error("Unable to update progress");
    } catch {
      setPercentOverrides((current) => ({ ...current, [taskCode]: previous }));
    }
  }

  function toggleColumn(key) {
    setVisibleColumns((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key); else next.add(key);
      saveVisibleOptionalColumns(projectId, next);
      return next;
    });
  }

  function handleAddActivity() {
    if (!draft.wbsId || !draft.name.trim()) return;
    mutate((current) => addActivity(current, draft.wbsId, { name: draft.name, durationWeeks: draft.durationWeeks }));
    setDraft((current) => ({ ...current, name: "" }));
  }

  // % complete's write path branches on whether this activity is Gantt-placed, exactly
  // preserving slice 1's percent_complete ownership split: a scheduled activity's percent
  // complete is server-authoritative (PATCHed the same way the Gantt inspector's own progress
  // row does), and an unscheduled (WBS-only) activity's is board-sourced (an ordinary board
  // mutation). Activities is a second entry point onto the SAME two existing write paths, not
  // a new ownership rule.
  function handlePercentChange(row, value) {
    const parsed = Math.max(0, Math.min(100, Math.round(Number(value)) || 0));
    if (row.scheduled) updateBlockProgress(row.code, { percentComplete: parsed });
    else mutate((current) => updateActivity(current, row.id, { percentComplete: parsed }));
  }

  const actions = {
    onUpdateName: (id, name) => mutate((current) => updateActivity(current, id, { name })),
    onUpdateCode: (id, code) => mutate((current) => updateActivity(current, id, { code })),
    onMoveActivity: (id, wbsId) => mutate((current) => moveActivity(current, id, wbsId)),
    onDurationChange: (id, durationWeeks) => mutate((current) => updateActivity(current, id, { durationWeeks })),
    onPercentChange: handlePercentChange,
    onDeleteRequest: (id) => setConfirmDeleteId(id),
    onAddDependency: (predecessorId, successorId, relationshipType, lagDays) =>
      mutate((current) => addDependency(current, predecessorId, successorId, relationshipType, lagDays)),
    onRemoveDependency: (dependencyId) => mutate((current) => removeDependency(current, dependencyId)),
  };

  if (loadError) {
    return (
      <section className="flex h-[calc(100vh-4rem)] flex-col items-center justify-center gap-3 rounded-2xl border border-slate-200 bg-white shadow-sm" data-scheduling-activities data-scheduling-load-error>
        <p className="text-sm font-bold text-slate-600">{loadError}</p>
        <Link href="/forge/scheduling" className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-bold hover:bg-slate-100">Back to Projects</Link>
      </section>
    );
  }

  const wbsNodes = flattenWbsNodes(board);
  const allRows = buildActivityRows(board).map((row) => (
    row.code in percentOverrides ? { ...row, percentComplete: percentOverrides[row.code] } : row
  ));
  const filteredRows = filterActivityRows(allRows, filters);
  const groups = groupActivityRowsByWbs(board, filteredRows);
  const activityPendingDelete = allRows.find((row) => row.id === confirmDeleteId) || null;

  function handleConfirmDelete() {
    if (!activityPendingDelete) return;
    mutate((current) => removeActivity(current, activityPendingDelete.id));
    setConfirmDeleteId(null);
  }

  return (
    <section className="flex h-[calc(100vh-4rem)] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm" data-scheduling-activities>
      <div className="flex flex-wrap items-center gap-4 border-b border-slate-200 bg-slate-950 px-4 py-3 text-white">
        <div className="mr-2">
          <h1 className="text-base font-black">{board.projectName}</h1>
          <span className="font-mono text-[11px] text-slate-400">activities</span>
        </div>
        <NavTabs projectId={projectId} active="activities" />
        <div className="flex-1" />
        <span role="status" className="min-w-[70px] font-mono text-xs text-emerald-400">{saveStatus}</span>
        {!isOwner && (
          <span title="A shared reference example -- your edits here won't be saved" data-scheduling-readonly-badge
            className="rounded-full bg-amber-900/60 px-2.5 py-1 text-[11px] font-bold text-amber-200">Read-only example</span>
        )}
      </div>

      <div className="flex-1 overflow-auto p-4">
        {wbsNodes.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-500">
            Activities are assigned to a WBS element. <Link href={`/forge/scheduling/${projectId}/wbs`} className="font-bold text-amber-700 hover:underline">Add one on the WBS page</Link> first.
          </div>
        ) : (
          <>
            <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
              <div className="flex flex-wrap items-end gap-2 rounded-lg bg-slate-50 p-3">
                <label className="flex flex-col text-xs font-bold text-slate-600">
                  WBS element
                  <select value={draft.wbsId} onChange={(e) => setDraft((c) => ({ ...c, wbsId: e.target.value }))}
                    className="mt-1 rounded border border-slate-300 px-2 py-1.5 text-sm font-normal">
                    <option value="">Select...</option>
                    {wbsNodes.map((node) => (<option key={node.id} value={node.id}>{"— ".repeat(node.depth)}{node.name}</option>))}
                  </select>
                </label>
                <label className="flex flex-col text-xs font-bold text-slate-600">
                  Activity name
                  <input value={draft.name} onChange={(e) => setDraft((c) => ({ ...c, name: e.target.value }))} placeholder="e.g. Pour footings"
                    className="mt-1 rounded border border-slate-300 px-2 py-1.5 text-sm font-normal" />
                </label>
                <label className="flex flex-col text-xs font-bold text-slate-600">
                  Duration (weeks)
                  <input type="number" min={1} max={52} value={draft.durationWeeks} onChange={(e) => setDraft((c) => ({ ...c, durationWeeks: Number(e.target.value) }))}
                    className="mt-1 w-24 rounded border border-slate-300 px-2 py-1.5 text-sm font-normal" />
                </label>
                <button type="button" onClick={handleAddActivity} disabled={!draft.wbsId || !draft.name.trim()}
                  className="rounded bg-slate-950 px-3 py-2 text-sm font-bold text-white disabled:opacity-50">+ Add activity</button>
              </div>
              <ColumnChooser visible={visibleColumns} onToggleColumn={toggleColumn} open={columnChooserOpen} onToggleOpen={() => setColumnChooserOpen((o) => !o)} />
            </div>

            <FiltersBar filters={filters} onChange={setFilters} wbsNodes={wbsNodes} />

            {groups.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-500">
                {allRows.length === 0 ? "No activities yet. Add one above." : "No activities match your filters."}
              </div>
            ) : (
              <>
                {/* Phone (slice 2): stacked activity cards below sm (640px), grouped under the
                    same WBS band headings the desktop table uses. */}
                <div className="space-y-4 sm:hidden" data-scheduling-activities-cards>
                  {groups.map((group) => (
                    <div key={group.wbsId}>
                      <h2 className="mb-2 text-xs font-black uppercase tracking-wide text-slate-600" style={{ paddingLeft: group.depth * 16 }}>
                        {group.code} {group.name} <span className="font-normal normal-case text-slate-400">({group.rows.length})</span>
                      </h2>
                      <div className="space-y-3">
                        {group.rows.map((row) => (
                          <ActivityCard key={row.id} row={row} wbsNodes={wbsNodes} rows={allRows} visibleColumns={visibleColumns}
                            isLinksOpen={editingLinksId === row.id} onToggleLinks={(id) => setEditingLinksId((current) => (current === id ? null : id))}
                            actions={actions} />
                        ))}
                      </div>
                    </div>
                  ))}
                </div>

                <div className="hidden overflow-x-auto sm:block" data-scheduling-activities-table>
                  <table className="w-full min-w-[960px] table-fixed text-left text-sm">
                    <thead>
                      <tr className="border-b border-slate-200 text-xs font-black uppercase tracking-wide text-slate-500">
                        <th className="w-24 py-2">Activity ID</th>
                        <th className="w-1/6 py-2">WBS element</th>
                        <th className="w-1/5 py-2">Activity</th>
                        <th className="py-2">Duration (wks)</th>
                        <th className="py-2">% Complete</th>
                        {visibleColumns.has("earlyStart") && <th className="py-2">Early Start</th>}
                        {visibleColumns.has("earlyFinish") && <th className="py-2">Early Finish</th>}
                        {visibleColumns.has("totalFloat") && <th className="py-2">Total Float</th>}
                        {visibleColumns.has("critical") && <th className="py-2">Critical</th>}
                        {visibleColumns.has("predecessors") && <th className="py-2">Predecessors</th>}
                        {visibleColumns.has("successors") && <th className="py-2">Successors</th>}
                        {visibleColumns.has("gantt") && <th className="py-2">Gantt</th>}
                        <th className="w-10 py-2" />
                      </tr>
                    </thead>
                    <tbody>
                      {groups.map((group) => (
                        <TableGroup key={group.wbsId} group={group} wbsNodes={wbsNodes} rows={allRows} visibleColumns={visibleColumns}
                          editingLinksId={editingLinksId} onToggleLinks={(id) => setEditingLinksId((current) => (current === id ? null : id))}
                          actions={actions} />
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </>
        )}
      </div>

      <DeleteConfirmModal activity={activityPendingDelete} onCancel={() => setConfirmDeleteId(null)} onConfirm={handleConfirmDelete} />
    </section>
  );
}

function TableGroup({ group, wbsNodes, rows, visibleColumns, editingLinksId, onToggleLinks, actions }) {
  return (
    <>
      <WbsGroupHeader group={group} />
      {group.rows.map((row) => (
        <ActivityTableRow key={row.id} row={row} wbsNodes={wbsNodes} rows={rows} visibleColumns={visibleColumns}
          isLinksOpen={editingLinksId === row.id} onToggleLinks={onToggleLinks} actions={actions} />
      ))}
    </>
  );
}
