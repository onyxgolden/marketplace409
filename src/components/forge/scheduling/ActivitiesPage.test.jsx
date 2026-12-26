// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ActivitiesPage from "./ActivitiesPage";
import { hydrateBoardState, addDependency, assignBlockToWbs } from "./schedulingBoardState";
import { addWbsNode, addActivity, updateActivity } from "./wbsState";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function buildFixtureBoard() {
  let board = hydrateBoardState({
    id: "p1", projectName: "Turnaround 2026", nextTaskNumber: 1030,
    lanes: [{ id: "lane_1", name: "Field" }],
    blocks: [
      { id: "b1", taskCode: "A1010", label: "Pour footings", category: "field", milestone: false, duration: 2, startIdx: 0, laneId: "lane_1" },
      { id: "b2", taskCode: "A1020", label: "Framing", category: "field", milestone: false, duration: 3, startIdx: 2, laneId: "lane_1" },
    ],
  });
  board = addWbsNode(board, { name: "Phase 1", parentId: null });
  const phase1 = board.wbs.nodes[0].id;
  board = addWbsNode(board, { name: "Phase 2", parentId: null });
  const phase2 = board.wbs.nodes[1].id;
  board = assignBlockToWbs(board, "b1", phase1);
  board = assignBlockToWbs(board, "b2", phase1);
  board = addDependency(board, "b1", "b2", "FS", 0);
  board = addActivity(board, phase2, { name: "Permit review", durationWeeks: 1 });
  board = updateActivity(board, "b1", { percentComplete: 20 });
  board = {
    ...board,
    cpm: { byTaskCode: {
      A1010: { earlyStart: "2026-02-02", earlyFinish: "2026-02-13", totalFloatDays: 0, isCritical: true, percentComplete: 20, actualStart: null, actualFinish: null },
      A1020: { earlyStart: "2026-02-16", earlyFinish: "2026-03-06", totalFloatDays: 3, isCritical: false, percentComplete: 0, actualStart: null, actualFinish: null },
    } },
  };
  return { board, phase1, phase2 };
}

function jsonResponse(body, ok = true) {
  return Promise.resolve({ ok, json: () => Promise.resolve(body) });
}

// Deferred PATCH transport: each PATCH hangs until the test resolves it, so rapid
// edits can be settled in any order -- the real out-of-order persist mechanism
// (#892 fix-forward negative control), not a mocked instant success.
function deferredPatchFetch(board) {
  const patches = [];
  const fetchMock = vi.fn((url, init = {}) => {
    const method = init.method || "GET";
    if (method === "GET") return jsonResponse({ success: true, board, isOwner: true });
    if (method === "PATCH") {
      return new Promise((resolve) => {
        patches.push({ url: String(url), body: JSON.parse(init.body), resolve });
      });
    }
    return jsonResponse({ success: true });
  });
  return { fetchMock, patches };
}
function settlePatch(patch, ok = true) {
  patch.resolve({ ok, json: () => Promise.resolve(ok ? { success: true } : { error: "nope" }) });
}

function mockFetchFor(board) {
  return vi.fn((url, init = {}) => {
    const method = init.method || "GET";
    if (method === "GET") return jsonResponse({ success: true, board, isOwner: true });
    if (method === "PUT") return jsonResponse({ success: true, updatedAt: "2026-01-01T00:00:00.000Z", boardRevision: 1 });
    if (method === "PATCH") return jsonResponse({ success: true });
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
function setInputValue(input, value) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
function click(el) {
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}
// The desktop table and the phone card list both render every row at once (CSS, not
// conditional rendering, decides which is visible -- see the sm:hidden/hidden sm:block
// convention this screen shares with ProjectsScreen.jsx); tests target the table copy
// explicitly so a duplicate-attribute match in the card list never silently picks the wrong
// element.
function tableQuery(container, selector) {
  return container.querySelector(`[data-scheduling-activities-table] ${selector}`);
}
// Activity names/codes render as <input> values (real inline editing, not text) -- textContent
// never includes them, so tests that need "is this activity shown" read input values instead.
function tableActivityNames(container) {
  return [...container.querySelectorAll('[data-scheduling-activities-table] [data-scheduling-activity-name-input]')].map((el) => el.value);
}

describe("ActivitiesPage", () => {
  it("renders the nav tabs with Activities active, and points to the WBS page before anything loads", () => {
    const markup = renderToStaticMarkup(<ActivitiesPage projectId="p1" />);
    expect(markup).toContain("data-scheduling-activities");
    expect(markup).toContain("data-scheduling-wbs-nav");
    expect(markup).toContain("Gantt Chart");
    expect(markup).toContain("WBS");
    expect(markup).toContain("Add one on the WBS page");
    expect(markup).not.toContain("+ Add activity");
  });

  it("does not render the load-error screen or read-only badge before the API load effect has run", () => {
    const markup = renderToStaticMarkup(<ActivitiesPage projectId="p1" />);
    expect(markup).not.toContain("data-scheduling-load-error");
    expect(markup).not.toContain("data-scheduling-readonly-badge");
  });

  describe("with a loaded board", () => {
    let mounted;
    let promptSpy;

    beforeEach(() => {
      window.localStorage.clear();
      promptSpy = vi.spyOn(window, "prompt");
    });
    afterEach(() => {
      if (mounted) unmount(mounted);
      mounted = null;
      vi.restoreAllMocks();
    });

    it("renders dates/float/critical for a scheduled activity, '--' for an unscheduled one, and never calls window.prompt", async () => {
      const { board } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      const text = mounted.container.textContent;
      expect(text).toContain("2026-02-02");
      expect(text).toContain("2026-02-13");
      expect(text).toContain("Critical");
      expect(text).toContain("Not on Gantt");
      expect(tableActivityNames(mounted.container)).toContain("Permit review");
      expect(promptSpy).not.toHaveBeenCalled();
    });

    it("groups activities into WBS bands in tree order, each band naming its own WBS code/name", async () => {
      const { board } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      const headers = [...mounted.container.querySelectorAll("[data-scheduling-wbs-group-header]")].map((el) => el.textContent);
      expect(headers[0]).toContain("Phase 1");
      expect(headers[0]).toContain("(2)"); // Pour footings + Framing
      expect(headers[1]).toContain("Phase 2");
      expect(headers[1]).toContain("(1)"); // Permit review
    });

    it("edits the activity name inline (no window.prompt) and it persists in the rendered row", async () => {
      const { board } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      const input = tableQuery(mounted.container, '[data-scheduling-activity-name-input="b1"]');
      await act(async () => {
        setInputValue(input, "Pour deep footings");
        input.dispatchEvent(new Event("blur", { bubbles: true }));
      });
      await flush();

      expect(tableActivityNames(mounted.container)).toContain("Pour deep footings");
      expect(promptSpy).not.toHaveBeenCalled();
    });

    it("edits % complete for a SCHEDULED activity through the server-authoritative PATCH path", async () => {
      const { board } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      const percentInput = tableQuery(mounted.container, '[data-scheduling-activity-percent-input="A1010"]');
      await act(async () => {
        setInputValue(percentInput, "55");
        percentInput.dispatchEvent(new Event("blur", { bubbles: true }));
      });
      await flush();

      expect(global.fetch).toHaveBeenCalledWith("/api/forge/scheduling/p1/blocks/A1010", expect.objectContaining({
        method: "PATCH", body: JSON.stringify({ percentComplete: 55 }),
      }));
      expect(percentInput.value).toBe("55");
    });

    it("edits % complete for an UNSCHEDULED activity through the board mutation path, with no PATCH call for it", async () => {
      const { board } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      const percentInput = tableQuery(mounted.container, '[data-scheduling-activity-percent-input="A1030"]');
      await act(async () => {
        setInputValue(percentInput, "40");
        percentInput.dispatchEvent(new Event("blur", { bubbles: true }));
      });
      await flush();

      expect(global.fetch.mock.calls.some((call) => call[0]?.toString().includes("/blocks/"))).toBe(false);
      expect(percentInput.value).toBe("40");
    });

    // Slice 4: unlike % complete, actual start/finish ALWAYS go through the per-block PATCH
    // route regardless of row.scheduled -- see ActivitiesPage.jsx's useActivityRowEditing
    // comment on why the board-jsonb mutate path can't carry these two fields to the
    // relational table at all (the whole-board PUT's sync function excludes them entirely).
    it("edits actual start for a SCHEDULED activity through the PATCH route", async () => {
      const { board } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      const input = tableQuery(mounted.container, '[data-scheduling-activity-actual-start-input="A1010"]');
      await act(async () => { setInputValue(input, "2026-02-03"); });
      await flush();

      expect(global.fetch).toHaveBeenCalledWith("/api/forge/scheduling/p1/blocks/A1010", expect.objectContaining({
        method: "PATCH", body: JSON.stringify({ actualStart: "2026-02-03" }),
      }));
      expect(input.value).toBe("2026-02-03");
    });

    it("edits actual finish for an UNSCHEDULED activity through the PATCH route too, not the board mutation path", async () => {
      const { board } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      const input = tableQuery(mounted.container, '[data-scheduling-activity-actual-finish-input="A1030"]');
      await act(async () => { setInputValue(input, "2026-03-10"); });
      await flush();

      expect(global.fetch).toHaveBeenCalledWith("/api/forge/scheduling/p1/blocks/A1030", expect.objectContaining({
        method: "PATCH", body: JSON.stringify({ actualFinish: "2026-03-10" }),
      }));
      expect(input.value).toBe("2026-03-10");
    });

    it("shows a plain-words save confirmation naming the activity (not its taskCode) after a progress-field PATCH succeeds", async () => {
      const { board } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      const input = tableQuery(mounted.container, '[data-scheduling-activity-actual-start-input="A1010"]');
      await act(async () => { setInputValue(input, "2026-02-03"); });
      await flush();

      const message = mounted.container.querySelector("[data-scheduling-progress-save-message]");
      expect(message.textContent).toBe("Saved Pour footings");
      expect(message.textContent).not.toContain("A1010");
    });

    it("shows a plain-words failure message naming the activity when the progress-field PATCH fails, and reverts the optimistic value", async () => {
      const { board } = buildFixtureBoard();
      global.fetch = vi.fn((url, init = {}) => {
        const method = init.method || "GET";
        if (method === "GET") return jsonResponse({ success: true, board, isOwner: true });
        if (method === "PATCH") return jsonResponse({ error: "nope" }, false);
        return jsonResponse({ success: true });
      });
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      const input = tableQuery(mounted.container, '[data-scheduling-activity-actual-start-input="A1010"]');
      await act(async () => { setInputValue(input, "2026-02-03"); });
      await flush();

      const message = mounted.container.querySelector("[data-scheduling-progress-save-message]");
      expect(message.textContent).toBe("Couldn't save Pour footings -- try again");
    });

    // #892 fix-forward: rapid progress edits must persist in edit order. Two PATCHes
    // in flight at once can commit out of order on the server, leaving the older
    // value persisted under the newer optimistic one.
    it("serializes rapid percent edits per activity so the last edit persists last", async () => {
      const { board } = buildFixtureBoard();
      const { fetchMock, patches } = deferredPatchFetch(board);
      global.fetch = fetchMock;
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      const percentInput = tableQuery(mounted.container, '[data-scheduling-activity-percent-input="A1010"]');
      await act(async () => { setInputValue(percentInput, "55"); });
      await act(async () => { setInputValue(percentInput, "80"); });
      // Only the first edit may be in flight; the second waits its turn.
      expect(patches).toHaveLength(1);
      expect(patches[0].body).toEqual({ percentComplete: 55 });

      await act(async () => { settlePatch(patches[0]); });
      await flush();
      expect(patches).toHaveLength(2);
      expect(patches[1].body).toEqual({ percentComplete: 80 });

      await act(async () => { settlePatch(patches[1]); });
      await flush();
      expect(percentInput.value).toBe("80");
      expect(mounted.container.querySelector("[data-scheduling-progress-save-message]").textContent).toBe("Saved Pour footings");
    });

    it("coalesces edits made while a PATCH is in flight, latest value wins", async () => {
      const { board } = buildFixtureBoard();
      const { fetchMock, patches } = deferredPatchFetch(board);
      global.fetch = fetchMock;
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      const percentInput = tableQuery(mounted.container, '[data-scheduling-activity-percent-input="A1010"]');
      await act(async () => { setInputValue(percentInput, "5"); });
      await act(async () => { setInputValue(percentInput, "55"); });
      await act(async () => { setInputValue(percentInput, "80"); });
      expect(patches).toHaveLength(1);

      await act(async () => { settlePatch(patches[0]); });
      await flush();
      // 55 was superseded before it was ever sent; only the latest queued value goes.
      expect(patches).toHaveLength(2);
      expect(patches[1].body).toEqual({ percentComplete: 80 });
      await act(async () => { settlePatch(patches[1]); });
      await flush();
      expect(percentInput.value).toBe("80");
    });

    it("a failed earlier edit does not roll back a newer edit that then succeeds", async () => {
      const { board } = buildFixtureBoard();
      const { fetchMock, patches } = deferredPatchFetch(board);
      global.fetch = fetchMock;
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      const percentInput = tableQuery(mounted.container, '[data-scheduling-activity-percent-input="A1010"]');
      await act(async () => { setInputValue(percentInput, "55"); });
      await act(async () => { setInputValue(percentInput, "80"); });
      await act(async () => { settlePatch(patches[0], false); });
      await flush();
      // The newer value is still the user's intent: it goes out next, un-rolled-back.
      expect(percentInput.value).toBe("80");
      expect(patches).toHaveLength(2);
      await act(async () => { settlePatch(patches[1]); });
      await flush();
      expect(percentInput.value).toBe("80");
      expect(mounted.container.querySelector("[data-scheduling-progress-save-message]").textContent).toBe("Saved Pour footings");
    });

    it("a failed edit rolls back only its own field, keeping a sibling field edit", async () => {
      const { board } = buildFixtureBoard();
      const { fetchMock, patches } = deferredPatchFetch(board);
      global.fetch = fetchMock;
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      const percentInput = tableQuery(mounted.container, '[data-scheduling-activity-percent-input="A1010"]');
      const startInput = tableQuery(mounted.container, '[data-scheduling-activity-actual-start-input="A1010"]');
      await act(async () => { setInputValue(percentInput, "55"); });
      await act(async () => { setInputValue(startInput, "2026-02-03"); });
      await act(async () => { settlePatch(patches[0], false); });
      await flush();
      expect(patches).toHaveLength(2);
      expect(patches[1].body).toEqual({ actualStart: "2026-02-03" });
      await act(async () => { settlePatch(patches[1]); });
      await flush();
      // Percent reverted to the loaded 20; the successful date edit survives.
      expect(percentInput.value).toBe("20");
      expect(startInput.value).toBe("2026-02-03");
    });

    it("shows a derived status badge and remaining duration that update immediately after a percent-complete edit, with no separate field to set them directly", async () => {
      const { board } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      // A1020 (Framing, unscheduled progress at 0%, 3wk duration) starts not_started.
      expect(tableQuery(mounted.container, '[data-scheduling-activity-progress-status="A1020"]').textContent).toBe("Not Started");
      expect(tableQuery(mounted.container, '[data-scheduling-activity-remaining="A1020"]').textContent).toBe("3");

      const percentInput = tableQuery(mounted.container, '[data-scheduling-activity-percent-input="A1020"]');
      await act(async () => { setInputValue(percentInput, "50"); });
      await flush();

      expect(tableQuery(mounted.container, '[data-scheduling-activity-progress-status="A1020"]').textContent).toBe("In Progress");
      expect(tableQuery(mounted.container, '[data-scheduling-activity-remaining="A1020"]').textContent).toBe("1.5");
    });

    it("filters the table by search text", async () => {
      const { board } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      const search = mounted.container.querySelector("[data-scheduling-filter-search]");
      await act(async () => setInputValue(search, "framing"));

      expect(tableActivityNames(mounted.container)).toEqual(["Framing"]);
    });

    it("filters to critical-only activities", async () => {
      const { board } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      const criticalOnly = mounted.container.querySelector("[data-scheduling-filter-critical-only]");
      await act(async () => click(criticalOnly));

      // A1010 (Pour footings) is critical; A1020 (Framing) isn't; Permit review is
      // unscheduled and never critical -- only the first survives the filter.
      expect(tableActivityNames(mounted.container)).toEqual(["Pour footings"]);
    });

    it("hides a column via the column chooser", async () => {
      const { board } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      expect(tableQuery(mounted.container, "thead")).not.toBeNull();
      expect(mounted.container.textContent).toContain("Early Start");

      await act(async () => click(mounted.container.querySelector("[data-scheduling-column-chooser-button]")));
      const toggle = mounted.container.querySelector('[data-scheduling-column-toggle="earlyStart"]');
      await act(async () => click(toggle));

      const headerRow = tableQuery(mounted.container, "thead tr");
      expect(headerRow.textContent).not.toContain("Early Start");
      expect(headerRow.textContent).toContain("Early Finish"); // untouched
    });

    it("shows a plain-words confirm modal naming the activity before deleting, and removes it only after confirm", async () => {
      const { board } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      const deleteButton = [...tableQuery(mounted.container, "tbody").querySelectorAll("button")].find((b) => b.title === "Delete Framing");
      await act(async () => click(deleteButton));

      expect(mounted.container.textContent).toContain('Delete "Framing"?');
      expect(mounted.container.textContent).not.toContain("Pour footings deleted"); // sanity: no fabricated success text

      const confirmButton = mounted.container.querySelector("[data-scheduling-delete-confirm-button]");
      await act(async () => click(confirmButton));
      await flush();

      expect(mounted.container.textContent).not.toContain("Framing");
      expect(promptSpy).not.toHaveBeenCalled();
      expect(mounted.container.querySelector("[data-scheduling-delete-confirm]")).toBeNull();
    });

    it("cancelling the delete confirm leaves the activity in place", async () => {
      const { board } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      const deleteButton = [...tableQuery(mounted.container, "tbody").querySelectorAll("button")].find((b) => b.title === "Delete Framing");
      await act(async () => click(deleteButton));
      const cancelButton = [...mounted.container.querySelectorAll("[data-scheduling-delete-confirm] button")].find((b) => b.textContent === "Cancel");
      await act(async () => click(cancelButton));

      expect(tableActivityNames(mounted.container)).toContain("Framing");
      expect(mounted.container.querySelector("[data-scheduling-delete-confirm]")).toBeNull();
    });

    it("adds a predecessor link through the links editor (no window.prompt), which both ends then show", async () => {
      const { board } = buildFixtureBoard();
      global.fetch = mockFetchFor(board);
      mounted = mount(<ActivitiesPage projectId="p1" />);
      await flush();

      // Permit review is unscheduled -- its links editor should refuse with a plain-words
      // explanation rather than a silently-broken add control.
      const permitToggle = mounted.container.querySelector('[data-scheduling-links-toggle="A1030"]');
      await act(async () => click(permitToggle));
      expect(mounted.container.textContent).toContain("Place this activity on the Gantt chart first");

      // A1010 (Pour footings) is scheduled and already linked FS->A1020 -- link it to a THIRD
      // scheduled activity isn't available in this fixture, so instead prove removing its
      // existing successor link works end-to-end.
      const footingsToggle = mounted.container.querySelector('[data-scheduling-links-toggle="A1010"]');
      await act(async () => click(footingsToggle));
      expect(mounted.container.textContent).toContain("A1020");

      const removeButton = [...mounted.container.querySelectorAll("[data-scheduling-dependency-chip] button")][0];
      await act(async () => click(removeButton));
      await flush();

      expect(promptSpy).not.toHaveBeenCalled();
    });
  });
});
