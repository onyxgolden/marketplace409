import { describe, expect, it } from "vitest";
import { assignBlockToWbs, defaultBoardState } from "./schedulingBoardState";
import {
  MAX_WBS_DEPTH, activitiesForWbsNode, activitiesInSubtree, addActivity, addWbsNode, deleteWbsNode, moveActivity, moveWbsNode,
  removeActivity, renameWbsNodeCode, reorderWbsNode, renameWbsNode, unassignedActivityBlocks, updateActivity,
  validReparentTargetIds, wbsChildren, wbsNodeDepth, wbsNodeRollup, wbsTree,
} from "./wbsState";

function boardWithNode(name = "Site Work") {
  return addWbsNode(defaultBoardState(), { name });
}

describe("defaultBoardState wbs shape", () => {
  it("seeds an empty WBS on every new board", () => {
    const board = defaultBoardState();
    expect(board.wbs).toEqual({ nodes: [], activities: [] });
  });
});

describe("addWbsNode / renameWbsNode", () => {
  it("adds a root-level node", () => {
    const board = boardWithNode();
    expect(board.wbs.nodes).toHaveLength(1);
    expect(board.wbs.nodes[0]).toMatchObject({ name: "Site Work", parentId: null, order: 0 });
  });
  it("adds a child node under a given parent", () => {
    let board = boardWithNode();
    const parentId = board.wbs.nodes[0].id;
    board = addWbsNode(board, { name: "Grading", parentId });
    expect(board.wbs.nodes[1]).toMatchObject({ name: "Grading", parentId });
  });
  it("assigns increasing order among siblings, independently per parent", () => {
    let board = boardWithNode("A");
    board = addWbsNode(board, { name: "B" });
    expect(board.wbs.nodes.map((n) => n.order)).toEqual([0, 1]);
  });
  it("rejects an empty name", () => {
    const board = defaultBoardState();
    expect(addWbsNode(board, { name: "  " })).toBe(board);
  });
  it("renames a node, trimmed", () => {
    let board = boardWithNode();
    board = renameWbsNode(board, board.wbs.nodes[0].id, "  Sitework  ");
    expect(board.wbs.nodes[0].name).toBe("Sitework");
  });
  it("auto-assigns a dotted P6-style code based on position, but renameWbsNodeCode can freely overwrite it", () => {
    let board = boardWithNode("Phase 1");
    board = addWbsNode(board, { name: "Phase 2" });
    expect(board.wbs.nodes.map((n) => n.code)).toEqual(["1", "2"]);
    const phase1 = board.wbs.nodes[0].id;
    board = addWbsNode(board, { name: "Sub", parentId: phase1 });
    expect(board.wbs.nodes[2].code).toBe("1.1");
    board = renameWbsNodeCode(board, phase1, "SITE-01");
    expect(board.wbs.nodes[0].code).toBe("SITE-01");
  });
});

describe("deleteWbsNode", () => {
  it("cascades to descendant nodes at any depth, but never deletes their activities -- default resolution unassigns them", () => {
    let board = boardWithNode("Phase 1");
    const phase1 = board.wbs.nodes[0].id;
    board = addWbsNode(board, { name: "Sub-phase", parentId: phase1 });
    const subPhase = board.wbs.nodes[1].id;
    board = addActivity(board, subPhase, { name: "Dig footings", durationWeeks: 2 });
    const activityId = board.wbs.activities[0].id;
    board = deleteWbsNode(board, phase1);
    expect(board.wbs.nodes).toHaveLength(0);
    // The node is gone, but the activity record survives, unassigned -- never orphaned
    // (pointing at a deleted node) and never silently deleted.
    expect(board.wbs.activities).toHaveLength(0);
    expect(board.blocks).toHaveLength(1);
    expect(board.blocks.find((b) => b.id === activityId).wbsId).toBeNull();
    expect(unassignedActivityBlocks(board).map((b) => b.id)).toEqual([activityId]);
  });
  it("leaves unrelated nodes and activities alone", () => {
    let board = boardWithNode("Phase 1");
    const phase1 = board.wbs.nodes[0].id;
    board = addWbsNode(board, { name: "Phase 2" });
    const phase2 = board.wbs.nodes[1].id;
    board = addActivity(board, phase2, { name: "Framing", durationWeeks: 3 });
    board = deleteWbsNode(board, phase1);
    expect(board.wbs.nodes).toHaveLength(1);
    expect(board.wbs.activities).toHaveLength(1);
  });
  it("a Gantt-placed activity keeps its lane/dependencies when its WBS node is deleted -- only wbsId changes", () => {
    let board = boardWithNode("Phase 1");
    const phase1 = board.wbs.nodes[0].id;
    board = { ...board, lanes: [{ id: "lane_1", name: "Field" }] };
    board = addActivity(board, phase1, { name: "Excavate" });
    const activityId = board.wbs.activities[0].id;
    board = { ...board, blocks: board.blocks.map((b) => (b.id === activityId ? { ...b, laneId: "lane_1", startIdx: 0 } : b)) };
    board = deleteWbsNode(board, phase1);
    const survivor = board.blocks.find((b) => b.id === activityId);
    expect(survivor.wbsId).toBeNull();
    expect(survivor.laneId).toBe("lane_1");
  });
  it("reassign resolution moves every affected activity (direct and from descendant nodes) to the chosen surviving node", () => {
    let board = boardWithNode("Phase 1");
    const phase1 = board.wbs.nodes[0].id;
    board = addWbsNode(board, { name: "Sub-phase", parentId: phase1 });
    const subPhase = board.wbs.nodes[1].id;
    board = addWbsNode(board, { name: "Holding" });
    const holding = board.wbs.nodes[2].id;
    board = addActivity(board, phase1, { name: "Direct activity" });
    board = addActivity(board, subPhase, { name: "Nested activity" });
    board = deleteWbsNode(board, phase1, { mode: "reassign", targetWbsId: holding });
    expect(board.wbs.nodes).toHaveLength(1);
    expect(board.wbs.nodes[0].id).toBe(holding);
    expect(activitiesForWbsNode(board, holding).map((a) => a.name).sort()).toEqual(["Direct activity", "Nested activity"]);
  });
  it("refuses a reassign target that doesn't exist, or that is itself being deleted -- never silently orphans", () => {
    let board = boardWithNode("Phase 1");
    const phase1 = board.wbs.nodes[0].id;
    board = addWbsNode(board, { name: "Sub-phase", parentId: phase1 });
    const subPhase = board.wbs.nodes[1].id;
    const before = board;
    expect(deleteWbsNode(board, phase1, { mode: "reassign", targetWbsId: "wbs_missing" })).toBe(before);
    expect(deleteWbsNode(board, phase1, { mode: "reassign", targetWbsId: subPhase })).toBe(before);
    expect(deleteWbsNode(board, phase1, { mode: "reassign", targetWbsId: phase1 })).toBe(before);
  });
});

describe("moveWbsNode", () => {
  it("reparents a node under a new parent", () => {
    let board = boardWithNode("Phase 1");
    board = addWbsNode(board, { name: "Phase 2" });
    const [phase1, phase2] = board.wbs.nodes.map((n) => n.id);
    board = moveWbsNode(board, phase2, phase1);
    expect(board.wbs.nodes.find((n) => n.id === phase2).parentId).toBe(phase1);
  });
  it("moves a node back to the root with null", () => {
    let board = boardWithNode("Phase 1");
    const phase1 = board.wbs.nodes[0].id;
    board = addWbsNode(board, { name: "Sub", parentId: phase1 });
    const sub = board.wbs.nodes[1].id;
    board = moveWbsNode(board, sub, null);
    expect(board.wbs.nodes.find((n) => n.id === sub).parentId).toBeNull();
  });
  it("refuses to move a node under itself", () => {
    const board = boardWithNode();
    const id = board.wbs.nodes[0].id;
    expect(moveWbsNode(board, id, id)).toBe(board);
  });
  it("refuses to move a node under its own descendant (would disconnect the branch)", () => {
    let board = boardWithNode("Phase 1");
    const phase1 = board.wbs.nodes[0].id;
    board = addWbsNode(board, { name: "Sub", parentId: phase1 });
    const sub = board.wbs.nodes[1].id;
    const result = moveWbsNode(board, phase1, sub);
    expect(result).toBe(board);
  });
});

describe("reorderWbsNode", () => {
  it("swaps order with the next sibling when moving down", () => {
    let board = boardWithNode("A");
    board = addWbsNode(board, { name: "B" });
    const [a, b] = board.wbs.nodes.map((n) => n.id);
    board = reorderWbsNode(board, a, 1);
    expect(wbsChildren(board, null).map((n) => n.id)).toEqual([b, a]);
  });
  it("is a no-op at the start of the list moving up", () => {
    const board = boardWithNode();
    const id = board.wbs.nodes[0].id;
    expect(reorderWbsNode(board, id, -1)).toBe(board);
  });
});

describe("addActivity / updateActivity / removeActivity", () => {
  it("adds an activity under a WBS node, defaulting percentComplete to 0", () => {
    let board = boardWithNode();
    const wbsId = board.wbs.nodes[0].id;
    board = addActivity(board, wbsId, { name: "Excavate", durationWeeks: 2 });
    expect(activitiesForWbsNode(board, wbsId)).toMatchObject([{ name: "Excavate", durationWeeks: 2, percentComplete: 0 }]);
  });
  it("rejects an activity targeting a WBS node that doesn't exist", () => {
    const board = defaultBoardState();
    expect(addActivity(board, "wbs_missing", { name: "X" })).toBe(board);
  });
  it("assigns an activity code from the same A1010-style counter as Gantt blocks, and lets it be freely edited", () => {
    let board = boardWithNode();
    const wbsId = board.wbs.nodes[0].id;
    board = addActivity(board, wbsId, { name: "Excavate" });
    board = addActivity(board, wbsId, { name: "Pour footings" });
    expect(board.wbs.activities.map((a) => a.code)).toEqual(["A1010", "A1020"]);
    board = updateActivity(board, board.wbs.activities[0].id, { code: "EXC-01" });
    expect(board.wbs.activities[0].code).toBe("EXC-01");
  });
  it("clamps duration to at least 1 and percentComplete to 0-100", () => {
    let board = boardWithNode();
    const wbsId = board.wbs.nodes[0].id;
    board = addActivity(board, wbsId, { name: "Excavate", durationWeeks: 0 });
    expect(board.wbs.activities[0].durationWeeks).toBe(1);
    board = updateActivity(board, board.wbs.activities[0].id, { percentComplete: 150 });
    expect(board.wbs.activities[0].percentComplete).toBe(100);
    board = updateActivity(board, board.wbs.activities[0].id, { percentComplete: -10 });
    expect(board.wbs.activities[0].percentComplete).toBe(0);
  });
  it("removes an activity", () => {
    let board = boardWithNode();
    const wbsId = board.wbs.nodes[0].id;
    board = addActivity(board, wbsId, { name: "Excavate" });
    board = removeActivity(board, board.wbs.activities[0].id);
    expect(board.wbs.activities).toHaveLength(0);
  });

  describe("slice 1: an activity IS a unified block, not a separate record", () => {
    it("addActivity creates an entry in board.blocks, not a separate board.wbs.activities array", () => {
      let board = boardWithNode();
      const wbsId = board.wbs.nodes[0].id;
      board = addActivity(board, wbsId, { name: "Excavate", durationWeeks: 2 });
      expect(board.blocks).toHaveLength(1);
      expect(board.blocks[0]).toMatchObject({ wbsId, label: "Excavate", laneId: null, percentComplete: 0, duration: 2 });
      // board.wbs.activities is the SAME record, projected -- same id.
      expect(board.wbs.activities[0].id).toBe(board.blocks[0].id);
    });

    it("updateActivity's percentComplete/duration/name/code edits land on the underlying block", () => {
      let board = boardWithNode();
      board = addActivity(board, board.wbs.nodes[0].id, { name: "Excavate" });
      board = updateActivity(board, board.wbs.activities[0].id, { percentComplete: 55, name: "Excavate footings" });
      expect(board.blocks[0].percentComplete).toBe(55);
      expect(board.blocks[0].label).toBe("Excavate footings");
    });

    it("removeActivity on a block that is ALSO Gantt-placed removes it entirely, including its dependencies", () => {
      let board = boardWithNode();
      const wbsId = board.wbs.nodes[0].id;
      board = addActivity(board, wbsId, { name: "Excavate" });
      const activityBlockId = board.wbs.activities[0].id;
      // Simulate the unify action: this activity's block also gets a real Gantt placement.
      board = { ...board, lanes: [{ id: "lane_1", name: "Field" }],
        blocks: board.blocks.map((b) => (b.id === activityBlockId ? { ...b, laneId: "lane_1", startIdx: 0 } : b)) };
      board = removeActivity(board, activityBlockId);
      expect(board.blocks).toHaveLength(0);
      expect(board.wbs.activities).toHaveLength(0);
    });

    it("slice 3: deleteWbsNode removes only the WBS node -- the unified block (Gantt placement included) survives, unassigned", () => {
      let board = boardWithNode();
      const wbsId = board.wbs.nodes[0].id;
      board = addActivity(board, wbsId, { name: "Excavate" });
      const activityBlockId = board.wbs.activities[0].id;
      board = { ...board, lanes: [{ id: "lane_1", name: "Field" }],
        blocks: board.blocks.map((b) => (b.id === activityBlockId ? { ...b, laneId: "lane_1", startIdx: 0 } : b)) };
      board = { ...board, dependencies: [] };
      board = deleteWbsNode(board, wbsId);
      expect(board.blocks).toHaveLength(1);
      expect(board.blocks[0].laneId).toBe("lane_1");
      expect(board.blocks[0].wbsId).toBeNull();
      expect(board.wbs.activities).toHaveLength(0);
      expect(board.wbs.nodes).toHaveLength(0);
    });

    it("WbsPage's activityCount warning (activitiesForWbsNode) still counts a unified block correctly", () => {
      let board = boardWithNode();
      const wbsId = board.wbs.nodes[0].id;
      board = addActivity(board, wbsId, { name: "Excavate" });
      expect(activitiesForWbsNode(board, wbsId)).toHaveLength(1);
    });
  });
});

describe("moveActivity", () => {
  it("reassigns an activity to a different WBS node", () => {
    let board = boardWithNode("Phase 1");
    board = addWbsNode(board, { name: "Phase 2" });
    const [phase1, phase2] = board.wbs.nodes.map((n) => n.id);
    board = addActivity(board, phase1, { name: "Excavate" });
    board = moveActivity(board, board.wbs.activities[0].id, phase2);
    expect(board.wbs.activities[0].wbsId).toBe(phase2);
  });
  it("rejects moving to a WBS node that doesn't exist", () => {
    let board = boardWithNode();
    board = addActivity(board, board.wbs.nodes[0].id, { name: "Excavate" });
    const before = board;
    board = moveActivity(board, board.wbs.activities[0].id, "wbs_missing");
    expect(board).toBe(before);
  });
});

describe("wbsTree", () => {
  it("nests children and attaches each node's own activities", () => {
    let board = boardWithNode("Phase 1");
    const phase1 = board.wbs.nodes[0].id;
    board = addWbsNode(board, { name: "Sub-phase", parentId: phase1 });
    const subPhase = board.wbs.nodes[1].id;
    board = addActivity(board, subPhase, { name: "Dig footings" });
    const tree = wbsTree(board);
    expect(tree).toHaveLength(1);
    expect(tree[0].name).toBe("Phase 1");
    expect(tree[0].children).toHaveLength(1);
    expect(tree[0].children[0].activities).toMatchObject([{ name: "Dig footings" }]);
  });
});

describe("WBS depth limit", () => {
  function chainToDepth(board, depth) {
    let parentId = null;
    for (let i = 0; i <= depth; i += 1) {
      board = addWbsNode(board, { name: `Level ${i}`, parentId });
      parentId = board.wbs.nodes[board.wbs.nodes.length - 1].id;
    }
    return { board, deepestId: parentId };
  }

  it("allows chaining nodes up to MAX_WBS_DEPTH levels (depths 0 through MAX_WBS_DEPTH-1)", () => {
    const { board } = chainToDepth(defaultBoardState(), MAX_WBS_DEPTH - 1);
    expect(board.wbs.nodes).toHaveLength(MAX_WBS_DEPTH);
    const deepest = board.wbs.nodes[board.wbs.nodes.length - 1];
    expect(wbsNodeDepth(board, deepest.parentId) + 1).toBe(MAX_WBS_DEPTH - 1);
  });

  it("refuses to add a node one level past the limit", () => {
    const { board, deepestId } = chainToDepth(defaultBoardState(), MAX_WBS_DEPTH - 1);
    const result = addWbsNode(board, { name: "Too deep", parentId: deepestId });
    expect(result).toBe(board);
    expect(result.wbs.nodes).toHaveLength(MAX_WBS_DEPTH);
  });

  it("refuses to move (indent) a node under a parent that would push it past the limit", () => {
    const { board, deepestId } = chainToDepth(defaultBoardState(), MAX_WBS_DEPTH - 1);
    const withLooseNode = addWbsNode(board, { name: "Loose node" });
    const looseId = withLooseNode.wbs.nodes[withLooseNode.wbs.nodes.length - 1].id;
    const result = moveWbsNode(withLooseNode, looseId, deepestId);
    expect(result).toBe(withLooseNode);
  });

  it("refuses a move that would push an already-nested subtree past the limit, even if the moved node itself would be fine", () => {
    // Build a 3-deep chain (A -> B -> C) separately, then try to move A under something at
    // depth MAX_WBS_DEPTH-2 -- A itself would fit, but C (2 levels below A) would not.
    let board = defaultBoardState();
    board = addWbsNode(board, { name: "A" });
    const a = board.wbs.nodes[0].id;
    board = addWbsNode(board, { name: "B", parentId: a });
    const b = board.wbs.nodes[1].id;
    board = addWbsNode(board, { name: "C", parentId: b });
    const { board: deepBoard, deepestId } = chainToDepth(board, MAX_WBS_DEPTH - 3);
    const result = moveWbsNode(deepBoard, a, deepestId);
    expect(result).toBe(deepBoard);
  });
});

describe("wbsNodeRollup", () => {
  it("returns a null/zero rollup for a node with no activities anywhere in its subtree", () => {
    const board = boardWithNode("Empty phase");
    expect(wbsNodeRollup(board, board.wbs.nodes[0].id)).toEqual({
      activityCount: 0, percentComplete: null, earliestStart: null, latestFinish: null,
      status: null, statusCounts: { not_started: 0, in_progress: 0, complete: 0 }, remainingDurationWeeks: null,
    });
  });

  it("rolls up activities assigned directly to the node AND to its descendants", () => {
    let board = boardWithNode("Phase 1");
    const phase1 = board.wbs.nodes[0].id;
    board = addWbsNode(board, { name: "Sub-phase", parentId: phase1 });
    const subPhase = board.wbs.nodes[1].id;
    board = addActivity(board, phase1, { name: "Direct", durationWeeks: 2 });
    board = updateActivity(board, board.wbs.activities[0].id, { percentComplete: 50 });
    board = addActivity(board, subPhase, { name: "Nested", durationWeeks: 2 });
    board = updateActivity(board, board.wbs.activities.find((a) => a.name === "Nested").id, { percentComplete: 100 });
    const rollup = wbsNodeRollup(board, phase1);
    // Two activities, equal 2-week weight each -> simple average of 50 and 100.
    expect(rollup.activityCount).toBe(2);
    expect(rollup.percentComplete).toBe(75);
    // Neither activity is Gantt-placed, so no CPM dates exist for either.
    expect(rollup.earliestStart).toBeNull();
    expect(rollup.latestFinish).toBeNull();
    // The sub-phase's own rollup only sees its own (one) activity.
    expect(wbsNodeRollup(board, subPhase)).toMatchObject({ activityCount: 1, percentComplete: 100 });
  });

  it("weights percent complete by duration, and reads early/late dates from board.cpm.byTaskCode for Gantt-placed activities only", () => {
    let board = boardWithNode("Phase 1");
    const phase1 = board.wbs.nodes[0].id;
    board = { ...board, lanes: [{ id: "lane_1", name: "Field" }] };
    board = addActivity(board, phase1, { name: "Long task", durationWeeks: 9 });
    const longId = board.wbs.activities[0].id;
    board = updateActivity(board, longId, { percentComplete: 10 });
    board = addActivity(board, phase1, { name: "Short task", durationWeeks: 1 });
    const shortId = board.wbs.activities.find((a) => a.name === "Short task").id;
    board = updateActivity(board, shortId, { percentComplete: 90 });
    board = { ...board, blocks: board.blocks.map((b) => (b.id === shortId ? { ...b, laneId: "lane_1", startIdx: 0, taskCode: "A9000" } : b)) };
    board = { ...board, cpm: { byTaskCode: { A9000: { earlyStart: "2026-03-02", earlyFinish: "2026-03-06" } } } };
    const rollup = wbsNodeRollup(board, phase1);
    // Weighted by duration: (10*9 + 90*1) / 10 = 18.
    expect(rollup.percentComplete).toBe(18);
    expect(rollup.earliestStart).toBe("2026-03-02");
    expect(rollup.latestFinish).toBe("2026-03-06");
  });

  // Slice 4: the rollup's own status/remaining-duration are derived from the SAME per-activity
  // percentComplete/actualStart/actualFinish this rollup already reads for its weighted %
  // complete -- never a second, independently-maintained aggregation that could disagree.
  it("rollup status is not_started only when every activity in the subtree is not_started", () => {
    let board = boardWithNode("Phase 1");
    const phase1 = board.wbs.nodes[0].id;
    board = addActivity(board, phase1, { name: "A", durationWeeks: 2 });
    board = addActivity(board, phase1, { name: "B", durationWeeks: 3 });
    const rollup = wbsNodeRollup(board, phase1);
    expect(rollup.status).toBe("not_started");
    expect(rollup.statusCounts).toEqual({ not_started: 2, in_progress: 0, complete: 0 });
    expect(rollup.remainingDurationWeeks).toBe(5);
  });

  it("rollup status is complete only when every activity in the subtree is complete", () => {
    let board = boardWithNode("Phase 1");
    const phase1 = board.wbs.nodes[0].id;
    board = addActivity(board, phase1, { name: "A", durationWeeks: 2 });
    board = updateActivity(board, board.wbs.activities[0].id, { percentComplete: 100 });
    board = addActivity(board, phase1, { name: "B", durationWeeks: 3 });
    board = updateActivity(board, board.wbs.activities.find((a) => a.name === "B").id, { percentComplete: 100 });
    const rollup = wbsNodeRollup(board, phase1);
    expect(rollup.status).toBe("complete");
    expect(rollup.statusCounts).toEqual({ not_started: 0, in_progress: 0, complete: 2 });
    expect(rollup.remainingDurationWeeks).toBe(0);
  });

  it("rollup status is in_progress for any mix that is neither all not_started nor all complete", () => {
    let board = boardWithNode("Phase 1");
    const phase1 = board.wbs.nodes[0].id;
    board = addActivity(board, phase1, { name: "Done", durationWeeks: 2 });
    board = updateActivity(board, board.wbs.activities[0].id, { percentComplete: 100 });
    board = addActivity(board, phase1, { name: "Untouched", durationWeeks: 2 });
    board = addActivity(board, phase1, { name: "Partial", durationWeeks: 4 });
    board = updateActivity(board, board.wbs.activities.find((a) => a.name === "Partial").id, { percentComplete: 50 });
    const rollup = wbsNodeRollup(board, phase1);
    expect(rollup.status).toBe("in_progress");
    expect(rollup.statusCounts).toEqual({ not_started: 1, in_progress: 1, complete: 1 });
    // Done: 0 remaining. Untouched: 2 remaining. Partial: 4 * (1 - 0.5) = 2 remaining. Total 4.
    expect(rollup.remainingDurationWeeks).toBe(4);
  });
});

describe("validReparentTargetIds", () => {
  it("excludes itself, its current parent, and its own descendants", () => {
    let board = boardWithNode("A");
    const a = board.wbs.nodes[0].id;
    board = addWbsNode(board, { name: "B", parentId: a });
    const b = board.wbs.nodes[1].id;
    board = addWbsNode(board, { name: "C" });
    const c = board.wbs.nodes[2].id;
    const targets = validReparentTargetIds(board, a);
    expect(targets).not.toContain(a);
    expect(targets).not.toContain(b); // descendant
    expect(targets).not.toContain(null); // current parent is already null (top level) -- a no-op
    expect(targets).toContain(c);
  });

  it("includes null (top level) as a valid target for a nested node", () => {
    let board = boardWithNode("A");
    const a = board.wbs.nodes[0].id;
    board = addWbsNode(board, { name: "B", parentId: a });
    const b = board.wbs.nodes[1].id;
    expect(validReparentTargetIds(board, b)).toContain(null);
  });

  it("every id it returns actually succeeds when passed to moveWbsNode -- never offers a silently-failing option", () => {
    let board = boardWithNode("A");
    const a = board.wbs.nodes[0].id;
    board = addWbsNode(board, { name: "B" });
    const b = board.wbs.nodes[1].id;
    for (const targetId of validReparentTargetIds(board, a)) {
      const result = moveWbsNode(board, a, targetId);
      expect(result).not.toBe(board);
    }
    expect(validReparentTargetIds(board, a)).toContain(b);
  });

  it("excludes a target that would push the node's own deepest descendant past MAX_WBS_DEPTH", () => {
    let board = defaultBoardState();
    board = addWbsNode(board, { name: "A" });
    const a = board.wbs.nodes[0].id;
    board = addWbsNode(board, { name: "B", parentId: a });
    const b = board.wbs.nodes[1].id;
    let parentId = null;
    for (let i = 0; i < MAX_WBS_DEPTH - 1; i += 1) {
      board = addWbsNode(board, { name: `Deep ${i}`, parentId });
      parentId = board.wbs.nodes[board.wbs.nodes.length - 1].id;
    }
    // a (height 1, carrying b) moved under the deepest chain node (depth MAX_WBS_DEPTH-2) would
    // push b to depth MAX_WBS_DEPTH -- past the limit.
    expect(validReparentTargetIds(board, a)).not.toContain(parentId);
  });
});

describe("unassignedActivityBlocks", () => {
  it("returns every block with no WBS assignment, Gantt-placed or not", () => {
    let board = boardWithNode();
    const wbsId = board.wbs.nodes[0].id;
    board = { ...board, lanes: [{ id: "lane_1", name: "Field" }],
      blocks: [...board.blocks, { id: "b1", taskCode: "A1010", label: "Plain Gantt block", category: "field", milestone: false, duration: 1, startIdx: 0, laneId: "lane_1", wbsId: null, percentComplete: 0 }] };
    board = addActivity(board, wbsId, { name: "Assigned activity" });
    expect(unassignedActivityBlocks(board).map((b) => b.label)).toEqual(["Plain Gantt block"]);
  });

  it("returns an empty list once everything is assigned", () => {
    let board = boardWithNode();
    board = addActivity(board, board.wbs.nodes[0].id, { name: "Excavate" });
    expect(unassignedActivityBlocks(board)).toHaveLength(0);
  });
});

describe("assign/unassign an existing block from the WBS screen (schedulingBoardState's assignBlockToWbs)", () => {
  it("assigning a previously-unassigned Gantt block files it into the WBS and out of the tray", () => {
    let board = boardWithNode("Phase 1");
    const phase1 = board.wbs.nodes[0].id;
    board = { ...board, lanes: [{ id: "lane_1", name: "Field" }],
      blocks: [...board.blocks, { id: "b1", taskCode: "A1010", label: "Plain Gantt block", category: "field", milestone: false, duration: 1, startIdx: 0, laneId: "lane_1", wbsId: null, percentComplete: 0 }] };
    board = assignBlockToWbs(board, "b1", phase1);
    expect(unassignedActivityBlocks(board)).toHaveLength(0);
    expect(activitiesInSubtree(board, phase1).map((b) => b.id)).toEqual(["b1"]);
  });

  it("unassigning sends an activity to the tray without deleting it or touching its Gantt placement", () => {
    let board = boardWithNode("Phase 1");
    const phase1 = board.wbs.nodes[0].id;
    board = { ...board, lanes: [{ id: "lane_1", name: "Field" }] };
    board = addActivity(board, phase1, { name: "Excavate" });
    const activityId = board.wbs.activities[0].id;
    board = { ...board, blocks: board.blocks.map((b) => (b.id === activityId ? { ...b, laneId: "lane_1", startIdx: 0 } : b)) };
    board = assignBlockToWbs(board, activityId, null);
    expect(board.wbs.activities).toHaveLength(0);
    const survivor = board.blocks.find((b) => b.id === activityId);
    expect(survivor).toBeTruthy();
    expect(survivor.laneId).toBe("lane_1");
    expect(unassignedActivityBlocks(board).map((b) => b.id)).toEqual([activityId]);
  });
});
