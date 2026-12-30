-- UI Improvement Manager panel, Supabase-backed (Jason, Dec 29, 2026:
-- "Build Supabase-backed UI panel so it works on my phone").
--
-- Before: findings + review status lived only in a local
-- findings-manifest.json on the workstation, and the proposals API
-- route refused outright on Vercel -- so the panel could never work
-- from Jason's phone. After: the finding-engine CLI syncs its
-- manifest into this table (service-role CLI pattern, same as the
-- engineering-brain sync), and the Vercel route reads/writes the
-- table through programmer-only RPCs. The local JSON store remains
-- the off-Vercel fallback when this schema is not present yet.
--
-- Trust boundary (programmer-only, fail closed):
--   * RLS enabled + forced; the only policy is SELECT for an
--     authenticated caller holding an active programmer grant
--     (public.forge_is_programmer(), auth.uid()-bound, never a
--     caller-supplied id). No INSERT/UPDATE/DELETE policies exist:
--     every write goes through the SECURITY DEFINER RPCs below.
--   * Ambient default-privilege grants are revoked in full from
--     public/anon/authenticated/service_role before granting back
--     the minimum (20260912020000 / fix974 pattern): authenticated
--     gets table SELECT only; service_role gets NO table grant
--     (BYPASSRLS makes RLS no protection against it) and may only
--     EXECUTE the sync RPC from the local CLI. anon gets nothing.
--   * List/apply RPCs are authenticated-programmer only and revoke
--     service_role too: a leaked service key cannot read findings
--     or forge a review decision through them, and the sync RPC
--     preserves an existing row's status so a CLI re-sync can never
--     reset a decision Jason made on his phone.
--   * Actions only ever change a status string. Nothing here can
--     commit, push, open a PR, merge, deploy, or migrate.

create table if not exists public.forge_ui_improvement_proposals (
  finding_id text primary key
    check (length(btrim(finding_id)) > 0 and length(finding_id) <= 200),
  schema_version text not null check (schema_version = '1.0'),
  status text not null check (status in (
    'new', 'reviewed', 'rejected', 'revision_requested', 'preview_approved'
  )),
  finding jsonb not null check (jsonb_typeof(finding) = 'object'),
  synced_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid,
  check (finding ->> 'findingId' = finding_id),
  check (finding ->> 'status' = status)
);

alter table public.forge_ui_improvement_proposals enable row level security;
alter table public.forge_ui_improvement_proposals force row level security;

drop policy if exists forge_ui_improvement_proposals_programmer_select
  on public.forge_ui_improvement_proposals;
create policy forge_ui_improvement_proposals_programmer_select
  on public.forge_ui_improvement_proposals
  for select
  to authenticated
  using (public.forge_is_programmer());

revoke all on table public.forge_ui_improvement_proposals
  from public, anon, authenticated, service_role;
grant select on table public.forge_ui_improvement_proposals to authenticated;

-- List: programmer-only, one jsonb array ordered by finding_id (the
-- same order validateFindingsManifest produces locally).
create or replace function public.forge_ui_proposals_list()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
set row_security = off
as $$
begin
  if auth.uid() is null or not public.forge_is_programmer() then
    raise exception 'Programmer authorization is required.'
      using errcode = '42501';
  end if;
  return coalesce(
    (select jsonb_agg(finding order by finding_id)
       from public.forge_ui_improvement_proposals),
    '[]'::jsonb
  );
end;
$$;

revoke all on function public.forge_ui_proposals_list()
  from public, anon, authenticated, service_role;
grant execute on function public.forge_ui_proposals_list() to authenticated;

-- Apply one of the four review actions. Unknown action and unknown
-- finding fail closed; "new" is not a reachable target here (only
-- the finding engine creates findings), mirroring proposalStore.mjs.
create or replace function public.forge_ui_proposal_apply_action(
  p_finding_id text,
  p_action text
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
set row_security = off
as $$
declare
  v_status text;
  v_finding jsonb;
begin
  if auth.uid() is null or not public.forge_is_programmer() then
    raise exception 'Programmer authorization is required.'
      using errcode = '42501';
  end if;
  v_status := case p_action
    when 'review' then 'reviewed'
    when 'reject' then 'rejected'
    when 'request_revision' then 'revision_requested'
    when 'approve_preview' then 'preview_approved'
    else null
  end;
  if v_status is null then
    raise exception 'Unknown review action "%".', coalesce(p_action, '')
      using errcode = '22023';
  end if;
  update public.forge_ui_improvement_proposals
     set status = v_status,
         finding = jsonb_set(finding, '{status}', to_jsonb(v_status)),
         updated_at = now(),
         updated_by = auth.uid()
   where finding_id = p_finding_id
  returning finding into v_finding;
  if v_finding is null then
    raise exception 'No finding with id "%".', coalesce(p_finding_id, '')
      using errcode = 'P0002';
  end if;
  return v_finding;
end;
$$;

revoke all on function public.forge_ui_proposal_apply_action(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.forge_ui_proposal_apply_action(text, text)
  to authenticated;

-- Sync: the local finding-engine CLI (service_role) or an
-- authenticated programmer upserts a validated manifest. Existing
-- rows keep their stored status (phone decisions survive re-sync);
-- only the finding payload refreshes, with status re-stamped from
-- the stored row so the finding/status check can never diverge.
-- Bounded: schema version pinned, <= 500 findings, <= 2 MB payload,
-- every finding an object with a non-empty id and a known status,
-- no duplicate ids. Anything else fails closed, writing nothing.
create or replace function public.forge_ui_proposals_sync(p_manifest jsonb)
returns integer
language plpgsql
volatile
security definer
set search_path = public
set row_security = off
as $$
declare
  v_count integer;
begin
  if not (
    auth.role() = 'service_role'
    or (auth.uid() is not null and public.forge_is_programmer())
  ) then
    raise exception 'Programmer authorization is required.'
      using errcode = '42501';
  end if;
  if p_manifest is null
     or jsonb_typeof(p_manifest) <> 'object'
     or p_manifest ->> 'schemaVersion' is distinct from '1.0'
     or jsonb_typeof(p_manifest -> 'findings') <> 'array' then
    raise exception 'Manifest must be {schemaVersion: "1.0", findings: [...]}.'
      using errcode = '22023';
  end if;
  if pg_column_size(p_manifest) > 2097152 then
    raise exception 'Manifest exceeds the 2 MB sync bound.'
      using errcode = '22023';
  end if;
  select count(*) into v_count
    from jsonb_array_elements(p_manifest -> 'findings');
  if v_count > 500 then
    raise exception 'Manifest exceeds the 500-finding sync bound.'
      using errcode = '22023';
  end if;
  if exists (
    select 1
      from jsonb_array_elements(p_manifest -> 'findings') as f
     where jsonb_typeof(f) <> 'object'
        or coalesce(btrim(f ->> 'findingId'), '') = ''
        or length(f ->> 'findingId') > 200
        or coalesce(f ->> 'status', '') not in (
             'new', 'reviewed', 'rejected',
             'revision_requested', 'preview_approved')
  ) then
    raise exception 'Every finding needs a non-empty findingId and a known status.'
      using errcode = '22023';
  end if;
  if exists (
    select f ->> 'findingId'
      from jsonb_array_elements(p_manifest -> 'findings') as f
     group by 1
    having count(*) > 1
  ) then
    raise exception 'Manifest contains duplicate findingId values.'
      using errcode = '22023';
  end if;

  insert into public.forge_ui_improvement_proposals
    (finding_id, schema_version, status, finding, synced_at, updated_at)
  select f ->> 'findingId', '1.0', f ->> 'status', f, now(), now()
    from jsonb_array_elements(p_manifest -> 'findings') as f
  on conflict (finding_id) do update
     set finding = jsonb_set(
           excluded.finding, '{status}',
           to_jsonb(public.forge_ui_improvement_proposals.status)),
         synced_at = now(),
         updated_at = now();
  return v_count;
end;
$$;

revoke all on function public.forge_ui_proposals_sync(jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.forge_ui_proposals_sync(jsonb)
  to authenticated, service_role;
