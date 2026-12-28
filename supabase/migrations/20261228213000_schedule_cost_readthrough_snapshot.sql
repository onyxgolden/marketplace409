-- FORGE scheduling cost read-through fix-forward (#942 post-merge
-- re-review, Dec 28, 2026) -- one consistent snapshot for the
-- allocation denominator.
--
-- The defect: #942 paginated the project-discovery and owner-wide
-- allocation reads with offset pages and proved completeness only
-- against the FIRST page's exact count. A link inserted between
-- pages (count 1000 -> 1001) was silently omitted, shrinking the
-- denominator; even checking every page's count cannot prove a
-- stable set across offset pages under same-count insert/delete/
-- reassign. Two separate reads (discovery, then allocation) also
-- observe two different revisions.
--
-- The fix: schedule_cost_readthrough_snapshot(...) returns, from
-- ONE statement (one database snapshot), the project links for the
-- requested blocks, every owner-scoped link for the packages those
-- project links discover (across ALL schedules -- the allocation
-- domain), the discovered packages' titles, and both row counts.
-- Discovery and denominator therefore always describe the same
-- revision, complete past any PostgREST row cap (one jsonb result,
-- no offset paging). SECURITY INVOKER: the caller's RLS policies
-- (has_workspace_access) govern every table read, exactly as the
-- direct PostgREST reads did; the explicit has_workspace_access
-- check refuses a caller with no access to p_owner_id instead of
-- returning a misleading empty snapshot. EXECUTE is granted to
-- authenticated only (public/anon revoked).
--
-- Until this file is applied, the application service fails closed
-- (notApplied, empty rollup) instead of falling back to the
-- paginated reads -- a missing snapshot must never silently
-- reintroduce the mixed-revision split.
--
-- FILE ONLY -- applying to production needs Jason's separate word.

create or replace function public.schedule_cost_readthrough_snapshot(
    p_owner_id text,
    p_block_ids text[]
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
    v_result jsonb;
begin
    if p_owner_id is null or length(btrim(p_owner_id)) = 0 then
        raise exception 'SCHED_COST_INVALID_OWNER';
    end if;
    if not public.has_workspace_access(p_owner_id) then
        raise exception 'SCHED_COST_WORKSPACE_FORBIDDEN';
    end if;

    -- ONE statement = ONE snapshot: project links, the packages
    -- they discover, the full allocation domain for those
    -- packages, titles, and counts can never come from two
    -- different revisions, however links change concurrently.
    with project_assignments as materialized (
        select id, block_id, work_package_id, created_at, updated_at
        from public.schedule_work_package_assignments
        where owner_id = p_owner_id
          and block_id = any (coalesce(p_block_ids, array[]::text[]))
    ),
    discovered_packages as materialized (
        select distinct work_package_id as id from project_assignments
    ),
    allocation_assignments as materialized (
        select a.id, a.block_id, a.work_package_id, a.created_at, a.updated_at
        from public.schedule_work_package_assignments a
        join discovered_packages d on d.id = a.work_package_id
        where a.owner_id = p_owner_id
    ),
    packages as materialized (
        select p.id, p.title
        from public.forge_work_packages p
        join discovered_packages d on d.id = p.id
        where p.owner_id = p_owner_id
    )
    select jsonb_build_object(
        'projectAssignments', coalesce(
            (select jsonb_agg(to_jsonb(pa) order by pa.id) from project_assignments pa),
            '[]'::jsonb),
        'allocationAssignments', coalesce(
            (select jsonb_agg(to_jsonb(aa) order by aa.id) from allocation_assignments aa),
            '[]'::jsonb),
        'packages', coalesce(
            (select jsonb_agg(to_jsonb(pk) order by pk.id) from packages pk),
            '[]'::jsonb),
        'projectAssignmentCount', (select count(*)::int from project_assignments),
        'allocationAssignmentCount', (select count(*)::int from allocation_assignments)
    ) into v_result;
    return v_result;
end;
$$;

revoke all on function public.schedule_cost_readthrough_snapshot(text, text[]) from public, anon;
grant execute on function public.schedule_cost_readthrough_snapshot(text, text[]) to authenticated;
