-- FORGE Notifications fix-forward (#958 post-merge re-review, Dec 28,
-- 2026) -- durable provider handoff + pending-intent fairness.
-- FORGE_NOTIFICATIONS_EMAIL_ENABLED stays OFF; nothing sends.
--
-- P1a, provider handoff without a durable attempt: the delivery claim
-- (20261228211000) serialized contenders during a live lease, but the
-- attempt was counted only on the post-call outcome write. A crash or
-- lost write after provider acceptance left the row queued with the
-- same attempt count, so expiry/reclaim could invoke the provider
-- again -- including a first worker resuming after its lease lapsed.
-- A stable idempotency key is not proof of indefinite provider
-- retention or of single invocation, so it cannot bound that repeat.
-- Fix, in the database where the guarantee belongs:
--   * begin_notification_email_handoff(...): ONE conditional UPDATE
--     immediately before the provider call, only while the caller's
--     claim token still owns an UNEXPIRED lease (last-moment check,
--     database clock). It counts the attempt, renews the lease from
--     the claim instant, stamps provider_handoff_at/token, and
--     persists status 'unknown' -- handed off, outcome not confirmed.
--     Zero rows = stale/lost owner; the dispatcher must not call the
--     provider. One handoff per claim token, so an attempt can never
--     be double-counted under one claim.
--   * 'unknown' is never auto-resolved and never reclaimable: the
--     claim RPC refuses it (reason 'outcome_unknown') even after the
--     lease expires. Automatic resolution would need proved provider
--     semantics (idempotency retention + lookup), which this stack
--     does not have; instead a person who checked with the provider
--     resolves it via resolve_notification_email_outcome_unknown(...)
--     ('delivered' without resending, or 'not_sent' to re-enable the
--     bounded retry -- the handoff attempt stays counted either way).
--   * Until this file is applied the handoff RPC is missing and the
--     dispatcher fails closed: claim released, provider never called.
--
-- P1b, pending intents starving later owners:
-- list_pending_payment_failed_notification_outbox always returned the
-- same bounded oldest window; no-subscriber and retryable-failure
-- intents entered no backoff or rotation, so a first batch of
-- permanently ineligible intents blocked every newer valid event.
-- Fix: durable bounded retry scheduling. Each sweep attempt that does
-- not converge defers the intent (attempts + 1, last_attempt_at,
-- next_attempt_at = now + min(3600, 60 * 2^attempts) seconds); the
-- list returns only DUE intents, oldest due first, so deferred rows
-- rotate behind fresh work and every later intent eventually enters
-- the window. Completion clears the schedule.
--
-- Reconciliation backstop disposition (delimited, not exact-event):
-- reconcile_settled_payment_failed_events joins settled webhook
-- events to the CURRENT rental_payments row and requires
-- status = 'failed' at sweep time. If recording the intent failed
-- AND the same payment later succeeded before the sweep, that
-- historical failure is NOT reconstructible there and is
-- intentionally not recreated: the later success supersedes the
-- failure notice (supersession disposition). Amount/failure_code are
-- likewise current-row values. Exact-event recovery is claimed only
-- for the primary path -- the intent recorded before subscriber
-- lookup -- never for this backstop.
--
-- Claim/handoff/resolve are executable by authenticated (create/retry
-- routes dispatch as the owner) but refuse any owner the caller has
-- no workspace access to, and by service_role (webhook/sweep);
-- outbox list/defer/complete stay service_role only. Anon/public get
-- nothing. Sending stays behind FORGE_NOTIFICATIONS_EMAIL_ENABLED
-- (default off) in the application layer -- this migration activates
-- nothing.
--
-- FILE ONLY -- applying this to production needs Jason's separate
-- word, after 20261225130000 / 20261225140000 / 20261228110000 /
-- 20261228211000. Production untouched by this change.

-- Explicit unknown state: handed to the provider, outcome unconfirmed.
alter table notification_deliveries
    drop constraint if exists notification_deliveries_status_check;
alter table notification_deliveries
    add constraint notification_deliveries_status_check
    check (status in ('queued', 'delivered', 'failed', 'suppressed', 'unknown'));

alter table notification_deliveries
    add column if not exists provider_handoff_at timestamptz;
alter table notification_deliveries
    add column if not exists provider_handoff_token text;

-- Unknown means a handoff happened and counted an attempt; a row can
-- never be unknown with zero attempts or without a handoff stamp.
alter table notification_deliveries
    drop constraint if exists notification_deliveries_unknown_shape;
alter table notification_deliveries
    add constraint notification_deliveries_unknown_shape
    check (status <> 'unknown'
        or (attempts >= 1 and provider_handoff_at is not null
            and provider_handoff_token is not null));

-- Durable retry scheduling for pending intents.
alter table payment_failed_notification_outbox
    add column if not exists next_attempt_at timestamptz;
alter table payment_failed_notification_outbox
    add column if not exists last_attempt_at timestamptz;

create index if not exists idx_payment_failed_outbox_pending_due
    on payment_failed_notification_outbox(next_attempt_at, created_at)
    where status = 'pending';

-- Atomic delivery claim, same contract as 20261228211000 plus: an
-- 'unknown' row (handoff persisted, outcome unconfirmed) is never
-- claimable again, even after its lease expires -- expiry must not
-- repeat a provider handoff whose outcome is unresolved.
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
      and attempts < 3
      and (claim_expires_at is null or claim_expires_at <= clock_timestamp())
    returning * into v_row;

    if v_row.id is not null then
        return jsonb_build_object(
            'claimed', true,
            'reason', null,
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
    elsif v_row.status = 'unknown'
        and (v_row.claim_expires_at is null
             or v_row.claim_expires_at <= clock_timestamp()) then
        -- Handed off and no live holder will record the outcome:
        -- unresolved, never auto-resent. (A live 'unknown' claim is
        -- simply claim_held below -- dispatch in progress.)
        v_reason := 'outcome_unknown';
    elsif v_row.attempts >= 3 then
        v_reason := 'capped';
    else
        v_reason := 'claim_held';
    end if;
    return jsonb_build_object(
        'claimed', false,
        'reason', v_reason,
        'delivery', case when v_row.id is null then null else to_jsonb(v_row) end
    );
end;
$$;

revoke all on function public.claim_notification_email_delivery(text, text, text, integer) from public;
revoke all on function public.claim_notification_email_delivery(text, text, text, integer) from anon;
grant execute on function public.claim_notification_email_delivery(text, text, text, integer) to authenticated;
grant execute on function public.claim_notification_email_delivery(text, text, text, integer) to service_role;

-- Durable fenced handoff, immediately before the provider call. The
-- conditional UPDATE is the last-moment ownership check: the claim
-- token must still match AND the lease must still be unexpired on the
-- database clock at this instant. It counts the attempt and persists
-- the honest 'unknown' outcome BEFORE any provider invocation, so a
-- crash after acceptance, a lost outcome write, or a worker resuming
-- after expiry can never present as "never attempted". The lease is
-- renewed from the handoff instant so the outcome write has its full
-- window; the handoff-token guard makes a second handoff under the
-- same claim impossible (no double-count).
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
    elsif v_row.status = 'unknown' then
        v_reason := 'outcome_unknown';
    elsif v_row.status = 'delivered' then
        v_reason := 'already_delivered';
    elsif v_row.status = 'suppressed' then
        v_reason := 'suppressed';
    elsif v_row.attempts >= 3 then
        v_reason := 'capped';
    else
        -- Token mismatch or lease already expired at the handoff
        -- instant: a stale owner must not call the provider.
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
grant execute on function public.begin_notification_email_handoff(text, text, text, integer) to authenticated;
grant execute on function public.begin_notification_email_handoff(text, text, text, integer) to service_role;

-- Manual resolution of an unknown outcome, after a person checked
-- with the provider. Refused while a claim lease is still live (the
-- holder may yet record the real outcome). 'delivered' settles the
-- row without resending; 'not_sent' re-enables the bounded retry.
-- The handoff attempt stays counted either way.
create or replace function public.resolve_notification_email_outcome_unknown(
    p_owner_id text,
    p_delivery_id text,
    p_resolution text,
    p_provider_message_id text default null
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
        or p_resolution not in ('delivered', 'not_sent') then
        raise exception 'resolve_notification_email_outcome_unknown requires owner, delivery, and resolution delivered/not_sent';
    end if;
    if auth.uid() is not null and not has_workspace_access(p_owner_id) then
        raise exception 'no workspace access for notification email resolution';
    end if;

    update notification_deliveries
    set status = case when p_resolution = 'delivered' then 'delivered' else 'failed' end,
        detail = case when p_resolution = 'delivered'
            then 'Confirmed with the email provider after an unconfirmed handoff: this email was delivered. Nothing was sent again.'
            else 'Confirmed with the email provider after an unconfirmed handoff: this email was not sent. It can be retried within the attempt limit.'
        end,
        provider_message_id = case when p_resolution = 'delivered'
            then coalesce(p_provider_message_id, provider_message_id)
            else provider_message_id end,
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

revoke all on function public.resolve_notification_email_outcome_unknown(text, text, text, text) from public;
revoke all on function public.resolve_notification_email_outcome_unknown(text, text, text, text) from anon;
grant execute on function public.resolve_notification_email_outcome_unknown(text, text, text, text) to authenticated;
grant execute on function public.resolve_notification_email_outcome_unknown(text, text, text, text) to service_role;

-- Pending intents that are DUE, oldest due first. A deferred intent
-- (next_attempt_at in the future) rotates out of the window, so a
-- batch of permanently ineligible old intents cannot starve newer
-- valid events: each sweep defers what it could not converge and the
-- next sweep sees the next batch.
create or replace function public.list_pending_payment_failed_notification_outbox(
    p_limit integer default 100
)
returns jsonb
language sql
security definer
set search_path = public
set row_security = off
as $$
    select coalesce(jsonb_agg(to_jsonb(pending)
        order by coalesce(pending.next_attempt_at, pending.created_at),
                 pending.created_at, pending.owner_id, pending.provider_event_id),
        '[]'::jsonb)
    from (
        select owner_id, provider_event_id, amount_cents, failure_code,
               title, body, link_path, status, attempts, created_at,
               next_attempt_at, last_attempt_at
        from payment_failed_notification_outbox
        where status = 'pending'
          and (next_attempt_at is null or next_attempt_at <= clock_timestamp())
        order by coalesce(next_attempt_at, created_at),
                 created_at, owner_id, provider_event_id
        limit least(greatest(coalesce(p_limit, 100), 1), 500)
    ) as pending;
$$;

revoke all on function public.list_pending_payment_failed_notification_outbox(integer) from public;
revoke all on function public.list_pending_payment_failed_notification_outbox(integer) from anon;
revoke all on function public.list_pending_payment_failed_notification_outbox(integer) from authenticated;
grant execute on function public.list_pending_payment_failed_notification_outbox(integer) to service_role;

-- Defer a pending intent that did not converge this sweep: bounded
-- exponential backoff (60s doubling per recorded attempt, capped at
-- 1 hour), persisted so rotation survives process restarts. Only
-- pending rows defer; a completed intent is untouched.
create or replace function public.defer_payment_failed_notification_outbox(
    p_owner_id text,
    p_provider_event_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    v_row payment_failed_notification_outbox%rowtype;
begin
    update payment_failed_notification_outbox
    set attempts = attempts + 1,
        last_attempt_at = clock_timestamp(),
        next_attempt_at = clock_timestamp()
            + make_interval(secs =>
                least(3600, 60 * power(2, least(attempts, 6)))::integer),
        updated_at = clock_timestamp()
    where owner_id = p_owner_id
      and provider_event_id = p_provider_event_id
      and status = 'pending'
    returning * into v_row;
    return jsonb_build_object(
        'deferred', v_row.owner_id is not null,
        'attempts', v_row.attempts,
        'next_attempt_at', v_row.next_attempt_at
    );
end;
$$;

revoke all on function public.defer_payment_failed_notification_outbox(text, text) from public;
revoke all on function public.defer_payment_failed_notification_outbox(text, text) from anon;
revoke all on function public.defer_payment_failed_notification_outbox(text, text) from authenticated;
grant execute on function public.defer_payment_failed_notification_outbox(text, text) to service_role;

-- Mark an intent converged, clearing any retry schedule. Only
-- pending -> completed; completing an already-completed intent is an
-- idempotent no-op reporting false.
create or replace function public.complete_payment_failed_notification_outbox(
    p_owner_id text,
    p_provider_event_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    v_updated integer := 0;
begin
    update payment_failed_notification_outbox
    set status = 'completed',
        attempts = attempts + 1,
        last_attempt_at = clock_timestamp(),
        next_attempt_at = null,
        completed_at = clock_timestamp(),
        updated_at = clock_timestamp()
    where owner_id = p_owner_id
      and provider_event_id = p_provider_event_id
      and status = 'pending';
    get diagnostics v_updated = row_count;
    return jsonb_build_object('completed', v_updated > 0);
end;
$$;

revoke all on function public.complete_payment_failed_notification_outbox(text, text) from public;
revoke all on function public.complete_payment_failed_notification_outbox(text, text) from anon;
revoke all on function public.complete_payment_failed_notification_outbox(text, text) from authenticated;
grant execute on function public.complete_payment_failed_notification_outbox(text, text) to service_role;

-- Durable delimitation of the backstop (see header): current-status
-- join, supersession disposition, no exact-event claim.
comment on function public.reconcile_settled_payment_failed_events(integer, timestamptz, boolean) is
    'Backstop only, NOT exact-event recovery: joins settled payment_failed webhook events to the CURRENT rental_payments row and requires status=failed at sweep time. If the intent write failed and the payment later succeeded before the sweep, the historical failure is intentionally not reconstructed (later success supersedes the failure notice). Exact-event recovery is the outbox intent recorded before subscriber lookup.';
