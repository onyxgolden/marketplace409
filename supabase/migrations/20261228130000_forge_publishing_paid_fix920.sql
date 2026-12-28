-- FORGE Publishing fix-forward #920 (ChatGPT post-merge NEEDS
-- CHANGES Dec 28, 2026, P1 duplicate-payment window) -- paid gate
-- stays OFF; FILE ONLY, applying needs Jason's separate word (after
-- 20261227020000, in timestamp order). No paid activation, no real
-- Stripe charge or provider call is made by this migration.
--
-- Defect: publishing_reserve_checkout_intent treated local
-- expires_at <= now() as proof the prior checkout intent was no
-- longer payable / had not paid. A member completing session A
-- just before expiry with the signed completion/subscription
-- events delayed freed the slot at expiry+1, minted B under a
-- different idempotency key, and both could charge. The event
-- ordering guard cannot undo two Stripe subscriptions.
--
-- Fix: local expiry now parks the intent in the durable
-- settlement_unknown state, which still occupies the member's one
-- slot (partial unique index). The slot is released only by
--   * an authoritative provider reconciliation recorded through
--     publishing_reconcile_checkout_intent (service_role only, so
--     an owner-authenticated caller cannot forge a release):
--     expired+unpaid releases, paid settles + projects the
--     subscription so reserve stays blocked on the projection; or
--   * a signed webhook (checkout.session.completed closes the
--     intent completed; checkout.session.expired releases it).
-- Anything else -- no recorded session, provider read failure,
-- complete-but-unpaid async pending -- stays settlement_unknown
-- and no second payable link can be reserved.
--
-- Also: publishing_record_checkout_session onto a
-- settlement_unknown intent stores the session id/url for later
-- reconciliation but still returns intent_closed (the route must
-- refuse success; it never falls back to the unrecorded
-- session.url). Backfill: the latest locally-expired intent per
-- member with no open intent and no live subscription is parked
-- settlement_unknown, since pre-#920 local expiry proved nothing;
-- authoritative reconciliation or a signed webhook releases it.

alter table publishing_checkout_intents
    add column if not exists settlement_unknown_at timestamptz;
alter table publishing_checkout_intents
    add column if not exists reconciled_at timestamptz;
alter table publishing_checkout_intents
    add column if not exists reconciliation_outcome text
        check (reconciliation_outcome in ('paid', 'expired_unpaid'));
alter table publishing_checkout_intents
    add column if not exists stripe_subscription_id text;

alter table publishing_checkout_intents
    drop constraint if exists publishing_checkout_intents_status_check;
alter table publishing_checkout_intents
    add constraint publishing_checkout_intents_status_check
    check (status in ('reserved', 'created', 'settlement_unknown',
                      'completed', 'expired', 'superseded'));

drop index if exists idx_publishing_checkout_intents_one_open;

-- Backfill (see header): latest expired intent per member only,
-- and only where nothing open/live already governs the slot.
update publishing_checkout_intents i
   set status = 'settlement_unknown',
       settlement_unknown_at = coalesce(i.settlement_unknown_at, now()),
       updated_at = now()
 where i.status = 'expired'
   and i.id = (
     select i2.id from publishing_checkout_intents i2
      where i2.owner_id = i.owner_id and i2.member_id = i.member_id
        and i2.status = 'expired'
      order by i2.expires_at desc, i2.created_at desc, i2.id desc
      limit 1)
   and not exists (
     select 1 from publishing_checkout_intents o
      where o.owner_id = i.owner_id and o.member_id = i.member_id
        and o.status in ('reserved', 'created', 'settlement_unknown'))
   and not exists (
     select 1 from publishing_subscriptions s
      where s.owner_id = i.owner_id and s.member_id = i.member_id
        and (s.status in ('active', 'past_due', 'incomplete')
             or (s.status = 'canceled'
                 and s.current_period_end is not null
                 and s.current_period_end > now())));

-- THE one-subscription guard, widened: settlement_unknown still
-- occupies the member's one slot until authoritatively settled.
create unique index if not exists idx_publishing_checkout_intents_one_open
    on publishing_checkout_intents(owner_id, member_id)
    where status in ('reserved', 'created', 'settlement_unknown');

-- Reserve/reuse, replaced (#920): an open intent past local expiry
-- is parked settlement_unknown and returned as such -- never
-- expired-and-replaced on the timestamp alone.
create or replace function public.publishing_reserve_checkout_intent(
  p_owner_id text,
  p_member_id text,
  p_tier_id text,
  p_interval text
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_member publishing_members%rowtype;
  v_tier publishing_tiers%rowtype;
  v_intent publishing_checkout_intents%rowtype;
  v_live boolean;
begin
  if not has_workspace_access(p_owner_id) then
    return jsonb_build_object('outcome', 'forbidden');
  end if;
  if p_interval not in ('monthly', 'yearly') then
    return jsonb_build_object('outcome', 'bad_interval');
  end if;
  perform pg_advisory_xact_lock(
    hashtextextended(p_owner_id || ':' || p_member_id, 917));
  select * into v_member from publishing_members
   where owner_id = p_owner_id and id = p_member_id for update;
  if not found then
    return jsonb_build_object('outcome', 'unknown_member');
  end if;
  select * into v_tier from publishing_tiers
   where owner_id = p_owner_id and id = p_tier_id;
  if not found then
    return jsonb_build_object('outcome', 'unknown_tier');
  end if;
  if not v_tier.active then
    return jsonb_build_object('outcome', 'tier_archived');
  end if;
  if v_member.status = 'comped' then
    return jsonb_build_object('outcome', 'comped');
  end if;
  if v_member.unsubscribed_at is not null
     or v_member.suppressed_at is not null then
    return jsonb_build_object('outcome', 'suppressed');
  end if;
  -- Already subscribed (or paid-through canceled / mid-checkout
  -- incomplete): no second payable link, ever.
  select exists (
    select 1 from publishing_subscriptions s
     where s.owner_id = p_owner_id and s.member_id = p_member_id
       and (s.status in ('active', 'past_due', 'incomplete')
            or (s.status = 'canceled'
                and s.current_period_end is not null
                and s.current_period_end > now()))
  ) into v_live;
  if v_live then
    return jsonb_build_object('outcome', 'already_subscribed');
  end if;
  select * into v_intent from publishing_checkout_intents
   where owner_id = p_owner_id and member_id = p_member_id
     and status in ('reserved', 'created', 'settlement_unknown')
   for update;
  if found then
    -- #920: local expiry is not settlement proof. Park and block;
    -- only provider reconciliation or a signed webhook releases.
    if v_intent.status in ('reserved', 'created')
       and v_intent.expires_at <= now() then
      update publishing_checkout_intents
         set status = 'settlement_unknown',
             settlement_unknown_at = now(), updated_at = now()
       where owner_id = p_owner_id and id = v_intent.id
       returning * into v_intent;
    end if;
    if v_intent.status = 'settlement_unknown' then
      return jsonb_build_object(
        'outcome', 'settlement_unknown',
        'intent_id', v_intent.id,
        'tier_id', v_intent.tier_id,
        'billing_interval', v_intent.billing_interval,
        'checkout_url', v_intent.checkout_url,
        'stripe_session_id', v_intent.stripe_session_id,
        'reconciliation_outcome', v_intent.reconciliation_outcome,
        'expires_at', v_intent.expires_at);
    end if;
    if v_intent.tier_id <> p_tier_id
       or v_intent.billing_interval <> p_interval then
      return jsonb_build_object(
        'outcome', 'intent_conflict',
        'intent_id', v_intent.id,
        'expires_at', v_intent.expires_at);
    end if;
    return jsonb_build_object(
      'outcome', 'reuse',
      'intent_id', v_intent.id,
      'idempotency_key', v_intent.idempotency_key,
      'checkout_url', v_intent.checkout_url,
      'stripe_session_id', v_intent.stripe_session_id,
      'expires_at', v_intent.expires_at);
  end if;
  insert into publishing_checkout_intents (
    owner_id, id, member_id, tier_id, billing_interval, status,
    idempotency_key, expires_at)
  values (
    p_owner_id,
    'publishing_intent_' || md5(random()::text || clock_timestamp()::text || p_member_id),
    p_member_id, p_tier_id, p_interval, 'reserved',
    'publishing-checkout-' || md5(random()::text || clock_timestamp()::text || p_tier_id),
    now() + interval '24 hours')
  returning * into v_intent;
  return jsonb_build_object(
    'outcome', 'reserved',
    'intent_id', v_intent.id,
    'idempotency_key', v_intent.idempotency_key,
    'checkout_url', null,
    'stripe_session_id', null,
    'expires_at', v_intent.expires_at);
end;
$$;

revoke all on function public.publishing_reserve_checkout_intent(text, text, text, text) from public;
revoke all on function public.publishing_reserve_checkout_intent(text, text, text, text) from anon;
grant execute on function public.publishing_reserve_checkout_intent(text, text, text, text) to authenticated;

-- Record the Stripe session, replaced (#920): recording onto a
-- settlement_unknown intent stores the session for reconciliation
-- but still returns intent_closed -- success is never reported for
-- a link outside the open durable intent.
create or replace function public.publishing_record_checkout_session(
  p_owner_id text,
  p_intent_id text,
  p_session_id text,
  p_checkout_url text
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_intent publishing_checkout_intents%rowtype;
begin
  if not has_workspace_access(p_owner_id) then
    return jsonb_build_object('outcome', 'forbidden');
  end if;
  select * into v_intent from publishing_checkout_intents
   where owner_id = p_owner_id and id = p_intent_id for update;
  if not found then
    return jsonb_build_object('outcome', 'unknown_intent');
  end if;
  if v_intent.status = 'settlement_unknown' then
    if v_intent.stripe_session_id is null then
      update publishing_checkout_intents
         set stripe_session_id = p_session_id,
             checkout_url = p_checkout_url, updated_at = now()
       where owner_id = p_owner_id and id = p_intent_id;
    end if;
    return jsonb_build_object('outcome', 'intent_closed',
      'status', v_intent.status);
  end if;
  if v_intent.status not in ('reserved', 'created') then
    return jsonb_build_object('outcome', 'intent_closed',
      'status', v_intent.status);
  end if;
  if v_intent.stripe_session_id is not null
     and v_intent.stripe_session_id <> p_session_id then
    return jsonb_build_object('outcome', 'reuse',
      'checkout_url', v_intent.checkout_url,
      'stripe_session_id', v_intent.stripe_session_id);
  end if;
  update publishing_checkout_intents
     set status = 'created', stripe_session_id = p_session_id,
         checkout_url = p_checkout_url, updated_at = now()
   where owner_id = p_owner_id and id = p_intent_id;
  return jsonb_build_object('outcome', 'recorded',
    'checkout_url', p_checkout_url, 'stripe_session_id', p_session_id);
end;
$$;

revoke all on function public.publishing_record_checkout_session(text, text, text, text) from public;
revoke all on function public.publishing_record_checkout_session(text, text, text, text) from anon;
grant execute on function public.publishing_record_checkout_session(text, text, text, text) to authenticated;

-- Authoritative settlement of a parked intent (#920).
-- service_role ONLY: the checkout route calls this after reading
-- the prior session from Stripe; an owner-authenticated caller
-- must not be able to forge an expired_unpaid release.
--   expired_unpaid -> intent expired, slot released ('released').
--   paid           -> with a subscription payload, project it and
--                     close the intent completed ('settlement_paid');
--                     without one, stay settlement_unknown marked
--                     paid -- blocked, never released on a guess.
create or replace function public.publishing_reconcile_checkout_intent(
  p_owner_id text,
  p_intent_id text,
  p_session_id text,
  p_outcome text,
  p_subscription jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_intent publishing_checkout_intents%rowtype;
  v_member_status text;
  v_sub_status text := coalesce(p_subscription ->> 'status', 'incomplete');
  v_period_end timestamptz :=
    nullif(p_subscription ->> 'currentPeriodEnd', '')::timestamptz;
begin
  if p_outcome not in ('paid', 'expired_unpaid') then
    return jsonb_build_object('outcome', 'bad_outcome');
  end if;
  select * into v_intent from publishing_checkout_intents
   where owner_id = p_owner_id and id = p_intent_id;
  if not found then
    return jsonb_build_object('outcome', 'unknown_intent');
  end if;
  perform pg_advisory_xact_lock(
    hashtextextended(p_owner_id || ':' || v_intent.member_id, 917));
  select * into v_intent from publishing_checkout_intents
   where owner_id = p_owner_id and id = p_intent_id for update;
  if v_intent.stripe_session_id is null
     or v_intent.stripe_session_id <> p_session_id then
    return jsonb_build_object('outcome', 'session_mismatch');
  end if;
  if v_intent.status not in ('reserved', 'created', 'settlement_unknown') then
    return jsonb_build_object('outcome', 'intent_closed',
      'status', v_intent.status);
  end if;

  if p_outcome = 'expired_unpaid' then
    update publishing_checkout_intents
       set status = 'expired', reconciliation_outcome = 'expired_unpaid',
           reconciled_at = now(), updated_at = now()
     where owner_id = p_owner_id and id = p_intent_id;
    return jsonb_build_object('outcome', 'released',
      'intent_id', p_intent_id);
  end if;

  -- Paid. Without a subscription id there is nothing safe to
  -- project: stay parked, marked paid, slot still occupied.
  if nullif(btrim(coalesce(
       p_subscription ->> 'stripeSubscriptionId', '')), '') is null then
    update publishing_checkout_intents
       set status = 'settlement_unknown',
           settlement_unknown_at = coalesce(settlement_unknown_at, now()),
           reconciliation_outcome = 'paid',
           reconciled_at = now(), updated_at = now()
     where owner_id = p_owner_id and id = p_intent_id;
    return jsonb_build_object('outcome', 'settlement_paid',
      'intent_id', p_intent_id, 'projected', false);
  end if;
  if v_sub_status not in ('active', 'past_due', 'canceled', 'expired', 'incomplete') then
    v_sub_status := 'incomplete';
  end if;
  insert into publishing_subscriptions (
    owner_id, id, member_id, tier_id, stripe_customer_id,
    stripe_subscription_id, status, current_period_end,
    cancel_at_period_end, canceled_at, provisional_until,
    created_at, updated_at
  ) values (
    p_owner_id,
    'publishing_subscription_' || v_intent.member_id,
    v_intent.member_id,
    v_intent.tier_id,
    nullif(p_subscription ->> 'stripeCustomerId', ''),
    p_subscription ->> 'stripeSubscriptionId',
    v_sub_status,
    v_period_end,
    coalesce((p_subscription ->> 'cancelAtPeriodEnd')::boolean, false),
    nullif(p_subscription ->> 'canceledAt', '')::timestamptz,
    case when v_period_end is null and v_sub_status = 'active'
      then now() + interval '24 hours' end,
    now(), now()
  )
  on conflict (owner_id, member_id) do update set
    tier_id = coalesce(excluded.tier_id, publishing_subscriptions.tier_id),
    stripe_customer_id = coalesce(
      excluded.stripe_customer_id, publishing_subscriptions.stripe_customer_id),
    stripe_subscription_id = excluded.stripe_subscription_id,
    status = excluded.status,
    current_period_end = coalesce(
      excluded.current_period_end, publishing_subscriptions.current_period_end),
    cancel_at_period_end = excluded.cancel_at_period_end,
    canceled_at = excluded.canceled_at,
    provisional_until = case
      when coalesce(excluded.current_period_end,
                    publishing_subscriptions.current_period_end)
           is not null then null
      else excluded.provisional_until end,
    updated_at = now();
  select status into v_member_status from publishing_members
   where owner_id = p_owner_id and id = v_intent.member_id;
  if v_member_status is not null and v_member_status <> 'comped' then
    update publishing_members
       set status = case
             when v_sub_status in ('active', 'past_due', 'incomplete')
               or (v_sub_status = 'canceled'
                   and v_period_end is not null and v_period_end > now())
             then 'paid' else 'free' end,
           updated_at = now()
     where owner_id = p_owner_id and id = v_intent.member_id;
  end if;
  update publishing_checkout_intents
     set status = 'completed', reconciliation_outcome = 'paid',
         stripe_subscription_id = p_subscription ->> 'stripeSubscriptionId',
         reconciled_at = now(), updated_at = now()
   where owner_id = p_owner_id and id = p_intent_id;
  return jsonb_build_object('outcome', 'settlement_paid',
    'intent_id', p_intent_id, 'projected', true);
end;
$$;

revoke all on function public.publishing_reconcile_checkout_intent(text, text, text, text, jsonb) from public;
revoke all on function public.publishing_reconcile_checkout_intent(text, text, text, text, jsonb) from anon;
revoke all on function public.publishing_reconcile_checkout_intent(text, text, text, text, jsonb) from authenticated;
grant execute on function public.publishing_reconcile_checkout_intent(text, text, text, text, jsonb) to service_role;

-- Webhook projection, replaced (#920): identical to
-- 20261227020000 except signed completion/expiry also closes a
-- settlement_unknown intent -- a signed provider event is
-- authoritative settlement, local expiry alone never was.
create or replace function public.publishing_apply_stripe_event(
  p_event_id text,
  p_event_type text,
  p_payload jsonb,
  p_projection jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_owner text := nullif(btrim(coalesce(p_projection ->> 'ownerId', '')), '');
  v_member text := nullif(btrim(coalesce(p_projection ->> 'memberId', '')), '');
  v_tier text := nullif(btrim(coalesce(p_projection ->> 'tierId', '')), '');
  v_intent text := nullif(btrim(coalesce(p_projection ->> 'intentId', '')), '');
  v_session text := nullif(btrim(coalesce(p_projection ->> 'stripeSessionId', '')), '');
  v_status text := coalesce(p_projection ->> 'status', 'incomplete');
  v_member_status text := coalesce(p_projection ->> 'memberStatus', 'free');
  v_created bigint := nullif(p_projection ->> 'eventCreated', '')::bigint;
  v_inserted text;
  v_member_status_now text;
  v_existing publishing_subscriptions%rowtype;
  v_same_sub boolean;
begin
  if p_event_id is null or btrim(p_event_id) = '' then
    raise exception 'A Stripe event id is required.' using errcode = '22023';
  end if;
  if v_status not in ('active', 'past_due', 'canceled', 'expired', 'incomplete') then
    v_status := 'incomplete';
  end if;
  if v_member_status not in ('paid', 'free') then
    v_member_status := 'free';
  end if;
  -- Serialize per member so concurrent deliveries order atomically.
  if v_owner is not null and v_member is not null then
    perform pg_advisory_xact_lock(
      hashtextextended(v_owner || ':' || v_member, 917));
  end if;

  insert into publishing_stripe_webhook_events
    (stripe_event_id, owner_id, event_type, payload, processed_at)
  values
    (p_event_id, v_owner, coalesce(p_event_type, 'unknown'),
     coalesce(p_payload, '{}'::jsonb), now())
  on conflict (stripe_event_id) do nothing
  returning stripe_event_id into v_inserted;
  if v_inserted is null then
    return jsonb_build_object('duplicate', true, 'applied', false);
  end if;

  if v_owner is null or v_member is null then
    return jsonb_build_object(
      'duplicate', false, 'applied', false, 'reason', 'unknown_member');
  end if;
  select status into v_member_status_now
    from publishing_members
   where owner_id = v_owner and id = v_member;
  if not found then
    return jsonb_build_object(
      'duplicate', false, 'applied', false, 'reason', 'unknown_member');
  end if;

  -- Intent-only events (checkout.session.expired) free the slot and
  -- never touch subscription state.
  if coalesce((p_projection ->> 'intentOnly')::boolean, false) then
    update publishing_checkout_intents
       set status = 'expired', updated_at = now()
     where owner_id = v_owner and member_id = v_member
       and status in ('reserved', 'created', 'settlement_unknown')
       and (id = v_intent or stripe_session_id = v_session);
    return jsonb_build_object('duplicate', false, 'applied', true);
  end if;

  if v_tier is not null and not exists (
    select 1 from publishing_tiers
     where owner_id = v_owner and id = v_tier
  ) then
    v_tier := null;
  end if;

  select * into v_existing from publishing_subscriptions
   where owner_id = v_owner and member_id = v_member for update;

  -- ORDERING GUARD (#917 P1): stale distinct events change nothing.
  if found and v_existing.last_event_created is not null
     and (v_created is null
          or v_created < v_existing.last_event_created
          or (v_created = v_existing.last_event_created
              and v_member_status = 'paid'
              and v_existing.status in ('canceled', 'expired'))) then
    return jsonb_build_object(
      'duplicate', false, 'applied', false, 'reason', 'stale_event');
  end if;

  v_same_sub := found
    and v_existing.stripe_subscription_id is not null
    and v_existing.stripe_subscription_id
        = nullif(p_projection ->> 'stripeSubscriptionId', '');

  insert into publishing_subscriptions (
    owner_id, id, member_id, tier_id, stripe_customer_id,
    stripe_subscription_id, status, current_period_end,
    cancel_at_period_end, canceled_at, provisional_until,
    last_event_created, last_event_id, created_at, updated_at
  ) values (
    v_owner,
    'publishing_subscription_' || v_member,
    v_member,
    v_tier,
    nullif(p_projection ->> 'stripeCustomerId', ''),
    nullif(p_projection ->> 'stripeSubscriptionId', ''),
    v_status,
    nullif(p_projection ->> 'currentPeriodEnd', '')::timestamptz,
    coalesce((p_projection ->> 'cancelAtPeriodEnd')::boolean, false),
    nullif(p_projection ->> 'canceledAt', '')::timestamptz,
    nullif(p_projection ->> 'provisionalUntil', '')::timestamptz,
    v_created,
    p_event_id,
    now(), now()
  )
  on conflict (owner_id, member_id) do update set
    tier_id = coalesce(excluded.tier_id, publishing_subscriptions.tier_id),
    stripe_customer_id = coalesce(
      excluded.stripe_customer_id, publishing_subscriptions.stripe_customer_id),
    stripe_subscription_id = coalesce(
      excluded.stripe_subscription_id,
      publishing_subscriptions.stripe_subscription_id),
    status = excluded.status,
    -- Same subscription: never erase a known period/cancellation
    -- with a null from a less authoritative event.
    current_period_end = case when v_same_sub
      then coalesce(excluded.current_period_end,
                    publishing_subscriptions.current_period_end)
      else excluded.current_period_end end,
    cancel_at_period_end = excluded.cancel_at_period_end,
    canceled_at = case when v_same_sub
      then coalesce(excluded.canceled_at,
                    publishing_subscriptions.canceled_at)
      else excluded.canceled_at end,
    provisional_until = case
      when coalesce(excluded.current_period_end,
                    case when v_same_sub
                      then publishing_subscriptions.current_period_end end)
           is not null then null
      else excluded.provisional_until end,
    last_event_created = coalesce(excluded.last_event_created,
                                  publishing_subscriptions.last_event_created),
    last_event_id = excluded.last_event_id,
    updated_at = now();

  -- Close the checkout intent this completion came from.
  if p_event_type = 'checkout.session.completed' then
    update publishing_checkout_intents
       set status = 'completed', updated_at = now()
     where owner_id = v_owner and member_id = v_member
       and status in ('reserved', 'created', 'settlement_unknown')
       and (id = v_intent or stripe_session_id = v_session);
  end if;

  -- Comped is the owner's gift; Stripe events never downgrade it.
  if v_member_status_now <> 'comped' then
    update publishing_members
       set status = v_member_status, updated_at = now()
     where owner_id = v_owner and id = v_member;
  end if;

  return jsonb_build_object('duplicate', false, 'applied', true);
end;
$$;

revoke all on function public.publishing_apply_stripe_event(text, text, jsonb, jsonb) from public;
revoke all on function public.publishing_apply_stripe_event(text, text, jsonb, jsonb) from anon;
revoke all on function public.publishing_apply_stripe_event(text, text, jsonb, jsonb) from authenticated;
grant execute on function public.publishing_apply_stripe_event(text, text, jsonb, jsonb) to service_role;
