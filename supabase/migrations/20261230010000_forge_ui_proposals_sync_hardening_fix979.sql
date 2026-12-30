-- Fix-forward for PR #979 post-merge re-review (ChatGPT NEEDS
-- CHANGES, Dec 29, 2026). Migration 20261229235900 is already
-- applied; this replaces its three RPC bodies in place. No table,
-- policy, or grant changes.
--
-- Findings closed here:
--   1. P1: sync first-insert could manufacture a review decision.
--      The INSERT took status from the caller, so service_role (or a
--      programmer, or the ordinary CLI importing a pre-labelled
--      manifest) could create a brand-new finding already
--      'preview_approved' with updated_by NULL. Ordinary sync now
--      ALWAYS initializes a new row to 'new' and stamps the stored
--      JSON accordingly; the caller's status is validated as a known
--      status but never trusted for a first insert. Existing rows
--      keep their stored decision exactly as before. Carrying a
--      historical local decision into a fresh row would need a
--      separate explicitly authorized import -- deliberately not
--      built here.
--   2. P1: sync validation was looser than findingContracts.mjs.
--      A manifest missing `findings` compared NULL <> 'array',
--      skipped the IF, and returned 0 success; an incomplete finding
--      ({findingId, status, findingClass} only) persisted and
--      crashed the panel on absent evidence arrays; numeric/object
--      ids passed text extraction. The write boundary now enforces
--      the full fail-closed contract with positive, NULL-safe type
--      checks (IS DISTINCT FROM): strict typed required strings,
--      category/class/confidence/status enums, class-specific
--      severity (required enum for deterministic, must be absent/
--      null for subjective), screenshot sha256 hash, non-empty
--      string evidence arrays, affectedComponent string-or-null,
--      and a parseable ISO-8601 detectedAt. The stored JSON is
--      normalized to exactly the contract fields (extras dropped,
--      subjective severity stored as null), mirroring
--      validateUiFinding's return shape. Any invalid finding fails
--      the whole batch (22023) and writes nothing.
--   3. P2 (SQL half): the sync authorization guard used
--      IF NOT (a OR b); a NULL auth.role() plus a false programmer
--      predicate makes the predicate NULL, NOT NULL is NULL, and
--      the IF is skipped -- fail open under three-valued logic.
--      All three RPC guards now require the predicate IS TRUE.

-- List: programmer-only (guard hardened to IS TRUE; body otherwise
-- unchanged from 20261229235900).
create or replace function public.forge_ui_proposals_list()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
set row_security = off
as $$
begin
  if (auth.uid() is not null and public.forge_is_programmer()) is not true then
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

-- Apply: programmer-only (guard hardened to IS TRUE; body otherwise
-- unchanged from 20261229235900).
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
  if (auth.uid() is not null and public.forge_is_programmer()) is not true then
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

-- Sync: full finding contract at the write boundary; first inserts
-- always start 'new'; existing decisions are preserved.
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
  f jsonb;
  v_field text;
  v_detected_at timestamptz;
begin
  if (
    auth.role() = 'service_role'
    or (auth.uid() is not null and public.forge_is_programmer())
  ) is not true then
    raise exception 'Programmer authorization is required.'
      using errcode = '42501';
  end if;
  -- Positive, NULL-safe shape checks: a missing `findings` key makes
  -- jsonb_typeof(...) SQL NULL, and NULL IS DISTINCT FROM 'array'
  -- is true, so the refusal fires (the old <> comparison was NULL
  -- and silently returned 0).
  if jsonb_typeof(p_manifest) is distinct from 'object'
     or jsonb_typeof(p_manifest -> 'schemaVersion') is distinct from 'string'
     or p_manifest ->> 'schemaVersion' is distinct from '1.0'
     or jsonb_typeof(p_manifest -> 'findings') is distinct from 'array' then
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

  -- Per-finding contract validation, aligned with
  -- scripts/ui-improvement-manager/finding-engine/findingContracts.mjs
  -- validateUiFinding. Every check is written so a missing key or a
  -- wrong JSON type fails closed instead of comparing to NULL.
  for f in
    select value from jsonb_array_elements(p_manifest -> 'findings')
  loop
    if jsonb_typeof(f) is distinct from 'object' then
      raise exception 'Every finding must be an object.'
        using errcode = '22023';
    end if;
    -- Required non-empty strings (strict JSON string type: a numeric
    -- or object id no longer passes text extraction).
    foreach v_field in array array[
      'findingId', 'ruleId', 'application', 'routeId', 'routePath',
      'viewport', 'explanation', 'proposedImprovement',
      'rollbackDescription'
    ] loop
      if jsonb_typeof(f -> v_field) is distinct from 'string'
         or length(btrim(f ->> v_field)) = 0 then
        raise exception 'Finding field "%" must be a non-empty string.', v_field
          using errcode = '22023';
      end if;
    end loop;
    if length(f ->> 'findingId') > 200 then
      raise exception 'Finding field "findingId" exceeds 200 characters.'
        using errcode = '22023';
    end if;
    if jsonb_typeof(f -> 'category') is distinct from 'string'
       or f ->> 'category' not in (
         'horizontal_overflow', 'clipped_or_truncated_control',
         'unreadable_contrast', 'missing_dark_mode_foreground',
         'overlapping_content', 'empty_state_layout_defect',
         'inconsistent_spacing', 'undersized_touch_target',
         'missing_accessible_name', 'keyboard_focus_visibility',
         'breakpoint_regression',
         'loading_error_status_communication', 'misleading_chart') then
      raise exception 'Finding field "category" must be a known category.'
        using errcode = '22023';
    end if;
    if jsonb_typeof(f -> 'findingClass') is distinct from 'string'
       or f ->> 'findingClass' not in ('deterministic', 'subjective') then
      raise exception 'Finding field "findingClass" must be deterministic or subjective.'
        using errcode = '22023';
    end if;
    if jsonb_typeof(f -> 'confidence') is distinct from 'string'
       or f ->> 'confidence' not in ('low', 'medium', 'high') then
      raise exception 'Finding field "confidence" must be low, medium, or high.'
        using errcode = '22023';
    end if;
    -- Status must be a KNOWN status (contract shape), but it is never
    -- trusted: first inserts start 'new' below and existing rows keep
    -- their stored decision.
    if jsonb_typeof(f -> 'status') is distinct from 'string'
       or f ->> 'status' not in (
         'new', 'reviewed', 'rejected',
         'revision_requested', 'preview_approved') then
      raise exception 'Every finding needs a non-empty findingId and a known status.'
        using errcode = '22023';
    end if;
    if jsonb_typeof(f -> 'screenshotHash') is distinct from 'string'
       or f ->> 'screenshotHash' !~ '^sha256:[0-9a-f]{64}$' then
      raise exception 'Finding field "screenshotHash" must be a sha256:<hex> string.'
        using errcode = '22023';
    end if;
    -- Evidence lists: non-empty arrays of non-empty strings.
    foreach v_field in array array[
      'probableSourceFiles', 'validationRequirements', 'prohibitedScope'
    ] loop
      if jsonb_typeof(f -> v_field) is distinct from 'array'
         or jsonb_array_length(f -> v_field) = 0
         or exists (
           select 1 from jsonb_array_elements(f -> v_field) as item
            where jsonb_typeof(item) is distinct from 'string'
               or length(btrim(item #>> '{}')) = 0
         ) then
        raise exception 'Finding field "%" must be a non-empty array of strings.', v_field
          using errcode = '22023';
      end if;
    end loop;
    -- affectedComponent: present, and either JSON null or a
    -- non-empty string (a missing key fails, matching the contract).
    if jsonb_typeof(f -> 'affectedComponent') is null
       or (jsonb_typeof(f -> 'affectedComponent') <> 'null'
           and (jsonb_typeof(f -> 'affectedComponent') <> 'string'
                or length(btrim(f ->> 'affectedComponent')) = 0)) then
      raise exception 'Finding field "affectedComponent" must be a non-empty string or null.'
        using errcode = '22023';
    end if;
    -- Class-specific severity: deterministic findings carry a known
    -- severity; a subjective suggestion must never carry one.
    if f ->> 'findingClass' = 'deterministic' then
      if jsonb_typeof(f -> 'severity') is distinct from 'string'
         or f ->> 'severity' not in ('low', 'medium', 'high', 'critical') then
        raise exception 'Finding field "severity" must be a known severity for a deterministic finding.'
          using errcode = '22023';
      end if;
    elsif jsonb_typeof(f -> 'severity') is not null
          and jsonb_typeof(f -> 'severity') <> 'null' then
      raise exception 'Finding field "severity" must be omitted for a subjective finding.'
        using errcode = '22023';
    end if;
    -- detectedAt: ISO-8601 string that actually parses.
    if jsonb_typeof(f -> 'detectedAt') is distinct from 'string'
       or f ->> 'detectedAt' !~
         '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]+)?)?(Z|[+-][0-9]{2}:?[0-9]{2})$' then
      raise exception 'Finding field "detectedAt" must be a valid ISO-8601 timestamp.'
        using errcode = '22023';
    end if;
    begin
      v_detected_at := (f ->> 'detectedAt')::timestamptz;
    exception when others then
      raise exception 'Finding field "detectedAt" must be a valid ISO-8601 timestamp.'
        using errcode = '22023';
    end;
  end loop;

  if exists (
    select f2 ->> 'findingId'
      from jsonb_array_elements(p_manifest -> 'findings') as f2
     group by 1
    having count(*) > 1
  ) then
    raise exception 'Manifest contains duplicate findingId values.'
      using errcode = '22023';
  end if;

  -- Insert normalized contract JSON only (extras dropped, subjective
  -- severity null). First insert: status 'new' in both the column
  -- and the JSON, whatever the caller claimed. Conflict: payload
  -- refreshes, stored status (the human decision) is preserved and
  -- re-stamped into the JSON; updated_by is left untouched.
  insert into public.forge_ui_improvement_proposals
    (finding_id, schema_version, status, finding, synced_at, updated_at)
  select
    src ->> 'findingId',
    '1.0',
    'new',
    jsonb_build_object(
      'findingId', src -> 'findingId',
      'ruleId', src -> 'ruleId',
      'category', src -> 'category',
      'findingClass', src -> 'findingClass',
      'application', src -> 'application',
      'routeId', src -> 'routeId',
      'routePath', src -> 'routePath',
      'viewport', src -> 'viewport',
      'screenshotHash', src -> 'screenshotHash',
      'probableSourceFiles', src -> 'probableSourceFiles',
      'affectedComponent', src -> 'affectedComponent',
      'severity', case
        when src ->> 'findingClass' = 'deterministic' then src -> 'severity'
        else 'null'::jsonb
      end,
      'confidence', src -> 'confidence',
      'explanation', src -> 'explanation',
      'proposedImprovement', src -> 'proposedImprovement',
      'validationRequirements', src -> 'validationRequirements',
      'prohibitedScope', src -> 'prohibitedScope',
      'rollbackDescription', src -> 'rollbackDescription',
      'status', 'new',
      'detectedAt', src -> 'detectedAt'
    ),
    now(), now()
    from jsonb_array_elements(p_manifest -> 'findings') as src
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
