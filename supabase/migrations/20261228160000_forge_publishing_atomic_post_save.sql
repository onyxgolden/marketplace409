-- FORGE Publishing fix-forward #909 (ChatGPT post-merge re-review
-- Dec 28, 2026, P1 transaction boundary) -- posts/pages + tag/author
-- assignments save atomically. Gates unchanged (public/member/email
-- gates stay OFF); no activation in this file.
--
-- FILE ONLY -- applying to production needs Jason's separate word,
-- after 20261226180000_forge_publishing_slice1.sql in timestamp order.
-- The post create/edit routes call this RPC and return the plain-words
-- 503 until this file is applied; there is deliberately no fallback to
-- the old sequential writes.
--
-- What was wrong: POST inserted the post before syncAssignments
-- validated tag/author ids, PATCH updated columns then synchronized
-- tags and authors in separate calls, and syncAssignments deleted the
-- existing links before a separate insert. A public/published post
-- with a nonexistent author id returned 400 after the post already
-- existed; a PATCH with valid tags and a bad author changed title/
-- status/tags and then failed; an insert failure after the delete
-- lost the existing assignments. False failure + partial write.
--
-- Fix, database-enforced:
--  1. One security-definer RPC, publishing_save_post, commits the post
--     row AND both link sets in a single transaction. Any failure
--     raises and the whole save rolls back -- no post without its
--     assignments, no half-synced tags, no lost links.
--  2. The complete request is validated BEFORE any mutation: workspace
--     access, column allowlist/types, merged status/published_at
--     pairing, and every tag/author id owner-scoped (other-owner ids
--     are "not found", never linked -- the composite FKs remain the
--     backstop). Referenced tag/author rows are locked FOR SHARE in id
--     order, so a concurrent tag/author delete cannot slip between
--     validation and insert.
--  3. Concurrent updates cannot interleave or silently overwrite:
--     PATCH locks the post row FOR UPDATE and requires the
--     expected_updated_at the editor loaded. The first save bumps
--     updated_at (monotonic, at least +1ms); a second save carrying
--     the stale version is refused PUB_CONFLICT with nothing saved.
--     Assignment-only saves bump updated_at too.
--  4. Authenticated loses direct INSERT/UPDATE on publishing_posts
--     and INSERT/UPDATE/DELETE on both link tables, so the RPC is the
--     only write path for a post and its assignments (SELECT stays;
--     post DELETE stays, cascading only its links, as before).
--
-- RPC errors raise with a PUB_* message prefix the route maps to
-- plain words: PUB_INVALID (400), PUB_NOT_FOUND (404),
-- PUB_CONFLICT (409), PUB_FORBIDDEN (403). Unique/FK/check violations
-- keep their Postgres codes (23505 slug, 23503, 23514) and still roll
-- the whole save back.

create or replace function public.publishing_save_post(
    p_owner_id text,
    p_post_id text,
    p_create boolean,
    p_expected_updated_at timestamptz,
    p_columns jsonb,
    p_tag_ids text[],
    p_author_ids text[]
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    v_existing publishing_posts%rowtype;
    v_now timestamptz := clock_timestamp();
    v_updated_at timestamptz;
    v_key text;
    v_count integer;
    v_kind text;
    v_title text;
    v_slug text;
    v_body_markdown text;
    v_excerpt text;
    v_feature_image_url text;
    v_status text;
    v_visibility text;
    v_published_at timestamptz;
    v_meta_title text;
    v_meta_description text;
    v_canonical_url text;
    v_og_image_url text;
    v_final_tag_ids text[];
    v_final_author_ids text[];
begin
    -- ---- validate the complete request before any mutation ----------
    if p_owner_id is null or length(trim(p_owner_id)) = 0
       or not has_workspace_access(p_owner_id) then
        raise exception 'PUB_FORBIDDEN: You do not have access to this workspace.';
    end if;
    if p_post_id is null or length(trim(p_post_id)) = 0 then
        raise exception 'PUB_INVALID: Post id is required.';
    end if;
    if p_create is null then
        raise exception 'PUB_INVALID: Say whether this is a new post.';
    end if;
    if p_columns is null or jsonb_typeof(p_columns) <> 'object' then
        raise exception 'PUB_INVALID: Post fields must be an object.';
    end if;

    select key into v_key
      from jsonb_object_keys(p_columns) as key
     where key not in (
        'kind', 'title', 'slug', 'body_markdown', 'excerpt',
        'feature_image_url', 'status', 'visibility', 'published_at',
        'meta_title', 'meta_description', 'canonical_url', 'og_image_url')
     limit 1;
    if v_key is not null then
        raise exception 'PUB_INVALID: Unknown post field: %.', v_key;
    end if;

    -- Every supplied column is a string or (nullable fields only) null.
    for v_key in select jsonb_object_keys(p_columns) loop
        if jsonb_typeof(p_columns -> v_key) not in ('string', 'null') then
            raise exception 'PUB_INVALID: Post field % must be text.', v_key;
        end if;
        if jsonb_typeof(p_columns -> v_key) = 'null'
           and v_key in ('kind', 'title', 'slug', 'body_markdown',
                         'status', 'visibility') then
            raise exception 'PUB_INVALID: Post field % cannot be blank.', v_key;
        end if;
    end loop;

    -- Assignment id lists: no blanks, no duplicates, bounded. Null
    -- means "leave unchanged" on PATCH and "none" on create; an empty
    -- array clears the set.
    if p_tag_ids is not null then
        if cardinality(p_tag_ids) > 1000
           or exists (select 1 from unnest(p_tag_ids) as id
                       where id is null or length(trim(id)) = 0)
           or (select count(distinct id) from unnest(p_tag_ids) as id)
              <> cardinality(p_tag_ids) then
            raise exception 'PUB_INVALID: Tags must be a list of distinct ids.';
        end if;
    end if;
    if p_author_ids is not null then
        if cardinality(p_author_ids) > 1000
           or exists (select 1 from unnest(p_author_ids) as id
                       where id is null or length(trim(id)) = 0)
           or (select count(distinct id) from unnest(p_author_ids) as id)
              <> cardinality(p_author_ids) then
            raise exception 'PUB_INVALID: Authors must be a list of distinct ids.';
        end if;
    end if;

    if not p_create then
        if p_expected_updated_at is null then
            raise exception 'PUB_CONFLICT: This post changed since it was opened. Nothing was saved. Reload and try again.';
        end if;
        -- Lock first: a concurrent save/delete serializes here, then
        -- the version check sees the winner's bumped updated_at.
        select * into v_existing
          from publishing_posts
         where owner_id = p_owner_id and id = p_post_id
         for update;
        if not found then
            raise exception 'PUB_NOT_FOUND: Post not found.';
        end if;
        if v_existing.updated_at <> p_expected_updated_at then
            raise exception 'PUB_CONFLICT: This post was changed by someone else since it was opened. Nothing was saved. Reload and try again.';
        end if;
    end if;

    -- Merged row (create defaults / PATCH over the locked row), fully
    -- validated before anything writes.
    v_kind := coalesce(p_columns ->> 'kind', v_existing.kind, 'post');
    v_title := coalesce(p_columns ->> 'title', v_existing.title);
    v_slug := coalesce(p_columns ->> 'slug', v_existing.slug);
    v_body_markdown := coalesce(
        p_columns ->> 'body_markdown', v_existing.body_markdown, '');
    v_excerpt := case when p_columns ? 'excerpt'
        then p_columns ->> 'excerpt' else v_existing.excerpt end;
    v_feature_image_url := case when p_columns ? 'feature_image_url'
        then p_columns ->> 'feature_image_url'
        else v_existing.feature_image_url end;
    v_status := coalesce(p_columns ->> 'status', v_existing.status, 'draft');
    v_visibility := coalesce(
        p_columns ->> 'visibility', v_existing.visibility, 'public');
    v_meta_title := case when p_columns ? 'meta_title'
        then p_columns ->> 'meta_title' else v_existing.meta_title end;
    v_meta_description := case when p_columns ? 'meta_description'
        then p_columns ->> 'meta_description'
        else v_existing.meta_description end;
    v_canonical_url := case when p_columns ? 'canonical_url'
        then p_columns ->> 'canonical_url'
        else v_existing.canonical_url end;
    v_og_image_url := case when p_columns ? 'og_image_url'
        then p_columns ->> 'og_image_url' else v_existing.og_image_url end;
    if p_columns ? 'published_at' then
        begin
            v_published_at := (p_columns ->> 'published_at')::timestamptz;
        exception when invalid_datetime_format or datetime_field_overflow then
            raise exception 'PUB_INVALID: That publish date is not a real date.';
        end;
    else
        v_published_at := v_existing.published_at;
    end if;

    if v_title is null or length(trim(v_title)) = 0 then
        raise exception 'PUB_INVALID: Give the post a title.';
    end if;
    if length(trim(v_title)) > 300 then
        raise exception 'PUB_INVALID: Title is too long (300 characters max).';
    end if;
    v_title := trim(v_title);
    if v_slug is null or v_slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$'
       or length(v_slug) > 120 then
        raise exception 'PUB_INVALID: Slug must be lowercase letters, numbers, and single hyphens.';
    end if;
    if v_kind not in ('post', 'page') then
        raise exception 'PUB_INVALID: Kind must be post or page.';
    end if;
    if v_status not in ('draft', 'published', 'scheduled') then
        raise exception 'PUB_INVALID: Status must be draft, published, or scheduled.';
    end if;
    if v_visibility not in ('public', 'members', 'paid') then
        raise exception 'PUB_INVALID: Visibility must be public, members, or paid.';
    end if;
    if length(v_body_markdown) > 200000 then
        raise exception 'PUB_INVALID: Body is too long (200,000 characters max).';
    end if;
    if (v_status = 'draft' and v_published_at is not null)
       or (v_status in ('published', 'scheduled')
           and v_published_at is null) then
        raise exception 'PUB_INVALID: A draft has no publish date; a published or scheduled post needs one.';
    end if;
    if (v_feature_image_url is not null
            and v_feature_image_url !~ '^https?://')
       or (v_canonical_url is not null
            and v_canonical_url !~ '^https?://')
       or (v_og_image_url is not null
            and v_og_image_url !~ '^https?://') then
        raise exception 'PUB_INVALID: Image and canonical URLs must start with http:// or https://.';
    end if;

    -- Every referenced tag/author must exist in THIS workspace. Lock
    -- the rows FOR SHARE in id order (tags before authors, always) so
    -- validation cannot go stale before the link insert, and two
    -- saves cannot deadlock each other.
    if p_tag_ids is not null and cardinality(p_tag_ids) > 0 then
        perform 1 from publishing_tags
         where owner_id = p_owner_id and id = any (p_tag_ids)
         order by id
         for share;
        select count(*) into v_count from publishing_tags
         where owner_id = p_owner_id and id = any (p_tag_ids);
        if v_count <> cardinality(p_tag_ids) then
            raise exception 'PUB_INVALID: One of those tags was not found.';
        end if;
    end if;
    if p_author_ids is not null and cardinality(p_author_ids) > 0 then
        perform 1 from publishing_authors
         where owner_id = p_owner_id and id = any (p_author_ids)
         order by id
         for share;
        select count(*) into v_count from publishing_authors
         where owner_id = p_owner_id and id = any (p_author_ids);
        if v_count <> cardinality(p_author_ids) then
            raise exception 'PUB_INVALID: One of those authors was not found.';
        end if;
    end if;

    -- ---- mutate: post + both link sets, one transaction -------------
    if p_create then
        v_updated_at := v_now;
        insert into publishing_posts (
            owner_id, id, kind, title, slug, body_markdown, excerpt,
            feature_image_url, status, visibility, published_at,
            meta_title, meta_description, canonical_url, og_image_url,
            created_at, updated_at)
        values (
            p_owner_id, p_post_id, v_kind, v_title, v_slug,
            v_body_markdown, v_excerpt, v_feature_image_url, v_status,
            v_visibility, v_published_at, v_meta_title, v_meta_description,
            v_canonical_url, v_og_image_url, v_now, v_updated_at);
    else
        -- Monotonic version stamp: even a same-millisecond save moves
        -- updated_at, so the stale-version check above always bites.
        v_updated_at := greatest(
            v_now, v_existing.updated_at + interval '1 millisecond');
        update publishing_posts
           set kind = v_kind, title = v_title, slug = v_slug,
               body_markdown = v_body_markdown, excerpt = v_excerpt,
               feature_image_url = v_feature_image_url, status = v_status,
               visibility = v_visibility, published_at = v_published_at,
               meta_title = v_meta_title,
               meta_description = v_meta_description,
               canonical_url = v_canonical_url,
               og_image_url = v_og_image_url,
               updated_at = v_updated_at
         where owner_id = p_owner_id and id = p_post_id;
    end if;

    if p_tag_ids is not null then
        delete from publishing_post_tags
         where owner_id = p_owner_id and post_id = p_post_id;
        insert into publishing_post_tags (
            owner_id, id, post_id, tag_id, created_at)
        select p_owner_id, 'publishing_link_' || gen_random_uuid()::text,
               p_post_id, tag_id, v_now
          from unnest(p_tag_ids) as tag_id;
    end if;
    if p_author_ids is not null then
        delete from publishing_post_authors
         where owner_id = p_owner_id and post_id = p_post_id;
        insert into publishing_post_authors (
            owner_id, id, post_id, author_id, sort_order, created_at)
        select p_owner_id, 'publishing_link_' || gen_random_uuid()::text,
               p_post_id, author_id, (ord - 1)::integer, v_now
          from unnest(p_author_ids) with ordinality as t(author_id, ord);
    end if;

    v_final_tag_ids := case
        when p_tag_ids is not null then p_tag_ids
        when p_create then '{}'::text[]
        else coalesce((select array_agg(tag_id order by created_at, id)
                         from publishing_post_tags
                        where owner_id = p_owner_id
                          and post_id = p_post_id), '{}'::text[])
        end;
    v_final_author_ids := case
        when p_author_ids is not null then p_author_ids
        when p_create then '{}'::text[]
        else coalesce((select array_agg(author_id order by sort_order, id)
                         from publishing_post_authors
                        where owner_id = p_owner_id
                          and post_id = p_post_id), '{}'::text[])
        end;

    return jsonb_build_object(
        'id', p_post_id,
        'kind', v_kind,
        'title', v_title,
        'slug', v_slug,
        'status', v_status,
        'visibility', v_visibility,
        'updated_at', v_updated_at,
        'tag_ids', to_jsonb(v_final_tag_ids),
        'author_ids', to_jsonb(v_final_author_ids));
end;
$$;

revoke all on function public.publishing_save_post(
    text, text, boolean, timestamptz, jsonb, text[], text[])
    from public, anon;
grant execute on function public.publishing_save_post(
    text, text, boolean, timestamptz, jsonb, text[], text[])
    to authenticated;

-- ---- the RPC is the only post/assignment write path -------------------
-- Direct REST/SQL writes by an authenticated workspace user can no
-- longer recreate the partial-write shape around the route. SELECT
-- stays owner-scoped; post DELETE stays (cascades only its links).

revoke insert, update on table publishing_posts from authenticated;
revoke insert, update, delete on table publishing_post_tags
    from authenticated;
revoke insert, update, delete on table publishing_post_authors
    from authenticated;
grant select, delete on table publishing_posts to authenticated;
grant select on table publishing_post_tags to authenticated;
grant select on table publishing_post_authors to authenticated;
revoke all on table publishing_posts from public, anon;
revoke all on table publishing_post_tags from public, anon;
revoke all on table publishing_post_authors from public, anon;

drop policy if exists "publishing_posts_owner_all" on publishing_posts;
drop policy if exists "publishing_posts_owner_select" on publishing_posts;
create policy "publishing_posts_owner_select" on publishing_posts
    for select to authenticated using (has_workspace_access(owner_id));
drop policy if exists "publishing_posts_owner_delete" on publishing_posts;
create policy "publishing_posts_owner_delete" on publishing_posts
    for delete to authenticated using (has_workspace_access(owner_id));

drop policy if exists "publishing_post_tags_owner_all"
    on publishing_post_tags;
drop policy if exists "publishing_post_tags_owner_select"
    on publishing_post_tags;
create policy "publishing_post_tags_owner_select" on publishing_post_tags
    for select to authenticated using (has_workspace_access(owner_id));

drop policy if exists "publishing_post_authors_owner_all"
    on publishing_post_authors;
drop policy if exists "publishing_post_authors_owner_select"
    on publishing_post_authors;
create policy "publishing_post_authors_owner_select"
    on publishing_post_authors
    for select to authenticated using (has_workspace_access(owner_id));
