-- FORGE Publishing #972 residual fix-forward (Muse lane, Dec 28/29,
-- 2026) -- the whole-send completion write was unfenced against the
-- delivery snapshot it was computed from (ChatGPT post-merge
-- re-review of #972, NEEDS CHANGES; Claude filing
-- pr972-residual-unfenced-completion-write-needschanges-dec28).
-- FORGE_PUBLISHING_EMAIL_ENABLED stays OFF; nothing sends.
--
-- What was wrong: dispatchNewsletterSend's tail read the full
-- delivery set, computed completed/queued from that snapshot, then
-- wrote the parent with a bare UPDATE ... WHERE owner_id AND id.
-- A concurrent Retry claiming + handing off another delivery
-- between the read and the write (attempts bumped to the cap,
-- status unknown, live claim, provider call in flight) was
-- clobbered to "completed" over its live claim -- the #970
-- predicate classified every row it was GIVEN correctly, but the
-- row set went stale between read and write. The no-pending
-- reconciliation branch also wrote status/updated_at without
-- detail, so a stale "still being sent" detail survived a status
-- correction.
--
-- Fix, database-enforced:
--   * publishing_newsletter_finalize_send performs the aggregate
--     parent update in ONE transaction that first locks the parent
--     send row FOR UPDATE, then every delivery row of the send
--     FOR UPDATE (id order), and only then evaluates the
--     outstanding predicate and writes status+detail together.
--     The locks are the fence, not decoration: a bare
--     UPDATE ... WHERE NOT EXISTS (outstanding) under READ
--     COMMITTED still evaluates its subquery on the statement
--     snapshot, so a claim committing mid-statement could slip
--     past it. With the delivery rows locked, a concurrent claim
--     either committed before the lock (visible to the predicate)
--     or waits on the row lock until this transaction commits.
--     The parent FOR UPDATE lock also blocks inserting a new
--     delivery into the send mid-finalize (the deliveries ->
--     sends foreign key takes FOR KEY SHARE on the parent row,
--     which conflicts with FOR UPDATE).
--   * The outstanding predicate replicates the dispatcher's JS
--     isOutstanding exactly, evaluated on the DATABASE clock at
--     write time: queued; retryable unknown (unknown, attempts
--     under the cap of 3, no no-further-attempt closure); or a
--     live claim (token present, expiry null -- corrupt, fail
--     closed as held -- or unexpired) on a queued/failed/unknown
--     row with no closure, where a FOREIGN live claim is
--     outstanding even at the cap (#970: handoff counted the
--     final attempt before the provider call) but the caller's
--     OWN retained lease is outstanding only under the cap (its
--     provider call already settled). Own claim tokens are passed
--     in by the caller; every other token is foreign.
--   * The write is conditioned on the desired status still
--     matching reality at write time: "completed" applies only
--     when nothing is outstanding, "queued" only when something
--     is. On mismatch nothing is written and the function returns
--     applied=false with the current status and the outstanding
--     flag, so the caller re-reads, re-decides, and retries
--     (bounded; then it leaves the parent queued, fail closed).
--   * Owner scoping inside the function: has_workspace_access
--     (p_owner_id) plus owner_id on every row touched, the same
--     contract as the #938/#955 claim RPCs. EXECUTE is granted to
--     authenticated only -- the dispatch/retry routes call this
--     through the authenticated client (exactly like the claim
--     RPCs), so service_role-only would make every finalize fail
--     permission-denied and strand sends queued forever.
--     public/anon/service_role are explicitly revoked first
--     (ambient default ACLs auto-grant EXECUTE on new functions;
--     see 20260912020000), then authenticated is granted.
--   * Dispatcher code (same PR) routes every aggregate parent
--     write (dispatch tail, missing-identity branch, no-pending
--     reconciliation) through this RPC with status AND detail
--     derived from one authoritative re-read per attempt. If the
--     RPC is missing (this file unapplied: PGRST202/42883 class)
--     it fails closed -- parent left queued, never a blind
--     "completed" write.
--
-- Timestamp 20261229010000 is this lane's assigned slot (next free
-- after 20261228260000). Apply AFTER
-- 20261228243000_forge_publishing_newsletter_unknown_preserved_fix955.sql
-- (claim fields from 20261228100000/#938 and
-- no_further_attempt_reason from #955 are read here).
--
-- FILE ONLY -- applying to production needs Jason's separate word.

create or replace function public.publishing_newsletter_finalize_send(
    p_owner_id text,
    p_send_id text,
    p_desired_status text,
    p_detail text,
    p_dispatched_at timestamptz,
    p_updated_at timestamptz,
    p_own_claim_tokens text[]
)
returns table(applied boolean, send_status text, outstanding boolean)
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    v_current_status text;
    v_outstanding boolean;
    v_now timestamptz;
begin
    if p_owner_id is null or length(trim(p_owner_id)) = 0
       or not has_workspace_access(p_owner_id) then
        raise exception 'PUB_FORBIDDEN: You do not have access to this workspace.';
    end if;
    if p_send_id is null or length(trim(p_send_id)) = 0
       or p_desired_status not in ('queued', 'completed')
       or p_detail is null or length(trim(p_detail)) = 0 then
        raise exception 'PUB_INVALID: Send, desired status (queued/completed), and detail are required.';
    end if;

    -- Fence, part 1: lock the parent row. Serializes concurrent
    -- finalizes and blocks new-delivery inserts (FK key-share).
    select s.status into v_current_status
      from publishing_newsletter_sends s
     where s.owner_id = p_owner_id
       and s.id = p_send_id
       for update;
    if not found then
        return query select false, null::text, false;
        return;
    end if;

    -- Fence, part 2: lock every delivery row of the send (id order
    -- so two finalizes cannot deadlock each other). A concurrent
    -- claim/handoff/outcome update on any of these rows either
    -- committed before its lock was taken (and is visible below)
    -- or waits until this transaction commits.
    perform 1
      from publishing_newsletter_deliveries d
     where d.owner_id = p_owner_id
       and d.send_id = p_send_id
     order by d.id
       for update;

    -- Outstanding predicate, evaluated at write time on the
    -- database clock, replicating the dispatcher's isOutstanding:
    -- queued, retryable unknown, or a live claim that is foreign
    -- (any attempts, cap included) or our own under the cap.
    v_now := clock_timestamp();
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

    -- Conditioned write: the desired status must still match the
    -- delivery set as it stands under the locks. Mismatch writes
    -- nothing; the caller re-reads, re-decides, and retries.
    if (p_desired_status = 'completed' and v_outstanding)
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
    text, text, text, text, timestamptz, timestamptz, text[]) from public;
revoke all on function public.publishing_newsletter_finalize_send(
    text, text, text, text, timestamptz, timestamptz, text[]) from anon;
revoke all on function public.publishing_newsletter_finalize_send(
    text, text, text, text, timestamptz, timestamptz, text[]) from authenticated;
revoke all on function public.publishing_newsletter_finalize_send(
    text, text, text, text, timestamptz, timestamptz, text[]) from service_role;
grant execute on function public.publishing_newsletter_finalize_send(
    text, text, text, text, timestamptz, timestamptz, text[]) to authenticated;
