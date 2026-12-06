import { describe, expect, it } from "vitest";
import { buildNextStartColumnLookup } from "./successorLookup";

const identity = (idx) => idx;
function block(id, startIdx, laneId, milestone = false) {
  return { id, startIdx, laneId, milestone };
}

// FR2 unit coverage for the precomputed successor lookup: the same semantics
// the FR1 nested scan had (nearest later start in the same lane, resolved
// columns, milestones as collision targets), verified directly on the pure
// helper instead of through the board render.
describe("buildNextStartColumnLookup", () => {
  it("returns the nearest later start in the same lane, null for the last block", () => {
    const lookup = buildNextStartColumnLookup([
      block("a", 5, "lane_1"),
      block("b", 12, "lane_1"),
      block("c", 20, "lane_1"),
    ], identity);
    expect(lookup.get("a")).toBe(12);
    expect(lookup.get("b")).toBe(20);
    expect(lookup.get("c")).toBeNull();
  });

  it("ignores blocks in other lanes", () => {
    const lookup = buildNextStartColumnLookup([
      block("a", 5, "lane_1"),
      block("b", 6, "lane_2"),
      block("c", 30, "lane_1"),
    ], identity);
    expect(lookup.get("a")).toBe(30);
    expect(lookup.get("b")).toBeNull();
    expect(lookup.get("c")).toBeNull();
  });

  it("counts a milestone as a successor: its diamond is a collision target", () => {
    const lookup = buildNextStartColumnLookup([
      block("a", 5, "lane_1"),
      block("m", 8, "lane_1", true),
    ], identity);
    expect(lookup.get("a")).toBe(8);
    expect(lookup.get("m")).toBeNull();
  });

  it("respects the compressed display mapping: same display column is not a successor", () => {
    // "Hide empty weeks" compresses real weeks 5 and 6 onto display column 2.
    const resolveColumn = (realIdx) => ({ 5: 2, 6: 2, 9: 3 })[realIdx] ?? realIdx;
    const lookup = buildNextStartColumnLookup([
      block("a", 5, "lane_1"),
      block("b", 6, "lane_1"),
      block("c", 9, "lane_1"),
    ], resolveColumn);
    expect(lookup.get("a")).toBe(3);
    expect(lookup.get("b")).toBe(3);
    expect(lookup.get("c")).toBeNull();
  });

  it("never names a same-start block as a successor", () => {
    const lookup = buildNextStartColumnLookup([
      block("a", 5, "lane_1"),
      block("b", 5, "lane_1"),
      block("c", 9, "lane_1"),
    ], identity);
    expect(lookup.get("a")).toBe(9);
    expect(lookup.get("b")).toBe(9);
    expect(lookup.get("c")).toBeNull();
  });

  it("handles unsorted input and a single block", () => {
    const lookup = buildNextStartColumnLookup([
      block("c", 20, "lane_1"),
      block("a", 5, "lane_1"),
      block("b", 12, "lane_1"),
    ], identity);
    expect(lookup.get("a")).toBe(12);
    expect(lookup.get("b")).toBe(20);
    expect(lookup.get("c")).toBeNull();
    expect(buildNextStartColumnLookup([block("only", 3, "lane_1")], identity).get("only")).toBeNull();
  });

  it("returns an empty map for an empty block list", () => {
    expect(buildNextStartColumnLookup([], identity).size).toBe(0);
  });
});
