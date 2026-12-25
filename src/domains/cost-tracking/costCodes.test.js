import { describe, expect, it } from "vitest";
import {
  COST_TYPES,
  descendantIds,
  flattenCostCodeTree,
  validateCostCodeInput,
  wouldCreateCycle,
} from "./costCodes";

const row = (id, code, parent_id = null, extra = {}) => ({
  id, code, name: code, parent_id, cost_type: "other", sort_order: 0, ...extra,
});

describe("validateCostCodeInput", () => {
  it("accepts a full create payload and normalizes it", () => {
    const result = validateCostCodeInput({
      code: " 01-100 ", name: " General ", costType: "labor", parentId: "cc_1", unitOfMeasure: " MH ",
    });
    expect(result.ok).toBe(true);
    expect(result.value).toEqual({
      code: "01-100", name: "General", cost_type: "labor", parent_id: "cc_1", unit_of_measure: "MH",
    });
  });

  it("defaults type to other and parent to none on create", () => {
    const result = validateCostCodeInput({ code: "01", name: "General" });
    expect(result.ok).toBe(true);
    expect(result.value.cost_type).toBe("other");
    expect(result.value.parent_id).toBeNull();
  });

  it("rejects blank code and blank name (negative control)", () => {
    expect(validateCostCodeInput({ code: " ", name: "X" }).ok).toBe(false);
    expect(validateCostCodeInput({ code: "01", name: "" }).ok).toBe(false);
  });

  it("rejects a cost type outside the enum (negative control)", () => {
    const result = validateCostCodeInput({ code: "01", name: "X", costType: "overhead" });
    expect(result.ok).toBe(false);
    expect(result.errors.costType).toContain(COST_TYPES.join(", "));
  });

  it("partial mode validates only present fields", () => {
    expect(validateCostCodeInput({ name: "Renamed" }, { partial: true })).toEqual({
      ok: true, errors: {}, value: { name: "Renamed" },
    });
    expect(validateCostCodeInput({ code: "" }, { partial: true }).ok).toBe(false);
  });

  it("ignores unknown fields instead of passing them through", () => {
    const result = validateCostCodeInput({ code: "01", name: "X", owner_id: "someone-else", amount: 5 });
    expect(result.ok).toBe(true);
    expect(result.value).not.toHaveProperty("owner_id");
    expect(result.value).not.toHaveProperty("amount");
  });
});

describe("wouldCreateCycle", () => {
  const rows = [row("a", "01"), row("b", "01-100", "a"), row("c", "01-100-10", "b")];

  it("allows reparenting under an unrelated code", () => {
    expect(wouldCreateCycle(rows, "c", "a")).toBe(false);
    expect(wouldCreateCycle(rows, "a", null)).toBe(false);
  });

  it("refuses self-parent and descendant-parent (negative controls)", () => {
    expect(wouldCreateCycle(rows, "a", "a")).toBe(true);
    expect(wouldCreateCycle(rows, "a", "c")).toBe(true);
    expect(wouldCreateCycle(rows, "b", "c")).toBe(true);
  });
});

describe("flattenCostCodeTree", () => {
  it("flattens depth-first with depth and child counts, siblings by sort then code", () => {
    const rows = [
      row("b2", "02-200", "b"),
      row("a", "01"),
      row("b", "02"),
      row("a1", "01-100", "a"),
      row("b1", "02-100", "b", { sort_order: -1 }),
      row("a1x", "01-100-10", "a1"),
    ];
    const flat = flattenCostCodeTree(rows);
    expect(flat.map((entry) => [entry.code, entry.depth])).toEqual([
      ["01", 0], ["01-100", 1], ["01-100-10", 2],
      ["02", 0], ["02-100", 1], ["02-200", 1],
    ]);
    expect(flat.find((entry) => entry.id === "a").childCount).toBe(1);
    expect(flat.find((entry) => entry.id === "a1x").childCount).toBe(0);
  });

  it("renders orphans as roots instead of dropping them", () => {
    const flat = flattenCostCodeTree([row("x", "09", "missing-parent")]);
    expect(flat).toHaveLength(1);
    expect(flat[0].depth).toBe(0);
  });

  it("does not hang or drop rows trapped in a pre-existing cycle", () => {
    const flat = flattenCostCodeTree([row("a", "01", "b"), row("b", "02", "a")]);
    expect(flat.map((entry) => entry.id).sort()).toEqual(["a", "b"]);
  });
});

describe("descendantIds", () => {
  it("returns every descendant, not just direct children", () => {
    const rows = [row("a", "01"), row("b", "01-1", "a"), row("c", "01-1-1", "b"), row("d", "02")];
    expect(descendantIds(rows, "a").sort()).toEqual(["b", "c"]);
    expect(descendantIds(rows, "d")).toEqual([]);
  });
});
