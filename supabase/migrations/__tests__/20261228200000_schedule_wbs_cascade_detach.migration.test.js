// Fix-forward #905 (ChatGPT post-merge NEEDS CHANGES, Dec 28 2026):
// delete-with-unassign cascade-deleted retained blocks. The sync
// pruned removed lanes/WBS nodes before upserting retained blocks,
// and schedule_blocks.lane_id/wbs_node_id (and wbs parent_id) are
// ON DELETE CASCADE -- so a retained placed/WBS-only block lost its
// relational actuals/progress and expense/resource/work-package
// child links, then was recreated from board JSON.
//
// Unlike the #891 fixture (no FKs -- the gap ChatGPT flagged), this
// fixture installs the REAL cascade FKs from
// 20260827000000/20260905000000/20261222120000, runs the shipped
// sync chain (20261110060000 -> 20261222020000 -> 20261225213000 ->
// 20261228200000), and asserts progress/actuals + assigned children
// survive delete-with-unassign, lane deletion, and WBS parent
// deletion, with explicit-delete controls. A second PGlite instance
// without the fix is the permanent negative control.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const priorSql = readFileSync(new URL("../20261110060000_convert_scheduling_policies_to_workspace_access.sql", import.meta.url), "utf8");
const unifySql = readFileSync(new URL("../20261222020000_schedule_unify_activity_blocks.sql", import.meta.url), "utf8");
const percentSql = readFileSync(new URL("../20261225213000_schedule_legacy_percent_ownership.sql", import.meta.url), "utf8");
const fixSql = readFileSync(new URL("../20261228200000_schedule_wbs_cascade_detach.sql", import.meta.url), "utf8");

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
function board(overrides = {}) {
  return {
    id: "p1", projectName: "Cascade", templateId: "capital", schemaVersion: 2,
    startDate: "2027-01-04", endDate: "2027-06-30", weekWidth: 90,
    lanes: [{ id: "lane1", name: "Field", calendarId: null }],
    categoryNames: {}, starterChips: [], customChips: [],
    blocks: [
      {
        id: "act1", taskCode: "A1010", laneId: "lane1", wbsId: "wbs1", label: "Footings",
        category: "field", milestone: false, startOffsetDays: 0, durationDays: 7,
        percentComplete: 0, fontSize: 12, textColor: null, bold: true, sortOrder: 0,
      },
      {
        id: "act2", taskCode: "A1020", laneId: null, wbsId: "wbs1", label: "WBS only",
        category: "wbs", milestone: false, startOffsetDays: 0, durationDays: 5,
        percentComplete: 10, fontSize: 12, textColor: null, bold: true, sortOrder: 1,
      },
    ],
    dependencies: [], calendars: [], defaultCalendarId: null, blackoutWindows: [],
    wbs: {
      nodes: [
        { id: "wbsP", code: "1", name: "Phase", parentId: null, order: 0 },
        { id: "wbs1", code: "1.1", name: "Foundations", parentId: "wbsP", order: 0 },
      ],
      activities: [],
    },
    nextId: 3, nextTaskNumber: 1030,
    ...overrides,
  };
}

async function buildDb(withFix) {
  const db = new PGlite();
  await db.exec(SETUP_SQL);
  await db.exec(priorSql);
  await db.exec(unifySql);
  await db.exec(percentSql);
  if (withFix) await db.exec(fixSql);
  await db.exec(`select set_config('test.actor', '${OWNER}', false);`);
  return db;
}

async function syncBoard(db, boardJson) {
  await db.query(
    `insert into forge_scheduling_projects (owner_id, id, project_name, board)
     values ($1, 'p1', 'Cascade', $2::jsonb)
     on conflict (owner_id, id) do update set board = excluded.board`,
    [OWNER, JSON.stringify(boardJson)],
  );
  await db.exec("set role authenticated;");
  try {
    await db.query("select sync_schedule_project_from_board($1, 'p1')", [OWNER]);
  } finally {
    await db.exec("reset role;");
  }
}

// Seed base board, then relational progress + child links on act1
// (exactly what progress PATCH / cost assignment routes write).
async function seed(db) {
  await syncBoard(db, board());
  await db.exec(`
    update schedule_blocks
       set percent_complete = 60, actual_start = '2027-01-05', actual_finish = '2027-01-09'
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
    `select lane_id, wbs_node_id, percent_complete,
            actual_start::text as actual_start, actual_finish::text as actual_finish,
            created_at::text as created_at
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

describe("WBS/lane cascade detach (#905, real FKs)", () => {
  it60("delete-with-unassign: retained placed + WBS-only blocks keep actuals/progress/children", async () => {
    db = await buildDb(true);
    await seed(db);
    const before = await act1State(db);
    const next = board();
    next.wbs = { nodes: [next.wbs.nodes[0]], activities: [] };
    next.blocks = next.blocks.map((b) => ({ ...b, wbsId: null }));
    await syncBoard(db, next);
    const after = await act1State(db);
    expect(after.row).not.toBeNull();
    expect(after.row.wbs_node_id).toBeNull();
    expect(after.row.lane_id).toBe("p1_lane1");
    expect(after.row.percent_complete).toBe(60);
    expect(after.row.actual_start).toBe("2027-01-05");
    expect(after.row.actual_finish).toBe("2027-01-09");
    expect(after.row.created_at).toBe(before.row.created_at);
    expect(after.counts).toEqual({
      schedule_expenses: 1, schedule_resource_assignments: 1,
      schedule_work_package_assignments: 1,
    });
    const { rows: act2 } = await db.query(
      "select wbs_node_id, lane_id from schedule_blocks where id = 'p1_act2'");
    expect(act2).toHaveLength(1);
    expect(act2[0].wbs_node_id).toBeNull();
    const { rows: nodes } = await db.query(
      "select id from schedule_wbs_nodes order by id");
    expect(nodes.map((n) => n.id)).toEqual(["p1_wbsP"]);
  });

  it60("lane deletion unplacing a retained block keeps actuals/progress/children", async () => {
    db = await buildDb(true);
    await seed(db);
    const next = board({ lanes: [] });
    next.blocks = next.blocks.map((b) => ({ ...b, laneId: null }));
    await syncBoard(db, next);
    const after = await act1State(db);
    expect(after.row).not.toBeNull();
    expect(after.row.lane_id).toBeNull();
    expect(after.row.wbs_node_id).toBe("p1_wbs1");
    expect(after.row.percent_complete).toBe(60);
    expect(after.row.actual_start).toBe("2027-01-05");
    expect(after.counts.schedule_expenses).toBe(1);
    const { rows: lanes } = await db.query("select count(*)::int as n from schedule_lanes");
    expect(lanes[0].n).toBe(0);
  });

  it60("WBS parent deletion keeps retained child node and its blocks", async () => {
    db = await buildDb(true);
    await seed(db);
    const next = board();
    next.wbs = {
      nodes: [{ id: "wbs1", code: "1.1", name: "Foundations", parentId: null, order: 0 }],
      activities: [],
    };
    await syncBoard(db, next);
    const { rows: nodes } = await db.query(
      "select id, parent_id from schedule_wbs_nodes");
    expect(nodes).toEqual([{ id: "p1_wbs1", parent_id: null }]);
    const after = await act1State(db);
    expect(after.row.percent_complete).toBe(60);
    expect(after.counts.schedule_work_package_assignments).toBe(1);
  });

  it60("explicit delete control: removed block + children go, retained sibling survives", async () => {
    db = await buildDb(true);
    await seed(db);
    const next = board();
    next.wbs = { nodes: [next.wbs.nodes[0]], activities: [] };
    next.blocks = [{ ...next.blocks[1], wbsId: null }];
    await syncBoard(db, next);
    const after = await act1State(db);
    expect(after.row).toBeNull();
    expect(after.counts).toEqual({
      schedule_expenses: 0, schedule_resource_assignments: 0,
      schedule_work_package_assignments: 0,
    });
    const { rows: act2 } = await db.query(
      "select id from schedule_blocks where id = 'p1_act2'");
    expect(act2).toHaveLength(1);
  });

  it60("negative control: pre-fix sync loses actuals/children on delete-with-unassign", async () => {
    db = await buildDb(false);
    await seed(db);
    const next = board();
    next.wbs = { nodes: [next.wbs.nodes[0]], activities: [] };
    next.blocks = next.blocks.map((b) => ({ ...b, wbsId: null }));
    await syncBoard(db, next);
    const after = await act1State(db);
    // Recreated from board JSON: relational state and children gone.
    expect(after.row.percent_complete).not.toBe(60);
    expect(after.row.actual_start).toBeNull();
    expect(after.counts).toEqual({
      schedule_expenses: 0, schedule_resource_assignments: 0,
      schedule_work_package_assignments: 0,
    });
  });
});
