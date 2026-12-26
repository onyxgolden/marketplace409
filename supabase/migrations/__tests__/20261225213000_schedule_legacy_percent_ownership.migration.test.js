// Fix-forward for #891 (ChatGPT post-merge NEEDS CHANGES, Dec 25 2026): the legacy
// wbs.activities write arm (section 8b of 20261222020000) admitted an activity whose id was
// absent from board.blocks, conflicted with an extant Gantt-placed row, preserved its lane,
// and overwrote its relational percent_complete unconditionally. A revision check rejects
// stale revisions, not a legacy-shaped payload at the CURRENT revision -- so an old cached
// bundle saving after relational progress/placement of the same identity clobbered progress.
//
// This contract runs the REAL migration SQL chain (20261110060000 -> 20261222020000 ->
// 20261225213000) and the REAL save_schedule_project_board RPC on PGlite. No seam is mocked:
// the percent write being protected is a direct schedule_blocks update, exactly what the
// progress PATCH route does. A second PGlite instance stops at 20261222020000 (the pre-fix
// SQL) as the permanent negative control proving these assertions detect the defect.
// File-only migration: applying it to production is Jason's separate word.
import { readFileSync } from "node:fs";
import { describe, it, expect, beforeAll } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const priorSql = readFileSync(new URL("../20261110060000_convert_scheduling_policies_to_workspace_access.sql", import.meta.url), "utf8");
const unifySql = readFileSync(new URL("../20261222020000_schedule_unify_activity_blocks.sql", import.meta.url), "utf8");
const fixSql = readFileSync(new URL("../20261225213000_schedule_legacy_percent_ownership.sql", import.meta.url), "utf8");
const fixSqlNoComments = fixSql.replace(/--.*$/gm, "");

describe("fix migration file -- static shape", () => {
  it("redefines ONLY sync_schedule_project_from_board", () => {
    expect(fixSqlNoComments).toContain("create or replace function sync_schedule_project_from_board(p_owner_id text, p_project_id text)");
    expect(fixSqlNoComments).not.toContain("create or replace function save_schedule_project_board(");
    expect((fixSqlNoComments.match(/create or replace function/g) || []).length).toBe(1);
  });

  it("guards percent_complete on the EXISTING row's lane in both admitted arms", () => {
    // Unified arm: board percent only when the row was never placed AND stays unplaced.
    expect(fixSqlNoComments).toContain(
      "percent_complete = case when excluded.lane_id is null and schedule_blocks.lane_id is null then excluded.percent_complete else schedule_blocks.percent_complete end",
    );
    // Legacy 8b arm: board percent only when the extant row has no lane.
    expect(fixSqlNoComments).toContain(
      "percent_complete = case when schedule_blocks.lane_id is null then excluded.percent_complete else schedule_blocks.percent_complete end",
    );
    // The unguarded legacy overwrite is gone.
    expect(fixSqlNoComments).not.toContain("percent_complete = excluded.percent_complete");
  });
});

// --- Behavioral proof on PGlite -------------------------------------------

const SETUP_SQL = `
  create role authenticated;
  create role anon;
  create role service_role;
  create schema auth;

  create function test_actor_uuid(label text)
  returns uuid language sql immutable as $$
    select (
      substr(md5(label), 1, 8) || '-' ||
      substr(md5(label), 9, 4) || '-' ||
      substr(md5(label), 13, 4) || '-' ||
      substr(md5(label), 17, 4) || '-' ||
      substr(md5(label), 21, 12)
    )::uuid
  $$;

  create function auth.uid()
  returns uuid language sql stable as $$
    select case
      when nullif(current_setting('test.actor', true), '') is null then null
      else test_actor_uuid(current_setting('test.actor', true))
    end
  $$;

  create table workspace_members (
    owner_id text not null, member_user_id uuid not null, status text not null, role text not null,
    primary key (owner_id, member_user_id)
  );
  grant select on workspace_members to authenticated;

  create function has_workspace_access(p_owner_id text)
  returns boolean language sql stable security definer set search_path = public as $$
    select p_owner_id = current_setting('test.actor', true)
        or exists (
          select 1 from workspace_members
          where owner_id = p_owner_id and member_user_id = auth.uid()
            and status = 'active' and role = 'co_owner'
        )
  $$;
  create function has_workspace_access(p_owner_id uuid)
  returns boolean language sql stable security definer set search_path = public as $$
    select has_workspace_access(p_owner_id::text)
  $$;

  create table forge_scheduling_projects (
    owner_id text not null, id text not null, project_name text, project_type text,
    start_date date, end_date date, board jsonb, is_public boolean not null default false,
    updated_at timestamptz not null default now(), primary key (owner_id, id)
  );
  create table schedule_calendars (
    owner_id text not null, id text not null, schedule_project_id text, name text,
    working_days jsonb, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
    primary key (owner_id, id)
  );
  create table schedule_calendar_holidays (owner_id text not null, id text not null, primary key (owner_id, id));
  create table schedule_projects (
    owner_id text not null, id text not null, name text, project_type text, template_id text,
    start_date date, end_date date, is_public boolean not null default false, next_id int,
    next_task_number int, client_metadata jsonb, default_calendar_id text, board_revision bigint,
    created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
    primary key (owner_id, id)
  );
  create table schedule_wbs_nodes (
    owner_id text not null, id text not null, schedule_project_id text, parent_id text, code text,
    name text, sort_order int, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
    primary key (owner_id, id)
  );
  create table schedule_blackout_windows (
    owner_id text not null, id text not null, schedule_project_id text, label text,
    start_date date, end_date date, created_at timestamptz not null default now(), primary key (owner_id, id)
  );
  create table schedule_lanes (
    owner_id text not null, id text not null, schedule_project_id text, name text, color text,
    calendar_id text, sort_order int, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
    primary key (owner_id, id)
  );
  create table schedule_blocks (
    owner_id text not null, id text not null, task_code text, schedule_project_id text, lane_id text,
    wbs_node_id text, label text, category text, block_type text, start_date date, duration_days int not null default 0,
    percent_complete int, font_size numeric, text_color text, bold boolean, sort_order int,
    created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
    primary key (owner_id, id)
  );
  create table schedule_dependencies (
    owner_id text not null, id text not null, predecessor_id text, successor_id text,
    relationship_type text, lag_days int, created_at timestamptz not null default now(), primary key (owner_id, id)
  );
  create table schedule_hammock_anchors (
    owner_id text not null, id text not null, hammock_block_id text, primary key (owner_id, id)
  );
  create table schedule_baselines (owner_id text not null, id text not null, primary key (owner_id, id));
  create table schedule_baseline_blocks (owner_id text not null, id text not null, primary key (owner_id, id));
  create table schedule_resources (owner_id text not null, id text not null, primary key (owner_id, id));
  create table schedule_cost_accounts (owner_id text not null, id text not null, primary key (owner_id, id));
  create table schedule_resource_assignments (
    owner_id text not null, id text not null, block_id text, primary key (owner_id, id)
  );
  create table schedule_expenses (
    owner_id text not null, id text not null, block_id text, primary key (owner_id, id)
  );

  ${[
    "forge_scheduling_projects", "schedule_calendars", "schedule_calendar_holidays", "schedule_projects",
    "schedule_wbs_nodes", "schedule_blackout_windows", "schedule_lanes", "schedule_blocks",
    "schedule_dependencies", "schedule_hammock_anchors", "schedule_baselines", "schedule_baseline_blocks",
    "schedule_resources", "schedule_cost_accounts", "schedule_resource_assignments", "schedule_expenses",
  ].map((t) => `
  alter table ${t} enable row level security;
  alter table ${t} force row level security;
  create policy "${t}_owner_all" on ${t} for all to authenticated
    using (has_workspace_access(owner_id)) with check (has_workspace_access(owner_id));
  grant select, insert, update, delete on ${t} to authenticated;
  `).join("\n")}
`;

function makeHarness(db) {
  const query = async (sql) => (await db.query(sql)).rows;
  const exec = async (sql) => { await db.exec(sql); };
  const asActor = async (label, fn) => {
    await exec(`select set_config('test.actor', '${label}', false);`);
    await exec(`set role authenticated;`);
    try { return await fn(); } finally { await exec(`reset role;`); }
  };
  return { query, exec, asActor };
}

let fixed;   // prior + #891 unify + this fix
let broken;  // prior + #891 unify only (pre-fix SQL, negative control)

beforeAll(async () => {
  const fixedDb = new PGlite();
  fixed = makeHarness(fixedDb);
  await fixed.exec(SETUP_SQL);
  await fixed.exec(priorSql);
  await fixed.exec(unifySql);
  await fixed.exec(fixSql);

  const brokenDb = new PGlite();
  broken = makeHarness(brokenDb);
  await broken.exec(SETUP_SQL);
  await broken.exec(priorSql);
  await broken.exec(unifySql);
}, 120000);

// One identity, "act1": placed on the Gantt (lane1) AND WBS-assigned (wbs1) in the unified
// board a current bundle sends. schemaVersion 2, day-precise fields.
function unifiedBoard(overrides = {}) {
  return {
    id: "p1", projectName: "Fix891", templateId: "capital", schemaVersion: 2,
    startDate: "2027-01-04", endDate: "2027-06-30", weekWidth: 90,
    lanes: [{ id: "lane1", name: "Field", calendarId: null }],
    categoryNames: {}, starterChips: [], customChips: [],
    blocks: [{
      id: "act1", taskCode: "A1010", laneId: "lane1", wbsId: "wbs1", label: "Footings",
      category: "field", milestone: false, startOffsetDays: 0, durationDays: 7,
      percentComplete: 0, fontSize: 12, textColor: null, bold: true, sortOrder: 0,
    }],
    dependencies: [], calendars: [], defaultCalendarId: null, blackoutWindows: [],
    wbs: { nodes: [{ id: "wbs1", code: "1", name: "Phase 1", parentId: null, order: 0 }], activities: [] },
    nextId: 2, nextTaskNumber: 1020,
    ...overrides,
  };
}

// The same board as an OLD cached bundle sends it: act1 lives only in wbs.activities,
// absent from blocks, carrying that bundle's stale percentComplete. Lane and WBS node are
// still present (the old bundle holds the whole board; only the activity shape is legacy).
function legacyBoard(overrides = {}) {
  const board = unifiedBoard();
  return {
    ...board,
    blocks: [],
    wbs: {
      nodes: board.wbs.nodes,
      activities: [{
        id: "act1", code: "A1010", wbsId: "wbs1", name: "Footings (renamed in old bundle)",
        durationDays: 21, percentComplete: 10, order: 0,
      }],
    },
    ...overrides,
  };
}

async function seedAndSave(h, owner, board, expectedRevision) {
  return h.asActor(owner, async () => {
    const rows = await h.query(
      `select * from save_schedule_project_board('${owner}', 'p1', '${JSON.stringify(board)}'::jsonb, ${expectedRevision});`,
    );
    return rows[0].board_revision;
  });
}

async function seedProject(h, owner) {
  await h.asActor(owner, async () => {
    await h.exec(`insert into forge_scheduling_projects (owner_id, id, project_name, project_type, board, is_public)
      values ('${owner}', 'p1', 'Fix891', 'capital', '{}'::jsonb, false);`);
    await h.exec(`insert into schedule_projects (owner_id, id, name, board_revision)
      values ('${owner}', 'p1', 'Fix891', 0) on conflict do nothing;`);
  });
}

async function placedRowWithProgress(h, owner) {
  await seedProject(h, owner);
  // Current bundle: unified save places act1 (revision 0 -> 1).
  expect(await seedAndSave(h, owner, unifiedBoard(), 0)).toBe(1);
  // Progress PATCH route writes percent directly to the relational row, outside board jsonb.
  await h.exec(`update schedule_blocks set percent_complete = 77 where owner_id = '${owner}' and id = 'p1_act1';`);
}

describe("legacy-shaped payload at the current revision vs relational percent", () => {
  it("NEGATIVE CONTROL (pre-fix SQL): legacy save at current revision clobbers placed percent 77 -> 10", async () => {
    await placedRowWithProgress(broken, "broken_owner");
    // Old bundle holds the CURRENT revision (1): the revision check passes, 8b overwrites.
    expect(await seedAndSave(broken, "broken_owner", legacyBoard(), 1)).toBe(2);
    const rows = await broken.query(
      `select lane_id, percent_complete from schedule_blocks where owner_id = 'broken_owner' and id = 'p1_act1';`,
    );
    expect(rows[0].lane_id).toBe("p1_lane1");
    expect(rows[0].percent_complete).toBe(10); // the defect, reproduced on real SQL
  });

  it("FIX: legacy save at current revision is accepted, percent preserved, pending edits kept", async () => {
    await placedRowWithProgress(fixed, "fixed_owner");
    expect(await seedAndSave(fixed, "fixed_owner", legacyBoard(), 1)).toBe(2);
    const rows = await fixed.query(
      `select lane_id, wbs_node_id, label, duration_days, percent_complete
       from schedule_blocks where owner_id = 'fixed_owner' and id = 'p1_act1';`,
    );
    expect(rows.length).toBe(1);
    expect(rows[0].percent_complete).toBe(77);          // relational ownership preserved
    expect(rows[0].lane_id).toBe("p1_lane1");           // placement preserved
    expect(rows[0].wbs_node_id).toBe("p1_wbs1");
    // Board-owned fields from the legacy payload still land -- pending edits are not
    // silently discarded just because percent is relationally owned.
    expect(rows[0].label).toBe("Footings (renamed in old bundle)");
    expect(rows[0].duration_days).toBe(21);
  });

  it("FIX: legacy arm still owns percent for a never-placed WBS-only activity (old bundle accepted)", async () => {
    await seedProject(fixed, "wbs_only_owner");
    const board = legacyBoard();
    board.wbs.activities[0].percentComplete = 60;
    expect(await seedAndSave(fixed, "wbs_only_owner", board, 0)).toBe(1);
    let rows = await fixed.query(
      `select lane_id, percent_complete from schedule_blocks where owner_id = 'wbs_only_owner' and id = 'p1_act1';`,
    );
    expect(rows[0].lane_id).toBeNull();
    expect(rows[0].percent_complete).toBe(60);
    board.wbs.activities[0].percentComplete = 90;
    expect(await seedAndSave(fixed, "wbs_only_owner", board, 1)).toBe(2);
    rows = await fixed.query(
      `select percent_complete from schedule_blocks where owner_id = 'wbs_only_owner' and id = 'p1_act1';`,
    );
    expect(rows[0].percent_complete).toBe(90);
  });

  it("FIX: unified arm -- stale placed board percent does not clobber (existing guard kept)", async () => {
    await placedRowWithProgress(fixed, "unified_owner");
    const stale = unifiedBoard();
    stale.blocks[0].percentComplete = 5;
    expect(await seedAndSave(fixed, "unified_owner", stale, 1)).toBe(2);
    const rows = await fixed.query(
      `select percent_complete from schedule_blocks where owner_id = 'unified_owner' and id = 'p1_act1';`,
    );
    expect(rows[0].percent_complete).toBe(77);
  });

  it("FIX: unified arm -- an unplacing save cannot clobber percent either; next WBS-only save owns it", async () => {
    await placedRowWithProgress(fixed, "unplace_owner");
    const unplacing = unifiedBoard();
    unplacing.blocks[0].laneId = null;
    unplacing.blocks[0].percentComplete = 5; // stale board copy riding the unplacement
    expect(await seedAndSave(fixed, "unplace_owner", unplacing, 1)).toBe(2);
    let rows = await fixed.query(
      `select lane_id, percent_complete from schedule_blocks where owner_id = 'unplace_owner' and id = 'p1_act1';`,
    );
    expect(rows[0].lane_id).toBeNull();
    expect(rows[0].percent_complete).toBe(77);
    // Now genuinely WBS-only: the board is the percent owner again, edits persist.
    const wbsOnly = unifiedBoard();
    wbsOnly.blocks[0].laneId = null;
    wbsOnly.blocks[0].percentComplete = 55;
    expect(await seedAndSave(fixed, "unplace_owner", wbsOnly, 2)).toBe(3);
    rows = await fixed.query(
      `select percent_complete from schedule_blocks where owner_id = 'unplace_owner' and id = 'p1_act1';`,
    );
    expect(rows[0].percent_complete).toBe(55);
  });

  it("FIX: stale revision is still refused before any write (revision check unchanged)", async () => {
    await placedRowWithProgress(fixed, "stale_owner");
    await expect(seedAndSave(fixed, "stale_owner", legacyBoard(), 0)).rejects.toThrow(/SCHEDULE_SAVE_CONFLICT/);
    const rows = await fixed.query(
      `select percent_complete from schedule_blocks where owner_id = 'stale_owner' and id = 'p1_act1';`,
    );
    expect(rows[0].percent_complete).toBe(77);
  });
});
