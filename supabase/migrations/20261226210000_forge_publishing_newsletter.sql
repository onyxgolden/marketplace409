-- FORGE Publishing slice 4 (Muse lane, Jason Dec 26, 2026) --
-- newsletter email: send a published post to free/comped members via
-- the EXISTING Resend provider + per-owner rental_email_settings
-- identity (Novu slice 2 pattern, #899). Design reference: Ghost
-- (MIT) newsletter shape only -- no code copied, no Mailgun, no new
-- provider/credential/spend.
--
-- Gates: FORGE_PUBLISHING_EMAIL_ENABLED must be exactly "true" or
-- dispatch refuses with zero provider calls (deliveries stay queued).
-- First send is Jason's word, after this migration is applied AND the
-- gate is flipped AND a real CAN-SPAM physical address is saved on
-- the template (dispatch refuses without one). Paid tiers/Stripe are
-- slice 5 (money lane); paid-visibility posts cannot be emailed.
--
-- Sender reputation (scope decision 5, recommendation only, NOT
-- configured here): before the first real send, move newsletter mail
-- to a separate sending subdomain/identity (e.g. news.<domain>) so
-- newsletter complaints cannot hurt tenant-email deliverability.
--
-- Surfaces:
--   * publishing_newsletter_templates / _sends / _deliveries --
--     forced RLS, has_workspace_access(owner_id), anon/public revoked.
--   * publishing_newsletter_unsubscribe(token_hash) -- security
--     definer, EXECUTE for service_role ONLY. The public route hashes
--     the emailed token and calls this; it stamps unsubscribed_at
--     once (idempotent) and returns the same result whether the token
--     matched or not (no existence oracle).
-- Send-time suppression is enforced in the dispatcher (member row
-- re-read at dispatch); the log records suppressed rows for members
-- excluded at queue time and at send time alike. Retry is bounded at
-- 3 attempts in the dispatcher and by the attempts check here.
--
-- FILE ONLY -- applying to production needs Jason's separate word.

create table if not exists publishing_newsletter_templates (
    owner_id text not null,
    id text not null,
    name text not null check (length(trim(name)) > 0),
    subject text not null check (length(trim(subject)) > 0),
    body text not null check (length(trim(body)) > 0),
    physical_address text,
    is_default boolean not null default false,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id)
);

-- At most one saved default template per workspace; deleting it (or
-- having none) falls back to the built-in default in code.
create unique index if not exists idx_publishing_newsletter_templates_one_default
    on publishing_newsletter_templates(owner_id)
    where is_default;

create table if not exists publishing_newsletter_sends (
    owner_id text not null,
    id text not null,
    post_id text,
    post_title text not null,
    post_slug text not null,
    template_id text,
    subject_template text not null,
    body_template text not null,
    physical_address text,
    status text not null default 'queued'
        check (status in ('queued', 'sending', 'completed')),
    detail text,
    dispatched_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, post_id)
        references publishing_posts(owner_id, id)
        on delete set null (post_id),
    foreign key (owner_id, template_id)
        references publishing_newsletter_templates(owner_id, id)
        on delete set null (template_id)
);

create table if not exists publishing_newsletter_deliveries (
    owner_id text not null,
    id text not null,
    send_id text not null,
    member_id text,
    email text not null
        check (email = lower(btrim(email)))
        check (email ~ '^[^@\s]+@[^@\s]+$'),
    status text not null default 'queued'
        check (status in ('queued', 'delivered', 'failed', 'suppressed')),
    attempts integer not null default 0
        check (attempts >= 0 and attempts <= 3),
    provider_message_id text,
    detail text,
    unsubscribe_token text,
    unsubscribe_token_hash text,
    queued_at timestamptz not null default now(),
    sent_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, send_id)
        references publishing_newsletter_sends(owner_id, id)
        on delete cascade,
    foreign key (owner_id, member_id)
        references publishing_members(owner_id, id)
        on delete set null (member_id),
    check (status <> 'delivered' or provider_message_id is not null),
    check ((unsubscribe_token is null) = (unsubscribe_token_hash is null))
);

-- One delivery row per member per send; one row per unsubscribe token.
create unique index if not exists idx_publishing_newsletter_deliveries_send_member_unique
    on publishing_newsletter_deliveries(owner_id, send_id, member_id)
    where member_id is not null;
create unique index if not exists idx_publishing_newsletter_deliveries_token_hash_unique
    on publishing_newsletter_deliveries(unsubscribe_token_hash)
    where unsubscribe_token_hash is not null;
create index if not exists idx_publishing_newsletter_deliveries_owner_status
    on publishing_newsletter_deliveries(owner_id, status, queued_at desc);
create index if not exists idx_publishing_newsletter_sends_owner_created
    on publishing_newsletter_sends(owner_id, created_at desc);

alter table publishing_newsletter_templates enable row level security;
alter table publishing_newsletter_templates force row level security;
alter table publishing_newsletter_sends enable row level security;
alter table publishing_newsletter_sends force row level security;
alter table publishing_newsletter_deliveries enable row level security;
alter table publishing_newsletter_deliveries force row level security;

revoke all on table publishing_newsletter_templates from public;
revoke all on table publishing_newsletter_templates from anon;
grant select, insert, update, delete
    on table publishing_newsletter_templates to authenticated;
revoke all on table publishing_newsletter_sends from public;
revoke all on table publishing_newsletter_sends from anon;
grant select, insert, update, delete
    on table publishing_newsletter_sends to authenticated;
revoke all on table publishing_newsletter_deliveries from public;
revoke all on table publishing_newsletter_deliveries from anon;
grant select, insert, update, delete
    on table publishing_newsletter_deliveries to authenticated;

drop policy if exists "publishing_newsletter_templates_owner_all"
    on publishing_newsletter_templates;
create policy "publishing_newsletter_templates_owner_all"
    on publishing_newsletter_templates
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "publishing_newsletter_sends_owner_all"
    on publishing_newsletter_sends;
create policy "publishing_newsletter_sends_owner_all"
    on publishing_newsletter_sends
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "publishing_newsletter_deliveries_owner_all"
    on publishing_newsletter_deliveries;
create policy "publishing_newsletter_deliveries_owner_all"
    on publishing_newsletter_deliveries
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

-- ---------------------------------------------------------------------------
-- Unsubscribe: token-hash lookup, stamp once, same answer either way.
-- ---------------------------------------------------------------------------

create or replace function public.publishing_newsletter_unsubscribe(
    p_token_hash text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
    v_owner_id text;
    v_member_id text;
begin
    if p_token_hash is null or length(trim(p_token_hash)) = 0 then
        return true;
    end if;
    select owner_id, member_id into v_owner_id, v_member_id
    from publishing_newsletter_deliveries
    where unsubscribe_token_hash = p_token_hash
    limit 1;
    if v_member_id is not null then
        update publishing_members
        set unsubscribed_at = coalesce(unsubscribed_at, now()),
            updated_at = now()
        where owner_id = v_owner_id and id = v_member_id;
    end if;
    -- Same result for matched, already-unsubscribed, and unknown
    -- tokens: no oracle for probing which tokens/emails exist.
    return true;
end;
$$;

revoke all on function public.publishing_newsletter_unsubscribe(text) from public;
revoke all on function public.publishing_newsletter_unsubscribe(text) from anon;
revoke all on function public.publishing_newsletter_unsubscribe(text) from authenticated;
grant execute on function public.publishing_newsletter_unsubscribe(text) to service_role;
