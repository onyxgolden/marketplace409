-- Fix-forward #951 residual (ChatGPT post-merge NEEDS CHANGES on
-- #948-#951, Claude-confirmed, Dec 28 2026): a legacy-only retained
-- activity must not be cascade-deleted when its lane is removed.
--
-- The residual defect in 20261228200000: section 1 retains IDs from
-- the union of board.blocks and board.wbs.activities, and section 8b
-- (legacy wbs.activities[] arm) ON CONFLICT UPDATE never touched
-- lane_id/start_date, so an existing placed row kept its old lane.
-- If that lane is omitted from the submitted board, section 8c then
-- prunes it and schedule_blocks.lane_id ON DELETE CASCADE destroys
-- the retained block -- relational actuals/percent and child
-- expense/resource/work-package links included -- with no recreation
-- in that sync (8b already ran). A legacy payload carries no lane
-- field, so lane omission is not an explicit pointer at a deleted
-- lane; retaining the activity means retaining the row.
--
-- The fix: in 8b's ON CONFLICT UPDATE, preserve lane_id/start_date
-- only when the extant lane survives section 8c (same owner/project
-- lane still present in board.lanes); otherwise detach the retained
-- legacy block (lane_id and its board-owned placement start_date to
-- null) before 8c prunes the lane. Percent ownership (#891) is
-- still evaluated from the ORIGINAL placed row: every RHS in the
-- UPDATE SET reads the pre-update schedule_blocks row, so detaching
-- lane_id in the same statement cannot make the stale legacy
-- percentComplete board-owned. Explicitly deleted blocks were
-- already removed in section 1. Every other section is
-- byte-identical to 20261228200000.
--
-- FILE ONLY -- applying to production needs Jason's separate word.
-- Apply order: after 20261228200000 (itself file-only/unapplied as
-- of Dec 28 2026; this migration redefines the same function and
-- must land after it, never instead of applying order checks).

create or replace function sync_schedule_project_from_board(p_owner_id text, p_project_id text)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_board jsonb;
  v_schema_version int;
begin
  if auth.uid() is not null and not has_workspace_access(p_owner_id) then
    return;
  end if;

  select fsp.board into v_board
  from forge_scheduling_projects fsp
  where fsp.owner_id = p_owner_id and fsp.id = p_project_id;

  if v_board is null then
    return;
  end if;

  v_schema_version := coalesce((v_board ->> 'schemaVersion')::int, 1);

  -- 1. Prune only what the caller actually removed. Children before parents, same order the
  -- original migration used, but "delete what's gone" instead of "delete everything then reinsert."
  --
  -- Dependencies/hammock anchors referencing a block this board no longer has.
  delete from schedule_dependencies sd
  where sd.owner_id = p_owner_id
    and (sd.predecessor_id in (select id from schedule_blocks where owner_id = p_owner_id and schedule_project_id = p_project_id)
      or sd.successor_id in (select id from schedule_blocks where owner_id = p_owner_id and schedule_project_id = p_project_id))
    and sd.id not in (
      select p_project_id || '_' || (dep ->> 'id')
      from jsonb_array_elements(coalesce(v_board -> 'dependencies', '[]'::jsonb)) as dep
    );
  delete from schedule_hammock_anchors sha
  where sha.owner_id = p_owner_id
    and sha.hammock_block_id in (select id from schedule_blocks where owner_id = p_owner_id and schedule_project_id = p_project_id)
    and sha.hammock_block_id not in (
      select p_project_id || '_' || (block ->> 'id')
      from jsonb_array_elements(coalesce(v_board -> 'blocks', '[]'::jsonb)) as block
      where (block ->> 'id') is not null
    );

  -- Blocks (Gantt + WBS-activity) genuinely removed from the board. Explicitly clear their
  -- assignments/expenses first -- ON DELETE CASCADE on schedule_blocks would do this anyway, but
  -- doing it explicitly here makes intentional-deletion cleanup predictable and auditable rather
  -- than an implicit side effect, per SCHED-20's own requirement.
  delete from schedule_resource_assignments sra
  where sra.owner_id = p_owner_id
    and sra.block_id in (
      select id from schedule_blocks
      where owner_id = p_owner_id and schedule_project_id = p_project_id
        and id not in (
          select p_project_id || '_' || (block ->> 'id') from jsonb_array_elements(coalesce(v_board -> 'blocks', '[]'::jsonb)) as block
          union all
          select p_project_id || '_' || (activity ->> 'id') from jsonb_array_elements(coalesce(v_board -> 'wbs' -> 'activities', '[]'::jsonb)) as activity
        )
    );
  delete from schedule_expenses se
  where se.owner_id = p_owner_id
    and se.block_id in (
      select id from schedule_blocks
      where owner_id = p_owner_id and schedule_project_id = p_project_id
        and id not in (
          select p_project_id || '_' || (block ->> 'id') from jsonb_array_elements(coalesce(v_board -> 'blocks', '[]'::jsonb)) as block
          union all
          select p_project_id || '_' || (activity ->> 'id') from jsonb_array_elements(coalesce(v_board -> 'wbs' -> 'activities', '[]'::jsonb)) as activity
        )
    );
  delete from schedule_blocks
  where owner_id = p_owner_id and schedule_project_id = p_project_id
    and id not in (
      select p_project_id || '_' || (block ->> 'id') from jsonb_array_elements(coalesce(v_board -> 'blocks', '[]'::jsonb)) as block
      union all
      select p_project_id || '_' || (activity ->> 'id') from jsonb_array_elements(coalesce(v_board -> 'wbs' -> 'activities', '[]'::jsonb)) as activity
    );

  -- Lanes, WBS nodes, blackout windows, calendars genuinely removed. A calendar's holidays are
  -- never touched here at all (they are not part of the board JSON -- managed by a separate route)
  -- and cascade-delete only if their owning calendar is itself genuinely pruned, which is correct.
  -- Lanes/WBS nodes are pruned AFTER the section 5/7/8/8b upserts
  -- (see section 8c): pruning them here cascade-deleted retained
  -- blocks still pointing at the removed parent (#905 fix-forward).
  delete from schedule_blackout_windows
  where owner_id = p_owner_id and schedule_project_id = p_project_id
    and id not in (select p_project_id || '_' || (bw ->> 'id') from jsonb_array_elements(coalesce(v_board -> 'blackoutWindows', '[]'::jsonb)) as bw);
  delete from schedule_calendars
  where owner_id = p_owner_id and schedule_project_id = p_project_id
    and id not in (select p_project_id || '_' || (cal ->> 'id') from jsonb_array_elements(coalesce(v_board -> 'calendars', '[]'::jsonb)) as cal);

  -- 2. Project row itself: upsert core board-sourced fields. board_revision is deliberately never
  -- touched here (this function has no concurrency semantics of its own -- that's
  -- save_schedule_project_board's job); created_at is preserved on conflict, only updated_at moves.
  insert into schedule_projects (
    owner_id, id, name, project_type, template_id, start_date, end_date,
    is_public, next_id, next_task_number, client_metadata, created_at, updated_at
  )
  select
    p_owner_id, p_project_id, fsp.project_name, fsp.project_type, v_board ->> 'templateId',
    coalesce(fsp.start_date, (v_board ->> 'startDate')::date, current_date),
    coalesce(fsp.end_date, (v_board ->> 'endDate')::date, current_date),
    fsp.is_public,
    coalesce((v_board ->> 'nextId')::int, 1),
    coalesce((v_board ->> 'nextTaskNumber')::int, 1010),
    jsonb_build_object(
      'weekWidth', v_board -> 'weekWidth',
      'categoryNames', coalesce(v_board -> 'categoryNames', '{}'::jsonb),
      'starterChips', coalesce(v_board -> 'starterChips', '[]'::jsonb),
      'customChips', coalesce(v_board -> 'customChips', '[]'::jsonb)
    ),
    now(), now()
  from forge_scheduling_projects fsp
  where fsp.owner_id = p_owner_id and fsp.id = p_project_id
  on conflict (owner_id, id) do update set
    name = excluded.name, project_type = excluded.project_type, template_id = excluded.template_id,
    start_date = excluded.start_date, end_date = excluded.end_date, is_public = excluded.is_public,
    next_id = excluded.next_id, next_task_number = excluded.next_task_number,
    client_metadata = excluded.client_metadata, updated_at = now();

  -- 3. Calendars: upsert by id, name/working_days only -- holidays are never part of this table's
  -- write path.
  insert into schedule_calendars (owner_id, id, schedule_project_id, name, working_days, created_at, updated_at)
  select
    p_owner_id, p_project_id || '_' || (cal ->> 'id'), p_project_id, cal ->> 'name',
    coalesce(cal -> 'workingDays', '[1,2,3,4,5]'::jsonb), now(), now()
  from jsonb_array_elements(coalesce(v_board -> 'calendars', '[]'::jsonb)) as cal
  on conflict (owner_id, id) do update set
    name = excluded.name, working_days = excluded.working_days, updated_at = now();

  -- 4. Default calendar.
  update schedule_projects sp
  set default_calendar_id = case when v_board ->> 'defaultCalendarId' is null then null else p_project_id || '_' || (v_board ->> 'defaultCalendarId') end
  where sp.owner_id = p_owner_id and sp.id = p_project_id;

  -- 5. WBS nodes: upsert by id.
  insert into schedule_wbs_nodes (owner_id, id, schedule_project_id, parent_id, code, name, sort_order, created_at, updated_at)
  select
    p_owner_id, p_project_id || '_' || (node ->> 'id'), p_project_id,
    case when node ->> 'parentId' is null then null else p_project_id || '_' || (node ->> 'parentId') end,
    coalesce(node ->> 'code', ''), node ->> 'name', coalesce((node ->> 'order')::int, 0), now(), now()
  from jsonb_array_elements(coalesce(v_board -> 'wbs' -> 'nodes', '[]'::jsonb)) as node
  on conflict (owner_id, id) do update set
    parent_id = excluded.parent_id, code = excluded.code, name = excluded.name,
    sort_order = excluded.sort_order, updated_at = now();

  -- 6. Blackout windows: upsert by id.
  insert into schedule_blackout_windows (owner_id, id, schedule_project_id, label, start_date, end_date, created_at)
  select
    p_owner_id, p_project_id || '_' || (bw ->> 'id'), p_project_id, bw ->> 'label',
    (bw ->> 'startDate')::date, (bw ->> 'endDate')::date, now()
  from jsonb_array_elements(coalesce(v_board -> 'blackoutWindows', '[]'::jsonb)) as bw
  on conflict (owner_id, id) do update set
    label = excluded.label, start_date = excluded.start_date, end_date = excluded.end_date;

  -- 7. Lanes: upsert by id.
  insert into schedule_lanes (owner_id, id, schedule_project_id, name, color, calendar_id, sort_order, created_at, updated_at)
  select
    p_owner_id, p_project_id || '_' || (lane ->> 'id'), p_project_id, lane ->> 'name', null,
    case when lane ->> 'calendarId' is null then null else p_project_id || '_' || (lane ->> 'calendarId') end,
    ordinality - 1, now(), now()
  from jsonb_array_elements(coalesce(v_board -> 'lanes', '[]'::jsonb)) with ordinality as t(lane, ordinality)
  on conflict (owner_id, id) do update set
    name = excluded.name, calendar_id = excluded.calendar_id, sort_order = excluded.sort_order, updated_at = now();

  -- 8. Unified activity blocks: upsert by id, ONE row per board.blocks entry, carrying whichever
  -- of lane_id/wbs_node_id (or both) the block actually has -- this is the slice-1 change.
  -- actual_start/actual_finish/constraint_type/constraint_date/calendar_id/early_start/
  -- early_finish/late_start/late_finish/total_float_days/is_critical remain excluded from the
  -- UPDATE SET, same as before this migration -- those routes still own their own fields.
  --
  -- percent_complete: board-sourced only when the EXISTING row has no lane_id and the
  -- submitted block has none either (WBS-only, never placed on the Gantt) -- guarding on
  -- the existing row as well means an unplacing save carrying a stale board
  -- percentComplete cannot clobber relational progress on its way to unplacing the row
  -- (#891 fix-forward, Dec 25 2026).
  --
  -- start_date/duration_days still branch on v_schema_version exactly as before (SCHED-21B1);
  -- start_date is additionally null when the block has no laneId (not placed) regardless of
  -- schema version -- a WBS-only activity has no real calendar date to compute.
  insert into schedule_blocks (
    owner_id, id, task_code, schedule_project_id, lane_id, wbs_node_id, label, category, block_type,
    start_date, duration_days, percent_complete, font_size, text_color, bold, sort_order,
    created_at, updated_at
  )
  select
    p_owner_id, p_project_id || '_' || (block ->> 'id'), block ->> 'taskCode', p_project_id,
    case when block ->> 'laneId' is null then null else p_project_id || '_' || (block ->> 'laneId') end,
    case when block ->> 'wbsId' is null then null else p_project_id || '_' || (block ->> 'wbsId') end,
    block ->> 'label', block ->> 'category',
    case when (block ->> 'milestone')::boolean then 'milestone' else 'task' end,
    case
      when block ->> 'laneId' is null then null
      when v_schema_version >= 2 then (v_board ->> 'startDate')::date + ((block ->> 'startOffsetDays')::int)
      else (v_board ->> 'startDate')::date + (((block ->> 'startIdx')::int) * 7)
    end,
    coalesce(
      case
        when (block ->> 'milestone')::boolean then 0
        when v_schema_version >= 2 then (block ->> 'durationDays')::int
        else ((block ->> 'duration')::int) * 7
      end,
      0
    ),
    coalesce((block ->> 'percentComplete')::int, 0), (block ->> 'fontSize')::numeric, block ->> 'textColor',
    coalesce((block ->> 'bold')::boolean, true), coalesce((block ->> 'sortOrder')::int, 0), now(), now()
  from jsonb_array_elements(coalesce(v_board -> 'blocks', '[]'::jsonb)) as block
  on conflict (owner_id, id) do update set
    task_code = excluded.task_code, lane_id = excluded.lane_id, wbs_node_id = excluded.wbs_node_id,
    label = excluded.label, category = excluded.category, block_type = excluded.block_type,
    start_date = excluded.start_date, duration_days = excluded.duration_days,
    percent_complete = case when excluded.lane_id is null and schedule_blocks.lane_id is null then excluded.percent_complete else schedule_blocks.percent_complete end,
    font_size = excluded.font_size, text_color = excluded.text_color,
    bold = excluded.bold, sort_order = excluded.sort_order, updated_at = now();

  -- 8b. Backward compat only: a legacy wbs.activities[] entry not already present in board.blocks
  -- (an old cached client bundle that hasn't picked up the unified-block shape yet, or a board
  -- this function hasn't resynced since before this migration). Once every client sends unified
  -- blocks (per schedulingBoardState.js's migrateLegacyWbsActivitiesIntoBlocks, which runs on
  -- every load), this WHERE NOT EXISTS always excludes everything and the branch is inert -- kept
  -- for the dual-read window, not deleted, per slice 1's own "additive-first with dual-read"
  -- requirement. percentComplete is board-sourced here ONLY when the extant row has no
  -- lane_id: the WHERE NOT EXISTS above checks the submitted blocks array, not the
  -- database, so this arm can still conflict with a row that was placed (and progressed
  -- relationally) after the legacy bundle loaded -- that row's percent_complete is
  -- relationally owned and must survive this save (#891 fix-forward, Dec 25 2026).
  -- Board-owned fields (label/duration/wbs/sort) still land, so the legacy client's
  -- pending edits are accepted, not silently discarded.
  --
  -- Placement: lane_id/start_date are preserved only if the extant
  -- lane survives this board (still in board.lanes, so section 8c
  -- will not prune it). If the lane was removed from the board, the
  -- retained legacy row is detached (lane_id/start_date null) here,
  -- before 8c deletes the lane -- otherwise the stale lane_id makes
  -- the 8c prune cascade-delete the retained block and its children
  -- (#951 residual fix-forward, Dec 28 2026). The percent guard
  -- below still reads the original row's lane_id (all UPDATE SET
  -- right-hand sides evaluate against the pre-update row), so a
  -- detached-this-save placed row keeps its relational percent.
  insert into schedule_blocks (
    owner_id, id, task_code, schedule_project_id, lane_id, wbs_node_id, label, category, block_type,
    start_date, duration_days, percent_complete, bold, sort_order, created_at, updated_at
  )
  select
    p_owner_id, p_project_id || '_' || (activity ->> 'id'), activity ->> 'code', p_project_id, null,
    p_project_id || '_' || (activity ->> 'wbsId'), activity ->> 'name', 'wbs', 'task', null,
    case
      when v_schema_version >= 2 then coalesce((activity ->> 'durationDays')::int, 0)
      else coalesce(((activity ->> 'durationWeeks')::int) * 7, 0)
    end,
    coalesce((activity ->> 'percentComplete')::int, 0), true,
    coalesce((activity ->> 'order')::int, 0), now(), now()
  from jsonb_array_elements(coalesce(v_board -> 'wbs' -> 'activities', '[]'::jsonb)) as activity
  where not exists (
    select 1 from jsonb_array_elements(coalesce(v_board -> 'blocks', '[]'::jsonb)) as block
    where (block ->> 'id') = (activity ->> 'id')
  )
  on conflict (owner_id, id) do update set
    task_code = excluded.task_code, wbs_node_id = excluded.wbs_node_id, label = excluded.label,
    lane_id = case
      when exists (
        select 1 from schedule_lanes sl
        where sl.owner_id = p_owner_id and sl.schedule_project_id = p_project_id
          and sl.id = schedule_blocks.lane_id
          and sl.id not in (select p_project_id || '_' || (lane ->> 'id') from jsonb_array_elements(coalesce(v_board -> 'lanes', '[]'::jsonb)) as lane)
      ) then null
      else schedule_blocks.lane_id
    end,
    start_date = case
      when exists (
        select 1 from schedule_lanes sl
        where sl.owner_id = p_owner_id and sl.schedule_project_id = p_project_id
          and sl.id = schedule_blocks.lane_id
          and sl.id not in (select p_project_id || '_' || (lane ->> 'id') from jsonb_array_elements(coalesce(v_board -> 'lanes', '[]'::jsonb)) as lane)
      ) then null
      else schedule_blocks.start_date
    end,
    duration_days = excluded.duration_days,
    percent_complete = case when schedule_blocks.lane_id is null then excluded.percent_complete else schedule_blocks.percent_complete end,
    sort_order = excluded.sort_order, updated_at = now();

  -- 8c. Prune lanes/WBS nodes genuinely removed from the board, only
  -- AFTER retained blocks/nodes have been upserted onto their new
  -- lane/wbs/parent (or null). schedule_blocks.lane_id/wbs_node_id
  -- and schedule_wbs_nodes.parent_id are ON DELETE CASCADE, so
  -- pruning parents first (the old section-1 order) cascade-deleted
  -- retained placed/WBS-only blocks -- with their relational
  -- actuals/progress and expense/resource/work-package child links
  -- -- and section 8 then recreated them from board JSON as new row
  -- incarnations (#905 fix-forward). Explicitly deleted blocks were
  -- already pruned in section 1, so their parents prune cleanly here.
  delete from schedule_lanes
  where owner_id = p_owner_id and schedule_project_id = p_project_id
    and id not in (select p_project_id || '_' || (lane ->> 'id') from jsonb_array_elements(coalesce(v_board -> 'lanes', '[]'::jsonb)) as lane);
  delete from schedule_wbs_nodes
  where owner_id = p_owner_id and schedule_project_id = p_project_id
    and id not in (select p_project_id || '_' || (node ->> 'id') from jsonb_array_elements(coalesce(v_board -> 'wbs' -> 'nodes', '[]'::jsonb)) as node);

  -- 9. Dependencies: upsert by id. lag_days is untouched by SCHED-21B1 -- it has always been
  -- day-precise, never week-encoded, in either board schema version.
  insert into schedule_dependencies (owner_id, id, predecessor_id, successor_id, relationship_type, lag_days, created_at)
  select
    p_owner_id, p_project_id || '_' || (dep ->> 'id'), p_project_id || '_' || (dep ->> 'predecessorId'),
    p_project_id || '_' || (dep ->> 'successorId'), dep ->> 'relationshipType',
    coalesce((dep ->> 'lagDays')::int, 0), now()
  from jsonb_array_elements(coalesce(v_board -> 'dependencies', '[]'::jsonb)) as dep
  on conflict (owner_id, id) do update set
    predecessor_id = excluded.predecessor_id, successor_id = excluded.successor_id,
    relationship_type = excluded.relationship_type, lag_days = excluded.lag_days;
end;
$$;

revoke all on function sync_schedule_project_from_board(text, text) from public;
grant execute on function sync_schedule_project_from_board(text, text) to authenticated;
