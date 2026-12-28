// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ExpenseAuditSection from "./ExpenseAuditSection.jsx";
import { setCacheIdentity } from "@/hooks/swrCache.js";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container;
let root;

beforeEach(() => {
  window.localStorage.clear();
  setCacheIdentity("user-a");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  setCacheIdentity(null);
  container.remove();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () => {
    root.render(<ExpenseAuditSection />);
  });
}

function seed(patch) {
  window.localStorage.setItem(
    "forge:retirement-expense-audit:v1:user:user-a",
    JSON.stringify({ charges: [], policies: [], renegotiations: [], ...patch }),
  );
}

function stubLedger(patterns) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => ({ success: true, patterns }) })),
  );
}

describe("ExpenseAuditSection", () => {
  it("merges ledger + manual charges sorted by annual cost, with policy and savings totals", async () => {
    stubLedger([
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
    ]);
    seed({
      charges: [
        {
          id: "c1",
          vendor: "Internet",
          amountText: "85",
          cadence: "monthly",
          lastIncreaseDate: "2026-06-01",
          previousAmountText: "75",
        },
      ],
      policies: [
        {
          id: "p1",
          policy: "Landlord policy",
          propertyOrEntity: "XP LLC",
          renewalDate: "2099-01-15",
          premiumText: "3400",
          premiumCadence: "yearly",
        },
      ],
      renegotiations: [
        { id: "r1", label: "Internet bill", date: "2026-11-01", oldAmountText: "100", newAmountText: "70", cadence: "monthly" },
      ],
    });
    await render();
    const text = container.textContent;
    // Ledger insurance $3,000/yr sorts ahead of manual Internet $1,020/yr.
    expect(text.indexOf("insurance premium · Operating")).toBeLessThan(text.indexOf("Internet: $85"));
    expect(text).toContain("last increase not detected");
    expect(text).toContain("last increase 2026-06-01 (+13.33%)");
    expect(text).not.toContain("paycheck");
    expect(text).toContain("Recurring charges $4,020/yr");
    expect(text).toContain("insurance premiums $3,400/yr");
    expect(text).toContain("Landlord policy · XP LLC · renews 2099-01-15");
    expect(text).toContain("Saves $360/yr");
    expect(text).toContain("Total saved: $360/yr");
  });

  it("ledger load failure keeps the manual list working and says so in plain words", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    seed({
      charges: [
        { id: "c1", vendor: "Alarm", amountText: "20", cadence: "monthly", lastIncreaseDate: "", previousAmountText: "" },
      ],
    });
    await render();
    expect(container.textContent).toContain("Couldn't load ledger charges right now");
    expect(container.textContent).toContain("Alarm: $20 monthly · $240/yr");
  });

  it("empty state invents nothing; adding a row shows the plain-words save confirmation", async () => {
    stubLedger([]);
    await render();
    expect(container.textContent).toContain("No recurring charges detected in your ledger yet");
    expect(container.textContent).toContain("No policies yet");
    expect(container.textContent).not.toContain("Saved —");

    const add = [...container.querySelectorAll("button")].find((b) => b.textContent === "Add charge");
    act(() => add.click());
    expect(container.textContent).toContain("Saved — kept on this device only, nothing sent anywhere.");
    expect(container.textContent).toContain("Delete charge");

    const del = [...container.querySelectorAll("button")].find((b) => b.textContent === "Delete charge");
    act(() => del.click());
    expect(container.textContent).not.toContain("Delete charge");
  });
});
