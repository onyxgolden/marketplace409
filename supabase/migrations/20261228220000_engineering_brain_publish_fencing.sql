-- FORGE Engineering Brain -- fix-forward #944 (ChatGPT post-merge
-- re-review Dec 28, 2026, P1 publish fencing).
--
-- FILE ONLY -- applying to production needs Jason's separate word.
-- Migration 20261228150000 is already applied and is NOT undone or
-- altered by this file; this migration builds on it. Until this file
-- is applied, the companion sync script fails loudly (the identity
-- columns do not exist yet) and deletes nothing. Apply before/with
-- merging the companion change. No production prune, gate flip, or
-- scheduler action is taken by this file itself.
--
-- What was wrong: publication was a count check, not a fence. Child
-- upserts/deletes happened through ordinary table writes with no
-- per-run claim and no DB guard on completed_at, so a concurrent
-- already-started writer could mutate a run after another writer
-- published it. The "identical rows" premise was false for the bug
-- catalog: run identity was only (commit_sha, index_content_hash)
-- from the manifest, while the catalog is mined from the checkout's
-- git history independently -- a cached manifest re-synced from a
-- moved checkout carries a different bug list. Interleaving: writer A
-- inserts the parent (3 bug rows expected) and pauses; writer B
-- adopts it with a 2-row catalog, stamps expected=2, repairs,
-- publishes and prunes; A resumes, upserts its 3 rows into the
-- published run, and its own publish fails -- but B's completed_at
-- is never cleared, so a later publish counts the invalid marker as
-- complete and can prune a good recovery snapshot.
--
-- Fix, database-enforced:
--  1. Immutable source identity on the parent: child_content_digest
--     (md5 over the canonical serialization of ALL child rows, bound
--     to commit_sha + index_content_hash + bug_catalog_head),
--     bug_catalog_digest, and bug_catalog_head (the actual checkout
--     HEAD the catalog was mined from). The sync script claims an
--     existing run with one conditional update that only matches an
--     unpublished run whose stored identity is absent (legacy) or
--     identical; a divergent writer matches zero rows and fails
--     loudly without writing a child row. Triggers below refuse any
--     later identity change.
--  2. Publish fence at the persistence boundary: BEFORE triggers on
--     all three child tables share-lock the parent row and refuse
--     insert/update/delete once completed_at is set. The publish
--     RPC takes the parent row FOR UPDATE, so a child write and a
--     publish of the same run are mutually exclusive: either the
--     child transaction commits first (and the RPC's verification
--     sees it) or the publish commits first (and the child write
--     then observes completed_at and is refused with
--     BRAIN_PUBLISHED_IMMUTABLE). The ONLY delete of published
--     children allowed is the publish RPC's own retention cascade,
--     flagged by a transaction-local setting the RPC sets itself;
--     a cascade whose parent row is already gone is also allowed.
--     Corollary: manually deleting a published run outside the RPC
--     is refused too -- the RPC prune is the only delete path for
--     published snapshots (an operator can still set the
--     transaction-local forge.brain_prune flag deliberately).
--     A runs trigger refuses identity/expected-count/completed_at
--     mutation after publication, refuses stamping completed_at
--     outside the publish RPC, and refuses inserting a run already
--     marked complete.
--  3. Exact-content verification under the fence: the publish RPC
--     recomputes child_content_digest from the stored rows
--     (engineering_brain_child_content_digest, mirroring the sync
--     script's canonical serialization field-for-field) and refuses
--     publication/prune on mismatch -- not counts alone. Before
--     pruning it re-verifies counts (and digest, where present) of
--     EVERY complete run, so an invalid complete marker -- e.g. one
--     mutated before this migration -- can never be counted toward
--     keep or cause a good snapshot to be pruned; the whole publish
--     refuses instead.
--
-- Legacy runs: completed_at / expected counts / identity all null
-- (pre-20261228150000) are unchanged -- never counted, never pruned,
-- repaired+claimed on exact re-sync. Runs published under
-- 20261228150000 before this migration have counts but no digest:
-- their children become trigger-frozen by this migration, the RPC
-- re-verifies their counts before counting/pruning them, and the
-- sync script reports their identity as unverified rather than
-- assuming it. New publications require the full identity.
--
-- RPC/trigger errors raise with a BRAIN_* message prefix. Execute on
-- the RPC stays service_role only; the digest helper is internal
-- (revoked from public/anon/authenticated; the security-definer RPC
-- and triggers call it as owner).

alter table engineering_brain_runs
    add column if not exists child_content_digest text,
    add column if not exists bug_catalog_digest text,
    add column if not exists bug_catalog_head text;

do $$
begin
    if not exists (
        select 1 from pg_constraint
        where conname = 'engineering_brain_runs_identity_digest_format'
          and conrelid = 'engineering_brain_runs'::regclass
    ) then
        alter table engineering_brain_runs
            add constraint engineering_brain_runs_identity_digest_format
            check (
                (child_content_digest is null or child_content_digest ~ '^[0-9a-f]{32}$')
                and (bug_catalog_digest is null or bug_catalog_digest ~ '^[0-9a-f]{32}$')
                and (bug_catalog_digest is null or child_content_digest is not null)
            );
    end if;
end $$;

-- Canonical field encoding, mirrored by encodeField() in
-- syncManifestToSupabase.mjs: "<utf8-byte-length>:<value>", "-1:" for
-- SQL NULL, fields joined by U+001F. Length-prefixing makes field
-- boundaries unaliasable.
create or replace function public.engineering_brain_digest_field(p_value text)
returns text
language sql
immutable
set search_path = public
as $$
    select case when p_value is null then '-1:'
                else octet_length(p_value)::text || ':' || p_value end;
$$;

-- Recompute the child-content digest from stored rows. Mirrors
-- computeChildContentDigest() in syncManifestToSupabase.mjs exactly:
-- header bound to (commit_sha, index_content_hash, bug_catalog_head),
-- then records / excluded / bug_fixes rows ordered by id (C collation
-- = the script's lexical sort for these ASCII ids), jsonb fields in
-- Postgres canonical jsonb text, bug dates as epoch milliseconds.
create or replace function public.engineering_brain_child_content_digest(p_run_id text)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
declare
    v_run engineering_brain_runs%rowtype;
    v_lines text[];
    v_section text;
begin
    select * into v_run from engineering_brain_runs where id = p_run_id;
    if not found then
        raise exception 'BRAIN_RUN_NOT_FOUND: no engineering_brain_runs row %', p_run_id;
    end if;

    v_lines := array[
        'forge-brain-child-content-v1',
        public.engineering_brain_digest_field(v_run.commit_sha)
            || chr(31) || public.engineering_brain_digest_field(v_run.index_content_hash)
            || chr(31) || public.engineering_brain_digest_field(v_run.bug_catalog_head),
        'records'
    ];

    select coalesce(string_agg(line, chr(10) order by id collate "C"), '')
    into v_section
    from (
        select id,
            public.engineering_brain_digest_field(id)
            || chr(31) || public.engineering_brain_digest_field(source_path)
            || chr(31) || public.engineering_brain_digest_field(source_type)
            || chr(31) || public.engineering_brain_digest_field(symbol_or_section)
            || chr(31) || public.engineering_brain_digest_field(commit_sha)
            || chr(31) || public.engineering_brain_digest_field(content_hash)
            || chr(31) || public.engineering_brain_digest_field(authority_level)
            || chr(31) || public.engineering_brain_digest_field(version)
            || chr(31) || public.engineering_brain_digest_field(content_tokens::text)
            || chr(31) || public.engineering_brain_digest_field(details::text)
            as line
        from engineering_brain_records
        where run_id = p_run_id
    ) record_lines;
    if v_section <> '' then v_lines := v_lines || v_section; end if;

    v_lines := v_lines || 'excluded'::text;
    select coalesce(string_agg(line, chr(10) order by id collate "C"), '')
    into v_section
    from (
        select id,
            public.engineering_brain_digest_field(id)
            || chr(31) || public.engineering_brain_digest_field(source_path)
            || chr(31) || public.engineering_brain_digest_field(reason)
            as line
        from engineering_brain_excluded
        where run_id = p_run_id
    ) excluded_lines;
    if v_section <> '' then v_lines := v_lines || v_section; end if;

    v_lines := v_lines || 'bug_fixes'::text;
    select coalesce(string_agg(line, chr(10) order by id collate "C"), '')
    into v_section
    from (
        select id,
            public.engineering_brain_digest_field(id)
            || chr(31) || public.engineering_brain_digest_field(sha)
            || chr(31) || public.engineering_brain_digest_field(
                   case when date is null then null
                        else floor(extract(epoch from date) * 1000)::bigint::text end)
            || chr(31) || public.engineering_brain_digest_field(subject)
            || chr(31) || public.engineering_brain_digest_field(pr::text)
            || chr(31) || public.engineering_brain_digest_field(class)
            || chr(31) || public.engineering_brain_digest_field(
                   coalesce(array_length(files, 1), 0)::text || '|' || coalesce((
                       select string_agg(public.engineering_brain_digest_field(f), chr(31) order by ord)
                       from unnest(files) with ordinality as u(f, ord)
                   ), ''))
            as line
        from engineering_brain_bug_fixes
        where run_id = p_run_id
    ) bug_lines;
    if v_section <> '' then v_lines := v_lines || v_section; end if;

    return md5(array_to_string(v_lines, chr(10)));
end;
$$;

revoke all on function public.engineering_brain_digest_field(text) from public;
revoke all on function public.engineering_brain_digest_field(text) from anon;
revoke all on function public.engineering_brain_digest_field(text) from authenticated;
revoke all on function public.engineering_brain_child_content_digest(text) from public;
revoke all on function public.engineering_brain_child_content_digest(text) from anon;
revoke all on function public.engineering_brain_child_content_digest(text) from authenticated;

-- Child fence: no mutation of a published run's children, ever, by
-- any writer. FOR SHARE on the parent row is the exclusion mechanism
-- against the publish RPC's FOR UPDATE (see header). The prune
-- cascade is the single exception, flagged transaction-locally by
-- the RPC itself; a delete whose parent is already gone (cascade
-- ordering) is likewise allowed.
create or replace function public.engineering_brain_child_fence()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
    v_run_id text;
    v_completed_at timestamptz;
begin
    if tg_op = 'DELETE'
        and coalesce(current_setting('forge.brain_prune', true), '') = '1' then
        return old;
    end if;

    -- Check both sides of an UPDATE that moves a row between runs.
    for v_run_id in
        select distinct rid from unnest(array[
            case when tg_op in ('UPDATE', 'DELETE') then old.run_id end,
            case when tg_op in ('INSERT', 'UPDATE') then new.run_id end
        ]) as rid where rid is not null
    loop
        select completed_at into v_completed_at
        from engineering_brain_runs
        where id = v_run_id
        for share;
        if not found then
            if tg_op = 'DELETE' then
                return old;
            end if;
            raise exception 'BRAIN_RUN_NOT_FOUND: child write for missing engineering_brain_runs row %', v_run_id;
        end if;
        if v_completed_at is not null then
            raise exception 'BRAIN_PUBLISHED_IMMUTABLE: run % is published complete; its % rows can no longer be inserted, updated, or deleted', v_run_id, tg_table_name;
        end if;
    end loop;

    return case when tg_op = 'DELETE' then old else new end;
end;
$$;

revoke all on function public.engineering_brain_child_fence() from public;
revoke all on function public.engineering_brain_child_fence() from anon;
revoke all on function public.engineering_brain_child_fence() from authenticated;

drop trigger if exists engineering_brain_records_publish_fence on engineering_brain_records;
create trigger engineering_brain_records_publish_fence
    before insert or update or delete on engineering_brain_records
    for each row execute function public.engineering_brain_child_fence();

drop trigger if exists engineering_brain_excluded_publish_fence on engineering_brain_excluded;
create trigger engineering_brain_excluded_publish_fence
    before insert or update or delete on engineering_brain_excluded
    for each row execute function public.engineering_brain_child_fence();

drop trigger if exists engineering_brain_bug_fixes_publish_fence on engineering_brain_bug_fixes;
create trigger engineering_brain_bug_fixes_publish_fence
    before insert or update or delete on engineering_brain_bug_fixes
    for each row execute function public.engineering_brain_child_fence();

-- Parent guard: identity is claimed once and never changes; after
-- publication nothing about the run changes; completed_at is stamped
-- only by the publish RPC (transaction-local flag it sets itself).
create or replace function public.engineering_brain_run_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
    if tg_op = 'INSERT' then
        if new.completed_at is not null then
            raise exception 'BRAIN_PUBLISH_VIA_RPC_ONLY: run % cannot be inserted already complete; publication is engineering_brain_publish_and_prune only', new.id;
        end if;
        return new;
    end if;

    if old.completed_at is not null then
        if new.commit_sha is distinct from old.commit_sha
            or new.index_content_hash is distinct from old.index_content_hash
            or new.extractor_version is distinct from old.extractor_version
            or new.schema_version is distinct from old.schema_version
            or new.generated_at is distinct from old.generated_at
            or new.counts is distinct from old.counts
            or new.expected_record_count is distinct from old.expected_record_count
            or new.expected_excluded_count is distinct from old.expected_excluded_count
            or new.expected_bug_fix_count is distinct from old.expected_bug_fix_count
            or new.child_content_digest is distinct from old.child_content_digest
            or new.bug_catalog_digest is distinct from old.bug_catalog_digest
            or new.bug_catalog_head is distinct from old.bug_catalog_head
            or new.completed_at is distinct from old.completed_at then
            raise exception 'BRAIN_PUBLISHED_IMMUTABLE: run % is published complete; its identity, expected counts, and completion marker can no longer change', old.id;
        end if;
        return new;
    end if;

    -- Unpublished: identity may be claimed from null (legacy repair)
    -- or restated identically, never replaced with different content.
    if (old.child_content_digest is not null
            and new.child_content_digest is distinct from old.child_content_digest)
        or (old.bug_catalog_digest is not null
            and new.bug_catalog_digest is distinct from old.bug_catalog_digest)
        or (old.bug_catalog_head is not null
            and new.bug_catalog_head is distinct from old.bug_catalog_head) then
        raise exception 'BRAIN_IDENTITY_MISMATCH: run % is already claimed by different child content; refusing to rebind its identity', old.id;
    end if;
    if old.child_content_digest is not null
        and (new.expected_record_count is distinct from old.expected_record_count
            or new.expected_excluded_count is distinct from old.expected_excluded_count
            or new.expected_bug_fix_count is distinct from old.expected_bug_fix_count) then
        raise exception 'BRAIN_IDENTITY_MISMATCH: run % expected counts are bound to its claimed identity; refusing to restamp them', old.id;
    end if;

    if new.completed_at is not null
        and coalesce(current_setting('forge.brain_publish', true), '') <> '1' then
        raise exception 'BRAIN_PUBLISH_VIA_RPC_ONLY: run % completion is stamped only by engineering_brain_publish_and_prune after count + digest verification', old.id;
    end if;

    return new;
end;
$$;

revoke all on function public.engineering_brain_run_guard() from public;
revoke all on function public.engineering_brain_run_guard() from anon;
revoke all on function public.engineering_brain_run_guard() from authenticated;

drop trigger if exists engineering_brain_runs_publish_guard on engineering_brain_runs;
create trigger engineering_brain_runs_publish_guard
    before insert or update on engineering_brain_runs
    for each row execute function public.engineering_brain_run_guard();

-- Deleting a published run (which cascades to its children) is the
-- retention prune's job and only the prune's: without this guard a
-- writer could delete a published snapshot outright through the runs
-- table, bypassing the child fence via cascade ordering.
create or replace function public.engineering_brain_run_delete_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
    if old.completed_at is not null
        and coalesce(current_setting('forge.brain_prune', true), '') <> '1' then
        raise exception 'BRAIN_PUBLISHED_IMMUTABLE: run % is published complete; it can only be deleted by the engineering_brain_publish_and_prune retention prune', old.id;
    end if;
    return old;
end;
$$;

revoke all on function public.engineering_brain_run_delete_guard() from public;
revoke all on function public.engineering_brain_run_delete_guard() from anon;
revoke all on function public.engineering_brain_run_delete_guard() from authenticated;

drop trigger if exists engineering_brain_runs_delete_guard on engineering_brain_runs;
create trigger engineering_brain_runs_delete_guard
    before delete on engineering_brain_runs
    for each row execute function public.engineering_brain_run_delete_guard();

-- Publish + prune, fenced. Same signature and retention semantics as
-- 20261228150000 (complete-only ranking, keep >= 2, just-published
-- protected, incomplete/legacy never counted or deleted), plus:
-- exact-content digest verification of the target, re-verification
-- of every complete run before any prune, and the transaction-local
-- flags that let this RPC -- and only this RPC -- stamp completion
-- and cascade-delete published children.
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
    v_bad_run_id text;
begin
    if p_keep_count is null or p_keep_count < 2 then
        raise exception 'BRAIN_INVALID_KEEP_COUNT: refusing brain-sync retention prune with keep_count %: at least the newest 2 complete runs must be kept', p_keep_count;
    end if;
    if p_run_id is null or length(p_run_id) = 0 then
        raise exception 'BRAIN_INVALID_RUN: publish requires a run id';
    end if;

    -- Serialize publication + prune across concurrent syncs. Child
    -- writes are fenced per-run by the child triggers' FOR SHARE on
    -- the parent row against the FOR UPDATE below: a child
    -- transaction either commits before verification reads it, or
    -- blocks and then observes completed_at and is refused.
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
    -- New publications require the full source identity. A run already
    -- published before this migration (digest null) may re-verify by
    -- counts; its children are trigger-frozen from this migration on.
    if v_run.completed_at is null and v_run.child_content_digest is null then
        raise exception 'BRAIN_IDENTITY_MISSING: run % has no child content digest; refusing to publish or prune unbound content', p_run_id;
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

    if v_run.child_content_digest is not null
        and public.engineering_brain_child_content_digest(p_run_id) <> v_run.child_content_digest then
        raise exception 'BRAIN_CONTENT_DIGEST_MISMATCH: run % stored child content does not match its claimed identity digest; refusing to publish or prune', p_run_id;
    end if;

    -- Re-verify every OTHER complete run before trusting any of them
    -- toward keep or deleting any of them. An invalid complete
    -- marker (counts or digest) refuses the whole publish/prune --
    -- it must never displace or delete a valid recovery snapshot.
    select r.id into v_bad_run_id
    from engineering_brain_runs r
    where r.completed_at is not null
      and r.id <> p_run_id
      and (
          r.expected_record_count is null
          or r.expected_excluded_count is null
          or r.expected_bug_fix_count is null
          or (select count(*) from engineering_brain_records c where c.run_id = r.id) <> r.expected_record_count
          or (select count(*) from engineering_brain_excluded c where c.run_id = r.id) <> r.expected_excluded_count
          or (select count(*) from engineering_brain_bug_fixes c where c.run_id = r.id) <> r.expected_bug_fix_count
          or (r.child_content_digest is not null
              and public.engineering_brain_child_content_digest(r.id) <> r.child_content_digest)
      )
    limit 1;
    if v_bad_run_id is not null then
        raise exception 'BRAIN_COMPLETE_RUN_INVALID: complete run % fails count/digest re-verification; refusing to publish or prune until an operator repairs it', v_bad_run_id;
    end if;

    perform set_config('forge.brain_publish', '1', true);
    update engineering_brain_runs
    set completed_at = coalesce(completed_at, now())
    where id = p_run_id;

    -- Delete only complete runs beyond the newest p_keep_count
    -- complete runs. The just-published run is protected even if an
    -- out-of-order manifest ranks it below the keep window.
    -- Incomplete runs (completed_at is null) are excluded from both
    -- the ranking and the delete set. The prune flag lets the child
    -- fence distinguish this cascade from a writer mutation.
    perform set_config('forge.brain_prune', '1', true);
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
