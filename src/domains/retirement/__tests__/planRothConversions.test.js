import { describe, expect, it } from "vitest";
import planRothConversions, { rmdAgeForBirthYear } from "../planRothConversions";
import projectIrmaaImpact from "../projectIrmaaImpact";

// Born 1963: RMD age 75. Joint 2026 table: 12% ceiling $100,800 taxable,
// 22% ceiling $211,400, standard deduction $32,200.
const BASE = {
  birthYear: 1963,
  filingStatus: "joint",
  preTaxBalance: 1000000,
  targetRatePct: 22,
  workStopAge: 62,
  ssClaimAge: 70,
  rentalTaxableIncomeAnnual: 40000,
  otherIncomeAnnual: 0,
};

describe("planRothConversions", () => {
  it("fills the target bracket each year from work-stop to SS start, capped by balance", () => {
    const result = planRothConversions(BASE);
    expect(result.valid).toBe(true);
    expect(result.rmdAge).toBe(75);
    expect(result.years.map((y) => y.age)).toEqual([62, 63, 64, 65, 66, 67, 68, 69]);
    // Room = 211,400 ceiling + 32,200 deduction - 40,000 rental = 203,600.
    expect(result.roomInBracketPerYear).toBe(203600);
    expect(result.years[0].conversion).toBe(203600);
    expect(result.years[0].taxableIncomeAfter).toBe(211400);
    // Tax on 211,400 is 35,932; tax on pre-conversion 7,800 taxable is 780.
    expect(result.years[0].estimatedTax).toBeCloseTo(35152, 2);
    // 4 full years = 814,400; year 5 converts the remaining 185,600; then 0.
    expect(result.years[4].conversion).toBe(185600);
    expect(result.years[5].conversion).toBe(0);
    expect(result.cumulativeConvertible).toBe(1000000);
    expect(result.remainingPreTaxBalance).toBe(0);
  });

  it("conversion inside one bracket is taxed at exactly that rate", () => {
    const result = planRothConversions({
      ...BASE,
      targetRatePct: 12,
      rentalTaxableIncomeAnnual: 100000,
      workStopAge: 65,
      ssClaimAge: 66,
    });
    // Room = 100,800 + 32,200 - 100,000 = 33,000, all at 12%.
    expect(result.years).toHaveLength(1);
    expect(result.years[0].conversion).toBe(33000);
    expect(result.years[0].estimatedTax).toBeCloseTo(3960, 2);
  });

  it("rental income filling the bracket is a valid zero window, not an error", () => {
    const result = planRothConversions({ ...BASE, rentalTaxableIncomeAnnual: 250000 });
    expect(result.valid).toBe(true);
    expect(result.years.length).toBeGreaterThan(0);
    expect(result.roomInBracketPerYear).toBe(0);
    expect(result.cumulativeConvertible).toBe(0);
    expect(result.totalEstimatedTax).toBe(0);
    expect(result.remainingPreTaxBalance).toBe(1000000);
  });

  it("rental taxable loss after depreciation creates extra room", () => {
    const result = planRothConversions({
      ...BASE,
      targetRatePct: 12,
      rentalTaxableIncomeAnnual: -20000,
      workStopAge: 65,
      ssClaimAge: 66,
    });
    // Room = 100,800 + 32,200 - (-20,000) = 153,000; taxable lands on ceiling.
    expect(result.years[0].conversion).toBe(153000);
    expect(result.years[0].taxableIncomeAfter).toBe(100800);
    expect(result.years[0].magi).toBe(133000);
  });

  it("RMD age by birth year ends the window when SS is claimed later", () => {
    expect(rmdAgeForBirthYear(1959)).toBe(73);
    expect(rmdAgeForBirthYear(1960)).toBe(75);
    const born1955 = planRothConversions({ ...BASE, birthYear: 1955, workStopAge: 70, ssClaimAge: 76 });
    expect(born1955.rmdAge).toBe(73);
    expect(born1955.years.map((y) => y.age)).toEqual([70, 71, 72]);
    const born1963 = planRothConversions({ ...BASE, workStopAge: 70, ssClaimAge: 76 });
    expect(born1963.years.map((y) => y.age)).toEqual([70, 71, 72, 73, 74]);
  });

  it("conversions at 63+ flag the IRMAA tier; at 62 the premium year predates Medicare", () => {
    const result = planRothConversions({
      ...BASE,
      preTaxBalance: 2000000,
      targetRatePct: 24,
      rentalTaxableIncomeAnnual: 100000,
    });
    // Room = 403,550 + 32,200 - 100,000 = 335,750; MAGI 435,750 -> joint tier 4.
    const [at62, at63] = result.years;
    expect(at62.conversion).toBe(335750);
    expect(at62.irmaa.tierIndex).toBe(4);
    expect(at62.irmaa.personsOnMedicare).toBe(0);
    expect(at62.irmaa.flagged).toBe(false);
    expect(at63.irmaa.premiumYear).toBe(2028);
    expect(at63.irmaa.tierIndex).toBe(4);
    expect(at63.irmaa.tierWithoutConversion).toBe(0);
    expect(at63.irmaa.personsOnMedicare).toBe(1);
    expect(at63.irmaa.flagged).toBe(true);
    expect(at63.irmaa.annualSurcharge).toBeCloseTo((446.3 + 83.3) * 12, 2);
  });

  it("IRMAA cross-check agrees with Slice D on the same conversion, loss included", () => {
    const input = {
      ...BASE,
      preTaxBalance: 2000000,
      targetRatePct: 24,
      rentalTaxableIncomeAnnual: -50000,
      workStopAge: 63,
      ssClaimAge: 64,
    };
    const result = planRothConversions(input);
    const row = result.years[0];
    const sliceD = projectIrmaaImpact({
      birthYear: 1963,
      filingStatus: "joint",
      baseMagi: -50000,
      events: [
        { id: "x", label: "Roth", kind: "roth-conversion", year: row.year, magiImpact: row.conversion },
      ],
    });
    expect(row.magi).toBe(sliceD.events[0].totalMagi);
    expect(row.irmaa.tierIndex).toBe(sliceD.events[0].tierIndex);
    expect(row.irmaa.annualSurcharge).toBe(sliceD.events[0].annualSurcharge);
  });

  it("single filer table, current-rate comparison, and empty window", () => {
    const single = planRothConversions({
      ...BASE,
      filingStatus: "single",
      targetRatePct: 12,
      rentalTaxableIncomeAnnual: 0,
      workStopAge: 65,
      ssClaimAge: 66,
      currentMarginalRatePct: 22,
    });
    // Room = 50,400 + 16,100 - 0 = 66,500.
    expect(single.years[0].conversion).toBe(66500);
    expect(single.taxAtCurrentRate).toBeCloseTo(66500 * 0.22, 2);

    const emptyWindow = planRothConversions({ ...BASE, workStopAge: 70, ssClaimAge: 70 });
    expect(emptyWindow.valid).toBe(true);
    expect(emptyWindow.years).toEqual([]);
    expect(emptyWindow.cumulativeConvertible).toBe(0);
  });

  it("invalid inputs yield no plan, never invented numbers", () => {
    expect(planRothConversions({ ...BASE, birthYear: null }).valid).toBe(false);
    expect(planRothConversions({ ...BASE, targetRatePct: 15 }).valid).toBe(false);
    expect(planRothConversions({ ...BASE, preTaxBalance: -1 }).valid).toBe(false);
    expect(planRothConversions({ ...BASE, birthYear: null }).years).toEqual([]);
  });
});
