-- FORGE Notifications slice 2 (Muse lane, Jason Dec 25, 2026) -- email.
--
-- Wires the email channel to the existing Resend sender behind the
-- FORGE_NOTIFICATIONS_EMAIL_ENABLED gate (default off: no production
-- behavior change until Jason flips it after this migration is
-- applied). Adds:
--   - notifications.dedupe_key + partial unique index, so a trigger
--     event delivered twice (Stripe webhook retry) creates exactly one
--     notification per subscriber -- enforced here, not just in code;
--   - notification_deliveries.attempts / provider_message_id, so the
--     bounded retry (max 3 attempts, domain constant) and the provider
--     receipt are recorded on the log row itself;
--   - notification_templates: one plain editable subject/body per
--     category; deleting a template reverts that category to the
--     built-in default. Same owner/RLS convention as slice 1:
--     composite (owner_id, id) PK, has_workspace_access policies,
--     forced RLS, anon/public revoked.
--
-- FILE ONLY -- applying this to production needs Jason's separate
-- word, same as slice 1 (20261225130000). Production untouched.

alter table notifications
    add column if not exists dedupe_key text;

create unique index if not exists uq_notifications_owner_dedupe_key
    on notifications(owner_id, dedupe_key)
    where dedupe_key is not null;

alter table notification_deliveries
    add column if not exists attempts integer not null default 0
        check (attempts >= 0);
alter table notification_deliveries
    add column if not exists provider_message_id text;

create table if not exists notification_templates (
    owner_id text not null,
    id text not null,
    category text not null
        check (category in ('rent_due', 'rent_paid', 'rent_late',
                            'tenant_invite', 'maintenance', 'deal_stage',
                            'task_due', 'payment_failed', 'system', 'other')),
    subject text not null check (length(trim(subject)) > 0),
    body text not null check (length(trim(body)) > 0),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    unique (owner_id, category)
);

create index if not exists idx_notification_templates_owner_category
    on notification_templates(owner_id, category);

alter table notification_templates enable row level security;
alter table notification_templates force row level security;

revoke all on table notification_templates from public;
revoke all on table notification_templates from anon;
grant select, insert, update, delete on table notification_templates to authenticated;

drop policy if exists "notification_templates_owner_all" on notification_templates;
create policy "notification_templates_owner_all" on notification_templates
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
