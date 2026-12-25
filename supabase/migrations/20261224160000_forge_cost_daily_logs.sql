-- FORGE Cost Tracking (Muse lane, Jason Dec 24, 2026) -- daily
-- manpower/equipment/material logs (estimates), equipment rental
-- records, estimate-vs-billed reconciliation, weekly report snapshots.
-- Scope: addenda Dec 23 23:40 (daily logging / weekly reporting /
-- billing reconciliation), 23:44 (equipment rental tiers, minimums,
-- delivery/pickup, unload/reload), 23:46 (fuel/operator, no
-- double-count).
--
-- Shape:
--   cost_daily_logs       one company, one project (+ cost code,
--                         optional work package), one date. PINNED
--                         pricing basis: rate_table_id + copied
--                         company/name/effective date + full
--                         rate_snapshot jsonb, so later rate edits
--                         never reprice a saved log. A log priced
--                         entirely by manual overrides may stand
--                         alone with no table (lines labeled manual).
--   cost_daily_log_lines  unified manpower/equipment/material lines.
--                         estimated_amount is the pinned estimate
--                         (estimate_source rate_table/manual_override,
--                         estimate_breakdown jsonb). Reconciliation:
--                         status estimated -> billed -> reconciled,
--                         with billed_amount/billed_date/invoice_ref/
--                         reconciled_date kept consistent by check
--                         (estimated carries none of them; billed
--                         requires amount+date, no reconciled date;
--                         reconciled requires all, reconciled >=
--                         billed). Variance is computed in the
--                         domain (billed - estimated), never stored.
--   cost_equipment_rentals vendor rental record: on-rent / planned
--                         off-rent / actual off-rent, pinned snapshot
--                         like the log header, estimated_amount from
--                         the PLANNED duration, expected_billed_amount
--                         repriced at the ACTUAL duration once known,
--                         same reconciliation status flow as lines.
--   cost_weekly_reports   pinned weekly report snapshot (report jsonb
--                         exactly as generated; delete + regenerate is
--                         the edit path). Generation only -- sending
--                         is a separate, Jason-gated step.
--
-- Delete rules: lines cascade with their log; a rate table pinned by a
-- log or rental is RESTRICT (history keeps its pricing basis);
-- project/code/package FKs RESTRICT as before. Composite (owner_id,
-- id) FKs everywhere: cross-owner refs impossible.
--
-- Ownership/RLS matches cost_codes: owner_id text, composite PK,
-- has_workspace_access(owner_id), force RLS, public/anon revoked.
--
-- FILE ONLY -- applying this to production needs Jason's separate word
-- (money-adjacent rule, scope brief Dec 23, 2026). Dev/preview only
-- until then. This is the fifth cost migration (120000 codes, 130000
-- transactions/budgets, 140000 commitments, 150000 rates/projection).

create table if not exists cost_daily_logs (
    owner_id text not null,
    id text not null,
    project_id text not null,
    cost_code_id text not null,
    work_package_id text,
    company_name text not null check (length(trim(company_name)) > 0),
    log_date date not null,
    rate_table_id text,
    -- Snapshot copies: the pinned basis stays readable in plain words.
    rate_table_company text,
    rate_table_name text,
    rate_table_effective_date date,
    rate_snapshot jsonb not null default '{}'::jsonb check (jsonb_typeof(rate_snapshot) = 'object'),
    notes text,
    created_by text,
    updated_by text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, project_id) references forge_projects(owner_id, id) on delete restrict,
    foreign key (owner_id, cost_code_id) references cost_codes(owner_id, id) on delete restrict,
    foreign key (owner_id, work_package_id) references forge_work_packages(owner_id, id) on delete restrict,
    foreign key (owner_id, rate_table_id) references cost_rate_tables(owner_id, id) on delete restrict
);

create index if not exists idx_cost_daily_logs_owner_project_date
    on cost_daily_logs(owner_id, project_id, log_date desc);

create table if not exists cost_daily_log_lines (
    owner_id text not null,
    id text not null,
    daily_log_id text not null,
    kind text not null check (kind in ('manpower', 'equipment', 'material')),
    -- Craft (manpower) / equipment type / material name.
    label text not null check (length(trim(label)) > 0),
    -- Manpower: headcount + TOTAL craft hours for the day; per-diem
    -- man-days null = headcount x 1 day (domain rule).
    headcount integer not null default 0 check (headcount >= 0 and headcount <= 100000),
    st_hours numeric not null default 0 check (st_hours >= 0 and st_hours < 1000000000000000000),
    ot_hours numeric not null default 0 check (ot_hours >= 0 and ot_hours < 1000000000000000000),
    dt_hours numeric not null default 0 check (dt_hours >= 0 and dt_hours < 1000000000000000000),
    per_diem_days numeric check (per_diem_days is null or (per_diem_days >= 0 and per_diem_days < 1000000000000000000)),
    -- Equipment: operated/bare, units, rental days accrued that day,
    -- planned total rental days (tier accrual basis), operating hours
    -- and fuel per unit, operator double-count flag, include flags.
    operated boolean not null default false,
    units integer not null default 1 check (units >= 1 and units <= 100000),
    rental_days numeric not null default 1 check (rental_days >= 0 and rental_days < 1000000000000000000),
    planned_rental_days numeric check (planned_rental_days is null or (planned_rental_days >= 0 and planned_rental_days < 1000000000000000000)),
    operating_hours_per_unit numeric not null default 0
        check (operating_hours_per_unit >= 0 and operating_hours_per_unit < 1000000000000000000),
    fuel_gallons_per_unit numeric check (fuel_gallons_per_unit is null or (fuel_gallons_per_unit >= 0 and fuel_gallons_per_unit < 1000000000000000000)),
    fuel_price_per_gal numeric check (fuel_price_per_gal is null or (fuel_price_per_gal >= 0 and fuel_price_per_gal < 1000000000000000000)),
    operator_in_manpower boolean not null default false,
    include_fuel boolean not null default true,
    include_delivery_pickup boolean not null default false,
    include_unload_reload boolean not null default false,
    -- Material receipt.
    quantity numeric not null default 0 check (quantity >= 0 and quantity < 1000000000000000000),
    unit_of_measure text,
    -- Pinned estimate.
    estimated_amount numeric not null check (estimated_amount >= 0 and estimated_amount < 1000000000000000000),
    estimated_amount_override numeric check (estimated_amount_override is null or (estimated_amount_override >= 0 and estimated_amount_override < 1000000000000000000)),
    estimate_source text not null check (estimate_source in ('rate_table', 'manual_override')),
    estimate_breakdown jsonb not null default '{}'::jsonb check (jsonb_typeof(estimate_breakdown) = 'object'),
    -- Reconciliation: estimated -> billed -> reconciled.
    status text not null default 'estimated' check (status in ('estimated', 'billed', 'reconciled')),
    billed_amount numeric check (billed_amount is null or (billed_amount >= 0 and billed_amount < 1000000000000000000)),
    billed_date date,
    invoice_ref text,
    reconciled_date date,
    notes text,
    created_by text,
    updated_by text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, daily_log_id) references cost_daily_logs(owner_id, id) on delete cascade,
    -- Status must agree with the billing fields, in the DB as in the
    -- domain: estimated carries no billing fields; billed requires
    -- amount + date and no reconciled date; reconciled requires all
    -- three with reconciled on/after billed.
    check (
        (status = 'estimated' and billed_amount is null and billed_date is null and reconciled_date is null)
        or (status = 'billed' and billed_amount is not null and billed_date is not null and reconciled_date is null)
        or (status = 'reconciled' and billed_amount is not null and billed_date is not null
            and reconciled_date is not null and reconciled_date >= billed_date)
    ),
    -- A manual estimate must carry its override; a rate-table estimate
    -- must not pretend to be one.
    check (
        (estimate_source = 'manual_override' and estimated_amount_override is not null)
        or (estimate_source = 'rate_table' and estimated_amount_override is null)
    )
);

create index if not exists idx_cost_daily_log_lines_owner_log
    on cost_daily_log_lines(owner_id, daily_log_id);
create index if not exists idx_cost_daily_log_lines_owner_status
    on cost_daily_log_lines(owner_id, status);

create table if not exists cost_equipment_rentals (
    owner_id text not null,
    id text not null,
    project_id text not null,
    cost_code_id text not null,
    work_package_id text,
    company_name text not null check (length(trim(company_name)) > 0),
    vendor_name text,
    equipment_type text not null check (length(trim(equipment_type)) > 0),
    operated boolean not null default false,
    units integer not null default 1 check (units >= 1 and units <= 100000),
    on_rent_date date not null,
    planned_off_rent_date date not null check (planned_off_rent_date >= on_rent_date),
    actual_off_rent_date date check (actual_off_rent_date is null or actual_off_rent_date >= on_rent_date),
    include_delivery_pickup boolean not null default true,
    include_unload_reload boolean not null default true,
    rate_table_id text,
    rate_table_company text,
    rate_table_name text,
    rate_table_effective_date date,
    rate_snapshot jsonb not null default '{}'::jsonb check (jsonb_typeof(rate_snapshot) = 'object'),
    -- Estimate from the planned duration; expected billed repriced at
    -- the actual duration (null until actual off-rent is known).
    estimated_amount numeric not null check (estimated_amount >= 0 and estimated_amount < 1000000000000000000),
    estimated_amount_override numeric check (estimated_amount_override is null or (estimated_amount_override >= 0 and estimated_amount_override < 1000000000000000000)),
    estimate_source text not null check (estimate_source in ('rate_table', 'manual_override')),
    expected_billed_amount numeric check (expected_billed_amount is null or (expected_billed_amount >= 0 and expected_billed_amount < 1000000000000000000)),
    estimate_breakdown jsonb not null default '{}'::jsonb check (jsonb_typeof(estimate_breakdown) = 'object'),
    status text not null default 'estimated' check (status in ('estimated', 'billed', 'reconciled')),
    billed_amount numeric check (billed_amount is null or (billed_amount >= 0 and billed_amount < 1000000000000000000)),
    billed_date date,
    invoice_ref text,
    reconciled_date date,
    notes text,
    created_by text,
    updated_by text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, project_id) references forge_projects(owner_id, id) on delete restrict,
    foreign key (owner_id, cost_code_id) references cost_codes(owner_id, id) on delete restrict,
    foreign key (owner_id, work_package_id) references forge_work_packages(owner_id, id) on delete restrict,
    foreign key (owner_id, rate_table_id) references cost_rate_tables(owner_id, id) on delete restrict,
    check (
        (status = 'estimated' and billed_amount is null and billed_date is null and reconciled_date is null)
        or (status = 'billed' and billed_amount is not null and billed_date is not null and reconciled_date is null)
        or (status = 'reconciled' and billed_amount is not null and billed_date is not null
            and reconciled_date is not null and reconciled_date >= billed_date)
    ),
    check (
        (estimate_source = 'manual_override' and estimated_amount_override is not null)
        or (estimate_source = 'rate_table' and estimated_amount_override is null)
    ),
    -- Expected billed exists only once the actual duration is known.
    check (actual_off_rent_date is not null or expected_billed_amount is null)
);

create index if not exists idx_cost_equipment_rentals_owner_project
    on cost_equipment_rentals(owner_id, project_id, on_rent_date desc);

create table if not exists cost_weekly_reports (
    owner_id text not null,
    id text not null,
    project_id text,
    week_start_date date not null,
    week_end_date date not null check (week_end_date = week_start_date + 6),
    report jsonb not null default '{}'::jsonb check (jsonb_typeof(report) = 'object'),
    notes text,
    created_by text,
    created_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, project_id) references forge_projects(owner_id, id) on delete restrict
);

create index if not exists idx_cost_weekly_reports_owner_week
    on cost_weekly_reports(owner_id, week_start_date desc);

alter table cost_daily_logs enable row level security;
alter table cost_daily_logs force row level security;
alter table cost_daily_log_lines enable row level security;
alter table cost_daily_log_lines force row level security;
alter table cost_equipment_rentals enable row level security;
alter table cost_equipment_rentals force row level security;
alter table cost_weekly_reports enable row level security;
alter table cost_weekly_reports force row level security;

revoke all on table cost_daily_logs from public;
revoke all on table cost_daily_logs from anon;
grant select, insert, update, delete on table cost_daily_logs to authenticated;
revoke all on table cost_daily_log_lines from public;
revoke all on table cost_daily_log_lines from anon;
grant select, insert, update, delete on table cost_daily_log_lines to authenticated;
revoke all on table cost_equipment_rentals from public;
revoke all on table cost_equipment_rentals from anon;
grant select, insert, update, delete on table cost_equipment_rentals to authenticated;
revoke all on table cost_weekly_reports from public;
revoke all on table cost_weekly_reports from anon;
grant select, insert, update, delete on table cost_weekly_reports to authenticated;

drop policy if exists "cost_daily_logs_owner_all" on cost_daily_logs;
create policy "cost_daily_logs_owner_all" on cost_daily_logs
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
drop policy if exists "cost_daily_log_lines_owner_all" on cost_daily_log_lines;
create policy "cost_daily_log_lines_owner_all" on cost_daily_log_lines
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
drop policy if exists "cost_equipment_rentals_owner_all" on cost_equipment_rentals;
create policy "cost_equipment_rentals_owner_all" on cost_equipment_rentals
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
drop policy if exists "cost_weekly_reports_owner_all" on cost_weekly_reports;
create policy "cost_weekly_reports_owner_all" on cost_weekly_reports
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
