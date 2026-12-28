-- FORGE Engineering Brain -- fix-forward #927 (ChatGPT post-merge
-- re-review Dec 28, 2026, P1 data-loss on recovery).
--
-- FILE ONLY -- applying to production needs Jason's separate word.
-- Until this file is applied the sync script fails loudly (the new
-- columns / RPC do not exist yet) and deletes nothing; there is
-- deliberately no fallback to the old list-then-delete prune. Apply
-- this migration before (or together with) merging the companion
-- sync-script change, or the nightly brain sync will error until it
-- is applied. No production prune or scheduler action is taken by
-- this file itself.
--
-- What was wrong: the parent engineering_brain_runs row is inserted
-- before its child batches (records / excluded / bug fixes), and
-- findExistingRun matched only (commit_sha, index_content_hash).
-- If a child batch failed, an exact retry found the incomplete
-- parent, treated it as already-synced, and the #927 retention
-- prune on that skipped path could delete the older complete
-- recovery snapshot -- retaining the incomplete run plus one other.
-- Concurrent syncs could likewise count another sync's in-progress
-- parent toward the keep window.
--
-- Fix, database-enforced:
--  1. Durable completion marker: completed_at is null from parent
--     insert until publication, and expected_*_count record exactly
--     how many child rows a complete snapshot must hold. The sync
--     script stamps the expected counts on the parent row at insert
--     time (bug catalog is built before the parent insert now).
--  2. Atomic publication + prune: engineering_brain_publish_and_prune
--     is the ONLY path that marks a run complete or deletes runs.
--     One transaction, serialized by an advisory lock, it verifies
--     the run's actual child counts against its expected counts,
--     stamps completed_at, then deletes only COMPLETE runs beyond
--     the newest p_keep_count complete runs (p_keep_count < 2 is
--     refused in SQL; the just-published run is always protected).
--     Incomplete / in-progress / legacy-unverified runs are never
--     counted toward keep and never deleted by the prune, so a
--     concurrent sync's half-written parent can neither displace a
--     complete snapshot nor be deleted mid-write.
--  3. Partial retry repairs instead of skipping: the sync script
--     re-checks completed_at on the existing-run path; a null marker
--     means resume/repair the children (idempotent upserts) and
--     only then publish. Prune runs exclusively inside the publish
--     RPC, after counts verify.
--
-- Legacy runs (written before this migration) have completed_at and
-- expected_*_count null. Their bug-fix completeness cannot be
-- verified from stored data (counts jsonb never recorded an expected
-- bug count), so this migration deliberately does NOT backfill a
-- completion marker for them: they neither count toward keep nor
-- are pruned. A legacy run that is re-synced with its exact
-- manifest is repaired (children upserted to the manifest, expected
-- counts stamped) and then published normally. Runs that are never
-- re-synced stay retained until an operator verifies one
-- (verifySync.mjs against its manifest) and stamps it manually --
-- retained-forever is the safe failure mode; deleting an unverified
-- snapshot is the bug being fixed.
--
-- RPC errors raise with a BRAIN_* message prefix. Execute is
-- service_role only: the sync script runs with the service-role
-- key, and no anon/authenticated caller may publish or prune.

alter table engineering_brain_runs
    add column if not exists completed_at timestamptz,
    add column if not exists expected_record_count integer,
    add column if not exists expected_excluded_count integer,
    add column if not exists expected_bug_fix_count integer;

do $$
begin
    if not exists (
        select 1 from pg_constraint
        where conname = 'engineering_brain_runs_expected_counts_nonnegative'
          and conrelid = 'engineering_brain_runs'::regclass
    ) then
        alter table engineering_brain_runs
            add constraint engineering_brain_runs_expected_counts_nonnegative
            check (
                (expected_record_count is null or expected_record_count >= 0)
                and (expected_excluded_count is null or expected_excluded_count >= 0)
                and (expected_bug_fix_count is null or expected_bug_fix_count >= 0)
            );
    end if;
end $$;

-- A run may only carry a completion marker together with the full
-- expected-count triple it was verified against. (Legacy rows have
-- all four null; a partially-stamped row is refused outright.)
do $$
begin
    if not exists (
        select 1 from pg_constraint
        where conname = 'engineering_brain_runs_completion_requires_expected_counts'
          and conrelid = 'engineering_brain_runs'::regclass
    ) then
        alter table engineering_brain_runs
            add constraint engineering_brain_runs_completion_requires_expected_counts
            check (
                completed_at is null
                or (
                    expected_record_count is not null
                    and expected_excluded_count is not null
                    and expected_bug_fix_count is not null
                )
            );
    end if;
end $$;

create or replace function public.engineering_brain_publish_and_prune(
    p_run_id text,
    p_keep_count integer default 2
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_run engineering_brain_runs%rowtype;
    v_record_count bigint;
    v_excluded_count bigint;
    v_bug_fix_count bigint;
    v_pruned_ids text[];
    v_kept_complete_count integer;
begin
    if p_keep_count is null or p_keep_count < 2 then
        raise exception 'BRAIN_INVALID_KEEP_COUNT: refusing brain-sync retention prune with keep_count %: at least the newest 2 complete runs must be kept', p_keep_count;
    end if;
    if p_run_id is null or length(p_run_id) = 0 then
        raise exception 'BRAIN_INVALID_RUN: publish requires a run id';
    end if;

    -- Serialize publication + prune across concurrent syncs. Child
    -- writes happen outside this lock (they are idempotent upserts
    -- into a run nobody may delete while it is incomplete); only
    -- the verify/stamp/select/delete step is serialized, and it is
    -- a single transaction, so selection can never observe a
    -- half-published state.
    perform pg_advisory_xact_lock(hashtext('engineering_brain_publish_and_prune'));

    select * into v_run
    from engineering_brain_runs
    where id = p_run_id
    for update;
    if not found then
        raise exception 'BRAIN_RUN_NOT_FOUND: no engineering_brain_runs row %', p_run_id;
    end if;
    if v_run.expected_record_count is null
        or v_run.expected_excluded_count is null
        or v_run.expected_bug_fix_count is null then
        raise exception 'BRAIN_EXPECTED_COUNTS_MISSING: run % has no expected child counts; refusing to publish or prune', p_run_id;
    end if;

    select count(*) into v_record_count
    from engineering_brain_records where run_id = p_run_id;
    select count(*) into v_excluded_count
    from engineering_brain_excluded where run_id = p_run_id;
    select count(*) into v_bug_fix_count
    from engineering_brain_bug_fixes where run_id = p_run_id;

    if v_record_count <> v_run.expected_record_count
        or v_excluded_count <> v_run.expected_excluded_count
        or v_bug_fix_count <> v_run.expected_bug_fix_count then
        raise exception 'BRAIN_INCOMPLETE_RUN: run % child counts records %/%, excluded %/%, bug_fixes %/% do not match expected; refusing to publish or prune',
            p_run_id,
            v_record_count, v_run.expected_record_count,
            v_excluded_count, v_run.expected_excluded_count,
            v_bug_fix_count, v_run.expected_bug_fix_count;
    end if;

    update engineering_brain_runs
    set completed_at = coalesce(completed_at, now())
    where id = p_run_id;

    -- Delete only complete runs beyond the newest p_keep_count
    -- complete runs. The just-published run is protected even if an
    -- out-of-order manifest ranks it below the keep window.
    -- Incomplete runs (completed_at is null) are excluded from both
    -- the ranking and the delete set.
    with ranked_complete as (
        select id,
               row_number() over (
                   order by generated_at desc, created_at desc, id desc
               ) as complete_rank
        from engineering_brain_runs
        where completed_at is not null
    ),
    doomed as (
        select id from ranked_complete
        where complete_rank > p_keep_count
          and id <> p_run_id
    ),
    deleted as (
        delete from engineering_brain_runs
        where id in (select id from doomed)
        returning id
    )
    select coalesce(array_agg(id order by id), array[]::text[])
    into v_pruned_ids
    from deleted;

    select count(*)::integer into v_kept_complete_count
    from engineering_brain_runs
    where completed_at is not null;

    return jsonb_build_object(
        'run_id', p_run_id,
        'pruned_run_ids', to_jsonb(v_pruned_ids),
        'kept_complete_count', v_kept_complete_count
    );
end;
$$;

revoke all on function public.engineering_brain_publish_and_prune(text, integer) from public;
revoke all on function public.engineering_brain_publish_and_prune(text, integer) from anon;
revoke all on function public.engineering_brain_publish_and_prune(text, integer) from authenticated;
grant execute on function public.engineering_brain_publish_and_prune(text, integer) to service_role;
