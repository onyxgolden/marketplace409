// Scheduling slice 1 (unify activity populations, Jason's slices 1-6 done-definition, queued
// Dec 21 2026) -- migration contract for sync_schedule_project_from_board's redefinition,
// executed against an in-process real Postgres (PGlite). No linked or remote database is
// touched; this migration is file-only, applying it to production is a separate approval.
//
// The fixture board below is built with the REAL client-side state helpers
// (schedulingBoardState.js / wbsState.js), not a hand-typed JSON object -- a Gantt block, a
// dependency, a WBS-only (never placed) activity, and one block assigned to WBS AFTER being
// placed on the Gantt (assignBlockToWbs), exactly the path a user takes in the app. This is
// "real board shape," not an invented shortcut.
import { readFileSync } from "node:fs";
import { describe, it, expect, beforeAll } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import {
  defaultBoardState, addBlock, addDependency, hydrateBoardState, assignBlockToWbs, laneIndexOf,
} from "@/components/forge/scheduling/schedulingBoardState";
import { addWbsNode, addActivity, updateActivity } from "@/components/forge/scheduling/wbsState";

const PRIOR_MIGRATION_PATH = new URL("../20261110060000_convert_scheduling_policies_to_workspace_access.sql", import.meta.url);
const MIGRATION_PATH = new URL("../20261222020000_schedule_unify_activity_blocks.sql", import.meta.url);
const priorMigrationSql = readFileSync(PRIOR_MIGRATION_PATH, "utf8");
const migrationSql = readFileSync(MIGRATION_PATH, "utf8");
const migrationSqlNoComments = migrationSql.replace(/--.*$/gm, "");

describe("migration file -- static shape", () => {
  it("redefines ONLY sync_schedule_project_from_board -- save_schedule_project_board is untouched", () => {
    expect(migrationSqlNoComments).toContain("create or replace function sync_schedule_project_from_board(p_owner_id text, p_project_id text)");
    expect(migrationSqlNoComments).not.toContain("create or replace function save_schedule_project_board(");
    const createOrReplaceCount = (migrationSqlNoComments.match(/create or replace function/g) || []).length;
    expect(createOrReplaceCount).toBe(1);
  });

  it("reads wbsId/percentComplete from board.blocks and preserves the Gantt-row percent_complete anti-regression guard", () => {
    expect(migrationSqlNoComments).toContain(`case when block ->> 'wbsId' is null then null else p_project_id || '_' || (block ->> 'wbsId') end`);
    expect(migrationSqlNoComments).toContain(`case when block ->> 'laneId' is null then null else p_project_id || '_' || (block ->> 'laneId') end`);
    expect(migrationSqlNoComments).toContain(
      "percent_complete = case when excluded.lane_id is null then excluded.percent_complete else schedule_blocks.percent_complete end",
    );
  });

  it("keeps the legacy wbs.activities branch, now gated to entries not already present in board.blocks", () => {
    expect(migrationSqlNoComments).toContain("where not exists (");
    expect(migrationSqlNoComments).toContain(`(block ->> 'id') = (activity ->> 'id')`);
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

let db;
async function query(sql) { return (await db.query(sql)).rows; }
async function exec(sql) { await db.exec(sql); }
async function asActor(label, fn) {
  await exec(`select set_config('test.actor', '${label}', false);`);
  await exec(`set role authenticated;`);
  try { return await fn(); } finally { await exec(`reset role;`); }
}

beforeAll(async () => {
  db = new PGlite();
  await exec(SETUP_SQL);
  // Prior migration already defines sync_schedule_project_from_board with has_workspace_access
  // (needed since SETUP_SQL's policies use it too); this migration then redefines that same
  // function with the slice-1 unified-block logic on top.
  await exec(priorMigrationSql);
  await exec(migrationSql);
});

// Builds the real-shaped fixture board with the actual app state helpers -- see file header.
function buildFixtureBoard() {
  let board = defaultBoardState("p_fixture", "home_construction");
  board = { ...board, startDate: "2027-01-04", endDate: "2027-06-30" };
  const fieldLaneIdx = board.lanes.findIndex((lane) => lane.name === "Site Work");
  // Placed Gantt block #1: will stay Gantt-only.
  board = addBlock(board, { label: "Site Clearing & Grading", category: "field", durationWeeks: 2, milestone: false }, 0, fieldLaneIdx);
  const clearingId = board.blocks[0].id;
  // Placed Gantt block #2, FS-dependent on #1: will be WBS-assigned after placement (the
  // concrete "unify an existing block" action), becoming the unified (laneId + wbsId) row.
  board = addBlock(board, { label: "Footings", category: "field", durationWeeks: 1, milestone: false }, 2, fieldLaneIdx);
  const footingsId = board.blocks[1].id;
  board = addDependency(board, clearingId, footingsId, "FS", 0);

  // WBS tree + one activity that is NEVER placed on the Gantt (stays WBS-only).
  board = addWbsNode(board, { name: "Permitting", parentId: null });
  const wbsRootId = board.wbs.nodes[0].id;
  board = addActivity(board, wbsRootId, { name: "Permit review", durationWeeks: 1 });
  const permitActivityId = board.wbs.activities.find((a) => a.name === "Permit review").id;
  board = updateActivity(board, permitActivityId, { percentComplete: 40 });

  // The unify action: WBS-assign the ALREADY-PLACED "Footings" block -- same record now
  // carries laneId (Gantt) AND wbsId (WBS), the thing this whole slice is about.
  board = assignBlockToWbs(board, footingsId, wbsRootId);

  board = hydrateBoardState(board);
  return { board, clearingId, footingsId, wbsRootId, permitActivityId, fieldLaneIdx };
}

describe("slice 1 unified activity blocks -- real-fixture persistence", () => {
  it("laneIndexOf sanity: the fixture actually placed both Gantt blocks in a real lane", () => {
    const { board, fieldLaneIdx } = buildFixtureBoard();
    expect(fieldLaneIdx).toBeGreaterThanOrEqual(0);
    expect(laneIndexOf(board, board.blocks[0].laneId)).toBe(fieldLaneIdx);
  });

  it("persists a pure Gantt block with lane_id set and wbs_node_id null", async () => {
    const { board, clearingId } = buildFixtureBoard();
    await asActor("fixture_owner", async () => {
      await exec(`insert into forge_scheduling_projects (owner_id, id, project_name, project_type, board, is_public)
        values ('fixture_owner', 'p_fixture', 'Fixture', 'home_construction', '${JSON.stringify(board)}'::jsonb, false);`);
      await exec(`insert into schedule_projects (owner_id, id, name, board_revision) values ('fixture_owner', 'p_fixture', 'Fixture', 0) on conflict do nothing;`);
      const rows = await query(`select * from save_schedule_project_board('fixture_owner', 'p_fixture', '${JSON.stringify(board)}'::jsonb, 0);`);
      expect(rows[0].board_revision).toBe(1);
    });
    const rows = await query(`select * from schedule_blocks where owner_id = 'fixture_owner' and id = 'p_fixture_${clearingId}';`);
    expect(rows.length).toBe(1);
    expect(rows[0].lane_id).toBe(`p_fixture_${board.blocks.find((b) => b.id === clearingId).laneId}`);
    expect(rows[0].wbs_node_id).toBeNull();
    expect(rows[0].start_date).not.toBeNull();
  });

  it("persists a pure WBS-only activity with lane_id null, wbs_node_id set, board-sourced percent_complete", async () => {
    const { board, permitActivityId, wbsRootId } = buildFixtureBoard();
    await asActor("fixture_owner2", async () => {
      await exec(`insert into forge_scheduling_projects (owner_id, id, project_name, project_type, board, is_public)
        values ('fixture_owner2', 'p_fixture', 'Fixture', 'home_construction', '${JSON.stringify(board)}'::jsonb, false);`);
      await exec(`insert into schedule_projects (owner_id, id, name, board_revision) values ('fixture_owner2', 'p_fixture', 'Fixture', 0) on conflict do nothing;`);
      await exec(`select sync_schedule_project_from_board('fixture_owner2', 'p_fixture');`);
    });
    const rows = await query(`select * from schedule_blocks where owner_id = 'fixture_owner2' and id = 'p_fixture_${permitActivityId}';`);
    expect(rows.length).toBe(1);
    expect(rows[0].lane_id).toBeNull();
    expect(rows[0].wbs_node_id).toBe(`p_fixture_${wbsRootId}`);
    expect(rows[0].start_date).toBeNull();
    expect(rows[0].percent_complete).toBe(40);
  });

  it("persists the unified block (Gantt-placed AND WBS-assigned) with BOTH lane_id and wbs_node_id set", async () => {
    const { board, footingsId, wbsRootId } = buildFixtureBoard();
    await asActor("fixture_owner3", async () => {
      await exec(`insert into forge_scheduling_projects (owner_id, id, project_name, project_type, board, is_public)
        values ('fixture_owner3', 'p_fixture', 'Fixture', 'home_construction', '${JSON.stringify(board)}'::jsonb, false);`);
      await exec(`insert into schedule_projects (owner_id, id, name, board_revision) values ('fixture_owner3', 'p_fixture', 'Fixture', 0) on conflict do nothing;`);
      await exec(`select sync_schedule_project_from_board('fixture_owner3', 'p_fixture');`);
    });
    const rows = await query(`select * from schedule_blocks where owner_id = 'fixture_owner3' and id = 'p_fixture_${footingsId}';`);
    expect(rows.length).toBe(1);
    expect(rows[0].lane_id).not.toBeNull();
    expect(rows[0].wbs_node_id).toBe(`p_fixture_${wbsRootId}`);
    expect(rows[0].start_date).not.toBeNull();
    // CPM eligibility (buildCpmEngineInput filters purely on lane_id != null, see
    // schedulingCpmEngine.js) is therefore unaffected by this block also being WBS-assigned.
  });

  it("negative control: percent_complete on a PLACED row (Gantt-only or unified) is server-authoritative, never clobbered by a stale board save", async () => {
    const { board, footingsId } = buildFixtureBoard();
    await asActor("fixture_owner4", async () => {
      await exec(`insert into forge_scheduling_projects (owner_id, id, project_name, project_type, board, is_public)
        values ('fixture_owner4', 'p_fixture', 'Fixture', 'home_construction', '${JSON.stringify(board)}'::jsonb, false);`);
      await exec(`insert into schedule_projects (owner_id, id, name, board_revision) values ('fixture_owner4', 'p_fixture', 'Fixture', 0) on conflict do nothing;`);
      await exec(`select sync_schedule_project_from_board('fixture_owner4', 'p_fixture');`);
    });
    // Simulate the SEPARATE, already-live progress-tracking PATCH route writing directly to
    // schedule_blocks, bypassing the board jsonb entirely (exactly as
    // updateBlockProgress/the blocks/[taskCode] route already does today).
    await exec(`update schedule_blocks set percent_complete = 77 where owner_id = 'fixture_owner4' and id = 'p_fixture_${footingsId}';`);
    // The in-memory board the client still holds is stale -- its percentComplete for this
    // block is whatever assignBlockToWbs defaulted it to (0), NOT the 77 just written above.
    expect(board.blocks.find((b) => b.id === footingsId).percentComplete).toBe(0);
    await asActor("fixture_owner4", async () => {
      await exec(`select sync_schedule_project_from_board('fixture_owner4', 'p_fixture');`);
    });
    const rows = await query(`select percent_complete from schedule_blocks where owner_id = 'fixture_owner4' and id = 'p_fixture_${footingsId}';`);
    expect(rows[0].percent_complete).toBe(77);
  });

  it("positive control: percent_complete on a WBS-only (never-placed) row IS board-sourced, exactly as before this migration", async () => {
    const { board, permitActivityId } = buildFixtureBoard();
    await asActor("fixture_owner5", async () => {
      await exec(`insert into forge_scheduling_projects (owner_id, id, project_name, project_type, board, is_public)
        values ('fixture_owner5', 'p_fixture', 'Fixture', 'home_construction', '${JSON.stringify(board)}'::jsonb, false);`);
      await exec(`insert into schedule_projects (owner_id, id, name, board_revision) values ('fixture_owner5', 'p_fixture', 'Fixture', 0) on conflict do nothing;`);
      await exec(`select sync_schedule_project_from_board('fixture_owner5', 'p_fixture');`);
    });
    const updated = updateActivity(board, permitActivityId, { percentComplete: 90 });
    await asActor("fixture_owner5", async () => {
      await exec(`update forge_scheduling_projects set board = '${JSON.stringify(updated)}'::jsonb where owner_id = 'fixture_owner5' and id = 'p_fixture';`);
      await exec(`select sync_schedule_project_from_board('fixture_owner5', 'p_fixture');`);
    });
    const rows = await query(`select percent_complete from schedule_blocks where owner_id = 'fixture_owner5' and id = 'p_fixture_${permitActivityId}';`);
    expect(rows[0].percent_complete).toBe(90);
  });

  it("idempotency: applying sync twice in a row produces no row drift", async () => {
    const { board } = buildFixtureBoard();
    await asActor("fixture_owner6", async () => {
      await exec(`insert into forge_scheduling_projects (owner_id, id, project_name, project_type, board, is_public)
        values ('fixture_owner6', 'p_fixture', 'Fixture', 'home_construction', '${JSON.stringify(board)}'::jsonb, false);`);
      await exec(`insert into schedule_projects (owner_id, id, name, board_revision) values ('fixture_owner6', 'p_fixture', 'Fixture', 0) on conflict do nothing;`);
      await exec(`select sync_schedule_project_from_board('fixture_owner6', 'p_fixture');`);
    });
    const first = await query(`select id, lane_id, wbs_node_id, percent_complete, start_date, duration_days from schedule_blocks where owner_id = 'fixture_owner6' order by id;`);
    await asActor("fixture_owner6", async () => {
      await exec(`select sync_schedule_project_from_board('fixture_owner6', 'p_fixture');`);
    });
    const second = await query(`select id, lane_id, wbs_node_id, percent_complete, start_date, duration_days from schedule_blocks where owner_id = 'fixture_owner6' order by id;`);
    expect(second).toEqual(first);
  });

  it("dual-read / backward compat: a legacy payload with wbs.activities NOT yet folded into blocks still creates the row (section 8b)", async () => {
    const legacyBoard = {
      id: "p_fixture", projectName: "Legacy", templateId: "capital", startDate: "2027-01-04", endDate: "2027-06-30",
      weekWidth: 90, lanes: [], categoryNames: {}, starterChips: [], customChips: [], blocks: [], dependencies: [],
      calendars: [], defaultCalendarId: null, blackoutWindows: [],
      wbs: { nodes: [{ id: "wbs_legacy", code: "1", name: "Legacy phase", parentId: null, order: 0 }],
        activities: [{ id: "activity_legacy", code: "A9999", wbsId: "wbs_legacy", name: "Legacy activity", durationWeeks: 3, percentComplete: 60, order: 0 }] },
      nextId: 1, nextTaskNumber: 1010, createdAt: "2027-01-04T00:00:00.000Z", updatedAt: "2027-01-04T00:00:00.000Z",
    };
    await asActor("fixture_owner7", async () => {
      await exec(`insert into forge_scheduling_projects (owner_id, id, project_name, project_type, board, is_public)
        values ('fixture_owner7', 'p_fixture', 'Legacy', 'capital', '${JSON.stringify(legacyBoard)}'::jsonb, false);`);
      await exec(`insert into schedule_projects (owner_id, id, name, board_revision) values ('fixture_owner7', 'p_fixture', 'Legacy', 0) on conflict do nothing;`);
      await exec(`select sync_schedule_project_from_board('fixture_owner7', 'p_fixture');`);
    });
    const rows = await query(`select * from schedule_blocks where owner_id = 'fixture_owner7' and id = 'p_fixture_activity_legacy';`);
    expect(rows.length).toBe(1);
    expect(rows[0].lane_id).toBeNull();
    expect(rows[0].wbs_node_id).toBe("p_fixture_wbs_legacy");
    expect(rows[0].percent_complete).toBe(60);
    expect(rows[0].duration_days).toBe(21);
  });
});
