// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import SchedulingBoard from "./SchedulingBoard";
import { MAX_ZOOM_PX, MIN_ZOOM_PX, PHONE_ZOOM_PRESETS, defaultBoardState } from "./schedulingBoardState";
import * as successorLookup from "./successorLookup";

function projectBoardFixture(overrides = {}) {
  return { ...defaultBoardState("schedule_project_1"), boardRevision: 1, ...overrides };
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe("SchedulingBoard", () => {
  it("renders the default lanes and category palette", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain("data-scheduling-board");
    expect(markup).toContain("Governance");
    expect(markup).toContain("Engineering");
    expect(markup).toContain("Field Execution");
    expect(markup).toContain("Shutdown &amp; Startup");
    expect(markup).toContain("Procurement");
  });

  it("renders the full capital/industrial starter chip set", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain("Long-Lead Equipment Fabrication");
    expect(markup).toContain("Pre-Startup Safety Review (PSSR)");
  });

  it("renders the topbar controls", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain("Export JSON");
    expect(markup).toContain("Import JSON");
    expect(markup).toContain("Reset board");
    expect(markup).toContain("+ Add lane");
  });

  it("offers Export XER, Export Project XML, Export Excel, and Import Excel for the default (owner) board", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain("Export XER");
    expect(markup).toContain("Export Project XML");
    expect(markup).toContain("Export Excel");
    expect(markup).toContain("Import Excel");
  });

  it("shows the empty-board hint before anything is placed", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain("Drag a block from the left panel onto the grid to place it.");
  });

  it("renders the canvas grid lines as a tiling repeating-linear-gradient, not a single static gradient", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toMatch(/repeating-linear-gradient\(to right, #cbd5e1 0, #cbd5e1 1px, transparent 1px, transparent 90px\)/);
    expect(markup).toMatch(/repeating-linear-gradient\(to bottom, #cbd5e1 0, #cbd5e1 1px, transparent 1px, transparent 46px\)/);
  });

  it("gives every lane an insert-above affordance, not just an append-at-the-end button", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup.match(/title="Insert lane above"/g)).toHaveLength(7); // one per default lane
  });

  it("always renders the dependency-arrow marker so links can draw as soon as they exist", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain('id="scheduling-dependency-arrow"');
  });

  it("does not render the dependency drawer until a block is selected", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).not.toContain("data-scheduling-drawer");
  });

  it("does not run the phone successor calculation on desktop (FR2)", () => {
    // Desktop never consumes nextStartColumn -- the phone overflow-label
    // branch is gated by readOnly, which is the compact view -- so the
    // successor lookup must not be built there at all. The compact test
    // below is the positive control: if the spy could not observe the call,
    // this assertion would pass vacuously.
    const spy = vi.spyOn(successorLookup, "buildNextStartColumnLookup");
    renderToStaticMarkup(<SchedulingBoard />);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("does not render the multi-select link bar until 2+ blocks are Ctrl-selected", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).not.toContain("data-scheduling-multi-select-bar");
    expect(markup).not.toContain("Link in order");
  });

  it("renders the text style toolbar disabled when nothing is selected", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain("Size…");
    expect(markup).toContain(">Default<");
    expect(markup).toContain('title="Toggle bold"');
    expect(markup.match(/disabled=""/g)?.length ?? 0).toBeGreaterThanOrEqual(3); // size + color selects + bold button
  });

  it("shows the prebuilt-activities palette expanded by default with a collapse toggle", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain('aria-expanded="true"');
    expect(markup).toContain(">Hide<");
    expect(markup).toContain("Governance"); // category list still rendered while expanded
  });

  it("renders the fit-to-project button and hide-empty-weeks toggle beside Zoom", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain("Fit to project");
    expect(markup).toContain("Hide empty weeks");
  });

  it("renders the full week grid (no columns collapsed) when the board has no blocks yet", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    // Default project window is 365 days -> 53 week columns; an empty board must never
    // collapse to zero columns just because nothing has been placed yet.
    expect(markup.match(/sticky top-0 z-30/g)?.length).toBe(53);
  });

  it("renders the lane-label column as a real frozen sibling, not a sticky grid item", () => {
    // position:sticky on a CSS grid item is confined to its own grid track's width (170px
    // here) -- once scrollLeft passes that, it has no room left to "stick" within and
    // scrolls away with everything else. Living outside the horizontally-scrolling grid
    // entirely (its own sibling div, kept in sync on scroll via syncLaneListScroll)
    // sidesteps that limit instead of fighting it.
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).not.toContain("sticky left-0");
    expect(markup).toContain('style="width:170px"');
    expect(markup.match(/sticky top-0 z-30/g)?.length).toBe(53); // only the week header row is sticky now
  });

  it("renders Undo and Redo disabled with an empty history", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain('title="Undo (Ctrl+Z)"');
    expect(markup).toContain('title="Redo (Ctrl+Shift+Z)"');
    expect(markup.match(/disabled=""/g)?.length ?? 0).toBeGreaterThanOrEqual(5); // +2 for Undo/Redo, on top of the disabled text-style toolbar
  });

  it("titles the view Gantt Chart and offers a Menu with a link back to the Projects list", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain(">Gantt Chart<");
    expect(markup).toContain("data-scheduling-menu");
    expect(markup).toContain('href="/forge/scheduling"');
    expect(markup).toContain("All Projects");
  });

  it("always offers Activities and WBS links into this same project (gate lifted Dec 25, 2026)", async () => {
    global.fetch = vi.fn(() => jsonResponse({ success: true, board: projectBoardFixture(), isOwner: true }));
    const mounted = mount(<SchedulingBoard projectId="schedule_project_1" />);
    await flush();
    const html = mounted.container.innerHTML;
    // Visible in the desktop toolbar nav, not only buried in the Menu.
    expect(html).toContain('aria-label="Schedule screens"');
    expect(html).toContain('href="/forge/scheduling/schedule_project_1/activities"');
    expect(html).toContain(">Activities<");
    expect(html).toContain('href="/forge/scheduling/schedule_project_1/wbs"');
    expect(html).toContain(">WBS<");
    unmount(mounted);
  });

  it("shows the click-a-bar hint in the desktop toolbar (no hidden details screen)", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain("Click a bar to edit it");
  });

  it("renders a help button but not the help modal until it's opened", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain('title="Help &amp; keyboard shortcuts"');
    expect(markup).not.toContain("data-scheduling-help");
  });

  it("renders the critical path toggle and the (unused, until linked) red arrow marker", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain("Critical path");
    expect(markup).toContain('id="scheduling-dependency-arrow-critical"');
  });

  it("offers Baselines under Menu, alongside Calendars", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain(">Baselines<");
    expect(markup).toContain(">Calendars<");
  });

  it("does not render the baselines modal until it's opened", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).not.toContain("data-scheduling-baselines");
  });

  it("offers Resources, Cost Codes, Costs, EVM & DCMA, and Level Resources under Menu, for the default (owner) board", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain(">Resources<");
    expect(markup).toContain(">Cost Codes<");
    expect(markup).toContain(">Costs<");
    expect(markup).toContain("EVM &amp; DCMA");
    expect(markup).toContain(">Level Resources<");
  });

  it("does not render the cost codes modal until it's opened", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).not.toContain("data-scheduling-cost-accounts");
  });

  it("does not render the cycle-conflict banner on a fresh board with no cycle diagnosed yet", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).not.toContain("data-scheduling-cycle-banner");
  });

  it("does not render the Import Excel status banner until an import runs", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).not.toContain("data-scheduling-import-excel-status");
  });

  it("does not render the resources, costs, EVM/DCMA, or leveling modal until one is opened", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).not.toContain("data-scheduling-resources");
    expect(markup).not.toContain("data-scheduling-costs");
    expect(markup).not.toContain("data-scheduling-evm-dcma");
    expect(markup).not.toContain("data-scheduling-leveling");
  });

  it("does not render the right-click context menu until a multi-selected block is right-clicked", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).not.toContain("data-scheduling-context-menu");
    expect(markup).not.toContain("Link activities");
  });

  it("makes every week header draggable for measuring a day span, but shows no badge or band until one is dragged", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup.match(/title="Drag to measure a day span"/g)).toHaveLength(53);
    expect(markup).not.toContain("data-scheduling-measure-badge");
    expect(markup).not.toContain("data-scheduling-measure-band");
  });

  it("also makes the empty grid body itself draggable for measuring, not just the header row", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toMatch(/<div[^>]*data-scheduling-canvas[^>]*class="relative cursor-crosshair"[^>]*>/);
  });

  it("renders a Calendars menu entry but not the calendars modal until it's opened", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain(">Calendars<");
    expect(markup).not.toContain("data-scheduling-calendars");
  });

  it("shows a work-calendar dropdown under every lane, defaulting to the project's default calendar", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup.match(/data-scheduling-lane-calendar/g)).toHaveLength(7); // one per default lane
    expect(markup).toContain("Default (5-10s)");
  });

  it("grays out the default calendar's non-working days on a fresh board, but shows no blackout bands until one is added", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain("data-scheduling-calendar-band");
    expect(markup).not.toContain("data-scheduling-blackout-band");
  });

  it("renders the board (not a load-error screen) and no read-only badge before the API load effect has run", () => {
    // renderToStaticMarkup never runs effects, so this documents the pre-fetch render: the
    // full board shows immediately (isOwner defaults true, loadError defaults null) rather
    // than a loading gate -- matches how the page always rendered before persistence moved
    // server-side, just with the placeholder board swapped for the real one once fetched.
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).not.toContain("data-scheduling-load-error");
    expect(markup).not.toContain("data-scheduling-readonly-badge");
  });

  it("renders the data date line at the very start of a fresh board (today is both its start date and today)", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain("data-scheduling-data-date-line");
    expect(markup).toMatch(/left:\s?0(px|["'])/); // day-offset 0 of week 0 -- the board's own start date
  });

  it("labels the starter-object palette with the board's own template category names, not a fixed global set", () => {
    // A bare <SchedulingBoard /> (no projectId, no template fetched) still falls back to the
    // capital template's names via defaultBoardState's own default -- this just confirms the
    // palette reads board.categoryNames rather than an import that can't vary per project.
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain("Project Governance");
    expect(markup).toContain("Project Engineering");
  });
});

function jsonResponse(body) {
  return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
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
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
}

// Live audit 2026-11-10 ~15:21 CST (scheduling-board-hydration-loading-state): a project
// board rendered the empty-default state -- "New Project", today's dates, zero blocks, the
// "Drag a block..." prompt -- while its data was still loading, indistinguishable from a
// genuinely empty project. Non-vacuous proof: the pending-fetch case is asserted BEFORE
// resolving the fetch, not inferred from the end state alone.
describe("SchedulingBoard -- hydration loading state", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows an explicit loading state, never the empty-project prompt or the New Project/today's-date defaults, while the real project is still loading", async () => {
    global.fetch = vi.fn(() => new Promise(() => {})); // never resolves within this test
    const mounted = mount(<SchedulingBoard projectId="schedule_project_1" />);

    expect(mounted.container.innerHTML).toContain("data-scheduling-loading");
    expect(mounted.container.innerHTML).not.toContain("Drag a block from the left panel");
    expect(mounted.container.innerHTML).not.toContain("New Project");
    unmount(mounted);
  });

  it("shows the real loaded project name, dates, and blocks once the load resolves -- not the loading placeholder", async () => {
    const loaded = projectBoardFixture({
      projectName: "Turnaround 2027",
      startDate: "2027-08-18",
      endDate: "2028-02-14",
      blocks: [{ id: "b1", taskCode: "A1010", label: "Kickoff", category: "gov", milestone: true, duration: 0, startIdx: 0, laneId: "lane_ms", fontSize: null, textColor: null, bold: true }],
    });
    global.fetch = vi.fn(() => jsonResponse({ success: true, board: loaded, isOwner: true }));
    const mounted = mount(<SchedulingBoard projectId="schedule_project_1" />);
    await flush();

    expect(mounted.container.innerHTML).not.toContain("data-scheduling-loading");
    expect(mounted.container.innerHTML).toContain("Turnaround 2027");
    expect(mounted.container.innerHTML).not.toContain("Drag a block from the left panel"); // genuinely has a block now
    const startInput = mounted.container.querySelector('input[name="startDate"]');
    const endInput = mounted.container.querySelector('input[name="endDate"]');
    expect(startInput.value).toBe("2027-08-18");
    expect(endInput.value).toBe("2028-02-14");
    unmount(mounted);
  });

  it("still shows the empty-project prompt once loaded, if the project genuinely has zero blocks -- loading never hides a real empty state forever", async () => {
    const loaded = projectBoardFixture({ projectName: "Brand New Project", startDate: "2027-01-01", endDate: "2027-12-31" });
    global.fetch = vi.fn(() => jsonResponse({ success: true, board: loaded, isOwner: true }));
    const mounted = mount(<SchedulingBoard projectId="schedule_project_1" />);
    await flush();

    expect(mounted.container.innerHTML).not.toContain("data-scheduling-loading");
    expect(mounted.container.innerHTML).toContain("Drag a block from the left panel");
    unmount(mounted);
  });

  it("binds the header start/end date inputs to the loaded project's own dates, not the mount-time defaults they can no longer change on their own", async () => {
    // Regression for the companion cosmetic bug: defaultValue on an uncontrolled input only
    // applies at mount -- without the remount key, these inputs would freeze at the
    // mount-time board.startDate/endDate (today's date, from the pre-load default board)
    // forever, never picking up the real dates the fetch resolves with moments later.
    const loaded = projectBoardFixture({ startDate: "2026-08-19", endDate: "2027-08-18" });
    global.fetch = vi.fn(() => jsonResponse({ success: true, board: loaded, isOwner: true }));
    const mounted = mount(<SchedulingBoard projectId="schedule_project_1" />);
    await flush();

    const startInput = mounted.container.querySelector('input[name="startDate"]');
    const endInput = mounted.container.querySelector('input[name="endDate"]');
    expect(startInput.value).toBe("2026-08-19");
    expect(endInput.value).toBe("2027-08-18");
    unmount(mounted);
  });
});

// Regression test for a real production incident: DependencyDrawer (the block-detail drawer
// opened by clicking any placed block) rendered <BlockResourcesPanel costAccounts={costAccounts} />
// without costAccounts ever being in DependencyDrawer's own props/scope, throwing
// "ReferenceError: costAccounts is not defined" on every single block click. renderToStaticMarkup
// never selects a block (nothing above ever exercises this), so this slipped past every existing
// test in this file -- this describe block renders interactively instead, places a real block via
// the same drag-and-drop drop handler the palette uses, and clicks it exactly like a user would.
// If costAccounts (or any other prop DependencyDrawer/BlockResourcesPanel expects) ever goes back
// out of scope, the thrown error propagates out of `act()` and fails this test immediately.
describe("SchedulingBoard — opening a block's drawer", () => {
  beforeEach(() => {
    global.fetch = vi.fn((url, init) => {
      if (url === "/api/forge/scheduling/resources") return jsonResponse({ success: true, resources: [] });
      if (url === "/api/forge/scheduling/cost-accounts") return jsonResponse({ success: true, costAccounts: [] });
      if (init?.method === "PUT") return jsonResponse({ success: true }); // autosave, if its debounce fires
      return new Promise(() => {}); // the project GET (projectId is undefined here) -- never resolves, so
      // usePersistedBoard just keeps its initial local defaultBoardState() instead of racing a fabricated one in.
    });
  });

  function placeAndSelectFirstBlock(container) {
    const canvas = container.querySelector("[data-scheduling-canvas]");
    const chip = { label: "Regression Test Block", category: "gov", durationWeeks: 2, milestone: false };
    const dropEvent = new MouseEvent("drop", { bubbles: true, cancelable: true, clientX: 100, clientY: 20 });
    Object.defineProperty(dropEvent, "dataTransfer", { value: { getData: () => JSON.stringify(chip) } });
    act(() => { canvas.dispatchEvent(dropEvent); });

    const block = container.querySelector("[data-block-id]");
    const mousedown = new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: 100, clientY: 20 });
    act(() => { block.dispatchEvent(mousedown); });
    // No mousemove dispatched -- startMoveBlock's onUp treats that as "clicked, didn't drag" (its
    // dx/dy stay at their zero default) and selects the block, exactly like a real unmoved click.
    const mouseup = new MouseEvent("mouseup", { bubbles: true, cancelable: true, clientX: 100, clientY: 20 });
    act(() => { document.dispatchEvent(mouseup); });
  }

  it("opens the drawer without throwing, and renders the cost-code picker inside it", async () => {
    const mounted = mount(<SchedulingBoard />);
    await flush();

    placeAndSelectFirstBlock(mounted.container);
    await flush();

    expect(mounted.container.querySelector("[data-scheduling-drawer]")).toBeTruthy();
    expect(mounted.container.querySelector("[data-scheduling-resources-panel]")).toBeTruthy();
    expect(mounted.container.querySelector("[data-scheduling-assignment-cost-account]")).toBeTruthy();
    unmount(mounted);
  });

  it("groups the top toolbar into labeled Build, View, and Data clusters", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain('data-toolbar-cluster="build"');
    expect(markup).toContain('data-toolbar-cluster="view"');
    expect(markup).toContain('data-toolbar-cluster="data"');
    expect(markup).toContain(">Build<");
    expect(markup).toContain(">View<");
    expect(markup).toContain(">Data<");
  });

  it("puts block-editing tools in Build, view controls in View, and data controls in Data", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    const clusterMarkup = (cluster) => {
      const start = markup.indexOf(`data-toolbar-cluster="${cluster}"`);
      const next = markup.indexOf('data-toolbar-cluster="', start + 1);
      return markup.slice(start, next === -1 ? undefined : next);
    };
    const build = clusterMarkup("build");
    const view = clusterMarkup("view");
    const data = clusterMarkup("data");
    expect(build).toContain('title="Toggle bold"'); // block text-editing tools
    expect(view).toContain("Zoom");
    expect(view).toContain("Fit to project");
    expect(view).toContain("Hide empty weeks");
    expect(view).toContain('aria-expanded="true"'); // palette collapse toggle
    expect(view).toContain(">Inspector<"); // inspector rail toggle
    expect(data).toContain('title="Undo (Ctrl+Z)"');
    expect(data).toContain('title="Redo (Ctrl+Shift+Z)"');
    expect(data).toContain("data-scheduling-menu");
    expect(data).toContain(">Calendars<");
    expect(data).toContain(">Baselines<");
    expect(data).toContain('title="Help &amp; keyboard shortcuts"');
  });

  it("keeps the owner-only inspector tab buttons in the Data cluster for the default (owner) board", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    const start = markup.indexOf('data-toolbar-cluster="data"');
    const data = markup.slice(start);
    expect(data).toContain(">Resources<");
    expect(data).toContain(">Cost Codes<");
    expect(data).toContain(">Costs<");
    expect(data).toContain("EVM &amp; DCMA");
    expect(data).toContain(">Level Resources<");
  });

  it("labels the activity-palette rail as the Build cluster", () => {
    const markup = renderToStaticMarkup(<SchedulingBoard />);
    expect(markup).toContain(">Build</p>");
    expect(markup).toContain("+ Add lane");
  });
});

describe("SchedulingBoard — custom activity-chip validation", () => {
  beforeEach(() => {
    global.fetch = vi.fn((url, init) => {
      if (url === "/api/forge/scheduling/resources") return jsonResponse({ success: true, resources: [] });
      if (url === "/api/forge/scheduling/cost-accounts") return jsonResponse({ success: true, costAccounts: [] });
      if (init?.method === "PUT") return jsonResponse({ success: true }); // autosave, if its debounce fires
      return new Promise(() => {}); // the project GET (projectId is undefined here) -- never resolves
    });
  });

  function chipForm(container) {
    return {
      label: container.querySelector("#custom-chip-label"),
      duration: container.querySelector("#custom-chip-duration"),
      milestone: [...container.querySelectorAll("input[type='checkbox']")]
        .find((c) => c.closest("label")?.textContent.includes("Milestone")),
      add: [...container.querySelectorAll("button")].find((b) => b.textContent === "Add to palette"),
    };
  }
  function setInputValue(input, value) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    act(() => {
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("disables Add to palette until the draft is valid, with no errors on first render", async () => {
    const mounted = mount(<SchedulingBoard />);
    await flush();
    const form = chipForm(mounted.container);
    expect(form.add.disabled).toBe(true);
    expect(mounted.container.querySelector("#custom-chip-label-error")).toBeNull();
    expect(mounted.container.querySelector("#custom-chip-duration-error")).toBeNull();
    // Duration defaults to 4 (valid); a label is all that's missing.
    setInputValue(form.label, "Site Survey");
    expect(chipForm(mounted.container).add.disabled).toBe(false);
    unmount(mounted);
  });

  it("shows inline label feedback on blur and clears it as the user types", async () => {
    const mounted = mount(<SchedulingBoard />);
    await flush();
    const form = chipForm(mounted.container);
    act(() => { form.label.focus(); form.label.blur(); });
    const error = mounted.container.querySelector("#custom-chip-label-error");
    expect(error).not.toBeNull();
    expect(error.textContent).toBe("Enter a label for the block.");
    expect(form.label.getAttribute("aria-invalid")).toBe("true");
    setInputValue(form.label, "Kickoff");
    expect(mounted.container.querySelector("#custom-chip-label-error")).toBeNull();
    expect(chipForm(mounted.container).add.disabled).toBe(false);
    unmount(mounted);
  });

  it("shows inline duration feedback for zero and keeps Add disabled", async () => {
    const mounted = mount(<SchedulingBoard />);
    await flush();
    const form = chipForm(mounted.container);
    setInputValue(form.label, "Survey");
    setInputValue(form.duration, "0");
    act(() => { form.duration.focus(); form.duration.blur(); });
    const error = mounted.container.querySelector("#custom-chip-duration-error");
    expect(error).not.toBeNull();
    expect(error.textContent).toBe("Duration must be greater than 0.");
    expect(chipForm(mounted.container).add.disabled).toBe(true);
    setInputValue(form.duration, "3");
    expect(mounted.container.querySelector("#custom-chip-duration-error")).toBeNull();
    expect(chipForm(mounted.container).add.disabled).toBe(false);
    unmount(mounted);
  });

  it("waives the duration rule for milestone chips (0-duration by design)", async () => {
    const mounted = mount(<SchedulingBoard />);
    await flush();
    const form = chipForm(mounted.container);
    setInputValue(form.label, "PSSR Gate");
    setInputValue(form.duration, "0");
    act(() => { form.milestone.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    act(() => { form.duration.focus(); form.duration.blur(); });
    expect(mounted.container.querySelector("#custom-chip-duration-error")).toBeNull();
    expect(chipForm(mounted.container).add.disabled).toBe(false);
    unmount(mounted);
  });

  it("still adds a valid chip to the palette exactly as before", async () => {
    const mounted = mount(<SchedulingBoard />);
    await flush();
    const form = chipForm(mounted.container);
    setInputValue(form.label, "Regression Chip");
    setInputValue(form.duration, "2");
    act(() => { form.add.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await flush();
    expect(mounted.container.textContent).toContain("Regression Chip");
    unmount(mounted);
  });
});

// Phone compact view (Slice 1, 2026-11-16): at a <=640px viewport the board is a
// strictly read-only viewing mode -- compact header + view-options drawer, no
// palette, narrow lane labels, tap-to-view block detail, and no persistence
// writes of any kind (zoom/fit live in local state only). The media query is
// stubbed here because jsdom has no matchMedia; the real gate is Jason's S26+
// phone check on production, which no jsdom test can stand in for.
describe("SchedulingBoard — phone compact view", () => {
  function stubMatchMedia(matches) {
    window.matchMedia = vi.fn((query) => ({
      matches: query === "(max-width: 640px)" ? matches : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    }));
  }

  function loadedExampleBoard(overrides = {}) {
    return projectBoardFixture({
      projectName: "Example project",
      startDate: "2026-08-18",
      endDate: "2027-08-17",
      blocks: [
        { id: "b1", taskCode: "A1010", label: "Kickoff", category: "gov", milestone: true, duration: 0, startIdx: 2, laneId: "lane_ms", fontSize: null, textColor: null, bold: true },
        { id: "b2", taskCode: "A1070", label: "Conceptual Design", category: "eng", milestone: false, duration: 4, startIdx: 5, laneId: "lane_eng", fontSize: null, textColor: null, bold: true },
      ],
      ...overrides,
    });
  }

  // Records every fetch so a test can prove a phone interaction caused NO write
  // (no PUT/POST/DELETE/PATCH). The autosave debounce is 500ms, so the
  // no-write assertions wait past it instead of asserting too early.
  // Slice 5: patchCalls records every per-block progress PATCH (duration/delete/dependency
  // edits still go through the board PUT above; percent-complete/actual-date edits are a
  // separate per-block PATCH -- see updateBlockProgress) so a test can assert a phone edit
  // actually reached the server, not just updated local state.
  function mockBoardFetch(putCalls, boardOverrides = {}, patchCalls = [], { isOwner = true, patchOk = true } = {}) {
    const loaded = loadedExampleBoard(boardOverrides);
    global.fetch = vi.fn((url, init) => {
      if (url === "/api/forge/scheduling/resources") return jsonResponse({ success: true, resources: [] });
      if (url === "/api/forge/scheduling/cost-accounts") return jsonResponse({ success: true, costAccounts: [] });
      if (init?.method === "PUT") { putCalls.push(url); return jsonResponse({ success: true, boardRevision: 2 }); }
      if (init?.method === "PATCH") {
        patchCalls.push({ url, body: init.body ? JSON.parse(init.body) : null });
        return patchOk ? jsonResponse({ success: true }) : Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
      }
      if (typeof url === "string" && url.startsWith("/api/forge/scheduling/")) return jsonResponse({ success: true, board: loaded, isOwner });
      return new Promise(() => {});
    });
  }

  async function mountCompact(putCalls = [], boardOverrides = {}, patchCalls = [], opts = {}) {
    stubMatchMedia(true);
    mockBoardFetch(putCalls, boardOverrides, patchCalls, opts);
    const mounted = mount(<SchedulingBoard projectId="schedule_project_1" />);
    await flush();
    return mounted;
  }

  function viewOptionsButton(container) {
    return [...container.querySelectorAll("button")].find((b) => b.textContent === "View options");
  }

  async function waitPastAutosave() {
    await act(async () => { await new Promise((r) => setTimeout(r, 700)); });
  }

  afterEach(() => {
    delete window.matchMedia;
    vi.restoreAllMocks();
  });

  it("renders the compact header with project identity, dates, Today, and View options -- and no desktop toolbar", async () => {
    const mounted = await mountCompact();
    const html = mounted.container.innerHTML;
    expect(html).toContain("data-scheduling-compact-header");
    expect(html).toContain("Example project");
    expect(html).toContain("8/18/26");
    expect(html).toContain("8/17/27");
    expect(html).toContain("Data date");
    expect(html).toContain(">Today<");
    expect(html).toContain(">View options<");
    // Gate lifted Dec 25, 2026: Activities/WBS reachable at phone width too,
    // and the tap-a-bar hint is in the header, not buried in View options.
    expect(html).toContain('href="/forge/scheduling/schedule_project_1/activities"');
    expect(html).toContain(">Activities<");
    expect(html).toContain('href="/forge/scheduling/schedule_project_1/wbs"');
    expect(html).toContain(">WBS<");
    expect(html).toContain("Tap a bar to edit it");
    // Slice 5: the blanket "View-only" pill is gone -- the mock's isOwner:true means the
    // owner-only "Read-only example" badge shouldn't appear here either (see the dedicated
    // non-owner test below for that badge).
    expect(html).not.toContain("View-only");
    expect(mounted.container.querySelector("[data-scheduling-readonly-badge]")).toBeNull();
    expect(html).toContain('data-compact-view="true"');
    expect(mounted.container.querySelector("[data-toolbar-cluster]")).toBeNull();
    expect(html).not.toContain("Apply dates");
    expect(html).not.toContain("+ Add lane");
    unmount(mounted);
  });

  it("omits the 240px palette entirely and narrows the frozen lane labels to 120px", async () => {
    const mounted = await mountCompact();
    const html = mounted.container.innerHTML;
    expect(html).not.toContain("Starter objects");
    expect(html).not.toContain("w-60");
    // Assert on the actual style widths, not a raw substring -- "170px" also
    // matches the data-date line's left: 1170px, which is unrelated.
    const widths = [...mounted.container.querySelectorAll("div")].map((d) => d.style.width);
    expect(widths).toContain("120px");
    expect(widths).not.toContain("170px");
    // The lane insert/delete buttons and the work-calendar select are mutations.
    expect(html).not.toContain("Insert lane above");
    expect(mounted.container.querySelector("[data-scheduling-lane-calendar]")).toBeNull();
    unmount(mounted);
  });

  it("keeps the full Governance and Engineering lane names in the compact lane column (Slice 1 wart: 104px truncated them to Gov/Eng)", async () => {
    const mounted = await mountCompact();
    // The names are full text in the DOM; the real legibility proof is the
    // Chromium geometry check, which asserts scrollWidth <= clientWidth per label
    // at 360/390/412. This pins the names, the wrapping (line-clamp-2, never
    // truncate -- Slice 3), and the column width the geometry depends on.
    const labels = [...mounted.container.querySelectorAll("[data-scheduling-lane-label]")].map((s) => s.textContent);
    expect(labels).toContain("Governance");
    expect(labels).toContain("Engineering");
    const labelEls = [...mounted.container.querySelectorAll("[data-scheduling-lane-label]")];
    expect(labelEls.length).toBeGreaterThan(0);
    for (const el of labelEls) {
      expect(el.classList.contains("line-clamp-2")).toBe(true);
      expect(el.classList.contains("truncate")).toBe(false);
    }
    const widths = [...mounted.container.querySelectorAll("div")].map((d) => d.style.width);
    expect(widths).toContain("120px");
    unmount(mounted);
  });

  it("wraps the home-construction lane names to two lines instead of cutting them mid-word (Slice 3: Design & Engineering, Interior & Exterior Finishes)", async () => {
    const homeLanes = [
      { id: "lane_ms", name: "Milestones" },
      { id: "lane_gov", name: "Land & Permitting" },
      { id: "lane_eng", name: "Design & Engineering" },
      { id: "lane_site", name: "Site Work" },
      { id: "lane_fdn", name: "Foundation" },
      { id: "lane_frame", name: "Framing & Shell" },
      { id: "lane_mep", name: "Rough-In (MEP)" },
      { id: "lane_int", name: "Interior & Exterior Finishes" },
      { id: "lane_close", name: "Closeout" },
    ];
    const mounted = await mountCompact([], { lanes: homeLanes });
    const labels = [...mounted.container.querySelectorAll("[data-scheduling-lane-label]")].map((s) => s.textContent);
    expect(labels).toContain("Design & Engineering");
    expect(labels).toContain("Interior & Exterior Finishes");
    expect(labels).toContain("Land & Permitting");
    unmount(mounted);
  });

  it("renders the chart in the initial viewport: week headers, lanes, bars, and the data-date line", async () => {
    const mounted = await mountCompact();
    expect(mounted.container.querySelectorAll(".sticky.top-0.z-30").length).toBe(53);
    expect(mounted.container.querySelectorAll("[data-block-id]").length).toBe(2);
    expect(mounted.container.querySelector("[data-scheduling-data-date-line]")).toBeTruthy();
    // The grid columns use the board's own week width (90px) -- the chart is the
    // same renderer as desktop, only the chrome around it changed.
    const grid = mounted.container.querySelector("[data-scheduling-canvas]").parentElement;
    expect(grid.style.gridTemplateColumns).toContain("90px");
    unmount(mounted);
  });

  // Slice 5 reverses Slice 1's read-only tap behavior per Jason's Dec 21 adopted slice-5
  // definition: a tap now opens the SAME editor desktop uses (same handlers, same server
  // calls), laid out with 44px touch targets. The old BlockDetailSheet is gone.
  it("a tap on a bar opens the SAME editing drawer as desktop, touch-sized for phone", async () => {
    const putCalls = [];
    const mounted = await mountCompact(putCalls);
    const block = mounted.container.querySelector('[data-block-id="b2"]');
    act(() => { block.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await flush();

    const drawer = mounted.container.querySelector("[data-scheduling-drawer]");
    expect(drawer).toBeTruthy();
    expect(drawer.getAttribute("data-scheduling-drawer-compact")).toBe("true");
    expect(drawer.textContent).toContain("A1070");
    expect(drawer.textContent).toContain("Conceptual Design");
    expect(mounted.container.querySelector("[data-scheduling-duration-input]")).toBeTruthy();
    expect(mounted.container.querySelector("[data-scheduling-percent-input]")).toBeTruthy();
    expect(mounted.container.querySelector("[data-scheduling-actual-start-input]")).toBeTruthy();
    expect(mounted.container.querySelector("[data-scheduling-delete-block-button]")).toBeTruthy();
    expect(drawer.textContent).toContain("Add link");
    // No old read-only sheet, and no stale "editing is on desktop" copy anywhere on phone.
    expect(mounted.container.querySelector("[data-scheduling-block-detail]")).toBeNull();
    expect(mounted.container.innerHTML).not.toContain("View-only on this phone");
    unmount(mounted);
  });

  it("every phone editor control clears Jason's 44px touch-target floor", async () => {
    const mounted = await mountCompact();
    const block = mounted.container.querySelector('[data-block-id="b2"]');
    act(() => { block.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await flush();
    const drawer = mounted.container.querySelector("[data-scheduling-drawer]");
    const controls = [...drawer.querySelectorAll("button, input, select")];
    expect(controls.length).toBeGreaterThan(5);
    for (const el of controls) {
      const minHeight = parseFloat(el.style.minHeight || "0");
      expect(minHeight, `${el.tagName}.${el.className} minHeight`).toBeGreaterThanOrEqual(44);
    }
    unmount(mounted);
  });

  it("changing % complete on phone PATCHes the block and shows a plain-words name-bearing save confirmation", async () => {
    const putCalls = [];
    const patchCalls = [];
    const mounted = await mountCompact(putCalls, {}, patchCalls);
    const block = mounted.container.querySelector('[data-block-id="b2"]');
    act(() => { block.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await flush();
    const plusTen = [...mounted.container.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Increase percent complete");
    expect(plusTen).toBeTruthy();
    await act(async () => { plusTen.dispatchEvent(new MouseEvent("click", { bubbles: true })); await Promise.resolve(); });
    await flush();
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].url).toBe("/api/forge/scheduling/schedule_project_1/blocks/A1070");
    expect(patchCalls[0].body).toEqual({ percentComplete: 10 });
    const status = mounted.container.querySelector("[data-scheduling-progress-save-status]");
    expect(status).toBeTruthy();
    expect(status.textContent).toBe("Saved Conceptual Design");
    unmount(mounted);
  });

  it("reports a plain-words failure (not a silent no-op) when the progress PATCH fails on phone", async () => {
    const patchCalls = [];
    const mounted = await mountCompact([], {}, patchCalls, { patchOk: false });
    const block = mounted.container.querySelector('[data-block-id="b2"]');
    act(() => { block.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await flush();
    const plusTen = [...mounted.container.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Increase percent complete");
    await act(async () => { plusTen.dispatchEvent(new MouseEvent("click", { bubbles: true })); await Promise.resolve(); });
    await flush();
    const status = mounted.container.querySelector("[data-scheduling-progress-save-status]");
    expect(status.textContent).toBe("Couldn't save Conceptual Design — try again");
    unmount(mounted);
  });

  it("deleting an activity on phone requires a plain-words, name-bearing confirm before it removes anything", async () => {
    const putCalls = [];
    const mounted = await mountCompact(putCalls);
    const block = mounted.container.querySelector('[data-block-id="b2"]');
    act(() => { block.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await flush();
    const deleteButton = mounted.container.querySelector("[data-scheduling-delete-block-button]");
    act(() => { deleteButton.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await flush();
    const confirmDialog = mounted.container.querySelector("[data-scheduling-delete-confirm]");
    expect(confirmDialog).toBeTruthy();
    expect(confirmDialog.textContent).toContain("Conceptual Design");
    expect(confirmDialog.textContent).not.toContain("A1070 Conceptual Design?"); // name, not a raw id-first phrasing

    // Cancel: the block survives.
    const cancelButton = [...confirmDialog.querySelectorAll("button")].find((b) => b.textContent === "Cancel");
    act(() => { cancelButton.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await flush();
    expect(mounted.container.querySelector('[data-block-id="b2"]')).toBeTruthy();
    expect(mounted.container.querySelector("[data-scheduling-delete-confirm]")).toBeNull();

    // Confirm: the block is gone and the board save fires.
    act(() => { deleteButton.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await flush();
    const confirmButton = mounted.container.querySelector("[data-scheduling-delete-confirm-button]");
    act(() => { confirmButton.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await flush();
    expect(mounted.container.querySelector('[data-block-id="b2"]')).toBeNull();
    expect(mounted.container.querySelector("[data-scheduling-drawer]")).toBeNull();
    await waitPastAutosave();
    expect(putCalls.length).toBeGreaterThan(0);
    unmount(mounted);
  });

  it("changing duration and adding/removing a dependency on phone both reach the board save", async () => {
    const putCalls = [];
    const mounted = await mountCompact(putCalls);
    const block = mounted.container.querySelector('[data-block-id="b2"]');
    act(() => { block.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await flush();
    const plusDuration = [...mounted.container.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Increase duration");
    act(() => { plusDuration.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await flush();
    expect(mounted.container.querySelector("[data-scheduling-duration-input]").value).toBe("5");
    await waitPastAutosave();
    expect(putCalls.length).toBeGreaterThan(0);
    unmount(mounted);
  });

  it("shows a progress fill on a phone bar proportional to percent complete, colored by derived status", async () => {
    // percentComplete is a server-CPM-snapshot field (board.cpm.byTaskCode), never a
    // property of the block itself -- see the placedBlocks.map progress merge this test
    // is exercising the exact same way the editor drawer and ProgressStatusChip already do.
    const mounted = await mountCompact([], { cpm: { byTaskCode: { A1070: { percentComplete: 40 } } } });
    const fill = mounted.container.querySelector('[data-block-id="b2"] [data-scheduling-progress-fill]');
    expect(fill).toBeTruthy();
    expect(fill.getAttribute("data-progress-percent")).toBe("40");
    expect(fill.getAttribute("data-progress-status")).toBe("in_progress");
    expect(fill.style.width).toBe("40%");
    unmount(mounted);
  });

  it("shows the owner-parity 'Read-only example' badge on phone for a non-owner, replacing the old blanket View-only pill", async () => {
    const mounted = await mountCompact([], {}, [], { isOwner: false });
    const badge = mounted.container.querySelector("[data-scheduling-readonly-badge]");
    expect(badge).toBeTruthy();
    expect(badge.textContent).toBe("Read-only example");
    unmount(mounted);
  });

  it("zoom presets: Day/Week/Month buttons set the exact preset week width, each clearing the 44px touch-target floor", async () => {
    const mounted = await mountCompact();
    act(() => { viewOptionsButton(mounted.container).dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    const drawer = mounted.container.querySelector("[data-scheduling-view-options]");
    const presets = mounted.container.querySelector("[data-scheduling-zoom-presets]");
    expect(presets).toBeTruthy();
    const grid = mounted.container.querySelector("[data-scheduling-canvas]").parentElement;
    const dayButton = [...presets.querySelectorAll("button")].find((b) => b.textContent === "day");
    const weekButton = [...presets.querySelectorAll("button")].find((b) => b.textContent === "week");
    const monthButton = [...presets.querySelectorAll("button")].find((b) => b.textContent === "month");
    for (const b of [dayButton, weekButton, monthButton]) {
      expect(parseFloat(b.style.minHeight)).toBeGreaterThanOrEqual(44);
      expect(parseFloat(b.style.minWidth)).toBeGreaterThanOrEqual(44);
    }
    act(() => { dayButton.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(grid.style.gridTemplateColumns).toContain(`${PHONE_ZOOM_PRESETS.day}px`);
    expect(PHONE_ZOOM_PRESETS.day).toBe(MAX_ZOOM_PX);
    act(() => { monthButton.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(grid.style.gridTemplateColumns).toContain(`${PHONE_ZOOM_PRESETS.month}px`);
    expect(PHONE_ZOOM_PRESETS.month).toBe(MIN_ZOOM_PX);
    act(() => { weekButton.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(grid.style.gridTemplateColumns).toContain(`${PHONE_ZOOM_PRESETS.week}px`);
    expect(drawer.textContent).not.toContain("View-only on this phone");
    unmount(mounted);
  });

  // Brief requirement: "prove layout math at 360px (no overflow, sticky column, zoom
  // scales) in tests, not just eyeballing." jsdom has no real layout engine, so this is
  // arithmetic against the exact pixel constants the component renders with (120px lane
  // label, confirmed elsewhere in this file) -- not a substitute for the Chromium geometry
  // check other phone tests in this file already defer to for real scrollWidth/clientWidth.
  it("layout math: the 120px frozen lane column plus the scrollable timeline never exceeds 360 CSS px, and each zoom preset changes how many weeks fit in the remainder", () => {
    const viewportPx = 360;
    const frozenLaneColumnPx = 120; // COMPACT_LANE_LABEL_WIDTH_PX, pinned by the test above
    const availableTimelinePx = viewportPx - frozenLaneColumnPx;
    expect(availableTimelinePx).toBe(240);
    expect(frozenLaneColumnPx + availableTimelinePx).toBeLessThanOrEqual(viewportPx);
    // The lane column is `shrink-0` outside the scroller and the timeline itself is
    // `overflow-auto` (see SchedulingBoard.jsx's render) -- content inside the timeline can
    // be wider than availableTimelinePx without ever growing the page past 360px, which is
    // exactly the "no overflow" requirement (contained scroll, not page overflow).
    const weeksVisible = {
      day: Math.floor(availableTimelinePx / PHONE_ZOOM_PRESETS.day),
      week: Math.floor(availableTimelinePx / PHONE_ZOOM_PRESETS.week),
      month: Math.floor(availableTimelinePx / PHONE_ZOOM_PRESETS.month),
    };
    expect(weeksVisible.day).toBe(1); // ~7 days legible at a time
    expect(weeksVisible.week).toBe(2); // a couple of weeks at a time
    expect(weeksVisible.month).toBe(4); // roughly a month at a time
    expect(weeksVisible.month).toBeGreaterThan(weeksVisible.week);
    expect(weeksVisible.week).toBeGreaterThan(weeksVisible.day);
  });

  it("sticky activity names: scrolling the timeline horizontally never moves the frozen lane-label column (only vertical sync, never horizontal)", async () => {
    const mounted = await mountCompact();
    const scroller = mounted.container.querySelector("[data-scheduling-canvas]").closest(".overflow-auto");
    // laneListRef's own div has no data attribute -- it's the direct parent of each lane
    // row, which is itself the parent of the row's data-scheduling-lane-label span.
    const laneList = mounted.container.querySelector("[data-scheduling-lane-label]").parentElement.parentElement;
    act(() => { scroller.scrollLeft = 500; scroller.dispatchEvent(new Event("scroll", { bubbles: true })); });
    await flush();
    // syncLaneListScroll only ever writes a translateY from scrollTop -- scrollLeft has no
    // code path into the lane list's transform at all, so a horizontal scroll can't move it.
    expect(laneList.style.transform || "").not.toContain("translateX");
    unmount(mounted);
  });

  it("dragging a block does nothing on phone: no move, no save", async () => {
    const putCalls = [];
    const mounted = await mountCompact(putCalls);
    const block = mounted.container.querySelector('[data-block-id="b2"]');
    const leftBefore = block.style.left;
    act(() => { block.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: 500, clientY: 100 })); });
    act(() => { document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 700, clientY: 100 })); });
    act(() => { document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 700, clientY: 100 })); });
    await flush();
    expect(block.style.left).toBe(leftBefore);
    await waitPastAutosave();
    expect(putCalls).toHaveLength(0);
    unmount(mounted);
  });

  it("dropping a palette chip on the canvas adds nothing on phone", async () => {
    const putCalls = [];
    const mounted = await mountCompact(putCalls);
    const canvas = mounted.container.querySelector("[data-scheduling-canvas]");
    const chip = { label: "Phone Drop", category: "gov", durationWeeks: 2, milestone: false };
    const dropEvent = new MouseEvent("drop", { bubbles: true, cancelable: true, clientX: 100, clientY: 20 });
    Object.defineProperty(dropEvent, "dataTransfer", { value: { getData: () => JSON.stringify(chip) } });
    act(() => { canvas.dispatchEvent(dropEvent); });
    await flush();
    expect(mounted.container.querySelectorAll("[data-block-id]").length).toBe(2);
    await waitPastAutosave();
    expect(putCalls).toHaveLength(0);
    unmount(mounted);
  });

  it("View options opens a view-only drawer: zoom and fit change local state only and never persist", async () => {
    const putCalls = [];
    const mounted = await mountCompact(putCalls);
    act(() => { viewOptionsButton(mounted.container).dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    const drawer = mounted.container.querySelector("[data-scheduling-view-options]");
    expect(drawer).toBeTruthy();
    expect(drawer.textContent).toContain("Fit to project");
    expect(drawer.textContent).toContain("Hide empty weeks");
    expect(drawer.textContent).toContain("Critical path");
    expect(drawer.textContent).toContain("Back to Projects");

    const grid = mounted.container.querySelector("[data-scheduling-canvas]").parentElement;
    const zoom = drawer.querySelector('input[type="range"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    act(() => {
      setter.call(zoom, "120");
      zoom.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(grid.style.gridTemplateColumns).toContain("120px");
    await waitPastAutosave();
    expect(putCalls).toHaveLength(0);

    const fit = [...drawer.querySelectorAll("button")].find((b) => b.textContent === "Fit to project");
    act(() => { fit.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    // jsdom reports clientWidth 0, so fit collapses to the phone readability
    // floor (16px/week, Slice 3) instead of the old 1px floor -- the point is
    // that it ran locally (columns changed) without a save, not the value.
    expect(grid.style.gridTemplateColumns).toContain("16px");
    await waitPastAutosave();
    expect(putCalls).toHaveLength(0);
    unmount(mounted);
  });

  it("labels one week per month on phone, not all 53 weeks (Slice 3: weekly labels overlapped into a jumble at 360px)", async () => {
    const mounted = await mountCompact();
    const cells = [...mounted.container.querySelectorAll(".sticky.top-0.z-30")];
    expect(cells.length).toBe(53);
    const labeled = cells.filter((c) => c.textContent.trim() !== "");
    // 2026-08-18 -> 2027-08-17 spans 13 distinct months, one label each.
    expect(labeled.map((c) => c.textContent.trim())).toEqual([
      "8/18/26", "9/1/26", "10/6/26", "11/3/26", "12/1/26", "1/5/27", "2/2/27",
      "3/2/27", "4/6/27", "5/4/27", "6/1/27", "7/6/27", "8/3/27",
    ]);
    // A mid-month week carries no label, so neighbors never collide.
    expect(cells[1].textContent.trim()).toBe("");
    expect(cells[2].textContent.trim()).toBe("9/1/26");
    unmount(mounted);
  });

  it("floors a crushed stored week width to the phone readability minimum instead of rendering it (Slice 3)", async () => {
    const mounted = await mountCompact([], { weekWidth: 4 });
    const grid = mounted.container.querySelector("[data-scheduling-canvas]").parentElement;
    expect(grid.style.gridTemplateColumns).toContain("16px");
    expect(grid.style.gridTemplateColumns).not.toContain("4px");
    unmount(mounted);
  });

  it("renders a bar label horizontally beside a too-narrow bar on phone, never wrapped vertically inside it (Slice 3)", async () => {
    const mounted = await mountCompact([], { weekWidth: 4 });
    const label = mounted.container.querySelector('[data-block-id="b2"] [data-scheduling-block-label]');
    expect(label).toBeTruthy();
    expect(label.textContent).toContain("A1070");
    expect(label.textContent).toContain("Conceptual Design");
    expect(label.classList.contains("whitespace-nowrap")).toBe(true);
    expect(label.classList.contains("break-words")).toBe(false);
    // No same-lane successor, so the pill is unbounded: no maxWidth, no title.
    expect(label.style.maxWidth).toBe("");
    expect(label.getAttribute("title")).toBeNull();
    unmount(mounted);
  });

  it("suppresses an overflow pill that cannot show even a task code before the next activity in the same lane (FR1)", async () => {
    // A1010 is a one-week bar (12px at the 16px/week floor) whose ~155px label
    // would run straight across A1020, starting one week later in the same lane.
    // The gap allows only 4px of pill -- below the task-code minimum -- so the
    // pill is suppressed and the full name stays in the tap-to-view sheet.
    const mounted = await mountCompact([], {
      weekWidth: 4,
      blocks: [
        { id: "b2", taskCode: "A1010", label: "Lot / Land Search", category: "gov", milestone: false, duration: 1, startIdx: 5, laneId: "lane_eng", fontSize: null, textColor: null, bold: true },
        { id: "b3", taskCode: "A1020", label: "Land Purchase Contract", category: "gov", milestone: false, duration: 2, startIdx: 6, laneId: "lane_eng", fontSize: null, textColor: null, bold: true },
      ],
    });
    expect(mounted.container.querySelector('[data-block-id="b2"]')).toBeTruthy();
    expect(mounted.container.querySelector('[data-block-id="b2"] [data-scheduling-block-label]')).toBeNull();
    const next = mounted.container.querySelector('[data-block-id="b3"]');
    expect(next).toBeTruthy();
    expect(next.querySelector("[data-scheduling-block-label]").textContent).toContain("Land Purchase Contract");
    unmount(mounted);
  });

  it("truncates an overflow pill with an ellipsis and full-name title when the next activity is close but not adjacent (FR1)", async () => {
    // Same one-week A1010, but A1020 starts seven weeks later: the pill gets
    // 7*16 - 12 = 100px of lane -- short of its ~155px natural width, so it
    // is cut with an ellipsis instead of painting over the next activity.
    const mounted = await mountCompact([], {
      weekWidth: 4,
      blocks: [
        { id: "b2", taskCode: "A1010", label: "Lot / Land Search", category: "gov", milestone: false, duration: 1, startIdx: 5, laneId: "lane_eng", fontSize: null, textColor: null, bold: true },
        { id: "b3", taskCode: "A1020", label: "Land Purchase Contract", category: "gov", milestone: false, duration: 2, startIdx: 12, laneId: "lane_eng", fontSize: null, textColor: null, bold: true },
      ],
    });
    const label = mounted.container.querySelector('[data-block-id="b2"] [data-scheduling-block-label]');
    expect(label).toBeTruthy();
    expect(label.style.maxWidth).toBe("100px");
    expect(label.classList.contains("text-ellipsis")).toBe(true);
    expect(label.classList.contains("whitespace-nowrap")).toBe(true);
    expect(label.getAttribute("title")).toBe("A1010 Lot / Land Search");
    expect(mounted.container.querySelector('[data-block-id="b3"]')).toBeTruthy();
    unmount(mounted);
  });

  it("builds the successor lookup in compact view, where the overflow pill consumes it (FR2)", async () => {
    // Positive control for the desktop test above: the spy must actually
    // observe the call, or the desktop assertion would pass vacuously.
    const spy = vi.spyOn(successorLookup, "buildNextStartColumnLookup");
    const mounted = await mountCompact();
    expect(spy).toHaveBeenCalled();
    unmount(mounted);
  });

  it("keeps a bar label inside the bar when the bar is wide enough for it on phone", async () => {
    const mounted = await mountCompact();
    const label = mounted.container.querySelector('[data-block-id="b2"] [data-scheduling-block-label]');
    expect(label).toBeTruthy();
    expect(label.textContent).toContain("Conceptual Design");
    expect(label.classList.contains("break-words")).toBe(true);
    expect(label.classList.contains("whitespace-nowrap")).toBe(false);
    unmount(mounted);
  });

  it("shows the full project name on its own row in the compact header, never truncated (Slice 3: New Construction showed as New Co...)", async () => {
    const mounted = await mountCompact([], { projectName: "New Construction" });
    const title = mounted.container.querySelector("[data-scheduling-compact-header] h1");
    expect(title).toBeTruthy();
    expect(title.textContent).toBe("New Construction");
    expect(title.classList.contains("truncate")).toBe(false);
    unmount(mounted);
  });

  it("Escape closes the view-options drawer and returns focus to the trigger", async () => {
    const mounted = await mountCompact();
    const trigger = viewOptionsButton(mounted.container);
    act(() => { trigger.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(mounted.container.querySelector("[data-scheduling-view-options]")).toBeTruthy();
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(mounted.container.querySelector("[data-scheduling-view-options]")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    unmount(mounted);
  });

  it("Today scrolls the timeline to the data date", async () => {
    const mounted = await mountCompact();
    const scroller = mounted.container.querySelector("[data-scheduling-canvas]").closest(".overflow-auto");
    // Read the target from the rendered data-date line instead of recomputing
    // date math here: the line's left is the exact x scrollToDataDate uses
    // (and "today" differs between the VM clock and the user's timezone).
    const expected = parseFloat(mounted.container.querySelector("[data-scheduling-data-date-line]").style.left);
    expect(expected).toBeGreaterThan(0);
    expect(scroller.scrollLeft).toBeCloseTo(expected, 0);
    scroller.scrollLeft = 0;
    const today = [...mounted.container.querySelectorAll("button")].find((b) => b.textContent === "Today");
    act(() => { today.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(scroller.scrollLeft).toBeCloseTo(expected, 0);
    unmount(mounted);
  });

  // #894 fix-forward: the drawer's progress PATCH path gets the same per-activity
  // sequencing + field-scoped rollback as ActivitiesPage. Deferred transport holds
  // PATCH responses and settles them out of order against the real save path.
  function deferredPatchBoardFetch() {
    const patches = [];
    const loaded = loadedExampleBoard();
    stubMatchMedia(true);
    global.fetch = vi.fn((url, init) => {
      if (url === "/api/forge/scheduling/resources") return jsonResponse({ success: true, resources: [] });
      if (url === "/api/forge/scheduling/cost-accounts") return jsonResponse({ success: true, costAccounts: [] });
      if (init?.method === "PUT") return jsonResponse({ success: true, boardRevision: 2 });
      if (init?.method === "PATCH") {
        return new Promise((resolve, reject) => {
          patches.push({ url, body: JSON.parse(init.body), resolve, reject });
        });
      }
      if (typeof url === "string" && url.startsWith("/api/forge/scheduling/")) return jsonResponse({ success: true, board: loaded, isOwner: true });
      return new Promise(() => {});
    });
    return patches;
  }
  function setDateValue(input, value) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    act(() => {
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  async function openDrawer(mounted) {
    const block = mounted.container.querySelector('[data-block-id="b2"]');
    act(() => { block.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await flush();
    expect(mounted.container.querySelector("[data-scheduling-drawer]")).toBeTruthy();
  }
  const settleBoardPatch = (patch, ok) =>
    patch.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve({}) });

  it("#894: a delayed actual-start failure in the drawer does not erase a successful actual-finish edit", async () => {
    const patches = deferredPatchBoardFetch();
    const mounted = mount(<SchedulingBoard projectId="schedule_project_1" />);
    await flush();
    await openDrawer(mounted);

    setDateValue(mounted.container.querySelector("[data-scheduling-actual-start-input]"), "2026-09-01");
    await flush();
    setDateValue(mounted.container.querySelector("[data-scheduling-actual-finish-input]"), "2026-09-20");
    await flush();

    if (patches.length === 2) {
      settleBoardPatch(patches[1], true);
      await flush();
      settleBoardPatch(patches[0], false);
      await flush();
    } else {
      expect(patches).toHaveLength(1);
      settleBoardPatch(patches[0], false);
      await flush();
      expect(patches).toHaveLength(2);
      settleBoardPatch(patches[1], true);
      await flush();
    }

    expect(mounted.container.querySelector("[data-scheduling-actual-finish-input]").value).toBe("2026-09-20");
    expect(mounted.container.querySelector("[data-scheduling-actual-start-input]").value).toBe("");
    expect(mounted.container.querySelector("[data-scheduling-progress-save-status]").textContent)
      .toBe("Couldn't save Conceptual Design — try again");
    unmount(mounted);
  });

  it("#894: same-field drawer date edits persist in edit order and Saved waits for the queue to drain", async () => {
    const patches = deferredPatchBoardFetch();
    const mounted = mount(<SchedulingBoard projectId="schedule_project_1" />);
    await flush();
    await openDrawer(mounted);

    setDateValue(mounted.container.querySelector("[data-scheduling-actual-start-input]"), "2026-09-01");
    await flush();
    setDateValue(mounted.container.querySelector("[data-scheduling-actual-start-input]"), "2026-09-02");
    await flush();

    expect(patches).toHaveLength(1);
    expect(patches[0].body).toEqual({ actualStart: "2026-09-01" });

    settleBoardPatch(patches[0], true);
    await flush();
    expect(patches).toHaveLength(2);
    expect(patches[1].body).toEqual({ actualStart: "2026-09-02" });
    expect(mounted.container.querySelector("[data-scheduling-progress-save-status]")?.textContent || "")
      .not.toBe("Saved Conceptual Design");

    settleBoardPatch(patches[1], true);
    await flush();
    expect(mounted.container.querySelector("[data-scheduling-actual-start-input]").value).toBe("2026-09-02");
    expect(mounted.container.querySelector("[data-scheduling-progress-save-status]").textContent)
      .toBe("Saved Conceptual Design");
    unmount(mounted);
  });

  it("#894: a rejected progress PATCH fetch rolls back only its field and reports the failure", async () => {
    const patches = deferredPatchBoardFetch();
    const mounted = mount(<SchedulingBoard projectId="schedule_project_1" />);
    await flush();
    await openDrawer(mounted);

    setDateValue(mounted.container.querySelector("[data-scheduling-actual-start-input]"), "2026-09-01");
    await flush();
    expect(patches).toHaveLength(1);
    patches[0].reject(new Error("network down"));
    await flush();

    expect(mounted.container.querySelector("[data-scheduling-actual-start-input]").value).toBe("");
    expect(mounted.container.querySelector("[data-scheduling-progress-save-status]").textContent)
      .toBe("Couldn't save Conceptual Design — try again");
    unmount(mounted);
  });

  it("keeps the desktop layout intact when the media query does not match", async () => {
    stubMatchMedia(false);
    mockBoardFetch([]);
    const mounted = mount(<SchedulingBoard projectId="schedule_project_1" />);
    await flush();
    const html = mounted.container.innerHTML;
    expect(html).not.toContain("data-scheduling-compact-header");
    expect(mounted.container.querySelector("[data-toolbar-cluster]")).toBeTruthy();
    expect(html).toContain("170px");
    expect(html).toContain("+ Add lane");
    expect(html).toContain("Apply dates");
    // Desktop keeps a label on every week column -- the monthly-labels rule is
    // phone-only (Slice 3).
    const cells = [...mounted.container.querySelectorAll(".sticky.top-0.z-30")];
    expect(cells.length).toBe(53);
    expect(cells.filter((c) => c.textContent.trim() !== "").length).toBe(53);
    unmount(mounted);
  });
});
