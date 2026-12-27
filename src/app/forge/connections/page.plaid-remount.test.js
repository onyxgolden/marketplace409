import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const page = readFileSync("src/app/forge/connections/page.js", "utf8");
const route = readFileSync("src/app/api/plaid/link-token/route.ts", "utf8");
const button = readFileSync(
  "src/components/forge/PlaidConnectButton.js",
  "utf8",
);

describe("Plaid re-mount in FORGE Financial connections", () => {
  it("renders PlaidConnectButton alongside Stripe Financial Connections", () => {
    expect(page).toContain(
      'import PlaidConnectButton from "@/components/forge/PlaidConnectButton"',
    );
    expect(page).toContain("<PlaidConnectButton />");
    expect(page).toContain("<StripeFinancialConnectionsButton />");
  });

  it("labels Plaid as Financial-only, distinct from Stripe", () => {
    expect(button).toContain("FORGE Financial");
    expect(button).toContain("Connect via Plaid");
    expect(button).not.toContain("rental and business performance");
  });

  it("requests investments/liabilities as optional products in the route", () => {
    expect(route).toContain("products: [Products.Transactions]");
    expect(route).toContain(
      "optionalProducts: [Products.Investments, Products.Liabilities]",
    );
  });
});
