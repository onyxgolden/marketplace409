// Timekeeper slice 1 domain tests. OT stacking negative controls first:
// the math that shorts a paycheck if it double-counts.

import { describe, expect, it } from "vitest";
import {
  buildAdpExportRows, buildClientHoursRows, buildDemoSeed, canEditEntries,
  parseRosterCsv, perDiemDays, splitWeekHours, toCsv,
  validateStatusTransition, validateWorkerInput,
} from "./timekeeper";

const WEEK = "2026-12-21"; // Monday
const JOB_7X12 = {
  ot_preset: "turnaround_7x12", daily_st_cap: 8, daily_dt_after: 12,
  weekly_st_cap: 40, seventh_day_dt: true,
  per_diem_rule: "worked_day", per_diem_rate_cents: 12500,
};

function weekEntries(hoursPerDay, costCode = "AREA-10") {
  return hoursPerDay.map((hours, offset) => ({
    id: `e${offset}`,
    work_date: `2026-12-${21 + offset}`,
    hours, cost_code: costCode, worker_id: "w1",
  }));
}

describe("splitWeekHours OT stacking", () => {
  it("7x12 turnaround: 40 ST + 32 OT + 12 DT = 84, no double count", () => {
    const { totals } = splitWeekHours(weekEntries([12, 12, 12, 12, 12, 12, 12]), JOB_7X12, WEEK);
    expect(totals).toEqual({ st: 4000, ot: 3200, dt: 1200 });
    expect(totals.st + totals.ot + totals.dt).toBe(8400);
  });

  it("6th day daily-ST is pushed to OT by the weekly cap, 7th day all DT", () => {
    const { splits } = splitWeekHours(weekEntries([12, 12, 12, 12, 12, 12, 12]), JOB_7X12, WEEK);
    expect(splits.get("e4")).toEqual({ st: 800, ot: 400, dt: 0 }); // Fri: cap reached
    expect(splits.get("e5")).toEqual({ st: 0, ot: 1200, dt: 0 }); // Sat: all OT
    expect(splits.get("e6")).toEqual({ st: 0, ot: 0, dt: 1200 }); // Sun: 7th-day DT
  });

  it("hours past the daily DT threshold are DT, not OT", () => {
    const { splits } = splitWeekHours(weekEntries([16]), JOB_7X12, WEEK);
    expect(splits.get("e0")).toEqual({ st: 800, ot: 400, dt: 400 });
  });

  it("standard 5x8 + Saturday 8: weekly cap makes Saturday OT, no 7th-day DT", () => {
    const job = { ...JOB_7X12, ot_preset: "standard_5x8", seventh_day_dt: false };
    const { totals, splits } = splitWeekHours(weekEntries([8, 8, 8, 8, 8, 8]), job, WEEK);
    expect(totals).toEqual({ st: 4000, ot: 800, dt: 0 });
    expect(splits.get("e5")).toEqual({ st: 0, ot: 800, dt: 0 });
  });

  it("4x10: 10 ST a day, no OT until the weekly cap", () => {
    const job = {
      ot_preset: "four_tens", daily_st_cap: 10, daily_dt_after: 12,
      weekly_st_cap: 40, seventh_day_dt: false,
    };
    const { totals } = splitWeekHours(weekEntries([10, 10, 10, 10, 10]), job, WEEK);
    expect(totals).toEqual({ st: 4000, ot: 1000, dt: 0 });
  });

  it("split cost codes in one day allocate in entry order and reconcile", () => {
    const entries = [
      { id: "a", work_date: WEEK, hours: 6, cost_code: "AREA-10", worker_id: "w1" },
      { id: "b", work_date: WEEK, hours: 6, cost_code: "AREA-20", worker_id: "w1" },
    ];
    const { splits, totals } = splitWeekHours(entries, JOB_7X12, WEEK);
    expect(splits.get("a")).toEqual({ st: 600, ot: 0, dt: 0 });
    expect(splits.get("b")).toEqual({ st: 200, ot: 400, dt: 0 });
    expect(totals.st + totals.ot + totals.dt).toBe(1200);
  });

  it("fractional hours stay exact in hundredths", () => {
    const { splits } = splitWeekHours(weekEntries([8.25]), JOB_7X12, WEEK);
    expect(splits.get("e0")).toEqual({ st: 800, ot: 25, dt: 0 });
  });

  it("refuses out-of-week dates, >24h days, and 3-decimal hours", () => {
    expect(() => splitWeekHours(
      [{ id: "x", work_date: "2026-12-28", hours: 8 }], JOB_7X12, WEEK,
    )).toThrow(/outside the workweek/);
    expect(() => splitWeekHours([
      { id: "a", work_date: WEEK, hours: 16 },
      { id: "b", work_date: WEEK, hours: 12 },
    ], JOB_7X12, WEEK)).toThrow(/more than 24 hours/);
    expect(() => splitWeekHours(
      [{ id: "x", work_date: WEEK, hours: 8.125 }], JOB_7X12, WEEK,
    )).toThrow(/not a valid day amount/);
  });
});

describe("perDiemDays", () => {
  const worker = { per_diem_eligible: true };
  it("worked_day counts distinct worked dates only", () => {
    const entries = weekEntries([12, 12, 12, 12, 12]);
    expect(perDiemDays(entries, worker, JOB_7X12, WEEK, "2026-12-27")).toBe(5);
  });
  it("calendar_day counts the whole period when on site", () => {
    const job = { ...JOB_7X12, per_diem_rule: "calendar_day" };
    const entries = weekEntries([12, 12, 12, 12, 12]);
    expect(perDiemDays(entries, worker, job, WEEK, "2026-12-27")).toBe(7);
  });
  it("ineligible worker and empty week both get zero", () => {
    expect(perDiemDays(weekEntries([12]), { per_diem_eligible: false },
      JOB_7X12, WEEK, "2026-12-27")).toBe(0);
    expect(perDiemDays([], worker, JOB_7X12, WEEK, "2026-12-27")).toBe(0);
  });
});

describe("roster CSV + worker validation", () => {
  it("parses a roster and refuses duplicates, unknown crafts, SSN-shaped IDs", () => {
    const good = parseRosterCsv(
      "full_name,payroll_employee_id,craft_code,badge_ref,per_diem_eligible\n"
      + "Demo A,DEMO-1,PF,B1,yes\nDemo B,DEMO-2,HELPER,,no\n",
      new Set(["PF", "HELPER"]),
    );
    expect(good.ok).toBe(true);
    expect(good.workers).toHaveLength(2);
    expect(good.workers[0].per_diem_eligible).toBe(true);

    const dup = parseRosterCsv(
      "full_name,payroll_employee_id,craft_code\nA,X1,PF\nB,X1,PF\n",
      new Set(["PF"]),
    );
    expect(dup.ok).toBe(false);
    expect(dup.errors[0]).toMatch(/appears twice/);

    const unknown = parseRosterCsv(
      "full_name,payroll_employee_id,craft_code\nA,X1,ZZZ\n",
      new Set(["PF"]),
    );
    expect(unknown.ok).toBe(false);
    expect(unknown.errors[0]).toMatch(/not set up/);
  });

  it("refuses SSN-shaped payroll IDs outright", () => {
    const result = validateWorkerInput({
      fullName: "A", payrollEmployeeId: "123-45-6789", craftId: "c1",
    });
    expect(result.ok).toBe(false);
    expect(result.errors.payrollEmployeeId).toMatch(/never stores SSNs/);
  });
});

describe("timesheet lifecycle", () => {
  it("draft -> approved -> locked only; locked edits refused", () => {
    expect(validateStatusTransition("draft", "approved").ok).toBe(true);
    expect(validateStatusTransition("approved", "locked").ok).toBe(true);
    expect(validateStatusTransition("draft", "locked").ok).toBe(false);
    expect(validateStatusTransition("locked", "draft").error).toMatch(/revisions/);
    expect(canEditEntries("draft")).toBe(true);
    expect(canEditEntries("approved")).toBe(false);
    expect(canEditEntries("locked")).toBe(false);
  });
});

describe("exports", () => {
  it("ADP rows: REG/OT/DT per cost code plus one PD row, exact hours", () => {
    const workers = [{
      id: "w1", full_name: "Demo A", payroll_employee_id: "DEMO-1",
      per_diem_eligible: true,
    }];
    const entries = weekEntries([12, 12, 12, 12, 12, 12, 12]).map((entry) => ({
      ...entry, craft_code: "PF",
    }));
    const { splits } = splitWeekHours(entries, JOB_7X12, WEEK);
    for (const entry of entries) {
      const split = splits.get(entry.id);
      entry.st_hundredths = split.st;
      entry.ot_hundredths = split.ot;
      entry.dt_hundredths = split.dt;
    }
    const rows = buildAdpExportRows({
      workers, entries, job: JOB_7X12, periodStart: WEEK, periodEnd: "2026-12-27",
    });
    const body = rows.slice(1);
    const sum = (code) => body.filter((row) => row[3] === code)
      .reduce((total, row) => total + Number(row[4]), 0);
    expect(sum("REG")).toBe(40);
    expect(sum("OT")).toBe(32);
    expect(sum("DT")).toBe(12);
    expect(sum("PD")).toBe(7);
    expect(body.every((row) => row[0] === "DEMO-1")).toBe(true);
  });

  it("client hours rows burden OT/DT at 1.5x/2x to the cent", () => {
    const crafts = [{ id: "c1", code: "PF", rate_cents: 4800, burden_pct: 30 }];
    const entries = [{
      cost_code: "AREA-10", craft_id: "c1",
      st_hundredths: 4000, ot_hundredths: 3200, dt_hundredths: 1200,
    }];
    const rows = buildClientHoursRows({ entries, crafts });
    // (40 + 48 + 24) weighted hours x $48 x 1.30 = $6,988.80
    expect(rows[1]).toEqual(["AREA-10", "PF", "40.00", "32.00", "12.00", "6988.80"]);
  });

  it("CSV output guards formula injection and quotes commas", () => {
    const csv = toCsv([["=HYPERLINK(x)", "a,b", 'say "hi"']]);
    expect(csv).toContain("'=HYPERLINK(x)");
    expect(csv).toContain('"a,b"');
    expect(csv).toContain('"say ""hi"""');
  });
});

describe("demo seed", () => {
  it("builds a synthetic 40-man crew, one week, splits reconciled", () => {
    let n = 0;
    const seed = buildDemoSeed({
      ownerId: "owner-1", workweekStart: WEEK,
      idFactory: (prefix) => `${prefix}_${++n}`,
    });
    expect(seed.workers).toHaveLength(40);
    expect(seed.crafts).toHaveLength(6);
    expect(seed.timesheets).toHaveLength(7);
    expect(seed.job.is_demo).toBe(true);
    expect(seed.workers.every((w) => w.full_name.startsWith("Demo Worker"))).toBe(true);
    expect(seed.workers.every((w) => w.payroll_employee_id.startsWith("DEMO-"))).toBe(true);
    for (const entry of seed.entries) {
      expect(entry.st_hundredths + entry.ot_hundredths + entry.dt_hundredths).toBe(1200);
    }
    // A pipefitter on 7x12: 40/32/12.
    const pf = seed.workers.find((w) => w.full_name.includes("(PF)"));
    const pfEntries = seed.entries.filter((e) => e.worker_id === pf.id);
    const sum = (key) => pfEntries.reduce((total, e) => total + e[key], 0);
    expect([sum("st_hundredths"), sum("ot_hundredths"), sum("dt_hundredths")])
      .toEqual([4000, 3200, 1200]);
  });
});

describe("export completeness (#919)", () => {
  it("ADP export throws instead of silently omitting a missing worker", () => {
    const entries = [{
      id: "e1", worker_id: "ghost", craft_id: "c1", craft_code: "PF",
      work_date: WEEK, cost_code: "AREA-10", hours: 12,
      st_hundredths: 800, ot_hundredths: 400, dt_hundredths: 0,
    }];
    expect(() => buildAdpExportRows({
      workers: [], entries, job: JOB_7X12, periodStart: WEEK, periodEnd: "2026-12-27",
    })).toThrow(/Export stopped.*worker/);
  });

  it("ADP export throws on a missing craft code", () => {
    const workers = [{
      id: "w1", full_name: "Demo Worker 01", payroll_employee_id: "DEMO-1",
      per_diem_eligible: false,
    }];
    const entries = [{
      id: "e1", worker_id: "w1", craft_id: "ghost", craft_code: "",
      work_date: WEEK, cost_code: "AREA-10", hours: 12,
      st_hundredths: 800, ot_hundredths: 400, dt_hundredths: 0,
    }];
    expect(() => buildAdpExportRows({
      workers, entries, job: JOB_7X12, periodStart: WEEK, periodEnd: "2026-12-27",
    })).toThrow(/Export stopped.*craft/);
  });

  it("client hours export throws instead of omitting a missing craft", () => {
    const entries = [{
      id: "e1", craft_id: "ghost", cost_code: "AREA-10",
      st_hundredths: 800, ot_hundredths: 400, dt_hundredths: 0,
    }];
    expect(() => buildClientHoursRows({ entries, crafts: [] }))
      .toThrow(/Export stopped.*craft/);
  });
});
