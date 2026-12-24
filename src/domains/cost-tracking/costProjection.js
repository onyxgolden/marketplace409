// FORGE Cost Tracking -- remaining-work inputs + rate-based ETC projection
// (pure, no I/O). Scope addenda Dec 23 23:33 / 23:44 / 23:46.
//
// ETC = remaining man-hours x craft billing rate (ST/OT/DT, burden+markup)
//     + per-diem man-days x per diem
//     + equipment: cheapest valid tier combination for the planned rental
//       length (minimums enforced) + delivery/pickup + unload/reload
//       (both ends) + fuel (operating hrs x burn x price) + operator
//       (operated only; $0 when operator hours are already in the manpower
//       lines -- never double-counted)
//     + material: qty x unit price, + markup %, + freight/unit,
//       + tax % on (material + markup); freight is not taxed.
// A manual ETC override on the remaining-work header replaces the computed
// ETC and is labeled manual everywhere; the computed figure is kept
// alongside for comparison when rates price cleanly.
//
// Rental tier rules (decisions, flagged for cross-review):
//   * Month = 30 days, week = 7 days, day = 1. Planned days round UP to
//     whole billable days; the minimum rental days floor applies first.
//   * The engine prices every month/week/day combination that covers the
//     billable days (over-cover allowed: 6 days can bill as 1 week) and
//     takes the cheapest; ties prefer fewer tier units, then longer tiers.
//   * Hourly: when planned rental hours are given and an hourly rate
//     exists, ceil(hours) x hourly competes against the day-tier price
//     for the planned days (minimum 1 day); cheapest wins. Hourly never
//     undercuts a minimum rental period longer than 1 day.
//   * Delivery/pickup/unload/reload/fuel/operator are per unit.
//
// Unpriced lines (craft/type/material missing from the pinned table, or an
// operated unit with no operator rate anywhere) are ERRORS, never silent
// $0: computeProjection returns them and the API refuses to pin.

import {
  isValidDateText,
  manpowerBillingRates,
  normalizeKey,
  num,
  round2,
} from "./costRates";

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

function nonNegative(body, errors, value, camel, snake, label, { partial = false, defaultValue = 0 } = {}) {
  const field = pick(body, camel, snake);
  if (!field.present) {
    if (!partial) value[snake] = defaultValue;
    return;
  }
  const number = finiteNumber(field.value);
  if (number === null) value[snake] = defaultValue;
  else if (Number.isNaN(number) || number < 0) errors[camel] = `${label} must be zero or more.`;
  else value[snake] = number;
}

function optionalId(body, errors, value, camel, snake, label, { partial = false } = {}) {
  const field = pick(body, camel, snake);
  if (!field.present) {
    if (!partial) value[snake] = null;
    return;
  }
  if (field.value === null || field.value === "") value[snake] = null;
  else if (!trimmed(field.value)) errors[camel] = `${label} must be a record or none.`;
  else value[snake] = trimmed(field.value);
}

export function validateRemainingWorkInput(input, { partial = false } = {}) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};

  for (const [camel, snake, label] of [
    ["projectId", "project_id", "A project"],
    ["costCodeId", "cost_code_id", "A cost code"],
  ]) {
    if (!partial || camel in body || snake in body) {
      const id = trimmed(pick(body, camel, snake).value);
      if (!id) errors[camel] = `${label} is required.`;
      else value[snake] = id;
    }
  }
  optionalId(body, errors, value, "workPackageId", "work_package_id", "Work package", { partial });
  optionalId(body, errors, value, "rateTableId", "rate_table_id", "Rate table", { partial });

  for (const [camel, snake, label, max] of [
    ["companyName", "company_name", "Company name", 200],
    ["quantityUnit", "quantity_unit", "Quantity unit", 60],
    ["notes", "notes", "Notes", 2000],
  ]) {
    const field = pick(body, camel, snake);
    if (!field.present) {
      if (!partial) value[snake] = null;
      continue;
    }
    if (field.value === null || field.value === "") value[snake] = null;
    else if (!trimmed(field.value)) errors[camel] = `${label} must be text or blank.`;
    else if (trimmed(field.value).length > max) errors[camel] = `${label} is too long (${max} characters max).`;
    else value[snake] = trimmed(field.value);
  }

  const asOf = pick(body, "asOfDate", "as_of_date");
  if (asOf.present) {
    if (asOf.value === null || asOf.value === "") value.as_of_date = null;
    else if (!isValidDateText(trimmed(asOf.value))) errors.asOfDate = "As-of date must be a real date (YYYY-MM-DD) or blank.";
    else value.as_of_date = trimmed(asOf.value);
  } else if (!partial) value.as_of_date = null;

  nonNegative(body, errors, value, "remainingQuantity", "remaining_quantity", "Remaining quantity", { partial, defaultValue: null });
  nonNegative(body, errors, value, "etcOverrideAmount", "etc_override_amount", "Manual ETC override", { partial, defaultValue: null });

  // Lines: validated when present; required arrays may be empty (a header
  // with only a manual override is legitimate).
  const lines = {};
  for (const kind of ["manpower", "equipment", "material"]) {
    const field = pick(body, `${kind}Lines`, `${kind}_lines`);
    if (!field.present) continue;
    if (!Array.isArray(field.value)) {
      errors[`${kind}Lines`] = `${kind} lines must be a list.`;
      continue;
    }
    lines[kind] = [];
    field.value.forEach((raw, index) => {
      const result = LINE_VALIDATORS[kind](raw);
      if (!result.ok) {
        errors[`${kind}Lines`] = `${kind} line ${index + 1}: ${Object.values(result.errors)[0]}`;
      } else lines[kind].push(result.value);
    });
  }

  return { ok: Object.keys(errors).length === 0, errors, value, lines };
}

function validateManpowerLine(input) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};
  const craft = trimmed(pick(body, "craft").value);
  if (!craft) errors.craft = "A craft is required.";
  else value.craft = craft;
  nonNegative(body, errors, value, "stHours", "st_hours", "Straight-time hours");
  nonNegative(body, errors, value, "otHours", "ot_hours", "Overtime hours");
  nonNegative(body, errors, value, "dtHours", "dt_hours", "Doubletime hours");
  nonNegative(body, errors, value, "perDiemDays", "per_diem_days", "Per-diem man-days");
  return { ok: Object.keys(errors).length === 0, errors, value };
}

function validateEquipmentLine(input) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};
  const type = trimmed(pick(body, "equipmentType", "equipment_type").value);
  if (!type) errors.equipmentType = "An equipment type is required.";
  else value.equipment_type = type;
  for (const [camel, snake, label, fallback] of [
    ["operated", "operated", "Operated", false],
    ["operatorInManpower", "operator_in_manpower", "Operator already in manpower", false],
    ["includeDeliveryPickup", "include_delivery_pickup", "Include delivery/pickup", true],
    ["includeUnloadReload", "include_unload_reload", "Include unload/reload", true],
    ["includeFuel", "include_fuel", "Include fuel", true],
  ]) {
    const field = pick(body, camel, snake);
    if (!field.present) value[snake] = fallback;
    else if (typeof field.value === "boolean") value[snake] = field.value;
    else if (field.value === "true") value[snake] = true;
    else if (field.value === "false") value[snake] = false;
    else errors[camel] = `${label} must be yes or no.`;
  }
  const units = finiteNumber(pick(body, "units").value);
  if (units === null) value.units = 1;
  else if (Number.isNaN(units) || !Number.isInteger(units) || units < 1) errors.units = "Units must be a whole number of 1 or more.";
  else value.units = units;
  nonNegative(body, errors, value, "plannedRentalDays", "planned_rental_days", "Planned rental days");
  nonNegative(body, errors, value, "plannedRentalHours", "planned_rental_hours", "Planned rental hours", { defaultValue: null });
  nonNegative(body, errors, value, "operatingHoursPerUnit", "operating_hours_per_unit", "Operating hours per unit");
  if (!errors.plannedRentalDays && !errors.plannedRentalHours
    && !(value.planned_rental_days > 0) && !(value.planned_rental_hours > 0)) {
    errors.plannedRentalDays = "Give a planned rental length — days, hours, or both.";
  }
  return { ok: Object.keys(errors).length === 0, errors, value };
}

function validateMaterialLine(input) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};
  const name = trimmed(pick(body, "materialName", "material_name").value);
  if (!name) errors.materialName = "A material name is required.";
  else value.material_name = name;
  nonNegative(body, errors, value, "quantity", "quantity", "Remaining quantity");
  return { ok: Object.keys(errors).length === 0, errors, value };
}

export const LINE_VALIDATORS = {
  manpower: validateManpowerLine,
  equipment: validateEquipmentLine,
  material: validateMaterialLine,
};
export const LINE_TABLES = {
  manpower: "cost_remaining_manpower",
  equipment: "cost_remaining_equipment",
  material: "cost_remaining_material",
};

// Cheapest month/week/day combination covering billableDays. Rates may be
// null (tier not offered). Returns null when no combination covers.
export function cheapestTierCombination(billableDays, rate) {
  const days = Math.max(Math.ceil(num(billableDays)), 0);
  if (days === 0) return { months: 0, weeks: 0, days: 0, coveredDays: 0, cost: 0, label: "no rental time" };
  const monthly = rate.monthly_rate === null || rate.monthly_rate === undefined ? null : num(rate.monthly_rate);
  const weekly = rate.weekly_rate === null || rate.weekly_rate === undefined ? null : num(rate.weekly_rate);
  const daily = rate.daily_rate === null || rate.daily_rate === undefined ? null : num(rate.daily_rate);
  let best = null;
  const maxMonths = monthly === null ? 0 : Math.ceil(days / 30) + 1;
  for (let months = 0; months <= maxMonths; months += 1) {
    const afterMonths = days - months * 30;
    const maxWeeks = weekly === null ? 0 : Math.ceil(Math.max(afterMonths, 0) / 7) + 1;
    for (let weeks = 0; weeks <= maxWeeks; weeks += 1) {
      const covered = months * 30 + weeks * 7;
      const remaining = days - covered;
      let dayCount = 0;
      if (remaining > 0) {
        if (daily === null) continue;
        dayCount = remaining;
      }
      const cost = round2(months * (monthly || 0) + weeks * (weekly || 0) + dayCount * (daily || 0));
      const units = months + weeks + dayCount;
      const candidate = {
        months, weeks, days: dayCount,
        coveredDays: covered + dayCount, cost, units,
      };
      if (!best
        || candidate.cost < best.cost
        || (candidate.cost === best.cost && candidate.units < best.units)
        || (candidate.cost === best.cost && candidate.units === best.units
          && candidate.months > best.months)
        || (candidate.cost === best.cost && candidate.units === best.units
          && candidate.months === best.months && candidate.weeks > best.weeks)) {
        best = candidate;
      }
    }
  }
  if (!best) return null;
  const parts = [];
  if (best.months) parts.push(`${best.months} month${best.months === 1 ? "" : "s"}`);
  if (best.weeks) parts.push(`${best.weeks} week${best.weeks === 1 ? "" : "s"}`);
  if (best.days) parts.push(`${best.days} day${best.days === 1 ? "" : "s"}`);
  return { ...best, label: parts.join(" + ") || "no rental time" };
}

// Rental price for one unit: tiers for planned days (minimum enforced),
// hourly competing when planned hours are given.
export function equipmentRentalPrice(line, rate) {
  const minDays = Math.max(Math.trunc(num(rate.min_rental_days)), 0);
  const plannedDays = num(line.planned_rental_days);
  const plannedHours = line.planned_rental_hours === null || line.planned_rental_hours === undefined
    ? null : num(line.planned_rental_hours);
  const billableDays = Math.max(Math.ceil(plannedDays), minDays, plannedDays > 0 || plannedHours ? 1 : 0);
  const tier = cheapestTierCombination(billableDays, rate);
  let hourly = null;
  if (plannedHours !== null && plannedHours > 0
    && rate.hourly_rate !== null && rate.hourly_rate !== undefined
    && minDays <= 1) {
    const hours = Math.ceil(plannedHours);
    hourly = {
      hours,
      cost: round2(hours * num(rate.hourly_rate)),
      label: `${hours} hour${hours === 1 ? "" : "s"} (hourly)`,
    };
  }
  if (hourly && (!tier || hourly.cost < tier.cost)) {
    return {
      rentalCost: hourly.cost, tierLabel: hourly.label, billableDays,
      minimumApplied: false, hourlyApplied: true, tier: null, hourly,
    };
  }
  if (!tier) return null;
  return {
    rentalCost: tier.cost,
    tierLabel: tier.label,
    billableDays,
    minimumApplied: minDays > Math.ceil(plannedDays),
    hourlyApplied: false,
    tier,
    hourly,
  };
}

function findRate(rows, keyOf, wanted) {
  const key = normalizeKey(wanted);
  return (rows || []).find((row) => keyOf(row) === key) || null;
}

// Price remaining work against one rate table's rates.
// remaining: header row; lines: { manpower, equipment, material } rows;
// rates: { manpower, equipment, material } rows for the pinned table
// (empty when pricing a manual override with no table).
// Returns { ok, errors, etcComputed, etc, etcSource, breakdown }.
export function computeProjection(remaining, lines, rates) {
  const errors = [];
  const manpowerRates = rates?.manpower || [];
  const equipmentRates = rates?.equipment || [];
  const materialRates = rates?.material || [];

  const manpowerDetail = [];
  let manpowerTotal = 0;
  let perDiemTotal = 0;
  for (const line of lines?.manpower || []) {
    const rate = findRate(manpowerRates, (row) => normalizeKey(row.craft), line.craft);
    if (!rate) {
      errors.push(`No manpower rate for craft "${line.craft}" in this rate table.`);
      continue;
    }
    const billing = manpowerBillingRates(rate);
    const labor = round2(
      num(line.st_hours) * billing.st
      + num(line.ot_hours) * billing.ot
      + num(line.dt_hours) * billing.dt,
    );
    const perDiem = round2(num(line.per_diem_days) * num(rate.per_diem_per_day));
    manpowerTotal = round2(manpowerTotal + labor);
    perDiemTotal = round2(perDiemTotal + perDiem);
    manpowerDetail.push({
      craft: rate.craft,
      stHours: num(line.st_hours), otHours: num(line.ot_hours), dtHours: num(line.dt_hours),
      stRate: billing.st, otRate: billing.ot, dtRate: billing.dt,
      otDerived: billing.otDerived, dtDerived: billing.dtDerived,
      burdenPct: num(rate.burden_pct), markupPct: num(rate.markup_pct),
      laborCost: labor,
      perDiemDays: num(line.per_diem_days),
      perDiemPerDay: num(rate.per_diem_per_day),
      perDiemCost: perDiem,
      total: round2(labor + perDiem),
    });
  }

  const equipmentDetail = [];
  let equipmentTotal = 0;
  for (const line of lines?.equipment || []) {
    const operated = Boolean(line.operated);
    const rate = (equipmentRates || []).find((row) => (
      normalizeKey(row.equipment_type) === normalizeKey(line.equipment_type)
      && Boolean(row.operated) === operated
    )) || null;
    if (!rate) {
      errors.push(`No ${operated ? "operated" : "bare"} equipment rate for "${line.equipment_type}" in this rate table.`);
      continue;
    }
    const rental = equipmentRentalPrice(line, rate);
    if (!rental) {
      errors.push(`"${line.equipment_type}" cannot be priced for ${num(line.planned_rental_days)} day(s) — no daily/weekly/monthly tier covers it.`);
      continue;
    }
    const units = Math.max(Math.trunc(num(line.units)) || 1, 1);
    const operatingHours = num(line.operating_hours_per_unit);
    const deliveryPickup = line.include_delivery_pickup === false
      ? 0 : round2(num(rate.delivery_cost) + num(rate.pickup_cost));
    const unloadReload = line.include_unload_reload === false
      ? 0 : round2(num(rate.unload_cost) + num(rate.reload_cost));
    const fuel = line.include_fuel === false
      ? 0 : round2(operatingHours * num(rate.fuel_burn_gph) * num(rate.fuel_price_per_gal));
    // Operator: operated units only, and never when the operator's hours
    // are already in the remaining manpower lines.
    let operator = 0;
    let operatorRate = null;
    let operatorNote = null;
    if (!operated) {
      operatorNote = "bare rental — no operator cost added";
    } else if (line.operator_in_manpower) {
      operatorNote = "operator hours already in manpower — not double-counted";
    } else if (operatingHours > 0) {
      if (rate.operator_rate_per_hour !== null && rate.operator_rate_per_hour !== undefined) {
        operatorRate = num(rate.operator_rate_per_hour);
      } else if (rate.operator_craft) {
        const craftRate = findRate(manpowerRates, (row) => normalizeKey(row.craft), rate.operator_craft);
        if (craftRate) operatorRate = manpowerBillingRates(craftRate).st;
      }
      if (operatorRate === null) {
        errors.push(`Operated "${line.equipment_type}" has operating hours but no operator rate — set an operator $/hr or an operator craft with a manpower rate, or mark the operator as already in manpower.`);
        continue;
      }
      operator = round2(operatingHours * operatorRate);
    } else {
      operatorNote = "no operating hours planned — no operator cost";
    }
    const perUnit = round2(rental.rentalCost + deliveryPickup + unloadReload + fuel + operator);
    const total = round2(perUnit * units);
    equipmentTotal = round2(equipmentTotal + total);
    equipmentDetail.push({
      equipmentType: rate.equipment_type,
      operated,
      units,
      plannedRentalDays: num(line.planned_rental_days),
      plannedRentalHours: line.planned_rental_hours ?? null,
      billableDays: rental.billableDays,
      minimumApplied: rental.minimumApplied,
      minRentalDays: Math.trunc(num(rate.min_rental_days)),
      tierLabel: rental.tierLabel,
      hourlyApplied: rental.hourlyApplied,
      rentalCostPerUnit: rental.rentalCost,
      deliveryPickupPerUnit: deliveryPickup,
      unloadReloadPerUnit: unloadReload,
      fuelType: rate.fuel_type || null,
      fuelBurnGph: num(rate.fuel_burn_gph),
      fuelPricePerGal: num(rate.fuel_price_per_gal),
      operatingHoursPerUnit: operatingHours,
      fuelCostPerUnit: fuel,
      operatorCraft: rate.operator_craft || null,
      operatorRatePerHour: operatorRate,
      operatorCostPerUnit: operator,
      operatorNote,
      totalPerUnit: perUnit,
      total,
    });
  }

  const materialDetail = [];
  let materialTotal = 0;
  for (const line of lines?.material || []) {
    const rate = findRate(materialRates, (row) => normalizeKey(row.material_name), line.material_name);
    if (!rate) {
      errors.push(`No material rate for "${line.material_name}" in this rate table.`);
      continue;
    }
    const quantity = num(line.quantity);
    const base = round2(quantity * num(rate.unit_price));
    const markup = round2(base * num(rate.markup_pct) / 100);
    const freight = round2(quantity * num(rate.freight_per_unit));
    const tax = round2((base + markup) * num(rate.tax_pct) / 100);
    const total = round2(base + markup + freight + tax);
    materialTotal = round2(materialTotal + total);
    materialDetail.push({
      materialName: rate.material_name,
      unitOfMeasure: rate.unit_of_measure || null,
      quantity,
      unitPrice: num(rate.unit_price),
      baseCost: base,
      markupPct: num(rate.markup_pct), markupCost: markup,
      freightPerUnit: num(rate.freight_per_unit), freightCost: freight,
      taxPct: num(rate.tax_pct), taxCost: tax,
      total,
    });
  }

  const etcComputed = errors.length
    ? null
    : round2(manpowerTotal + perDiemTotal + equipmentTotal + materialTotal);
  const override = remaining?.etc_override_amount === null || remaining?.etc_override_amount === undefined
    ? null : num(remaining.etc_override_amount);
  const etcSource = override !== null ? "manual_override" : "rate_table";
  // A manual override stands even when rates cannot price (that is its
  // point); the unpriced lines are still reported as warnings.
  const ok = override !== null ? true : errors.length === 0;
  return {
    ok,
    errors,
    etcComputed,
    etc: override !== null ? round2(override) : etcComputed,
    etcSource,
    breakdown: {
      manpower: manpowerDetail,
      equipment: equipmentDetail,
      material: materialDetail,
      manpowerTotal,
      perDiemTotal,
      equipmentTotal,
      materialTotal,
      etcComputed,
      etcOverrideAmount: override,
      unpriced: errors,
    },
  };
}

// Latest pinned projection per remaining-work header (created_at desc,
// id tie-break). Input rows are cost_projections joined with their
// remaining-work scope fields.
export function latestProjectionsByRemaining(projections) {
  const latest = new Map();
  for (const projection of projections || []) {
    const current = latest.get(projection.remaining_work_id);
    if (!current
      || String(projection.created_at || "") > String(current.created_at || "")
      || (String(projection.created_at || "") === String(current.created_at || "")
        && String(projection.id) > String(current.id))) {
      latest.set(projection.remaining_work_id, projection);
    }
  }
  return [...latest.values()];
}
