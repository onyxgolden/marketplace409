-- FORGE Timekeeper fix-forward #919 (ChatGPT post-merge re-review
-- Dec 28, 2026, P1 payroll integrity/audit) -- synthetic-only slice;
-- no real payroll, no partner send, no gate change.
--
-- FILE ONLY -- applying to production needs Jason's separate word,
-- after 20261227010000_forge_timekeeper_slice1.sql in timestamp order.
-- Routes call these RPCs and return the plain-words 503 until this
-- file is applied; there is deliberately no fallback to direct writes.
--
-- What was wrong: authenticated held UPDATE/DELETE on tk_timesheets /
-- tk_time_entries under workspace-only RLS, so a same-owner direct
-- REST/SQL client could edit a locked sheet, reset its status, or
-- delete sheet/job and cascade tk_revisions away. Route status checks
-- were read-then-write (a concurrent lock did not stop an already-read
-- draft replacement), PATCH deleted entries before inserting (a failed
-- insert left payroll changed), DELETE never recomputed the worker
-- week (a later approved sheet kept inflated weekly OT), and loadTable
-- was an unpaginated owner-wide select (export could silently omit
-- capped workers/crafts and still report success).
--
-- Fix, database-enforced:
--  1. Authenticated is SELECT-only on every tk_* table. Every write
--     goes through a security-definer RPC below that re-checks
--     has_workspace_access(p_owner_id) and stamps auth.uid() audit
--     columns server-side; display actor names are labels only.
--  2. Timesheet mutations take a per-(owner, job, workweek) advisory
--     transaction lock, then SELECT ... FOR UPDATE the sheet and check
--     status inside the same transaction. Lock vs edit serializes:
--     whichever commits first wins, the other sees the new status.
--     Any failure raises, so the whole RPC rolls back -- a failed
--     entry replacement changes nothing.
--  3. ST/OT/DT recompute runs in SQL inside the same transaction for
--     every affected worker week (create / replace / delete). If the
--     recompute would change a LOCKED sheet's split, the transaction
--     aborts: locked days are corrected by revision, never silently
--     re-split. Approved/draft splits recompute (deleted earlier
--     hours no longer inflate a later approved sheet's weekly OT).
--  4. Same-job / same-date is declarative: entries carry job_id and
--     composite FKs pin (sheet, job, work_date), (worker, job) and
--     (craft, job); a worker's craft must be on the worker's job; a
--     revision's entry must belong to the revision's sheet.
--  5. Parent cascades that could destroy audit are RESTRICT now.
--     Job delete is an explicit RPC: refused while approved/locked
--     sheets, revisions or exports exist (synthetic demo job excepted,
--     so the demo can still be purged and reseeded). Sheet delete is
--     draft-only; approved goes back to draft first, locked never.
--  6. Export is one transactional snapshot RPC: sheets locked FOR
--     SHARE, deterministic ordering, completeness counts verified in
--     SQL, batch row inserted in the same transaction with the
--     snapshot hash. The route re-verifies counts/references and the
--     CSV row count before reporting success.
--  7. Rule-bearing edits that would rewrite history are refused once
--     approved/locked hours exist: job OT/per-diem rules, craft
--     code/rate/burden, worker payroll ID / per-diem eligibility.
--
-- RPC errors raise with a TK_* message prefix the route maps to
-- plain words: TK_CONFLICT (409), TK_INVALID (400), TK_NOT_FOUND
-- (404), TK_FORBIDDEN (403). Unique/FK/check violations keep their
-- Postgres codes (23505/23503/23514).

-- ---- audit attribution + entry ordering/job columns -----------------------

alter table tk_timesheets
    add column if not exists approved_by_user_id uuid,
    add column if not exists locked_by_user_id uuid;
alter table tk_revisions
    add column if not exists created_by_user_id uuid;
alter table tk_exports
    add column if not exists generated_by_user_id uuid;

alter table tk_time_entries
    add column if not exists job_id text,
    add column if not exists entry_seq bigint generated always as identity;

update tk_time_entries e
   set job_id = s.job_id
  from tk_timesheets s
 where s.owner_id = e.owner_id and s.id = e.timesheet_id
   and e.job_id is null;

alter table tk_time_entries alter column job_id set not null;

-- One synthetic demo job per workspace (the seed RPC also checks).
create unique index if not exists idx_tk_jobs_one_demo_per_owner
    on tk_jobs(owner_id) where is_demo;

-- ---- composite keys for same-job / same-date FKs --------------------------

alter table tk_crafts
    add constraint tk_crafts_owner_job_id_key unique (owner_id, job_id, id);
alter table tk_workers
    add constraint tk_workers_owner_job_id_key unique (owner_id, job_id, id);
alter table tk_timesheets
    add constraint tk_timesheets_owner_job_id_key unique (owner_id, job_id, id),
    add constraint tk_timesheets_owner_id_job_date_key
        unique (owner_id, id, job_id, work_date);
alter table tk_time_entries
    add constraint tk_time_entries_owner_sheet_id_key
        unique (owner_id, timesheet_id, id);

-- Replace cascade FKs with restrict + same-job/date composite FKs.
alter table tk_crafts drop constraint if exists tk_crafts_owner_id_job_id_fkey;
alter table tk_crafts add constraint tk_crafts_job_fk
    foreign key (owner_id, job_id) references tk_jobs(owner_id, id)
    on delete restrict;

alter table tk_workers drop constraint if exists tk_workers_owner_id_job_id_fkey;
alter table tk_workers drop constraint if exists tk_workers_owner_id_craft_id_fkey;
alter table tk_workers add constraint tk_workers_job_fk
    foreign key (owner_id, job_id) references tk_jobs(owner_id, id)
    on delete restrict;
alter table tk_workers add constraint tk_workers_craft_same_job_fk
    foreign key (owner_id, craft_id, job_id)
    references tk_crafts(owner_id, id, job_id) on delete restrict;

alter table tk_timesheets drop constraint if exists tk_timesheets_owner_id_job_id_fkey;
alter table tk_timesheets add constraint tk_timesheets_job_fk
    foreign key (owner_id, job_id) references tk_jobs(owner_id, id)
    on delete restrict;

alter table tk_time_entries drop constraint if exists tk_time_entries_owner_id_timesheet_id_fkey;
alter table tk_time_entries drop constraint if exists tk_time_entries_owner_id_worker_id_fkey;
alter table tk_time_entries drop constraint if exists tk_time_entries_owner_id_craft_id_fkey;
alter table tk_time_entries add constraint tk_time_entries_sheet_job_date_fk
    foreign key (owner_id, timesheet_id, job_id, work_date)
    references tk_timesheets(owner_id, id, job_id, work_date)
    on delete restrict;
alter table tk_time_entries add constraint tk_time_entries_worker_same_job_fk
    foreign key (owner_id, worker_id, job_id)
    references tk_workers(owner_id, id, job_id) on delete restrict;
alter table tk_time_entries add constraint tk_time_entries_craft_same_job_fk
    foreign key (owner_id, craft_id, job_id)
    references tk_crafts(owner_id, id, job_id) on delete restrict;

-- Revisions survive their sheet (restrict) and their entry, if named,
-- must belong to that sheet. Entry delete is restricted while a
-- revision names it; draft sheets carry no revisions, so the draft
-- delete path is unaffected.
alter table tk_revisions drop constraint if exists tk_revisions_owner_id_timesheet_id_fkey;
alter table tk_revisions add constraint tk_revisions_sheet_fk
    foreign key (owner_id, timesheet_id)
    references tk_timesheets(owner_id, id) on delete restrict;
alter table tk_revisions add constraint tk_revisions_entry_same_sheet_fk
    foreign key (owner_id, timesheet_id, entry_id)
    references tk_time_entries(owner_id, timesheet_id, id)
    on delete restrict;

alter table tk_exports drop constraint if exists tk_exports_owner_id_job_id_fkey;
alter table tk_exports add constraint tk_exports_job_fk
    foreign key (owner_id, job_id) references tk_jobs(owner_id, id)
    on delete restrict;

create index if not exists idx_tk_entries_owner_job_worker_date
    on tk_time_entries(owner_id, job_id, worker_id, work_date, entry_seq);

-- ---- select-only for authenticated ----------------------------------------

revoke insert, update, delete on table tk_jobs from authenticated;
revoke insert, update, delete on table tk_crafts from authenticated;
revoke insert, update, delete on table tk_workers from authenticated;
revoke insert, update, delete on table tk_timesheets from authenticated;
revoke insert, update, delete on table tk_time_entries from authenticated;
revoke insert, update, delete on table tk_revisions from authenticated;
revoke insert, update, delete on table tk_exports from authenticated;
grant select on table tk_jobs to authenticated;
grant select on table tk_crafts to authenticated;
grant select on table tk_workers to authenticated;
grant select on table tk_timesheets to authenticated;
grant select on table tk_time_entries to authenticated;
grant select on table tk_revisions to authenticated;
grant select on table tk_exports to authenticated;

drop policy if exists "tk_jobs_owner_all" on tk_jobs;
drop policy if exists "tk_jobs_owner_select" on tk_jobs;
create policy "tk_jobs_owner_select" on tk_jobs
    for select to authenticated using (has_workspace_access(owner_id));
drop policy if exists "tk_crafts_owner_all" on tk_crafts;
drop policy if exists "tk_crafts_owner_select" on tk_crafts;
create policy "tk_crafts_owner_select" on tk_crafts
    for select to authenticated using (has_workspace_access(owner_id));
drop policy if exists "tk_workers_owner_all" on tk_workers;
drop policy if exists "tk_workers_owner_select" on tk_workers;
create policy "tk_workers_owner_select" on tk_workers
    for select to authenticated using (has_workspace_access(owner_id));
drop policy if exists "tk_timesheets_owner_all" on tk_timesheets;
drop policy if exists "tk_timesheets_owner_select" on tk_timesheets;
create policy "tk_timesheets_owner_select" on tk_timesheets
    for select to authenticated using (has_workspace_access(owner_id));
drop policy if exists "tk_time_entries_owner_all" on tk_time_entries;
drop policy if exists "tk_time_entries_owner_select" on tk_time_entries;
create policy "tk_time_entries_owner_select" on tk_time_entries
    for select to authenticated using (has_workspace_access(owner_id));
drop policy if exists "tk_revisions_owner_read_insert" on tk_revisions;
drop policy if exists "tk_revisions_owner_insert" on tk_revisions;
drop policy if exists "tk_revisions_owner_select" on tk_revisions;
create policy "tk_revisions_owner_select" on tk_revisions
    for select to authenticated using (has_workspace_access(owner_id));
drop policy if exists "tk_exports_owner_all" on tk_exports;
drop policy if exists "tk_exports_owner_select" on tk_exports;
create policy "tk_exports_owner_select" on tk_exports
    for select to authenticated using (has_workspace_access(owner_id));

-- ---- internal helpers (no execute grant to authenticated) -----------------

create or replace function public.tk_internal_assert_workspace(p_owner_id text)
returns void
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
begin
  if p_owner_id is null or length(trim(p_owner_id)) = 0
     or not has_workspace_access(p_owner_id) then
    raise exception 'TK_FORBIDDEN: You do not have access to this workspace.';
  end if;
end;
$$;

-- Workweek start containing p_date; the anchor's weekday defines the
-- week (default Monday 2026-12-21, matching the domain layer).
create or replace function public.tk_internal_week_start(p_date date, p_anchor date)
returns date
language sql
immutable
as $$
  select p_date - (((p_date - coalesce(p_anchor, date '2026-12-21')) % 7) + 7) % 7;
$$;

-- Serialize every mutation touching one job workweek. Lock vs entry
-- edit, replace vs delete, create vs lock all queue here first, then
-- re-read status under the sheet row lock.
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

-- Validate an entry payload against the job roster/crafts BEFORE any
-- row changes: same job, real hours (0-24, two decimals), cost code,
-- per-worker day total at most 24, ids present and unique in payload.
create or replace function public.tk_internal_validate_entries(
  p_owner_id text, p_job_id text, p_entries jsonb
)
returns void
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_entry jsonb;
  v_hours numeric;
  v_seen_ids text[] := '{}';
  v_day_totals jsonb := '{}'::jsonb;
  v_worker_id text;
  v_total integer;
begin
  if p_entries is null or jsonb_typeof(p_entries) <> 'array' then
    raise exception 'TK_INVALID: Entries must be a list.';
  end if;
  if jsonb_array_length(p_entries) > 2000 then
    raise exception 'TK_INVALID: Too many entries on one crew sheet (2000 max).';
  end if;
  for v_entry in select value from jsonb_array_elements(p_entries) loop
    if coalesce(trim(v_entry ->> 'id'), '') = '' then
      raise exception 'TK_INVALID: Every entry needs an id.';
    end if;
    if (v_entry ->> 'id') = any (v_seen_ids) then
      raise exception 'TK_INVALID: Duplicate entry id in this save.';
    end if;
    v_seen_ids := array_append(v_seen_ids, v_entry ->> 'id');
    v_worker_id := v_entry ->> 'worker_id';
    if not exists (select 1 from tk_workers
                    where owner_id = p_owner_id and id = v_worker_id
                      and job_id = p_job_id) then
      raise exception 'TK_INVALID: One of those workers is not on this job.';
    end if;
    if not exists (select 1 from tk_crafts
                    where owner_id = p_owner_id
                      and id = (v_entry ->> 'craft_id')
                      and job_id = p_job_id) then
      raise exception 'TK_INVALID: One of those crafts is not on this job.';
    end if;
    if coalesce(trim(v_entry ->> 'cost_code'), '') = '' then
      raise exception 'TK_INVALID: Every entry needs a cost code.';
    end if;
    begin
      v_hours := (v_entry ->> 'hours')::numeric;
    exception when others then
      raise exception 'TK_INVALID: Hours must be above 0, at most 24, two decimals.';
    end;
    if v_hours is null or v_hours <= 0 or v_hours > 24
       or v_hours * 100 <> round(v_hours * 100) then
      raise exception 'TK_INVALID: Hours must be above 0, at most 24, two decimals.';
    end if;
    v_total := coalesce((v_day_totals ->> v_worker_id)::integer, 0)
      + round(v_hours * 100)::integer;
    if v_total > 2400 then
      raise exception 'TK_INVALID: A worker totals more than 24 hours that day.';
    end if;
    v_day_totals := jsonb_set(v_day_totals, array[v_worker_id],
                              to_jsonb(v_total));
  end loop;
end;
$$;

-- Insert validated entries with a provisional all-ST split; recompute
-- in the same transaction applies daily/weekly/7th-day rules. Array
-- order is entry order (entry_seq), so the first cost code entered
-- takes ST first, deterministically.
create or replace function public.tk_internal_insert_entries(
  p_owner_id text, p_job_id text, p_timesheet_id text,
  p_work_date date, p_entries jsonb, p_source text
)
returns void
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
begin
  insert into tk_time_entries (
    owner_id, id, timesheet_id, job_id, worker_id, craft_id, work_date,
    cost_code, hours, st_hundredths, ot_hundredths, dt_hundredths, source)
  select p_owner_id, item ->> 'id', p_timesheet_id, p_job_id,
         item ->> 'worker_id', item ->> 'craft_id', p_work_date,
         trim(item ->> 'cost_code'), (item ->> 'hours')::numeric,
         round((item ->> 'hours')::numeric * 100)::integer, 0, 0, p_source
    from jsonb_array_elements(p_entries) with ordinality as t(item, ord)
   order by t.ord;
end;
$$;

-- Recompute ST/OT/DT for one worker's whole workweek. Mirrors
-- splitWeekHours in the domain layer exactly (integer hundredths,
-- daily split, weekly ST cap pushes excess ST to OT, 7th day all DT
-- on turnaround presets, allocation in entry order). A split change
-- on a LOCKED sheet aborts the caller's whole transaction.
create or replace function public.tk_internal_recompute_worker_week(
  p_owner_id text, p_job_id text, p_worker_id text, p_any_date date
)
returns void
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_job tk_jobs%rowtype;
  v_week_start date;
  v_daily_st_cap integer;
  v_daily_dt_after integer;
  v_weekly_st_cap integer;
  v_cumulative_st integer := 0;
  v_offset integer;
  v_day_total integer;
  v_day_st integer;
  v_day_ot integer;
  v_day_dt integer;
  v_st_room integer;
  v_st_left integer;
  v_ot_left integer;
  v_dt_left integer;
  v_entry record;
  v_remaining integer;
  v_st integer;
  v_ot integer;
  v_dt integer;
begin
  select * into v_job from tk_jobs
   where owner_id = p_owner_id and id = p_job_id;
  if not found then
    raise exception 'TK_NOT_FOUND: That job was not found.';
  end if;
  v_week_start := tk_internal_week_start(p_any_date, v_job.workweek_start);
  -- Lock every sheet in the week so an export snapshot holding
  -- FOR SHARE on approved/locked sheets serializes against a
  -- recompute that would re-split their entries. Week mutations
  -- already serialize on the advisory lock, so this cannot cycle.
  perform 1 from tk_timesheets
   where owner_id = p_owner_id and job_id = p_job_id
     and work_date between v_week_start and v_week_start + 6
   order by id
   for update;
  v_daily_st_cap := round(v_job.daily_st_cap * 100)::integer;
  v_daily_dt_after := round(v_job.daily_dt_after * 100)::integer;
  v_weekly_st_cap := round(v_job.weekly_st_cap * 100)::integer;

  for v_offset in 0..6 loop
    select coalesce(sum(round(hours * 100)::integer), 0) into v_day_total
      from tk_time_entries
     where owner_id = p_owner_id and job_id = p_job_id
       and worker_id = p_worker_id
       and work_date = v_week_start + v_offset;
    if v_day_total = 0 then
      continue;
    end if;
    if v_day_total > 2400 then
      raise exception 'TK_INVALID: A worker totals more than 24 hours on %.',
        (v_week_start + v_offset)::text;
    end if;
    if v_job.seventh_day_dt and v_offset = 6 then
      v_day_st := 0; v_day_ot := 0; v_day_dt := v_day_total;
    else
      v_day_st := least(v_day_total, v_daily_st_cap);
      v_day_ot := least(greatest(v_day_total - v_daily_st_cap, 0),
                        greatest(v_daily_dt_after - v_daily_st_cap, 0));
      v_day_dt := v_day_total - v_day_st - v_day_ot;
      v_st_room := greatest(v_weekly_st_cap - v_cumulative_st, 0);
      if v_day_st > v_st_room then
        v_day_ot := v_day_ot + (v_day_st - v_st_room);
        v_day_st := v_st_room;
      end if;
    end if;
    v_cumulative_st := v_cumulative_st + v_day_st;
    v_st_left := v_day_st; v_ot_left := v_day_ot; v_dt_left := v_day_dt;
    for v_entry in
      select e.id, round(e.hours * 100)::integer as hundredths,
             e.st_hundredths, e.ot_hundredths, e.dt_hundredths, s.status
        from tk_time_entries e
        join tk_timesheets s
          on s.owner_id = e.owner_id and s.id = e.timesheet_id
       where e.owner_id = p_owner_id and e.job_id = p_job_id
         and e.worker_id = p_worker_id
         and e.work_date = v_week_start + v_offset
       order by e.entry_seq
    loop
      v_remaining := v_entry.hundredths;
      v_st := least(v_remaining, v_st_left);
      v_st_left := v_st_left - v_st; v_remaining := v_remaining - v_st;
      v_ot := least(v_remaining, v_ot_left);
      v_ot_left := v_ot_left - v_ot; v_remaining := v_remaining - v_ot;
      v_dt := least(v_remaining, v_dt_left);
      v_dt_left := v_dt_left - v_dt; v_remaining := v_remaining - v_dt;
      if v_remaining <> 0 then
        raise exception 'TK_INVALID: Hour split did not reconcile for the day.';
      end if;
      if v_st <> v_entry.st_hundredths or v_ot <> v_entry.ot_hundredths
         or v_dt <> v_entry.dt_hundredths then
        if v_entry.status = 'locked' then
          raise exception 'TK_CONFLICT: This change would re-split hours on a locked crew sheet in the same workweek. Record a revision on the locked day instead; nothing was saved.';
        end if;
        update tk_time_entries
           set st_hundredths = v_st, ot_hundredths = v_ot,
               dt_hundredths = v_dt, updated_at = now()
         where owner_id = p_owner_id and id = v_entry.id;
      end if;
    end loop;
  end loop;
end;
$$;

create or replace function public.tk_internal_recompute_workers(
  p_owner_id text, p_job_id text, p_worker_ids text[], p_any_date date
)
returns void
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_worker_id text;
begin
  for v_worker_id in
    select distinct unnest(coalesce(p_worker_ids, '{}'::text[])) order by 1
  loop
    perform tk_internal_recompute_worker_week(
      p_owner_id, p_job_id, v_worker_id, p_any_date);
  end loop;
end;
$$;

-- True when approved/locked hours exist for the job (optionally only
-- hours referencing one craft or worker): rule-bearing edits freeze.
create or replace function public.tk_internal_has_final_hours(
  p_owner_id text, p_job_id text,
  p_craft_id text default null, p_worker_id text default null
)
returns boolean
language sql
security definer
set search_path = public
set row_security = off
as $$
  select exists (
    select 1
      from tk_time_entries e
      join tk_timesheets s
        on s.owner_id = e.owner_id and s.id = e.timesheet_id
     where e.owner_id = p_owner_id and e.job_id = p_job_id
       and s.status in ('approved', 'locked')
       and (p_craft_id is null or e.craft_id = p_craft_id)
       and (p_worker_id is null or e.worker_id = p_worker_id)
  );
$$;

-- ---- job / craft / worker RPCs ---------------------------------------------

create or replace function public.tk_create_job(p_owner_id text, p_job jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
begin
  perform tk_internal_assert_workspace(p_owner_id);
  if coalesce(trim(p_job ->> 'id'), '') = ''
     or coalesce(trim(p_job ->> 'name'), '') = '' then
    raise exception 'TK_INVALID: Give the job a name.';
  end if;
  insert into tk_jobs (
    owner_id, id, name, client_name, site_name, ot_preset, daily_st_cap,
    daily_dt_after, weekly_st_cap, seventh_day_dt, per_diem_rule,
    per_diem_rate_cents, workweek_start, is_demo)
  values (
    p_owner_id, p_job ->> 'id', trim(p_job ->> 'name'),
    nullif(trim(coalesce(p_job ->> 'client_name', '')), ''),
    nullif(trim(coalesce(p_job ->> 'site_name', '')), ''),
    coalesce(nullif(p_job ->> 'ot_preset', ''), 'turnaround_7x12'),
    coalesce((p_job ->> 'daily_st_cap')::numeric, 8),
    coalesce((p_job ->> 'daily_dt_after')::numeric, 12),
    coalesce((p_job ->> 'weekly_st_cap')::numeric, 40),
    coalesce((p_job ->> 'seventh_day_dt')::boolean, true),
    coalesce(nullif(p_job ->> 'per_diem_rule', ''), 'worked_day'),
    coalesce((p_job ->> 'per_diem_rate_cents')::integer, 0),
    nullif(p_job ->> 'workweek_start', '')::date,
    false);
  return jsonb_build_object('outcome', 'ok', 'job_id', p_job ->> 'id');
end;
$$;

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
  return jsonb_build_object('outcome', 'ok', 'job_id', p_job_id);
end;
$$;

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

create or replace function public.tk_create_craft(p_owner_id text, p_craft jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
begin
  perform tk_internal_assert_workspace(p_owner_id);
  if not exists (select 1 from tk_jobs where owner_id = p_owner_id
                  and id = (p_craft ->> 'job_id')) then
    raise exception 'TK_NOT_FOUND: That job was not found.';
  end if;
  insert into tk_crafts (owner_id, id, job_id, code, name, rate_cents, burden_pct)
  values (p_owner_id, p_craft ->> 'id', p_craft ->> 'job_id',
          upper(trim(coalesce(p_craft ->> 'code', ''))),
          trim(coalesce(p_craft ->> 'name', '')),
          (p_craft ->> 'rate_cents')::integer,
          coalesce((p_craft ->> 'burden_pct')::numeric, 0));
  return jsonb_build_object('outcome', 'ok', 'craft_id', p_craft ->> 'id');
end;
$$;

create or replace function public.tk_update_craft(
  p_owner_id text, p_craft_id text, p_craft jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_old tk_crafts%rowtype;
begin
  perform tk_internal_assert_workspace(p_owner_id);
  select * into v_old from tk_crafts
   where owner_id = p_owner_id and id = p_craft_id for update;
  if not found then
    raise exception 'TK_NOT_FOUND: That craft was not found.';
  end if;
  if (upper(trim(coalesce(p_craft ->> 'code', v_old.code))) <> v_old.code
      or coalesce((p_craft ->> 'rate_cents')::integer, v_old.rate_cents) <> v_old.rate_cents
      or coalesce((p_craft ->> 'burden_pct')::numeric, v_old.burden_pct) <> v_old.burden_pct)
     and tk_internal_has_final_hours(p_owner_id, v_old.job_id, p_craft_id, null) then
    raise exception 'TK_CONFLICT: Craft code, rate, and burden cannot change after approved or locked hours use this craft. Nothing was saved.';
  end if;
  update tk_crafts set
    code = upper(trim(coalesce(p_craft ->> 'code', code))),
    name = trim(coalesce(p_craft ->> 'name', name)),
    rate_cents = coalesce((p_craft ->> 'rate_cents')::integer, rate_cents),
    burden_pct = coalesce((p_craft ->> 'burden_pct')::numeric, burden_pct),
    updated_at = now()
  where owner_id = p_owner_id and id = p_craft_id;
  return jsonb_build_object('outcome', 'ok', 'craft_id', p_craft_id);
end;
$$;

create or replace function public.tk_delete_craft(p_owner_id text, p_craft_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_old tk_crafts%rowtype;
  v_workers integer;
begin
  perform tk_internal_assert_workspace(p_owner_id);
  select * into v_old from tk_crafts
   where owner_id = p_owner_id and id = p_craft_id for update;
  if not found then
    raise exception 'TK_NOT_FOUND: That craft was not found.';
  end if;
  select count(*) into v_workers from tk_workers
   where owner_id = p_owner_id and craft_id = p_craft_id;
  if v_workers > 0 then
    raise exception 'TK_CONFLICT: % worker(s) are on craft %. Move them first, then delete.',
      v_workers, v_old.code;
  end if;
  if exists (select 1 from tk_time_entries
              where owner_id = p_owner_id and craft_id = p_craft_id) then
    raise exception 'TK_CONFLICT: Time entries still use this craft, so it cannot be deleted.';
  end if;
  delete from tk_crafts where owner_id = p_owner_id and id = p_craft_id;
  return jsonb_build_object('outcome', 'ok', 'craft_id', p_craft_id,
    'code', v_old.code, 'name', v_old.name);
end;
$$;

-- Bulk worker create (roster import and single add share this path):
-- every craft must be on the job, payroll IDs are join keys only and
-- SSN-shaped values are refused in the database too, and the whole
-- batch inserts or none of it does.
create or replace function public.tk_create_workers(
  p_owner_id text, p_job_id text, p_workers jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_worker jsonb;
  v_payroll_id text;
begin
  perform tk_internal_assert_workspace(p_owner_id);
  if not exists (select 1 from tk_jobs
                  where owner_id = p_owner_id and id = p_job_id) then
    raise exception 'TK_NOT_FOUND: That job was not found.';
  end if;
  if p_workers is null or jsonb_typeof(p_workers) <> 'array'
     or jsonb_array_length(p_workers) = 0
     or jsonb_array_length(p_workers) > 2000 then
    raise exception 'TK_INVALID: Send between 1 and 2000 workers.';
  end if;
  for v_worker in select value from jsonb_array_elements(p_workers) loop
    v_payroll_id := trim(coalesce(v_worker ->> 'payroll_employee_id', ''));
    if coalesce(trim(v_worker ->> 'id'), '') = ''
       or coalesce(trim(v_worker ->> 'full_name'), '') = ''
       or v_payroll_id = '' or length(v_payroll_id) > 64 then
      raise exception 'TK_INVALID: Every worker needs a name and a payroll employee ID.';
    end if;
    if v_payroll_id ~ '^[0-9]{3}-[0-9]{2}-[0-9]{4}$'
       or v_payroll_id ~ '^[0-9]{9}$' then
      raise exception 'TK_INVALID: That looks like an SSN. FORGE never stores SSNs -- use the payroll employee ID.';
    end if;
    if not exists (select 1 from tk_crafts
                    where owner_id = p_owner_id
                      and id = (v_worker ->> 'craft_id')
                      and job_id = p_job_id) then
      raise exception 'TK_INVALID: That craft is not on this job.';
    end if;
  end loop;
  insert into tk_workers (
    owner_id, id, job_id, craft_id, full_name, payroll_employee_id,
    badge_ref, per_diem_eligible, status)
  select p_owner_id, item ->> 'id', p_job_id, item ->> 'craft_id',
         trim(item ->> 'full_name'), trim(item ->> 'payroll_employee_id'),
         nullif(trim(coalesce(item ->> 'badge_ref', '')), ''),
         coalesce((item ->> 'per_diem_eligible')::boolean, false), 'active'
    from jsonb_array_elements(p_workers) as t(item);
  return jsonb_build_object('outcome', 'ok',
    'imported', jsonb_array_length(p_workers),
    'worker_ids', (select jsonb_agg(item ->> 'id' order by ord)
                     from jsonb_array_elements(p_workers)
                       with ordinality as t(item, ord)));
end;
$$;

create or replace function public.tk_update_worker(
  p_owner_id text, p_worker_id text, p_worker jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_old tk_workers%rowtype;
  v_payroll_id text;
begin
  perform tk_internal_assert_workspace(p_owner_id);
  select * into v_old from tk_workers
   where owner_id = p_owner_id and id = p_worker_id for update;
  if not found then
    raise exception 'TK_NOT_FOUND: That worker was not found.';
  end if;
  v_payroll_id := trim(coalesce(p_worker ->> 'payroll_employee_id',
                                 v_old.payroll_employee_id));
  if v_payroll_id ~ '^[0-9]{3}-[0-9]{2}-[0-9]{4}$'
     or v_payroll_id ~ '^[0-9]{9}$' then
    raise exception 'TK_INVALID: That looks like an SSN. FORGE never stores SSNs -- use the payroll employee ID.';
  end if;
  if not exists (select 1 from tk_crafts
                  where owner_id = p_owner_id
                    and id = coalesce(p_worker ->> 'craft_id', v_old.craft_id)
                    and job_id = v_old.job_id) then
    raise exception 'TK_INVALID: That craft is not on this job.';
  end if;
  if (v_payroll_id <> v_old.payroll_employee_id
      or coalesce((p_worker ->> 'per_diem_eligible')::boolean,
                  v_old.per_diem_eligible) <> v_old.per_diem_eligible)
     and tk_internal_has_final_hours(p_owner_id, v_old.job_id, null, p_worker_id) then
    raise exception 'TK_CONFLICT: Payroll employee ID and per-diem eligibility cannot change after approved or locked hours exist for this worker. Nothing was saved.';
  end if;
  update tk_workers set
    full_name = trim(coalesce(p_worker ->> 'full_name', full_name)),
    payroll_employee_id = v_payroll_id,
    badge_ref = case when p_worker ? 'badge_ref'
                     then nullif(trim(coalesce(p_worker ->> 'badge_ref', '')), '')
                     else badge_ref end,
    per_diem_eligible = coalesce((p_worker ->> 'per_diem_eligible')::boolean,
                                 per_diem_eligible),
    craft_id = coalesce(p_worker ->> 'craft_id', craft_id),
    status = case when (p_worker ->> 'status') in ('active', 'demobed')
                  then p_worker ->> 'status' else status end,
    updated_at = now()
  where owner_id = p_owner_id and id = p_worker_id;
  return jsonb_build_object('outcome', 'ok', 'worker_id', p_worker_id);
end;
$$;

create or replace function public.tk_delete_worker(p_owner_id text, p_worker_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_old tk_workers%rowtype;
  v_entries integer;
begin
  perform tk_internal_assert_workspace(p_owner_id);
  select * into v_old from tk_workers
   where owner_id = p_owner_id and id = p_worker_id for update;
  if not found then
    raise exception 'TK_NOT_FOUND: That worker was not found.';
  end if;
  select count(*) into v_entries from tk_time_entries
   where owner_id = p_owner_id and worker_id = p_worker_id;
  if v_entries > 0 then
    raise exception 'TK_CONFLICT: % has % time entr%, so they cannot be deleted. Mark them demobed instead.',
      v_old.full_name, v_entries, case when v_entries = 1 then 'y' else 'ies' end;
  end if;
  delete from tk_workers where owner_id = p_owner_id and id = p_worker_id;
  return jsonb_build_object('outcome', 'ok', 'worker_id', p_worker_id,
    'full_name', v_old.full_name);
end;
$$;

-- ---- timesheet RPCs ---------------------------------------------------------

-- Create a draft crew sheet + entries + week recompute atomically.
-- Status/stamps in the payload are ignored: a sheet is born draft.
create or replace function public.tk_create_timesheet(
  p_owner_id text, p_sheet jsonb, p_entries jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_job_id text := p_sheet ->> 'job_id';
  v_work_date date;
  v_worker_ids text[];
begin
  perform tk_internal_assert_workspace(p_owner_id);
  begin
    v_work_date := (p_sheet ->> 'work_date')::date;
  exception when others then
    raise exception 'TK_INVALID: Pick a real work date.';
  end;
  if coalesce(trim(p_sheet ->> 'id'), '') = ''
     or coalesce(trim(p_sheet ->> 'crew_name'), '') = '' then
    raise exception 'TK_INVALID: Name the crew (e.g. Crew A).';
  end if;
  perform tk_internal_lock_week(p_owner_id, v_job_id, v_work_date);
  perform tk_internal_validate_entries(p_owner_id, v_job_id, p_entries);
  insert into tk_timesheets (
    owner_id, id, job_id, work_date, crew_name, foreman_name, status)
  values (p_owner_id, p_sheet ->> 'id', v_job_id, v_work_date,
          trim(p_sheet ->> 'crew_name'),
          nullif(trim(coalesce(p_sheet ->> 'foreman_name', '')), ''),
          'draft');
  perform tk_internal_insert_entries(
    p_owner_id, v_job_id, p_sheet ->> 'id', v_work_date, p_entries, 'manual');
  select array_agg(distinct item ->> 'worker_id') into v_worker_ids
    from jsonb_array_elements(p_entries) as t(item);
  perform tk_internal_recompute_workers(
    p_owner_id, v_job_id, v_worker_ids, v_work_date);
  return jsonb_build_object('outcome', 'ok',
    'timesheet_id', p_sheet ->> 'id',
    'entry_count', jsonb_array_length(p_entries));
end;
$$;

-- Replace a draft sheet's entries atomically. The week advisory lock
-- plus sheet FOR UPDATE plus in-transaction status check means a
-- concurrent approve/lock either commits first (this raises 409 and
-- changes nothing) or queues behind this save. Validation happens
-- before the delete, and any later failure rolls the delete back.
create or replace function public.tk_replace_timesheet_entries(
  p_owner_id text, p_timesheet_id text, p_entries jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_sheet tk_timesheets%rowtype;
  v_worker_ids text[];
begin
  perform tk_internal_assert_workspace(p_owner_id);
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
  if v_sheet.status = 'locked' then
    raise exception 'TK_CONFLICT: This day is locked. Corrections are recorded as revisions, never silent edits.';
  end if;
  if v_sheet.status <> 'draft' then
    raise exception 'TK_CONFLICT: This crew sheet is approved. Send it back to draft before editing entries.';
  end if;
  perform tk_internal_validate_entries(p_owner_id, v_sheet.job_id, p_entries);
  select array_agg(distinct worker_id) into v_worker_ids
    from (select worker_id from tk_time_entries
           where owner_id = p_owner_id and timesheet_id = p_timesheet_id
          union
          select item ->> 'worker_id'
            from jsonb_array_elements(p_entries) as t(item)) affected;
  delete from tk_time_entries
   where owner_id = p_owner_id and timesheet_id = p_timesheet_id;
  perform tk_internal_insert_entries(
    p_owner_id, v_sheet.job_id, p_timesheet_id, v_sheet.work_date,
    p_entries, 'manual');
  perform tk_internal_recompute_workers(
    p_owner_id, v_sheet.job_id, v_worker_ids, v_sheet.work_date);
  return jsonb_build_object('outcome', 'ok',
    'timesheet_id', p_timesheet_id,
    'entry_count', jsonb_array_length(p_entries),
    'crew_name', v_sheet.crew_name, 'work_date', v_sheet.work_date);
end;
$$;

-- draft -> approved -> locked; approved may return to draft. Locked
-- is terminal. Stamps and auth.uid() attribution are server-set; the
-- actor name is a display label only and cannot forge attribution.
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

-- Delete a DRAFT sheet and recompute every affected worker week in
-- the same transaction, so a later approved sheet's weekly OT drops
-- the deleted hours. Approved must go back to draft first; locked
-- never deletes. If the recompute would re-split a locked sheet the
-- whole delete rolls back.
create or replace function public.tk_delete_timesheet(
  p_owner_id text, p_timesheet_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_sheet tk_timesheets%rowtype;
  v_worker_ids text[];
  v_entry_count integer;
begin
  perform tk_internal_assert_workspace(p_owner_id);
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
  if v_sheet.status = 'locked' then
    raise exception 'TK_CONFLICT: A locked crew sheet cannot be deleted. Record a revision instead.';
  end if;
  if v_sheet.status <> 'draft' then
    raise exception 'TK_CONFLICT: This crew sheet is approved. Send it back to draft before deleting it.';
  end if;
  select array_agg(distinct worker_id), count(*) into v_worker_ids, v_entry_count
    from tk_time_entries
   where owner_id = p_owner_id and timesheet_id = p_timesheet_id;
  delete from tk_time_entries
   where owner_id = p_owner_id and timesheet_id = p_timesheet_id;
  delete from tk_timesheets
   where owner_id = p_owner_id and id = p_timesheet_id;
  perform tk_internal_recompute_workers(
    p_owner_id, v_sheet.job_id, v_worker_ids, v_sheet.work_date);
  return jsonb_build_object('outcome', 'ok',
    'timesheet_id', p_timesheet_id, 'entry_count', v_entry_count,
    'crew_name', v_sheet.crew_name, 'work_date', v_sheet.work_date);
end;
$$;

-- Append-only correction record on a locked day. The before snapshot
-- is taken in the database (never client-supplied), the named entry
-- must belong to the sheet, and attribution is auth.uid().
create or replace function public.tk_record_revision(
  p_owner_id text, p_revision jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_sheet tk_timesheets%rowtype;
  v_before jsonb;
  v_entry_id text := nullif(trim(coalesce(p_revision ->> 'entry_id', '')), '');
begin
  perform tk_internal_assert_workspace(p_owner_id);
  if coalesce(trim(p_revision ->> 'id'), '') = '' then
    raise exception 'TK_INVALID: Every revision needs an id.';
  end if;
  if coalesce(trim(p_revision ->> 'reason'), '') = ''
     or length(trim(p_revision ->> 'reason')) > 500 then
    raise exception 'TK_INVALID: Say why this locked day is being corrected (500 characters max).';
  end if;
  select * into v_sheet from tk_timesheets
   where owner_id = p_owner_id and id = (p_revision ->> 'timesheet_id');
  if not found then
    raise exception 'TK_NOT_FOUND: That crew sheet was not found.';
  end if;
  perform tk_internal_lock_week(p_owner_id, v_sheet.job_id, v_sheet.work_date);
  select * into v_sheet from tk_timesheets
   where owner_id = p_owner_id and id = v_sheet.id for update;
  if v_sheet.status <> 'locked' then
    raise exception 'TK_CONFLICT: Revisions are for locked days. Edit the draft crew sheet directly.';
  end if;
  if v_entry_id is not null and not exists (
       select 1 from tk_time_entries
        where owner_id = p_owner_id and id = v_entry_id
          and timesheet_id = v_sheet.id) then
    raise exception 'TK_INVALID: That entry is not on this crew sheet.';
  end if;
  select coalesce(jsonb_agg(to_jsonb(e) order by e.entry_seq), '[]'::jsonb)
    into v_before
    from tk_time_entries e
   where e.owner_id = p_owner_id and e.timesheet_id = v_sheet.id;
  insert into tk_revisions (
    owner_id, id, timesheet_id, entry_id, reason, before_json, after_json,
    created_by, created_by_user_id)
  values (p_owner_id, p_revision ->> 'id', v_sheet.id, v_entry_id,
          trim(p_revision ->> 'reason'), v_before,
          p_revision -> 'after_json',
          nullif(trim(coalesce(p_revision ->> 'actor_name', '')), ''),
          auth.uid());
  return jsonb_build_object('outcome', 'ok',
    'revision_id', p_revision ->> 'id',
    'crew_name', v_sheet.crew_name, 'work_date', v_sheet.work_date);
end;
$$;

-- ---- export snapshot ---------------------------------------------------------

-- One transactional export read + batch record. Only approved/locked
-- sheets in the period export. Sheets are locked FOR SHARE so a
-- concurrent transition/delete cannot move hours mid-export; every
-- entry's worker/craft reference is verified present on the job;
-- ordering is deterministic; the batch row (with the snapshot hash
-- and the database-computed CSV row count) commits with the read.
-- The route re-verifies counts and references before success, so a
-- partial export can never be labeled successful.
create or replace function public.tk_export_snapshot(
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

  insert into tk_exports (
    owner_id, id, job_id, format, period_start, period_end, row_count,
    file_sha256, generated_by, generated_by_user_id)
  values (p_owner_id, p_export ->> 'id', v_job.id, v_format,
          v_period_start, v_period_end, v_row_count, v_hash,
          nullif(trim(coalesce(p_export ->> 'actor_name', '')), ''),
          auth.uid());

  return v_snapshot || jsonb_build_object(
    'outcome', 'ok', 'export_id', p_export ->> 'id',
    'format', v_format, 'row_count', v_row_count, 'file_sha256', v_hash);
end;
$$;

-- ---- synthetic demo seed -----------------------------------------------------

-- The only path that inserts locked sheets directly, so it refuses
-- anything that is not visibly synthetic: demo job flag + name,
-- DEMO-#### payroll IDs, Demo Worker names, demo entry source, one
-- demo job per workspace, bounded counts. Splits are recomputed in
-- SQL; a payload whose locked splits disagree rolls back whole.
create or replace function public.tk_seed_demo(p_owner_id text, p_seed jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_job jsonb := p_seed -> 'job';
  v_job_id text := p_seed -> 'job' ->> 'id';
  v_sheet jsonb;
  v_worker_ids text[];
  v_first_date date;
begin
  perform tk_internal_assert_workspace(p_owner_id);
  if coalesce(trim(v_job_id), '') = ''
     or coalesce((v_job ->> 'is_demo')::boolean, false) is not true
     or coalesce(v_job ->> 'name', '') not like '%(synthetic)%' then
    raise exception 'TK_INVALID: The demo seed only creates a labeled synthetic demo job.';
  end if;
  if exists (select 1 from tk_jobs
              where owner_id = p_owner_id and is_demo) then
    raise exception 'TK_CONFLICT: The synthetic demo job already exists. Delete it first if you want a fresh seed.';
  end if;
  if jsonb_typeof(p_seed -> 'crafts') <> 'array'
     or jsonb_array_length(p_seed -> 'crafts') > 20
     or jsonb_typeof(p_seed -> 'workers') <> 'array'
     or jsonb_array_length(p_seed -> 'workers') > 100
     or jsonb_typeof(p_seed -> 'timesheets') <> 'array'
     or jsonb_array_length(p_seed -> 'timesheets') > 14
     or jsonb_typeof(p_seed -> 'entries') <> 'array'
     or jsonb_array_length(p_seed -> 'entries') > 2000 then
    raise exception 'TK_INVALID: The demo seed payload is too large or malformed.';
  end if;
  if exists (select 1 from jsonb_array_elements(p_seed -> 'workers') as t(item)
              where coalesce(item ->> 'payroll_employee_id', '') !~ '^DEMO-[0-9]+$'
                 or coalesce(item ->> 'full_name', '') not like 'Demo Worker %') then
    raise exception 'TK_INVALID: The demo seed only creates labeled Demo workers with DEMO- payroll IDs.';
  end if;
  if exists (select 1 from jsonb_array_elements(p_seed -> 'entries') as t(item)
              where coalesce(item ->> 'source', '') <> 'demo') then
    raise exception 'TK_INVALID: The demo seed only creates demo-source entries.';
  end if;
  if exists (select 1 from jsonb_array_elements(p_seed -> 'timesheets') as t(item)
              where coalesce(item ->> 'status', '') not in ('draft', 'locked')) then
    raise exception 'TK_INVALID: Demo crew sheets are draft or locked.';
  end if;

  insert into tk_jobs (
    owner_id, id, name, client_name, site_name, ot_preset, daily_st_cap,
    daily_dt_after, weekly_st_cap, seventh_day_dt, per_diem_rule,
    per_diem_rate_cents, workweek_start, is_demo)
  values (p_owner_id, v_job_id, v_job ->> 'name',
          v_job ->> 'client_name', v_job ->> 'site_name',
          coalesce(nullif(v_job ->> 'ot_preset', ''), 'turnaround_7x12'),
          coalesce((v_job ->> 'daily_st_cap')::numeric, 8),
          coalesce((v_job ->> 'daily_dt_after')::numeric, 12),
          coalesce((v_job ->> 'weekly_st_cap')::numeric, 40),
          coalesce((v_job ->> 'seventh_day_dt')::boolean, true),
          coalesce(nullif(v_job ->> 'per_diem_rule', ''), 'worked_day'),
          coalesce((v_job ->> 'per_diem_rate_cents')::integer, 0),
          nullif(v_job ->> 'workweek_start', '')::date, true);
  insert into tk_crafts (owner_id, id, job_id, code, name, rate_cents, burden_pct)
  select p_owner_id, item ->> 'id', v_job_id, item ->> 'code',
         item ->> 'name', (item ->> 'rate_cents')::integer,
         coalesce((item ->> 'burden_pct')::numeric, 0)
    from jsonb_array_elements(p_seed -> 'crafts') as t(item);
  insert into tk_workers (
    owner_id, id, job_id, craft_id, full_name, payroll_employee_id,
    badge_ref, per_diem_eligible, status)
  select p_owner_id, item ->> 'id', v_job_id, item ->> 'craft_id',
         item ->> 'full_name', item ->> 'payroll_employee_id',
         item ->> 'badge_ref',
         coalesce((item ->> 'per_diem_eligible')::boolean, false), 'active'
    from jsonb_array_elements(p_seed -> 'workers') as t(item);
  for v_sheet in select value from jsonb_array_elements(p_seed -> 'timesheets') loop
    insert into tk_timesheets (
      owner_id, id, job_id, work_date, crew_name, foreman_name, status,
      approved_by, approved_at, approved_by_user_id,
      locked_by, locked_at, locked_by_user_id)
    values (p_owner_id, v_sheet ->> 'id', v_job_id,
            (v_sheet ->> 'work_date')::date, v_sheet ->> 'crew_name',
            v_sheet ->> 'foreman_name', v_sheet ->> 'status',
            case when v_sheet ->> 'status' = 'locked'
                 then coalesce(v_sheet ->> 'approved_by', 'Demo Foreman') end,
            case when v_sheet ->> 'status' = 'locked'
                 then coalesce(nullif(v_sheet ->> 'approved_at', '')::timestamptz, now()) end,
            case when v_sheet ->> 'status' = 'locked' then auth.uid() end,
            case when v_sheet ->> 'status' = 'locked'
                 then coalesce(v_sheet ->> 'locked_by', 'Demo Timekeeper') end,
            case when v_sheet ->> 'status' = 'locked'
                 then coalesce(nullif(v_sheet ->> 'locked_at', '')::timestamptz, now()) end,
            case when v_sheet ->> 'status' = 'locked' then auth.uid() end);
  end loop;
  insert into tk_time_entries (
    owner_id, id, timesheet_id, job_id, worker_id, craft_id, work_date,
    cost_code, hours, st_hundredths, ot_hundredths, dt_hundredths, source)
  select p_owner_id, item ->> 'id', item ->> 'timesheet_id', v_job_id,
         item ->> 'worker_id', item ->> 'craft_id',
         (item ->> 'work_date')::date, item ->> 'cost_code',
         (item ->> 'hours')::numeric,
         coalesce((item ->> 'st_hundredths')::integer,
                  round((item ->> 'hours')::numeric * 100)::integer),
         coalesce((item ->> 'ot_hundredths')::integer, 0),
         coalesce((item ->> 'dt_hundredths')::integer, 0), 'demo'
    from jsonb_array_elements(p_seed -> 'entries')
      with ordinality as t(item, ord)
   order by t.ord;
  select array_agg(distinct item ->> 'worker_id'),
         min((item ->> 'work_date')::date)
    into v_worker_ids, v_first_date
    from jsonb_array_elements(p_seed -> 'entries') as t(item);
  perform tk_internal_recompute_workers(
    p_owner_id, v_job_id, v_worker_ids, v_first_date);
  return jsonb_build_object('outcome', 'ok', 'job_id', v_job_id,
    'worker_count', jsonb_array_length(p_seed -> 'workers'),
    'sheet_count', jsonb_array_length(p_seed -> 'timesheets'));
end;
$$;

-- ---- function grants -----------------------------------------------------------

revoke all on function public.tk_internal_assert_workspace(text) from public, anon, authenticated;
revoke all on function public.tk_internal_week_start(date, date) from public, anon, authenticated;
revoke all on function public.tk_internal_lock_week(text, text, date) from public, anon, authenticated;
revoke all on function public.tk_internal_validate_entries(text, text, jsonb) from public, anon, authenticated;
revoke all on function public.tk_internal_insert_entries(text, text, text, date, jsonb, text) from public, anon, authenticated;
revoke all on function public.tk_internal_recompute_worker_week(text, text, text, date) from public, anon, authenticated;
revoke all on function public.tk_internal_recompute_workers(text, text, text[], date) from public, anon, authenticated;
revoke all on function public.tk_internal_has_final_hours(text, text, text, text) from public, anon, authenticated;

revoke all on function public.tk_create_job(text, jsonb) from public, anon;
revoke all on function public.tk_update_job(text, text, jsonb) from public, anon;
revoke all on function public.tk_delete_job(text, text) from public, anon;
revoke all on function public.tk_create_craft(text, jsonb) from public, anon;
revoke all on function public.tk_update_craft(text, text, jsonb) from public, anon;
revoke all on function public.tk_delete_craft(text, text) from public, anon;
revoke all on function public.tk_create_workers(text, text, jsonb) from public, anon;
revoke all on function public.tk_update_worker(text, text, jsonb) from public, anon;
revoke all on function public.tk_delete_worker(text, text) from public, anon;
revoke all on function public.tk_create_timesheet(text, jsonb, jsonb) from public, anon;
revoke all on function public.tk_replace_timesheet_entries(text, text, jsonb) from public, anon;
revoke all on function public.tk_transition_timesheet(text, text, text, text) from public, anon;
revoke all on function public.tk_delete_timesheet(text, text) from public, anon;
revoke all on function public.tk_record_revision(text, jsonb) from public, anon;
revoke all on function public.tk_export_snapshot(text, jsonb) from public, anon;
revoke all on function public.tk_seed_demo(text, jsonb) from public, anon;

grant execute on function public.tk_create_job(text, jsonb) to authenticated;
grant execute on function public.tk_update_job(text, text, jsonb) to authenticated;
grant execute on function public.tk_delete_job(text, text) to authenticated;
grant execute on function public.tk_create_craft(text, jsonb) to authenticated;
grant execute on function public.tk_update_craft(text, text, jsonb) to authenticated;
grant execute on function public.tk_delete_craft(text, text) to authenticated;
grant execute on function public.tk_create_workers(text, text, jsonb) to authenticated;
grant execute on function public.tk_update_worker(text, text, jsonb) to authenticated;
grant execute on function public.tk_delete_worker(text, text) to authenticated;
grant execute on function public.tk_create_timesheet(text, jsonb, jsonb) to authenticated;
grant execute on function public.tk_replace_timesheet_entries(text, text, jsonb) to authenticated;
grant execute on function public.tk_transition_timesheet(text, text, text, text) to authenticated;
grant execute on function public.tk_delete_timesheet(text, text) to authenticated;
grant execute on function public.tk_record_revision(text, jsonb) to authenticated;
grant execute on function public.tk_export_snapshot(text, jsonb) to authenticated;
grant execute on function public.tk_seed_demo(text, jsonb) to authenticated;
