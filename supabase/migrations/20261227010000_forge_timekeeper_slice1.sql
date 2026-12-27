-- FORGE Timekeeper slice 1 (Muse lane, Jason Dec 26, 2026) -- turnaround
-- timekeeping: job/crafts/rates/per-diem/OT preset, crew roster, daily
-- crew sheet, foreman approve -> lock, append-only revisions, ADP-shaped
-- export batches. Scope: forge-ets-timekeeper-scope-dec26.md.
--
-- Hard line (scope): FORGE computes hours and gross-by-type only. No SSN,
-- no bank data, no tax filing, no money movement -- the payroll partner
-- (ADP/Fingercheck) owns net pay. payroll_employee_id is only the join
-- key to that partner; SSN-shaped values are refused in the domain layer.
-- Synthetic demo data only until a signed agreement says otherwise.
--
-- Composite (owner_id, id) PKs + composite FKs: a timesheet/entry can
-- never point at another workspace's job/worker/craft. Forced RLS,
-- has_workspace_access(owner_id), anon/public get nothing.
-- tk_revisions is append-only at the grant level (select + insert only):
-- a locked day is corrected by revision, never silently edited.
--
-- FILE ONLY -- applying to production needs Jason's separate word.

create table if not exists tk_jobs (
    owner_id text not null,
    id text not null,
    name text not null check (length(trim(name)) > 0),
    client_name text,
    site_name text,
    ot_preset text not null default 'turnaround_7x12'
        check (ot_preset in ('turnaround_7x12', 'turnaround_6x12', 'standard_5x8', 'four_tens')),
    daily_st_cap numeric(5,2) not null default 8 check (daily_st_cap > 0 and daily_st_cap <= 24),
    daily_dt_after numeric(5,2) not null default 12 check (daily_dt_after >= daily_st_cap and daily_dt_after <= 24),
    weekly_st_cap numeric(6,2) not null default 40 check (weekly_st_cap > 0 and weekly_st_cap <= 168),
    seventh_day_dt boolean not null default true,
    per_diem_rule text not null default 'worked_day'
        check (per_diem_rule in ('worked_day', 'calendar_day')),
    per_diem_rate_cents integer not null default 0
        check (per_diem_rate_cents >= 0 and per_diem_rate_cents <= 100000),
    workweek_start date,
    is_demo boolean not null default false,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id)
);

create table if not exists tk_crafts (
    owner_id text not null,
    id text not null,
    job_id text not null,
    code text not null check (code ~ '^[A-Z0-9][A-Z0-9_-]{0,19}$'),
    name text not null check (length(trim(name)) > 0),
    rate_cents integer not null check (rate_cents > 0 and rate_cents <= 100000),
    burden_pct numeric(6,2) not null default 0 check (burden_pct >= 0 and burden_pct <= 200),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    unique (owner_id, job_id, code),
    foreign key (owner_id, job_id)
        references tk_jobs(owner_id, id) on delete cascade
);

create table if not exists tk_workers (
    owner_id text not null,
    id text not null,
    job_id text not null,
    craft_id text not null,
    full_name text not null check (length(trim(full_name)) > 0),
    payroll_employee_id text not null check (length(trim(payroll_employee_id)) > 0),
    badge_ref text,
    per_diem_eligible boolean not null default false,
    status text not null default 'active' check (status in ('active', 'demobed')),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    unique (owner_id, job_id, payroll_employee_id),
    foreign key (owner_id, job_id)
        references tk_jobs(owner_id, id) on delete cascade,
    foreign key (owner_id, craft_id)
        references tk_crafts(owner_id, id) on delete restrict
);

create table if not exists tk_timesheets (
    owner_id text not null,
    id text not null,
    job_id text not null,
    work_date date not null,
    crew_name text not null check (length(trim(crew_name)) > 0),
    foreman_name text,
    status text not null default 'draft'
        check (status in ('draft', 'approved', 'locked')),
    approved_by text,
    approved_at timestamptz,
    locked_by text,
    locked_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    unique (owner_id, job_id, work_date, crew_name),
    foreign key (owner_id, job_id)
        references tk_jobs(owner_id, id) on delete cascade,
    check ((status = 'draft' and approved_at is null and locked_at is null)
        or (status = 'approved' and approved_at is not null and locked_at is null)
        or (status = 'locked' and approved_at is not null and locked_at is not null))
);

create table if not exists tk_time_entries (
    owner_id text not null,
    id text not null,
    timesheet_id text not null,
    worker_id text not null,
    craft_id text not null,
    work_date date not null,
    cost_code text not null check (length(trim(cost_code)) > 0),
    hours numeric(5,2) not null check (hours > 0 and hours <= 24),
    st_hundredths integer not null default 0 check (st_hundredths >= 0),
    ot_hundredths integer not null default 0 check (ot_hundredths >= 0),
    dt_hundredths integer not null default 0 check (dt_hundredths >= 0),
    source text not null default 'manual'
        check (source in ('manual', 'import', 'demo')),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, timesheet_id)
        references tk_timesheets(owner_id, id) on delete cascade,
    foreign key (owner_id, worker_id)
        references tk_workers(owner_id, id) on delete restrict,
    foreign key (owner_id, craft_id)
        references tk_crafts(owner_id, id) on delete restrict,
    check (st_hundredths + ot_hundredths + dt_hundredths
        = round(hours * 100)::integer)
);

create table if not exists tk_revisions (
    owner_id text not null,
    id text not null,
    timesheet_id text not null,
    entry_id text,
    reason text not null check (length(trim(reason)) > 0),
    before_json jsonb,
    after_json jsonb,
    created_by text,
    created_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, timesheet_id)
        references tk_timesheets(owner_id, id) on delete cascade
);

create table if not exists tk_exports (
    owner_id text not null,
    id text not null,
    job_id text not null,
    format text not null check (format in ('adp_csv', 'client_hours_csv')),
    period_start date not null,
    period_end date not null check (period_end >= period_start),
    row_count integer not null default 0 check (row_count >= 0),
    file_sha256 text,
    generated_by text,
    created_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, job_id)
        references tk_jobs(owner_id, id) on delete cascade
);

create index if not exists idx_tk_workers_owner_job
    on tk_workers(owner_id, job_id, status);
create index if not exists idx_tk_timesheets_owner_job_date
    on tk_timesheets(owner_id, job_id, work_date);
create index if not exists idx_tk_entries_owner_timesheet
    on tk_time_entries(owner_id, timesheet_id);
create index if not exists idx_tk_entries_owner_worker_date
    on tk_time_entries(owner_id, worker_id, work_date);
create index if not exists idx_tk_revisions_owner_timesheet
    on tk_revisions(owner_id, timesheet_id, created_at);

alter table tk_jobs enable row level security;
alter table tk_jobs force row level security;
alter table tk_crafts enable row level security;
alter table tk_crafts force row level security;
alter table tk_workers enable row level security;
alter table tk_workers force row level security;
alter table tk_timesheets enable row level security;
alter table tk_timesheets force row level security;
alter table tk_time_entries enable row level security;
alter table tk_time_entries force row level security;
alter table tk_revisions enable row level security;
alter table tk_revisions force row level security;
alter table tk_exports enable row level security;
alter table tk_exports force row level security;

-- Default privileges grant broadly on new tables; take it back.
-- anon/public get nothing on every Timekeeper table.
revoke all on table tk_jobs from public;
revoke all on table tk_jobs from anon;
grant select, insert, update, delete on table tk_jobs to authenticated;
revoke all on table tk_crafts from public;
revoke all on table tk_crafts from anon;
grant select, insert, update, delete on table tk_crafts to authenticated;
revoke all on table tk_workers from public;
revoke all on table tk_workers from anon;
grant select, insert, update, delete on table tk_workers to authenticated;
revoke all on table tk_timesheets from public;
revoke all on table tk_timesheets from anon;
grant select, insert, update, delete on table tk_timesheets to authenticated;
revoke all on table tk_time_entries from public;
revoke all on table tk_time_entries from anon;
grant select, insert, update, delete on table tk_time_entries to authenticated;
-- Append-only: no update/delete grant on revisions, even for owners.
revoke all on table tk_revisions from public;
revoke all on table tk_revisions from anon;
grant select, insert on table tk_revisions to authenticated;
revoke all on table tk_exports from public;
revoke all on table tk_exports from anon;
grant select, insert, update, delete on table tk_exports to authenticated;

drop policy if exists "tk_jobs_owner_all" on tk_jobs;
create policy "tk_jobs_owner_all" on tk_jobs
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "tk_crafts_owner_all" on tk_crafts;
create policy "tk_crafts_owner_all" on tk_crafts
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "tk_workers_owner_all" on tk_workers;
create policy "tk_workers_owner_all" on tk_workers
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "tk_timesheets_owner_all" on tk_timesheets;
create policy "tk_timesheets_owner_all" on tk_timesheets
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "tk_time_entries_owner_all" on tk_time_entries;
create policy "tk_time_entries_owner_all" on tk_time_entries
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "tk_revisions_owner_read_insert" on tk_revisions;
create policy "tk_revisions_owner_read_insert" on tk_revisions
    for select to authenticated
    using (has_workspace_access(owner_id));
drop policy if exists "tk_revisions_owner_insert" on tk_revisions;
create policy "tk_revisions_owner_insert" on tk_revisions
    for insert to authenticated
    with check (has_workspace_access(owner_id));

drop policy if exists "tk_exports_owner_all" on tk_exports;
create policy "tk_exports_owner_all" on tk_exports
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
