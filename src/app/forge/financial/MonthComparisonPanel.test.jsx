// @vitest-environment jsdom
// Jason S26 Dec 31 2026 + ChatGPT PR #990 P2: at 360px the three month
// columns ran amounts together ($35,815.47$235.27) and clipped totals.
// Phone gets a stacked layout (one labeled line per month, full-width
// amount); the table only renders at sm+. Markup assertions bind that
// structure; pixel fit follows from full-width lines (a seven-digit
// negative is ~85px at 14px, far inside the ~280px phone content box).
import { beforeEach, describe, expect, it } from "vitest";
import { renderClientMarkup } from "@/test-utils/renderClientMarkup.jsx";
import { clearSWRCache, fetchWithDedupe } from "@/hooks/swrCache";
import MonthComparisonPanel from "./MonthComparisonPanel.jsx";

function lastThreeCalendarMonths() {
  const now = new Date();
  return [2, 1, 0].map((ago) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - ago, 1))
      .toISOString()
      .slice(0, 7),
  );
}

const bigPayload = ["2026-10", "2026-11", "2026-12"].map((key, i) => ({
  period: { key, label: ["Oct 2026", "Nov 2026", "Dec 2026"][i] },
  lines: [
    { accountId: "a_rev", name: "Other", type: "revenue", amount: [3581547, 23527, 1591504][i] },
    { accountId: "a_exp", name: "A very long expense account name that must wrap", type: "expense", amount: [-12345678, 123456789, -345000][i] },
  ],
  totals: { revenue: 4080147, expenses: -12345678, netIncome: -8265531 },
}));

beforeEach(() => { clearSWRCache(); });

describe("MonthComparisonPanel phone layout", () => {
  it("renders stacked phone layout + sm-only table with full amounts", async () => {
    const key = `financial:comparison:${lastThreeCalendarMonths().join(",")}`;
    await fetchWithDedupe(key, () => Promise.resolve(bigPayload));
    const html = renderClientMarkup(<MonthComparisonPanel />);
    // Stacked container visible on phone, hidden at sm+; table inverse.
    expect(html).toContain("data-month-comparison-stacked");
    expect(html).toMatch(/data-month-comparison-stacked[^>]*sm:hidden/);
    expect(html).toMatch(/data-month-comparison-table[^>]*hidden[^>]*sm:block/);
    // Full sign/digits/cents present, each on its own labeled line.
    expect(html).toContain("$35,815.47");
    expect(html).toContain("-$123,456.78");
    expect(html).toContain("$1,234,567.89");
    expect(html).toContain("Oct 2026");
    expect(html).toContain("Total revenue");
    expect(html).toContain("Net");
  });
});
