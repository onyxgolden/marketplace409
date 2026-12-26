-- FORGE Notifications slice 1 (Muse lane, Jason Dec 25, 2026) -- inbox.
--
-- First vertical workflow of the Notifications module (route
-- /forge/notifications): subscribers, an in-app inbox with read/unread,
-- per-category x channel preferences, and a delivery log. Design
-- reference: Novu (MIT) entity shape -- subscribers, notifications,
-- preferences, delivery status -- no code copied, FORGE-native tables.
-- The enterprise folder of that reference is out of scope entirely.
--
-- Slice 1 sends nothing outside the app: in-app delivery is real (the
-- inbox row itself), while email/sms/push exist only as delivery-log
-- rows (queued = log only, no provider connected; suppressed = the
-- subscriber's preference turned that channel off for that category).
-- Real providers are a later slice on Jason's word.
--
-- Ownership/RLS matches the CRM/scheduling convention: owner_id text,
-- composite (owner_id, id) primary key, has_workspace_access(owner_id)
-- for all authenticated access (owner + co-owner, e.g. Jason + Brandy),
-- force RLS, no public/anon access. Composite FKs mean a notification,
-- preference, or delivery can never point at another workspace's
-- subscriber/notification, even on a direct write.
--
-- Delete rules: deleting a subscriber keeps their notifications with
-- subscriber_id null (ON DELETE SET NULL (subscriber_id) -- column list
-- so owner_id is untouched) and removes their preferences (CASCADE);
-- the API states the kept count in plain words. Deleting a notification
-- removes its delivery log with it (CASCADE).
--
-- Preferences are overrides only: no row means enabled (default-on).
-- One row per (subscriber, category, channel) -- unique constraint.
-- subscriber user_id is a plain text link to an auth user, no FK: the
-- subscriber list can name tenants/vendors who have no FORGE login yet.
--
-- FILE ONLY -- applying this to production needs Jason's separate word.
-- Dev/preview only until then. Production untouched by this change.

create table if not exists notification_subscribers (
    owner_id text not null,
    id text not null,
    display_name text not null check (length(trim(display_name)) > 0),
    kind text not null default 'other'
        check (kind in ('owner', 'tenant', 'vendor', 'professional', 'other')),
    email text check (email is null or email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
    phone text,
    user_id text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id)
);

create table if not exists notifications (
    owner_id text not null,
    id text not null,
    subscriber_id text,
    category text not null default 'other'
        check (category in ('rent_due', 'rent_paid', 'rent_late',
                            'tenant_invite', 'maintenance', 'deal_stage',
                            'task_due', 'payment_failed', 'system', 'other')),
    title text not null check (length(trim(title)) > 0),
    body text,
    link_path text check (link_path is null or link_path ~ '^/'),
    read_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, subscriber_id)
        references notification_subscribers(owner_id, id)
        on delete set null (subscriber_id)
);

create table if not exists notification_preferences (
    owner_id text not null,
    id text not null,
    subscriber_id text not null,
    category text not null
        check (category in ('rent_due', 'rent_paid', 'rent_late',
                            'tenant_invite', 'maintenance', 'deal_stage',
                            'task_due', 'payment_failed', 'system', 'other')),
    channel text not null
        check (channel in ('in_app', 'email', 'sms', 'push')),
    enabled boolean not null default true,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    unique (owner_id, subscriber_id, category, channel),
    foreign key (owner_id, subscriber_id)
        references notification_subscribers(owner_id, id)
        on delete cascade
);

create table if not exists notification_deliveries (
    owner_id text not null,
    id text not null,
    notification_id text not null,
    channel text not null
        check (channel in ('in_app', 'email', 'sms', 'push')),
    status text not null default 'queued'
        check (status in ('queued', 'delivered', 'failed', 'suppressed')),
    detail text,
    attempted_at timestamptz,
    created_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, notification_id)
        references notifications(owner_id, id)
        on delete cascade
);

create index if not exists idx_notification_subscribers_owner_name
    on notification_subscribers(owner_id, lower(display_name));
create index if not exists idx_notifications_owner_created
    on notifications(owner_id, created_at desc);
create index if not exists idx_notifications_owner_subscriber_read
    on notifications(owner_id, subscriber_id, read_at);
create index if not exists idx_notification_preferences_owner_subscriber
    on notification_preferences(owner_id, subscriber_id);
create index if not exists idx_notification_deliveries_owner_created
    on notification_deliveries(owner_id, created_at desc);
create index if not exists idx_notification_deliveries_owner_notification
    on notification_deliveries(owner_id, notification_id);

alter table notification_subscribers enable row level security;
alter table notification_subscribers force row level security;
alter table notifications enable row level security;
alter table notifications force row level security;
alter table notification_preferences enable row level security;
alter table notification_preferences force row level security;
alter table notification_deliveries enable row level security;
alter table notification_deliveries force row level security;

-- Default privileges in this project grant broadly on new tables; take it
-- back explicitly so anon/public get nothing and authenticated gets only
-- CRUD (still bounded by the RLS policies below).
revoke all on table notification_subscribers from public;
revoke all on table notification_subscribers from anon;
grant select, insert, update, delete on table notification_subscribers to authenticated;
revoke all on table notifications from public;
revoke all on table notifications from anon;
grant select, insert, update, delete on table notifications to authenticated;
revoke all on table notification_preferences from public;
revoke all on table notification_preferences from anon;
grant select, insert, update, delete on table notification_preferences to authenticated;
revoke all on table notification_deliveries from public;
revoke all on table notification_deliveries from anon;
grant select, insert, update, delete on table notification_deliveries to authenticated;

drop policy if exists "notification_subscribers_owner_all" on notification_subscribers;
create policy "notification_subscribers_owner_all" on notification_subscribers
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "notifications_owner_all" on notifications;
create policy "notifications_owner_all" on notifications
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "notification_preferences_owner_all" on notification_preferences;
create policy "notification_preferences_owner_all" on notification_preferences
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "notification_deliveries_owner_all" on notification_deliveries;
create policy "notification_deliveries_owner_all" on notification_deliveries
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
