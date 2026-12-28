-- FORGE Publishing fix-forward #953 (ChatGPT post-merge re-review
-- Dec 28, 2026, P1 incoherent editor snapshot) -- the post list the
-- editor opens from is one atomic snapshot.
--
-- FILE ONLY -- applying to production needs Jason's separate word,
-- after 20261228160000_forge_publishing_atomic_post_save.sql in
-- timestamp order. Gates unchanged (public/member/email gates stay
-- OFF); no activation in this file. The posts GET route calls this
-- RPC and returns the plain-words 503 until this file is applied;
-- there is deliberately no fallback to the old separate reads.
--
-- What was wrong: GET ran three independent owner-filtered SELECTs
-- (publishing_posts, publishing_post_tags, publishing_post_authors)
-- in Promise.all and assembled the editor record in JS. Parallelism
-- is not a shared snapshot: editor A's link SELECTs could read the
-- v1 tag/author sets, editor B could then commit an assignment-only
-- save (bumping updated_at to v2), and A's post SELECT could still
-- land after it and read v2. A opened a form holding v2 + the stale
-- v1 assignment ids, and a title-only save passed the #945 version
-- guard while replacing B's newer links with the stale sets.
--
-- Fix, database-enforced: publishing_list_posts returns every post
-- row (all editor fields, updated_at version included) together with
-- its COMPLETE tag_ids and author_ids sets from ONE SQL statement.
-- One statement = one snapshot under READ COMMITTED, so a concurrent
-- assignment-only save is either wholly before the snapshot (new
-- version + new links) or wholly after it (old version + old links,
-- and the PATCH version guard then conflicts). A fresh version can
-- never bless stale assignments. The single jsonb result also means
-- no PostgREST row cap can silently truncate the post list or an
-- assignment set: jsonb_agg has no limit here, and an empty set is
-- '[]', never null. Author order is the saved sort_order.
--
-- Owner-scoped like publishing_save_post: workspace access is checked
-- first (PUB_FORBIDDEN), every table in the statement is filtered by
-- p_owner_id, anon/public get nothing, authenticated only.

create or replace function public.publishing_list_posts(
    p_owner_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    v_posts jsonb;
begin
    if p_owner_id is null or length(trim(p_owner_id)) = 0
       or not has_workspace_access(p_owner_id) then
        raise exception 'PUB_FORBIDDEN: You do not have access to this workspace.';
    end if;

    -- The whole editor aggregate in ONE statement (one snapshot):
    -- post row + version + both complete assignment sets. Do not
    -- split this into per-table queries -- that is the #953 defect.
    select coalesce(
               jsonb_agg(
                   to_jsonb(post) || jsonb_build_object(
                       'tag_ids', coalesce((
                           select jsonb_agg(link.tag_id
                                            order by link.created_at, link.id)
                             from publishing_post_tags link
                            where link.owner_id = p_owner_id
                              and link.post_id = post.id), '[]'::jsonb),
                       'author_ids', coalesce((
                           select jsonb_agg(link.author_id
                                            order by link.sort_order,
                                                     link.created_at, link.id)
                             from publishing_post_authors link
                            where link.owner_id = p_owner_id
                              and link.post_id = post.id), '[]'::jsonb))
                   order by post.updated_at desc, post.id),
               '[]'::jsonb)
      into v_posts
      from publishing_posts post
     where post.owner_id = p_owner_id;

    return v_posts;
end;
$$;

revoke all on function public.publishing_list_posts(text)
    from public, anon;
grant execute on function public.publishing_list_posts(text)
    to authenticated;
