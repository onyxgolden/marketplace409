// Scheduling slice 1 (unify activity populations, Jason's slices 1-6 done-definition, queued
// Dec 21 2026) -- fixture-fidelity proof against the real seeded "Example project" board,
// reproduced verbatim from the literal insert in
// supabase/migrations/20260818140000_create_forge_scheduling_projects.sql (same reproduction
// schedulingRelationalMapping.test.js's own golden-fixture describe block uses) -- NOT invented
// test data, and NOT live tenant data either (this is the public demo seed, not a real
// customer's project).
//
// Proves: (1) migrating a real, un-migrated production board through hydrateBoardState adds
// only the two new fields, byte-identical dates/lanes/dependencies/taskCodes otherwise; (2) the
// unify action (assignBlockToWbs) on a REAL block that already has real dependencies leaves its
// CPM-relevant fields (laneId, startIdx, duration) and those dependencies completely untouched;
// (3) every other block in this 17-block project is unaffected (negative control -- this is a
// surgical, additive change, not a global rewrite); (4) the unification round-trips correctly
// through the relational forward/reverse mapping.
import { describe, expect, it } from "vitest";
import { hydrateBoardState, assignBlockToWbs } from "@/components/forge/scheduling/schedulingBoardState";
import { addWbsNode } from "@/components/forge/scheduling/wbsState";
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
  // No `wbs` key at all -- matches the real seeded row exactly, and is the actual case slice 1's
  // migration path has to handle: a real production board with no WBS concept touched yet.
};

describe("slice 1 migration fidelity against the real seeded Example project board", () => {
  it("hydrateBoardState migrates a real, un-migrated board additively: same 17 blocks, same dates/lanes/taskCodes, only wbsId/percentComplete added", () => {
    const hydrated = hydrateBoardState(exampleBoard);
    expect(hydrated.blocks).toHaveLength(17);
    for (const original of exampleBoard.blocks) {
      const migrated = hydrated.blocks.find((b) => b.id === original.id);
      expect(migrated).toBeDefined();
      // Every original field is byte-identical -- this migration adds, it never alters.
      for (const key of Object.keys(original)) expect(migrated[key]).toEqual(original[key]);
      expect(migrated.wbsId).toBeNull();
      expect(migrated.percentComplete).toBe(0);
    }
    expect(hydrated.dependencies).toEqual(exampleBoard.dependencies);
    expect(hydrated.wbs).toEqual({ nodes: [], activities: [] });
  });

  it("the unify action on a real block with real dependencies (b14, Detailed Design) leaves its CPM-relevant fields and both its dependencies untouched", () => {
    let board = hydrateBoardState(exampleBoard);
    board = addWbsNode(board, { name: "Engineering Phase", parentId: null });
    const wbsId = board.wbs.nodes[0].id;
    const before = board.blocks.find((b) => b.id === "b14");

    board = assignBlockToWbs(board, "b14", wbsId);

    const after = board.blocks.find((b) => b.id === "b14");
    expect(after.laneId).toBe(before.laneId);
    expect(after.startIdx).toBe(before.startIdx);
    expect(after.duration).toBe(before.duration);
    expect(after.taskCode).toBe(before.taskCode);
    expect(after.wbsId).toBe(wbsId);
    // dep31 (b13->b14) and dep40 (b8->b14) are untouched -- the unify action is additive, it
    // does not touch the dependency graph at all.
    expect(board.dependencies).toEqual(exampleBoard.dependencies);
    // Now visible on the Activities/WBS screens, still scheduled (has real dates).
    const activityView = board.wbs.activities.find((a) => a.id === "b14");
    expect(activityView).toMatchObject({ wbsId, scheduled: true });

    // Negative control: every OTHER block in this 17-block project is completely unaffected --
    // this is a surgical, single-record change, not a global rewrite.
    for (const original of exampleBoard.blocks) {
      if (original.id === "b14") continue;
      const untouched = board.blocks.find((b) => b.id === original.id);
      for (const key of Object.keys(original)) expect(untouched[key]).toEqual(original[key]);
      expect(untouched.wbsId).toBeNull();
    }
  });

  it("the unified b14 round-trips through the relational forward/reverse mapping as ONE row carrying both lane_id and wbs_node_id", () => {
    let board = hydrateBoardState(exampleBoard);
    board = addWbsNode(board, { name: "Engineering Phase", parentId: null });
    const wbsId = board.wbs.nodes[0].id;
    board = assignBlockToWbs(board, "b14", wbsId);

    const context = { ownerId: "owner-1", projectId: board.id, projectName: board.projectName, isPublic: false };
    const relational = boardToRelationalTables(board, context);
    const b14Row = relational.blocks.find((row) => row.id === `${board.id}_b14`);
    expect(b14Row.lane_id).toBe(`${board.id}_lane_10`);
    expect(b14Row.wbs_node_id).toBe(`${board.id}_${wbsId}`);
    // Exactly 17 rows -- no duplicate row was created for the now-unified block.
    expect(relational.blocks).toHaveLength(17);

    const reconstructed = relationalTablesToBoard({ ...relational, project: { ...relational.project, client_metadata: {} } });
    const b14Reconstructed = reconstructed.blocks.find((b) => b.id === "b14");
    expect(b14Reconstructed.laneId).toBe("lane_10");
    expect(b14Reconstructed.wbsId).toBe(wbsId);
    expect(b14Reconstructed.startIdx).toBe(2);
    expect(b14Reconstructed.duration).toBe(2);
  });
});
