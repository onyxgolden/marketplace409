-- FORGE Publishing slice 3 (Muse lane, Jason Dec 26, 2026) -- free
-- members: member list, gated signup, members-only visibility, CSV
-- member import, CRM contact link. Design reference: Ghost (MIT)
-- member shape only -- no code copied. NO email send (slice 4), NO
-- paid tiers/Stripe (slice 5, money lane): status is free/comped only
-- and paid-visibility posts stay hidden for everyone.
--
-- Identity, no second auth system: a member is an email on one
-- workspace's list. Members-only reading requires a signed-in FORGE
-- account whose CONFIRMED email matches the member row, or a member
-- row already bound to that auth user (auth_user_id, claimed on first
-- proven read). Unsubscribed/suppressed members lose members-only
-- reading immediately; the fields are also the slice-4 email guard.
--
-- Surfaces:
--   * publishing_members / publishing_member_import_batches -- forced
--     RLS, has_workspace_access(owner_id), anon/public revoked.
--   * publishing_member_bundle(owner_id) -- security definer, EXECUTE
--     for authenticated only (anon cannot even call it). Returns
--     published + due public+members posts ONLY to a proven member of
--     that exact workspace; non-members, other-workspace members,
--     unconfirmed emails, and unsubscribed/suppressed members get an
--     empty bundle (no existence oracle). The public bundle (slice 2)
--     is unchanged and carries no member data.
--   * publishing_member_signup(owner_id, email, name) -- security
--     definer, EXECUTE for service_role ONLY. The app route is the
--     sole caller and checks the signup gate
--     (FORGE_PUBLISHING_SIGNUP_ENABLED exactly "true" + pinned
--     FORGE_PUBLISHING_OWNER_ID + honeypot) before calling, so the
--     env gate cannot be bypassed through PostgREST directly.
--     Duplicate email inserts nothing and never reactivates an
--     unsubscribed/suppressed member.
--
-- CRM link: crm_contacts has the composite (owner_id, id) PK, so
-- crm_contact_id is a real composite FK (linkage pattern): a member
-- can never point at another workspace's contact, and deleting the
-- contact clears the link (member survives). Requires the CRM
-- contacts migration (20261224230000, applied Dec 25) first.
--
-- CSV import (CRM pattern): import batches audit each confirmed
-- import; import_row_fingerprint under a partial unique index makes
-- re-importing the same rows skip instead of duplicating. Deleting a
-- batch clears the reference; members and fingerprints survive.
--
-- FILE ONLY -- applying to production needs Jason's separate word.

create table if not exists publishing_member_import_batches (
    owner_id text not null,
    id text not null,
    file_name text not null check (length(trim(file_name)) > 0),
    file_fingerprint text not null,
    row_count integer not null default 0 check (row_count >= 0),
    imported_count integer not null default 0 check (imported_count >= 0),
    error_count integer not null default 0 check (error_count >= 0),
    duplicate_count integer not null default 0 check (duplicate_count >= 0),
    created_at timestamptz not null default now(),
    primary key (owner_id, id),
    check (imported_count + error_count + duplicate_count <= row_count)
);

create table if not exists publishing_members (
    owner_id text not null,
    id text not null,
    email text not null
        check (email = lower(btrim(email)))
        check (email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
    name text,
    status text not null default 'free'
        check (status in ('free', 'comped')),
    source text not null default 'manual'
        check (source in ('manual', 'signup', 'import')),
    notes text,
    auth_user_id uuid,
    crm_contact_id text,
    subscribed_at timestamptz not null default now(),
    unsubscribed_at timestamptz,
    suppressed_at timestamptz,
    suppression_reason text,
    import_batch_id text,
    import_row_fingerprint text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, crm_contact_id)
        references crm_contacts(owner_id, id)
        on delete set null (crm_contact_id),
    foreign key (owner_id, import_batch_id)
        references publishing_member_import_batches(owner_id, id)
        on delete set null (import_batch_id),
    check (suppression_reason is null or suppressed_at is not null)
);

-- One member row per email per workspace, case-insensitively (email is
-- stored lowercased; the expression index is the guarantee either way).
create unique index if not exists idx_publishing_members_owner_email_unique
    on publishing_members(owner_id, lower(email));
-- One member row per auth user per workspace; one per CRM contact.
create unique index if not exists idx_publishing_members_owner_auth_user_unique
    on publishing_members(owner_id, auth_user_id)
    where auth_user_id is not null;
create unique index if not exists idx_publishing_members_owner_crm_contact_unique
    on publishing_members(owner_id, crm_contact_id)
    where crm_contact_id is not null;
-- Import duplicate guard; hand-entered rows (null) never collide.
create unique index if not exists idx_publishing_members_owner_fingerprint_unique
    on publishing_members(owner_id, import_row_fingerprint)
    where import_row_fingerprint is not null;
create index if not exists idx_publishing_members_owner_status
    on publishing_members(owner_id, status, subscribed_at desc);

alter table publishing_members enable row level security;
alter table publishing_members force row level security;
alter table publishing_member_import_batches enable row level security;
alter table publishing_member_import_batches force row level security;

revoke all on table publishing_members from public;
revoke all on table publishing_members from anon;
grant select, insert, update, delete on table publishing_members to authenticated;
revoke all on table publishing_member_import_batches from public;
revoke all on table publishing_member_import_batches from anon;
grant select, insert, update, delete on table publishing_member_import_batches to authenticated;

drop policy if exists "publishing_members_owner_all" on publishing_members;
create policy "publishing_members_owner_all" on publishing_members
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "publishing_member_import_batches_owner_all"
    on publishing_member_import_batches;
create policy "publishing_member_import_batches_owner_all"
    on publishing_member_import_batches
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

-- ---------------------------------------------------------------------------
-- Member bundle: public+members published+due, proven members only.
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
     and m.status in ('free', 'comped')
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

  return (
    with visible_posts as (
      select *
      from publishing_posts
      where owner_id = p_owner_id
        and status = 'published'
        and visibility in ('public', 'members')
        and published_at is not null
        and published_at <= now()
    )
    select jsonb_build_object(
      'member', jsonb_build_object(
        'name', v_member.name, 'status', v_member.status),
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
-- Signup insert: service_role only, called by the gated app route.
-- ---------------------------------------------------------------------------

create or replace function public.publishing_member_signup(
  p_owner_id text, p_email text, p_name text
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
  insert into publishing_members
    (owner_id, id, email, name, status, source, subscribed_at)
  values
    (p_owner_id, 'publishing_member_' || gen_random_uuid()::text,
     v_email, v_name, 'free', 'signup', now())
  on conflict (owner_id, lower(email)) do nothing
  returning id into v_id;
  -- created=false covers already-member, unsubscribed, and suppressed
  -- alike: signup never reactivates and the route answers identically,
  -- so the form is not an email-existence oracle.
  return jsonb_build_object('created', v_id is not null);
end;
$$;

revoke all on function public.publishing_member_signup(text, text, text) from public;
revoke all on function public.publishing_member_signup(text, text, text) from anon;
revoke all on function public.publishing_member_signup(text, text, text) from authenticated;
grant execute on function public.publishing_member_signup(text, text, text) to service_role;
