// Scheduling slice 6 — application service tests. Supabase-shaped chain mock, same shape as
// work-management/changeOrders.test.js. The fixture-fidelity test below runs the REAL
// getChangeOrderSummary (src/application/work-management/changeOrders.js) against a realistic
// control-estimate + change-order snapshot — never a hand-rolled stand-in for that math — and
// proves the project total this service returns reconciles to the cent against the sum of what
// that function itself reports as each package's runningContractPriceCents.

import { describe, expect, it, vi } from "vitest";
import {
  assignBlockToPackage,
  getProjectCostReadThrough,
  listAssignablePackages,
  unassignBlock,
} from "./schedulingCostReadThrough.js";
import {
  validateChangeOrderCreateInput,
  validateControlEstimateInput,
} from "@/domains/work-management/changeOrders";

function mockDb(chains = [], rpcResults = []) {
  const queue = [...chains];
  const rpcQueue = [...rpcResults];
  return {
    from: vi.fn(() => {
      if (queue.length === 0) throw new Error("mockDb: from() called more times than chains queued");
      return queue.shift();
    }),
    rpc: vi.fn(async () => {
      if (rpcQueue.length === 0) throw new Error("mockDb: rpc() called more times than results queued");
      return rpcQueue.shift();
    }),
  };
}

function chain(result = { data: null, error: null }) {
  // Paginated reads (#908) prove completeness against the exact count; a
  // queued array result is the whole set unless a count is given explicitly.
  const withCount = Array.isArray(result.data) && result.count === undefined
    ? { ...result, count: result.data.length }
    : result;
  const node = {
    select: vi.fn(() => node), eq: vi.fn(() => node), order: vi.fn(() => node),
    in: vi.fn(() => node), delete: vi.fn(() => node), upsert: vi.fn(() => node),
    range: vi.fn(() => node),
    single: vi.fn(async () => withCount), maybeSingle: vi.fn(async () => withCount),
    then: (resolve) => resolve(withCount),
  };
  return node;
}

const OWNER = "owner_1";

const BLOCKS = [
  { id: "blk_1", task_code: "A1010", label: "Foundation", wbs_node_id: "wbs_structural", start_date: "2026-01-30", duration_days: 5 },
  { id: "blk_2", task_code: "A1020", label: "Framing", wbs_node_id: "wbs_structural", start_date: "2026-06-01", duration_days: 10 },
  { id: "blk_3", task_code: "A1030", label: "Electrical rough-in", wbs_node_id: "wbs_mep", start_date: "2026-02-01", duration_days: 3 },
];
const WBS_NODES = [
  { id: "wbs_structural", parent_id: "wbs_root", name: "Structural", code: "1" },
  { id: "wbs_mep", parent_id: "wbs_root", name: "MEP", code: "2" },
  { id: "wbs_root", parent_id: null, name: "Project", code: "0" },
];

function estimateSnapshot({ currentCents, approvedChangeOrderCents }) {
  return {
    packageStatus: "in_progress",
    estimate: {
      id: "est_1", work_package_id: null,
      original_control_estimate_cents: currentCents, current_estimate_cents: currentCents,
      contingency_cents: 0, version: 1, created_at: "t0", updated_at: "t0",
    },
    changeOrders: approvedChangeOrderCents == null ? [] : [{
      id: "co_1", work_package_id: null, change_order_number: 1, type: "bust",
      description: "Field change", status: "approved",
      estimated_cost_cents: approvedChangeOrderCents, approved_cost_cents: approvedChangeOrderCents,
      actual_cost_cents: null, cost_code: null, afe_no: null, reference_contract_no: null,
      reference_po_number: null, initiator_name: null, schedule_impact_days: null,
      schedule_impact_note: null, po_number: null, denial_reason: null,
      linked_step_id: null, linked_drawing_id: null, linked_takeoff_line_id: null,
      version: 2, retired_at: null, retired_by: null, created_by: "u", updated_by: "u",
      created_at: "t0", updated_at: "t0",
    }],
    craftRates: [], craftHours: [], stepsWithoutCraftHours: 0,
  };
}

describe("getProjectCostReadThrough", () => {
  it("fixture fidelity: the two packages' figures are legitimate inputs the real creation flow would accept", () => {
    // This sandbox has no live Supabase connection (no migration test in this repo runs against a
    // real database either -- every one is a static-SQL-string assertion, and every application
    // test mocks `db`), so a literal row in the real seeded Example project is not reachable here.
    // This is the available substitute: the fixture's own numbers are run through the REAL
    // validators the control-estimate and change-order creation flows enforce, proving they are
    // not arbitrary -- they are what createWorkPackage/setControlEstimate/createChangeOrder would
    // actually accept, before the snapshot below feeds them into the real getChangeOrderSummary.
    expect(validateControlEstimateInput({ originalCents: 250001, currentCents: 250001, contingencyCents: 0, reason: "Initial estimate" }).ok).toBe(true);
    expect(validateControlEstimateInput({ originalCents: 100000, currentCents: 100000, contingencyCents: 0, reason: "Initial estimate" }).ok).toBe(true);
    expect(validateChangeOrderCreateInput({ type: "bust", description: "Field change", estimatedCostCents: 50000 }).ok).toBe(true);
  });

  it("reconciles the project total exactly against the real getChangeOrderSummary math for two packages, split across three blocks", async () => {
    const assignmentsRows = [
      { id: "schedwpa_blk_1", block_id: "blk_1", work_package_id: "pkg_struct", created_at: "t0", updated_at: "t0" },
      { id: "schedwpa_blk_2", block_id: "blk_2", work_package_id: "pkg_struct", created_at: "t0", updated_at: "t0" },
      { id: "schedwpa_blk_3", block_id: "blk_3", work_package_id: "pkg_mep", created_at: "t0", updated_at: "t0" },
    ];
    const titleRows = [
      { id: "pkg_struct", title: "Structural Package" },
      { id: "pkg_mep", title: "MEP Package" },
    ];
    // pkg_struct: $2,500.01 current estimate, no change orders -> running contract price 250001.
    // pkg_mep: $1,000.00 current estimate + one $500.00 approved change order -> 150000.
    const db = mockDb(
      [
        chain({ data: assignmentsRows, error: null }), // listProjectAssignments (discovery)
        chain({ data: assignmentsRows, error: null }), // allocation domain: all links for these packages (#896/#908)
        chain({ data: titleRows, error: null }), // package titles
        chain({ data: { id: "pkg_struct", status: "in_progress" }, error: null }), // requirePackage(pkg_struct)
        chain({ data: { id: "pkg_mep", status: "in_progress" }, error: null }), // requirePackage(pkg_mep)
      ],
      [
        { data: estimateSnapshot({ currentCents: 250001, approvedChangeOrderCents: null }), error: null },
        { data: estimateSnapshot({ currentCents: 100000, approvedChangeOrderCents: 50000 }), error: null },
      ],
    );

    const response = await getProjectCostReadThrough(db, { ownerId: OWNER, blocks: BLOCKS, wbsNodes: WBS_NODES });
    expect(response.ok).toBe(true);
    expect(response.notApplied).toBe(false);

    const expectedTotal = 250001 /* pkg_struct */ + 150000 /* pkg_mep */;
    expect(response.result.projectTotalCents).toBe(expectedTotal);
    // Every activity's cost sums to the same total -- no drift introduced by the per-package split.
    const activitySum = response.result.byActivity.reduce((sum, row) => sum + row.costCents, 0);
    expect(activitySum).toBe(expectedTotal);

    // pkg_struct's odd total (250001) split across its 2 blocks -- exact, one gets the extra cent.
    const structShares = response.result.byActivity
      .filter((row) => row.workPackageId === "pkg_struct").map((row) => row.costCents).sort();
    expect(structShares).toEqual([125000, 125001]);
    expect(response.result.byActivity.find((row) => row.blockId === "blk_3").costCents).toBe(150000);

    // WBS rollup: Structural holds both structural blocks' full split, MEP holds its one block, root holds both.
    const byNode = Object.fromEntries(response.result.byWbsNode.map((row) => [row.wbsNodeId, row.costCents]));
    expect(byNode.wbs_structural).toBe(250001);
    expect(byNode.wbs_mep).toBe(150000);
    expect(byNode.wbs_root).toBe(expectedTotal);

    // Plain-words labels, not raw ids, for the UI.
    expect(response.result.byActivity.find((row) => row.blockId === "blk_1").workPackageTitle).toBe("Structural Package");

    expect(response.result.incomplete).toBe(false);
  });

  it("reports notApplied before the migration, with no rollup error", async () => {
    const db = mockDb([chain({ data: null, error: { code: "42P01", message: "relation does not exist" } })], []);
    const response = await getProjectCostReadThrough(db, { ownerId: OWNER, blocks: BLOCKS, wbsNodes: WBS_NODES });
    expect(response.ok).toBe(true);
    expect(response.notApplied).toBe(true);
    expect(response.result.projectTotalCents).toBe(0);
  });

  it("flags incomplete, never a fabricated total, when a linked package has no control estimate yet", async () => {
    const db = mockDb(
      [
        chain({ data: [{ id: "a1", block_id: "blk_1", work_package_id: "pkg_struct", created_at: "t0", updated_at: "t0" }], error: null }),
        chain({ data: [{ id: "a1", block_id: "blk_1", work_package_id: "pkg_struct", created_at: "t0", updated_at: "t0" }], error: null }), // allocation domain (#896/#908)
        chain({ data: [{ id: "pkg_struct", title: "Structural Package" }], error: null }),
        chain({ data: { id: "pkg_struct", status: "draft" }, error: null }),
      ],
      [{ data: estimateSnapshot({ currentCents: null, approvedChangeOrderCents: null }), error: null }],
    );
    const response = await getProjectCostReadThrough(db, { ownerId: OWNER, blocks: BLOCKS, wbsNodes: WBS_NODES });
    expect(response.result.incomplete).toBe(true);
    expect(response.result.projectTotalCents).toBe(0);
  });

  it("returns an empty rollup with no DB calls when the project has no blocks", async () => {
    const db = mockDb([], []);
    const response = await getProjectCostReadThrough(db, { ownerId: OWNER, blocks: [], wbsNodes: [] });
    expect(response.result.projectTotalCents).toBe(0);
    expect(db.from).not.toHaveBeenCalled();
  });
});

describe("listAssignablePackages", () => {
  it("lists plain-words package titles for the picker", async () => {
    const db = mockDb([chain({ data: [{ id: "pkg_1", code: "WP-0001", title: "Foundation Package" }], error: null })], []);
    const result = await listAssignablePackages(db, { ownerId: OWNER });
    expect(result.packages).toEqual([{ id: "pkg_1", code: "WP-0001", title: "Foundation Package" }]);
  });
});

describe("assignBlockToPackage", () => {
  it("links a block to a package — one upsert, no cost write", async () => {
    const db = mockDb([
      chain({ data: { id: "blk_1" }, error: null }), // block lookup
      chain({ data: { id: "pkg_struct" }, error: null }), // package lookup
      chain({ data: { id: "schedwpa_blk_1", block_id: "blk_1", work_package_id: "pkg_struct", created_at: "t0", updated_at: "t1" }, error: null }), // upsert
    ]);
    const result = await assignBlockToPackage(db, { ownerId: OWNER, blockId: "blk_1", workPackageId: "pkg_struct" });
    expect(result.ok).toBe(true);
    expect(result.assignment.workPackageId).toBe("pkg_struct");
  });

  it("404s when the block does not belong to the owner", async () => {
    const db = mockDb([chain({ data: null, error: null })]);
    const result = await assignBlockToPackage(db, { ownerId: OWNER, blockId: "blk_missing", workPackageId: "pkg_struct" });
    expect(result).toEqual({ ok: false, httpStatus: 404, error: "Activity not found." });
  });

  it("404s when the package does not belong to the owner", async () => {
    const db = mockDb([chain({ data: { id: "blk_1" }, error: null }), chain({ data: null, error: null })]);
    const result = await assignBlockToPackage(db, { ownerId: OWNER, blockId: "blk_1", workPackageId: "pkg_missing" });
    expect(result).toEqual({ ok: false, httpStatus: 404, error: "Work package not found." });
  });

  it("503s before the migration is applied", async () => {
    const db = mockDb([
      chain({ data: { id: "blk_1" }, error: null }),
      chain({ data: { id: "pkg_struct" }, error: null }),
      chain({ data: null, error: { code: "42P01", message: "relation does not exist" } }),
    ]);
    const result = await assignBlockToPackage(db, { ownerId: OWNER, blockId: "blk_1", workPackageId: "pkg_struct" });
    expect(result.httpStatus).toBe(503);
  });
});

describe("unassignBlock", () => {
  it("unlinks a block", async () => {
    const db = mockDb([chain({ data: null, error: null })]);
    const result = await unassignBlock(db, { ownerId: OWNER, blockId: "blk_1" });
    expect(result).toEqual({ ok: true });
  });

  it("503s before the migration is applied", async () => {
    const db = mockDb([chain({ data: null, error: { code: "42P01", message: "relation does not exist" } })]);
    const result = await unassignBlock(db, { ownerId: OWNER, blockId: "blk_1" });
    expect(result.httpStatus).toBe(503);
  });
});

describe("cross-project package allocation (#896 fix-forward)", () => {
  // Real filtering fake: eq/in actually filter the seeded rows, so the two
  // getProjectCostReadThrough calls below see exactly what production queries
  // would return for each project. Package total comes from the REAL
  // getChangeOrderSummary over the rpc snapshot ($100.01 control estimate).
  // It also models the capped PostgREST response behind #908: no response ever
  // carries more than SERVER_ROW_CAP rows, range() windows are honored, and
  // count:"exact" reports the full filtered total before windowing/capping.
  const SERVER_ROW_CAP = 1000;
  function filteringDb({ assignments, packages, snapshotCents, ignoreRange = false, onAssignmentsQuery = null }) {
    const tables = {
      schedule_work_package_assignments: assignments,
      forge_work_packages: packages,
    };
    let assignmentsQueries = 0;
    return {
      from(table) {
        let rows = (tables[table] ?? []).map((row) => ({ ...row }));
        let wantCount = false;
        let window = null;
        const node = {
          select: (_cols, opts) => { wantCount = opts?.count === "exact"; return node; },
          order: (col, opts) => {
            const dir = opts?.ascending === false ? -1 : 1;
            rows = [...rows].sort((a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * dir);
            return node;
          },
          range: (from, to) => { if (!ignoreRange) window = [from, to]; return node; },
          eq: (col, val) => { rows = rows.filter((r) => r[col] === val); return node; },
          in: (col, vals) => { rows = rows.filter((r) => vals.includes(r[col])); return node; },
          maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
          single: async () => ({ data: rows[0] ?? null, error: null }),
          then: (resolve) => {
            const total = rows.length;
            let page = window ? rows.slice(window[0], window[1] + 1) : rows;
            page = page.slice(0, SERVER_ROW_CAP);
            const result = { data: page, error: null, ...(wantCount ? { count: total } : {}) };
            if (table === "schedule_work_package_assignments") {
              assignmentsQueries += 1;
              onAssignmentsQuery?.(assignmentsQueries);
            }
            return resolve(result);
          },
        };
        return node;
      },
      rpc: async () => ({
        data: estimateSnapshot({ currentCents: snapshotCents, approvedChangeOrderCents: null }),
        error: null,
      }),
    };
  }

  const SHARED_ASSIGNMENTS = [
    { id: "a_a", owner_id: OWNER, block_id: "blk_a1", work_package_id: "pkg_shared", created_at: "t0", updated_at: "t0" },
    { id: "a_b", owner_id: OWNER, block_id: "blk_b1", work_package_id: "pkg_shared", created_at: "t0", updated_at: "t0" },
    // Same package, different owner: must never enter this owner's allocation domain.
    { id: "a_x", owner_id: "owner_2", block_id: "blk_x1", work_package_id: "pkg_shared", created_at: "t0", updated_at: "t0" },
  ];
  const SHARED_PACKAGES = [{ id: "pkg_shared", owner_id: OWNER, title: "Shared Package", status: "in_progress" }];
  const projectBlocks = (id) => [{
    id, task_code: "A1000", label: `Activity ${id}`, wbs_node_id: null,
    start_date: "2026-03-01", duration_days: 10,
  }];

  it("one $100.01 package linked in two schedules totals $100.01 across both, never $100.01 each", async () => {
    const db = filteringDb({ assignments: SHARED_ASSIGNMENTS, packages: SHARED_PACKAGES, snapshotCents: 10001 });
    const projectA = await getProjectCostReadThrough(db, { ownerId: OWNER, blocks: projectBlocks("blk_a1"), wbsNodes: [] });
    const projectB = await getProjectCostReadThrough(db, { ownerId: OWNER, blocks: projectBlocks("blk_b1"), wbsNodes: [] });

    // Exact split, deterministic from either side: blk_a1 sorts first, gets the odd cent.
    expect(projectA.result.projectTotalCents).toBe(5001);
    expect(projectB.result.projectTotalCents).toBe(5000);
    expect(projectA.result.projectTotalCents + projectB.result.projectTotalCents).toBe(10001);

    // The split is explicit, not silent: each side names the package total,
    // the allocation domain size, and the cents allocated outside this project.
    for (const [project, ownCents, outsideCents] of [[projectA, 5001, 5000], [projectB, 5000, 5001]]) {
      const allocation = project.result.packageAllocations.find((row) => row.workPackageId === "pkg_shared");
      expect(allocation.packageTotalCents).toBe(10001);
      expect(allocation.linkedBlockCount).toBe(2);
      expect(allocation.thisProjectCents).toBe(ownCents);
      expect(allocation.outsideProjectCents).toBe(outsideCents);
      const activity = project.result.byActivity[0];
      expect(activity.packageTotalCents).toBe(10001);
      expect(activity.packageLinkedBlockCount).toBe(2);
    }
  });

  it("known linked cost with no start date lands in an explicit unphased bucket, distinct from unavailable", async () => {
    const db = filteringDb({
      assignments: [SHARED_ASSIGNMENTS[0]],
      packages: SHARED_PACKAGES,
      snapshotCents: 10001,
    });
    const undated = [{ ...projectBlocks("blk_a1")[0], start_date: null }];
    const project = await getProjectCostReadThrough(db, { ownerId: OWNER, blocks: undated, wbsNodes: [] });
    expect(project.result.projectTotalCents).toBe(10001);
    expect(project.result.monthlyCurve).toEqual([]);
    expect(project.result.unphasedCents).toBe(10001);
    expect(project.result.incomplete).toBe(false);
  });

  // #908: the allocation denominator must be complete past the PostgREST row
  // cap. 1,001 owner links share one package (1 in this project, 1,000 in
  // other schedules) plus cross-owner links to the same package that must
  // never enter the split. $1,001.00 / 1,001 links = exactly 100 cents each;
  // a silently capped 1,000-row denominator would hand this project 101.
  it("paginates past the 1,000-row cap: 1,001 cross-project links split exactly, cross-owner excluded", async () => {
    const assignments = [
      { id: "a_0000", owner_id: OWNER, block_id: "blk_a0000", work_package_id: "pkg_shared", created_at: "t0", updated_at: "t0" },
      ...Array.from({ length: 1000 }, (_, i) => ({
        id: `a_${String(i + 1).padStart(4, "0")}`, owner_id: OWNER,
        block_id: `blk_b${String(i).padStart(4, "0")}`, work_package_id: "pkg_shared",
        created_at: "t0", updated_at: "t0",
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `a_x${i}`, owner_id: "owner_2", block_id: `blk_x${i}`,
        work_package_id: "pkg_shared", created_at: "t0", updated_at: "t0",
      })),
    ];
    const db = filteringDb({ assignments, packages: SHARED_PACKAGES, snapshotCents: 100100 });
    const project = await getProjectCostReadThrough(db, {
      ownerId: OWNER, blocks: projectBlocks("blk_a0000"), wbsNodes: [],
    });
    expect(project.result.projectTotalCents).toBe(100);
    const allocation = project.result.packageAllocations.find((row) => row.workPackageId === "pkg_shared");
    expect(allocation.linkedBlockCount).toBe(1001);
    expect(allocation.thisProjectCents).toBe(100);
    expect(allocation.outsideProjectCents).toBe(100000);
    expect(project.result.incomplete).toBe(false);
  });

  // #908 explicit incomplete failure: if the server cannot prove the read is
  // complete (here range() is ignored, so page 2 repeats page 1 while the
  // exact count says 1,001), the service must throw, never compute a total
  // from a truncated denominator.
  it("throws an explicit incomplete-read error instead of overallocating when pages cannot prove completeness", async () => {
    const assignments = Array.from({ length: 1001 }, (_, i) => ({
      id: `a_${String(i).padStart(4, "0")}`, owner_id: OWNER,
      block_id: i === 0 ? "blk_a0000" : `blk_b${String(i).padStart(4, "0")}`,
      work_package_id: "pkg_shared", created_at: "t0", updated_at: "t0",
    }));
    const db = filteringDb({
      assignments, packages: SHARED_PACKAGES, snapshotCents: 100100, ignoreRange: true,
    });
    await expect(getProjectCostReadThrough(db, {
      ownerId: OWNER, blocks: projectBlocks("blk_a0000"), wbsNodes: [],
    })).rejects.toMatchObject({ code: "COST_READTHROUGH_INCOMPLETE" });
  });

  // #908 concurrent mismatch: the project link is reassigned to another
  // package between the discovery read and the owner-wide allocation read.
  // Numerator and denominator no longer describe the same observation, so
  // the service must fail explicitly rather than split mismatched reads.
  it("throws an explicit incomplete-read error when a link changes between the two reads", async () => {
    const assignments = [
      { id: "a_a", owner_id: OWNER, block_id: "blk_a1", work_package_id: "pkg_shared", created_at: "t0", updated_at: "t0" },
      { id: "a_b", owner_id: OWNER, block_id: "blk_b1", work_package_id: "pkg_shared", created_at: "t0", updated_at: "t0" },
    ];
    const db = filteringDb({
      assignments, packages: SHARED_PACKAGES, snapshotCents: 10001,
      onAssignmentsQuery: (n) => {
        // Query 1 is the project discovery read; mutate before the
        // owner-wide allocation read observes the table.
        if (n === 1) assignments[0].work_package_id = "pkg_other";
      },
    });
    await expect(getProjectCostReadThrough(db, {
      ownerId: OWNER, blocks: projectBlocks("blk_a1"), wbsNodes: [],
    })).rejects.toMatchObject({ code: "COST_READTHROUGH_INCOMPLETE" });
  });
});
