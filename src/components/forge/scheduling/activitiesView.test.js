// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { hydrateBoardState, assignBlockToWbs, addDependency } from "./schedulingBoardState";
import { addWbsNode, addActivity } from "./wbsState";
import {
  buildActivityRows, groupActivityRowsByWbs, filterActivityRows, flattenWbsNodes,
  loadVisibleOptionalColumns, saveVisibleOptionalColumns, OPTIONAL_ACTIVITY_COLUMN_KEYS,
  activityColumnsStorageKey,
} from "./activitiesView";

function boardWithTwoWbsNodesAndOneScheduledOneUnscheduledActivity() {
  let board = hydrateBoardState({ id: "p1", nextTaskNumber: 1020, blocks: [
    { id: "b1", taskCode: "A1010", label: "Pour footings", category: "field", milestone: false, duration: 2, startIdx: 0, laneId: "lane_field1" },
  ], lanes: [{ id: "lane_field1", name: "Field Execution" }] });
  board = addWbsNode(board, { name: "Phase 1", parentId: null });
  const phase1 = board.wbs.nodes[0].id;
  board = addWbsNode(board, { name: "Phase 2", parentId: null });
  const phase2 = board.wbs.nodes[1].id;
  board = assignBlockToWbs(board, "b1", phase1); // scheduled: laneId already set
  board = addActivity(board, phase2, { name: "Site survey", durationWeeks: 1 }); // unscheduled
  board = { ...board, cpm: { byTaskCode: { A1010: { earlyStart: "2026-01-05", earlyFinish: "2026-01-16", totalFloatDays: 0, isCritical: true } } } };
  return { board, phase1, phase2 };
}

describe("buildActivityRows", () => {
  it("enriches a scheduled activity with its CPM result, and an unscheduled one with nulls", () => {
    const { board } = boardWithTwoWbsNodesAndOneScheduledOneUnscheduledActivity();
    const rows = buildActivityRows(board);
    expect(rows).toHaveLength(2);

    const scheduled = rows.find((r) => r.code === "A1010");
    expect(scheduled.scheduled).toBe(true);
    expect(scheduled).toMatchObject({ earlyStart: "2026-01-05", earlyFinish: "2026-01-16", totalFloatDays: 0, isCritical: true });

    const unscheduled = rows.find((r) => r.name === "Site survey");
    expect(unscheduled.scheduled).toBe(false);
    expect(unscheduled).toMatchObject({ earlyStart: null, earlyFinish: null, totalFloatDays: null, isCritical: false });
  });

  it("never fabricates CPM data for a block whose taskCode has no board.cpm entry at all", () => {
    const { board } = boardWithTwoWbsNodesAndOneScheduledOneUnscheduledActivity();
    const boardNoCpm = { ...board, cpm: undefined };
    const rows = buildActivityRows(boardNoCpm);
    for (const row of rows) expect(row).toMatchObject({ earlyStart: null, earlyFinish: null, totalFloatDays: null, isCritical: false });
  });

  it("surfaces predecessor/successor links with the OTHER block's own taskCode/name/relationship", () => {
    let board = hydrateBoardState({ id: "p1", blocks: [
      { id: "b1", taskCode: "A1010", label: "Footings", category: "field", milestone: false, duration: 2, startIdx: 0, laneId: "lane_1" },
      { id: "b2", taskCode: "A1020", label: "Framing", category: "field", milestone: false, duration: 3, startIdx: 2, laneId: "lane_1" },
    ], lanes: [{ id: "lane_1", name: "Field" }] });
    board = addWbsNode(board, { name: "Phase 1", parentId: null });
    const wbsId = board.wbs.nodes[0].id;
    board = assignBlockToWbs(board, "b1", wbsId);
    board = assignBlockToWbs(board, "b2", wbsId);
    board = addDependency(board, "b1", "b2", "FS", 2);

    const rows = buildActivityRows(board);
    const footings = rows.find((r) => r.code === "A1010");
    const framing = rows.find((r) => r.code === "A1020");
    expect(footings.successors).toEqual([{ dependencyId: expect.any(String), blockId: "b2", taskCode: "A1020", name: "Framing", relationshipType: "FS", lagDays: 2 }]);
    expect(footings.predecessors).toEqual([]);
    expect(framing.predecessors).toEqual([{ dependencyId: expect.any(String), blockId: "b1", taskCode: "A1010", name: "Footings", relationshipType: "FS", lagDays: 2 }]);
    expect(framing.successors).toEqual([]);
  });
});

describe("groupActivityRowsByWbs", () => {
  it("groups rows into WBS-tree-ordered bands, omitting a WBS node with no matching rows", () => {
    const { board, phase1, phase2 } = boardWithTwoWbsNodesAndOneScheduledOneUnscheduledActivity();
    const rows = buildActivityRows(board);

    const allGroups = groupActivityRowsByWbs(board, rows);
    expect(allGroups.map((g) => g.wbsId)).toEqual([phase1, phase2]);
    expect(allGroups[0].rows).toHaveLength(1);
    expect(allGroups[0].rows[0].code).toBe("A1010");

    // Filtering down to just phase1's row should drop phase2's band entirely -- no empty
    // band left behind to clutter a filtered view.
    const onlyScheduled = filterActivityRows(rows, { status: "scheduled" });
    const filteredGroups = groupActivityRowsByWbs(board, onlyScheduled);
    expect(filteredGroups).toHaveLength(1);
    expect(filteredGroups[0].wbsId).toBe(phase1);
  });

  it("orders bands by WBS tree order (code order), not alphabetically by name", () => {
    let board = hydrateBoardState({ id: "p1" });
    board = addWbsNode(board, { name: "Zeta phase", parentId: null }); // code "1"
    const zeta = board.wbs.nodes[0].id;
    board = addWbsNode(board, { name: "Alpha phase", parentId: null }); // code "2"
    const alpha = board.wbs.nodes[1].id;
    board = addActivity(board, zeta, { name: "Task in zeta" });
    board = addActivity(board, alpha, { name: "Task in alpha" });
    const rows = buildActivityRows(board);
    const groups = groupActivityRowsByWbs(board, rows);
    expect(groups.map((g) => g.name)).toEqual(["Zeta phase", "Alpha phase"]);
  });
});

describe("filterActivityRows", () => {
  const rows = Object.freeze([
    Object.freeze({ code: "A1010", name: "Pour footings", wbsId: "w1", scheduled: true, isCritical: true }),
    Object.freeze({ code: "A1020", name: "Framing", wbsId: "w2", scheduled: false, isCritical: false }),
  ]);

  it("defaults to passing every row through unfiltered", () => {
    expect(filterActivityRows(rows)).toEqual(rows);
  });
  it("matches search against name or code, case-insensitively", () => {
    expect(filterActivityRows(rows, { search: "foot" }).map((r) => r.code)).toEqual(["A1010"]);
    expect(filterActivityRows(rows, { search: "a1020" }).map((r) => r.code)).toEqual(["A1020"]);
  });
  it("filters by WBS element", () => {
    expect(filterActivityRows(rows, { wbsId: "w2" }).map((r) => r.code)).toEqual(["A1020"]);
  });
  it("filters by scheduled/unscheduled status", () => {
    expect(filterActivityRows(rows, { status: "scheduled" }).map((r) => r.code)).toEqual(["A1010"]);
    expect(filterActivityRows(rows, { status: "unscheduled" }).map((r) => r.code)).toEqual(["A1020"]);
  });
  it("filters to critical-only", () => {
    expect(filterActivityRows(rows, { criticalOnly: true }).map((r) => r.code)).toEqual(["A1010"]);
  });
});

describe("column chooser persistence", () => {
  it("round-trips a chosen set through localStorage, scoped by projectId", () => {
    window.localStorage.clear();
    expect(loadVisibleOptionalColumns("p1")).toEqual(new Set(OPTIONAL_ACTIVITY_COLUMN_KEYS));
    saveVisibleOptionalColumns("p1", new Set(["earlyStart", "critical"]));
    expect(loadVisibleOptionalColumns("p1")).toEqual(new Set(["earlyStart", "critical"]));
    // A different project's key is untouched.
    expect(loadVisibleOptionalColumns("p2")).toEqual(new Set(OPTIONAL_ACTIVITY_COLUMN_KEYS));
    expect(window.localStorage.getItem(activityColumnsStorageKey("p1"))).toContain("earlyStart");
  });

  it("falls back to every optional column visible on corrupted storage", () => {
    window.localStorage.setItem(activityColumnsStorageKey("p3"), "{not json");
    expect(loadVisibleOptionalColumns("p3")).toEqual(new Set(OPTIONAL_ACTIVITY_COLUMN_KEYS));
  });
});

// --- Fixture-fidelity negative control, against the real seeded "Example project" board -----
// Same literal reproduction scheduling-slice1-unify-golden-fixture.test.js uses (from the
// production seed migration), not invented test data -- proves activitiesView surfaces real
// WBS-assigned, already-dependency-linked blocks correctly without the board mutations
// themselves touching any OTHER block (that non-interference is already proven at the
// schedulingBoardState layer by slice 1's own test; this proves the VIEW layer built on top of
// it reads the result correctly too).
const exampleBoard = {
  id: "schedule_project_abc795c6-f018-4913-98b4-adb3a002e5a2",
  projectName: "Example project",
  startDate: "2026-08-18",
  endDate: "2027-08-17",
  lanes: [
    { id: "lane_5", name: "Gov" }, { id: "lane_6", name: "Gov" }, { id: "lane_gov", name: "Governance" },
    { id: "lane_10", name: "Eng" }, { id: "lane_11", name: "Eng" },
  ],
  blocks: [
    { id: "b7", taskCode: "A1040", label: "Charter Approval", category: "gov", milestone: false, duration: 1, startIdx: 0, laneId: "lane_6", fontSize: null, textColor: null, bold: true },
    { id: "b8", taskCode: "A1050", label: "Stage Gate Review", category: "gov", milestone: false, duration: 1, startIdx: 1, laneId: "lane_gov", fontSize: null, textColor: null, bold: true },
    { id: "b12", taskCode: "A1070", label: "Conceptual Design", category: "eng", milestone: false, duration: 1, startIdx: 0, laneId: "lane_10", fontSize: null, textColor: null, bold: true },
    { id: "b13", taskCode: "A1080", label: "Feasibility / FEED", category: "eng", milestone: false, duration: 1, startIdx: 1, laneId: "lane_10", fontSize: null, textColor: null, bold: true },
    { id: "b14", taskCode: "A1090", label: "Detailed Design", category: "eng", milestone: false, duration: 2, startIdx: 2, laneId: "lane_10", fontSize: null, textColor: "#ffffff", bold: true },
    { id: "b15", taskCode: "A1100", label: "Civil Engineering", category: "eng", milestone: false, duration: 2, startIdx: 5, laneId: "lane_11", fontSize: null, textColor: null, bold: true },
  ],
  dependencies: [
    { id: "dep31", predecessorId: "b13", successorId: "b14", relationshipType: "FS", lagDays: 0 },
    { id: "dep32", predecessorId: "b12", successorId: "b13", relationshipType: "FS", lagDays: 0 },
    { id: "dep33", predecessorId: "b14", successorId: "b15", relationshipType: "FS", lagDays: 0 },
    { id: "dep39", predecessorId: "b7", successorId: "b8", relationshipType: "FS", lagDays: 0 },
    { id: "dep40", predecessorId: "b8", successorId: "b14", relationshipType: "FS", lagDays: 0 },
  ],
  customChips: [], calendars: [{ id: "cal_5_10s", name: "5-10s", workingDays: [1, 2, 3, 4, 5] }],
  defaultCalendarId: "cal_5_10s", blackoutWindows: [], nextId: 41, nextTaskNumber: 1210,
  createdAt: "2026-08-18T04:40:17.149Z", updatedAt: "2026-08-18T23:17:02.382Z",
};

describe("activitiesView against the real seeded Example project board (fixture fidelity)", () => {
  it("b14 (Detailed Design) rows up with BOTH its real predecessors and its real successor once WBS-assigned, untouched blocks never leak into buildActivityRows", () => {
    let board = hydrateBoardState(exampleBoard);
    board = addWbsNode(board, { name: "Engineering Phase", parentId: null });
    const wbsId = board.wbs.nodes[0].id;
    board = assignBlockToWbs(board, "b14", wbsId);
    board = { ...board, cpm: { byTaskCode: {
      A1090: { earlyStart: "2026-09-01", earlyFinish: "2026-09-14", totalFloatDays: 0, isCritical: true },
    } } };

    const rows = buildActivityRows(board);
    // Only b14 carries a wbsId in this fixture -- buildActivityRows must not invent rows for
    // the other 5 real, un-assigned blocks (negative control).
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.code).toBe("A1090");
    expect(row).toMatchObject({ earlyStart: "2026-09-01", earlyFinish: "2026-09-14", totalFloatDays: 0, isCritical: true, scheduled: true });
    // Both real predecessors (dep31: b13/A1080, dep40: b8/A1050) and the real successor
    // (dep33: b15/A1100) -- exactly as seeded, not a subset and not fabricated extras.
    expect(row.predecessors.map((p) => p.taskCode).sort()).toEqual(["A1050", "A1080"]);
    expect(row.successors.map((s) => s.taskCode)).toEqual(["A1100"]);

    // Grouping: the one WBS node with a real activity forms exactly one band.
    const groups = groupActivityRowsByWbs(board, rows);
    expect(groups).toHaveLength(1);
    expect(groups[0].rows.map((r) => r.code)).toEqual(["A1090"]);

    // Negative control on the underlying board itself (same assertion slice 1's own test
    // makes, re-verified here so this view-layer test doesn't silently rely on a board that
    // got mutated more broadly than intended): every other real block is still wbsId:null and
    // its own fields are byte-identical to the fixture.
    for (const original of exampleBoard.blocks) {
      if (original.id === "b14") continue;
      const untouched = board.blocks.find((b) => b.id === original.id);
      for (const key of Object.keys(original)) expect(untouched[key]).toEqual(original[key]);
      expect(untouched.wbsId).toBeNull();
    }
    expect(board.dependencies).toEqual(exampleBoard.dependencies);
  });
});

describe("flattenWbsNodes", () => {
  it("returns depth-first, WBS-code order with correct depths for a nested outline", () => {
    let board = hydrateBoardState({ id: "p1" });
    board = addWbsNode(board, { name: "Phase 1", parentId: null });
    const phase1 = board.wbs.nodes[0].id;
    board = addWbsNode(board, { name: "Sub 1.1", parentId: phase1 });
    board = addWbsNode(board, { name: "Phase 2", parentId: null });
    const flat = flattenWbsNodes(board);
    expect(flat.map((n) => [n.name, n.depth])).toEqual([["Phase 1", 0], ["Sub 1.1", 1], ["Phase 2", 0]]);
  });
});
