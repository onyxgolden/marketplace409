-- Close public write policies found by the Dec 21, 2026 exposure audit.
--
-- Live production state before this migration (read-only audit, Dec 21):
-- five directory tables carried `public`-role UPDATE/DELETE policies with
-- `qual = true`, so any unauthenticated caller holding the public anon key
-- could mutate or delete existing rows through PostgREST, bypassing the
-- app layer entirely. `businesses` also carried a public UPDATE policy that
-- OR-ed with the Jason-only UPDATE policy, making the Jason-only rule void.
-- `business_claims` allowed public SELECT of every claim (claimant email,
-- phone, notes) and public UPDATE (self-approval). `cash_buyers` public
-- SELECT read inactive rows despite its "active" policy name.
--
-- This migration closes mutation of existing rows to owners/admins and
-- authenticated users, keeps public directory reads and public submission
-- inserts working, and enables RLS on the 20 Team Brain tables that had it
-- disabled (they hold no anon/authenticated grants today; internal tb_*
-- role access is preserved through policies, with table ACLs unchanged).
--
-- Admin predicate matches the existing businesses policies and
-- AdminAuthorizationApplication: Jason's email claim.

-- ---------------------------------------------------------------------------
-- investor_properties: owner (created_by) or admin may update/delete.
-- Public SELECT and the authenticated owner INSERT policy are unchanged.
-- ---------------------------------------------------------------------------
drop policy if exists "Anyone can update investor properties" on public.investor_properties;
drop policy if exists "Anyone can delete investor properties" on public.investor_properties;

drop policy if exists investor_properties_owner_update on public.investor_properties;
create policy investor_properties_owner_update
  on public.investor_properties for update
  to authenticated
  using (
    auth.uid() = created_by
    or (auth.jwt() ->> 'email') = 'jasonmorgan99@gmail.com'
  )
  with check (
    auth.uid() = created_by
    or (auth.jwt() ->> 'email') = 'jasonmorgan99@gmail.com'
  );

drop policy if exists investor_properties_owner_delete on public.investor_properties;
create policy investor_properties_owner_delete
  on public.investor_properties for delete
  to authenticated
  using (
    auth.uid() = created_by
    or (auth.jwt() ->> 'email') = 'jasonmorgan99@gmail.com'
  );

-- ---------------------------------------------------------------------------
-- investor_wholesalers: no owner column exists yet, so UPDATE and DELETE
-- are admin-only until owner binding lands (ChatGPT PR #890 verdict,
-- bounded acceptance: fail closed now rather than ship authenticated-
-- anyone horizontal writes). Public SELECT and public submission INSERT
-- are unchanged; submissions are moderated by the admin writer.
-- ---------------------------------------------------------------------------
drop policy if exists "Anyone can update investor wholesalers" on public.investor_wholesalers;
drop policy if exists "Anyone can delete investor wholesalers" on public.investor_wholesalers;

drop policy if exists investor_wholesalers_admin_update on public.investor_wholesalers;
create policy investor_wholesalers_admin_update
  on public.investor_wholesalers for update
  to authenticated
  using ((auth.jwt() ->> 'email') = 'jasonmorgan99@gmail.com')
  with check ((auth.jwt() ->> 'email') = 'jasonmorgan99@gmail.com');

drop policy if exists investor_wholesalers_admin_delete on public.investor_wholesalers;
create policy investor_wholesalers_admin_delete
  on public.investor_wholesalers for delete
  to authenticated
  using ((auth.jwt() ->> 'email') = 'jasonmorgan99@gmail.com');

-- ---------------------------------------------------------------------------
-- cash_buyers: updating (including the soft delete via is_active = false)
-- is admin-only until owner binding lands (same bounded acceptance as
-- investor_wholesalers). Public SELECT now matches its name: active rows
-- only. Authenticated callers keep full read; writes are the admin's.
-- ---------------------------------------------------------------------------
drop policy if exists "Anyone can update cash buyers" on public.cash_buyers;
drop policy if exists "Anyone can view active cash buyers" on public.cash_buyers;

drop policy if exists cash_buyers_public_select_active on public.cash_buyers;
create policy cash_buyers_public_select_active
  on public.cash_buyers for select
  to public
  using (is_active = true);

drop policy if exists cash_buyers_authenticated_select on public.cash_buyers;
create policy cash_buyers_authenticated_select
  on public.cash_buyers for select
  to authenticated
  using (true);

drop policy if exists cash_buyers_admin_update on public.cash_buyers;
create policy cash_buyers_admin_update
  on public.cash_buyers for update
  to authenticated
  using ((auth.jwt() ->> 'email') = 'jasonmorgan99@gmail.com')
  with check ((auth.jwt() ->> 'email') = 'jasonmorgan99@gmail.com');

-- ---------------------------------------------------------------------------
-- businesses: remove the public UPDATE policy that voided the Jason-only
-- rule. A claimed business may be updated by Jason, or by an authenticated
-- claimant whose approved claim email matches their session email.
-- Public SELECT, authenticated INSERT, and Jason-only DELETE are unchanged.
-- ---------------------------------------------------------------------------
drop policy if exists "Allow updating claimed businesses" on public.businesses;

drop policy if exists businesses_claimed_owner_update on public.businesses;
create policy businesses_claimed_owner_update
  on public.businesses for update
  to authenticated
  using (
    exists (
      select 1
      from public.business_claims c
      where c.business_id = businesses.id
        and c.status = 'approved'
        and c.email = (auth.jwt() ->> 'email')
    )
  )
  with check (
    exists (
      select 1
      from public.business_claims c
      where c.business_id = businesses.id
        and c.status = 'approved'
        and c.email = (auth.jwt() ->> 'email')
    )
  );

-- ---------------------------------------------------------------------------
-- business_claims: claims carry claimant email/phone/notes and a review
-- status. Reading is limited to Jason or the claimant's own session email;
-- updating (approve/reject) is Jason-only. Public submission INSERT stays,
-- but a submission can no longer arrive pre-approved or pre-reviewed.
-- ---------------------------------------------------------------------------
drop policy if exists "Anyone can view their own claim basics" on public.business_claims;
drop policy if exists "Allow updating business claims" on public.business_claims;
drop policy if exists "Anyone can submit business claims" on public.business_claims;

drop policy if exists business_claims_submit on public.business_claims;
create policy business_claims_submit
  on public.business_claims for insert
  to public
  with check (
    status = 'pending'
    and reviewed_at is null
    and reviewed_by is null
  );

drop policy if exists business_claims_owner_select on public.business_claims;
create policy business_claims_owner_select
  on public.business_claims for select
  to authenticated
  using (
    email = (auth.jwt() ->> 'email')
    or (auth.jwt() ->> 'email') = 'jasonmorgan99@gmail.com'
  );

drop policy if exists business_claims_admin_update on public.business_claims;
create policy business_claims_admin_update
  on public.business_claims for update
  to authenticated
  using ((auth.jwt() ->> 'email') = 'jasonmorgan99@gmail.com')
  with check ((auth.jwt() ->> 'email') = 'jasonmorgan99@gmail.com');

-- ---------------------------------------------------------------------------
-- Team Brain tables: enable RLS so a future GRANT cannot silently expose
-- them. Internal tb_* roles keep exactly the access their table ACLs
-- already give them (policies allow, ACLs still bound each role: tb_reader
-- remains SELECT-only, tb_admin keeps its singleton UPDATEs, and so on).
-- anon, authenticated, and PUBLIC receive no policy and no grants.
-- ---------------------------------------------------------------------------
alter table public.tb_consolidated_facts enable row level security;
revoke all on table public.tb_consolidated_facts from anon, authenticated, public;
drop policy if exists tb_internal_access on public.tb_consolidated_facts;
create policy tb_internal_access on public.tb_consolidated_facts for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

alter table public.tb_consolidation_audit enable row level security;
revoke all on table public.tb_consolidation_audit from anon, authenticated, public;
drop policy if exists tb_internal_access on public.tb_consolidation_audit;
create policy tb_internal_access on public.tb_consolidation_audit for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

alter table public.tb_consolidation_checkpoints enable row level security;
revoke all on table public.tb_consolidation_checkpoints from anon, authenticated, public;
drop policy if exists tb_internal_access on public.tb_consolidation_checkpoints;
create policy tb_internal_access on public.tb_consolidation_checkpoints for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

alter table public.tb_consolidation_lease enable row level security;
revoke all on table public.tb_consolidation_lease from anon, authenticated, public;
drop policy if exists tb_internal_access on public.tb_consolidation_lease;
create policy tb_internal_access on public.tb_consolidation_lease for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

alter table public.tb_consolidation_proposals enable row level security;
revoke all on table public.tb_consolidation_proposals from anon, authenticated, public;
drop policy if exists tb_internal_access on public.tb_consolidation_proposals;
create policy tb_internal_access on public.tb_consolidation_proposals for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

alter table public.tb_consolidation_run_bindings enable row level security;
revoke all on table public.tb_consolidation_run_bindings from anon, authenticated, public;
drop policy if exists tb_internal_access on public.tb_consolidation_run_bindings;
create policy tb_internal_access on public.tb_consolidation_run_bindings for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

alter table public.tb_consolidation_runs enable row level security;
revoke all on table public.tb_consolidation_runs from anon, authenticated, public;
drop policy if exists tb_internal_access on public.tb_consolidation_runs;
create policy tb_internal_access on public.tb_consolidation_runs for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

alter table public.tb_episode_events enable row level security;
revoke all on table public.tb_episode_events from anon, authenticated, public;
drop policy if exists tb_internal_access on public.tb_episode_events;
create policy tb_internal_access on public.tb_episode_events for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

alter table public.tb_episode_grants enable row level security;
revoke all on table public.tb_episode_grants from anon, authenticated, public;
drop policy if exists tb_internal_access on public.tb_episode_grants;
create policy tb_internal_access on public.tb_episode_grants for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

alter table public.tb_episodes enable row level security;
revoke all on table public.tb_episodes from anon, authenticated, public;
drop policy if exists tb_internal_access on public.tb_episodes;
create policy tb_internal_access on public.tb_episodes for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

alter table public.tb_pins enable row level security;
revoke all on table public.tb_pins from anon, authenticated, public;
drop policy if exists tb_internal_access on public.tb_pins;
create policy tb_internal_access on public.tb_pins for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

alter table public.tb_retrieval_revisions enable row level security;
revoke all on table public.tb_retrieval_revisions from anon, authenticated, public;
drop policy if exists tb_internal_access on public.tb_retrieval_revisions;
create policy tb_internal_access on public.tb_retrieval_revisions for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

alter table public.tb_worker_heartbeats enable row level security;
revoke all on table public.tb_worker_heartbeats from anon, authenticated, public;
drop policy if exists tb_internal_access on public.tb_worker_heartbeats;
create policy tb_internal_access on public.tb_worker_heartbeats for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

alter table public.tb_working_set enable row level security;
revoke all on table public.tb_working_set from anon, authenticated, public;
drop policy if exists tb_internal_access on public.tb_working_set;
create policy tb_internal_access on public.tb_working_set for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

alter table public.team_brain_handoff_events enable row level security;
revoke all on table public.team_brain_handoff_events from anon, authenticated, public;
drop policy if exists tb_internal_access on public.team_brain_handoff_events;
create policy tb_internal_access on public.team_brain_handoff_events for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

alter table public.team_brain_handoffs enable row level security;
revoke all on table public.team_brain_handoffs from anon, authenticated, public;
drop policy if exists tb_internal_access on public.team_brain_handoffs;
create policy tb_internal_access on public.team_brain_handoffs for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

alter table public.team_brain_obligation_dependencies enable row level security;
revoke all on table public.team_brain_obligation_dependencies from anon, authenticated, public;
drop policy if exists tb_internal_access on public.team_brain_obligation_dependencies;
create policy tb_internal_access on public.team_brain_obligation_dependencies for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

alter table public.team_brain_obligation_events enable row level security;
revoke all on table public.team_brain_obligation_events from anon, authenticated, public;
drop policy if exists tb_internal_access on public.team_brain_obligation_events;
create policy tb_internal_access on public.team_brain_obligation_events for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

alter table public.team_brain_obligations enable row level security;
revoke all on table public.team_brain_obligations from anon, authenticated, public;
drop policy if exists tb_internal_access on public.team_brain_obligations;
create policy tb_internal_access on public.team_brain_obligations for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

alter table public.team_brain_schema_version enable row level security;
revoke all on table public.team_brain_schema_version from anon, authenticated, public;
drop policy if exists tb_internal_access on public.team_brain_schema_version;
create policy tb_internal_access on public.team_brain_schema_version for all to tb_admin, tb_consolidator, tb_reader using (true) with check (true);

