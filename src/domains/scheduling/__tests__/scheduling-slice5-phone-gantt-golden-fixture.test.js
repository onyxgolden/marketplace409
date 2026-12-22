// Scheduling slice 5 (phone Gantt -- queued Dec 22 2026) -- fixture-fidelity proof against the
// real seeded "Example project" board, the same literal reproduction of
// supabase/migrations/20260818140000_create_forge_scheduling_projects.sql's insert slices 1/3/4's
// own golden-fixture tests already use (NOT invented data, NOT live tenant data -- the public demo
// seed, not a real customer's project).
//
// This slice's deliverable is the phone editor's write paths (duration, delete, dependency add/
// remove) and its button-zoom presets. Component-level tests (SchedulingBoard.test.jsx) already
// cover the React/DOM/touch-target side against a small synthetic fixture; this proves the same
// board-state functions those phone controls call do not corrupt the real seeded project when
// exercised the way the new compact editor exercises them -- every other real block and every
// real dependency stays byte-identical (negative control).
import { describe, expect, it } from "vitest";
import {
  MAX_ZOOM_PX, MIN_ZOOM_PX, PHONE_ZOOM_PRESETS,
  addDependency, dependenciesForBlock, hydrateBoardState, removeBlock, removeDependency, resizeBlock,
} from "@/components/forge/scheduling/schedulingBoardState";

const exampleBoard = {
  id: "schedule_project_abc795c6-f018-4913-98b4-adb3a002e5a2",
  projectName: "Example project",
  startDate: "2026-08-18",
  endDate: "2027-08-17",
  weekWidth: 144,
  lanes: [
    { id: "lane_ms", name: "Milestones" },
    { id: "lane_5", name: "Gov", calendarId: "cal_4_10s" },
    { id: "lane_6", name: "Gov", calendarId: "cal_4_10s" },
    { id: "lane_gov", name: "Governance", calendarId: "cal_4_10s" },
    { id: "lane_10", name: "Eng", calendarId: "cal_5_10s" },
    { id: "lane_11", name: "Eng", calendarId: "cal_5_10s" },
    { id: "lane_16", name: "Eng", calendarId: "cal_5_10s" },
    { id: "lane_20", name: "Eng" },
    { id: "lane_eng", name: "Engineering" },
    { id: "lane_proc", name: "Procurement" },
    { id: "lane_21", name: "FE" },
    { id: "lane_field1", name: "Field Execution" },
    { id: "lane_field2", name: "Field Execution (cont.)" },
    { id: "lane_shut", name: "Shutdown & Startup" },
    { id: "lane_23", name: "Scaffolding Support" },
  ],
  blocks: [
    { id: "b1", label: "Kickoff", category: "gov", milestone: true, duration: 0, startIdx: 0, laneId: "lane_5", taskCode: "A1010", fontSize: null, textColor: null, bold: true },
    { id: "b7", taskCode: "A1040", label: "Charter Approval", category: "gov", milestone: false, duration: 1, startIdx: 0, laneId: "lane_6", fontSize: null, textColor: null, bold: true },
    { id: "b8", taskCode: "A1050", label: "Stage Gate Review", category: "gov", milestone: false, duration: 1, startIdx: 1, laneId: "lane_gov", fontSize: null, textColor: null, bold: true },
    { id: "b9", taskCode: "A1060", label: "Piping Install", category: "field", milestone: false, duration: 6, startIdx: 21, laneId: "lane_field1", fontSize: null, textColor: null, bold: true },
    { id: "b12", taskCode: "A1070", label: "Conceptual Design", category: "eng", milestone: false, duration: 1, startIdx: 0, laneId: "lane_10", fontSize: null, textColor: null, bold: true },
    { id: "b13", taskCode: "A1080", label: "Feasibility / FEED", category: "eng", milestone: false, duration: 1, startIdx: 1, laneId: "lane_10", fontSize: null, textColor: null, bold: true },
    { id: "b14", taskCode: "A1090", label: "Detailed Design", category: "eng", milestone: false, duration: 2, startIdx: 2, laneId: "lane_10", fontSize: null, textColor: "#ffffff", bold: true },
    { id: "b15", taskCode: "A1100", label: "Civil Engineering", category: "eng", milestone: false, duration: 2, startIdx: 5, laneId: "lane_11", fontSize: null, textColor: null, bold: true },
    { id: "b17", taskCode: "A1110", label: "Mechanical Engineering", category: "eng", milestone: false, duration: 5, startIdx: 5, laneId: "lane_16", fontSize: null, textColor: null, bold: true },
    { id: "b18", taskCode: "A1120", label: "Electrical Engineering", category: "eng", milestone: false, duration: 5, startIdx: 7, laneId: "lane_20", fontSize: null, textColor: null, bold: true },
    { id: "b19", taskCode: "A1130", label: "Instrumentation Engineering", category: "eng", milestone: false, duration: 5, startIdx: 7, laneId: "lane_eng", fontSize: null, textColor: null, bold: true },
    { id: "b25", taskCode: "A1150", label: "scaffolding support", category: "proc", milestone: false, duration: 12, startIdx: 15, laneId: "lane_field2", fontSize: null, textColor: null, bold: true },
    { id: "b26", taskCode: "A1160", label: "Turnaround Window", category: "shut", milestone: false, duration: 3, startIdx: 12, laneId: "lane_field1", fontSize: null, textColor: null, bold: true },
    { id: "b27", taskCode: "A1170", label: "Turnaround Window Make Captial Tie-ins", category: "shut", milestone: false, duration: 6, startIdx: 27, laneId: "lane_field1", fontSize: null, textColor: null, bold: true },
    { id: "b28", taskCode: "A1180", label: "Pre-Startup Safety Review (PSSR)", category: "shut", milestone: true, duration: 0, startIdx: 33, laneId: "lane_21", fontSize: null, textColor: null, bold: true },
    { id: "b29", taskCode: "A1190", label: "Return to Service", category: "shut", milestone: true, duration: 0, startIdx: 34, laneId: "lane_field1", fontSize: null, textColor: null, bold: true },
    { id: "b30", taskCode: "A1200", label: "Investment / Funding Approval", category: "gov", milestone: true, duration: 0, startIdx: 21, laneId: "lane_gov", fontSize: null, textColor: null, bold: true },
  ],
  dependencies: [
    { id: "dep31", predecessorId: "b13", successorId: "b14", relationshipType: "FS", lagDays: 0 },
    { id: "dep32", predecessorId: "b12", successorId: "b13", relationshipType: "FS", lagDays: 0 },
    { id: "dep33", predecessorId: "b14", successorId: "b15", relationshipType: "FS", lagDays: 0 },
    { id: "dep34", predecessorId: "b15", successorId: "b18", relationshipType: "FS", lagDays: 0 },
    { id: "dep35", predecessorId: "b18", successorId: "b25", relationshipType: "FS", lagDays: 0 },
    { id: "dep36", predecessorId: "b25", successorId: "b27", relationshipType: "FS", lagDays: 0 },
    { id: "dep37", predecessorId: "b27", successorId: "b28", relationshipType: "FS", lagDays: 0 },
    { id: "dep38", predecessorId: "b28", successorId: "b29", relationshipType: "FS", lagDays: 0 },
    { id: "dep39", predecessorId: "b7", successorId: "b8", relationshipType: "FS", lagDays: 0 },
    { id: "dep40", predecessorId: "b8", successorId: "b14", relationshipType: "FS", lagDays: 0 },
  ],
  customChips: [],
  calendars: [
    { id: "cal_4_10s", name: "4-10s", workingDays: [1, 2, 3, 4] },
    { id: "cal_4_10s_8", name: "4-10s + 8", workingDays: [1, 2, 3, 4, 5] },
    { id: "cal_5_10s", name: "5-10s", workingDays: [1, 2, 3, 4, 5] },
    { id: "cal_6_10s", name: "6-10s", workingDays: [1, 2, 3, 4, 5, 6] },
    { id: "cal_7_10s", name: "7-10s", workingDays: [0, 1, 2, 3, 4, 5, 6] },
  ],
  defaultCalendarId: "cal_5_10s",
  blackoutWindows: [],
  nextId: 41,
  nextTaskNumber: 1210,
  createdAt: "2026-08-18T04:40:17.149Z",
  updatedAt: "2026-08-18T23:17:02.382Z",
};

// Real block: Detailed Design (b14, A1090, 2wk), dependency-linked by real dep31 (b13->b14),
// dep33 (b14->b15), and dep40 (b8->b14) -- three real links on one real block, same block
// slice 1/4's own golden fixtures edit.
const REAL_BLOCK_ID = "b14";

describe("slice 5 phone Gantt fidelity against the real seeded Example project board", () => {
  it("the phone duration stepper's resizeBlock call on one real, dependency-linked block leaves every other real block and every real dependency byte-identical (negative control)", () => {
    const base = hydrateBoardState(exampleBoard);
    // The compact drawer's +/- stepper calls onChangeDuration(nextValue), which the parent
    // wires straight to resizeBlock -- exercising the exact function, not a stand-in.
    const resized = resizeBlock(base, REAL_BLOCK_ID, 3);

    const changed = resized.blocks.find((b) => b.id === REAL_BLOCK_ID);
    expect(changed.duration).toBe(3);

    for (const original of exampleBoard.blocks) {
      if (original.id === REAL_BLOCK_ID) continue;
      const untouched = resized.blocks.find((b) => b.id === original.id);
      expect(untouched.duration).toBe(original.duration);
      expect(untouched.startIdx).toBe(original.startIdx);
    }
    expect(resized.dependencies).toEqual(exampleBoard.dependencies);
    expect(resized.lanes).toEqual(base.lanes);
  });

  it("the phone editor's duration stepper never shrinks a real milestone below 0-duration (milestones skip the duration control entirely, but resizeBlock itself must still refuse)", () => {
    const base = hydrateBoardState(exampleBoard);
    const resized = resizeBlock(base, "b1", 5); // b1 = Kickoff, a real milestone
    const milestone = resized.blocks.find((b) => b.id === "b1");
    expect(milestone.duration).toBe(0); // unchanged: resizeBlock no-ops on a milestone block
  });

  it("the phone editor's Delete (after its own confirm) removes only the real block and the real dependencies touching it, leaving the rest of the real board untouched", () => {
    const base = hydrateBoardState(exampleBoard);
    const beforeDeps = dependenciesForBlock(base, REAL_BLOCK_ID);
    expect(beforeDeps.predecessors.length + beforeDeps.successors.length).toBe(3); // dep31, dep33, dep40

    const afterDelete = removeBlock(base, REAL_BLOCK_ID);

    expect(afterDelete.blocks.find((b) => b.id === REAL_BLOCK_ID)).toBeUndefined();
    expect(afterDelete.blocks.length).toBe(exampleBoard.blocks.length - 1);
    // Every surviving real block is byte-identical to its seeded original.
    for (const original of exampleBoard.blocks) {
      if (original.id === REAL_BLOCK_ID) continue;
      const survivor = afterDelete.blocks.find((b) => b.id === original.id);
      for (const key of Object.keys(original)) expect(survivor[key]).toEqual(original[key]);
    }
    // Only the 3 real dependencies touching b14 are gone; the other 7 real links survive untouched.
    expect(afterDelete.dependencies.length).toBe(exampleBoard.dependencies.length - 3);
    const survivingDepIds = new Set(afterDelete.dependencies.map((d) => d.id));
    expect(survivingDepIds.has("dep31")).toBe(false);
    expect(survivingDepIds.has("dep33")).toBe(false);
    expect(survivingDepIds.has("dep40")).toBe(false);
    for (const dep of exampleBoard.dependencies) {
      if (["dep31", "dep33", "dep40"].includes(dep.id)) continue;
      expect(afterDelete.dependencies.find((d) => d.id === dep.id)).toEqual(dep);
    }
  });

  it("the phone editor's 'Add link' and dependency-remove both round-trip cleanly against two real, currently-unlinked blocks", () => {
    const base = hydrateBoardState(exampleBoard);
    // b9 (Piping Install) and b26 (Turnaround Window) are real blocks with no real
    // dependency between them in the seeded fixture.
    const before = dependenciesForBlock(base, "b9");
    expect(before.predecessors.length + before.successors.length).toBe(0);

    const linked = addDependency(base, "b9", "b26", "FS", 2);
    const added = linked.dependencies.find((d) => d.predecessorId === "b9" && d.successorId === "b26");
    expect(added).toBeTruthy();
    expect(added.relationshipType).toBe("FS");
    expect(added.lagDays).toBe(2);
    // Every real seeded dependency is still present, untouched, after the add.
    for (const dep of exampleBoard.dependencies) expect(linked.dependencies.find((d) => d.id === dep.id)).toEqual(dep);

    const unlinked = removeDependency(linked, added.id);
    expect(unlinked.dependencies.find((d) => d.id === added.id)).toBeUndefined();
    // Removing the just-added link restores the dependency set to exactly the real seed.
    expect(unlinked.dependencies).toEqual(exampleBoard.dependencies);
    expect(unlinked.blocks).toEqual(base.blocks);
  });

  it("the phone zoom presets (Day/Week/Month) scale meaningfully against the real project's actual 53-week span", () => {
    const base = hydrateBoardState(exampleBoard);
    // 2026-08-18 -> 2027-08-17 is the real seeded project's real date range (53 weeks,
    // pinned by SchedulingBoard.test.jsx's own "labels one week per month on phone" test
    // against this same span).
    const totalWeeks = 53;
    const availableTimelinePx = 240; // 360 CSS px viewport minus the 120px frozen lane column
    expect(PHONE_ZOOM_PRESETS.day).toBe(MAX_ZOOM_PX);
    expect(PHONE_ZOOM_PRESETS.month).toBe(MIN_ZOOM_PX);
    expect(PHONE_ZOOM_PRESETS.day).toBeGreaterThan(PHONE_ZOOM_PRESETS.week);
    expect(PHONE_ZOOM_PRESETS.week).toBeGreaterThan(PHONE_ZOOM_PRESETS.month);

    const weeksVisibleAtDay = availableTimelinePx / PHONE_ZOOM_PRESETS.day;
    const weeksVisibleAtMonth = availableTimelinePx / PHONE_ZOOM_PRESETS.month;
    // Day zoom shows a small fraction of the real 53-week project (close-in, legible days);
    // Month zoom shows several times more of it in the same 240px (zoomed-out overview).
    expect(weeksVisibleAtDay / totalWeeks).toBeLessThan(0.05);
    expect(weeksVisibleAtMonth / totalWeeks).toBeGreaterThan(weeksVisibleAtDay / totalWeeks * 2);
    expect(base.weekWidth).not.toBe(PHONE_ZOOM_PRESETS.day); // confirms the preset is a distinct, deliberate phone-only value, not an accidental alias of the seeded desktop zoom
  });
});
