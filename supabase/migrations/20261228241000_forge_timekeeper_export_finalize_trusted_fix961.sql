-- FORGE Timekeeper fix-forward #961 (ChatGPT post-merge re-review
-- Dec 28, 2026, P1 client-supplied finalize digest) --
-- synthetic-only slice; no real payroll, no partner send, no gate
-- change.
--
-- FILE ONLY -- applying to production needs Jason's separate word,
-- after 20261228212000_forge_timekeeper_stale_split_export_fix940.sql
-- in timestamp order. The export route calls tk_finalize_export with
-- the new p_actor_user_id argument through a service-role client, so
-- until this file is applied the route fails closed with the
-- plain-words 503 and finalizes nothing; there is no fallback to
-- the authenticated finalizer (dropped below once this file
-- applies).
--
-- What was wrong (#961): the #940 tk_finalize_export was granted
-- directly to authenticated. Its same-workspace guard, count/known
-- snapshot digest match and digest-shape check do not authenticate
-- the application renderer, and the authenticated begin RPC returns
-- the count and snapshot digest -- so any workspace client could
-- record an arbitrary well-shaped file digest as a finalized
-- payroll audit without any CSV rendering or route verification.
--
-- Fix, database-enforced:
--  1. The authenticated finalizer is dropped. Finalization moves to
--     a trusted, narrowly authorized finalizer granted ONLY to
--     service_role (public / anon / authenticated revoked), called
--     by the export route after it re-verifies the snapshot,
--     formats the CSV and hashes the exact bytes it returns. No
--     broad client write is reintroduced: authenticated keeps
--     SELECT-only on tk_exports and execute only on the begin RPC.
--  2. Actor attribution is preserved without trusting the client:
--     the route passes p_actor_user_id from the verified session
--     (never from the request body), and the finalizer refuses
--     unless it equals the pending row's generated_by_user_id --
--     the auth.uid() stamped by tk_begin_export_snapshot in the
--     same authenticated request flow, which already passed the
--     workspace-access assert. finalized_by_user_id records that
--     actor, so the audit still names who exported.
--  3. Binding is unchanged otherwise: pending export id + owner,
--     snapshot digest and row count must match the pending row,
--     digest shape is checked, finalization is idempotent for the
--     same file/row-count/snapshot/actor and refuses a different
--     file (or a different actor) for a finalized export. A refused
--     finalization leaves the row pending.
--  4. Finalized still does NOT prove a browser received or
--     downloaded the file: it attests only that the trusted route
--     verified the snapshot and rendered bytes hashing to
--     file_sha256. Delivery to the browser remains unproven by
--     this record, by design.
--
-- RPC errors keep the TK_* prefix contract: TK_CONFLICT (409),
-- TK_INVALID (400), TK_NOT_FOUND (404), TK_FORBIDDEN (403).

-- ---- trusted finalizer (service_role only) -----------------------------------

-- Bind the CSV file digest to a pending export. Only the trusted
-- export route (service_role) may call this, and only after
-- re-verifying snapshot completeness, formatting the CSV and
-- hashing its exact bytes. p_actor_user_id comes from the verified
-- session server-side and must match the user who began the export.
create or replace function public.tk_finalize_export(
  p_owner_id text, p_export_id text, p_file_sha256 text,
  p_row_count integer, p_snapshot_sha256 text, p_actor_user_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
  v_export tk_exports%rowtype;
begin
  -- No tk_internal_assert_workspace here: the service role has no
  -- auth.uid(), so has_workspace_access cannot speak for the actor.
  -- Authorization is the service_role grant below plus the actor
  -- binding to the pending row, whose begin already asserted
  -- workspace access for generated_by_user_id.
  if coalesce(p_file_sha256, '') !~ '^[0-9a-f]{64}$'
     or coalesce(p_snapshot_sha256, '') !~ '^[0-9a-f]{64}$'
     or p_row_count is null or p_row_count < 0
     or p_actor_user_id is null then
    raise exception 'TK_INVALID: Export finalization needs the CSV file hash, the snapshot hash, the verified row count, and the exporting user.';
  end if;
  select * into v_export from tk_exports
   where owner_id = p_owner_id and id = p_export_id for update;
  if not found then
    raise exception 'TK_NOT_FOUND: That export was not found.';
  end if;
  -- Bound to the authenticated request that began this export: a
  -- finalizer call naming any other actor (or a pending row with no
  -- stamped generator) is refused and leaves the row untouched.
  if v_export.generated_by_user_id is null
     or v_export.generated_by_user_id <> p_actor_user_id then
    raise exception 'TK_FORBIDDEN: This export can only be finalized for the user who started it. Nothing was finalized.';
  end if;
  if v_export.status = 'finalized' then
    if v_export.file_sha256 = p_file_sha256
       and v_export.snapshot_sha256 = p_snapshot_sha256
       and v_export.row_count = p_row_count
       and v_export.finalized_by_user_id = p_actor_user_id then
      return jsonb_build_object('outcome', 'ok',
        'export_id', p_export_id, 'status', 'finalized',
        'already_finalized', true,
        'file_sha256', v_export.file_sha256,
        'snapshot_sha256', v_export.snapshot_sha256,
        'row_count', v_export.row_count);
    end if;
    raise exception 'TK_CONFLICT: This export is already finalized with a different file. Re-export the period as a new batch instead; nothing was changed.';
  end if;
  if v_export.status <> 'pending' then
    raise exception 'TK_CONFLICT: This export predates verified finalization and cannot be finalized. Re-export the period as a new batch.';
  end if;
  if v_export.snapshot_sha256 <> p_snapshot_sha256
     or v_export.row_count <> p_row_count then
    raise exception 'TK_CONFLICT: Export stopped: the verified file does not match the pending snapshot, so nothing was finalized.';
  end if;
  update tk_exports set
    status = 'finalized',
    file_sha256 = p_file_sha256,
    finalized_at = now(),
    finalized_by_user_id = p_actor_user_id
  where owner_id = p_owner_id and id = p_export_id;
  return jsonb_build_object('outcome', 'ok',
    'export_id', p_export_id, 'status', 'finalized',
    'already_finalized', false,
    'file_sha256', p_file_sha256,
    'snapshot_sha256', p_snapshot_sha256,
    'row_count', p_row_count);
end;
$$;

-- ---- function grants -----------------------------------------------------------

-- The #940 authenticated finalizer let any workspace client
-- manufacture a finalized audit from the begin RPC's returned count
-- and snapshot digest (#961). Drop that overload outright -- no
-- authenticated caller may finalize, with or without the actor
-- argument.
drop function if exists public.tk_finalize_export(text, text, text, integer, text);

revoke all on function public.tk_finalize_export(text, text, text, integer, text, uuid)
  from public, anon, authenticated;
grant execute on function public.tk_finalize_export(text, text, text, integer, text, uuid)
  to service_role;
