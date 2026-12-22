// Pure, framework-agnostic state helpers for the scheduling wall-board.
// Ported from docs/scheduling/prototype.html, made immutable per FORGE_CONSTITUTION.md
// Rule 6 (the prototype mutated `state` directly; every helper here returns a new object).
// This is local-component-state only for now — no Supabase reads/writes (see SPEC.md phase 2).

export const CATEGORY_COLORS = Object.freeze({
  gov: "#7c5cff", eng: "#0fa38f", proc: "#dd9a2e", field: "#2f6fed", shut: "#e0483f",
});
export const CATEGORY_NAMES = Object.freeze({
  gov: "Project Governance", eng: "Project Engineering", proc: "Procurement",
  field: "Field Execution", shut: "Shutdown & Startup",
});
export const MILESTONE_COLOR = "#f0b429";

export const DEFAULT_CHIPS = Object.freeze([
  { label: "Kickoff", category: "gov", durationWeeks: 0, milestone: true },
  { label: "Charter Approval", category: "gov", durationWeeks: 1, milestone: false },
  { label: "Stage Gate Review", category: "gov", durationWeeks: 1, milestone: false },
  { label: "Investment / Funding Approval", category: "gov", durationWeeks: 0, milestone: true },
  { label: "Steering Committee Review", category: "gov", durationWeeks: 1, milestone: false },
  { label: "Management of Change (MOC)", category: "gov", durationWeeks: 2, milestone: false },
  { label: "Conceptual Design", category: "eng", durationWeeks: 4, milestone: false },
  { label: "Feasibility / FEED", category: "eng", durationWeeks: 6, milestone: false },
  { label: "Detailed Design", category: "eng", durationWeeks: 8, milestone: false },
  { label: "Civil Engineering", category: "eng", durationWeeks: 5, milestone: false },
  { label: "Mechanical Engineering", category: "eng", durationWeeks: 5, milestone: false },
  { label: "Electrical Engineering", category: "eng", durationWeeks: 5, milestone: false },
  { label: "Instrumentation Engineering", category: "eng", durationWeeks: 5, milestone: false },
  { label: "Process Engineering", category: "eng", durationWeeks: 5, milestone: false },
  { label: "RFQ Issued", category: "proc", durationWeeks: 0, milestone: true },
  { label: "Bid Evaluation", category: "proc", durationWeeks: 3, milestone: false },
  { label: "PO Issued", category: "proc", durationWeeks: 0, milestone: true },
  { label: "Long-Lead Equipment Fabrication", category: "proc", durationWeeks: 12, milestone: false },
  { label: "Vendor Data Review", category: "proc", durationWeeks: 4, milestone: false },
  { label: "Equipment Delivery", category: "proc", durationWeeks: 0, milestone: true },
  { label: "Site Mobilization", category: "field", durationWeeks: 0, milestone: true },
  { label: "Civil / Foundations", category: "field", durationWeeks: 4, milestone: false },
  { label: "Structural Steel", category: "field", durationWeeks: 5, milestone: false },
  { label: "Piping Install", category: "field", durationWeeks: 6, milestone: false },
  { label: "Electrical Install", category: "field", durationWeeks: 5, milestone: false },
  { label: "Instrumentation Install", category: "field", durationWeeks: 4, milestone: false },
  { label: "Mechanical Install", category: "field", durationWeeks: 5, milestone: false },
  { label: "Insulation & Paint", category: "field", durationWeeks: 3, milestone: false },
  { label: "Turnaround Window", category: "shut", durationWeeks: 3, milestone: false },
  { label: "Pre-Job Safety Walkdown", category: "shut", durationWeeks: 1, milestone: false },
  { label: "Commissioning", category: "shut", durationWeeks: 3, milestone: false },
  { label: "Startup", category: "shut", durationWeeks: 2, milestone: false },
  { label: "Pre-Startup Safety Review (PSSR)", category: "shut", durationWeeks: 0, milestone: true },
  { label: "Return to Service", category: "shut", durationWeeks: 0, milestone: true },
]);

export const DEFAULT_LANES = Object.freeze([
  { id: "lane_ms", name: "Milestones" },
  { id: "lane_gov", name: "Governance" },
  { id: "lane_eng", name: "Engineering" },
  { id: "lane_proc", name: "Procurement" },
  { id: "lane_field1", name: "Field Execution" },
  { id: "lane_field2", name: "Field Execution (cont.)" },
  { id: "lane_shut", name: "Shutdown & Startup" },
].map((lane) => Object.freeze({ ...lane })));

// Every template reuses the same 5 category slots (fixed colors, see CATEGORY_COLORS) with
// different display names and lane sets appropriate to that kind of project -- e.g. "proc"
// means long-lead equipment procurement for a capital project, but land/lot purchasing for
// a new-build home. This keeps all the existing category-keyed rendering (palette grouping,
// block colors, the custom-chip category dropdown) working unchanged across templates; only
// the labels and starter content differ, both carried on the board itself once created (see
// defaultBoardState) so a project stays self-contained even if this registry changes later.
function lanes(...names) {
  return Object.freeze(names.map((name, i) => Object.freeze({ id: `lane_${i}`, name })));
}
function chip(label, category, durationWeeks, milestone = false) {
  return Object.freeze({ label, category, durationWeeks: milestone ? 0 : durationWeeks, milestone });
}

export const PROJECT_TEMPLATES = Object.freeze([
  Object.freeze({
    id: "standard", name: "Standard Project",
    description: "A domain-neutral starting point -- planning, design, procurement, execution, and closeout -- for anything the other templates don't fit.",
    categoryNames: Object.freeze({
      gov: "Planning & Approvals", eng: "Design & Engineering", proc: "Procurement", field: "Execution", shut: "Closeout",
    }),
    lanes: lanes("Milestones", "Planning & Approvals", "Design & Engineering", "Procurement", "Execution", "Execution (cont.)", "Closeout"),
    chips: Object.freeze([
      chip("Project Kickoff", "gov", 0, true),
      chip("Charter / Scope Approval", "gov", 1),
      chip("Stakeholder Review", "gov", 1),
      chip("Funding / Budget Approval", "gov", 0, true),
      chip("Change Management Review", "gov", 1),
      chip("Requirements Gathering", "eng", 2),
      chip("Conceptual Design", "eng", 3),
      chip("Detailed Design", "eng", 4),
      chip("Design Review", "eng", 1),
      chip("Design Approval", "eng", 0, true),
      chip("RFQ Issued", "proc", 0, true),
      chip("Bid Evaluation", "proc", 2),
      chip("PO Issued", "proc", 0, true),
      chip("Vendor / Material Lead Time", "proc", 4),
      chip("Delivery Received", "proc", 0, true),
      chip("Mobilization", "field", 0, true),
      chip("Phase 1 Execution", "field", 3),
      chip("Phase 2 Execution", "field", 3),
      chip("Installation / Build", "field", 4),
      chip("Testing", "field", 2),
      chip("Quality Inspection", "field", 1),
      chip("Progress Review", "field", 1),
      chip("Punch List", "shut", 1),
      chip("Final Inspection", "shut", 0, true),
      chip("Documentation Handover", "shut", 1),
      chip("Client / Stakeholder Sign-off", "shut", 0, true),
      chip("Project Closeout", "shut", 0, true),
    ]),
  }),
  Object.freeze({
    id: "capital", name: "Capital / Industrial Project",
    description: "Turnarounds, plant outages, and capital projects -- governance, engineering, procurement, field execution, shutdown/startup.",
    categoryNames: CATEGORY_NAMES,
    lanes: DEFAULT_LANES,
    chips: DEFAULT_CHIPS,
  }),
  Object.freeze({
    id: "home_remodel", name: "Home Remodel",
    description: "Planning and permitting through demo, rough-in, finishes, and closeout for a residential remodel.",
    categoryNames: Object.freeze({
      gov: "Planning & Permitting", eng: "Design", proc: "Materials & Procurement", field: "Construction", shut: "Closeout",
    }),
    lanes: lanes("Milestones", "Planning & Permitting", "Design", "Demolition", "Rough-In", "Finishes", "Closeout"),
    chips: Object.freeze([
      chip("Design / Scope Finalized", "gov", 0, true),
      chip("Contractor Selected", "gov", 0, true),
      chip("Permit Application Submitted", "gov", 1),
      chip("Permit Approved", "gov", 0, true),
      chip("Material Selections Finalized", "gov", 1),
      chip("Measure & Design", "eng", 2),
      chip("Structural Engineering Review", "eng", 1),
      chip("Plan Revisions", "eng", 1),
      chip("Cabinet Order", "proc", 1),
      chip("Countertop Template & Order", "proc", 1),
      chip("Fixture & Appliance Selection", "proc", 1),
      chip("Flooring Material Order", "proc", 1),
      chip("Site Protection Setup", "field", 1),
      chip("Demolition", "field", 1),
      chip("Framing Modifications", "field", 1),
      chip("Rough Plumbing", "field", 1),
      chip("Rough Electrical", "field", 1),
      chip("Rough HVAC", "field", 1),
      chip("Rough-In Inspection", "field", 0, true),
      chip("Insulation", "field", 1),
      chip("Drywall Hang", "field", 1),
      chip("Drywall Finish", "field", 1),
      chip("Interior Paint", "field", 1),
      chip("Flooring Install", "field", 1),
      chip("Cabinet Install", "field", 1),
      chip("Countertop Install", "field", 1),
      chip("Trim & Millwork", "field", 1),
      chip("Tile Work", "field", 1),
      chip("Fixture Install", "field", 1),
      chip("Appliance Install", "field", 1),
      chip("Final Cleaning", "shut", 1),
      chip("Punch List", "shut", 1),
      chip("Final Inspection", "shut", 0, true),
      chip("Owner Walkthrough", "shut", 0, true),
    ]),
  }),
  Object.freeze({
    id: "home_construction", name: "New Home Construction",
    description: "Lot purchase and house plans through site work, foundation, framing, MEP, finishes, and closeout for a from-scratch build.",
    categoryNames: Object.freeze({
      gov: "Land & Permitting", eng: "Design & Engineering", proc: "Procurement", field: "Construction", shut: "Closeout",
    }),
    lanes: lanes("Milestones", "Land & Permitting", "Design & Engineering", "Site Work", "Foundation",
      "Framing & Shell", "Rough-In (MEP)", "Interior & Exterior Finishes", "Closeout"),
    chips: Object.freeze([
      chip("Lot / Land Search", "gov", 2),
      chip("Land Purchase Contract", "gov", 1),
      chip("Land Closing", "gov", 0, true),
      chip("Building Permit Submitted", "gov", 1),
      chip("Building Permit Approved", "gov", 0, true),
      chip("Architectural Plans", "eng", 3),
      chip("Structural Engineering", "eng", 2),
      chip("Civil / Site Engineering", "eng", 2),
      chip("Plan Review & Revisions", "eng", 1),
      chip("Lumber Package Order", "proc", 1),
      chip("Windows & Doors Order", "proc", 1),
      chip("Cabinet & Countertop Order", "proc", 1),
      chip("Appliance Order", "proc", 1),
      chip("Site Clearing & Grading", "field", 1),
      chip("Utility Installation", "field", 1),
      chip("Footings", "field", 1),
      chip("Foundation Walls / Slab", "field", 1),
      chip("Foundation Inspection", "field", 0, true),
      chip("Framing", "field", 3),
      chip("Roof Trusses & Sheathing", "field", 1),
      chip("Roofing", "field", 1),
      chip("Windows & Exterior Doors", "field", 1),
      chip("Dry-In", "field", 0, true),
      chip("Rough Plumbing", "field", 1),
      chip("Rough Electrical", "field", 1),
      chip("Rough HVAC", "field", 1),
      chip("Rough-In Inspection", "field", 0, true),
      chip("Insulation", "field", 1),
      chip("Drywall", "field", 2),
      chip("Siding / Exterior Finish", "field", 2),
      chip("Interior Paint", "field", 1),
      chip("Flooring", "field", 1),
      chip("Cabinets & Countertops", "field", 1),
      chip("Trim & Interior Doors", "field", 1),
      chip("Fixtures & Appliances", "field", 1),
      chip("Driveway & Landscaping", "field", 1),
      chip("Final Grade", "shut", 1),
      chip("Final Inspection", "shut", 0, true),
      chip("Certificate of Occupancy", "shut", 0, true),
      chip("Closing / Owner Walkthrough", "shut", 0, true),
    ]),
  }),
  Object.freeze({
    id: "commercial_construction", name: "Commercial Building / Property",
    description: "Entitlements and design through site work, structural shell, MEP, build-out, and life-safety closeout for a commercial property.",
    categoryNames: Object.freeze({
      gov: "Entitlements & Design", eng: "Structural & Engineering", proc: "Procurement", field: "Construction", shut: "Life Safety & Closeout",
    }),
    lanes: lanes("Milestones", "Entitlements & Design", "Site Work", "Structural & Shell",
      "MEP Systems", "Interior Build-Out", "Life Safety & Commissioning", "Closeout"),
    chips: Object.freeze([
      chip("Site Selection", "gov", 2),
      chip("Zoning / Entitlement Approval", "gov", 0, true),
      chip("Architectural Design", "gov", 4),
      chip("Permit Submission", "gov", 1),
      chip("Permit Approval", "gov", 0, true),
      chip("Structural Engineering", "eng", 3),
      chip("Civil Engineering", "eng", 2),
      chip("MEP Engineering Design", "eng", 2),
      chip("Value Engineering Review", "eng", 1),
      chip("Structural Steel Order", "proc", 1),
      chip("Curtain Wall / Facade Package", "proc", 1),
      chip("MEP Equipment Order", "proc", 1),
      chip("Elevator Order", "proc", 1),
      chip("Site Clearing & Grading", "field", 1),
      chip("Utility Installation", "field", 1),
      chip("Paving & Parking Lot", "field", 1),
      chip("Stormwater Management", "field", 1),
      chip("Foundation", "field", 2),
      chip("Structural Steel / Concrete Frame", "field", 4),
      chip("Roofing", "field", 2),
      chip("Building Envelope / Facade", "field", 3),
      chip("Weathertight", "field", 0, true),
      chip("Mechanical (HVAC) Rough-In", "field", 2),
      chip("Electrical Rough-In", "field", 2),
      chip("Plumbing Rough-In", "field", 2),
      chip("Fire Sprinkler Rough-In", "field", 1),
      chip("Interior Framing", "field", 2),
      chip("Drywall & Ceilings", "field", 2),
      chip("Flooring", "field", 1),
      chip("Paint & Finishes", "field", 1),
      chip("Tenant Improvements", "field", 2),
      chip("Fire Alarm System", "shut", 1),
      chip("Fire Sprinkler Final", "shut", 1),
      chip("Elevator Install & Inspection", "shut", 1),
      chip("Life Safety Inspection", "shut", 0, true),
      chip("Final Inspections", "shut", 1),
      chip("Certificate of Occupancy", "shut", 0, true),
      chip("Substantial Completion", "shut", 0, true),
      chip("Tenant Move-In / Turnover", "shut", 0, true),
    ]),
  }),
]);

export function projectTemplateById(templateId) {
  return PROJECT_TEMPLATES.find((template) => template.id === templateId) || PROJECT_TEMPLATES[0];
}

// Presets seed every new board's calendar list; the builder UI lets a project add more
// (or delete these) from there, they're just a starting point, not a fixed enum. Working
// days are stored as JS Date.getDay() values (0=Sun..6=Sat), not week-column offsets, so
// they're independent of any particular project's start date.
export const CALENDAR_PRESETS = Object.freeze([
  Object.freeze({ id: "cal_4_10s", name: "4-10s", workingDays: Object.freeze([1, 2, 3, 4]) }),
  Object.freeze({ id: "cal_4_10s_8", name: "4-10s + 8", workingDays: Object.freeze([1, 2, 3, 4, 5]) }),
  Object.freeze({ id: "cal_5_10s", name: "5-10s", workingDays: Object.freeze([1, 2, 3, 4, 5]) }),
  Object.freeze({ id: "cal_6_10s", name: "6-10s", workingDays: Object.freeze([1, 2, 3, 4, 5, 6]) }),
  Object.freeze({ id: "cal_7_10s", name: "7-10s", workingDays: Object.freeze([0, 1, 2, 3, 4, 5, 6]) }),
]);

export const WEEKDAY_LABELS = Object.freeze(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]);

export const ROW_HEIGHT_PX = 46;
export const LANE_LABEL_WIDTH_PX = 170;
export const MIN_ZOOM_PX = 50;
export const MAX_ZOOM_PX = 160;

// Phone Gantt slice 5 (2026-12-22): three discrete timescale presets for the phone's
// button zoom ("Day"/"Week"/"Month"), derived from the existing continuous-slider bounds
// rather than new arbitrary numbers. "Month" reuses the slider's own minimum (the most
// zoomed-out a project can get -- roughly a month of weeks fits the ~240px timeline
// available at 360px), "Day" reuses the slider's own maximum (wide enough that the
// per-day calendar/blackout shading already computed for every week column -- see
// calendarShadingRects/blackoutShadingRects -- reads as individual day bands rather than
// a solid week block), and "Week" is the midpoint between them.
export const PHONE_ZOOM_PRESETS = Object.freeze({
  month: MIN_ZOOM_PX,
  week: Math.round((MIN_ZOOM_PX + MAX_ZOOM_PX) / 2),
  day: MAX_ZOOM_PX,
});

export const BASE_BLOCK_FONT_SIZE_PX = 11.5;
export const MIN_BLOCK_FONT_SIZE_PX = 8;
export const AVG_CHAR_WIDTH_RATIO = 0.58; // rough glyph width as a fraction of font-size, for bold sans-serif
const LINE_HEIGHT_RATIO = 1.2;

// How large a bar's label can render before it needs to shrink to fit, given the bar's
// own box. Without real text measurement (no DOM in the pure-state layer), this estimates
// character capacity from width/height at the base size and scales the font down toward
// MIN_BLOCK_FONT_SIZE_PX -- never below it. If even the floor size wouldn't fit, this still
// returns the floor; the component lets the label overflow the bar visually rather than
// clip it, per the "never smaller than 8, let it overrun instead" requirement.
// `baseFontSizePx` is the user's preferred size (from the text toolbar's size dropdown,
// per-block) -- shrinking still starts from there and floors at MIN_BLOCK_FONT_SIZE_PX.
export function fitBlockFontSizePx(label, widthPx, heightPx = ROW_HEIGHT_PX - 10, baseFontSizePx = BASE_BLOCK_FONT_SIZE_PX) {
  const text = (label || "").trim();
  const base = Number.isFinite(baseFontSizePx) && baseFontSizePx > 0 ? baseFontSizePx : BASE_BLOCK_FONT_SIZE_PX;
  if (!text || widthPx <= 0 || heightPx <= 0) return base;
  const maxLines = Math.max(1, Math.floor(heightPx / (base * LINE_HEIGHT_RATIO)));
  const charsPerLineAtBase = Math.max(1, Math.floor(widthPx / (base * AVG_CHAR_WIDTH_RATIO)));
  const budgetAtBase = charsPerLineAtBase * maxLines;
  if (text.length <= budgetAtBase) return base;
  const scale = Math.sqrt(budgetAtBase / text.length);
  return Math.max(MIN_BLOCK_FONT_SIZE_PX, Math.min(base, base * scale));
}

export function todayISO(offsetDays = 0) {
  // Read the browser's LOCAL calendar date once (that's what "today" means to the person
  // using it), then do all further arithmetic as a fixed millisecond offset off a UTC
  // midnight anchor. The previous version mutated a local-time Date with setDate() -- a
  // local-calendar operation -- and then read it back with toISOString(), which is always
  // UTC. Those two are only the same day when the local offset happens to be zero; in any
  // other timezone the printed date silently drifts by a day.
  const now = new Date();
  const utcMidnightToday = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return new Date(utcMidnightToday + offsetDays * MS_PER_DAY).toISOString().slice(0, 10);
}

export function colorForCategory(category) {
  return CATEGORY_COLORS[category] || "#999999";
}

export const FIRST_TASK_NUMBER = 1010;
export const TASK_NUMBER_STEP = 10;

export function generateProjectId() {
  return `schedule_project_${crypto.randomUUID()}`;
}

// `id` is a param (not always freshly generated) so deserializeBoardState can rebuild a
// saved project's exact defaults rather than handing it a new random identity. `templateId`
// only matters at creation time -- lanes, starterChips, and categoryNames are copied onto
// the board itself here, not looked up by templateId on every read, so a project stays
// exactly as it started even if PROJECT_TEMPLATES changes later (a later edit to a template
// is a change to the catalog, not a retroactive edit to every project built from it).
export function defaultBoardState(id = generateProjectId(), templateId = "capital") {
  const now = new Date().toISOString();
  const template = projectTemplateById(templateId);
  return Object.freeze({
    id,
    projectName: "New Project",
    templateId: template.id,
    startDate: todayISO(0),
    endDate: todayISO(364),
    weekWidth: 90,
    lanes: template.lanes,
    categoryNames: template.categoryNames,
    starterChips: template.chips,
    blocks: Object.freeze([]),
    dependencies: Object.freeze([]),
    customChips: Object.freeze([]),
    calendars: CALENDAR_PRESETS,
    defaultCalendarId: "cal_5_10s",
    blackoutWindows: Object.freeze([]),
    // Work Breakdown Structure -- a separate view of this same project (see WbsPage.jsx),
    // for projects that track activities in an outline instead of (or alongside) the
    // lane-based Gantt chart. Lives on the board so it persists through the same
    // /api/forge/scheduling/[projectId] GET/PUT the Gantt view already uses -- no new
    // storage or endpoint needed.
    wbs: Object.freeze({ nodes: Object.freeze([]), activities: Object.freeze([]) }),
    nextId: 1,
    nextTaskNumber: FIRST_TASK_NUMBER,
    createdAt: now,
    updatedAt: now,
  });
}

// "Reset board" clears placed content and reverts lanes to this board's own template's
// starting set -- but keeps the project's own identity (id, name, dates) and its calendar/
// blackout setup, neither of which a content reset is meant to touch. Deliberately not just
// defaultBoardState(state.id) again: that would also mint a fresh random templateId-less
// board, discarding categoryNames/starterChips/calendars, and (worse) if called with no id
// override at all would silently swap in a brand new id, breaking every future autosave for
// this project since the URL/API calls still target the original one.
export function resetBoard(state) {
  const template = projectTemplateById(state.templateId);
  return Object.freeze({
    ...state,
    lanes: template.lanes,
    blocks: Object.freeze([]),
    dependencies: Object.freeze([]),
    customChips: Object.freeze([]),
    nextId: 1,
    nextTaskNumber: FIRST_TASK_NUMBER,
  });
}

// Projection for the Projects list screen -- picks out just the columns it displays,
// used server-side (src/app/api/forge/scheduling/route.js) to avoid shipping every
// project's full board down to the list view.
export function projectSummaryFromBoard(board) {
  return Object.freeze({
    id: board.id, name: board.projectName, startDate: board.startDate, endDate: board.endDate,
    createdAt: board.createdAt, updatedAt: board.updatedAt,
  });
}

// One calendar day in milliseconds -- used everywhere below to advance an already-UTC-
// anchored Date by a fixed number of days without ever going through a local-time
// getDate()/setDate() pair (see the MS_PER_DAY-related comments on parseISODate and
// blackoutDayRuns for why that combination is unsafe).
const MS_PER_DAY = 24 * 60 * 60 * 1000;

// Parses an ISO "YYYY-MM-DD" board date as UTC midnight, not local midnight. The board
// stores plain calendar dates with no time/zone component (a project's startDate is just
// "2026-01-01"), so the only meaning-preserving anchor is a fixed point in time that maps
// back to that same Y-M-D no matter what timezone the code happens to run in. The previous
// `new Date(y, m - 1, d)` constructed LOCAL midnight instead, which toISOString() (always
// UTC) then rendered as the day before whenever the local offset was positive (e.g.
// TZ=Asia/Tokyo, UTC+9): local midnight Jan 1 is 15:00 UTC on Dec 31, so every date in the
// grid silently rolled back a day for anyone in an ahead-of-UTC timezone -- confirmed live
// via TZ=Asia/Tokyo reproducing exactly that "2026-01-01 becomes 2025-12-31" shift.
export function parseISODate(value) {
  const [y, m, d] = value.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

// Returns an array of ISO date strings, one per week column, matching the prototype's
// week-based grid exactly (weekly columns from startDate through endDate inclusive).
export function computeWeeks(startDate, endDate) {
  const weeks = [];
  let cursor = parseISODate(startDate);
  const end = parseISODate(endDate);
  let guard = 0;
  while (cursor <= end && guard < 400) {
    weeks.push(cursor.toISOString().slice(0, 10));
    // Advance by a fixed 7-day millisecond offset rather than cursor.setDate(cursor.getDate()
    // + 7): setDate/getDate read and write the LOCAL calendar day of a Date that
    // parseISODate anchored at UTC midnight, which is a different calendar day from the
    // local one whenever the local offset is nonzero -- the same class of bug as above, just
    // reintroduced one step later if this used local-time accessors instead.
    cursor = new Date(cursor.getTime() + 7 * MS_PER_DAY);
    guard += 1;
  }
  return weeks.length ? weeks : [startDate];
}

export function clampIndex(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export function pixelToIndex(px, cellSize) {
  return Math.floor(px / cellSize);
}

// Every week index a block occupies: a task spans [startIdx, startIdx+duration), a
// milestone occupies just its own week. Backs "hide empty weeks" -- a week with nothing
// in it, in any lane, is a candidate to collapse out of the timeline. A WBS-only activity
// (slice 1 unification: laneId null, not yet placed on the Gantt) has no real startIdx and
// must be skipped here -- otherwise every unplaced activity would spuriously "occupy" week 0.
export function occupiedWeekIndices(state) {
  const occupied = new Set();
  for (const block of state.blocks) {
    if (block.laneId == null) continue;
    const span = block.milestone ? 1 : Math.max(1, block.duration);
    for (let i = 0; i < span; i += 1) occupied.add(block.startIdx + i);
  }
  return occupied;
}

// Indices into a `weeksLength`-long week array that have at least one block occupying
// them, in ascending order. Rendering only these columns compresses out empty gaps
// without touching any block's actual startIdx -- it's a view concern, not a data edit.
export function visibleWeekIndices(state, weeksLength) {
  const occupied = occupiedWeekIndices(state);
  const indices = [];
  for (let i = 0; i < weeksLength; i += 1) if (occupied.has(i)) indices.push(i);
  return Object.freeze(indices);
}

// weekWidth (clamped to at least minWeekPx) so `columnCount` week columns fit exactly
// within availableWidthPx -- what "Fit to project" uses to zoom out to the whole timeline.
export function fitWeekWidthPx(availableWidthPx, columnCount, minWeekPx = 1) {
  if (!Number.isFinite(availableWidthPx) || availableWidthPx <= 0 || !Number.isFinite(columnCount) || columnCount <= 0) {
    return minWeekPx;
  }
  return Math.max(minWeekPx, Math.floor(availableWidthPx / columnCount));
}

function allChips(state) {
  return [...(state.starterChips || DEFAULT_CHIPS), ...state.customChips];
}
export function chipsByCategory(state) {
  const grouped = {};
  for (const category of Object.keys(state.categoryNames || CATEGORY_NAMES)) grouped[category] = [];
  for (const item of allChips(state)) {
    if (grouped[item.category]) grouped[item.category].push(item);
  }
  return grouped;
}

export function laneIndexOf(state, laneId) {
  return state.lanes.findIndex((lane) => lane.id === laneId);
}

export function addBlock(state, chip, weekIdx, laneIdx) {
  const lane = state.lanes[clampIndex(laneIdx, 0, state.lanes.length - 1)];
  if (!lane) return state;
  const block = Object.freeze({
    id: `b${state.nextId}`,
    // Immutable once assigned, never reused (matches SPEC.md §2.4 task_code) — the counter
    // only ever increases, even across deletes, so a code is never handed out twice.
    taskCode: `A${state.nextTaskNumber}`,
    label: chip.label,
    category: chip.category,
    milestone: !!chip.milestone,
    duration: chip.milestone ? 0 : Math.max(1, chip.durationWeeks || 1),
    startIdx: Math.max(0, weekIdx),
    laneId: lane.id,
    // Text toolbar overrides -- null/true means "use the default", not "unset".
    fontSize: chip.fontSize ?? null,
    textColor: chip.textColor ?? null,
    bold: chip.bold ?? true,
    // Slice 1 (unify activity populations): a Gantt-placed block can also carry a WBS
    // assignment on this SAME record -- null here (a block created from the palette starts
    // unassigned), set via assignBlockToWbs. percentComplete likewise starts at 0; it's
    // board-sourced only once a block is WBS-assigned (see the sync migration's comment).
    wbsId: null,
    percentComplete: 0,
    // Slice 4 (progress fields): null means "not set" -- same convention as wbsId. Backfilled
    // onto every older block by hydrateBoardState for a board saved before this slice existed.
    actualStart: null,
    actualFinish: null,
  });
  return Object.freeze({
    ...state, nextId: state.nextId + 1, nextTaskNumber: state.nextTaskNumber + TASK_NUMBER_STEP,
    blocks: Object.freeze([...state.blocks, block]),
  });
}

export function moveBlock(state, blockId, weekIdx, laneIdx) {
  const lane = state.lanes[clampIndex(laneIdx, 0, state.lanes.length - 1)];
  if (!lane) return state;
  const nextWeekIdx = Math.max(0, weekIdx);
  return Object.freeze({
    ...state,
    blocks: Object.freeze(state.blocks.map((block) =>
      block.id === blockId ? Object.freeze({ ...block, startIdx: nextWeekIdx, laneId: lane.id }) : block)),
  });
}

// Shifts every listed block by the SAME week/lane delta, so a multi-selected group keeps
// its relative spacing when dragged together (as opposed to moveBlock's per-block absolute
// target, which would need each block's own destination computed and could desync a group).
export function moveBlocksBy(state, blockIds, weekDelta, laneDelta) {
  const idSet = new Set(blockIds);
  return Object.freeze({
    ...state,
    blocks: Object.freeze(state.blocks.map((block) => {
      if (!idSet.has(block.id)) return block;
      const nextLaneIdx = clampIndex(laneIndexOf(state, block.laneId) + laneDelta, 0, state.lanes.length - 1);
      return Object.freeze({ ...block, startIdx: Math.max(0, block.startIdx + weekDelta), laneId: state.lanes[nextLaneIdx].id });
    })),
  });
}

export function resizeBlock(state, blockId, duration) {
  const nextDuration = Math.max(1, duration);
  return Object.freeze({
    ...state,
    blocks: Object.freeze(state.blocks.map((block) =>
      block.id === blockId && !block.milestone ? Object.freeze({ ...block, duration: nextDuration }) : block)),
  });
}

// Resizing from the left edge: the finish week (startIdx + duration) stays fixed, and
// startIdx moves to `newStartIdx` -- clamped to [0, finish - 1] so duration never drops
// below 1 and the block never starts before the project's first week.
export function resizeBlockFromStart(state, blockId, newStartIdx) {
  return Object.freeze({
    ...state,
    blocks: Object.freeze(state.blocks.map((block) => {
      if (block.id !== blockId || block.milestone) return block;
      const finishIdx = block.startIdx + block.duration;
      const nextStartIdx = Math.max(0, Math.min(newStartIdx, finishIdx - 1));
      return Object.freeze({ ...block, startIdx: nextStartIdx, duration: finishIdx - nextStartIdx });
    })),
  });
}

export function renameBlock(state, blockId, label) {
  const trimmed = label?.trim();
  if (!trimmed) return state;
  return Object.freeze({
    ...state,
    blocks: Object.freeze(state.blocks.map((block) =>
      block.id === blockId ? Object.freeze({ ...block, label: trimmed }) : block)),
  });
}

function removeDependenciesTouching(dependencies, blockIds) {
  const idSet = new Set(blockIds);
  return dependencies.filter((dependency) => !idSet.has(dependency.predecessorId) && !idSet.has(dependency.successorId));
}

export function removeBlock(state, blockId) {
  return Object.freeze({
    ...state,
    blocks: Object.freeze(state.blocks.filter((block) => block.id !== blockId)),
    dependencies: Object.freeze(removeDependenciesTouching(state.dependencies, [blockId])),
  });
}

// `index` inserts before that position (0 = new first lane); omitted appends at the end.
export function addLane(state, name, index) {
  const trimmed = name?.trim();
  if (!trimmed) return state;
  const lane = Object.freeze({ id: `lane_${state.nextId}`, name: trimmed });
  const insertAt = Number.isInteger(index) ? clampIndex(index, 0, state.lanes.length) : state.lanes.length;
  const lanes = [...state.lanes];
  lanes.splice(insertAt, 0, lane);
  return Object.freeze({ ...state, nextId: state.nextId + 1, lanes: Object.freeze(lanes) });
}

export function renameLane(state, laneId, name) {
  const trimmed = name?.trim();
  if (!trimmed) return state;
  return Object.freeze({
    ...state,
    lanes: Object.freeze(state.lanes.map((lane) => (lane.id === laneId ? Object.freeze({ ...lane, name: trimmed }) : lane))),
  });
}

export function deleteLane(state, laneId) {
  const removedBlockIds = state.blocks.filter((block) => block.laneId === laneId).map((block) => block.id);
  return Object.freeze({
    ...state,
    lanes: Object.freeze(state.lanes.filter((lane) => lane.id !== laneId)),
    blocks: Object.freeze(state.blocks.filter((block) => block.laneId !== laneId)),
    dependencies: Object.freeze(removeDependenciesTouching(state.dependencies, removedBlockIds)),
  });
}

export function calendarById(state, calendarId) {
  return state.calendars.find((calendar) => calendar.id === calendarId) || null;
}

// A lane with no calendarId of its own inherits the project's default -- set at addLane
// time never, deliberately, so changing the project default retroactively affects every
// lane that hasn't been explicitly overridden.
export function calendarForLane(state, laneId) {
  const lane = state.lanes.find((item) => item.id === laneId);
  return calendarById(state, lane?.calendarId) || calendarById(state, state.defaultCalendarId) || state.calendars[0] || null;
}

// Contiguous runs of non-working day-offsets (0-6) within a week column for a calendar.
// Every column is treated as running Monday (offset 0) through Sunday (offset 6) for
// calendar purposes, regardless of which weekday the project's actual start date falls
// on -- so a lane's off days always land in the same place every week (Saturday/Sunday
// trailing the column for a standard calendar) instead of wherever the project happened
// to kick off. This is deliberately independent of any real date, which is also why the
// pattern is identical in every column and doesn't need to be recomputed per column.
export function nonWorkingDayRuns(calendar) {
  if (!calendar) return [];
  const runs = [];
  let runStart = null;
  for (let d = 0; d <= 6; d += 1) {
    const working = calendar.workingDays.includes((d + 1) % 7); // offset 0=Mon..6=Sun
    if (!working && runStart === null) runStart = d;
    if (working && runStart !== null) { runs.push([runStart, d - 1]); runStart = null; }
  }
  if (runStart !== null) runs.push([runStart, 6]);
  return runs;
}

export function addCalendar(state, { name, workingDays }) {
  const trimmed = name?.trim();
  if (!trimmed || !Array.isArray(workingDays) || workingDays.length === 0) return state;
  const calendar = Object.freeze({
    id: `cal_${state.nextId}`, name: trimmed,
    workingDays: Object.freeze([...new Set(workingDays)].sort((a, b) => a - b)),
  });
  return Object.freeze({ ...state, nextId: state.nextId + 1, calendars: Object.freeze([...state.calendars, calendar]) });
}

export function updateCalendar(state, calendarId, { name, workingDays } = {}) {
  return Object.freeze({
    ...state,
    calendars: Object.freeze(state.calendars.map((calendar) => {
      if (calendar.id !== calendarId) return calendar;
      const nextName = name?.trim() || calendar.name;
      const nextDays = Array.isArray(workingDays) && workingDays.length > 0
        ? Object.freeze([...new Set(workingDays)].sort((a, b) => a - b)) : calendar.workingDays;
      return Object.freeze({ ...calendar, name: nextName, workingDays: nextDays });
    })),
  });
}

// Refuses to delete the project's current default (pick a new default first) so the board
// is never left without one; any lane pinned to the deleted calendar falls back to
// inheriting the default rather than keeping a dangling calendarId.
export function removeCalendar(state, calendarId) {
  if (calendarId === state.defaultCalendarId) return state;
  return Object.freeze({
    ...state,
    calendars: Object.freeze(state.calendars.filter((calendar) => calendar.id !== calendarId)),
    lanes: Object.freeze(state.lanes.map((lane) =>
      (lane.calendarId === calendarId ? Object.freeze({ ...lane, calendarId: null }) : lane))),
  });
}

export function setDefaultCalendar(state, calendarId) {
  if (!state.calendars.some((calendar) => calendar.id === calendarId)) return state;
  return Object.freeze({ ...state, defaultCalendarId: calendarId });
}

export function setLaneCalendar(state, laneId, calendarId) {
  return Object.freeze({
    ...state,
    lanes: Object.freeze(state.lanes.map((lane) =>
      (lane.id === laneId ? Object.freeze({ ...lane, calendarId: calendarId || null }) : lane))),
  });
}

export function addBlackoutWindow(state, { label, startDate, endDate }) {
  const trimmed = label?.trim();
  if (!trimmed || !startDate || !endDate || parseISODate(endDate) < parseISODate(startDate)) return state;
  const blackout = Object.freeze({ id: `blackout_${state.nextId}`, label: trimmed, startDate, endDate });
  return Object.freeze({ ...state, nextId: state.nextId + 1, blackoutWindows: Object.freeze([...state.blackoutWindows, blackout]) });
}

export function removeBlackoutWindow(state, blackoutId) {
  return Object.freeze({ ...state, blackoutWindows: Object.freeze(state.blackoutWindows.filter((b) => b.id !== blackoutId)) });
}

// Contiguous runs of day-offsets (0-6) within one specific week column that fall inside
// any blackout window. Unlike nonWorkingDayRuns this genuinely needs that column's real
// calendar date -- blackouts are one-off date ranges (a TA freeze, a holiday shutdown),
// not a recurring weekly pattern -- so, unlike nonWorkingDayRuns, it takes the column's own real start date.
export function blackoutDayRuns(state, weekStartIso) {
  if (!state.blackoutWindows.length) return [];
  const weekStart = parseISODate(weekStartIso);
  const windows = state.blackoutWindows.map((w) => [parseISODate(w.startDate), parseISODate(w.endDate)]);
  const runs = [];
  let runStart = null;
  for (let d = 0; d <= 6; d += 1) {
    // weekStart is UTC-anchored (parseISODate); advance it by a fixed millisecond offset,
    // not setDate(getDate() + d), for the same reason computeWeeks does -- local-time
    // accessors on a UTC-anchored Date silently step the wrong calendar day whenever the
    // local offset is nonzero.
    const date = new Date(weekStart.getTime() + d * MS_PER_DAY);
    const blacked = windows.some(([start, end]) => date >= start && date <= end);
    if (blacked && runStart === null) runStart = d;
    if (!blacked && runStart !== null) { runs.push([runStart, d - 1]); runStart = null; }
  }
  if (runStart !== null) runs.push([runStart, 6]);
  return runs;
}

// Where the "data date" line (P6's term for the current/as-of date -- today, by default)
// falls on the grid: which real week column, and the day-offset (0-6) within that column's
// own real start date -- same real-date basis as blackoutDayRuns, not the calendar-shading
// convention in nonWorkingDayRuns. Returns null when the date is outside the project's own
// date range entirely, so the board draws no line rather than one off the edge of the grid.
export function dataDateOffset(startDate, endDate, todayIso = todayISO()) {
  const start = parseISODate(startDate);
  const end = parseISODate(endDate);
  const today = parseISODate(todayIso);
  if (today < start || today > end) return null;
  const diffDays = Math.round((today - start) / (24 * 60 * 60 * 1000));
  return Object.freeze({ realIdx: Math.floor(diffDays / 7), dayOffset: diffDays % 7 });
}

// Inline validation for the palette's custom activity-chip form. Pure: returns a map of
// field -> message; an empty object means the draft is valid. A milestone chip is 0-duration
// by design (its checkbox reads "Milestone (0-duration)"), so the duration rule is waived
// when milestone is checked.
export function validateCustomChipDraft({ label, durationWeeks, milestone }) {
  const errors = {};
  if (!String(label ?? "").trim()) errors.label = "Enter a label for the block.";
  if (!milestone) {
    const duration = Number(durationWeeks);
    if (!Number.isFinite(duration) || duration <= 0) errors.durationWeeks = "Duration must be greater than 0.";
  }
  return errors;
}

export function addCustomChip(state, { label, category, durationWeeks, milestone }) {  const trimmed = label?.trim();
  // Validated against the fixed 5 category slots (CATEGORY_COLORS), not this board's own
  // categoryNames -- the slots themselves are permanent across every template, only their
  // display names vary, and a board without categoryNames yet (an older save) should still
  // accept a chip in any of the 5 slots.
  if (!trimmed || !CATEGORY_COLORS[category]) return state;
  const chip = Object.freeze({
    label: trimmed, category, milestone: !!milestone,
    durationWeeks: milestone ? 0 : Math.max(1, durationWeeks || 1),
  });
  return Object.freeze({ ...state, customChips: Object.freeze([...state.customChips, chip]) });
}

export function setProjectDates(state, startDate, endDate) {
  if (!startDate || !endDate || parseISODate(endDate) <= parseISODate(startDate)) return state;
  return Object.freeze({ ...state, startDate, endDate });
}

export const RELATIONSHIP_TYPES = Object.freeze(["FS", "SS", "FF", "SF"]);

// predecessorId finishes/starts before successorId starts/finishes, per relationshipType.
// Both ends must be placed on the Gantt (laneId set) -- a dependency against an unplaced,
// date-less WBS-only activity (slice 1 unification) has no real start/finish to link to.
export function addDependency(state, predecessorId, successorId, relationshipType = "FS", lagDays = 0) {
  if (predecessorId === successorId) return state;
  if (!RELATIONSHIP_TYPES.includes(relationshipType)) return state;
  const predecessor = state.blocks.find((block) => block.id === predecessorId);
  const successor = state.blocks.find((block) => block.id === successorId);
  if (!predecessor || !successor || predecessor.laneId == null || successor.laneId == null) return state;
  if (state.dependencies.some((dependency) => dependency.predecessorId === predecessorId && dependency.successorId === successorId)) return state;
  const dependency = Object.freeze({
    id: `dep${state.nextId}`, predecessorId, successorId, relationshipType,
    lagDays: Number.isInteger(lagDays) ? lagDays : 0,
  });
  return Object.freeze({ ...state, nextId: state.nextId + 1, dependencies: Object.freeze([...state.dependencies, dependency]) });
}

export function removeDependency(state, dependencyId) {
  return Object.freeze({ ...state, dependencies: Object.freeze(state.dependencies.filter((dependency) => dependency.id !== dependencyId)) });
}

// SCHED-18: merges validated Excel import patches (schedulingExcelImport.js's
// validateAndPlanImport) into the board -- update-only, matched by taskCode, so every patch's
// taskCode is already guaranteed to exist. A patch's `predecessors`, when present, fully replaces
// that activity's existing predecessor set (the Predecessors cell is the sole authority for what's
// linked once it's been edited), reusing addDependency so a link to an unknown/self id is silently
// skipped the same way any other addDependency call already handles that.
export function applyImportedActivities(state, patches) {
  let next = Object.freeze({
    ...state,
    blocks: Object.freeze(state.blocks.map((block) => {
      const patch = patches.find((candidate) => candidate.taskCode === block.taskCode);
      if (!patch) return block;
      return Object.freeze({
        ...block,
        label: patch.taskName ?? block.label,
        category: patch.category ?? block.category,
        milestone: patch.milestone ?? block.milestone,
        duration: patch.durationWeeks ?? block.duration,
        startIdx: patch.startIdx ?? block.startIdx,
        laneId: patch.laneId ?? block.laneId,
      });
    })),
  });

  const blockIdByTaskCode = new Map(next.blocks.map((block) => [block.taskCode, block.id]));
  for (const patch of patches) {
    if (!patch.predecessors) continue;
    const successorId = blockIdByTaskCode.get(patch.taskCode);
    if (!successorId) continue;
    next = Object.freeze({
      ...next,
      dependencies: Object.freeze(next.dependencies.filter((dependency) => dependency.successorId !== successorId)),
    });
    for (const predecessor of patch.predecessors) {
      const predecessorId = blockIdByTaskCode.get(predecessor.taskCode);
      if (!predecessorId) continue;
      next = addDependency(next, predecessorId, successorId, predecessor.relationshipType, predecessor.lagDays);
    }
  }
  return next;
}

// Chains consecutive pairs in `blockIds` as dependencies, in exactly the order given --
// e.g. [b1, b2, b3] links b1->b2 and b2->b3, not a fan-out from b1. Backs the "Link in
// order" multi-select action: Ctrl-click builds this ordered list, then this connects it.
export function linkBlocksInOrder(state, blockIds, relationshipType = "FS", lagDays = 0) {
  let next = state;
  for (let i = 0; i < blockIds.length - 1; i += 1) {
    next = addDependency(next, blockIds[i], blockIds[i + 1], relationshipType, lagDays);
  }
  return next;
}

export function dependenciesForBlock(state, blockId) {
  return Object.freeze({
    predecessors: Object.freeze(state.dependencies.filter((dependency) => dependency.successorId === blockId)),
    successors: Object.freeze(state.dependencies.filter((dependency) => dependency.predecessorId === blockId)),
  });
}

// Candidate predecessors for `blockId`: blocks in the same or an adjacent lane that finish
// at or near (within `thresholdWeeks`) the block's start — never auto-linked, just surfaced.
export function suggestPredecessors(state, blockId, { thresholdWeeks = 1 } = {}) {
  const block = state.blocks.find((item) => item.id === blockId);
  if (!block || block.laneId == null) return Object.freeze([]);
  const laneIdx = laneIndexOf(state, block.laneId);
  const alreadyLinked = new Set(state.dependencies.filter((d) => d.successorId === blockId).map((d) => d.predecessorId));
  return Object.freeze(state.blocks.filter((candidate) => {
    if (candidate.id === blockId || candidate.laneId == null || alreadyLinked.has(candidate.id)) return false;
    if (Math.abs(laneIndexOf(state, candidate.laneId) - laneIdx) > 1) return false;
    const candidateEnd = candidate.startIdx + (candidate.milestone ? 0 : candidate.duration);
    return Math.abs(candidateEnd - block.startIdx) <= thresholdWeeks;
  }));
}

// Candidate successors for `blockId`: blocks in the same or an adjacent lane that start
// at or near (within `thresholdWeeks`) the block's finish — never auto-linked, just surfaced.
export function suggestSuccessors(state, blockId, { thresholdWeeks = 1 } = {}) {
  const block = state.blocks.find((item) => item.id === blockId);
  if (!block || block.laneId == null) return Object.freeze([]);
  const laneIdx = laneIndexOf(state, block.laneId);
  const blockEnd = block.startIdx + (block.milestone ? 0 : block.duration);
  const alreadyLinked = new Set(state.dependencies.filter((d) => d.predecessorId === blockId).map((d) => d.successorId));
  return Object.freeze(state.blocks.filter((candidate) => {
    if (candidate.id === blockId || candidate.laneId == null || alreadyLinked.has(candidate.id)) return false;
    if (Math.abs(laneIndexOf(state, candidate.laneId) - laneIdx) > 1) return false;
    return Math.abs(candidate.startIdx - blockEnd) <= thresholdWeeks;
  }));
}

// `resolveColumn` maps a real week index to the column it actually renders in -- identity
// unless "hide empty weeks" is compressing the timeline, in which case a block's own span
// is still contiguous in compressed space (compression only removes weeks nothing touches),
// so only the start column needs resolving; the span width in columns is unaffected.
export function blockAnchorPoint(block, laneIdx, weekWidth, edge, resolveColumn = (idx) => idx) {
  const y = laneIdx * ROW_HEIGHT_PX + ROW_HEIGHT_PX / 2;
  const startCol = resolveColumn(block.startIdx);
  if (block.milestone) return Object.freeze({ x: startCol * weekWidth + weekWidth / 2, y });
  const startX = startCol * weekWidth + 2;
  const finishX = (startCol + block.duration) * weekWidth - 2;
  return Object.freeze({ x: edge === "start" ? startX : finishX, y });
}

const RELATIONSHIP_ANCHORS = Object.freeze({
  FS: Object.freeze(["finish", "start"]), SS: Object.freeze(["start", "start"]),
  FF: Object.freeze(["finish", "finish"]), SF: Object.freeze(["start", "finish"]),
});

// How far the line travels away from the predecessor before turning down/up toward the
// successor's lane -- keeps the elbow's final leg (the one that determines the arrowhead's
// orientation) comfortably clear of the predecessor block it just left.
const DEPENDENCY_ELBOW_STUB_PX = 14;

// Returns {x1,y1,x2,y2,d} canvas-pixel coordinates for drawing a dependency's arrow, or null
// if either linked block no longer exists (shouldn't happen given the cascade-delete above,
// but arrow rendering should never throw on stale data). x1/y1/x2/y2 are the predecessor/
// successor anchor points; `d` is the SVG path to actually render: a straight line when both
// blocks share a lane, otherwise a 90-degree elbow (out from the predecessor, across to the
// successor's lane, then straight in) so the arrow always lands square-on at the successor's
// edge instead of cutting across it diagonally.
export function dependencyArrowPoints(state, dependency, weekWidth, resolveColumn = (idx) => idx) {
  const predecessor = state.blocks.find((block) => block.id === dependency.predecessorId);
  const successor = state.blocks.find((block) => block.id === dependency.successorId);
  if (!predecessor || !successor) return null;
  const [predEdge, succEdge] = RELATIONSHIP_ANCHORS[dependency.relationshipType] || RELATIONSHIP_ANCHORS.FS;
  const from = blockAnchorPoint(predecessor, laneIndexOf(state, predecessor.laneId), weekWidth, predEdge, resolveColumn);
  const to = blockAnchorPoint(successor, laneIndexOf(state, successor.laneId), weekWidth, succEdge, resolveColumn);
  if (from.y === to.y) return Object.freeze({ x1: from.x, y1: from.y, x2: to.x, y2: to.y, d: `M${from.x},${from.y} L${to.x},${to.y}` });
  // Exit the predecessor in the direction its edge naturally points (finish -> forward,
  // start -> backward), then drop/rise to the successor's lane, then run straight in.
  const stubDirection = predEdge === "finish" ? 1 : -1;
  const midX = from.x + stubDirection * DEPENDENCY_ELBOW_STUB_PX;
  const d = `M${from.x},${from.y} L${midX},${from.y} L${midX},${to.y} L${to.x},${to.y}`;
  return Object.freeze({ x1: from.x, y1: from.y, x2: to.x, y2: to.y, d });
}

// Converts a placed block back into chip shape so copy/paste can reuse addBlock() --
// including its text style, so a copied block keeps its formatting.
export function blockToChip(block) {
  return Object.freeze({
    label: block.label, category: block.category, milestone: block.milestone,
    durationWeeks: block.milestone ? 0 : block.duration,
    fontSize: block.fontSize ?? null, textColor: block.textColor ?? null, bold: block.bold ?? true,
  });
}

export const TEXT_SIZE_OPTIONS = Object.freeze([
  Object.freeze({ label: "Small", value: 9 }),
  Object.freeze({ label: "Medium", value: BASE_BLOCK_FONT_SIZE_PX }),
  Object.freeze({ label: "Large", value: 14 }),
  Object.freeze({ label: "X-Large", value: 18 }),
]);

export const TEXT_COLOR_OPTIONS = Object.freeze([
  Object.freeze({ label: "Default", value: null }),
  Object.freeze({ label: "Black", value: "#0f172a" }),
  Object.freeze({ label: "White", value: "#ffffff" }),
  Object.freeze({ label: "Red", value: "#dc2626" }),
  Object.freeze({ label: "Blue", value: "#1d4ed8" }),
  Object.freeze({ label: "Green", value: "#15803d" }),
  Object.freeze({ label: "Amber", value: "#b45309" }),
]);

const TEXT_STYLE_KEYS = Object.freeze(["fontSize", "textColor", "bold"]);

// Applies a partial text-style patch (fontSize/textColor/bold) to every listed block --
// backs the topbar's size/color/bold toolbar, which can target a multi-selection at once.
export function setBlockTextStyle(state, blockIds, patch) {
  const idSet = new Set(blockIds);
  const cleanPatch = {};
  for (const key of TEXT_STYLE_KEYS) if (key in patch) cleanPatch[key] = patch[key];
  if (idSet.size === 0 || Object.keys(cleanPatch).length === 0) return state;
  return Object.freeze({
    ...state,
    blocks: Object.freeze(state.blocks.map((block) =>
      idSet.has(block.id) ? Object.freeze({ ...block, ...cleanPatch }) : block)),
  });
}

// --- Slice 1: unified activity record (Gantt blocks + WBS activities, one population) --------
//
// Before this slice, a Gantt block (`board.blocks[]`) and a WBS activity
// (`board.wbs.activities[]`) were two disjoint arrays with disjoint id spaces -- a block never
// carried a WBS assignment, an activity never carried dates/lane/dependencies/CPM. Going forward,
// `board.blocks[]` is the single population: every block may carry `wbsId` (null = not WBS-
// assigned) and `percentComplete` (0-100), and `laneId`/`startIdx` may be absent (null laneId =
// not yet placed on the Gantt, a WBS-only activity). `board.wbs.activities` is kept as a DERIVED
// mirror (recomputed by deriveWbsActivitiesView below, never hand-edited) so any existing reader
// of that field -- including an export, or a client bundle that hasn't picked up the write-side
// change yet -- keeps seeing correct, current data: additive, not a breaking removal.
//
// category "wbs" for a WBS-only (unplaced) activity matches the naming the relational mapping
// layer (schedulingRelationalMapping.js's WBS_CATEGORY) already uses for this same concept, kept
// here as the single source of truth so the two layers can't drift.
export const WBS_ACTIVITY_CATEGORY = "wbs";

export function isPlacedBlock(block) {
  return block.laneId != null;
}

export function isWbsAssignedBlock(block) {
  return block.wbsId != null;
}

// Projects a unified block into the legacy activity shape wbsState.js/ActivitiesPage.jsx already
// know how to render -- `scheduled` lets a caller show "placed on the Gantt" without needing to
// know the block's own laneId/startIdx fields are the reason why.
// --- Slice 4: progress fields (actual start/finish, status, remaining duration) --------------
//
// A block's displayed progress status and remaining duration are ALWAYS derived from the same
// three raw fields (percentComplete, actualStart, actualFinish), never stored as their own
// field, so Gantt/Activities/WBS can never show a status or remaining-duration value that
// disagrees with the same block's own percent/actual-dates -- "never silently diverge the three
// screens" is structural here, not a discipline every caller has to maintain by hand.
export const ACTIVITY_STATUSES = Object.freeze(["not_started", "in_progress", "complete"]);
export const ACTIVITY_STATUS_LABELS = Object.freeze({
  not_started: "Not Started", in_progress: "In Progress", complete: "Complete",
});

// An entered actual finish date (or 100%) always wins even when percentComplete wasn't also
// bumped to 100 -- a user who fills in an actual finish date clearly means "this is done," and a
// stale 90% left behind shouldn't contradict that. A milestone has no duration to be "in
// progress" through, so it only ever reads not-started or complete.
export function deriveActivityStatus({ percentComplete, actualStart, actualFinish } = {}) {
  const pct = Number(percentComplete) || 0;
  if (actualFinish || pct >= 100) return "complete";
  if (actualStart || pct > 0) return "in_progress";
  return "not_started";
}

// Remaining duration in the same unit as `duration` (weeks) -- the portion of the activity's
// CURRENT duration not yet performed. Always 0 once actualFinish is set, regardless of what
// percentComplete says (same actual-finish-wins rule as deriveActivityStatus, for the same
// reason). A milestone has no duration to remain. INFERRED, not from a supplied screenshot:
// remaining = duration * (1 - percent/100) -- this build has no separate "original/at-completion
// duration" field (a real P6 field) to compute remaining duration against instead, documented
// here rather than silently assumed.
export function remainingDurationWeeks(block) {
  if (block.milestone) return 0;
  if (deriveActivityStatus(block) === "complete") return 0;
  const pct = Math.max(0, Math.min(100, Number(block.percentComplete) || 0));
  const duration = Math.max(0, Number(block.duration) || 0);
  return Math.round(duration * (1 - pct / 100) * 10) / 10;
}

export function activityViewFromBlock(block) {
  return Object.freeze({
    id: block.id, code: block.taskCode, wbsId: block.wbsId, name: block.label,
    durationWeeks: block.milestone ? 0 : block.duration, percentComplete: block.percentComplete ?? 0,
    actualStart: block.actualStart ?? null, actualFinish: block.actualFinish ?? null,
    status: deriveActivityStatus(block), remainingDurationWeeks: remainingDurationWeeks(block),
    order: block.sortOrder ?? 0, scheduled: isPlacedBlock(block),
  });
}

export function deriveWbsActivitiesView(blocks) {
  return Object.freeze(blocks.filter(isWbsAssignedBlock).map(activityViewFromBlock));
}

// Recomputes board.wbs.activities from board.blocks -- call after any mutation that touches a
// block's wbsId/percentComplete/label/duration, so the derived mirror never goes stale.
export function withDerivedWbsActivities(board) {
  return Object.freeze({ ...board, wbs: Object.freeze({ ...board.wbs, activities: deriveWbsActivitiesView(board.blocks) }) });
}

// One-time-per-load fold of legacy, separately-stored wbs.activities entries into board.blocks --
// additive (never drops data) and idempotent (a block id already present is left alone, so
// running this twice, or on a board already migrated, is a no-op). This is the "saved-board
// migration path" slice 1 asks for: an old board loads exactly as before from the caller's
// perspective (same activities, same WBS assignments, same percentComplete), just represented as
// unified blocks from here on.
export function migrateLegacyWbsActivitiesIntoBlocks(board) {
  const legacyActivities = board.wbs?.activities || [];
  if (legacyActivities.length === 0) return board;
  const existingIds = new Set(board.blocks.map((block) => block.id));
  const migratedBlocks = legacyActivities
    .filter((activity) => !existingIds.has(activity.id))
    .map((activity) => Object.freeze({
      id: activity.id, taskCode: activity.code, label: activity.name, category: WBS_ACTIVITY_CATEGORY,
      milestone: false, duration: Math.max(1, activity.durationWeeks || 1), startIdx: 0,
      laneId: null, wbsId: activity.wbsId, percentComplete: activity.percentComplete ?? 0,
      actualStart: activity.actualStart ?? null, actualFinish: activity.actualFinish ?? null,
      fontSize: null, textColor: null, bold: true, sortOrder: activity.order ?? 0,
    }));
  if (migratedBlocks.length === 0) return board;
  return Object.freeze({ ...board, blocks: Object.freeze([...board.blocks, ...migratedBlocks]) });
}

// Assigns (or clears, with wbsId=null) a WBS node onto an EXISTING Gantt block -- the concrete
// action that proves unification: the same block keeps its dates/lane/dependencies/CPM
// eligibility and now also appears in the Activities/WBS screens. percentComplete defaults to 0
// on first assignment (matching addActivity's own default) if the block didn't already have one.
export function assignBlockToWbs(board, blockId, wbsId) {
  if (wbsId !== null && !board.wbs.nodes.some((node) => node.id === wbsId)) return board;
  const next = Object.freeze({
    ...board,
    blocks: Object.freeze(board.blocks.map((block) => (block.id === blockId
      ? Object.freeze({ ...block, wbsId, percentComplete: block.percentComplete ?? 0 })
      : block))),
  });
  return withDerivedWbsActivities(next);
}

export function setBlockPercentComplete(board, blockId, percentComplete) {
  const clamped = Math.max(0, Math.min(100, Number(percentComplete) || 0));
  const next = Object.freeze({
    ...board,
    blocks: Object.freeze(board.blocks.map((block) => (block.id === blockId ? Object.freeze({ ...block, percentComplete: clamped }) : block))),
  });
  return withDerivedWbsActivities(next);
}

export function serializeBoardState(state) {
  return JSON.stringify(state, null, 2);
}

// Backfills fields missing from an older export/save (e.g. one made before task numbering
// existed) rather than leaving blocks with a blank taskCode. Takes an already-parsed
// object, not a JSON string -- shared by deserializeBoardState (JSON file import) and the
// scheduling API routes (a jsonb column comes back from supabase-js as a plain object
// already, needing the exact same backfill without a redundant parse/stringify round trip).
export function hydrateBoardState(parsed) {
  // Passing parsed.id through (undefined falls back to a fresh id via the default param)
  // means an existing project keeps its identity across saves; only a save from before
  // ids existed gets a newly-generated one, same backfill spirit as taskCode below.
  const merged = { ...defaultBoardState(parsed.id), ...parsed };
  // wbs is a nested object -- the shallow spread above replaces it wholesale if `parsed.wbs`
  // exists at all, even partially (e.g. an older save with nodes but no activities key yet).
  const wbs = { nodes: [], activities: [], ...(merged.wbs || {}) };
  let nextTaskNumber = Number.isInteger(merged.nextTaskNumber) ? merged.nextTaskNumber : FIRST_TASK_NUMBER;
  const blocks = (merged.blocks || []).map((block) => {
    let next = block;
    if (!next.taskCode) {
      next = { ...next, taskCode: `A${nextTaskNumber}` };
      nextTaskNumber += TASK_NUMBER_STEP;
    }
    if (!("fontSize" in next) || !("textColor" in next) || !("bold" in next)) {
      next = { ...next, fontSize: next.fontSize ?? null, textColor: next.textColor ?? null, bold: next.bold ?? true };
    }
    // Slice 1: backfill the unified-activity fields onto any block saved before they existed.
    if (!("wbsId" in next) || !("percentComplete" in next)) {
      next = { ...next, wbsId: next.wbsId ?? null, percentComplete: next.percentComplete ?? 0 };
    }
    // Slice 4: backfill actual start/finish the same way, for a block saved before this slice.
    if (!("actualStart" in next) || !("actualFinish" in next)) {
      next = { ...next, actualStart: next.actualStart ?? null, actualFinish: next.actualFinish ?? null };
    }
    return next;
  });
  const hydrated = Object.freeze({
    ...merged, nextTaskNumber, wbs: Object.freeze(wbs),
    blocks: Object.freeze(blocks), dependencies: Object.freeze(merged.dependencies || []),
  });
  // Fold any legacy, separately-stored WBS activities into the unified block population (no-op
  // once a board has already been migrated), then make board.wbs.activities a derived mirror of
  // the result -- see the "Slice 1" helpers above for why both of these are additive/dual-read.
  return withDerivedWbsActivities(migrateLegacyWbsActivitiesIntoBlocks(hydrated));
}

export function deserializeBoardState(json) {
  return hydrateBoardState(JSON.parse(json));
}

// Undo/redo history is session-only UI state, deliberately kept separate from `board`
// itself (never persisted to localStorage, never exported/imported) -- these are pure
// stack operations the component wires up around its own board state.
export const HISTORY_LIMIT = 50;

export function emptyHistory() {
  return Object.freeze({ past: Object.freeze([]), future: Object.freeze([]) });
}

// Records `previousBoard` (the state a discrete edit just replaced) onto the undo stack
// and clears redo -- any new edit invalidates whatever redo history existed before it.
export function recordHistory(history, previousBoard) {
  const past = history.past.length >= HISTORY_LIMIT ? [...history.past.slice(1), previousBoard] : [...history.past, previousBoard];
  return Object.freeze({ past: Object.freeze(past), future: Object.freeze([]) });
}

// Returns { history, board }: the board to restore (or currentBoard unchanged if there's
// nothing to undo) and the updated stacks.
export function undoHistory(history, currentBoard) {
  if (history.past.length === 0) return { history, board: currentBoard };
  const board = history.past[history.past.length - 1];
  const future = history.future.length >= HISTORY_LIMIT ? [currentBoard, ...history.future.slice(0, -1)] : [currentBoard, ...history.future];
  return { history: Object.freeze({ past: Object.freeze(history.past.slice(0, -1)), future: Object.freeze(future) }), board };
}

export function redoHistory(history, currentBoard) {
  if (history.future.length === 0) return { history, board: currentBoard };
  const board = history.future[0];
  const past = history.past.length >= HISTORY_LIMIT ? [...history.past.slice(1), currentBoard] : [...history.past, currentBoard];
  return { history: Object.freeze({ past: Object.freeze(past), future: Object.freeze(history.future.slice(1)) }), board };
}
