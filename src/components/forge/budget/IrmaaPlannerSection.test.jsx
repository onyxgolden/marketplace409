// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import IrmaaPlannerSection from "./IrmaaPlannerSection.jsx";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container;
let root;

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render() {
  act(() => root.render(<IrmaaPlannerSection />));
}

describe("IrmaaPlannerSection", () => {
  it("shows markers and the tier a planned sale triggers", () => {
    window.localStorage.setItem(
      "forge:retirement-irmaa:v1",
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
});
