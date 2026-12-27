// FORGE Manual — static, versioned reference content (slice 1).
//
// Hidden owner-only reference for Scheduling and the Work Package
// Planner. The chapters below are original writing about generic
// project-controls industry practice (front-end loading, critical-path
// scheduling, progress measurement, work packaging). No client,
// employer, or site-specific material belongs in this file: keep every
// chapter in plain industry terms so the manual can stay in the repo.
//
// Bump MANUAL_VERSION whenever chapter text changes so a reader can
// tell which revision they are looking at.

export const MANUAL_VERSION = "1.0 — 2026-12-27";

export const MANUAL_CHAPTERS = [
  {
    id: "fel-gates",
    title: "Front-End Loading (FEL) & Stage Gates",
    summary:
      "How a project earns the right to spend more money: define it in stages, prove each stage at a gate, and only then fund the next one.",
    sections: [
      {
        heading: "Why front-end loading exists",
        body: "Front-end loading is the discipline of defining a project before committing to build it. Money spent early on scope, alternatives, and estimates is cheap compared with money spent late on rework. Each stage answers a sharper question than the one before, and a gate review decides whether the answers are good enough to fund the next stage.",
        bullets: [
          "Early stages explore options; later stages lock one option down.",
          "Estimate accuracy improves as definition improves — never quote an early estimate as if it were a firm price.",
          "A gate is a real decision point: proceed, recycle for more definition, or stop.",
        ],
      },
      {
        heading: "The usual stages",
        body: "Names vary by owner, but the shape is consistent. An opportunity or screening stage asks whether the idea is worth studying. A feasibility stage compares a short list of options against cost, schedule, and risk. A definition stage develops the chosen option far enough to sanction — scope frozen in outline, major equipment identified, execution plan written. After sanction, detailed design and construction proceed against that baseline.",
        bullets: [
          "Screening: is there a problem or opportunity worth solving?",
          "Feasibility: which option wins, and roughly what will it cost?",
          "Definition: what exactly will be built, in what sequence, at what sanctioned cost and date?",
          "Execution: build what was sanctioned; changes go through formal change control.",
        ],
      },
      {
        heading: "What a gate package should prove",
        body: "A gate review is only as good as its evidence. Expect a defined scope with exclusions stated, a basis of estimate, a milestone schedule with the critical path identified, a risk register with owners, and an execution plan covering contracting, staffing, and long-lead procurement. Open items are listed with dates, not buried.",
        bullets: [
          "Scope, exclusions, and assumptions written down.",
          "Estimate class stated, with contingency tied to remaining risk.",
          "Schedule basis: calendars, milestones, and what drives the finish date.",
          "Risks and opportunities, each with an owner and a response.",
        ],
      },
      {
        heading: "Common gate failures",
        body: "Projects rarely fail at a gate because the engineering is wrong; they fail because definition was skipped to save time. Watch for scope that is still moving after sanction, estimates built on a single quote, schedules with no logic ties, and contingency spent before construction starts. Recycling a stage is cheaper than discovering the gap in the field.",
      },
    ],
  },
  {
    id: "schedule-development",
    title: "Schedule Development",
    summary:
      "Building a critical-path schedule that tells the truth: work breakdown, activities, logic, durations, calendars, and resources.",
    sections: [
      {
        heading: "Start from the work breakdown",
        body: "A schedule is a model of the work, so structure it the way the work is structured. Break the project into phases, areas, and systems or disciplines, then decompose each piece into activities small enough to status honestly — typically days or a few weeks, not months. If an activity cannot be percent-completed by looking at it, it is too big.",
        bullets: [
          "Mirror the work breakdown structure so cost, schedule, and packages line up.",
          "One activity, one owner, one measurable finish.",
          "Milestones mark handoffs and gates; they carry zero duration.",
        ],
      },
      {
        heading: "Logic before dates",
        body: "In a critical-path schedule, dates are calculated from logic, not typed in. Tie each activity to its predecessors and successors, preferring finish-to-start relationships. Use start-to-start or finish-to-finish only where the work genuinely overlaps, and keep lags short and explainable. Every activity except the project start needs a predecessor; every activity except the finish needs a successor.",
        bullets: [
          "Finish-to-start is the default; other types need a reason.",
          "A lag is not a substitute for a missing activity.",
          "Constraints pin dates and hide logic problems — use them sparingly and document why.",
        ],
      },
      {
        heading: "Durations and calendars",
        body: "Duration is how long the work takes with the crew and calendar assigned, not how long you wish it took. Estimate from quantities and production rates where you can, and record the basis. Calendars carry shift patterns, weekends, holidays, and planned outages; an activity on the wrong calendar quietly moves the finish date.",
      },
      {
        heading: "Resources and the critical path",
        body: "Loading resources turns a date model into a staffing plan. Once logic, durations, and calendars are set, calculate the schedule and read the critical path — the longest chain of tied work that sets the finish date. Float tells you how much slip a non-critical chain can absorb. If the critical path runs through activities nobody recognises, the model is wrong, not the project.",
        bullets: [
          "Check the critical path is continuous from start to finish.",
          "Level resources only after logic is sound; levelling cannot fix bad logic.",
          "Baseline the agreed schedule so progress is measured against a fixed target.",
        ],
      },
    ],
  },
  {
    id: "schedule-checks",
    title: "Schedule Health Checks",
    summary:
      "The standard quality checks that separate a schedule you can steer by from a picture of dates.",
    sections: [
      {
        heading: "Logic checks",
        body: "Count activities missing predecessors or successors, relationships that are not finish-to-start, and lags that stretch beyond a few days. A healthy schedule is overwhelmingly finish-to-start with open ends only at the project start and finish. Leads (negative lag) are a red flag: they usually mean a missing activity.",
        bullets: [
          "Open ends: near zero, and every one explained.",
          "Leads: zero. Lags: few, short, and justified.",
          "Relationship types: mostly finish-to-start.",
        ],
      },
      {
        heading: "Float and duration checks",
        body: "Very large float usually means missing logic, not spare time. Negative float means the plan already misses a required date. Very long activities hide progress and delay the moment a slip becomes visible; break them down or add measurable interim steps. Check for activities with actual progress but no actual start, and for remaining durations that never shrink.",
        bullets: [
          "High float: hunt for the missing tie before celebrating.",
          "Negative float: the recovery plan starts here, not at the deadline.",
          "Long durations: split until each piece can be statused.",
        ],
      },
      {
        heading: "Constraint and date checks",
        body: "Hard constraints override logic and can make a broken schedule look on time. List every constrained activity and ask what physical fact the constraint represents. Check that no forecast dates sit in the past, no actual dates sit in the future, and the data date is where the update says it is.",
      },
      {
        heading: "Running the check pack",
        body: "Run the same checks, in the same order, every update, and keep the results with the schedule. Trend matters more than any single score: a check that gets worse three updates in a row is telling you where the model is drifting away from the work.",
      },
    ],
  },
  {
    id: "updating-progress",
    title: "Updating & Progressing the Schedule",
    summary:
      "The weekly rhythm: set the data date, record actuals, re-forecast the remainder, and explain what moved.",
    sections: [
      {
        heading: "The update cycle",
        body: "Pick a fixed data date (the status date) and status everything as of that moment. Record actual starts and finishes, percent complete or remaining duration for work in progress, and any logic or duration changes the field has already made necessary. Then recalculate and compare against the baseline and the last update before anyone reports a date.",
        bullets: [
          "Actuals first, forecast second, commentary third.",
          "Remaining duration is re-estimated, not just percent-complete arithmetic.",
          "Out-of-sequence progress is recorded honestly and the logic is repaired to match reality.",
        ],
      },
      {
        heading: "Percent complete without lying",
        body: "Percent complete should come from physical measurement — quantities installed over quantities total — wherever the work allows it. Duration percent and units percent answer different questions; mixing them in one roll-up produces a number nobody can defend. When in doubt, report the measure and name it.",
      },
      {
        heading: "Retained logic and progress override",
        body: "When work starts out of sequence, the scheduler chooses how the remaining logic behaves. Retained logic keeps the original ties for the unfinished portion, which is usually the honest model. Progress override ignores the tie and can flatter the forecast. Know which setting the schedule uses, and say so in the report.",
      },
      {
        heading: "Explaining movement",
        body: "Every update answers three questions: what finished, what slipped, and what the finish date did because of it. Tie movement to specific activities on or near the critical path. A finish date that moves without a named cause will not be believed twice.",
      },
    ],
  },
  {
    id: "s-curves",
    title: "S-Curves & Progress Measurement",
    summary:
      "Planned versus actual cumulative progress: reading the curve, spotting drift early, and forecasting the finish.",
    sections: [
      {
        heading: "What the curve shows",
        body: "An S-curve plots cumulative progress over time. Work ramps up slowly, runs at full pace through the middle, and tapers at the end, which is what bends the line into an S. Plot the baseline plan, the actual progress to date, and a forecast to completion on the same axes; the gaps between the lines are the story.",
        bullets: [
          "Planned curve: from the baseline schedule and its resource or quantity loading.",
          "Actual curve: measured progress at each data date.",
          "Forecast curve: actuals plus the remaining plan, re-spread honestly.",
        ],
      },
      {
        heading: "Reading variance",
        body: "Where the actual curve sits below plan, work is behind in cumulative terms; the horizontal gap at today's progress level approximates how many days behind. Where the slope of the actual curve is flatter than plan, the current production rate will not recover the gap by itself — recovery needs more crews, more hours, or less scope, and each has a cost.",
      },
      {
        heading: "Building a defensible curve",
        body: "Weight progress by something real: budgeted hours, quantities, or cost. Weighting by activity count rewards finishing many small activities while the big work stalls. Keep the weighting basis fixed for the life of the project, or restate history when it changes.",
        bullets: [
          "One weighting basis, stated on the chart.",
          "Baseline curve frozen; re-baselining is a formal, approved event.",
          "Forecast curve must land on 100 percent at a date the schedule supports.",
        ],
      },
      {
        heading: "Early warnings",
        body: "The curve warns early when the actual slope bends before the gap looks serious, when forecast completion drifts right update after update, or when progress is claimed faster than quantities in the field can support. Pair the curve with the critical path: a project can be ahead on percent and still late on the work that matters.",
      },
    ],
  },
  {
    id: "activity-coding",
    title: "Activity Coding & Naming",
    summary:
      "Codes and names that let you filter, group, and report the schedule any way the question is asked.",
    sections: [
      {
        heading: "Why coding matters",
        body: "A schedule with thousands of activities is only useful if you can slice it: by area, discipline, phase, contractor, or system. Activity codes are the labels that make those slices possible. Code every activity on every dimension the project reports by, and keep the code lists short, defined, and stable.",
        bullets: [
          "Typical dimensions: phase, area or unit, discipline, responsible party, work type.",
          "One value per dimension per activity — no blanks, no free text.",
          "New code values are added deliberately, not invented mid-update.",
        ],
      },
      {
        heading: "Naming activities",
        body: "An activity name should read as verb, object, and location: install, the equipment, where. A reader scanning a look-ahead should know what the crew is doing without opening the activity. Avoid names that only make sense next to their neighbours, and never encode dates in names — dates move.",
      },
      {
        heading: "Layouts and filters",
        body: "Saved layouts and filters turn coding into answers: a three-week look-ahead by crew, critical activities by area, milestones by gate. Build the handful of layouts the project actually uses, name them plainly, and keep them consistent update to update so trends are comparable.",
      },
      {
        heading: "Coding discipline",
        body: "Uncoded activities disappear from filtered reports, which is how work gets forgotten. Add a coding completeness check to the update routine: count activities missing any required code and drive it to zero before the schedule is issued.",
      },
    ],
  },
  {
    id: "reporting-lookahead",
    title: "Reporting & Look-Aheads",
    summary:
      "Turning the schedule into decisions: milestone reports, look-aheads, and variance commentary people act on.",
    sections: [
      {
        heading: "Report for the decision",
        body: "Different readers need different cuts of the same truth. Leadership needs milestones, the critical path, and what changed. Field supervision needs a short-horizon look-ahead with crews, quantities, and constraints. One schedule feeds both; two schedules feed an argument.",
        bullets: [
          "Milestone report: baseline, forecast, variance, cause.",
          "Look-ahead: next two to six weeks, by crew and area, with constraints flagged.",
          "Critical path narrative: what drives the finish and what could move it.",
        ],
      },
      {
        heading: "Look-ahead discipline",
        body: "A look-ahead is a commitment device, not a printout. Each activity in the window has an owner, the materials and permits it needs are confirmed or flagged, and last week's look-ahead is scored: what was promised, what finished, and why the rest did not. Percent plan complete, trended, is the honest measure of whether planning is improving.",
      },
      {
        heading: "Variance commentary",
        body: "Numbers without causes invite guesses. For each material variance, state what happened, what it does to the finish date, and what is being done about it, with an owner and a date. Keep commentary tied to activity IDs so anyone can trace the claim back into the schedule.",
      },
    ],
  },
  {
    id: "work-packaging",
    title: "Work Packaging",
    summary:
      "Breaking scope into executable packages — engineering, construction, and installation work packages — with constraints cleared before crews arrive.",
    sections: [
      {
        heading: "What a work package is",
        body: "A work package is a defined chunk of scope with everything needed to execute it: drawings, materials, permits, access, predecessor work, and a crew-sized amount of work. Packaging turns a schedule activity into something a foreman can start on Monday morning without hunting for information.",
        bullets: [
          "Engineering packages deliver issued-for-construction design by area or system.",
          "Construction packages group field scope by area, discipline, or contractor.",
          "Installation packages are the crew-level unit: one crew, one area, a short horizon.",
        ],
      },
      {
        heading: "Constraint management",
        body: "Every package carries a constraint log: design not issued, material not on site, predecessor incomplete, permit pending, access blocked. Constraints have owners and need-by dates tied to the schedule. A package is ready only when its constraints are cleared — starting unready work is how crews stand idle and productivity numbers collapse.",
        bullets: [
          "Log the constraint, the owner, and the date it must clear.",
          "Review constraints on the same rhythm as the schedule update.",
          "Measure package readiness ahead of the look-ahead window.",
        ],
      },
      {
        heading: "Packages and the schedule",
        body: "Packages and schedule activities must reconcile: every package maps to activities, and every field activity belongs to a package. When the schedule moves, package need-by dates move with it. When a package splits or merges, the schedule is updated in the same cycle, not the next one.",
      },
      {
        heading: "Closeout",
        body: "A package closes when its scope is installed, inspected, and turned over with records complete — test packs, redlines, and punch items cleared or formally transferred. Closing packages promptly keeps percent complete honest and stops finished work from carrying open constraints forever.",
      },
    ],
  },
];

/**
 * Filter chapters by a free-text query. Every whitespace-separated word
 * must appear somewhere in the chapter (title, summary, or sections),
 * case-insensitively. An empty query returns every chapter.
 */
export function searchManualChapters(query) {
  const words = String(query ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return MANUAL_CHAPTERS;
  return MANUAL_CHAPTERS.filter((chapter) => {
    const haystack = [
      chapter.title,
      chapter.summary,
      ...chapter.sections.flatMap((section) => [
        section.heading,
        section.body,
        ...(section.bullets ?? []),
      ]),
    ]
      .join(" ")
      .toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}
