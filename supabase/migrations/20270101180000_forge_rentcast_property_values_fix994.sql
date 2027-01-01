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
    select btrim(address_street) || ', ' || btrim(address_city) || ', '
           || upper(btrim(address_state)) || ' ' || left(btrim(address_zip), 5)
      from public.rental_units
     where owner_id = p_owner_id
       and property_id = p_property_id
       and nullif(btrim(coalesce(address_street, '')), '') is not null
       and nullif(btrim(coalesce(address_city, '')), '') is not null
       and btrim(coalesce(address_state, '')) ~ '^[A-Za-z]{2}$'
       and btrim(coalesce(address_zip, '')) ~ '^[0-9]{5}(-[0-9]{4})?$'
     order by label
     limit 1;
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

-- Bind a supplied address to the canonical property. Returns the
-- address to store/use, or raises. Canonical on file: supplied
-- must match it (corrections are rejected -- fix the property
-- record). No canonical: a validated full-address correction is
-- required when p_required, accepted when supplied.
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
    v_canonical text := public.forge_property_value_canonical_address(
        p_owner_id, p_property_id);
    v_supplied text := nullif(btrim(coalesce(p_address, '')), '');
begin
    if v_supplied is not null and length(v_supplied) > 300 then
        raise exception 'Property address is too long.';
    end if;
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

create or replace function public.forge_property_value_assert_roster(
    p_owner_id text,
    p_property_id text
)
returns void
language plpgsql
stable
security definer
set search_path = public
set row_security = off
as $$
begin
    if p_property_id is null or btrim(p_property_id) = ''
       or not exists (
           select 1 from public.rental_units
            where owner_id = p_owner_id
              and property_id = btrim(p_property_id)
       ) then
        raise exception
            'That property is not on this workspace''s property roster.'
            using errcode = 'P0002';
    end if;
end;
$$;

revoke all on function public.forge_property_value_actor_can_write(text, uuid)
    from public, anon, authenticated;
revoke all on function public.forge_property_value_canonical_address(text, text)
    from public, anon, authenticated;
revoke all on function public.forge_property_value_normalize_address(text)
    from public, anon, authenticated;
revoke all on function public.forge_property_value_bind_address(text, text, text, boolean, boolean)
    from public, anon, authenticated;
revoke all on function public.forge_property_value_assert_roster(text, text)
    from public, anon, authenticated;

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
begin
    if not public.forge_property_value_actor_can_write(p_owner_id, p_actor_user_id) then
        raise exception 'property value write permission required'
            using errcode = '42501';
    end if;
    perform public.forge_property_value_assert_roster(p_owner_id, p_property_id);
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
    v_retrieved_at timestamptz := coalesce(p_retrieved_at, now());
begin
    if not public.forge_property_value_actor_can_write(p_owner_id, p_actor_user_id) then
        raise exception 'property value write permission required'
            using errcode = '42501';
    end if;
    perform public.forge_property_value_assert_roster(p_owner_id, p_property_id);
    if p_value_cents is null or p_value_cents < 0
       or (p_range_low_cents is not null and p_range_low_cents < 0)
       or (p_range_high_cents is not null and p_range_high_cents < 0)
       or (p_range_low_cents is not null and p_range_high_cents is not null
           and p_range_low_cents > p_range_high_cents)
       or v_retrieved_at < now() - interval '7 days'
       or v_retrieved_at > now() + interval '1 hour' then
        raise exception 'invalid property value estimate';
    end if;
    v_address := public.forge_property_value_bind_address(
        p_owner_id, btrim(p_property_id), p_address,
        p_address_is_correction, true);
    insert into public.forge_property_values (
        owner_id, property_id, address,
        estimate_value_cents, estimate_range_low_cents,
        estimate_range_high_cents, estimate_source,
        estimate_retrieved_at, estimate_raw_payload, updated_at
    ) values (
        p_owner_id, btrim(p_property_id), v_address,
        p_value_cents, p_range_low_cents, p_range_high_cents,
        'rentcast', v_retrieved_at, p_raw_payload, now()
    )
    on conflict (owner_id, property_id) do update set
        address = excluded.address,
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
        range_low_cents, range_high_cents, retrieved_at, raw_payload
    ) values (
        p_owner_id, v_row.property_id, 'rentcast', p_value_cents,
        p_range_low_cents, p_range_high_cents,
        v_row.estimate_retrieved_at, p_raw_payload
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
begin
    if auth.uid() is null or v_owner is null or btrim(v_owner) = '' then
        raise exception 'An authenticated user is required.' using errcode = '42501';
    end if;
    if not public.has_rental_permission(v_owner, 'properties.manage') then
        raise exception 'property value write permission required'
            using errcode = '42501';
    end if;
    perform public.forge_property_value_assert_roster(v_owner, p_property_id);
    if p_value_cents is null or p_value_cents < 0 then
        raise exception 'invalid manual property value';
    end if;
    v_address := public.forge_property_value_bind_address(
        v_owner, btrim(p_property_id), p_address,
        p_address_is_correction, false);
    insert into public.forge_property_values (
        owner_id, property_id, address, manual_value_cents, manual_set_at, updated_at
    ) values (
        v_owner, btrim(p_property_id), v_address,
        p_value_cents, now(), now()
    )
    on conflict (owner_id, property_id) do update set
        address = coalesce(excluded.address, public.forge_property_values.address),
        manual_value_cents = excluded.manual_value_cents,
        manual_set_at = now(),
        updated_at = now()
    returning * into v_row;
    insert into public.forge_property_value_history (
        owner_id, property_id, source, value_cents, retrieved_at
    ) values (v_owner, v_row.property_id, 'manual', p_value_cents, now());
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
begin
    if auth.uid() is null or v_owner is null or btrim(v_owner) = '' then
        raise exception 'An authenticated user is required.' using errcode = '42501';
    end if;
    if not public.has_rental_permission(v_owner, 'properties.manage') then
        raise exception 'property value write permission required'
            using errcode = '42501';
    end if;
    perform public.forge_property_value_assert_roster(v_owner, p_property_id);
    update public.forge_property_values
       set manual_value_cents = null, manual_set_at = null, updated_at = now()
     where owner_id = v_owner and property_id = btrim(coalesce(p_property_id, ''))
    returning * into v_row;
    if v_row.property_id is null then
        return null;
    end if;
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
