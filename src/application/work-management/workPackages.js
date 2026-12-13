// FORGE Work Management — Work Package application service (Rung 1).
//
// db-injected orchestration over the forge_work_* tables. All functions take
// a supabase-shaped `db` (`.from(table)` chains) so they unit-test with
// mocks. The authenticated API routes resolve owner_id via
// resolveEffectiveOwnerId (workspace model) and pass the acting user as
// actor — attribution is never isolation.
//
// Migrations for these tables ship in the PR but are NOT applied to
// production here; they need Jason's separate word like every migration.

import {
  WP_STATUS, WP_GATES, WP_MODES, WP_PACKAGE_TYPES_BY_MODE, validatePackageInput, validateTransition, findTransition,
  derivePercentComplete, hashScopeMembership, deriveCurrentBaseline, isTerminalStatus, inferEffectiveMode, formatPackageCode,
} from "@/domains/work-management/workPackage.js";
import { canonicalPropertySlug } from "@/domains/property/propertyAliases.js";
import {
  normalizePlannedCostCents,
  parsePlannedBudgetToCents,
} from "@/domains/work-management/packageCosts.js";
import { getPlanningSummary, mapPlanningProcessRpcError } from "./planningProcess.js";
import { fetchScopedPackage, constrainPackageQuery, SCOPE_KINDS } from "./projectScope.js";

const TABLES = Object.freeze({
  packages: "forge_work_packages",
  transitions: "forge_work_package_transitions",
  assets: "forge_work_assets",
  components: "forge_work_asset_components",
  observations: "forge_work_inspection_observations",
  locations: "forge_work_locations",
  baselines: "forge_work_scope_baselines",
  changes: "forge_work_scope_changes",
  attestations: "forge_work_gate_attestations",
});

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function packageCode(n) {
  return `WP-${String(n).padStart(4, "0")}`;
}

// PR B: the single parent-chain proof for every Planner surface.
// When `scope` is given, the package must belong to that scope — a
// package in another project (or Unassigned, when a project is
// selected) reads exactly like a nonexistent package (null -> 404),
// so existence is never leaked across projects. When `scope` is
// omitted, the owner-only lookup runs: only internal server-side
// single-row callers omit it — the import apply path transitioning a
// package it created a moment ago (born Unassigned, so a project
// scope would 404 it). Every HTTP route passes an explicit scope;
// the list and the scope proof fail closed without one (fix round 1).
async function getPackage(db, ownerId, packageId, scope) {
  if (scope) {
    return fetchScopedPackage(db, { ownerId, packageId, scope });
  }
  const { data, error } = await db.from(TABLES.packages).select("*")
    .eq("owner_id", ownerId).eq("id", packageId).maybeSingle();
  if (error) throw error;
  return data || null;
}

// Fields the edit endpoint may change. Status, code, and percent_complete
// are excluded by validatePackageInput; actual_* dates move only via
// transitions; scope_baseline_id moves only via the freeze/change workflow.
// source_system / source_record_id are import bookkeeping (the re-import
// key) — set by the import apply path, never by the grid.
const EDITABLE_FIELDS = [
  "title", "description", "package_type", "priority", "project_id", "property_id",
  "responsible_party", "planned_start", "planned_finish",
  "asset_id", "equipment_tag", "unit", "area", "system", "location_id",
  "work_order_ref", "workscope_code", "mode",
  "planning_complexity",
  "planned_qty", "planned_unit", "planned_manhours",
  "earned_qty", "earned_manhours", "actual_manhours",
  "progress_basis", "progress_updated_by",
  "source_system", "source_record_id",
];

// Mode is a display/validation lens (default industrial), never a data
// rewrite: toggling it changes which fields a package's own views show,
// it never clears unit/area/system/property_id/package_type. The
// package_type-by-mode subset restriction applies here (create/edit),
// not inside validatePackageInput, so a caller that sends package_type
// without mode context still sees the full WP_PACKAGE_TYPES list accepted.
function validatePackageTypeForMode(packageType, mode) {
  if (!packageType) return null;
  const subset = WP_PACKAGE_TYPES_BY_MODE[mode];
  if (!subset || subset.includes(packageType)) return null;
  const article = mode === "industrial" ? "an" : "a";
  return `"${packageType.replace(/_/g, " ")}" is not ${article} ${mode} package type. ${mode.replace(/^./, (c) => c.toUpperCase())} packages use: ${subset.map((t) => t.replace(/_/g, " ")).join(", ")}.`;
}

// Maps a database error on the import-tracking columns to the honest
// client-facing result: a duplicate source key is a re-import of an
// already-imported record (409), and an undefined-column error means
// the editable-grid migration has not been applied yet (400, not 500).
function mapSourceColumnError(error, constraint) {
  if (!error) return null;
  const message = typeof error.message === "string" ? error.message : "";
  if (error.code === "23505" && message.includes(constraint)) {
    return { ok: false, httpStatus: 409, error: "This record was already imported from that source system." };
  }
  if (error.code === "42703" && (message.includes("source_system") || message.includes("source_record_id"))) {
    return { ok: false, httpStatus: 400, error: "Import tracking is not available yet — the database change for it has not been applied." };
  }
  return null;
}

// -- Residential property association (Slice 2) -----------------------------
// A package belongs to zero or one residential property. The stored value
// is the canonical rental_units.property_id slug; submissions are
// canonicalized through canonicalPropertySlug (explicit alias map) at
// write. Assignment is validated against rental_units owned by the
// workspace: the query is scoped eq("owner_id", ownerId) on top of
// rental_units RLS, and failures never confirm whether a slug exists only
// under another owner (unknown and cross-owner both return 404).

async function fetchOwnerUnits(db, ownerId) {
  const { data, error } = await db.from("rental_units")
    .select("id, property_id, label, status")
    .eq("owner_id", ownerId);
  if (error) throw error;
  return data || [];
}

// Resolve a client-supplied property value to the canonical slug to store.
// null/undefined/empty clears the association (returns propertyId: null).
// Unit IDs are a different identity than property slugs (slice 1): a value
// that names a unit but no property is rejected instead of silently coerced.
async function resolvePackageProperty(db, ownerId, rawValue) {
  if (rawValue === undefined || rawValue === null) {
    return { ok: true, propertyId: null };
  }
  if (typeof rawValue !== "string") {
    return { ok: false, httpStatus: 400, error: "property_id must be a property slug." };
  }
  const submitted = rawValue.trim();
  if (submitted === "") return { ok: true, propertyId: null };
  const units = await fetchOwnerUnits(db, ownerId);
  const propertySlugs = new Set();
  const unitIds = new Set();
  for (const unit of units) {
    if (unit.property_id) propertySlugs.add(canonicalPropertySlug(unit.property_id));
    if (unit.id) unitIds.add(unit.id);
  }
  const canonical = canonicalPropertySlug(submitted);
  if (propertySlugs.has(canonical)) {
    return { ok: true, propertyId: canonical };
  }
  if (unitIds.has(submitted)) {
    return { ok: false, httpStatus: 400, error: "Assign the property, not a single unit." };
  }
  return { ok: false, httpStatus: 404, error: "Property not found." };
}

export async function createWorkPackage(db, { ownerId, actor, input }) {
  // PR B: a package is born Unassigned (forge_project_id NULL). The
  // project link is an explicit, audited assign operation afterwards
  // (forge_work_package_set_project) — never a create-time field, so a
  // create can never silently attach to a project the caller did not
  // select, and bulk assignment cannot ride on creation.
  if (input.forge_project_id !== undefined && input.forge_project_id !== null) {
    return { ok: false, httpStatus: 400, error: "Assign a project after creating the package." };
  }
  const validation = validatePackageInput(input);
  if (!validation.ok) {
    return { ok: false, httpStatus: 400, error: validation.errors.join(" ") };
  }
  // A budget is never set as an untracked side effect of package creation.
  // It is set from the package detail Budget and spending panel through the
  // guarded RPC, which writes the initial append-only revision atomically.
  if (input.planned_cost_cents !== undefined || input.planned_budget !== undefined) {
    return {
      ok: false, httpStatus: 400,
      error: "Set the planned budget after creating the package so the initial budget is recorded in the audit history.",
    };
  }
  // Property assignment is validated and canonicalized server-side even
  // when the caller bypasses the UI picker; absent/empty means unassigned.
  const property = await resolvePackageProperty(db, ownerId, input.property_id);
  if (!property.ok) return property;
  // A caller that sends package_type but not mode (an older client, or a
  // test written before mode existed) gets mode inferred from the
  // package_type it sent, not a blind "industrial" default — same rule
  // as the migration's backfill, so "rental_turn" without an explicit
  // mode still creates a Commercial package instead of being refused.
  const mode = input.mode ?? inferEffectiveMode({ package_type: input.package_type });
  const packageTypeError = validatePackageTypeForMode(input.package_type, mode);
  if (packageTypeError) return { ok: false, httpStatus: 400, error: packageTypeError };
  const { data: seqNum, error: seqError } = await db.rpc("forge_work_next_package_number", { p_owner_id: ownerId });
  if (seqError) throw seqError;
  const now = new Date().toISOString();
  const row = {
    owner_id: ownerId,
    id: newId("forge_wp"),
    code: packageCode(seqNum),
    title: input.title.trim(),
    description: input.description ?? null,
    package_type: input.package_type ?? "other",
    mode,
    planning_complexity: input.planning_complexity ?? "standard",
    priority: input.priority ?? "normal",
    project_id: input.project_id ?? null,
    property_id: property.propertyId,
    planned_cost_cents: null,
    responsible_party: input.responsible_party ?? null,
    planned_start: input.planned_start ?? null,
    planned_finish: input.planned_finish ?? null,
    status: WP_STATUS.DRAFT,
    asset_id: input.asset_id ?? null,
    equipment_tag: input.equipment_tag ?? null,
    unit: input.unit ?? null,
    area: input.area ?? null,
    system: input.system ?? null,
    location_id: input.location_id ?? null,
    work_order_ref: input.work_order_ref ?? null,
    workscope_code: input.workscope_code ?? null,
    planned_qty: input.planned_qty ?? null,
    planned_unit: input.planned_unit ?? null,
    planned_manhours: input.planned_manhours ?? null,
    earned_qty: input.earned_qty ?? 0,
    earned_manhours: input.earned_manhours ?? 0,
    progress_basis: input.progress_basis ?? null,
    percent_complete: null,
    created_by: actor, updated_by: actor, created_at: now, updated_at: now,
  };
  // Import bookkeeping, only when the caller sent it (the columns do
  // not exist until the editable-grid migration applies — sending
  // nulls unconditionally would break every create before then).
  // validatePackageInput above already validated the pair.
  if (input.source_system !== undefined || input.source_record_id !== undefined) {
    row.source_system = input.source_system ?? null;
    row.source_record_id = input.source_record_id ?? null;
  }
  row.percent_complete = derivePercentComplete(row);
  const { data, error } = await db.from(TABLES.packages).insert(row).select("*").single();
  if (error) {
    const mapped = mapSourceColumnError(error, "uq_forge_work_packages_source");
    if (mapped) return mapped;
    throw error;
  }
  // F1 (fix round 1): a package binds to a template version at
  // creation and gets exactly 22 checklist rows atomically — the
  // AFTER INSERT trigger in the migration creates them in the same
  // transaction as this insert, so a package can never exist without
  // its checklist. planning_template_version stays the database
  // default (1). No best-effort init here: the checklist GET is
  // read-only and never creates rows.
  return { ok: true, package: data };
}

export async function updateWorkPackage(db, { ownerId, actor, packageId, patch, scope }) {
  // PR B: the project link never travels via the generic PATCH — it
  // goes through forge_work_package_set_project only. Reject it here
  // instead of silently dropping it, so a client that sends it learns
  // the right operation instead of believing the link saved.
  if (patch.forge_project_id !== undefined) {
    return { ok: false, httpStatus: 400, error: "Project links change only through the assign/unassign action, not by editing the package." };
  }
  const pkg = await getPackage(db, ownerId, packageId, scope);
  if (!pkg) return { ok: false, httpStatus: 404, error: "Work package not found." };
  if (isTerminalStatus(pkg.status)) {
    return { ok: false, httpStatus: 409, error: `Package is ${pkg.status}; reopen it before editing.` };
  }
  // Planned-budget changes travel only through the guarded RPC: the package
  // update and its append-only revision are one database transaction. They
  // are deliberately not mixed with ordinary package edits, so a budget save
  // can never be partially applied alongside unrelated fields.
  if (patch.planned_cost_cents !== undefined || patch.planned_budget !== undefined) {
    const budgetKeys = new Set([
      "planned_cost_cents", "planned_budget", "budget_reason", "expected_version",
    ]);
    if (Object.keys(patch).some((key) => !budgetKeys.has(key))) {
      return { ok: false, httpStatus: 400, error: "Save the planned budget separately from other package edits." };
    }
    if (!Number.isSafeInteger(patch.expected_version)) {
      return { ok: false, httpStatus: 400, error: "expected_version is required for a budget change." };
    }
    if (pkg.version !== undefined && pkg.version !== null && patch.expected_version !== pkg.version) {
      return { ok: false, httpStatus: 409, error: "Package changed while editing; refresh and retry." };
    }
    if (typeof patch.budget_reason !== "string" || patch.budget_reason.trim().length === 0) {
      return { ok: false, httpStatus: 400, error: "A reason is required for a budget change." };
    }
    if (patch.budget_reason.trim().length > 500) {
      return { ok: false, httpStatus: 400, error: "Budget change reason must be 500 characters or fewer." };
    }
    let planned;
    if (patch.planned_budget !== undefined) {
      planned = parsePlannedBudgetToCents(patch.planned_budget);
      if (!planned.ok) return { ok: false, httpStatus: 400, error: planned.error };
      if (patch.planned_cost_cents !== undefined) {
        const cents = normalizePlannedCostCents(patch.planned_cost_cents);
        if (!cents.ok) return { ok: false, httpStatus: 400, error: cents.error };
        if (cents.cents !== planned.cents) {
          return { ok: false, httpStatus: 400, error: "planned_budget and planned_cost_cents disagree." };
        }
      }
    } else {
      planned = normalizePlannedCostCents(patch.planned_cost_cents);
      if (!planned.ok) return { ok: false, httpStatus: 400, error: planned.error };
    }
    const { data, error } = await db.rpc("forge_work_update_package_budget", {
      p_owner_id: ownerId,
      p_package_id: packageId,
      p_expected_version: patch.expected_version,
      p_new_planned_cost_cents: planned.cents,
      p_reason: patch.budget_reason.trim(),
    });
    if (error) throw error;
    if (!data || data.ok !== true) {
      const err = (data && data.error) || "unknown";
      if (err === "not_found") return { ok: false, httpStatus: 404, error: "Work package not found." };
      if (err === "conflict") return { ok: false, httpStatus: 409, error: "Package changed while editing; refresh and retry." };
      if (err === "terminal") return { ok: false, httpStatus: 409, error: `Package is ${pkg.status}; reopen it before editing.` };
      if (err === "forbidden") return { ok: false, httpStatus: 403, error: "No workspace access for this package." };
      if (err === "invalid_budget") return { ok: false, httpStatus: 400, error: "planned_cost_cents must be a nonnegative safe integer." };
      if (err === "reason_required") return { ok: false, httpStatus: 400, error: "A reason is required for a budget change." };
      throw new Error(`forge_work_update_package_budget: ${err}`);
    }
    return { ok: true, package: data.package, budgetRevision: data.revision || null };
  }
  // F5 (fix round 2, P1-A; fix round 3, P1-1): a planning-complexity
  // change rides along with other edits in one PATCH, and the whole
  // save must commit or roll back together. The old flow applied the
  // complexity FIRST through its own RPC (a committed transaction)
  // and only then ran the property resolution / merged validation /
  // generic UPDATE — so a failure after the RPC left complexity
  // changed and the version advanced while the save reported failure.
  // The new flow does ALL fallible work before ANY write (property
  // resolution, normalization, merged-candidate validation,
  // mode/package-type check, verifier check), then takes ONE write
  // path: a save that carries a complexity change OR a
  // designated-verifier change goes through the combined RPC
  // forge_work_planning_process_update_package (field updates +
  // complexity change + verifier change + audit receipt in one
  // transaction); a save with neither keeps the existing single
  // generic UPDATE (already one transaction). An unchanged
  // complexity value skips the combined RPC entirely unless a
  // verifier change rides along. The verifier NEVER travels via a
  // second RPC after the save — the old tail could fail after the
  // package fields, complexity, version bump, and audit event had
  // committed, which is the same partial-save class this flow
  // closes.
  let newComplexity = null;
  if (patch.planning_complexity !== undefined
      && patch.planning_complexity !== (pkg.planning_complexity || "standard")) {
    newComplexity = patch.planning_complexity;
  }
  // Property reassignment/clearing is validated and canonicalized
  // server-side, same as create. A missing property_id field leaves the
  // current association unchanged; an explicit null clears it.
  let resolvedPropertyId;
  if (patch.property_id !== undefined) {
    const resolved = await resolvePackageProperty(db, ownerId, patch.property_id);
    if (!resolved.ok) return resolved;
    resolvedPropertyId = resolved.propertyId;
  }
  // Typed-column normalization (D6): an HTML date input submits "" when
  // empty, but the Postgres `date` columns reject "" (SQLSTATE 22007), so
  // EVERY edit on a dateless package failed. Normalize a present "" to null
  // for the two optional date fields only — absent keys stay absent
  // (missing means unchanged), malformed nonempty values are rejected by
  // validatePackageInput below. Not a blanket string-to-null conversion:
  // text fields keep "" verbatim, and blank numerics are rejected here
  // rather than silently reinterpreted (Number("") === 0 would pass the
  // merged-candidate range checks and then 500 at the database).
  const normalizedPatch = { ...patch };
  for (const field of ["planned_start", "planned_finish"]) {
    if (normalizedPatch[field] === "") normalizedPatch[field] = null;
  }
  for (const field of ["planned_qty", "planned_manhours", "earned_qty",
    "earned_manhours", "actual_manhours"]) {
    const value = normalizedPatch[field];
    if (typeof value === "string" && value.trim() === "") {
      return { ok: false, httpStatus: 400, error: `${field} must be a number.` };
    }
  }
  const filtered = {};
  for (const key of EDITABLE_FIELDS) {
    if (normalizedPatch[key] !== undefined) filtered[key] = normalizedPatch[key];
  }
  if (resolvedPropertyId !== undefined) filtered.property_id = resolvedPropertyId;
  // Complexity travels only via the combined RPC's p_complexity — it
  // is never part of the p_updates payload.
  delete filtered.planning_complexity;
  // Validate the FULLY MERGED candidate against persisted denominators and
  // earned amounts — never the patch alone. A patch of { earned_qty: 20 }
  // against a stored planned_qty of 10 must be rejected, not clamped.
  // Stored status/code/percent_complete are stripped first: the hand-set
  // guards target client input, not values already in the row. The new
  // complexity value is folded into the candidate so its enum is also
  // checked pre-write (an invalid complexity is a 400 here, never a
  // half-applied save).
  const merged = { ...pkg, ...filtered };
  if (newComplexity !== null) merged.planning_complexity = newComplexity;
  const { status: _s, code: _c, percent_complete: _p, ...validatable } = merged;
  const validation = validatePackageInput(validatable, { isEdit: true });
  if (!validation.ok) {
    return { ok: false, httpStatus: 400, error: validation.errors.join(" ") };
  }
  // The merged candidate's package_type must be valid for the merged
  // candidate's mode — checked against the FULLY MERGED values (never
  // the patch alone), same discipline as the earned/planned checks
  // above: a patch that only sends { mode: "commercial" } against a
  // stored industrial-only package_type must be rejected, not silently
  // left inconsistent.
  const modePackageTypeError = validatePackageTypeForMode(merged.package_type, inferEffectiveMode(merged));
  if (modePackageTypeError) return { ok: false, httpStatus: 400, error: modePackageTypeError };
  // designated_verifier is owner-only and travels INSIDE the
  // combined RPC's p_updates (fix round 3, P1-1) — key present =
  // supplied, JSON null = clear. It never travels via a second RPC
  // after the save. The RPC re-enforces the owner-only invariant
  // server-side (the caller must BE the workspace owner).
  let verifierChange = null;
  let hasVerifierChange = false;
  if (patch.designated_verifier !== undefined) {
    if (actor !== ownerId) {
      return { ok: false, httpStatus: 403, error: "Only the workspace owner may designate a verifier." };
    }
    hasVerifierChange = true;
    verifierChange = patch.designated_verifier || null;
  }
  if (newComplexity !== null || hasVerifierChange) {
    // Combined save: one RPC call, one transaction. The RPC checks
    // the version against the freshly-read row (pkg.version) and
    // applies the field updates, the complexity change, the verifier
    // change, and the audit receipt together — a failure at any
    // point (stale version, source conflict, merged-candidate
    // invariant, forbidden verifier) rolls all of it back, so the
    // package and the audit are never half-applied. A source-column
    // conflict maps to 409 here, exactly as on the generic path;
    // other WPP10 failures map through the shared planning-process
    // mapper (unknown RPC errors still throw).
    const combinedUpdates = hasVerifierChange
      ? { ...filtered, designated_verifier: verifierChange }
      : filtered;
    const { data, error } = await db.rpc("forge_work_planning_process_update_package", {
      p_owner_id: ownerId,
      p_package_id: packageId,
      p_expected_version: pkg.version ?? 1,
      p_request_id: crypto.randomUUID(),
      p_complexity: newComplexity,
      p_updates: combinedUpdates,
    });
    if (error) {
      const mapped = mapSourceColumnError(error, "uq_forge_work_packages_source");
      if (mapped) return mapped;
      return mapPlanningProcessRpcError(error);
    }
    const updated = Array.isArray(data) ? data[0] : data;
    if (!updated) throw new Error("forge_work_planning_process_update_package returned no row.");
    return { ok: true, package: updated };
  }
  const now = new Date().toISOString();
  const withDerived = { ...merged, updated_by: actor, updated_at: now };
  withDerived.percent_complete = derivePercentComplete(withDerived);
  const updatePayload = {
    ...filtered, percent_complete: withDerived.percent_complete,
    progress_updated_at: now, updated_by: actor, updated_at: now,
  };
  // Optimistic concurrency: commit only against the version read. A
  // concurrent transition (e.g. another request closing the package) moves
  // updated_at, so this matches zero rows and the edit is rejected with 409
  // instead of silently landing on a terminal package.
  let query = db.from(TABLES.packages).update(updatePayload)
    .eq("owner_id", ownerId).eq("id", packageId);
  if (pkg.updated_at) query = query.eq("updated_at", pkg.updated_at);
  const { data, error } = await query.select("*").maybeSingle();
  if (error) {
    const mapped = mapSourceColumnError(error, "uq_forge_work_packages_source");
    if (mapped) return mapped;
    throw error;
  }
  if (!data) {
    return { ok: false, httpStatus: 409, error: "Package changed while editing; refresh and retry." };
  }
  return { ok: true, package: data };
}

// Latest stored attestation per gate. A gate counts as satisfied when its
// latest attestation is a plain attestation or an N/A with a reason
// (lifecycle.md: N/A with provenance counts as satisfied). Absence is never
// evidence — this is the Rung 1 interim readiness input, read from the
// database, never from client JSON.
async function getAttestedGates(db, ownerId, packageId) {
  const { data, error } = await db.from(TABLES.attestations)
    .select("gate,not_applicable,na_reason,at")
    .eq("owner_id", ownerId).eq("package_id", packageId)
    .order("at", { ascending: false });
  if (error) throw error;
  const seen = new Set();
  const satisfied = [];
  for (const row of data || []) {
    if (seen.has(row.gate)) continue;
    seen.add(row.gate);
    if (!row.not_applicable || row.na_reason) satisfied.push(row.gate);
  }
  return satisfied;
}

// Verification, gate overrides, and reopen belong to the workspace owner or
// a designated verifier recorded on the package (lifecycle.md). Derived
// from actor identity — never from a client boolean.
function hasVerifierAuthority(pkg, actor, ownerId) {
  if (actor === ownerId) return true;
  return Boolean(pkg.designated_verifier && actor === pkg.designated_verifier);
}

export async function transitionWorkPackage(db, { ownerId, actor, packageId, to, ctx = {}, scope }) {
  const pkg = await getPackage(db, ownerId, packageId, scope);
  if (!pkg) return { ok: false, httpStatus: 404, error: "Work package not found." };

  // ---- Server-side authoritative context (P1-1). The route forwards the
  // caller's JSON, but attestedGates, reopenAuthority, overrideAuthorized,
  // and verifier identity are re-derived here from stored rows and the
  // authenticated actor. Client booleans are requests, not proof.
  const authority = hasVerifierAuthority(pkg, actor, ownerId);
  const serverCtx = {
    userConfirmedStart: ctx.userConfirmedStart === true,
    blockedReason: ctx.blockedReason,
    blockedSource: ctx.blockedSource,
    blockerCleared: ctx.blockerCleared === true,
    overrideAuthorized: authority,
    explicitCompletionReport: ctx.explicitCompletionReport === true,
    completionReason: ctx.completionReason,
    // Interim per lifecycle.md (Rung 10 ships the real per-criterion
    // checklist): the verifier's recorded assertion, authority-gated AND
    // persisted into the transition audit row by the RPC below — never a
    // bare in-memory boolean.
    completionCriteriaMet: ctx.completionCriteriaMet === true,
    requiredEvidenceOk: ctx.requiredEvidenceOk === true,
    verifier: authority ? actor : undefined,
    rejectionReason: ctx.rejectionReason,
    reopenAuthority: authority,
    reopenReason: ctx.reopenReason,
    cancelReason: ctx.cancelReason,
    evidenceRef: ctx.evidenceRef,
  };
  const row = findTransition(pkg, to);
  if (!row) {
    return { ok: false, httpStatus: 409, error: `Illegal transition: ${pkg.status} -> ${to}.` };
  }
  if (row.requires.includes("all_applicable_gates_ready")) {
    serverCtx.attestedGates = await getAttestedGates(db, ownerId, packageId);
  }
  const check = validateTransition(pkg, to, serverCtx);
  if (!check.ok) return { ok: false, httpStatus: 409, error: check.error };

  // ---- Atomic claim (P1-2, hardened). The RPC claims the package from the
  // expected status AND the expected version, applies effects, and appends
  // the audit row in ONE transaction. A concurrent transition wins the
  // claim; a concurrent ordinary-column edit bumps the version, so the
  // loser gets 409 with nothing written instead of a transition on stale
  // validation. Authority (owner or designated verifier), the transition
  // graph, and ALL lifecycle effects are enforced/derived inside the RPC —
  // the service supplies only inputs (reasons, evidence), never effects.
  // blocked_from is always the actual from-status server-side, so a direct
  // caller cannot forge it to jump the graph.
  const reason = ctx.blockedReason || ctx.reopenReason || ctx.rejectionReason
    || ctx.cancelReason || ctx.completionReason || null;
  // Persist the verifier's completion assertion in the audit row (P1-1):
  // NULL when the transition did not require the check, true when the
  // check was required and passed validation above. The per-criterion
  // checklist ships in Rung 10; until then the audit row is the persisted
  // record of what was asserted, by whom, and against what evidence.
  const { data: rpcData, error: rpcError } = await db.rpc("forge_work_transition_package", {
    p_owner_id: ownerId, p_package_id: packageId,
    p_expected_from: pkg.status, p_to: to, p_expected_version: pkg.version,
    p_blocked_reason: to === "blocked" ? (ctx.blockedReason || null) : null,
    p_reason: reason, p_evidence_ref: ctx.evidenceRef || null,
    p_completion_criteria_met: row.requires.includes("completion_criteria")
      ? (ctx.completionCriteriaMet === true) : null,
    p_required_evidence_ok: row.requires.includes("required_evidence")
      ? (ctx.requiredEvidenceOk === true) : null,
  });
  if (rpcError) throw rpcError;
  if (!rpcData || rpcData.ok !== true) {
    const err = (rpcData && rpcData.error) || "conflict";
    if (err === "conflict") {
      return { ok: false, httpStatus: 409, error: `Package moved while transitioning (was ${pkg.status}); refresh and retry.` };
    }
    if (err === "illegal_transition") {
      return { ok: false, httpStatus: 409, error: `Illegal transition: ${pkg.status} -> ${to}.` };
    }
    if (err === "blocked_reason_required") {
      return { ok: false, httpStatus: 409, error: "Blocking a package requires a reason." };
    }
    if (err === "requirements_not_met") {
      return { ok: false, httpStatus: 409, error: `Package does not meet the requirements for ${pkg.status} -> ${to}.` };
    }
    if (err === "gates_not_ready") {
      return { ok: false, httpStatus: 409, error: "Readiness gates are not all attested." };
    }
    if (err === "evidence_required") {
      return { ok: false, httpStatus: 409, error: "Verification requires affirmative completion assertions and an evidence reference." };
    }
    if (err === "reason_required") {
      return { ok: false, httpStatus: 409, error: "This transition requires a recorded reason." };
    }
    if (err === "forbidden") {
      return { ok: false, httpStatus: 403, error: "No workspace access for this package." };
    }
    throw new Error(`forge_work_transition_package: ${err}`);
  }
  return { ok: true, package: rpcData.package };
}

// -- Package deletion (D7) -------------------------------------------------
// Delete is deliberately narrow: the workspace primary owner may delete an
// EMPTY DRAFT package, and only through the guarded RPC
// forge_work_delete_empty_draft_package, which revalidates owner authority,
// draft status, optimistic-concurrency version, the typed confirmation code,
// and every dependency class at mutation time, then writes an immutable
// audit tombstone and deletes the row in one transaction. The eligibility
// read below is display/preflight only — never authorization. Any dependency
// blocks deletion; nothing cascades and no business history is removed.
//
// Blocker classes mirror the SQL in
// supabase/migrations/20261008030000_forge_work_package_deletions.sql
// (forge_work_package_deletion_blocker_counts). Labels/actions are the
// user-facing next steps for each class; keep the two lists in sync.
const DELETION_BLOCKER_INFO = Object.freeze({
  budget_revisions: {
    label: "Budget history",
    action: "Budget revisions are a permanent audit record and can't be removed.",
  },
  transitions: {
    label: "Lifecycle history",
    action: "Status changes are a permanent audit record and can't be removed.",
  },
  attestations: {
    label: "Readiness attestations",
    action: "Attestations are audit evidence and can't be removed.",
  },
  gate_evaluations: {
    label: "Gate evaluations",
    action: "Gate evaluations are kept for audit and can't be removed.",
  },
  gate_overrides: {
    label: "Gate overrides",
    action: "Gate overrides are kept for audit and can't be removed.",
  },
  scope_baselines: {
    label: "Frozen scope baselines",
    action: "Frozen baselines are immutable scope history and can't be removed.",
  },
  scope_changes: {
    label: "Scope changes",
    action: "Scope change history is kept for audit and can't be removed.",
  },
  links: {
    label: "Linked records",
    action: "Unlink them in the Links section below, then try again.",
  },
  link_confirmations: {
    label: "Link confirmation history",
    action: "Link confirmations are permanent audit history and can't be removed.",
  },
  observations: {
    label: "Inspection observations",
    action: "Inspection observations are kept as field records and can't be removed.",
  },
  package_baselines: {
    label: "Schedule baselines",
    action: "Schedule baseline history is kept for audit and can't be removed.",
  },
  progress_snapshots: {
    label: "Progress snapshots",
    action: "Progress snapshots are kept for audit and can't be removed.",
  },
  weekly_commitments: {
    label: "Weekly commitments",
    action: "Weekly commitments are kept for audit and can't be removed.",
  },
  manpower_days: {
    label: "Manpower records",
    action: "Manpower records are kept for audit and can't be removed.",
  },
  // Added for the 20261110040000/20261110070000 blocker-count fixes.
  // These are the only blocker classes with a real, user-reachable next
  // step today (steps) or a partially-real one (drawings) -- the rest are
  // retire-only with no delete path at all, so the generic fallback
  // message below is already accurate for them and they are not
  // duplicated here.
  steps: {
    label: "Active work steps",
    action: "Retire the work step(s) in Work Steps, then try again.",
  },
  drawings: {
    label: "Drawings",
    action: "Delete each drawing in the Drawings section; a drawing kept for review history can't be removed yet.",
  },
  progress_entries: {
    label: "Progress entries",
    action: "Progress entries are kept for audit and can't be removed.",
  },
  // Added for the 20261111000000 retired-records cleanup (permit
  // annotations, craft assignments, control estimate, change orders,
  // craft rates): retire-only, no delete path, but unlike the generic
  // fallback these five now have a real retire action once retired rows
  // stop blocking -- mirrors the steps/drawings precedent above.
  permit_annotations: {
    label: "Permit annotations",
    action: "Retire the permit annotation(s) in Permits, then try again.",
  },
  craft_assignments: {
    label: "Craft assignments",
    action: "Retire the craft assignment(s) in Work steps, then try again.",
  },
  control_estimates: {
    label: "Control estimate",
    action: "Retire the control estimate in Budget & Change Orders, then try again.",
  },
  change_orders: {
    label: "Change orders",
    action: "Retire the change order(s) in Budget & Change Orders, then try again.",
  },
  craft_rates: {
    label: "Craft rates",
    action: "Retire the craft rate(s) in Budget & Change Orders, then try again.",
  },
  step_revisions: {
    label: "Work step history",
    action: "Retire the work step(s) in Work Steps, then try again.",
  },
  // Revision children of the retire-only families above (added on
  // main by PR #784), plus the families 20261212000000 counts
  // directly (busts, budget allocations). Every counted type gets
  // its own plain-words label and the real next step, never the
  // generic fallback. Semantics after 20261212000000: retired bust
  // and allocation families purge with the package, so their copy
  // names the retire step that now actually clears the block --
  // replacing PR #784's "kept for audit" stopgap copy, which was
  // written when no purge existed for those rows.
  permit_annotation_revisions: {
    label: "Permit annotation history",
    action: "Retire the permit annotation(s) in Permits, then try again.",
  },
  craft_assignment_revisions: {
    label: "Craft assignment history",
    action: "Retire the craft assignment(s) in Work steps, then try again.",
  },
  control_estimate_revisions: {
    label: "Control estimate history",
    action: "Retire the control estimate in Budget & Change Orders, then try again.",
  },
  change_order_revisions: {
    label: "Change order history",
    action: "Retire the change order(s) in Budget & Change Orders, then try again.",
  },
  craft_rate_revisions: {
    label: "Craft rate history",
    action: "Retire the craft rate(s) in Budget & Change Orders, then try again.",
  },
  busts: {
    label: "Open busts",
    action: "Resolve or retire the bust(s) in Busts, then try again.",
  },
  bust_revisions: {
    label: "Bust history",
    action: "Resolve or retire the bust(s) in Busts, then try again.",
  },
  bust_change_order_links: {
    label: "Bust change-order links",
    action: "Resolve or retire the bust(s) in Busts, then try again.",
  },
  field_verification_change_order_links: {
    label: "Field verification change-order links",
    action: "Field verification links are kept for audit and can't be removed.",
  },
  budget_allocations: {
    label: "Budget allocations",
    action: "Retire the budget allocation(s) in Budget & Change Orders, then try again.",
  },
  budget_allocation_revisions: {
    label: "Budget allocation history",
    action: "Retire the budget allocation(s) in Budget & Change Orders, then try again.",
  },
  budget_lines: {
    label: "Budget lines",
    action: "Retire the budget allocation(s) in Budget & Change Orders, then try again.",
  },
  field_verifications: {
    label: "Field verifications",
    action: "Field verifications are audit evidence and can't be removed.",
  },
  field_verification_revisions: {
    label: "Field verification history",
    action: "Field verifications are audit evidence and can't be removed.",
  },
  field_verification_links: {
    label: "Field verification links",
    action: "Field verifications are audit evidence and can't be removed.",
  },
  milestones: {
    label: "Milestones",
    action: "Retire the milestone(s) in Milestones, then try again.",
  },
  milestone_revisions: {
    label: "Milestone history",
    action: "Retire the milestone(s) in Milestones, then try again.",
  },
});

// Annotate raw {type, count} blockers from the database with display copy.
// Unknown future classes still render (fail-visible, never a crash).
function annotateDeletionBlockers(raw) {
  return (Array.isArray(raw) ? raw : [])
    .map((blocker) => {
      const type = blocker && blocker.type;
      const info = DELETION_BLOCKER_INFO[type] || {
        label: String(type || "records").replace(/_/g, " "),
        action: "These records are kept for audit and can't be removed.",
      };
      return { type, count: Number(blocker && blocker.count) || 0, ...info };
    })
    .filter((blocker) => blocker.count > 0);
}

async function computeDeletionEligibility(db, { ownerId, actor, pkg }) {
  const { data, error } = await db.rpc("forge_work_package_deletion_blockers", {
    p_owner_id: ownerId,
    p_package_id: pkg.id,
  });
  if (error) throw error;
  const blockers = annotateDeletionBlockers(data);
  const isOwner = actor === ownerId;
  return {
    isOwner,
    canDelete: isOwner && pkg.status === WP_STATUS.DRAFT && blockers.length === 0,
    status: pkg.status,
    packageVersion: pkg.version,
    blockers,
  };
}

// PR #861 fix round: every delete-path RPC failure maps to a specific,
// plain-words result -- never a bare throw the route genericizes into
// "Unable to complete the request." (the live-check 500). Mirrors
// mapSetProjectRpcError in projectScope.js. The SQL side now also
// converts foreign_key_violation into a 'blocked' result in-RPC
// (20261212000000); the 23503 arm here covers databases where that
// migration has not applied yet.
const DELETE_NOT_APPLIED_ERROR = "Package deletion isn't available yet — the database change for this feature hasn't been applied.";
const DELETE_UNCONFIRMED_ERROR = "We couldn't confirm whether the package was deleted. Refresh the page to check before trying again.";
const DELETE_STILL_PRESENT_ERROR = "We couldn't confirm whether the package was deleted. It's still here right now — a delete may still be finishing. Refresh the page to check before trying again.";
const DELETE_MOVED_ERROR = "We couldn't confirm whether the package was deleted. It still exists, now under a different project. Refresh the page to check before trying again.";

// FR2/FR3 (ChatGPT P2): an unknown RPC failure or a missing/
// malformed result does not prove the delete rolled back -- a
// transport failure can land after the RPC committed. Reconcile
// against the database before answering. The ONLY terminal proof
// available is the forge_work_package_deletions tombstone, which
// the RPC writes in the same transaction as the delete: tombstone
// present + package gone proves the deletion. Everything else is
// honestly unconfirmed:
//   - package still present (read UNSCOPED, owner-only, so a
//     package that moved to another project is distinguished from
//     a deleted one -- a scoped read 404s both) proves only that
//     the delete had not committed at read time; an in-flight
//     delete transaction can still commit a moment later, so
//     presence is never worded as proof the delete failed.
//   - package gone with no tombstone proves nothing (the package
//     may never have existed under this owner).
// There is no server-side terminal proof of non-deletion, so no
// wording below claims one.
async function readDeletionStatus(db, { ownerId, packageId, scope }) {
  const pkg = await getPackage(db, ownerId, packageId);
  const { data: tombstone, error: tombstoneError } = await db
    .from("forge_work_package_deletions")
    .select("package_id, code, title, prior_status, deleted_at")
    .eq("owner_id", ownerId)
    .eq("package_id", packageId)
    .maybeSingle();
  if (!tombstoneError && tombstone && !pkg) {
    return {
      status: "deleted",
      deletion: {
        package_id: tombstone.package_id,
        code: tombstone.code,
        title: tombstone.title,
        prior_status: tombstone.prior_status,
        deleted_at: tombstone.deleted_at,
      },
    };
  }
  if (pkg) {
    const moved = Boolean(scope) && (
      (scope.kind === SCOPE_KINDS.PROJECT && pkg.forge_project_id !== scope.projectId)
      || (scope.kind === SCOPE_KINDS.UNASSIGNED && pkg.forge_project_id != null)
    );
    return { status: moved ? "moved" : "present", deletion: null };
  }
  return { status: "unconfirmed", deletion: null };
}

const DELETION_STATUS_MESSAGES = Object.freeze({
  present: DELETE_STILL_PRESENT_ERROR,
  moved: DELETE_MOVED_ERROR,
  unconfirmed: DELETE_UNCONFIRMED_ERROR,
});

export async function reconcileDeleteOutcome(db, { ownerId, packageId, scope }) {
  try {
    const { status, deletion } = await readDeletionStatus(db, { ownerId, packageId, scope });
    if (status === "deleted") {
      return { ok: true, deletion };
    }
    return {
      ok: false, httpStatus: 500, unconfirmed: true, deletionStatus: status,
      error: DELETION_STATUS_MESSAGES[status],
    };
  } catch {
    return {
      ok: false, httpStatus: 500, unconfirmed: true, deletionStatus: "unconfirmed",
      error: DELETE_UNCONFIRMED_ERROR,
    };
  }
}

// FR3 (ChatGPT P2): authoritative deletion status for the client's
// network-failure reconcile. The client must never treat a scoped
// GET 404 as proof of deletion -- scope movement 404s identically.
// Only the tombstone confirms. Owner-only: deletion state is the
// owner's record; anyone else gets the non-disclosing 404.
export async function getWorkPackageDeletionStatus(db, { ownerId, actor, packageId, scope }) {
  if (actor !== ownerId) {
    return { ok: false, httpStatus: 404, error: "Work package not found." };
  }
  try {
    const { status, deletion } = await readDeletionStatus(db, { ownerId, packageId, scope });
    return {
      ok: true,
      status,
      deletion,
      message: status === "deleted" ? null : DELETION_STATUS_MESSAGES[status],
    };
  } catch {
    return { ok: true, status: "unconfirmed", deletion: null, message: DELETE_UNCONFIRMED_ERROR };
  }
}

function isMissingDeleteRpcError(error) {
  if (!error) return false;
  if (error.code === "PGRST202" || error.code === "42883") return true;
  const message = String(error.message || error || "");
  return message.includes("Could not find the function");
}

export async function mapDeleteRpcError(db, { ownerId, packageId }, error, opts = {}) {
  const message = String(error?.message || error || "");
  if (error?.code === "23503" || error?.code === "23001") {
    // A dependency the blocker check did not count still references
    // the package. (23503 = NO ACTION FK violation; 23001 = RESTRICT
    // FK violation -- this schema's FKs are RESTRICT, so both codes
    // mean the same thing here.) Recompute the blockers so the owner
    // sees the real reasons; if even that fails, answer a plain
    // blocked 409 rather than a 500 -- the package was not deleted
    // either way.
    console.error(
      `deleteWorkPackage: foreign key blocked deletion (package ${packageId}, owner ${ownerId}):`,
      error,
    );
    let blockers = [];
    try {
      const { data, error: blockersError } = await db.rpc("forge_work_package_deletion_blockers", {
        p_owner_id: ownerId,
        p_package_id: packageId,
      });
      if (!blockersError) blockers = annotateDeletionBlockers(data);
    } catch {
      // Best-effort only: the 409 below stands without the list.
    }
    return {
      ok: false, httpStatus: 409,
      error: "This package has records that must be kept, so it can't be deleted.",
      blockers,
    };
  }
  if (error?.code === "42501" || message.includes("FORGE_TRIAL_ENTITLEMENT_REQUIRED")) {
    return {
      ok: false, httpStatus: 403,
      error: "This workspace's Planner plan isn't active, so packages can't be deleted right now. Renew or reactivate the plan, then try again.",
    };
  }
  if (isMissingDeleteRpcError(error)) {
    return { ok: false, httpStatus: 503, error: DELETE_NOT_APPLIED_ERROR };
  }
  console.error(
    `deleteWorkPackage: unexpected RPC failure (package ${packageId}, owner ${ownerId}):`,
    error,
  );
  // FR2 (ChatGPT P2): an unknown failure does not prove the delete
  // rolled back. On the delete path, reconcile package + tombstone
  // before answering; on read paths (eligibility), answer neutrally
  // without claiming anything about a delete that never ran.
  if (opts.reconcileUnknown) {
    return reconcileDeleteOutcome(db, { ownerId, packageId, scope: opts.scope });
  }
  return {
    ok: false, httpStatus: 500,
    error: "Couldn't check whether this package can be deleted. Try again, and if it keeps failing, note the package code and report it.",
  };
}

export async function getWorkPackageDeletionEligibility(db, { ownerId, actor, packageId, scope }) {
  const pkg = await getPackage(db, ownerId, packageId, scope);
  if (!pkg) return { ok: false, httpStatus: 404, error: "Work package not found." };
  try {
    const eligibility = await computeDeletionEligibility(db, { ownerId, actor, pkg });
    return { ok: true, eligibility };
  } catch (error) {
    return mapDeleteRpcError(db, { ownerId, packageId }, error);
  }
}

export async function deleteWorkPackage(db, { ownerId, actor, packageId, confirmCode, expectedVersion, scope }) {
  if (typeof confirmCode !== "string" || confirmCode.length === 0) {
    return { ok: false, httpStatus: 400, error: "Type the package code to confirm deletion." };
  }
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    return { ok: false, httpStatus: 400, error: "expectedVersion must be a positive integer." };
  }
  // Primary-owner rule as a fast failure; the RPC revalidates it in SQL at
  // mutation time — this check is never the authority.
  if (actor !== ownerId) {
    return { ok: false, httpStatus: 403, error: "Only the workspace owner can delete a work package." };
  }
  // PR B: prove the package is in the active scope before the delete
  // RPC runs — the RPC enforces owner authority, not project scope.
  // A package outside the scope reads as not found (non-disclosing).
  // No scope (internal caller only — every HTTP route passes one)
  // means the owner-only lookup. The read also carries the stored
  // code: the delete dialog shows the display form ("0014") and the
  // owner types what they see, while the RPC compares against the
  // stored code ("WP-0014") — so accept the display form by
  // normalizing it back to the stored code here. The RPC stays the
  // authority and still revalidates the exact stored code at mutation
  // time; a code matching neither form passes through untouched, so
  // the RPC still returns code_mismatch for a wrong guess. (Codes
  // never change after creation, so the read-then-send cannot go stale.)
  const pkg = await getPackage(db, ownerId, packageId, scope);
  if (!pkg) {
    return { ok: false, httpStatus: 404, error: "Work package not found." };
  }
  const confirmToSend = confirmCode === formatPackageCode(pkg.code) ? pkg.code : confirmCode;
  const { data, error } = await db.rpc("forge_work_delete_empty_draft_package", {
    p_owner_id: ownerId,
    p_package_id: packageId,
    p_expected_version: expectedVersion,
    p_confirm_code: confirmToSend,
  });
  if (error) return mapDeleteRpcError(db, { ownerId, packageId }, error, { scope, reconcileUnknown: true });
  if (!data || data.ok !== true) {
    const err = (data && data.error) || "unknown";
    if (err === "forbidden") {
      return { ok: false, httpStatus: 403, error: "Only the workspace owner can delete this work package." };
    }
    if (err === "not_found") {
      return { ok: false, httpStatus: 404, error: "Work package not found." };
    }
    if (err === "not_draft") {
      const status = String(data.status || "not draft").replace(/_/g, " ");
      return { ok: false, httpStatus: 409, error: `Only draft packages can be deleted. This package is ${status}.` };
    }
    if (err === "version_conflict") {
      return { ok: false, httpStatus: 409, error: "This package changed while you were deciding. Refresh and try again." };
    }
    if (err === "code_mismatch") {
      return { ok: false, httpStatus: 409, error: "The typed code does not match this package code." };
    }
    if (err === "blocked") {
      // The RPC's foreign_key_violation defense names the constraint
      // that fired; log it server-side so the next uncounted FK is
      // diagnosable, while the owner sees only plain words.
      if (data.constraint) {
        console.error(
          `deleteWorkPackage: uncounted foreign key blocked deletion (package ${packageId}, owner ${ownerId}, constraint ${data.constraint})`,
        );
      }
      return {
        ok: false, httpStatus: 409,
        error: "This package has records that must be kept, so it can't be deleted.",
        blockers: annotateDeletionBlockers(data.blockers),
      };
    }
    console.error(
      `deleteWorkPackage: unknown RPC outcome "${err}" (package ${packageId}, owner ${ownerId})`,
    );
    // FR2 (ChatGPT P2): a missing or malformed result proves
    // nothing about whether the delete committed -- reconcile
    // package + tombstone before answering.
    return reconcileDeleteOutcome(db, { ownerId, packageId, scope });
  }
  return { ok: true, deletion: data.deletion || null };
}

export async function getWorkPackageDetail(db, { ownerId, packageId, actor, scope }) {
  const pkg = await getPackage(db, ownerId, packageId, scope);
  if (!pkg) return { ok: false, httpStatus: 404, error: "Work package not found." };
  const [transitions, attestations, baselines, changes, observations] = await Promise.all([
    db.from(TABLES.transitions).select("*").eq("owner_id", ownerId).eq("package_id", packageId).order("at", { ascending: false }),
    db.from(TABLES.attestations).select("*").eq("owner_id", ownerId).eq("package_id", packageId).order("at", { ascending: false }),
    db.from(TABLES.baselines).select("*").eq("owner_id", ownerId).eq("package_id", packageId).order("version", { ascending: true }),
    db.from(TABLES.changes).select("*").eq("owner_id", ownerId).eq("package_id", packageId).order("requested_at", { ascending: false }),
    db.from(TABLES.observations).select("*").eq("owner_id", ownerId).eq("package_id", packageId).order("created_at", { ascending: false }),
  ]);
  for (const r of [transitions, attestations, baselines, changes, observations]) {
    if (r.error) throw r.error;
  }
  const result = {
    ok: true,
    package: pkg,
    transitions: transitions.data || [],
    attestations: attestations.data || [],
    baselines: baselines.data || [],
    currentBaseline: deriveCurrentBaseline(baselines.data || []),
    scopeChanges: changes.data || [],
    observations: observations.data || [],
  };
  if (actor) {
    // Advisory delete affordance for the detail UI — never authorization
    // (the delete RPC revalidates everything in SQL). A failure here must
    // not silently vanish the affordance with no trace (that read live as
    // "no danger zone, no delete" with nothing to diagnose) — log it and
    // tell the owner the check failed, defaulting to not-deletable rather
    // than guessing blockers are clear.
    try {
      result.deletionEligibility = await computeDeletionEligibility(db, { ownerId, actor, pkg });
    } catch (err) {
      console.error(
        `getWorkPackageDetail: deletion eligibility check failed (package ${pkg.id}, owner ${ownerId}):`,
        err,
      );
      result.deletionEligibility = {
        isOwner: actor === ownerId,
        canDelete: false,
        status: pkg.status,
        packageVersion: pkg.version,
        blockers: [],
        error: true,
      };
    }
  }
  // Planning-process earned value for the Overview tab (the package's
  // Planning Progress widget). Same affordance discipline as the delete
  // eligibility above: getPlanningSummary itself swallows a missing
  // table / bad template and returns null, so a pre-migration detail
  // view keeps rendering with the field absent.
  try {
    const summary = await getPlanningSummary(db, { ownerId, packageId });
    result.planningSummary = summary.ok ? summary.summary : null;
  } catch {
    result.planningSummary = null;
  }
  return result;
}

export async function listWorkPackages(db, { ownerId, status, packageType, propertyId, mode, scope, packageStatus, includeCancellation }) {
  // PR B fix round 1: the list is project-scoped, always.
  // - scope undefined: treated exactly like NO_SCOPE — the chooser
  //   state (an empty list plus the Unassigned count), never an
  //   all-projects aggregate. The owner-wide branch is gone: no HTTP
  //   route may reach an unscoped list by omitting ?forgeProject=.
  //   The Rental property ledger reads through its own explicit
  //   boundary instead (listWorkPackagesForRentalLedger, called only
  //   from /api/rental/work-packages).
  // - NO_SCOPE (explicit, no project selected): the chooser state —
  //   an empty list plus the Unassigned count — never an
  //   all-projects aggregate.
  // - PROJECT / UNASSIGNED: only packages in that scope.
  if (scope === undefined || scope.kind === SCOPE_KINDS.NONE) {
    const { count, error: countError } = await db.from(TABLES.packages)
      .select("id", { count: "exact", head: true })
      .eq("owner_id", ownerId).is("forge_project_id", null);
    if (countError) throw countError;
    return { ok: true, scope: "none", packages: [], unassignedCount: count ?? 0 };
  }
  // UI-density redesign: the dense grid also shows the estimate (Budget /
  // Actual column reads planned_cost_cents pre-slice-8, Actual blank) and
  // the Owner team (responsible_party.display_name, written by the create
  // form as { domain, type, display_name }). D2 dashboard: the planning
  // columns ride the same read so the bulk planning-progress lookup can
  // bind each package to its template version and complexity without a
  // second query per package. D3 dashboard: workscope_code (the Scope
  // item dimension) added to this same existing select — zero new
  // queries, zero new round trips — so the block-map summarizer has it
  // in the array it already receives; the brief's "no new read" rule is
  // about a second query, not one more column of an existing one.
  let q = db.from(TABLES.packages).select("id,code,title,package_type,priority,status,planned_start,planned_finish,percent_complete,unit,area,system,workscope_code,property_id,mode,planned_cost_cents,responsible_party,planning_complexity,planning_template_version,updated_at,forge_project_id")
    .eq("owner_id", ownerId).order("updated_at", { ascending: false });
  q = constrainPackageQuery(q, scope);
  if (status) q = q.eq("status", status);
  if (packageType) q = q.eq("package_type", packageType);
  // Mode filter: never a bulk rewrite — a pure read-side narrowing of
  // which packages the list returns, same shape as status/packageType.
  if (mode) q = q.eq("mode", mode);
  // Property filter: the input is canonicalized, then matched with exact
  // equality at the database. Packages store canonical slugs only (write
  // path canonicalizes), so equality returns exactly that property's
  // packages — alias-tagged submissions were normalized at write, and
  // unassigned (NULL) rows never match an equality filter.
  if (propertyId) q = q.eq("property_id", canonicalPropertySlug(propertyId));
  // Slice A (control-estimate versioning): the active / canceled / all
  // lens, at the database — mirrors the page's in-memory semantics
  // (matchesPackageStatus). "all" / omitted / unknown applies no
  // constraint; callers own the allowlist (the page and API route both
  // allowlist before calling).
  if (packageStatus === "canceled") q = q.eq("status", "cancelled");
  else if (packageStatus === "active") q = q.neq("status", "cancelled");
  const { data, error } = await q;
  if (error) throw error;
  let packages = data || [];
  // Slice A: one extra bounded query — never N+1 — attaching the latest
  // cancel transition (actor, reason, time, from-status) to each
  // cancelled package. The transitions table carries the indexed
  // (owner_id, package_id, at desc) lookup; the query is owner-scoped
  // and the map only ever matches ids in the returned list, so no row
  // outside the scope can leak in. A cancelled package with no cancel
  // transition row (legacy / inconsistent data) gets cancellation: null
  // — the badge already says "cancelled", never fabricated metadata.
  if (includeCancellation && packages.length > 0) {
    const { data: cancelRows, error: cancelError } = await db.from(TABLES.transitions)
      .select("package_id,from_status,actor,reason,at")
      .eq("owner_id", ownerId)
      .eq("to_status", "cancelled")
      .order("at", { ascending: false });
    if (cancelError) throw cancelError;
    const latestByPackage = new Map();
    for (const row of cancelRows || []) {
      if (!latestByPackage.has(row.package_id)) {
        latestByPackage.set(row.package_id, {
          fromStatus: row.from_status, actor: row.actor, reason: row.reason, at: row.at,
        });
      }
    }
    packages = packages.map((pkg) => (pkg.status === "cancelled"
      ? { ...pkg, cancellation: latestByPackage.get(pkg.id) || null }
      : { ...pkg, cancellation: null }));
  }
  return { ok: true, scope: scope.kind, packages };
}

// PR B fix round 1 — the Rental property ledger's read boundary.
// This is the ONLY owner-wide work-package list left, and it is NOT
// a Planner path: it is called only from GET /api/rental/work-packages
// (a separate explicit Rental API boundary), never from the Planner
// list route. It answers one question — "which packages belong to
// this canonical property in this workspace?" — for the read-only
// ledger section on the Rental property page. It takes no project
// scope (Rental has no project selection until PR F scopes it), it
// filters by the exact canonical property slug, and it returns the
// same row shape the ledger renders (id, code, title, status).
// A caller cannot reach it by omitting ?forgeProject= from the
// Planner route: that route now fails closed to the chooser state.
export async function listWorkPackagesForRentalLedger(db, { ownerId, propertyId }) {
  if (!propertyId || String(propertyId).trim() === "") {
    return { ok: false, httpStatus: 400, error: "A property is required to list its work packages." };
  }
  const q = db.from(TABLES.packages).select("id,code,title,status")
    .eq("owner_id", ownerId)
    .eq("property_id", canonicalPropertySlug(propertyId))
    .order("updated_at", { ascending: false });
  const { data, error } = await q;
  if (error) throw error;
  return { ok: true, packages: data || [] };
}

// Property options for the package picker: one option per canonical
// property in the workspace, built from distinct owner-scoped
// rental_units.property_id values (aliases deduped). Inactive units are
// excluded, matching what the rental UI shows. The label prefers the unit
// already carrying the canonical slug, else the first readable label seen.
export async function listPackagePropertyOptions(db, { ownerId }) {
  const units = await fetchOwnerUnits(db, ownerId);
  const byCanonical = new Map();
  for (const unit of units) {
    if (!unit.property_id) continue;
    if (unit.status === "inactive") continue;
    const canonical = canonicalPropertySlug(unit.property_id);
    const entry = byCanonical.get(canonical) || { slug: canonical, label: null };
    if (!entry.label || unit.property_id === canonical) {
      entry.label = unit.label || entry.label;
    }
    byCanonical.set(canonical, entry);
  }
  const properties = Array.from(byCanonical.values())
    .map((property) => ({ slug: property.slug, label: property.label || property.slug }))
    .sort((a, b) => a.label.localeCompare(b.label));
  return { ok: true, properties };
}

export async function recordGateAttestation(db, { ownerId, actor, packageId, gate, statement, notApplicable, naReason, scope }) {
  const pkg = await getPackage(db, ownerId, packageId, scope);
  if (!pkg) return { ok: false, httpStatus: 404, error: "Work package not found." };
  // Gate keys come from the canonical set (WP_GATES) — the UI drives its
  // selector from defaultGatesFor(package_type), and the server rejects
  // anything else before the database CHECK does.
  if (!WP_GATES.includes(gate)) {
    return { ok: false, httpStatus: 400, error: `gate must be one of: ${WP_GATES.join(", ")}.` };
  }
  if (typeof statement !== "string" || statement.trim().length === 0) {
    return { ok: false, httpStatus: 400, error: "An attestation statement is required." };
  }
  if (notApplicable && (!naReason || naReason.trim().length === 0)) {
    return { ok: false, httpStatus: 400, error: "A not-applicable attestation requires a reason." };
  }
  const now = new Date().toISOString();
  const { data, error } = await db.from(TABLES.attestations).insert({
    owner_id: ownerId, id: newId("forge_wga"), package_id: packageId, gate,
    attestor: actor, at: now, statement: statement.trim(),
    not_applicable: Boolean(notApplicable), na_reason: naReason || null,
    created_by: actor, created_at: now,
  }).select("*").single();
  if (error) throw error;
  return { ok: true, attestation: data };
}

// Plan-baseline input failures (bridge slice): the freeze/approve RPCs
// validate the package's planned dates, active step hours, and active
// control estimate server-side and fail closed with one of these codes.
// Each maps to a plain-words message the scope UI shows as-is.
const PLAN_INPUT_ERRORS = Object.freeze({
  plan_no_active_steps: "Add at least one planned step with labor hours before freezing the baseline.",
  plan_step_hours_missing: "Every planned step needs labor hours before freezing the baseline.",
  plan_dates_missing: "Set the package's planned start and finish dates before freezing the baseline.",
  plan_dates_reversed: "The planned finish date must be on or after the planned start date.",
  plan_estimate_missing: "Add a control estimate before freezing the baseline.",
  plan_estimate_ambiguous: "More than one active control estimate exists; retire the extras before freezing the baseline.",
  plan_estimate_negative: "The control estimate cannot be negative.",
});

export async function freezeScopeBaseline(db, { ownerId, actor, packageId, membership, scope }) {
  const pkg = await getPackage(db, ownerId, packageId, scope);
  if (!pkg) return { ok: false, httpStatus: 404, error: "Work package not found." };
  if (!Array.isArray(membership) || membership.length === 0) {
    return { ok: false, httpStatus: 400, error: "A baseline needs at least one scope item." };
  }
  if (pkg.scope_baseline_id) {
    return { ok: false, httpStatus: 409, error: "Scope is already frozen; post-freeze changes go through the scope-change workflow." };
  }
  // Atomic freeze (P1-3): the RPC inserts version 1 and advances the pointer
  // in ONE transaction, conditional on the pointer still being null. A
  // failure can never leave a committed version-1 row with no pointer, and
  // two concurrent freezes cannot both succeed.
  const { data, error } = await db.rpc("forge_work_freeze_scope", {
    p_owner_id: ownerId, p_package_id: packageId,
    p_membership: membership, p_membership_hash: hashScopeMembership(membership),
  });
  if (error) throw error;
  if (!data || data.ok !== true) {
    const err = (data && data.error) || "unknown";
    if (err === "already_frozen") {
      return { ok: false, httpStatus: 409, error: "Scope is already frozen; post-freeze changes go through the scope-change workflow." };
    }
    if (err === "forbidden") {
      return { ok: false, httpStatus: 403, error: "No workspace access for this package." };
    }
    if (PLAN_INPUT_ERRORS[err]) {
      return { ok: false, httpStatus: 400, error: PLAN_INPUT_ERRORS[err] };
    }
    throw new Error(`forge_work_freeze_scope: ${err}`);
  }
  return { ok: true, baseline: data.baseline };
}

export async function proposeScopeChange(db, { ownerId, actor, packageId, baselineVersion, changeType, description, scope }) {
  const pkg = await getPackage(db, ownerId, packageId, scope);
  if (!pkg) return { ok: false, httpStatus: 404, error: "Work package not found." };
  if (!pkg.scope_baseline_id) {
    return { ok: false, httpStatus: 409, error: "Freeze a scope baseline before proposing changes." };
  }
  if (!["addition", "removal", "substitution"].includes(changeType)) {
    return { ok: false, httpStatus: 400, error: "change_type must be addition, removal, or substitution." };
  }
  if (typeof description !== "string" || description.trim().length === 0) {
    return { ok: false, httpStatus: 400, error: "A change description is required." };
  }
  const now = new Date().toISOString();
  const { data, error } = await db.from(TABLES.changes).insert({
    owner_id: ownerId, id: newId("forge_wsc"), package_id: packageId,
    baseline_version: baselineVersion, change_type: changeType,
    description: description.trim(), requested_by: actor, requested_at: now, status: "proposed",
  }).select("*").single();
  if (error) throw error;
  return { ok: true, change: data };
}

// Approve/reject a scope change. The decision is atomic per the spec: the
// RPC claims the change (proposed -> decided), inserts the superseding
// baseline, advances the package pointer, and marks the change — all in ONE
// transaction. Any failure rolls back every row; a racing rejection and
// approval cannot both land.
export async function decideScopeChange(db, { ownerId, actor, changeId, approve, newMembership, scope }) {
  if (approve && (!Array.isArray(newMembership) || newMembership.length === 0)) {
    return { ok: false, httpStatus: 400, error: "Approving a change requires the new membership list." };
  }
  // PR B: the decide RPC resolves by change id only, so prove the
  // change's package is in the active scope first. A change whose
  // package is outside the scope reads as not found (non-disclosing).
  if (scope) {
    const { data: changeRow, error: changeError } = await db.from(TABLES.changes)
      .select("package_id").eq("owner_id", ownerId).eq("id", changeId).maybeSingle();
    if (changeError) throw changeError;
    if (!changeRow) return { ok: false, httpStatus: 404, error: "Scope change not found." };
    const scopedPkg = await getPackage(db, ownerId, changeRow.package_id, scope);
    if (!scopedPkg) return { ok: false, httpStatus: 404, error: "Scope change not found." };
  }
  const { data, error } = await db.rpc("forge_work_decide_scope_change", {
    p_owner_id: ownerId, p_change_id: changeId,
    p_approve: Boolean(approve),
    p_new_membership: approve ? newMembership : [],
    p_membership_hash: approve ? hashScopeMembership(newMembership) : "",
  });
  if (error) throw error;
  if (!data || data.ok !== true) {
    const err = (data && data.error) || "unknown";
    if (err === "not_found") return { ok: false, httpStatus: 404, error: "Scope change not found." };
    if (err === "already_decided") {
      return { ok: false, httpStatus: 409, error: "Change was already decided by a concurrent request." };
    }
    if (err === "baseline_moved") {
      return { ok: false, httpStatus: 409, error: "The baseline moved while this change was proposed; re-propose against the current version." };
    }
    if (err === "conflict") {
      return { ok: false, httpStatus: 409, error: "Concurrent approval advanced the baseline first; re-propose." };
    }
    if (err === "forbidden") {
      return { ok: false, httpStatus: 403, error: "No workspace access for this change." };
    }
    if (PLAN_INPUT_ERRORS[err]) {
      return { ok: false, httpStatus: 400, error: PLAN_INPUT_ERRORS[err] };
    }
    throw new Error(`forge_work_decide_scope_change: ${err}`);
  }
  return { ok: true, change: data.change, baseline: data.baseline || null };
}

export async function createAsset(db, { ownerId, actor, input }) {
  if (typeof input.asset_tag !== "string" || input.asset_tag.trim().length === 0) {
    return { ok: false, httpStatus: 400, error: "asset_tag is required." };
  }
  const now = new Date().toISOString();
  const { data, error } = await db.from(TABLES.assets).insert({
    owner_id: ownerId, id: newId("forge_wasset"), asset_tag: input.asset_tag.trim(),
    asset_type: input.asset_type || "other", name: input.name || null,
    unit: input.unit || null, area: input.area || null, system: input.system || null,
    parent_asset_id: input.parent_asset_id || null, source: "user_defined",
    created_by: actor, created_at: now, updated_at: now,
  }).select("*").single();
  if (error) throw error;
  return { ok: true, asset: data };
}

export async function createAssetComponent(db, { ownerId, actor, assetId, input }) {
  if (typeof input.component_key !== "string" || input.component_key.trim().length === 0) {
    return { ok: false, httpStatus: 400, error: "component_key is required and stable within the asset." };
  }
  const now = new Date().toISOString();
  const { data, error } = await db.from(TABLES.components).insert({
    owner_id: ownerId, id: newId("forge_wcomp"), asset_id: assetId,
    component_key: input.component_key.trim(), name: input.name || null,
    quantity: input.quantity ?? null, unit: input.unit || null,
    weight_kg: input.weight_kg ?? null, length_m: input.length_m ?? null,
    diameter_m: input.diameter_m ?? null, notes: input.notes || null,
    created_by: actor, created_at: now, updated_at: now,
  }).select("*").single();
  if (error) throw error;
  return { ok: true, component: data };
}

export async function createLocation(db, { ownerId, actor, input }) {
  if (typeof input.name !== "string" || input.name.trim().length === 0) {
    return { ok: false, httpStatus: 400, error: "name is required." };
  }
  const now = new Date().toISOString();
  const { data, error } = await db.from(TABLES.locations).insert({
    owner_id: ownerId, id: newId("forge_wloc"), name: input.name.trim(),
    location_type: input.location_type || "other",
    unit: input.unit || null, area: input.area || null, notes: input.notes || null,
    created_by: actor, created_at: now, updated_at: now,
  }).select("*").single();
  if (error) throw error;
  return { ok: true, location: data };
}

export async function recordInspectionObservation(db, { ownerId, actor, input, scope }) {
  if (!input.package_id) {
    return { ok: false, httpStatus: 400, error: "package_id is required." };
  }
  // PR B: prove the package is in the active scope before inserting
  // a child observation under it — a guessed package id outside the
  // scope must not gain a child row (or reveal the package exists).
  if (scope) {
    const scopedPkg = await getPackage(db, ownerId, input.package_id, scope);
    if (!scopedPkg) return { ok: false, httpStatus: 404, error: "Work package not found." };
  }
  const now = new Date().toISOString();
  const { data, error } = await db.from(TABLES.observations).insert({
    owner_id: ownerId, id: newId("forge_wobs"),
    asset_id: input.asset_id || null, component_id: input.component_id || null,
    package_id: input.package_id,
    inspection_method: input.inspection_method || "other",
    status: input.status || "pending",
    quantity_examined: input.quantity_examined ?? null,
    quantity_required: input.quantity_required ?? null,
    inspected_at: input.inspected_at || null,
    inspector: input.inspector || null, notes: input.notes || null,
    created_by: actor, created_at: now,
  }).select("*").single();
  if (error) throw error;
  return { ok: true, observation: data };
}
