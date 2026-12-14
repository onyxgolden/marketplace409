// @vitest-environment jsdom
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearSWRCache } from "@/hooks/swrCache";

import WorkPackageSteps from "./WorkPackageSteps.jsx";

const STEP_1 = {
  id: "forge_wps_1", workPackageId: "pkg_1", title: "Fabricate pipe spool",
  description: "Shop work", sequenceNo: 1, craftKey: "pipefitter", craftLabel: "Pipefitter",
  plannedDurationDays: 3, plannedPersonHours: 24.5, sourceNote: "Per P&ID rev C",
  supersedesStepId: null, version: 1, retiredAt: null, retiredBy: null,
  createdBy: "user_1", updatedBy: "user_1", createdAt: "t1", updatedAt: "t1",
};
const STEP_2 = {
  ...STEP_1, id: "forge_wps_2", title: "Install supports", description: null,
  sequenceNo: 2, craftKey: "welder", craftLabel: "Welder",
  plannedDurationDays: 2, plannedPersonHours: 16, sourceNote: null,
};
const RETIRED_STEP = {
  ...STEP_1, id: "forge_wps_3", title: "Old plan", sequenceNo: 3,
  craftLabel: null, craftKey: null, plannedDurationDays: null, plannedPersonHours: null,
  sourceNote: null, description: null, version: 2, retiredAt: "t2", retiredBy: "user_1",
};
const DRAWINGS = [
  { id: "dwg_1", drawingNumber: "P-101", drawingType: "p_id", title: "Main line" },
  { id: "dwg_2", drawingNumber: "C-201", drawingType: "cut_sheet", title: "Spool sheet" },
];
const LINK_1 = {
  id: "forge_wpsl_1", stepId: "forge_wps_1", drawingId: "dwg_1", originalDrawingId: "dwg_1",
  refinementNote: "Per P&ID rev C", version: 1, retiredAt: null, retiredBy: null,
  createdBy: "user_1", createdAt: "t1", drawing: DRAWINGS[0],
};
const DAY_TOTALS = [{ workDate: "2026-11-09", plannedPersonHours: 48, assignmentCount: 1 }];
const REVISIONS = [{
  id: "forge_wpsr_1", version: 1, action: "create", recordedAt: "2026-11-07T10:00:00Z",
  reason: null, oldValues: null,
  newValues: { title: "Fabricate pipe spool", sequence_no: 1, version: 1 },
}];

function setupFetch({ list = [STEP_1, STEP_2], revisions = REVISIONS, linkRevisions = REVISIONS, links: customLinks = null, listStatus = 200, listError = "" } = {}) {
  let currentSteps = list.map((s) => ({ ...s }));
  let generation = 2;
  let links = (customLinks ?? [LINK_1]).filter((l) => list.some((s) => s.id === l.stepId));
  const calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    calls.push({ url, method: options.method || "GET", body: options.body });
    const parsed = new URL(url, "https://test");
    const base = "/api/work-packages/pkg_1/work-steps";
    const renumber = () => {
      currentSteps.filter((s) => !s.retiredAt)
        .sort((a, b) => a.sequenceNo - b.sequenceNo)
        .forEach((s, i) => { s.sequenceNo = i + 1; });
    };
    if (parsed.pathname === base && !options.method) {
      if (listStatus !== 200) {
        return { ok: false, status: listStatus, json: async () => ({ error: listError }) };
      }
      // Mirror the service's paging: active and retired are fetched
      // separately, each sliced by limit/offset.
      const includeRetired = parsed.searchParams.get("includeRetired") === "true";
      const retiredOnly = parsed.searchParams.get("retiredOnly") === "true";
      const limit = Number(parsed.searchParams.get("limit") || 100);
      const offset = Number(parsed.searchParams.get("offset") || 0);
      const rows = retiredOnly
        ? currentSteps.filter((s) => s.retiredAt)
        : includeRetired
          ? currentSteps
          : currentSteps.filter((s) => !s.retiredAt);
      return { ok: true, json: async () => ({ steps: rows.slice(offset, offset + limit), generation, packageStatus: "in_progress" }) };
    }
    if (parsed.pathname === base && options.method === "POST") {
      const body = JSON.parse(options.body);
      const active = currentSteps.filter((s) => !s.retiredAt);
      const position = body.insertAt ?? active.length + 1;
      const created = {
        ...STEP_1, id: "forge_wps_new", title: body.title, description: body.description ?? null,
        craftLabel: body.craftLabel ?? null, craftKey: body.craftLabel ? body.craftLabel.toLowerCase() : null,
        plannedDurationDays: body.plannedDurationDays ?? null,
        plannedPersonHours: body.plannedPersonHours ?? null,
        sourceNote: body.sourceNote ?? null, supersedesStepId: body.supersedesStepId ?? null,
        sequenceNo: position, version: 1, retiredAt: null,
      };
      active.splice(position - 1, 0, created);
      currentSteps = [...active, ...currentSteps.filter((s) => s.retiredAt)];
      renumber();
      generation += 1;
      return { ok: true, json: async () => ({ step: created }) };
    }
    if (parsed.pathname === `${base}/reorder` && options.method === "POST") {
      const body = JSON.parse(options.body);
      const byId = new Map(currentSteps.map((s) => [s.id, s]));
      const ordered = body.stepIds.map((id) => byId.get(id));
      ordered.forEach((s, i) => { s.sequenceNo = i + 1; });
      currentSteps = [...ordered, ...currentSteps.filter((s) => s.retiredAt)];
      generation += 1;
      return { ok: true, json: async () => ({ steps: ordered, generation }) };
    }
    const moveMatch = parsed.pathname.match(/^\/api\/work-packages\/pkg_1\/work-steps\/([^/]+)\/move$/);
    if (moveMatch && options.method === "POST") {
      const body = JSON.parse(options.body);
      const active = currentSteps.filter((s) => !s.retiredAt)
        .sort((a, b) => a.sequenceNo - b.sequenceNo);
      const index = active.findIndex((s) => s.id === moveMatch[1]);
      const [moved] = active.splice(index, 1);
      active.splice(body.targetSequenceNo - 1, 0, moved);
      // Positions are the array order now — renumber() sorts by the
      // stored sequence numbers, so assign them first or the move
      // would be undone by its own sort.
      active.forEach((s, i) => { s.sequenceNo = i + 1; });
      currentSteps = [...active, ...currentSteps.filter((s) => s.retiredAt)];
      renumber();
      generation += 1;
      return { ok: true, json: async () => ({ steps: active, generation }) };
    }
    const stepMatch = parsed.pathname.match(/^\/api\/work-packages\/pkg_1\/work-steps\/([^/]+)$/);
    if (stepMatch && options.method === "PATCH") {
      const body = JSON.parse(options.body);
      const step = currentSteps.find((s) => s.id === stepMatch[1]);
      // Mirror the backend presence semantics: a key present with
      // null clears the stored value, an absent key preserves it.
      const updated = {
        ...step,
        title: body.title ?? step.title,
        description: "description" in body ? body.description : step.description,
        craftLabel: "craftLabel" in body ? body.craftLabel : step.craftLabel,
        craftKey: "craftLabel" in body
          ? (body.craftLabel ? body.craftLabel.toLowerCase().replace(/ /g, "-") : null)
          : step.craftKey,
        plannedDurationDays: "plannedDurationDays" in body ? body.plannedDurationDays : step.plannedDurationDays,
        plannedPersonHours: "plannedPersonHours" in body ? body.plannedPersonHours : step.plannedPersonHours,
        sourceNote: "sourceNote" in body ? body.sourceNote : step.sourceNote,
        version: step.version + 1,
      };
      currentSteps = currentSteps.map((s) => (s.id === step.id ? updated : s));
      return { ok: true, json: async () => ({ step: updated }) };
    }
    if (parsed.pathname === `${base}/forge_wps_1/retire` && options.method === "POST") {
      const step = currentSteps.find((s) => s.id === "forge_wps_1");
      const retired = { ...step, version: step.version + 1, retiredAt: "t2", retiredBy: "user_1" };
      currentSteps = currentSteps.map((s) => (s.id === step.id ? retired : s));
      renumber();
      generation += 1;
      return { ok: true, json: async () => ({ step: retired }) };
    }
    if (parsed.pathname === `${base}/forge_wps_1/revisions`) {
      const limit = Number(parsed.searchParams.get("limit") || 50);
      const offset = Number(parsed.searchParams.get("offset") || 0);
      return { ok: true, json: async () => ({ step: currentSteps.find((s) => s.id === "forge_wps_1"), revisions: revisions.slice(offset, offset + limit) }) };
    }
    const linkHistoryMatch = parsed.pathname.match(/^\/api\/work-packages\/pkg_1\/work-steps\/forge_wps_1\/drawings\/([^/]+)\/revisions$/);
    if (linkHistoryMatch && !options.method) {
      const limit = Number(parsed.searchParams.get("limit") || 50);
      const offset = Number(parsed.searchParams.get("offset") || 0);
      return { ok: true, json: async () => ({ revisions: linkRevisions.slice(offset, offset + limit) }) };
    }
    if (parsed.pathname === `${base}/forge_wps_1/drawings` && !options.method) {
      const limit = Number(parsed.searchParams.get("limit") || 50);
      const offset = Number(parsed.searchParams.get("offset") || 0);
      return { ok: true, json: async () => ({ links: links.slice(offset, offset + limit) }) };
    }
    if (parsed.pathname === `${base}/forge_wps_1/drawings` && options.method === "POST") {
      const body = JSON.parse(options.body);
      const drawing = DRAWINGS.find((d) => d.id === body.drawingId);
      const created = {
        id: "forge_wpsl_new", stepId: "forge_wps_1", drawingId: body.drawingId,
        originalDrawingId: body.drawingId, refinementNote: body.refinementNote ?? null,
        version: 1, retiredAt: null, retiredBy: null, createdBy: "user_1", createdAt: "t1",
        drawing,
      };
      links = [...links, created];
      return { ok: true, json: async () => ({ link: created }) };
    }
    if (parsed.pathname === "/api/work-packages/pkg_1/drawings" && !options.method) {
      return { ok: true, json: async () => ({ drawings: DRAWINGS }) };
    }
    if (parsed.pathname === "/api/work-packages/pkg_1/craft-assignments" && !options.method) {
      return { ok: true, json: async () => ({ dayTotals: DAY_TOTALS }) };
    }
    if (parsed.pathname === "/api/work-packages/pkg_1/progress/summary" && !options.method) {
      return {
        ok: true,
        json: async () => ({
          summary: {
            packageId: "pkg_1", asOf: "2026-11-07",
            lines: [{ lineId: "tl_1" }, { lineId: "tl_2" }],
            package: { aggregatePercent: 40 },
          },
        }),
      };
    }
    if (parsed.pathname === "/api/work-packages/pkg_1/field-verifications/badges" && !options.method) {
      return {
        ok: true,
        json: async () => ({
          byWorkStep: { forge_wps_1: { count: 1, statuses: ["DRAFT"] } },
          byTakeoffLine: { tl_1: { count: 1, statuses: ["SUBMITTED"] } },
        }),
      };
    }
    if (parsed.pathname === "/api/work-packages/pkg_1/drawings/readiness" && !options.method) {
      return {
        ok: true,
        json: async () => ({
          packageId: "pkg_1", packageStatus: "in_progress",
          drawings: [
            { drawingId: "dwg_1", drawingNumber: "P-101", drawingType: "p_id", title: "Main line", badge: "IFA — In review", constructionUsable: false, preliminary: true, openRequiredRedlines: 0, pendingFieldRedlines: 0 },
            { drawingId: "dwg_2", drawingNumber: "C-201", drawingType: "cut_sheet", title: "Spool sheet", badge: "IFC — Issued for construction", constructionUsable: true, preliminary: false, openRequiredRedlines: 0, pendingFieldRedlines: 0 },
          ],
          counts: { drawingsTotal: 2, ifcReleased: 1, pendingReview: 1, returned: 0, openRequiredRedlines: 0, pendingFieldRedlines: 0 },
        }),
      };
    }
    throw new Error(`unexpected fetch ${options.method || "GET"} ${url}`);
  }));
  return { calls, getSteps: () => currentSteps, getLinks: () => links };
}

function buttonByAriaLabel(container, label) {
  return container.querySelector(`button[aria-label="${label}"]`);
}

function stepRows(container) {
  return [...container.querySelectorAll("[data-step-id]")];
}

function stepCells(row) {
  return [...row.querySelectorAll('[role="cell"], [role="gridcell"]')];
}

async function renderPanel(props = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<WorkPackageSteps packageId="pkg_1" {...props} />);
  });
  await act(async () => {});
  return { container, root };
}

function buttonByText(container, text) {
  return [...container.querySelectorAll("button")].find((b) => b.textContent.trim() === text);
}

function setInput(container, labelText, value) {
  const inputs = [...container.querySelectorAll("input, select")];
  const input = inputs.find((el) => el.getAttribute("aria-label") === labelText)
    || inputs.find((el) => el.placeholder === labelText)
    || inputs.find((el) => container.querySelector(`label[for="${el.id}"]`)?.textContent.includes(labelText));
  if (!input) throw new Error(`no input for ${labelText}`);
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(
      input.tagName === "SELECT" ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype,
      "value",
    ).set;
    setter.call(input, value);
    input.dispatchEvent(new Event(input.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
}

async function submitForm(container, submitButtonText = null) {
  const form = submitButtonText
    ? buttonByText(container, submitButtonText)?.closest("form")
    : container.querySelector("form");
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await act(async () => {});
}

async function waitFor(check) {
  for (let i = 0; i < 10; i++) {
    try {
      check();
      return;
    } catch {
      await act(async () => {});
    }
  }
  check();
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  clearSWRCache();
  document.body.innerHTML = "";
});

describe("WorkPackageSteps", () => {
  it("renders steps in schedule order as an editable grid with estimates and package context", async () => {
    setupFetch();
    const { container } = await renderPanel();
    const rows = stepRows(container);
    expect(rows).toHaveLength(2);
    expect(stepCells(rows[0])[0].textContent).toContain("#1");
    expect(stepCells(rows[0])[1].textContent).toContain("Fabricate pipe spool");
    expect(stepCells(rows[0])[2].textContent).toContain("Shop work");
    expect(stepCells(rows[0])[3].textContent).toContain("Pipefitter");
    expect(stepCells(rows[0])[4].textContent).toContain("3");
    expect(stepCells(rows[0])[5].textContent).toContain("24.5");
    expect(stepCells(rows[1])[0].textContent).toContain("#2");
    expect(stepCells(rows[1])[1].textContent).toContain("Install supports");
    // Blank add-rows fill the page below the steps.
    expect(container.querySelectorAll("[data-blank-row]")).toHaveLength(10);
    expect(container.textContent).toContain("Planned crew (from craft assignments)");
    expect(container.textContent).toContain("48 person-hours");
    expect(container.textContent).toContain("Takeoff progress (from progress entries)");
    expect(container.textContent).toContain("40% installed across 2 takeoff lines");
  });

  it("names each meta field in the row so the stacked phone layout stays readable", async () => {
    // Below lg the column-header row hides and each step stacks;
    // the craft/days/hours cells carry their own labels so the
    // stacked lines never read as bare numbers. The geometry guard
    // (work-steps case) proves the labels show at phone widths and
    // hide at desktop widths; this pins that they render at all.
    setupFetch();
    const { container } = await renderPanel();
    const rows = stepRows(container);
    expect(stepCells(rows[0])[3].textContent).toContain("Craft:");
    expect(stepCells(rows[0])[3].textContent).toContain("Pipefitter");
    expect(stepCells(rows[0])[4].textContent).toContain("Planned days:");
    expect(stepCells(rows[0])[5].textContent).toContain("Planned hours:");
    const blank = container.querySelector("[data-blank-row]");
    expect(blank.textContent).toContain("Craft:");
    expect(blank.textContent).toContain("Planned days:");
    expect(blank.textContent).toContain("Planned hours:");
  });

  it("shows the field-verification badge and deep-links a step row to its verifications", async () => {
    setupFetch();
    const onViewVerifications = vi.fn();
    const { container } = await renderPanel({ onViewVerifications });
    expect(container.textContent).toContain("1 verification");
    const rows = stepRows(container);
    const button = [...rows[0].querySelectorAll("button")].find((b) => b.textContent.trim() === "View verifications");
    expect(button).not.toBeUndefined();
    await act(async () => { button.click(); });
    expect(onViewVerifications).toHaveBeenCalledWith({ targetType: "WORK_STEP", targetId: "forge_wps_1" });
    // The takeoff lines link too: the first progress-context row
    // deep-links its own line.
    const lineButton = [...container.querySelectorAll("button")].find(
      (b) => b.textContent.trim() === "View verifications" && b.closest("li"),
    );
    expect(lineButton).not.toBeUndefined();
    await act(async () => { lineButton.click(); });
    expect(onViewVerifications).toHaveBeenCalledWith({ targetType: "TAKEOFF_LINE", targetId: "tl_1" });
  });

  it("creates a step and confirms it in plain words", async () => {
    const { calls } = setupFetch({ list: [] });
    const { container } = await renderPanel();
    setInput(container, "Step title", "Set pipe");
    setInput(container, "Craft (optional)", "Welder");
    setInput(container, "Days (optional)", "2");
    setInput(container, "Person-hours (optional)", "16");
    await submitForm(container);
    expect(container.textContent).toContain("Work step added");
    const post = calls.find((c) => c.method === "POST" && c.url.includes("/work-steps") && !c.url.includes("/reorder"));
    expect(JSON.parse(post.body)).toMatchObject({
      title: "Set pipe", craftLabel: "Welder", plannedDurationDays: 2, plannedPersonHours: 16,
    });
  });

  it("edits a step, clears the description, and keeps untouched fields", async () => {
    const { calls } = setupFetch();
    const { container } = await renderPanel();
    expect(container.textContent).toContain("Shop work");
    await act(async () => { buttonByText(container, "Edit").click(); });
    expect(container.querySelector('input[aria-label="Step title"]').value).toBe("Fabricate pipe spool");
    setInput(container, "Description", "");
    await submitForm(container, "Save changes");
    expect(container.textContent).toContain("Work step updated");
    const patch = calls.find((c) => c.method === "PATCH");
    const body = JSON.parse(patch.body);
    expect(body).toMatchObject({ expectedVersion: 1, description: null });
    expect(body).toMatchObject({ title: "Fabricate pipe spool", craftLabel: "Pipefitter" });
    await waitFor(() => {
      expect(container.textContent).not.toContain("Shop work");
      expect(container.textContent).toContain("Pipefitter");
    });
  });

  it("retires a step only with a reason", async () => {
    const { calls } = setupFetch();
    const { container } = await renderPanel();
    await act(async () => { buttonByText(container, "Retire").click(); });
    expect(buttonByText(container, "Retire this step").disabled).toBe(true);
    setInput(container, "Reason for retiring", "No longer needed");
    await act(async () => { buttonByText(container, "Retire this step").click(); });
    await act(async () => {});
    expect(container.textContent).toContain("Work step retired");
    const retire = calls.find((c) => c.url.endsWith("/retire"));
    expect(JSON.parse(retire.body)).toMatchObject({ expectedVersion: 1, reason: "No longer needed" });
    // The retired step leaves the active list (its name still shows
    // in the confirmation and in the "Replaces" dropdown — both are
    // correct), and the next step closes the gap to #1.
    await waitFor(() => {
      const rows = stepRows(container);
      expect(rows).toHaveLength(1);
      expect(stepCells(rows[0])[0].textContent).toContain("#1");
      expect(stepCells(rows[0])[1].textContent).toContain("Install supports");
    });
  });

  it("moves a step down with a single-step move and the generation guard", async () => {
    const { calls } = setupFetch();
    const { container } = await renderPanel();
    await act(async () => { buttonByAriaLabel(container, "Move Fabricate pipe spool down").click(); });
    await act(async () => {});
    expect(container.textContent).toContain("Schedule order updated");
    const move = calls.find((c) => c.url.endsWith("/move"));
    expect(JSON.parse(move.body)).toMatchObject({
      targetSequenceNo: 2,
      expectedGeneration: 2,
    });
    // A move never submits a full permutation: no reorder call at all.
    expect(calls.some((c) => c.url.endsWith("/reorder"))).toBe(false);
    await waitFor(() => {
      const rows = stepRows(container);
      expect(stepCells(rows[0])[0].textContent).toContain("#1");
      expect(stepCells(rows[0])[1].textContent).toContain("Install supports");
      expect(stepCells(rows[1])[0].textContent).toContain("#2");
      expect(stepCells(rows[1])[1].textContent).toContain("Fabricate pipe spool");
    });
  });

  it("D21: disables Move up/down at the list boundary instead of a silent no-op", async () => {
    setupFetch();
    const { container } = await renderPanel();
    await waitFor(() => { expect(stepRows(container)).toHaveLength(2); });
    // First step: up is disabled (nothing above it); down is enabled.
    expect(buttonByAriaLabel(container, "Move Fabricate pipe spool up").disabled).toBe(true);
    expect(buttonByAriaLabel(container, "Move Fabricate pipe spool down").disabled).toBe(false);
    // Last step: down is disabled (nothing below it); up is enabled.
    expect(buttonByAriaLabel(container, "Move Install supports down").disabled).toBe(true);
    expect(buttonByAriaLabel(container, "Move Install supports up").disabled).toBe(false);
  });

  it("D21: a single-step list disables both Move up and Move down", async () => {
    setupFetch({ list: [STEP_1] });
    const { container } = await renderPanel();
    await waitFor(() => { expect(stepRows(container)).toHaveLength(1); });
    expect(buttonByAriaLabel(container, "Move Fabricate pipe spool up").disabled).toBe(true);
    expect(buttonByAriaLabel(container, "Move Fabricate pipe spool down").disabled).toBe(true);
  });

  it("loads a 201-step schedule completely and moves without a permutation", async () => {
    const many = Array.from({ length: 201 }, (_, i) => ({
      ...STEP_1, id: `forge_wps_${i + 1}`, title: `Step ${i + 1}`, sequenceNo: i + 1,
    }));
    const { calls } = setupFetch({ list: many });
    const { container } = await renderPanel();
    await waitFor(() => {
      expect(stepRows(container)).toHaveLength(201);
      const last = stepRows(container)[200];
      expect(stepCells(last)[0].textContent).toContain("#201");
      expect(stepCells(last)[1].textContent).toContain("Step 201");
    });
    // The active list was paged exhaustively (100 + 100 + 1), and
    // the retired list was fetched separately — never one capped
    // request standing for the whole schedule.
    const listCalls = calls.filter((c) => c.method === "GET" && c.url.includes("/work-steps?"));
    expect(listCalls.map((c) => new URL(c.url, "https://test").searchParams.get("offset"))).toEqual(["0", "100", "200", "0"]);
    await act(async () => { buttonByAriaLabel(container, "Move Step 1 down").click(); });
    await act(async () => {});
    const move = calls.find((c) => c.url.endsWith("/move"));
    expect(JSON.parse(move.body)).toMatchObject({ targetSequenceNo: 2, expectedGeneration: 2 });
    expect(calls.some((c) => c.url.endsWith("/reorder"))).toBe(false);
    await waitFor(() => {
      const rows = stepRows(container);
      expect(stepCells(rows[0])[1].textContent).toContain("Step 2");
      expect(stepCells(rows[1])[1].textContent).toContain("Step 1");
    });
  });

  it("keeps retired supersession candidates visible past 200 total rows", async () => {
    const active = Array.from({ length: 150 }, (_, i) => ({
      ...STEP_1, id: `forge_wps_a${i + 1}`, title: `Active ${i + 1}`, sequenceNo: i + 1,
    }));
    const retired = Array.from({ length: 60 }, (_, i) => ({
      ...STEP_1, id: `forge_wps_r${i + 1}`, title: `Retired ${i + 1}`,
      sequenceNo: 151 + i, version: 2, retiredAt: "t2", retiredBy: "user_1",
    }));
    setupFetch({ list: [...active, ...retired] });
    const { container } = await renderPanel();
    await waitFor(() => {
      expect(stepRows(container)).toHaveLength(150);
      const last = stepRows(container)[149];
      expect(stepCells(last)[0].textContent).toContain("#150");
      expect(stepCells(last)[1].textContent).toContain("Active 150");
    });
    // All 60 retired steps are fetched on their own pages, so the
    // last one is still offered as a supersession candidate — under
    // the old single capped fetch it would have been cut off.
    const supersedes = container.querySelector("#step-supersedes");
    expect(supersedes.textContent).toContain("#210 Retired 60");
  });

  it("pages history with a visible Show more control", async () => {
    const manyRevisions = Array.from({ length: 51 }, (_, i) => ({
      id: `forge_wpsr_${i + 1}`, version: i + 1, action: "create",
      recordedAt: "2026-11-07T10:00:00Z", reason: null, oldValues: null,
      newValues: { title: `Step ${i + 1}`, sequence_no: i + 1, version: i + 1 },
    }));
    const { calls } = setupFetch({ revisions: manyRevisions });
    const { container } = await renderPanel();
    await act(async () => { buttonByText(container, "History").click(); });
    await act(async () => {});
    expect(container.textContent).toContain("version 50");
    expect(container.textContent).not.toContain("version 51");
    expect(buttonByText(container, "Show more history")).not.toBe(undefined);
    await act(async () => { buttonByText(container, "Show more history").click(); });
    await act(async () => {});
    await waitFor(() => {
      expect(container.textContent).toContain("version 51");
    });
    expect(buttonByText(container, "Show more history")).toBe(undefined);
    // Every page is requested at the same fixed size with a growing
    // offset — never a cumulative limit.
    const revisionCalls = calls.filter((c) => c.url.includes("/revisions?"));
    expect(revisionCalls.map((c) => new URL(c.url, "https://test").searchParams.get("limit"))).toEqual(["50", "50", "50"]);
    expect(revisionCalls.map((c) => new URL(c.url, "https://test").searchParams.get("offset"))).toEqual(["0", "0", "50"]);
  });

  it("reaches the final step revision past 200 rows without ever exceeding the page limit", async () => {
    const manyRevisions = Array.from({ length: 201 }, (_, i) => ({
      id: `forge_wpsr_${i + 1}`, version: i + 1, action: "create",
      recordedAt: "2026-11-07T10:00:00Z", reason: null, oldValues: null,
      newValues: { title: `Step ${i + 1}`, sequence_no: i + 1, version: i + 1 },
    }));
    const { calls } = setupFetch({ revisions: manyRevisions });
    const { container } = await renderPanel();
    await act(async () => { buttonByText(container, "History").click(); });
    await act(async () => {});
    // Four more pages: 50 → 100 → 150 → 200 → 201 rows. Under the
    // old cumulative limit the fifth page would have requested
    // limit=250 and failed with 400, leaving the last row unreachable.
    for (const version of [100, 150, 200, 201]) {
      await waitFor(() => {
        expect(buttonByText(container, "Show more history")).not.toBe(undefined);
      });
      await act(async () => { buttonByText(container, "Show more history").click(); });
      await waitFor(() => {
        expect(container.textContent).toContain(`version ${version}`);
      });
    }
    expect(buttonByText(container, "Show more history")).toBe(undefined);
    const revisionCalls = calls.filter((c) => c.url.includes("/revisions?"));
    expect(revisionCalls.length).toBeGreaterThan(0);
    expect(revisionCalls.every((c) => new URL(c.url, "https://test").searchParams.get("limit") === "50")).toBe(true);
    expect(revisionCalls.some((c) => new URL(c.url, "https://test").searchParams.get("offset") === "200")).toBe(true);
  });

  it("reaches the final link revision past 200 rows", async () => {
    const manyLinkRevisions = Array.from({ length: 201 }, (_, i) => ({
      id: `forge_wplr_${i + 1}`, version: i + 1, action: "create",
      recordedAt: "2026-11-07T10:00:00Z", reason: null,
      oldValues: null, newValues: { drawing_id: "dwg_1" },
    }));
    const { calls } = setupFetch({ list: [STEP_1], linkRevisions: manyLinkRevisions });
    const { container } = await renderPanel();
    await act(async () => { buttonByText(container, "Drawings").click(); });
    await act(async () => {});
    // The link's History button is the last "History" button in the
    // panel — the step's own History button comes first.
    const linkHistoryButton = () => [...container.querySelectorAll("button")]
      .filter((b) => b.textContent.trim() === "History").at(-1);
    await act(async () => { linkHistoryButton().click(); });
    await act(async () => {});
    for (const version of [100, 150, 200, 201]) {
      await waitFor(() => {
        expect(buttonByText(container, "Show more history")).not.toBe(undefined);
      });
      await act(async () => { buttonByText(container, "Show more history").click(); });
      await waitFor(() => {
        expect(container.textContent).toContain(`version ${version}`);
      });
    }
    expect(buttonByText(container, "Show more history")).toBe(undefined);
    const linkRevisionCalls = calls.filter((c) => c.url.includes("/drawings/forge_wpsl_1/revisions?"));
    expect(linkRevisionCalls.length).toBeGreaterThan(0);
    expect(linkRevisionCalls.every((c) => new URL(c.url, "https://test").searchParams.get("limit") === "50")).toBe(true);
    expect(linkRevisionCalls.some((c) => new URL(c.url, "https://test").searchParams.get("offset") === "200")).toBe(true);
  });

  it("reaches the final drawing link past 200 rows", async () => {
    const manyLinks = Array.from({ length: 201 }, (_, i) => ({
      ...LINK_1, id: `forge_wpsl_${i + 1}`, refinementNote: `Link ${i + 1}`,
      drawingId: "dwg_1", originalDrawingId: "dwg_1", drawing: DRAWINGS[0],
    }));
    const { calls } = setupFetch({ list: [STEP_1], links: manyLinks });
    const { container } = await renderPanel();
    await act(async () => { buttonByText(container, "Drawings").click(); });
    await act(async () => {});
    for (const note of ["Link 100", "Link 150", "Link 200", "Link 201"]) {
      await waitFor(() => {
        expect(buttonByText(container, "Show more drawings")).not.toBe(undefined);
      });
      await act(async () => { buttonByText(container, "Show more drawings").click(); });
      await waitFor(() => {
        expect(container.textContent).toContain(note);
      });
    }
    expect(buttonByText(container, "Show more drawings")).toBe(undefined);
    const linkCalls = calls.filter((c) => c.url.includes("/forge_wps_1/drawings?"));
    expect(linkCalls.length).toBeGreaterThan(0);
    expect(linkCalls.every((c) => new URL(c.url, "https://test").searchParams.get("limit") === "50")).toBe(true);
    expect(linkCalls.some((c) => new URL(c.url, "https://test").searchParams.get("offset") === "200")).toBe(true);
  });

  it("shows history on demand", async () => {
    setupFetch();
    const { container } = await renderPanel();
    await act(async () => { buttonByText(container, "History").click(); });
    await act(async () => {});
    expect(container.textContent).toContain("Added");
    expect(container.textContent).toContain("version 1");
  });

  it("links a drawing to a step and shows it", async () => {
    const { calls } = setupFetch({ list: [STEP_2] });
    const { container } = await renderPanel();
    await act(async () => { buttonByText(container, "Drawings").click(); });
    await act(async () => {});
    expect(container.textContent).toContain("No drawings linked yet.");
    setInput(container, "Drawing to link", "dwg_1");
    setInput(container, "Refinement note", "Per P&ID rev C");
    await submitForm(container, "Link drawing");
    const post = calls.find((c) => c.method === "POST" && c.url.endsWith("/drawings"));
    expect(JSON.parse(post.body)).toMatchObject({ drawingId: "dwg_1", refinementNote: "Per P&ID rev C" });
    await waitFor(() => {
      expect(container.textContent).toContain("P-101 (p_id)");
    });
  });

  it("shows a linked drawing from the start", async () => {
    setupFetch();
    const { container } = await renderPanel();
    await act(async () => { buttonByText(container, "Drawings").click(); });
    await act(async () => {});
    expect(container.textContent).toContain("P-101 (p_id) — Main line");
    expect(container.textContent).toContain("Per P&ID rev C");
  });

  it("shows the drawing review badge next to a linked drawing (slice 7)", async () => {
    setupFetch();
    const { container } = await renderPanel();
    await act(async () => { buttonByText(container, "Drawings").click(); });
    await act(async () => {});
    await act(async () => {});
    // An IFA link is preliminary — it never authorizes construction use.
    expect(container.textContent).toContain("Drawing: IFA — In review");
    expect(container.textContent).toContain("preliminary");
  });

  it("hides retired steps unless asked, and offers them as supersession candidates", async () => {
    setupFetch({ list: [STEP_1, STEP_2, RETIRED_STEP] });
    const { container } = await renderPanel();
    expect(container.textContent).toContain("Fabricate pipe spool");
    // The retired step is not a list row — though its name does
    // appear in the "Replaces" dropdown, which is how a replacement
    // step is authored.
    expect(stepRows(container).some((row) => row.textContent.includes("Old plan"))).toBe(false);
    await act(async () => {
      container.querySelector('input[type="checkbox"]').click();
    });
    await act(async () => {});
    expect(stepRows(container).some((row) => row.textContent.includes("Old plan"))).toBe(true);
    const supersedes = container.querySelector("#step-supersedes");
    expect(supersedes.textContent).toContain("#3 Old plan");
  });

  it("creates a step by typing in a blank row, with the server assigning its number", async () => {
    const { calls } = setupFetch({ list: [] });
    const { container } = await renderPanel();
    const blankTitle = container.querySelector('[aria-label="Title for new step row 1"]');
    expect(blankTitle.textContent).toContain("New step title");
    await act(async () => {
      blankTitle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    const editor = container.querySelector('input[aria-label="Title for new step row 1"]');
    setInput(container, "Title for new step row 1", "Set pipe");
    await act(async () => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await act(async () => {});
    expect(container.textContent).toContain("Work step added");
    const post = calls.find((c) => c.method === "POST" && c.url.includes("/work-steps") && !c.url.includes("/reorder"));
    expect(JSON.parse(post.body)).toMatchObject({ title: "Set pipe" });
    await waitFor(() => {
      const rows = stepRows(container);
      expect(rows).toHaveLength(1);
      expect(stepCells(rows[0])[0].textContent).toContain("#1");
      expect(stepCells(rows[0])[1].textContent).toContain("Set pipe");
    });
  });

  it("edits a step title in the grid through the existing PATCH", async () => {
    const { calls } = setupFetch();
    const { container } = await renderPanel();
    const titleCell = container.querySelector('[aria-label="Title for step 1"]');
    await act(async () => {
      titleCell.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    setInput(container, "Title for step 1", "Fabricate pipe spool (revised)");
    const editor = container.querySelector('input[aria-label="Title for step 1"]');
    await act(async () => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await act(async () => {});
    expect(container.textContent).toContain("Work step updated");
    const patch = calls.find((c) => c.method === "PATCH");
    expect(JSON.parse(patch.body)).toMatchObject({
      expectedVersion: 1, title: "Fabricate pipe spool (revised)",
    });
  });

  it("shows the plain-words unavailable message while the migration is unapplied", async () => {
    setupFetch({
      listStatus: 503,
      listError: "Work steps aren't available yet — the database change for this feature hasn't been applied.",
    });
    const { container } = await renderPanel();
    expect(container.textContent).toContain("Work steps aren't available yet");
  });
});

describe("WorkPackageSteps D4 craft drill", () => {
  it("narrows the grid to one craft, counts the reached rows, and clears back to all", async () => {
    setupFetch();
    const onClear = vi.fn();
    const onBack = vi.fn();
    const { container } = await renderPanel({ craftFilter: "pipefitter", onClearCraftFilter: onClear, onBackToDashboard: onBack });
    const banner = container.querySelector('[data-testid="steps-craft-filter-banner"]');
    expect(banner).not.toBeNull();
    expect(banner.textContent).toContain("Showing only Pipefitter — 1 of 2 steps.");
    expect(stepRows(container).map((row) => row.getAttribute("data-step-id"))).toEqual(["forge_wps_1"]);
    // Blank quick-add rows hide while filtered — a new step typed there
    // would not match the filter and would look lost.
    expect(container.querySelectorAll("[data-blank-row]").length).toBe(0);
    // Reordering is disabled while filtered — the visible neighbors are
    // not the step's real neighbors.
    expect(buttonByAriaLabel(container, "Move Fabricate pipe spool up").disabled).toBe(true);
    expect(buttonByAriaLabel(container, "Move Fabricate pipe spool down").disabled).toBe(true);
    act(() => {
      buttonByText(container, "Show all steps").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onClear).toHaveBeenCalledTimes(1);
    act(() => {
      buttonByText(container, "Back to dashboard").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("rejects a pattern-valid craft key that names no loaded craft — full grid, no echo, focus cleared", async () => {
    setupFetch();
    const onClear = vi.fn();
    const { container } = await renderPanel({ craftFilter: "electrician", onClearCraftFilter: onClear });
    // The invented key matches no loaded craft group, so the focus is
    // rejected: the full grid stays visible and the raw URL token is
    // never rendered — not in a banner, not as an empty-filter state.
    expect(container.querySelector('[data-testid="steps-craft-filter-banner"]')).toBeNull();
    expect(stepRows(container)).toHaveLength(2);
    expect(container.textContent).not.toContain("electrician");
    expect(onClear).toHaveBeenCalledTimes(1);
  });
});
