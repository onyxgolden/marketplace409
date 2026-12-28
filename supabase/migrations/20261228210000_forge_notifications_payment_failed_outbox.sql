-- FORGE Notifications fix-forward (#939 post-merge re-review, Dec 28,
-- 2026) -- exact-event outbox/reconciliation + delivery claim.
--
-- The defect: recovery started one durable record too late. The
-- atomic queue RPC (20261228110000) closes the partial-plan gap once
-- it commits, but if it failed before commit -- or the subscriber
-- lookup itself failed -- no notification row and no recovery intent
-- existed. The webhook helper swallowed the failure, payment
-- processing settled, a settled-event redelivery is ignored by the
-- webhook route, and list_incomplete_payment_failed_notifications
-- starts FROM notifications, so the sweep could never see the
-- missing event/subscriber. Also, webhook and sweep shared a
-- read-then-dispatch helper with no delivery claim: plan uniqueness
-- is not serialization of provider calls.
--
-- The fix, in the database where the guarantees belong:
--   1. payment_failed_notification_outbox: one exact-event intent
--      row keyed (owner_id, provider_event_id), recorded BEFORE the
--      subscriber lookup and the queue RPC. It stays 'pending'
--      until every current owner subscriber's plan has converged;
--      the sweep lists pending intents and finishes them by exact
--      event, per-subscriber dedupe unchanged.
--   2. reconcile_settled_payment_failed_events(...): backstop for
--      the intent write itself failing. Settled
--      payment_intent.payment_failed webhook events (the
--      authoritative record the webhook already persisted) joined
--      to their rental payment (owner, amount, failure code) with
--      no outbox row get an intent inserted, bounded to a recent
--      window so enabling the gate never backfills ancient
--      failures. Reservation payments are excluded, matching the
--      webhook trigger.
--   3. claim_notification_email_delivery(...): atomic per-delivery
--      claim (token + expiry computed from the database clock at
--      the claim instant, never a batch-start timestamp) so webhook,
--      sweep, create, and retry cannot invoke the provider twice
--      for one row. Outcome writes are fenced by the token in the
--      application layer. An expired claim (crashed claimant) is
--      reclaimable; the deterministic delivery id keeps the
--      provider idempotency key stable across reclaim.
--   4. list_incomplete_payment_failed_notifications now also skips
--      queued email rows under a live claim.
--
-- Outbox/reconcile functions are service_role only (webhook/sweep
-- client). The claim function is also executable by authenticated
-- (create/retry routes dispatch as the owner) but refuses any owner
-- the caller has no workspace access to; anon/public get nothing.
-- Sending stays behind FORGE_NOTIFICATIONS_EMAIL_ENABLED (default
-- off) in the application layer -- this migration activates
-- nothing.
--
-- FILE ONLY -- applying this to production needs Jason's separate
-- word, same as slices 1+2 and the atomic-delivery migration
-- (20261225130000 / 20261225140000 / 20261228110000), which must be
-- applied first. Production untouched by this change.

create table if not exists payment_failed_notification_outbox (
    owner_id text not null,
    provider_event_id text not null check (length(trim(provider_event_id)) > 0),
    amount_cents bigint check (amount_cents is null or amount_cents >= 0),
    failure_code text,
    title text not null check (length(trim(title)) > 0),
    body text,
    link_path text check (link_path is null or link_path ~ '^/'),
    status text not null default 'pending'
        check (status in ('pending', 'completed')),
    attempts integer not null default 0 check (attempts >= 0),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    completed_at timestamptz,
    primary key (owner_id, provider_event_id),
    check (status <> 'completed' or completed_at is not null)
);

create index if not exists idx_payment_failed_outbox_pending
    on payment_failed_notification_outbox(created_at)
    where status = 'pending';

alter table payment_failed_notification_outbox enable row level security;
alter table payment_failed_notification_outbox force row level security;

revoke all on table payment_failed_notification_outbox from public;
revoke all on table payment_failed_notification_outbox from anon;
revoke all on table payment_failed_notification_outbox from authenticated;
grant select, insert, update on table payment_failed_notification_outbox to service_role;

alter table notification_deliveries
    add column if not exists claim_token text;
alter table notification_deliveries
    add column if not exists claim_expires_at timestamptz;

-- A claim is token+expiry together or neither; a half-claim would be
-- unreclaimable or unfenced.
do $$
begin
    if not exists (
        select 1 from pg_constraint
        where conname = 'notification_deliveries_claim_pair'
          and conrelid = 'notification_deliveries'::regclass
    ) then
        alter table notification_deliveries
            add constraint notification_deliveries_claim_pair
            check ((claim_token is null) = (claim_expires_at is null));
    end if;
end;
$$;

-- Record the exact-event intent. Idempotent: a replay or a racing
-- sweep keeps the first recorded content and status (a completed
-- intent is never resurrected to pending by a redelivery).
create or replace function public.record_payment_failed_notification_intent(
    p_owner_id text,
    p_provider_event_id text,
    p_amount_cents bigint,
    p_failure_code text,
    p_title text,
    p_body text,
    p_link_path text
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    v_row payment_failed_notification_outbox%rowtype;
    v_created boolean := false;
begin
    if coalesce(trim(p_owner_id), '') = ''
        or coalesce(trim(p_provider_event_id), '') = ''
        or coalesce(trim(p_title), '') = '' then
        raise exception 'record_payment_failed_notification_intent requires owner, provider event, and title';
    end if;

    insert into payment_failed_notification_outbox (
        owner_id, provider_event_id, amount_cents, failure_code,
        title, body, link_path, status
    ) values (
        p_owner_id, p_provider_event_id, p_amount_cents, p_failure_code,
        p_title, p_body, p_link_path, 'pending'
    )
    on conflict (owner_id, provider_event_id) do nothing
    returning * into v_row;

    if v_row.owner_id is not null then
        v_created := true;
    else
        select * into v_row
        from payment_failed_notification_outbox
        where owner_id = p_owner_id
          and provider_event_id = p_provider_event_id;
    end if;

    return jsonb_build_object(
        'created', v_created,
        'status', v_row.status,
        'owner_id', v_row.owner_id,
        'provider_event_id', v_row.provider_event_id
    );
end;
$$;

revoke all on function public.record_payment_failed_notification_intent(text, text, bigint, text, text, text, text) from public;
revoke all on function public.record_payment_failed_notification_intent(text, text, bigint, text, text, text, text) from anon;
revoke all on function public.record_payment_failed_notification_intent(text, text, bigint, text, text, text, text) from authenticated;
grant execute on function public.record_payment_failed_notification_intent(text, text, bigint, text, text, text, text) to service_role;

-- Pending intents, oldest first. Each sweep attempt bumps attempts
-- via complete/keep-pending bookkeeping in the application layer
-- only on completion; a still-pending row is simply listed again.
create or replace function public.list_pending_payment_failed_notification_outbox(
    p_limit integer default 100
)
returns jsonb
language sql
security definer
set search_path = public
set row_security = off
as $$
    select coalesce(jsonb_agg(to_jsonb(pending) order by pending.created_at), '[]'::jsonb)
    from (
        select owner_id, provider_event_id, amount_cents, failure_code,
               title, body, link_path, status, attempts, created_at
        from payment_failed_notification_outbox
        where status = 'pending'
        order by created_at, owner_id, provider_event_id
        limit least(greatest(coalesce(p_limit, 100), 1), 500)
    ) as pending;
$$;

revoke all on function public.list_pending_payment_failed_notification_outbox(integer) from public;
revoke all on function public.list_pending_payment_failed_notification_outbox(integer) from anon;
revoke all on function public.list_pending_payment_failed_notification_outbox(integer) from authenticated;
grant execute on function public.list_pending_payment_failed_notification_outbox(integer) to service_role;

-- Mark an intent converged. Only pending -> completed; completing an
-- already-completed intent is an idempotent no-op reporting false.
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

-- Backstop reconciliation from authoritative settled events: a
-- processed payment_intent.payment_failed webhook event whose
-- rental payment is failed, with no outbox intent yet, gets one.
-- Title/body mirror paymentFailedNotificationContent in
-- src/domains/notifications/notifications.js. Bounded by p_since so
-- historical failures are never backfilled when the gate opens.
-- p_dry_run counts without writing.
create or replace function public.reconcile_settled_payment_failed_events(
    p_limit integer default 100,
    p_since timestamptz default null,
    p_dry_run boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    v_since timestamptz := coalesce(p_since, now() - interval '7 days');
    v_count integer := 0;
begin
    if coalesce(p_dry_run, false) then
        select count(*)::integer into v_count
        from (
            select 1
            from payment_webhook_events e
            join rental_payments p
              on p.provider = 'stripe'
             and p.provider_mode = e.provider_mode
             and p.provider_payment_id = e.object_id
            where e.provider = 'stripe'
              and e.event_type = 'payment_intent.payment_failed'
              and e.status = 'processed'
              and e.processed_at >= v_since
              and p.status = 'failed'
              and p.id not like 'reservation_payment_%'
              and not exists (
                  select 1 from payment_failed_notification_outbox o
                  where o.owner_id = p.owner_id
                    and o.provider_event_id = e.provider_event_id
              )
            limit least(greatest(coalesce(p_limit, 100), 1), 500)
        ) as candidates;
        return jsonb_build_object('reconciled', 0, 'would_reconcile', v_count);
    end if;

    insert into payment_failed_notification_outbox (
        owner_id, provider_event_id, amount_cents, failure_code,
        title, body, link_path, status
    )
    select
        p.owner_id,
        e.provider_event_id,
        p.amount_cents,
        p.failure_code,
        'Payment failed: $' || to_char(p.amount_cents / 100.0, 'FM999999999990.00'),
        'A $' || to_char(p.amount_cents / 100.0, 'FM999999999990.00')
            || ' payment failed'
            || case when p.failure_code is not null
                    then ' (reason: ' || p.failure_code || ')'
                    else '' end
            || '. Open Rental to check the charge and follow up.',
        '/forge/rental',
        'pending'
    from payment_webhook_events e
    join rental_payments p
      on p.provider = 'stripe'
     and p.provider_mode = e.provider_mode
     and p.provider_payment_id = e.object_id
    where e.provider = 'stripe'
      and e.event_type = 'payment_intent.payment_failed'
      and e.status = 'processed'
      and e.processed_at >= v_since
      and p.status = 'failed'
      and p.id not like 'reservation_payment_%'
      and not exists (
          select 1 from payment_failed_notification_outbox o
          where o.owner_id = p.owner_id
            and o.provider_event_id = e.provider_event_id
      )
    order by e.processed_at, e.provider_event_id
    limit least(greatest(coalesce(p_limit, 100), 1), 500)
    on conflict (owner_id, provider_event_id) do nothing;
    get diagnostics v_count = row_count;
    return jsonb_build_object('reconciled', v_count, 'would_reconcile', v_count);
end;
$$;

revoke all on function public.reconcile_settled_payment_failed_events(integer, timestamptz, boolean) from public;
revoke all on function public.reconcile_settled_payment_failed_events(integer, timestamptz, boolean) from anon;
revoke all on function public.reconcile_settled_payment_failed_events(integer, timestamptz, boolean) from authenticated;
grant execute on function public.reconcile_settled_payment_failed_events(integer, timestamptz, boolean) to service_role;

-- Atomic delivery claim. Expiry is computed from the database clock
-- at the claim instant (clock_timestamp), so a slow batch can never
-- install an already-expired claim on a later row. Only queued or
-- failed email rows under the attempt cap (MAX_EMAIL_ATTEMPTS = 3 in
-- the domain) are claimable, and only when no live claim is held.
-- Authenticated callers (create/retry routes) may claim only their
-- own workspace's rows; the service role (webhook/sweep, auth.uid()
-- null) is trusted by grant, anon/public have no execute at all.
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

-- Incomplete scan, same signature as 20261228110000, plus: a queued
-- email row under a live delivery claim is being dispatched right
-- now and is not sweep work until the claim expires.
create or replace function public.list_incomplete_payment_failed_notifications(
    p_limit integer default 100,
    p_queued_before timestamptz default null
)
returns jsonb
language sql
security definer
set search_path = public
set row_security = off
as $$
    select coalesce(jsonb_agg(row_to_json(incomplete)::jsonb
        order by incomplete.created_at, incomplete.notification_id), '[]'::jsonb)
    from (
        select
            n.owner_id,
            n.id as notification_id,
            n.subscriber_id,
            n.dedupe_key,
            n.title,
            n.body,
            n.link_path,
            n.created_at,
            array(
                select channel
                from unnest(array['in_app', 'email']) with ordinality as c(channel, ord)
                where not exists (
                    select 1 from notification_deliveries d
                    where d.owner_id = n.owner_id
                      and d.notification_id = n.id
                      and d.channel = c.channel
                )
                order by c.ord
            ) as missing_channels,
            exists (
                select 1 from notification_deliveries d
                where d.owner_id = n.owner_id
                  and d.notification_id = n.id
                  and d.channel = 'email'
                  and d.status = 'queued'
                  and d.attempts = 0
                  and d.created_at <= coalesce(p_queued_before, now() - interval '15 minutes')
                  and (d.claim_expires_at is null or d.claim_expires_at <= now())
            ) as email_queued_unattempted
        from notifications n
        where n.category = 'payment_failed'
          and n.dedupe_key is not null
          and n.subscriber_id is not null
          and (
              not exists (
                  select 1 from notification_deliveries d
                  where d.owner_id = n.owner_id and d.notification_id = n.id
                    and d.channel = 'in_app'
              )
              or not exists (
                  select 1 from notification_deliveries d
                  where d.owner_id = n.owner_id and d.notification_id = n.id
                    and d.channel = 'email'
              )
              or exists (
                  select 1 from notification_deliveries d
                  where d.owner_id = n.owner_id and d.notification_id = n.id
                    and d.channel = 'email'
                    and d.status = 'queued'
                    and d.attempts = 0
                    and d.created_at <= coalesce(p_queued_before, now() - interval '15 minutes')
                    and (d.claim_expires_at is null or d.claim_expires_at <= now())
              )
          )
        order by n.created_at, n.id
        limit least(greatest(coalesce(p_limit, 100), 1), 500)
    ) as incomplete;
$$;

revoke all on function public.list_incomplete_payment_failed_notifications(integer, timestamptz) from public;
revoke all on function public.list_incomplete_payment_failed_notifications(integer, timestamptz) from anon;
revoke all on function public.list_incomplete_payment_failed_notifications(integer, timestamptz) from authenticated;
grant execute on function public.list_incomplete_payment_failed_notifications(integer, timestamptz) to service_role;
