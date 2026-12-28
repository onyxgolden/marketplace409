// Fix-forward #951 residual (ChatGPT post-merge NEEDS CHANGES on
// #948-#951, Claude-confirmed, Dec 28 2026): section 8b's legacy
// wbs.activities[] ON CONFLICT UPDATE never touched lane_id, so a
// legacy-only retained activity kept its old lane; when that lane
// was omitted from the submitted board, section 8c pruned it and
// schedule_blocks.lane_id ON DELETE CASCADE destroyed the retained
// block (relational actuals/percent + expense/resource/work-package
// children), with no recreation in that sync.
//
// This fixture installs the REAL cascade FKs (as the #951 fixture),
// runs the shipped chain (20261110060000 -> 20261222020000 ->
// 20261225213000 -> 20261228200000 -> 20261228210000) through the
// REAL save_schedule_project_board RPC at the CURRENT revision, and
// proves the retained legacy row is detached (lane/start null) with
// same-row identity, percent/actuals and all child links intact.
// A second PGlite instance stopping at 20261228200000 (the merged
// #951 SQL) is the permanent negative control. Lane-survives,
// never-placed percent-ownership, and explicit-delete controls are
// retained. File-only migration: production apply is Jason's word.
import { readFileSync } from "node:fs";
import { afterEach, describe, it, expect } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const priorSql = readFileSync(new URL("../20261110060000_convert_scheduling_policies_to_workspace_access.sql", import.meta.url), "utf8");
const unifySql = readFileSync(new URL("../20261222020000_schedule_unify_activity_blocks.sql", import.meta.url), "utf8");
const percentSql = readFileSync(new URL("../20261225213000_schedule_legacy_percent_ownership.sql", import.meta.url), "utf8");
const cascadeSql = readFileSync(new URL("../20261228200000_schedule_wbs_cascade_detach.sql", import.meta.url), "utf8");
const fixSql = readFileSync(new URL("../20261228210000_schedule_legacy_lane_detach.sql", import.meta.url), "utf8");
const fixSqlNoComments = fixSql.replace(/--.*$/gm, "");

describe("fix migration file -- static shape", () => {
  it("redefines ONLY sync_schedule_project_from_board", () => {
    expect(fixSqlNoComments).toContain("create or replace function sync_schedule_project_from_board(p_owner_id text, p_project_id text)");
    expect(fixSqlNoComments).not.toContain("create or replace function save_schedule_project_board(");
    expect((fixSqlNoComments.match(/create or replace function/g) || []).length).toBe(1);
  });

  it("8b detaches lane/start only when the extant lane is pruned, percent guard intact", () => {
    expect(fixSqlNoComments).toContain("sl.id = schedule_blocks.lane_id");
    expect(fixSqlNoComments).toContain("else schedule_blocks.lane_id");
    expect(fixSqlNoComments).toContain("else schedule_blocks.start_date");
    expect(fixSqlNoComments).toContain(
      "percent_complete = case when schedule_blocks.lane_id is null then excluded.percent_complete else schedule_blocks.percent_complete end",
    );
  });
});

const SETUP_SQL = `
  create role authenticated;
  create role anon;
  create role service_role;
  create schema auth;
  create function auth.uid() returns uuid language sql stable as $$
    select case when nullif(current_setting('test.actor', true), '') is null
      then null else md5(current_setting('test.actor', true))::uuid end
  $$;
  create table workspace_members (
    owner_id text not null, member_user_id uuid not null, status text not null, role text not null,
    primary key (owner_id, member_user_id)
  );
  grant select on workspace_members to authenticated;
  create function has_workspace_access(p_owner_id text)
  returns boolean language sql stable security definer set search_path = public as $$
    select p_owner_id = current_setting('test.actor', true)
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
  -- REAL cascade FKs (20260827000000): parent/lane/wbs deletion cascades.
  create table schedule_wbs_nodes (
    owner_id text not null, id text not null, schedule_project_id text, parent_id text, code text,
    name text, sort_order int, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, parent_id) references schedule_wbs_nodes(owner_id, id) on delete cascade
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
    percent_complete int, actual_start date, actual_finish date,
    font_size numeric, text_color text, bold boolean, sort_order int,
    created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, lane_id) references schedule_lanes(owner_id, id) on delete cascade,
    foreign key (owner_id, wbs_node_id) references schedule_wbs_nodes(owner_id, id) on delete cascade
  );
  create table schedule_dependencies (
    owner_id text not null, id text not null, predecessor_id text, successor_id text,
    relationship_type text, lag_days int, created_at timestamptz not null default now(), primary key (owner_id, id),
    foreign key (owner_id, predecessor_id) references schedule_blocks(owner_id, id) on delete cascade,
    foreign key (owner_id, successor_id) references schedule_blocks(owner_id, id) on delete cascade
  );
  create table schedule_hammock_anchors (
    owner_id text not null, id text not null, hammock_block_id text, primary key (owner_id, id),
    foreign key (owner_id, hammock_block_id) references schedule_blocks(owner_id, id) on delete cascade
  );
  create table schedule_baselines (owner_id text not null, id text not null, primary key (owner_id, id));
  create table schedule_baseline_blocks (owner_id text not null, id text not null, primary key (owner_id, id));
  create table schedule_resources (owner_id text not null, id text not null, primary key (owner_id, id));
  create table schedule_cost_accounts (owner_id text not null, id text not null, primary key (owner_id, id));
  create table forge_work_packages (owner_id text not null, id text not null, primary key (owner_id, id));
  create table schedule_resource_assignments (
    owner_id text not null, id text not null, block_id text, primary key (owner_id, id),
    foreign key (owner_id, block_id) references schedule_blocks(owner_id, id) on delete cascade
  );
  create table schedule_expenses (
    owner_id text not null, id text not null, block_id text, primary key (owner_id, id),
    foreign key (owner_id, block_id) references schedule_blocks(owner_id, id) on delete cascade
  );
  create table schedule_work_package_assignments (
    owner_id text not null, id text not null, block_id text not null, work_package_id text not null,
    primary key (owner_id, id), unique (owner_id, block_id),
    foreign key (owner_id, block_id) references schedule_blocks(owner_id, id) on delete cascade,
    foreign key (owner_id, work_package_id) references forge_work_packages(owner_id, id) on delete cascade
  );
  ${[
    "forge_scheduling_projects", "schedule_calendars", "schedule_calendar_holidays", "schedule_projects",
    "schedule_wbs_nodes", "schedule_blackout_windows", "schedule_lanes", "schedule_blocks",
    "schedule_dependencies", "schedule_hammock_anchors", "schedule_baselines", "schedule_baseline_blocks",
    "schedule_resources", "schedule_cost_accounts", "schedule_resource_assignments", "schedule_expenses",
    "forge_work_packages", "schedule_work_package_assignments",
  ].map((t) => `
  alter table ${t} enable row level security;
  alter table ${t} force row level security;
  create policy "${t}_owner_all" on ${t} for all to authenticated
    using (has_workspace_access(owner_id)) with check (has_workspace_access(owner_id));
  grant select, insert, update, delete on ${t} to authenticated;
  `).join("\n")}
`;


const OWNER = "owner1";

// Unified board a current bundle sends: act1 placed on lane1 + wbs1.
function unifiedBoard(overrides = {}) {
  return {
    id: "p1", projectName: "LegacyLane", templateId: "capital", schemaVersion: 2,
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

// Same board as an OLD cached bundle sends it: act1 only in
// wbs.activities (absent from blocks), stale percentComplete 10.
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

async function buildDb(withFix) {
  const db = new PGlite();
  await db.exec(SETUP_SQL);
  await db.exec(priorSql);
  await db.exec(unifySql);
  await db.exec(percentSql);
  await db.exec(cascadeSql);
  if (withFix) await db.exec(fixSql);
  await db.exec(`select set_config('test.actor', '${OWNER}', false);`);
  return db;
}

async function saveBoard(db, boardJson, expectedRevision) {
  await db.exec("set role authenticated;");
  try {
    const { rows } = await db.query(
      "select * from save_schedule_project_board($1, 'p1', $2::jsonb, $3)",
      [OWNER, JSON.stringify(boardJson), expectedRevision],
    );
    return Number(rows[0].board_revision);
  } finally {
    await db.exec("reset role;");
  }
}

async function seedProject(db) {
  await db.exec(`
    insert into forge_scheduling_projects (owner_id, id, project_name, project_type, board, is_public)
      values ('${OWNER}', 'p1', 'LegacyLane', 'capital', '{}'::jsonb, false);
    insert into schedule_projects (owner_id, id, name, board_revision)
      values ('${OWNER}', 'p1', 'LegacyLane', 0);
  `);
}

// Unified save places act1 (revision 0 -> 1); relational progress +
// actuals + child links land exactly as the progress/cost routes write.
async function seedPlaced(db) {
  await seedProject(db);
  expect(await saveBoard(db, unifiedBoard(), 0)).toBe(1);
  await db.exec(`
    update schedule_blocks
       set percent_complete = 77, actual_start = '2027-01-05', actual_finish = '2027-01-09'
     where owner_id = '${OWNER}' and id = 'p1_act1';
    insert into schedule_expenses (owner_id, id, block_id) values ('${OWNER}', 'exp1', 'p1_act1');
    insert into schedule_resource_assignments (owner_id, id, block_id) values ('${OWNER}', 'ra1', 'p1_act1');
    insert into forge_work_packages (owner_id, id) values ('${OWNER}', 'wp1');
    insert into schedule_work_package_assignments (owner_id, id, block_id, work_package_id)
      values ('${OWNER}', 'wpa1', 'p1_act1', 'wp1');
  `);
}

async function act1State(db) {
  const { rows } = await db.query(
    `select lane_id, wbs_node_id, start_date::text as start_date, label, duration_days,
            percent_complete, actual_start::text as actual_start,
            actual_finish::text as actual_finish, created_at::text as created_at
       from schedule_blocks where owner_id = $1 and id = 'p1_act1'`, [OWNER]);
  const counts = {};
  for (const table of ["schedule_expenses", "schedule_resource_assignments", "schedule_work_package_assignments"]) {
    const { rows: c } = await db.query(
      `select count(*)::int as n from ${table} where owner_id = $1 and block_id = 'p1_act1'`, [OWNER]);
    counts[table] = c[0].n;
  }
  return { row: rows[0] || null, counts };
}

const it60 = (name, fn) => it(name, fn, 60000);
let db;
afterEach(async () => { if (db) await db.close(); db = null; }, 60000);

describe("legacy-only retained activity vs removed lane (#951 residual, real FKs)", () => {
  it60("FIX: legacy save at current revision, lane removed -- row detached, identity/progress/children survive", async () => {
    db = await buildDb(true);
    await seedPlaced(db);
    const before = await act1State(db);
    expect(before.row.lane_id).toBe("p1_lane1");
    expect(before.row.start_date).toBe("2027-01-04");
    // ChatGPT's recipe: legacyBoard at the accepted revision (1),
    // lanes removed, act1 only in wbs.activities, wbs1 retained.
    expect(await saveBoard(db, legacyBoard({ lanes: [] }), 1)).toBe(2);
    const after = await act1State(db);
    expect(after.row).not.toBeNull();
    expect(after.row.lane_id).toBeNull();
    expect(after.row.start_date).toBeNull();
    expect(after.row.wbs_node_id).toBe("p1_wbs1");
    expect(after.row.percent_complete).toBe(77);
    expect(after.row.actual_start).toBe("2027-01-05");
    expect(after.row.actual_finish).toBe("2027-01-09");
    expect(after.row.created_at).toBe(before.row.created_at);
    expect(after.counts).toEqual({
      schedule_expenses: 1, schedule_resource_assignments: 1,
      schedule_work_package_assignments: 1,
    });
    // Board-owned legacy edits still land.
    expect(after.row.label).toBe("Footings (renamed in old bundle)");
    expect(after.row.duration_days).toBe(21);
    const { rows: lanes } = await db.query("select count(*)::int as n from schedule_lanes");
    expect(lanes[0].n).toBe(0);
    const { rows: nodes } = await db.query("select id from schedule_wbs_nodes");
    expect(nodes.map((n) => n.id)).toEqual(["p1_wbs1"]);
  });

  it60("NEGATIVE CONTROL (merged #951 SQL): same save cascade-deletes the retained row + children", async () => {
    db = await buildDb(false);
    await seedPlaced(db);
    expect(await saveBoard(db, legacyBoard({ lanes: [] }), 1)).toBe(2);
    const after = await act1State(db);
    expect(after.row).toBeNull();
    expect(after.counts).toEqual({
      schedule_expenses: 0, schedule_resource_assignments: 0,
      schedule_work_package_assignments: 0,
    });
    const { rows: lanes } = await db.query("select count(*)::int as n from schedule_lanes");
    expect(lanes[0].n).toBe(0);
  });

  it60("control: lane survives -- legacy save preserves placement/start and relational percent", async () => {
    db = await buildDb(true);
    await seedPlaced(db);
    expect(await saveBoard(db, legacyBoard(), 1)).toBe(2);
    const after = await act1State(db);
    expect(after.row.lane_id).toBe("p1_lane1");
    expect(after.row.start_date).toBe("2027-01-04");
    expect(after.row.percent_complete).toBe(77);
    expect(after.row.label).toBe("Footings (renamed in old bundle)");
    expect(after.row.duration_days).toBe(21);
    expect(after.counts.schedule_expenses).toBe(1);
  });

  it60("control: never-placed legacy activity -- board still owns percent", async () => {
    db = await buildDb(true);
    await seedProject(db);
    const board = legacyBoard();
    board.wbs.activities[0].percentComplete = 60;
    expect(await saveBoard(db, board, 0)).toBe(1);
    let after = await act1State(db);
    expect(after.row.lane_id).toBeNull();
    expect(after.row.start_date).toBeNull();
    expect(after.row.percent_complete).toBe(60);
    board.wbs.activities[0].percentComplete = 90;
    expect(await saveBoard(db, board, 1)).toBe(2);
    after = await act1State(db);
    expect(after.row.percent_complete).toBe(90);
  });

  it60("control: explicit delete -- activity omitted everywhere, block + children + lane go", async () => {
    db = await buildDb(true);
    await seedPlaced(db);
    const board = legacyBoard({ lanes: [] });
    board.wbs = { nodes: board.wbs.nodes, activities: [] };
    expect(await saveBoard(db, board, 1)).toBe(2);
    const after = await act1State(db);
    expect(after.row).toBeNull();
    expect(after.counts).toEqual({
      schedule_expenses: 0, schedule_resource_assignments: 0,
      schedule_work_package_assignments: 0,
    });
    const { rows: lanes } = await db.query("select count(*)::int as n from schedule_lanes");
    expect(lanes[0].n).toBe(0);
    const { rows: nodes } = await db.query("select id from schedule_wbs_nodes");
    expect(nodes.map((n) => n.id)).toEqual(["p1_wbs1"]);
  });
});
