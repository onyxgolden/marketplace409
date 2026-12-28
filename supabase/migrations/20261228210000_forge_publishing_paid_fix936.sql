-- FORGE Publishing fix-forward #936 (ChatGPT post-merge NEEDS
-- CHANGES Dec 28, 2026, P1 money boundary) -- paid gate stays OFF;
-- FILE ONLY, applying needs Jason's separate word (after
-- 20261228130000, in timestamp order). No paid activation, no real
-- Stripe charge or provider call is made by this migration.
--
-- Defect: publishing_record_checkout_session granted EXECUTE to
-- authenticated and accepted caller-supplied session id + URL, so
-- a workspace caller could plant an unrelated expired/unpaid
-- session (no Forge metadata) onto an intent whose real record was
-- lost; reconciliation then released the slot on that unrelated
-- session even if the real one had settled. Reconciliation also
-- accepted missing metadata and its subscription upsert had no
-- ordering fence against newer signed webhook projections.
--
-- Fix:
--   * Record path is service_role ONLY (old 4-arg function dropped)
--     and identity-bound: member/tier arguments and the provider
--     session metadata must positively match the intent row
--     (owner+member+tier+intent), the session id must be a Stripe
--     checkout id, and the URL must be Stripe-hosted provenance.
--   * Reconciliation (service_role only, as before) requires the
--     same positive exact metadata binding; legacy unbound
--     sessions stay settlement_unknown, never released.
--   * Reconciliation paid upsert is fenced: a snapshot stamped
--     before the provider read cannot overwrite a signed
--     projection with last_event_created at/after the snapshot
--     (or any signed projection when no snapshot stamp is given),
--     and cannot clobber a different live subscription. Fenced
--     reconciliation still closes the intent completed -- payment
--     is proven -- but touches neither subscription nor member.

-- Positive exact metadata binding, shared by record + reconcile.
create or replace function public.publishing_metadata_bound(
  p_metadata jsonb,
  p_owner_id text,
  p_member_id text,
  p_tier_id text,
  p_intent_id text
)
returns boolean
language sql
immutable
set search_path = public
as $$
  -- coalesce: a missing field makes the comparison NULL, and
  -- "if not null" is not true -- unbound must read as false.
  select coalesce(p_metadata is not null
     and nullif(btrim(coalesce(p_metadata ->> 'forge_owner_id', '')), '')
         = p_owner_id
     and nullif(btrim(coalesce(p_metadata ->> 'forge_member_id', '')), '')
         = p_member_id
     and nullif(btrim(coalesce(p_metadata ->> 'forge_tier_id', '')), '')
         = p_tier_id
     and nullif(btrim(coalesce(p_metadata ->> 'forge_intent_id', '')), '')
         = p_intent_id, false);
$$;

revoke all on function public.publishing_metadata_bound(jsonb, text, text, text, text) from public;
revoke all on function public.publishing_metadata_bound(jsonb, text, text, text, text) from anon;
revoke all on function public.publishing_metadata_bound(jsonb, text, text, text, text) from authenticated;
grant execute on function public.publishing_metadata_bound(jsonb, text, text, text, text) to service_role;

-- Record the Stripe session, replaced (#936): service_role ONLY,
-- identity-bound. The old authenticated 4-arg shape is dropped so
-- no caller-supplied session/URL path remains reachable.
drop function if exists public.publishing_record_checkout_session(text, text, text, text);

create or replace function public.publishing_record_checkout_session(
  p_owner_id text,
  p_intent_id text,
  p_member_id text,
  p_tier_id text,
  p_session_id text,
  p_checkout_url text,
  p_session_metadata jsonb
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
  -- Provider-result provenance: Stripe checkout id + Stripe-hosted
  -- URL only; anything else records nothing.
  if p_session_id is null or p_session_id !~ '^cs_[A-Za-z0-9_]+$'
     or p_checkout_url is null
     or p_checkout_url !~ '^https://checkout\.stripe\.com/c/pay/' then
    return jsonb_build_object('outcome', 'bad_session');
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
  -- Identity binding: arguments AND provider metadata must match
  -- the intent row exactly (owner+member+tier+intent). A lost
  -- record can only be filled by the session actually created for
  -- this intent, never an unrelated one.
  if v_intent.member_id <> p_member_id
     or v_intent.tier_id <> p_tier_id
     or not public.publishing_metadata_bound(
          p_session_metadata, p_owner_id, v_intent.member_id,
          v_intent.tier_id, v_intent.id) then
    return jsonb_build_object('outcome', 'metadata_mismatch');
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

revoke all on function public.publishing_record_checkout_session(text, text, text, text, text, text, jsonb) from public;
revoke all on function public.publishing_record_checkout_session(text, text, text, text, text, text, jsonb) from anon;
revoke all on function public.publishing_record_checkout_session(text, text, text, text, text, text, jsonb) from authenticated;
grant execute on function public.publishing_record_checkout_session(text, text, text, text, text, text, jsonb) to service_role;

-- Authoritative settlement of a parked intent, replaced (#936):
-- positive metadata binding + ordering fence (see header). Old
-- 5-arg shape dropped so no unbound call path remains.
drop function if exists public.publishing_reconcile_checkout_intent(text, text, text, text, jsonb);

create or replace function public.publishing_reconcile_checkout_intent(
  p_owner_id text,
  p_intent_id text,
  p_session_id text,
  p_outcome text,
  p_subscription jsonb default null,
  p_session_metadata jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_intent publishing_checkout_intents%rowtype;
  v_existing publishing_subscriptions%rowtype;
  v_fenced boolean := false;
  v_snapshot bigint :=
    nullif(p_subscription ->> 'snapshotAt', '')::bigint;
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
  -- #936 positive exact binding: a genuine read of an unrelated or
  -- legacy unbound session proves nothing about this intent.
  -- Missing/mismatched any of owner/member/tier/intent = no state
  -- change; the intent stays exactly as parked.
  if not public.publishing_metadata_bound(
       p_session_metadata, p_owner_id, v_intent.member_id,
       v_intent.tier_id, v_intent.id) then
    return jsonb_build_object('outcome', 'metadata_mismatch',
      'intent_id', p_intent_id);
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
  -- #936 ordering fence: never overwrite a signed projection that
  -- is newer than (or unprovably ordered against) this provider
  -- snapshot, and never clobber a DIFFERENT live subscription
  -- (exact subscription identity). The advisory lock above
  -- serializes vs publishing_apply_stripe_event, but a snapshot
  -- retrieved before a newer webhook landed is still stale when
  -- this runs second -- the fence is what stops the overwrite.
  -- Fenced: intent still closes completed (payment is proven by
  -- the bound session); subscription/member rows are untouched.
  select * into v_existing from publishing_subscriptions
   where owner_id = p_owner_id and member_id = v_intent.member_id
   for update;
  if found and (
       (v_existing.last_event_created is not null
        and (v_snapshot is null
             or v_existing.last_event_created >= v_snapshot))
       or (v_existing.stripe_subscription_id is not null
           and v_existing.stripe_subscription_id
               <> (p_subscription ->> 'stripeSubscriptionId')
           and (v_existing.status in ('active', 'past_due', 'incomplete')
                or (v_existing.status = 'canceled'
                    and v_existing.current_period_end is not null
                    and v_existing.current_period_end > now())))) then
    v_fenced := true;
  end if;
  if v_fenced then
    update publishing_checkout_intents
       set status = 'completed', reconciliation_outcome = 'paid',
           stripe_subscription_id = p_subscription ->> 'stripeSubscriptionId',
           reconciled_at = now(), updated_at = now()
     where owner_id = p_owner_id and id = p_intent_id;
    return jsonb_build_object('outcome', 'settlement_paid',
      'intent_id', p_intent_id, 'projected', false, 'fenced', true);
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
    canceled_at = case
      when publishing_subscriptions.stripe_subscription_id
           = excluded.stripe_subscription_id
      then coalesce(excluded.canceled_at,
                    publishing_subscriptions.canceled_at)
      else excluded.canceled_at end,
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

revoke all on function public.publishing_reconcile_checkout_intent(text, text, text, text, jsonb, jsonb) from public;
revoke all on function public.publishing_reconcile_checkout_intent(text, text, text, text, jsonb, jsonb) from anon;
revoke all on function public.publishing_reconcile_checkout_intent(text, text, text, text, jsonb, jsonb) from authenticated;
grant execute on function public.publishing_reconcile_checkout_intent(text, text, text, text, jsonb, jsonb) to service_role;
