// Milestone functional sub-items seed (20261212210000) — migration proof.
//
// Slice 9 (20261111000000) seeded only the 14 master milestones. This
// seed adds the 346 functional sub-items under them. Applies the
// shipped slice-9 SQL then the shipped seed SQL in PGlite (real
// PostgreSQL) and proves:
//   (1) 346 sub-items per owner with active Standard masters, with
//       per-parent counts matching the source backbone;
//   (2) every sub-item is is_master = false and its
//       parent_milestone_number resolves to an active master;
//   (3) every sub-item carries High/Medium/Low offsets; distinct-
//       offset and week-based rows keep their own values;
//   (4) idempotency: a second run inserts 0 rows; a pre-existing
//       active sub-item number is skipped and left untouched; a
//       retired sub-item is NOT resurrected — any existing number
//       (active or retired) is skipped, preserving owner retirement
//       intent, and the historical retired row is left unchanged;
//   (5) an owner without Standard masters receives nothing;
//   (5b) partial master set: an owner with some masters retired or
//       missing receives only the sub-items whose matching master is
//       active — no orphaned rows, retired masters never recreated;
//   (6) instantiation produces masters + sub-items (360) with planned
//       dates computed from each row's own offset, including a
//       week-based milestone-13 sub-item and a negative-offset
//       closeout sub-item;
//   (7) genericization: the shipped migration text contains none of
//       the source's proprietary terms (denylist scan).
//
// Fixture mirrors src/application/work-management/
// milestones.migration.test.js (uuid auth.uid(), Supabase-like default
// privileges) so this suite proves the migration text under
// production-like defaults.

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const SLICE9_PATH = new URL("../20261111000000_forge_work_package_milestones_slice9.sql", import.meta.url);
const SEED_PATH = new URL("../20261212210000_forge_work_milestone_subitems_seed.sql", import.meta.url);

const slice9Sql = readFileSync(SLICE9_PATH, "utf8");
const seedSql = readFileSync(SEED_PATH, "utf8");

const OWNER_A = "11111111-1111-4111-8111-111111111111";
const OWNER_B = "22222222-2222-4222-8222-222222222222";
const OWNER_LATE = "55555555-5555-4555-8555-555555555555";
const OWNER_PARTIAL = "66666666-6666-4666-8666-666666666666";

const EXPECTED_PER_PARENT = {
  1: 12, 2: 16, 3: 15, 4: 24, 5: 16, 6: 35, 7: 11,
  8: 15, 9: 19, 10: 74, 11: 36, 12: 26, 13: 33, 14: 14,
};
const EXPECTED_TOTAL = 346;

const PREREQ_SQL = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin;
  alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
  create schema auth;
  create or replace function auth.uid() returns uuid language sql stable as $$
    select current_setting('app.test_uid', true)::uuid
  $$;
  create table workspace_members (
    owner_id text not null,
    member_user_id uuid not null,
    status text not null,
    role text not null
  );
  create or replace function public.has_workspace_access(p_owner_id text)
  returns boolean language sql stable security definer
  set search_path = public set row_security = off as $$
    select p_owner_id = auth.uid()::text
      or exists (
        select 1 from workspace_members
        where owner_id = p_owner_id
          and member_user_id = auth.uid()
          and status = 'active'
          and role = 'co_owner'
      );
  $$;
  revoke all on function public.has_workspace_access(text) from public;
  grant execute on function public.has_workspace_access(text) to authenticated;
  create table forge_work_packages (
    owner_id text not null,
    id text not null,
    status text not null default 'in_progress',
    primary key (owner_id, id)
  );
  grant select on forge_work_packages to authenticated;
`;

async function count(db, sql) {
  const { rows } = await db.query(sql);
  return Number(rows[0].n);
}

describe("20261212210000 milestone sub-items seed", () => {
  let db;

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(PREREQ_SQL);
    await db.exec(`
      insert into forge_work_packages (owner_id, id, status) values
        ('${OWNER_A}', 'pkg_a', 'in_progress'),
        ('${OWNER_B}', 'pkg_b', 'in_progress');
    `);
    await db.exec(slice9Sql);
    // Owner B pre-creates a custom active sub-item 1.01 before the seed:
    // the seed must skip it and leave the custom definition untouched.
    await db.exec(`
      insert into forge_work_milestone_templates
        (owner_id, id, template_name, milestone_number, is_master,
         parent_milestone_number, description, responsibility_role,
         department, duration_unit, version, created_by, updated_by)
      values
        ('${OWNER_B}', 'forge_wmt_custom101', 'Standard', 1.01, false,
         1, 'Custom owner sub-item', 'Planner', 'Planning', 'months',
         1, 'test', 'test');
      insert into forge_work_milestone_template_complexity_offsets
        (owner_id, id, template_milestone_id, complexity_tier, months_from_anchor)
      values
        ('${OWNER_B}', 'forge_wmo_c1', 'forge_wmt_custom101', 'High', 99),
        ('${OWNER_B}', 'forge_wmo_c2', 'forge_wmt_custom101', 'Medium', 98),
        ('${OWNER_B}', 'forge_wmo_c3', 'forge_wmt_custom101', 'Low', 97);
    `);
    await db.exec(seedSql);
  }, 120000);

  it("seeds 346 sub-items with per-parent counts matching the backbone", async () => {
    expect(await count(db, `
      select count(*)::int as n from forge_work_milestone_templates
      where owner_id = '${OWNER_A}' and template_name = 'Standard'
        and not is_master and retired_at is null
    `)).toBe(EXPECTED_TOTAL);

    const { rows } = await db.query(`
      select parent_milestone_number::int as p, count(*)::int as n
      from forge_work_milestone_templates
      where owner_id = '${OWNER_A}' and template_name = 'Standard'
        and not is_master and retired_at is null
      group by parent_milestone_number
    `);
    const got = Object.fromEntries(rows.map((r) => [r.p, r.n]));
    expect(got).toEqual(EXPECTED_PER_PARENT);
  });

  it("links every sub-item to an active master", async () => {
    expect(await count(db, `
      select count(*)::int as n
      from forge_work_milestone_templates s
      where s.owner_id = '${OWNER_A}' and not s.is_master and s.retired_at is null
        and not exists (
          select 1 from forge_work_milestone_templates m
          where m.owner_id = s.owner_id and m.template_name = s.template_name
            and m.is_master and m.retired_at is null
            and m.milestone_number = s.parent_milestone_number
        )
    `)).toBe(0);
  });

  it("gives every sub-item all three tier offsets plus a create revision", async () => {
    expect(await count(db, `
      select count(*)::int as n
      from forge_work_milestone_templates s
      where s.owner_id = '${OWNER_A}' and not s.is_master and s.retired_at is null
        and (select count(*) from forge_work_milestone_template_complexity_offsets o
             where o.owner_id = s.owner_id and o.template_milestone_id = s.id) <> 3
    `)).toBe(0);
    expect(await count(db, `
      select count(*)::int as n
      from forge_work_milestone_templates s
      where s.owner_id = '${OWNER_A}' and not s.is_master and s.retired_at is null
        and not exists (
          select 1 from forge_work_milestone_template_revisions r
          where r.owner_id = s.owner_id and r.template_milestone_id = s.id
            and r.action = 'create' and r.version = 1
        )
    `)).toBe(0);
  });

  it("preserves distinct offsets, week-based rows, and stewardship flags", async () => {
    // 8.145 carries offsets distinct from master 8 (14/12/4).
    const { rows: distinct } = await db.query(`
      select o.complexity_tier, o.months_from_anchor::int as m
      from forge_work_milestone_templates s
      join forge_work_milestone_template_complexity_offsets o
        on o.owner_id = s.owner_id and o.template_milestone_id = s.id
      where s.owner_id = '${OWNER_A}' and s.milestone_number = 8.145
      order by o.complexity_tier
    `);
    expect(distinct.length).toBe(3);
    // Ordered by tier name (High, Low, Medium): 12 / 4 / 8 — distinct
    // from master 8's 14 / 4 / 12.
    expect(distinct.map((r) => r.m)).toEqual([12, 4, 8]);

    // Milestone 13's family is week-based.
    expect(await count(db, `
      select count(*)::int as n from forge_work_milestone_templates
      where owner_id = '${OWNER_A}' and not is_master and retired_at is null
        and parent_milestone_number = 13 and duration_unit = 'weeks'
    `)).toBe(EXPECTED_PER_PARENT[13]);
    expect(await count(db, `
      select count(*)::int as n from forge_work_milestone_templates
      where owner_id = '${OWNER_A}' and not is_master and retired_at is null
        and parent_milestone_number <> 13 and duration_unit <> 'months'
    `)).toBe(0);

    // 58 sub-items carry the source's stewardship-tracked flag.
    expect(await count(db, `
      select count(*)::int as n from forge_work_milestone_templates
      where owner_id = '${OWNER_A}' and not is_master and retired_at is null
        and stewardship_flag
    `)).toBe(58);
  });

  it("skips a pre-existing active sub-item number and leaves it untouched", async () => {
    const { rows } = await db.query(`
      select description from forge_work_milestone_templates
      where owner_id = '${OWNER_B}' and milestone_number = 1.01 and retired_at is null
    `);
    expect(rows).toEqual([{ description: "Custom owner sub-item" }]);
    // Owner B still receives every other sub-item.
    expect(await count(db, `
      select count(*)::int as n from forge_work_milestone_templates
      where owner_id = '${OWNER_B}' and not is_master and retired_at is null
    `)).toBe(EXPECTED_TOTAL);
  });

  it("is idempotent: a second run inserts 0 rows", async () => {
    const before = await count(db, `
      select count(*)::int as n from forge_work_milestone_templates
      where owner_id = '${OWNER_A}'
    `);
    await db.exec(seedSql);
    const after = await count(db, `
      select count(*)::int as n from forge_work_milestone_templates
      where owner_id = '${OWNER_A}'
    `);
    expect(after).toBe(before);
  });

  it("never resurrects a retired sub-item (retired-skip semantics)", async () => {
    // Owner B retires sub-item 2.01; a re-run must preserve that
    // retirement intent: no new active replacement, and the
    // historical retired row stays byte-identical.
    await db.exec(`
      update forge_work_milestone_templates
      set retired_at = now(), retired_by = 'test', version = 2
      where owner_id = '${OWNER_B}' and milestone_number = 2.01 and retired_at is null
    `);
    const { rows: before } = await db.query(`
      select id, version, retired_at::text as retired_at, retired_by, description
      from forge_work_milestone_templates
      where owner_id = '${OWNER_B}' and milestone_number = 2.01
    `);
    expect(before.length).toBe(1);

    await db.exec(seedSql);

    // No active replacement was seeded.
    expect(await count(db, `
      select count(*)::int as n from forge_work_milestone_templates
      where owner_id = '${OWNER_B}' and milestone_number = 2.01 and retired_at is null
    `)).toBe(0);
    // The historical retired row is unchanged (same row, no rewrite).
    const { rows: after } = await db.query(`
      select id, version, retired_at::text as retired_at, retired_by, description
      from forge_work_milestone_templates
      where owner_id = '${OWNER_B}' and milestone_number = 2.01
    `);
    expect(after).toEqual(before);
    // Owner B's active sub-item count reflects the retirement.
    expect(await count(db, `
      select count(*)::int as n from forge_work_milestone_templates
      where owner_id = '${OWNER_B}' and not is_master and retired_at is null
    `)).toBe(EXPECTED_TOTAL - 1);
  });

  it("gives nothing to an owner without Standard masters", async () => {
    await db.exec(`
      insert into forge_work_packages (owner_id, id, status)
      values ('${OWNER_LATE}', 'pkg_late', 'in_progress')
    `);
    await db.exec(seedSql);
    expect(await count(db, `
      select count(*)::int as n from forge_work_milestone_templates
      where owner_id = '${OWNER_LATE}'
    `)).toBe(0);
  });

  it("instantiates masters + sub-items with per-row planned dates", async () => {
    await db.exec(`set role authenticated; set app.test_uid = '${OWNER_A}';`);
    let rows;
    try {
      ({ rows } = await db.query(`
        select milestone_number::float as n, is_master,
               planned_date::text as planned
        from forge_work_milestones_instantiate(
          '${OWNER_A}', 'pkg_a', 'Standard', '2027-10-01', 'High')
        order by milestone_number
      `));
    } finally {
      await db.exec(`reset role;`);
    }
    expect(rows.length).toBe(14 + EXPECTED_TOTAL);
    const byNumber = new Map(rows.map((r) => [r.n, r]));
    // Master 1: 36 months before anchor.
    expect(byNumber.get(1).planned).toBe("2024-10-01");
    // Sub-item 1.01 shares the master's 36-month High offset.
    expect(byNumber.get(1.01).planned).toBe("2024-10-01");
    // Sub-item 13.01: 2 weeks before anchor.
    expect(byNumber.get(13.01).planned).toBe("2027-09-17");
    // Closeout sub-item 14.12: 3 months AFTER the anchor (offset -3).
    expect(byNumber.get(14.12).planned).toBe("2028-01-01");
    // Every instantiated sub-item kept is_master = false.
    expect(rows.filter((r) => !r.is_master).length).toBe(EXPECTED_TOTAL);
  });

  it("seeds only under active masters for a partial master set", async () => {
    // Owner with a full slice-9 master set, then masters 5 and 13
    // retired and master 7 removed outright (missing). The seed must
    // add sub-items only under the 11 active masters: no orphans, no
    // recreated masters.
    await db.exec(`
      insert into forge_work_packages (owner_id, id, status)
      values ('${OWNER_PARTIAL}', 'pkg_partial', 'in_progress')
    `);
    await db.exec(slice9Sql);
    expect(await count(db, `
      select count(*)::int as n from forge_work_milestone_templates
      where owner_id = '${OWNER_PARTIAL}' and is_master and retired_at is null
    `)).toBe(14);

    await db.exec(`
      update forge_work_milestone_templates
      set retired_at = now(), retired_by = 'test', version = 2
      where owner_id = '${OWNER_PARTIAL}' and is_master
        and milestone_number in (5, 13) and retired_at is null;
      delete from forge_work_milestone_template_complexity_offsets
      where owner_id = '${OWNER_PARTIAL}' and template_milestone_id in (
        select id from forge_work_milestone_templates
        where owner_id = '${OWNER_PARTIAL}' and is_master and milestone_number = 7
      );
      delete from forge_work_milestone_template_revisions
      where owner_id = '${OWNER_PARTIAL}' and template_milestone_id in (
        select id from forge_work_milestone_templates
        where owner_id = '${OWNER_PARTIAL}' and is_master and milestone_number = 7
      );
      delete from forge_work_milestone_templates
      where owner_id = '${OWNER_PARTIAL}' and is_master and milestone_number = 7;
    `);

    await db.exec(seedSql);

    // Only sub-items under the 11 active masters were seeded.
    const expectedPartial =
      EXPECTED_TOTAL - EXPECTED_PER_PARENT[5] - EXPECTED_PER_PARENT[7] - EXPECTED_PER_PARENT[13];
    expect(await count(db, `
      select count(*)::int as n from forge_work_milestone_templates
      where owner_id = '${OWNER_PARTIAL}' and not is_master and retired_at is null
    `)).toBe(expectedPartial);
    expect(await count(db, `
      select count(*)::int as n from forge_work_milestone_templates
      where owner_id = '${OWNER_PARTIAL}' and not is_master
        and parent_milestone_number in (5, 7, 13)
    `)).toBe(0);
    // No orphaned rows: every seeded sub-item resolves to an active master.
    expect(await count(db, `
      select count(*)::int as n
      from forge_work_milestone_templates s
      where s.owner_id = '${OWNER_PARTIAL}' and not s.is_master and s.retired_at is null
        and not exists (
          select 1 from forge_work_milestone_templates m
          where m.owner_id = s.owner_id and m.template_name = s.template_name
            and m.is_master and m.retired_at is null
            and m.milestone_number = s.parent_milestone_number
        )
    `)).toBe(0);
    // Masters were not recreated: 13 master rows remain (7 deleted),
    // 11 active, the two retired masters still retired.
    expect(await count(db, `
      select count(*)::int as n from forge_work_milestone_templates
      where owner_id = '${OWNER_PARTIAL}' and is_master
    `)).toBe(13);
    expect(await count(db, `
      select count(*)::int as n from forge_work_milestone_templates
      where owner_id = '${OWNER_PARTIAL}' and is_master and retired_at is null
    `)).toBe(11);
    expect(await count(db, `
      select count(*)::int as n from forge_work_milestone_templates
      where owner_id = '${OWNER_PARTIAL}' and is_master and retired_at is not null
    `)).toBe(2);
  });

  it("contains no proprietary source terms (genericization scan)", () => {
    const denylist = [
      "XOM", "BTAP", "TASC", "BAP", "AES", "P3E", "TBM", "RLT", "ESDP",
      "BTES", "BEO", "RATW", "WON", "EIL", "GRS", "Tabware", "GEMS",
      "CDMS", "Exxon", "Loc Worked", "?????", "SLS", "PDG", "OSD", "SEP",
      // Round-1 cleanup: proprietary systems/acronyms, site-specific
      // locations, and source abbreviations replaced with generic terms.
      "BestNet", "RBWS", "TAEB", "HBR", "IMPACT", "UMI", "Zone 9",
      "SU/SD", "S/U-S/D", "S/D-S/U", "SD/TA", "S/TA", "Super-Major",
      "mtce", "5YP", "LME", "ROTE", "RIT", "EOL", "cap/exp", "CER",
      "G2", "G3",
    ];
    for (const term of denylist) {
      const re = new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
      expect(re.test(seedSql), `proprietary term present: ${term}`).toBe(false);
    }
    // Editorial artifacts: doubled question marks, stewardship-review
    // numbering, capital-gate dollar brackets, milestone shorthand,
    // and startup/shutdown slash abbreviations.
    expect(/\?{2,}/.test(seedSql), "editorial question marks present").toBe(false);
    expect(/Stewardship #\d/.test(seedSql), "stewardship numbering present").toBe(false);
    expect(/\$\d/.test(seedSql), "dollar bracket present").toBe(false);
    expect(/\bMS #\d/.test(seedSql), "milestone shorthand present").toBe(false);
    expect(/\bS\/D\b/.test(seedSql), "S/D abbreviation present").toBe(false);
    expect(/\bS\/U\b/.test(seedSql), "S/U abbreviation present").toBe(false);
  });
});
