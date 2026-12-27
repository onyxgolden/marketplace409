// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import ForgeManual from "./ForgeManual.jsx";

function render() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<ForgeManual />);
  });
  return { container, root };
}

function typeSearch(container, value) {
  const input = container.querySelector('input[type="search"]');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("ForgeManual", () => {
  it("renders chapter navigation and the first chapter", () => {
    const { container } = render();
    expect(container.textContent).toContain("Front-End Loading");
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.length).toBeGreaterThan(3);
    for (const button of buttons) {
      expect(button.className).toContain("min-h-11");
    }
  });

  it("switches chapters from the chapter nav", () => {
    const { container } = render();
    const sCurveButton = [...container.querySelectorAll("button")].find((button) =>
      button.textContent.includes("S-Curves"),
    );
    act(() => {
      sCurveButton.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector("article").textContent).toContain("S-Curves");
  });

  it("search filters the chapter nav and shows a plain empty state", () => {
    const { container } = render();
    typeSearch(container, "work packaging");
    const labels = [...container.querySelectorAll("button")].map((button) => button.textContent);
    expect(labels.some((label) => label.includes("Work Packaging"))).toBe(true);
    expect(labels.some((label) => label.includes("Front-End Loading"))).toBe(false);

    typeSearch(container, "zzznotaword");
    expect(container.textContent).toContain("No chapters match");
  });
});
