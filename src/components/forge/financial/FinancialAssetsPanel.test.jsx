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

const twoAssetsPayload = {
  assets: [
    assetsPayload.assets[0],
    {
      id: "asset-2", name: "Equipment Trailer", assetClass: "trailer", ownershipScope: "business",
      latestValuation: { amountCents: 650000, effectiveDate: "2026-08-01", source: "manual" },
      purchaseCostCents: null, purchaseDate: null, linkedPropertyId: null, notes: null,
    },
  ],
  properties: [],
};

function setInputValue(input, value) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function click(container, selector) {
  const button = container.querySelector(selector);
  expect(button).not.toBeNull();
  act(() => { button.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  return button;
}
function formField(form, label) {
  const field = Array.from(form.querySelectorAll("label")).find((candidate) => candidate.textContent.startsWith(label));
  expect(field).toBeTruthy();
  return field.querySelector("input, select, textarea");
}
function mountPanel() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => { root.render(<FinancialAssetsPanel />); });
  return { container, root };
}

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

  it("scrolls again when a second asset is edited while the form is already open, and cancel/reopen shows persisted values (#929 fix-forward)", async () => {
    await fetchWithDedupe("financial:assets", () => Promise.resolve(twoAssetsPayload));
    const scrollIntoView = vi.fn();
    window.HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const { container, root } = mountPanel();
    try {
      click(container, 'button[aria-label="Edit 2015 Toyota Tacoma"]');
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      let form = container.querySelector("form");
      setInputValue(formField(form, "Current value"), "99999");

      // Form already open (showForm unchanged): switching rows must still
      // scroll, or the tap reads as inert below the fold.
      click(container, 'button[aria-label="Edit Equipment Trailer"]');
      expect(scrollIntoView).toHaveBeenCalledTimes(2);
      form = container.querySelector("form");
      expect(formField(form, "Name").value).toBe("Equipment Trailer");
      expect(formField(form, "Current value").value).toBe("6500");

      setInputValue(formField(form, "Current value"), "1");
      const cancelButton = Array.from(form.querySelectorAll("button")).find((button) => button.textContent === "Cancel");
      act(() => { cancelButton.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
      expect(container.querySelector("form")).toBeNull();

      click(container, 'button[aria-label="Edit Equipment Trailer"]');
      form = container.querySelector("form");
      expect(formField(form, "Current value").value).toBe("6500");
    } finally {
      act(() => { root.unmount(); });
      container.remove();
      delete window.HTMLElement.prototype.scrollIntoView;
    }
  });

  it("cancel clears a save error and Cancel is disabled while a save is pending (#929 fix-forward)", async () => {
    await fetchWithDedupe("financial:assets", () => Promise.resolve(assetsPayload));
    const { container, root } = mountPanel();
    try {
      click(container, 'button[aria-label="Edit 2015 Toyota Tacoma"]');
      let form = container.querySelector("form");
      setInputValue(formField(form, "Current value"), "99999");
      globalThis.fetch.mockResolvedValueOnce({ ok: false, json: async () => ({ error: "Synthetic save failure" }) });
      await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); await Promise.resolve(); await Promise.resolve(); });
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("Synthetic save failure");

      const cancelButton = Array.from(form.querySelectorAll("button")).find((button) => button.textContent === "Cancel");
      act(() => { cancelButton.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
      expect(container.querySelector("form")).toBeNull();
      expect(container.querySelector('[role="alert"]')).toBeNull();

      click(container, 'button[aria-label="Edit 2015 Toyota Tacoma"]');
      form = container.querySelector("form");
      expect(formField(form, "Current value").value).toBe("18000");

      globalThis.fetch.mockReturnValueOnce(new Promise(() => {}));
      await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); await Promise.resolve(); });
      const pendingCancel = Array.from(form.querySelectorAll("button")).find((button) => button.textContent === "Cancel");
      expect(pendingCancel.disabled).toBe(true);
      act(() => { pendingCancel.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
      expect(container.querySelector("form")).not.toBeNull();
    } finally {
      act(() => { root.unmount(); });
      container.remove();
    }
  });
});
