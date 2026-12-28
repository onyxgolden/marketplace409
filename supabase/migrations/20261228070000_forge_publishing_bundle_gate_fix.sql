-- FORGE Publishing fix-forward #911/#914 (ChatGPT post-merge
-- re-review Dec 28, 2026, 2 P1s) -- gates stay OFF; FILE ONLY,
-- applying needs Jason's separate word (after 20261227020000, in
-- timestamp order).
--
-- P1 public gate bypass (#911): publishing_public_bundle(p_owner_id)
-- was SECURITY DEFINER with EXECUTE for anon/authenticated and a
-- caller-supplied owner, with no DB gate/pin -- a direct PostgREST
-- call returned a workspace's public posts while
-- FORGE_PUBLISHING_PUBLIC_ENABLED was OFF and/or that owner was not
-- the pinned publication. Fix: EXECUTE is service_role-only. The
-- server loader (src/lib/publishing/publicBlog.js) is the sole
-- caller and checks gate + FORGE_PUBLISHING_OWNER_ID pin + service
-- key before calling, so gate OFF / wrong publication cannot be
-- reached through PostgREST at all. Visibility rule unchanged.
--
-- P1 member read bypass (#914): publishing_member_bundle(p_owner_id)
-- was directly executable by authenticated users gate OFF / wrong
-- publication, returning member body and claiming identity. Fix:
-- the 1-arg function is dropped; the replacement takes
-- (p_owner_id, p_auth_user_id) and is service_role-only. The server
-- loader (src/lib/publishing/memberBlog.js) checks gate + pin,
-- verifies the viewer's session with auth.getUser(), and passes
-- that verified user id -- never a caller-supplied id. SQL then
-- re-proves everything it proved before against auth.users:
-- confirmed canonical email, member row of that exact workspace,
-- unsubscribed/suppressed denial, identity claim on first proven
-- read, paid only comped/live-subscription (#917 provisional rule
-- preserved verbatim). Nonmember/unconfirmed/suppressed get the
-- same empty bundle (no existence oracle).
--
-- Join abuse bound (#914, before signup activation): the signup
-- RPC gains a required p_ip_hash (server-side sha256 of the
-- edge-established address; raw IPs/emails of attempts are never
-- stored -- email is hashed in SQL) and hardcoded limits, checked
-- and recorded atomically under advisory locks in
-- publishing_signup_attempts: at most 5 attempts/hour per IP hash
-- and 3 attempts/hour per email hash per publication. Limits are
-- constants in SQL, never caller-supplied (the #918 lesson).
-- Attempts older than 24h are pruned on each call so the table
-- stays bounded. The old 3-arg signup signature is dropped, so no
-- un-rate-limited path remains. Consent: the join form/route now
-- require an explicit consent checkbox and state plainly that
-- joining does not verify the inbox (members-only reading needs a
-- signed-in account whose CONFIRMED email matches); the RPC stamps
-- consent_at on the created member row. No email is sent here.

-- ---------------------------------------------------------------------------
-- Public bundle: service_role only (body/visibility rule unchanged).
-- ---------------------------------------------------------------------------

revoke all on function public.publishing_public_bundle(text) from public;
revoke all on function public.publishing_public_bundle(text) from anon;
revoke all on function public.publishing_public_bundle(text) from authenticated;
grant execute on function public.publishing_public_bundle(text) to service_role;

-- ---------------------------------------------------------------------------
-- Member bundle: drop the authenticated-executable 1-arg form,
-- replace with the service_role-only server-verified form.
-- ---------------------------------------------------------------------------

drop function if exists public.publishing_member_bundle(text);

create function public.publishing_member_bundle(p_owner_id text, p_auth_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  -- Server-verified session user id (service_role-only caller);
  -- re-proven against auth.users below. Never end-caller supplied:
  -- anon/authenticated have no EXECUTE on this function at all.
  v_uid uuid := p_auth_user_id;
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
  select lower(btrim(u.email)),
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

revoke all on function public.publishing_member_bundle(text, uuid) from public;
revoke all on function public.publishing_member_bundle(text, uuid) from anon;
revoke all on function public.publishing_member_bundle(text, uuid) from authenticated;
grant execute on function public.publishing_member_bundle(text, uuid) to service_role;

-- ---------------------------------------------------------------------------
-- Signup: consent stamp + bounded, hardcoded rate limit.
-- ---------------------------------------------------------------------------

alter table publishing_members
    add column if not exists consent_at timestamptz;

create table if not exists publishing_signup_attempts (
    owner_id text not null,
    ip_hash text not null,
    email_hash text not null,
    attempted_at timestamptz not null default now()
);
create index if not exists idx_publishing_signup_attempts_ip
    on publishing_signup_attempts(owner_id, ip_hash, attempted_at desc);
create index if not exists idx_publishing_signup_attempts_email
    on publishing_signup_attempts(owner_id, email_hash, attempted_at desc);

alter table publishing_signup_attempts enable row level security;
alter table publishing_signup_attempts force row level security;
revoke all on table publishing_signup_attempts from public;
revoke all on table publishing_signup_attempts from anon;
revoke all on table publishing_signup_attempts from authenticated;
-- No policies and no grants: only the security-definer signup RPC
-- (running as the function owner) touches attempt rows.

drop function if exists public.publishing_member_signup(text, text, text);

create function public.publishing_member_signup(
  p_owner_id text, p_email text, p_name text, p_ip_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_name text := nullif(btrim(coalesce(p_name, '')), '');
  -- Missing/malformed IP hash collapses into one shared bucket, so
  -- the bound still holds instead of opening an unlimited path.
  v_ip_hash text := case
    when p_ip_hash ~ '^[0-9a-f]{64}$' then p_ip_hash else 'unknown' end;
  v_email_hash text;
  v_ip_count integer;
  v_email_count integer;
  v_id text;
begin
  if p_owner_id is null or btrim(p_owner_id) = '' then
    raise exception 'A publication is required.' using errcode = '22023';
  end if;
  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or length(v_email) > 254 then
    raise exception 'That email does not look right.' using errcode = '22023';
  end if;
  if v_name is not null and length(v_name) > 120 then
    raise exception 'Name is too long.' using errcode = '22023';
  end if;
  v_email_hash := encode(sha256(convert_to(v_email, 'UTF8')), 'hex');

  -- Serialize per publication+IP and per publication+email (fixed
  -- lock order) so parallel attempts cannot race past the counts.
  perform pg_advisory_xact_lock(
    hashtextextended(p_owner_id || ':ip:' || v_ip_hash, 914));
  perform pg_advisory_xact_lock(
    hashtextextended(p_owner_id || ':email:' || v_email_hash, 914));

  -- Bounded retention: attempts only matter for the last hour;
  -- prune this publication's rows older than 24h on every call.
  delete from publishing_signup_attempts
   where owner_id = p_owner_id
     and attempted_at < now() - interval '24 hours';

  select count(*) into v_ip_count
    from publishing_signup_attempts
   where owner_id = p_owner_id and ip_hash = v_ip_hash
     and attempted_at > now() - interval '1 hour';
  select count(*) into v_email_count
    from publishing_signup_attempts
   where owner_id = p_owner_id and email_hash = v_email_hash
     and attempted_at > now() - interval '1 hour';
  -- Hardcoded bounds (never caller-supplied): 5/hour per address,
  -- 3/hour per inbox. A refused attempt records nothing new, so
  -- the window drains on its own.
  if v_ip_count >= 5 or v_email_count >= 3 then
    return jsonb_build_object('created', false, 'rate_limited', true);
  end if;
  insert into publishing_signup_attempts (owner_id, ip_hash, email_hash)
  values (p_owner_id, v_ip_hash, v_email_hash);

  insert into publishing_members
    (owner_id, id, email, name, status, source, subscribed_at, consent_at)
  values
    (p_owner_id, 'publishing_member_' || gen_random_uuid()::text,
     v_email, v_name, 'free', 'signup', now(), now())
  on conflict (owner_id, lower(email)) do nothing
  returning id into v_id;
  -- created=false covers already-member, unsubscribed, and suppressed
  -- alike: signup never reactivates and the route answers identically,
  -- so the form is not an email-existence oracle.
  return jsonb_build_object(
    'created', v_id is not null, 'rate_limited', false);
end;
$$;

revoke all on function public.publishing_member_signup(text, text, text, text) from public;
revoke all on function public.publishing_member_signup(text, text, text, text) from anon;
revoke all on function public.publishing_member_signup(text, text, text, text) from authenticated;
grant execute on function public.publishing_member_signup(text, text, text, text) to service_role;
