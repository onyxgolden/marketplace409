// UI Improvement Manager Supabase-backed panel (Dec 29, 2026): installs
// the real migration in PGlite with auth/forge_is_programmer stubs
// shaped like production (auth.uid()-bound programmer grant) and
// proves the programmer-only boundary with negative controls:
// non-programmer and anon can neither read nor write, service_role
// can sync but cannot list or forge a decision, unknown
// action/finding fail closed, and a CLI re-sync never resets a
// status decided in the panel.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const migrationSql = readFileSync(
  new URL("../20261229235900_forge_ui_improvement_proposals.sql", import.meta.url),
  "utf8",
);

const PROGRAMMER_UID = "11111111-1111-1111-1111-111111111111";
const OUTSIDER_UID = "22222222-2222-2222-2222-222222222222";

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
    select coalesce(current_setting('test.programmer', true), 'false') = 'true'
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
  await db.exec(migrationSql);
}, 180000);
afterAll(async () => { await db.close(); });

async function asActor({ role = "authenticated", uid = PROGRAMMER_UID, programmer = true }, fn) {
  await db.exec(`
    select set_config('test.uid', '${uid ?? ""}', false);
    select set_config('test.role', '${role}', false);
    select set_config('test.programmer', '${programmer}', false);
    set role ${role};
  `);
  try {
    return await fn();
  } finally {
    await db.exec("reset role");
  }
}

const sync = (manifest) => db.query(
  "select public.forge_ui_proposals_sync($1::jsonb) as n",
  [JSON.stringify(manifest)],
);
const list = () => db.query("select public.forge_ui_proposals_list() as findings");
const apply = (id, action) => db.query(
  "select public.forge_ui_proposal_apply_action($1, $2) as finding", [id, action],
);

describe("forge_ui_improvement_proposals migration", () => {
  it("service_role CLI sync upserts the manifest; programmer lists it", async () => {
    const { rows } = await asActor(
      { role: "service_role", uid: null, programmer: false },
      () => sync({ schemaVersion: "1.0", findings: [finding("finding_b"), finding("finding_a")] }),
    );
    expect(rows[0].n).toBe(2);
    const listed = await asActor({}, list);
    expect(listed.rows[0].findings.map((f) => f.findingId)).toEqual(["finding_a", "finding_b"]);
  });

  it("non-programmer authenticated caller cannot list, apply, sync, or read the table", async () => {
    const outsider = { uid: OUTSIDER_UID, programmer: false };
    await expect(asActor(outsider, list)).rejects.toThrow(/Programmer authorization/);
    await expect(asActor(outsider, () => apply("finding_a", "reject")))
      .rejects.toThrow(/Programmer authorization/);
    await expect(asActor(outsider, () => sync({ schemaVersion: "1.0", findings: [] })))
      .rejects.toThrow(/Programmer authorization/);
    const { rows } = await asActor(outsider, () => db.query(
      "select count(*)::int as n from public.forge_ui_improvement_proposals",
    ));
    expect(rows[0].n).toBe(0);
  });

  it("anon holds no grant at all; authenticated cannot write the table directly", async () => {
    await expect(asActor({ role: "anon", uid: null, programmer: false }, list))
      .rejects.toThrow(/permission denied/);
    await expect(asActor({ role: "anon", uid: null, programmer: false }, () => db.query(
      "select * from public.forge_ui_improvement_proposals",
    ))).rejects.toThrow(/permission denied/);
    await expect(asActor({}, () => db.query(
      `insert into public.forge_ui_improvement_proposals
         (finding_id, schema_version, status, finding)
       values ('x', '1.0', 'new', '{"findingId":"x","status":"new"}')`,
    ))).rejects.toThrow(/permission denied/);
    await expect(asActor({}, () => db.query(
      "update public.forge_ui_improvement_proposals set status = 'rejected'",
    ))).rejects.toThrow(/permission denied/);
    await expect(asActor({}, () => db.query(
      "delete from public.forge_ui_improvement_proposals",
    ))).rejects.toThrow(/permission denied/);
  });

  it("service_role cannot list or forge a review decision, and holds no table grant", async () => {
    const svc = { role: "service_role", uid: null, programmer: false };
    await expect(asActor(svc, list)).rejects.toThrow(/permission denied/);
    await expect(asActor(svc, () => apply("finding_a", "approve_preview")))
      .rejects.toThrow(/permission denied/);
    await expect(asActor(svc, () => db.query(
      "select * from public.forge_ui_improvement_proposals",
    ))).rejects.toThrow(/permission denied/);
    await expect(asActor(svc, () => db.query(
      "truncate public.forge_ui_improvement_proposals",
    ))).rejects.toThrow(/permission denied/);
  });

  it("programmer applies each action; unknown action and unknown finding fail closed", async () => {
    const { rows } = await asActor({}, () => apply("finding_a", "approve_preview"));
    expect(rows[0].finding.status).toBe("preview_approved");
    await expect(asActor({}, () => apply("finding_a", "new")))
      .rejects.toThrow(/Unknown review action/);
    await expect(asActor({}, () => apply("nope", "reject")))
      .rejects.toThrow(/No finding with id/);
    const listed = await asActor({}, list);
    expect(listed.rows[0].findings.find((f) => f.findingId === "finding_a").status)
      .toBe("preview_approved");
  });

  it("re-sync refreshes payloads but never resets a decided status", async () => {
    await asActor(
      { role: "service_role", uid: null, programmer: false },
      () => sync({
        schemaVersion: "1.0",
        findings: [finding("finding_a", { explanation: "refreshed" }), finding("finding_c")],
      }),
    );
    const listed = await asActor({}, list);
    const a = listed.rows[0].findings.find((f) => f.findingId === "finding_a");
    expect(a.status).toBe("preview_approved");
    expect(a.explanation).toBe("refreshed");
    expect(listed.rows[0].findings.map((f) => f.findingId))
      .toEqual(["finding_a", "finding_b", "finding_c"]);
  });

  it("invalid manifests fail closed and write nothing", async () => {
    const svc = { role: "service_role", uid: null, programmer: false };
    const before = (await asActor({}, list)).rows[0].findings.length;
    await expect(asActor(svc, () => sync({ schemaVersion: "2.0", findings: [] })))
      .rejects.toThrow(/schemaVersion/);
    await expect(asActor(svc, () => sync({
      schemaVersion: "1.0", findings: [finding("finding_d"), finding("finding_d")],
    }))).rejects.toThrow(/duplicate/);
    await expect(asActor(svc, () => sync({
      schemaVersion: "1.0", findings: [finding("finding_e", { status: "bogus" })],
    }))).rejects.toThrow(/known status/);
    await expect(asActor(svc, () => sync({
      schemaVersion: "1.0",
      findings: Array.from({ length: 501 }, (_, i) => finding(`finding_${i}`)),
    }))).rejects.toThrow(/500-finding/);
    const after = (await asActor({}, list)).rows[0].findings.length;
    expect(after).toBe(before);
  });
});
