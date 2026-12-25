-- FORGE Cost Tracking (Muse lane, Jason Dec 24, 2026) -- transactions + budgets.
--
-- Stacked on the cost-code tree (20261224120000). Actuals land in
-- cost_transactions (project + cost code required, work package optional);
-- cost_budget_lines hold the budget per project + cost code (+ optional work
-- package); every budget insert/update appends a cost_budget_revisions row
-- via trigger so direct writes are recorded too, not only API writes.
-- Variance (budget vs actual, $ and %) is computed in the domain layer
-- (src/domains/cost-tracking/costBudgets.js), not a view, so the scope rule
-- (a budget line with no work package covers all transactions for that
-- project + cost code) lives in one tested place.
--
-- Ownership/RLS matches cost_codes: owner_id text, composite (owner_id, id)
-- primary key, has_workspace_access(owner_id), force RLS, no public/anon.
-- Composite FKs (owner_id, project_id) -> forge_projects,
-- (owner_id, work_package_id) -> forge_work_packages,
-- (owner_id, cost_code_id) -> cost_codes, all ON DELETE RESTRICT: a project,
-- package, or code with cost history cannot vanish under it. The composite
-- shape also makes cross-owner references impossible at the database level.
--
-- Revisions are append-only for authenticated: select + insert grants and
-- policies only, no update/delete. Deleting a budget line cascades its
-- revisions (history lives and dies with the line; RESTRICT would make every
-- line undeletable because the insert trigger always writes a revision).
--
-- FILE ONLY -- applying this to production needs Jason's separate word
-- (money-adjacent rule, scope brief Dec 23, 2026). Dev/preview only until then.

create table if not exists cost_transactions (
    owner_id text not null,
    id text not null,
    project_id text not null,
    cost_code_id text not null,
    work_package_id text,
    txn_date date not null,
    -- Negative amounts are credits/corrections; NaN/Infinity refused by the
    -- range check (NaN compares greater than every number in PostgreSQL).
    amount numeric not null check (amount > -1000000000000000000 and amount < 1000000000000000000),
    quantity numeric check (quantity is null or (quantity >= 0 and quantity < 1000000000000000000)),
    man_hours numeric check (man_hours is null or (man_hours >= 0 and man_hours < 1000000000000000000)),
    vendor text,
    po_ref text,
    comment text,
    tags text[] not null default '{}',
    attachments jsonb not null default '[]'::jsonb check (jsonb_typeof(attachments) = 'array'),
    created_by text,
    updated_by text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, project_id) references forge_projects(owner_id, id) on delete restrict,
    foreign key (owner_id, cost_code_id) references cost_codes(owner_id, id) on delete restrict,
    foreign key (owner_id, work_package_id) references forge_work_packages(owner_id, id) on delete restrict
);

create index if not exists idx_cost_transactions_owner_project_code
    on cost_transactions(owner_id, project_id, cost_code_id, txn_date desc);
create index if not exists idx_cost_transactions_owner_work_package
    on cost_transactions(owner_id, work_package_id) where work_package_id is not null;

create table if not exists cost_budget_lines (
    owner_id text not null,
    id text not null,
    project_id text not null,
    cost_code_id text not null,
    work_package_id text,
    budget_amount numeric not null default 0
        check (budget_amount >= 0 and budget_amount < 1000000000000000000),
    budget_quantity numeric check (budget_quantity is null or (budget_quantity >= 0 and budget_quantity < 1000000000000000000)),
    budget_hours numeric check (budget_hours is null or (budget_hours >= 0 and budget_hours < 1000000000000000000)),
    -- Reason for the most recent change; the revision trigger copies it into
    -- the history row. The API clears it on edits that give no reason so a
    -- stale reason never attaches to a later change.
    revision_reason text,
    created_by text,
    updated_by text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, project_id) references forge_projects(owner_id, id) on delete restrict,
    foreign key (owner_id, cost_code_id) references cost_codes(owner_id, id) on delete restrict,
    foreign key (owner_id, work_package_id) references forge_work_packages(owner_id, id) on delete restrict
);

-- One budget line per owner + project + cost code + work package, with the
-- no-work-package line unique too (coalesce, since NULLs never collide).
create unique index if not exists uq_cost_budget_lines_scope
    on cost_budget_lines(owner_id, project_id, cost_code_id, coalesce(work_package_id, ''));

create table if not exists cost_budget_revisions (
    owner_id text not null,
    id text not null,
    budget_line_id text not null,
    changed_by text,
    changed_at timestamptz not null default now(),
    old_values jsonb,
    new_values jsonb not null,
    reason text,
    primary key (owner_id, id),
    foreign key (owner_id, budget_line_id) references cost_budget_lines(owner_id, id) on delete cascade
);

create index if not exists idx_cost_budget_revisions_line
    on cost_budget_revisions(owner_id, budget_line_id, changed_at desc);

-- Revision capture: fires on insert and update of budget lines, whoever
-- writes. Actor comes from the row's updated_by/created_by columns (the API
-- stamps the signed-in user; direct writers stamp themselves).
create or replace function public.cost_budget_lines_record_revision()
returns trigger
language plpgsql
set search_path = public
as $$
begin
    insert into cost_budget_revisions (
        owner_id, id, budget_line_id, changed_by, changed_at,
        old_values, new_values, reason
    ) values (
        new.owner_id,
        'cost_budget_revision_' || gen_random_uuid()::text,
        new.id,
        coalesce(new.updated_by, new.created_by),
        now(),
        case when tg_op = 'UPDATE' then to_jsonb(old) else null end,
        to_jsonb(new),
        new.revision_reason
    );
    return new;
end;
$$;

drop trigger if exists cost_budget_lines_record_revision_trigger on cost_budget_lines;
create trigger cost_budget_lines_record_revision_trigger
    after insert or update on cost_budget_lines
    for each row execute function public.cost_budget_lines_record_revision();

alter table cost_transactions enable row level security;
alter table cost_transactions force row level security;
alter table cost_budget_lines enable row level security;
alter table cost_budget_lines force row level security;
alter table cost_budget_revisions enable row level security;
alter table cost_budget_revisions force row level security;

revoke all on table cost_transactions from public;
revoke all on table cost_transactions from anon;
grant select, insert, update, delete on table cost_transactions to authenticated;

revoke all on table cost_budget_lines from public;
revoke all on table cost_budget_lines from anon;
grant select, insert, update, delete on table cost_budget_lines to authenticated;

-- Append-only history: no update/delete grant at all for authenticated.
revoke all on table cost_budget_revisions from public;
revoke all on table cost_budget_revisions from anon;
grant select, insert on table cost_budget_revisions to authenticated;

drop policy if exists "cost_transactions_owner_all" on cost_transactions;
create policy "cost_transactions_owner_all" on cost_transactions
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "cost_budget_lines_owner_all" on cost_budget_lines;
create policy "cost_budget_lines_owner_all" on cost_budget_lines
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "cost_budget_revisions_owner_select" on cost_budget_revisions;
create policy "cost_budget_revisions_owner_select" on cost_budget_revisions
    for select to authenticated
    using (has_workspace_access(owner_id));

drop policy if exists "cost_budget_revisions_owner_insert" on cost_budget_revisions;
create policy "cost_budget_revisions_owner_insert" on cost_budget_revisions
    for insert to authenticated
    with check (has_workspace_access(owner_id));
