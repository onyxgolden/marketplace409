-- Scheduling slice 1 (unify activity populations, Jason's slices 1-6 done-definition, Dec 21
-- 2026): before this migration, a Gantt block (board.blocks[], lane_id set, wbs_node_id always
-- null) and a WBS activity (board.wbs.activities[], wbs_node_id set, lane_id always null) were
-- two disjoint schedule_blocks row populations by construction -- the schema itself has always
-- allowed one row to carry both (see 20260827000000's own check (lane_id is not null or
-- wbs_node_id is not null), an OR not an XOR), but this function, the live write path for every
-- real schedule save, never set both on one row. From here on the frontend sends ONE unified
-- board.blocks[] array (see schedulingBoardState.js's migrateLegacyWbsActivitiesIntoBlocks /
-- assignBlockToWbs / withDerivedWbsActivities) where a block may carry laneId, wbsId, both, or
-- (not yet placed, not yet WBS-assigned -- shouldn't happen in practice but not enforced
-- client-side either) neither.
--
-- This redefines sync_schedule_project_from_board ONLY in its activity-block section (was 8a/8b,
-- now a single section 8 plus a backward-compat 8b for a payload that still separately sends
-- wbs.activities entries not yet folded into blocks -- an old cached client bundle, or a board
-- this function itself hasn't resynced yet). Every other section is byte-identical to the
-- 20261110060000 redefinition; save_schedule_project_board is untouched (it only calls this
-- function, never duplicates its logic).
--
-- percent_complete authority (the one genuinely risky part of this change): a SEPARATE, already-
-- live progress-tracking path (PATCH /api/forge/scheduling/[projectId]/blocks/[taskCode], see
-- SchedulingBoard.jsx's updateBlockProgress) writes percent_complete directly to schedule_blocks
-- for a Gantt-placed block, deliberately OUTSIDE the board jsonb -- board.blocks has never carried
-- percentComplete for a placed block, specifically so a stale in-memory board save could never
-- clobber that direct write (see scheduleProjectAssembly.js's own comment on this). Slice 1 adds
-- percentComplete onto EVERY board.blocks entry (client-side, for the new WBS-assignment UI), so
-- this function must not let that reintroduce the exact hazard it was designed to avoid: for any
-- row that has a lane_id (Gantt-placed, whether or not it's also WBS-assigned), percent_complete
-- stays excluded from the UPDATE SET, exactly as before this migration -- board-sourced
-- percent_complete only takes effect for a row with no lane_id (WBS-only, never placed), which is
-- the one case that already had board-sourced percent_complete before this migration (the old
-- section 8b) and never had a competing direct-write path. A block that is BOTH placed AND
-- WBS-assigned therefore has its percent_complete owned by the existing progress-tracking path,
-- not the Activities page, until a later slice gives that double-assignment case its own explicit
-- resolution -- a known, documented slice-1 boundary, not an oversight.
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
  delete from schedule_lanes
  where owner_id = p_owner_id and schedule_project_id = p_project_id
    and id not in (select p_project_id || '_' || (lane ->> 'id') from jsonb_array_elements(coalesce(v_board -> 'lanes', '[]'::jsonb)) as lane);
  delete from schedule_wbs_nodes
  where owner_id = p_owner_id and schedule_project_id = p_project_id
    and id not in (select p_project_id || '_' || (node ->> 'id') from jsonb_array_elements(coalesce(v_board -> 'wbs' -> 'nodes', '[]'::jsonb)) as node);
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
  -- percent_complete: board-sourced only when the row has no lane_id (WBS-only, never placed on
  -- the Gantt) -- see the function-level comment above for why a placed row (Gantt-only or
  -- unified) must keep percent_complete server-authoritative, excluded here exactly like every
  -- Gantt block before this migration.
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
    percent_complete = case when excluded.lane_id is null then excluded.percent_complete else schedule_blocks.percent_complete end,
    font_size = excluded.font_size, text_color = excluded.text_color,
    bold = excluded.bold, sort_order = excluded.sort_order, updated_at = now();

  -- 8b. Backward compat only: a legacy wbs.activities[] entry not already present in board.blocks
  -- (an old cached client bundle that hasn't picked up the unified-block shape yet, or a board
  -- this function hasn't resynced since before this migration). Once every client sends unified
  -- blocks (per schedulingBoardState.js's migrateLegacyWbsActivitiesIntoBlocks, which runs on
  -- every load), this WHERE NOT EXISTS always excludes everything and the branch is inert -- kept
  -- for the dual-read window, not deleted, per slice 1's own "additive-first with dual-read"
  -- requirement. percentComplete is board-sourced here, same as always (this row can never have a
  -- competing direct percent_complete writer -- it was never placed on the Gantt by construction).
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
    duration_days = excluded.duration_days, percent_complete = excluded.percent_complete,
    sort_order = excluded.sort_order, updated_at = now();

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
