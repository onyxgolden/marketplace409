// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

let mockHousehold = false;
vi.mock("@/domains/manual/manualAccess", () => ({
  isManualHouseholdActor: async () => mockHousehold,
}));

import ForgeManualPage from "./ForgeManualPage.jsx";

async function renderPage() {
  const element = await ForgeManualPage({
    backHref: "/forge/scheduling",
    backLabel: "Back to Scheduling",
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  return container;
}

afterEach(() => {
  document.body.innerHTML = "";
  mockHousehold = false;
});

describe("ForgeManualPage gate", () => {
  it("gives a non-owner a non-disclosing Not found with no manual content", async () => {
    mockHousehold = false;
    const container = await renderPage();
    expect(container.textContent).toContain("Not found");
    expect(container.textContent).not.toContain("Front-End Loading");
    expect(container.textContent).not.toContain("Manual");
  });

  it("renders the manual for the household owner", async () => {
    mockHousehold = true;
    const container = await renderPage();
    expect(container.textContent).toContain("Manual");
    expect(container.textContent).toContain("Front-End Loading");
    const back = [...container.querySelectorAll("a")].find(
      (link) => link.getAttribute("href") === "/forge/scheduling",
    );
    expect(back).toBeTruthy();
  });
});
