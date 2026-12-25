-- FORGE CRM slice 3 (Muse lane, Jason Dec 25, 2026) -- activities / tasks.
--
-- Stacked on slice 1 (20261224230000) + slice 2 deals (20261225080000).
-- One timeline table replaces Atomic CRM's separate contactNotes/dealNotes
-- (and its separate tasks table): type is call/email/meeting/note/task.
-- Logged activities (call/email/meeting/note) carry occurred_at; a task
-- carries due_at instead, plus completed_at when done (null = open).
-- The DB checks enforce that pairing exactly, like deals.closed_at:
--   task     <=> due_at set, occurred_at null, completed_at optional
--   non-task <=> occurred_at set, due_at + completed_at null
-- so no writer can leave a half-task or a completed note behind.
--
-- Links to contact/company/deal are all nullable and an activity may be
-- unlinked entirely (a general note/task) -- flagged for cross-review.
-- Deleting a contact/company/deal keeps its activities with that link
-- cleared (ON DELETE SET NULL (column)), consistent with deals/contacts:
-- history survives losing the relationship record. Flagged likewise.
--
-- "Last contacted" is derived, never stored: latest call/email/meeting
-- occurred_at per contact/company (notes and tasks do not count as
-- contact). Domain layer owns that definition.
--
-- Ownership/RLS matches slices 1-2: owner_id text, composite (owner_id, id)
-- PK, composite FKs so an activity can never point at another workspace's
-- contact/company/deal, has_workspace_access(owner_id), forced RLS,
-- anon/public revoked.
--
-- FILE ONLY -- applying this to production needs Jason's separate word.

create table if not exists crm_activities (
    owner_id text not null,
    id text not null,
    type text not null default 'note'
        check (type in ('call', 'email', 'meeting', 'note', 'task')),
    subject text not null check (length(trim(subject)) > 0),
    body text,
    contact_id text,
    company_id text,
    deal_id text,
    occurred_at timestamptz,
    due_at timestamptz,
    completed_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, contact_id)
        references crm_contacts(owner_id, id)
        on delete set null (contact_id),
    foreign key (owner_id, company_id)
        references crm_companies(owner_id, id)
        on delete set null (company_id),
    foreign key (owner_id, deal_id)
        references crm_deals(owner_id, id)
        on delete set null (deal_id),
    check ((type = 'task') = (due_at is not null)),
    check ((type <> 'task') = (occurred_at is not null)),
    check (completed_at is null or type = 'task')
);

create index if not exists idx_crm_activities_owner_occurred
    on crm_activities(owner_id, occurred_at desc);
create index if not exists idx_crm_activities_owner_due
    on crm_activities(owner_id, due_at);
create index if not exists idx_crm_activities_owner_contact
    on crm_activities(owner_id, contact_id);
create index if not exists idx_crm_activities_owner_company
    on crm_activities(owner_id, company_id);
create index if not exists idx_crm_activities_owner_deal
    on crm_activities(owner_id, deal_id);

alter table crm_activities enable row level security;
alter table crm_activities force row level security;

revoke all on table crm_activities from public;
revoke all on table crm_activities from anon;
grant select, insert, update, delete on table crm_activities to authenticated;

drop policy if exists "crm_activities_owner_all" on crm_activities;
create policy "crm_activities_owner_all" on crm_activities
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
