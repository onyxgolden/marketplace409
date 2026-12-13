import { describe, expect, it, vi } from "vitest";
import { SCOPE_KINDS } from "./projectScope.js";
import {
  createWorkPackage, updateWorkPackage, transitionWorkPackage,
  getWorkPackageDetail, listWorkPackages, listPackagePropertyOptions,
  getWorkPackageDeletionEligibility, deleteWorkPackage, getWorkPackageDeletionStatus,
  recordGateAttestation,
  freezeScopeBaseline, proposeScopeChange, decideScopeChange,
  createAsset, createAssetComponent, createLocation, recordInspectionObservation,
} from "./workPackages.js";

// Supabase-shaped chain mock. Each .from() call returns the next queued
// chain; rpc() is stubbed per-test.
function mockDb(chains = [], rpcImpl = null) {
  const queue = [...chains];
  const db = {
    from: vi.fn(() => {
      if (queue.length === 0) throw new Error("mockDb: from() called more times than chains queued");
      return queue.shift();
    }),
    rpc: vi.fn(rpcImpl || (async () => ({ data: 7, error: null }))),
  };
  return db;
}

function chain(result = { data: null, error: null }) {
  const node = {
    select: vi.fn(() => node), eq: vi.fn(() => node), neq: vi.fn(() => node), in: vi.fn(() => node),
    order: vi.fn(() => node), limit: vi.fn(() => node),
    insert: vi.fn(() => node), update: vi.fn(() => node),
    single: vi.fn(async () => result), maybeSingle: vi.fn(async () => result),
    then: (resolve) => resolve(result),
  };
  return node;
}

const PKG = { id: "forge_wp_1", owner_id: "owner_1", code: "WP-0007", title: "Turnover",
  package_type: "rental_turn", priority: "normal", status: "draft", version: 3,
  planned_start: "2026-11-01", planned_finish: "2026-11-10",
  responsible_party: { domain: "vendor", type: "contractor", id: "c1", display_name: "Acme" },
  description: "Full turnover scope.", scope_baseline_id: null,
  progress_basis: null, percent_complete: null };

describe("createWorkPackage", () => {
  it("assigns the next per-owner code and starts in draft", async () => {
    const insertChain = chain({ data: { ...PKG, id: "forge_wp_new", code: "WP-0007" }, error: null });
    const db = mockDb([insertChain]);
    const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "Turnover", package_type: "rental_turn" } });
    expect(result.ok).toBe(true);
    expect(db.rpc).toHaveBeenCalledWith("forge_work_next_package_number", { p_owner_id: "owner_1" });
    expect(insertChain.insert).toHaveBeenCalledWith(expect.objectContaining({
      code: "WP-0007", status: "draft", created_by: "user_9",
    }));
  });
  it("rejects invalid input without touching the sequence", async () => {
    const db = mockDb([]);
    const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: " ", package_type: "rental_turn" } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(400);
    expect(db.rpc).not.toHaveBeenCalled();
  });
});

describe("createWorkPackage mode selector", () => {
  it("defaults mode to industrial and writes it on the insert row", async () => {
    const insertChain = chain({ data: { ...PKG, package_type: "engineering", mode: "industrial" }, error: null });
    const db = mockDb([insertChain]);
    const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "Spool fab", package_type: "engineering" } });
    expect(result.ok).toBe(true);
    expect(insertChain.insert).toHaveBeenCalledWith(expect.objectContaining({ mode: "industrial" }));
  });
  it("infers commercial from a commercial-exclusive package_type when mode is not sent — no regression for older callers", async () => {
    const insertChain = chain({ data: { ...PKG, package_type: "rental_turn", mode: "commercial" }, error: null });
    const db = mockDb([insertChain]);
    const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "Turnover", package_type: "rental_turn" } });
    expect(result.ok).toBe(true);
    expect(insertChain.insert).toHaveBeenCalledWith(expect.objectContaining({ mode: "commercial" }));
  });
  it("accepts an explicit mode with a matching package_type", async () => {
    const insertChain = chain({ data: { ...PKG, package_type: "capital_project", mode: "industrial" }, error: null });
    const db = mockDb([insertChain]);
    const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "Turnaround", package_type: "capital_project", mode: "industrial" } });
    expect(result.ok).toBe(true);
    expect(insertChain.insert).toHaveBeenCalledWith(expect.objectContaining({ mode: "industrial", package_type: "capital_project" }));
  });
  it("rejects a package_type outside the explicit mode's subset, naming the mode, before touching the sequence", async () => {
    const db = mockDb([]);
    const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "Spool fab", package_type: "engineering", mode: "commercial" } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(400);
    expect(result.error).toMatch(/not a commercial package type/);
    expect(result.error).toMatch(/remodel/); // names the valid subset
    expect(db.rpc).not.toHaveBeenCalled();
  });
  it("rejects a commercial-only package_type explicitly paired with industrial mode", async () => {
    const db = mockDb([]);
    const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "Turnover", package_type: "remodel", mode: "industrial" } });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not an industrial package type/);
  });
  it("'other' is valid in either explicit mode", async () => {
    for (const mode of ["industrial", "commercial"]) {
      const insertChain = chain({ data: { ...PKG, package_type: "other", mode }, error: null });
      const db = mockDb([insertChain]);
      const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
        input: { title: "Misc", package_type: "other", mode } });
      expect(result.ok).toBe(true);
    }
  });
});

// --- Residential Slice 2: package <-> property association ----------------
// rental_units rows for owner_1: one canonical slug, one alias of Decker
// stored raw, one unrelated house, one inactive unit (options exclude it).
const UNITS = [
  { id: "unit_1", property_id: "1900-w-decker", label: "1900 W. Decker", status: "active" },
  { id: "unit_2", property_id: "1900-west-decker", label: "1900 West Decker", status: "active" },
  { id: "unit_3", property_id: "4800-kent-ave", label: "4800 Kent Ave", status: "active" },
  { id: "unit_4", property_id: "old-house", label: "Old House", status: "inactive" },
];

describe("package property association (Slice 2)", () => {
  it("persists the canonical property on create, project_id untouched", async () => {
    const insertChain = chain({ data: { ...PKG, property_id: "4800-kent-ave", project_id: "PROJ-9" }, error: null });
    const db = mockDb([chain({ data: UNITS, error: null }), insertChain]);
    const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "Renovation", project_id: "PROJ-9", property_id: "4800-kent-ave" } });
    expect(result.ok).toBe(true);
    expect(insertChain.insert).toHaveBeenCalledWith(expect.objectContaining({
      property_id: "4800-kent-ave", project_id: "PROJ-9",
    }));
    // The units lookup is owner-scoped.
    expect(db.from).toHaveBeenCalledWith("rental_units");
  });

  it("normalizes an alias submission to the canonical slug at write", async () => {
    const insertChain = chain({ data: { ...PKG, property_id: "1900-w-decker" }, error: null });
    const db = mockDb([chain({ data: UNITS, error: null }), insertChain]);
    const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "Turnover", property_id: "1900-west-decker" } });
    expect(result.ok).toBe(true);
    expect(insertChain.insert).toHaveBeenCalledWith(expect.objectContaining({
      property_id: "1900-w-decker",
    }));
  });

  it("rejects an unknown property without consuming a package code", async () => {
    const db = mockDb([chain({ data: UNITS, error: null })]);
    const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "Turnover", property_id: "no-such-house" } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(404);
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it("rejects a cross-owner property with the same 404 (no existence leakage)", async () => {
    // owner_1's units query returns nothing for another owner's house.
    const db = mockDb([chain({ data: [], error: null })]);
    const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "Turnover", property_id: "4800-kent-ave" } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(404);
    expect(result.error).toBe("Property not found.");
  });

  it("rejects a unit id offered as a property", async () => {
    const db = mockDb([chain({ data: UNITS, error: null })]);
    const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "Turnover", property_id: "unit_1" } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(400);
    expect(result.error).toMatch(/not a single unit/);
  });

  it("creates unassigned without querying rental_units", async () => {
    const insertChain = chain({ data: { ...PKG, property_id: null }, error: null });
    const db = mockDb([insertChain]);
    const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "Turnover" } });
    expect(result.ok).toBe(true);
    expect(db.from).toHaveBeenCalledTimes(1);
    expect(db.from).toHaveBeenCalledWith("forge_work_packages");
    expect(insertChain.insert).toHaveBeenCalledWith(expect.objectContaining({ property_id: null }));
  });

  it("reassigns property A to B on edit", async () => {
    const getChain = chain({ data: { ...PKG, property_id: "1900-w-decker" }, error: null });
    const updateChain = chain({ data: { ...PKG, property_id: "4800-kent-ave" }, error: null });
    const db = mockDb([getChain, chain({ data: UNITS, error: null }), updateChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { property_id: "4800-kent-ave" } });
    expect(result.ok).toBe(true);
    expect(updateChain.update).toHaveBeenCalledWith(expect.objectContaining({
      property_id: "4800-kent-ave",
    }));
  });

  it("clears the property with an explicit null", async () => {
    const getChain = chain({ data: { ...PKG, property_id: "4800-kent-ave" }, error: null });
    const updateChain = chain({ data: { ...PKG, property_id: null }, error: null });
    const db = mockDb([getChain, updateChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { property_id: null } });
    expect(result.ok).toBe(true);
    expect(updateChain.update).toHaveBeenCalledWith(expect.objectContaining({
      property_id: null,
    }));
  });

  it("leaves the association unchanged when the field is absent", async () => {
    const getChain = chain({ data: { ...PKG, property_id: "4800-kent-ave" }, error: null });
    const updateChain = chain({ data: { ...PKG, title: "Renamed", property_id: "4800-kent-ave" }, error: null });
    const db = mockDb([getChain, updateChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { title: "Renamed" } });
    expect(result.ok).toBe(true);
    const patchArg = updateChain.update.mock.calls[0][0];
    expect(patchArg).not.toHaveProperty("property_id");
  });

  it("rejects property edits on terminal packages (before any resolution query)", async () => {
    const db = mockDb([chain({ data: { ...PKG, status: "cancelled" }, error: null })]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { property_id: "4800-kent-ave" } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(409);
  });

  it("normalizes an alias reassignment to the canonical slug", async () => {
    const getChain = chain({ data: { ...PKG, property_id: null }, error: null });
    const updateChain = chain({ data: { ...PKG, property_id: "1900-w-decker" }, error: null });
    const db = mockDb([getChain, chain({ data: UNITS, error: null }), updateChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { property_id: "1900-west-decker" } });
    expect(result.ok).toBe(true);
    expect(updateChain.update).toHaveBeenCalledWith(expect.objectContaining({
      property_id: "1900-w-decker",
    }));
  });
});

describe("updateWorkPackage mode selector", () => {
  it("switches mode alone when the stored package_type is valid in the new mode ('other')", async () => {
    const getChain = chain({ data: { ...PKG, package_type: "other", mode: "industrial" }, error: null });
    const updateChain = chain({ data: { ...PKG, package_type: "other", mode: "commercial" }, error: null });
    const db = mockDb([getChain, updateChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { mode: "commercial" } });
    expect(result.ok).toBe(true);
    expect(updateChain.update).toHaveBeenCalledWith(expect.objectContaining({ mode: "commercial" }));
  });
  it("rejects a mode switch that would leave the stored package_type invalid for the new mode — merged candidate, patch alone would look fine", async () => {
    // The patch itself is just { mode: "commercial" } — the rejection
    // only shows up once merged against the package's STORED
    // package_type ("engineering", industrial-only), same discipline as
    // the earned/planned merged-candidate checks elsewhere in this file.
    const getChain = chain({ data: { ...PKG, package_type: "engineering", mode: "industrial" }, error: null });
    const db = mockDb([getChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { mode: "commercial" } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(400);
    expect(result.error).toMatch(/not a commercial package type/);
  });
  it("accepts mode and package_type changed together to a compatible pair", async () => {
    const getChain = chain({ data: { ...PKG, package_type: "engineering", mode: "industrial" }, error: null });
    const updateChain = chain({ data: { ...PKG, package_type: "remodel", mode: "commercial" }, error: null });
    const db = mockDb([getChain, updateChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { mode: "commercial", package_type: "remodel" } });
    expect(result.ok).toBe(true);
  });
  it("leaves mode unchanged on the stored row when the patch never mentions it", async () => {
    const getChain = chain({ data: { ...PKG, package_type: "rental_turn", mode: "commercial" }, error: null });
    const updateChain = chain({ data: { ...PKG, title: "Renamed", package_type: "rental_turn", mode: "commercial" }, error: null });
    const db = mockDb([getChain, updateChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { title: "Renamed" } });
    expect(result.ok).toBe(true);
    const patchArg = updateChain.update.mock.calls[0][0];
    expect(patchArg).not.toHaveProperty("mode");
  });
  it("infers the stored row's mode from package_type when the row predates the mode column (test fixture / pre-apply), so an unrelated edit on a rental_turn package is not wrongly refused", async () => {
    // PKG itself has package_type "rental_turn" and no mode field at all.
    const getChain = chain({ data: PKG, error: null });
    const updateChain = chain({ data: { ...PKG, title: "Renamed" }, error: null });
    const db = mockDb([getChain, updateChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { title: "Renamed" } });
    expect(result.ok).toBe(true);
  });
});

describe("listPackagePropertyOptions (Slice 2)", () => {
  it("returns one option per canonical house, aliases deduped, inactive excluded", async () => {
    const db = mockDb([chain({ data: UNITS, error: null })]);
    const result = await listPackagePropertyOptions(db, { ownerId: "owner_1" });
    expect(result.ok).toBe(true);
    expect(result.properties).toEqual([
      { slug: "1900-w-decker", label: "1900 W. Decker" },
      { slug: "4800-kent-ave", label: "4800 Kent Ave" },
    ]);
  });

  it("returns no options when the owner has no properties", async () => {
    const db = mockDb([chain({ data: [], error: null })]);
    const result = await listPackagePropertyOptions(db, { ownerId: "owner_1" });
    expect(result.properties).toEqual([]);
  });
});

describe("updateWorkPackage", () => {
  it("edits allowed fields and re-derives percent_complete", async () => {
    const getChain = chain({ data: { ...PKG, progress_basis: "quantity", planned_qty: 10,
      planned_unit: "each", earned_qty: 0 }, error: null });
    const updateChain = chain({ data: { ...PKG, earned_qty: 5, percent_complete: 50 }, error: null });
    const db = mockDb([getChain, updateChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { earned_qty: 5 } });
    expect(result.ok).toBe(true);
    expect(updateChain.update).toHaveBeenCalledWith(expect.objectContaining({
      earned_qty: 5, percent_complete: 50,
    }));
  });
  it("refuses edits on terminal packages", async () => {
    const db = mockDb([chain({ data: { ...PKG, status: "verified_closed" }, error: null })]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { title: "New" } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(409);
  });
  it("returns 404 for unknown packages", async () => {
    const db = mockDb([chain({ data: null, error: null })]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "nope", patch: { title: "New" } });
    expect(result.httpStatus).toBe(404);
  });
  it("rejects earned_qty overruns against the stored planned_qty", async () => {
    const db = mockDb([chain({ data: { ...PKG, progress_basis: "quantity",
      planned_qty: 10, planned_unit: "each", earned_qty: 0 }, error: null })]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { earned_qty: 20 } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(400);
    expect(result.error).toMatch(/earned_qty/);
  });
  it("rejects lowering planned_qty below the stored earned_qty", async () => {
    const db = mockDb([chain({ data: { ...PKG, progress_basis: "quantity",
      planned_qty: 10, planned_unit: "each", earned_qty: 8 }, error: null })]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { planned_qty: 5 } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(400);
  });
  it("returns 409 when the package moved under the edit", async () => {
    const db = mockDb([
      chain({ data: { ...PKG, progress_basis: "quantity", planned_qty: 10,
        planned_unit: "each", earned_qty: 0, updated_at: "2026-10-02T21:00:00.000Z" }, error: null }),
      chain({ data: null, error: null }),
    ]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { earned_qty: 5 } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(409);
  });
});

// --- D6: empty-date edit failure -----------------------------------------
// Live shape: the detail form initializes planned_finish to "" on a
// dateless package and the raw value reached a Postgres `date` column
// (SQLSTATE 22007), so reassignment/clearing/restoring all failed. The
// "" must normalize to null before merge/validation; malformed dates are
// a 400, never a database 500.
const DATELESS_PKG = { ...PKG, planned_start: null, planned_finish: null,
  property_id: "1214-wagner" };
const PAULA_UNITS = [
  { id: "unit_a", property_id: "1214-wagner", label: "1214 Wagner", status: "active" },
  { id: "unit_b", property_id: "308-paula", label: "308 Paula", status: "active" },
];

describe("planning-process hooks (F1: create binds the template via trigger; F5: complexity changes go through the combined RPC in one transaction)", () => {
  it("create stores the requested complexity and does NOT call the checklist RPC (the trigger creates the rows)", async () => {
    const insertChain = chain({ data: { ...PKG, id: "forge_wp_new", code: "WP-0007" }, error: null });
    const db = mockDb([insertChain]);
    const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "Turnover", package_type: "rental_turn", planning_complexity: "mid" } });
    expect(result.ok).toBe(true);
    expect(insertChain.insert).toHaveBeenCalledWith(expect.objectContaining({ planning_complexity: "mid" }));
    // The only RPC on create is the package-number sequence — the
    // checklist rows are created atomically by the migration's
    // trigger, never by a best-effort call from here.
    expect(db.rpc.mock.calls.map((c) => c[0])).not.toContain("forge_work_planning_process_checklist");
  });

  it("create defaults complexity to standard when the caller sends none", async () => {
    const insertChain = chain({ data: { ...PKG, id: "forge_wp_new", code: "WP-0007" }, error: null });
    const db = mockDb([insertChain]);
    const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "Turnover", package_type: "rental_turn" } });
    expect(result.ok).toBe(true);
    expect(insertChain.insert).toHaveBeenCalledWith(expect.objectContaining({ planning_complexity: "standard" }));
  });

  it("a complexity change with other fields goes through ONE combined RPC call (F5 fix round 2), not a complexity RPC plus a generic update", async () => {
    const getChain = chain({ data: { ...PKG, planning_complexity: "standard" }, error: null });
    const rpcPkg = { ...PKG, planning_complexity: "mid", title: "Turnaround — north rack",
      version: 4, updated_at: "2026-11-12T00:00:00Z" };
    const db = mockDb([getChain], async () => ({ data: rpcPkg, error: null }));
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { planning_complexity: "mid", title: "Turnaround — north rack" } });
    expect(result.ok).toBe(true);
    expect(result.package).toEqual(rpcPkg);
    expect(db.rpc).toHaveBeenCalledTimes(1);
    expect(db.rpc).toHaveBeenCalledWith("forge_work_planning_process_update_package", {
      p_owner_id: "owner_1", p_package_id: "forge_wp_1",
      p_expected_version: 3, p_request_id: expect.any(String),
      p_complexity: "mid",
      p_updates: expect.objectContaining({ title: "Turnaround — north rack" }),
    });
    // The combined payload never carries planning_complexity itself.
    expect(db.rpc.mock.calls[0][1].p_updates).not.toHaveProperty("planning_complexity");
    // No separate complexity RPC, no generic UPDATE, no client-side
    // revisions insert: the combined RPC is the only write.
    expect(db.rpc.mock.calls.map((c) => c[0])).not.toContain("forge_work_planning_process_set_complexity");
    expect(db.from).toHaveBeenCalledTimes(1); // only getPackage
    expect(db.from).not.toHaveBeenCalledWith("forge_work_planning_process_revisions");
  });

  it("a verifier change with a complexity change goes through ONE combined RPC call — no second verifier RPC (fix round 3, P1-1)", async () => {
    const getChain = chain({ data: { ...PKG, planning_complexity: "standard", designated_verifier: null }, error: null });
    const rpcPkg = { ...PKG, planning_complexity: "mid", designated_verifier: "user_9",
      title: "Turnaround — north rack", version: 4, updated_at: "2026-11-12T00:00:00Z" };
    const db = mockDb([getChain], async () => ({ data: rpcPkg, error: null }));
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "owner_1",
      packageId: "forge_wp_1", patch: { planning_complexity: "mid", designated_verifier: "user_9", title: "Turnaround — north rack" } });
    expect(result.ok).toBe(true);
    expect(result.package).toEqual(rpcPkg);
    expect(db.rpc).toHaveBeenCalledTimes(1);
    expect(db.rpc).toHaveBeenCalledWith("forge_work_planning_process_update_package", {
      p_owner_id: "owner_1", p_package_id: "forge_wp_1",
      p_expected_version: 3, p_request_id: expect.any(String),
      p_complexity: "mid",
      p_updates: expect.objectContaining({ title: "Turnaround — north rack", designated_verifier: "user_9" }),
    });
    // The verifier NEVER travels via a second RPC after the save.
    expect(db.rpc.mock.calls.map((c) => c[0])).not.toContain("forge_work_set_designated_verifier");
    expect(db.from).toHaveBeenCalledTimes(1); // only getPackage
  });

  it("a verifier-only change routes through the combined RPC with no complexity value — never the generic update (fix round 3, P1-1)", async () => {
    const getChain = chain({ data: { ...PKG, planning_complexity: "standard", designated_verifier: null }, error: null });
    const rpcPkg = { ...PKG, designated_verifier: "user_9", version: 4, updated_at: "2026-11-12T00:00:00Z" };
    const db = mockDb([getChain], async () => ({ data: rpcPkg, error: null }));
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "owner_1",
      packageId: "forge_wp_1", patch: { designated_verifier: "user_9" } });
    expect(result.ok).toBe(true);
    expect(result.package).toEqual(rpcPkg);
    expect(db.rpc).toHaveBeenCalledTimes(1);
    expect(db.rpc).toHaveBeenCalledWith("forge_work_planning_process_update_package", expect.objectContaining({
      p_complexity: null,
      p_updates: expect.objectContaining({ designated_verifier: "user_9" }),
    }));
    expect(db.from).toHaveBeenCalledTimes(1); // only getPackage; no generic update
  });

  it("a non-owner verifier change is rejected before any write (fix round 3, P1-1)", async () => {
    const getChain = chain({ data: { ...PKG, planning_complexity: "standard" }, error: null });
    const db = mockDb([getChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { designated_verifier: "user_9" } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(403);
    expect(result.error).toMatch(/Only the workspace owner may designate a verifier/);
    expect(db.rpc).not.toHaveBeenCalled();
    expect(db.from).toHaveBeenCalledTimes(1); // only getPackage
  });

  it("a combined RPC verifier failure maps to 403 with no generic update (fix round 3, P1-1)", async () => {
    const getChain = chain({ data: { ...PKG, planning_complexity: "standard" }, error: null });
    const db = mockDb([getChain], async () => ({ data: null, error: { message: "WPP10_VERIFIER_FORBIDDEN" } }));
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "owner_1",
      packageId: "forge_wp_1", patch: { planning_complexity: "mid", designated_verifier: "user_9" } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(403);
    expect(result.error).toMatch(/designate a verifier/);
    expect(db.from).toHaveBeenCalledTimes(1); // only getPackage; no generic update
  });

  it("a combined RPC failure fails the whole save — no partial generic update (F5 fix round 2)", async () => {
    const getChain = chain({ data: { ...PKG, planning_complexity: "standard" }, error: null });
    const db = mockDb([getChain], async () => ({ data: null, error: { message: "WPP10_STALE_VERSION" } }));
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { planning_complexity: "mid", title: "Turnaround — north rack" } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(409);
    expect(db.from).toHaveBeenCalledTimes(1); // only getPackage; no generic update
  });

  it("a combined RPC source conflict maps to 409 with no generic update (F5 fix round 2)", async () => {
    const getChain = chain({ data: { ...PKG, planning_complexity: "standard" }, error: null });
    const db = mockDb([getChain], async () => ({ data: null,
      error: { code: "23505", message: 'duplicate key value violates unique constraint "uq_forge_work_packages_source"' } }));
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { planning_complexity: "mid", source_system: "sap", source_record_id: "SRC-1" } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(409);
    expect(result.error).toMatch(/already imported/);
    expect(db.from).toHaveBeenCalledTimes(1); // only getPackage; no generic update
  });

  it("an unrelated edit calls no complexity RPC and no revisions insert", async () => {
    const getChain = chain({ data: { ...PKG, planning_complexity: "standard" }, error: null });
    const updateChain = chain({ data: { ...PKG, title: "Renamed" }, error: null });
    const db = mockDb([getChain, updateChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { title: "Renamed" } });
    expect(result.ok).toBe(true);
    expect(db.rpc).not.toHaveBeenCalled();
    expect(db.from).not.toHaveBeenCalledWith("forge_work_planning_process_revisions");
  });

  it("a bad merged candidate is rejected before any write, even with a complexity change (F5 fix round 2)", async () => {
    const getChain = chain({ data: { ...PKG, progress_basis: "quantity",
      planned_qty: 10, planned_unit: "each", earned_qty: 0, planning_complexity: "standard" }, error: null });
    const db = mockDb([getChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { planning_complexity: "mid", earned_qty: 20 } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(400);
    expect(db.rpc).not.toHaveBeenCalled();
    expect(db.from).toHaveBeenCalledTimes(1); // only getPackage; no generic update
  });

  it("an unknown property is rejected before any write, even with a complexity change (F5 fix round 2)", async () => {
    const getChain = chain({ data: { ...PKG, planning_complexity: "standard" }, error: null });
    const db = mockDb([getChain, chain({ data: [], error: null })]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { planning_complexity: "mid", property_id: "no-such-house" } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(404);
    expect(result.error).toBe("Property not found.");
    expect(db.rpc).not.toHaveBeenCalled();
  });
});

describe("updateWorkPackage date normalization (D6)", () => {
  it("persists the live-shaped PATCH: planned_finish:null and the new property", async () => {
    const getChain = chain({ data: DATELESS_PKG, error: null });
    const updateChain = chain({ data: { ...DATELESS_PKG, property_id: "308-paula", planned_finish: null }, error: null });
    const db = mockDb([getChain, chain({ data: PAULA_UNITS, error: null }), updateChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { title: "Turnover", description: "",
        planned_finish: "", property_id: "308-paula" } });
    expect(result.ok).toBe(true);
    const payload = updateChain.update.mock.calls[0][0];
    expect(payload.planned_finish).toBeNull();
    expect(payload.property_id).toBe("308-paula");
    // No empty string reaches the DB adapter for a typed (date) column;
    // description stays "" verbatim — it is a text column, not a date.
    expect(payload.planned_start ?? null).not.toBe("");
    expect(payload).not.toHaveProperty("planned_start");
  });

  it("clears the property with an explicit null on a dateless package", async () => {
    const getChain = chain({ data: DATELESS_PKG, error: null });
    const updateChain = chain({ data: { ...DATELESS_PKG, property_id: null, planned_finish: null }, error: null });
    const db = mockDb([getChain, updateChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { planned_finish: "", property_id: null } });
    expect(result.ok).toBe(true);
    expect(updateChain.update).toHaveBeenCalledWith(expect.objectContaining({
      planned_finish: null, property_id: null,
    }));
  });

  it("restores the original property after a clear, dates still null", async () => {
    const getChain = chain({ data: { ...DATELESS_PKG, property_id: null }, error: null });
    const updateChain = chain({ data: { ...DATELESS_PKG, property_id: "1214-wagner", planned_finish: null }, error: null });
    const db = mockDb([getChain, chain({ data: PAULA_UNITS, error: null }), updateChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { planned_finish: "", property_id: "1214-wagner" } });
    expect(result.ok).toBe(true);
    expect(updateChain.update).toHaveBeenCalledWith(expect.objectContaining({
      planned_finish: null, property_id: "1214-wagner",
    }));
  });

  it("leaves a stored date unchanged when the field is omitted", async () => {
    const getChain = chain({ data: PKG, error: null });
    const updateChain = chain({ data: { ...PKG, title: "Renamed" }, error: null });
    const db = mockDb([getChain, updateChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { title: "Renamed" } });
    expect(result.ok).toBe(true);
    expect(updateChain.update.mock.calls[0][0]).not.toHaveProperty("planned_finish");
  });

  it("explicit '' clears a stored date; planned_start '' normalizes too", async () => {
    const getChain = chain({ data: PKG, error: null });
    const updateChain = chain({ data: { ...PKG, planned_finish: null }, error: null });
    const db = mockDb([getChain, updateChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { planned_start: "", planned_finish: "" } });
    expect(result.ok).toBe(true);
    expect(updateChain.update).toHaveBeenCalledWith(expect.objectContaining({
      planned_start: null, planned_finish: null,
    }));
  });

  it("keeps a valid date verbatim", async () => {
    const getChain = chain({ data: DATELESS_PKG, error: null });
    const updateChain = chain({ data: { ...DATELESS_PKG, planned_start: "2026-12-01", planned_finish: "2026-12-24" }, error: null });
    const db = mockDb([getChain, updateChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { planned_start: "2026-12-01", planned_finish: "2026-12-24" } });
    expect(result.ok).toBe(true);
    expect(updateChain.update).toHaveBeenCalledWith(expect.objectContaining({
      planned_start: "2026-12-01", planned_finish: "2026-12-24",
    }));
  });

  it("rejects malformed nonempty dates with 400 and no write", async () => {
    for (const patch of [
      { planned_finish: "next Friday" },
      { planned_start: "2026-13-40" },
      { planned_finish: "2026-02-30" },
    ]) {
      const db = mockDb([chain({ data: DATELESS_PKG, error: null })]);
      const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
        packageId: "forge_wp_1", patch });
      expect(result.ok).toBe(false);
      expect(result.httpStatus).toBe(400);
      expect(result.error).toMatch(/YYYY-MM-DD/);
      expect(db.from).toHaveBeenCalledTimes(1);
    }
  });

  it("still rejects planned_finish before planned_start (merged candidate)", async () => {
    const db = mockDb([chain({ data: PKG, error: null })]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { planned_finish: "2026-10-31" } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(400);
    expect(result.error).toMatch(/on or after/);
    expect(db.from).toHaveBeenCalledTimes(1);
  });

  it("rejects blank numeric fields instead of writing '' to typed columns", async () => {
    const db = mockDb([chain({ data: DATELESS_PKG, error: null })]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { planned_qty: "" } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(400);
    expect(result.error).toMatch(/planned_qty must be a number/);
    expect(db.from).toHaveBeenCalledTimes(1);
  });

  it("preserves the optimistic-concurrency 409 on the live-shaped patch", async () => {
    const db = mockDb([
      chain({ data: { ...DATELESS_PKG, updated_at: "2026-10-08T20:00:00.000Z" }, error: null }),
      chain({ data: PAULA_UNITS, error: null }),
      chain({ data: null, error: null }),
    ]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { title: "Turnover", description: "",
        planned_finish: "", property_id: "308-paula" } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(409);
  });
});

describe("transitionWorkPackage", () => {
  it("applies effects and the audit row atomically via RPC", async () => {
    const getChain = chain({ data: { ...PKG, status: "ready" }, error: null });
    const rpcData = { ok: true, package: { ...PKG, status: "in_progress", actual_start: "2026-10-02" } };
    const db = mockDb([getChain], async () => ({ data: rpcData, error: null }));
    const result = await transitionWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", to: "in_progress", ctx: { userConfirmedStart: true } });
    expect(result.ok).toBe(true);
    expect(db.rpc).toHaveBeenCalledWith("forge_work_transition_package", expect.objectContaining({
      p_expected_from: "ready", p_to: "in_progress",
      p_expected_version: 3,
      p_blocked_reason: null,
    }));
    // No caller-supplied effects bag: the RPC derives all lifecycle effects
    // from the edge. No p_actor either — identity comes from auth.uid().
    const rpcArgs = db.rpc.mock.calls[0][1];
    expect(rpcArgs).not.toHaveProperty("p_actor");
    expect(rpcArgs).not.toHaveProperty("p_updates");
    // One claim — no separate update + audit insert.
    expect(db.from).toHaveBeenCalledTimes(1);
  });
  it("rejects illegal transitions with 409", async () => {
    const db = mockDb([chain({ data: PKG, error: null })]);
    const result = await transitionWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", to: "ready", ctx: {} });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(409);
  });
  it("ignores fabricated client attestedGates — readiness needs stored attestations", async () => {
    const pkg = { ...PKG, status: "readiness_review", package_type: "other", description: "Scope text." };
    const db = mockDb([
      chain({ data: pkg, error: null }),
      chain({ data: [], error: null }),
    ]);
    const result = await transitionWorkPackage(db, { ownerId: "owner_1", actor: "owner_1",
      packageId: "forge_wp_1", to: "ready", ctx: { attestedGates: ["scope", "crew", "safety"] } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(409);
    expect(db.rpc).not.toHaveBeenCalled();
  });
  it("reaches ready when every applicable gate has a stored attestation", async () => {
    const pkg = { ...PKG, status: "readiness_review", package_type: "other", description: "Scope text." };
    const attestations = [
      { gate: "scope", not_applicable: false, na_reason: null, at: "2026-10-02T10:00:00Z" },
      { gate: "crew", not_applicable: false, na_reason: null, at: "2026-10-02T10:00:00Z" },
      { gate: "safety", not_applicable: true, na_reason: "No energized work.", at: "2026-10-02T10:00:00Z" },
    ];
    const db = mockDb([
      chain({ data: pkg, error: null }),
      chain({ data: attestations, error: null }),
    ], async () => ({ data: { ok: true, package: { ...pkg, status: "ready" } }, error: null }));
    const result = await transitionWorkPackage(db, { ownerId: "owner_1", actor: "owner_1",
      packageId: "forge_wp_1", to: "ready", ctx: {} });
    expect(result.ok).toBe(true);
  });
  it("rejects forged reopen authority from an ordinary member", async () => {
    const pkg = { ...PKG, status: "verified_closed", designated_verifier: null };
    const db = mockDb([chain({ data: pkg, error: null })]);
    const result = await transitionWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", to: "in_progress",
      ctx: { reopenAuthority: true, reopenReason: "restart" } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(409);
    expect(db.rpc).not.toHaveBeenCalled();
  });
  it("allows reopen by the owner and by the designated verifier", async () => {
    for (const actor of ["owner_1", "user_9"]) {
      const pkg = { ...PKG, status: "verified_closed",
        designated_verifier: actor === "owner_1" ? null : "user_9" };
      const db = mockDb([chain({ data: pkg, error: null })],
        async () => ({ data: { ok: true, package: { ...pkg, status: "in_progress" } }, error: null }));
      const result = await transitionWorkPackage(db, { ownerId: "owner_1", actor,
        packageId: "forge_wp_1", to: "in_progress", ctx: { reopenReason: "restart" } });
      expect(result.ok).toBe(true);
    }
  });
  it("returns 409 when a concurrent transition wins the claim", async () => {
    const db = mockDb([chain({ data: { ...PKG, status: "ready" }, error: null })],
      async () => ({ data: { ok: false, error: "conflict" }, error: null }));
    const result = await transitionWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", to: "in_progress", ctx: { userConfirmedStart: true } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(409);
  });
  it("propagates an RPC failure with no partial write", async () => {
    const db = mockDb([chain({ data: { ...PKG, status: "ready" }, error: null })],
      async () => { throw new Error("audit insert failed"); });
    await expect(transitionWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", to: "in_progress", ctx: { userConfirmedStart: true } }))
      .rejects.toThrow("audit insert failed");
    expect(db.from).toHaveBeenCalledTimes(1);
  });
});

describe("completion assertion persistence (P1-1)", () => {
  it("persists the verifier's completion assertion in the audit row when required", async () => {
    const pkg = { ...PKG, status: "complete", package_type: "other", description: "Scope text." };
    let seenArgs = null;
    const db = mockDb([chain({ data: pkg, error: null })],
      async (fn, args) => {
        seenArgs = args;
        return { data: { ok: true, package: { ...pkg, status: "verified_closed" } }, error: null };
      });
    const result = await transitionWorkPackage(db, { ownerId: "owner_1", actor: "owner_1",
      packageId: "forge_wp_1", to: "verified_closed",
      ctx: { completionCriteriaMet: true, requiredEvidenceOk: true, evidenceRef: "EV-123" } });
    expect(result.ok).toBe(true);
    expect(seenArgs.p_completion_criteria_met).toBe(true);
    expect(seenArgs.p_required_evidence_ok).toBe(true);
    expect(seenArgs.p_evidence_ref).toBe("EV-123");
  });
  it("persists NULL assertion columns when the transition requires no completion check", async () => {
    let seenArgs = null;
    const db = mockDb([chain({ data: { ...PKG, status: "ready" }, error: null })],
      async (fn, args) => {
        seenArgs = args;
        return { data: { ok: true, package: { ...PKG, status: "in_progress" } }, error: null };
      });
    const result = await transitionWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", to: "in_progress", ctx: { userConfirmedStart: true } });
    expect(result.ok).toBe(true);
    expect(seenArgs.p_completion_criteria_met).toBeNull();
    expect(seenArgs.p_required_evidence_ok).toBeNull();
  });
  it("blocks verification when the completion assertion is missing", async () => {
    const pkg = { ...PKG, status: "complete", package_type: "other", description: "Scope text." };
    const db = mockDb([chain({ data: pkg, error: null })]);
    const result = await transitionWorkPackage(db, { ownerId: "owner_1", actor: "owner_1",
      packageId: "forge_wp_1", to: "verified_closed", ctx: {} });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(409);
    expect(db.rpc).not.toHaveBeenCalled();
  });
});

describe("getWorkPackageDetail", () => {
  it("loads the package with transitions, attestations, baselines, changes, observations", async () => {
    const db = mockDb([
      chain({ data: PKG, error: null }),
      chain({ data: [{ id: "t1" }], error: null }),
      chain({ data: [{ id: "a1" }], error: null }),
      chain({ data: [{ id: "b1", version: 1, supersedes_id: null }], error: null }),
      chain({ data: [], error: null }),
      chain({ data: [], error: null }),
    ]);
    const result = await getWorkPackageDetail(db, { ownerId: "owner_1", packageId: "forge_wp_1" });
    expect(result.ok).toBe(true);
    expect(result.currentBaseline.id).toBe("b1");
    expect(result.transitions).toHaveLength(1);
  });
});

describe("listWorkPackages", () => {
  // Fix round 1: the list is project-scoped — these tests pass an
  // explicit scope. The unscoped (fail-closed) behavior is covered in
  // workPackages.projectScope.test.js.
  const PROJECT_SCOPE = { kind: SCOPE_KINDS.PROJECT, projectId: "forge_prj_1" };
  it("lists with optional filters", async () => {
    const db = mockDb([chain({ data: [PKG], error: null })]);
    const result = await listWorkPackages(db, { ownerId: "owner_1", status: "draft", scope: PROJECT_SCOPE });
    expect(result.ok).toBe(true);
    expect(result.packages).toHaveLength(1);
  });
  it("selects the mode column", async () => {
    const listChain = chain({ data: [PKG], error: null });
    const db = mockDb([listChain]);
    await listWorkPackages(db, { ownerId: "owner_1", scope: PROJECT_SCOPE });
    expect(listChain.select).toHaveBeenCalledWith(expect.stringContaining("mode"));
  });
  it("filters by mode when provided, and not at all when omitted", async () => {
    const withMode = chain({ data: [PKG], error: null });
    const db1 = mockDb([withMode]);
    await listWorkPackages(db1, { ownerId: "owner_1", mode: "commercial", scope: PROJECT_SCOPE });
    expect(withMode.eq).toHaveBeenCalledWith("mode", "commercial");

    const withoutMode = chain({ data: [PKG], error: null });
    const db2 = mockDb([withoutMode]);
    await listWorkPackages(db2, { ownerId: "owner_1", scope: PROJECT_SCOPE });
    expect(withoutMode.eq).not.toHaveBeenCalledWith("mode", expect.anything());
  });
  it("filters by packageStatus at the database (Slice A)", async () => {
    const canceledChain = chain({ data: [], error: null });
    const db1 = mockDb([canceledChain]);
    await listWorkPackages(db1, { ownerId: "owner_1", packageStatus: "canceled", scope: PROJECT_SCOPE });
    expect(canceledChain.eq).toHaveBeenCalledWith("status", "cancelled");

    const activeChain = chain({ data: [], error: null });
    const db2 = mockDb([activeChain]);
    await listWorkPackages(db2, { ownerId: "owner_1", packageStatus: "active", scope: PROJECT_SCOPE });
    expect(activeChain.neq).toHaveBeenCalledWith("status", "cancelled");

    const allChain = chain({ data: [], error: null });
    const db3 = mockDb([allChain]);
    await listWorkPackages(db3, { ownerId: "owner_1", packageStatus: "all", scope: PROJECT_SCOPE });
    expect(allChain.eq).not.toHaveBeenCalledWith("status", expect.anything());
    expect(allChain.neq).not.toHaveBeenCalledWith("status", expect.anything());
  });
  it("attaches the latest cancel transition with includeCancellation, in one bounded query (Slice A)", async () => {
    const cancelledPkg = { ...PKG, id: "forge_wp_cancelled", status: "cancelled" };
    const listChain = chain({ data: [PKG, cancelledPkg], error: null });
    const cancelRows = [
      { package_id: "forge_wp_cancelled", from_status: "in_progress", actor: "owner_1", reason: "Duplicate scope", at: "2026-11-05T10:00:00Z" },
      { package_id: "forge_wp_cancelled", from_status: "draft", actor: "user_9", reason: "First cancel", at: "2026-11-01T10:00:00Z" },
    ];
    const cancelChain = chain({ data: cancelRows, error: null });
    const db = mockDb([listChain, cancelChain]);
    const result = await listWorkPackages(db, { ownerId: "owner_1", includeCancellation: true, scope: PROJECT_SCOPE });
    expect(result.ok).toBe(true);
    // One extra query, owner-scoped, cancel rows only, newest first — never N+1.
    expect(db.from).toHaveBeenCalledTimes(2);
    expect(cancelChain.select).toHaveBeenCalledWith("package_id,from_status,actor,reason,at");
    expect(cancelChain.eq).toHaveBeenCalledWith("owner_id", "owner_1");
    expect(cancelChain.eq).toHaveBeenCalledWith("to_status", "cancelled");
    // Latest row wins; the active package gets cancellation: null.
    const cancelled = result.packages.find((p) => p.id === "forge_wp_cancelled");
    expect(cancelled.cancellation).toEqual({
      fromStatus: "in_progress", actor: "owner_1", reason: "Duplicate scope", at: "2026-11-05T10:00:00Z",
    });
    expect(result.packages.find((p) => p.id === PKG.id).cancellation).toBe(null);
  });
  it("issues no transitions query when includeCancellation is false (Slice A)", async () => {
    const db = mockDb([chain({ data: [PKG], error: null })]);
    const result = await listWorkPackages(db, { ownerId: "owner_1", scope: PROJECT_SCOPE });
    expect(result.ok).toBe(true);
    expect(db.from).toHaveBeenCalledTimes(1);
    expect(result.packages[0].cancellation).toBeUndefined();
  });
  it("gives a cancelled package with no cancel row cancellation: null, never fabricated metadata (Slice A)", async () => {
    const cancelledPkg = { ...PKG, id: "forge_wp_cancelled", status: "cancelled" };
    const db = mockDb([
      chain({ data: [cancelledPkg], error: null }),
      chain({ data: [], error: null }),
    ]);
    const result = await listWorkPackages(db, { ownerId: "owner_1", includeCancellation: true, scope: PROJECT_SCOPE });
    expect(result.packages).toHaveLength(1);
    expect(result.packages[0].cancellation).toBe(null);
  });
});

describe("recordGateAttestation", () => {
  it("records a human attestation with identity and statement", async () => {
    const getChain = chain({ data: PKG, error: null });
    const insertChain = chain({ data: { id: "forge_wga_1" }, error: null });
    const db = mockDb([getChain, insertChain]);
    const result = await recordGateAttestation(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", gate: "crew", statement: "Crew confirmed for Monday." });
    expect(result.ok).toBe(true);
    expect(insertChain.insert).toHaveBeenCalledWith(expect.objectContaining({
      gate: "crew", attestor: "user_9", statement: "Crew confirmed for Monday.",
    }));
  });
  it("requires a statement, and a reason for N/A", async () => {
    const db = mockDb([chain({ data: PKG, error: null })]);
    const r1 = await recordGateAttestation(db, { ownerId: "owner_1", actor: "u",
      packageId: "p", gate: "permit", statement: " " });
    expect(r1.httpStatus).toBe(400);
    const db2 = mockDb([chain({ data: PKG, error: null })]);
    const r2 = await recordGateAttestation(db2, { ownerId: "owner_1", actor: "u",
      packageId: "p", gate: "permit", statement: "No permit needed.", notApplicable: true });
    expect(r2.httpStatus).toBe(400);
  });
  it("rejects non-canonical gate keys", async () => {
    const db = mockDb([chain({ data: PKG, error: null })]);
    const result = await recordGateAttestation(db, { ownerId: "owner_1", actor: "u",
      packageId: "p", gate: "scope_frozen", statement: "Scope frozen." });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(400);
    expect(result.error).toMatch(/gate must be one of/);
  });
});

describe("freezeScopeBaseline", () => {
  it("freezes version 1 atomically via RPC", async () => {
    const membership = [{ key: "BUNDLE-01", description: "Pull bundle", quantity: 1, unit: "each" }];
    let seenArgs = null;
    const db = mockDb([chain({ data: PKG, error: null })],
      async (fn, args) => {
        seenArgs = args;
        return { data: { ok: true, baseline: { id: "forge_wsb_1", version: 1,
          membership_hash: args.p_membership_hash } }, error: null };
      });
    const result = await freezeScopeBaseline(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", membership });
    expect(result.ok).toBe(true);
    expect(result.baseline.version).toBe(1);
    expect(result.baseline.membership_hash).toMatch(/^fnv1a:/);
    expect(seenArgs.p_membership).toEqual(membership);
    expect(db.from).toHaveBeenCalledTimes(1);
  });
  it("refuses a second freeze — updates go through the change workflow", async () => {
    const db = mockDb([chain({ data: { ...PKG, scope_baseline_id: "forge_wsb_1" }, error: null })]);
    const result = await freezeScopeBaseline(db, { ownerId: "owner_1", actor: "u",
      packageId: "p", membership: [{ key: "a" }] });
    expect(result.httpStatus).toBe(409);
  });
  it("maps a concurrent freeze to 409 with no partial baseline", async () => {
    const db = mockDb([chain({ data: PKG, error: null })],
      async () => ({ data: { ok: false, error: "already_frozen" }, error: null }));
    const result = await freezeScopeBaseline(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", membership: [{ key: "a" }] });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(409);
  });
  it.each([
    ["plan_no_active_steps", /at least one planned step/],
    ["plan_step_hours_missing", /labor hours/],
    ["plan_dates_missing", /planned start and finish dates/],
    ["plan_dates_reversed", /on or after the planned start/],
    ["plan_estimate_missing", /control estimate/],
    ["plan_estimate_ambiguous", /More than one active control estimate/],
    ["plan_estimate_negative", /cannot be negative/],
  ])("maps %s to a plain-words 400", async (code, message) => {
    const db = mockDb([chain({ data: PKG, error: null })],
      async () => ({ data: { ok: false, error: code }, error: null }));
    const result = await freezeScopeBaseline(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", membership: [{ key: "a" }] });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(400);
    expect(result.error).toMatch(message);
  });
});

describe("proposeScopeChange + decideScopeChange", () => {
  const CHANGE = { id: "forge_wsc_1", owner_id: "owner_1", package_id: "forge_wp_1",
    baseline_version: 1, change_type: "substitution", status: "proposed" };

  it("proposes a change against a frozen baseline", async () => {
    const db = mockDb([
      chain({ data: { ...PKG, scope_baseline_id: "forge_wsb_1" }, error: null }),
      chain({ data: { ...CHANGE }, error: null }),
    ]);
    const result = await proposeScopeChange(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", baselineVersion: 1, changeType: "substitution",
      description: "Swap bundle supplier." });
    expect(result.ok).toBe(true);
    expect(result.change.status).toBe("proposed");
  });

  it("approves through the atomic decide RPC", async () => {
    const membership2 = [{ key: "BUNDLE-02", description: "Pull bundle", quantity: 1, unit: "each" }];
    let seenFn = null;
    const db = mockDb([], async (fn) => {
      seenFn = fn;
      return { data: { ok: true,
        change: { ...CHANGE, status: "approved", resulting_baseline_version: 2 },
        baseline: { id: "forge_wsb_2", version: 2 } }, error: null };
    });
    const result = await decideScopeChange(db, { ownerId: "owner_1", actor: "user_9",
      changeId: "forge_wsc_1", approve: true, newMembership: membership2 });
    expect(result.ok).toBe(true);
    expect(seenFn).toBe("forge_work_decide_scope_change");
    expect(result.baseline.version).toBe(2);
    expect(result.change.resulting_baseline_version).toBe(2);
    expect(db.from).not.toHaveBeenCalled();
  });

  it("maps baseline_moved to 409", async () => {
    const db = mockDb([chain({ data: PKG, error: null })], async () => ({ data: { ok: false, error: "baseline_moved" }, error: null }));
    const result = await decideScopeChange(db, { ownerId: "owner_1", actor: "user_9",
      changeId: "forge_wsc_1", approve: true, newMembership: [{ key: "x" }] });
    expect(result.httpStatus).toBe(409);
  });

  it("maps a racing decision to 409", async () => {
    const db = mockDb([chain({ data: PKG, error: null })], async () => ({ data: { ok: false, error: "already_decided" }, error: null }));
    const result = await decideScopeChange(db, { ownerId: "owner_1", actor: "user_9",
      changeId: "forge_wsc_1", approve: true, newMembership: [{ key: "x" }] });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(409);
  });

  it("maps a pointer-claim conflict to 409 with no orphan baseline", async () => {
    // The SQL advances the package pointer BEFORE inserting the new baseline,
    // so a conflict return happens before any row is written: no partial
    // baseline can survive a lost race. The service only needs to map it.
    const db = mockDb([chain({ data: PKG, error: null })], async () => ({ data: { ok: false, error: "conflict" }, error: null }));
    const result = await decideScopeChange(db, { ownerId: "owner_1", actor: "user_9",
      changeId: "forge_wsc_1", approve: true, newMembership: [{ key: "x" }] });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(409);
    expect(result.error).toMatch(/Concurrent approval/);
  });

  it("rejects a change through the atomic decide RPC", async () => {
    const db = mockDb([chain({ data: PKG, error: null })], async () => ({ data: { ok: true,
      change: { ...CHANGE, status: "rejected" } }, error: null }));
    const result = await decideScopeChange(db, { ownerId: "owner_1", actor: "user_9",
      changeId: "forge_wsc_1", approve: false });
    expect(result.ok).toBe(true);
    expect(result.change.status).toBe("rejected");
  });

  it("requires the new membership list on approval", async () => {
    const db = mockDb([]);
    const result = await decideScopeChange(db, { ownerId: "owner_1", actor: "user_9",
      changeId: "forge_wsc_1", approve: true, newMembership: [] });
    expect(result.httpStatus).toBe(400);
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it.each([
    ["plan_no_active_steps", /at least one planned step/],
    ["plan_dates_missing", /planned start and finish dates/],
    ["plan_estimate_missing", /control estimate/],
  ])("maps %s to a plain-words 400 on approval", async (code, message) => {
    const db = mockDb([chain({ data: PKG, error: null })], async () => ({ data: { ok: false, error: code }, error: null }));
    const result = await decideScopeChange(db, { ownerId: "owner_1", actor: "user_9",
      changeId: "forge_wsc_1", approve: true, newMembership: [{ key: "x" }] });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(400);
    expect(result.error).toMatch(message);
  });
});

describe("industrial authorities", () => {
  it("creates an asset with a tag", async () => {
    const insertChain = chain({ data: { id: "forge_wasset_1", asset_tag: "E-1801A" }, error: null });
    const db = mockDb([insertChain]);
    const result = await createAsset(db, { ownerId: "owner_1", actor: "user_9",
      input: { asset_tag: "E-1801A", asset_type: "exchanger", unit: "100" } });
    expect(result.ok).toBe(true);
    expect(insertChain.insert).toHaveBeenCalledWith(expect.objectContaining({
      asset_tag: "E-1801A", created_by: "user_9",
    }));
  });
  it("creates a component with a stable key", async () => {
    const insertChain = chain({ data: { id: "forge_wcomp_1" }, error: null });
    const db = mockDb([insertChain]);
    const result = await createAssetComponent(db, { ownerId: "owner_1", actor: "user_9",
      assetId: "forge_wasset_1",
      input: { component_key: "BUNDLE-01", weight_kg: 5200, length_m: 6.1 } });
    expect(result.ok).toBe(true);
  });
  it("creates a logistics location", async () => {
    const insertChain = chain({ data: { id: "forge_wloc_1" }, error: null });
    const db = mockDb([insertChain]);
    const result = await createLocation(db, { ownerId: "owner_1", actor: "user_9",
      input: { name: "North laydown", location_type: "laydown" } });
    expect(result.ok).toBe(true);
  });
  it("records an inspection observation", async () => {
    const insertChain = chain({ data: { id: "forge_wobs_1" }, error: null });
    const db = mockDb([insertChain]);
    const result = await recordInspectionObservation(db, { ownerId: "owner_1", actor: "user_9",
      input: { package_id: "forge_wp_1", component_id: "forge_wcomp_1",
        inspection_method: "eddy_current", status: "passed",
        quantity_examined: 200, quantity_required: 200 } });
    expect(result.ok).toBe(true);
    expect(insertChain.insert).toHaveBeenCalledWith(expect.objectContaining({
      inspection_method: "eddy_current", status: "passed",
    }));
  });
});

describe("planned package budget (Slice 3)", () => {
  it("creates packages with planned_cost_cents NULL and rejects an untracked create-time budget", async () => {
    const insertChain = chain({ data: { ...PKG, planned_cost_cents: null }, error: null });
    const db = mockDb([insertChain]);
    const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "Turnover" } });
    expect(result.ok).toBe(true);
    expect(insertChain.insert).toHaveBeenCalledWith(expect.objectContaining({ planned_cost_cents: null }));

    const rejectedDb = mockDb([]);
    const rejected = await createWorkPackage(rejectedDb, { ownerId: "owner_1", actor: "user_9",
      input: { title: "Turnover", planned_budget: "1250.00" } });
    expect(rejected).toMatchObject({ ok: false, httpStatus: 400 });
    expect(rejectedDb.rpc).not.toHaveBeenCalled();
    expect(rejectedDb.from).not.toHaveBeenCalled();
  });

  it("sets $1,250.00 through the guarded atomic budget RPC", async () => {
    const pkg = { ...PKG, planned_cost_cents: null, version: 3 };
    const updated = { ...pkg, planned_cost_cents: 125000, version: 4 };
    const revision = { id: "rev_1", old_planned_cost_cents: null, new_planned_cost_cents: 125000 };
    const db = mockDb([chain({ data: pkg, error: null })], async () => ({
      data: { ok: true, package: updated, revision }, error: null,
    }));
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: {
        planned_budget: "1250.00", budget_reason: "Initial budget", expected_version: 3,
      } });
    expect(result.ok).toBe(true);
    expect(result.package.planned_cost_cents).toBe(125000);
    expect(result.budgetRevision).toEqual(revision);
    expect(db.rpc).toHaveBeenCalledWith("forge_work_update_package_budget", {
      p_owner_id: "owner_1",
      p_package_id: "forge_wp_1",
      p_expected_version: 3,
      p_new_planned_cost_cents: 125000,
      p_reason: "Initial budget",
    });
    expect(db.from).toHaveBeenCalledTimes(1);
  });

  it("returns 409 for a stale budget edit before calling the RPC", async () => {
    const db = mockDb([chain({ data: { ...PKG, version: 3 }, error: null })],
      async () => ({ data: { ok: true }, error: null }));
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: {
        planned_cost_cents: 125000, budget_reason: "Updated estimate", expected_version: 2,
      } });
    expect(result).toMatchObject({ ok: false, httpStatus: 409 });
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it("rejects negative, overflow, and extra-decimal budget inputs with 400", async () => {
    for (const patch of [
      { planned_cost_cents: -1, budget_reason: "Bad", expected_version: 3 },
      { planned_cost_cents: Number.MAX_SAFE_INTEGER + 1, budget_reason: "Bad", expected_version: 3 },
      { planned_budget: "12.345", budget_reason: "Bad", expected_version: 3 },
      { planned_budget: "-12.00", budget_reason: "Bad", expected_version: 3 },
    ]) {
      const db = mockDb([chain({ data: PKG, error: null })], async () => ({ data: { ok: true }, error: null }));
      const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
        packageId: "forge_wp_1", patch });
      expect(result).toMatchObject({ ok: false, httpStatus: 400 });
      expect(db.rpc).not.toHaveBeenCalled();
    }
  });

  it("requires a reason and retains the terminal-package rule for budget edits", async () => {
    const noReasonDb = mockDb([chain({ data: PKG, error: null })], async () => ({ data: { ok: true }, error: null }));
    const noReason = await updateWorkPackage(noReasonDb, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { planned_cost_cents: 100, expected_version: 3 } });
    expect(noReason).toMatchObject({ ok: false, httpStatus: 400 });
    expect(noReasonDb.rpc).not.toHaveBeenCalled();

    const terminalDb = mockDb([chain({ data: { ...PKG, status: "verified_closed" }, error: null })],
      async () => ({ data: { ok: true }, error: null }));
    const terminal = await updateWorkPackage(terminalDb, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: {
        planned_cost_cents: 100, budget_reason: "Late change", expected_version: 3,
      } });
    expect(terminal).toMatchObject({ ok: false, httpStatus: 409 });
    expect(terminalDb.rpc).not.toHaveBeenCalled();
  });

  it("maps an RPC version conflict to 409", async () => {
    const db = mockDb([chain({ data: PKG, error: null })],
      async () => ({ data: { ok: false, error: "conflict" }, error: null }));
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: {
        planned_cost_cents: 100, budget_reason: "Updated estimate", expected_version: 3,
      } });
    expect(result).toMatchObject({ ok: false, httpStatus: 409 });
  });
});

// --- D7: package deletion (empty drafts, owner-only, tombstone) ------------
// The database RPC is the authority; these tests pin the service contract:
// input validation (no RPC on bad input), the fast owner check, and the
// RPC-outcome -> HTTP mapping incl. typed blockers. No direct .delete()
// chain is ever used on forge_work_packages.

function rpcReturning(data) {
  return async () => ({ data, error: null });
}

describe("getWorkPackageDeletionEligibility (D7)", () => {
  it("returns 404 when the package does not exist", async () => {
    const db = mockDb([chain({ data: null, error: null })]);
    const result = await getWorkPackageDeletionEligibility(db, {
      ownerId: "owner_1", actor: "owner_1", packageId: "forge_wp_nope",
    });
    expect(result).toEqual({ ok: false, httpStatus: 404, error: "Work package not found." });
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it("marks an empty draft deletable for the primary owner", async () => {
    const db = mockDb([chain({ data: PKG, error: null })], rpcReturning([]));
    const result = await getWorkPackageDeletionEligibility(db, {
      ownerId: "owner_1", actor: "owner_1", packageId: "forge_wp_1",
    });
    expect(result.ok).toBe(true);
    expect(result.eligibility).toEqual({
      isOwner: true, canDelete: true, status: "draft", packageVersion: 3, blockers: [],
    });
    expect(db.rpc).toHaveBeenCalledWith("forge_work_package_deletion_blockers", {
      p_owner_id: "owner_1", p_package_id: "forge_wp_1",
    });
  });

  it("never marks a member (non-primary-owner) as able to delete", async () => {
    const db = mockDb([chain({ data: PKG, error: null })], rpcReturning([]));
    const result = await getWorkPackageDeletionEligibility(db, {
      ownerId: "owner_1", actor: "member_7", packageId: "forge_wp_1",
    });
    expect(result.eligibility.isOwner).toBe(false);
    expect(result.eligibility.canDelete).toBe(false);
  });

  it("annotates blockers and never allows a non-draft or dependent package", async () => {
    const db = mockDb(
      [chain({ data: { ...PKG, status: "planned" }, error: null })],
      rpcReturning([
        { type: "budget_revisions", count: 2 },
        { type: "links", count: 1 },
        { type: "transitions", count: 0 },
        { type: "future_class", count: 4 },
      ]),
    );
    const result = await getWorkPackageDeletionEligibility(db, {
      ownerId: "owner_1", actor: "owner_1", packageId: "forge_wp_1",
    });
    expect(result.eligibility.canDelete).toBe(false);
    expect(result.eligibility.status).toBe("planned");
    // Zero counts are dropped; known classes get label + next step; unknown
    // future classes still render a generic explanation.
    expect(result.eligibility.blockers).toEqual([
      { type: "budget_revisions", count: 2, label: "Budget history",
        action: "Budget revisions are a permanent audit record and can't be removed." },
      { type: "links", count: 1, label: "Linked records",
        action: "Unlink them in the Links section below, then try again." },
      { type: "future_class", count: 4, label: "future class",
        action: "These records are kept for audit and can't be removed." },
    ]);
  });

  // 20261110070000 fix round: steps and drawings previously fell through to
  // the generic "kept for audit and can't be removed" fallback -- wrong for
  // both (steps clear by retiring; drawings have their own delete path).
  it("gives steps and drawings their own actionable copy, not the generic audit fallback", async () => {
    const db = mockDb(
      [chain({ data: { ...PKG, status: "planned" }, error: null })],
      rpcReturning([
        { type: "steps", count: 1 },
        { type: "drawings", count: 2 },
      ]),
    );
    const result = await getWorkPackageDeletionEligibility(db, {
      ownerId: "owner_1", actor: "owner_1", packageId: "forge_wp_1",
    });
    expect(result.eligibility.blockers).toEqual([
      { type: "steps", count: 1, label: "Active work steps",
        action: "Retire the work step(s) in Work Steps, then try again." },
      { type: "drawings", count: 2, label: "Drawings",
        action: "Delete each drawing in the Drawings section; a drawing kept for review history can't be removed yet." },
    ]);
    expect(result.eligibility.blockers.every((b) => !b.action.startsWith("These records"))).toBe(true);
  });

  // 20261111000000 retired-records cleanup: permit annotations, craft
  // assignments, control estimate, change orders, and craft rates
  // previously fell through to the generic "kept for audit" fallback --
  // wrong now that each has its own retire action that actually clears the
  // blocker (retired rows no longer count once this migration lands).
  it("gives the five retired-records-cleanup types their own actionable copy, not the generic audit fallback", async () => {
    const db = mockDb(
      [chain({ data: { ...PKG, status: "planned" }, error: null })],
      rpcReturning([
        { type: "permit_annotations", count: 1 },
        { type: "craft_assignments", count: 1 },
        { type: "control_estimates", count: 1 },
        { type: "change_orders", count: 1 },
        { type: "craft_rates", count: 1 },
      ]),
    );
    const result = await getWorkPackageDeletionEligibility(db, {
      ownerId: "owner_1", actor: "owner_1", packageId: "forge_wp_1",
    });
    expect(result.eligibility.blockers).toEqual([
      { type: "permit_annotations", count: 1, label: "Permit annotations",
        action: "Retire the permit annotation(s) in Permits, then try again." },
      { type: "craft_assignments", count: 1, label: "Craft assignments",
        action: "Retire the craft assignment(s) in Work steps, then try again." },
      { type: "control_estimates", count: 1, label: "Control estimate",
        action: "Retire the control estimate in Budget & Change Orders, then try again." },
      { type: "change_orders", count: 1, label: "Change orders",
        action: "Retire the change order(s) in Budget & Change Orders, then try again." },
      { type: "craft_rates", count: 1, label: "Craft rates",
        action: "Retire the craft rate(s) in Budget & Change Orders, then try again." },
    ]);
    expect(result.eligibility.blockers.every((b) => !b.action.startsWith("These records"))).toBe(true);
  });

  // 20261111000000 fix round (PR #784 review): bust links, verification
  // links, and budget allocations tied to a retired change order or
  // control estimate keep blocking with a clean 409 -- and their copy
  // must say plainly that they can't be removed, not promise a retire /
  // unlink step that does not clear the blocker (the RESTRICT FK fires
  // on the link row in any soft state).
  // 20261212000000 supersedes PR #784's stopgap: retired bust links
  // and allocations now purge with the package, so their copy names
  // the retire step that clears the block. Field-verification links
  // stay audit-permanent (verifications never purge).
  it("gives the link/allocation blocker types their own copy, not the generic fallback", async () => {
    const db = mockDb(
      [chain({ data: { ...PKG, status: "planned" }, error: null })],
      rpcReturning([
        { type: "bust_change_order_links", count: 1 },
        { type: "field_verification_change_order_links", count: 2 },
        { type: "budget_allocations", count: 1 },
      ]),
    );
    const result = await getWorkPackageDeletionEligibility(db, {
      ownerId: "owner_1", actor: "owner_1", packageId: "forge_wp_1",
    });
    expect(result.eligibility.blockers).toEqual([
      { type: "bust_change_order_links", count: 1, label: "Bust change-order links",
        action: "Resolve or retire the bust(s) in Busts, then try again." },
      { type: "field_verification_change_order_links", count: 2, label: "Field verification change-order links",
        action: "Field verification links are kept for audit and can't be removed." },
      { type: "budget_allocations", count: 1, label: "Budget allocations",
        action: "Retire the budget allocation(s) in Budget & Change Orders, then try again." },
    ]);
  });

  it("attaches deletionEligibility to detail only when an actor is given", async () => {
    const detailChains = () => [
      chain({ data: PKG, error: null }),
      chain({ data: [], error: null }),
      chain({ data: [], error: null }),
      chain({ data: [], error: null }),
      chain({ data: [], error: null }),
      chain({ data: [], error: null }),
    ];
    const withActor = mockDb(detailChains(), rpcReturning([]));
    const detail = await getWorkPackageDetail(withActor, {
      ownerId: "owner_1", packageId: "forge_wp_1", actor: "owner_1",
    });
    expect(detail.ok).toBe(true);
    expect(detail.deletionEligibility.canDelete).toBe(true);

    const withoutActor = mockDb(detailChains(), rpcReturning([]));
    const plain = await getWorkPackageDetail(withoutActor, {
      ownerId: "owner_1", packageId: "forge_wp_1",
    });
    expect(plain.ok).toBe(true);
    expect(plain.deletionEligibility).toBeUndefined();
    expect(withoutActor.rpc).not.toHaveBeenCalled();
  });

  it("degrades to a logged, not-deletable eligibility (never a silent null) when the RPC errors", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = mockDb([
      chain({ data: PKG, error: null }),
      chain({ data: [], error: null }),
      chain({ data: [], error: null }),
      chain({ data: [], error: null }),
      chain({ data: [], error: null }),
      chain({ data: [], error: null }),
    ], async () => ({ data: null, error: new Error("function does not exist") }));
    const detail = await getWorkPackageDetail(db, {
      ownerId: "owner_1", packageId: "forge_wp_1", actor: "owner_1",
    });
    expect(detail.ok).toBe(true);
    // The owner still sees the Danger zone (so the affordance isn't just
    // invisible with zero explanation), but it reports the check failed
    // and never guesses deletable while blockers are unknown.
    expect(detail.deletionEligibility).toEqual({
      isOwner: true,
      canDelete: false,
      status: PKG.status,
      packageVersion: PKG.version,
      blockers: [],
      error: true,
    });
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining("deletion eligibility check failed"),
      expect.any(Error),
    );
    consoleError.mockRestore();
  });
});

describe("deleteWorkPackage (D7)", () => {
  const args = {
    ownerId: "owner_1", actor: "owner_1", packageId: "forge_wp_1",
    confirmCode: "WP-0007", expectedVersion: 3,
  };

  it("rejects a missing/empty/non-string confirmation code without calling the RPC", async () => {
    for (const confirmCode of ["", null, undefined, 42]) {
      const db = mockDb([]);
      const result = await deleteWorkPackage(db, { ...args, confirmCode });
      expect(result.httpStatus).toBe(400);
      expect(db.rpc).not.toHaveBeenCalled();
    }
  });

  it("rejects a non-positive-integer expectedVersion without calling the RPC", async () => {
    for (const expectedVersion of [0, -1, 1.5, "3", null]) {
      const db = mockDb([]);
      const result = await deleteWorkPackage(db, { ...args, expectedVersion });
      expect(result.httpStatus).toBe(400);
      expect(db.rpc).not.toHaveBeenCalled();
    }
  });

  it("rejects non-owner actors with 403 before the RPC", async () => {
    const db = mockDb([]);
    const result = await deleteWorkPackage(db, { ...args, actor: "member_7" });
    expect(result).toEqual({
      ok: false, httpStatus: 403,
      error: "Only the workspace owner can delete a work package.",
    });
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it("calls the guarded RPC and returns the server deletion record", async () => {
    const deletion = {
      package_id: "forge_wp_1", code: "WP-0007", title: "Turnover",
      prior_status: "draft", deleted_at: "2026-10-08T00:00:00Z",
    };
    const db = mockDb([chain({ data: PKG, error: null })], rpcReturning({ ok: true, deletion }));
    const result = await deleteWorkPackage(db, args);
    expect(result).toEqual({ ok: true, deletion });
    expect(db.rpc).toHaveBeenCalledWith("forge_work_delete_empty_draft_package", {
      p_owner_id: "owner_1", p_package_id: "forge_wp_1",
      p_expected_version: 3, p_confirm_code: "WP-0007",
    });
  });

  it("accepts the typed display form (0007) and sends the stored code (WP-0007) to the RPC", async () => {
    const deletion = { package_id: "forge_wp_1", code: "WP-0007", title: "Turnover" };
    const db = mockDb([chain({ data: PKG, error: null })], rpcReturning({ ok: true, deletion }));
    const result = await deleteWorkPackage(db, { ...args, confirmCode: "0007" });
    expect(result).toEqual({ ok: true, deletion });
    expect(db.rpc).toHaveBeenCalledWith("forge_work_delete_empty_draft_package", {
      p_owner_id: "owner_1", p_package_id: "forge_wp_1",
      p_expected_version: 3, p_confirm_code: "WP-0007",
    });
  });

  it("passes a display-form guess for another package through untouched, so the RPC still returns code_mismatch", async () => {
    const db = mockDb([chain({ data: PKG, error: null })], rpcReturning({ ok: false, error: "code_mismatch" }));
    const result = await deleteWorkPackage(db, { ...args, confirmCode: "0008" });
    expect(result.httpStatus).toBe(409);
    expect(db.rpc).toHaveBeenCalledWith("forge_work_delete_empty_draft_package", {
      p_owner_id: "owner_1", p_package_id: "forge_wp_1",
      p_expected_version: 3, p_confirm_code: "0008",
    });
  });

  it("returns 404 without calling the RPC when the package is already gone", async () => {
    const db = mockDb([chain({ data: null, error: null })], rpcReturning({ ok: true, deletion: {} }));
    const result = await deleteWorkPackage(db, args);
    expect(result.httpStatus).toBe(404);
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it("maps RPC outcomes to 403/404/409 (a second delete is 404, never false success)", async () => {
    const cases = [
      [{ ok: false, error: "forbidden" }, 403],
      [{ ok: false, error: "not_found" }, 404], // includes second DELETE
      [{ ok: false, error: "version_conflict" }, 409],
      [{ ok: false, error: "code_mismatch" }, 409],
    ];
    for (const [data, httpStatus] of cases) {
      const db = mockDb([chain({ data: PKG, error: null })], rpcReturning(data));
      const result = await deleteWorkPackage(db, args);
      expect(result.ok).toBe(false);
      expect(result.httpStatus).toBe(httpStatus);
    }
  });

  it("maps not_draft to 409 naming the current status", async () => {
    const db = mockDb([chain({ data: PKG, error: null })], rpcReturning({ ok: false, error: "not_draft", status: "in_progress" }));
    const result = await deleteWorkPackage(db, args);
    expect(result.httpStatus).toBe(409);
    expect(result.error).toBe("Only draft packages can be deleted. This package is in progress.");
  });

  it("maps blocked to 409 with annotated typed blockers", async () => {
    const db = mockDb([chain({ data: PKG, error: null })], rpcReturning({
      ok: false, error: "blocked",
      blockers: [{ type: "budget_revisions", count: 1 }],
    }));
    const result = await deleteWorkPackage(db, args);
    expect(result.httpStatus).toBe(409);
    expect(result.blockers).toEqual([
      { type: "budget_revisions", count: 1, label: "Budget history",
        action: "Budget revisions are a permanent audit record and can't be removed." },
    ]);
  });

  // PR #861 fix round: database errors no longer bare-throw into the
  // route's generic 500 ("Unable to complete the request." — the
  // live-check symptom). Each failure class maps to a specific,
  // plain-words result; the package is never deleted on any of them.
  it("maps a foreign-key violation (23503) to 409 with recomputed blockers, never a 500", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = mockDb([chain({ data: PKG, error: null })], async (name) => {
      if (name === "forge_work_delete_empty_draft_package") {
        return { data: null, error: { code: "23503", message: 'update or delete on table "forge_work_packages" violates foreign key constraint' } };
      }
      return { data: [{ type: "busts", count: 1 }], error: null };
    });
    const result = await deleteWorkPackage(db, args);
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(409);
    expect(result.blockers).toEqual([
      { type: "busts", count: 1, label: "Open busts",
        action: "Resolve or retire the bust(s) in Busts, then try again." },
    ]);
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining("foreign key blocked deletion"),
      expect.anything(),
    );
    consoleError.mockRestore();
  });

  it("maps a RESTRICT violation (23001) to 409 exactly like 23503", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = mockDb([chain({ data: PKG, error: null })], async (name) => {
      if (name === "forge_work_delete_empty_draft_package") {
        return { data: null, error: { code: "23001", message: 'update or delete on table "forge_work_packages" violates RESTRICT setting of foreign key constraint' } };
      }
      return { data: [{ type: "budget_allocations", count: 1 }], error: null };
    });
    const result = await deleteWorkPackage(db, args);
    expect(result.httpStatus).toBe(409);
    expect(result.blockers).toEqual([
      { type: "budget_allocations", count: 1, label: "Budget allocations",
        action: "Retire the budget allocation(s) in Budget & Change Orders, then try again." },
    ]);
    consoleError.mockRestore();
  });

  it("maps a 23503 to a plain blocked 409 even when the blocker re-read also fails", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = mockDb([chain({ data: PKG, error: null })], async () => ({
      data: null,
      error: { code: "23503", message: "violates foreign key constraint" },
    }));
    const result = await deleteWorkPackage(db, args);
    expect(result.httpStatus).toBe(409);
    expect(result.blockers).toEqual([]);
    consoleError.mockRestore();
  });

  it("maps the entitlement failure (42501) to a specific 403", async () => {
    const db = mockDb([chain({ data: PKG, error: null })], async () => ({
      data: null,
      error: { code: "42501", message: "FORGE_TRIAL_ENTITLEMENT_REQUIRED" },
    }));
    const result = await deleteWorkPackage(db, args);
    expect(result.httpStatus).toBe(403);
    expect(result.error).toContain("Planner plan isn't active");
  });

  it("maps a missing delete RPC to a specific 503", async () => {
    for (const error of [
      { code: "PGRST202", message: "Could not find the function public.forge_work_delete_empty_draft_package" },
      { code: "42883", message: "function forge_work_delete_empty_draft_package does not exist" },
    ]) {
      const db = mockDb([chain({ data: PKG, error: null })], async () => ({ data: null, error }));
      const result = await deleteWorkPackage(db, args);
      expect(result.httpStatus).toBe(503);
      expect(result.error).toContain("hasn't been applied");
    }
  });

  it("reconciles an unknown RPC failure: package still present is unconfirmed, never proven not-deleted (FR3)", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    // Chains: initial getPackage, reconcile's unscoped getPackage,
    // reconcile's tombstone read (absent). Presence at a point in
    // time does not prove an in-flight delete rolled back, so the
    // wording stays unconfirmed (ChatGPT FR2 P2).
    const db = mockDb(
      [
        chain({ data: PKG, error: null }),
        chain({ data: PKG, error: null }),
        chain({ data: null, error: null }),
      ],
      async () => ({ data: null, error: new Error("rpc down") }),
    );
    const result = await deleteWorkPackage(db, args);
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(500);
    expect(result.unconfirmed).toBe(true);
    expect(result.deletionStatus).toBe("present");
    expect(result.error).toContain("still here right now");
    expect(result.error).not.toContain("the package was not deleted");
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining("unexpected RPC failure"),
      expect.any(Error),
    );
    consoleError.mockRestore();
  });

  it("reconciles a scope move during the delete: moved is distinguished from deleted (FR3)", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const scope = { kind: SCOPE_KINDS.PROJECT, projectId: "forge_proj_9" };
    // Initial scoped read finds the package in proj_9; by reconcile
    // time the unscoped read finds it under proj_2 (moved mid-
    // flight). A scoped re-read would 404 exactly like a deletion.
    const db = mockDb(
      [
        chain({ data: { ...PKG, forge_project_id: "forge_proj_9" }, error: null }),
        chain({ data: { ...PKG, forge_project_id: "forge_proj_2" }, error: null }),
        chain({ data: null, error: null }),
      ],
      async () => ({ data: null, error: new Error("socket hang up") }),
    );
    const result = await deleteWorkPackage(db, { ...args, scope });
    expect(result.ok).toBe(false);
    expect(result.unconfirmed).toBe(true);
    expect(result.deletionStatus).toBe("moved");
    expect(result.error).toContain("now under a different project");
    expect(result.error).not.toContain("was not deleted");
    consoleError.mockRestore();
  });

  it("reconciles an in-flight delete: present now, tombstone a moment later (FR3)", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const tombstone = {
      package_id: "forge_wp_1", code: "WP-0007", title: "Turnover",
      prior_status: "draft", deleted_at: "2026-12-12T23:00:00Z",
    };
    // First reconcile: the delete transaction is still in flight --
    // package present, no tombstone. The answer must not claim the
    // delete failed.
    const inFlight = mockDb(
      [
        chain({ data: PKG, error: null }),
        chain({ data: PKG, error: null }),
        chain({ data: null, error: null }),
      ],
      async () => ({ data: null, error: new Error("socket hang up") }),
    );
    const first = await deleteWorkPackage(inFlight, args);
    expect(first.ok).toBe(false);
    expect(first.deletionStatus).toBe("present");
    expect(first.error).not.toContain("was not deleted");
    // The in-flight transaction commits; a later status read sees
    // the tombstone and confirms the deletion.
    const committed = mockDb([
      chain({ data: null, error: null }),
      chain({ data: tombstone, error: null }),
    ]);
    const status = await getWorkPackageDeletionStatus(committed, {
      ownerId: "owner_1", actor: "owner_1", packageId: "forge_wp_1",
    });
    expect(status.ok).toBe(true);
    expect(status.status).toBe("deleted");
    expect(status.deletion).toEqual(tombstone);
    consoleError.mockRestore();
  });

  it("reconciles a transport failure after commit: package gone + tombstone reports the deletion", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const tombstone = {
      package_id: "forge_wp_1", code: "WP-0007", title: "Turnover",
      prior_status: "draft", deleted_at: "2026-12-12T23:00:00Z",
    };
    // Chains: initial getPackage, reconcile getPackage (gone),
    // reconcile tombstone read (present).
    const db = mockDb(
      [
        chain({ data: PKG, error: null }),
        chain({ data: null, error: null }),
        chain({ data: tombstone, error: null }),
      ],
      async () => ({ data: null, error: new Error("socket hang up") }),
    );
    const result = await deleteWorkPackage(db, args);
    expect(result.ok).toBe(true);
    expect(result.deletion).toEqual(tombstone);
    consoleError.mockRestore();
  });

  it("reconciles a missing RPC result: package gone without tombstone is unconfirmed, never 'not deleted'", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = mockDb(
      [
        chain({ data: PKG, error: null }),
        chain({ data: null, error: null }),
        chain({ data: null, error: null }),
      ],
      async () => ({ data: null, error: null }),
    );
    const result = await deleteWorkPackage(db, args);
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(500);
    expect(result.unconfirmed).toBe(true);
    expect(result.error).toContain("couldn't confirm whether the package was deleted");
    expect(result.error).not.toContain("was not deleted. Try again");
    consoleError.mockRestore();
  });

  it("reconciles an unknown RPC outcome string the same way (package present -> unconfirmed)", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = mockDb(
      [
        chain({ data: PKG, error: null }),
        chain({ data: PKG, error: null }),
        chain({ data: null, error: null }),
      ],
      rpcReturning({ ok: false, error: "mystery" }),
    );
    const result = await deleteWorkPackage(db, args);
    expect(result.httpStatus).toBe(500);
    expect(result.unconfirmed).toBe(true);
    expect(result.deletionStatus).toBe("present");
    expect(result.error).toContain("still here right now");
    expect(result.error).not.toContain("the package was not deleted");
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('unknown RPC outcome "mystery"'),
    );
    consoleError.mockRestore();
  });

  it("answers unconfirmed when even the reconcile read fails", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = mockDb(
      [chain({ data: PKG, error: null }), chain({ data: null, error: new Error("read down") })],
      async () => ({ data: null, error: new Error("rpc down") }),
    );
    const result = await deleteWorkPackage(db, args);
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(500);
    expect(result.unconfirmed).toBe(true);
    expect(result.error).toContain("couldn't confirm whether the package was deleted");
    consoleError.mockRestore();
  });

  it("deletion status: tombstone confirms, presence and moves stay unconfirmed (FR3)", async () => {
    const statusArgs = { ownerId: "owner_1", actor: "owner_1", packageId: "forge_wp_1" };
    const tombstone = {
      package_id: "forge_wp_1", code: "WP-0007", title: "Turnover",
      prior_status: "draft", deleted_at: "2026-12-12T23:00:00Z",
    };
    const deleted = await getWorkPackageDeletionStatus(mockDb([
      chain({ data: null, error: null }),
      chain({ data: tombstone, error: null }),
    ]), statusArgs);
    expect(deleted).toMatchObject({ ok: true, status: "deleted", deletion: tombstone, message: null });

    const present = await getWorkPackageDeletionStatus(mockDb([
      chain({ data: { ...PKG, forge_project_id: "forge_proj_9" }, error: null }),
      chain({ data: null, error: null }),
    ]), { ...statusArgs, scope: { kind: SCOPE_KINDS.PROJECT, projectId: "forge_proj_9" } });
    expect(present.status).toBe("present");
    expect(present.message).toContain("still here right now");

    const moved = await getWorkPackageDeletionStatus(mockDb([
      chain({ data: { ...PKG, forge_project_id: "forge_proj_2" }, error: null }),
      chain({ data: null, error: null }),
    ]), { ...statusArgs, scope: { kind: SCOPE_KINDS.PROJECT, projectId: "forge_proj_9" } });
    expect(moved.status).toBe("moved");
    expect(moved.message).toContain("now under a different project");

    const unconfirmed = await getWorkPackageDeletionStatus(mockDb([
      chain({ data: null, error: null }),
      chain({ data: null, error: null }),
    ]), statusArgs);
    expect(unconfirmed.status).toBe("unconfirmed");

    // Non-owner actors learn nothing (non-disclosing 404, no reads).
    const forbidden = await getWorkPackageDeletionStatus(mockDb([]), {
      ...statusArgs, actor: "member_2",
    });
    expect(forbidden).toMatchObject({ ok: false, httpStatus: 404 });
  });

  it("logs the constraint name when the RPC's FK defense reports blocked", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = mockDb([chain({ data: PKG, error: null })], rpcReturning({
      ok: false, error: "blocked", blockers: [],
      constraint: "forge_work_future_table_package_fk",
    }));
    const result = await deleteWorkPackage(db, args);
    expect(result.httpStatus).toBe(409);
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining("forge_work_future_table_package_fk"),
    );
    consoleError.mockRestore();
  });

  it("maps an eligibility entitlement failure to 403 instead of throwing to a 500", async () => {
    const db = mockDb(
      [chain({ data: PKG, error: null })],
      async () => ({ data: null, error: { code: "42501", message: "FORGE_TRIAL_ENTITLEMENT_REQUIRED" } }),
    );
    const result = await getWorkPackageDeletionEligibility(db, {
      ownerId: "owner_1", actor: "owner_1", packageId: "forge_wp_1",
    });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(403);
    expect(result.error).toContain("Planner plan isn't active");
  });

  it("gives the newly counted families (busts, allocations, field verifications) actionable copy", async () => {
    const db = mockDb(
      [chain({ data: PKG, error: null })],
      rpcReturning([
        { type: "busts", count: 1 },
        { type: "budget_allocations", count: 2 },
        { type: "budget_lines", count: 5 },
        { type: "field_verifications", count: 1 },
      ]),
    );
    const result = await getWorkPackageDeletionEligibility(db, {
      ownerId: "owner_1", actor: "owner_1", packageId: "forge_wp_1",
    });
    expect(result.eligibility.blockers).toEqual([
      { type: "busts", count: 1, label: "Open busts",
        action: "Resolve or retire the bust(s) in Busts, then try again." },
      { type: "budget_allocations", count: 2, label: "Budget allocations",
        action: "Retire the budget allocation(s) in Budget & Change Orders, then try again." },
      { type: "budget_lines", count: 5, label: "Budget lines",
        action: "Retire the budget allocation(s) in Budget & Change Orders, then try again." },
      { type: "field_verifications", count: 1, label: "Field verifications",
        action: "Field verifications are audit evidence and can't be removed." },
    ]);
  });
});

// --- Editable grid: import source tracking ---------------------------
// The (source_system, source_record_id) pair is import bookkeeping:
// validated in the domain, carried on create only when the caller
// sent it (the columns do not exist until the migration applies), and
// editable through the update path so a re-import can stamp a row it
// matched by another key.
describe("import source tracking", () => {
  it("carries the source pair on create when the caller sent it", async () => {
    const insertChain = chain({ data: { ...PKG, source_system: "sap", source_record_id: "1002345" }, error: null });
    const db = mockDb([insertChain]);
    const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "SAP job", source_system: "sap", source_record_id: "1002345" } });
    expect(result.ok).toBe(true);
    expect(insertChain.insert).toHaveBeenCalledWith(expect.objectContaining({
      source_system: "sap", source_record_id: "1002345",
    }));
  });

  it("omits the source keys entirely when the caller did not send them", async () => {
    const insertChain = chain({ data: { ...PKG, id: "forge_wp_new", code: "WP-0007" }, error: null });
    const db = mockDb([insertChain]);
    const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "Turnover" } });
    expect(result.ok).toBe(true);
    const row = insertChain.insert.mock.calls[0][0];
    expect(row).not.toHaveProperty("source_system");
    expect(row).not.toHaveProperty("source_record_id");
  });

  it("rejects an unknown source system and a lone record id", async () => {
    const db = mockDb([]);
    const badSystem = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "SAP job", source_system: "oracle", source_record_id: "1" } });
    expect(badSystem.ok).toBe(false);
    expect(badSystem.httpStatus).toBe(400);
    const loneId = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "SAP job", source_record_id: "1" } });
    expect(loneId.ok).toBe(false);
    expect(loneId.httpStatus).toBe(400);
  });

  it("maps a duplicate source key to 409 instead of a 500", async () => {
    const insertChain = chain({ data: null, error: {
      code: "23505",
      message: 'duplicate key value violates unique constraint "uq_forge_work_packages_source"',
    } });
    const db = mockDb([insertChain]);
    const result = await createWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      input: { title: "SAP job", source_system: "sap", source_record_id: "1002345" } });
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(409);
    expect(result.error).toContain("already imported");
  });

  it("lets an update stamp the source pair", async () => {
    const getChain = chain({ data: { ...PKG }, error: null });
    const updateChain = chain({ data: { ...PKG, source_system: "sap", source_record_id: "1002345" }, error: null });
    const db = mockDb([getChain, updateChain]);
    const result = await updateWorkPackage(db, { ownerId: "owner_1", actor: "user_9",
      packageId: "forge_wp_1", patch: { source_system: "sap", source_record_id: "1002345" } });
    expect(result.ok).toBe(true);
    expect(updateChain.update).toHaveBeenCalledWith(expect.objectContaining({
      source_system: "sap", source_record_id: "1002345",
    }));
  });
});
