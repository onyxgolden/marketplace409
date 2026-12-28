-- FORGE Publishing fix-forward #956 (ChatGPT post-merge NEEDS
-- CHANGES Dec 28, 2026, P1 legacy Checkout links) -- paid gate
-- stays OFF; FILE ONLY, applying needs Jason's separate word
-- (after 20261228210000, in timestamp order). No paid activation,
-- no real Stripe charge or provider call is made by this
-- migration.
--
-- Defect: rows recorded before #936 through the old authenticated
-- publishing_record_checkout_session carry a caller-supplied
-- session id + Stripe-hosted URL indistinguishable from a verified
-- recording. Reserve emitted that stored URL and the route handed
-- out any Stripe-hosted string with no provenance, exact-session,
-- or metadata check -- a hosted link for a different session is
-- still Stripe-hosted. The reuse-on-record branch likewise handed
-- out an older unverified association.
--
-- Fix, safe irrespective of installed data:
--   * Explicit verified provenance: session_provenance is stamped
--     'verified' ONLY by the service-role, metadata-bound record
--     path (#936). Existing rows default NULL = unknown, never
--     backfilled as verified.
--   * Reserve withholds the stored checkout_url unless provenance
--     is verified, and flags stored_checkout_unverified when an
--     unknown association exists (session id and/or URL) so the
--     route quarantines/reverifies instead of minting beside it.
--     The session id is still emitted so the route can reverify
--     the exact session (id + metadata + payable state) at the
--     provider and stamp provenance through the record path.
--   * Record: writing the bound session stamps provenance;
--     a DIFFERENT existing association is returned as reuse only
--     when its provenance is verified, otherwise
--     unverified_association with the stored URL withheld (the
--     route may hand out only a provider-reverified URL).
--   * Settlement_unknown recording stamps provenance the same way
--     and never overwrites a different stored session.

alter table publishing_checkout_intents
    add column if not exists session_provenance text
        check (session_provenance in ('verified'));
alter table publishing_checkout_intents
    add column if not exists session_verified_at timestamptz;

alter table publishing_checkout_intents
    drop constraint if exists
      publishing_checkout_intents_verified_session_check;
alter table publishing_checkout_intents
    add constraint publishing_checkout_intents_verified_session_check
    check (session_provenance is null
           or (stripe_session_id is not null
               and checkout_url is not null));

-- Reserve/reuse, replaced (#956): same one-open-intent semantics
-- as #920, but a stored URL is emitted only with verified
-- provenance; unknown associations are flagged, never handed out
-- and never silently replaced.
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
        'checkout_url', case
          when v_intent.session_provenance = 'verified'
          then v_intent.checkout_url end,
        'stripe_session_id', v_intent.stripe_session_id,
        'session_verified',
          coalesce(v_intent.session_provenance = 'verified', false),
        'stored_checkout_unverified',
          (v_intent.stripe_session_id is not null
           or v_intent.checkout_url is not null)
          and v_intent.session_provenance is distinct from 'verified',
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
      'checkout_url', case
        when v_intent.session_provenance = 'verified'
        then v_intent.checkout_url end,
      'stripe_session_id', v_intent.stripe_session_id,
      'session_verified',
        coalesce(v_intent.session_provenance = 'verified', false),
      'stored_checkout_unverified',
        (v_intent.stripe_session_id is not null
         or v_intent.checkout_url is not null)
        and v_intent.session_provenance is distinct from 'verified',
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
    'session_verified', false,
    'stored_checkout_unverified', false,
    'expires_at', v_intent.expires_at);
end;
$$;

revoke all on function public.publishing_reserve_checkout_intent(text, text, text, text) from public;
revoke all on function public.publishing_reserve_checkout_intent(text, text, text, text) from anon;
grant execute on function public.publishing_reserve_checkout_intent(text, text, text, text) to authenticated;

-- Record the Stripe session, replaced (#956): service_role ONLY,
-- identity-bound (as #936), and the ONLY writer of verified
-- provenance. A different existing association is handed back
-- only when already verified; an unverified one quarantines as
-- unverified_association with its stored URL withheld.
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
  if v_intent.member_id <> p_member_id
     or v_intent.tier_id <> p_tier_id
     or not public.publishing_metadata_bound(
          p_session_metadata, p_owner_id, v_intent.member_id,
          v_intent.tier_id, v_intent.id) then
    return jsonb_build_object('outcome', 'metadata_mismatch');
  end if;
  if v_intent.status = 'settlement_unknown' then
    if v_intent.stripe_session_id is null
       or v_intent.stripe_session_id = p_session_id then
      -- Trusted, metadata-bound write: stamp verified provenance.
      -- A different stored session is never overwritten.
      update publishing_checkout_intents
         set stripe_session_id = p_session_id,
             checkout_url = p_checkout_url,
             session_provenance = 'verified',
             session_verified_at = now(), updated_at = now()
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
    if v_intent.session_provenance = 'verified' then
      return jsonb_build_object('outcome', 'reuse',
        'checkout_url', v_intent.checkout_url,
        'stripe_session_id', v_intent.stripe_session_id,
        'session_verified', true);
    end if;
    -- #956 quarantine: unknown older association. Withhold its
    -- stored URL; the route may hand out only a URL it reverifies
    -- at the provider for this exact session id.
    return jsonb_build_object('outcome', 'unverified_association',
      'checkout_url', null,
      'stripe_session_id', v_intent.stripe_session_id,
      'session_verified', false);
  end if;
  update publishing_checkout_intents
     set status = 'created', stripe_session_id = p_session_id,
         checkout_url = p_checkout_url,
         session_provenance = 'verified',
         session_verified_at = now(), updated_at = now()
   where owner_id = p_owner_id and id = p_intent_id;
  return jsonb_build_object('outcome', 'recorded',
    'checkout_url', p_checkout_url, 'stripe_session_id', p_session_id,
    'session_verified', true);
end;
$$;

revoke all on function public.publishing_record_checkout_session(text, text, text, text, text, text, jsonb) from public;
revoke all on function public.publishing_record_checkout_session(text, text, text, text, text, text, jsonb) from anon;
revoke all on function public.publishing_record_checkout_session(text, text, text, text, text, text, jsonb) from authenticated;
grant execute on function public.publishing_record_checkout_session(text, text, text, text, text, text, jsonb) to service_role;
