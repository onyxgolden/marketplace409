-- FORGE RentCast property values -- #994 fix-forward (ChatGPT
-- post-merge NEEDS CHANGES, Jan 1 2027). FILE ONLY: applying to
-- production, the RentCast signup/key, and flipping the gate are
-- Jason's separate steps. Gate OFF by default.
--
-- Why a superseding migration instead of amending
-- 20270101120000: that migration is merged; rewriting merged
-- migration history breaks checksum/apply tracking if it was
-- applied anywhere, and its apply status is reported file-only
-- but not independently verified. This migration is correct in
-- both worlds: applied after 20270101120000 whether or not that
-- file ever ran (it transforms the per-owner quota table if
-- present, and replaces every RPC with the fixed contract).
-- Timestamp checked against the tree and open PRs Jan 1 2027:
-- no collision (only in-flight migration was 20261202000000).
--
-- Round 2 (ChatGPT PR #995 NEEDS CHANGES) amends THIS file
-- rather than adding a third migration: 20270101180000 is part
-- of the still-unmerged PR #995 and is reported file-only /
-- unapplied everywhere, so no applied checksum or apply order
-- exists to preserve for it -- amending keeps one superseding
-- migration to review and apply after the merged
-- 20270101120000 (which remains untouched). If this file were
-- ever found applied anywhere, the round-2 changes would need
-- to move to a new timestamped migration instead.
--
-- Fixes:
-- P1 quota: the single server-wide RENTCAST_API_KEY gets ONE
--   authoritative billing-scope counter per month
--   (forge_rentcast_quota_billing_months, scope
--   'rentcast-api-key', cap 50 hardcoded). Owners compete for the
--   same 50; per-owner attribution
--   (forge_rentcast_quota_owner_months) is subordinate and never
--   authorizes a reservation. Reservation is one atomic upsert
--   before every provider call, manual and batch alike.
-- P1 auth/provenance: quota reservation and provider-estimate
--   persistence are SERVICE-ROLE-ONLY RPCs (revoked from
--   authenticated/anon/public) that re-verify the actor's
--   explicit properties.manage write right, roster property
--   (rental_units), address binding, and a sane retrieved_at.
--   Manual set/clear stay authenticated but now require
--   has_rental_permission(owner, 'properties.manage') in SQL --
--   read_only/revoked staff who merely resolve to the effective
--   owner cannot mutate, directly or via the route. Arbitrary
--   property IDs and mismatched addresses are rejected; a
--   validated full-address correction is accepted only when the
--   property has no canonical address on file.
-- P2-A provenance: estimate_address/manual_address are immutable
--   per value, separate from the current address; a material
--   address change excludes the old estimate (needs-refresh in
--   the effective view) and clear cannot revive it. Legacy
--   estimates whose provenance could have been overwritten stay
--   unverified and excluded until refreshed.
-- P2-B canonical identity: SQL mirror of propertyAliases.js at
--   reserve/manual/provider/storage boundaries (owner-scoped,
--   no fuzzy matching); 'unassigned'/missing rejected in SQL;
--   alias collisions reconciled without summing/selecting
--   incompatible values; unit-address disagreement refuses
--   quota reservation and provider persistence.

-- ----------------------------------------------------------------
-- Billing-scope quota + subordinate owner attribution
-- ----------------------------------------------------------------
create table if not exists public.forge_rentcast_quota_billing_months (
    billing_scope text not null
        check (billing_scope = 'rentcast-api-key'),
    month text not null check (month ~ '^[0-9]{4}-[0-9]{2}$'),
    requests_used integer not null default 0
        check (requests_used >= 0 and requests_used <= 50),
    updated_at timestamptz not null default now(),
    primary key (billing_scope, month)
);

create table if not exists public.forge_rentcast_quota_owner_months (
    owner_id text not null,
    month text not null check (month ~ '^[0-9]{4}-[0-9]{2}$'),
    requests_used integer not null default 0
        check (requests_used >= 0),
    updated_at timestamptz not null default now(),
    primary key (owner_id, month)
);

alter table public.forge_rentcast_quota_billing_months enable row level security;
alter table public.forge_rentcast_quota_billing_months force row level security;
alter table public.forge_rentcast_quota_owner_months enable row level security;
alter table public.forge_rentcast_quota_owner_months force row level security;

revoke all on table public.forge_rentcast_quota_billing_months
    from public, anon, authenticated;
revoke all on table public.forge_rentcast_quota_owner_months
    from public, anon, authenticated;
grant all on table public.forge_rentcast_quota_billing_months to service_role;
grant all on table public.forge_rentcast_quota_owner_months to service_role;
-- No RLS policies: only the service role (and security-definer
-- RPCs below) touch quota. Aggregate usage is not client-readable.

-- Seed from the superseded per-owner table if 20270101120000 was
-- ever applied: attribution copies verbatim; the billing counter
-- takes the aggregate, clamped at the 50 cap (conservative: if
-- owners already overspent the shared key, no more calls).
do $$
begin
    if to_regclass('public.forge_rentcast_quota_months') is not null then
        insert into public.forge_rentcast_quota_owner_months
            (owner_id, month, requests_used, updated_at)
        select owner_id, month, requests_used, updated_at
          from public.forge_rentcast_quota_months
        on conflict (owner_id, month) do nothing;
        insert into public.forge_rentcast_quota_billing_months
            (billing_scope, month, requests_used, updated_at)
        select 'rentcast-api-key', month,
               least(50, sum(requests_used))::integer, max(updated_at)
          from public.forge_rentcast_quota_months
         group by month
        on conflict (billing_scope, month) do nothing;
        drop table public.forge_rentcast_quota_months;
    end if;
end;
$$;

-- Canonical property identity (round 2, P2-B): SQL mirror of
-- src/domains/property/propertyAliases.js PROPERTY_ALIASES.
-- Explicit map only, no fuzzy matching; keep the two in sync.
-- Returns null for missing/blank/'unassigned' IDs so every RPC
-- rejects them, including a literal 'unassigned' roster row.
create or replace function public.forge_property_value_canonical_id(
    p_property_id text
)
returns text
language sql
immutable
as $$
    select case btrim(coalesce(p_property_id, ''))
        when '' then null
        when 'unassigned' then null
        when '185-laxon-st' then '185-laxon'
        when '1900-west-decker' then '1900-w-decker'
        when '1932-west-decker' then '1932-w-decker'
        when '4800-kent' then '4800-kent-ave'
        when '605-south-dewitt' then '605-dewitt'
        else btrim(p_property_id)
    end;
$$;


-- ----------------------------------------------------------------
-- Address provenance columns (round 2, P2-A)
-- ----------------------------------------------------------------
-- estimate_address is the immutable address the provider
-- estimate was queried for; manual_address is the address a
-- manual value was set for. The legacy address column remains
-- the current / correction address. A material address change
-- therefore cannot silently re-attach an old estimate to a new
-- address: the effective view below excludes an estimate whose
-- provenance address differs from the current address
-- (needs-refresh), and clearing a manual value cannot revive it.
alter table public.forge_property_values
    add column if not exists estimate_address text,
    add column if not exists manual_address text;
alter table public.forge_property_value_history
    add column if not exists address text;

-- Conservative backfill for records written under 20270101120000
-- (shared mutable address column): the stored address is trusted
-- as estimate provenance ONLY when no manual value or manual
-- history could have overwritten it. Every other legacy estimate
-- keeps estimate_address null = unverified provenance, excluded
-- from the effective value until refreshed. Symmetrically,
-- manual_address is backfilled only when no estimate could have
-- supplied the stored address; otherwise it stays null
-- (property-level manual value, still explicit).
update public.forge_property_values v
   set estimate_address = v.address
 where v.estimate_value_cents is not null
   and v.estimate_address is null
   and v.manual_value_cents is null
   and nullif(btrim(coalesce(v.address, '')), '') is not null
   and not exists (
       select 1 from public.forge_property_value_history h
        where h.owner_id = v.owner_id
          and public.forge_property_value_canonical_id(h.property_id)
              = public.forge_property_value_canonical_id(v.property_id)
          and h.source = 'manual'
   );
update public.forge_property_values v
   set manual_address = v.address
 where v.manual_value_cents is not null
   and v.manual_address is null
   and v.estimate_value_cents is null
   and nullif(btrim(coalesce(v.address, '')), '') is not null
   and not exists (
       select 1 from public.forge_property_value_history h
        where h.owner_id = v.owner_id
          and public.forge_property_value_canonical_id(h.property_id)
              = public.forge_property_value_canonical_id(v.property_id)
          and h.source in ('rentcast', 'cad-indexed')
   );

-- ----------------------------------------------------------------
-- Authorization / roster / address helpers (internal only)
-- ----------------------------------------------------------------

-- Explicit write right for a named actor, mirroring
-- has_rental_permission(owner, 'properties.manage') /
-- src/lib/rental/permissions.js, but taking the actor as an
-- argument because service-role calls have no auth.uid().
-- Primary owner and co_owner: full. Staff: role default or
-- override for properties.manage (property_manager / manager /
-- marketing by default; read_only / bookkeeper / maintenance
-- denied unless explicitly granted; revoked/inactive denied).
create or replace function public.forge_property_value_actor_can_write(
    p_owner_id text,
    p_actor_user_id uuid
)
returns boolean
language plpgsql
stable
security definer
set search_path = public
set row_security = off
as $$
declare
    v_role text;
    v_overrides jsonb;
begin
    if p_owner_id is null or btrim(p_owner_id) = ''
       or p_actor_user_id is null then
        return false;
    end if;
    if p_owner_id = p_actor_user_id::text then
        return true;
    end if;
    select wm.role, coalesce(wm.permission_overrides, '{}'::jsonb)
      into v_role, v_overrides
      from public.workspace_members wm
     where wm.owner_id = p_owner_id
       and wm.member_user_id = p_actor_user_id
       and coalesce(wm.status, 'active') = 'active';
    if v_role is null then
        return false;
    end if;
    if v_role = 'co_owner' then
        return true;
    end if;
    if v_overrides ? 'properties.manage' then
        return (v_overrides ->> 'properties.manage') = 'true';
    end if;
    return v_role in ('property_manager', 'manager', 'marketing');
end;
$$;

create or replace function public.forge_property_value_normalize_address(
    p_address text
)
returns text
language sql
immutable
as $$
    select btrim(regexp_replace(
        regexp_replace(lower(coalesce(p_address, '')),
                       '([0-9]{5})-[0-9]{4}', '\1', 'g'),
        '[^a-z0-9]+', ' ', 'g'));
$$;

-- Complete structured addresses across every unit resolving to
-- the canonical property, one row per distinct normalized
-- address with a deterministic representative. Units disagreeing
-- produce >1 row (ambiguity) instead of a silent first pick;
-- equal labels / row order never change the result.
create or replace function public.forge_property_value_unit_addresses(
    p_owner_id text,
    p_property_id text
)
returns table (normalized_address text, composed_address text)
language sql
stable
security definer
set search_path = public
set row_security = off
as $$
    select public.forge_property_value_normalize_address(composed),
           min(composed)
      from (
          select btrim(address_street) || ', ' || btrim(address_city) || ', '
                 || upper(btrim(address_state)) || ' '
                 || left(btrim(address_zip), 5) as composed
            from public.rental_units
           where owner_id = p_owner_id
             -- Direct authenticated callers may only inspect their
             -- own workspace (the effective view needs execute);
             -- service-role / definer RPC paths have no auth.uid().
             and (auth.uid() is null
                  or p_owner_id = public.resolve_effective_owner_id())
             and public.forge_property_value_canonical_id(property_id)
                 = public.forge_property_value_canonical_id(p_property_id)
             and nullif(btrim(coalesce(address_street, '')), '') is not null
             and nullif(btrim(coalesce(address_city, '')), '') is not null
             and btrim(coalesce(address_state, '')) ~ '^[A-Za-z]{2}$'
             and btrim(coalesce(address_zip, '')) ~ '^[0-9]{5}(-[0-9]{4})?$'
      ) addresses
     group by 1
     order by 1;
$$;

create or replace function public.forge_property_value_address_ambiguous(
    p_owner_id text,
    p_property_id text
)
returns boolean
language sql
stable
security definer
set search_path = public
set row_security = off
as $$
    select count(*) > 1
      from public.forge_property_value_unit_addresses(p_owner_id, p_property_id);
$$;

-- The one canonical address, or null when none is complete or
-- units disagree (ambiguity is handled explicitly by callers,
-- never by picking a winner here).
create or replace function public.forge_property_value_canonical_address(
    p_owner_id text,
    p_property_id text
)
returns text
language sql
stable
security definer
set search_path = public
set row_security = off
as $$
    select case when count(*) = 1 then min(composed_address) end
      from public.forge_property_value_unit_addresses(p_owner_id, p_property_id);
$$;

-- Bind a supplied address to the canonical property. Returns the
-- address to store/use, or raises. Canonical on file: supplied
-- must match it (corrections are rejected -- fix the property
-- record). Ambiguous units: a provider estimate (p_required)
-- is refused before quota; a manual value may explicitly
-- confirm one validated full address. No canonical: a validated
-- full-address correction is required when p_required, accepted
-- when supplied.
create or replace function public.forge_property_value_bind_address(
    p_owner_id text,
    p_property_id text,
    p_address text,
    p_address_is_correction boolean,
    p_required boolean
)
returns text
language plpgsql
stable
security definer
set search_path = public
set row_security = off
as $$
declare
    v_canonical_id text :=
        public.forge_property_value_canonical_id(p_property_id);
    v_canonical text;
    v_supplied text := nullif(btrim(coalesce(p_address, '')), '');
begin
    if v_supplied is not null and length(v_supplied) > 300 then
        raise exception 'Property address is too long.';
    end if;
    if public.forge_property_value_address_ambiguous(p_owner_id, v_canonical_id) then
        if p_required then
            raise exception
                'This property''s units show different addresses on file. '
                'Confirm the property address on the property record '
                'first, then refresh.';
        end if;
        if v_supplied is null then
            raise exception
                'This property''s units show different addresses on file. '
                'Enter the confirmed full address for the manual value, '
                'or fix the property record first.';
        end if;
        if not coalesce(p_address_is_correction, false)
           or v_supplied !~ '^\d+\s+[^,]{2,},\s*[^,]{2,},\s*[A-Za-z]{2}\s+[0-9]{5}(-[0-9]{4})?$' then
            raise exception
                'Enter the full property address (street, city, state, and ZIP) '
                'or add the address to the property record first.';
        end if;
        if not exists (
            select 1
              from public.forge_property_value_unit_addresses(
                       p_owner_id, v_canonical_id) ua
             where ua.normalized_address =
                   public.forge_property_value_normalize_address(v_supplied)
        ) then
            raise exception
                'That address does not match any address on file for '
                'this property. Confirm one of the addresses on the '
                'property record, or fix the property record first.';
        end if;
        return v_supplied;
    end if;
    v_canonical := public.forge_property_value_canonical_address(
        p_owner_id, v_canonical_id);
    if v_canonical is not null then
        if coalesce(p_address_is_correction, false) then
            raise exception
                'That address does not match the property''s address on file. '
                'Correct the property record first, then refresh.';
        end if;
        if v_supplied is not null
           and public.forge_property_value_normalize_address(v_supplied)
               <> public.forge_property_value_normalize_address(v_canonical) then
            raise exception
                'That address does not match the property''s address on file. '
                'Correct the property record first, then refresh.';
        end if;
        return v_canonical;
    end if;
    if v_supplied is null then
        if p_required then
            raise exception
                'This property has no address on file yet. Add its address '
                'to the property record, or enter the full address '
                '(street, city, state, and ZIP).';
        end if;
        return null;
    end if;
    if not coalesce(p_address_is_correction, false)
       or v_supplied !~ '^\d+\s+[^,]{2,},\s*[^,]{2,},\s*[A-Za-z]{2}\s+[0-9]{5}(-[0-9]{4})?$' then
        raise exception
            'Enter the full property address (street, city, state, and ZIP) '
            'or add the address to the property record first.';
    end if;
    return v_supplied;
end;
$$;

-- Roster assertion on canonical identity. Returns the canonical
-- property ID; rejects missing/blank/'unassigned' even when a
-- literal 'unassigned' unit row exists, and accepts any known
-- alias of a roster property (stored canonically by callers).
create or replace function public.forge_property_value_assert_roster(
    p_owner_id text,
    p_property_id text
)
returns text
language plpgsql
stable
security definer
set search_path = public
set row_security = off
as $$
declare
    v_canonical text :=
        public.forge_property_value_canonical_id(p_property_id);
begin
    if v_canonical is null
       or not exists (
           select 1 from public.rental_units
            where owner_id = p_owner_id
              and public.forge_property_value_canonical_id(property_id)
                  = v_canonical
       ) then
        raise exception
            'That property is not on this workspace''s property roster.'
            using errcode = 'P0002';
    end if;
    return v_canonical;
end;
$$;

-- Copy valued provenance of alias rows about to be superseded
-- into history (with bound addresses), so resolving a collision
-- by an explicit write never destroys the record of what was
-- there. Internal only; caller holds the row locks.
create or replace function public.forge_property_value_archive_alias_rows(
    p_owner_id text,
    p_canonical_id text
)
returns void
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
begin
    insert into public.forge_property_value_history (
        owner_id, property_id, source, value_cents,
        range_low_cents, range_high_cents, retrieved_at, raw_payload, address
    )
    select owner_id, p_canonical_id, 'manual', manual_value_cents,
           null, null, coalesce(manual_set_at, now()), null,
           coalesce(manual_address, address)
      from public.forge_property_values
     where owner_id = p_owner_id
       and property_id <> p_canonical_id
       and public.forge_property_value_canonical_id(property_id)
           = p_canonical_id
       and manual_value_cents is not null;
    insert into public.forge_property_value_history (
        owner_id, property_id, source, value_cents,
        range_low_cents, range_high_cents, retrieved_at, raw_payload, address
    )
    select owner_id, p_canonical_id,
           coalesce(estimate_source, 'rentcast'), estimate_value_cents,
           estimate_range_low_cents, estimate_range_high_cents,
           coalesce(estimate_retrieved_at, now()), estimate_raw_payload,
           estimate_address
      from public.forge_property_values
     where owner_id = p_owner_id
       and property_id <> p_canonical_id
       and public.forge_property_value_canonical_id(property_id)
           = p_canonical_id
       and estimate_value_cents is not null;
end;
$$;

revoke all on function public.forge_property_value_canonical_id(text)
    from public, anon;
revoke all on function public.forge_property_value_unit_addresses(text, text)
    from public, anon;
revoke all on function public.forge_property_value_address_ambiguous(text, text)
    from public, anon;
revoke all on function public.forge_property_value_canonical_address(text, text)
    from public, anon;
revoke all on function public.forge_property_value_normalize_address(text)
    from public, anon;
-- The security-invoker effective view evaluates these as the
-- caller; unit-address helpers self-scope to the caller's
-- workspace above, the rest are pure.
grant execute on function public.forge_property_value_canonical_id(text)
    to authenticated;
grant execute on function public.forge_property_value_unit_addresses(text, text)
    to authenticated;
grant execute on function public.forge_property_value_address_ambiguous(text, text)
    to authenticated;
grant execute on function public.forge_property_value_canonical_address(text, text)
    to authenticated;
grant execute on function public.forge_property_value_normalize_address(text)
    to authenticated;
revoke all on function public.forge_property_value_archive_alias_rows(text, text)
    from public, anon, authenticated;

revoke all on function public.forge_property_value_actor_can_write(text, uuid)
    from public, anon, authenticated;
revoke all on function public.forge_property_value_bind_address(text, text, text, boolean, boolean)
    from public, anon, authenticated;
revoke all on function public.forge_property_value_assert_roster(text, text)
    from public, anon, authenticated;

-- ----------------------------------------------------------------
-- Existing alias-collision reconciliation (round 2, P2-B)
-- ----------------------------------------------------------------
-- Owner-scoped, explicit aliases only; ledger/roster history is
-- never rewritten. A lone alias row renames to the canonical ID
-- (alias -> canonical transition keeps its value). Empty rows
-- never compete with a valued row and identical valued
-- duplicates collapse (provenance archived to history first).
-- Incompatible valued collisions are left in place: the
-- effective view flags them value_conflict and excludes them --
-- never summed, never silently selected -- until an explicit
-- manual set / single refresh on the canonical property
-- supersedes them (archiving provenance to history).
do $$
declare
    grp record;
    v_valued integer;
    v_signatures integer;
begin
    for grp in
        select owner_id,
               public.forge_property_value_canonical_id(property_id)
                   as canonical_id,
               count(*) as rows_in_group
          from public.forge_property_values
         where public.forge_property_value_canonical_id(property_id)
               is not null
         group by owner_id, 2
        having count(*) > 1
            or bool_or(property_id <>
                       public.forge_property_value_canonical_id(property_id))
    loop
        select count(*) filter (
                   where manual_value_cents is not null
                      or estimate_value_cents is not null),
               count(distinct (
                   coalesce(manual_value_cents::text, '~'),
                   coalesce(public.forge_property_value_normalize_address(
                       manual_address), '~'),
                   coalesce(estimate_value_cents::text, '~'),
                   coalesce(public.forge_property_value_normalize_address(
                       estimate_address), '~'),
                   coalesce(estimate_source, '~'),
                   coalesce(estimate_retrieved_at::text, '~')
               )) filter (
                   where manual_value_cents is not null
                      or estimate_value_cents is not null)
          into v_valued, v_signatures
          from public.forge_property_values
         where owner_id = grp.owner_id
           and public.forge_property_value_canonical_id(property_id)
               = grp.canonical_id;
        if v_valued <= 1 or v_signatures <= 1 then
            perform public.forge_property_value_archive_alias_rows(
                grp.owner_id, grp.canonical_id);
            -- Keep the valued row (canonical-ID row preferred);
            -- delete empty/identical alias duplicates.
            delete from public.forge_property_values v
             where v.owner_id = grp.owner_id
               and public.forge_property_value_canonical_id(v.property_id)
                   = grp.canonical_id
               and v.ctid <> (
                   select ctid from public.forge_property_values
                    where owner_id = grp.owner_id
                      and public.forge_property_value_canonical_id(
                              property_id) = grp.canonical_id
                    order by (manual_value_cents is null
                              and estimate_value_cents is null),
                             (property_id <> grp.canonical_id),
                             property_id
                    limit 1
               );
            update public.forge_property_values
               set property_id = grp.canonical_id
             where owner_id = grp.owner_id
               and public.forge_property_value_canonical_id(property_id)
                   = grp.canonical_id
               and property_id <> grp.canonical_id;
        end if;
        -- Incompatible collisions stay for the conflict state.
    end loop;
end;
$$;

-- Effective value view, canonical and provenance-aware: one row
-- per owner + canonical property. Manual wins when applicable
-- to the current address; the estimate counts only when its
-- immutable provenance address matches the current address and
-- units agree. Conflicts, ambiguity, wrong-address and
-- unverified legacy estimates yield effective null with
-- needs_refresh / value_conflict / address_ambiguous flags --
-- excluded from any total built on this view.
-- security_invoker so the owner's RLS applies.
create or replace view public.forge_property_values_effective
    with (security_invoker = true) as
with grouped as (
    select
        v.owner_id,
        public.forge_property_value_canonical_id(v.property_id)
            as canonical_id,
        count(*) filter (
            where v.manual_value_cents is not null
               or v.estimate_value_cents is not null) as valued_rows,
        count(distinct (
            coalesce(v.manual_value_cents::text, '~'),
            coalesce(public.forge_property_value_normalize_address(
                v.manual_address), '~'),
            coalesce(v.estimate_value_cents::text, '~'),
            coalesce(public.forge_property_value_normalize_address(
                v.estimate_address), '~'),
            coalesce(v.estimate_source, '~'),
            coalesce(v.estimate_retrieved_at::text, '~')
        )) filter (
            where v.manual_value_cents is not null
               or v.estimate_value_cents is not null) as signatures
      from public.forge_property_values v
     where public.forge_property_value_canonical_id(v.property_id)
           is not null
     group by v.owner_id, 2
),
representative as (
    select distinct on (g.owner_id, g.canonical_id)
        g.owner_id,
        g.canonical_id,
        (g.valued_rows > 1 and g.signatures > 1) as value_conflict,
        v.address,
        v.estimate_address,
        v.manual_address,
        v.estimate_value_cents,
        v.estimate_range_low_cents,
        v.estimate_range_high_cents,
        v.estimate_source,
        v.estimate_retrieved_at,
        v.manual_value_cents,
        v.manual_set_at
      from grouped g
      join public.forge_property_values v
        on v.owner_id = g.owner_id
       and public.forge_property_value_canonical_id(v.property_id)
           = g.canonical_id
     order by g.owner_id, g.canonical_id,
              (v.manual_value_cents is null
               and v.estimate_value_cents is null),
              (v.property_id <> g.canonical_id),
              v.property_id
),
assessed as (
    select
        r.*,
        public.forge_property_value_address_ambiguous(
            r.owner_id, r.canonical_id) as address_ambiguous,
        public.forge_property_value_canonical_address(
            r.owner_id, r.canonical_id) as canonical_address
      from representative r
),
current_address as (
    select
        a.*,
        case when a.address_ambiguous then null
             else coalesce(a.canonical_address, a.manual_address,
                           a.address, a.estimate_address)
        end as current_address
      from assessed a
),
applicable as (
    select
        c.*,
        (not c.value_conflict
         and c.manual_value_cents is not null
         and (c.manual_address is null
              or (c.address_ambiguous and exists (
                      select 1
                        from public.forge_property_value_unit_addresses(
                                 c.owner_id, c.canonical_id) ua
                       where ua.normalized_address =
                             public.forge_property_value_normalize_address(
                                 c.manual_address)))
              or (c.current_address is not null
                  and public.forge_property_value_normalize_address(
                          c.manual_address)
                      = public.forge_property_value_normalize_address(
                          c.current_address))))
            as manual_applicable,
        (not c.value_conflict
         and c.estimate_value_cents is not null
         and c.estimate_address is not null
         and not c.address_ambiguous
         and c.current_address is not null
         and public.forge_property_value_normalize_address(
                 c.estimate_address)
             = public.forge_property_value_normalize_address(
                 c.current_address))
            as estimate_applicable
      from current_address c
)
select
    owner_id,
    canonical_id as property_id,
    current_address as address,
    case when manual_applicable then manual_value_cents
         when estimate_applicable then estimate_value_cents
    end as effective_value_cents,
    case when manual_applicable then 'manual'
         when estimate_applicable then estimate_source
    end as effective_source,
    case when manual_applicable then manual_set_at
         when estimate_applicable then estimate_retrieved_at
    end as effective_at,
    case when estimate_applicable and not manual_applicable
         then estimate_range_low_cents end as estimate_range_low_cents,
    case when estimate_applicable and not manual_applicable
         then estimate_range_high_cents end as estimate_range_high_cents,
    manual_applicable as is_override,
    canonical_id as canonical_property_id,
    current_address,
    canonical_address,
    estimate_address,
    manual_address,
    (estimate_value_cents is not null
     and not estimate_applicable
     and not manual_applicable) as needs_refresh,
    value_conflict,
    address_ambiguous
from applicable;

revoke all on table public.forge_property_values_effective
    from public, anon;
grant select on table public.forge_property_values_effective
    to authenticated;

-- ----------------------------------------------------------------
-- Quota reservation: SERVICE ROLE ONLY, billing-scope counter.
-- Verifies write right + roster property before reserving, so a
-- denied/arbitrary request burns no quota and sends no provider
-- call. Attribution increments only after the billing reservation
-- succeeds, in the same transaction.
-- ----------------------------------------------------------------
drop function if exists public.forge_rentcast_reserve_quota();

create or replace function public.forge_rentcast_reserve_quota(
    p_owner_id text,
    p_actor_user_id uuid,
    p_property_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    v_month text := to_char(now() at time zone 'utc', 'YYYY-MM');
    v_used integer;
    v_owner_used integer;
    v_canonical text;
begin
    if not public.forge_property_value_actor_can_write(p_owner_id, p_actor_user_id) then
        raise exception 'property value write permission required'
            using errcode = '42501';
    end if;
    v_canonical := public.forge_property_value_assert_roster(
        p_owner_id, p_property_id);
    -- Ambiguous unit addresses refuse before quota moves.
    if public.forge_property_value_address_ambiguous(p_owner_id, v_canonical) then
        raise exception
            'This property''s units show different addresses on file. '
            'Confirm the property address on the property record '
            'first, then refresh.';
    end if;
    insert into public.forge_rentcast_quota_billing_months
        (billing_scope, month, requests_used)
    values ('rentcast-api-key', v_month, 1)
    on conflict (billing_scope, month) do update
        set requests_used =
                public.forge_rentcast_quota_billing_months.requests_used + 1,
            updated_at = now()
        where public.forge_rentcast_quota_billing_months.requests_used < 50
    returning requests_used into v_used;
    if v_used is null then
        raise exception 'rentcast_quota_exceeded' using errcode = 'P0001';
    end if;
    insert into public.forge_rentcast_quota_owner_months
        (owner_id, month, requests_used)
    values (p_owner_id, v_month, 1)
    on conflict (owner_id, month) do update
        set requests_used =
                public.forge_rentcast_quota_owner_months.requests_used + 1,
            updated_at = now()
    returning requests_used into v_owner_used;
    return jsonb_build_object(
        'month', v_month,
        'used', v_used,
        'remaining', 50 - v_used,
        'owner_used', v_owner_used
    );
end;
$$;

revoke all on function public.forge_rentcast_reserve_quota(text, uuid, text)
    from public, anon, authenticated;
grant execute on function public.forge_rentcast_reserve_quota(text, uuid, text)
    to service_role;

-- ----------------------------------------------------------------
-- Provider estimate persistence: SERVICE ROLE ONLY. An
-- authenticated caller cannot fabricate a 'rentcast' estimate,
-- date, or history row by direct RPC.
-- ----------------------------------------------------------------
drop function if exists public.forge_property_value_record_estimate(
    text, text, bigint, bigint, bigint, timestamptz, jsonb);

create or replace function public.forge_property_value_record_estimate(
    p_owner_id text,
    p_actor_user_id uuid,
    p_property_id text,
    p_address text,
    p_address_is_correction boolean,
    p_value_cents bigint,
    p_range_low_cents bigint,
    p_range_high_cents bigint,
    p_retrieved_at timestamptz,
    p_raw_payload jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    v_row public.forge_property_values;
    v_address text;
    v_canonical text;
    v_valued integer;
    v_signatures integer;
    v_retrieved_at timestamptz := coalesce(p_retrieved_at, now());
begin
    if not public.forge_property_value_actor_can_write(p_owner_id, p_actor_user_id) then
        raise exception 'property value write permission required'
            using errcode = '42501';
    end if;
    v_canonical := public.forge_property_value_assert_roster(
        p_owner_id, p_property_id);
    if p_value_cents is null or p_value_cents < 0
       or (p_range_low_cents is not null and p_range_low_cents < 0)
       or (p_range_high_cents is not null and p_range_high_cents < 0)
       or (p_range_low_cents is not null and p_range_high_cents is not null
           and p_range_low_cents > p_range_high_cents)
       or v_retrieved_at < now() - interval '7 days'
       or v_retrieved_at > now() + interval '1 hour' then
        raise exception 'invalid property value estimate';
    end if;
    -- Re-bind at persistence: a canonical address that changed
    -- while the provider call was in flight (or became
    -- ambiguous) refuses the old-address estimate here.
    v_address := public.forge_property_value_bind_address(
        p_owner_id, v_canonical, p_address,
        p_address_is_correction, true);
    -- Serialize concurrent address/value edits on this property
    -- and supersede alias rows under the canonical ID.
    perform 1 from public.forge_property_values
     where owner_id = p_owner_id
       and public.forge_property_value_canonical_id(property_id)
           = v_canonical
       for update;
    select count(*) filter (
               where manual_value_cents is not null
                  or estimate_value_cents is not null),
           count(distinct (
               coalesce(manual_value_cents::text, '~'),
               coalesce(public.forge_property_value_normalize_address(
                   manual_address), '~'),
               coalesce(estimate_value_cents::text, '~'),
               coalesce(public.forge_property_value_normalize_address(
                   estimate_address), '~'),
               coalesce(estimate_source, '~'),
               coalesce(estimate_retrieved_at::text, '~')
           )) filter (
               where manual_value_cents is not null
                  or estimate_value_cents is not null)
      into v_valued, v_signatures
      from public.forge_property_values
     where owner_id = p_owner_id
       and public.forge_property_value_canonical_id(property_id)
           = v_canonical;
    perform public.forge_property_value_archive_alias_rows(
        p_owner_id, v_canonical);
    delete from public.forge_property_values
     where owner_id = p_owner_id
       and property_id <> v_canonical
       and public.forge_property_value_canonical_id(property_id)
           = v_canonical;
    if v_valued > 1 and v_signatures > 1 then
        -- Resolving a collision by explicit refresh: conflicting
        -- manual values are archived above, not silently kept.
        update public.forge_property_values
           set manual_value_cents = null, manual_set_at = null,
               manual_address = null
         where owner_id = p_owner_id and property_id = v_canonical;
    end if;
    insert into public.forge_property_values (
        owner_id, property_id, address, estimate_address,
        estimate_value_cents, estimate_range_low_cents,
        estimate_range_high_cents, estimate_source,
        estimate_retrieved_at, estimate_raw_payload, updated_at
    ) values (
        p_owner_id, v_canonical, v_address, v_address,
        p_value_cents, p_range_low_cents, p_range_high_cents,
        'rentcast', v_retrieved_at, p_raw_payload, now()
    )
    on conflict (owner_id, property_id) do update set
        address = excluded.address,
        estimate_address = excluded.estimate_address,
        estimate_value_cents = excluded.estimate_value_cents,
        estimate_range_low_cents = excluded.estimate_range_low_cents,
        estimate_range_high_cents = excluded.estimate_range_high_cents,
        estimate_source = 'rentcast',
        estimate_retrieved_at = excluded.estimate_retrieved_at,
        estimate_raw_payload = excluded.estimate_raw_payload,
        updated_at = now()
    returning * into v_row;
    insert into public.forge_property_value_history (
        owner_id, property_id, source, value_cents,
        range_low_cents, range_high_cents, retrieved_at, raw_payload,
        address
    ) values (
        p_owner_id, v_row.property_id, 'rentcast', p_value_cents,
        p_range_low_cents, p_range_high_cents,
        v_row.estimate_retrieved_at, p_raw_payload, v_address
    );
    return to_jsonb(v_row);
end;
$$;

revoke all on function public.forge_property_value_record_estimate(
    text, uuid, text, text, boolean, bigint, bigint, bigint, timestamptz, jsonb)
    from public, anon, authenticated;
grant execute on function public.forge_property_value_record_estimate(
    text, uuid, text, text, boolean, bigint, bigint, bigint, timestamptz, jsonb)
    to service_role;

-- ----------------------------------------------------------------
-- Manual override: authenticated, but explicit write right +
-- roster property + address binding enforced in SQL. Read-only /
-- revoked staff resolve to the effective owner for reads and are
-- denied here.
-- ----------------------------------------------------------------
drop function if exists public.forge_property_value_set_override(text, bigint, text);

create or replace function public.forge_property_value_set_override(
    p_property_id text,
    p_value_cents bigint,
    p_address text,
    p_address_is_correction boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    v_owner text := public.resolve_effective_owner_id();
    v_row public.forge_property_values;
    v_address text;
    v_canonical text;
    v_existing_address text;
    v_valued integer;
    v_signatures integer;
begin
    if auth.uid() is null or v_owner is null or btrim(v_owner) = '' then
        raise exception 'An authenticated user is required.' using errcode = '42501';
    end if;
    if not public.has_rental_permission(v_owner, 'properties.manage') then
        raise exception 'property value write permission required'
            using errcode = '42501';
    end if;
    v_canonical := public.forge_property_value_assert_roster(
        v_owner, p_property_id);
    if p_value_cents is null or p_value_cents < 0 then
        raise exception 'invalid manual property value';
    end if;
    v_address := public.forge_property_value_bind_address(
        v_owner, v_canonical, p_address,
        p_address_is_correction, false);
    perform 1 from public.forge_property_values
     where owner_id = v_owner
       and public.forge_property_value_canonical_id(property_id)
           = v_canonical
       for update;
    select address into v_existing_address
      from public.forge_property_values
     where owner_id = v_owner
       and public.forge_property_value_canonical_id(property_id)
           = v_canonical
       and nullif(btrim(coalesce(address, '')), '') is not null
     order by (property_id <> v_canonical), property_id
     limit 1;
    -- A manual value with no supplied/canonical address binds to
    -- the current correction address on file, if any.
    v_address := coalesce(v_address, v_existing_address);
    select count(*) filter (
               where manual_value_cents is not null
                  or estimate_value_cents is not null),
           count(distinct (
               coalesce(manual_value_cents::text, '~'),
               coalesce(public.forge_property_value_normalize_address(
                   manual_address), '~'),
               coalesce(estimate_value_cents::text, '~'),
               coalesce(public.forge_property_value_normalize_address(
                   estimate_address), '~'),
               coalesce(estimate_source, '~'),
               coalesce(estimate_retrieved_at::text, '~')
           )) filter (
               where manual_value_cents is not null
                  or estimate_value_cents is not null)
      into v_valued, v_signatures
      from public.forge_property_values
     where owner_id = v_owner
       and public.forge_property_value_canonical_id(property_id)
           = v_canonical;
    perform public.forge_property_value_archive_alias_rows(
        v_owner, v_canonical);
    delete from public.forge_property_values
     where owner_id = v_owner
       and property_id <> v_canonical
       and public.forge_property_value_canonical_id(property_id)
           = v_canonical;
    if v_valued > 1 and v_signatures > 1 then
        -- Resolving a collision by explicit manual value:
        -- conflicting estimates are archived above, not kept to
        -- revive on a later clear.
        update public.forge_property_values
           set estimate_value_cents = null,
               estimate_range_low_cents = null,
               estimate_range_high_cents = null,
               estimate_source = null, estimate_retrieved_at = null,
               estimate_address = null, estimate_raw_payload = null
         where owner_id = v_owner and property_id = v_canonical;
    end if;
    -- Estimate columns and estimate_address are deliberately
    -- untouched: the old estimate keeps its provenance and is
    -- excluded by the view if the manual address differs.
    insert into public.forge_property_values (
        owner_id, property_id, address, manual_address,
        manual_value_cents, manual_set_at, updated_at
    ) values (
        v_owner, v_canonical, v_address, v_address,
        p_value_cents, now(), now()
    )
    on conflict (owner_id, property_id) do update set
        address = coalesce(excluded.address, public.forge_property_values.address),
        manual_address = excluded.manual_address,
        manual_value_cents = excluded.manual_value_cents,
        manual_set_at = now(),
        updated_at = now()
    returning * into v_row;
    insert into public.forge_property_value_history (
        owner_id, property_id, source, value_cents, retrieved_at, address
    ) values (v_owner, v_row.property_id, 'manual', p_value_cents, now(),
              v_address);
    return to_jsonb(v_row);
end;
$$;

create or replace function public.forge_property_value_clear_override(
    p_property_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    v_owner text := public.resolve_effective_owner_id();
    v_row public.forge_property_values;
    v_canonical text;
    v_rows integer;
begin
    if auth.uid() is null or v_owner is null or btrim(v_owner) = '' then
        raise exception 'An authenticated user is required.' using errcode = '42501';
    end if;
    if not public.has_rental_permission(v_owner, 'properties.manage') then
        raise exception 'property value write permission required'
            using errcode = '42501';
    end if;
    v_canonical := public.forge_property_value_assert_roster(
        v_owner, p_property_id);
    perform 1 from public.forge_property_values
     where owner_id = v_owner
       and public.forge_property_value_canonical_id(property_id)
           = v_canonical
       for update;
    -- One override path: clear by canonical or alias clears
    -- every alias row. Current address and estimate provenance
    -- stay put, so a wrong-address estimate cannot revive.
    update public.forge_property_values
       set manual_value_cents = null, manual_set_at = null,
           manual_address = null, updated_at = now()
     where owner_id = v_owner
       and public.forge_property_value_canonical_id(property_id)
           = v_canonical;
    select count(*) into v_rows
      from public.forge_property_values
     where owner_id = v_owner
       and public.forge_property_value_canonical_id(property_id)
           = v_canonical;
    if v_rows = 0 then
        return null;
    end if;
    if v_rows = 1 then
        update public.forge_property_values
           set property_id = v_canonical
         where owner_id = v_owner
           and public.forge_property_value_canonical_id(property_id)
               = v_canonical
           and property_id <> v_canonical;
    end if;
    select * into v_row
      from public.forge_property_values
     where owner_id = v_owner
       and public.forge_property_value_canonical_id(property_id)
           = v_canonical
     order by (property_id <> v_canonical), property_id
     limit 1;
    return to_jsonb(v_row);
end;
$$;

revoke all on function public.forge_property_value_set_override(text, bigint, text, boolean)
    from public, anon;
revoke all on function public.forge_property_value_clear_override(text)
    from public, anon;
grant execute on function public.forge_property_value_set_override(text, bigint, text, boolean)
    to authenticated;
grant execute on function public.forge_property_value_clear_override(text)
    to authenticated;
