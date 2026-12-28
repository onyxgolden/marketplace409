import { describe, expect, it } from "vitest";
import auditExpenses, { annualizeAmount, chargesFromRecurringPatterns } from "../auditExpenses";

const TODAY = "2026-12-28";

describe("annualizeAmount", () => {
  it("annualizes every named cadence exactly", () => {
    expect(annualizeAmount(100, "weekly")).toBe(5200);
    expect(annualizeAmount(100, "biweekly")).toBe(2600);
    expect(annualizeAmount(100, "semimonthly")).toBe(2400);
    expect(annualizeAmount(100, "monthly")).toBe(1200);
    expect(annualizeAmount(100, "quarterly")).toBe(400);
    expect(annualizeAmount(100, "semiannual")).toBe(200);
    expect(annualizeAmount(100, "yearly")).toBe(100);
    expect(annualizeAmount(100, "MONTHLY")).toBe(1200);
  });

  it("detector 'every N days' cadence annualizes from the median interval", () => {
    expect(annualizeAmount(73, "every 73 days", 73)).toBe(365);
    expect(annualizeAmount(100, "every 10 days", 10)).toBe(3650);
  });

  it("unknown cadence without an interval counts once a year, never monthly", () => {
    expect(annualizeAmount(100, "whenever")).toBe(100);
    expect(annualizeAmount(100, undefined)).toBe(100);
    expect(annualizeAmount(100, "every 0 days", 0)).toBe(100);
  });

  it("non-numeric amounts annualize to zero", () => {
    expect(annualizeAmount("abc", "monthly")).toBe(0);
    expect(annualizeAmount(null, "monthly")).toBe(0);
    expect(annualizeAmount(Number.NaN, "monthly")).toBe(0);
  });
});

describe("auditExpenses charges", () => {
  it("empty input is a valid zero audit", () => {
    const result = auditExpenses({ today: TODAY });
    expect(result.charges).toEqual([]);
    expect(result.policies).toEqual([]);
    expect(result.renegotiations).toEqual([]);
    expect(result.totalAnnualCharges).toBe(0);
    expect(result.totalAnnualPremiums).toBe(0);
    expect(result.totalAnnualSavings).toBe(0);
    expect(auditExpenses().totalAnnualCharges).toBe(0);
    expect(auditExpenses({ charges: "nope", policies: null, renegotiations: 42 }).charges).toEqual([]);
  });

  it("sorts charges by annual cost descending, vendor name breaks ties", () => {
    const result = auditExpenses({
      today: TODAY,
      charges: [
        { vendor: "Streaming", amount: 20, cadence: "monthly" }, // 240/yr
        { vendor: "Insurance escrow", amount: 3000, cadence: "yearly" }, // 3000/yr
        { vendor: "Gym", amount: 10, cadence: "weekly" }, // 520/yr
        { vendor: "Alarm", amount: 20, cadence: "monthly" }, // 240/yr, ties Streaming
      ],
    });
    expect(result.charges.map((c) => c.vendor)).toEqual(["Insurance escrow", "Gym", "Alarm", "Streaming"]);
    expect(result.totalAnnualCharges).toBe(4000);
  });

  it("drops zero, negative, and non-numeric charge amounts", () => {
    const result = auditExpenses({
      today: TODAY,
      charges: [
        { vendor: "Free", amount: 0, cadence: "monthly" },
        { vendor: "Refund", amount: -50, cadence: "monthly" },
        { vendor: "Blank", amount: "", cadence: "monthly" },
        { vendor: "Real", amount: 10, cadence: "monthly" },
      ],
    });
    expect(result.charges.map((c) => c.vendor)).toEqual(["Real"]);
    expect(result.totalAnnualCharges).toBe(120);
  });

  it("last-increase percent only when a real increase is recorded", () => {
    const result = auditExpenses({
      today: TODAY,
      charges: [
        { vendor: "Rose", amount: 110, cadence: "monthly", previousAmount: 100, lastIncreaseDate: "2026-06-01" },
        { vendor: "Fell", amount: 90, cadence: "monthly", previousAmount: 100, lastIncreaseDate: "2026-06-01" },
        { vendor: "NoDate", amount: 110, cadence: "monthly", previousAmount: 100 },
        { vendor: "BadDate", amount: 110, cadence: "monthly", previousAmount: 100, lastIncreaseDate: "2026-02-31" },
      ],
    });
    const byVendor = new Map(result.charges.map((c) => [c.vendor, c]));
    expect(byVendor.get("Rose").lastIncreasePct).toBe(10);
    expect(byVendor.get("Fell").lastIncreasePct).toBeNull();
    expect(byVendor.get("NoDate").lastIncreasePct).toBeNull();
    expect(byVendor.get("BadDate").lastIncreaseDate).toBeNull();
    expect(byVendor.get("BadDate").lastIncreasePct).toBeNull();
  });
});

describe("auditExpenses insurance policies", () => {
  it("sorts by renewal date, flags overdue / due-soon boundaries, totals premiums", () => {
    const result = auditExpenses({
      today: TODAY,
      policies: [
        { policy: "Far", propertyOrEntity: "XP LLC", renewalDate: "2027-06-01", premium: 1200 },
        { policy: "Soon edge", propertyOrEntity: "4832 Share", renewalDate: "2027-02-26", premium: 100, premiumCadence: "monthly" },
        { policy: "Past", propertyOrEntity: "Highland", renewalDate: "2026-12-27", premium: 2400 },
        { policy: "No date", propertyOrEntity: "", renewalDate: "", premium: 500 },
        { policy: "Just outside", propertyOrEntity: "Wagner", renewalDate: "2027-02-27", premium: 600 },
      ],
    });
    expect(result.policies.map((p) => p.policy)).toEqual(["Past", "Soon edge", "Just outside", "Far", "No date"]);
    const byPolicy = new Map(result.policies.map((p) => [p.policy, p]));
    expect(byPolicy.get("Past").status).toBe("overdue");
    expect(byPolicy.get("Past").daysUntilRenewal).toBe(-1);
    expect(byPolicy.get("Soon edge").daysUntilRenewal).toBe(60);
    expect(byPolicy.get("Soon edge").status).toBe("due-soon");
    expect(byPolicy.get("Just outside").daysUntilRenewal).toBe(61);
    expect(byPolicy.get("Just outside").status).toBe("upcoming");
    expect(byPolicy.get("No date").status).toBe("unknown");
    // 2400 + 100*12 + 600 + 1200 + 500
    expect(result.totalAnnualPremiums).toBe(5900);
  });

  it("invalid premium counts as zero but the policy still lists", () => {
    const result = auditExpenses({
      today: TODAY,
      policies: [{ policy: "Mystery", renewalDate: "2027-01-15", premium: "abc" }],
    });
    expect(result.policies).toHaveLength(1);
    expect(result.policies[0].premiumAnnual).toBe(0);
    expect(result.totalAnnualPremiums).toBe(0);
  });
});

describe("auditExpenses renegotiation log", () => {
  it("annual savings from old -> new at cadence, newest first, totalled", () => {
    const result = auditExpenses({
      today: TODAY,
      renegotiations: [
        { label: "Internet", date: "2026-03-01", oldAmount: 100, newAmount: 70, cadence: "monthly" },
        { label: "Insurance", date: "2026-11-01", oldAmount: 4000, newAmount: 3400, cadence: "yearly" },
      ],
    });
    expect(result.renegotiations.map((r) => r.label)).toEqual(["Insurance", "Internet"]);
    expect(result.renegotiations[0].annualSavings).toBe(600);
    expect(result.renegotiations[1].annualSavings).toBe(360);
    expect(result.totalAnnualSavings).toBe(960);
  });

  it("zero savings stays zero and a price rise is negative, dragging the total", () => {
    const result = auditExpenses({
      today: TODAY,
      renegotiations: [
        { label: "Same", date: "2026-01-01", oldAmount: 50, newAmount: 50, cadence: "monthly" },
        { label: "Worse", date: "2026-02-01", oldAmount: 50, newAmount: 80, cadence: "monthly" },
        { label: "Cancelled", date: "2026-03-01", oldAmount: 25, newAmount: 0, cadence: "monthly" },
      ],
    });
    const byLabel = new Map(result.renegotiations.map((r) => [r.label, r]));
    expect(byLabel.get("Same").annualSavings).toBe(0);
    expect(byLabel.get("Worse").annualSavings).toBe(-360);
    expect(byLabel.get("Cancelled").annualSavings).toBe(300);
    expect(result.totalAnnualSavings).toBe(-60);
  });

  it("invalid old/new amounts save nothing and are flagged invalid", () => {
    const result = auditExpenses({
      today: TODAY,
      renegotiations: [
        { label: "Blank new", date: "2026-01-01", oldAmount: 50, newAmount: "", cadence: "monthly" },
        { label: "Negative", date: "2026-01-02", oldAmount: -50, newAmount: 10, cadence: "monthly" },
      ],
    });
    expect(result.renegotiations.every((r) => r.valid === false && r.annualSavings === 0)).toBe(true);
    expect(result.totalAnnualSavings).toBe(0);
  });
});

describe("chargesFromRecurringPatterns", () => {
  it("keeps outbound patterns only, labels account/category, no invented vendor or increase", () => {
    const charges = chargesFromRecurringPatterns([
      {
        direction: "outbound",
        category: "insurance_premium",
        accountName: "Operating",
        accountId: "a1",
        medianAmount: 250,
        cadence: "monthly",
        medianIntervalDays: 30,
        lastDate: "2026-12-01",
        occurrences: 11,
      },
      { direction: "inbound", category: "paycheck", accountName: "Operating", medianAmount: 5000, cadence: "biweekly" },
      { direction: "outbound", category: null, accountName: null, medianAmount: 15, cadence: "every 45 days", medianIntervalDays: 45 },
    ]);
    expect(charges).toHaveLength(2);
    expect(charges[0].vendor).toBe("insurance premium · Operating");
    expect(charges[0].source).toBe("ledger");
    expect(charges[0].lastIncreaseDate).toBeNull();
    expect(charges[1].vendor).toBe("Recurring charge (account not named)");

    const audit = auditExpenses({ charges, today: TODAY });
    expect(audit.charges[0].annualCost).toBe(3000);
    expect(audit.charges[1].annualCost).toBe(121.67);
  });

  it("non-array patterns map to no charges", () => {
    expect(chargesFromRecurringPatterns(null)).toEqual([]);
    expect(chargesFromRecurringPatterns(undefined)).toEqual([]);
  });
});
