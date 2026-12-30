// Fix-forward for PR #980 post-merge re-review residuals: installs
// 20261229235900 + 20261230010000, creates a decided row through the
// old unbound apply, then installs 20261230020000 in PGlite and
// proves with direct RPC negative controls that (1) decisions are
// bound to the exact content revision the reviewer saw -- a stale
// revision refuses, the old two-argument apply is gone, a
// content-changing sync resets the decision to 'new' with no
// decider, and a content-identical re-sync (detectedAt moved only)
// preserves it; (2) whitespace validation is JS-parity -- tab,
// newline, NBSP-only and padded strings refuse at the sync boundary
// exactly as findingContracts.mjs refuses them.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const originalSql = readFileSync(
  new URL("../20261229235900_forge_ui_improvement_proposals.sql", import.meta.url),
  "utf8",
);
const fix979Sql = readFileSync(
  new URL("../20261230010000_forge_ui_proposals_sync_hardening_fix979.sql", import.meta.url),
  "utf8",
);
const fix980Sql = readFileSync(
  new URL("../20261230020000_forge_ui_proposals_revision_binding_fix980.sql", import.meta.url),
  "utf8",
);

const PROGRAMMER_UID = "11111111-1111-1111-1111-111111111111";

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
  await db.exec(fix979Sql);
  // Pre-fix980 state: a decided row created through the old unbound
  // two-argument apply, so the migration's backfill is exercised on
  // a row that already carries a human decision.
  await asActor(SVC, () => sync({ schemaVersion: "1.0", findings: [finding("legacy_1")] }));
  await asActor({}, () => db.query(
    "select public.forge_ui_proposal_apply_action($1, $2) as finding",
    ["legacy_1", "approve_preview"],
  ));
  await db.exec(fix980Sql);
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
const apply = (id, action, revision) => db.query(
  "select public.forge_ui_proposal_apply_action($1, $2, $3) as finding",
  [id, action, revision],
);
const listedById = async () => {
  const { rows } = await asActor({}, list);
  return new Map(rows[0].findings.map((f) => [f.findingId, f]));
};

describe("fix980 revision binding + whitespace parity", () => {
  it("backfills content_revision on a pre-existing decided row and lists it", async () => {
    const byId = await listedById();
    const legacy = byId.get("legacy_1");
    expect(legacy.status).toBe("preview_approved");
    expect(legacy.contentRevision).toMatch(/^[0-9a-f]{32}$/);
    const { rows } = await db.query(
      "select content_revision, updated_by from public.forge_ui_improvement_proposals where finding_id = 'legacy_1'",
    );
    expect(rows[0].content_revision).toBe(legacy.contentRevision);
    expect(rows[0].updated_by).toBe(PROGRAMMER_UID);
  });

  it("content-identical re-sync (detectedAt moved only) preserves the decision and revision", async () => {
    const before = (await listedById()).get("legacy_1");
    await asActor(SVC, () => sync({
      schemaVersion: "1.0",
      findings: [finding("legacy_1", { detectedAt: "2026-12-30T00:00:00.000Z" })],
    }));
    const after = (await listedById()).get("legacy_1");
    expect(after.status).toBe("preview_approved");
    expect(after.contentRevision).toBe(before.contentRevision);
    expect(after.detectedAt).toBe("2026-12-30T00:00:00.000Z");
  });

  it("content-changing sync resets the decision to 'new', clears the decider, and rotates the revision", async () => {
    const before = (await listedById()).get("legacy_1");
    await asActor(SVC, () => sync({
      schemaVersion: "1.0",
      findings: [finding("legacy_1", { explanation: "changed content nobody reviewed" })],
    }));
    const after = (await listedById()).get("legacy_1");
    expect(after.status).toBe("new");
    expect(after.explanation).toBe("changed content nobody reviewed");
    expect(after.contentRevision).not.toBe(before.contentRevision);
    const { rows } = await db.query(
      "select status, updated_by from public.forge_ui_improvement_proposals where finding_id = 'legacy_1'",
    );
    expect(rows[0].status).toBe("new");
    expect(rows[0].updated_by).toBeNull();
  });

  it("stale-revision approval refuses; the current revision decides (negative control)", async () => {
    await asActor(SVC, () => sync({ schemaVersion: "1.0", findings: [finding("bound_1")] }));
    const seen = (await listedById()).get("bound_1");
    // Content changes after the reviewer loaded the panel.
    await asActor(SVC, () => sync({
      schemaVersion: "1.0",
      findings: [finding("bound_1", { proposedImprovement: "different fix" })],
    }));
    await expect(asActor({}, () => apply("bound_1", "approve_preview", seen.contentRevision)))
      .rejects.toThrow(/changed since you loaded it/);
    await expect(asActor({}, () => apply("bound_1", "approve_preview", null)))
      .rejects.toThrow(/changed since you loaded it/);
    await expect(asActor({}, () => apply("bound_1", "approve_preview", "0".repeat(32))))
      .rejects.toThrow(/changed since you loaded it/);
    // Nothing was decided by the stale attempts.
    expect((await listedById()).get("bound_1").status).toBe("new");
    // The revision the reviewer actually sees now decides, and the
    // response carries the same revision back.
    const current = (await listedById()).get("bound_1");
    const { rows } = await asActor({}, () => apply("bound_1", "approve_preview", current.contentRevision));
    expect(rows[0].finding.status).toBe("preview_approved");
    expect(rows[0].finding.contentRevision).toBe(current.contentRevision);
  });

  it("the old unbound two-argument apply no longer exists", async () => {
    await expect(asActor({}, () => db.query(
      "select public.forge_ui_proposal_apply_action($1, $2) as finding",
      ["bound_1", "reject"],
    ))).rejects.toThrow();
    expect((await listedById()).get("bound_1").status).toBe("preview_approved");
  });

  it("whitespace-only (tab/newline/NBSP/unicode) and padded strings refuse in sync, both callers", async () => {
    const before = await listedById();
    const badFindings = [
      finding("ws_tab", { explanation: "\t\n" }),
      finding("ws_nbsp", { explanation: "\u00a0" }),
      finding("ws_unicode", { proposedImprovement: "\u2000\u2001\u3000" }),
      finding("ws_bom", { rollbackDescription: "\ufeff" }),
      finding("ws_padded", { application: " 409 Marketplace FORGE " }),
      finding("ws_padded_id", { findingId: " ws_padded_id" }),
      finding("ws_padded_route", { routePath: "/ " }),
      finding("ws_tab_entry", { validationRequirements: ["\t"] }),
      finding("ws_padded_entry", { probableSourceFiles: [" src/app/page.js"] }),
      finding("ws_component", { affectedComponent: "\n" }),
      finding("ws_padded_component", { affectedComponent: " button " }),
    ];
    for (const bad of badFindings) {
      const manifest = { schemaVersion: "1.0", findings: [bad] };
      await expect(asActor(SVC, () => sync(manifest))).rejects.toThrow(/must be a non-empty/);
      await expect(asActor({}, () => sync(manifest))).rejects.toThrow(/must be a non-empty/);
    }
    const after = await listedById();
    expect(after.size).toBe(before.size);
    for (const bad of badFindings) expect(after.has(bad.findingId.trim())).toBe(false);
  });

  it("the table itself refuses a whitespace-only or padded finding_id (direct insert)", async () => {
    for (const badId of ["\t", "\u00a0", " padded_id "]) {
      await expect(db.query(
        `insert into public.forge_ui_improvement_proposals
           (finding_id, schema_version, status, finding, content_revision)
         values ($1, '1.0', 'new',
                 jsonb_build_object('findingId', $1::text, 'status', 'new'),
                 repeat('0', 32))`,
        [badId],
      )).rejects.toThrow(/finding_id_trimmed/);
    }
  });

  it("internal helpers are not executable by API roles; service_role still cannot apply", async () => {
    await expect(asActor({}, () => db.query(
      "select public.forge_ui_string_is_trimmed_nonempty('x')",
    ))).rejects.toThrow(/permission denied/);
    await expect(asActor(SVC, () => db.query(
      "select public.forge_ui_finding_content_revision('{}'::jsonb)",
    ))).rejects.toThrow(/permission denied/);
    const current = (await listedById()).get("bound_1");
    await expect(asActor(SVC, () => apply("bound_1", "reject", current.contentRevision)))
      .rejects.toThrow(/permission denied/);
  });
});
