-- FORGE Timekeeper fix-forward #940 (ChatGPT post-merge re-review
-- Dec 28, 2026, P1 stale payroll splits + export audit) --
-- synthetic-only slice; no real payroll, no partner send, no gate
-- change.
--
-- FILE ONLY -- applying to production needs Jason's separate word,
-- after 20261228120000_forge_timekeeper_payroll_integrity.sql in
-- timestamp order. The export route calls the new
-- tk_begin_export_snapshot / tk_finalize_export names, so until this
-- file is applied the route fails closed with the plain-words 503
-- and records nothing; there is no fallback to the old snapshot RPC
-- (its execute grant is revoked below once this file applies).
--
-- What was wrong (#940):
--  1. tk_update_job allowed rule/anchor edits while only drafts
--     existed, then updated the job without recomputing draft rows
--     or fencing the job/week. A draft 10-hour day saved 8 ST / 2 OT
--     under a daily cap of 8 stayed 8/2 after the cap moved to 10,
--     and tk_transition_timesheet only stamped status -- so the
--     stale split approved, locked and exported, with completeness
--     checks still passing.
--  2. tk_export_snapshot committed a tk_exports record BEFORE the
--     route verified rows and formatted the CSV, so a route refusal
--     had already left an export record; and file_sha256 hashed the
--     snapshot JSON, not the CSV bytes, with no distinct digest.
--
-- Fix, database-enforced:
--  1. Job-rules fence: every week mutation takes a SHARED
--     per-(owner, job) advisory transaction lock inside
--     tk_internal_lock_week, before reading the workweek anchor.
--     Rule-bearing edits (job rules/anchor via tk_update_job, craft
--     code/rate/burden, worker payroll ID / per-diem eligibility --
--     all through tk_internal_has_final_hours, which now fences
--     before it checks) and job delete take the EXCLUSIVE fence.
--     Rule edit vs approve/lock therefore serializes: whichever
--     commits first wins, the other sees the new state.
--  2. A rule edit recomputes every affected editable (draft)
--     worker week under the new rules/anchor in the same
--     transaction; final hours still freeze rule edits outright.
--  3. Belt: approve and lock recompute the sheet's workers' whole
--     week from current rules under the fences before stamping
--     status, so no stale split -- including one predating this
--     migration -- can lock or export. A recompute that would
--     re-split a locked sheet aborts the whole transition.
--  4. Export is two-phase with explicit state: tk_exports gains
--     status (pending / finalized / legacy), snapshot_sha256,
--     finalized_at, finalized_by_user_id. tk_begin_export_snapshot
--     inserts a PENDING row (file_sha256 null) whose
--     snapshot_sha256 binds the snapshot JSON. The route verifies
--     completeness, formats the CSV, hashes the CSV bytes, then
--     tk_finalize_export binds file_sha256 to those bytes -- only
--     then is the export completed and the CSV returned. A route
--     refusal leaves a pending row, never a completed export.
--     Finalize is idempotent for the same file/row-count/snapshot
--     and refuses a different file for an already-finalized export.
--     Pre-existing rows are marked 'legacy': their file_sha256 may
--     be a snapshot hash (#940) or a CSV hash (pre-#940) and is not
--     relabeled as either.
--
-- RPC errors keep the TK_* prefix contract: TK_CONFLICT (409),
-- TK_INVALID (400), TK_NOT_FOUND (404), TK_FORBIDDEN (403).

-- ---- export state columns ---------------------------------------------------

alter table tk_exports
    add column if not exists status text,
    add column if not exists snapshot_sha256 text,
    add column if not exists finalized_at timestamptz,
    add column if not exists finalized_by_user_id uuid;

update tk_exports
   set status = 'legacy',
       finalized_at = coalesce(finalized_at, created_at)
 where status is null;

alter table tk_exports
    alter column status set default 'pending',
    alter column status set not null;

alter table tk_exports drop constraint if exists tk_exports_status_check;
alter table tk_exports add constraint tk_exports_status_check
    check (status in ('pending', 'finalized', 'legacy'));

-- Pending means no file exists yet; finalized means both digests and
-- the finalize stamp are bound. Legacy rows predate the distinction
-- and are unconstrained beyond the status value.
alter table tk_exports drop constraint if exists tk_exports_finalize_state_check;
alter table tk_exports add constraint tk_exports_finalize_state_check
    check (
      (status = 'pending'
         and file_sha256 is null and finalized_at is null
         and snapshot_sha256 ~ '^[0-9a-f]{64}$')
      or (status = 'finalized'
         and file_sha256 ~ '^[0-9a-f]{64}$'
         and snapshot_sha256 ~ '^[0-9a-f]{64}$'
         and finalized_at is not null)
      or status = 'legacy'
    );

-- ---- job-rules fence helpers (no execute grant to authenticated) ------------

-- One advisory key per (owner, job): week mutations and export
-- snapshots hold it SHARED, rule-bearing edits and job delete hold
-- it EXCLUSIVE. Transaction-scoped, so it releases on commit or
-- rollback with no unlock path to forget.
create or replace function public.tk_internal_lock_job_rules_shared(
  p_owner_id text, p_job_id text
)
returns void
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
begin
  perform pg_advisory_xact_lock_shared(
    hashtextextended(p_owner_id || ':' || p_job_id || ':rules', 940));
end;
$$;

create or replace function public.tk_internal_lock_job_rules_exclusive(
  p_owner_id text, p_job_id text
)
returns void
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
begin
  perform pg_advisory_xact_lock(
    hashtextextended(p_owner_id || ':' || p_job_id || ':rules', 940));
end;
$$;

-- ---- week lock: shared fence before the anchor read --------------------------

create or replace function public.tk_internal_lock_week(
  p_owner_id text, p_job_id text, p_any_date date
)
returns date
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_anchor date;
  v_week_start date;
begin
  -- Shared job-rules fence FIRST, before reading the anchor: a rule
  -- edit holds the exclusive fence, so the anchor read below and the
  -- whole week mutation serialize against rule/anchor changes. The
  -- fence is transaction-scoped; shared holders run concurrently.
  perform tk_internal_lock_job_rules_shared(p_owner_id, p_job_id);
  select workweek_start into v_anchor from tk_jobs
   where owner_id = p_owner_id and id = p_job_id;
  if not found then
    raise exception 'TK_NOT_FOUND: That job was not found.';
  end if;
  v_week_start := tk_internal_week_start(p_any_date, v_anchor);
  perform pg_advisory_xact_lock(
    hashtextextended(p_owner_id || ':' || p_job_id || ':' || v_week_start::text, 919));
  return v_week_start;
end;
$$;

-- ---- final-hours check: fence first, then check ------------------------------

create or replace function public.tk_internal_has_final_hours(
  p_owner_id text, p_job_id text,
  p_craft_id text default null, p_worker_id text default null
)
returns boolean
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
begin
  -- Fence, then check, in one operation: the exclusive job-rules
  -- advisory lock is held to transaction end, so an approve/lock
  -- (shared fence via tk_internal_lock_week) either commits before
  -- this check runs -- and is seen here -- or queues behind the
  -- caller's rule edit. A check without the fence is the #940 race.
  -- Callers are rule-bearing edits only; never call this from a week
  -- mutation, which already holds the shared fence.
  perform tk_internal_lock_job_rules_exclusive(p_owner_id, p_job_id);
  return exists (
    select 1
      from tk_time_entries e
      join tk_timesheets s
        on s.owner_id = e.owner_id and s.id = e.timesheet_id
     where e.owner_id = p_owner_id and e.job_id = p_job_id
       and s.status in ('approved', 'locked')
       and (p_craft_id is null or e.craft_id = p_craft_id)
       and (p_worker_id is null or e.worker_id = p_worker_id)
  );
end;
$$;

-- ---- job update: serialized rule edit + draft recompute ----------------------

create or replace function public.tk_update_job(
  p_owner_id text, p_job_id text, p_job jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_old tk_jobs%rowtype;
  v_rules_changed boolean;
  v_week record;
  v_recomputed integer := 0;
begin
  perform tk_internal_assert_workspace(p_owner_id);
  select * into v_old from tk_jobs
   where owner_id = p_owner_id and id = p_job_id for update;
  if not found then
    raise exception 'TK_NOT_FOUND: That job was not found.';
  end if;
  if coalesce(trim(p_job ->> 'name'), '') = '' then
    raise exception 'TK_INVALID: Give the job a name.';
  end if;
  v_rules_changed :=
       coalesce(nullif(p_job ->> 'ot_preset', ''), v_old.ot_preset) <> v_old.ot_preset
    or coalesce((p_job ->> 'daily_st_cap')::numeric, v_old.daily_st_cap) <> v_old.daily_st_cap
    or coalesce((p_job ->> 'daily_dt_after')::numeric, v_old.daily_dt_after) <> v_old.daily_dt_after
    or coalesce((p_job ->> 'weekly_st_cap')::numeric, v_old.weekly_st_cap) <> v_old.weekly_st_cap
    or coalesce((p_job ->> 'seventh_day_dt')::boolean, v_old.seventh_day_dt) <> v_old.seventh_day_dt
    or coalesce(nullif(p_job ->> 'per_diem_rule', ''), v_old.per_diem_rule) <> v_old.per_diem_rule
    or coalesce((p_job ->> 'per_diem_rate_cents')::integer, v_old.per_diem_rate_cents) <> v_old.per_diem_rate_cents
    or nullif(p_job ->> 'workweek_start', '')::date is distinct from v_old.workweek_start;
  -- tk_internal_has_final_hours takes the exclusive job-rules fence
  -- before checking, so this edit serializes against every week
  -- mutation (approve/lock/entry save) on the job: an approval in
  -- flight commits first and freezes the edit below, or queues
  -- behind this transaction and approves the recomputed splits.
  if v_rules_changed
     and tk_internal_has_final_hours(p_owner_id, p_job_id) then
    raise exception 'TK_CONFLICT: Overtime and per-diem rules cannot change after crew sheets are approved or locked on this job. Nothing was saved.';
  end if;
  update tk_jobs set
    name = trim(p_job ->> 'name'),
    client_name = nullif(trim(coalesce(p_job ->> 'client_name', '')), ''),
    site_name = nullif(trim(coalesce(p_job ->> 'site_name', '')), ''),
    ot_preset = coalesce(nullif(p_job ->> 'ot_preset', ''), ot_preset),
    daily_st_cap = coalesce((p_job ->> 'daily_st_cap')::numeric, daily_st_cap),
    daily_dt_after = coalesce((p_job ->> 'daily_dt_after')::numeric, daily_dt_after),
    weekly_st_cap = coalesce((p_job ->> 'weekly_st_cap')::numeric, weekly_st_cap),
    seventh_day_dt = coalesce((p_job ->> 'seventh_day_dt')::boolean, seventh_day_dt),
    per_diem_rule = coalesce(nullif(p_job ->> 'per_diem_rule', ''), per_diem_rule),
    per_diem_rate_cents = coalesce((p_job ->> 'per_diem_rate_cents')::integer, per_diem_rate_cents),
    workweek_start = nullif(p_job ->> 'workweek_start', '')::date,
    updated_at = now()
  where owner_id = p_owner_id and id = p_job_id;
  if v_rules_changed then
    -- Recompute every affected editable worker week under the NEW
    -- rules/anchor in this same transaction (#940: a draft saved
    -- 8 ST / 2 OT under an 8-hour cap must become 10 ST / 0 OT when
    -- the cap moves to 10, not lock/export the stale split). Final
    -- hours froze the edit above, so every entry week here is
    -- editable; the recompute still aborts whole if it would
    -- re-split a locked sheet. Distinct (worker, new week start)
    -- pairs, deterministic order.
    for v_week in
      select distinct e.worker_id,
             tk_internal_week_start(
               e.work_date,
               nullif(p_job ->> 'workweek_start', '')::date) as week_start
        from tk_time_entries e
        join tk_timesheets s
          on s.owner_id = e.owner_id and s.id = e.timesheet_id
       where e.owner_id = p_owner_id and e.job_id = p_job_id
         and s.status = 'draft'
       order by e.worker_id, week_start
    loop
      perform tk_internal_recompute_worker_week(
        p_owner_id, p_job_id, v_week.worker_id, v_week.week_start);
      v_recomputed := v_recomputed + 1;
    end loop;
  end if;
  return jsonb_build_object('outcome', 'ok', 'job_id', p_job_id,
    'recomputed_worker_weeks', v_recomputed);
end;
$$;

-- ---- job delete: fenced against in-flight approvals --------------------------

create or replace function public.tk_delete_job(p_owner_id text, p_job_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_job tk_jobs%rowtype;
  v_workers integer;
  v_sheets integer;
begin
  perform tk_internal_assert_workspace(p_owner_id);
  select * into v_job from tk_jobs
   where owner_id = p_owner_id and id = p_job_id for update;
  if not found then
    raise exception 'TK_NOT_FOUND: That job was not found.';
  end if;
  -- Exclusive job-rules fence (after the job row lock, the same order
  -- as tk_update_job): an approve/lock in flight commits first and
  -- is seen by the checks below, or queues behind the delete and
  -- then finds no job. Without it a sheet could approve mid-delete.
  perform tk_internal_lock_job_rules_exclusive(p_owner_id, p_job_id);
  if not v_job.is_demo and (
       exists (select 1 from tk_timesheets
                where owner_id = p_owner_id and job_id = p_job_id
                  and status in ('approved', 'locked'))
    or exists (select 1 from tk_revisions r
                join tk_timesheets s
                  on s.owner_id = r.owner_id and s.id = r.timesheet_id
                where r.owner_id = p_owner_id and s.job_id = p_job_id)
    or exists (select 1 from tk_exports
                where owner_id = p_owner_id and job_id = p_job_id)) then
    raise exception 'TK_CONFLICT: This job has approved or locked crew sheets, revisions, or export batches, so it cannot be deleted. Payroll history is kept.';
  end if;
  select count(*) into v_workers from tk_workers
   where owner_id = p_owner_id and job_id = p_job_id;
  select count(*) into v_sheets from tk_timesheets
   where owner_id = p_owner_id and job_id = p_job_id;
  -- Explicit child deletes in FK-safe order; no cascade destroys audit.
  delete from tk_revisions r using tk_timesheets s
   where r.owner_id = p_owner_id and s.owner_id = r.owner_id
     and s.id = r.timesheet_id and s.job_id = p_job_id;
  delete from tk_exports where owner_id = p_owner_id and job_id = p_job_id;
  delete from tk_time_entries where owner_id = p_owner_id and job_id = p_job_id;
  delete from tk_timesheets where owner_id = p_owner_id and job_id = p_job_id;
  delete from tk_workers where owner_id = p_owner_id and job_id = p_job_id;
  delete from tk_crafts where owner_id = p_owner_id and job_id = p_job_id;
  delete from tk_jobs where owner_id = p_owner_id and id = p_job_id;
  return jsonb_build_object('outcome', 'ok', 'job_id', p_job_id,
    'name', v_job.name, 'worker_count', v_workers, 'sheet_count', v_sheets);
end;
$$;

-- ---- transition: recompute under the fences before stamping ------------------

create or replace function public.tk_transition_timesheet(
  p_owner_id text, p_timesheet_id text, p_status text, p_actor_name text
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_sheet tk_timesheets%rowtype;
  v_actor text := nullif(trim(coalesce(p_actor_name, '')), '');
  v_worker_ids text[];
begin
  perform tk_internal_assert_workspace(p_owner_id);
  if p_status not in ('draft', 'approved', 'locked') then
    raise exception 'TK_INVALID: Status must be draft, approved, or locked.';
  end if;
  select * into v_sheet from tk_timesheets
   where owner_id = p_owner_id and id = p_timesheet_id;
  if not found then
    raise exception 'TK_NOT_FOUND: That crew sheet was not found.';
  end if;
  perform tk_internal_lock_week(p_owner_id, v_sheet.job_id, v_sheet.work_date);
  select * into v_sheet from tk_timesheets
   where owner_id = p_owner_id and id = p_timesheet_id for update;
  if not found then
    raise exception 'TK_NOT_FOUND: That crew sheet was not found.';
  end if;
  if v_sheet.status = p_status then
    raise exception 'TK_CONFLICT: This crew sheet is already %.', p_status;
  end if;
  if not ((v_sheet.status = 'draft' and p_status = 'approved')
       or (v_sheet.status = 'approved' and p_status in ('locked', 'draft'))) then
    if v_sheet.status = 'locked' then
      raise exception 'TK_CONFLICT: This day is locked. Corrections are recorded as revisions, never silent edits.';
    end if;
    raise exception 'TK_CONFLICT: A % crew sheet cannot move straight to %.',
      v_sheet.status, p_status;
  end if;
  if p_status in ('approved', 'locked') then
    -- Locked recompute at approval/lock (#940 belt to the rule-edit
    -- recompute): stored splits are re-derived from the CURRENT job
    -- rules under the week + shared job-rules fences before the
    -- status stamps, so a stale draft split (saved under older
    -- rules, or predating this migration) can never lock or export.
    -- A recompute that would re-split a locked sheet in the week
    -- aborts the whole transition.
    select array_agg(distinct worker_id) into v_worker_ids
      from tk_time_entries
     where owner_id = p_owner_id and timesheet_id = p_timesheet_id;
    perform tk_internal_recompute_workers(
      p_owner_id, v_sheet.job_id, v_worker_ids, v_sheet.work_date);
  end if;
  if p_status = 'approved' then
    update tk_timesheets set status = 'approved',
      approved_by = v_actor, approved_at = now(),
      approved_by_user_id = auth.uid(),
      locked_by = null, locked_at = null, locked_by_user_id = null,
      updated_at = now()
     where owner_id = p_owner_id and id = p_timesheet_id;
  elsif p_status = 'locked' then
    update tk_timesheets set status = 'locked',
      locked_by = v_actor, locked_at = now(),
      locked_by_user_id = auth.uid(), updated_at = now()
     where owner_id = p_owner_id and id = p_timesheet_id;
  else
    update tk_timesheets set status = 'draft',
      approved_by = null, approved_at = null, approved_by_user_id = null,
      locked_by = null, locked_at = null, locked_by_user_id = null,
      updated_at = now()
     where owner_id = p_owner_id and id = p_timesheet_id;
  end if;
  return jsonb_build_object('outcome', 'ok',
    'timesheet_id', p_timesheet_id, 'status', p_status,
    'crew_name', v_sheet.crew_name, 'work_date', v_sheet.work_date);
end;
$$;

-- ---- export phase 1: pending snapshot ----------------------------------------

-- Same transactional snapshot read and completeness verification as
-- the #919 tk_export_snapshot, under a new name so a database
-- without this migration fails closed instead of recording a
-- completed-looking export. The inserted row is PENDING with
-- file_sha256 null; see tk_finalize_export.
create or replace function public.tk_begin_export_snapshot(
  p_owner_id text, p_export jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_job tk_jobs%rowtype;
  v_format text := p_export ->> 'format';
  v_period_start date;
  v_period_end date;
  v_sheet_ids text[];
  v_entry_count integer;
  v_referenced_workers integer;
  v_referenced_crafts integer;
  v_row_count integer;
  v_snapshot jsonb;
  v_hash text;
begin
  perform tk_internal_assert_workspace(p_owner_id);
  if coalesce(trim(p_export ->> 'id'), '') = '' then
    raise exception 'TK_INVALID: Every export needs an id.';
  end if;
  if v_format not in ('adp_csv', 'client_hours_csv') then
    raise exception 'TK_INVALID: Export format must be adp_csv or client_hours_csv.';
  end if;
  begin
    v_period_start := (p_export ->> 'period_start')::date;
    v_period_end := (p_export ->> 'period_end')::date;
  exception when others then
    raise exception 'TK_INVALID: Pick a real export period, start on or before end.';
  end;
  if v_period_end < v_period_start then
    raise exception 'TK_INVALID: Pick a real export period, start on or before end.';
  end if;
  -- Shared job-rules fence before reading the job: a rule edit
  -- either commits before this snapshot (and is frozen by the
  -- approved/locked hours being exported) or queues behind it.
  perform tk_internal_lock_job_rules_shared(
    p_owner_id, coalesce(p_export ->> 'job_id', ''));
  select * into v_job from tk_jobs
   where owner_id = p_owner_id and id = (p_export ->> 'job_id');
  if not found then
    raise exception 'TK_NOT_FOUND: That job was not found.';
  end if;

  select array_agg(id order by work_date, crew_name, id) into v_sheet_ids
    from (select id, work_date, crew_name from tk_timesheets
           where owner_id = p_owner_id and job_id = v_job.id
             and status in ('approved', 'locked')
             and work_date between v_period_start and v_period_end
           order by work_date, crew_name, id
           for share) sheets;
  if v_sheet_ids is null then
    raise exception 'TK_INVALID: No approved or locked crew sheets in that period, so there is nothing to export.';
  end if;

  select count(*), count(distinct e.worker_id), count(distinct e.craft_id)
    into v_entry_count, v_referenced_workers, v_referenced_crafts
    from tk_time_entries e
   where e.owner_id = p_owner_id and e.timesheet_id = any (v_sheet_ids);
  if v_entry_count = 0 then
    raise exception 'TK_INVALID: No approved or locked crew sheets in that period, so there is nothing to export.';
  end if;
  -- Completeness: no entry may reference a worker/craft off this job.
  if exists (select 1 from tk_time_entries e
              where e.owner_id = p_owner_id
                and e.timesheet_id = any (v_sheet_ids)
                and (e.job_id <> v_job.id
                     or not exists (select 1 from tk_workers w
                                     where w.owner_id = e.owner_id
                                       and w.id = e.worker_id
                                       and w.job_id = v_job.id)
                     or not exists (select 1 from tk_crafts c
                                     where c.owner_id = e.owner_id
                                       and c.id = e.craft_id
                                       and c.job_id = v_job.id))) then
    raise exception 'TK_CONFLICT: Export stopped: an entry references a worker or craft that is not on this job. Nothing was exported.';
  end if;

  if v_format = 'adp_csv' then
    select coalesce(sum((st_hundredths > 0)::integer
                      + (ot_hundredths > 0)::integer
                      + (dt_hundredths > 0)::integer), 0)
      into v_row_count
      from tk_time_entries
     where owner_id = p_owner_id and timesheet_id = any (v_sheet_ids);
    v_row_count := v_row_count + (
      select count(*) from tk_workers w
       where w.owner_id = p_owner_id and w.job_id = v_job.id
         and w.per_diem_eligible
         and exists (select 1 from tk_time_entries e
                      where e.owner_id = p_owner_id
                        and e.worker_id = w.id
                        and e.timesheet_id = any (v_sheet_ids)));
  else
    select count(*) into v_row_count
      from (select distinct cost_code, craft_id from tk_time_entries
             where owner_id = p_owner_id
               and timesheet_id = any (v_sheet_ids)) buckets;
  end if;

  v_snapshot := jsonb_build_object(
    'job', to_jsonb(v_job),
    'crafts', coalesce((select jsonb_agg(to_jsonb(c) order by c.code, c.id)
                          from tk_crafts c
                         where c.owner_id = p_owner_id and c.job_id = v_job.id),
                       '[]'::jsonb),
    'workers', coalesce((select jsonb_agg(to_jsonb(w)
                            order by w.full_name, w.payroll_employee_id, w.id)
                           from tk_workers w
                          where w.owner_id = p_owner_id and w.job_id = v_job.id),
                        '[]'::jsonb),
    'timesheets', coalesce((select jsonb_agg(to_jsonb(s)
                               order by s.work_date, s.crew_name, s.id)
                              from tk_timesheets s
                             where s.owner_id = p_owner_id
                               and s.id = any (v_sheet_ids)),
                           '[]'::jsonb),
    'entries', coalesce((select jsonb_agg(to_jsonb(e)
                            order by e.work_date, w.full_name,
                                     w.payroll_employee_id, e.cost_code,
                                     e.entry_seq)
                           from tk_time_entries e
                           join tk_workers w
                             on w.owner_id = e.owner_id and w.id = e.worker_id
                          where e.owner_id = p_owner_id
                            and e.timesheet_id = any (v_sheet_ids)),
                        '[]'::jsonb),
    'counts', jsonb_build_object(
      'sheets', array_length(v_sheet_ids, 1),
      'entries', v_entry_count,
      'referenced_workers', v_referenced_workers,
      'referenced_crafts', v_referenced_crafts,
      'row_count', v_row_count));
  v_hash := encode(sha256(convert_to(v_snapshot::text, 'UTF8')), 'hex');

  -- PENDING, explicitly (#940): the snapshot hash binds the snapshot
  -- JSON only. file_sha256 stays null until the route verifies the
  -- snapshot, formats the CSV, hashes the CSV bytes and calls
  -- tk_finalize_export. A route refusal leaves this pending row --
  -- visible audit of an attempted export, never a completed one.
  insert into tk_exports (
    owner_id, id, job_id, format, period_start, period_end, row_count,
    file_sha256, snapshot_sha256, status,
    generated_by, generated_by_user_id)
  values (p_owner_id, p_export ->> 'id', v_job.id, v_format,
          v_period_start, v_period_end, v_row_count,
          null, v_hash, 'pending',
          nullif(trim(coalesce(p_export ->> 'actor_name', '')), ''),
          auth.uid());

  return v_snapshot || jsonb_build_object(
    'outcome', 'ok', 'export_id', p_export ->> 'id',
    'format', v_format, 'row_count', v_row_count,
    'status', 'pending', 'snapshot_sha256', v_hash,
    'file_sha256', null);
end;
$$;

-- ---- export phase 2: verified finalization -----------------------------------

-- Bind the CSV file digest to a pending export. The route calls
-- this only after re-verifying snapshot completeness, formatting
-- the CSV and hashing its exact bytes. The snapshot digest and row
-- count must match the pending row, so finalization is bound to the
-- exact snapshot the route verified. Idempotent: repeating the same
-- finalization returns ok; a different file for a finalized export
-- is a conflict, never an overwrite. A refused finalization leaves
-- the row pending.
create or replace function public.tk_finalize_export(
  p_owner_id text, p_export_id text, p_file_sha256 text,
  p_row_count integer, p_snapshot_sha256 text
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_export tk_exports%rowtype;
begin
  perform tk_internal_assert_workspace(p_owner_id);
  if coalesce(p_file_sha256, '') !~ '^[0-9a-f]{64}$'
     or coalesce(p_snapshot_sha256, '') !~ '^[0-9a-f]{64}$'
     or p_row_count is null or p_row_count < 0 then
    raise exception 'TK_INVALID: Export finalization needs the CSV file hash, the snapshot hash, and the verified row count.';
  end if;
  select * into v_export from tk_exports
   where owner_id = p_owner_id and id = p_export_id for update;
  if not found then
    raise exception 'TK_NOT_FOUND: That export was not found.';
  end if;
  if v_export.status = 'finalized' then
    if v_export.file_sha256 = p_file_sha256
       and v_export.snapshot_sha256 = p_snapshot_sha256
       and v_export.row_count = p_row_count then
      return jsonb_build_object('outcome', 'ok',
        'export_id', p_export_id, 'status', 'finalized',
        'already_finalized', true,
        'file_sha256', v_export.file_sha256,
        'snapshot_sha256', v_export.snapshot_sha256,
        'row_count', v_export.row_count);
    end if;
    raise exception 'TK_CONFLICT: This export is already finalized with a different file. Re-export the period as a new batch instead; nothing was changed.';
  end if;
  if v_export.status <> 'pending' then
    raise exception 'TK_CONFLICT: This export predates verified finalization and cannot be finalized. Re-export the period as a new batch.';
  end if;
  if v_export.snapshot_sha256 <> p_snapshot_sha256
     or v_export.row_count <> p_row_count then
    raise exception 'TK_CONFLICT: Export stopped: the verified file does not match the pending snapshot, so nothing was finalized.';
  end if;
  update tk_exports set
    status = 'finalized',
    file_sha256 = p_file_sha256,
    finalized_at = now(),
    finalized_by_user_id = auth.uid()
  where owner_id = p_owner_id and id = p_export_id;
  return jsonb_build_object('outcome', 'ok',
    'export_id', p_export_id, 'status', 'finalized',
    'already_finalized', false,
    'file_sha256', p_file_sha256,
    'snapshot_sha256', p_snapshot_sha256,
    'row_count', p_row_count);
end;
$$;

-- ---- function grants -----------------------------------------------------------

revoke all on function public.tk_internal_lock_job_rules_shared(text, text)
  from public, anon, authenticated;
revoke all on function public.tk_internal_lock_job_rules_exclusive(text, text)
  from public, anon, authenticated;
revoke all on function public.tk_internal_lock_week(text, text, date)
  from public, anon, authenticated;
revoke all on function public.tk_internal_has_final_hours(text, text, text, text)
  from public, anon, authenticated;

revoke all on function public.tk_update_job(text, text, jsonb) from public, anon;
revoke all on function public.tk_delete_job(text, text) from public, anon;
revoke all on function public.tk_transition_timesheet(text, text, text, text)
  from public, anon;
revoke all on function public.tk_begin_export_snapshot(text, jsonb)
  from public, anon;
revoke all on function public.tk_finalize_export(text, text, text, integer, text)
  from public, anon;
-- The pre-#940 snapshot RPC recorded a completed-looking export
-- before CSV verification; no authenticated caller may use it once
-- this migration applies. The function body stays for audit/rollback
-- reference only.
revoke all on function public.tk_export_snapshot(text, jsonb)
  from public, anon, authenticated;

grant execute on function public.tk_update_job(text, text, jsonb) to authenticated;
grant execute on function public.tk_delete_job(text, text) to authenticated;
grant execute on function public.tk_transition_timesheet(text, text, text, text)
  to authenticated;
grant execute on function public.tk_begin_export_snapshot(text, jsonb)
  to authenticated;
grant execute on function public.tk_finalize_export(text, text, text, integer, text)
  to authenticated;
