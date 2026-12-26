-- Fix-forward #893 (ChatGPT post-merge NEEDS CHANGES, Dec 25 2026; reviewed head
-- 276433c7): WBS-only activities cannot persist in the Unassigned tray.
--
-- The tray is an explicitly designed state: unassignedActivityBlocks (wbsState.js)
-- lists every block with wbsId null, and delete-with-unassign / assignBlockToWbs(null)
-- send a WBS-only activity there (lane_id already null, wbs_node_id -> null). But
-- 20260827000000:151 requires check (lane_id is not null or wbs_node_id is not null),
-- so the unified sync (20261222020000) insert of the null/null row violates the CHECK
-- and the whole board save fails -- the activity can neither persist unassigned nor
-- be deleted-with-unassign. Proven pre-fix on PGlite with the real CHECK + real sync
-- SQL: "new row for relation schedule_blocks violates check constraint".
--
-- Fix: the Unassigned tray is a persistable state, so drop that one CHECK. The
-- constraint was created unnamed, so its name is Postgres-assigned and not stable to
-- hardcode -- drop by definition lookup instead. Idempotent: a second apply finds no
-- matching constraint and is a no-op. No other constraint is touched; lane/wbs FKs
-- still cascade on lane/node delete exactly as before.
--
-- FILE-ONLY: applying to production needs Jason's separate word. Until applied, live
-- delete-with-unassign of a WBS-only activity still fails the save.
do $$
declare
  v_conname text;
begin
  select conname into v_conname
  from pg_constraint
  where conrelid = 'public.schedule_blocks'::regclass
    and contype = 'c'
    and pg_get_constraintdef(oid) ilike '%lane_id is not null%or%wbs_node_id is not null%'
  limit 1;
  if v_conname is not null then
    execute format('alter table public.schedule_blocks drop constraint %I', v_conname);
  end if;
end $$;
