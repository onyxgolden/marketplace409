-- FORGE CRM slice 1 (Muse lane, Jason Dec 24, 2026) -- contacts + companies.
--
-- First vertical workflow of the CRM module (route /forge/crm): the
-- relationship list in front of Rental and the professionals network (CPAs
-- first), plus tenant/owner/vendor relationships. Design reference: Atomic
-- CRM (Marmelab, MIT) entity shape -- no code copied, FORGE-native tables.
-- Later slices add deals/pipeline, activities/tasks, tags/import/linkage.
--
-- Ownership/RLS matches the scheduling/cost convention: owner_id text,
-- composite (owner_id, id) primary key, has_workspace_access(owner_id) for
-- all authenticated access (owner + co-owner, e.g. Jason + Brandy), force
-- RLS, no public/anon access -- relationship data is never public. The
-- composite FK on contacts.company_id means a contact can never point at
-- another workspace's company, even on a direct write.
--
-- Delete rule: deleting a company sets its contacts' company_id to null
-- (ON DELETE SET NULL (company_id) -- column list so owner_id is untouched).
-- People survive losing their company; the API says so in plain words.
-- Deleting a contact deletes only that contact.
--
-- No uniqueness on company name or contact email by design: two firms can
-- share a name in different cities and two people can share an info@ inbox.
-- Duplicate warnings belong to CSV import (slice 4), not a save-time wall.
--
-- FILE ONLY -- applying this to production needs Jason's separate word.
-- Dev/preview only until then.

create table if not exists crm_companies (
    owner_id text not null,
    id text not null,
    name text not null check (length(trim(name)) > 0),
    kind text not null default 'other'
        check (kind in ('cpa_firm', 'law_firm', 'lender', 'brokerage',
                        'vendor', 'contractor', 'owner', 'prospect', 'other')),
    website text check (website is null or website ~ '^https?://'),
    email text check (email is null or email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
    phone text,
    city text,
    state text,
    notes text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id)
);

create table if not exists crm_contacts (
    owner_id text not null,
    id text not null,
    company_id text,
    first_name text not null check (length(trim(first_name)) > 0),
    last_name text,
    title text,
    email text check (email is null or email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
    phone text,
    relationship text not null default 'other'
        check (relationship in ('cpa', 'attorney', 'lender', 'broker',
                                'vendor', 'contractor', 'tenant', 'owner',
                                'prospect', 'other')),
    notes text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, company_id)
        references crm_companies(owner_id, id)
        on delete set null (company_id)
);

create index if not exists idx_crm_companies_owner_name
    on crm_companies(owner_id, lower(name));
create index if not exists idx_crm_contacts_owner_company
    on crm_contacts(owner_id, company_id);
create index if not exists idx_crm_contacts_owner_name
    on crm_contacts(owner_id, lower(coalesce(last_name, first_name)), lower(first_name));

alter table crm_companies enable row level security;
alter table crm_companies force row level security;
alter table crm_contacts enable row level security;
alter table crm_contacts force row level security;

-- Default privileges in this project grant broadly on new tables; take it
-- back explicitly so anon/public get nothing and authenticated gets only
-- CRUD (still bounded by the RLS policies below).
revoke all on table crm_companies from public;
revoke all on table crm_companies from anon;
grant select, insert, update, delete on table crm_companies to authenticated;
revoke all on table crm_contacts from public;
revoke all on table crm_contacts from anon;
grant select, insert, update, delete on table crm_contacts to authenticated;

drop policy if exists "crm_companies_owner_all" on crm_companies;
create policy "crm_companies_owner_all" on crm_companies
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "crm_contacts_owner_all" on crm_contacts;
create policy "crm_contacts_owner_all" on crm_contacts
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
