-- 20261212000000_forge_work_package_delete_fk_completion.sql
--
-- PR #861 fix round: a project-linked draft package could never be
-- deleted. forge_work_package_links (20261113000000, append-only
-- link/unlink audit, FK to forge_work_packages ON DELETE RESTRICT)
-- was neither counted by forge_work_package_deletion_blocker_counts
-- nor purged by forge_work_delete_empty_draft_package, so the final
-- DELETE raised an FK violation, deleteWorkPackage bare-threw it,
-- and the route genericized it to 500 "Unable to complete the
-- request." -- the exact live-check symptom on WP-0021
-- (ZZ-LiveCheck-DeleteTest, assigned to ZZ-LiveCheck-Project).
--
-- A full FK audit of every migration (every table with an FK to
-- forge_work_packages (owner_id, id)) found the same class of gap
-- in three more families that were counted only indirectly, via
-- retired-parent joins, or not at all:
--   * busts + bust revisions (20261115000000) -- never counted;
--   * budget allocations + revisions + lines (20261121000000) --
--     counted only when their control estimate was retired;
--   * milestones + revisions (20261111000000 slice 9) -- never
--     counted;
--   * planning-process instances + revisions (20261112000000) --
--     never counted (checklist working state, purged like steps).
--
-- This migration carries forward main's current blocker counter
-- (20261120000000, incl. the PR #784 carry-forward arms) and delete
-- RPC (20261111000000 batch1) and completes them:
--   1. blocker_counts: budget_allocations and bust_change_order_links
--      become active-only counts (their retired-parent permanent
--      blocks were stopgaps for missing purges; the purge order
--      below removes the FK hazard they guarded). New active-only
--      arms: busts, bust_revisions, budget_allocation_revisions,
--      budget_lines, milestones, milestone_revisions. Field
--      verifications stay counted all-rows (audit evidence, no
--      delete path -- unchanged).
--   2. Delete RPC purges, children before parents, inside the same
--      subtransaction as the existing purges: package link audit
--      rows (the forge_work_package_deletions tombstone is the
--      surviving record; counting links as blockers would be a dead
--      end because unlinking writes another audit row), planning
--      revisions/instances, the retired bust family (links,
--      revisions, busts), and the retired budget-allocation family
--      (lines, revisions, allocations) -- allocations before control
--      estimates and bust links before change orders, so the
--      existing retired-family purges cannot FK-fail.
--   3. Defense in depth: restrict_violation (23001) and
--      foreign_key_violation (23503) around the final DELETE return
--      a clean 'blocked' result with recomputed blockers and the
--      constraint name (server-side logging only). A future
--      uncounted FK degrades to 409, never 500.
--
-- File-only in PR #861: production apply needs Jason's word.
-- Previews share the production backend, so the SQL leg is proven
-- by the PGlite migration test, not live, until applied.

create or replace function public.forge_work_package_deletion_blocker_counts(
  p_owner_id text,
  p_package_id text
) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not public.forge_has_app_entitlement(p_owner_id, 'planner') then
    raise exception 'FORGE_TRIAL_ENTITLEMENT_REQUIRED' using errcode = '42501';
  end if;
  return (
select coalesce(
    jsonb_agg(
      jsonb_build_object('type', t.type, 'count', t.count)
      order by t.type
    ),
    '[]'::jsonb
  )
  from (
    select 'attestations'::text as type, count(*)::int as count
      from forge_work_gate_attestations
      where owner_id = p_owner_id and package_id = p_package_id
    union all
    select 'budget_revisions', count(*)::int
      from forge_work_package_budget_revisions
      where owner_id = p_owner_id and package_id = p_package_id
    union all
    -- 20261212000000: budget allocations now purge with the package
    -- when retired (see the delete RPC), so only ACTIVE allocations
    -- block. This replaces the 20261120000000 carry-forward arm that
    -- counted allocations of retired estimates as permanent blockers
    -- because the estimate purge would have FK-failed on them; the
    -- purge order (allocations before estimates) removes that hazard.
    select 'budget_allocations', count(*)::int
      from forge_work_budget_allocations
      where owner_id = p_owner_id and work_package_id = p_package_id
        and retired_at is null
    union all
    select 'gate_evaluations', count(*)::int
      from forge_work_gate_evaluations
      where owner_id = p_owner_id and package_id = p_package_id
    union all
    select 'gate_overrides', count(*)::int
      from forge_work_gate_overrides
      where owner_id = p_owner_id and package_id = p_package_id
    union all
    select 'link_confirmations', count(*)::int
      from forge_work_link_confirmations c
      where c.owner_id = p_owner_id
        and exists (
          select 1 from forge_work_links l
          where l.owner_id = c.owner_id and l.id = c.link_id
            and ((l.source_domain = 'workmgmt' and l.source_type = 'work_package'
                  and l.source_id = p_package_id)
              or (l.target_domain = 'workmgmt' and l.target_type = 'work_package'
                  and l.target_id = p_package_id))
        )
    union all
    select 'links', count(*)::int
      from forge_work_links
      where owner_id = p_owner_id
        and ((source_domain = 'workmgmt' and source_type = 'work_package'
              and source_id = p_package_id)
          or (target_domain = 'workmgmt' and target_type = 'work_package'
              and target_id = p_package_id))
    union all
    select 'manpower_days', count(*)::int
      from forge_work_manpower_days
      where owner_id = p_owner_id and package_id = p_package_id
    union all
    select 'observations', count(*)::int
      from forge_work_inspection_observations
      where owner_id = p_owner_id and package_id = p_package_id
    union all
    select 'package_baselines', count(*)::int
      from forge_work_package_baselines
      where owner_id = p_owner_id and package_id = p_package_id
    union all
    select 'progress_snapshots', count(*)::int
      from forge_work_progress_snapshots
      where owner_id = p_owner_id and package_id = p_package_id
    union all
    select 'scope_baselines', count(*)::int
      from forge_work_scope_baselines
      where owner_id = p_owner_id and package_id = p_package_id
    union all
    select 'scope_changes', count(*)::int
      from forge_work_scope_changes
      where owner_id = p_owner_id and package_id = p_package_id
    union all
    select 'transitions', count(*)::int
      from forge_work_package_transitions
      where owner_id = p_owner_id and package_id = p_package_id
    union all
    select 'weekly_commitments', count(*)::int
      from forge_work_weekly_commitments
      where owner_id = p_owner_id and package_id = p_package_id
    union all
    select 'drawings', count(*)::int
      from forge_work_drawings
      where owner_id = p_owner_id and package_id = p_package_id
    union all
    select 'progress_entries', count(*)::int
      from forge_work_progress_entries
      where owner_id = p_owner_id and work_package_id = p_package_id
    -- --- changed by this fix: active-only (retired rows no longer block) ---
    union all
    select 'permit_annotations', count(*)::int
      from forge_work_permit_annotations
      where owner_id = p_owner_id and work_package_id = p_package_id
        and retired_at is null
    union all
    select 'permit_annotation_revisions', count(*)::int
      from forge_work_permit_annotation_revisions r
      where r.owner_id = p_owner_id
        and exists (
          select 1 from forge_work_permit_annotations a
          where a.owner_id = r.owner_id and a.id = r.annotation_id
            and a.work_package_id = p_package_id and a.retired_at is null
        )
    union all
    select 'craft_assignments', count(*)::int
      from forge_work_craft_assignments
      where owner_id = p_owner_id and work_package_id = p_package_id
        and retired_at is null
    union all
    select 'craft_assignment_revisions', count(*)::int
      from forge_work_craft_assignment_revisions r
      where r.owner_id = p_owner_id
        and exists (
          select 1 from forge_work_craft_assignments a
          where a.owner_id = r.owner_id and a.id = r.assignment_id
            and a.work_package_id = p_package_id and a.retired_at is null
        )
    union all
    select 'steps', count(*)::int
      from forge_work_steps
      where owner_id = p_owner_id and work_package_id = p_package_id
        and retired_at is null
    union all
    select 'step_revisions', count(*)::int
      from forge_work_step_revisions sr
      where sr.owner_id = p_owner_id
        and exists (
          select 1 from forge_work_steps s
          where s.owner_id = sr.owner_id and s.id = sr.step_id
            and s.work_package_id = p_package_id
            and s.retired_at is null
        )
    -- step_order intentionally dropped from this list -- see 20261110070000.
    union all
    select 'control_estimates', count(*)::int
      from forge_work_control_estimates
      where owner_id = p_owner_id and work_package_id = p_package_id
        and retired_at is null
    union all
    select 'control_estimate_revisions', count(*)::int
      from forge_work_control_estimate_revisions r
      where r.owner_id = p_owner_id
        and exists (
          select 1 from forge_work_control_estimates e
          where e.owner_id = r.owner_id and e.id = r.estimate_id
            and e.work_package_id = p_package_id and e.retired_at is null
        )
    union all
    select 'change_orders', count(*)::int
      from forge_work_change_orders
      where owner_id = p_owner_id and work_package_id = p_package_id
        and retired_at is null
    union all
    select 'change_order_revisions', count(*)::int
      from forge_work_change_order_revisions r
      where r.owner_id = p_owner_id
        and exists (
          select 1 from forge_work_change_orders o
          where o.owner_id = r.owner_id and o.id = r.change_order_id
            and o.work_package_id = p_package_id and o.retired_at is null
        )
    union all
    -- 20261212000000: bust change-order links purge with their bust
    -- when the bust is retired (see the delete RPC), so only links
    -- of ACTIVE busts block. This replaces the 20261120000000
    -- carry-forward arm that counted links of retired change orders
    -- as permanent blockers because the change-order purge would
    -- have FK-failed on them; the purge order (links before change
    -- orders) removes that hazard.
    select 'bust_change_order_links', count(*)::int
      from forge_work_package_bust_change_orders b
      where b.owner_id = p_owner_id
        and exists (
          select 1 from forge_work_package_busts u
          where u.owner_id = b.owner_id and u.id = b.bust_id
            and u.work_package_id = p_package_id and u.retired_at is null
        )
    union all
    select 'craft_rates', count(*)::int
      from forge_work_craft_rates
      where owner_id = p_owner_id and work_package_id = p_package_id
        and retired_at is null
    union all
    select 'craft_rate_revisions', count(*)::int
      from forge_work_craft_rate_revisions r
      where r.owner_id = p_owner_id
        and exists (
          select 1 from forge_work_craft_rates c
          where c.owner_id = r.owner_id and c.id = r.craft_rate_id
            and c.work_package_id = p_package_id and c.retired_at is null
        )
    -- --- added by the field-verification slice (20261120000000): ---
    -- --- verifications are immutable audit history with no hard- ---
    -- --- delete path, so ALL rows count, including retired ones. ---
    union all
    select 'field_verifications', count(*)::int
      from forge_work_field_verifications fv
      where fv.owner_id = p_owner_id and fv.work_package_id = p_package_id
    union all
    select 'field_verification_revisions', count(*)::int
      from forge_work_field_verification_revisions fvr
      join forge_work_field_verifications fv
        on fv.owner_id = fvr.owner_id and fv.id = fvr.verification_id
      where fv.owner_id = p_owner_id and fv.work_package_id = p_package_id
    union all
    select 'field_verification_links', count(*)::int
      from forge_work_field_verification_links fvl
      where fvl.owner_id = p_owner_id and fvl.work_package_id = p_package_id
    -- --- added by 20261212000000 (PR #861 fix round): the bust and
    -- --- budget-allocation families were never counted directly
    -- --- (only via retired-parent joins above), so an active bust
    -- --- or allocation on a draft hit the delete as a raw FK
    -- --- violation. Active rows block; retired rows purge in the
    -- --- delete RPC, children before parents.
    union all
    select 'busts', count(*)::int
      from forge_work_package_busts
      where owner_id = p_owner_id and work_package_id = p_package_id
        and retired_at is null
    union all
    select 'bust_revisions', count(*)::int
      from forge_work_package_bust_revisions r
      where r.owner_id = p_owner_id
        and exists (
          select 1 from forge_work_package_busts u
          where u.owner_id = r.owner_id and u.id = r.bust_id
            and u.work_package_id = p_package_id and u.retired_at is null
        )
    union all
    select 'budget_allocation_revisions', count(*)::int
      from forge_work_budget_allocation_revisions r
      where r.owner_id = p_owner_id
        and exists (
          select 1 from forge_work_budget_allocations a
          where a.owner_id = r.owner_id and a.id = r.allocation_id
            and a.work_package_id = p_package_id and a.retired_at is null
        )
    union all
    select 'budget_lines', count(*)::int
      from forge_work_budget_lines l
      where l.owner_id = p_owner_id
        and exists (
          select 1 from forge_work_budget_allocations a
          where a.owner_id = l.owner_id and a.id = l.allocation_id
            and a.work_package_id = p_package_id and a.retired_at is null
        )
    -- --- added by 20261212000000: milestones (20261111000000
    -- --- slice 9) FK to the package and were never counted, so a
    -- --- draft with instantiated milestones hit the delete as a
    -- --- raw FK violation. Active rows block; retired rows purge.
    union all
    select 'milestones', count(*)::int
      from forge_work_milestones
      where owner_id = p_owner_id and work_package_id = p_package_id
        and retired_at is null
    union all
    select 'milestone_revisions', count(*)::int
      from forge_work_milestone_revisions r
      where r.owner_id = p_owner_id
        and exists (
          select 1 from forge_work_milestones m
          where m.owner_id = r.owner_id and m.id = r.milestone_id
            and m.work_package_id = p_package_id and m.retired_at is null
        )
  ) t
  where t.count > 0
  );
end;
$$;

revoke all on function public.forge_work_package_deletion_blocker_counts(text, text)
  from public, anon, authenticated;
grant execute on function public.forge_work_package_deletion_blocker_counts(text, text)
  to service_role;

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

  v_blockers := forge_work_package_deletion_blocker_counts(
    p_owner_id, p_package_id);
  if jsonb_array_length(v_blockers) > 0 then
    return jsonb_build_object(
      'ok', false, 'error', 'blocked', 'blockers', v_blockers);
  end if;

  begin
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
      );

    delete from forge_work_package_bust_revisions
    where owner_id = p_owner_id
      and bust_id in (
        select id from forge_work_package_busts
        where owner_id = p_owner_id and work_package_id = p_package_id
      );

    delete from forge_work_package_busts
    where owner_id = p_owner_id and work_package_id = p_package_id;

    -- Budget allocations (20261121000000): lines and batch revisions
    -- before the allocations. Remaining allocations are retired by
    -- proof. Lines go first -- they FK to both the allocation and
    -- the package.
    delete from forge_work_budget_lines
    where owner_id = p_owner_id and work_package_id = p_package_id;

    delete from forge_work_budget_allocation_revisions
    where owner_id = p_owner_id
      and allocation_id in (
        select id from forge_work_budget_allocations
        where owner_id = p_owner_id and work_package_id = p_package_id
      );

    delete from forge_work_budget_allocations
    where owner_id = p_owner_id and work_package_id = p_package_id;

    -- Milestones (20261111000000 slice 9): revisions before the
    -- milestone rows. Remaining milestones are retired by proof.
    delete from forge_work_milestone_revisions
    where owner_id = p_owner_id
      and milestone_id in (
        select id from forge_work_milestones
        where owner_id = p_owner_id and work_package_id = p_package_id
      );

    delete from forge_work_milestones
    where owner_id = p_owner_id and work_package_id = p_package_id;

    delete from forge_work_step_drawing_link_revisions
    where owner_id = p_owner_id
      and link_id in (
        select id from forge_work_step_drawing_links
        where owner_id = p_owner_id and work_package_id = p_package_id
      );

    delete from forge_work_step_drawing_links
    where owner_id = p_owner_id and work_package_id = p_package_id;

    delete from forge_work_step_revisions
    where owner_id = p_owner_id
      and step_id in (
        select id from forge_work_steps
        where owner_id = p_owner_id and work_package_id = p_package_id
      );

    delete from forge_work_steps
    where owner_id = p_owner_id and work_package_id = p_package_id;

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
      );
    delete from forge_work_permit_annotations
    where owner_id = p_owner_id and work_package_id = p_package_id;

    delete from forge_work_craft_assignment_revisions
    where owner_id = p_owner_id
      and assignment_id in (
        select id from forge_work_craft_assignments
        where owner_id = p_owner_id and work_package_id = p_package_id
      );
    delete from forge_work_craft_assignments
    where owner_id = p_owner_id and work_package_id = p_package_id;

    delete from forge_work_control_estimate_revisions
    where owner_id = p_owner_id
      and estimate_id in (
        select id from forge_work_control_estimates
        where owner_id = p_owner_id and work_package_id = p_package_id
      );
    delete from forge_work_control_estimates
    where owner_id = p_owner_id and work_package_id = p_package_id;

    delete from forge_work_change_order_revisions
    where owner_id = p_owner_id
      and change_order_id in (
        select id from forge_work_change_orders
        where owner_id = p_owner_id and work_package_id = p_package_id
      );
    delete from forge_work_change_orders
    where owner_id = p_owner_id and work_package_id = p_package_id;

    delete from forge_work_craft_rate_revisions
    where owner_id = p_owner_id
      and craft_rate_id in (
        select id from forge_work_craft_rates
        where owner_id = p_owner_id and work_package_id = p_package_id
      );
    delete from forge_work_craft_rates
    where owner_id = p_owner_id and work_package_id = p_package_id;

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
