-- FORGE CRM slice 2 (Muse lane, Jason Dec 25, 2026) -- deals / pipeline.
--
-- Stacked on slice 1 (contacts + companies, 20261224230000). A deal is a
-- pipeline item tied optionally to a company and/or a contact: a CPA firm
-- being courted, a property acquisition, a vendor agreement. Stage flow is
-- fixed and validated: lead -> contacted -> meeting -> proposal ->
-- negotiation -> won/lost. Won/lost are terminal: closed_at is set exactly
-- when a deal reaches one of them and cleared if it is reopened (DB check
-- enforces the pairing, so no writer can leave them inconsistent).
-- Whether stages should become an editable table is flagged for Claude
-- cross-review; fixed stages keep totals and weighted math unambiguous.
--
-- Probability defaults by stage in the domain layer (lead 10 ... won 100,
-- lost 0); a stage move resets it to the new stage default unless the
-- caller supplies a probability. Weighted value = value * probability.
--
-- Ownership/RLS matches slice 1: owner_id text, composite (owner_id, id)
-- PK, composite FKs so a deal can never point at another workspace's
-- company/contact, has_workspace_access(owner_id), forced RLS,
-- anon/public revoked. Deleting a company or contact keeps its deals with
-- that link cleared (ON DELETE SET NULL (column)) -- pipeline history
-- survives losing the relationship record.
--
-- FILE ONLY -- applying this to production needs Jason's separate word.

create table if not exists crm_deals (
    owner_id text not null,
    id text not null,
    title text not null check (length(trim(title)) > 0),
    company_id text,
    contact_id text,
    stage text not null default 'lead'
        check (stage in ('lead', 'contacted', 'meeting', 'proposal',
                         'negotiation', 'won', 'lost')),
    value numeric(14, 2) check (value is null or value >= 0),
    probability integer not null default 10
        check (probability >= 0 and probability <= 100),
    expected_close date,
    closed_at timestamptz,
    notes text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, company_id)
        references crm_companies(owner_id, id)
        on delete set null (company_id),
    foreign key (owner_id, contact_id)
        references crm_contacts(owner_id, id)
        on delete set null (contact_id),
    check ((stage in ('won', 'lost')) = (closed_at is not null))
);

create index if not exists idx_crm_deals_owner_stage
    on crm_deals(owner_id, stage);
create index if not exists idx_crm_deals_owner_company
    on crm_deals(owner_id, company_id);
create index if not exists idx_crm_deals_owner_contact
    on crm_deals(owner_id, contact_id);

alter table crm_deals enable row level security;
alter table crm_deals force row level security;

revoke all on table crm_deals from public;
revoke all on table crm_deals from anon;
grant select, insert, update, delete on table crm_deals to authenticated;

drop policy if exists "crm_deals_owner_all" on crm_deals;
create policy "crm_deals_owner_all" on crm_deals
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
