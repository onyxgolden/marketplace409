// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.stubGlobal("fetch", vi.fn());
import { clearSWRCache } from "@/hooks/swrCache";
import PropertyValueCard from "../PropertyValueCard.jsx";

async function mount(payload, props = {}) {
  globalThis.fetch.mockResolvedValue({
    ok: true,
    json: async () => payload,
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<PropertyValueCard {...props} />);
  });
  return { container, root };
}

function row(propertyId, name, value = null, canonicalAddress = "1 Main St, Orange, TX 77630") {
  return {
    propertyId,
    name,
    canonicalAddress,
    storedAddress: null,
    address: canonicalAddress,
    value,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearSWRCache();
  document.body.innerHTML = "";
  delete process.env.NEXT_PUBLIC_FORGE_RENTCAST_PROPERTY_VALUES_ENABLED;
});

describe("PropertyValueCard", () => {
  it("gate off renders nothing and fetches nothing", async () => {
    const { container } = await mount({ enabled: false, properties: [] });
    expect(container.querySelector("[data-property-value-card]")).toBeNull();
    expect(container.textContent).toBe("");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("public flag uses static NEXT_PUBLIC access Next can inline", () => {
    const source = readFileSync(
      "src/components/forge/property/PropertyValueCard.jsx",
      "utf8",
    );
    expect(source).toContain(
      "process.env.NEXT_PUBLIC_FORGE_RENTCAST_PROPERTY_VALUES_ENABLED",
    );
    // No env alias / dynamic key (the #994 inlining defect).
    expect(source).not.toMatch(/env\?\.\[|(?<!process\.)env\.NEXT_PUBLIC|\(env = process\.env\)/);
    // The server key name never appears in the client component.
    expect(source).not.toContain("RENTCAST_API_KEY");
  });

  it("clean 2-property portfolio: both rows with first actions, total unknown not $0", async () => {
    process.env.NEXT_PUBLIC_FORGE_RENTCAST_PROPERTY_VALUES_ENABLED = "true";
    const { container } = await mount({
      enabled: true,
      properties: [
        row("p1", "Main St house"),
        row("p2", "Pine St house", null, "2 Pine St, Orange, TX 77630"),
      ],
      values: [],
      total: { totalCents: null, valuedCount: 0, eligibleCount: 2, missingCount: 2, unknownRowCount: 0, complete: false },
      quotaRemaining: 50,
      quotaWarning: null,
    });
    const text = container.textContent;
    expect(text).toContain("Main St house");
    expect(text).toContain("Pine St house");
    expect(text).toContain("0 of 2 properties valued");
    expect(text).toContain("unknown, not $0");
    expect(text).not.toContain("No properties yet");
    expect(text).toContain("—");
    // First manual/refresh action on every row.
    expect(text.match(/Refresh estimate \(uses 1 of 50\)/g)).toHaveLength(2);
    expect(text.match(/Save manual value/g)).toHaveLength(2);
    expect(text).toContain("not included in net worth yet");
  });

  it("one missing: partial total labeled with coverage; both valued: complete", async () => {
    process.env.NEXT_PUBLIC_FORGE_RENTCAST_PROPERTY_VALUES_ENABLED = "true";
    const value = {
      propertyId: "p1", valueCents: 25000000, source: "rentcast",
      retrievedAt: "2027-01-10T00:00:00.000Z",
      rangeLowCents: 19500000, rangeHighCents: 30400000, isOverride: false,
      address: "1 Main St, Orange, TX 77630",
    };
    const partial = await mount({
      enabled: true,
      properties: [row("p1", "Main St house", value), row("p2", "Pine St house", null, "2 Pine St, Orange, TX 77630")],
      values: [value],
      total: { totalCents: 25000000, valuedCount: 1, eligibleCount: 2, missingCount: 1, unknownRowCount: 1, complete: false },
      quotaRemaining: 4,
      quotaWarning: "Only 4 of 50 free RentCast requests left this month.",
    });
    const text = partial.container.textContent;
    expect(text).toContain("Known property value (partial)");
    expect(text).toContain("$250,000");
    expect(text).toContain("1 of 2 properties valued");
    expect(text).toContain("no longer on the roster are not counted");
    expect(text).toMatch(/RentCast estimate from Jan 10, 2027/);
    expect(text).toContain("Range $195,000 – $304,000");
    expect(text).toContain("Only 4 of 50 free RentCast requests left");
    // Phone-width contract: card and rows are min-w-0, controls 44px.
    const card = partial.container.querySelector("[data-property-value-card]");
    expect(card.className).toContain("min-w-0");
    for (const button of partial.container.querySelectorAll("button")) {
      expect(button.className).toContain("min-h-11");
    }
    for (const input of partial.container.querySelectorAll("input")) {
      expect(input.className).toContain("min-h-11");
      expect(input.className).toContain("w-full");
    }

    clearSWRCache();
    document.body.innerHTML = "";
    const complete = await mount({
      enabled: true,
      properties: [
        row("p1", "Main St house", value),
        row("p2", "Pine St house", { ...value, propertyId: "p2", valueCents: 0, source: "manual", isOverride: true }, "2 Pine St, Orange, TX 77630"),
      ],
      values: [value],
      total: { totalCents: 25000000, valuedCount: 2, eligibleCount: 2, missingCount: 0, unknownRowCount: 0, complete: true },
      quotaRemaining: 49,
      quotaWarning: null,
    });
    expect(complete.container.textContent).toContain("Total property value");
    expect(complete.container.textContent).toContain("2 of 2 properties valued");
    expect(complete.container.textContent).toContain("Manual value (your override)");
    expect(complete.container.textContent).toContain("Clear manual value");
  });

  it("same roster payload renders identically on all three surfaces (no props roster)", async () => {
    process.env.NEXT_PUBLIC_FORGE_RENTCAST_PROPERTY_VALUES_ENABLED = "true";
    const payload = {
      enabled: true,
      properties: [row("p1", "Main St house"), row("p2", "Pine St house", null, "2 Pine St, Orange, TX 77630")],
      values: [],
      total: { totalCents: null, valuedCount: 0, eligibleCount: 2, missingCount: 2, unknownRowCount: 0, complete: false },
      quotaRemaining: 50,
      quotaWarning: null,
    };
    const texts = [];
    for (const title of ["Property values", "Property values (not included in net worth yet)", "Property values"]) {
      clearSWRCache();
      document.body.innerHTML = "";
      const { container } = await mount(payload, { title });
      texts.push(container.textContent.replace(title, "TITLE"));
    }
    expect(texts[0]).toBe(texts[1]);
    expect(texts[1]).toBe(texts[2]);
    // Mounts pass no divergent roster: Rental/Financial/valuation
    // sources must not hand the card a properties list.
    for (const path of [
      "src/components/forge/rental/RentalOverviewPanel.jsx",
      "src/components/forge/financial/FinancialApplicationShell.jsx",
      "src/components/forge/property/PropertyValuationPanel.jsx",
    ]) {
      const source = readFileSync(path, "utf8");
      expect(source).not.toMatch(/<PropertyValueCard[^>]*properties=/);
      expect(source).not.toContain("counts toward net worth");
    }
  });

  it("manual save stays disabled for blank/currency-only input, enabled for explicit zero", async () => {
    process.env.NEXT_PUBLIC_FORGE_RENTCAST_PROPERTY_VALUES_ENABLED = "true";
    const { container } = await mount({
      enabled: true,
      properties: [row("p1", "Main St house")],
      values: [],
      total: { totalCents: null, valuedCount: 0, eligibleCount: 1, missingCount: 1, unknownRowCount: 0, complete: false },
      quotaRemaining: 50,
      quotaWarning: null,
    });
    const input = [...container.querySelectorAll("input")].find(
      (el) => el.placeholder === "e.g. 250000",
    );
    const save = [...container.querySelectorAll("button")].find(
      (el) => el.textContent === "Save manual value",
    );
    expect(save.disabled).toBe(true);
    const setValue = async (value) => {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype, "value",
        ).set;
        setter.call(input, value);
        input.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
    };
    await setValue("$");
    expect(save.disabled).toBe(true);
    await setValue("0");
    expect(save.disabled).toBe(false);
  });
});

describe("PropertyValueCard round 2 states", () => {
  it("needs-refresh estimate shows no price and is disclosed in the total", async () => {
    process.env.NEXT_PUBLIC_FORGE_RENTCAST_PROPERTY_VALUES_ENABLED = "true";
    const needsRefreshRow = {
      ...row("p1", "Main St house", null, "22 Other St, Orange, TX 77630"),
      needsRefresh: true,
      estimateAddress: "1 Main St, Orange, TX 77630",
      currentAddress: "22 Other St, Orange, TX 77630",
      hasManualValue: false,
      valueConflict: false,
      addressAmbiguous: false,
      conflictingAddresses: [],
    };
    const { container } = await mount({
      enabled: true,
      properties: [needsRefreshRow],
      values: [],
      total: { totalCents: null, valuedCount: 0, eligibleCount: 1, missingCount: 1, unknownRowCount: 0, needsRefreshCount: 1, conflictCount: 0, complete: false },
      quotaRemaining: null,
      quotaWarning: "Free RentCast requests left this month is unknown right now.",
    });
    const text = container.textContent;
    expect(text).toContain("Needs refresh");
    expect(text).toContain("Estimate was for 1 Main St, Orange, TX 77630");
    expect(text).toContain("not counted");
    expect(text).not.toContain("$250,000");
    expect(text).toContain("unknown right now");
  });

  it("alias conflict and ambiguous units are explicit; refresh disabled when ambiguous", async () => {
    process.env.NEXT_PUBLIC_FORGE_RENTCAST_PROPERTY_VALUES_ENABLED = "true";
    const conflictRow = {
      ...row("1900-w-decker", "Decker", null, "1900 W Decker, Orange, TX 77630"),
      valueConflict: true, needsRefresh: false, hasManualValue: false,
      addressAmbiguous: false, conflictingAddresses: [],
    };
    const ambiguousRow = {
      ...row("p1", "Main St house", null, null),
      address: "",
      valueConflict: false, needsRefresh: false, hasManualValue: false,
      addressAmbiguous: true,
      conflictingAddresses: ["1 Main St, Orange, TX 77630", "22 Other St, Orange, TX 77630"],
    };
    const { container } = await mount({
      enabled: true,
      properties: [conflictRow, ambiguousRow],
      values: [],
      total: { totalCents: null, valuedCount: 0, eligibleCount: 2, missingCount: 2, unknownRowCount: 0, needsRefreshCount: 0, conflictCount: 1, complete: false },
      quotaRemaining: 50,
      quotaWarning: null,
    });
    const text = container.textContent;
    expect(text).toContain("Conflicting values");
    expect(text).toContain("Units show different addresses on file");
    expect(text).toContain("1 Main St, Orange, TX 77630 vs 22 Other St, Orange, TX 77630");
    const refreshButtons = [...container.querySelectorAll("button")].filter(
      (el) => el.textContent.includes("Refresh estimate"),
    );
    expect(refreshButtons).toHaveLength(2);
    expect(refreshButtons[1].disabled).toBe(true);
  });
});

describe("PropertyValueCard A->B manual/clear sequence", () => {
  it("manual $350k at B, then cleared row shows needs-refresh with no $250k estimate", async () => {
    process.env.NEXT_PUBLIC_FORGE_RENTCAST_PROPERTY_VALUES_ENABLED = "true";
    const manualRow = {
      ...row("p9", "House", {
        propertyId: "p9", valueCents: 35000000, source: "manual",
        retrievedAt: "2027-01-15T00:00:00.000Z", rangeLowCents: null,
        rangeHighCents: null, isOverride: true,
        address: "22 Other St, Orange, TX 77630",
      }, null),
      address: "22 Other St, Orange, TX 77630",
      needsRefresh: false, valueConflict: false, hasManualValue: true,
      addressAmbiguous: false, conflictingAddresses: [],
      estimateAddress: "1 Main St, Orange, TX 77630",
      manualAddress: "22 Other St, Orange, TX 77630",
      currentAddress: "22 Other St, Orange, TX 77630",
    };
    const first = await mount({
      enabled: true, properties: [manualRow], values: [manualRow.value],
      total: { totalCents: 35000000, valuedCount: 1, eligibleCount: 1, missingCount: 0, unknownRowCount: 0, needsRefreshCount: 0, conflictCount: 0, complete: true },
      quotaRemaining: 49, quotaWarning: null,
    });
    expect(first.container.textContent).toContain("$350,000");
    expect(first.container.textContent).toContain("Clear manual value");

    clearSWRCache();
    document.body.innerHTML = "";
    const clearedRow = {
      ...manualRow, value: null, needsRefresh: true, hasManualValue: false,
      manualAddress: null,
    };
    const second = await mount({
      enabled: true, properties: [clearedRow], values: [],
      total: { totalCents: null, valuedCount: 0, eligibleCount: 1, missingCount: 1, unknownRowCount: 0, needsRefreshCount: 1, conflictCount: 0, complete: false },
      quotaRemaining: 49, quotaWarning: null,
    });
    const text = second.container.textContent;
    expect(text).toContain("Needs refresh");
    expect(text).not.toContain("$250,000");
    expect(text).not.toContain("$350,000");
    expect(text).toContain("22 Other St, Orange, TX 77630");
  });
});
