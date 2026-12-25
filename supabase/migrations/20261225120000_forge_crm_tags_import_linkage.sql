-- FORGE CRM slice 4 (Muse lane, Jason Dec 25, 2026) -- tags / CSV import /
-- linkage. Completes the CRM scope (slices 1-3: 20261224230000 contacts+
-- companies, 20261225080000 deals, 20261225110000 activities).
--
-- Tags: crm_tags + crm_tag_links. Scope says labels on contacts/companies
-- (not deals), so a link row points at exactly one of the two -- DB check
-- enforces it. Tag names are unique case-insensitively per workspace
-- ("CPA" and "cpa" as two tags would be a trap; this is the one CRM
-- uniqueness, unlike company name / contact email which stay non-unique).
-- Deleting a tag deletes only its assignments (cascade on the link);
-- deleting a contact/company deletes its assignments, never the tag.
-- The API states the assignment count before/after a tag delete.
--
-- Linkage (link, don't duplicate; Rental stays source of truth for money):
--   crm_contacts.rental_tenant_id     -> rental_tenants
--   crm_contacts.rental_vendor_id     -> rental_vendors
--   crm_contacts.rental_contractor_id -> rental_contractors
--   crm_companies.rental_vendor_id / rental_contractor_id likewise.
-- All nullable composite FKs, ON DELETE SET NULL (column): deleting the
-- Rental record clears the CRM link, the relationship record survives --
-- consistent with every earlier CRM delete rule. "Open in Rental" jumps
-- use the real routes (?section=tenants&recordType=tenant&recordId=,
-- ?section=vendors, ?section=maintenance for the contractor directory).
--   crm_companies.cost_company_name   -> Cost Tracking company, BY NAME.
-- Cost Tracking (PR #897, unmerged, not in this branch) has no company
-- entity: rate tables key on company_name text. A text link matching that
-- name is the honest join today; it becomes a real FK if/when Cost
-- Tracking grows a companies table. No "open in Cost" jump: /forge/cost
-- does not exist on this branch, and a fake link is worse than none.
-- Both flagged for cross-review.
--
-- CSV import (Cost Tracking pattern): crm_import_mappings (saved preset
-- per target: name unique case-insensitive per workspace+target,
-- column_map + defaults jsonb), crm_import_batches (audit row per
-- confirmed import: file name + SHA-256 file fingerprint, copied mapping
-- name, counts with imported+errors+duplicates <= row_count by DB check,
-- companies_created), and import_row_fingerprint on contacts/companies
-- under a partial unique index (owner, fingerprint). Re-importing the
-- same file/rows skips instead of duplicating; two identical rows in one
-- file both post (occurrence index in the fingerprint); hand-entered rows
-- (null fingerprint) never collide. Mapping/batch delete SET NULLs the
-- batch/mapping reference -- imported rows and fingerprints survive, so
-- duplicate protection outlives the audit record.
--
-- Ownership/RLS matches slices 1-3: owner_id text, composite (owner_id,
-- id) PK, composite FKs, has_workspace_access(owner_id), forced RLS,
-- anon/public revoked explicitly.
--
-- FILE ONLY -- applying this to production needs Jason's separate word.

-- ---------------------------------------------------------------------------
-- Tags
-- ---------------------------------------------------------------------------

create table if not exists crm_tags (
    owner_id text not null,
    id text not null,
    name text not null check (length(trim(name)) > 0),
    color text check (color is null or color ~ '^#[0-9a-fA-F]{6}$'),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id)
);

create unique index if not exists idx_crm_tags_owner_name_unique
    on crm_tags(owner_id, lower(trim(name)));

create table if not exists crm_tag_links (
    owner_id text not null,
    id text not null,
    tag_id text not null,
    contact_id text,
    company_id text,
    created_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, tag_id)
        references crm_tags(owner_id, id)
        on delete cascade,
    foreign key (owner_id, contact_id)
        references crm_contacts(owner_id, id)
        on delete cascade,
    foreign key (owner_id, company_id)
        references crm_companies(owner_id, id)
        on delete cascade,
    check ((contact_id is not null) <> (company_id is not null))
);

-- One assignment per tag per record; partial because exactly one of
-- contact_id/company_id is set.
create unique index if not exists idx_crm_tag_links_owner_tag_contact_unique
    on crm_tag_links(owner_id, tag_id, contact_id)
    where contact_id is not null;
create unique index if not exists idx_crm_tag_links_owner_tag_company_unique
    on crm_tag_links(owner_id, tag_id, company_id)
    where company_id is not null;
create index if not exists idx_crm_tag_links_owner_contact
    on crm_tag_links(owner_id, contact_id);
create index if not exists idx_crm_tag_links_owner_company
    on crm_tag_links(owner_id, company_id);

alter table crm_tags enable row level security;
alter table crm_tags force row level security;
alter table crm_tag_links enable row level security;
alter table crm_tag_links force row level security;

revoke all on table crm_tags from public;
revoke all on table crm_tags from anon;
grant select, insert, update, delete on table crm_tags to authenticated;
revoke all on table crm_tag_links from public;
revoke all on table crm_tag_links from anon;
grant select, insert, update, delete on table crm_tag_links to authenticated;

drop policy if exists "crm_tags_owner_all" on crm_tags;
create policy "crm_tags_owner_all" on crm_tags
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "crm_tag_links_owner_all" on crm_tag_links;
create policy "crm_tag_links_owner_all" on crm_tag_links
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

-- ---------------------------------------------------------------------------
-- Linkage to FORGE entities
-- ---------------------------------------------------------------------------

alter table crm_contacts
    add column if not exists rental_tenant_id text,
    add column if not exists rental_vendor_id text,
    add column if not exists rental_contractor_id text;
alter table crm_companies
    add column if not exists rental_vendor_id text,
    add column if not exists rental_contractor_id text,
    add column if not exists cost_company_name text;

-- FKs added separately so re-running the file is safe (add column if not
-- exists has no constraint twin). Composite (owner_id, id): a CRM row can
-- never point at another workspace's tenant/vendor/contractor.
do $$
begin
    if not exists (select 1 from pg_constraint
                   where conname = 'crm_contacts_rental_tenant_fk') then
        alter table crm_contacts
            add constraint crm_contacts_rental_tenant_fk
            foreign key (owner_id, rental_tenant_id)
            references rental_tenants(owner_id, id)
            on delete set null (rental_tenant_id);
    end if;
    if not exists (select 1 from pg_constraint
                   where conname = 'crm_contacts_rental_vendor_fk') then
        alter table crm_contacts
            add constraint crm_contacts_rental_vendor_fk
            foreign key (owner_id, rental_vendor_id)
            references rental_vendors(owner_id, id)
            on delete set null (rental_vendor_id);
    end if;
    if not exists (select 1 from pg_constraint
                   where conname = 'crm_contacts_rental_contractor_fk') then
        alter table crm_contacts
            add constraint crm_contacts_rental_contractor_fk
            foreign key (owner_id, rental_contractor_id)
            references rental_contractors(owner_id, id)
            on delete set null (rental_contractor_id);
    end if;
    if not exists (select 1 from pg_constraint
                   where conname = 'crm_companies_rental_vendor_fk') then
        alter table crm_companies
            add constraint crm_companies_rental_vendor_fk
            foreign key (owner_id, rental_vendor_id)
            references rental_vendors(owner_id, id)
            on delete set null (rental_vendor_id);
    end if;
    if not exists (select 1 from pg_constraint
                   where conname = 'crm_companies_rental_contractor_fk') then
        alter table crm_companies
            add constraint crm_companies_rental_contractor_fk
            foreign key (owner_id, rental_contractor_id)
            references rental_contractors(owner_id, id)
            on delete set null (rental_contractor_id);
    end if;
end $$;

create index if not exists idx_crm_contacts_owner_rental_tenant
    on crm_contacts(owner_id, rental_tenant_id);
create index if not exists idx_crm_contacts_owner_rental_vendor
    on crm_contacts(owner_id, rental_vendor_id);
create index if not exists idx_crm_contacts_owner_rental_contractor
    on crm_contacts(owner_id, rental_contractor_id);
create index if not exists idx_crm_companies_owner_rental_vendor
    on crm_companies(owner_id, rental_vendor_id);
create index if not exists idx_crm_companies_owner_rental_contractor
    on crm_companies(owner_id, rental_contractor_id);

-- ---------------------------------------------------------------------------
-- CSV import: saved mappings, audit batches, row fingerprints
-- ---------------------------------------------------------------------------

create table if not exists crm_import_mappings (
    owner_id text not null,
    id text not null,
    name text not null check (length(trim(name)) > 0),
    target text not null check (target in ('contacts', 'companies')),
    column_map jsonb not null default '{}'::jsonb,
    defaults jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id)
);

create unique index if not exists idx_crm_import_mappings_owner_target_name_unique
    on crm_import_mappings(owner_id, target, lower(trim(name)));

create table if not exists crm_import_batches (
    owner_id text not null,
    id text not null,
    target text not null check (target in ('contacts', 'companies')),
    file_name text,
    file_fingerprint text,
    mapping_id text,
    mapping_name text,
    row_count integer not null default 0 check (row_count >= 0),
    imported_count integer not null default 0 check (imported_count >= 0),
    error_count integer not null default 0 check (error_count >= 0),
    duplicate_count integer not null default 0 check (duplicate_count >= 0),
    companies_created integer not null default 0 check (companies_created >= 0),
    created_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, mapping_id)
        references crm_import_mappings(owner_id, id)
        on delete set null (mapping_id),
    check (imported_count + error_count + duplicate_count <= row_count)
);

alter table crm_contacts
    add column if not exists import_batch_id text,
    add column if not exists import_row_fingerprint text;
alter table crm_companies
    add column if not exists import_batch_id text,
    add column if not exists import_row_fingerprint text;

do $$
begin
    if not exists (select 1 from pg_constraint
                   where conname = 'crm_contacts_import_batch_fk') then
        alter table crm_contacts
            add constraint crm_contacts_import_batch_fk
            foreign key (owner_id, import_batch_id)
            references crm_import_batches(owner_id, id)
            on delete set null (import_batch_id);
    end if;
    if not exists (select 1 from pg_constraint
                   where conname = 'crm_companies_import_batch_fk') then
        alter table crm_companies
            add constraint crm_companies_import_batch_fk
            foreign key (owner_id, import_batch_id)
            references crm_import_batches(owner_id, id)
            on delete set null (import_batch_id);
    end if;
end $$;

-- The duplicate guarantee behind the preview check. Partial: hand-entered
-- rows carry null and never collide.
create unique index if not exists idx_crm_contacts_owner_import_fingerprint_unique
    on crm_contacts(owner_id, import_row_fingerprint)
    where import_row_fingerprint is not null;
create unique index if not exists idx_crm_companies_owner_import_fingerprint_unique
    on crm_companies(owner_id, import_row_fingerprint)
    where import_row_fingerprint is not null;

alter table crm_import_mappings enable row level security;
alter table crm_import_mappings force row level security;
alter table crm_import_batches enable row level security;
alter table crm_import_batches force row level security;

revoke all on table crm_import_mappings from public;
revoke all on table crm_import_mappings from anon;
grant select, insert, update, delete on table crm_import_mappings to authenticated;
revoke all on table crm_import_batches from public;
revoke all on table crm_import_batches from anon;
grant select, insert, update, delete on table crm_import_batches to authenticated;

drop policy if exists "crm_import_mappings_owner_all" on crm_import_mappings;
create policy "crm_import_mappings_owner_all" on crm_import_mappings
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "crm_import_batches_owner_all" on crm_import_batches;
create policy "crm_import_batches_owner_all" on crm_import_batches
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
