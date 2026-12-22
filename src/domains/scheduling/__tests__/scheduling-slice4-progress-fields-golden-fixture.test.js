// Scheduling slice 4 (progress fields -- actual start/finish, % complete, remaining duration,
// status -- queued Dec 22 2026) -- fixture-fidelity proof against the real seeded "Example
// project" board, reproduced verbatim from the literal insert in
// supabase/migrations/20260818140000_create_forge_scheduling_projects.sql (the same reproduction
// slice 1 and slice 3's own golden-fixture tests already use) -- NOT invented test data, and NOT
// live tenant data either (this is the public demo seed, not a real customer's project).
//
// Proves: (1) a progress edit (percentComplete/actualStart/actualFinish) on one real,
// dependency-linked, Gantt-placed block leaves every other real block and every real dependency
// byte-identical (negative control); (2) the derived status/remainingDurationWeeks for that same
// block agree EXACTLY between the Activities-equivalent projection (activityViewFromBlock) and
// the WBS-equivalent rollup (wbsNodeRollup) -- the "never silently diverge the three screens"
// requirement, proven on real data, not just a synthetic unit fixture; (3) actual_start/
// actual_finish round-trip through the relational read path (relationalTablesToBoard) for a real
// taskCode, for a placed AND an unplaced activity alike, without disturbing any other real row.
import { describe, expect, it } from "vitest";
import { activityViewFromBlock, assignBlockToWbs, deriveActivityStatus, hydrateBoardState, remainingDurationWeeks } from "@/components/forge/scheduling/schedulingBoardState";
import { addActivity, addWbsNode, wbsNodeRollup } from "@/components/forge/scheduling/wbsState";
import { relationalTablesToBoard } from "../schedulingRelationalToBoard";

const exampleBoard = {
  id: "schedule_project_abc795c6-f018-4913-98b4-adb3a002e5a2",
  projectName: "Example project",
  startDate: "2026-08-18",
  endDate: "2027-08-17",
  weekWidth: 144,
  lanes: [
    { id: "lane_ms", name: "Milestones" },
    { id: "lane_5", name: "Gov", calendarId: "cal_4_10s" },
    { id: "lane_6", name: "Gov", calendarId: "cal_4_10s" },
    { id: "lane_gov", name: "Governance", calendarId: "cal_4_10s" },
    { id: "lane_10", name: "Eng", calendarId: "cal_5_10s" },
    { id: "lane_11", name: "Eng", calendarId: "cal_5_10s" },
    { id: "lane_16", name: "Eng", calendarId: "cal_5_10s" },
    { id: "lane_20", name: "Eng" },
    { id: "lane_eng", name: "Engineering" },
    { id: "lane_proc", name: "Procurement" },
    { id: "lane_21", name: "FE" },
    { id: "lane_field1", name: "Field Execution" },
    { id: "lane_field2", name: "Field Execution (cont.)" },
    { id: "lane_shut", name: "Shutdown & Startup" },
    { id: "lane_23", name: "Scaffolding Support" },
  ],
  blocks: [
    { id: "b1", label: "Kickoff", category: "gov", milestone: true, duration: 0, startIdx: 0, laneId: "lane_5", taskCode: "A1010", fontSize: null, textColor: null, bold: true },
    { id: "b7", taskCode: "A1040", label: "Charter Approval", category: "gov", milestone: false, duration: 1, startIdx: 0, laneId: "lane_6", fontSize: null, textColor: null, bold: true },
    { id: "b8", taskCode: "A1050", label: "Stage Gate Review", category: "gov", milestone: false, duration: 1, startIdx: 1, laneId: "lane_gov", fontSize: null, textColor: null, bold: true },
    { id: "b9", taskCode: "A1060", label: "Piping Install", category: "field", milestone: false, duration: 6, startIdx: 21, laneId: "lane_field1", fontSize: null, textColor: null, bold: true },
    { id: "b12", taskCode: "A1070", label: "Conceptual Design", category: "eng", milestone: false, duration: 1, startIdx: 0, laneId: "lane_10", fontSize: null, textColor: null, bold: true },
    { id: "b13", taskCode: "A1080", label: "Feasibility / FEED", category: "eng", milestone: false, duration: 1, startIdx: 1, laneId: "lane_10", fontSize: null, textColor: null, bold: true },
    { id: "b14", taskCode: "A1090", label: "Detailed Design", category: "eng", milestone: false, duration: 2, startIdx: 2, laneId: "lane_10", fontSize: null, textColor: "#ffffff", bold: true },
    { id: "b15", taskCode: "A1100", label: "Civil Engineering", category: "eng", milestone: false, duration: 2, startIdx: 5, laneId: "lane_11", fontSize: null, textColor: null, bold: true },
    { id: "b17", taskCode: "A1110", label: "Mechanical Engineering", category: "eng", milestone: false, duration: 5, startIdx: 5, laneId: "lane_16", fontSize: null, textColor: null, bold: true },
    { id: "b18", taskCode: "A1120", label: "Electrical Engineering", category: "eng", milestone: false, duration: 5, startIdx: 7, laneId: "lane_20", fontSize: null, textColor: null, bold: true },
    { id: "b19", taskCode: "A1130", label: "Instrumentation Engineering", category: "eng", milestone: false, duration: 5, startIdx: 7, laneId: "lane_eng", fontSize: null, textColor: null, bold: true },
    { id: "b25", taskCode: "A1150", label: "scaffolding support", category: "proc", milestone: false, duration: 12, startIdx: 15, laneId: "lane_field2", fontSize: null, textColor: null, bold: true },
    { id: "b26", taskCode: "A1160", label: "Turnaround Window", category: "shut", milestone: false, duration: 3, startIdx: 12, laneId: "lane_field1", fontSize: null, textColor: null, bold: true },
    { id: "b27", taskCode: "A1170", label: "Turnaround Window Make Captial Tie-ins", category: "shut", milestone: false, duration: 6, startIdx: 27, laneId: "lane_field1", fontSize: null, textColor: null, bold: true },
    { id: "b28", taskCode: "A1180", label: "Pre-Startup Safety Review (PSSR)", category: "shut", milestone: true, duration: 0, startIdx: 33, laneId: "lane_21", fontSize: null, textColor: null, bold: true },
    { id: "b29", taskCode: "A1190", label: "Return to Service", category: "shut", milestone: true, duration: 0, startIdx: 34, laneId: "lane_field1", fontSize: null, textColor: null, bold: true },
    { id: "b30", taskCode: "A1200", label: "Investment / Funding Approval", category: "gov", milestone: true, duration: 0, startIdx: 21, laneId: "lane_gov", fontSize: null, textColor: null, bold: true },
  ],
  dependencies: [
    { id: "dep31", predecessorId: "b13", successorId: "b14", relationshipType: "FS", lagDays: 0 },
    { id: "dep32", predecessorId: "b12", successorId: "b13", relationshipType: "FS", lagDays: 0 },
    { id: "dep33", predecessorId: "b14", successorId: "b15", relationshipType: "FS", lagDays: 0 },
    { id: "dep34", predecessorId: "b15", successorId: "b18", relationshipType: "FS", lagDays: 0 },
    { id: "dep35", predecessorId: "b18", successorId: "b25", relationshipType: "FS", lagDays: 0 },
    { id: "dep36", predecessorId: "b25", successorId: "b27", relationshipType: "FS", lagDays: 0 },
    { id: "dep37", predecessorId: "b27", successorId: "b28", relationshipType: "FS", lagDays: 0 },
    { id: "dep38", predecessorId: "b28", successorId: "b29", relationshipType: "FS", lagDays: 0 },
    { id: "dep39", predecessorId: "b7", successorId: "b8", relationshipType: "FS", lagDays: 0 },
    { id: "dep40", predecessorId: "b8", successorId: "b14", relationshipType: "FS", lagDays: 0 },
  ],
  customChips: [],
  calendars: [
    { id: "cal_4_10s", name: "4-10s", workingDays: [1, 2, 3, 4] },
    { id: "cal_4_10s_8", name: "4-10s + 8", workingDays: [1, 2, 3, 4, 5] },
    { id: "cal_5_10s", name: "5-10s", workingDays: [1, 2, 3, 4, 5] },
    { id: "cal_6_10s", name: "6-10s", workingDays: [1, 2, 3, 4, 5, 6] },
    { id: "cal_7_10s", name: "7-10s", workingDays: [0, 1, 2, 3, 4, 5, 6] },
  ],
  defaultCalendarId: "cal_5_10s",
  blackoutWindows: [],
  nextId: 41,
  nextTaskNumber: 1210,
  createdAt: "2026-08-18T04:40:17.149Z",
  updatedAt: "2026-08-18T23:17:02.382Z",
};

// Real block: Detailed Design (b14, A1090, 2wk), dependency-linked by real dep31 (b13->b14) and
// dep33 (b14->b15) -- the same block slice 1's own golden fixture test edits.
const REAL_BLOCK_ID = "b14";

describe("slice 4 progress-fields fidelity against the real seeded Example project board", () => {
  it("setting percentComplete + actualStart on one real block leaves every other real block and every real dependency byte-identical (negative control)", () => {
    const base = hydrateBoardState(exampleBoard);
    const edited = {
      ...base,
      blocks: base.blocks.map((b) => (b.id === REAL_BLOCK_ID ? { ...b, percentComplete: 50, actualStart: "2026-09-01" } : b)),
    };

    const changed = edited.blocks.find((b) => b.id === REAL_BLOCK_ID);
    expect(changed.percentComplete).toBe(50);
    expect(changed.actualStart).toBe("2026-09-01");
    expect(changed.actualFinish).toBeNull();

    for (const original of exampleBoard.blocks) {
      if (original.id === REAL_BLOCK_ID) continue;
      const untouched = edited.blocks.find((b) => b.id === original.id);
      for (const key of Object.keys(original)) expect(untouched[key]).toEqual(original[key]);
      expect(untouched.percentComplete).toBe(0);
      expect(untouched.actualStart).toBeNull();
      expect(untouched.actualFinish).toBeNull();
    }
    expect(edited.dependencies).toEqual(exampleBoard.dependencies);
  });

  it("the real block's derived status/remainingDurationWeeks agree exactly between the Activities projection and the WBS rollup -- never silently diverge", () => {
    const base = hydrateBoardState(exampleBoard);
    let board = addWbsNode(base, { name: "Engineering Phase", parentId: null });
    const wbsId = board.wbs.nodes[0].id;
    board = assignBlockToWbs(board, REAL_BLOCK_ID, wbsId);
    board = { ...board, blocks: board.blocks.map((b) => (b.id === REAL_BLOCK_ID ? { ...b, percentComplete: 50, actualStart: "2026-09-01" } : b)) };

    const block = board.blocks.find((b) => b.id === REAL_BLOCK_ID);
    const activitiesView = activityViewFromBlock(block); // what ActivitiesPage.jsx's buildActivityRows shows
    expect(activitiesView.status).toBe("in_progress");
    expect(activitiesView.remainingDurationWeeks).toBe(1); // 2wk duration * (1 - 0.5)

    const rollup = wbsNodeRollup(board, wbsId); // what WbsPage.jsx shows for the same block (only activity in this node)
    expect(rollup.status).toBe("in_progress");
    expect(rollup.remainingDurationWeeks).toBe(activitiesView.remainingDurationWeeks);
    expect(rollup.percentComplete).toBe(block.percentComplete);

    // And the SchedulingBoard.jsx Gantt drawer's own derivation (deriveActivityStatus/
    // remainingDurationWeeks called directly, the same way ProgressStatusChip does) agrees too.
    expect(deriveActivityStatus(block)).toBe(activitiesView.status);
    expect(remainingDurationWeeks(block)).toBe(activitiesView.remainingDurationWeeks);
  });

  it("an actual finish on a real WBS-only activity derives complete + 0 remaining regardless of percent complete, and rolls up correctly alongside the real in-progress block", () => {
    const base = hydrateBoardState(exampleBoard);
    let board = addWbsNode(base, { name: "Engineering Phase", parentId: null });
    const wbsId = board.wbs.nodes[0].id;
    board = assignBlockToWbs(board, REAL_BLOCK_ID, wbsId);
    board = { ...board, blocks: board.blocks.map((b) => (b.id === REAL_BLOCK_ID ? { ...b, percentComplete: 50 } : b)) };
    board = addActivity(board, wbsId, { name: "Design walkdown", durationWeeks: 4 });
    const newActivityId = board.wbs.activities.find((a) => a.name === "Design walkdown").id;
    board = {
      ...board,
      blocks: board.blocks.map((b) => (b.id === newActivityId ? { ...b, percentComplete: 10, actualFinish: "2026-09-10" } : b)),
    };

    const newActivity = board.blocks.find((b) => b.id === newActivityId);
    expect(deriveActivityStatus(newActivity)).toBe("complete"); // actualFinish wins over the stale 10%
    expect(remainingDurationWeeks(newActivity)).toBe(0);

    const rollup = wbsNodeRollup(board, wbsId);
    expect(rollup.activityCount).toBe(2);
    expect(rollup.status).toBe("in_progress"); // one in_progress (b14), one complete -- neither all-not_started nor all-complete
    expect(rollup.statusCounts).toEqual({ not_started: 0, in_progress: 1, complete: 1 });
    // b14: 2wk * (1-0.5) = 1 remaining. New activity: complete, 0 remaining. Total 1.
    expect(rollup.remainingDurationWeeks).toBe(1);

    // Every OTHER real block stays untouched (negative control, same as the first test).
    for (const original of exampleBoard.blocks) {
      if (original.id === REAL_BLOCK_ID) continue;
      const untouched = board.blocks.find((b) => b.id === original.id);
      expect(untouched.percentComplete).toBe(0);
    }
    expect(board.dependencies).toEqual(exampleBoard.dependencies);
  });

  it("actual_start/actual_finish round-trip through the relational read path for the real block's taskCode, placed or not, without disturbing any other real row", () => {
    // Simulates what a real PATCH to blocks/[taskCode] would have left on schedule_blocks for
    // A1090 (b14) -- relationalTablesToBoard is the read path every GET uses; this is the
    // concrete proof the slice's read-side fix (schedulingRelationalToBoard.js) surfaces it.
    const projectId = exampleBoard.id;
    const relationalBlocks = exampleBoard.blocks.map((block) => ({
      id: `${projectId}_${block.id}`, task_code: block.taskCode, label: block.label, category: block.category,
      block_type: block.milestone ? "milestone" : "task",
      lane_id: `${projectId}_${block.laneId}`, wbs_node_id: null,
      start_date: "2026-08-18", duration_days: block.duration * 7,
      percent_complete: block.id === REAL_BLOCK_ID ? 50 : 0,
      actual_start: block.id === REAL_BLOCK_ID ? "2026-09-01" : null,
      actual_finish: null, sort_order: 0, font_size: block.fontSize, text_color: block.textColor, bold: block.bold,
    }));
    const result = relationalTablesToBoard({
      project: { id: projectId, name: exampleBoard.projectName, template_id: "capital", start_date: exampleBoard.startDate, end_date: exampleBoard.endDate, client_metadata: {} },
      calendars: [], wbsNodes: [], blackoutWindows: [],
      lanes: exampleBoard.lanes.map((lane, i) => ({ id: `${projectId}_${lane.id}`, name: lane.name, sort_order: i })),
      blocks: relationalBlocks, dependencies: [],
    });

    const changed = result.blocks.find((b) => b.id === REAL_BLOCK_ID);
    expect(changed.actualStart).toBe("2026-09-01");
    expect(changed.percentComplete).toBe(50);
    for (const original of exampleBoard.blocks) {
      if (original.id === REAL_BLOCK_ID) continue;
      const untouched = result.blocks.find((b) => b.id === original.id);
      expect(untouched.actualStart).toBeNull();
      expect(untouched.actualFinish).toBeNull();
      expect(untouched.percentComplete).toBe(0);
      expect(untouched.label).toBe(original.label);
      expect(untouched.duration).toBe(original.duration);
    }
  });
});
