-- FORGE Publishing #975 residual fix-forward (Muse lane, Dec 29,
-- 2026) -- same-Boolean stale detail publication + reverse lock
-- order at the newsletter whole-send boundary (ChatGPT post-merge
-- re-review of #975, NEEDS CHANGES P1-A/P1-B; Claude filing
-- pr975-residual-detail-staleness-and-reverse-lock-order-
-- needschanges-dec29, both claims independently confirmed).
-- FORGE_PUBLISHING_EMAIL_ENABLED stays OFF; nothing sends.
--
-- P1-A: the #972 finalize RPC conditioned its write only on the
-- outstanding Boolean matching the desired status, then wrote the
-- caller's p_detail verbatim. When a sibling finalize committed a
-- newer detail under the SAME Boolean outcome (queued->queued or
-- completed->completed) between the caller's read and its RPC
-- call, the stale first-attempt detail/counts overwrote the newer
-- one and no retry ever triggered. The conflict-exhaustion and
-- missing-RPC fallbacks in the dispatcher also wrote a last-known
-- detail unconditionally.
--
-- Fix P1-A: finalize now takes the caller's expected snapshot --
-- parent status/detail/updated_at plus every delivery's
-- id/status/attempts/claim token/claim-live/closed flag, exactly
-- the fields the detail and counts are derived from -- and, under
-- the same parent-then-deliveries row locks, refuses the write
-- (applied=false, nothing written) when reality no longer matches
-- that snapshot, even when the Boolean still matches. The caller
-- re-reads, rebuilds detail/counts, and retries (bounded). A
-- caller detail can therefore only land on the exact delivery
-- set it was computed from. The old 7-argument signature is
-- revoked from authenticated so no caller can take the unfenced
-- detail path once this file is applied. Dispatcher fallbacks no
-- longer write stale detail at all: exhaustion makes one last
-- fenced queued attempt from a fresh read (only when work is
-- genuinely outstanding), and a missing RPC leaves the parent
-- untouched instead of blind-writing queued + stale detail.
--
-- P1-B: claim/handoff touched only the delivery row, never the
-- parent. A Retry that set the parent "sending" and then paused
-- before its claim let a sibling finalize legitimately complete
-- the parent; the paused Retry then claimed + handed off (live
-- provider call) under a persisted "completed" parent that
-- nothing re-opened.
--
-- Fix P1-B: claim and handoff now lock the parent send row FOR
-- UPDATE first -- the same parent-then-delivery order finalize
-- uses, so the two cannot deadlock each other -- then perform
-- their conditional delivery update, and when that update lands
-- on a parent whose status is "completed" they re-open it to
-- "sending" with honest detail in the same transaction. A live
-- claim/handoff can therefore never sit under a completed
-- parent, whichever ordering the rendezvous takes. The
-- dispatcher also re-asserts the re-open with a conditional
-- update after claim and after handoff, so the repair holds
-- even before this file is applied (old claim RPCs still live).
--
-- Timestamp 20261229030000 is this lane's assigned slot (next
-- free after 20261229020000). Apply AFTER
-- 20261229010000_forge_publishing_newsletter_completion_fence_fix972.sql
-- (finalize RPC replaced/extended here) and
-- 20261228243000_forge_publishing_newsletter_unknown_preserved_fix955.sql
-- (claim/handoff guards preserved verbatim below).
--
-- FILE ONLY -- applying to production needs Jason's separate word.

-- ---------------------------------------------------------------------------
-- Finalize: snapshot-fenced detail publication (P1-A).
-- ---------------------------------------------------------------------------

create or replace function public.publishing_newsletter_finalize_send(
    p_owner_id text,
    p_send_id text,
    p_desired_status text,
    p_detail text,
    p_dispatched_at timestamptz,
    p_updated_at timestamptz,
    p_own_claim_tokens text[],
    p_expected_snapshot jsonb
)
returns table(applied boolean, send_status text, outstanding boolean)
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    v_current_status text;
    v_current_detail text;
    v_parent_updated_at timestamptz;
    v_outstanding boolean;
    v_now timestamptz;
    v_snapshot_matches boolean;
begin
    if p_owner_id is null or length(trim(p_owner_id)) = 0
       or not has_workspace_access(p_owner_id) then
        raise exception 'PUB_FORBIDDEN: You do not have access to this workspace.';
    end if;
    if p_send_id is null or length(trim(p_send_id)) = 0
       or p_desired_status not in ('queued', 'completed')
       or p_detail is null or length(trim(p_detail)) = 0
       or p_expected_snapshot is null
       or jsonb_typeof(p_expected_snapshot) <> 'object'
       or jsonb_typeof(p_expected_snapshot -> 'deliveries') <> 'array' then
        raise exception 'PUB_INVALID: Send, desired status (queued/completed), detail, and expected snapshot are required.';
    end if;

    -- Fence, part 1: lock the parent row (same order as claim /
    -- handoff below: parent first, then deliveries).
    select s.status, s.detail, s.updated_at
      into v_current_status, v_current_detail, v_parent_updated_at
      from publishing_newsletter_sends s
     where s.owner_id = p_owner_id
       and s.id = p_send_id
       for update;
    if not found then
        return query select false, null::text, false;
        return;
    end if;

    -- Fence, part 2: lock every delivery row of the send, id order.
    perform 1
      from publishing_newsletter_deliveries d
     where d.owner_id = p_owner_id
       and d.send_id = p_send_id
     order by d.id
       for update;

    v_now := clock_timestamp();

    -- Snapshot fence (P1-A): the parent and the full delivery set
    -- must still be exactly what the caller's detail/counts were
    -- computed from. A sibling finalize that committed a newer
    -- detail under the same Boolean, or any delivery transition
    -- since the caller's read, mismatches here and the stale
    -- detail is refused instead of overwriting the newer one.
    select (
        v_current_status is not distinct from
            (p_expected_snapshot ->> 'parent_status')
        and v_current_detail is not distinct from
            (p_expected_snapshot ->> 'parent_detail')
        and v_parent_updated_at is not distinct from
            (p_expected_snapshot ->> 'parent_updated_at')::timestamptz
        and not exists (
            select 1
              from (
                  select d.id, d.status, d.attempts, d.claim_token,
                         (d.claim_token is not null
                          and (d.claim_expires_at is null
                               or d.claim_expires_at > v_now)) as claim_live,
                         (d.no_further_attempt_reason is not null) as closed
                    from publishing_newsletter_deliveries d
                   where d.owner_id = p_owner_id
                     and d.send_id = p_send_id
              ) actual
              full join jsonb_to_recordset(
                  p_expected_snapshot -> 'deliveries')
                  as expected(id text, status text, attempts integer,
                              claim_token text, claim_live boolean,
                              closed boolean)
                on expected.id = actual.id
             where actual.id is null
                or expected.id is null
                or actual.status is distinct from expected.status
                or actual.attempts is distinct from expected.attempts
                or actual.claim_token is distinct from expected.claim_token
                or actual.claim_live is distinct from expected.claim_live
                or actual.closed is distinct from expected.closed
        )
    ) into v_snapshot_matches;

    -- Outstanding predicate at write time on the database clock,
    -- unchanged from #972 (replicates the dispatcher's
    -- isOutstanding, own settled capped lease terminal).
    select exists (
        select 1
          from publishing_newsletter_deliveries d
         where d.owner_id = p_owner_id
           and d.send_id = p_send_id
           and (
               d.status = 'queued'
               or (d.status = 'unknown'
                   and d.attempts < 3
                   and d.no_further_attempt_reason is null)
               or (d.claim_token is not null
                   and (d.claim_expires_at is null
                        or d.claim_expires_at > v_now)
                   and d.status in ('queued', 'failed', 'unknown')
                   and d.no_further_attempt_reason is null
                   and (d.attempts < 3
                        or not exists (
                            select 1
                              from unnest(coalesce(p_own_claim_tokens, '{}'::text[]))
                                   as own(token)
                             where own.token = d.claim_token)))
           )
    ) into v_outstanding;

    -- Conditioned write: snapshot must match AND the desired
    -- status must still match reality under the locks. Either
    -- mismatch writes nothing; the caller re-reads and retries.
    if not v_snapshot_matches
       or (p_desired_status = 'completed' and v_outstanding)
       or (p_desired_status = 'queued' and not v_outstanding) then
        return query select false, v_current_status, v_outstanding;
        return;
    end if;

    update publishing_newsletter_sends s
       set status = p_desired_status,
           detail = p_detail,
           dispatched_at = coalesce(p_dispatched_at, s.dispatched_at),
           updated_at = coalesce(p_updated_at, clock_timestamp())
     where s.owner_id = p_owner_id
       and s.id = p_send_id
    returning s.status into v_current_status;

    return query select true, v_current_status, v_outstanding;
end;
$$;

revoke all on function public.publishing_newsletter_finalize_send(
    text, text, text, text, timestamptz, timestamptz, text[], jsonb) from public;
revoke all on function public.publishing_newsletter_finalize_send(
    text, text, text, text, timestamptz, timestamptz, text[], jsonb) from anon;
revoke all on function public.publishing_newsletter_finalize_send(
    text, text, text, text, timestamptz, timestamptz, text[], jsonb) from authenticated;
revoke all on function public.publishing_newsletter_finalize_send(
    text, text, text, text, timestamptz, timestamptz, text[], jsonb) from service_role;
grant execute on function public.publishing_newsletter_finalize_send(
    text, text, text, text, timestamptz, timestamptz, text[], jsonb) to authenticated;

-- Close the unfenced-detail path: the pre-#975 7-argument
-- signature (Boolean-only fence, caller detail verbatim) is no
-- longer executable by the dispatch routes once this file lands.
revoke all on function public.publishing_newsletter_finalize_send(
    text, text, text, text, timestamptz, timestamptz, text[]) from authenticated;

-- ---------------------------------------------------------------------------
-- Claim: parent lock first + re-open a completed parent (P1-B).
-- Guards otherwise verbatim from #955 (closed unknown never
-- claimable; lease from the DB clock at the claim instant).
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
declare
    v_send_id text;
    v_parent_status text;
    v_now timestamptz;
    v_claimed publishing_newsletter_deliveries%rowtype;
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

    -- Resolve the parent (send_id is immutable), then lock it
    -- BEFORE the delivery row -- the same order finalize uses.
    select d.send_id into v_send_id
      from publishing_newsletter_deliveries d
     where d.owner_id = p_owner_id
       and d.id = p_delivery_id;
    if not found then
        return;
    end if;
    select s.status into v_parent_status
      from publishing_newsletter_sends s
     where s.owner_id = p_owner_id
       and s.id = v_send_id
       for update;
    if not found then
        return;
    end if;

    v_now := clock_timestamp();
    update publishing_newsletter_deliveries d
       set claim_token = p_claim_token,
           claimed_at = v_now,
           claim_expires_at = v_now + interval '10 minutes',
           updated_at = v_now
     where d.owner_id = p_owner_id
       and d.id = p_delivery_id
       and d.status in ('queued', 'failed', 'unknown')
       and d.attempts = p_expected_attempts
       and d.attempts < 3
       and d.no_further_attempt_reason is null
       and (d.claim_token is null or d.claim_expires_at <= v_now)
    returning d.* into v_claimed;
    if not found then
        return;
    end if;

    -- Reverse-order repair: a sibling finalize may have completed
    -- the parent while this Retry was paused before its claim.
    -- A live claim must never sit under "completed".
    if v_parent_status = 'completed' then
        update publishing_newsletter_sends s
           set status = 'sending',
               detail = 'Sending — a delivery was claimed after this send had been marked completed; completion will be re-verified when it settles.',
               updated_at = v_now
         where s.owner_id = p_owner_id
           and s.id = v_send_id;
    end if;

    return next v_claimed;
    return;
end;
$$;

-- ---------------------------------------------------------------------------
-- Handoff: parent lock first + re-open a completed parent (P1-B).
-- Guards otherwise verbatim from #955 (bound ownership, attempt
-- counted once per claim token, closed unknown never handed off).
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
declare
    v_send_id text;
    v_parent_status text;
    v_now timestamptz;
    v_handed_off publishing_newsletter_deliveries%rowtype;
begin
    if p_owner_id is null or length(trim(p_owner_id)) = 0
       or not has_workspace_access(p_owner_id) then
        raise exception 'PUB_FORBIDDEN: You do not have access to this workspace.';
    end if;
    if p_delivery_id is null or length(trim(p_delivery_id)) = 0
       or p_claim_token is null or length(trim(p_claim_token)) = 0 then
        raise exception 'PUB_INVALID: Delivery and claim token are required.';
    end if;

    select d.send_id into v_send_id
      from publishing_newsletter_deliveries d
     where d.owner_id = p_owner_id
       and d.id = p_delivery_id;
    if not found then
        return;
    end if;
    select s.status into v_parent_status
      from publishing_newsletter_sends s
     where s.owner_id = p_owner_id
       and s.id = v_send_id
       for update;
    if not found then
        return;
    end if;

    v_now := clock_timestamp();
    update publishing_newsletter_deliveries d
       set status = 'unknown',
           attempts = d.attempts + 1,
           provider_handoff_at = v_now,
           provider_handoff_token = p_claim_token,
           claim_expires_at = v_now + interval '10 minutes',
           detail = 'Handed to the mail provider — outcome not recorded yet.',
           updated_at = v_now
     where d.owner_id = p_owner_id
       and d.id = p_delivery_id
       and d.claim_token = p_claim_token
       and d.claim_expires_at > v_now
       and d.status in ('queued', 'failed', 'unknown')
       and d.attempts < 3
       and d.no_further_attempt_reason is null
       and d.provider_handoff_token is distinct from p_claim_token
    returning d.* into v_handed_off;
    if not found then
        return;
    end if;

    -- The provider call is about to be live; the parent must not
    -- read "completed" while it is (same repair as claim).
    if v_parent_status = 'completed' then
        update publishing_newsletter_sends s
           set status = 'sending',
               detail = 'Sending — a delivery was handed to the mail provider after this send had been marked completed; completion will be re-verified when it settles.',
               updated_at = v_now
         where s.owner_id = p_owner_id
           and s.id = v_send_id;
    end if;

    return next v_handed_off;
    return;
end;
$$;

revoke all on function public.publishing_newsletter_claim_delivery(text, text, integer, text) from public;
revoke all on function public.publishing_newsletter_claim_delivery(text, text, integer, text) from anon;
grant execute on function public.publishing_newsletter_claim_delivery(text, text, integer, text) to authenticated;

revoke all on function public.publishing_newsletter_handoff_delivery(text, text, text) from public;
revoke all on function public.publishing_newsletter_handoff_delivery(text, text, text) from anon;
grant execute on function public.publishing_newsletter_handoff_delivery(text, text, text) to authenticated;
