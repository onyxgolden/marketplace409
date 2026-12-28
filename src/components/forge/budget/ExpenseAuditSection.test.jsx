// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ExpenseAuditSection from "./ExpenseAuditSection.jsx";
import { setCacheIdentity } from "@/hooks/swrCache.js";
import { clearRetirementStorage } from "@/lib/retirement/retirementStorage.js";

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

  it("mounted A -> B switch drops A's ledger charges; a late A response never lands in B", async () => {
    const pattern = (category, accountName) => ({
      direction: "outbound",
      category,
      accountName,
      accountId: accountName,
      medianAmount: 100,
      cadence: "monthly",
      medianIntervalDays: 30,
      lastDate: "2026-12-01",
      occurrences: 6,
    });
    // Deferred fetches: A's request is still in flight when the switch happens.
    const pending = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise((resolve) => {
            pending.push(resolve);
          }),
      ),
    );
    seed({
      charges: [
        { id: "c1", vendor: "A-manual-secret", amountText: "20", cadence: "monthly", lastIncreaseDate: "", previousAmountText: "" },
      ],
    });
    await render();
    expect(pending).toHaveLength(1);

    // In-place identity switch while mounted (bridge wipes retirement
    // storage first, then sets the new identity).
    await act(async () => {
      clearRetirementStorage();
      setCacheIdentity("user-b");
    });
    // B gets its own ledger fetch; A's manual rows and totals are gone.
    expect(pending).toHaveLength(2);
    expect(container.textContent).not.toContain("A-manual-secret");

    // B's ledger resolves first and shows.
    await act(async () => {
      pending[1]({ ok: true, json: async () => ({ success: true, patterns: [pattern("utilities", "B-account")] }) });
    });
    expect(container.textContent).toContain("B-account");

    // A's delayed response arrives after the switch: it must be dropped,
    // not merged into B's audit.
    await act(async () => {
      pending[0]({ ok: true, json: async () => ({ success: true, patterns: [pattern("insurance_premium", "A-account")] }) });
    });
    expect(container.textContent).not.toContain("A-account");
    expect(container.textContent).toContain("B-account");
  });

  it("mounted A -> null -> A without edits resurrects neither manual rows nor ledger charges", async () => {
    stubLedger([
      {
        direction: "outbound",
        category: "insurance_premium",
        accountName: "A-account",
        accountId: "a1",
        medianAmount: 100,
        cadence: "monthly",
        medianIntervalDays: 30,
        lastDate: "2026-12-01",
        occurrences: 6,
      },
    ]);
    seed({
      charges: [
        { id: "c1", vendor: "A-manual-secret", amountText: "20", cadence: "monthly", lastIncreaseDate: "", previousAmountText: "" },
      ],
    });
    await render();
    expect(container.textContent).toContain("A-account");
    expect(container.textContent).toContain("A-manual-secret");

    await act(async () => {
      clearRetirementStorage();
      setCacheIdentity(null);
    });
    expect(container.textContent).not.toContain("A-account");
    expect(container.textContent).not.toContain("A-manual-secret");

    // Same account back in, no intervening edit: purged state stays purged
    // (the ledger refetch is stubbed to the same payload, so only the
    // manual row proves non-resurrection; storage must not regain it).
    await act(async () => {
      setCacheIdentity("user-a");
    });
    expect(container.textContent).not.toContain("A-manual-secret");
    expect(
      window.localStorage.getItem("forge:retirement-expense-audit:v1:user:user-a"),
    ).toBeNull();
  });

  it("storage-denied edit is not announced as saved", async () => {
    stubLedger([]);
    await render();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    const add = [...container.querySelectorAll("button")].find((b) => b.textContent === "Add charge");
    act(() => add.click());
    expect(container.textContent).not.toContain("Saved —");
    expect(container.textContent).toContain("Not saved");
    vi.restoreAllMocks();
  });

  it("pre-auth edit is announced as on-screen only, never saved", async () => {
    stubLedger([]);
    act(() => setCacheIdentity(null));
    await render();
    const add = [...container.querySelectorAll("button")].find((b) => b.textContent === "Add charge");
    act(() => add.click());
    expect(container.textContent).not.toContain("Saved —");
    expect(container.textContent).toContain("on screen only");
    expect(Object.keys(window.localStorage)).toEqual([]);
  });

  it("save announcement from A does not carry across an identity switch", async () => {
    stubLedger([]);
    await render();
    const add = [...container.querySelectorAll("button")].find((b) => b.textContent === "Add charge");
    act(() => add.click());
    expect(container.textContent).toContain("Saved —");

    await act(async () => {
      clearRetirementStorage();
      setCacheIdentity("user-b");
    });
    expect(container.textContent).not.toContain("Saved —");
    expect(container.textContent).not.toContain("Delete charge");
  });
});
