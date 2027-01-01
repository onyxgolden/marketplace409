import { describe, expect, it } from "vitest";

import { FinancialPositionReadModelAdapter } from "./FinancialPositionReadModelAdapter";

const basePosition = {
  assets: [{ id: "a1", name: "Checking", account_type: "depository", current_value: 1000 }],
  liabilities: [{ id: "l1", name: "Mortgage", current_balance: 400 }],
  netWorth: { totalAssets: 1000, totalLiabilities: 400, netWorth: 600 },
  metadata: {},
};

describe("FinancialPositionReadModelAdapter property values", () => {
  it("absent property total (gate off) changes nothing", () => {
    const position = new FinancialPositionReadModelAdapter().buildPosition(basePosition);
    expect(position.kpis.assets).toBe(1000);
    expect(position.kpis.equity).toBe(600);
    expect(position.balanceSheetLines).toHaveLength(2);
  });

  it("supplied shared property total feeds assets, equity, and the balance sheet", () => {
    const position = new FinancialPositionReadModelAdapter().buildPosition({
      ...basePosition,
      propertyValueTotalCents: 25000000,
    });
    expect(position.kpis.assets).toBe(251000);
    expect(position.kpis.equity).toBe(250600);
    expect(position.balanceSheetLines).toContainEqual({
      accountId: "property-values:total",
      accountName: "Property values (estimate or manual)",
      amount: 250000,
    });
  });
});
