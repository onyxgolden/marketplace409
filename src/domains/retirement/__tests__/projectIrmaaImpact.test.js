import { describe, expect, it } from "vitest";
import projectIrmaaImpact, { IRMAA_TIERS_2026, irmaaTierForMagi } from "../projectIrmaaImpact";

// Born 1963: turns 63 in 2026, 65 in 2028. Income in 2026 (age 63) sets
// 2028 premiums — the first Medicare year. Income at 62 sets 2027 premiums,
// before Medicare starts, so it never lands.
const BASE = { birthYear: 1963, filingStatus: "joint", baseMagi: 150000 };

describe("projectIrmaaImpact", () => {
  it("derives age-63 lookback and age-65 Medicare markers per spouse", () => {
    const result = projectIrmaaImpact({ ...BASE, spouseBirthYear: 1965, events: [] });
    expect(result.markers).toEqual([
      { person: "you", lookbackYear: 2026, medicareYear: 2028 },
      { person: "spouse", lookbackYear: 2028, medicareYear: 2030 },
    ]);
  });

  it("event at 62 misses Medicare; at 63 and 64 it hits premium year +2", () => {
    const result = projectIrmaaImpact({
      ...BASE,
      events: [
        { id: "a", label: "Sale at 62", kind: "property-sale", year: 2025, magiImpact: 200000 },
        { id: "b", label: "Sale at 63", kind: "property-sale", year: 2026, magiImpact: 200000 },
        { id: "c", label: "Sale at 64", kind: "property-sale", year: 2027, magiImpact: 200000 },
      ],
    });
    const [at62, at63, at64] = result.events;
    expect(at62.premiumYear).toBe(2027);
    expect(at62.personsOnMedicare).toBe(0);
    expect(at62.annualSurcharge).toBe(0);
    expect(at63.premiumYear).toBe(2028);
    expect(at63.personsOnMedicare).toBe(1);
    expect(at63.totalMagi).toBe(350000);
    expect(at63.tierIndex).toBe(3); // joint >342k up to 410k
    expect(at63.annualSurcharge).toBeCloseTo((324.6 + 60.4) * 12, 2);
    expect(at64.premiumYear).toBe(2029);
    expect(at64.personsOnMedicare).toBe(1);
  });

  it("tier edges: exactly at threshold is standard, $1 over is tier 1", () => {
    expect(irmaaTierForMagi(218000, "joint").tierIndex).toBe(0);
    expect(irmaaTierForMagi(218001, "joint").tierIndex).toBe(1);
    expect(irmaaTierForMagi(109000, "single").tierIndex).toBe(0);
    expect(irmaaTierForMagi(109001, "single").tierIndex).toBe(1);
    expect(irmaaTierForMagi(750000, "joint").tierIndex).toBe(5);
    expect(irmaaTierForMagi(749999, "joint").tierIndex).toBe(4);
  });

  it("same-year events stack into one MAGI; both spouses on Medicare pay twice", () => {
    const result = projectIrmaaImpact({
      ...BASE,
      spouseBirthYear: 1963,
      events: [
        { id: "a", label: "Roth", kind: "roth-conversion", year: 2026, magiImpact: 50000 },
        { id: "b", label: "Sale", kind: "property-sale", year: 2026, magiImpact: 50000 },
      ],
    });
    // 150k base + 100k stacked = 250k joint -> tier 1, charged per person.
    expect(result.events[0].totalMagi).toBe(250000);
    expect(result.events[0].tierIndex).toBe(1);
    expect(result.events[0].personsOnMedicare).toBe(2);
    expect(result.events[0].annualSurcharge).toBeCloseTo((81.2 + 14.5) * 12 * 2, 2);
    expect(result.events[0].tierWithoutEvents).toBe(0);
  });

  it("SSA-44: work stoppage appealable, sale/Roth/business sale are not", () => {
    const result = projectIrmaaImpact({
      ...BASE,
      events: [
        { id: "a", label: "Retire", kind: "work-stoppage", year: 2026, magiImpact: 0 },
        { id: "b", label: "Roth", kind: "roth-conversion", year: 2026, magiImpact: 10000 },
        { id: "c", label: "Biz", kind: "business-sale", year: 2026, magiImpact: 10000 },
      ],
    });
    expect(result.events.map((e) => e.ssa44Appealable)).toEqual([true, false, false]);
  });

  it("editable tier table overrides the 2026 defaults", () => {
    const tiers = IRMAA_TIERS_2026.map((t) => ({ ...t }));
    tiers[1] = { ...tiers[1], jointMax: 999999 };
    const result = projectIrmaaImpact({
      ...BASE,
      tiers,
      events: [{ id: "a", label: "Sale", kind: "property-sale", year: 2026, magiImpact: 200000 }],
    });
    expect(result.events[0].tierIndex).toBe(1);
  });

  it("invalid inputs yield empty markers/events, never invented numbers", () => {
    expect(projectIrmaaImpact({ events: [] }).markers).toEqual([]);
    const result = projectIrmaaImpact({
      ...BASE,
      events: [{ id: "x", label: "Bad", kind: "other", year: NaN, magiImpact: 5 }],
    });
    expect(result.events).toEqual([]);
  });
});
