-- FORGE Publishing slice 2 (Muse lane, Jason Dec 26, 2026) -- public
-- rendering read path for /blog (index/post/tag/author, RSS, sitemap).
--
-- The ONE new anon surface, kept as narrow as possible: base tables stay
-- anon-revoked (slice 1); anon may only EXECUTE
-- publishing_public_bundle(owner_id), a security-definer function whose
-- WHERE clause is the visibility rule -- status='published' AND
-- visibility='public' AND published_at <= now(). Drafts, scheduled
-- posts (even past their time, until flipped to published),
-- future-dated published posts, and members/paid posts are never
-- returned. Author email/user_id and every owner_id are excluded from
-- the payload; tags/authors appear only when attached to a public post.
-- The server re-checks the same rule in JS (filterPublicPosts) --
-- defense in depth, either layer alone stops a leak.
--
-- The public gate (FORGE_PUBLISHING_PUBLIC_ENABLED, default OFF) is an
-- app env flag: merged + applied is still not public until Jason flips
-- it, and the publication owner is pinned by FORGE_PUBLISHING_OWNER_ID
-- (slug is unique per owner, so the public site serves one workspace).
--
-- FILE ONLY -- applying to production needs Jason's separate word.

create or replace function public.publishing_public_bundle(p_owner_id text)
returns jsonb
language sql
stable
security definer
set search_path = public
set row_security = off
as $$
  with public_posts as (
    select *
    from publishing_posts
    where owner_id = p_owner_id
      and status = 'published'
      and visibility = 'public'
      and published_at is not null
      and published_at <= now()
  )
  select jsonb_build_object(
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
      from public_posts p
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
          join public_posts p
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
          join public_posts p
            on p.owner_id = pa.owner_id and p.id = pa.post_id
          where pa.owner_id = a.owner_id and pa.author_id = a.id
        )
    ), '[]'::jsonb)
  );
$$;

-- Execute-only for anon/authenticated; nobody gets table access.
revoke all on function public.publishing_public_bundle(text) from public;
grant execute on function public.publishing_public_bundle(text) to anon;
grant execute on function public.publishing_public_bundle(text) to authenticated;
