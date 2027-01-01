-- FORGE RentCast property values (Jason Jan 1, 2027: "Get it
-- scoped and built") -- FILE ONLY. Applying to production, the
-- RentCast signup/key, and flipping
-- FORGE_RENTCAST_PROPERTY_VALUES_ENABLED are Jason's separate
-- steps. Gate OFF by default: no UI, no cron, zero RentCast calls.
--
-- One shared value record per property (forge_property_values,
-- primary key owner+property), read by Rental Manager and FORGE
-- Financial (net worth). Manual override columns win over the
-- cached RentCast estimate everywhere; clearing the override falls
-- back to the estimate. Estimate provenance (source, retrieved
-- date, range, raw payload) is cached on the record and appended
-- to forge_property_value_history (monthly rows are small; no
-- full-snapshot bloat).
--
-- Quota: hard stop at 50 requests/month (RentCast free tier),
-- enforced in forge_rentcast_reserve_quota with the cap hardcoded
-- in SQL and the owner derived from auth.uid() via
-- resolve_effective_owner_id() -- caller-supplied owner/limit is
-- never trusted (the #918 lesson). The reservation is a single
-- atomic upsert: insert ... on conflict do update ... where
-- requests_used < 50, so two concurrent refreshes at 49/50 cannot
-- both pass and overage billing is impossible from FORGE paths.
-- Manual refresh reserves through the same RPC and counts the
-- same. A reserved request counts even if RentCast then fails
-- (conservative; verify counting semantics at signup).

create table if not exists public.forge_property_values (
    owner_id text not null,
    property_id text not null,
    address text,
    estimate_value_cents bigint
        check (estimate_value_cents is null or estimate_value_cents >= 0),
    estimate_range_low_cents bigint
        check (estimate_range_low_cents is null or estimate_range_low_cents >= 0),
    estimate_range_high_cents bigint
        check (estimate_range_high_cents is null or estimate_range_high_cents >= 0),
    estimate_source text
        check (estimate_source is null or estimate_source in ('rentcast', 'cad-indexed')),
    estimate_retrieved_at timestamptz,
    estimate_raw_payload jsonb,
    manual_value_cents bigint
        check (manual_value_cents is null or manual_value_cents >= 0),
    manual_set_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, property_id),
    check (btrim(property_id) <> ''),
    check (
        estimate_range_low_cents is null
        or estimate_range_high_cents is null
        or estimate_range_low_cents <= estimate_range_high_cents
    )
);

create table if not exists public.forge_property_value_history (
    id bigint generated always as identity primary key,
    owner_id text not null,
    property_id text not null,
    source text not null check (source in ('rentcast', 'manual', 'cad-indexed')),
    value_cents bigint not null check (value_cents >= 0),
    range_low_cents bigint check (range_low_cents is null or range_low_cents >= 0),
    range_high_cents bigint check (range_high_cents is null or range_high_cents >= 0),
    retrieved_at timestamptz not null default now(),
    raw_payload jsonb
);

create index if not exists idx_forge_property_value_history_owner_property_time
    on public.forge_property_value_history (owner_id, property_id, retrieved_at desc);

create table if not exists public.forge_rentcast_quota_months (
    owner_id text not null,
    month text not null check (month ~ '^[0-9]{4}-[0-9]{2}$'),
    requests_used integer not null default 0
        check (requests_used >= 0 and requests_used <= 50),
    updated_at timestamptz not null default now(),
    primary key (owner_id, month)
);

alter table public.forge_property_values enable row level security;
alter table public.forge_property_values force row level security;
alter table public.forge_property_value_history enable row level security;
alter table public.forge_property_value_history force row level security;
alter table public.forge_rentcast_quota_months enable row level security;
alter table public.forge_rentcast_quota_months force row level security;

revoke all on table public.forge_property_values from public, anon;
revoke all on table public.forge_property_value_history from public, anon;
revoke all on table public.forge_rentcast_quota_months from public, anon;
grant select on table public.forge_property_values to authenticated;
grant select on table public.forge_property_value_history to authenticated;
grant select on table public.forge_rentcast_quota_months to authenticated;
-- No direct insert/update/delete grants: writes go through the
-- security-definer RPCs below, which derive the owner themselves.

drop policy if exists "forge_property_values_owner_select" on public.forge_property_values;
create policy "forge_property_values_owner_select"
    on public.forge_property_values for select to authenticated
    using (owner_id = public.resolve_effective_owner_id());

drop policy if exists "forge_property_value_history_owner_select" on public.forge_property_value_history;
create policy "forge_property_value_history_owner_select"
    on public.forge_property_value_history for select to authenticated
    using (owner_id = public.resolve_effective_owner_id());

drop policy if exists "forge_rentcast_quota_months_owner_select" on public.forge_rentcast_quota_months;
create policy "forge_rentcast_quota_months_owner_select"
    on public.forge_rentcast_quota_months for select to authenticated
    using (owner_id = public.resolve_effective_owner_id());

-- Effective value view: manual override wins, else the cached
-- estimate. security_invoker so the owner's RLS above applies.
create or replace view public.forge_property_values_effective
    with (security_invoker = true) as
select
    owner_id,
    property_id,
    address,
    coalesce(manual_value_cents, estimate_value_cents) as effective_value_cents,
    case when manual_value_cents is not null then 'manual'
         else estimate_source end as effective_source,
    case when manual_value_cents is not null then manual_set_at
         else estimate_retrieved_at end as effective_at,
    estimate_range_low_cents,
    estimate_range_high_cents,
    manual_value_cents is not null as is_override
from public.forge_property_values;

revoke all on table public.forge_property_values_effective from public, anon;
grant select on table public.forge_property_values_effective to authenticated;

-- Atomic quota reservation. No arguments: owner and month are
-- derived server-side and the 50 cap is hardcoded. Raises
-- 'rentcast_quota_exceeded' at the cap without incrementing.
create or replace function public.forge_rentcast_reserve_quota()
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    v_owner text := public.resolve_effective_owner_id();
    v_month text := to_char(now() at time zone 'utc', 'YYYY-MM');
    v_used integer;
begin
    if auth.uid() is null or v_owner is null or btrim(v_owner) = '' then
        raise exception 'An authenticated user is required.' using errcode = '42501';
    end if;
    insert into public.forge_rentcast_quota_months (owner_id, month, requests_used)
    values (v_owner, v_month, 1)
    on conflict (owner_id, month) do update
        set requests_used = public.forge_rentcast_quota_months.requests_used + 1,
            updated_at = now()
        where public.forge_rentcast_quota_months.requests_used < 50
    returning requests_used into v_used;
    if v_used is null then
        raise exception 'rentcast_quota_exceeded' using errcode = 'P0001';
    end if;
    return jsonb_build_object(
        'month', v_month,
        'used', v_used,
        'remaining', 50 - v_used
    );
end;
$$;

create or replace function public.forge_property_value_record_estimate(
    p_property_id text,
    p_address text,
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
    v_owner text := public.resolve_effective_owner_id();
    v_row public.forge_property_values;
begin
    if auth.uid() is null or v_owner is null or btrim(v_owner) = '' then
        raise exception 'An authenticated user is required.' using errcode = '42501';
    end if;
    if p_property_id is null or btrim(p_property_id) = ''
       or p_value_cents is null or p_value_cents < 0
       or (p_range_low_cents is not null and p_range_low_cents < 0)
       or (p_range_high_cents is not null and p_range_high_cents < 0)
       or (p_range_low_cents is not null and p_range_high_cents is not null
           and p_range_low_cents > p_range_high_cents) then
        raise exception 'invalid property value estimate';
    end if;
    insert into public.forge_property_values (
        owner_id, property_id, address,
        estimate_value_cents, estimate_range_low_cents,
        estimate_range_high_cents, estimate_source,
        estimate_retrieved_at, estimate_raw_payload, updated_at
    ) values (
        v_owner, btrim(p_property_id), nullif(btrim(coalesce(p_address, '')), ''),
        p_value_cents, p_range_low_cents, p_range_high_cents,
        'rentcast', coalesce(p_retrieved_at, now()), p_raw_payload, now()
    )
    on conflict (owner_id, property_id) do update set
        address = coalesce(excluded.address, public.forge_property_values.address),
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
        v_owner, v_row.property_id, 'rentcast', p_value_cents,
        p_range_low_cents, p_range_high_cents,
        v_row.estimate_retrieved_at, p_raw_payload
    );
    return to_jsonb(v_row);
end;
$$;

create or replace function public.forge_property_value_set_override(
    p_property_id text,
    p_value_cents bigint,
    p_address text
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
    if p_property_id is null or btrim(p_property_id) = ''
       or p_value_cents is null or p_value_cents < 0 then
        raise exception 'invalid manual property value';
    end if;
    insert into public.forge_property_values (
        owner_id, property_id, address, manual_value_cents, manual_set_at, updated_at
    ) values (
        v_owner, btrim(p_property_id),
        nullif(btrim(coalesce(p_address, '')), ''),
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

revoke all on function public.forge_rentcast_reserve_quota() from public, anon;
revoke all on function public.forge_property_value_record_estimate(text, text, bigint, bigint, bigint, timestamptz, jsonb) from public, anon;
revoke all on function public.forge_property_value_set_override(text, bigint, text) from public, anon;
revoke all on function public.forge_property_value_clear_override(text) from public, anon;
grant execute on function public.forge_rentcast_reserve_quota() to authenticated;
grant execute on function public.forge_property_value_record_estimate(text, text, bigint, bigint, bigint, timestamptz, jsonb) to authenticated;
grant execute on function public.forge_property_value_set_override(text, bigint, text) to authenticated;
grant execute on function public.forge_property_value_clear_override(text) to authenticated;
