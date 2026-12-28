-- FORGE Publishing #938 fix-forward (Muse lane, Jason Dec 28, 2026) --
-- newsletter claim lease dated from dispatch start, not the per-row
-- claim instant (ChatGPT post-merge re-review of #938, NEEDS CHANGES
-- P1). FORGE_PUBLISHING_EMAIL_ENABLED stays OFF; nothing sends.
--
-- What was wrong: newsletterSend.js captured `now` before the
-- sequential recipient loop and set every claim_expires_at to
-- now + 10 minutes. A slow batch reaching a later row at T+11
-- installed an already-expired claim; a second dispatch could
-- immediately reclaim it (attempts unchanged) while the first was in
-- its post-claim reads or provider call, and the first never
-- re-verified token ownership before sending. Both could invoke the
-- provider.
--
-- Fix, database-enforced:
--   * publishing_newsletter_claim_delivery: ONE conditional UPDATE
--     (status queued/failed/unknown + attempts unchanged + under cap
--     + no unexpired claim) whose claimed_at / claim_expires_at are
--     computed from the DATABASE clock at that row's claim instant.
--   * publishing_newsletter_handoff_delivery: ONE conditional UPDATE
--     immediately before the provider call, only while the caller's
--     claim token still owns an unexpired lease. It counts the
--     attempt, renews the lease from the DB clock, stamps
--     provider_handoff_at/token, and persists status 'unknown'.
--     Zero rows = ownership lost; the dispatcher must not call the
--     provider. One handoff per claim token (handoff token guard), so
--     an attempt can never be double-counted under one claim.
--   * publishing_newsletter_renew_delivery_claim: extends an
--     unexpired lease still held under the caller's token (heartbeat
--     while the provider call is in flight). An expired or stolen
--     lease is never resurrected.
--   * Explicit 'unknown' delivery status: handed to the provider but
--     acceptance unresolved (provider error after possible
--     acceptance, or outcome write never landed). Never relabelled
--     'failed'. After lease expiry a retry re-presents the same
--     provider idempotency id (the delivery id); at the attempt cap
--     the row stays unknown for a human provider check.
--   * All three RPCs are security-definer, require
--     has_workspace_access(p_owner_id), and are executable only by
--     authenticated (the dispatch routes' client); public/anon are
--     revoked. There is no fallback to dispatch-start lease math:
--     until this file is applied, dispatch answers the routes'
--     plain-words 503 (missing RPC) with zero provider calls.
--
-- Timestamp 20261228230000 chosen after the Dec 28 fix-forward queue
-- timestamps in flight; rename on merge order if it collides. Apply
-- AFTER 20261228100000_forge_publishing_newsletter_stale_claim_fix916.sql.
--
-- FILE ONLY -- applying to production needs Jason's separate word.

-- Explicit unknown state.
alter table publishing_newsletter_deliveries
    drop constraint if exists publishing_newsletter_deliveries_status_check;
alter table publishing_newsletter_deliveries
    add constraint publishing_newsletter_deliveries_status_check
    check (status in ('queued', 'delivered', 'failed', 'suppressed', 'unknown'));

alter table publishing_newsletter_deliveries
    add column if not exists provider_handoff_at timestamptz;
alter table publishing_newsletter_deliveries
    add column if not exists provider_handoff_token text;

-- Unknown means a handoff happened and counted an attempt; a row can
-- never be unknown with zero attempts or without a handoff stamp.
alter table publishing_newsletter_deliveries
    drop constraint if exists publishing_newsletter_deliveries_unknown_shape;
alter table publishing_newsletter_deliveries
    add constraint publishing_newsletter_deliveries_unknown_shape
    check (status <> 'unknown'
        or (attempts >= 1 and provider_handoff_at is not null
            and provider_handoff_token is not null));

-- ---------------------------------------------------------------------------
-- Claim: lease from the DB clock at the per-row claim instant.
-- ---------------------------------------------------------------------------

create or replace function public.publishing_newsletter_claim_delivery(
    p_owner_id text,
    p_delivery_id text,
    p_expected_attempts integer,
    p_claim_token text
)
returns setof publishing_newsletter_deliveries
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
begin
    if p_owner_id is null or length(trim(p_owner_id)) = 0
       or not has_workspace_access(p_owner_id) then
        raise exception 'PUB_FORBIDDEN: You do not have access to this workspace.';
    end if;
    if p_delivery_id is null or length(trim(p_delivery_id)) = 0
       or p_claim_token is null or length(trim(p_claim_token)) = 0
       or p_expected_attempts is null or p_expected_attempts < 0 then
        raise exception 'PUB_INVALID: Delivery, claim token, and expected attempts are required.';
    end if;
    return query
    with t as (select clock_timestamp() as now_at)
    update publishing_newsletter_deliveries d
       set claim_token = p_claim_token,
           claimed_at = t.now_at,
           claim_expires_at = t.now_at + interval '10 minutes',
           updated_at = t.now_at
      from t
     where d.owner_id = p_owner_id
       and d.id = p_delivery_id
       and d.status in ('queued', 'failed', 'unknown')
       and d.attempts = p_expected_attempts
       and d.attempts < 3
       and (d.claim_token is null or d.claim_expires_at <= t.now_at)
    returning d.*;
end;
$$;

-- ---------------------------------------------------------------------------
-- Renew: extend only an unexpired lease still held under the token.
-- ---------------------------------------------------------------------------

create or replace function public.publishing_newsletter_renew_delivery_claim(
    p_owner_id text,
    p_delivery_id text,
    p_claim_token text
)
returns setof publishing_newsletter_deliveries
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
begin
    if p_owner_id is null or length(trim(p_owner_id)) = 0
       or not has_workspace_access(p_owner_id) then
        raise exception 'PUB_FORBIDDEN: You do not have access to this workspace.';
    end if;
    if p_delivery_id is null or length(trim(p_delivery_id)) = 0
       or p_claim_token is null or length(trim(p_claim_token)) = 0 then
        raise exception 'PUB_INVALID: Delivery and claim token are required.';
    end if;
    return query
    with t as (select clock_timestamp() as now_at)
    update publishing_newsletter_deliveries d
       set claim_expires_at = t.now_at + interval '10 minutes',
           updated_at = t.now_at
      from t
     where d.owner_id = p_owner_id
       and d.id = p_delivery_id
       and d.claim_token = p_claim_token
       and d.claim_expires_at > t.now_at
    returning d.*;
end;
$$;

-- ---------------------------------------------------------------------------
-- Handoff: bound ownership through the provider call. Counts the
-- attempt, renews the lease, persists 'unknown' -- only while the
-- caller's token owns an unexpired lease, once per claim token.
-- ---------------------------------------------------------------------------

create or replace function public.publishing_newsletter_handoff_delivery(
    p_owner_id text,
    p_delivery_id text,
    p_claim_token text
)
returns setof publishing_newsletter_deliveries
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
begin
    if p_owner_id is null or length(trim(p_owner_id)) = 0
       or not has_workspace_access(p_owner_id) then
        raise exception 'PUB_FORBIDDEN: You do not have access to this workspace.';
    end if;
    if p_delivery_id is null or length(trim(p_delivery_id)) = 0
       or p_claim_token is null or length(trim(p_claim_token)) = 0 then
        raise exception 'PUB_INVALID: Delivery and claim token are required.';
    end if;
    return query
    with t as (select clock_timestamp() as now_at)
    update publishing_newsletter_deliveries d
       set status = 'unknown',
           attempts = d.attempts + 1,
           provider_handoff_at = t.now_at,
           provider_handoff_token = p_claim_token,
           claim_expires_at = t.now_at + interval '10 minutes',
           detail = 'Handed to the mail provider — outcome not recorded yet.',
           updated_at = t.now_at
      from t
     where d.owner_id = p_owner_id
       and d.id = p_delivery_id
       and d.claim_token = p_claim_token
       and d.claim_expires_at > t.now_at
       and d.status in ('queued', 'failed', 'unknown')
       and d.attempts < 3
       and d.provider_handoff_token is distinct from p_claim_token
    returning d.*;
end;
$$;

revoke all on function public.publishing_newsletter_claim_delivery(text, text, integer, text) from public;
revoke all on function public.publishing_newsletter_claim_delivery(text, text, integer, text) from anon;
grant execute on function public.publishing_newsletter_claim_delivery(text, text, integer, text) to authenticated;

revoke all on function public.publishing_newsletter_renew_delivery_claim(text, text, text) from public;
revoke all on function public.publishing_newsletter_renew_delivery_claim(text, text, text) from anon;
grant execute on function public.publishing_newsletter_renew_delivery_claim(text, text, text) to authenticated;

revoke all on function public.publishing_newsletter_handoff_delivery(text, text, text) from public;
revoke all on function public.publishing_newsletter_handoff_delivery(text, text, text) from anon;
grant execute on function public.publishing_newsletter_handoff_delivery(text, text, text) to authenticated;
