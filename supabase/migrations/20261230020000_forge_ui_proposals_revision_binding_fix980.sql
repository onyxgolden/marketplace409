-- Fix-forward for PR #980 post-merge re-review residuals (ChatGPT,
-- Dec 30, 2026). Migrations 20261229235900 and 20261230010000 are
-- already applied; this adds a content-revision column and replaces
-- the three RPC bodies in place. No policy changes; grants are
-- re-asserted for the new apply signature.
--
-- Findings closed here:
--   1. Stale-approval / TOCTOU: a review decision was bound only to
--      finding_id. A sync could refresh a finding's content under an
--      existing 'preview_approved' (the decision silently carried
--      onto content nobody reviewed), and a reviewer clicking from a
--      stale panel could decide content that had already changed.
--      Now every row carries content_revision, a hash of the exact
--      reviewed content (the normalized finding minus `status`, the
--      decision itself, and `detectedAt`, re-detection metadata --
--      neither is reviewed content). The list RPC stamps it into
--      each finding as `contentRevision`; the apply RPC requires the
--      caller to echo the revision they saw and refuses a stale one
--      with 40001 (route maps it to HTTP 409). A sync whose content
--      actually changed resets the decision to 'new' and clears
--      updated_by -- the old decision is decoupled, never carried
--      onto new content. A sync with identical content (only
--      detectedAt/status moved) preserves the decision exactly.
--      The old two-argument apply function is dropped, so no
--      unbound decision path remains callable.
--   2. Whitespace parity: sync validation used length(btrim(x)) = 0,
--      and Postgres btrim strips only the space character, so a
--      tab/newline/NBSP-only string -- rejected by findingContracts
--      .mjs, whose String.trim() strips the full JS whitespace set --
--      persisted. Padded (" untrimmed ") strings also passed both
--      sides. Both boundaries now require exact-trimmed non-empty
--      strings: SQL via forge_ui_string_is_trimmed_nonempty below
--      (btrim with the explicit JS trim character set), JS via
--      value === value.trim() in findingContracts.mjs.

-- Internal helpers. Execute is revoked from every API role: only the
-- SECURITY DEFINER RPCs below (running as the function owner) call
-- them, so they add no new callable surface.
create or replace function public.forge_ui_string_is_trimmed_nonempty(p_value text)
returns boolean
language sql
immutable
as $$
  -- The character set is exactly what JS String.trim() strips:
  -- tab, LF, VT, FF, CR, space, NBSP, ogham space mark, en/em
  -- spaces U+2000..U+200A, line/paragraph separators, narrow NBSP,
  -- medium mathematical space, ideographic space, and BOM/ZWNBSP.
  select p_value is not null
     and length(btrim(p_value,
       E'\t\n\x0b\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff')) > 0
     and p_value = btrim(p_value,
       E'\t\n\x0b\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff')
$$;

revoke all on function public.forge_ui_string_is_trimmed_nonempty(text)
  from public, anon, authenticated, service_role;

create or replace function public.forge_ui_finding_content_revision(p_finding jsonb)
returns text
language sql
immutable
as $$
  select md5((p_finding - 'status' - 'detectedAt' - 'contentRevision')::text)
$$;

revoke all on function public.forge_ui_finding_content_revision(jsonb)
  from public, anon, authenticated, service_role;

-- Revision column: backfilled from the stored finding so existing
-- rows (and any decision already made on them) bind to the content
-- currently stored; the next content-changing sync resets as above.
alter table public.forge_ui_improvement_proposals
  add column if not exists content_revision text;

update public.forge_ui_improvement_proposals
   set content_revision = public.forge_ui_finding_content_revision(finding)
 where content_revision is null;

alter table public.forge_ui_improvement_proposals
  alter column content_revision set not null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'forge_ui_improvement_proposals_content_revision_shape'
       and conrelid = 'public.forge_ui_improvement_proposals'::regclass
  ) then
    alter table public.forge_ui_improvement_proposals
      add constraint forge_ui_improvement_proposals_content_revision_shape
      check (content_revision ~ '^[0-9a-f]{32}$');
  end if;
end;
$$;

-- Table boundary too (ChatGPT named the original space-only btrim
-- check on finding_id): a tab/NBSP-only or padded id cannot be
-- stored even if a future write path bypasses the sync RPC. The
-- original check stays; this named one is strictly stronger.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'forge_ui_improvement_proposals_finding_id_trimmed'
       and conrelid = 'public.forge_ui_improvement_proposals'::regclass
  ) then
    alter table public.forge_ui_improvement_proposals
      add constraint forge_ui_improvement_proposals_finding_id_trimmed
      check (public.forge_ui_string_is_trimmed_nonempty(finding_id));
  end if;
end;
$$;

-- List: programmer-only; each finding carries its contentRevision so
-- the panel can bind the reviewer's decision to what they saw.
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
    (select jsonb_agg(
              finding || jsonb_build_object('contentRevision', content_revision)
              order by finding_id)
       from public.forge_ui_improvement_proposals),
    '[]'::jsonb
  );
end;
$$;

revoke all on function public.forge_ui_proposals_list()
  from public, anon, authenticated, service_role;
grant execute on function public.forge_ui_proposals_list() to authenticated;

-- Apply: programmer-only, revision-bound. The old unbound signature
-- is dropped first so it cannot be called around the binding.
drop function if exists public.forge_ui_proposal_apply_action(text, text);

create or replace function public.forge_ui_proposal_apply_action(
  p_finding_id text,
  p_action text,
  p_expected_revision text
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
  v_row public.forge_ui_improvement_proposals%rowtype;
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
  -- Lock the row so a concurrent sync cannot swap the content
  -- between the revision check and the decision write.
  select * into v_row
    from public.forge_ui_improvement_proposals
   where finding_id = p_finding_id
     for update;
  if not found then
    raise exception 'No finding with id "%".', coalesce(p_finding_id, '')
      using errcode = 'P0002';
  end if;
  if p_expected_revision is distinct from v_row.content_revision then
    raise exception 'This proposal changed since you loaded it. Refresh and review the current version before deciding.'
      using errcode = '40001';
  end if;
  update public.forge_ui_improvement_proposals
     set status = v_status,
         finding = jsonb_set(finding, '{status}', to_jsonb(v_status)),
         updated_at = now(),
         updated_by = auth.uid()
   where finding_id = p_finding_id
  returning * into v_row;
  return v_row.finding
    || jsonb_build_object('contentRevision', v_row.content_revision);
end;
$$;

revoke all on function public.forge_ui_proposal_apply_action(text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.forge_ui_proposal_apply_action(text, text, text)
  to authenticated;

-- Sync: full finding contract at the write boundary (whitespace
-- checks now exact-trimmed, JS-parity); first inserts always start
-- 'new'; an existing decision survives only a content-identical
-- re-sync -- changed content resets it to 'new' with no decider.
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
    -- Required exact-trimmed non-empty strings (strict JSON string
    -- type; whitespace-only and padded values refuse, JS parity).
    foreach v_field in array array[
      'findingId', 'ruleId', 'application', 'routeId', 'routePath',
      'viewport', 'explanation', 'proposedImprovement',
      'rollbackDescription'
    ] loop
      if jsonb_typeof(f -> v_field) is distinct from 'string'
         or not public.forge_ui_string_is_trimmed_nonempty(f ->> v_field) then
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
    -- their stored decision only when the content is unchanged.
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
    -- Evidence lists: non-empty arrays of exact-trimmed strings.
    foreach v_field in array array[
      'probableSourceFiles', 'validationRequirements', 'prohibitedScope'
    ] loop
      if jsonb_typeof(f -> v_field) is distinct from 'array'
         or jsonb_array_length(f -> v_field) = 0
         or exists (
           select 1 from jsonb_array_elements(f -> v_field) as item
            where jsonb_typeof(item) is distinct from 'string'
               or not public.forge_ui_string_is_trimmed_nonempty(item #>> '{}')
         ) then
        raise exception 'Finding field "%" must be a non-empty array of strings.', v_field
          using errcode = '22023';
      end if;
    end loop;
    -- affectedComponent: present, and either JSON null or an
    -- exact-trimmed non-empty string (a missing key fails, matching
    -- the contract).
    if jsonb_typeof(f -> 'affectedComponent') is null
       or (jsonb_typeof(f -> 'affectedComponent') <> 'null'
           and (jsonb_typeof(f -> 'affectedComponent') <> 'string'
                or not public.forge_ui_string_is_trimmed_nonempty(
                     f ->> 'affectedComponent'))) then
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
  -- severity null) with its content revision. First insert: status
  -- 'new' in both the column and the JSON, whatever the caller
  -- claimed. Conflict: payload refreshes; the stored decision (and
  -- its decider) survives only when the incoming content revision
  -- equals the stored one -- changed content resets status to 'new'
  -- and clears updated_by, so no approval ever rides onto content
  -- the reviewer did not see.
  insert into public.forge_ui_improvement_proposals
    (finding_id, schema_version, status, finding, content_revision,
     synced_at, updated_at)
  select
    normalized ->> 'findingId',
    '1.0',
    'new',
    normalized,
    public.forge_ui_finding_content_revision(normalized),
    now(), now()
    from (
      select jsonb_build_object(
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
      ) as normalized
        from jsonb_array_elements(p_manifest -> 'findings') as src
    ) as prepared
  on conflict (finding_id) do update
     set status = case
           when excluded.content_revision
                = public.forge_ui_improvement_proposals.content_revision
             then public.forge_ui_improvement_proposals.status
           else 'new'
         end,
         finding = jsonb_set(
           excluded.finding, '{status}',
           to_jsonb(case
             when excluded.content_revision
                  = public.forge_ui_improvement_proposals.content_revision
               then public.forge_ui_improvement_proposals.status
             else 'new'
           end)),
         content_revision = excluded.content_revision,
         updated_by = case
           when excluded.content_revision
                = public.forge_ui_improvement_proposals.content_revision
             then public.forge_ui_improvement_proposals.updated_by
           else null
         end,
         synced_at = now(),
         updated_at = now();
  return v_count;
end;
$$;

revoke all on function public.forge_ui_proposals_sync(jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.forge_ui_proposals_sync(jsonb)
  to authenticated, service_role;
