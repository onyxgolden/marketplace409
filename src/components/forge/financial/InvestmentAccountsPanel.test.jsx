// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderClientMarkup } from "@/test-utils/renderClientMarkup.jsx";
import { clearSWRCache, fetchWithDedupe } from "../../../hooks/swrCache";

vi.stubGlobal("fetch", vi.fn());
import InvestmentAccountsPanel from "./InvestmentAccountsPanel";

const investmentPayload = {
  accounts: [{
    id: "inv-1", name: "Traditional IRA", institutionName: "", accountType: "ira",
    taxTreatment: "tax_deferred", ownershipScope: "personal",
    latestValuation: { amountCents: 410213, effectiveDate: "2026-08-01" }, notes: "",
  }],
};

describe("InvestmentAccountsPanel", () => {
  // The panel serves the module-global SWR cache: seed it the way a warm visit
  // would, or clear it to assert the cold-load contract.
  beforeEach(() => { clearSWRCache(); });

  it("presents the investment registry without treating account values as income", async () => {
    await fetchWithDedupe("financial:investment-accounts", () => Promise.resolve(investmentPayload));
    const markup = renderClientMarkup(<InvestmentAccountsPanel />);
    expect(markup).toContain("FORGE Investments");
    expect(markup).toContain("Brokerage, retirement");
    expect(markup).toContain("Add account");
    expect(markup).toContain("separately from bank cash and physical assets");
    expect(markup).not.toContain("Loading investment accounts");
  });

  it("provides a lifecycle surface for valuations and retirement", async () => {
    await fetchWithDedupe("financial:investment-accounts", () => Promise.resolve(investmentPayload));
    const markup = renderClientMarkup(<InvestmentAccountsPanel />);
    expect(markup).toContain("Add account");
    expect(markup).toContain("Total investable assets");
    expect(markup).toContain("Business");
    expect(markup).toContain("Personal");
    expect(markup).toContain("Traditional IRA");
  });

  it("renders an honest empty registry instead of fabricated zero totals", async () => {
    await fetchWithDedupe("financial:investment-accounts", () => Promise.resolve({ accounts: [] }));
    const markup = renderClientMarkup(<InvestmentAccountsPanel />);
    expect(markup).toContain("Your investment registry is ready");
  });

  it("shows the loading skeleton only when nothing is cached", () => {
    const markup = renderClientMarkup(<InvestmentAccountsPanel />);
    expect(markup).toContain("Loading investment accounts…");
    expect(markup).not.toContain("FORGE Investments");
  });

  it("scrolls again when a second account is edited while the form is already open, and cancel/reopen shows persisted values (#929 fix-forward)", async () => {
    await fetchWithDedupe("financial:investment-accounts", () => Promise.resolve({
      accounts: [
        investmentPayload.accounts[0],
        {
          id: "inv-2", name: "Roth IRA", institutionName: "", accountType: "roth_ira",
          taxTreatment: "tax_exempt", ownershipScope: "personal",
          latestValuation: { amountCents: 1250000, effectiveDate: "2026-08-01" }, notes: "",
        },
      ],
    }));
    const scrollIntoView = vi.fn();
    window.HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const clickEdit = (name) => {
      const button = container.querySelector(`button[aria-label="Edit ${name}"]`);
      expect(button).not.toBeNull();
      act(() => { button.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    };
    const field = (label) => Array.from(container.querySelector("form").querySelectorAll("label"))
      .find((candidate) => candidate.textContent.startsWith(label)).querySelector("input, select, textarea");
    const setValue = (input, value) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      act(() => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
    };
    try {
      act(() => { root.render(<InvestmentAccountsPanel />); });
      clickEdit("Traditional IRA");
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      setValue(field("Current value"), "99999");

      clickEdit("Roth IRA");
      expect(scrollIntoView).toHaveBeenCalledTimes(2);
      expect(field("Name").value).toBe("Roth IRA");
      expect(field("Current value").value).toBe("12500");

      setValue(field("Current value"), "1");
      const cancelButton = Array.from(container.querySelector("form").querySelectorAll("button"))
        .find((button) => button.textContent === "Cancel");
      act(() => { cancelButton.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
      expect(container.querySelector("form")).toBeNull();

      clickEdit("Roth IRA");
      expect(field("Current value").value).toBe("12500");
    } finally {
      act(() => { root.unmount(); });
      container.remove();
      delete window.HTMLElement.prototype.scrollIntoView;
    }
  });
});
