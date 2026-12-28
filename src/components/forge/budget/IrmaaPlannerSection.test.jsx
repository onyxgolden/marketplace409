// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import IrmaaPlannerSection from "./IrmaaPlannerSection.jsx";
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
  act(() => root.render(<IrmaaPlannerSection />));
}

describe("IrmaaPlannerSection", () => {
  it("shows markers and the tier a planned sale triggers", () => {
    window.localStorage.setItem(
      "forge:retirement-irmaa:v1:user:user-a",
      JSON.stringify({
        birthYearText: "1963",
        spouseBirthYearText: "1965",
        filingStatus: "joint",
        baseMagiText: "150000",
        events: [
          { id: "e1", label: "Sell Highland", kind: "property-sale", yearText: "2026", amountText: "200000" },
        ],
      }),
    );
    render();
    expect(container.textContent).toContain("age-63 lookback year 2026");
    expect(container.textContent).toContain("Medicare at 65 in 2028");
    expect(container.textContent).toContain("Spouse: age-63 lookback year 2028");
    expect(container.textContent).toContain("Hits 2028 premiums");
    expect(container.textContent).toContain("IRMAA tier 3");
    expect(container.textContent).toContain("does not qualify for an SSA-44 appeal");
  });

  it("add and delete an income event", () => {
    render();
    const add = [...container.querySelectorAll("button")].find((b) => b.textContent.includes("Add income event"));
    act(() => add.click());
    expect(container.textContent).toContain("Delete event");
    const del = [...container.querySelectorAll("button")].find((b) => b.textContent.includes("Delete event"));
    act(() => del.click());
    expect(container.textContent).not.toContain("Delete event");
  });

  it("empty state asks for a birth year, invents nothing", () => {
    render();
    expect(container.textContent).toContain("Enter a birth year");
    expect(container.textContent).not.toContain("IRMAA tier");
  });

  it("two accounts same browser: B never sees A's inputs on switch, sign-out identity, or legacy key", () => {
    window.localStorage.setItem(
      "forge:retirement-irmaa:v1:user:user-a",
      JSON.stringify({
        birthYearText: "1963",
        spouseBirthYearText: "",
        filingStatus: "joint",
        baseMagiText: "150000",
        events: [{ id: "e1", label: "Sell Highland", kind: "property-sale", yearText: "2026", amountText: "200000" }],
      }),
    );
    window.localStorage.setItem(
      "forge:retirement-irmaa:v1:user:user-b",
      JSON.stringify({ birthYearText: "1970", spouseBirthYearText: "", filingStatus: "joint", baseMagiText: "", events: [] }),
    );
    render();
    expect(container.textContent).toContain("age-63 lookback year 2026");

    // Identity switch without sign-out: A's scenario is dropped, B's own loads.
    act(() => setCacheIdentity("user-b"));
    expect(container.textContent).not.toContain("Sell Highland");
    expect(container.textContent).not.toContain("age-63 lookback year 2026");
    expect(container.textContent).toContain("age-63 lookback year 2033");

    // Signed out / pre-auth: defaults only, nothing hydrated.
    act(() => setCacheIdentity(null));
    expect(container.textContent).toContain("Enter a birth year");
    expect(container.textContent).not.toContain("age-63 lookback year 2033");
  });

  it("legacy global key is purged and never adopted, even pre-auth", () => {
    act(() => setCacheIdentity(null));
    window.localStorage.setItem(
      "forge:retirement-irmaa:v1",
      JSON.stringify({ birthYearText: "1963", events: [] }),
    );
    render();
    expect(container.textContent).toContain("Enter a birth year");
    expect(window.localStorage.getItem("forge:retirement-irmaa:v1")).toBeNull();
    act(() => setCacheIdentity("user-a"));
    expect(container.textContent).toContain("Enter a birth year");
    expect(container.textContent).not.toContain("age-63 lookback year 2026");
  });

  it("older spouse + same-year events: truthful spouse timing and shared year total wording", () => {
    window.localStorage.setItem(
      "forge:retirement-irmaa:v1:user:user-a",
      JSON.stringify({
        birthYearText: "1970",
        spouseBirthYearText: "1960",
        filingStatus: "joint",
        baseMagiText: "150000",
        events: [
          { id: "e1", label: "Sale one", kind: "property-sale", yearText: "2026", amountText: "100000" },
          { id: "e2", label: "Sale two", kind: "property-sale", yearText: "2026", amountText: "100000" },
        ],
      }),
    );
    render();
    const text = container.textContent;
    expect(text).toContain("older spouse can already be on Medicare before you turn 63");
    expect(text).toContain("Spouse: age-63 lookback year 2023");
    // 2026 income hits 2028 premiums; spouse enrolled, primary (58) not.
    expect(text).toContain("Hits 2028 premiums");
    expect(text).toContain("1 person on Medicare");
    expect(text).not.toContain("before Medicare starts, so no IRMAA surcharge");
    // Same-year rows repeat the shared annual total, not per-event charges.
    expect(text).toContain("share one MAGI total");
    expect(text).toContain("combined annual total, repeated on each 2026 event");
    expect(text).toContain("not an extra charge per event");
    expect(text).toContain("same baseline MAGI applied to every event year");
  });
});
