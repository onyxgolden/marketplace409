-- FORGE Cost Tracking (Muse lane, Jason Dec 24, 2026) -- CSV/Excel import
-- with saved column-mapping presets. Last slice-1 vertical.
--
-- cost_import_mappings: one saved preset per company/source -- name,
-- optional company, optional default project, column_map jsonb
-- (field -> file header), defaults jsonb. Editable incl. delete;
-- deleting a mapping never deletes imported history (batches keep a
-- copied mapping_name and their mapping_id nulls out).
--
-- cost_import_batches: one row per confirmed import -- file name +
-- SHA-256 file fingerprint, mapping used, counts (rows / imported /
-- skipped errors / skipped duplicates), total imported. Audit trail
-- for "where did these actuals come from".
--
-- cost_transactions gains import_batch_id + import_row_fingerprint.
-- The fingerprint is a SHA-256 of the row's canonical content (plus an
-- occurrence index among identical rows in the same file) under a
-- partial unique index: re-importing the same file, or the same rows
-- in another file, collides and skips instead of double-posting.
-- Hand-entered transactions carry null and never collide. Deleting a
-- batch nulls the link but keeps the transactions and fingerprints
-- (duplicate protection survives batch cleanup).
--
-- Ownership/RLS matches the other cost tables: owner_id text,
-- composite (owner_id, id) primary key, has_workspace_access(owner_id),
-- force RLS, no public/anon. Composite FKs keep cross-owner
-- references impossible. Mapping default project and batch project
-- are ON DELETE RESTRICT like every other cost reference.
--
-- FILE ONLY -- applying this to production needs Jason's separate word
-- (money-adjacent rule, scope brief Dec 23, 2026).

create table if not exists cost_import_mappings (
    owner_id text not null,
    id text not null,
    name text not null check (length(trim(name)) > 0),
    company_name text,
    project_id text,
    target text not null default 'transactions' check (target in ('transactions')),
    column_map jsonb not null default '{}'::jsonb check (jsonb_typeof(column_map) = 'object'),
    defaults jsonb not null default '{}'::jsonb check (jsonb_typeof(defaults) = 'object'),
    created_by text,
    updated_by text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, project_id) references forge_projects(owner_id, id) on delete restrict
);

-- One preset per name per workspace, case-insensitive, so "ETS billing"
-- cannot be saved twice with different capitalization.
create unique index if not exists uq_cost_import_mappings_owner_name
    on cost_import_mappings(owner_id, lower(name));

create table if not exists cost_import_batches (
    owner_id text not null,
    id text not null,
    mapping_id text,
    mapping_name text,
    project_id text,
    file_name text not null check (length(trim(file_name)) > 0),
    file_fingerprint text not null check (length(trim(file_fingerprint)) > 0),
    target text not null default 'transactions' check (target in ('transactions')),
    row_count integer not null default 0 check (row_count >= 0),
    imported_count integer not null default 0 check (imported_count >= 0),
    error_count integer not null default 0 check (error_count >= 0),
    duplicate_count integer not null default 0 check (duplicate_count >= 0),
    imported_total numeric not null default 0
        check (imported_total > -1000000000000000000 and imported_total < 1000000000000000000),
    created_by text,
    created_at timestamptz not null default now(),
    primary key (owner_id, id),
    check (imported_count + error_count + duplicate_count <= row_count),
    foreign key (owner_id, mapping_id) references cost_import_mappings(owner_id, id)
        on delete set null (mapping_id),
    foreign key (owner_id, project_id) references forge_projects(owner_id, id) on delete restrict
);

create index if not exists idx_cost_import_batches_owner_created
    on cost_import_batches(owner_id, created_at desc);
create index if not exists idx_cost_import_batches_owner_file
    on cost_import_batches(owner_id, file_fingerprint);

alter table cost_transactions
    add column if not exists import_batch_id text,
    add column if not exists import_row_fingerprint text;

-- Composite FK added separately so the migration stays re-runnable.
do $$
begin
    if not exists (
        select 1 from pg_constraint
        where conname = 'cost_transactions_import_batch_fk'
    ) then
        alter table cost_transactions
            add constraint cost_transactions_import_batch_fk
            foreign key (owner_id, import_batch_id)
            references cost_import_batches(owner_id, id)
            on delete set null (import_batch_id);
    end if;
end $$;

-- The duplicate guard: one posted row per fingerprint per workspace.
create unique index if not exists uq_cost_transactions_import_fingerprint
    on cost_transactions(owner_id, import_row_fingerprint)
    where import_row_fingerprint is not null;

alter table cost_import_mappings enable row level security;
alter table cost_import_mappings force row level security;
alter table cost_import_batches enable row level security;
alter table cost_import_batches force row level security;

revoke all on table cost_import_mappings from public;
revoke all on table cost_import_mappings from anon;
grant select, insert, update, delete on table cost_import_mappings to authenticated;

revoke all on table cost_import_batches from public;
revoke all on table cost_import_batches from anon;
grant select, insert, update, delete on table cost_import_batches to authenticated;

drop policy if exists "cost_import_mappings_owner_all" on cost_import_mappings;
create policy "cost_import_mappings_owner_all" on cost_import_mappings
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "cost_import_batches_owner_all" on cost_import_batches;
create policy "cost_import_batches_owner_all" on cost_import_batches
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
