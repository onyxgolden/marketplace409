-- 20261212180000_forge_work_package_delete_purge_authority.sql
--
-- PR #861 fix round 3 (ChatGPT NEEDS CHANGES at 9ed02924: 1 P1,
-- 1 P2). This migration answers the P1; the P2 (tombstone-backed
-- confirmation on the client) is JS-side in the same fix round.
--
-- P1 (FR2 verdict, partial): the FR2 trigger honored a
-- transaction-local GUC (forge_work.delete_purge_package_id) as
-- the purge authorization. A custom GUC is caller-settable -- any
-- session that can run SQL can set it -- so the GUC alone is
-- scoping, not authorization, and does not prove RPC provenance.
--
-- Independent authority, enforced here in two layers:
--
--   1. Role authority in the trigger. The bust-revision DELETE is
--      now honored only when the executing role IS the owner role
--      of forge_work_delete_empty_draft_package (looked up from
--      pg_proc at fire time). The delete RPC is SECURITY DEFINER
--      owned by the migration role (postgres), so inside the RPC
--      current_user is that owner role; a direct DELETE from any
--      application role (anon, authenticated, service_role) runs
--      as that role and can never satisfy the check, forged GUC
--      or not. The GUC remains as scoping (which package, retired
--      busts only); the role is the authority. UPDATE always
--      raises. The database owner role itself (postgres /
--      superuser) is outside this boundary by definition -- it
--      owns the schema and could disable the trigger outright;
--      no in-database control constrains the owner, and none is
--      claimed here. Every reachable application mutation path
--      (PostgREST anon/authenticated/service_role) is inside it.
--
--   2. Grants. Every purged family was already created
--      SELECT-only for application roles (slices 3-9 revoke-all
--      + grant-select pattern, verified on the full chain by the
--      FR3 fixture's relacl dump), so no application role holds
--      DELETE or UPDATE on any purged table today. The revokes
--      below restate that posture explicitly for DELETE/UPDATE
--      across all purged tables, so a future default-privilege
--      drift cannot silently re-open a direct purge path: a
--      forged-GUC direct DELETE now fails at the privilege layer
--      (42501) before the trigger even fires, and would fail at
--      the trigger's role check if a grant ever reappeared.
--      All legitimate mutations of these tables run through
--      SECURITY DEFINER RPCs owned by the migration role, which
--      these revokes do not touch. forge_work_packages itself is
--      deliberately NOT in this list: package edits are a direct
--      authenticated UPDATE flow.
--
-- *** OWNER POLICY FLAG (Jason, unchanged from FR2): the
-- *** bust-revision purge mechanism lets the delete RPC destroy
-- *** bust revision history for a retired bust when its eligible
-- *** empty-draft package is deleted (the
-- *** forge_work_package_deletions tombstone remains the
-- *** surviving record). It is implemented so it can be
-- *** reviewed, but it is NOT pre-approved: Jason's explicit
-- *** policy word is required before this migration (and
-- *** 20261212120000) applies in production. If he declines,
-- *** the fallback is to count retired busts with revisions as
-- *** permanent blockers.
--
-- File-only in PR #861: production apply needs Jason's word.

-- 1. Role authority on the bust-revision immutability trigger.
--    The GUC scopes the purge to one package's retired busts;
--    current_user must be the delete RPC's owner role (definer
--    context) for the DELETE to be honored.
create or replace function public.forge_work_package_bust_revisions_immutable()
returns trigger language plpgsql as $$
declare
  v_rpc_owner text;
begin
  if tg_op = 'DELETE' then
    select pg_get_userbyid(p.proowner) into v_rpc_owner
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname = 'forge_work_delete_empty_draft_package'
    limit 1;
    if v_rpc_owner is not null
       and current_user = v_rpc_owner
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
  end if;
  raise exception 'forge_work: bust revisions are append-only — record a new revision, never edit history';
end $$;

-- 2. Restated DELETE/UPDATE revokes across every purged table
--    (drift-proofing; the slices already grant SELECT only).
--    Named roles are revoked explicitly per the PR #766 lesson:
--    REVOKE ... FROM public alone is a no-op against Supabase's
--    named-role default privileges.
revoke delete, update on table public.forge_work_package_links
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_planning_process_revisions
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_planning_process_instances
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_package_bust_change_orders
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_package_bust_revisions
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_package_busts
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_budget_lines
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_budget_allocation_revisions
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_budget_allocations
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_milestone_revisions
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_milestones
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_step_drawing_link_revisions
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_step_drawing_links
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_step_revisions
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_steps
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_step_order
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_permit_annotation_revisions
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_permit_annotations
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_craft_assignment_revisions
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_craft_assignments
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_control_estimate_revisions
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_control_estimates
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_change_order_revisions
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_change_orders
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_craft_rate_revisions
  from public, anon, authenticated, service_role;
revoke delete, update on table public.forge_work_craft_rates
  from public, anon, authenticated, service_role;
