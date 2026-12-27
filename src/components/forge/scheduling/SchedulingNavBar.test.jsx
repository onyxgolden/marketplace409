// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

let mockPathname = "/forge/scheduling";
vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
}));

import SchedulingNavBar from "./SchedulingNavBar.jsx";

function render(props) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<SchedulingNavBar {...props} />);
  });
  return container;
}

afterEach(() => {
  document.body.innerHTML = "";
  mockPathname = "/forge/scheduling";
});

describe("SchedulingNavBar", () => {
  it("shows no Manual link by default (non-owner)", () => {
    const container = render({});
    const hrefs = [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs).toContain("/forge/scheduling");
    expect(hrefs).not.toContain("/forge/scheduling/manual");
    expect(container.textContent).not.toContain("Manual");
  });

  it("shows the Manual tab only for the household owner", () => {
    mockPathname = "/forge/scheduling/manual";
    const container = render({ showManual: true });
    const manual = [...container.querySelectorAll("a")].find(
      (a) => a.getAttribute("href") === "/forge/scheduling/manual",
    );
    expect(manual).toBeTruthy();
    expect(manual.textContent).toContain("Manual");
    expect(manual.getAttribute("aria-current")).toBe("page");
    expect(manual.className).toContain("min-h-11");
  });
});
