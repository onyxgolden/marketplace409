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

// #908 fix-forward paginated the money-split reads past the PostgREST
// row cap; #942's post-merge re-review proved offset pages cannot
// prove a consistent set under concurrent insert/delete/reassign
// (first-page exact count only; a between-pages insert silently
// shrank the denominator). Discovery + allocation + titles now come
// from ONE owner-scoped snapshot RPC
// (schedule_cost_readthrough_snapshot, migration 20261228213000 --
// one SQL statement, one database snapshot), validated internally
// before any figure is computed, and fail closed (notApplied) until
// that migration is applied -- never a paginated fallback. The one
// remaining offset-paginated read (the assignable-package picker,
// no money split) still proves every page against its exact count.
export const COST_READTHROUGH_PAGE_SIZE = 500;
const SNAPSHOT_RPC = "schedule_cost_readthrough_snapshot";

export const ASSIGNMENTS_NOT_APPLIED_ERROR =
  "Cost read-through isn't available yet — the database change for this feature hasn't been applied.";

export const COST_READTHROUGH_INCOMPLETE_CODE = "COST_READTHROUGH_INCOMPLETE";

/** Explicit failure: the reads cannot prove a complete, consistent split. */
function incompleteReadError(detail) {
  const error = new Error(
    `Cost read-through is incomplete (${detail}) — refusing to compute an allocation from a partial read.`,
  );
  error.code = COST_READTHROUGH_INCOMPLETE_CODE;
  return error;
}

/**
 * Reads EVERY row matching buildQuery() -- which must select with
 * { count: "exact" } and order deterministically by a unique key --
 * page by page. EVERY page must carry the same present integer
 * exact count as the first (#942: a changed count means the set
 * moved under the cursor), every non-final page must be exactly
 * full (a short intermediate page means rows shifted), duplicates
 * refuse, and the collected set must equal the count exactly.
 * Anything else throws the explicit incomplete-read error instead
 * of yielding a partial set. Offset paging still cannot prove a
 * stable set under same-count churn that neither duplicates nor
 * shortens a page, so this is only for non-money reads (the
 * package picker); the allocation split uses the snapshot RPC.
 */
async function fetchAllRows(buildQuery, label) {
  const rows = [];
  const seenIds = new Set();
  let expectedTotal = null;
  for (let start = 0; expectedTotal === null || rows.length < expectedTotal; start += COST_READTHROUGH_PAGE_SIZE) {
    const { data, error, count } = await buildQuery().range(start, start + COST_READTHROUGH_PAGE_SIZE - 1);
    if (error) throw error;
    if (!Number.isInteger(count) || count < 0) {
      throw incompleteReadError(`${label}: exact count unavailable`);
    }
    if (expectedTotal === null) {
      expectedTotal = count;
    } else if (count !== expectedTotal) {
      throw incompleteReadError(`${label}: exact count changed from ${expectedTotal} to ${count} between pages`);
    }
    const page = data ?? [];
    const expectedPageLength = Math.min(COST_READTHROUGH_PAGE_SIZE, expectedTotal - rows.length);
    if (page.length !== expectedPageLength) {
      throw incompleteReadError(
        `${label}: page at ${start} returned ${page.length} rows, expected ${expectedPageLength} of ${expectedTotal}`,
      );
    }
    for (const row of page) {
      if (seenIds.has(row.id)) throw incompleteReadError(`${label}: duplicate row ${row.id} across pages`);
      seenIds.add(row.id);
      rows.push(row);
    }
  }
  return rows;
}

function isMissingTableError(error) {
  return error?.code === "42P01" || String(error?.message || "").includes("does not exist");
}

function isMissingRpcError(error) {
  if (!error) return false;
  if (error.code === "PGRST202" || error.code === "42883") return true;
  return String(error.message || error || "").includes("Could not find the function");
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

/**
 * The one consistent observation behind every money split (#942):
 * project links for these blocks, every owner-scoped link for the
 * packages they discover across ALL schedules (the allocation
 * domain, #896 -- without it a package linked in two schedules was
 * split over only the current project's links and counted at full
 * value in each), and those packages' titles, from the snapshot
 * RPC's single SQL statement. The result is validated internally
 * before use: counts match the arrays, project links stay inside
 * the requested blocks, allocation is exactly the discovered
 * packages' links (project subset included, nothing undiscovered),
 * one link per block, titles for exactly the discovered packages.
 * Any inconsistency throws the explicit incomplete-read error.
 * Pre-migration (RPC/table missing) returns { notApplied: true } --
 * fail closed, never a paginated fallback.
 */
async function fetchCostSnapshot(db, { ownerId, blockIds }) {
  const { data, error } = await db.rpc(SNAPSHOT_RPC, {
    p_owner_id: ownerId,
    p_block_ids: blockIds,
  });
  if (error) {
    if (isMissingRpcError(error) || isMissingTableError(error)) return { notApplied: true };
    throw error;
  }
  const snapshot = Array.isArray(data) ? data[0] : data;
  const projectRows = snapshot?.projectAssignments;
  const allocationRows = snapshot?.allocationAssignments;
  const packageRows = snapshot?.packages;
  if (!Array.isArray(projectRows) || !Array.isArray(allocationRows) || !Array.isArray(packageRows)) {
    throw incompleteReadError("snapshot: malformed result");
  }
  if (snapshot.projectAssignmentCount !== projectRows.length
      || snapshot.allocationAssignmentCount !== allocationRows.length) {
    throw incompleteReadError("snapshot: counts do not match the returned rows");
  }
  const blockIdSet = new Set(blockIds);
  const projectAssignments = projectRows.map(toCamelAssignment);
  const allocationAssignments = allocationRows.map(toCamelAssignment);
  const packageIds = [...new Set(projectAssignments.map((a) => a.workPackageId))].sort();
  const packageIdSet = new Set(packageIds);

  const allocationByBlockId = new Map();
  const allocationIds = new Set();
  for (const assignment of allocationAssignments) {
    if (!packageIdSet.has(assignment.workPackageId)) {
      throw incompleteReadError("snapshot: allocation carries an undiscovered package");
    }
    if (allocationIds.has(assignment.id) || allocationByBlockId.has(assignment.blockId)) {
      throw incompleteReadError(`snapshot: duplicate allocation link for block ${assignment.blockId}`);
    }
    allocationIds.add(assignment.id);
    allocationByBlockId.set(assignment.blockId, assignment);
  }
  const projectBlockIds = new Set();
  for (const assignment of projectAssignments) {
    if (!blockIdSet.has(assignment.blockId)) {
      throw incompleteReadError("snapshot: project link outside the requested blocks");
    }
    if (projectBlockIds.has(assignment.blockId)) {
      throw incompleteReadError(`snapshot: duplicate project link for block ${assignment.blockId}`);
    }
    projectBlockIds.add(assignment.blockId);
    const observed = allocationByBlockId.get(assignment.blockId);
    if (!observed || observed.id !== assignment.id
        || observed.workPackageId !== assignment.workPackageId) {
      throw incompleteReadError("snapshot: allocation does not contain the project links");
    }
  }
  const titleById = new Map();
  for (const row of packageRows) {
    if (!packageIdSet.has(row.id) || titleById.has(row.id)) {
      throw incompleteReadError("snapshot: package titles do not match the discovered packages");
    }
    titleById.set(row.id, row.title ?? null);
  }
  if (titleById.size !== packageIdSet.size) {
    throw incompleteReadError("snapshot: package titles do not match the discovered packages");
  }
  return { notApplied: false, projectAssignments, allocationAssignments, packageIds, titleById };
}

/**
 * Every block-to-package link for this project's blocks (owner-scoped),
 * from the same snapshot observation as the allocation split.
 * Empty, not an error, pre-migration.
 */
export async function listProjectAssignments(db, { ownerId, blockIds }) {
  if (blockIds.length === 0) return { ok: true, assignments: [] };
  const snapshot = await fetchCostSnapshot(db, { ownerId, blockIds });
  if (snapshot.notApplied) return { ok: true, assignments: [], notApplied: true };
  return { ok: true, assignments: snapshot.projectAssignments };
}

/** Every work package the owner could assign a block to, plain-words title first (for the picker). */
export async function listAssignablePackages(db, { ownerId }) {
  const rows = await fetchAllRows(
    () => db
      .from("forge_work_packages")
      .select("id, code, title", { count: "exact" })
      .eq("owner_id", ownerId)
      .order("title", { ascending: true })
      .order("id", { ascending: true }),
    "assignable packages",
  );
  return { ok: true, packages: rows.map((row) => ({ id: row.id, code: row.code, title: row.title })) };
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
  if (blockIds.length === 0) {
    return {
      ok: true,
      notApplied: false,
      result: computeCostReadThrough({
        blocks: [], wbsNodes: wbsNodes.map(toCamelWbsNode),
        assignments: [], packagesById: new Map(),
      }),
    };
  }
  // Numerator (this project's links) and denominator (every link for
  // the discovered packages) are the same snapshot observation --
  // concurrent link changes land in the NEXT read, never half in
  // this one (#942).
  const snapshot = await fetchCostSnapshot(db, { ownerId, blockIds });
  if (snapshot.notApplied) {
    return {
      ok: true,
      notApplied: true,
      result: computeCostReadThrough({
        blocks: blocks.map(toCamelBlock), wbsNodes: wbsNodes.map(toCamelWbsNode),
        assignments: [], packagesById: new Map(),
      }),
    };
  }
  const assignments = snapshot.projectAssignments;
  const allocationAssignments = snapshot.allocationAssignments;

  const packagesById = new Map();
  for (const packageId of snapshot.packageIds) {
    const summary = await getChangeOrderSummary(db, { ownerId, packageId });
    const runningContractPriceCents = summary.ok ? summary.summary.runningContractPriceCents : null;
    packagesById.set(packageId, {
      runningContractPriceCents,
      title: snapshot.titleById.get(packageId) ?? null,
    });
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
