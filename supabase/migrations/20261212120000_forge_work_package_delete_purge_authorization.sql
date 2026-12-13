-- 20261212120000_forge_work_package_delete_purge_authorization.sql
--
-- PR #861 fix round 2 (ChatGPT NEEDS CHANGES at 6f97dfd8: 1 P1,
-- 1 P2). This migration answers the P1; the P2 (unknown-outcome
-- wording + reconcile) is JS-side in the same fix round.
--
-- P1, proven on the full chain: applying the full migration chain
-- (333 migrations at the FR1 head) in order in PGlite and dumping
-- pg_trigger at chain end shows exactly one unconditional
-- immutability trigger on a table the delete RPC purges:
--   forge_work_package_bust_revisions_immutable_trg
--   (20261115000000) BEFORE UPDATE OR DELETE, unconditional raise.
-- No later migration supersedes it. The FR1 purge of bust
-- revisions would therefore raise in production for any package
-- with a retired bust -- the FR1 fixture passed only because it
-- never installed the real trigger. The only other immutability
-- trigger in the purge families,
-- forge_work_field_verification_revisions_immutable_trg, sits on
-- a table the RPC never deletes (field verifications count as
-- blockers all-rows), so that history stays preserved untouched.
-- Every other trigger on purged tables is conditional and passes
-- for the owner delete path (forge_test_guard_mutation returns
-- early for the owner; forge_trial_planner_entitlement raises
-- 42501, mapped to 403).
--
-- Resolution (narrowest correct path): bust revisions FK to
-- busts ON DELETE RESTRICT, and busts FK to the package, so a
-- retired bust's revisions cannot be preserved detached -- they
-- must purge for the bust (and therefore the package) to delete.
-- The trigger now honors exactly one DELETE shape: a
-- transaction-local setting naming the package being deleted,
-- set only inside forge_work_delete_empty_draft_package after
-- eligibility, version, code, family locks, and the blocker
-- count have all passed, and only for revisions of RETIRED busts
-- of that package. UPDATE still always raises; every other
-- DELETE still raises; the setting dies with the transaction.
-- No global trigger disable anywhere.
--
-- *** OWNER POLICY FLAG (Jason): this mechanism lets the delete
-- *** RPC destroy bust revision history for a retired bust when
-- *** its eligible empty-draft package is deleted (the
-- *** forge_work_package_deletions tombstone remains the
-- *** surviving record). It is implemented here so it can be
-- *** reviewed, but it is NOT pre-approved: Jason's explicit
-- *** policy word is required before this migration applies in
-- *** production (the apply already needs his word; this rides
-- *** with it). If he declines, the fallback is to count retired
-- *** busts with revisions as permanent blockers.
--
-- Writer serialization (P1 second half): the FR1 RPC locked only
-- the package row, counted blockers, then purged unconditionally
-- by package ("retired by proof"). Bust/milestone transition
-- RPCs lock only the child row and plain-select the package
-- (20261115000000, slice 9), and bust reopen from RETIRED is a
-- legal transition -- so a reactivation could interleave between
-- count and purge and be deleted as if retired. The RPC now
-- locks every purgeable family's parent rows FOR UPDATE (fixed
-- table order) before counting, counts under lock, and every
-- purge DELETE re-proves retirement in its own predicate
-- (defense in depth: even a hypothetical missed lock degrades to
-- the FK 'blocked' path, never deletes an active row).
-- Child-first writers never wait on the package lock, so no
-- deadlock cycle exists; a deadlock handler returns
-- version_conflict as belt-and-braces. Allocation writers
-- already lock the package first (20261121000000).
--
-- File-only in PR #861: production apply needs Jason's word.

-- 1. Scoped purge authorization on the bust-revision trigger.
create or replace function public.forge_work_package_bust_revisions_immutable()
returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE'
     and coalesce(
           current_setting('forge_work.delete_purge_package_id', true),
           '') <> ''
     and exists (
       select 1 from public.forge_work_package_busts b
       where b.owner_id = old.owner_id
         and b.id = old.bust_id
         and b.work_package_id
             = current_setting('forge_work.delete_purge_package_id', true)
         and b.retired_at is not null
     ) then
    return old;
  end if;
  raise exception 'forge_work: bust revisions are append-only — record a new revision, never edit history';
end $$;

-- 2. Delete RPC: family locks, count under lock, purge
--    authorization setting, retired predicates on every purge.
create or replace function forge_work_delete_empty_draft_package(
  p_owner_id text,
  p_package_id text,
  p_expected_version integer,
  p_confirm_code text
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_caller text := nullif(auth.uid()::text, '');
  v_pkg forge_work_packages%rowtype;
  v_blockers jsonb;
  v_deletion forge_work_package_deletions%rowtype;
  v_deleted_count integer;
  v_constraint text;
begin
  if v_caller is null then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;

  select * into v_pkg from forge_work_packages
  where owner_id = p_owner_id and id = p_package_id
  for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;

  -- Primary-owner authority, revalidated against the locked row's
  -- workspace. Members are forbidden; non-members learn nothing.
  if v_caller <> p_owner_id then
    if has_workspace_access(p_owner_id) then
      return jsonb_build_object('ok', false, 'error', 'forbidden');
    end if;
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;

  if v_pkg.status <> 'draft' then
    return jsonb_build_object(
      'ok', false, 'error', 'not_draft', 'status', v_pkg.status);
  end if;
  if p_expected_version is null or v_pkg.version <> p_expected_version then
    return jsonb_build_object('ok', false, 'error', 'version_conflict');
  end if;
  if p_confirm_code is null or p_confirm_code <> v_pkg.code then
    return jsonb_build_object('ok', false, 'error', 'code_mismatch');
  end if;

  -- Writer serialization (FR2, ChatGPT P1): the package row lock
  -- above does not stop child-row writers -- bust/milestone
  -- transition RPCs lock only the child row, then plain-select the
  -- package (verified in 20261115000000 / slice 9), so a retired
  -- bust could reopen between the blocker count and the purge.
  -- Lock every purgeable family's parent rows FOR UPDATE (fixed
  -- table order) before counting: transitions and revision inserts
  -- (FK KEY SHARE on the parent) serialize against these locks,
  -- and child inserts serialize against the package lock. Child-
  -- first writers never wait on the package lock, so no deadlock
  -- cycle exists; the deadlock handler below is belt-and-braces.
  begin
    perform 1 from forge_work_budget_allocations
      where owner_id = p_owner_id and work_package_id = p_package_id
      for update;
    perform 1 from forge_work_change_orders
      where owner_id = p_owner_id and work_package_id = p_package_id
      for update;
    perform 1 from forge_work_control_estimates
      where owner_id = p_owner_id and work_package_id = p_package_id
      for update;
    perform 1 from forge_work_craft_assignments
      where owner_id = p_owner_id and work_package_id = p_package_id
      for update;
    perform 1 from forge_work_craft_rates
      where owner_id = p_owner_id and work_package_id = p_package_id
      for update;
    perform 1 from forge_work_milestones
      where owner_id = p_owner_id and work_package_id = p_package_id
      for update;
    perform 1 from forge_work_package_busts
      where owner_id = p_owner_id and work_package_id = p_package_id
      for update;
    perform 1 from forge_work_permit_annotations
      where owner_id = p_owner_id and work_package_id = p_package_id
      for update;
    perform 1 from forge_work_planning_process_instances
      where owner_id = p_owner_id and work_package_id = p_package_id
      for update;
    perform 1 from forge_work_step_drawing_links
      where owner_id = p_owner_id and work_package_id = p_package_id
      for update;
    perform 1 from forge_work_steps
      where owner_id = p_owner_id and work_package_id = p_package_id
      for update;

    -- Count under lock: the numbers below cannot move until this
    -- transaction ends.
    v_blockers := forge_work_package_deletion_blocker_counts(
      p_owner_id, p_package_id);
    if jsonb_array_length(v_blockers) > 0 then
      return jsonb_build_object(
        'ok', false, 'error', 'blocked', 'blockers', v_blockers);
    end if;

    -- Narrowly authorized bust-revision purge (FR2, ChatGPT P1):
    -- bust revisions are append-only (20261115000000 trigger). The
    -- only DELETE the trigger honors is one carrying this
    -- transaction-local setting, set here -- after eligibility,
    -- version, code, locks, and the blocker count have all passed
    -- -- naming exactly this package, and only for revisions of
    -- RETIRED busts. It dies with the transaction (and with this
    -- subtransaction on rollback). Jason's explicit policy word is
    -- required before this migration applies in production.
    perform set_config(
      'forge_work.delete_purge_package_id', p_package_id, true);
    -- Step-family cleanup (20261110070000, unchanged): children before
    -- parents.
    delete from forge_work_package_links
    where owner_id = p_owner_id and package_id = p_package_id;

    -- Planning-process checklist state (20261112000000): revisions
    -- first, then the per-step instances they audit.
    delete from forge_work_planning_process_revisions
    where owner_id = p_owner_id
      and work_package_id = p_package_id;

    delete from forge_work_planning_process_instances
    where owner_id = p_owner_id and work_package_id = p_package_id;

    -- Bust family (20261115000000): change-order links and revisions
    -- before the bust rows. Remaining busts are retired by proof.
    delete from forge_work_package_bust_change_orders
    where owner_id = p_owner_id
      and bust_id in (
        select id from forge_work_package_busts
        where owner_id = p_owner_id and work_package_id = p_package_id
          and retired_at is not null
      );

    delete from forge_work_package_bust_revisions
    where owner_id = p_owner_id
      and bust_id in (
        select id from forge_work_package_busts
        where owner_id = p_owner_id and work_package_id = p_package_id
          and retired_at is not null
      );

    delete from forge_work_package_busts
    where owner_id = p_owner_id and work_package_id = p_package_id
      and retired_at is not null;

    -- Budget allocations (20261121000000): lines and batch revisions
    -- before the allocations. Remaining allocations are retired by
    -- proof. Lines go first -- they FK to both the allocation and
    -- the package.
    delete from forge_work_budget_lines
    where owner_id = p_owner_id and work_package_id = p_package_id
      and allocation_id in (
        select id from forge_work_budget_allocations
        where owner_id = p_owner_id and work_package_id = p_package_id
          and retired_at is not null
      );

    delete from forge_work_budget_allocation_revisions
    where owner_id = p_owner_id
      and allocation_id in (
        select id from forge_work_budget_allocations
        where owner_id = p_owner_id and work_package_id = p_package_id
          and retired_at is not null
      );

    delete from forge_work_budget_allocations
    where owner_id = p_owner_id and work_package_id = p_package_id
      and retired_at is not null;

    -- Milestones (20261111000000 slice 9): revisions before the
    -- milestone rows. Remaining milestones are retired by proof.
    delete from forge_work_milestone_revisions
    where owner_id = p_owner_id
      and milestone_id in (
        select id from forge_work_milestones
        where owner_id = p_owner_id and work_package_id = p_package_id
          and retired_at is not null
      );

    delete from forge_work_milestones
    where owner_id = p_owner_id and work_package_id = p_package_id
      and retired_at is not null;

    delete from forge_work_step_drawing_link_revisions
    where owner_id = p_owner_id
      and link_id in (
        select id from forge_work_step_drawing_links
        where owner_id = p_owner_id and work_package_id = p_package_id
          and step_id in (
            select id from forge_work_steps
            where owner_id = p_owner_id
              and work_package_id = p_package_id
              and retired_at is not null
          )
      );

    delete from forge_work_step_drawing_links
    where owner_id = p_owner_id and work_package_id = p_package_id
      and step_id in (
        select id from forge_work_steps
        where owner_id = p_owner_id and work_package_id = p_package_id
          and retired_at is not null
      );

    delete from forge_work_step_revisions
    where owner_id = p_owner_id
      and step_id in (
        select id from forge_work_steps
        where owner_id = p_owner_id and work_package_id = p_package_id
          and retired_at is not null
      );

    delete from forge_work_steps
    where owner_id = p_owner_id and work_package_id = p_package_id
      and retired_at is not null;

    delete from forge_work_step_order
    where owner_id = p_owner_id and work_package_id = p_package_id;

    -- This migration's five additions: each is revisions-then-parent, by
    -- construction every remaining row here is retired (an active one
    -- would have shown up in v_blockers above and we would never reach
    -- this line).
    delete from forge_work_permit_annotation_revisions
    where owner_id = p_owner_id
      and annotation_id in (
        select id from forge_work_permit_annotations
        where owner_id = p_owner_id and work_package_id = p_package_id
          and retired_at is not null
      );
    delete from forge_work_permit_annotations
    where owner_id = p_owner_id and work_package_id = p_package_id
      and retired_at is not null;

    delete from forge_work_craft_assignment_revisions
    where owner_id = p_owner_id
      and assignment_id in (
        select id from forge_work_craft_assignments
        where owner_id = p_owner_id and work_package_id = p_package_id
          and retired_at is not null
      );
    delete from forge_work_craft_assignments
    where owner_id = p_owner_id and work_package_id = p_package_id
      and retired_at is not null;

    delete from forge_work_control_estimate_revisions
    where owner_id = p_owner_id
      and estimate_id in (
        select id from forge_work_control_estimates
        where owner_id = p_owner_id and work_package_id = p_package_id
          and retired_at is not null
      );
    delete from forge_work_control_estimates
    where owner_id = p_owner_id and work_package_id = p_package_id
      and retired_at is not null;

    delete from forge_work_change_order_revisions
    where owner_id = p_owner_id
      and change_order_id in (
        select id from forge_work_change_orders
        where owner_id = p_owner_id and work_package_id = p_package_id
          and retired_at is not null
      );
    delete from forge_work_change_orders
    where owner_id = p_owner_id and work_package_id = p_package_id
      and retired_at is not null;

    delete from forge_work_craft_rate_revisions
    where owner_id = p_owner_id
      and craft_rate_id in (
        select id from forge_work_craft_rates
        where owner_id = p_owner_id and work_package_id = p_package_id
          and retired_at is not null
      );
    delete from forge_work_craft_rates
    where owner_id = p_owner_id and work_package_id = p_package_id
      and retired_at is not null;

    -- Mutation claim: tombstone insert + version-fenced delete in one
    -- subtransaction. The DELETE itself re-proves the checked version at
    -- the mutation boundary; unless exactly one row is deleted the
    -- sentinel exception rolls the whole claim back (tombstone included)
    -- and the caller gets version_conflict — a concurrent package UPDATE
    -- is never silently lost to a stale delete.
    insert into forge_work_package_deletions
      (owner_id, package_id, code, title, prior_status, package_version,
       deleted_by)
    values
      (p_owner_id, p_package_id, v_pkg.code, v_pkg.title, v_pkg.status,
       v_pkg.version, v_caller)
    returning * into v_deletion;

    delete from forge_work_packages
    where owner_id = p_owner_id and id = p_package_id
      and version = p_expected_version;
    get diagnostics v_deleted_count = row_count;
    if v_deleted_count <> 1 then
      raise exception 'forge_work_package_delete_version_conflict';
    end if;
  exception
    when raise_exception then
      if sqlerrm = 'forge_work_package_delete_version_conflict' then
        return jsonb_build_object('ok', false, 'error', 'version_conflict');
      end if;
      raise;
    when deadlock_detected or serialization_failure then
      -- A concurrent writer held a child row this delete needed (or
      -- vice versa). The subtransaction rolled back; nothing was
      -- deleted. Answer as a version conflict: refresh and retry.
      return jsonb_build_object('ok', false, 'error', 'version_conflict');
    when restrict_violation or foreign_key_violation then
      -- Defense in depth (20261212000000): some FK this function does
      -- not know about still references the package (a future table,
      -- or a child row inserted concurrently). The subtransaction
      -- has already rolled back every purge and the tombstone, so
      -- the package is untouched. Recompute the blockers and answer
      -- 'blocked' -- a clean, explainable 409 -- instead of letting
      -- a raw FK error become a 500. Both SQLSTATEs are named: ON
      -- DELETE RESTRICT raises 23001 (restrict_violation), NO ACTION
      -- raises 23503 (foreign_key_violation) -- catching only 23503
      -- would miss every RESTRICT FK in this schema. The constraint
      -- name rides along for server-side logging only.
      get stacked diagnostics v_constraint = constraint_name;
      return jsonb_build_object(
        'ok', false,
        'error', 'blocked',
        'blockers', public.forge_work_package_deletion_blocker_counts(p_owner_id, p_package_id),
        'constraint', v_constraint
      );
  end;

  return jsonb_build_object(
    'ok', true,
    'deletion', jsonb_build_object(
      'package_id', v_deletion.package_id,
      'code', v_deletion.code,
      'title', v_deletion.title,
      'prior_status', v_deletion.prior_status,
      'deleted_at', v_deletion.deleted_at
    )
  );
end $$;

revoke all on function forge_work_delete_empty_draft_package(text, text, integer, text)
  from public, anon, authenticated;
grant execute on function forge_work_delete_empty_draft_package(text, text, integer, text)
  to authenticated, service_role;
