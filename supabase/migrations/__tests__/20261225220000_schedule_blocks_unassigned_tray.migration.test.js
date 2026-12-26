// Fix-forward #893 -- WBS-only unassign must persist in the Unassigned tray.
// Real mechanism: PGlite + real prior/unify sync SQL + the REAL production CHECK
// (lane_id is not null or wbs_node_id is not null, 20260827000000:151) which the
// slice-1 fixture omitted -- that omission is how the defect shipped. Board built
// with real helpers (addActivity/deleteWbsNode/assignBlockToWbs), saved through
// sync_schedule_project_from_board, read back from schedule_blocks.
import { readFileSync } from "node:fs";
import { describe, it, expect, beforeAll } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { defaultBoardState, addBlock, hydrateBoardState, assignBlockToWbs } from "@/components/forge/scheduling/schedulingBoardState";
import { addWbsNode, addActivity, deleteWbsNode, unassignedActivityBlocks } from "@/components/forge/scheduling/wbsState";

const priorMigrationSql = readFileSync(new URL("../20261110060000_convert_scheduling_policies_to_workspace_access.sql", import.meta.url), "utf8");
const unifyMigrationSql = readFileSync(new URL("../20261222020000_schedule_unify_activity_blocks.sql", import.meta.url), "utf8");
const FIX_MIGRATION_URL = new URL("../20261225220000_schedule_blocks_unassigned_tray.sql", import.meta.url);
const fixMigrationSql = readFileSync(FIX_MIGRATION_URL, "utf8");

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
    primary key (owner_id, id),
    check (lane_id is not null or wbs_node_id is not null)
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
  await exec(priorMigrationSql);
  await exec(unifyMigrationSql);
  await exec(fixMigrationSql);
}, 120000);

function buildBoard() {
  let board = defaultBoardState("p_fixture", "home_construction");
  board = { ...board, startDate: "2027-01-04", endDate: "2027-06-30" };
  const laneIdx = board.lanes.findIndex((l) => l.name === "Site Work");
  board = addBlock(board, { label: "Placed", category: "field", durationWeeks: 1, milestone: false }, 0, laneIdx);
  const placedId = board.blocks[0].id;
  board = addWbsNode(board, { name: "Phase", parentId: null });
  const wbsId = board.wbs.nodes[0].id;
  board = addActivity(board, wbsId, { name: "WBS only", durationWeeks: 1 });
  const wbsOnlyId = board.blocks.find((b) => b.label === "WBS only").id;
  board = assignBlockToWbs(board, placedId, wbsId);
  return { board: hydrateBoardState(board), placedId, wbsOnlyId, wbsId };
}
async function save(owner, board) {
  await asActor(owner, async () => {
    await exec(`insert into forge_scheduling_projects (owner_id, id, project_name, project_type, board, is_public)
      values ('${owner}', 'p_fixture', 'Fixture', 'home_construction', '${JSON.stringify(board)}'::jsonb, false)
      on conflict (owner_id, id) do update set board = excluded.board;`);
    await exec(`insert into schedule_projects (owner_id, id, name, board_revision) values ('${owner}', 'p_fixture', 'Fixture', 0) on conflict do nothing;`);
    await exec(`select sync_schedule_project_from_board('${owner}', 'p_fixture');`);
  });
}

describe("#893 WBS unassign -> Unassigned tray persistence", () => {
  it("delete-with-unassign: WBS-only activity persists lane null / wbs null; placed keeps lane", async () => {
    const { board, placedId, wbsOnlyId, wbsId } = buildBoard();
    await save("owner_unassign", board);
    const after = hydrateBoardState(deleteWbsNode(board, wbsId, { mode: "unassign" }));
    expect(unassignedActivityBlocks(after).map((b) => b.id)).toContain(wbsOnlyId);
    await save("owner_unassign", after);
    const rows = await query(`select id, lane_id, wbs_node_id from schedule_blocks where owner_id='owner_unassign' order by id;`);
    const wbsOnly = rows.find((r) => r.id === `p_fixture_${wbsOnlyId}`);
    const placed = rows.find((r) => r.id === `p_fixture_${placedId}`);
    expect(wbsOnly).toBeTruthy();
    expect(wbsOnly.lane_id).toBeNull();
    expect(wbsOnly.wbs_node_id).toBeNull();
    expect(placed.lane_id).not.toBeNull();
    expect(placed.wbs_node_id).toBeNull();
    // reload shape: node gone, no activity lost
    const nodes = await query(`select * from schedule_wbs_nodes where owner_id='owner_unassign';`);
    expect(nodes.length).toBe(0);
    expect(rows.length).toBe(2);
  });

  it("assignBlockToWbs(null) on a WBS-only activity also persists (tray via picker)", async () => {
    const { board, wbsOnlyId } = buildBoard();
    await save("owner_picker", board);
    const after = hydrateBoardState(assignBlockToWbs(board, wbsOnlyId, null));
    await save("owner_picker", after);
    const rows = await query(`select lane_id, wbs_node_id from schedule_blocks where owner_id='owner_picker' and id='p_fixture_${wbsOnlyId}';`);
    expect(rows.length).toBe(1);
    expect(rows[0].lane_id).toBeNull();
    expect(rows[0].wbs_node_id).toBeNull();
  });

  it("migration is idempotent (second apply is a no-op, rows intact)", async () => {
    expect(fixMigrationSql).toBeTruthy();
    await exec(fixMigrationSql);
    const rows = await query(`select count(*)::int as n from schedule_blocks where owner_id='owner_unassign';`);
    expect(rows[0].n).toBe(2);
  });
});
