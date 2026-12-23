// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSWRCache } from "../../../hooks/swrCache";
import CostReadThroughPanel from "./CostReadThroughPanel";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const RESPONSE = {
  success: true,
  notApplied: false,
  rollup: {
    projectTotalCents: 250001,
    incomplete: false,
    byActivity: [
      { blockId: "blk_1", taskCode: "A1010", label: "Foundation", wbsNodeId: "w1", workPackageId: "pkg_1", workPackageTitle: "Foundation Package", costCents: 250001 },
      { blockId: "blk_2", taskCode: "A1020", label: "Framing", wbsNodeId: "w1", workPackageId: null, workPackageTitle: null, costCents: null },
    ],
    byWbsNode: [{ wbsNodeId: "w1", code: "1", name: "Structural", parentId: null, costCents: 250001 }],
    monthlyCurve: [{ month: "2026-01", costCents: 250001 }],
  },
  assignablePackages: [{ id: "pkg_1", code: "WP-0001", title: "Foundation Package" }],
};

function mount(ui) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(ui));
  return { container, root };
}
function unmount({ container, root }) {
  act(() => root.unmount());
  container.remove();
}
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("CostReadThroughPanel", () => {
  let fetchMock;
  let mounted;

  beforeEach(() => {
    clearSWRCache();
    fetchMock = vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(RESPONSE) }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    if (mounted) unmount(mounted);
    mounted = null;
    vi.unstubAllGlobals();
  });

  it("loads the rollup and renders plain-words labels, never raw ids", async () => {
    mounted = mount(<CostReadThroughPanel projectId="p1" />);
    await flush();
    expect(fetchMock).toHaveBeenCalledWith("/api/forge/scheduling/p1/cost-readthrough");
    expect(mounted.container.textContent).toContain("$2,500.01");
    expect(mounted.container.textContent).toContain("Foundation");
    expect(mounted.container.textContent).toContain("Foundation Package");
    expect(mounted.container.textContent).toContain("Structural");
    expect(mounted.container.textContent).not.toContain("blk_1");
    expect(mounted.container.textContent).not.toContain("pkg_1");
  });

  it("shows an unassigned activity as Not assigned, never a fabricated $0", async () => {
    mounted = mount(<CostReadThroughPanel projectId="p1" />);
    await flush();
    const framingRow = [...mounted.container.querySelectorAll("li")].find((li) => li.textContent.includes("Framing"));
    expect(framingRow.querySelector("select").value).toBe("");
    expect(framingRow.textContent).toContain("—");
  });

  it("assigning a package sends a PUT with the chosen work package and re-fetches the rollup", async () => {
    mounted = mount(<CostReadThroughPanel projectId="p1" />);
    await flush();
    const framingRow = [...mounted.container.querySelectorAll("li")].find((li) => li.textContent.includes("Framing"));
    const select = framingRow.querySelector("select");

    await act(async () => {
      select.value = "pkg_1";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/forge/scheduling/p1/cost-readthrough/assignments/A1020",
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ workPackageId: "pkg_1" }) }),
    );
    // Reload after the write -- never trusts the client's own guess at the new total.
    expect(fetchMock).toHaveBeenCalledTimes(3); // initial GET + PUT + re-fetch GET
  });

  it("unassigning sends a DELETE, never a PUT with an empty body", async () => {
    mounted = mount(<CostReadThroughPanel projectId="p1" />);
    await flush();
    const foundationRow = [...mounted.container.querySelectorAll("li")].find((li) => li.textContent.includes("Foundation") && li.querySelector("select"));

    await act(async () => {
      const select = foundationRow.querySelector("select");
      select.value = "";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/forge/scheduling/p1/cost-readthrough/assignments/A1010",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("shows the notApplied banner before the migration is live", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ...RESPONSE, notApplied: true }) });
    mounted = mount(<CostReadThroughPanel projectId="p1" />);
    await flush();
    expect(mounted.container.textContent).toContain("is not available yet");
  });

  it("shows an error when the rollup cannot be computed", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, json: () => Promise.resolve({ error: "You don't own this project." }) });
    mounted = mount(<CostReadThroughPanel projectId="p1" />);
    await flush();
    expect(mounted.container.textContent).toContain("You don't own this project.");
  });
});
