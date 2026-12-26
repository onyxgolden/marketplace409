// Scheduling slice 6 — cost read-through application service.
//
// Scheduling never writes a cost figure here — it only (a) reads a package's
// runningContractPriceCents through the existing work-management application service
// (getChangeOrderSummary, the same Work Package Builder book-of-record math every other package
// view already uses), and (b) reads/writes the assignment LINK between a block and a package
// (schedule_work_package_assignments — no cost column exists on that table at all, see its
// migration). Every actual dollar figure is computed by the pure domain module
// (src/domains/scheduling/schedulingCostReadThrough.js) from those two reads.
//
// Table name matches the migration: schedule_work_package_assignments.

import { computeCostReadThrough } from "@/domains/scheduling/schedulingCostReadThrough";
import { getChangeOrderSummary } from "@/application/work-management/changeOrders";

const ASSIGNMENTS_TABLE = "schedule_work_package_assignments";

export const ASSIGNMENTS_NOT_APPLIED_ERROR =
  "Cost read-through isn't available yet — the database change for this feature hasn't been applied.";

function isMissingTableError(error) {
  return error?.code === "42P01" || String(error?.message || "").includes("does not exist");
}

function toCamelAssignment(row) {
  return {
    id: row.id,
    blockId: row.block_id,
    workPackageId: row.work_package_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toCamelBlock(row) {
  return {
    id: row.id,
    taskCode: row.task_code,
    label: row.label,
    wbsNodeId: row.wbs_node_id ?? null,
    startDate: row.start_date ?? null,
    durationDays: row.duration_days ?? 0,
  };
}

function toCamelWbsNode(row) {
  return { id: row.id, parentId: row.parent_id ?? null, name: row.name, code: row.code };
}

/** Every block-to-package link for this project's blocks (owner-scoped). Empty, not an error, pre-migration. */
export async function listProjectAssignments(db, { ownerId, blockIds }) {
  if (blockIds.length === 0) return { ok: true, assignments: [] };
  const { data, error } = await db
    .from(ASSIGNMENTS_TABLE)
    .select("id, block_id, work_package_id, created_at, updated_at")
    .eq("owner_id", ownerId)
    .in("block_id", blockIds);
  if (error) {
    if (isMissingTableError(error)) return { ok: true, assignments: [], notApplied: true };
    throw error;
  }
  return { ok: true, assignments: (data ?? []).map(toCamelAssignment) };
}

/** Every work package the owner could assign a block to, plain-words title first (for the picker). */
export async function listAssignablePackages(db, { ownerId }) {
  const { data, error } = await db
    .from("forge_work_packages")
    .select("id, code, title")
    .eq("owner_id", ownerId)
    .order("title", { ascending: true });
  if (error) throw error;
  return { ok: true, packages: (data ?? []).map((row) => ({ id: row.id, code: row.code, title: row.title })) };
}

/**
 * The full cost read-through for one project: loads this project's assignments, the distinct
 * linked packages' running contract price (via the existing getChangeOrderSummary — never
 * recomputed here), and hands blocks/wbsNodes/assignments/package totals to the pure domain
 * module for the actual rollup.
 *
 * `blocks` and `wbsNodes` are the project's already-loaded relational rows (the caller already has
 * these from loadProjectRelational — this service never re-fetches them) in their raw DB shape.
 */
export async function getProjectCostReadThrough(db, { ownerId, blocks, wbsNodes }) {
  const blockIds = blocks.map((block) => block.id);
  const assignmentsResult = await listProjectAssignments(db, { ownerId, blockIds });
  if (assignmentsResult.notApplied) {
    return {
      ok: true,
      notApplied: true,
      result: computeCostReadThrough({
        blocks: blocks.map(toCamelBlock), wbsNodes: wbsNodes.map(toCamelWbsNode),
        assignments: [], packagesById: new Map(),
      }),
    };
  }
  const assignments = assignmentsResult.assignments;
  const packageIds = [...new Set(assignments.map((assignment) => assignment.workPackageId))];

  const packagesById = new Map();
  if (packageIds.length > 0) {
    const { data: packageRows, error: packageError } = await db
      .from("forge_work_packages")
      .select("id, title")
      .eq("owner_id", ownerId)
      .in("id", packageIds);
    if (packageError) throw packageError;
    const titleById = new Map((packageRows ?? []).map((row) => [row.id, row.title]));

    for (const packageId of packageIds) {
      const summary = await getChangeOrderSummary(db, { ownerId, packageId });
      const runningContractPriceCents = summary.ok ? summary.summary.runningContractPriceCents : null;
      packagesById.set(packageId, {
        runningContractPriceCents,
        title: titleById.get(packageId) ?? null,
      });
    }
  }

  // Allocation domain (#896 fix-forward): every owner-scoped link for these
  // packages, across ALL schedules -- not just this project's blocks. Without
  // this, a package linked in two schedules was split over only the current
  // project's links and counted at full value in each. Owner scope is the
  // authorization boundary: another owner's links never enter the split.
  let allocationAssignments = assignments;
  if (packageIds.length > 0) {
    const { data: allRows, error: allError } = await db
      .from(ASSIGNMENTS_TABLE)
      .select("id, block_id, work_package_id, created_at, updated_at")
      .eq("owner_id", ownerId)
      .in("work_package_id", packageIds);
    if (allError) throw allError;
    allocationAssignments = (allRows ?? []).map(toCamelAssignment);
  }

  const result = computeCostReadThrough({
    blocks: blocks.map(toCamelBlock),
    wbsNodes: wbsNodes.map(toCamelWbsNode),
    assignments: assignments.map((assignment) => ({ blockId: assignment.blockId, workPackageId: assignment.workPackageId })),
    allocationAssignments: allocationAssignments.map((assignment) => ({
      blockId: assignment.blockId, workPackageId: assignment.workPackageId,
    })),
    packagesById,
  });

  return { ok: true, notApplied: false, result };
}

/**
 * Links one block to one package — link only, never a cost write. Upserts on (owner_id, block_id)
 * so reassigning a block just moves the one row (the migration's unique(owner_id, block_id)
 * guarantees there is ever only one to move); the pure domain module's reassignment guarantee
 * (src/domains/scheduling/schedulingCostReadThrough.test.js) depends on this being a real upsert,
 * never an additional insert the caller could leave stale.
 */
export async function assignBlockToPackage(db, { ownerId, blockId, workPackageId }) {
  const { data: block, error: blockError } = await db
    .from("schedule_blocks").select("id").eq("owner_id", ownerId).eq("id", blockId).maybeSingle();
  if (blockError) throw blockError;
  if (!block) return { ok: false, httpStatus: 404, error: "Activity not found." };

  const { data: pkg, error: pkgError } = await db
    .from("forge_work_packages").select("id").eq("owner_id", ownerId).eq("id", workPackageId).maybeSingle();
  if (pkgError) throw pkgError;
  if (!pkg) return { ok: false, httpStatus: 404, error: "Work package not found." };

  const now = new Date().toISOString();
  const { data, error } = await db
    .from(ASSIGNMENTS_TABLE)
    .upsert(
      {
        owner_id: ownerId,
        id: `schedwpa_${blockId}`,
        block_id: blockId,
        work_package_id: workPackageId,
        updated_at: now,
      },
      { onConflict: "owner_id,block_id" },
    )
    .select("id, block_id, work_package_id, created_at, updated_at")
    .maybeSingle();
  if (error) {
    if (isMissingTableError(error)) return { ok: false, httpStatus: 503, error: ASSIGNMENTS_NOT_APPLIED_ERROR };
    throw error;
  }
  return { ok: true, assignment: toCamelAssignment(data) };
}

/** Unlinks a block from whatever package it's assigned to (a no-op, not an error, if it has none). */
export async function unassignBlock(db, { ownerId, blockId }) {
  const { error } = await db.from(ASSIGNMENTS_TABLE).delete().eq("owner_id", ownerId).eq("block_id", blockId);
  if (error) {
    if (isMissingTableError(error)) return { ok: false, httpStatus: 503, error: ASSIGNMENTS_NOT_APPLIED_ERROR };
    throw error;
  }
  return { ok: true };
}
