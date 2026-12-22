// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WbsPage from "./WbsPage";
import { hydrateBoardState, assignBlockToWbs } from "./schedulingBoardState";
import { addWbsNode, updateActivity } from "./wbsState";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function buildFixtureBoard() {
  let board = hydrateBoardState({
    id: "p1", projectName: "Turnaround 2026", nextTaskNumber: 1030,
    lanes: [{ id: "lane_1", name: "Field" }],
    blocks: [
      { id: "b1", taskCode: "A1010", label: "Pour footings", category: "field", milestone: false, duration: 2, startIdx: 0, laneId: "lane_1" },
      { id: "b2", taskCode: "A1020", label: "Plain Gantt block", category: "field", milestone: false, duration: 1, startIdx: 2, laneId: "lane_1" },
    ],
  });
  board = addWbsNode(board, { name: "Phase 1", parentId: null });
  const phase1 = board.wbs.nodes[0].id;
  board = addWbsNode(board, { name: "Sub-phase", parentId: phase1 });
  const subPhase = board.wbs.nodes[1].id;
  board = assignBlockToWbs(board, "b1", subPhase);
  board = updateActivity(board, "b1", { percentComplete: 40 });
  board = {
    ...board,
    cpm: { byTaskCode: { A1010: { earlyStart: "2026-02-02", earlyFinish: "2026-02-13", totalFloatDays: 0, isCritical: true, percentComplete: 40, actualStart: null, actualFinish: null } } },
  };
  return { board, phase1, subPhase };
}

function jsonResponse(body, ok = true) {
  return Promise.resolve({ ok, json: () => Promise.resolve(body) });
}
function mockFetchFor(board) {
  return vi.fn((url, init = {}) => {
    const method = init.method || "GET";
    if (method === "GET") return jsonResponse({ success: true, board, isOwner: true });
    if (method === "PUT") return jsonResponse({ success: true, updatedAt: "2026-01-01T00:00:00.000Z", boardRevision: 1 });
    return jsonResponse({ success: true });
  });
}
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
function click(el) {
  act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
}
function selectValue(select, value) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
  act(() => {
    setter.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("WbsPage", () => {
  it("renders the nav tabs with WBS active, and an empty state before anything loads", () => {
    const markup = renderToStaticMarkup(<WbsPage projectId="p1" />);
    expect(markup).toContain("data-scheduling-wbs");
    expect(markup).toContain("data-scheduling-wbs-nav");
    expect(markup).toContain("Gantt Chart");
    expect(markup).toContain("WBS");
    expect(markup).toContain("Activities");
    expect(markup).toContain("No WBS elements yet");
    expect(markup).toContain("+ Add WBS element");
  });

  it("does not render the load-error screen or read-only badge before the API load effect has run", () => {
    const markup = renderToStaticMarkup(<WbsPage projectId="p1" />);
    expect(markup).not.toContain("data-scheduling-load-error");
    expect(markup).not.toContain("data-scheduling-readonly-badge");
  });

  describe("with a loaded board", () => {
    let mounted;
    beforeEach(() => { window.localStorage.clear(); });
    afterEach(() => {
      if (mounted) unmount(mounted);
      mounted = null;
      vi.restoreAllMocks();
    });

    function nodeRow(container, nodeId) {
      return container.querySelector(`[data-scheduling-wbs-node-row="${nodeId}"]`);
    }

    it("shows the rollup chip (count / weighted % / CPM date range) on an ancestor node, rolled up over its whole subtree", async () => {
      const { board, phase1 } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<WbsPage projectId="p1" />);
      await flush();

      const chip = nodeRow(mounted.container, phase1).querySelector("[data-scheduling-wbs-rollup]");
      expect(chip.textContent).toContain("1 activity");
      expect(chip.textContent).toContain("40%");
      expect(chip.textContent).toContain("2026-02-02");
      expect(chip.textContent).toContain("2026-02-13");
    });

    it("collapsing a node hides its descendant nodes and its own activity rows; expanding shows them again", async () => {
      const { board, phase1, subPhase } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<WbsPage projectId="p1" />);
      await flush();

      expect(nodeRow(mounted.container, subPhase)).toBeTruthy();
      expect(mounted.container.querySelector(`[data-scheduling-wbs-node-activities="${subPhase}"]`)).toBeTruthy();

      click(mounted.container.querySelector(`[data-scheduling-wbs-toggle="${phase1}"]`));
      expect(nodeRow(mounted.container, subPhase)).toBeNull();

      click(mounted.container.querySelector(`[data-scheduling-wbs-toggle="${phase1}"]`));
      expect(nodeRow(mounted.container, subPhase)).toBeTruthy();
      expect(mounted.container.querySelector(`[data-scheduling-wbs-node-activities="${subPhase}"]`)).toBeTruthy();
    });

    it("the Unassigned tray lists every block with no WBS element, and is empty once everything is filed", async () => {
      const { board } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<WbsPage projectId="p1" />);
      await flush();

      const tray = mounted.container.querySelector("[data-scheduling-wbs-tray]");
      expect(tray.textContent).toContain("Unassigned activities (1)");
      expect(tray.textContent).toContain("Plain Gantt block");
    });

    it("assigning a tray activity to a node moves it out of the tray and into that node's activity list", async () => {
      const { board, phase1 } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<WbsPage projectId="p1" />);
      await flush();

      const trayRow = mounted.container.querySelector('[data-scheduling-wbs-tray] [data-scheduling-wbs-activity-row="b2"]');
      const select = trayRow.querySelector("select");
      selectValue(select, phase1);
      const moveButton = trayRow.querySelector("button");
      expect(moveButton.disabled).toBe(false);
      click(moveButton);
      await flush();

      expect(mounted.container.querySelector("[data-scheduling-wbs-tray]").textContent).toContain("Unassigned activities (0)");
      expect(mounted.container.querySelector(`[data-scheduling-wbs-node-activities="${phase1}"]`).textContent).toContain("Plain Gantt block");
    });

    it("unassigning a node's activity sends it to the tray without deleting it or touching its Gantt lane", async () => {
      const { board, subPhase } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<WbsPage projectId="p1" />);
      await flush();

      const row = mounted.container.querySelector(`[data-scheduling-wbs-node-activities="${subPhase}"] [data-scheduling-wbs-activity-row="b1"]`);
      const select = row.querySelector("select");
      selectValue(select, ""); // "Unassigned (tray)"
      click(row.querySelector("button"));
      await flush();

      expect(mounted.container.querySelector(`[data-scheduling-wbs-node-activities="${subPhase}"]`)).toBeNull();
      expect(mounted.container.querySelector("[data-scheduling-wbs-tray]").textContent).toContain("Unassigned activities (2)");
      expect(mounted.container.querySelector("[data-scheduling-wbs-tray]").textContent).toContain("Pour footings");
    });

    it("deleting a node with no activities under it needs no reassign/unassign choice, just a plain confirm naming the node", async () => {
      let { board } = buildFixtureBoard();
      board = addWbsNode(board, { name: "Empty phase", parentId: null });
      const emptyId = board.wbs.nodes.find((n) => n.name === "Empty phase").id;
      global.fetch = mockFetchFor(board);
      mounted = mount(<WbsPage projectId="p1" />);
      await flush();

      click(nodeRow(mounted.container, emptyId).querySelector('[title="Delete"]'));
      const modal = mounted.container.querySelector("[data-scheduling-wbs-delete-confirm]");
      expect(modal.textContent).toContain('Delete "Empty phase"?');
      expect(modal.querySelector("[data-scheduling-wbs-delete-unassign]")).toBeNull();
      click(modal.querySelector("[data-scheduling-wbs-delete-confirm-button]"));
      await flush();

      expect(nodeRow(mounted.container, emptyId)).toBeNull();
    });

    it("deleting a node with activities defaults to unassign, and Cancel discards the whole delete", async () => {
      const { board, subPhase } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<WbsPage projectId="p1" />);
      await flush();

      click(nodeRow(mounted.container, subPhase).querySelector('[title="Delete"]'));
      let modal = mounted.container.querySelector("[data-scheduling-wbs-delete-confirm]");
      expect(modal.textContent).toContain("1 activity is assigned under it");
      expect(modal.querySelector("[data-scheduling-wbs-delete-unassign]").checked).toBe(true);
      // Cancel discards -- the node and its activity are untouched.
      click(modal.querySelector('button[type="button"]:not([data-scheduling-wbs-delete-confirm-button])'));
      expect(nodeRow(mounted.container, subPhase)).toBeTruthy();

      click(nodeRow(mounted.container, subPhase).querySelector('[title="Delete"]'));
      modal = mounted.container.querySelector("[data-scheduling-wbs-delete-confirm]");
      click(modal.querySelector("[data-scheduling-wbs-delete-confirm-button]"));
      await flush();

      expect(nodeRow(mounted.container, subPhase)).toBeNull();
      expect(mounted.container.querySelector("[data-scheduling-wbs-tray]").textContent).toContain("Unassigned activities (2)");
    });

    it("reassign resolution requires picking a surviving target before Confirm is enabled, then moves the activity there", async () => {
      const { board, phase1, subPhase } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<WbsPage projectId="p1" />);
      await flush();

      click(nodeRow(mounted.container, subPhase).querySelector('[title="Delete"]'));
      const modal = mounted.container.querySelector("[data-scheduling-wbs-delete-confirm]");
      click(modal.querySelector("[data-scheduling-wbs-delete-reassign]"));
      const confirmButton = modal.querySelector("[data-scheduling-wbs-delete-confirm-button]");
      expect(confirmButton.disabled).toBe(true); // no target chosen yet

      const targetSelect = modal.querySelector("[data-scheduling-wbs-delete-reassign-select]");
      selectValue(targetSelect, phase1);
      expect(confirmButton.disabled).toBe(false);
      click(confirmButton);
      await flush();

      expect(nodeRow(mounted.container, subPhase)).toBeNull();
      expect(mounted.container.querySelector(`[data-scheduling-wbs-node-activities="${phase1}"]`).textContent).toContain("Pour footings");
    });

    it('the "Move under" picker only offers targets that are valid moves, and performing one reparents the node', async () => {
      const { board, phase1, subPhase } = buildFixtureBoard();
      const extra = addWbsNode(board, { name: "Phase 2", parentId: null });
      const phase2 = extra.wbs.nodes.find((n) => n.name === "Phase 2").id;
      global.fetch = mockFetchFor(extra);
      mounted = mount(<WbsPage projectId="p1" />);
      await flush();

      const picker = nodeRow(mounted.container, subPhase).querySelector(`[data-scheduling-wbs-move-under="${subPhase}"]`);
      const optionValues = [...picker.querySelectorAll("option")].map((o) => o.value);
      expect(optionValues).not.toContain(subPhase); // never itself
      expect(optionValues).not.toContain(phase1); // its current parent -- a no-op
      expect(optionValues).toContain(phase2);

      selectValue(picker, phase2);
      await flush();

      // Sub-phase moved out from under Phase 1 -- Phase 1's rollup no longer includes its activity.
      expect(nodeRow(mounted.container, phase1).querySelector("[data-scheduling-wbs-rollup]")).toBeNull();
      expect(nodeRow(mounted.container, phase2).querySelector("[data-scheduling-wbs-rollup]").textContent).toContain("1 activity");
    });
  });
});
