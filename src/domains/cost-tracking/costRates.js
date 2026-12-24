// FORGE Cost Tracking -- per-company rate tables (pure, no I/O).
//
// One cost_rate_tables row = one company's rate version, effective from
// effective_date. Rates hang off the version:
//   manpower  per craft: ST/OT/DT $/hr, per diem $/day, burden %, markup %
//   equipment per type + operated/bare: hourly/daily/weekly/monthly tiers,
//             minimum rental days, delivery/pickup/unload/reload $, fuel
//             type/burn/price, operator craft + optional operator $/hr
//   material  per material: unit price, markup %, tax %, freight/unit
//
// Decisions (flagged for cross-review):
//   * Billing manpower rate = base * (1 + burden%) * (1 + markup%),
//     sequential. Rates that are already billing rates carry 0/0.
//   * OT/DT left blank derive 1.5x / 2x ST; set them to override.
//   * Effective selection: latest version with effective_date <= as-of
//     date for that company; a future-only version prices nothing.
//   * Craft / equipment type / material matching is case-insensitive,
//     trimmed (the DB unique is exact-case; the API refuses a second row
//     that differs only by case so pricing stays unambiguous).

export const RATE_KINDS = ["manpower", "equipment", "material"];
export const RATE_KIND_LABELS = {
  manpower: "Manpower",
  equipment: "Equipment",
  material: "Material",
};
export const RATE_KIND_TABLES = {
  manpower: "cost_manpower_rates",
  equipment: "cost_equipment_rates",
  material: "cost_material_rates",
};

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

export function round2(number) {
  return Math.round((number + Number.EPSILON) * 100) / 100;
}

export function num(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

export function normalizeKey(value) {
  return trimmed(value).toLowerCase();
}

export function isValidDateText(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text || "")) return false;
  const parsed = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text;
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

function numberField(body, errors, value, {
  camel, snake, label, partial = false, required = false,
  defaultValue = undefined, integer = false, max = null,
}) {
  const field = pick(body, camel, snake);
  if (!field.present) {
    if (!partial) {
      if (required) errors[camel] = `${label} is required.`;
      else value[snake] = defaultValue !== undefined ? defaultValue : null;
    }
    return;
  }
  const number = finiteNumber(field.value);
  if (number === null) {
    if (required) errors[camel] = `${label} is required.`;
    else value[snake] = defaultValue !== undefined ? defaultValue : null;
    return;
  }
  if (Number.isNaN(number) || number < 0) {
    errors[camel] = `${label} must be zero or more.`;
    return;
  }
  if (integer && !Number.isInteger(number)) {
    errors[camel] = `${label} must be a whole number.`;
    return;
  }
  if (max !== null && number > max) {
    errors[camel] = `${label} is too large.`;
    return;
  }
  value[snake] = number;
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

export function validateRateTableInput(input, { partial = false } = {}) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};
  textField(body, errors, value, { camel: "companyName", snake: "company_name", label: "Company name", required: true, partial });
  textField(body, errors, value, { camel: "name", snake: "name", label: "Rate table name", required: true, partial });
  textField(body, errors, value, { camel: "notes", snake: "notes", label: "Notes", max: 2000, partial });
  const effective = pick(body, "effectiveDate", "effective_date");
  if (!effective.present) {
    if (!partial) errors.effectiveDate = "An effective date is required.";
  } else {
    const text = trimmed(effective.value);
    if (!isValidDateText(text)) errors.effectiveDate = "Effective date must be a real date (YYYY-MM-DD).";
    else value.effective_date = text;
  }
  return { ok: Object.keys(errors).length === 0, errors, value };
}

export function validateManpowerRateInput(input, { partial = false } = {}) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};
  textField(body, errors, value, { camel: "craft", snake: "craft", label: "Craft", required: true, partial });
  numberField(body, errors, value, { camel: "stRate", snake: "st_rate", label: "Straight-time rate", required: true, partial });
  numberField(body, errors, value, { camel: "otRate", snake: "ot_rate", label: "Overtime rate", partial });
  numberField(body, errors, value, { camel: "dtRate", snake: "dt_rate", label: "Doubletime rate", partial });
  numberField(body, errors, value, { camel: "perDiemPerDay", snake: "per_diem_per_day", label: "Per diem per day", defaultValue: 0, partial });
  numberField(body, errors, value, { camel: "burdenPct", snake: "burden_pct", label: "Burden %", defaultValue: 0, max: 99999, partial });
  numberField(body, errors, value, { camel: "markupPct", snake: "markup_pct", label: "Markup %", defaultValue: 0, max: 99999, partial });
  return { ok: Object.keys(errors).length === 0, errors, value };
}

export function validateEquipmentRateInput(input, { partial = false, existing = null } = {}) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};
  textField(body, errors, value, { camel: "equipmentType", snake: "equipment_type", label: "Equipment type", required: true, partial });
  booleanField(body, errors, value, { camel: "operated", snake: "operated", label: "Operated", partial, defaultValue: false });
  for (const [camel, snake, label] of [
    ["hourlyRate", "hourly_rate", "Hourly rate"],
    ["dailyRate", "daily_rate", "Daily rate"],
    ["weeklyRate", "weekly_rate", "Weekly rate"],
    ["monthlyRate", "monthly_rate", "Monthly rate"],
    ["operatorRatePerHour", "operator_rate_per_hour", "Operator rate per hour"],
  ]) {
    numberField(body, errors, value, { camel, snake, label, partial });
  }
  numberField(body, errors, value, { camel: "minRentalDays", snake: "min_rental_days", label: "Minimum rental days", defaultValue: 0, integer: true, max: 3650, partial });
  for (const [camel, snake, label] of [
    ["deliveryCost", "delivery_cost", "Delivery cost"],
    ["pickupCost", "pickup_cost", "Pickup cost"],
    ["unloadCost", "unload_cost", "Unload cost"],
    ["reloadCost", "reload_cost", "Reload cost"],
    ["fuelBurnGph", "fuel_burn_gph", "Fuel burn (gal/hr)"],
    ["fuelPricePerGal", "fuel_price_per_gal", "Fuel price per gallon"],
  ]) {
    numberField(body, errors, value, { camel, snake, label, defaultValue: 0, partial });
  }
  textField(body, errors, value, { camel: "fuelType", snake: "fuel_type", label: "Fuel type", max: 60, partial });
  textField(body, errors, value, { camel: "operatorCraft", snake: "operator_craft", label: "Operator craft", partial });
  // At least one rental tier priced, checked against the merged row on PATCH.
  const merged = { ...(existing || {}), ...value };
  const anyTier = ["hourly_rate", "daily_rate", "weekly_rate", "monthly_rate"]
    .some((field) => merged[field] !== null && merged[field] !== undefined);
  if (!anyTier && !Object.keys(errors).length) {
    errors.dailyRate = "Price at least one rental tier — hourly, daily, weekly, or monthly.";
  }
  return { ok: Object.keys(errors).length === 0, errors, value };
}

export function validateMaterialRateInput(input, { partial = false } = {}) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};
  textField(body, errors, value, { camel: "materialName", snake: "material_name", label: "Material name", required: true, partial });
  textField(body, errors, value, { camel: "unitOfMeasure", snake: "unit_of_measure", label: "Unit of measure", max: 60, partial });
  numberField(body, errors, value, { camel: "unitPrice", snake: "unit_price", label: "Unit price", required: true, partial });
  numberField(body, errors, value, { camel: "markupPct", snake: "markup_pct", label: "Markup %", defaultValue: 0, max: 99999, partial });
  numberField(body, errors, value, { camel: "taxPct", snake: "tax_pct", label: "Tax %", defaultValue: 0, max: 99999, partial });
  numberField(body, errors, value, { camel: "freightPerUnit", snake: "freight_per_unit", label: "Freight per unit", defaultValue: 0, partial });
  return { ok: Object.keys(errors).length === 0, errors, value };
}

export const RATE_VALIDATORS = {
  manpower: validateManpowerRateInput,
  equipment: validateEquipmentRateInput,
  material: validateMaterialRateInput,
};

// Identity of a rate row inside its table, for duplicate (incl. case-only
// duplicate) refusal.
export function rateIdentity(kind, row) {
  if (kind === "manpower") return normalizeKey(row.craft);
  if (kind === "equipment") return `${normalizeKey(row.equipment_type)}|${row.operated ? "operated" : "bare"}`;
  return normalizeKey(row.material_name);
}

export function rateLabel(kind, row) {
  if (kind === "manpower") return row.craft;
  if (kind === "equipment") return `${row.equipment_type} (${row.operated ? "operated" : "bare"})`;
  return row.material_name;
}

// Latest version for the company effective on/before asOfDate, or null.
// Company match is case-insensitive; ties (same date, impossible per DB
// unique on exact case) break by created_at then id for determinism.
export function selectRateTable(tables, companyName, asOfDate) {
  const company = normalizeKey(companyName);
  const candidates = (tables || []).filter((table) => (
    normalizeKey(table.company_name) === company
    && isValidDateText(String(table.effective_date || "").slice(0, 10))
    && String(table.effective_date).slice(0, 10) <= asOfDate
  ));
  candidates.sort((a, b) => {
    const byDate = String(b.effective_date).localeCompare(String(a.effective_date));
    if (byDate) return byDate;
    const byCreated = String(b.created_at || "").localeCompare(String(a.created_at || ""));
    if (byCreated) return byCreated;
    return String(b.id).localeCompare(String(a.id));
  });
  return candidates[0] || null;
}

// Effective billing $/hr for a craft at ST/OT/DT, burden then markup.
export function manpowerBillingRates(rate) {
  const st = num(rate.st_rate);
  const ot = rate.ot_rate === null || rate.ot_rate === undefined ? st * 1.5 : num(rate.ot_rate);
  const dt = rate.dt_rate === null || rate.dt_rate === undefined ? st * 2 : num(rate.dt_rate);
  const factor = (1 + num(rate.burden_pct) / 100) * (1 + num(rate.markup_pct) / 100);
  return {
    st: round2(st * factor),
    ot: round2(ot * factor),
    dt: round2(dt * factor),
    otDerived: rate.ot_rate === null || rate.ot_rate === undefined,
    dtDerived: rate.dt_rate === null || rate.dt_rate === undefined,
    factor,
  };
}
