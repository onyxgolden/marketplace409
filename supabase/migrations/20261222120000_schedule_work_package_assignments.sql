-- Scheduling slice 6 -- cost read-through assignment link.
--
-- This table links one schedule_blocks row (a Gantt block or WBS activity) to one Work Package
-- Builder package (forge_work_packages, the cost book of record) -- one package per block, a
-- package may cover several blocks. It carries NO cost data itself: it is the join the read-through
-- rollup (src/application/scheduling/schedulingCostReadThrough.js) uses to find which package's
-- forge_work_change_orders_snapshot-derived runningContractPriceCents (computeChangeOrderSummary,
-- src/domains/work-management/changeOrders.js) to time-phase against which block's dates. Writing
-- to this table never writes a cost figure -- only the link.
--
-- Ownership/RLS matches the current (post-20261110060000) scheduling convention: owner_id text,
-- composite (owner_id, id) primary key, has_workspace_access(owner_id) for all authenticated
-- access, force RLS, no public-select (cost data stays owner/co-owner-only, same as
-- schedule_resources/schedule_cost_accounts -- the shared "example" demo project's public viewers
-- never see cost, matching SCHED-05's existing carve-out).
--
-- File-only here -- applying this to production needs a separate word, same as every other slice
-- in this family (and same as every forge_work_packages / work-management migration already in
-- this repo).

create table if not exists schedule_work_package_assignments (
    owner_id text not null,
    id text not null,
    block_id text not null,
    work_package_id text not null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    created_by text,
    updated_by text,
    primary key (owner_id, id),
    unique (owner_id, block_id),
    foreign key (owner_id, block_id) references schedule_blocks(owner_id, id) on delete cascade,
    foreign key (owner_id, work_package_id) references forge_work_packages(owner_id, id) on delete cascade
);

create index if not exists idx_schedule_wp_assignments_owner_package
    on schedule_work_package_assignments(owner_id, work_package_id);

alter table schedule_work_package_assignments enable row level security;
alter table schedule_work_package_assignments force row level security;

create policy "schedule_work_package_assignments_owner_all" on schedule_work_package_assignments
    for all to authenticated
    using (has_workspace_access(owner_id)) with check (has_workspace_access(owner_id));
