import { describe, expect, it } from "vitest";
import {
  allocateCentsByWeight,
  blockMonthlySpan,
  computeCostReadThrough,
  splitEvenCents,
  timePhaseBlockCents,
} from "./schedulingCostReadThrough.js";

describe("allocateCentsByWeight", () => {
  it("splits exactly, with no drift, when it divides evenly", () => {
    expect(allocateCentsByWeight(900, [1, 1, 1])).toEqual([300, 300, 300]);
  });

  it("splits exactly when it does NOT divide evenly -- largest remainder takes the leftover cents", () => {
    // 1000 / 3 = 333.33... each; two of the three get the extra cent, never a fourth cent lost.
    const shares = allocateCentsByWeight(1000, [1, 1, 1]);
    expect(shares.reduce((a, b) => a + b, 0)).toBe(1000);
    expect(shares.filter((s) => s === 334)).toHaveLength(1);
    expect(shares.filter((s) => s === 333)).toHaveLength(2);
  });

  it("is deterministic -- same input always gives the same output (no iteration-order drift)", () => {
    const a = allocateCentsByWeight(1001, [1, 1, 1, 1, 1, 1, 1]);
    const b = allocateCentsByWeight(1001, [1, 1, 1, 1, 1, 1, 1]);
    expect(a).toEqual(b);
    expect(a.reduce((x, y) => x + y, 0)).toBe(1001);
  });

  it("weights proportionally, still exact to the cent", () => {
    const shares = allocateCentsByWeight(100, [1, 2, 7]);
    expect(shares.reduce((a, b) => a + b, 0)).toBe(100);
    expect(shares).toEqual([10, 20, 70]);
  });

  it("returns all zeros for a non-positive total or an all-zero weight set", () => {
    expect(allocateCentsByWeight(0, [1, 1])).toEqual([0, 0]);
    expect(allocateCentsByWeight(-500, [1, 1])).toEqual([0, 0]);
    expect(allocateCentsByWeight(500, [0, 0])).toEqual([0, 0]);
  });

  it("returns an empty array for an empty weight set", () => {
    expect(allocateCentsByWeight(500, [])).toEqual([]);
  });
});

describe("splitEvenCents", () => {
  it("splits one package's total evenly across its blocks, exact to the cent", () => {
    expect(splitEvenCents(100, 3).reduce((a, b) => a + b, 0)).toBe(100);
    expect(splitEvenCents(100, 1)).toEqual([100]);
  });
});

describe("blockMonthlySpan", () => {
  it("returns no months for a block with no start date", () => {
    expect(blockMonthlySpan(null, 10)).toEqual([]);
  });

  it("gives a milestone (duration 0) exactly its one start day, one month", () => {
    expect(blockMonthlySpan("2026-03-15", 0)).toEqual([{ month: "2026-03", days: 1 }]);
  });

  it("splits a span crossing a month boundary by exact day count", () => {
    // Jan 30, 31 (2 days) + Feb 1, 2, 3 (3 days) = 5-day span.
    expect(blockMonthlySpan("2026-01-30", 5)).toEqual([
      { month: "2026-01", days: 2 },
      { month: "2026-02", days: 3 },
    ]);
  });

  it("handles a span crossing a year boundary", () => {
    expect(blockMonthlySpan("2026-12-30", 4)).toEqual([
      { month: "2026-12", days: 2 },
      { month: "2027-01", days: 2 },
    ]);
  });
});

describe("timePhaseBlockCents", () => {
  it("reconciles exactly to the block's cost, even across an uneven month split", () => {
    const phased = timePhaseBlockCents("2026-01-30", 5, 1000);
    expect(phased.reduce((sum, row) => sum + row.costCents, 0)).toBe(1000);
    expect(phased.map((row) => row.month)).toEqual(["2026-01", "2026-02"]);
  });

  it("returns no rows for a block with no start date (nothing to phase)", () => {
    expect(timePhaseBlockCents(null, 5, 1000)).toEqual([]);
  });
});

function block({ id, label = id, taskCode = id, wbsNodeId = null, startDate = "2026-01-01", durationDays = 10 }) {
  return { id, label, taskCode, wbsNodeId, startDate, durationDays };
}

describe("computeCostReadThrough", () => {
  it("reconciles the project total exactly to the sum of every assigned package's running contract price", () => {
    const blocks = [
      block({ id: "b1", wbsNodeId: "w1" }),
      block({ id: "b2", wbsNodeId: "w1" }),
      block({ id: "b3", wbsNodeId: "w2" }),
    ];
    const wbsNodes = [
      { id: "w1", parentId: "root", name: "Area 1", code: "1" },
      { id: "w2", parentId: "root", name: "Area 2", code: "2" },
      { id: "root", parentId: null, name: "Project", code: "0" },
    ];
    const assignments = [
      { blockId: "b1", workPackageId: "pkg1" },
      { blockId: "b2", workPackageId: "pkg1" },
      { blockId: "b3", workPackageId: "pkg2" },
    ];
    const packagesById = new Map([
      ["pkg1", { runningContractPriceCents: 100001, title: "Package One" }], // odd cents -- forces a remainder
      ["pkg2", { runningContractPriceCents: 50000, title: "Package Two" }],
    ]);

    const result = computeCostReadThrough({ blocks, wbsNodes, assignments, packagesById });

    // No rounding drift: the sum of every activity's cost equals the sum of the two packages'
    // running contract prices to the cent -- the real reconciliation test the brief asks for.
    const activitySum = result.byActivity.reduce((sum, row) => sum + row.costCents, 0);
    expect(activitySum).toBe(100001 + 50000);
    expect(result.projectTotalCents).toBe(100001 + 50000);

    // pkg1's odd total split across 2 blocks: one gets the extra cent, neither drifts.
    const pkg1Shares = result.byActivity.filter((row) => row.workPackageId === "pkg1").map((row) => row.costCents);
    expect(pkg1Shares.reduce((a, b) => a + b, 0)).toBe(100001);
    expect(pkg1Shares.sort()).toEqual([50000, 50001]);

    // WBS rollup: w1 holds b1+b2 (pkg1's full total), w2 holds b3 (pkg2's full total), root holds both.
    const byNode = Object.fromEntries(result.byWbsNode.map((row) => [row.wbsNodeId, row.costCents]));
    expect(byNode.w1).toBe(100001);
    expect(byNode.w2).toBe(50000);
    expect(byNode.root).toBe(100001 + 50000);

    expect(result.incomplete).toBe(false);
  });

  it("never double-counts after a block is reassigned from one package to another", () => {
    const blocks = [block({ id: "b1", wbsNodeId: "w1" })];
    const wbsNodes = [{ id: "w1", parentId: null, name: "Area 1", code: "1" }];
    const packagesById = new Map([
      ["pkg1", { runningContractPriceCents: 10000, title: "Old Package" }],
      ["pkg2", { runningContractPriceCents: 30000, title: "New Package" }],
    ]);

    // Before reassignment: b1 -> pkg1.
    const before = computeCostReadThrough({
      blocks, wbsNodes, assignments: [{ blockId: "b1", workPackageId: "pkg1" }], packagesById,
    });
    expect(before.projectTotalCents).toBe(10000);

    // After reassignment: b1 -> pkg2. The assignments array reflects the new link only -- the old
    // link is gone, never summed alongside the new one (this is what the caller's "one package per
    // block" unique constraint, and this function taking the current assignment list as the only
    // source of truth, together guarantee).
    const after = computeCostReadThrough({
      blocks, wbsNodes, assignments: [{ blockId: "b1", workPackageId: "pkg2" }], packagesById,
    });
    expect(after.projectTotalCents).toBe(30000);
    expect(after.byActivity).toHaveLength(1);
    expect(after.byActivity[0].workPackageId).toBe("pkg2");
  });

  it("flags incomplete when an assigned package has no control estimate yet, without crashing or inventing a figure", () => {
    const blocks = [block({ id: "b1", wbsNodeId: "w1" })];
    const wbsNodes = [{ id: "w1", parentId: null, name: "Area 1", code: "1" }];
    const assignments = [{ blockId: "b1", workPackageId: "pkg1" }];
    const packagesById = new Map([["pkg1", { runningContractPriceCents: null, title: "No Estimate Yet" }]]);

    const result = computeCostReadThrough({ blocks, wbsNodes, assignments, packagesById });
    expect(result.incomplete).toBe(true);
    expect(result.incompletePackageIds).toEqual(["pkg1"]);
    expect(result.byActivity[0].costCents).toBeNull();
    expect(result.projectTotalCents).toBe(0);
    expect(result.byWbsNode[0].costCents).toBe(0);
  });

  it("splits one package's total evenly across every block it covers, exact to the cent", () => {
    const blocks = [
      block({ id: "b1", wbsNodeId: "w1" }),
      block({ id: "b2", wbsNodeId: "w1" }),
      block({ id: "b3", wbsNodeId: "w1" }),
    ];
    const wbsNodes = [{ id: "w1", parentId: null, name: "Area 1", code: "1" }];
    const assignments = [
      { blockId: "b1", workPackageId: "pkg1" },
      { blockId: "b2", workPackageId: "pkg1" },
      { blockId: "b3", workPackageId: "pkg1" },
    ];
    const packagesById = new Map([["pkg1", { runningContractPriceCents: 100, title: "Package One" }]]);

    const result = computeCostReadThrough({ blocks, wbsNodes, assignments, packagesById });
    const shares = result.byActivity.map((row) => row.costCents).sort((a, b) => a - b);
    expect(shares.reduce((a, b) => a + b, 0)).toBe(100);
    expect(shares).toEqual([33, 33, 34]);
  });

  it("reconciles the monthly curve exactly to the project total", () => {
    const blocks = [
      block({ id: "b1", wbsNodeId: "w1", startDate: "2026-01-30", durationDays: 5 }),
      block({ id: "b2", wbsNodeId: "w1", startDate: "2026-06-01", durationDays: 10 }),
    ];
    const wbsNodes = [{ id: "w1", parentId: null, name: "Area 1", code: "1" }];
    const assignments = [
      { blockId: "b1", workPackageId: "pkg1" },
      { blockId: "b2", workPackageId: "pkg2" },
    ];
    const packagesById = new Map([
      ["pkg1", { runningContractPriceCents: 1001, title: "Package One" }],
      ["pkg2", { runningContractPriceCents: 5000, title: "Package Two" }],
    ]);

    const result = computeCostReadThrough({ blocks, wbsNodes, assignments, packagesById });
    const curveSum = result.monthlyCurve.reduce((sum, row) => sum + row.costCents, 0);
    expect(curveSum).toBe(result.projectTotalCents);
    expect(result.monthlyCurve.map((row) => row.month)).toEqual(["2026-01", "2026-02", "2026-06"]);
  });

  it("ignores unassigned blocks entirely -- they show up in no total", () => {
    const blocks = [block({ id: "b1", wbsNodeId: "w1" }), block({ id: "unassigned", wbsNodeId: "w1" })];
    const wbsNodes = [{ id: "w1", parentId: null, name: "Area 1", code: "1" }];
    const assignments = [{ blockId: "b1", workPackageId: "pkg1" }];
    const packagesById = new Map([["pkg1", { runningContractPriceCents: 500, title: "Package One" }]]);

    const result = computeCostReadThrough({ blocks, wbsNodes, assignments, packagesById });
    expect(result.byActivity).toHaveLength(1);
    expect(result.projectTotalCents).toBe(500);
  });
});
