-- FORGE Notifications fix-forward (#971 post-merge re-review, Dec 28,
-- 2026) -- handoff identity tombstone + quarantine wording.
-- FORGE_NOTIFICATIONS_EMAIL_ENABLED stays OFF; nothing sends.
--
-- P1-A, cascade erase/recreate reset the handed-off identity:
-- 20261228251000 revoked authenticated child UPDATE/DELETE but left
-- notification deletion cascading its delivery log, and the child
-- INSERT grant/policy accepts a clean zero-attempt queued plan. A
-- workspace session could delete the parent of an unknown/terminal
-- email, recreate the same delivery id as a clean queued plan, and
-- the retry route would claim/dispatch it -- the durable
-- unknown/terminal state reset with no provider evidence.
--   * notification_delivery_tombstones is a server-controlled,
--     immutable identity record written the moment a delivery is
--     handed off (trigger on the handoff stamp, plus a backfill of
--     already-stamped/terminal rows). Authenticated/anon have no
--     access at all; service_role may read/insert but never update
--     or delete a tombstone.
--   * Destructive removal is rejected: a stamped/unknown/not_sent
--     delivery cannot be deleted directly or by parent cascade, for
--     any actor, and its identity columns / handoff stamp cannot be
--     rewritten or cleared. The safe inbox path is hide
--     (notifications.hidden_at), which preserves the log.
--   * Reuse is rejected: inserting a delivery whose (owner_id, id)
--     is tombstoned fails for authenticated and service alike, and
--     the claim RPC refuses a tombstoned row even if a live queued
--     row somehow exists under that id. Never-handed-off plans keep
--     ordinary delete/cascade/recreate behavior.
--   * Claim returns boundary_version 3; the dispatcher fails closed
--     until this file is applied, so no dispatch runs in a window
--     where the tombstone guard does not exist yet.
--
-- P1-B, replacement advice was unsafe after a successful final
-- confirm: a worker held after confirm but before the provider call
-- can still complete the original invocation after its lease
-- expires and a person resolves not_sent (provider had seen nothing
-- yet). "Create a new notification" advice could therefore produce
-- a duplicate with a distinct key, and 'confirmed not sent' could
-- become false with no way to record the late outcome. Resolution
-- detail is now explicit unresolved/quarantine wording with no
-- resend/replacement advice, in the RPC and the application layer.
-- No bounded safe replacement protocol exists yet, so none is
-- offered; sending stays gated off.
--
-- FILE ONLY -- applying this to production needs Jason's separate
-- word, after 20261228251000. Production untouched by this change.

-- Safe hide path: hiding removes a notification from the inbox
-- without destroying its delivery log/identity.
alter table notifications
    add column if not exists hidden_at timestamptz;

-- Immutable handoff identity. No FK to notifications/deliveries on
-- purpose: the tombstone must survive even if the live rows are
-- somehow removed outside these guards.
create table if not exists notification_delivery_tombstones (
    owner_id text not null,
    delivery_id text not null,
    notification_id text not null,
    channel text not null
        check (channel in ('in_app', 'email', 'sms', 'push')),
    provider_handoff_at timestamptz,
    tombstoned_at timestamptz not null default now(),
    primary key (owner_id, delivery_id)
);

alter table notification_delivery_tombstones enable row level security;
alter table notification_delivery_tombstones force row level security;

revoke all on table notification_delivery_tombstones from public;
revoke all on table notification_delivery_tombstones from anon;
revoke all on table notification_delivery_tombstones from authenticated;
-- Read/insert only, even for the server: a tombstone can never be
-- updated or deleted through the API roles.
grant select, insert
    on table notification_delivery_tombstones to service_role;

drop policy if exists "notification_delivery_tombstones_service_select"
    on notification_delivery_tombstones;
create policy "notification_delivery_tombstones_service_select"
    on notification_delivery_tombstones
    for select to service_role
    using (true);
drop policy if exists "notification_delivery_tombstones_service_insert"
    on notification_delivery_tombstones;
create policy "notification_delivery_tombstones_service_insert"
    on notification_delivery_tombstones
    for insert to service_role
    with check (true);

-- Backfill: every already handed-off / unknown / terminal delivery
-- gets its tombstone now.
insert into notification_delivery_tombstones
    (owner_id, delivery_id, notification_id, channel, provider_handoff_at)
select owner_id, id, notification_id, channel, provider_handoff_at
from notification_deliveries
where provider_handoff_at is not null
   or status in ('unknown', 'not_sent')
on conflict (owner_id, delivery_id) do nothing;

-- Delivery identity guard. Security definer + row_security off so
-- the tombstone check/write works for authenticated plan inserts
-- and cascade deletes, which have no tombstone-table access.
create or replace function public.guard_notification_delivery_identity()
returns trigger
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
begin
    if tg_op = 'INSERT' then
        if exists (
            select 1 from notification_delivery_tombstones
            where owner_id = new.owner_id and delivery_id = new.id
        ) then
            raise exception 'notification delivery % is quarantined (tombstoned handoff identity) and cannot be recreated', new.id;
        end if;
        if new.provider_handoff_at is not null
            or new.status in ('unknown', 'not_sent') then
            insert into notification_delivery_tombstones
                (owner_id, delivery_id, notification_id, channel,
                 provider_handoff_at)
            values (new.owner_id, new.id, new.notification_id,
                    new.channel, new.provider_handoff_at)
            on conflict (owner_id, delivery_id) do nothing;
        end if;
        return new;
    elsif tg_op = 'UPDATE' then
        -- Identity is immutable once a row exists; the handoff stamp
        -- is immutable once set (it can be set exactly once, by the
        -- handoff transition, which writes the tombstone below).
        if new.owner_id is distinct from old.owner_id
            or new.id is distinct from old.id
            or new.notification_id is distinct from old.notification_id
            or new.channel is distinct from old.channel then
            raise exception 'notification delivery identity cannot be changed';
        end if;
        if old.provider_handoff_at is not null
            and (new.provider_handoff_at is distinct from old.provider_handoff_at
                 or new.provider_handoff_token is distinct from old.provider_handoff_token) then
            raise exception 'notification delivery % handoff stamp is quarantined and cannot be changed or cleared', old.id;
        end if;
        if (old.provider_handoff_at is null
                and new.provider_handoff_at is not null)
            or (old.status not in ('unknown', 'not_sent')
                and new.status in ('unknown', 'not_sent')) then
            insert into notification_delivery_tombstones
                (owner_id, delivery_id, notification_id, channel,
                 provider_handoff_at)
            values (new.owner_id, new.id, new.notification_id,
                    new.channel, new.provider_handoff_at)
            on conflict (owner_id, delivery_id) do nothing;
        end if;
        return new;
    elsif tg_op = 'DELETE' then
        if old.provider_handoff_at is not null
            or old.status in ('unknown', 'not_sent') then
            raise exception 'notification delivery % was handed to the provider and is quarantined; it cannot be deleted -- hide the notification instead', old.id;
        end if;
        return old;
    end if;
    return null;
end;
$$;

drop trigger if exists guard_notification_delivery_identity
    on notification_deliveries;
create trigger guard_notification_delivery_identity
    before insert or update or delete on notification_deliveries
    for each row execute function public.guard_notification_delivery_identity();

-- Parent guard: deleting a notification with a handed-off delivery
-- is refused before the cascade can erase the log. Never-handed-off
-- notifications delete (and cascade) as before.
create or replace function public.guard_notification_delete()
returns trigger
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
begin
    if exists (
        select 1 from notification_deliveries
        where owner_id = old.owner_id
          and notification_id = old.id
          and (provider_handoff_at is not null
               or status in ('unknown', 'not_sent'))
    ) then
        raise exception 'notification % has a delivery that was handed to the provider and is quarantined; it cannot be deleted -- hide it instead', old.id;
    end if;
    return old;
end;
$$;

drop trigger if exists guard_notification_delete on notifications;
create trigger guard_notification_delete
    before delete on notifications
    for each row execute function public.guard_notification_delete();

-- Atomic delivery claim, server-only. Same contract as
-- 20261228251000 plus: a tombstoned identity is never claimable
-- (even under a recreated live queued row), and boundary_version 3
-- lets the dispatcher fail closed until this migration is applied.
create or replace function public.claim_notification_email_delivery(
    p_owner_id text,
    p_delivery_id text,
    p_claim_token text,
    p_ttl_seconds integer default 600
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    v_row notification_deliveries%rowtype;
    v_reason text;
    v_tombstoned boolean;
begin
    if coalesce(trim(p_owner_id), '') = ''
        or coalesce(trim(p_delivery_id), '') = ''
        or coalesce(trim(p_claim_token), '') = '' then
        raise exception 'claim_notification_email_delivery requires owner, delivery, and claim token';
    end if;
    if auth.uid() is not null and not has_workspace_access(p_owner_id) then
        raise exception 'no workspace access for notification delivery claim';
    end if;

    select exists (
        select 1 from notification_delivery_tombstones
        where owner_id = p_owner_id and delivery_id = p_delivery_id
    ) into v_tombstoned;

    update notification_deliveries
    set claim_token = p_claim_token,
        claim_expires_at = clock_timestamp()
            + make_interval(secs => least(greatest(coalesce(p_ttl_seconds, 600), 60), 3600))
    where owner_id = p_owner_id
      and id = p_delivery_id
      and channel = 'email'
      and status in ('queued', 'failed')
      and provider_handoff_at is null
      and not v_tombstoned
      and attempts < 3
      and (claim_expires_at is null or claim_expires_at <= clock_timestamp())
    returning * into v_row;

    if v_row.id is not null then
        return jsonb_build_object(
            'claimed', true,
            'reason', null,
            'boundary_version', 3,
            'delivery', to_jsonb(v_row)
        );
    end if;

    select * into v_row
    from notification_deliveries
    where owner_id = p_owner_id and id = p_delivery_id;
    if v_row.id is null then
        v_reason := 'not_found';
    elsif v_row.channel <> 'email' then
        v_reason := 'not_email';
    elsif v_row.status = 'delivered' then
        v_reason := 'already_delivered';
    elsif v_row.status = 'suppressed' then
        v_reason := 'suppressed';
    elsif v_row.status = 'not_sent'
        or (v_row.status = 'failed' and v_row.provider_handoff_at is not null) then
        -- Terminal/quarantined: lease expiry never proved the
        -- handed-off worker could not resume.
        v_reason := 'not_sent_terminal';
    elsif v_row.status = 'unknown'
        and (v_row.claim_expires_at is null
             or v_row.claim_expires_at <= clock_timestamp()) then
        v_reason := 'outcome_unknown';
    elsif v_tombstoned and v_row.status in ('queued', 'failed') then
        -- A tombstoned identity can never be attempted again under
        -- any row (e.g. a recreated queued plan under an erased id).
        v_reason := 'not_sent_terminal';
    elsif v_row.attempts >= 3 then
        v_reason := 'capped';
    else
        v_reason := 'claim_held';
    end if;
    return jsonb_build_object(
        'claimed', false,
        'reason', v_reason,
        'boundary_version', 3,
        'delivery', case when v_row.id is null then null else to_jsonb(v_row) end
    );
end;
$$;

revoke all on function public.claim_notification_email_delivery(text, text, text, integer) from public;
revoke all on function public.claim_notification_email_delivery(text, text, text, integer) from anon;
revoke all on function public.claim_notification_email_delivery(text, text, text, integer) from authenticated;
grant execute on function public.claim_notification_email_delivery(text, text, text, integer) to service_role;

-- Manual resolution, same contract as 20261228251000 except the
-- not_sent detail is unresolved/quarantine wording with no
-- replacement advice (#971 P1-B): the provider having no record at
-- check time does not prove the held original invocation cannot
-- still complete, so this must not establish no-send or a safe
-- resend/replacement path.
create or replace function public.resolve_notification_email_outcome_unknown(
    p_owner_id text,
    p_delivery_id text,
    p_resolution text,
    p_provider_message_id text,
    p_evidence text
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    v_row notification_deliveries%rowtype;
    v_reason text;
begin
    if coalesce(trim(p_owner_id), '') = ''
        or coalesce(trim(p_delivery_id), '') = ''
        or p_resolution not in ('delivered', 'not_sent')
        or coalesce(trim(p_evidence), '') = '' then
        raise exception 'resolve_notification_email_outcome_unknown requires owner, delivery, resolution delivered/not_sent, and provider evidence';
    end if;
    if auth.uid() is not null and not has_workspace_access(p_owner_id) then
        raise exception 'no workspace access for notification email resolution';
    end if;

    update notification_deliveries
    set status = case when p_resolution = 'delivered'
            then 'delivered' else 'not_sent' end,
        detail = case when p_resolution = 'delivered'
            then 'Confirmed with the email provider after an unconfirmed handoff: this email was delivered. Nothing was sent again. Provider evidence is recorded on this delivery.'
            else 'Quarantined after an unconfirmed handoff: the provider had no record when checked, but the original send is unresolved and may still complete, so this is not proof it was not sent. Do not resend it and do not create a replacement -- that could send a duplicate. It will not be sent again automatically. Provider evidence is recorded on this delivery.'
        end,
        provider_message_id = case when p_resolution = 'delivered'
            then coalesce(p_provider_message_id, provider_message_id)
            else provider_message_id end,
        resolution_evidence = trim(p_evidence),
        resolved_at = clock_timestamp(),
        resolved_by = coalesce(auth.uid()::text, 'service_role'),
        claim_token = null,
        claim_expires_at = null
    where owner_id = p_owner_id
      and id = p_delivery_id
      and channel = 'email'
      and status = 'unknown'
      and (claim_expires_at is null or claim_expires_at <= clock_timestamp())
    returning * into v_row;

    if v_row.id is not null then
        return jsonb_build_object(
            'resolved', true,
            'reason', null,
            'delivery', to_jsonb(v_row)
        );
    end if;

    select * into v_row
    from notification_deliveries
    where owner_id = p_owner_id and id = p_delivery_id;
    if v_row.id is null then
        v_reason := 'not_found';
    elsif v_row.status <> 'unknown' then
        v_reason := 'not_unknown';
    else
        v_reason := 'claim_held';
    end if;
    return jsonb_build_object(
        'resolved', false,
        'reason', v_reason,
        'delivery', case when v_row.id is null then null else to_jsonb(v_row) end
    );
end;
$$;

revoke all on function public.resolve_notification_email_outcome_unknown(text, text, text, text, text) from public;
revoke all on function public.resolve_notification_email_outcome_unknown(text, text, text, text, text) from anon;
revoke all on function public.resolve_notification_email_outcome_unknown(text, text, text, text, text) from authenticated;
grant execute on function public.resolve_notification_email_outcome_unknown(text, text, text, text, text) to service_role;

-- Durable fenced handoff, server-only. Same contract as
-- 20261228251000 plus: a tombstoned identity can never begin a
-- (second) handoff, even under a recreated live row.
create or replace function public.begin_notification_email_handoff(
    p_owner_id text,
    p_delivery_id text,
    p_claim_token text,
    p_ttl_seconds integer default 600
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    v_row notification_deliveries%rowtype;
    v_reason text;
    v_tombstoned boolean;
begin
    if coalesce(trim(p_owner_id), '') = ''
        or coalesce(trim(p_delivery_id), '') = ''
        or coalesce(trim(p_claim_token), '') = '' then
        raise exception 'begin_notification_email_handoff requires owner, delivery, and claim token';
    end if;
    if auth.uid() is not null and not has_workspace_access(p_owner_id) then
        raise exception 'no workspace access for notification email handoff';
    end if;

    select exists (
        select 1 from notification_delivery_tombstones
        where owner_id = p_owner_id and delivery_id = p_delivery_id
    ) into v_tombstoned;

    update notification_deliveries
    set status = 'unknown',
        attempts = attempts + 1,
        attempted_at = clock_timestamp(),
        provider_handoff_at = clock_timestamp(),
        provider_handoff_token = p_claim_token,
        claim_expires_at = clock_timestamp()
            + make_interval(secs => least(greatest(coalesce(p_ttl_seconds, 600), 60), 3600)),
        detail = 'Handed to the email provider; the outcome is not confirmed yet. '
            || 'This email will not be sent again automatically -- check with the provider before resolving it.'
    where owner_id = p_owner_id
      and id = p_delivery_id
      and channel = 'email'
      and status in ('queued', 'failed')
      and provider_handoff_at is null
      and not v_tombstoned
      and attempts < 3
      and claim_token = p_claim_token
      and claim_expires_at > clock_timestamp()
      and provider_handoff_token is distinct from p_claim_token
    returning * into v_row;

    if v_row.id is not null then
        return jsonb_build_object(
            'begun', true,
            'reason', null,
            'delivery', to_jsonb(v_row)
        );
    end if;

    select * into v_row
    from notification_deliveries
    where owner_id = p_owner_id and id = p_delivery_id;
    if v_row.id is null then
        v_reason := 'not_found';
    elsif v_row.status = 'not_sent'
        or (v_row.status = 'failed' and v_row.provider_handoff_at is not null)
        or (v_tombstoned and v_row.status in ('queued', 'failed')) then
        v_reason := 'not_sent_terminal';
    elsif v_row.status = 'unknown' then
        v_reason := 'outcome_unknown';
    elsif v_row.status = 'delivered' then
        v_reason := 'already_delivered';
    elsif v_row.status = 'suppressed' then
        v_reason := 'suppressed';
    elsif v_row.attempts >= 3 then
        v_reason := 'capped';
    else
        v_reason := 'claim_lost';
    end if;
    return jsonb_build_object(
        'begun', false,
        'reason', v_reason,
        'delivery', case when v_row.id is null then null else to_jsonb(v_row) end
    );
end;
$$;

revoke all on function public.begin_notification_email_handoff(text, text, text, integer) from public;
revoke all on function public.begin_notification_email_handoff(text, text, text, integer) from anon;
revoke all on function public.begin_notification_email_handoff(text, text, text, integer) from authenticated;
grant execute on function public.begin_notification_email_handoff(text, text, text, integer) to service_role;
