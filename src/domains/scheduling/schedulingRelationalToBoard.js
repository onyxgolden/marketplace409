// Reverse of schedulingRelationalMapping.js's boardToRelationalTables: takes the schedule_*
// relational rows for one project and reconstructs the exact board object shape
// schedulingBoardState.js expects, so the existing (unchanged) Gantt/WBS UI can keep operating
// entirely in its own week-index in-memory shape while the relational tables are the actual
// source of truth on disk. See src/app/api/forge/scheduling/[projectId]/route.js for the read
// path this feeds, and schedulingRelationalMapping.js for the forward direction this inverts.
//
// De-namespacing: every relational id is `<projectId>_<legacy id>` (see boardToRelationalTables);
// stripping the known-length `${projectId}_` prefix is unambiguous even though a legacy id can
// itself contain underscores (e.g. "lane_5") -- this is a fixed-length slice, not a split.
//
// client_metadata carries the board's UI/config fields that have no relational column of their
// own (weekWidth, categoryNames, starterChips, customChips) -- see the migration that added it
// (supabase/migrations/20260904230000_add_schedule_project_resync_function.sql) for why.

import { daysBetweenISO } from "./schedulingRelationalMapping";

// Exported (SCHED-11) so a route can de-namespace an id computed OUTSIDE this file's own mapping
// (e.g. schedulingCycleDiagnosis.js's suggested dependency id) before embedding it in `board`,
// where every other id has already been through this same stripping. No behavior change to this
// file's own callers.
export function stripNamespace(projectId, namespacedId) {
  return namespacedId == null ? namespacedId : namespacedId.slice(projectId.length + 1);
}

function relationalCalendarToBoard(projectId, calendar) {
  return Object.freeze({
    id: stripNamespace(projectId, calendar.id),
    name: calendar.name,
    workingDays: calendar.working_days,
  });
}

function relationalWbsNodeToBoard(projectId, node) {
  return Object.freeze({
    id: stripNamespace(projectId, node.id),
    code: node.code,
    name: node.name,
    parentId: node.parent_id ? stripNamespace(projectId, node.parent_id) : null,
    order: node.sort_order,
  });
}

function relationalBlackoutWindowToBoard(projectId, window) {
  return Object.freeze({
    id: stripNamespace(projectId, window.id),
    label: window.label,
    startDate: window.start_date,
    endDate: window.end_date,
  });
}

function relationalLaneToBoard(projectId, lane) {
  return Object.freeze({
    id: stripNamespace(projectId, lane.id),
    name: lane.name,
    ...(lane.calendar_id ? { calendarId: stripNamespace(projectId, lane.calendar_id) } : {}),
  });
}

// Slice 1 (unify activity populations): every schedule_blocks row -- Gantt-placed, WBS-assigned,
// or both -- becomes exactly ONE entry in board.blocks, carrying whichever of laneId/wbsId the
// row actually has (null, not stripNamespace'd, when the underlying column is null). Hammock
// block_type has no board representation (nothing creates one yet) and is silently excluded, not
// an error. board.wbs.activities is derived from this same array by schedulingBoardState.js's
// deriveWbsActivitiesView once relationalTablesToBoard hands off to hydrateBoardState (see the
// GET route) -- this function itself only needs to produce the one unified list.
function relationalBlockToUnifiedBlock(projectId, projectStartDate, block) {
  const isMilestone = block.block_type === "milestone";
  const isPlaced = block.lane_id != null;
  return Object.freeze({
    id: stripNamespace(projectId, block.id),
    taskCode: block.task_code,
    label: block.label,
    category: block.category,
    milestone: isMilestone,
    duration: isMilestone ? 0 : Math.round(block.duration_days / 7),
    startIdx: isPlaced ? Math.round(daysBetweenISO(projectStartDate, block.start_date) / 7) : 0,
    laneId: isPlaced ? stripNamespace(projectId, block.lane_id) : null,
    wbsId: block.wbs_node_id != null ? stripNamespace(projectId, block.wbs_node_id) : null,
    percentComplete: block.percent_complete ?? 0,
    // Slice 4 (progress fields): actual_start/actual_finish already existed on schedule_blocks
    // (the pre-existing progress-tracking PATCH route writes them -- see blocks/[taskCode]/
    // route.js) but, unlike percent_complete, were never read back onto board.blocks at all --
    // the Gantt drawer could only see them via board.cpm.byTaskCode, which excludes every
    // WBS-only (unplaced) block by construction (selectGanttBlocks filters to lane_id != null).
    // Mapping them here, the exact same way percent_complete already is, closes that gap for
    // every block regardless of placement -- zero migration, this is a read-side fix onto
    // columns that already exist.
    actualStart: block.actual_start ?? null,
    actualFinish: block.actual_finish ?? null,
    sortOrder: block.sort_order ?? 0,
    fontSize: block.font_size ?? null,
    textColor: block.text_color ?? null,
    bold: block.bold ?? true,
  });
}

function relationalDependencyToBoard(projectId, dependency) {
  return Object.freeze({
    id: stripNamespace(projectId, dependency.id),
    predecessorId: stripNamespace(projectId, dependency.predecessor_id),
    successorId: stripNamespace(projectId, dependency.successor_id),
    relationshipType: dependency.relationship_type,
    lagDays: dependency.lag_days ?? 0,
  });
}

export function relationalTablesToBoard({ project, calendars = [], wbsNodes = [], blackoutWindows = [], lanes = [], blocks = [], dependencies = [] }) {
  const projectId = project.id;
  const metadata = project.client_metadata || {};

  // Hammock block_type still has no board representation (nothing creates one yet); every
  // other row -- Gantt-only, WBS-only, or both -- becomes one unified board.blocks entry.
  const unifiedBlocks = blocks.filter((block) => block.block_type !== "hammock");

  return Object.freeze({
    id: projectId,
    projectName: project.name,
    templateId: project.template_id,
    startDate: project.start_date,
    endDate: project.end_date,
    weekWidth: metadata.weekWidth ?? 90,
    lanes: Object.freeze([...lanes].sort((a, b) => a.sort_order - b.sort_order).map((lane) => relationalLaneToBoard(projectId, lane))),
    categoryNames: metadata.categoryNames ?? {},
    starterChips: metadata.starterChips ?? [],
    customChips: metadata.customChips ?? [],
    blocks: Object.freeze(unifiedBlocks.map((block) => relationalBlockToUnifiedBlock(projectId, project.start_date, block))),
    dependencies: Object.freeze(dependencies.map((dependency) => relationalDependencyToBoard(projectId, dependency))),
    calendars: Object.freeze(calendars.map((calendar) => relationalCalendarToBoard(projectId, calendar))),
    defaultCalendarId: project.default_calendar_id ? stripNamespace(projectId, project.default_calendar_id) : null,
    blackoutWindows: Object.freeze(blackoutWindows.map((window) => relationalBlackoutWindowToBoard(projectId, window))),
    wbs: Object.freeze({
      nodes: Object.freeze(wbsNodes.map((node) => relationalWbsNodeToBoard(projectId, node))),
      // Caller (the GET route, via hydrateBoardState -> withDerivedWbsActivities) recomputes
      // this from the unified blocks array above as the authoritative derived mirror -- this is
      // only a correct-in-isolation default for this function's own direct unit tests.
      activities: Object.freeze(unifiedBlocks.filter((block) => block.wbs_node_id != null).map((block) => Object.freeze({
        id: stripNamespace(projectId, block.id), code: block.task_code,
        wbsId: stripNamespace(projectId, block.wbs_node_id), name: block.label,
        durationWeeks: block.block_type === "milestone" ? 0 : Math.round(block.duration_days / 7),
        percentComplete: block.percent_complete ?? 0,
        actualStart: block.actual_start ?? null, actualFinish: block.actual_finish ?? null,
        order: block.sort_order ?? 0,
        scheduled: block.lane_id != null,
      }))),
    }),
    nextId: project.next_id ?? 1,
    nextTaskNumber: project.next_task_number ?? 1010,
    createdAt: project.created_at,
    updatedAt: project.updated_at,
    // SCHED-20: the optimistic-concurrency token the client must echo back as
    // expectedRevision on its next PUT -- see save_schedule_project_board.
    boardRevision: project.board_revision ?? 0,
  });
}
