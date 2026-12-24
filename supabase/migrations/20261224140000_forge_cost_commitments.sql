-- FORGE Cost Tracking (Muse lane, Jason Dec 24, 2026) -- commitments.
--
-- Stacked on cost codes (20261224120000) and transactions/budgets
-- (20261224130000). A commitment is a PO or subcontract: committed amount,
-- invoiced-to-date, and remaining exposure (computed in the domain layer,
-- src/domains/cost-tracking/costCommitments.js: open/partially_invoiced =>
-- committed - invoiced; closed => 0, the unspent remainder is released).
-- Forecast EAC per budget line = actual + remaining commitment + ETC
-- (ETC manual placeholder 0 until rate-table projection lands), also
-- computed in the domain layer so the scope rule lives in one tested place.
--
-- Decisions enforced here and mirrored in the domain:
--   * Over-invoicing is refused: invoiced_amount <= committed_amount.
--     A change order increases committed_amount first, then invoicing can
--     proceed. The API turns the check violation into plain words.
--   * Status must agree with the amounts: open => nothing invoiced yet;
--     partially_invoiced => 0 < invoiced < committed; closed => any
--     invoiced <= committed (closed early releases the remainder).
--     Reopening (closed -> open/partially_invoiced) is allowed as long as
--     the amounts agree with the new status; everything stays editable
--     incl. delete.
--
-- Ownership/RLS matches cost_codes/transactions/budgets: owner_id text,
-- composite (owner_id, id) primary key, has_workspace_access(owner_id),
-- force RLS, no public/anon. Composite FKs (owner_id, project_id) ->
-- forge_projects, (owner_id, cost_code_id) -> cost_codes,
-- (owner_id, work_package_id) -> forge_work_packages, all ON DELETE
-- RESTRICT: a project, package, or code with commitments cannot vanish
-- under them, and cross-owner references are impossible at the DB level.
--
-- FILE ONLY -- applying this to production needs Jason's separate word
-- (money-adjacent rule, scope brief Dec 23, 2026). Dev/preview only until then.

create table if not exists cost_commitments (
    owner_id text not null,
    id text not null,
    project_id text not null,
    cost_code_id text not null,
    work_package_id text,
    commitment_type text not null default 'po'
        check (commitment_type in ('po', 'subcontract')),
    vendor text,
    -- PO number / subcontract number / external reference.
    commitment_ref text,
    description text,
    -- NaN/Infinity refused by the range checks (NaN compares greater than
    -- every number in PostgreSQL).
    committed_amount numeric not null default 0
        check (committed_amount >= 0 and committed_amount < 1000000000000000000),
    invoiced_amount numeric not null default 0
        check (invoiced_amount >= 0 and invoiced_amount < 1000000000000000000),
    status text not null default 'open'
        check (status in ('open', 'partially_invoiced', 'closed')),
    commitment_date date,
    created_by text,
    updated_by text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, project_id) references forge_projects(owner_id, id) on delete restrict,
    foreign key (owner_id, cost_code_id) references cost_codes(owner_id, id) on delete restrict,
    foreign key (owner_id, work_package_id) references forge_work_packages(owner_id, id) on delete restrict,
    -- No over-invoicing: raise the committed amount (change order) first.
    check (invoiced_amount <= committed_amount),
    -- Status must agree with the amounts.
    check (
        (status = 'open' and invoiced_amount = 0)
        or (status = 'partially_invoiced' and invoiced_amount > 0 and invoiced_amount < committed_amount)
        or status = 'closed'
    )
);

create index if not exists idx_cost_commitments_owner_project_code
    on cost_commitments(owner_id, project_id, cost_code_id, status);
create index if not exists idx_cost_commitments_owner_work_package
    on cost_commitments(owner_id, work_package_id) where work_package_id is not null;

alter table cost_commitments enable row level security;
alter table cost_commitments force row level security;

revoke all on table cost_commitments from public;
revoke all on table cost_commitments from anon;
grant select, insert, update, delete on table cost_commitments to authenticated;

drop policy if exists "cost_commitments_owner_all" on cost_commitments;
create policy "cost_commitments_owner_all" on cost_commitments
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
