-- FORGE Publishing #955 fix-forward (Muse lane, Jason Dec 28, 2026) --
-- an eligibility refusal must never overwrite an unresolved provider
-- acceptance as suppression (ChatGPT post-merge re-review of #955,
-- NEEDS CHANGES P1). FORGE_PUBLISHING_EMAIL_ENABLED stays OFF;
-- nothing sends.
--
-- What was wrong: an expired "unknown" delivery under the attempt cap
-- is retryable. If the provider accepted the first email but the
-- acknowledgement was lost, and the recipient then unsubscribed (or
-- was suppressed, or changed address) before the retry, the next
-- dispatch pass correctly made no further provider call -- but the
-- pre-claim block path overwrote unknown -> suppressed ("Suppressed
-- -- not emailed"), dropped the row from the unknown totals, and
-- could mark the send complete. The post-claim refusal did the same.
-- Neither refusal proves the first send did not occur; the handoff
-- fields stay populated.
--
-- Fix, database-enforced:
--   * publishing_newsletter_deliveries.no_further_attempt_reason /
--     no_further_attempt_at -- the SEPARATE record of why no retry
--     will ever be made, while status stays "unknown" (the delivery
--     outcome). The shape constraint forces: both fields together,
--     a non-blank reason, and status = 'unknown' with a counted
--     handoff -- so a closed unknown can never be relabelled
--     'suppressed'/'failed'/'delivered' by any later update.
--   * publishing_newsletter_claim_delivery and
--     publishing_newsletter_handoff_delivery are replaced with one
--     added guard each: a row with a no-further-attempt reason can
--     never be claimed or handed off again, even under the attempt
--     cap, so no dispatcher can call the provider for it.
--   * Dispatcher code (same PR) writes the reason on both the
--     pre-claim and post-claim refusal paths, releases only the
--     current (or already-expired) claim, keeps the row in the
--     unknown totals, and words the send's terminal detail honestly.
--
-- Timestamp 20261228243000 is this lane's assigned slot. Apply AFTER
-- 20261228230000_forge_publishing_newsletter_claim_lease_fix938.sql
-- (which adds the unknown status, handoff fields, and claim RPCs
-- replaced here). Until this file is applied, the dispatcher's
-- unknown-closing write fails loud (routes' plain-words 503) with
-- zero further provider calls for that row; the gate stays OFF.
--
-- FILE ONLY -- applying to production needs Jason's separate word.

alter table publishing_newsletter_deliveries
    add column if not exists no_further_attempt_reason text;
alter table publishing_newsletter_deliveries
    add column if not exists no_further_attempt_at timestamptz;

-- A no-further-attempt record exists only on an unresolved handoff:
-- reason + timestamp together, reason non-blank, status still
-- 'unknown', attempt counted and handoff stamped. This makes the
-- unknown -> suppressed overwrite impossible at the database level,
-- not just in dispatcher code.
alter table publishing_newsletter_deliveries
    drop constraint if exists publishing_newsletter_deliveries_no_further_attempt_shape;
alter table publishing_newsletter_deliveries
    add constraint publishing_newsletter_deliveries_no_further_attempt_shape
    check ((no_further_attempt_reason is null)
            = (no_further_attempt_at is null)
        and (no_further_attempt_reason is null
            or (length(trim(no_further_attempt_reason)) > 0
                and status = 'unknown'
                and attempts >= 1
                and provider_handoff_at is not null
                and provider_handoff_token is not null)));

-- ---------------------------------------------------------------------------
-- Claim: as #938 (lease from the DB clock at the per-row claim
-- instant), plus a closed unknown is never claimable again.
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
       and d.no_further_attempt_reason is null
       and (d.claim_token is null or d.claim_expires_at <= t.now_at)
    returning d.*;
end;
$$;

-- ---------------------------------------------------------------------------
-- Handoff: as #938 (bound ownership, attempt counted, 'unknown'
-- persisted before the provider call, once per claim token), plus a
-- closed unknown can never be handed off again.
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
       and d.no_further_attempt_reason is null
       and d.provider_handoff_token is distinct from p_claim_token
    returning d.*;
end;
$$;

revoke all on function public.publishing_newsletter_claim_delivery(text, text, integer, text) from public;
revoke all on function public.publishing_newsletter_claim_delivery(text, text, integer, text) from anon;
grant execute on function public.publishing_newsletter_claim_delivery(text, text, integer, text) to authenticated;

revoke all on function public.publishing_newsletter_handoff_delivery(text, text, text) from public;
revoke all on function public.publishing_newsletter_handoff_delivery(text, text, text) from anon;
grant execute on function public.publishing_newsletter_handoff_delivery(text, text, text) to authenticated;
