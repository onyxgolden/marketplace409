// Scheduling slice 6 -- cost read-through (pure domain).
//
// Scheduling never computes a cost figure of its own: every dollar here traces back to one
// package's runningContractPriceCents, as already computed by computeChangeOrderSummary
// (src/domains/work-management/changeOrders.js) from the Work Package Builder book of record
// (control estimate + counted change orders). This module only (a) splits one package's total
// across the blocks assigned to it, and (b) time-phases one block's share across the calendar
// months it spans. Both splits are exact-cents, largest-remainder, deterministic -- the sum of the
// parts always equals the whole, to the cent, with no rounding drift and no double-count.
//
// Pure and deterministic: no DB, no network, no Date.now().

/**
 * Splits totalCents across weights proportionally, exact to the cent (largest-remainder method):
 * each share starts at floor(totalCents * weight / sumWeights), then the leftover cents (always
 * fewer than weights.length) go one each to the shares with the largest truncated remainder,
 * ties broken by earliest index -- so the same input always produces the same output.
 *
 * Returns an array the same length as weights. A zero-sum weights array (nothing to allocate to)
 * returns an all-zero array rather than dividing by zero. A non-positive totalCents (nothing to
 * split) also returns an all-zero array -- callers never see negative or fractional shares.
 */
export function allocateCentsByWeight(totalCents, weights) {
  const n = weights.length;
  if (n === 0) return [];
  const total = Number.isSafeInteger(totalCents) && totalCents > 0 ? totalCents : 0;
  const sumWeights = weights.reduce((sum, w) => sum + (Number.isFinite(w) && w > 0 ? w : 0), 0);
  if (total === 0 || sumWeights <= 0) return weights.map(() => 0);

  const shares = new Array(n);
  const remainders = new Array(n);
  let allocated = 0;
  for (let i = 0; i < n; i += 1) {
    const w = Number.isFinite(weights[i]) && weights[i] > 0 ? weights[i] : 0;
    const exact = (total * w) / sumWeights;
    const floor = Math.floor(exact);
    shares[i] = floor;
    remainders[i] = exact - floor;
    allocated += floor;
  }
  let leftover = total - allocated;
  const order = [...Array(n).keys()].sort((a, b) => remainders[b] - remainders[a] || a - b);
  for (let i = 0; i < order.length && leftover > 0; i += 1) {
    shares[order[i]] += 1;
    leftover -= 1;
  }
  return shares;
}

/** Splits a package's total evenly across the N blocks it covers (equal weights). */
export function splitEvenCents(totalCents, blockCount) {
  return allocateCentsByWeight(totalCents, new Array(blockCount).fill(1));
}

/**
 * Every calendar month (as "YYYY-MM") a block's span touches, with the day-count of the span
 * falling in that month -- used both to time-phase a block's cost and as the weights for
 * allocateCentsByWeight. Milestones (durationDays 0) and any block with no start date occupy
 * exactly their start day (or nothing, if there's no start date at all).
 */
export function blockMonthlySpan(startDate, durationDays) {
  if (!startDate) return [];
  const spanDays = Number.isInteger(durationDays) && durationDays > 0 ? durationDays : 1;
  const start = new Date(`${startDate}T00:00:00Z`);
  const counts = new Map();
  for (let offset = 0; offset < spanDays; offset += 1) {
    const day = new Date(start.getTime() + offset * 86400000);
    const monthKey = `${day.getUTCFullYear()}-${String(day.getUTCMonth() + 1).padStart(2, "0")}`;
    counts.set(monthKey, (counts.get(monthKey) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([month, days]) => ({ month, days }));
}

/** Time-phases one block's exact cost share across the calendar months it spans, exact to the cent. */
export function timePhaseBlockCents(startDate, durationDays, blockCostCents) {
  const span = blockMonthlySpan(startDate, durationDays);
  if (span.length === 0) return [];
  const shares = allocateCentsByWeight(blockCostCents, span.map((entry) => entry.days));
  return span.map((entry, index) => ({ month: entry.month, costCents: shares[index] }));
}

/**
 * The full read-through rollup for one project: cost per activity (block), cost per WBS node
 * (summed from its own directly-assigned blocks plus every descendant WBS node's blocks, walking
 * the existing schedule_wbs_nodes parent/child tree), the project total, and a monthly time-phased
 * curve. Every figure traces back to the package totals passed in -- see
 * src/application/scheduling/schedulingCostReadThrough.js for how those are fetched.
 *
 * @param {Array<{id:string, label:string, taskCode:string, wbsNodeId:?string, startDate:?string, durationDays:number}>} blocks
 * @param {Array<{id:string, parentId:?string, name:string, code:string}>} wbsNodes
 * @param {Array<{blockId:string, workPackageId:string}>} assignments - this project's links
 * @param {Array<{blockId:string, workPackageId:string}>} [allocationAssignments] - EVERY link
 *   (owner-wide, across all schedules) for the packages in `assignments`. This is the allocation
 *   domain (#896 fix-forward): a package's total is split across all of its linked blocks, so one
 *   package linked in two schedules is never counted at full value in each. Defaults to
 *   `assignments` for callers that already hold the whole domain.
 * @param {Map<string, {runningContractPriceCents:?number, title:string}>} packagesById
 */
export function computeCostReadThrough({ blocks, wbsNodes, assignments, allocationAssignments, packagesById }) {
  const packageIdByBlockId = new Map(assignments.map((a) => [a.blockId, a.workPackageId]));
  const projectBlockIds = new Set(blocks.map((block) => block.id));
  const blockIdsByPackageId = new Map();
  for (const assignment of allocationAssignments ?? assignments) {
    const list = blockIdsByPackageId.get(assignment.workPackageId) ?? [];
    if (!list.includes(assignment.blockId)) list.push(assignment.blockId);
    blockIdsByPackageId.set(assignment.workPackageId, list);
  }
  // Deterministic split order (sorted block ids) so the same package viewed from either
  // schedule assigns the same share -- including the odd cent -- to the same block.
  for (const blockIds of blockIdsByPackageId.values()) blockIds.sort();

  // Per-package even split across ALL its linked blocks (the allocation domain), computed once
  // per package (never recomputed per block) so a block's share never depends on iteration
  // order, and reassigning a block to a different package can never leave the old package's
  // split still claiming it.
  const blockCostCentsById = new Map();
  const incompletePackageIds = new Set();
  const packageAllocations = [];
  for (const [packageId, blockIds] of blockIdsByPackageId) {
    const pkg = packagesById.get(packageId);
    const totalCents = pkg?.runningContractPriceCents ?? null;
    if (totalCents === null) {
      incompletePackageIds.add(packageId);
      for (const blockId of blockIds) blockCostCentsById.set(blockId, null);
      packageAllocations.push(Object.freeze({
        workPackageId: packageId,
        workPackageTitle: pkg?.title ?? null,
        packageTotalCents: null,
        linkedBlockCount: blockIds.length,
        thisProjectCents: null,
        outsideProjectCents: null,
      }));
      continue;
    }
    const shares = splitEvenCents(totalCents, blockIds.length);
    let thisProjectCents = 0;
    blockIds.forEach((blockId, index) => {
      blockCostCentsById.set(blockId, shares[index]);
      if (projectBlockIds.has(blockId)) thisProjectCents += shares[index];
    });
    packageAllocations.push(Object.freeze({
      workPackageId: packageId,
      workPackageTitle: pkg?.title ?? null,
      packageTotalCents: totalCents,
      linkedBlockCount: blockIds.length,
      thisProjectCents,
      outsideProjectCents: totalCents - thisProjectCents,
    }));
  }
  const allocationByPackageId = new Map(packageAllocations.map((row) => [row.workPackageId, row]));

  const byActivity = blocks
    .filter((block) => packageIdByBlockId.has(block.id))
    .map((block) => {
      const workPackageId = packageIdByBlockId.get(block.id);
      const costCents = blockCostCentsById.get(block.id) ?? null;
      return Object.freeze({
        blockId: block.id,
        taskCode: block.taskCode,
        label: block.label,
        wbsNodeId: block.wbsNodeId ?? null,
        workPackageId,
        workPackageTitle: packagesById.get(workPackageId)?.title ?? null,
        costCents,
        // Explicit split (#896): the whole package and how many linked blocks
        // (across all schedules) its total was divided among.
        packageTotalCents: allocationByPackageId.get(workPackageId)?.packageTotalCents ?? null,
        packageLinkedBlockCount: allocationByPackageId.get(workPackageId)?.linkedBlockCount ?? 1,
      });
    });

  // WBS rollup: each node's own total is its directly-assigned blocks' costs; computeAncestors
  // then adds that up every ancestor's way to the root, so a leaf's cost counts once at every
  // level above it, never double-counted across siblings.
  const parentById = new Map(wbsNodes.map((node) => [node.id, node.parentId]));
  const ownTotalByNodeId = new Map(wbsNodes.map((node) => [node.id, 0]));
  let anyIncompleteInWbs = false;
  for (const block of blocks) {
    if (!block.wbsNodeId || !ownTotalByNodeId.has(block.wbsNodeId)) continue;
    const costCents = blockCostCentsById.get(block.id);
    if (costCents === undefined) continue; // unassigned block -- no package, not part of this rollup
    if (costCents === null) { anyIncompleteInWbs = true; continue; }
    ownTotalByNodeId.set(block.wbsNodeId, ownTotalByNodeId.get(block.wbsNodeId) + costCents);
  }
  function ancestorChain(nodeId) {
    const chain = [];
    let current = nodeId;
    const seen = new Set();
    while (current && !seen.has(current)) {
      seen.add(current);
      chain.push(current);
      current = parentById.get(current) ?? null;
    }
    return chain;
  }
  const rolledUpByNodeId = new Map(wbsNodes.map((node) => [node.id, 0]));
  for (const node of wbsNodes) {
    const ownTotal = ownTotalByNodeId.get(node.id);
    if (ownTotal === 0) continue;
    for (const ancestorId of ancestorChain(node.id)) {
      rolledUpByNodeId.set(ancestorId, rolledUpByNodeId.get(ancestorId) + ownTotal);
    }
  }
  const byWbsNode = wbsNodes.map((node) => Object.freeze({
    wbsNodeId: node.id,
    code: node.code,
    name: node.name,
    parentId: node.parentId ?? null,
    costCents: rolledUpByNodeId.get(node.id) ?? 0,
  }));

  const completeActivityCosts = byActivity
    .filter((row) => row.costCents !== null)
    .map((row) => row.costCents);
  const projectTotalCents = completeActivityCosts.reduce((sum, cents) => sum + cents, 0);

  const monthlyMap = new Map();
  // Explicit unphased bucket (#896): known linked cost on a block with no start
  // date. Distinct from unavailable (null package total -> incomplete): these
  // cents are in projectTotalCents, just not in any month, so
  // sum(monthlyCurve) + unphasedCents === projectTotalCents.
  let unphasedCents = 0;
  for (const block of blocks) {
    const costCents = blockCostCentsById.get(block.id);
    if (costCents === undefined || costCents === null) continue;
    if (!block.startDate) { unphasedCents += costCents; continue; }
    for (const { month, costCents: monthCents } of timePhaseBlockCents(block.startDate, block.durationDays, costCents)) {
      monthlyMap.set(month, (monthlyMap.get(month) ?? 0) + monthCents);
    }
  }
  const monthlyCurve = [...monthlyMap.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([month, costCents]) => Object.freeze({ month, costCents }));

  return Object.freeze({
    byActivity: Object.freeze(byActivity),
    byWbsNode: Object.freeze(byWbsNode),
    projectTotalCents,
    monthlyCurve: Object.freeze(monthlyCurve),
    unphasedCents,
    packageAllocations: Object.freeze(packageAllocations),
    incomplete: incompletePackageIds.size > 0 || anyIncompleteInWbs,
    incompletePackageIds: Object.freeze([...incompletePackageIds]),
  });
}
