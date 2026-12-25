-- FORGE Cost Tracking (Muse lane, Jason Dec 24, 2026) -- per-company rate
-- tables (effective-dated versions) + remaining-work inputs + pinned
-- rate-based projections (real ETC/EAC, replacing the $0 placeholder).
-- Scope: addenda Dec 23 23:33 (rate projection), 23:44 (equipment rental
-- tiers/minimums/delivery/unload-reload), 23:46 (fuel/operator).
--
-- Shape:
--   cost_rate_tables        one row = one company's rate version, effective
--                           from effective_date. Projection picks the latest
--                           version effective on/before the as-of date, or an
--                           explicitly chosen table, and PINS it.
--   cost_manpower_rates     per craft: ST/OT/DT, per diem/day, burden %,
--                           markup %. OT/DT may be null => domain derives
--                           1.5x / 2x ST (labeled; set them to override).
--   cost_equipment_rates    per equipment type + operated/bare: hourly/
--                           daily/weekly/monthly tiers (any subset, at
--                           least one), minimum rental days, delivery,
--                           pickup, unload, reload (each end priced),
--                           fuel type/burn gal-hr/price-gal, operator
--                           craft + optional explicit operator $/hr.
--   cost_material_rates     per material: unit price, markup %, tax %,
--                           freight per unit.
--   cost_remaining_work     remaining-work header per project + cost code
--                           (+ optional work package), optional rate table,
--                           optional manual ETC override (labeled manual),
--                           remaining quantity for reference.
--   cost_remaining_manpower lines: craft, ST/OT/DT remaining hours,
--                           per-diem man-days.
--   cost_remaining_equipment lines: type, operated/bare, units, planned
--                           rental days (and/or hours for hourly tier),
--                           planned operating hours per unit (fuel/
--                           operator), operator-already-in-manpower flag
--                           (no double count), include flags for
--                           delivery/pickup, unload/reload, fuel.
--   cost_remaining_material lines: material, remaining quantity.
--   cost_projections        pinned snapshot: rate table id + copied
--                           company/name/effective date, as-of date, ETC,
--                           source (rate_table / manual_override), full
--                           breakdown + rate snapshot jsonb. Later rate
--                           edits never reprice a pinned projection;
--                           reprice = run a new projection.
--
-- Delete rules: rate lines cascade with their table (the table owns them);
-- a table referenced by remaining work or a pinned projection is RESTRICT
-- (delete those first -- history must not lose its pricing basis).
-- Remaining-work lines cascade with their header; a header with pinned
-- projections is RESTRICT. Project/code/package FKs RESTRICT as before.
-- Composite (owner_id, id) FKs everywhere: cross-owner refs impossible.
--
-- Ownership/RLS matches cost_codes: owner_id text, composite PK,
-- has_workspace_access(owner_id), force RLS, public/anon revoked.
--
-- FILE ONLY -- applying this to production needs Jason's separate word
-- (money-adjacent rule, scope brief Dec 23, 2026). Dev/preview only until then.

create table if not exists cost_rate_tables (
    owner_id text not null,
    id text not null,
    company_name text not null check (length(trim(company_name)) > 0),
    name text not null check (length(trim(name)) > 0),
    effective_date date not null,
    notes text,
    created_by text,
    updated_by text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    unique (owner_id, company_name, effective_date)
);

create index if not exists idx_cost_rate_tables_owner_company_effective
    on cost_rate_tables(owner_id, company_name, effective_date desc);

-- Non-negative money/percent/quantity guard reused inline below. NaN and
-- Infinity are refused by the range checks (NaN compares greater than
-- every number in PostgreSQL).

create table if not exists cost_manpower_rates (
    owner_id text not null,
    id text not null,
    rate_table_id text not null,
    craft text not null check (length(trim(craft)) > 0),
    st_rate numeric not null check (st_rate >= 0 and st_rate < 1000000000000000000),
    ot_rate numeric check (ot_rate is null or (ot_rate >= 0 and ot_rate < 1000000000000000000)),
    dt_rate numeric check (dt_rate is null or (dt_rate >= 0 and dt_rate < 1000000000000000000)),
    per_diem_per_day numeric not null default 0
        check (per_diem_per_day >= 0 and per_diem_per_day < 1000000000000000000),
    burden_pct numeric not null default 0
        check (burden_pct >= 0 and burden_pct < 100000),
    markup_pct numeric not null default 0
        check (markup_pct >= 0 and markup_pct < 100000),
    created_by text,
    updated_by text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    unique (owner_id, rate_table_id, craft),
    foreign key (owner_id, rate_table_id) references cost_rate_tables(owner_id, id) on delete cascade
);

create table if not exists cost_equipment_rates (
    owner_id text not null,
    id text not null,
    rate_table_id text not null,
    equipment_type text not null check (length(trim(equipment_type)) > 0),
    operated boolean not null default false,
    hourly_rate numeric check (hourly_rate is null or (hourly_rate >= 0 and hourly_rate < 1000000000000000000)),
    daily_rate numeric check (daily_rate is null or (daily_rate >= 0 and daily_rate < 1000000000000000000)),
    weekly_rate numeric check (weekly_rate is null or (weekly_rate >= 0 and weekly_rate < 1000000000000000000)),
    monthly_rate numeric check (monthly_rate is null or (monthly_rate >= 0 and monthly_rate < 1000000000000000000)),
    min_rental_days integer not null default 0 check (min_rental_days >= 0 and min_rental_days <= 3650),
    delivery_cost numeric not null default 0 check (delivery_cost >= 0 and delivery_cost < 1000000000000000000),
    pickup_cost numeric not null default 0 check (pickup_cost >= 0 and pickup_cost < 1000000000000000000),
    unload_cost numeric not null default 0 check (unload_cost >= 0 and unload_cost < 1000000000000000000),
    reload_cost numeric not null default 0 check (reload_cost >= 0 and reload_cost < 1000000000000000000),
    fuel_type text,
    fuel_burn_gph numeric not null default 0 check (fuel_burn_gph >= 0 and fuel_burn_gph < 1000000000000000000),
    fuel_price_per_gal numeric not null default 0 check (fuel_price_per_gal >= 0 and fuel_price_per_gal < 1000000000000000000),
    operator_craft text,
    operator_rate_per_hour numeric check (operator_rate_per_hour is null or (operator_rate_per_hour >= 0 and operator_rate_per_hour < 1000000000000000000)),
    created_by text,
    updated_by text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    unique (owner_id, rate_table_id, equipment_type, operated),
    foreign key (owner_id, rate_table_id) references cost_rate_tables(owner_id, id) on delete cascade,
    -- At least one rental tier must be priced.
    check (hourly_rate is not null or daily_rate is not null
        or weekly_rate is not null or monthly_rate is not null)
);

create table if not exists cost_material_rates (
    owner_id text not null,
    id text not null,
    rate_table_id text not null,
    material_name text not null check (length(trim(material_name)) > 0),
    unit_of_measure text,
    unit_price numeric not null check (unit_price >= 0 and unit_price < 1000000000000000000),
    markup_pct numeric not null default 0 check (markup_pct >= 0 and markup_pct < 100000),
    tax_pct numeric not null default 0 check (tax_pct >= 0 and tax_pct < 100000),
    freight_per_unit numeric not null default 0
        check (freight_per_unit >= 0 and freight_per_unit < 1000000000000000000),
    created_by text,
    updated_by text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    unique (owner_id, rate_table_id, material_name),
    foreign key (owner_id, rate_table_id) references cost_rate_tables(owner_id, id) on delete cascade
);

create table if not exists cost_remaining_work (
    owner_id text not null,
    id text not null,
    project_id text not null,
    cost_code_id text not null,
    work_package_id text,
    rate_table_id text,
    company_name text,
    as_of_date date,
    remaining_quantity numeric check (remaining_quantity is null or (remaining_quantity >= 0 and remaining_quantity < 1000000000000000000)),
    quantity_unit text,
    -- Manual ETC override: when set, the projection ETC is this figure,
    -- labeled manual everywhere it surfaces. Null = price from rates.
    etc_override_amount numeric check (etc_override_amount is null or (etc_override_amount >= 0 and etc_override_amount < 1000000000000000000)),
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

create index if not exists idx_cost_remaining_work_owner_project_code
    on cost_remaining_work(owner_id, project_id, cost_code_id);

create table if not exists cost_remaining_manpower (
    owner_id text not null,
    id text not null,
    remaining_work_id text not null,
    craft text not null check (length(trim(craft)) > 0),
    st_hours numeric not null default 0 check (st_hours >= 0 and st_hours < 1000000000000000000),
    ot_hours numeric not null default 0 check (ot_hours >= 0 and ot_hours < 1000000000000000000),
    dt_hours numeric not null default 0 check (dt_hours >= 0 and dt_hours < 1000000000000000000),
    per_diem_days numeric not null default 0 check (per_diem_days >= 0 and per_diem_days < 1000000000000000000),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, remaining_work_id) references cost_remaining_work(owner_id, id) on delete cascade
);

create table if not exists cost_remaining_equipment (
    owner_id text not null,
    id text not null,
    remaining_work_id text not null,
    equipment_type text not null check (length(trim(equipment_type)) > 0),
    operated boolean not null default false,
    units integer not null default 1 check (units >= 1 and units <= 100000),
    planned_rental_days numeric not null default 0
        check (planned_rental_days >= 0 and planned_rental_days < 1000000000000000000),
    planned_rental_hours numeric check (planned_rental_hours is null or (planned_rental_hours >= 0 and planned_rental_hours < 1000000000000000000)),
    operating_hours_per_unit numeric not null default 0
        check (operating_hours_per_unit >= 0 and operating_hours_per_unit < 1000000000000000000),
    -- True when the operator's hours are already in the remaining manpower
    -- lines: the equipment line then adds no operator cost (no double count).
    operator_in_manpower boolean not null default false,
    include_delivery_pickup boolean not null default true,
    include_unload_reload boolean not null default true,
    include_fuel boolean not null default true,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, remaining_work_id) references cost_remaining_work(owner_id, id) on delete cascade
);

create table if not exists cost_remaining_material (
    owner_id text not null,
    id text not null,
    remaining_work_id text not null,
    material_name text not null check (length(trim(material_name)) > 0),
    quantity numeric not null default 0 check (quantity >= 0 and quantity < 1000000000000000000),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, remaining_work_id) references cost_remaining_work(owner_id, id) on delete cascade
);

create table if not exists cost_projections (
    owner_id text not null,
    id text not null,
    remaining_work_id text not null,
    rate_table_id text,
    -- Snapshot copies: the pinned basis stays readable even in plain words.
    rate_table_company text,
    rate_table_name text,
    rate_table_effective_date date,
    as_of_date date not null,
    etc_amount numeric not null check (etc_amount >= 0 and etc_amount < 1000000000000000000),
    etc_computed_amount numeric check (etc_computed_amount is null or (etc_computed_amount >= 0 and etc_computed_amount < 1000000000000000000)),
    etc_source text not null check (etc_source in ('rate_table', 'manual_override')),
    breakdown jsonb not null default '{}'::jsonb check (jsonb_typeof(breakdown) = 'object'),
    rate_snapshot jsonb not null default '{}'::jsonb check (jsonb_typeof(rate_snapshot) = 'object'),
    created_by text,
    created_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, remaining_work_id) references cost_remaining_work(owner_id, id) on delete restrict,
    foreign key (owner_id, rate_table_id) references cost_rate_tables(owner_id, id) on delete restrict,
    -- A rate-table projection must name its table; a manual override may
    -- stand alone (no table) but is always labeled manual.
    check (etc_source = 'manual_override' or rate_table_id is not null)
);

create index if not exists idx_cost_projections_owner_remaining_created
    on cost_projections(owner_id, remaining_work_id, created_at desc);

alter table cost_rate_tables enable row level security;
alter table cost_rate_tables force row level security;
alter table cost_manpower_rates enable row level security;
alter table cost_manpower_rates force row level security;
alter table cost_equipment_rates enable row level security;
alter table cost_equipment_rates force row level security;
alter table cost_material_rates enable row level security;
alter table cost_material_rates force row level security;
alter table cost_remaining_work enable row level security;
alter table cost_remaining_work force row level security;
alter table cost_remaining_manpower enable row level security;
alter table cost_remaining_manpower force row level security;
alter table cost_remaining_equipment enable row level security;
alter table cost_remaining_equipment force row level security;
alter table cost_remaining_material enable row level security;
alter table cost_remaining_material force row level security;
alter table cost_projections enable row level security;
alter table cost_projections force row level security;

revoke all on table cost_rate_tables from public;
revoke all on table cost_rate_tables from anon;
grant select, insert, update, delete on table cost_rate_tables to authenticated;
revoke all on table cost_manpower_rates from public;
revoke all on table cost_manpower_rates from anon;
grant select, insert, update, delete on table cost_manpower_rates to authenticated;
revoke all on table cost_equipment_rates from public;
revoke all on table cost_equipment_rates from anon;
grant select, insert, update, delete on table cost_equipment_rates to authenticated;
revoke all on table cost_material_rates from public;
revoke all on table cost_material_rates from anon;
grant select, insert, update, delete on table cost_material_rates to authenticated;
revoke all on table cost_remaining_work from public;
revoke all on table cost_remaining_work from anon;
grant select, insert, update, delete on table cost_remaining_work to authenticated;
revoke all on table cost_remaining_manpower from public;
revoke all on table cost_remaining_manpower from anon;
grant select, insert, update, delete on table cost_remaining_manpower to authenticated;
revoke all on table cost_remaining_equipment from public;
revoke all on table cost_remaining_equipment from anon;
grant select, insert, update, delete on table cost_remaining_equipment to authenticated;
revoke all on table cost_remaining_material from public;
revoke all on table cost_remaining_material from anon;
grant select, insert, update, delete on table cost_remaining_material to authenticated;
revoke all on table cost_projections from public;
revoke all on table cost_projections from anon;
grant select, insert, update, delete on table cost_projections to authenticated;

drop policy if exists "cost_rate_tables_owner_all" on cost_rate_tables;
create policy "cost_rate_tables_owner_all" on cost_rate_tables
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
drop policy if exists "cost_manpower_rates_owner_all" on cost_manpower_rates;
create policy "cost_manpower_rates_owner_all" on cost_manpower_rates
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
drop policy if exists "cost_equipment_rates_owner_all" on cost_equipment_rates;
create policy "cost_equipment_rates_owner_all" on cost_equipment_rates
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
drop policy if exists "cost_material_rates_owner_all" on cost_material_rates;
create policy "cost_material_rates_owner_all" on cost_material_rates
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
drop policy if exists "cost_remaining_work_owner_all" on cost_remaining_work;
create policy "cost_remaining_work_owner_all" on cost_remaining_work
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
drop policy if exists "cost_remaining_manpower_owner_all" on cost_remaining_manpower;
create policy "cost_remaining_manpower_owner_all" on cost_remaining_manpower
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
drop policy if exists "cost_remaining_equipment_owner_all" on cost_remaining_equipment;
create policy "cost_remaining_equipment_owner_all" on cost_remaining_equipment
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
drop policy if exists "cost_remaining_material_owner_all" on cost_remaining_material;
create policy "cost_remaining_material_owner_all" on cost_remaining_material
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
drop policy if exists "cost_projections_owner_all" on cost_projections;
create policy "cost_projections_owner_all" on cost_projections
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
