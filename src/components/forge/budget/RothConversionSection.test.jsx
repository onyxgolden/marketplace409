// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import RothConversionSection from "./RothConversionSection.jsx";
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
});

function render() {
  act(() => root.render(<RothConversionSection />));
}

function seed(patch) {
  window.localStorage.setItem(
    "forge:retirement-roth:v1:user:user-a",
    JSON.stringify({
      birthYearText: "1963",
      spouseBirthYearText: "",
      filingStatus: "joint",
      preTaxBalanceText: "2000000",
      currentMarginalRateText: "24",
      targetRateText: "24",
      workStopAgeText: "62",
      ssClaimAgeText: "70",
      rmdAgeText: "",
      rentalTaxableText: "100000",
      otherIncomeText: "0",
      ...patch,
    }),
  );
}

describe("RothConversionSection", () => {
  it("shows the window, per-year room, and the age-63+ Medicare flag", () => {
    seed({});
    render();
    expect(container.textContent).toContain("Window: ages 62–69 (RMD age 75)");
    expect(container.textContent).toContain("2025 (age 62): convert up to $335,750");
    expect(container.textContent).toContain("Medicare flag: this conversion raises 2028 premiums to IRMAA tier 4");
    expect(container.textContent).toContain("does not qualify for an SSA-44 appeal");
  });

  it("rental income filling the bracket shows the zero-window outcome in plain words", () => {
    seed({ targetRateText: "22", rentalTaxableText: "250000" });
    render();
    expect(container.textContent).toContain("convert up to $0 total");
    expect(container.textContent).toContain("already fill that bracket");
    expect(container.textContent).toContain("a real outcome, not an error");
  });

  it("empty state asks for inputs, invents nothing", () => {
    render();
    expect(container.textContent).toContain("Enter a birth year, pre-tax balance, and work-stop age");
    expect(container.textContent).not.toContain("Window: ages");
  });

  it("older spouse: no-increase row shows while primary is under 63, wording is spouse-truthful", () => {
    seed({
      birthYearText: "1970",
      spouseBirthYearText: "1960",
      preTaxBalanceText: "2000000",
      targetRateText: "12",
      workStopAgeText: "55",
      rentalTaxableText: "0",
    });
    render();
    const text = container.textContent;
    expect(text).toContain("Spouse timing: spouse Medicare starts at 65 in 2025");
    // Age 55 conversion sets 2027 premiums; spouse enrolled, tier unchanged.
    expect(text).toContain("Sets 2027 Medicare premiums at IRMAA tier 0 — no tier increase");
    expect(text).toContain("can include an older spouse even in years before you turn 63");
    expect(text).not.toContain("Conversions before age 63 set premiums for a year before Medicare starts");
  });

  it("two accounts same browser: switching identity drops A's scenario", () => {
    seed({});
    render();
    expect(container.textContent).toContain("Window: ages 62–69");
    act(() => setCacheIdentity("user-b"));
    expect(container.textContent).toContain("Enter a birth year, pre-tax balance, and work-stop age");
    expect(container.textContent).not.toContain("Window: ages");
    act(() => setCacheIdentity(null));
    expect(container.textContent).not.toContain("Window: ages");
  });
});
