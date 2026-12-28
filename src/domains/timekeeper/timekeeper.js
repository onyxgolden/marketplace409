// FORGE Timekeeper slice 1 -- turnaround timekeeping domain (pure, no I/O).
//
// Scope: ~/workspace/your_files/forge-ets-timekeeper-scope-dec26.md
// (Jason approved Dec 26, 2026). General FORGE app, synthetic demo data
// only. FORGE computes hours and gross-by-type (ST/OT/DT/per-diem days);
// it never holds SSNs or bank data and never files taxes or moves money --
// the payroll partner (ADP/Fingercheck) owns net pay and filing. The
// ADP-shaped CSV export is the hand-off.
//
// OT stacking, no double-counting: each day splits daily first
// (ST up to the daily cap, OT up to the daily DT threshold, DT beyond),
// then the weekly ST cap pushes excess daily-ST into OT, and a 7th-day
// rule (turnaround preset) makes the whole 7th workweek day DT. Split
// cost-code entries within a day are allocated in entry order, so the
// first cost code entered takes ST first -- deterministic and stated in
// the UI. All hour math is in integer hundredths to stay exact.

export const OT_PRESETS = Object.freeze({
  turnaround_7x12: Object.freeze({
    label: "Turnaround 7x12 (8 ST + OT, 7th day DT)",
    daily_st_cap: 8,
    daily_dt_after: 12,
    weekly_st_cap: 40,
    seventh_day_dt: true,
  }),
  turnaround_6x12: Object.freeze({
    label: "Turnaround 6x12 (8 ST + OT, weekly cap)",
    daily_st_cap: 8,
    daily_dt_after: 12,
    weekly_st_cap: 40,
    seventh_day_dt: false,
  }),
  standard_5x8: Object.freeze({
    label: "Standard 5x8 (daily + weekly OT)",
    daily_st_cap: 8,
    daily_dt_after: 12,
    weekly_st_cap: 40,
    seventh_day_dt: false,
  }),
  four_tens: Object.freeze({
    label: "4x10 (10 ST/day, weekly cap 40)",
    daily_st_cap: 10,
    daily_dt_after: 12,
    weekly_st_cap: 40,
    seventh_day_dt: false,
  }),
});

export const PER_DIEM_RULES = ["worked_day", "calendar_day"];
export const TIMESHEET_STATUSES = ["draft", "approved", "locked"];
export const PAY_CODES = Object.freeze({ st: "REG", ot: "OT", dt: "DT", perDiem: "PD" });

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

// Hours -> integer hundredths, rejecting anything that is not a finite
// number with at most 2 decimals in (0, 24].
export function hoursToHundredths(hours) {
  const value = typeof hours === "string" ? Number(hours) : hours;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const hundredths = Math.round(value * 100);
  if (Math.abs(value * 100 - hundredths) > 1e-9) return null;
  if (hundredths <= 0 || hundredths > 2400) return null;
  return hundredths;
}

export function hundredthsToHours(hundredths) {
  return Math.round(hundredths) / 100;
}

export function isValidDateString(value) {
  if (!DATE_PATTERN.test(trimmed(value))) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime())
    && date.toISOString().slice(0, 10) === value;
}

// Day offset (0..6) of `date` inside the workweek that starts on
// `workweekStart` (a date string). Null when outside that week.
export function workweekOffset(date, workweekStart) {
  if (!isValidDateString(date) || !isValidDateString(workweekStart)) return null;
  const ms = Date.parse(`${date}T00:00:00Z`) - Date.parse(`${workweekStart}T00:00:00Z`);
  const offset = Math.round(ms / 86400000);
  return offset >= 0 && offset <= 6 ? offset : null;
}

// Start date of the workweek containing `date`, given an anchor start
// date (its weekday defines the workweek). Defaults to Monday anchor.
export function weekStartFor(date, anchor) {
  const anchorDate = isValidDateString(anchor) ? anchor : "2026-12-21"; // Monday
  const diff = Math.round(
    (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${anchorDate}T00:00:00Z`)) / 86400000,
  );
  const offset = ((diff % 7) + 7) % 7;
  return addDays(date, -offset);
}

export function addDays(date, days) {
  const next = new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000);
  return next.toISOString().slice(0, 10);
}

function ruleParams(job) {
  const preset = OT_PRESETS[job?.ot_preset] || OT_PRESETS.turnaround_7x12;
  return {
    dailyStCap: Math.round((job?.daily_st_cap ?? preset.daily_st_cap) * 100),
    dailyDtAfter: Math.round((job?.daily_dt_after ?? preset.daily_dt_after) * 100),
    weeklyStCap: Math.round((job?.weekly_st_cap ?? preset.weekly_st_cap) * 100),
    seventhDayDt: job?.seventh_day_dt ?? preset.seventh_day_dt,
  };
}

// Split one worker's week of entries into ST/OT/DT hundredths per entry.
// entries: [{ id, work_date, hours, ... }] all inside one workweek.
// Returns a Map entryId -> { st, ot, dt } in hundredths, plus totals.
// Throws on an entry outside the workweek or with invalid hours -- the
// caller validates first; a silent guess here would short a paycheck.
export function splitWeekHours(entries, job, workweekStart) {
  const params = ruleParams(job);
  const byDay = new Map();
  for (const entry of entries) {
    const offset = workweekOffset(entry.work_date, workweekStart);
    if (offset === null) {
      throw new Error(`Entry date ${entry.work_date} is outside the workweek starting ${workweekStart}.`);
    }
    const hundredths = hoursToHundredths(entry.hours);
    if (hundredths === null) {
      throw new Error(`Entry hours ${entry.hours} are not a valid day amount (0-24, 2 decimals).`);
    }
    if (!byDay.has(offset)) byDay.set(offset, []);
    byDay.get(offset).push({ entry, hundredths });
  }

  const splits = new Map();
  let cumulativeSt = 0;
  for (const offset of [...byDay.keys()].sort((a, b) => a - b)) {
    const dayEntries = byDay.get(offset);
    const dayTotal = dayEntries.reduce((sum, row) => sum + row.hundredths, 0);
    if (dayTotal > 2400) {
      throw new Error(`Day ${dayEntries[0].entry.work_date} totals more than 24 hours.`);
    }
    let daySt; let dayOt; let dayDt;
    if (params.seventhDayDt && offset === 6) {
      daySt = 0; dayOt = 0; dayDt = dayTotal;
    } else {
      daySt = Math.min(dayTotal, params.dailyStCap);
      dayOt = Math.min(
        Math.max(dayTotal - params.dailyStCap, 0),
        Math.max(params.dailyDtAfter - params.dailyStCap, 0),
      );
      dayDt = dayTotal - daySt - dayOt;
      // Weekly ST cap: excess daily-ST becomes OT, never double-counted.
      const stRoom = Math.max(params.weeklyStCap - cumulativeSt, 0);
      if (daySt > stRoom) {
        dayOt += daySt - stRoom;
        daySt = stRoom;
      }
    }
    cumulativeSt += daySt;
    // Allocate the day split across cost-code entries in entry order.
    let stLeft = daySt; let otLeft = dayOt; let dtLeft = dayDt;
    for (const { entry, hundredths } of dayEntries) {
      let remaining = hundredths;
      const st = Math.min(remaining, stLeft); stLeft -= st; remaining -= st;
      const ot = Math.min(remaining, otLeft); otLeft -= ot; remaining -= ot;
      const dt = Math.min(remaining, dtLeft); dtLeft -= dt; remaining -= dt;
      if (remaining !== 0) throw new Error("Hour split did not reconcile for the day.");
      splits.set(entry.id, { st, ot, dt });
    }
  }

  const totals = { st: 0, ot: 0, dt: 0 };
  for (const split of splits.values()) {
    totals.st += split.st; totals.ot += split.ot; totals.dt += split.dt;
  }
  return { splits, totals };
}

// Per-diem days for one worker in a period. worked_day: distinct dates
// with hours > 0. calendar_day: every date in [start, end] when the
// worker has any entry in the period (traveler on site all week).
// Ineligible workers always get 0. Tax treatment is the employer's /
// payroll partner's call -- FORGE only records days and rate.
export function perDiemDays(entries, worker, job, periodStart, periodEnd) {
  if (!worker?.per_diem_eligible) return 0;
  const inPeriod = entries.filter(
    (entry) => entry.work_date >= periodStart && entry.work_date <= periodEnd
      && hoursToHundredths(entry.hours) !== null,
  );
  if (!inPeriod.length) return 0;
  if ((job?.per_diem_rule || "worked_day") === "calendar_day") {
    const ms = Date.parse(`${periodEnd}T00:00:00Z`) - Date.parse(`${periodStart}T00:00:00Z`);
    return Math.round(ms / 86400000) + 1;
  }
  return new Set(inPeriod.map((entry) => entry.work_date)).size;
}

// ---- validation -----------------------------------------------------------

export function validateJobInput(body = {}) {
  const errors = {};
  const value = {};
  const name = trimmed(body.name);
  if (!name) errors.name = "Give the job a name.";
  else if (name.length > 160) errors.name = "Job name is too long (160 characters max).";
  else value.name = name;
  value.client_name = trimmed(body.clientName ?? body.client_name) || null;
  value.site_name = trimmed(body.siteName ?? body.site_name) || null;
  const presetKey = trimmed(body.otPreset ?? body.ot_preset) || "turnaround_7x12";
  if (!OT_PRESETS[presetKey]) errors.otPreset = "Pick a known overtime preset.";
  else {
    const preset = OT_PRESETS[presetKey];
    value.ot_preset = presetKey;
    value.daily_st_cap = preset.daily_st_cap;
    value.daily_dt_after = preset.daily_dt_after;
    value.weekly_st_cap = preset.weekly_st_cap;
    value.seventh_day_dt = preset.seventh_day_dt;
  }
  const rule = trimmed(body.perDiemRule ?? body.per_diem_rule) || "worked_day";
  if (!PER_DIEM_RULES.includes(rule)) {
    errors.perDiemRule = "Per diem rule must be worked_day or calendar_day.";
  } else value.per_diem_rule = rule;
  const rate = Number(body.perDiemRateCents ?? body.per_diem_rate_cents ?? 0);
  if (!Number.isInteger(rate) || rate < 0 || rate > 100000) {
    errors.perDiemRateCents = "Per diem rate must be whole cents, $0-$1,000 a day.";
  } else value.per_diem_rate_cents = rate;
  const workweekStart = trimmed(body.workweekStart ?? body.workweek_start);
  if (workweekStart && !isValidDateString(workweekStart)) {
    errors.workweekStart = "Workweek start must be a real date (YYYY-MM-DD).";
  } else value.workweek_start = workweekStart || null;
  return { ok: Object.keys(errors).length === 0, errors, value };
}

export function validateCraftInput(body = {}) {
  const errors = {};
  const value = {};
  const code = trimmed(body.code).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{0,19}$/.test(code)) {
    errors.code = "Craft code must be letters/numbers (e.g. PF, WELD, HELPER).";
  } else value.code = code;
  const name = trimmed(body.name);
  if (!name) errors.name = "Give the craft a name.";
  else if (name.length > 120) errors.name = "Craft name is too long.";
  else value.name = name;
  const rate = Number(body.rateCents ?? body.rate_cents);
  if (!Number.isInteger(rate) || rate <= 0 || rate > 100000) {
    errors.rateCents = "Base rate must be whole cents per hour, above $0.";
  } else value.rate_cents = rate;
  const burden = Number(body.burdenPct ?? body.burden_pct ?? 0);
  if (!Number.isFinite(burden) || burden < 0 || burden > 200) {
    errors.burdenPct = "Burden must be 0-200 percent.";
  } else value.burden_pct = Math.round(burden * 100) / 100;
  return { ok: Object.keys(errors).length === 0, errors, value };
}

export function validateWorkerInput(body = {}) {
  const errors = {};
  const value = {};
  const name = trimmed(body.fullName ?? body.full_name);
  if (!name) errors.fullName = "Give the worker a name.";
  else if (name.length > 160) errors.fullName = "Worker name is too long.";
  else value.full_name = name;
  const payrollId = trimmed(body.payrollEmployeeId ?? body.payroll_employee_id);
  // Join key to the payroll partner only. Refuse anything SSN-shaped:
  // FORGE never stores SSNs (scope hard line).
  if (!payrollId) errors.payrollEmployeeId = "Payroll employee ID is required (the ADP/Fingercheck join key).";
  else if (/^\d{3}-\d{2}-\d{4}$/.test(payrollId) || /^\d{9}$/.test(payrollId)) {
    errors.payrollEmployeeId = "That looks like an SSN. FORGE never stores SSNs -- use the payroll employee ID.";
  } else if (payrollId.length > 64) errors.payrollEmployeeId = "Payroll employee ID is too long.";
  else value.payroll_employee_id = payrollId;
  value.badge_ref = trimmed(body.badgeRef ?? body.badge_ref) || null;
  value.per_diem_eligible = Boolean(body.perDiemEligible ?? body.per_diem_eligible);
  const craftId = trimmed(body.craftId ?? body.craft_id);
  if (!craftId) errors.craftId = "Pick the worker's craft.";
  else value.craft_id = craftId;
  return { ok: Object.keys(errors).length === 0, errors, value };
}

// Roster CSV: header row full_name,payroll_employee_id,craft_code,
// badge_ref,per_diem_eligible (badge/per-diem optional columns).
// Returns { ok, errors: [strings], workers: [validated values with
// craft_code] }. Duplicate payroll IDs inside the file are refused.
export function parseRosterCsv(text, knownCraftCodes) {
  const errors = [];
  const workers = [];
  const lines = String(text || "").split(/\r?\n/).filter((line) => line.trim());
  if (!lines.length) return { ok: false, errors: ["The roster CSV is empty."], workers };
  const header = splitCsvLine(lines[0]).map((cell) => cell.trim().toLowerCase());
  const required = ["full_name", "payroll_employee_id", "craft_code"];
  for (const column of required) {
    if (!header.includes(column)) errors.push(`Roster CSV is missing the ${column} column.`);
  }
  if (errors.length) return { ok: false, errors, workers };
  const index = (name) => header.indexOf(name);
  const seen = new Set();
  lines.slice(1).forEach((line, offset) => {
    const rowNumber = offset + 2;
    const cells = splitCsvLine(line);
    const cell = (name) => (index(name) >= 0 ? trimmed(cells[index(name)]) : "");
    const craftCode = cell("craft_code").toUpperCase();
    if (knownCraftCodes && !knownCraftCodes.has(craftCode)) {
      errors.push(`Row ${rowNumber}: craft ${craftCode || "(blank)"} is not set up on this job.`);
      return;
    }
    const { ok, errors: fieldErrors, value } = validateWorkerInput({
      fullName: cell("full_name"),
      payrollEmployeeId: cell("payroll_employee_id"),
      badgeRef: cell("badge_ref"),
      perDiemEligible: /^(y|yes|true|1)$/i.test(cell("per_diem_eligible")),
      craftId: craftCode,
    });
    if (!ok) {
      errors.push(`Row ${rowNumber}: ${Object.values(fieldErrors)[0]}`);
      return;
    }
    if (seen.has(value.payroll_employee_id)) {
      errors.push(`Row ${rowNumber}: payroll employee ID ${value.payroll_employee_id} appears twice in the file.`);
      return;
    }
    seen.add(value.payroll_employee_id);
    workers.push({ ...value, craft_code: craftCode });
  });
  return { ok: errors.length === 0, errors, workers };
}

export function splitCsvLine(line) {
  const cells = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (quoted) {
      if (char === '"' && line[i + 1] === '"') { current += '"'; i += 1; }
      else if (char === '"') quoted = false;
      else current += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") { cells.push(current); current = ""; }
    else current += char;
  }
  cells.push(current);
  return cells;
}

// CSV cell with quoting + spreadsheet formula-injection guard.
export function csvCell(value) {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\n\r]/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function toCsv(rows) {
  return `${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

// ---- timesheet lifecycle --------------------------------------------------

// draft -> approved -> locked. Locked is terminal for direct edits;
// corrections go through append-only revisions (scope section 3).
export function validateStatusTransition(from, to) {
  const allowed = { draft: ["approved"], approved: ["locked", "draft"], locked: [] };
  if (!TIMESHEET_STATUSES.includes(to)) {
    return { ok: false, error: "Status must be draft, approved, or locked." };
  }
  if (from === to) return { ok: false, error: `This crew sheet is already ${to}.` };
  if (!(allowed[from] || []).includes(to)) {
    return {
      ok: false,
      error: from === "locked"
        ? "This day is locked. Corrections are recorded as revisions, never silent edits."
        : `A ${from} crew sheet cannot move straight to ${to}.`,
    };
  }
  return { ok: true };
}

export function canEditEntries(status) {
  return status === "draft";
}

export function validateRevisionInput(body = {}) {
  const reason = trimmed(body.reason);
  if (!reason) return { ok: false, error: "Say why this locked day is being corrected." };
  if (reason.length > 500) return { ok: false, error: "Revision reason is too long (500 characters max)." };
  return { ok: true, value: { reason } };
}

// ---- exports --------------------------------------------------------------

// ADP-shaped payroll export rows: one row per worker x date x earning
// code x cost code. `computed` entries carry st/ot/dt hundredths (from
// splitWeekHours). Per diem is one PD row per worker for the period,
// amount in days. Earning-code tax treatment is set in ADP, not FORGE.
// An entry whose worker is absent from the load THROWS: a partial
// payroll export must never be labeled successful (#919). Ordering is
// fully deterministic (date, name, payroll ID, cost code, entry seq).
export function buildAdpExportRows({ workers, entries, job, periodStart, periodEnd }) {
  const workerById = new Map(workers.map((worker) => [worker.id, worker]));
  const rows = [["Employee ID", "Employee Name", "Work Date", "Earning Code", "Hours", "Cost Code", "Craft"]];
  const sorted = [...entries].sort((a, b) => (
    a.work_date.localeCompare(b.work_date)
    || (workerById.get(a.worker_id)?.full_name || "").localeCompare(
      workerById.get(b.worker_id)?.full_name || "")
    || (workerById.get(a.worker_id)?.payroll_employee_id || "").localeCompare(
      workerById.get(b.worker_id)?.payroll_employee_id || "")
    || String(a.cost_code).localeCompare(String(b.cost_code))
    || (a.entry_seq ?? 0) - (b.entry_seq ?? 0)
    || String(a.id).localeCompare(String(b.id))
  ));
  for (const entry of sorted) {
    const worker = workerById.get(entry.worker_id);
    if (!worker) {
      throw new Error(
        `Export stopped: entry ${entry.id} references a worker who is not in the export load. Nothing was exported.`,
      );
    }
    if (!entry.craft_code) {
      throw new Error(
        `Export stopped: entry ${entry.id} references a craft that is not in the export load. Nothing was exported.`,
      );
    }
    for (const [key, code] of [["st", PAY_CODES.st], ["ot", PAY_CODES.ot], ["dt", PAY_CODES.dt]]) {
      const hundredths = entry[`${key}_hundredths`] ?? 0;
      if (hundredths > 0) {
        rows.push([
          worker.payroll_employee_id, worker.full_name, entry.work_date, code,
          hundredthsToHours(hundredths).toFixed(2), entry.cost_code, entry.craft_code || "",
        ]);
      }
    }
  }
  const sortedWorkers = [...workers].sort((a, b) => (
    a.full_name.localeCompare(b.full_name)
    || a.payroll_employee_id.localeCompare(b.payroll_employee_id)
    || String(a.id).localeCompare(String(b.id))
  ));
  for (const worker of sortedWorkers) {
    const workerEntries = entries.filter((entry) => entry.worker_id === worker.id);
    const days = perDiemDays(workerEntries, worker, job, periodStart, periodEnd);
    if (days > 0) {
      rows.push([
        worker.payroll_employee_id, worker.full_name, periodEnd, PAY_CODES.perDiem,
        days.toFixed(2), "", "",
      ]);
    }
  }
  return rows;
}

// Client T&M hours report: burdened labor cost by cost code x craft.
// Gross-by-type only (ST x1, OT x1.5, DT x2 on base rate, plus burden);
// integer cents, rounded once per row.
export function buildClientHoursRows({ entries, crafts }) {
  const craftById = new Map(crafts.map((craft) => [craft.id, craft]));
  const buckets = new Map();
  for (const entry of entries) {
    const craft = craftById.get(entry.craft_id);
    if (!craft) {
      throw new Error(
        `Export stopped: entry ${entry.id} references a craft that is not in the export load. Nothing was exported.`,
      );
    }
    const key = JSON.stringify([entry.cost_code, craft.code]);
    if (!buckets.has(key)) {
      buckets.set(key, {
        costCode: entry.cost_code, craftCode: craft.code,
        st: 0, ot: 0, dt: 0, rateCents: craft.rate_cents, burdenPct: craft.burden_pct || 0,
      });
    }
    const bucket = buckets.get(key);
    bucket.st += entry.st_hundredths || 0;
    bucket.ot += entry.ot_hundredths || 0;
    bucket.dt += entry.dt_hundredths || 0;
  }
  const rows = [["Cost Code", "Craft", "ST Hours", "OT Hours", "DT Hours", "Burdened Labor Cost"]];
  for (const bucket of [...buckets.values()].sort((a, b) => (
    a.costCode.localeCompare(b.costCode) || a.craftCode.localeCompare(b.craftCode)
  ))) {
    const weightedHundredths = bucket.st + bucket.ot * 1.5 + bucket.dt * 2;
    const costCents = Math.round(
      (weightedHundredths / 100) * bucket.rateCents * (1 + bucket.burdenPct / 100),
    );
    rows.push([
      bucket.costCode, bucket.craftCode,
      hundredthsToHours(bucket.st).toFixed(2),
      hundredthsToHours(bucket.ot).toFixed(2),
      hundredthsToHours(bucket.dt).toFixed(2),
      (costCents / 100).toFixed(2),
    ]);
  }
  return rows;
}

// ---- synthetic demo seed --------------------------------------------------

const DEMO_CRAFTS = [
  { code: "GF", name: "General Foreman", rate_cents: 6500, burden_pct: 32, count: 2 },
  { code: "FM", name: "Foreman", rate_cents: 5800, burden_pct: 32, count: 4 },
  { code: "PF", name: "Pipefitter", rate_cents: 4800, burden_pct: 30, count: 12 },
  { code: "WELD", name: "Welder", rate_cents: 5200, burden_pct: 30, count: 8 },
  { code: "BM", name: "Boilermaker", rate_cents: 4700, burden_pct: 30, count: 8 },
  { code: "HELPER", name: "Helper", rate_cents: 2800, burden_pct: 28, count: 6 },
];

// Deterministic synthetic 40-man crew + one 7x12 week. Every name is
// labeled Demo; payroll IDs are DEMO-####. No real person, no ETS data.
export function buildDemoSeed({ ownerId, workweekStart, idFactory }) {
  const jobId = idFactory("tk_job");
  const job = {
    owner_id: ownerId, id: jobId,
    name: "Demo Turnaround (synthetic)",
    client_name: "Demo Client", site_name: "Demo Site",
    ot_preset: "turnaround_7x12", daily_st_cap: 8, daily_dt_after: 12,
    weekly_st_cap: 40, seventh_day_dt: true,
    per_diem_rule: "worked_day", per_diem_rate_cents: 12500,
    workweek_start: workweekStart, is_demo: true,
  };
  const crafts = DEMO_CRAFTS.map((craft) => ({
    owner_id: ownerId, id: idFactory("tk_craft"), job_id: jobId,
    code: craft.code, name: craft.name,
    rate_cents: craft.rate_cents, burden_pct: craft.burden_pct,
  }));
  const workers = [];
  let sequence = 0;
  DEMO_CRAFTS.forEach((demoCraft, craftIndex) => {
    for (let i = 0; i < demoCraft.count; i += 1) {
      sequence += 1;
      workers.push({
        owner_id: ownerId, id: idFactory("tk_worker"), job_id: jobId,
        craft_id: crafts[craftIndex].id,
        full_name: `Demo Worker ${String(sequence).padStart(2, "0")} (${demoCraft.code})`,
        payroll_employee_id: `DEMO-${String(sequence).padStart(4, "0")}`,
        badge_ref: `DEMO-BADGE-${String(sequence).padStart(3, "0")}`,
        per_diem_eligible: demoCraft.code !== "HELPER",
        status: "active",
      });
    }
  });
  const timesheets = [];
  const entries = [];
  for (let offset = 0; offset < 7; offset += 1) {
    const workDate = addDays(workweekStart, offset);
    const timesheetId = idFactory("tk_timesheet");
    timesheets.push({
      owner_id: ownerId, id: timesheetId, job_id: jobId,
      work_date: workDate, crew_name: "Demo Crew A",
      foreman_name: "Demo Foreman", status: offset < 5 ? "locked" : "draft",
      approved_by: offset < 5 ? "Demo Foreman" : null,
      approved_at: offset < 5 ? `${workDate}T18:00:00.000Z` : null,
      locked_by: offset < 5 ? "Demo Timekeeper" : null,
      locked_at: offset < 5 ? `${workDate}T19:00:00.000Z` : null,
    });
    for (const worker of workers) {
      // Sunday (offset 6) a few helpers are off, to show per-diem and
      // 7th-day DT differences in the export.
      if (offset === 6 && worker.full_name.includes("HELPER")
        && Number(worker.payroll_employee_id.slice(-2)) % 2 === 0) continue;
      entries.push({
        owner_id: ownerId, id: idFactory("tk_entry"),
        timesheet_id: timesheetId, worker_id: worker.id,
        craft_id: worker.craft_id, work_date: workDate,
        cost_code: offset < 3 ? "AREA-10-PIPE" : "AREA-20-EXCH",
        hours: 12, source: "demo",
      });
    }
  }
  // Compute ST/OT/DT splits per worker across the week.
  for (const worker of workers) {
    const workerEntries = entries.filter((entry) => entry.worker_id === worker.id);
    const { splits } = splitWeekHours(workerEntries, job, workweekStart);
    for (const entry of workerEntries) {
      const split = splits.get(entry.id);
      entry.st_hundredths = split.st;
      entry.ot_hundredths = split.ot;
      entry.dt_hundredths = split.dt;
    }
  }
  return { job, crafts, workers, timesheets, entries };
}
