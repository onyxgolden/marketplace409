// @vitest-environment jsdom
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

beforeEach(() => {
  vi.clearAllMocks();
  clearSWRCache();
  document.body.innerHTML = "";
  delete process.env.NEXT_PUBLIC_FORGE_RENTCAST_PROPERTY_VALUES_ENABLED;
});

describe("PropertyValueCard", () => {
  it("gate off renders nothing and fetches nothing", async () => {
    const { container } = await mount({ enabled: false, values: [] });
    expect(container.querySelector("[data-property-value-card]")).toBeNull();
    expect(container.textContent).toBe("");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("gate on shows value, source/date/range, total, and quota warning at 360px-safe stacking", async () => {
    process.env.NEXT_PUBLIC_FORGE_RENTCAST_PROPERTY_VALUES_ENABLED = "true";
    const { container } = await mount(
      {
        enabled: true,
        values: [{
          propertyId: "p1",
          valueCents: 25000000,
          source: "rentcast",
          retrievedAt: "2027-01-10T00:00:00.000Z",
          rangeLowCents: 19500000,
          rangeHighCents: 30400000,
          isOverride: false,
          address: "1 Main St, Orange, TX 77630",
        }],
        total: { totalCents: 25000000, valuedCount: 1, missingCount: 1 },
        quotaRemaining: 4,
        quotaWarning: "Only 4 of 50 free RentCast requests left this month.",
      },
      { properties: [{ id: "p1", name: "Main St house" }, { id: "p2", name: "Pine St house" }] },
    );
    const text = container.textContent;
    expect(text).toContain("$250,000");
    expect(text).toMatch(/RentCast estimate from Jan 10, 2027/);
    expect(text).toContain("Range $195,000 – $304,000");
    expect(text).toContain("Only 4 of 50 free RentCast requests left");
    expect(text).toContain("1 without a value yet");
    expect(text).toContain("Refresh estimate (uses 1 of 50)");
    // Phone-width contract: card and rows are min-w-0, controls 44px.
    const card = container.querySelector("[data-property-value-card]");
    expect(card.className).toContain("min-w-0");
    for (const button of container.querySelectorAll("button")) {
      expect(button.className).toContain("min-h-11");
    }
    for (const input of container.querySelectorAll("input")) {
      expect(input.className).toContain("min-h-11");
      expect(input.className).toContain("w-full");
    }
  });

  it("manual override is labeled and can be cleared", async () => {
    process.env.NEXT_PUBLIC_FORGE_RENTCAST_PROPERTY_VALUES_ENABLED = "true";
    const { container } = await mount({
      enabled: true,
      values: [{
        propertyId: "p1", valueCents: 30000000, source: "manual",
        retrievedAt: "2027-01-12T00:00:00.000Z",
        rangeLowCents: null, rangeHighCents: null, isOverride: true,
        address: "1 Main St",
      }],
      total: { totalCents: 30000000, valuedCount: 1, missingCount: 0 },
      quotaRemaining: 49, quotaWarning: null,
    });
    expect(container.textContent).toContain("Manual value (your override)");
    expect(container.textContent).toContain("Clear manual value");
  });
});
