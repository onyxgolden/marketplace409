-- FORGE Notifications fix-forward (#966 post-merge re-review, Dec 28,
-- 2026) -- unknown trust boundary + terminal not_sent quarantine.
-- FORGE_NOTIFICATIONS_EMAIL_ENABLED stays OFF; nothing sends.
--
-- P1a, authenticated direct UPDATE bypassed 'unknown': slice 1
-- (20261225130000) granted authenticated SELECT/INSERT/UPDATE/DELETE
-- on notification_deliveries with a workspace-scoped owner_all
-- policy, and 20261228242000 never revoked it. A workspace session
-- could rewrite its own unknown delivery to 'failed', clear the
-- claim, and retry -- resending an email the provider may already
-- have accepted -- or fabricate a 'delivered' outcome. The state
-- machine now lives at the database trust boundary:
--   * authenticated keeps owner READ (explicit safe columns only --
--     claim/handoff tokens are secrets a workspace session can no
--     longer read) and authorized PLAN CREATION (insert policy
--     accepts only honest plan shapes: in-app delivered/suppressed,
--     email/sms/push queued/suppressed, zero attempts, no claim, no
--     handoff stamp, no provider message id, no resolution fields).
--     UPDATE and DELETE are revoked; deleting a notification still
--     cascades its delivery log.
--   * Every transition is server-only: claim, handoff, confirm,
--     outcome, and resolve RPCs are executable by service_role only
--     (create/retry routes dispatch through the server client after
--     their authenticated authorization check). A workspace session
--     cannot drive any transition, directly or by RPC.
--   * record_notification_email_outcome(...) validates the
--     transition itself, fenced by the claim token: pre-handoff only
--     suppressed / counted-failed / same-status release; post-handoff
--     'unknown' only delivered or still-unknown with the attempt
--     count already recorded at handoff. 'failed' can never be
--     recorded after a handoff, attempts cannot be rewritten, and
--     'delivered' cannot be fabricated before a handoff.
--   * claim returns boundary_version 2; the dispatcher refuses to
--     hand off (provider never called) until this file is applied,
--     so there is no window where a handoff persists but the
--     validated outcome/confirm RPCs do not exist yet.
--
-- P1b, lease expiry is not quiescence: a worker held after the
-- durable handoff but before the provider call could resume after
-- its renewed lease expired, after a person resolved 'not_sent'
-- (provider had seen nothing yet) and a new attempt was allowed --
-- both could invoke the provider. There is no proof the old
-- invocation cannot resume and no indefinite provider dedupe proof,
-- so manual 'not_sent' is now TERMINAL/quarantined: status
-- 'not_sent', never claimable again on this row (a still-needed
-- email is a new notification, a separately authorized attempt).
-- Legacy 'failed' rows carrying a handoff stamp (the shape the old
-- resolve produced) are quarantined the same way. The dispatcher
-- also re-confirms handoff ownership (confirm RPC: still unknown,
-- same token, lease still unexpired) immediately before invoking
-- the provider, so a worker resuming after expiry/resolution does
-- not call the provider at all; the check-then-call race that
-- remains can at most complete the original single invocation,
-- never a second claimable attempt.
--
-- Resolution is a controlled, audited act: resolve is service_role
-- only and requires non-empty provider evidence, stored with
-- resolved_at/resolved_by on the row.
--
-- FILE ONLY -- applying this to production needs Jason's separate
-- word, after 20261225130000 / 20261225140000 / 20261228110000 /
-- 20261228211000 / 20261228242000. Production untouched by this
-- change. Sending stays behind FORGE_NOTIFICATIONS_EMAIL_ENABLED
-- (default off) in the application layer.

-- Terminal confirmed-not-sent state + audited resolution fields.
alter table notification_deliveries
    drop constraint if exists notification_deliveries_status_check;
alter table notification_deliveries
    add constraint notification_deliveries_status_check
    check (status in ('queued', 'delivered', 'failed', 'suppressed',
                       'unknown', 'not_sent'));

alter table notification_deliveries
    add column if not exists resolution_evidence text;
alter table notification_deliveries
    add column if not exists resolved_at timestamptz;
alter table notification_deliveries
    add column if not exists resolved_by text;

-- not_sent means a counted handoff was resolved with evidence; the
-- audit fields exist only on a resolved (delivered/not_sent) row.
alter table notification_deliveries
    drop constraint if exists notification_deliveries_resolution_shape;
alter table notification_deliveries
    add constraint notification_deliveries_resolution_shape
    check (
        (status <> 'not_sent'
            or (attempts >= 1 and provider_handoff_at is not null
                and provider_handoff_token is not null))
        and ((resolved_at is null) = (resolution_evidence is null))
        and ((resolved_at is null) = (resolved_by is null))
        and (resolved_at is null or status in ('delivered', 'not_sent'))
        and (resolution_evidence is null
             or length(trim(resolution_evidence)) > 0)
    );

-- Trust boundary: authenticated read (safe columns) + plan insert
-- only. No update, no delete, no token columns.
revoke all on table notification_deliveries from public;
revoke all on table notification_deliveries from anon;
revoke all on table notification_deliveries from authenticated;
grant select (
    owner_id, id, notification_id, channel, status, detail,
    attempted_at, created_at, attempts, provider_message_id,
    claim_expires_at, provider_handoff_at,
    resolution_evidence, resolved_at, resolved_by
) on table notification_deliveries to authenticated;
grant insert (
    owner_id, id, notification_id, channel, status, detail,
    attempted_at, created_at
) on table notification_deliveries to authenticated;
grant select, insert, update, delete
    on table notification_deliveries to service_role;

drop policy if exists "notification_deliveries_owner_all"
    on notification_deliveries;
drop policy if exists "notification_deliveries_owner_select"
    on notification_deliveries;
create policy "notification_deliveries_owner_select"
    on notification_deliveries
    for select to authenticated
    using (has_workspace_access(owner_id));
drop policy if exists "notification_deliveries_owner_plan_insert"
    on notification_deliveries;
create policy "notification_deliveries_owner_plan_insert"
    on notification_deliveries
    for insert to authenticated
    with check (
        has_workspace_access(owner_id)
        and attempts = 0
        and provider_message_id is null
        and claim_token is null
        and claim_expires_at is null
        and provider_handoff_at is null
        and provider_handoff_token is null
        and resolved_at is null
        and resolution_evidence is null
        and resolved_by is null
        and (
            (channel = 'in_app' and status in ('delivered', 'suppressed'))
            or (channel in ('email', 'sms', 'push')
                and status in ('queued', 'suppressed')
                and attempted_at is null)
        )
    );
drop policy if exists "notification_deliveries_service_all"
    on notification_deliveries;
create policy "notification_deliveries_service_all"
    on notification_deliveries
    for all to service_role
    using (true)
    with check (true);

-- Atomic delivery claim, server-only. Same contract as
-- 20261228242000 plus: 'not_sent' (and legacy failed-with-handoff)
-- rows are terminal/quarantined and never claimable; a claimable
-- row must carry no handoff stamp; boundary_version lets the
-- dispatcher fail closed until this migration is applied.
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
begin
    if coalesce(trim(p_owner_id), '') = ''
        or coalesce(trim(p_delivery_id), '') = ''
        or coalesce(trim(p_claim_token), '') = '' then
        raise exception 'claim_notification_email_delivery requires owner, delivery, and claim token';
    end if;
    if auth.uid() is not null and not has_workspace_access(p_owner_id) then
        raise exception 'no workspace access for notification delivery claim';
    end if;

    update notification_deliveries
    set claim_token = p_claim_token,
        claim_expires_at = clock_timestamp()
            + make_interval(secs => least(greatest(coalesce(p_ttl_seconds, 600), 60), 3600))
    where owner_id = p_owner_id
      and id = p_delivery_id
      and channel = 'email'
      and status in ('queued', 'failed')
      and provider_handoff_at is null
      and attempts < 3
      and (claim_expires_at is null or claim_expires_at <= clock_timestamp())
    returning * into v_row;

    if v_row.id is not null then
        return jsonb_build_object(
            'claimed', true,
            'reason', null,
            'boundary_version', 2,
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
        -- handed-off worker could not resume, so this row can never
        -- be attempted again.
        v_reason := 'not_sent_terminal';
    elsif v_row.status = 'unknown'
        and (v_row.claim_expires_at is null
             or v_row.claim_expires_at <= clock_timestamp()) then
        v_reason := 'outcome_unknown';
    elsif v_row.attempts >= 3 then
        v_reason := 'capped';
    else
        v_reason := 'claim_held';
    end if;
    return jsonb_build_object(
        'claimed', false,
        'reason', v_reason,
        'boundary_version', 2,
        'delivery', case when v_row.id is null then null else to_jsonb(v_row) end
    );
end;
$$;

revoke all on function public.claim_notification_email_delivery(text, text, text, integer) from public;
revoke all on function public.claim_notification_email_delivery(text, text, text, integer) from anon;
revoke all on function public.claim_notification_email_delivery(text, text, text, integer) from authenticated;
grant execute on function public.claim_notification_email_delivery(text, text, text, integer) to service_role;

-- Durable fenced handoff, server-only; same contract as
-- 20261228242000 plus the not_sent_terminal reason.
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
begin
    if coalesce(trim(p_owner_id), '') = ''
        or coalesce(trim(p_delivery_id), '') = ''
        or coalesce(trim(p_claim_token), '') = '' then
        raise exception 'begin_notification_email_handoff requires owner, delivery, and claim token';
    end if;
    if auth.uid() is not null and not has_workspace_access(p_owner_id) then
        raise exception 'no workspace access for notification email handoff';
    end if;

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
        or (v_row.status = 'failed' and v_row.provider_handoff_at is not null) then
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

-- Pre-call ownership re-confirmation, immediately before the
-- provider invocation: the row must still be 'unknown' under this
-- exact handoff/claim token with an unexpired lease. A worker held
-- past expiry (or past a manual resolution) resumes to a refusal
-- and must not call the provider.
create or replace function public.confirm_notification_email_handoff(
    p_owner_id text,
    p_delivery_id text,
    p_claim_token text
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
        or coalesce(trim(p_claim_token), '') = '' then
        raise exception 'confirm_notification_email_handoff requires owner, delivery, and claim token';
    end if;
    if auth.uid() is not null and not has_workspace_access(p_owner_id) then
        raise exception 'no workspace access for notification email handoff confirmation';
    end if;

    -- Conditional no-op update: takes the row lock so the check is
    -- atomic against a concurrent resolution at this instant.
    update notification_deliveries
    set claim_expires_at = claim_expires_at
    where owner_id = p_owner_id
      and id = p_delivery_id
      and channel = 'email'
      and status = 'unknown'
      and claim_token = p_claim_token
      and provider_handoff_token = p_claim_token
      and claim_expires_at > clock_timestamp()
    returning * into v_row;

    if v_row.id is not null then
        return jsonb_build_object(
            'confirmed', true,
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
        or (v_row.status = 'failed' and v_row.provider_handoff_at is not null) then
        v_reason := 'not_sent_terminal';
    elsif v_row.status = 'unknown'
        and v_row.claim_token is distinct from p_claim_token then
        v_reason := 'outcome_unknown';
    else
        -- Lease expired under this token, resolved, or never handed
        -- off: this invocation no longer owns the send.
        v_reason := 'claim_lost';
    end if;
    return jsonb_build_object(
        'confirmed', false,
        'reason', v_reason,
        'delivery', case when v_row.id is null then null else to_jsonb(v_row) end
    );
end;
$$;

revoke all on function public.confirm_notification_email_handoff(text, text, text) from public;
revoke all on function public.confirm_notification_email_handoff(text, text, text) from anon;
revoke all on function public.confirm_notification_email_handoff(text, text, text) from authenticated;
grant execute on function public.confirm_notification_email_handoff(text, text, text) to service_role;

-- Validated outcome recording, fenced by the claim token. Only the
-- state machine's real transitions record (see header); anything
-- else returns recorded=false and writes nothing. Recording clears
-- the claim.
create or replace function public.record_notification_email_outcome(
    p_owner_id text,
    p_delivery_id text,
    p_claim_token text,
    p_status text,
    p_detail text,
    p_attempts integer,
    p_provider_message_id text default null,
    p_attempted_at timestamptz default null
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
        or coalesce(trim(p_claim_token), '') = ''
        or coalesce(trim(p_detail), '') = ''
        or p_attempts is null or p_attempts < 0 then
        raise exception 'record_notification_email_outcome requires owner, delivery, claim token, detail, and attempts';
    end if;
    if auth.uid() is not null and not has_workspace_access(p_owner_id) then
        raise exception 'no workspace access for notification email outcome';
    end if;

    update notification_deliveries
    set status = p_status,
        detail = p_detail,
        attempts = p_attempts,
        provider_message_id = case
            when p_status = 'delivered' then p_provider_message_id
            else provider_message_id end,
        attempted_at = p_attempted_at,
        claim_token = null,
        claim_expires_at = null
    where owner_id = p_owner_id
      and id = p_delivery_id
      and channel = 'email'
      and claim_token = p_claim_token
      and (
          -- Pre-handoff (queued/failed, no handoff stamp): suppress
          -- without counting, fail counting exactly one attempt, or
          -- release the claim with status/attempts untouched.
          (status in ('queued', 'failed')
              and provider_handoff_at is null
              and p_provider_message_id is null
              and (
                  (p_status = 'suppressed' and p_attempts = attempts)
                  or (p_status = 'failed' and p_attempts = attempts + 1
                      and p_attempts <= 3)
                  or (p_status = status and p_attempts = attempts)
              ))
          -- Post-handoff unknown: only the confirmed outcome or
          -- still-unknown, attempt already counted at handoff.
          or (status = 'unknown'
              and provider_handoff_token = p_claim_token
              and p_attempts = attempts
              and (
                  p_status = 'delivered'
                  or (p_status = 'unknown' and p_provider_message_id is null)
              ))
      )
    returning * into v_row;

    if v_row.id is not null then
        return jsonb_build_object(
            'recorded', true,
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
        or (v_row.status = 'failed' and v_row.provider_handoff_at is not null) then
        v_reason := 'not_sent_terminal';
    elsif v_row.claim_token is distinct from p_claim_token then
        v_reason := 'claim_lost';
    else
        v_reason := 'invalid_transition';
    end if;
    return jsonb_build_object(
        'recorded', false,
        'reason', v_reason,
        'delivery', case when v_row.id is null then null else to_jsonb(v_row) end
    );
end;
$$;

revoke all on function public.record_notification_email_outcome(text, text, text, text, text, integer, text, timestamptz) from public;
revoke all on function public.record_notification_email_outcome(text, text, text, text, text, integer, text, timestamptz) from anon;
revoke all on function public.record_notification_email_outcome(text, text, text, text, text, integer, text, timestamptz) from authenticated;
grant execute on function public.record_notification_email_outcome(text, text, text, text, text, integer, text, timestamptz) to service_role;

-- Manual resolution of an unknown outcome: controlled actor
-- (service_role only), provider evidence required and audited on
-- the row. 'delivered' settles without resending; 'not_sent' is
-- terminal/quarantined -- it never re-enables a claim on this row,
-- because lease expiry does not prove the handed-off worker cannot
-- resume. The handoff attempt stays counted either way. The old
-- 4-argument form (no evidence, authenticated) is dropped.
drop function if exists public.resolve_notification_email_outcome_unknown(text, text, text, text);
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
            else 'Confirmed with the email provider after an unconfirmed handoff: this email was not sent. This delivery is closed and will not be sent again -- if it is still needed, create a new notification. Provider evidence is recorded on this delivery.'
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
