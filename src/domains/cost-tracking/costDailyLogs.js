// FORGE Cost Tracking -- daily manpower/equipment/material logs (estimates),
// equipment rental records, estimate-vs-billed reconciliation, and the
// weekly report (pure, no I/O). Scope addenda Dec 23 23:40 / 23:44 / 23:46.
//
// Model:
//   * A daily log is one company on one project (+ cost code, optional
//     work package) on one date. Its lines are ESTIMATES priced at save
//     time from a PINNED rate-table version: the header stores the table
//     id, copied company/name/effective date, and a full rate snapshot,
//     so later rate edits never silently reprice a saved log. Editing an
//     estimated line reprices it from the snapshot; once a line is
//     billed its estimate is frozen (that is what variance measures).
//   * Manpower line: craft, headcount, ST/OT/DT TOTAL craft hours for
//     the day (same convention as remaining-work lines), per-diem
//     man-days (blank = headcount x 1 day). Priced at billing rates
//     (burden then markup; blank OT/DT derive 1.5x/2x ST).
//   * Equipment line: type, operated/bare, units, rental days accrued
//     that day, planned total rental days, operating hours per unit,
//     fuel gallons per unit (blank = operating hrs x burn estimate),
//     operator-in-manpower flag. Rental accrual: with a planned length,
//     the cheapest tier combination for the PLANNED length (minimums
//     enforced) is amortized per planned day, so the daily log accrues
//     at the estimated tier; without one, the accrued days price
//     directly. Delivery/pickup + unload/reload default OFF on daily
//     lines (the rental record carries them once, not daily).
//   * Operator double-count guard: operated units add operator cost
//     only when the operator is not already counted -- the explicit
//     flag, OR the operator craft appearing in the same log's manpower
//     lines, both force operator $0 with a plain-words note. Bare
//     rentals never add operator cost.
//   * Material receipt line: quantity priced like the projection
//     (unit price + markup + freight, tax on material+markup).
//   * Unpriced lines refuse to save (never silent $0) unless a manual
//     estimated-amount override carries the line, labeled manual.
//   * Reconciliation per line (and per rental record):
//     estimated -> billed -> reconciled. Billed/reconciled require a
//     billed amount + billed date; reconciled requires a reconciled
//     date; estimated carries none of them (DB check mirrors this).
//     Backward moves are corrections and clear the later fields.
//     Variance = billed - estimated (positive = billed over estimate);
//     variance % is null at a zero estimate. Effective actual = billed
//     amount once billed/reconciled, else the estimate -- the weekly
//     report always shows which portion is still estimated.
//   * Equipment rental record: vendor, type, operated/bare, units,
//     on-rent / planned off-rent / actual off-rent. Estimate prices the
//     PLANNED duration (cheapest tiers + minimums + delivery/pickup +
//     unload/reload); when the actual off-rent lands, the expected
//     billed amount reprices the ACTUAL duration from the same pinned
//     snapshot, and a tier-label change raises a boundary alert.
//     Duration = off-rent minus on-rent in days, minimum 1.
//   * Weekly report: week lines (estimated / billed / effective actual,
//     by kind/company/craft/type, manpower hours, equipment unit-days
//     + operating hours + fuel), to-date position, estimate-vs-billed
//     variance + estimating accuracy by company/kind/label, aged
//     unreconciled items (estimated older than the threshold, billed
//     not yet reconciled), rentals active in the week with tier
//     alerts, and projected final = effective actual to date + latest
//     pinned ETC (passed in) vs budget (passed in). NOTE: log actuals
//     and cost_transactions are separate actual sources until a
//     posting rule is chosen -- the report labels its source so the
//     two are never silently added together.

import {
  isValidDateText,
  manpowerBillingRates,
  normalizeKey,
  num,
  round2,
} from "./costRates";
import { equipmentRentalPrice } from "./costProjection";

export const LOG_LINE_KINDS = ["manpower", "equipment", "material"];
export const LOG_LINE_KIND_LABELS = {
  manpower: "Manpower",
  equipment: "Equipment",
  material: "Material",
};
export const RECONCILIATION_STATUSES = ["estimated", "billed", "reconciled"];
export const RECONCILIATION_STATUS_LABELS = {
  estimated: "Estimated",
  billed: "Billed",
  reconciled: "Reconciled",
};
export const DEFAULT_AGED_THRESHOLD_DAYS = 14;

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

function pick(body, ...names) {
  for (const name of names) {
    if (name in body) return { present: true, value: body[name] };
  }
  return { present: false, value: undefined };
}

function finiteNumber(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const number = Number(raw);
  return Number.isFinite(number) ? number : NaN;
}

export function addDays(dateText, days) {
  const date = new Date(`${dateText}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function daysBetween(fromText, toText) {
  const from = new Date(`${fromText}T00:00:00Z`).getTime();
  const to = new Date(`${toText}T00:00:00Z`).getTime();
  return Math.round((to - from) / 86400000);
}

function textField(body, errors, value, { camel, snake, label, max = 200, required = false, partial = false }) {
  const field = pick(body, camel, snake);
  if (!field.present) {
    if (!partial && required) errors[camel] = `${label} is required.`;
    else if (!partial) value[snake] = null;
    return;
  }
  if (field.value === null || field.value === "") {
    if (required) errors[camel] = `${label} is required.`;
    else value[snake] = null;
    return;
  }
  const text = trimmed(field.value);
  if (!text) errors[camel] = `${label} must be text${required ? "" : " or blank"}.`;
  else if (text.length > max) errors[camel] = `${label} is too long (${max} characters max).`;
  else value[snake] = text;
}

function dateField(body, errors, value, { camel, snake, label, required = false, partial = false }) {
  const field = pick(body, camel, snake);
  if (!field.present) {
    if (!partial && required) errors[camel] = `${label} is required.`;
    else if (!partial) value[snake] = null;
    return;
  }
  if (field.value === null || field.value === "") {
    if (required) errors[camel] = `${label} is required.`;
    else value[snake] = null;
    return;
  }
  const text = trimmed(field.value);
  if (!isValidDateText(text)) errors[camel] = `${label} must be a real date (YYYY-MM-DD)${required ? "" : " or blank"}.`;
  else value[snake] = text;
}

function numberField(body, errors, value, {
  camel, snake, label, partial = false, defaultValue = 0, integer = false, min = 0,
}) {
  const field = pick(body, camel, snake);
  if (!field.present) {
    if (!partial) value[snake] = defaultValue;
    return;
  }
  const number = finiteNumber(field.value);
  if (number === null) value[snake] = defaultValue;
  else if (Number.isNaN(number) || number < min) errors[camel] = `${label} must be ${min === 0 ? "zero or more" : `${min} or more`}.`;
  else if (integer && !Number.isInteger(number)) errors[camel] = `${label} must be a whole number.`;
  else value[snake] = number;
}

function booleanField(body, errors, value, { camel, snake, label, partial = false, defaultValue = false }) {
  const field = pick(body, camel, snake);
  if (!field.present) {
    if (!partial) value[snake] = defaultValue;
    return;
  }
  if (typeof field.value === "boolean") value[snake] = field.value;
  else if (field.value === "true" || field.value === 1) value[snake] = true;
  else if (field.value === "false" || field.value === 0) value[snake] = false;
  else errors[camel] = `${label} must be yes or no.`;
}

function idField(body, errors, value, { camel, snake, label, required = false, partial = false }) {
  const field = pick(body, camel, snake);
  if (!field.present) {
    if (!partial && required) errors[camel] = `${label} is required.`;
    else if (!partial) value[snake] = null;
    return;
  }
  if (field.value === null || field.value === "") {
    if (required) errors[camel] = `${label} is required.`;
    else value[snake] = null;
    return;
  }
  const text = trimmed(field.value);
  if (!text) errors[camel] = `${label} must be a record or none.`;
  else value[snake] = text;
}

// One log line, unified shape: every kind carries every column with
// defaults so the DB row is uniform; only the kind's fields price.
export function validateLogLineInput(kind, input, { partial = false } = {}) {
  const errors = {};
  const value = { kind };
  const body = input && typeof input === "object" ? input : {};
  if (!LOG_LINE_KINDS.includes(kind)) {
    return { ok: false, errors: { kind: "Line kind must be manpower, equipment, or material." }, value };
  }
  const labelNames = {
    manpower: ["craft", "craft", "A craft"],
    equipment: ["equipmentType", "equipment_type", "An equipment type"],
    material: ["materialName", "material_name", "A material name"],
  }[kind];
  const labelField = pick(body, labelNames[0], labelNames[1], "label");
  if (!labelField.present) {
    if (!partial) errors[labelNames[0]] = `${labelNames[2]} is required.`;
  } else {
    const text = trimmed(labelField.value);
    if (!text) errors[labelNames[0]] = `${labelNames[2]} is required.`;
    else value.label = text;
  }
  textField(body, errors, value, { camel: "notes", snake: "notes", label: "Notes", max: 2000, partial });
  numberField(body, errors, value, {
    camel: "estimatedAmountOverride", snake: "estimated_amount_override",
    label: "Manual estimated amount", defaultValue: null, partial,
  });
  // Manpower fields.
  numberField(body, errors, value, { camel: "headcount", snake: "headcount", label: "Headcount", integer: true, partial });
  numberField(body, errors, value, { camel: "stHours", snake: "st_hours", label: "Straight-time hours", partial });
  numberField(body, errors, value, { camel: "otHours", snake: "ot_hours", label: "Overtime hours", partial });
  numberField(body, errors, value, { camel: "dtHours", snake: "dt_hours", label: "Doubletime hours", partial });
  numberField(body, errors, value, {
    camel: "perDiemDays", snake: "per_diem_days", label: "Per-diem man-days", defaultValue: null, partial,
  });
  // Equipment fields.
  booleanField(body, errors, value, { camel: "operated", snake: "operated", label: "Operated", partial });
  numberField(body, errors, value, { camel: "units", snake: "units", label: "Units", integer: true, min: 1, defaultValue: 1, partial });
  numberField(body, errors, value, { camel: "rentalDays", snake: "rental_days", label: "Rental days accrued", defaultValue: 1, partial });
  numberField(body, errors, value, {
    camel: "plannedRentalDays", snake: "planned_rental_days", label: "Planned total rental days", defaultValue: null, partial,
  });
  numberField(body, errors, value, {
    camel: "operatingHoursPerUnit", snake: "operating_hours_per_unit", label: "Operating hours per unit", partial,
  });
  numberField(body, errors, value, {
    camel: "fuelGallonsPerUnit", snake: "fuel_gallons_per_unit", label: "Fuel gallons per unit", defaultValue: null, partial,
  });
  numberField(body, errors, value, {
    camel: "fuelPricePerGal", snake: "fuel_price_per_gal", label: "Fuel price per gallon", defaultValue: null, partial,
  });
  booleanField(body, errors, value, {
    camel: "operatorInManpower", snake: "operator_in_manpower", label: "Operator already in manpower", partial,
  });
  booleanField(body, errors, value, {
    camel: "includeFuel", snake: "include_fuel", label: "Include fuel", defaultValue: true, partial,
  });
  booleanField(body, errors, value, {
    camel: "includeDeliveryPickup", snake: "include_delivery_pickup", label: "Include delivery/pickup", partial,
  });
  booleanField(body, errors, value, {
    camel: "includeUnloadReload", snake: "include_unload_reload", label: "Include unload/reload", partial,
  });
  // Material fields.
  numberField(body, errors, value, { camel: "quantity", snake: "quantity", label: "Quantity received", partial });
  textField(body, errors, value, { camel: "unitOfMeasure", snake: "unit_of_measure", label: "Unit of measure", max: 60, partial });

  if (kind === "manpower" && !partial && !errors.headcount && !(value.headcount >= 1)
    && !(value.st_hours > 0 || value.ot_hours > 0 || value.dt_hours > 0)) {
    errors.headcount = "Give a headcount or hours for this craft.";
  }
  if (kind === "equipment" && !partial && !errors.rentalDays
    && !(value.rental_days > 0) && !(value.operating_hours_per_unit > 0)) {
    errors.rentalDays = "Give rental days accrued or operating hours for this equipment.";
  }
  if (kind === "material" && !partial && !errors.quantity && !(value.quantity > 0)
    && value.estimated_amount_override === null) {
    errors.quantity = "Give a quantity received, or a manual estimated amount.";
  }
  return { ok: Object.keys(errors).length === 0, errors, value };
}

export function validateDailyLogInput(input, { partial = false } = {}) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};
  idField(body, errors, value, { camel: "projectId", snake: "project_id", label: "A project", required: true, partial });
  idField(body, errors, value, { camel: "costCodeId", snake: "cost_code_id", label: "A cost code", required: true, partial });
  idField(body, errors, value, { camel: "workPackageId", snake: "work_package_id", label: "Work package", partial });
  idField(body, errors, value, { camel: "rateTableId", snake: "rate_table_id", label: "Rate table", partial });
  textField(body, errors, value, { camel: "companyName", snake: "company_name", label: "Company name", required: true, partial });
  dateField(body, errors, value, { camel: "logDate", snake: "log_date", label: "Log date", required: true, partial });
  textField(body, errors, value, { camel: "notes", snake: "notes", label: "Notes", max: 2000, partial });

  const lines = {};
  for (const kind of LOG_LINE_KINDS) {
    const field = pick(body, `${kind}Lines`, `${kind}_lines`);
    if (!field.present) continue;
    if (!Array.isArray(field.value)) {
      errors[`${kind}Lines`] = `${kind} lines must be a list.`;
      continue;
    }
    lines[kind] = [];
    field.value.forEach((raw, index) => {
      const result = validateLogLineInput(kind, raw);
      if (!result.ok) {
        errors[`${kind}Lines`] = `${kind} line ${index + 1}: ${Object.values(result.errors)[0]}`;
      } else lines[kind].push(result.value);
    });
  }
  if (!partial && !Object.keys(errors).length) {
    const count = LOG_LINE_KINDS.reduce((sum, kind) => sum + (lines[kind]?.length || 0), 0);
    if (count === 0) errors.manpowerLines = "Add at least one manpower, equipment, or material line to the daily log.";
  }
  return { ok: Object.keys(errors).length === 0, errors, value, lines };
}

function findRate(rows, keyOf, wanted) {
  const key = normalizeKey(wanted);
  return (rows || []).find((row) => keyOf(row) === key) || null;
}

function operatorPrice({ operated, operatorInManpower, operatingHours, rate, manpowerRates, manpowerCrafts, label }) {
  if (!operated) return { cost: 0, ratePerHour: null, note: "bare rental — no operator cost added" };
  if (operatorInManpower) {
    return { cost: 0, ratePerHour: null, note: "operator hours already in manpower — not double-counted" };
  }
  if (rate.operator_craft && manpowerCrafts.has(normalizeKey(rate.operator_craft))) {
    return {
      cost: 0, ratePerHour: null,
      note: `operator craft "${rate.operator_craft}" is already in today's manpower log — not double-counted`,
    };
  }
  if (!(operatingHours > 0)) return { cost: 0, ratePerHour: null, note: "no operating hours logged — no operator cost" };
  let ratePerHour = null;
  if (rate.operator_rate_per_hour !== null && rate.operator_rate_per_hour !== undefined) {
    ratePerHour = num(rate.operator_rate_per_hour);
  } else if (rate.operator_craft) {
    const craftRate = findRate(manpowerRates, (row) => normalizeKey(row.craft), rate.operator_craft);
    if (craftRate) ratePerHour = manpowerBillingRates(craftRate).st;
  }
  if (ratePerHour === null) {
    return {
      error: `Operated "${label}" has operating hours but no operator rate — set an operator $/hr or an operator craft with a manpower rate, or mark the operator as already in manpower.`,
    };
  }
  return { cost: round2(operatingHours * ratePerHour), ratePerHour, note: null };
}

// Price one day's lines against the pinned rate snapshot.
// lines: flat validated line values (any kind). rates: { manpower,
// equipment, material } snapshot rows. Returns { ok, errors, warnings,
// lines: [{ ...line, estimated_amount, estimate_source,
// estimate_breakdown }], totals }.
export function priceDailyLogLines(lines, rates) {
  const errors = [];
  const warnings = [];
  const manpowerRates = rates?.manpower || [];
  const equipmentRates = rates?.equipment || [];
  const materialRates = rates?.material || [];
  const manpowerCrafts = new Set(
    (lines || []).filter((line) => line.kind === "manpower").map((line) => normalizeKey(line.label)),
  );
  const priced = [];
  const totals = { manpower: 0, equipment: 0, material: 0, total: 0 };

  for (const line of lines || []) {
    const lineErrors = [];
    let computed = null;
    let breakdown = {};
    if (line.kind === "manpower") {
      const rate = findRate(manpowerRates, (row) => normalizeKey(row.craft), line.label);
      if (!rate) lineErrors.push(`No manpower rate for craft "${line.label}" in this rate table.`);
      else {
        const billing = manpowerBillingRates(rate);
        const labor = round2(
          num(line.st_hours) * billing.st + num(line.ot_hours) * billing.ot + num(line.dt_hours) * billing.dt,
        );
        const perDiemDays = line.per_diem_days === null || line.per_diem_days === undefined
          ? num(line.headcount) : num(line.per_diem_days);
        const perDiem = round2(perDiemDays * num(rate.per_diem_per_day));
        computed = round2(labor + perDiem);
        breakdown = {
          craft: rate.craft, headcount: num(line.headcount),
          stHours: num(line.st_hours), otHours: num(line.ot_hours), dtHours: num(line.dt_hours),
          stRate: billing.st, otRate: billing.ot, dtRate: billing.dt,
          otDerived: billing.otDerived, dtDerived: billing.dtDerived,
          laborCost: labor, perDiemDays, perDiemPerDay: num(rate.per_diem_per_day), perDiemCost: perDiem,
        };
      }
    } else if (line.kind === "equipment") {
      const operated = Boolean(line.operated);
      const rate = (equipmentRates || []).find((row) => (
        normalizeKey(row.equipment_type) === normalizeKey(line.label)
        && Boolean(row.operated) === operated
      )) || null;
      if (!rate) {
        lineErrors.push(`No ${operated ? "operated" : "bare"} equipment rate for "${line.label}" in this rate table.`);
      } else {
        const units = Math.max(Math.trunc(num(line.units)) || 1, 1);
        const rentalDays = num(line.rental_days);
        const plannedDays = line.planned_rental_days === null || line.planned_rental_days === undefined
          ? null : num(line.planned_rental_days);
        let rentalPerUnit = 0;
        let tierLabel = "no rental time";
        let minimumApplied = false;
        let accrualNote = null;
        if (rentalDays > 0) {
          if (plannedDays && plannedDays > 0) {
            const planned = equipmentRentalPrice(
              { planned_rental_days: plannedDays, planned_rental_hours: null }, rate,
            );
            if (!planned) lineErrors.push(`"${line.label}" cannot be priced for a planned ${plannedDays} day(s) — no daily/weekly/monthly tier covers it.`);
            else {
              rentalPerUnit = round2((planned.rentalCost / plannedDays) * rentalDays);
              tierLabel = planned.tierLabel;
              minimumApplied = planned.minimumApplied;
              accrualNote = `accruing at the planned ${plannedDays}-day tier (${planned.tierLabel}, ${planned.rentalCost} per unit) over ${rentalDays} day(s)`;
            }
          } else {
            const direct = equipmentRentalPrice(
              { planned_rental_days: rentalDays, planned_rental_hours: null }, rate,
            );
            if (!direct) lineErrors.push(`"${line.label}" cannot be priced for ${rentalDays} day(s) — no daily/weekly/monthly tier covers it.`);
            else {
              rentalPerUnit = direct.rentalCost;
              tierLabel = direct.tierLabel;
              minimumApplied = direct.minimumApplied;
            }
          }
        }
        const operatingHours = num(line.operating_hours_per_unit);
        const deliveryPickup = line.include_delivery_pickup
          ? round2(num(rate.delivery_cost) + num(rate.pickup_cost)) : 0;
        const unloadReload = line.include_unload_reload
          ? round2(num(rate.unload_cost) + num(rate.reload_cost)) : 0;
        let fuel = 0;
        let fuelGallons = 0;
        let fuelSource = null;
        if (line.include_fuel !== false) {
          if (line.fuel_gallons_per_unit !== null && line.fuel_gallons_per_unit !== undefined) {
            fuelGallons = num(line.fuel_gallons_per_unit);
            fuelSource = "gallons issued (logged)";
          } else if (operatingHours > 0) {
            fuelGallons = round2(operatingHours * num(rate.fuel_burn_gph));
            fuelSource = "estimated from operating hours x burn rate";
          }
          const fuelPrice = line.fuel_price_per_gal === null || line.fuel_price_per_gal === undefined
            ? num(rate.fuel_price_per_gal) : num(line.fuel_price_per_gal);
          fuel = round2(fuelGallons * fuelPrice);
          breakdown.fuelPricePerGal = fuelPrice;
        }
        const operator = operatorPrice({
          operated, operatorInManpower: Boolean(line.operator_in_manpower),
          operatingHours, rate, manpowerRates, manpowerCrafts, label: line.label,
        });
        if (operator.error) lineErrors.push(operator.error);
        if (!lineErrors.length) {
          const perUnit = round2(rentalPerUnit + deliveryPickup + unloadReload + fuel + operator.cost);
          computed = round2(perUnit * units);
          breakdown = {
            ...breakdown,
            equipmentType: rate.equipment_type, operated, units,
            rentalDays, plannedRentalDays: plannedDays,
            tierLabel, minimumApplied, minRentalDays: Math.trunc(num(rate.min_rental_days)),
            accrualNote,
            rentalCostPerUnit: rentalPerUnit,
            deliveryPickupPerUnit: deliveryPickup,
            unloadReloadPerUnit: unloadReload,
            fuelType: rate.fuel_type || null,
            fuelGallonsPerUnit: fuelGallons, fuelSource, fuelCostPerUnit: fuel,
            operatingHoursPerUnit: operatingHours,
            operatorCraft: rate.operator_craft || null,
            operatorRatePerHour: operator.ratePerHour,
            operatorCostPerUnit: operator.cost,
            operatorNote: operator.note,
            totalPerUnit: perUnit,
          };
        }
      }
    } else if (line.kind === "material") {
      const rate = findRate(materialRates, (row) => normalizeKey(row.material_name), line.label);
      if (!rate) lineErrors.push(`No material rate for "${line.label}" in this rate table.`);
      else {
        const quantity = num(line.quantity);
        const base = round2(quantity * num(rate.unit_price));
        const markup = round2(base * num(rate.markup_pct) / 100);
        const freight = round2(quantity * num(rate.freight_per_unit));
        const tax = round2((base + markup) * num(rate.tax_pct) / 100);
        computed = round2(base + markup + freight + tax);
        breakdown = {
          materialName: rate.material_name, unitOfMeasure: rate.unit_of_measure || null,
          quantity, unitPrice: num(rate.unit_price), baseCost: base,
          markupPct: num(rate.markup_pct), markupCost: markup,
          freightPerUnit: num(rate.freight_per_unit), freightCost: freight,
          taxPct: num(rate.tax_pct), taxCost: tax,
        };
      }
    } else {
      lineErrors.push(`Unknown line kind "${line.kind}".`);
    }

    const override = line.estimated_amount_override === null || line.estimated_amount_override === undefined
      ? null : num(line.estimated_amount_override);
    if (lineErrors.length && override === null) {
      errors.push(...lineErrors);
      continue;
    }
    if (lineErrors.length) warnings.push(...lineErrors);
    const estimated = override !== null ? round2(override) : computed;
    priced.push({
      ...line,
      estimated_amount: estimated,
      estimate_source: override !== null ? "manual_override" : "rate_table",
      estimate_breakdown: { ...breakdown, computedAmount: computed, unpriced: lineErrors },
    });
    totals[line.kind] = round2(totals[line.kind] + estimated);
    totals.total = round2(totals.total + estimated);
  }
  return { ok: errors.length === 0, errors, warnings, lines: priced, totals };
}

// ---------------------------------------------------------------------
// Equipment rental records: estimate at planned duration, expected
// billed repriced at actual duration, same pinned snapshot.
// ---------------------------------------------------------------------

export function validateRentalInput(input, { partial = false } = {}) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};
  idField(body, errors, value, { camel: "projectId", snake: "project_id", label: "A project", required: true, partial });
  idField(body, errors, value, { camel: "costCodeId", snake: "cost_code_id", label: "A cost code", required: true, partial });
  idField(body, errors, value, { camel: "workPackageId", snake: "work_package_id", label: "Work package", partial });
  idField(body, errors, value, { camel: "rateTableId", snake: "rate_table_id", label: "Rate table", partial });
  textField(body, errors, value, { camel: "companyName", snake: "company_name", label: "Company name", required: true, partial });
  textField(body, errors, value, { camel: "vendorName", snake: "vendor_name", label: "Vendor name", partial });
  textField(body, errors, value, { camel: "equipmentType", snake: "equipment_type", label: "Equipment type", required: true, partial });
  booleanField(body, errors, value, { camel: "operated", snake: "operated", label: "Operated", partial });
  numberField(body, errors, value, { camel: "units", snake: "units", label: "Units", integer: true, min: 1, defaultValue: 1, partial });
  dateField(body, errors, value, { camel: "onRentDate", snake: "on_rent_date", label: "On-rent date", required: true, partial });
  dateField(body, errors, value, { camel: "plannedOffRentDate", snake: "planned_off_rent_date", label: "Planned off-rent date", required: true, partial });
  dateField(body, errors, value, { camel: "actualOffRentDate", snake: "actual_off_rent_date", label: "Actual off-rent date", partial });
  booleanField(body, errors, value, {
    camel: "includeDeliveryPickup", snake: "include_delivery_pickup", label: "Include delivery/pickup", defaultValue: true, partial,
  });
  booleanField(body, errors, value, {
    camel: "includeUnloadReload", snake: "include_unload_reload", label: "Include unload/reload", defaultValue: true, partial,
  });
  numberField(body, errors, value, {
    camel: "estimatedAmountOverride", snake: "estimated_amount_override",
    label: "Manual estimated amount", defaultValue: null, partial,
  });
  textField(body, errors, value, { camel: "notes", snake: "notes", label: "Notes", max: 2000, partial });
  if (value.on_rent_date && value.planned_off_rent_date
    && value.planned_off_rent_date < value.on_rent_date) {
    errors.plannedOffRentDate = "Planned off-rent cannot be before the on-rent date.";
  }
  if (value.on_rent_date && value.actual_off_rent_date
    && value.actual_off_rent_date < value.on_rent_date) {
    errors.actualOffRentDate = "Actual off-rent cannot be before the on-rent date.";
  }
  return { ok: Object.keys(errors).length === 0, errors, value };
}

export function rentalDurationDays(onRentDate, offRentDate) {
  if (!isValidDateText(onRentDate || "") || !isValidDateText(offRentDate || "")) return null;
  return Math.max(daysBetween(onRentDate, offRentDate), 1);
}

// Price a rental record against its pinned snapshot. Returns
// { ok, errors, warnings, estimated_amount, estimate_source,
//   expected_billed_amount, breakdown } -- expected is null until the
// actual off-rent date is known.
export function priceRentalRecord(rental, rates) {
  const errors = [];
  const equipmentRates = rates?.equipment || [];
  const operated = Boolean(rental.operated);
  const rate = (equipmentRates || []).find((row) => (
    normalizeKey(row.equipment_type) === normalizeKey(rental.equipment_type)
    && Boolean(row.operated) === operated
  )) || null;
  const plannedDays = rentalDurationDays(rental.on_rent_date, rental.planned_off_rent_date);
  const actualDays = rental.actual_off_rent_date
    ? rentalDurationDays(rental.on_rent_date, rental.actual_off_rent_date) : null;
  let breakdown = { plannedDays, actualDays };
  let computedEstimate = null;
  let expected = null;
  if (!rate) {
    errors.push(`No ${operated ? "operated" : "bare"} equipment rate for "${rental.equipment_type}" in this rate table.`);
  } else if (plannedDays === null) {
    errors.push("Give on-rent and planned off-rent dates to price this rental.");
  } else {
    const units = Math.max(Math.trunc(num(rental.units)) || 1, 1);
    const deliveryPickup = rental.include_delivery_pickup === false
      ? 0 : round2(num(rate.delivery_cost) + num(rate.pickup_cost));
    const unloadReload = rental.include_unload_reload === false
      ? 0 : round2(num(rate.unload_cost) + num(rate.reload_cost));
    const priceFor = (days) => {
      const tier = equipmentRentalPrice({ planned_rental_days: days, planned_rental_hours: null }, rate);
      if (!tier) return null;
      return {
        tier,
        perUnit: round2(tier.rentalCost + deliveryPickup + unloadReload),
        total: round2((tier.rentalCost + deliveryPickup + unloadReload) * units),
      };
    };
    const planned = priceFor(plannedDays);
    if (!planned) {
      errors.push(`"${rental.equipment_type}" cannot be priced for a planned ${plannedDays} day(s) — no daily/weekly/monthly tier covers it.`);
    } else {
      computedEstimate = planned.total;
      breakdown = {
        ...breakdown,
        equipmentType: rate.equipment_type, operated, units,
        plannedTierLabel: planned.tier.tierLabel,
        plannedBillableDays: planned.tier.billableDays,
        plannedMinimumApplied: planned.tier.minimumApplied,
        minRentalDays: Math.trunc(num(rate.min_rental_days)),
        rentalCostPerUnit: planned.tier.rentalCost,
        deliveryPickupPerUnit: deliveryPickup,
        unloadReloadPerUnit: unloadReload,
        estimatedPerUnit: planned.perUnit,
      };
      if (actualDays !== null) {
        const actual = priceFor(actualDays);
        if (!actual) {
          errors.push(`"${rental.equipment_type}" cannot be priced for an actual ${actualDays} day(s) — no daily/weekly/monthly tier covers it.`);
        } else {
          expected = actual.total;
          breakdown.actualTierLabel = actual.tier.tierLabel;
          breakdown.actualBillableDays = actual.tier.billableDays;
          breakdown.actualMinimumApplied = actual.tier.minimumApplied;
          breakdown.actualRentalCostPerUnit = actual.tier.rentalCost;
          breakdown.expectedPerUnit = actual.perUnit;
          breakdown.tierBoundaryCrossed = actual.tier.tierLabel !== planned.tier.tierLabel;
          breakdown.expectedVsEstimate = round2(expected - computedEstimate);
        }
      }
    }
  }
  const override = rental.estimated_amount_override === null || rental.estimated_amount_override === undefined
    ? null : num(rental.estimated_amount_override);
  const ok = override !== null ? true : errors.length === 0;
  return {
    ok,
    errors: override !== null ? [] : errors,
    warnings: override !== null ? errors : [],
    estimated_amount: override !== null ? round2(override) : computedEstimate,
    estimate_source: override !== null ? "manual_override" : "rate_table",
    expected_billed_amount: expected,
    breakdown: { ...breakdown, computedEstimateAmount: computedEstimate, unpriced: errors },
  };
}

// ---------------------------------------------------------------------
// Reconciliation: estimated -> billed -> reconciled.
// ---------------------------------------------------------------------

export function reconciliationConsistencyError({ status, billedAmount, billedDate, reconciledDate }) {
  if (!RECONCILIATION_STATUSES.includes(status)) {
    return "Status must be estimated, billed, or reconciled.";
  }
  const hasBilledAmount = billedAmount !== null && billedAmount !== undefined;
  if (status === "estimated") {
    if (hasBilledAmount || billedDate || reconciledDate) {
      return "An estimated line cannot carry a billed amount or dates — mark it billed first, or clear them to move it back to estimated.";
    }
    return null;
  }
  if (!hasBilledAmount) return "A billed line needs the billed amount from the invoice.";
  if (!(Number(billedAmount) >= 0)) return "Billed amount must be zero or more.";
  if (!isValidDateText(billedDate || "")) return "A billed line needs the billed date (YYYY-MM-DD).";
  if (status === "billed" && reconciledDate) {
    return "A billed (not yet reconciled) line cannot carry a reconciled date.";
  }
  if (status === "reconciled") {
    if (!isValidDateText(reconciledDate || "")) return "A reconciled line needs the reconciled date (YYYY-MM-DD).";
    if (reconciledDate < billedDate) return "Reconciled date cannot be before the billed date.";
  }
  return null;
}

// Merge a reconciliation patch onto an existing line/rental row.
// Backward moves clear later fields (correction path); forward moves
// require the fields that prove them. Returns { ok, errors, value }
// with snake_case reconciliation columns only.
export function validateReconciliationPatch(existing, input, { today = null } = {}) {
  const body = input && typeof input === "object" ? input : {};
  const errors = {};
  const current = {
    status: existing?.status || "estimated",
    billed_amount: existing?.billed_amount ?? null,
    billed_date: existing?.billed_date ?? null,
    reconciled_date: existing?.reconciled_date ?? null,
    invoice_ref: existing?.invoice_ref ?? null,
  };
  const next = { ...current };
  const statusField = pick(body, "status");
  if (statusField.present) {
    const status = trimmed(statusField.value);
    if (!RECONCILIATION_STATUSES.includes(status)) errors.status = "Status must be estimated, billed, or reconciled.";
    else next.status = status;
  }
  const billedAmount = pick(body, "billedAmount", "billed_amount");
  if (billedAmount.present) {
    const number = finiteNumber(billedAmount.value);
    if (number === null) next.billed_amount = null;
    else if (Number.isNaN(number) || number < 0) errors.billedAmount = "Billed amount must be zero or more.";
    else next.billed_amount = round2(number);
  }
  for (const [camel, snake, label] of [
    ["billedDate", "billed_date", "Billed date"],
    ["reconciledDate", "reconciled_date", "Reconciled date"],
  ]) {
    const field = pick(body, camel, snake);
    if (!field.present) continue;
    if (field.value === null || field.value === "") next[snake] = null;
    else if (!isValidDateText(trimmed(field.value))) errors[camel] = `${label} must be a real date (YYYY-MM-DD) or blank.`;
    else next[snake] = trimmed(field.value);
  }
  const invoiceRef = pick(body, "invoiceRef", "invoice_ref");
  if (invoiceRef.present) {
    if (invoiceRef.value === null || invoiceRef.value === "") next.invoice_ref = null;
    else if (!trimmed(invoiceRef.value)) errors.invoiceRef = "Invoice reference must be text or blank.";
    else if (trimmed(invoiceRef.value).length > 200) errors.invoiceRef = "Invoice reference is too long (200 characters max).";
    else next.invoice_ref = trimmed(invoiceRef.value);
  }
  if (Object.keys(errors).length) return { ok: false, errors, value: null };

  // Transition rules: moving back clears what the later stage proved;
  // moving to reconciled defaults the reconciled date to today.
  if (next.status === "estimated" && current.status !== "estimated"
    && !billedAmount.present) {
    next.billed_amount = null;
    next.billed_date = null;
    next.reconciled_date = null;
    next.invoice_ref = null;
  }
  if (next.status === "billed" && current.status === "reconciled") {
    next.reconciled_date = null;
  }
  if (next.status === "reconciled" && !next.reconciled_date && today) {
    next.reconciled_date = today;
  }
  const consistency = reconciliationConsistencyError({
    status: next.status,
    billedAmount: next.billed_amount,
    billedDate: next.billed_date,
    reconciledDate: next.reconciled_date,
  });
  if (consistency) return { ok: false, errors: { status: consistency }, value: null };
  return { ok: true, errors: {}, value: next };
}

export function enrichReconcilable(row) {
  const estimated = num(row.estimated_amount);
  const billed = row.billed_amount === null || row.billed_amount === undefined
    ? null : num(row.billed_amount);
  const variance = billed === null ? null : round2(billed - estimated);
  return {
    ...row,
    varianceAmount: variance,
    variancePct: variance === null || estimated === 0 ? null : round2((variance / estimated) * 100),
    effectiveAmount: billed === null ? estimated : billed,
    isEstimated: row.status === "estimated",
  };
}

// items: normalized reconcilable rows with kind, label, company_name,
// log_date (or on_rent_date), status, estimated_amount, billed_amount,
// billed_date. Returns totals + estimating accuracy groupings + aged.
export function summarizeReconciliation(items, { asOfDate = null, agedThresholdDays = DEFAULT_AGED_THRESHOLD_DAYS } = {}) {
  const enriched = (items || []).map(enrichReconcilable);
  const totals = {
    count: enriched.length,
    estimatedOpenCount: 0, estimatedOpenAmount: 0,
    billedCount: 0, billedAmount: 0,
    reconciledCount: 0, reconciledAmount: 0,
    estimatedTotal: 0, billedTotal: 0, effectiveTotal: 0,
    varianceAmount: 0, variancePct: null,
  };
  let varianceEstimatedBase = 0;
  const groups = { byCompany: new Map(), byKind: new Map(), byLabel: new Map() };
  const groupFor = (map, key, label) => {
    if (!map.has(key)) {
      map.set(key, {
        key, label, count: 0, estimatedAmount: 0, billedAmount: 0,
        varianceAmount: 0, variancePct: null, openEstimatedAmount: 0,
      });
    }
    return map.get(key);
  };
  for (const item of enriched) {
    const estimated = num(item.estimated_amount);
    totals.estimatedTotal = round2(totals.estimatedTotal + estimated);
    totals.effectiveTotal = round2(totals.effectiveTotal + item.effectiveAmount);
    if (item.status === "estimated") {
      totals.estimatedOpenCount += 1;
      totals.estimatedOpenAmount = round2(totals.estimatedOpenAmount + estimated);
    } else {
      if (item.status === "billed") {
        totals.billedCount += 1;
        totals.billedAmount = round2(totals.billedAmount + num(item.billed_amount));
      } else {
        totals.reconciledCount += 1;
        totals.reconciledAmount = round2(totals.reconciledAmount + num(item.billed_amount));
      }
      totals.billedTotal = round2(totals.billedTotal + num(item.billed_amount));
      totals.varianceAmount = round2(totals.varianceAmount + item.varianceAmount);
      varianceEstimatedBase = round2(varianceEstimatedBase + estimated);
    }
    for (const [map, key, label] of [
      [groups.byCompany, normalizeKey(item.company_name) || "(no company)", item.company_name || "(no company)"],
      [groups.byKind, item.kind || "other", LOG_LINE_KIND_LABELS[item.kind] || item.kind || "Other"],
      [groups.byLabel, `${item.kind || ""}|${normalizeKey(item.label)}`, item.label || "(unlabeled)"],
    ]) {
      const group = groupFor(map, key, label);
      group.count += 1;
      if (item.status === "estimated") {
        group.openEstimatedAmount = round2(group.openEstimatedAmount + estimated);
      } else {
        group.estimatedAmount = round2(group.estimatedAmount + estimated);
        group.billedAmount = round2(group.billedAmount + num(item.billed_amount));
        group.varianceAmount = round2(group.varianceAmount + item.varianceAmount);
      }
    }
  }
  totals.variancePct = varianceEstimatedBase === 0
    ? null : round2((totals.varianceAmount / varianceEstimatedBase) * 100);
  const finishGroups = (map) => [...map.values()]
    .map((group) => ({
      ...group,
      variancePct: group.estimatedAmount === 0
        ? null : round2((group.varianceAmount / group.estimatedAmount) * 100),
    }))
    .sort((a, b) => Math.abs(b.varianceAmount) - Math.abs(a.varianceAmount)
      || String(a.label).localeCompare(String(b.label)));

  let aged = [];
  if (asOfDate && isValidDateText(asOfDate)) {
    const cutoff = addDays(asOfDate, -Math.max(Math.trunc(num(agedThresholdDays)), 0));
    aged = enriched
      .filter((item) => (
        (item.status === "estimated" && item.log_date && item.log_date <= cutoff)
        || (item.status === "billed" && item.billed_date && item.billed_date <= cutoff)
      ))
      .map((item) => ({
        ...item,
        ageDays: daysBetween(item.status === "estimated" ? item.log_date : item.billed_date, asOfDate),
        agedReason: item.status === "estimated"
          ? `still estimated ${daysBetween(item.log_date, asOfDate)} days after the log date — no billing yet`
          : `billed ${daysBetween(item.billed_date, asOfDate)} days ago — not yet reconciled`,
      }))
      .sort((a, b) => b.ageDays - a.ageDays);
  }
  return {
    totals,
    byCompany: finishGroups(groups.byCompany),
    byKind: finishGroups(groups.byKind),
    byLabel: finishGroups(groups.byLabel),
    aged,
    agedThresholdDays,
    asOfDate,
  };
}

// ---------------------------------------------------------------------
// Weekly report.
// ---------------------------------------------------------------------

export function validateWeeklyReportInput(input) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};
  dateField(body, errors, value, { camel: "weekStartDate", snake: "week_start_date", label: "Week start date", required: true });
  idField(body, errors, value, { camel: "projectId", snake: "project_id", label: "Project" });
  textField(body, errors, value, { camel: "notes", snake: "notes", label: "Notes", max: 2000 });
  return { ok: Object.keys(errors).length === 0, errors, value };
}

// logs: daily log headers; lines: flat line rows carrying log_id (the
// header supplies project/company/log_date); rentals: rental rows;
// budgetTotal / etcTotal: passed-in forecast basis (null = not shown).
export function buildWeeklyReport({
  weekStartDate,
  projectId = null,
  logs = [],
  lines = [],
  rentals = [],
  budgetTotal = null,
  etcTotal = null,
  committedRemaining = null,
  asOfDate = null,
  agedThresholdDays = DEFAULT_AGED_THRESHOLD_DAYS,
} = {}) {
  const weekEndDate = addDays(weekStartDate, 6);
  const reportAsOf = asOfDate && isValidDateText(asOfDate) ? asOfDate : weekEndDate;
  const logById = new Map((logs || []).map((log) => [log.id, log]));
  const normalized = (lines || [])
    .map((line) => {
      const log = logById.get(line.log_id || line.daily_log_id);
      if (!log) return null;
      if (projectId && log.project_id !== projectId) return null;
      return {
        ...line,
        log_date: log.log_date,
        company_name: log.company_name,
        project_id: log.project_id,
        cost_code_id: log.cost_code_id,
      };
    })
    .filter(Boolean);
  const inWeek = normalized.filter((line) => line.log_date >= weekStartDate && line.log_date <= weekEndDate);
  const toDate = normalized.filter((line) => line.log_date <= weekEndDate);

  const weekSummary = summarizeReconciliation(inWeek, { asOfDate: reportAsOf, agedThresholdDays });
  const toDateSummary = summarizeReconciliation(toDate, { asOfDate: reportAsOf, agedThresholdDays });

  const manpower = { headcountDays: 0, stHours: 0, otHours: 0, dtHours: 0, totalHours: 0, byCraft: new Map() };
  const equipment = { unitDays: 0, operatingHours: 0, fuelGallons: 0, byType: new Map() };
  for (const line of inWeek) {
    if (line.kind === "manpower") {
      manpower.headcountDays += num(line.headcount);
      manpower.stHours = round2(manpower.stHours + num(line.st_hours));
      manpower.otHours = round2(manpower.otHours + num(line.ot_hours));
      manpower.dtHours = round2(manpower.dtHours + num(line.dt_hours));
      const key = normalizeKey(line.label);
      if (!manpower.byCraft.has(key)) {
        manpower.byCraft.set(key, { craft: line.label, headcountDays: 0, stHours: 0, otHours: 0, dtHours: 0, effectiveAmount: 0 });
      }
      const craft = manpower.byCraft.get(key);
      craft.headcountDays += num(line.headcount);
      craft.stHours = round2(craft.stHours + num(line.st_hours));
      craft.otHours = round2(craft.otHours + num(line.ot_hours));
      craft.dtHours = round2(craft.dtHours + num(line.dt_hours));
      craft.effectiveAmount = round2(craft.effectiveAmount + enrichReconcilable(line).effectiveAmount);
    } else if (line.kind === "equipment") {
      const units = Math.max(Math.trunc(num(line.units)) || 1, 1);
      equipment.unitDays = round2(equipment.unitDays + units * num(line.rental_days));
      equipment.operatingHours = round2(equipment.operatingHours + units * num(line.operating_hours_per_unit));
      const gallons = line.estimate_breakdown?.fuelGallonsPerUnit;
      equipment.fuelGallons = round2(equipment.fuelGallons + units * num(gallons));
      const key = `${normalizeKey(line.label)}|${line.operated ? "operated" : "bare"}`;
      if (!equipment.byType.has(key)) {
        equipment.byType.set(key, {
          equipmentType: line.label, operated: Boolean(line.operated),
          unitDays: 0, operatingHours: 0, effectiveAmount: 0,
        });
      }
      const type = equipment.byType.get(key);
      type.unitDays = round2(type.unitDays + units * num(line.rental_days));
      type.operatingHours = round2(type.operatingHours + units * num(line.operating_hours_per_unit));
      type.effectiveAmount = round2(type.effectiveAmount + enrichReconcilable(line).effectiveAmount);
    }
  }
  manpower.totalHours = round2(manpower.stHours + manpower.otHours + manpower.dtHours);

  const activeRentals = (rentals || [])
    .filter((rental) => (!projectId || rental.project_id === projectId)
      && rental.on_rent_date <= weekEndDate
      && (rental.actual_off_rent_date || rental.planned_off_rent_date) >= weekStartDate)
    .map((rental) => ({
      ...enrichReconcilable({ ...rental, kind: "equipment", label: rental.equipment_type, log_date: rental.on_rent_date }),
      tierBoundaryCrossed: Boolean(rental.estimate_breakdown?.tierBoundaryCrossed),
      plannedTierLabel: rental.estimate_breakdown?.plannedTierLabel || null,
      actualTierLabel: rental.estimate_breakdown?.actualTierLabel || null,
    }));

  const effectiveActualToDate = toDateSummary.totals.effectiveTotal;
  const projectedFinal = etcTotal === null || etcTotal === undefined
    ? null : round2(effectiveActualToDate + num(etcTotal));
  return {
    weekStartDate,
    weekEndDate,
    asOfDate: reportAsOf,
    projectId,
    actualSource: "daily logs (estimated until billed; billed amount replaces the estimate)",
    week: {
      logCount: new Set(inWeek.map((line) => line.log_id || line.daily_log_id)).size,
      lineCount: inWeek.length,
      estimatedTotal: weekSummary.totals.estimatedTotal,
      billedTotal: weekSummary.totals.billedTotal,
      effectiveActual: weekSummary.totals.effectiveTotal,
      stillEstimatedAmount: weekSummary.totals.estimatedOpenAmount,
      varianceAmount: weekSummary.totals.varianceAmount,
      variancePct: weekSummary.totals.variancePct,
      byKind: weekSummary.byKind,
      byCompany: weekSummary.byCompany,
      manpower: { ...manpower, byCraft: [...manpower.byCraft.values()] },
      equipment: { ...equipment, byType: [...equipment.byType.values()] },
    },
    toDate: {
      effectiveActual: effectiveActualToDate,
      stillEstimatedAmount: toDateSummary.totals.estimatedOpenAmount,
      billedUnreconciledAmount: toDateSummary.totals.billedAmount,
      reconciledAmount: toDateSummary.totals.reconciledAmount,
      varianceAmount: toDateSummary.totals.varianceAmount,
      variancePct: toDateSummary.totals.variancePct,
      accuracyByCompany: toDateSummary.byCompany,
      accuracyByKind: toDateSummary.byKind,
      accuracyByLabel: toDateSummary.byLabel,
    },
    aged: toDateSummary.aged,
    agedThresholdDays,
    rentals: activeRentals,
    forecast: {
      budgetTotal: budgetTotal === null || budgetTotal === undefined ? null : round2(num(budgetTotal)),
      committedRemaining: committedRemaining === null || committedRemaining === undefined
        ? null : round2(num(committedRemaining)),
      etcTotal: etcTotal === null || etcTotal === undefined ? null : round2(num(etcTotal)),
      projectedFinal,
      varianceVsBudget: projectedFinal === null || budgetTotal === null || budgetTotal === undefined
        ? null : round2(num(budgetTotal) - projectedFinal),
      varianceVsBudgetPct: projectedFinal === null || !num(budgetTotal)
        ? null : round2(((num(budgetTotal) - projectedFinal) / num(budgetTotal)) * 100),
    },
  };
}
