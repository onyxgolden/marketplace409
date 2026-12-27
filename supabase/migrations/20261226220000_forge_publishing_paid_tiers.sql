-- FORGE Publishing slice 5 (Muse lane, Jason Dec 26, 2026) -- paid
-- tiers via Stripe subscriptions. Design reference: Ghost (MIT)
-- tier/member shape only -- no code copied. MONEY LANE, gates OFF:
-- checkout refuses unless FORGE_PUBLISHING_PAID_ENABLED is exactly
-- "true" (zero Stripe calls while off), no live keys/prices are
-- configured by this migration, and nothing here charges anyone.
-- Stripe test-mode shapes only until Jason's separate words for
-- live keys, price creation, gate flip, and applying this file.
--
-- Access rule (mirrored in src/domains/publishing/paidTiers.js):
-- comped members read paid posts; paid members read them only with
-- a live subscription (active, or past_due/canceled still inside
-- the paid period -- past_due keeps access until period end while
-- Stripe retries the card; canceled loses access immediately at
-- period end; expired/incomplete never open). Free members get
-- public+members only. member.status 'paid' is written ONLY by the
-- webhook projection below, never by hand (API refuses it).
--
-- Surfaces:
--   * publishing_tiers -- owner CRUD, forced RLS,
--     has_workspace_access(owner_id), anon/public revoked. Stripe
--     product/price ids nullable until Jason creates them.
--   * publishing_subscriptions -- one projection row per member,
--     owner SELECT only (webhook service role writes), composite
--     FKs to members/tiers; deleting a tier keeps past subscription
--     records tier-less; deleting a member removes its projection
--     (the Stripe subscription itself is NOT canceled by that --
--     cancel in Stripe first; flagged in the UI delete words).
--   * publishing_stripe_webhook_events -- event-id primary key is
--     the dedupe: a replayed delivery inserts nothing and grants
--     nothing twice. Payload stored minimal (the verified event).
--   * publishing_member_bundle -- replaced: paid visibility opens
--     per the rule above, has_paid_access returned for the JS
--     re-filter. Still authenticated-only; anon cannot call it.
--   * publishing_apply_stripe_event -- security definer, EXECUTE
--     for service_role ONLY. The webhook route verifies the Stripe
--     signature before calling, so the projection cannot be driven
--     through PostgREST directly. Comped is never downgraded.
--
-- FILE ONLY -- applying to production needs Jason's separate word.

-- Member status gains 'paid' (webhook-written only; comped stays).
alter table publishing_members
    drop constraint if exists publishing_members_status_check;
alter table publishing_members
    add constraint publishing_members_status_check
    check (status in ('free', 'comped', 'paid'));

create table if not exists publishing_tiers (
    owner_id text not null,
    id text not null,
    name text not null check (length(trim(name)) > 0),
    description text,
    monthly_cents integer not null check (monthly_cents > 0),
    yearly_cents integer check (yearly_cents is null or yearly_cents > 0),
    currency text not null default 'usd' check (currency ~ '^[a-z]{3}$'),
    stripe_product_id text,
    stripe_monthly_price_id text,
    stripe_yearly_price_id text,
    active boolean not null default true,
    sort_order integer not null default 0 check (sort_order >= 0),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id)
);

create table if not exists publishing_subscriptions (
    owner_id text not null,
    id text not null,
    member_id text not null,
    tier_id text,
    stripe_customer_id text,
    stripe_subscription_id text,
    status text not null default 'incomplete'
        check (status in ('active', 'past_due', 'canceled', 'expired', 'incomplete')),
    current_period_end timestamptz,
    cancel_at_period_end boolean not null default false,
    canceled_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, member_id)
        references publishing_members(owner_id, id)
        on delete cascade,
    foreign key (owner_id, tier_id)
        references publishing_tiers(owner_id, id)
        on delete set null (tier_id)
);

-- One projection row per member; one row per Stripe subscription.
create unique index if not exists idx_publishing_subscriptions_owner_member_unique
    on publishing_subscriptions(owner_id, member_id);
create unique index if not exists idx_publishing_subscriptions_owner_stripe_unique
    on publishing_subscriptions(owner_id, stripe_subscription_id)
    where stripe_subscription_id is not null;
create index if not exists idx_publishing_subscriptions_owner_tier
    on publishing_subscriptions(owner_id, tier_id, status);

create table if not exists publishing_stripe_webhook_events (
    stripe_event_id text primary key,
    owner_id text,
    event_type text not null,
    payload jsonb not null default '{}'::jsonb,
    processed_at timestamptz not null default now()
);

alter table publishing_tiers enable row level security;
alter table publishing_tiers force row level security;
alter table publishing_subscriptions enable row level security;
alter table publishing_subscriptions force row level security;
alter table publishing_stripe_webhook_events enable row level security;
alter table publishing_stripe_webhook_events force row level security;

revoke all on table publishing_tiers from public;
revoke all on table publishing_tiers from anon;
grant select, insert, update, delete on table publishing_tiers to authenticated;
revoke all on table publishing_subscriptions from public;
revoke all on table publishing_subscriptions from anon;
-- Read-only for owners: subscription state is Stripe's truth,
-- projected by the webhook; hand edits would fake paid access.
grant select on table publishing_subscriptions to authenticated;
revoke all on table publishing_stripe_webhook_events from public;
revoke all on table publishing_stripe_webhook_events from anon;
grant select on table publishing_stripe_webhook_events to authenticated;

drop policy if exists "publishing_tiers_owner_all" on publishing_tiers;
create policy "publishing_tiers_owner_all" on publishing_tiers
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "publishing_subscriptions_owner_select"
    on publishing_subscriptions;
create policy "publishing_subscriptions_owner_select"
    on publishing_subscriptions
    for select to authenticated
    using (has_workspace_access(owner_id));

drop policy if exists "publishing_stripe_webhook_events_owner_select"
    on publishing_stripe_webhook_events;
create policy "publishing_stripe_webhook_events_owner_select"
    on publishing_stripe_webhook_events
    for select to authenticated
    using (owner_id is not null and has_workspace_access(owner_id));

-- ---------------------------------------------------------------------------
-- Member bundle: public+members for proven members, paid only with
-- comped status or a live subscription (see header rule).
-- ---------------------------------------------------------------------------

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

  -- Paid access (slice 5): comped always; paid only with a live
  -- subscription -- active (period end null or future), or past_due /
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
            and (s.current_period_end is null
                 or s.current_period_end > now()))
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

-- ---------------------------------------------------------------------------
-- Webhook projection: service_role only, called by the signature-
-- verifying webhook route. Event-id insert is the dedupe gate: a
-- replay returns duplicate=true and changes nothing.
-- ---------------------------------------------------------------------------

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
  v_status text := coalesce(p_projection ->> 'status', 'incomplete');
  v_member_status text := coalesce(p_projection ->> 'memberStatus', 'free');
  v_inserted text;
  v_member_status_now text;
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
  if v_tier is not null and not exists (
    select 1 from publishing_tiers
     where owner_id = v_owner and id = v_tier
  ) then
    v_tier := null;
  end if;

  insert into publishing_subscriptions (
    owner_id, id, member_id, tier_id, stripe_customer_id,
    stripe_subscription_id, status, current_period_end,
    cancel_at_period_end, canceled_at, created_at, updated_at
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
    current_period_end = excluded.current_period_end,
    cancel_at_period_end = excluded.cancel_at_period_end,
    canceled_at = excluded.canceled_at,
    updated_at = now();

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
