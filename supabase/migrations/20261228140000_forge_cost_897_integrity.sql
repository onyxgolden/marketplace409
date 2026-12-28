-- FORGE Cost Tracking integrity fix-forward for #897 (ChatGPT post-merge
-- re-review, Dec 28, 2026). Two P1 findings, both in the database layer so
-- the guarantees hold for direct writes, not only API writes:
--
-- 1. Cycle race: cost_codes_prevent_cycle() walked ancestors without
--    serializing reparenting. Concurrent transactions could set
--    A.parent = B and B.parent = A while each still saw the other as a
--    root; both committed and the tree had a cycle. The trigger now takes
--    a per-owner transaction advisory lock before walking, so parent
--    writes for one workspace serialize and the second walk (READ
--    COMMITTED, the PostgREST default) sees the first transaction's
--    committed parent and refuses the closing edge. Different owners do
--    not block each other. A REPEATABLE READ writer's snapshot would not
--    see the committed edge even after waiting on the lock, so a
--    non-root parent write under REPEATABLE READ is refused with 40001
--    (retry in READ COMMITTED) instead of silently committing a cycle.
--
-- 2. Forgeable audit history: 20261224130000 granted authenticated INSERT
--    on cost_budget_revisions with any has_workspace_access(owner_id) row,
--    so a caller could insert fabricated old_values/new_values/
--    changed_by/changed_at for an existing line, and the trigger actor
--    coalesce(new.updated_by, new.created_by) was caller-writable through
--    direct budget writes. Now:
--      - authenticated is SELECT-only on cost_budget_revisions (insert
--        policy dropped); service_role direct insert/update/delete is
--        revoked too. The ONLY inserter is the revision trigger, a
--        SECURITY DEFINER function owned by the migration role.
--      - the actor is derived from trusted context, never row columns:
--        auth.uid() for a signed-in caller, the explicit 'service_role'
--        marker for a service-role write, null for a direct database
--        session with no JWT. A BEFORE trigger stamps the same trusted
--        actor (and server timestamps) onto cost_budget_lines itself, so
--        the old/new snapshots inside the revision cannot carry a spoofed
--        updated_by/created_by either, and created_by/created_at cannot
--        be rewritten by an update.
--
-- Unchanged on purpose (separate policy, per the verdict): deleting a
-- budget line still cascades its revisions; the cost posting rule is not
-- touched. No gate change.
--
-- FILE ONLY -- applying this to production needs Jason's separate word.
-- No production writes were made to build or test this migration.

-- ---------------------------------------------------------------------------
-- 1. Serialize cost-code reparenting per owner, then walk ancestors.
-- ---------------------------------------------------------------------------

create or replace function public.cost_codes_prevent_cycle()
returns trigger
language plpgsql
set search_path = public
as $$
declare
    ancestor_id text := new.parent_id;
    hops integer := 0;
begin
    -- Serialize every parent write for this workspace for the rest of the
    -- transaction. On an owner move, lock both owners in a deterministic
    -- order so two opposite moves cannot deadlock each other.
    if tg_op = 'UPDATE' and old.owner_id <> new.owner_id then
        perform pg_advisory_xact_lock(
            hashtextextended('cost_codes_tree:' || least(old.owner_id, new.owner_id), 897));
        perform pg_advisory_xact_lock(
            hashtextextended('cost_codes_tree:' || greatest(old.owner_id, new.owner_id), 897));
    else
        perform pg_advisory_xact_lock(
            hashtextextended('cost_codes_tree:' || new.owner_id, 897));
    end if;

    -- The lock only helps if the walk reads the latest committed tree.
    -- REPEATABLE READ pins the snapshot from before the wait, so the
    -- closing edge of a cycle would still look legal; refuse and let the
    -- caller retry in READ COMMITTED (SERIALIZABLE aborts one side via
    -- SSI and READ UNCOMMITTED is READ COMMITTED in PostgreSQL, so only
    -- REPEATABLE READ needs the guard). Root writes cannot close a cycle
    -- and stay allowed under any isolation level.
    if new.parent_id is not null
       and current_setting('transaction_isolation') = 'repeatable read' then
        raise exception 'cost code reparenting must run in read committed; retry the transaction'
            using errcode = '40001';
    end if;

    while ancestor_id is not null loop
        if ancestor_id = new.id then
            raise exception 'cost code % cannot be its own ancestor', new.code
                using errcode = '23514';
        end if;
        hops := hops + 1;
        if hops > 10000 then
            raise exception 'cost code ancestor chain too deep'
                using errcode = '23514';
        end if;
        select parent_id into ancestor_id
          from cost_codes
         where owner_id = new.owner_id and id = ancestor_id;
    end loop;
    return new;
end;
$$;

-- Fire on owner moves too: the row joins a different tree, so that tree's
-- lock and ancestor walk must apply to it.
drop trigger if exists cost_codes_prevent_cycle_trigger on cost_codes;
create trigger cost_codes_prevent_cycle_trigger
    before insert or update of parent_id, owner_id on cost_codes
    for each row execute function public.cost_codes_prevent_cycle();

revoke all on function public.cost_codes_prevent_cycle() from public;
revoke all on function public.cost_codes_prevent_cycle() from anon;
revoke all on function public.cost_codes_prevent_cycle() from authenticated;

-- ---------------------------------------------------------------------------
-- 2. Budget revisions: trigger-only insert, trusted actor.
-- ---------------------------------------------------------------------------

-- Stamp trusted actor + server timestamps onto the budget line itself.
-- Caller-supplied created_by/updated_by/created_at/updated_at are ignored:
-- on insert both actor columns and both timestamps are server-set; on
-- update created_by/created_at are preserved from the existing row and
-- updated_by/updated_at are server-set. The revision snapshot therefore
-- cannot contain a spoofed actor either.
create or replace function public.cost_budget_lines_stamp_actor()
returns trigger
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    -- Trusted context only: the JWT subject for a signed-in caller, an
    -- explicit marker for service-role writes, null for a direct database
    -- session with no JWT. Never a caller-writable column.
    v_actor text := coalesce(
        auth.uid()::text,
        case when auth.role() = 'service_role' then 'service_role' end
    );
begin
    if tg_op = 'INSERT' then
        new.created_by := v_actor;
        new.updated_by := v_actor;
        new.created_at := now();
        new.updated_at := now();
    else
        new.created_by := old.created_by;
        new.created_at := old.created_at;
        new.updated_by := v_actor;
        new.updated_at := now();
    end if;
    return new;
end;
$$;

drop trigger if exists cost_budget_lines_stamp_actor_trigger on cost_budget_lines;
create trigger cost_budget_lines_stamp_actor_trigger
    before insert or update on cost_budget_lines
    for each row execute function public.cost_budget_lines_stamp_actor();

-- Revision capture, now SECURITY DEFINER so it can insert after the
-- authenticated/service_role insert grants below are revoked. Actor is
-- re-derived from trusted context here as well (not read back from the
-- row), so the history stays authentic even if the stamp trigger is ever
-- bypassed. changed_at is the database clock, old/new are the real rows.
create or replace function public.cost_budget_lines_record_revision()
returns trigger
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    v_actor text := coalesce(
        auth.uid()::text,
        case when auth.role() = 'service_role' then 'service_role' end
    );
begin
    insert into cost_budget_revisions (
        owner_id, id, budget_line_id, changed_by, changed_at,
        old_values, new_values, reason
    ) values (
        new.owner_id,
        'cost_budget_revision_' || gen_random_uuid()::text,
        new.id,
        v_actor,
        now(),
        case when tg_op = 'UPDATE' then to_jsonb(old) else null end,
        to_jsonb(new),
        new.revision_reason
    );
    return new;
end;
$$;

drop trigger if exists cost_budget_lines_record_revision_trigger on cost_budget_lines;
create trigger cost_budget_lines_record_revision_trigger
    after insert or update on cost_budget_lines
    for each row execute function public.cost_budget_lines_record_revision();

revoke all on function public.cost_budget_lines_stamp_actor() from public;
revoke all on function public.cost_budget_lines_stamp_actor() from anon;
revoke all on function public.cost_budget_lines_stamp_actor() from authenticated;
revoke all on function public.cost_budget_lines_record_revision() from public;
revoke all on function public.cost_budget_lines_record_revision() from anon;
revoke all on function public.cost_budget_lines_record_revision() from authenticated;

-- Authenticated reads history; only the trigger writes it. Service-role
-- writes go through cost_budget_lines (actor stamped 'service_role'),
-- never directly into the history. Deleting a budget line still cascades
-- its revisions (unchanged policy): FK cascade is internal and does not
-- need a delete grant on this table.
revoke all on table cost_budget_revisions from public;
revoke all on table cost_budget_revisions from anon;
revoke all on table cost_budget_revisions from authenticated;
revoke insert, update, delete on table cost_budget_revisions from service_role;
grant select on table cost_budget_revisions to authenticated;
grant select on table cost_budget_revisions to service_role;

drop policy if exists "cost_budget_revisions_owner_insert" on cost_budget_revisions;
drop policy if exists "cost_budget_revisions_owner_select" on cost_budget_revisions;
create policy "cost_budget_revisions_owner_select" on cost_budget_revisions
    for select to authenticated
    using (has_workspace_access(owner_id));
