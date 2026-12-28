// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderClientMarkup } from "@/test-utils/renderClientMarkup.jsx";
import { clearSWRCache, fetchWithDedupe } from "../../../hooks/swrCache";

vi.stubGlobal("fetch", vi.fn());
import FinancialAssetsPanel from "./FinancialAssetsPanel";

const assetsPayload = {
  assets: [{
    id: "asset-1", name: "2015 Toyota Tacoma", assetClass: "vehicle", ownershipScope: "personal",
    latestValuation: { amountCents: 1800000, effectiveDate: "2026-08-01", source: "manual" },
    purchaseCostCents: null, purchaseDate: null, linkedPropertyId: null, notes: null,
  }],
  properties: [],
};

describe("FinancialAssetsPanel", () => {
  // The panel serves the module-global SWR cache: seed it the way a warm visit
  // would, or clear it to assert the cold-load contract.
  beforeEach(() => { clearSWRCache(); });

  it("presents the asset registry without treating assets as income", async () => {
    await fetchWithDedupe("financial:assets", () => Promise.resolve(assetsPayload));
    const markup = renderClientMarkup(<FinancialAssetsPanel />);
    expect(markup).toContain("FORGE Assets");
    expect(markup).toContain("Net worth building blocks");
    expect(markup).toContain("Add asset");
    expect(markup).toContain("separately from income and expenses");
    expect(markup).not.toContain("Loading assets");
  });

  it("provides a lifecycle surface for valuations and retirement", async () => {
    await fetchWithDedupe("financial:assets", () => Promise.resolve(assetsPayload));
    const markup = renderClientMarkup(<FinancialAssetsPanel />);
    expect(markup).toContain("Add asset");
    expect(markup).toContain("Total assets");
    expect(markup).toContain("Business");
    expect(markup).toContain("Personal");
    expect(markup).toContain("2015 Toyota Tacoma");
  });

  it("renders an honest empty registry instead of fabricated zero totals", async () => {
    await fetchWithDedupe("financial:assets", () => Promise.resolve({ assets: [], properties: [] }));
    const markup = renderClientMarkup(<FinancialAssetsPanel />);
    expect(markup).toContain("Your asset registry is ready");
  });

  it("shows the loading skeleton only when nothing is cached", () => {
    const markup = renderClientMarkup(<FinancialAssetsPanel />);
    expect(markup).toContain("Loading assets…");
    expect(markup).not.toContain("FORGE Assets");
  });

  it("scrolls the edit form into view when Edit is tapped on a manually added asset", async () => {
    await fetchWithDedupe("financial:assets", () => Promise.resolve(assetsPayload));
    const scrollIntoView = vi.fn();
    window.HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => { root.render(<FinancialAssetsPanel />); });
      const editButton = container.querySelector('button[aria-label="Edit 2015 Toyota Tacoma"]');
      expect(editButton).not.toBeNull();
      act(() => { editButton.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
      // The form renders at the top of the panel; without scrolling, tapping
      // Edit far down the asset list changes nothing on screen (Jason, Dec 27).
      const form = container.querySelector("form");
      expect(form).not.toBeNull();
      expect(scrollIntoView).toHaveBeenCalled();
      expect(scrollIntoView.mock.instances).toContain(form);
    } finally {
      act(() => { root.unmount(); });
      container.remove();
      delete window.HTMLElement.prototype.scrollIntoView;
    }
  });
});
