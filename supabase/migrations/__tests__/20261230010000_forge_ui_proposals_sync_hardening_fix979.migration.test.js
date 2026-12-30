// Fix-forward for PR #979 post-merge re-review (ChatGPT NEEDS
// CHANGES): installs the ORIGINAL 20261229235900 migration and then
// the fix979 hardening migration in PGlite, and proves with direct
// RPC negative controls that (1) sync can no longer manufacture a
// review decision on first insert for any non-new status, from
// service_role or a programmer, while genuine existing decisions
// survive re-sync; (2) sync validation is the full fail-closed
// finding contract -- missing/null findings, incomplete findings,
// non-string ids, malformed evidence lists, bad enums, subjective
// severity, bad screenshot hash / detectedAt all refuse with the
// whole batch writing nothing; (3) an absent role claim (NULL
// auth.role()) and a NULL programmer predicate deny instead of
// falling through SQL three-valued logic.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const originalSql = readFileSync(
  new URL("../20261229235900_forge_ui_improvement_proposals.sql", import.meta.url),
  "utf8",
);
const fixSql = readFileSync(
  new URL("../20261230010000_forge_ui_proposals_sync_hardening_fix979.sql", import.meta.url),
  "utf8",
);

const PROGRAMMER_UID = "11111111-1111-1111-1111-111111111111";
const OUTSIDER_UID = "22222222-2222-2222-2222-222222222222";

// forge_is_programmer stub can also return SQL NULL
// (test.programmer='null') to prove the IS TRUE guards fail closed.
const SETUP_SQL = `
  create role authenticated;
  create role anon;
  create role service_role;
  create schema auth;
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('test.uid', true), '')::uuid
  $$;
  create function auth.role() returns text language sql stable as $$
    select nullif(current_setting('test.role', true), '')
  $$;
  create function public.forge_is_programmer()
  returns boolean language sql stable as $$
    select case current_setting('test.programmer', true)
      when 'true' then true
      when 'null' then null
      else false
    end
  $$;
`;

function finding(id, overrides = {}) {
  return {
    findingId: id, ruleId: "horizontal-overflow", category: "horizontal_overflow",
    findingClass: "deterministic", application: "409 Marketplace FORGE",
    routeId: "home", routePath: "/", viewport: "mobile",
    screenshotHash: `sha256:${"a".repeat(64)}`,
    probableSourceFiles: ["src/app/page.js"], affectedComponent: null,
    severity: "medium", confidence: "high", explanation: "x",
    proposedImprovement: "y", validationRequirements: ["z"],
    prohibitedScope: ["w"], rollbackDescription: "revert",
    status: "new", detectedAt: "2026-12-29T00:00:00.000Z", ...overrides,
  };
}

let db;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(SETUP_SQL);
  await db.exec(originalSql);
  await db.exec(fixSql);
}, 180000);
afterAll(async () => { await db.close(); });

async function asActor({ role = "authenticated", uid = PROGRAMMER_UID, programmer = true, claimRole }, fn) {
  await db.exec(`
    select set_config('test.uid', '${uid ?? ""}', false);
    select set_config('test.role', '${claimRole ?? role}', false);
    select set_config('test.programmer', '${programmer}', false);
    set role ${role};
  `);
  try {
    return await fn();
  } finally {
    await db.exec("reset role");
  }
}

const SVC = { role: "service_role", uid: null, programmer: false };
const sync = (manifest) => db.query(
  "select public.forge_ui_proposals_sync($1::jsonb) as n",
  [manifest === null ? null : JSON.stringify(manifest)],
);
const list = () => db.query("select public.forge_ui_proposals_list() as findings");
const apply = (id, action) => db.query(
  "select public.forge_ui_proposal_apply_action($1, $2) as finding", [id, action],
);
const listedById = async () => {
  const { rows } = await asActor({}, list);
  return new Map(rows[0].findings.map((f) => [f.findingId, f]));
};

describe("fix979 sync hardening", () => {
  it("first insert always starts 'new' for every non-new caller status, from service_role and programmer", async () => {
    const statuses = ["reviewed", "rejected", "revision_requested", "preview_approved"];
    for (const [index, status] of statuses.entries()) {
      await asActor(SVC, () => sync({
        schemaVersion: "1.0",
        findings: [finding(`forge_svc_${index}`, { status })],
      }));
      await asActor({}, () => sync({
        schemaVersion: "1.0",
        findings: [finding(`forge_prog_${index}`, { status })],
      }));
    }
    const byId = await listedById();
    for (const index of statuses.keys()) {
      expect(byId.get(`forge_svc_${index}`).status).toBe("new");
      expect(byId.get(`forge_prog_${index}`).status).toBe("new");
    }
    // Column and actor agree: no manufactured decision, no decider.
    const { rows } = await db.query(
      `select finding_id, status, updated_by
         from public.forge_ui_improvement_proposals
        where finding_id like 'forge_%' order by finding_id`,
    );
    expect(rows).toHaveLength(8);
    expect(rows.every((row) => row.status === "new" && row.updated_by === null)).toBe(true);
  });

  it("existing human decision survives re-sync carrying a different status; payload still refreshes", async () => {
    await asActor(SVC, () => sync({
      schemaVersion: "1.0", findings: [finding("decided_1")],
    }));
    await asActor({}, () => apply("decided_1", "reject"));
    await asActor(SVC, () => sync({
      schemaVersion: "1.0",
      findings: [finding("decided_1", { status: "preview_approved", explanation: "refreshed" })],
    }));
    const byId = await listedById();
    expect(byId.get("decided_1").status).toBe("rejected");
    expect(byId.get("decided_1").explanation).toBe("refreshed");
    const { rows } = await db.query(
      "select status, updated_by from public.forge_ui_improvement_proposals where finding_id = 'decided_1'",
    );
    expect(rows[0].status).toBe("rejected");
    expect(rows[0].updated_by).toBe(PROGRAMMER_UID);
  });

  it("missing/null/non-array findings and malformed manifests refuse instead of returning 0", async () => {
    const before = (await listedById()).size;
    const badManifests = [
      { schemaVersion: "1.0" }, // findings missing (the NULL-comparison bug)
      { schemaVersion: "1.0", findings: null },
      { schemaVersion: "1.0", findings: {} },
      { schemaVersion: "1.0", findings: "finding_1" },
      { findings: [] }, // schemaVersion missing
      { schemaVersion: 1.0, findings: [] }, // schemaVersion not a string
      ["not", "an", "object"],
      "manifest",
      null,
    ];
    for (const manifest of badManifests) {
      await expect(asActor(SVC, () => sync(manifest))).rejects.toThrow(/Manifest must be/);
    }
    expect((await listedById()).size).toBe(before);
    // A genuinely empty findings array is still a valid no-op sync.
    const { rows } = await asActor(SVC, () => sync({ schemaVersion: "1.0", findings: [] }));
    expect(rows[0].n).toBe(0);
  });

  it("incomplete and mistyped findings refuse at the write boundary (direct RPC, both callers)", async () => {
    const before = await listedById();
    const incomplete = { findingId: "bad_incomplete", status: "new", findingClass: "deterministic" };
    const badFindings = [
      incomplete,
      finding("bad_numeric_id", { findingId: 123 }),
      finding("bad_object_id", { findingId: { id: "x" } }),
      finding("bad_blank_id", { findingId: "   " }),
      finding("bad_category", { category: "looks_off" }),
      finding("bad_class", { findingClass: "opinion" }),
      finding("bad_confidence", { confidence: "certain" }),
      finding("bad_severity", { severity: "blocker" }),
      finding("bad_no_severity", { severity: null }),
      finding("bad_subjective_severity", { findingClass: "subjective", severity: "low" }),
      finding("bad_hash", { screenshotHash: "sha256:not-hex" }),
      finding("bad_hash_type", { screenshotHash: 42 }),
      finding("bad_detected", { detectedAt: "yesterday-ish" }),
      finding("bad_detected_date", { detectedAt: "2026-13-40T99:99:99Z" }),
      finding("bad_component", { affectedComponent: 7 }),
      finding("bad_missing_rule", { ruleId: undefined }),
      finding("bad_empty_files", { probableSourceFiles: [] }),
      finding("bad_file_entry", { probableSourceFiles: [123] }),
      finding("bad_blank_entry", { validationRequirements: ["  "] }),
      finding("bad_scope_type", { prohibitedScope: "nothing" }),
      "not-an-object",
      null,
      42,
    ];
    for (const bad of badFindings) {
      const manifest = { schemaVersion: "1.0", findings: [bad] };
      await expect(asActor(SVC, () => sync(manifest))).rejects.toThrow();
      await expect(asActor({}, () => sync(manifest))).rejects.toThrow();
    }
    // Nothing persisted, existing rows untouched.
    const after = await listedById();
    expect(after.size).toBe(before.size);
    for (const id of ["bad_incomplete", "bad_category", "bad_subjective_severity"]) {
      expect(after.has(id)).toBe(false);
    }
  });

  it("a mixed valid+invalid batch writes nothing at all", async () => {
    await expect(asActor(SVC, () => sync({
      schemaVersion: "1.0",
      findings: [
        finding("mixed_valid"),
        { findingId: "mixed_bad", status: "new", findingClass: "deterministic" },
      ],
    }))).rejects.toThrow();
    const byId = await listedById();
    expect(byId.has("mixed_valid")).toBe(false);
    expect(byId.has("mixed_bad")).toBe(false);
  });

  it("an invalid re-sync cannot overwrite an existing valid payload", async () => {
    await expect(asActor(SVC, () => sync({
      schemaVersion: "1.0",
      findings: [{ findingId: "decided_1", status: "new", findingClass: "deterministic" }],
    }))).rejects.toThrow();
    const byId = await listedById();
    expect(byId.get("decided_1").status).toBe("rejected");
    expect(byId.get("decided_1").probableSourceFiles).toEqual(["src/app/page.js"]);
  });

  it("valid subjective finding syncs normalized: severity null, extra keys dropped", async () => {
    await asActor(SVC, () => sync({
      schemaVersion: "1.0",
      findings: [finding("subjective_1", {
        findingClass: "subjective", severity: undefined, category: "inconsistent_spacing",
        injectedExtra: "drop me",
      })],
    }));
    const byId = await listedById();
    const stored = byId.get("subjective_1");
    expect(stored.severity).toBeNull();
    expect(stored.status).toBe("new");
    expect(stored).not.toHaveProperty("injectedExtra");
    expect(stored.probableSourceFiles).toEqual(["src/app/page.js"]);
  });

  it("absent role claim (NULL auth.role()) with a false programmer predicate denies sync", async () => {
    // Old guard: NULL = 'service_role' OR false -> NULL; IF NOT NULL
    // is skipped, so this call used to write. IS TRUE denies.
    await expect(asActor(
      { uid: OUTSIDER_UID, programmer: false, claimRole: "" },
      () => sync({ schemaVersion: "1.0", findings: [finding("null_role_1")] }),
    )).rejects.toThrow(/Programmer authorization/);
    expect((await listedById()).has("null_role_1")).toBe(false);
  });

  it("NULL programmer predicate denies list, apply, and sync", async () => {
    const nullProgrammer = { uid: PROGRAMMER_UID, programmer: "null" };
    await expect(asActor(nullProgrammer, list)).rejects.toThrow(/Programmer authorization/);
    await expect(asActor(nullProgrammer, () => apply("decided_1", "review")))
      .rejects.toThrow(/Programmer authorization/);
    await expect(asActor(nullProgrammer, () => sync({ schemaVersion: "1.0", findings: [] })))
      .rejects.toThrow(/Programmer authorization/);
  });

  it("service_role still cannot list or apply; a valid synced finding lists render-complete", async () => {
    await expect(asActor(SVC, list)).rejects.toThrow(/permission denied/);
    await expect(asActor(SVC, () => apply("decided_1", "approve_preview")))
      .rejects.toThrow(/permission denied/);
    const byId = await listedById();
    const stored = byId.get("decided_1");
    for (const field of ["probableSourceFiles", "validationRequirements", "prohibitedScope"]) {
      expect(Array.isArray(stored[field])).toBe(true);
      expect(stored[field].length).toBeGreaterThan(0);
    }
  });
});
