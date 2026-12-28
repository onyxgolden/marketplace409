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
const ASSIGNMENT_COLUMNS = "id, block_id, work_package_id, created_at, updated_at";

// #908 fix-forward: every read that feeds a money split is paginated
// deterministically (ordered by the unique id) at a page size below the
// PostgREST row cap, and completeness is PROVED against the exact count
// before any figure is computed. A single unpaginated select silently
// truncated at the cap, shrinking the allocation denominator and
// overallocating the package total to whichever links happened to return.
export const COST_READTHROUGH_PAGE_SIZE = 500;
const ID_CHUNK_SIZE = 500;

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

function chunks(values) {
  const result = [];
  for (let index = 0; index < values.length; index += ID_CHUNK_SIZE) {
    result.push(values.slice(index, index + ID_CHUNK_SIZE));
  }
  return result;
}

/**
 * Reads EVERY row matching buildQuery() — which must select with
 * { count: "exact" } and order deterministically by a unique key — page by
 * page, and returns the rows only when the collected set provably equals the
 * exact count: no duplicates, no short/empty page before the count is
 * reached, no rows beyond it, and a present integer count on the first page.
 * Anything else (a capped/truncated response, rows changing mid-read) throws
 * the explicit incomplete-read error instead of yielding a partial set.
 */
async function fetchAllRows(buildQuery, label) {
  const rows = [];
  const seenIds = new Set();
  let expectedTotal = null;
  for (let start = 0; expectedTotal === null || rows.length < expectedTotal; start += COST_READTHROUGH_PAGE_SIZE) {
    const { data, error, count } = await buildQuery().range(start, start + COST_READTHROUGH_PAGE_SIZE - 1);
    if (error) throw error;
    if (expectedTotal === null) {
      if (!Number.isInteger(count) || count < 0) {
        throw incompleteReadError(`${label}: exact count unavailable`);
      }
      expectedTotal = count;
    }
    const page = data ?? [];
    if (page.length > COST_READTHROUGH_PAGE_SIZE) {
      throw incompleteReadError(`${label}: page larger than requested`);
    }
    if (page.length === 0 && rows.length < expectedTotal) {
      throw incompleteReadError(`${label}: read ended at ${rows.length} of ${expectedTotal} rows`);
    }
    for (const row of page) {
      if (seenIds.has(row.id)) throw incompleteReadError(`${label}: duplicate row ${row.id} across pages`);
      seenIds.add(row.id);
      rows.push(row);
    }
    if (rows.length > expectedTotal) {
      throw incompleteReadError(`${label}: read returned more rows than the exact count`);
    }
  }
  return rows;
}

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

/**
 * Every block-to-package link for this project's blocks (owner-scoped),
 * complete past the row cap (#908): block ids are chunked and each chunk is
 * read with fetchAllRows' exact-count proof. Empty, not an error,
 * pre-migration.
 */
export async function listProjectAssignments(db, { ownerId, blockIds }) {
  if (blockIds.length === 0) return { ok: true, assignments: [] };
  const blockIdSet = new Set(blockIds);
  const rows = [];
  const seenIds = new Set();
  try {
    for (const chunk of chunks(blockIds)) {
      const chunkRows = await fetchAllRows(
        () => db
          .from(ASSIGNMENTS_TABLE)
          .select(ASSIGNMENT_COLUMNS, { count: "exact" })
          .eq("owner_id", ownerId)
          .in("block_id", chunk)
          .order("id", { ascending: true }),
        "project assignments",
      );
      for (const row of chunkRows) {
        if (!blockIdSet.has(row.block_id)) {
          throw incompleteReadError("project assignments: row outside the requested blocks");
        }
        if (seenIds.has(row.id)) throw incompleteReadError(`project assignments: duplicate row ${row.id}`);
        seenIds.add(row.id);
        rows.push(row);
      }
    }
  } catch (error) {
    if (isMissingTableError(error)) return { ok: true, assignments: [], notApplied: true };
    throw error;
  }
  return { ok: true, assignments: rows.map(toCamelAssignment) };
}

/**
 * Every owner-scoped link for the given packages, across ALL schedules — the
 * allocation domain (#896), complete past the row cap (#908). Package ids
 * are chunked; each chunk carries fetchAllRows' exact-count proof, so a
 * capped response can never silently shrink the denominator.
 */
async function listAllocationAssignments(db, { ownerId, packageIds }) {
  const packageIdSet = new Set(packageIds);
  const rows = [];
  const seenIds = new Set();
  for (const chunk of chunks(packageIds)) {
    const chunkRows = await fetchAllRows(
      () => db
        .from(ASSIGNMENTS_TABLE)
        .select(ASSIGNMENT_COLUMNS, { count: "exact" })
        .eq("owner_id", ownerId)
        .in("work_package_id", chunk)
        .order("id", { ascending: true }),
      "allocation assignments",
    );
    for (const row of chunkRows) {
      if (!packageIdSet.has(row.work_package_id)) {
        throw incompleteReadError("allocation assignments: row outside the requested packages");
      }
      if (seenIds.has(row.id)) throw incompleteReadError(`allocation assignments: duplicate row ${row.id}`);
      seenIds.add(row.id);
      rows.push(row);
    }
  }
  return rows.map(toCamelAssignment);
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
  const discoveredAssignments = assignmentsResult.assignments;
  const packageIds = [...new Set(discoveredAssignments.map((assignment) => assignment.workPackageId))];

  // Allocation domain (#896 fix-forward): every owner-scoped link for these
  // packages, across ALL schedules -- not just this project's blocks. Without
  // this, a package linked in two schedules was split over only the current
  // project's links and counted at full value in each. Owner scope is the
  // authorization boundary: another owner's links never enter the split.
  // #908: this read is paginated with an exact-count completeness proof, and
  // the numerator is DERIVED from it (this project's links as observed in
  // the same read), never taken from the separate discovery read -- the two
  // are cross-checked, and any divergence (a link created, deleted, or
  // reassigned between the reads) fails explicitly instead of splitting a
  // mismatched numerator over a mismatched denominator.
  const allocationAssignments = packageIds.length > 0
    ? await listAllocationAssignments(db, { ownerId, packageIds })
    : [];
  const projectBlockIdSet = new Set(blockIds);
  const assignments = allocationAssignments.filter((assignment) => projectBlockIdSet.has(assignment.blockId));
  const discoveredByBlockId = new Map(discoveredAssignments.map((a) => [a.blockId, a.workPackageId]));
  const observedByBlockId = new Map(assignments.map((a) => [a.blockId, a.workPackageId]));
  const readsAgree = discoveredByBlockId.size === observedByBlockId.size
    && [...discoveredByBlockId].every(([blockId, packageId]) => observedByBlockId.get(blockId) === packageId);
  if (!readsAgree) {
    throw incompleteReadError("project links changed between the discovery and allocation reads");
  }

  const packagesById = new Map();
  if (packageIds.length > 0) {
    const titleById = new Map();
    for (const chunk of chunks(packageIds)) {
      const packageRows = await fetchAllRows(
        () => db
          .from("forge_work_packages")
          .select("id, title", { count: "exact" })
          .eq("owner_id", ownerId)
          .in("id", chunk)
          .order("id", { ascending: true }),
        "package titles",
      );
      for (const row of packageRows) titleById.set(row.id, row.title);
    }

    for (const packageId of packageIds) {
      const summary = await getChangeOrderSummary(db, { ownerId, packageId });
      const runningContractPriceCents = summary.ok ? summary.summary.runningContractPriceCents : null;
      packagesById.set(packageId, {
        runningContractPriceCents,
        title: titleById.get(packageId) ?? null,
      });
    }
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
