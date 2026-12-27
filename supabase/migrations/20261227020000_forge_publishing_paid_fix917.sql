-- FORGE Publishing fix-forward #917 (ChatGPT NEEDS CHANGES Dec 27,
-- 2026, 2 P1s) -- paid gate stays OFF; FILE ONLY, applying needs
-- Jason's separate word (after 20261226220000, in timestamp order).
--
-- P1-1 stale webhook restores revoked access: distinct events can
-- arrive out of order; event-id dedupe alone let a delayed Jan 1
-- checkout completion overwrite a Jan 31 deletion. Fix: the
-- projection carries Stripe event.created; publishing_apply_
-- stripe_event compares it atomically (advisory lock per member +
-- row lock) against last_event_created and refuses stale writes
-- (older, undated-over-dated, or same-second re-grant over a
-- revocation). A checkout completion never erases a known period
-- end/cancellation for the same subscription, and its null period
-- grants only inside provisional_until (bounded 24h), mirrored in
-- publishing_member_bundle. Legitimate re-subscribe = new
-- subscription id + newer event, applies normally.
--
-- P1-2 checkout double-subscription: one durable intent per
-- member (publishing_checkout_intents, partial unique index on
-- open intents). publishing_reserve_checkout_intent refuses
-- already-subscribed/comped/suppressed members, reuses the open
-- intent (same Stripe idempotency key) across lost responses and
-- parallel POSTs, and expires stale intents so a fresh link can
-- be reserved after expiry. Completed/expired sessions close the
-- intent via the webhook projection. No two payable intents for
-- one member can exist at once.

alter table publishing_subscriptions
    add column if not exists provisional_until timestamptz;
alter table publishing_subscriptions
    add column if not exists last_event_created bigint;
alter table publishing_subscriptions
    add column if not exists last_event_id text;

create table if not exists publishing_checkout_intents (
    owner_id text not null,
    id text not null,
    member_id text not null,
    tier_id text not null,
    billing_interval text not null check (billing_interval in ('monthly', 'yearly')),
    status text not null default 'reserved'
        check (status in ('reserved', 'created', 'completed', 'expired', 'superseded')),
    idempotency_key text not null unique,
    stripe_session_id text,
    checkout_url text,
    expires_at timestamptz not null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, member_id)
        references publishing_members(owner_id, id) on delete cascade,
    foreign key (owner_id, tier_id)
        references publishing_tiers(owner_id, id) on delete cascade
);

-- THE one-subscription guard: at most one OPEN intent per member.
create unique index if not exists idx_publishing_checkout_intents_one_open
    on publishing_checkout_intents(owner_id, member_id)
    where status in ('reserved', 'created');
create index if not exists idx_publishing_checkout_intents_session
    on publishing_checkout_intents(stripe_session_id)
    where stripe_session_id is not null;

alter table publishing_checkout_intents enable row level security;
alter table publishing_checkout_intents force row level security;
revoke all on table publishing_checkout_intents from public;
revoke all on table publishing_checkout_intents from anon;
grant select on table publishing_checkout_intents to authenticated;
drop policy if exists "publishing_checkout_intents_owner_select"
    on publishing_checkout_intents;
create policy "publishing_checkout_intents_owner_select"
    on publishing_checkout_intents
    for select to authenticated
    using (has_workspace_access(owner_id));

-- Reserve/reuse the member's one checkout intent. Owner-authenticated
-- (workspace check inside); the advisory lock + partial unique
-- index make parallel POSTs converge on one intent/key.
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
  -- Expire stale open intents, freeing the slot.
  update publishing_checkout_intents
     set status = 'expired', updated_at = now()
   where owner_id = p_owner_id and member_id = p_member_id
     and status in ('reserved', 'created') and expires_at <= now();
  select * into v_intent from publishing_checkout_intents
   where owner_id = p_owner_id and member_id = p_member_id
     and status in ('reserved', 'created')
   for update;
  if found then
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

-- Record the Stripe session for a reserved intent. A racing second
-- record keeps the first session (same idempotency key means Stripe
-- returned the same session anyway).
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

-- Member bundle: identical to 20261226220000 except active+null
-- period opens only inside provisional_until (#917 P1).
create or replace function public.publishing_member_bundle(p_owner_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_uid uuid := auth.uid();
  v_email text;
  v_confirmed timestamptz;
  v_member publishing_members%rowtype;
  v_paid boolean := false;
  v_empty jsonb := jsonb_build_object(
    'member', null, 'posts', '[]'::jsonb,
    'tags', '[]'::jsonb, 'authors', '[]'::jsonb);
begin
  if v_uid is null then
    return v_empty;
  end if;
  -- Canonical email + confirmation from auth.users (private-financing
  -- claim pattern); an unconfirmed email proves nothing about the
  -- inbox, so it cannot unlock a member row.
  select lower(btrim(coalesce(u.email, auth.jwt() ->> 'email'))),
         u.email_confirmed_at
    into v_email, v_confirmed
    from auth.users u
   where u.id = v_uid
   limit 1;
  if v_email is null or v_email = '' or v_confirmed is null then
    return v_empty;
  end if;

  select m.*
    into v_member
    from publishing_members m
   where m.owner_id = p_owner_id
     and m.status in ('free', 'comped', 'paid')
     and m.unsubscribed_at is null
     and m.suppressed_at is null
     and (m.auth_user_id = v_uid
          or (m.auth_user_id is null and lower(m.email) = v_email))
   order by (m.auth_user_id = v_uid) desc
   limit 1;
  if not found then
    return v_empty;
  end if;

  -- Bind the proven identity so a later member-email edit by the owner
  -- does not silently transfer reading to a different inbox. A clash
  -- (this auth user already bound to another row here) leaves the row
  -- unbound; the email match above still governs this read.
  if v_member.auth_user_id is null then
    begin
      update publishing_members
         set auth_user_id = v_uid, updated_at = now()
       where owner_id = v_member.owner_id and id = v_member.id
         and auth_user_id is null;
    exception when unique_violation then
      null;
    end;
  end if;

  -- Paid access (slice 5 + #917 fix): comped always; paid only with a
  -- live subscription -- active (period future, or null period only
  -- inside bounded provisional_until), or past_due /
  -- canceled still inside the paid period. Canceled/expired lose
  -- paid posts immediately at period end; free never sees them.
  if v_member.status = 'comped' then
    v_paid := true;
  elsif v_member.status = 'paid' then
    select exists (
      select 1
      from publishing_subscriptions s
      where s.owner_id = p_owner_id
        and s.member_id = v_member.id
        and (
          (s.status = 'active'
            and ((s.current_period_end is not null
                  and s.current_period_end > now())
                 or (s.current_period_end is null
                     and s.provisional_until is not null
                     and s.provisional_until > now())))
          or (s.status in ('past_due', 'canceled')
              and s.current_period_end is not null
              and s.current_period_end > now())
        )
    ) into v_paid;
  end if;

  return (
    with visible_posts as (
      select *
      from publishing_posts
      where owner_id = p_owner_id
        and status = 'published'
        and (visibility in ('public', 'members')
             or (visibility = 'paid' and v_paid))
        and published_at is not null
        and published_at <= now()
    )
    select jsonb_build_object(
      'member', jsonb_build_object(
        'name', v_member.name, 'status', v_member.status,
        'has_paid_access', v_paid),
      'posts', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', p.id,
            'kind', p.kind,
            'title', p.title,
            'slug', p.slug,
            'body_markdown', p.body_markdown,
            'excerpt', p.excerpt,
            'feature_image_url', p.feature_image_url,
            'status', p.status,
            'visibility', p.visibility,
            'published_at', p.published_at,
            'meta_title', p.meta_title,
            'meta_description', p.meta_description,
            'canonical_url', p.canonical_url,
            'og_image_url', p.og_image_url,
            'created_at', p.created_at,
            'updated_at', p.updated_at,
            'tag_ids', coalesce((
              select jsonb_agg(pt.tag_id order by pt.tag_id)
              from publishing_post_tags pt
              where pt.owner_id = p.owner_id and pt.post_id = p.id
            ), '[]'::jsonb),
            'author_ids', coalesce((
              select jsonb_agg(pa.author_id order by pa.sort_order, pa.author_id)
              from publishing_post_authors pa
              where pa.owner_id = p.owner_id and pa.post_id = p.id
            ), '[]'::jsonb)
          )
          order by p.published_at desc
        )
        from visible_posts p
      ), '[]'::jsonb),
      'tags', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', t.id, 'name', t.name, 'slug', t.slug,
            'color', t.color, 'description', t.description
          )
          order by t.name
        )
        from publishing_tags t
        where t.owner_id = p_owner_id
          and exists (
            select 1
            from publishing_post_tags pt
            join visible_posts p
              on p.owner_id = pt.owner_id and p.id = pt.post_id
            where pt.owner_id = t.owner_id and pt.tag_id = t.id
          )
      ), '[]'::jsonb),
      'authors', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', a.id, 'display_name', a.display_name,
            'slug', a.slug, 'bio', a.bio
          )
          order by a.display_name
        )
        from publishing_authors a
        where a.owner_id = p_owner_id
          and exists (
            select 1
            from publishing_post_authors pa
            join visible_posts p
              on p.owner_id = pa.owner_id and p.id = pa.post_id
            where pa.owner_id = a.owner_id and pa.author_id = a.id
          )
      ), '[]'::jsonb)
    )
  );
end;
$$;


revoke all on function public.publishing_member_bundle(text) from public;
revoke all on function public.publishing_member_bundle(text) from anon;
grant execute on function public.publishing_member_bundle(text) to authenticated;

-- Webhook projection, replaced: event-id dedupe PLUS ordering
-- guard, period/cancellation preservation, intent close-out.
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
       and status in ('reserved', 'created')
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
       and status in ('reserved', 'created')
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
