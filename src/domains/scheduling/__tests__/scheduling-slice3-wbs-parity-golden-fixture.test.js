// Scheduling slice 3 (WBS screen parity on the slice-1 unified activity record, queued Dec 22
// 2026) -- fixture-fidelity proof against the real seeded "Example project" board, reproduced
// verbatim from the literal insert in supabase/migrations/20260818140000_create_forge_scheduling_projects.sql
// (same reproduction slice 1's own golden-fixture test and schedulingRelationalMapping.test.js's
// golden-fixture describe block both already use) -- NOT invented test data, and NOT live tenant
// data either (this is the public demo seed, not a real customer's project).
//
// Proves: (1) WBS node CRUD + real-block assignment round-trips through board state AND the
// relational forward/reverse mapping without disturbing any untouched block or dependency; (2)
// wbsNodeRollup aggregates real durations/percentComplete/CPM dates correctly over a subtree of
// real blocks; (3) deleting a WBS node that real activities are assigned to can NEVER orphan or
// silently delete them -- both the default (unassign) and the explicit reassign resolution leave
// every real block, its Gantt placement, and its real dependencies completely intact.
import { describe, expect, it } from "vitest";
import { hydrateBoardState, assignBlockToWbs } from "@/components/forge/scheduling/schedulingBoardState";
import { addWbsNode, deleteWbsNode, unassignedActivityBlocks, wbsNodeRollup } from "@/components/forge/scheduling/wbsState";
import { boardToRelationalTables } from "../schedulingRelationalMapping";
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

// Real durations/taskCodes from the fixture: Conceptual Design (b12, A1070, 1wk), Feasibility/FEED
// (b13, A1080, 1wk), Detailed Design (b14, A1090, 2wk), Civil Engineering (b15, A1100, 2wk) --
// chained by real dependencies dep32 (b12->b13), dep31 (b13->b14), dep33 (b14->b15).
const ENGINEERING_BLOCK_IDS = ["b12", "b13", "b14", "b15"];

function assignEngineeringPhase(board) {
  let next = addWbsNode(board, { name: "Engineering Phase", parentId: null });
  const wbsId = next.wbs.nodes[0].id;
  for (const blockId of ENGINEERING_BLOCK_IDS) next = assignBlockToWbs(next, blockId, wbsId);
  return { board: next, wbsId };
}

describe("slice 3 WBS fidelity against the real seeded Example project board", () => {
  it("assigning 4 real, dependency-linked blocks to a new WBS node leaves every other block and every dependency byte-identical (negative control)", () => {
    const base = hydrateBoardState(exampleBoard);
    const { board, wbsId } = assignEngineeringPhase(base);

    for (const blockId of ENGINEERING_BLOCK_IDS) {
      expect(board.blocks.find((b) => b.id === blockId).wbsId).toBe(wbsId);
    }
    for (const original of exampleBoard.blocks) {
      if (ENGINEERING_BLOCK_IDS.includes(original.id)) continue;
      const untouched = board.blocks.find((b) => b.id === original.id);
      for (const key of Object.keys(original)) expect(untouched[key]).toEqual(original[key]);
      expect(untouched.wbsId).toBeNull();
    }
    expect(board.dependencies).toEqual(exampleBoard.dependencies);
    expect(unassignedActivityBlocks(board)).toHaveLength(17 - ENGINEERING_BLOCK_IDS.length);
  });

  it("wbsNodeRollup aggregates real durations/percentComplete (weighted) and real CPM dates for the assigned blocks only", () => {
    const base = hydrateBoardState(exampleBoard);
    let { board, wbsId } = assignEngineeringPhase(base);
    // Real % complete on two of the four real blocks (b14 fully done, b15 untouched at 0).
    board = { ...board, blocks: board.blocks.map((b) => (b.id === "b14" ? { ...b, percentComplete: 100 } : b)) };
    // No CPM yet (board.cpm is undefined) -- a real, not-yet-scheduled-by-the-engine board.
    let rollup = wbsNodeRollup(board, wbsId);
    expect(rollup.activityCount).toBe(4);
    // Weighted by duration: (1*0 + 1*0 + 2*100 + 2*0) / (1+1+2+2) = 200/6 = 33.33... -> 33.
    expect(rollup.percentComplete).toBe(33);
    expect(rollup.earliestStart).toBeNull();
    expect(rollup.latestFinish).toBeNull();

    // Attach a real-shaped server CPM result (same byTaskCode shape scheduleProjectAssembly.js
    // returns) keyed by these blocks' real taskCodes.
    board = {
      ...board,
      cpm: { byTaskCode: {
        A1070: { earlyStart: "2026-08-18", earlyFinish: "2026-08-24" },
        A1080: { earlyStart: "2026-08-25", earlyFinish: "2026-08-31" },
        A1090: { earlyStart: "2026-09-01", earlyFinish: "2026-09-14" },
        A1100: { earlyStart: "2026-09-15", earlyFinish: "2026-09-28" },
      } },
    };
    rollup = wbsNodeRollup(board, wbsId);
    expect(rollup.earliestStart).toBe("2026-08-18");
    expect(rollup.latestFinish).toBe("2026-09-28");
    // A sibling node with no activities rolls up to the zero/null shape -- never fabricated dates.
    const siblingBoard = addWbsNode(board, { name: "Empty phase", parentId: null });
    const siblingId = siblingBoard.wbs.nodes.find((n) => n.name === "Empty phase").id;
    expect(wbsNodeRollup(siblingBoard, siblingId)).toEqual({
      activityCount: 0, percentComplete: null, earliestStart: null, latestFinish: null,
      status: null, statusCounts: { not_started: 0, in_progress: 0, complete: 0 }, remainingDurationWeeks: null,
    });
  });

  it("the WBS-assigned, dependency-linked real blocks round-trip through the relational forward/reverse mapping as unified rows", () => {
    const base = hydrateBoardState(exampleBoard);
    const { board, wbsId } = assignEngineeringPhase(base);
    const context = { ownerId: "owner-1", projectId: board.id, projectName: board.projectName, isPublic: false };
    const relational = boardToRelationalTables(board, context);
    expect(relational.blocks).toHaveLength(17);
    for (const blockId of ENGINEERING_BLOCK_IDS) {
      const row = relational.blocks.find((r) => r.id === `${board.id}_${blockId}`);
      expect(row.wbs_node_id).toBe(`${board.id}_${wbsId}`);
      expect(row.lane_id).not.toBeNull();
    }
    const reconstructed = relationalTablesToBoard({ ...relational, project: { ...relational.project, client_metadata: {} } });
    for (const blockId of ENGINEERING_BLOCK_IDS) {
      const block = reconstructed.blocks.find((b) => b.id === blockId);
      expect(block.wbsId).toBe(wbsId);
      expect(block.laneId).toBe(exampleBoard.blocks.find((b) => b.id === blockId).laneId);
    }
    expect(reconstructed.dependencies.map((d) => d.id).sort()).toEqual(exampleBoard.dependencies.map((d) => d.id).sort());
  });

  it("deleting the WBS node (default unassign) leaves all 4 real blocks, their lanes, and the real dep31/dep32/dep33 chain completely intact -- never orphaned, never deleted", () => {
    const base = hydrateBoardState(exampleBoard);
    const { board, wbsId } = assignEngineeringPhase(base);
    const deleted = deleteWbsNode(board, wbsId);

    expect(deleted.wbs.nodes).toHaveLength(0);
    expect(deleted.blocks).toHaveLength(17); // still 17 -- nothing was deleted
    for (const blockId of ENGINEERING_BLOCK_IDS) {
      const survivor = deleted.blocks.find((b) => b.id === blockId);
      const original = exampleBoard.blocks.find((b) => b.id === blockId);
      expect(survivor.wbsId).toBeNull();
      expect(survivor.laneId).toBe(original.laneId);
      expect(survivor.startIdx).toBe(original.startIdx);
      expect(survivor.duration).toBe(original.duration);
    }
    // dep31 (b13->b14), dep32 (b12->b13), dep33 (b14->b15) all survive untouched.
    expect(deleted.dependencies).toEqual(exampleBoard.dependencies);
    expect(unassignedActivityBlocks(deleted).map((b) => b.id).sort()).toEqual(
      exampleBoard.blocks.map((b) => b.id).sort(),
    );
  });

  it("deleting the WBS node with an explicit reassign target moves all 4 real blocks there, still with their real dependencies intact", () => {
    const base = hydrateBoardState(exampleBoard);
    const { board: afterEngineering, wbsId: engineeringId } = assignEngineeringPhase(base);
    const board = addWbsNode(afterEngineering, { name: "Program Backlog", parentId: null });
    const backlogId = board.wbs.nodes.find((n) => n.name === "Program Backlog").id;

    const reassigned = deleteWbsNode(board, engineeringId, { mode: "reassign", targetWbsId: backlogId });
    expect(reassigned.wbs.nodes).toHaveLength(1);
    expect(reassigned.wbs.nodes[0].id).toBe(backlogId);
    for (const blockId of ENGINEERING_BLOCK_IDS) {
      expect(reassigned.blocks.find((b) => b.id === blockId).wbsId).toBe(backlogId);
    }
    expect(reassigned.dependencies).toEqual(exampleBoard.dependencies);
    const rollup = wbsNodeRollup(reassigned, backlogId);
    expect(rollup.activityCount).toBe(4);
  });
});
