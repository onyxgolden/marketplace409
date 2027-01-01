-- RentCast property values, PR #996 post-merge fix-forward
-- (ChatGPT NEEDS CHANGES, Jan 1, 2027): first-write SQL
-- concurrency + first-clear witness.
--
-- P2-A residual: the #996 revision compare-and-set read
-- max(address_revision) after SELECT ... FOR UPDATE, but for a
-- property with NO existing canonical row there is no tuple to
-- lock. A concurrent manual first insert (uncommitted, revision
-- 1, address B) was invisible to an estimate persistence that
-- read revision 0, passed its expected-0 check, waited on the
-- unique key, then its unconditional ON CONFLICT update
-- overwrote the current address back to A at revision 1 again;
-- a later clear revived A's estimate. Two concurrent first
-- refreshes could likewise both write at revision 1.
--
-- Fix: all three mutators (record_estimate, set_override,
-- clear_override) take a transaction-scoped advisory lock keyed
-- by a stable namespaced hash of (owner_id, canonical property)
-- BEFORE binding/reading revision or touching value/alias rows,
-- so first writes serialize even when the group is absent. The
-- revision is re-read inside the lock, keeping it monotonic
-- across the first insert and alias resolution. Independent
-- owners/properties take different locks and never block.
--
-- First clear: clearing an absent group now persists a revision
-- witness row (canonical id, all value/address columns null,
-- address_revision 1) and returns the one-row group instead of
-- null, so a pending first estimate dispatched at revision 0 is
-- fenced as superseded. The witness carries no value: the
-- effective view and JS assessor yield effective null, no
-- conflict, no needs-refresh. Repeated clears bump the witness
-- revision like any confirmed-state edit.
--
-- Gate/quota unchanged: flags true in Vercel but
-- RENTCAST_API_KEY not saved, configuration fails closed, quota
-- stays 50/month billing scope hardcoded, superseded requests
-- stay charged. Migrations 20270101120000 + 180000 + 190000 are
-- already applied in production; this file supersedes functions
-- only and does not rewrite that history.

-- Stable per-(owner, canonical property) serializer. Advisory
-- xact locks release at commit/rollback, so a crashed mutator
-- cannot wedge the property. hashtextextended with a fixed
-- namespace seed: collisions only cause extra serialization
-- between unrelated properties, never incorrectness.
create or replace function public.forge_property_value_lock_canonical(
    p_owner_id text,
    p_canonical text
)
returns void
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
begin
    perform pg_advisory_xact_lock(hashtextextended(
        'forge_property_values:' || p_owner_id || ':' || p_canonical,
        996));
end;
$$;

revoke all on function public.forge_property_value_lock_canonical(text, text)
    from public, anon, authenticated;

-- Provider estimate persistence: SERVICE ROLE ONLY, now fenced
-- by the dispatch-time address revision (required, no default:
-- an unfenced caller fails instead of racing).
drop function if exists public.forge_property_value_record_estimate(
    text, uuid, text, text, boolean, bigint, bigint, bigint, timestamptz, jsonb);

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
    p_raw_payload jsonb,
    p_expected_address_revision bigint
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
    v_revision bigint;
    v_retrieved_at timestamptz := coalesce(p_retrieved_at, now());
begin
    if not public.forge_property_value_actor_can_write(p_owner_id, p_actor_user_id) then
        raise exception 'property value write permission required'
            using errcode = '42501';
    end if;
    v_canonical := public.forge_property_value_assert_roster(
        p_owner_id, p_property_id);
    if p_expected_address_revision is null
       or p_expected_address_revision < 0 then
        raise exception 'invalid property value estimate';
    end if;
    if p_value_cents is null or p_value_cents < 0
       or (p_range_low_cents is not null and p_range_low_cents < 0)
       or (p_range_high_cents is not null and p_range_high_cents < 0)
       or (p_range_low_cents is not null and p_range_high_cents is not null
           and p_range_low_cents > p_range_high_cents)
       or v_retrieved_at < now() - interval '7 days'
       or v_retrieved_at > now() + interval '1 hour' then
        raise exception 'invalid property value estimate';
    end if;
    -- Serialize first writes too: with no existing row there is
    -- no tuple for FOR UPDATE to lock, so take the advisory
    -- lock before binding or reading the revision.
    perform public.forge_property_value_lock_canonical(
        p_owner_id, v_canonical);
    -- Re-bind at persistence, inside the lock: a canonical
    -- address that changed while the provider call was in
    -- flight (or became ambiguous) refuses the old-address
    -- estimate here.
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
    select coalesce(max(address_revision), 0) into v_revision
      from public.forge_property_values
     where owner_id = p_owner_id
       and public.forge_property_value_canonical_id(property_id)
           = v_canonical;
    if p_expected_address_revision <> v_revision then
        -- Superseded while the provider call was in flight: a
        -- manual set/clear (or another refresh) confirmed newer
        -- state after dispatch. Keep that state exactly; record
        -- this estimate in history only and return the complete
        -- current canonical group. The quota reservation that
        -- preceded the provider call stays charged.
        insert into public.forge_property_value_history (
            owner_id, property_id, source, value_cents,
            range_low_cents, range_high_cents, retrieved_at,
            raw_payload, address
        ) values (
            p_owner_id, v_canonical, 'rentcast', p_value_cents,
            p_range_low_cents, p_range_high_cents,
            v_retrieved_at, p_raw_payload, v_address
        );
        return jsonb_build_object(
            'superseded', true,
            'records', coalesce((
                select jsonb_agg(to_jsonb(v)
                                 order by (v.property_id <> v_canonical),
                                          v.property_id)
                  from public.forge_property_values v
                 where v.owner_id = p_owner_id
                   and public.forge_property_value_canonical_id(
                           v.property_id) = v_canonical
            ), '[]'::jsonb)
        );
    end if;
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
        estimate_retrieved_at, estimate_raw_payload, updated_at,
        address_revision
    ) values (
        p_owner_id, v_canonical, v_address, v_address,
        p_value_cents, p_range_low_cents, p_range_high_cents,
        'rentcast', v_retrieved_at, p_raw_payload, now(),
        v_revision + 1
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
        address_revision = excluded.address_revision,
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
    text, uuid, text, text, boolean, bigint, bigint, bigint, timestamptz, jsonb, bigint)
    from public, anon, authenticated;
grant execute on function public.forge_property_value_record_estimate(
    text, uuid, text, text, boolean, bigint, bigint, bigint, timestamptz, jsonb, bigint)
    to service_role;

-- Manual override set/clear: same authenticated write-right +
-- roster + address-binding enforcement as 20270101180000, plus
-- the revision bump and the first-write advisory lock; clear
-- returns the complete canonical group (witness row included).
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
    v_revision bigint;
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
    perform public.forge_property_value_lock_canonical(
        v_owner, v_canonical);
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
    select coalesce(max(address_revision), 0) into v_revision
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
        manual_value_cents, manual_set_at, updated_at,
        address_revision
    ) values (
        v_owner, v_canonical, v_address, v_address,
        p_value_cents, now(), now(), v_revision + 1
    )
    on conflict (owner_id, property_id) do update set
        address = coalesce(excluded.address, public.forge_property_values.address),
        manual_address = excluded.manual_address,
        manual_value_cents = excluded.manual_value_cents,
        manual_set_at = now(),
        address_revision = excluded.address_revision,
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
    perform public.forge_property_value_lock_canonical(
        v_owner, v_canonical);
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
           manual_address = null, updated_at = now(),
           address_revision = address_revision + 1
     where owner_id = v_owner
       and public.forge_property_value_canonical_id(property_id)
           = v_canonical;
    select count(*) into v_rows
      from public.forge_property_values
     where owner_id = v_owner
       and public.forge_property_value_canonical_id(property_id)
           = v_canonical;
    if v_rows = 0 then
        -- First clear on an absent group: persist a revision
        -- witness (no value, no address) so a pending first
        -- estimate dispatched at revision 0 is fenced as
        -- superseded instead of landing after the clear.
        insert into public.forge_property_values (
            owner_id, property_id, address_revision, updated_at
        ) values (v_owner, v_canonical, 1, now())
        on conflict (owner_id, property_id) do update set
            address_revision =
                public.forge_property_values.address_revision + 1,
            updated_at = now();
    end if;
    if v_rows = 1 then
        update public.forge_property_values
           set property_id = v_canonical
         where owner_id = v_owner
           and public.forge_property_value_canonical_id(property_id)
               = v_canonical
           and property_id <> v_canonical;
    end if;
    -- Return the COMPLETE canonical group atomically: if
    -- incompatible alias estimates remain, the caller assesses
    -- the conflict instead of being handed one representative
    -- row presented as the effective value.
    return jsonb_build_object(
        'records', coalesce((
            select jsonb_agg(to_jsonb(v)
                             order by (v.property_id <> v_canonical),
                                      v.property_id)
              from public.forge_property_values v
             where v.owner_id = v_owner
               and public.forge_property_value_canonical_id(
                       v.property_id) = v_canonical
        ), '[]'::jsonb)
    );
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
