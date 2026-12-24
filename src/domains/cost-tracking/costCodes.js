// FORGE Cost Tracking slice 1 -- cost code tree domain logic (pure, no I/O).
//
// A cost code is one node of an unlimited-depth tree: code, name, parent,
// cost type, optional unit of measure. Rows come from the cost_codes table
// (owner-scoped by RLS); everything here works on plain row objects so the
// API routes and the tree UI share one definition of validity, ordering,
// and cycle safety. The database trigger is the hard guarantee against
// cycles; wouldCreateCycle() exists so callers can refuse with plain words
// before writing.

export const COST_TYPES = ["labor", "material", "equipment", "subcontract", "other"];

export const COST_TYPE_LABELS = {
  labor: "Labor",
  material: "Material",
  equipment: "Equipment",
  subcontract: "Subcontract",
  other: "Other",
};

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

// Validate a create/edit payload. Returns { ok, errors, value } where value
// is the normalized field set (only fields present in the input when
// partial=true, for PATCH). Unknown fields are ignored, never passed through.
export function validateCostCodeInput(input, { partial = false } = {}) {
  const errors = {};
  const value = {};
  const body = input && typeof input === "object" ? input : {};

  if (!partial || "code" in body) {
    const code = trimmed(body.code);
    if (!code) errors.code = "A code is required.";
    else if (code.length > 64) errors.code = "Code is too long (64 characters max).";
    else value.code = code;
  }
  if (!partial || "name" in body) {
    const name = trimmed(body.name);
    if (!name) errors.name = "A name is required.";
    else if (name.length > 200) errors.name = "Name is too long (200 characters max).";
    else value.name = name;
  }
  if (!partial || "costType" in body || "cost_type" in body) {
    const costType = body.costType ?? body.cost_type ?? "other";
    if (!COST_TYPES.includes(costType)) {
      errors.costType = `Type must be one of: ${COST_TYPES.join(", ")}.`;
    } else {
      value.cost_type = costType;
    }
  }
  if ("parentId" in body || "parent_id" in body) {
    const parentId = body.parentId ?? body.parent_id ?? null;
    if (parentId !== null && (typeof parentId !== "string" || !parentId.trim())) {
      errors.parentId = "Parent must be a cost code or none.";
    } else {
      value.parent_id = parentId === null ? null : parentId.trim();
    }
  } else if (!partial) {
    value.parent_id = null;
  }
  if ("unitOfMeasure" in body || "unit_of_measure" in body) {
    const unit = trimmed(body.unitOfMeasure ?? body.unit_of_measure);
    value.unit_of_measure = unit || null;
  }
  if ("sortOrder" in body || "sort_order" in body) {
    const sortOrder = Number(body.sortOrder ?? body.sort_order);
    if (!Number.isInteger(sortOrder)) errors.sortOrder = "Sort order must be a whole number.";
    else value.sort_order = sortOrder;
  }
  if ("isActive" in body || "is_active" in body) {
    value.is_active = Boolean(body.isActive ?? body.is_active);
  }

  return { ok: Object.keys(errors).length === 0, errors, value };
}

// True when making parentId the parent of codeId would put codeId in its
// own ancestor chain (including parentId === codeId). Rows are the owner's
// full code list; unknown parents return false here -- existence is the
// foreign key's job, and the API checks it separately for a clear message.
export function wouldCreateCycle(rows, codeId, parentId) {
  if (!parentId) return false;
  if (parentId === codeId) return true;
  const parentById = new Map(rows.map((row) => [row.id, row.parent_id ?? null]));
  let ancestor = parentId;
  const seen = new Set();
  while (ancestor) {
    if (ancestor === codeId) return true;
    if (seen.has(ancestor)) return true; // pre-existing loop in data: refuse to extend it
    seen.add(ancestor);
    ancestor = parentById.get(ancestor) ?? null;
  }
  return false;
}

export function descendantIds(rows, codeId) {
  const childrenByParent = new Map();
  for (const row of rows) {
    if (!row.parent_id) continue;
    const list = childrenByParent.get(row.parent_id) || [];
    list.push(row.id);
    childrenByParent.set(row.parent_id, list);
  }
  const result = [];
  const queue = [...(childrenByParent.get(codeId) || [])];
  const seen = new Set(queue);
  while (queue.length) {
    const id = queue.shift();
    result.push(id);
    for (const child of childrenByParent.get(id) || []) {
      if (!seen.has(child)) {
        seen.add(child);
        queue.push(child);
      }
    }
  }
  return result;
}

function compareRows(a, b) {
  const sortDelta = (a.sort_order ?? 0) - (b.sort_order ?? 0);
  if (sortDelta !== 0) return sortDelta;
  return String(a.code).localeCompare(String(b.code), undefined, { numeric: true });
}

// Flatten rows into display order: depth-first, siblings by sort_order then
// code, each entry carrying its depth (roots = 0). Orphans (parent missing
// from the set, e.g. filtered out) render as roots rather than vanishing.
// Rows trapped in a pre-existing cycle are appended at the end at depth 0
// so nothing is silently hidden.
export function flattenCostCodeTree(rows) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const childrenByParent = new Map();
  const roots = [];
  for (const row of rows) {
    if (row.parent_id && byId.has(row.parent_id)) {
      const list = childrenByParent.get(row.parent_id) || [];
      list.push(row);
      childrenByParent.set(row.parent_id, list);
    } else {
      roots.push(row);
    }
  }
  roots.sort(compareRows);
  for (const list of childrenByParent.values()) list.sort(compareRows);

  const flat = [];
  const visited = new Set();
  function walk(row, depth) {
    if (visited.has(row.id)) return;
    visited.add(row.id);
    const children = childrenByParent.get(row.id) || [];
    flat.push({ ...row, depth, childCount: children.length });
    for (const child of children) walk(child, depth + 1);
  }
  for (const root of roots) walk(root, 0);
  for (const row of [...rows].sort(compareRows)) {
    if (!visited.has(row.id)) {
      visited.add(row.id);
      flat.push({ ...row, depth: 0, childCount: (childrenByParent.get(row.id) || []).length });
    }
  }
  return flat;
}
