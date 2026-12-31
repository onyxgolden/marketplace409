-- Rental speed slice 2B — Summary SQL aggregate read-model (v1).
--
-- One versioned on-demand read-only aggregate RPC. It replaces the
-- 12-page sequential financial_events fetch in getSummaryProjection with a
-- single statement that returns one JSON object; the JS adapter
-- (src/application/rental/buildRentalSummaryFromAggregates.js) turns that
-- object into the exact read models the Summary builders produce.
--
-- FILE-ONLY. Applying this migration needs separate explicit owner
-- authorization (brief section 6); nothing in this build applies it, and
-- the Summary route defaults to the legacy raw projection until cutover is
-- authorized.
--
-- Authorization (brief section 3): SECURITY INVOKER (never definer, never
-- service-role bypass). The function first enforces the SAME predicate the
-- financial_events SELECT RLS policy uses — public.has_workspace_access —
-- and RAISES for any caller who fails it (fail closed, never an empty
-- success). The route passes the server-resolved effective owner id; no
-- browser-supplied owner/property argument ever reaches this function.
-- NOTE (verified live 2026-12-02): public.has_workspace_access is still the
-- pre-R17 co_owner-only body in production (the R17 any-active-role rewrite
-- lives in the repo but was never applied there). A staff member resolves
-- to the workspace in JS but fails this gate — exactly as the live RLS
-- policy fails them today (empty result, not an error, on the raw path).
-- The RPC raises instead of returning empty, per the brief. If the R17
-- body is ever applied, this gate follows it automatically (same function).
-- No new role grants: EXECUTE is revoked from public/anon/authenticated/
-- service_role explicitly (REVOKE FROM public alone is a no-op under
-- Supabase's pg_default_acl) and granted only to authenticated.
--
-- Shape (brief section 1): groups by RAW property slug, never canonical —
-- src/domains/property/propertyAliases.js remains the sole alias authority
-- and the adapter merges raw groups. Chart and property classifications
-- are separate CTE chains (no join fanout): the chart includes all safe
-- expenses regardless of affects_noi/capitalized; the property periods use
-- the operating-expense subset. One statement snapshot for the whole
-- aggregate; no atomicity is claimed with the separate report/operational
-- reads.
--
-- Cents (brief section 1): exact per-event integer cents BEFORE summing.
-- The oracle is Math.round(Math.abs(Number(amount || 0)) * 100), and
-- Number() is an IEEE-754 double — so the conversion goes through float8.
-- For 2-decimal amounts (the entire permitted production domain — verified
-- 0 rows with more than 2 decimals on 2026-12-02) float8 and numeric agree
-- exactly; for half-cent inputs (1.005, 1.015) numeric would round half
-- away from zero (101) while JS rounds the double (100) — float8 matches
-- JS on every input. The rounding is a fractional-part test, NOT round()
-- and NOT floor(x + 0.5): PostgreSQL round(float8) is round-half-to-EVEN
-- (rint), while JS Math.round is round-half-UP — they diverge exactly when
-- |amount| * 100 lands on a .5 boundary with an EVEN integer part (0.5:
-- PG round gives 0, JS gives 1; 0.025: PG 2, JS 3). floor(x + 0.5) fixes
-- the .5 ties but loses the +0.5 at huge magnitudes (ulp >= 1: the
-- MAX_SAFE amount 90071992547409.91 rounds to ...992 instead of ...991),
-- and casting the double product to numeric first rounds it to 15
-- significant digits (1.005's product 100.49999999999998579 becomes
-- exactly 100.5, then rounds to 101). The fractional-part test
-- floor(v) + (v - floor(v) >= 0.5) is exact for every finite non-negative
-- double in the permitted domain: the .5 tie
-- can only occur where the ulp is <= 0.5, so the subtraction is exact,
-- and at huge magnitudes the value is already an integer. Non-finite
-- amounts (NaN/Infinity — outside the permitted domain) never reach the
-- test: the double-to-bigint cast raises first, so they fail closed
-- instead of silently converting. Verified
-- 2026-12-02 against JS on the adversarial set (1.005, 1.015, 0.005,
-- 0.025, 0.045, 2.675, negative, huge, zero) — identical on every input;
-- the 2-decimal domain has zero divergences under any of the spellings.
-- The parity suite proves float8 == JS toCents on that adversarial set
-- and proves numeric == float8 on the 2-decimal domain. Sums are bigint;
-- the adapter validates every cents value is a safe integer and fails
-- closed on overflow instead of silently wrapping. FR1: the RPC itself
-- also refuses any emitted value above the JS safe-integer bound before
-- serialization (see the guard before the return), so an unsafe total can
-- never reach the adapter as a rounded JSON number.
--
-- Category ordering (FR2 P1.2, route one): every category entry carries
-- `firstSeen` — the id of the first event (in exact legacy order, the
-- frozen snapshot's `order by id`) for that (raw slug, category, kind,
-- period). The JS oracle sorts categories by (cents desc, display label)
-- with first-seen order for full ties (stable sort over its insertion
-- order); the adapter reproduces that order from this provenance instead
-- of inventing its own tie-break. Two categories can never share a
-- firstSeen (one event has one category), and an alias merge takes the
-- minimum across the merged raw groups — so the adapter's order equals
-- the oracle's for both event orders and across alias slugs. The ids are
-- UUID-formatted text (fixed hyphen positions, hex digits elsewhere), so
-- the database min() and the adapter's string comparison agree under any
-- collation; the parity suite proves it on both event orders and both
-- alias directions.
--
-- Null handling (brief section 2): SQL mirrors the JS strict comparisons —
-- IS DISTINCT FROM where JS uses ===/!== against a possibly-null value, so
-- a NULL status/is_deleted/business_scope/capitalized is never accidentally
-- excluded (or included) by three-valued logic.
--
-- Disposition precedence (brief section 2, mirrors the JS loop order):
-- missing date first (ineligible), then eligible, then setup echo, then
-- excluded acquisition, then ineligible. A row is counted in exactly one
-- disposition, so the adapter can prove:
--   totalEventCount = sum(propertyGroups.eventCount)
--                   + diagnostics.ineligibleEventCount
--                   + diagnostics.setupEchoEventCount
--                   + diagnostics.excludedAcquisitionEventCount.

create or replace function public.rental_summary_financial_aggregates_v1(
  p_owner_id text,
  p_reference_date date
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public
as $function$
declare
  v_result jsonb;
begin
  if p_owner_id is null or btrim(p_owner_id) = '' then
    raise exception 'rental_summary_financial_aggregates_v1: p_owner_id is required.'
      using errcode = 'invalid_parameter_value';
  end if;
  if p_reference_date is null then
    raise exception 'rental_summary_financial_aggregates_v1: p_reference_date is required.'
      using errcode = 'invalid_parameter_value';
  end if;
  if public.has_workspace_access(p_owner_id) is not true then
    raise exception 'rental_summary_financial_aggregates_v1: caller is not authorized for this owner.'
      using errcode = 'insufficient_privilege';
  end if;

  with params as (
    select
      p_owner_id as owner_id,
      p_reference_date as ref_date,
      date_trunc('month', p_reference_date)::date as month_start,
      date_trunc('year', p_reference_date)::date as year_start,
      date '2014-01-01' as all_time_start
  ),
  -- Per-event classification. Every flag mirrors the JS builders' strict
  -- comparisons; see the header comment for the null-handling rules.
  classified as (
    select
      -- FR2 (P1.2): the event id, carried so the per-category CTEs can
      -- emit firstSeen — the first event id in exact legacy order
      -- (`order by id`) for each (raw slug, category, kind, period).
      f.id as id,
      f.event_date,
      -- Half-up rounding of the double product (see the header comment):
      -- floor(v) + 1 exactly when the fractional part is >= 0.5.
      (floor(f.cents_x) + case when f.cents_x - floor(f.cents_x) >= 0.5 then 1 else 0 end)::bigint as cents,
      f.normalized_category as category,
      -- FR1 (P1.2): the GROUPING category normalizes an empty string to
      -- 'uncategorized' (the oracle's `normalized_category ||
      -- "uncategorized"` does the same); the raw `category` above stays
      -- untouched for classification (tax, capital, echo, excluded
      -- acquisition), so an empty category can never change a
      -- classification. A literal 'uncategorized' row and an empty-category
      -- row merge into one group, exactly as the oracle merges them.
      coalesce(nullif(f.normalized_category, ''), 'uncategorized') as group_category,
      -- An empty-string slug is the same as no slug: the JS oracle treats
      -- '' as falsy (event.property_id || null), so the SQL normalizes it
      -- to NULL here and the two collapse into one unassigned group.
      nullif(f.property_id, '') as raw_property_id,
      -- Chart eligibility (buildRentalFinancialPerformance.bucketSafeEvents):
      -- safe income / safe expense only, no affects_noi / capitalized filter.
      (f.event_date is not null
        and f.status is distinct from 'inactive'
        and f.status is distinct from 'deleted'
        and f.is_deleted is distinct from true
        and f.business_scope is distinct from 'personal'
        and f.transaction_kind = 'income'
        and f.source_system in ('rentec', 'rentec_api', 'forge_rental_payment')
      ) as chart_income,
      (f.event_date is not null
        and f.status is distinct from 'inactive'
        and f.status is distinct from 'deleted'
        and f.is_deleted is distinct from true
        and f.business_scope is distinct from 'personal'
        and f.transaction_kind = 'expense'
        and f.source_system in ('rentec', 'rentec_api', 'manual', 'forge_rental_payment_adjustment')
      ) as chart_expense,
      -- Property income: same safe-income rule as the chart.
      (f.event_date is not null
        and f.status is distinct from 'inactive'
        and f.status is distinct from 'deleted'
        and f.is_deleted is distinct from true
        and f.business_scope is distinct from 'personal'
        and f.transaction_kind = 'income'
        and f.source_system in ('rentec', 'rentec_api', 'forge_rental_payment')
      ) as prop_income,
      -- Property operating expense: safe expense AND affects_noi AND NOT capitalized.
      (f.event_date is not null
        and f.status is distinct from 'inactive'
        and f.status is distinct from 'deleted'
        and f.is_deleted is distinct from true
        and f.business_scope is distinct from 'personal'
        and f.transaction_kind = 'expense'
        and f.source_system in ('rentec', 'rentec_api', 'manual', 'forge_rental_payment_adjustment')
        and f.affects_noi is true
        and f.capitalized is distinct from true
      ) as prop_expense,
      -- Capital improvement (independent flag; may coincide with income).
      -- Setup echo rows are excluded here (their figures live on the setup row).
      (f.event_date is not null
        and f.status is distinct from 'inactive'
        and f.status is distinct from 'deleted'
        and f.is_deleted is distinct from true
        and f.business_scope is distinct from 'personal'
        and f.capitalized is true
        and f.source_system in ('rentec', 'rentec_api', 'manual', 'forge_rental_payment_adjustment', 'property_financial_setup')
        and (f.transaction_kind = 'expense'
          or (f.transaction_kind = 'asset_purchase' and f.normalized_category = 'capital_improvement'))
        and (f.source_system = 'property_financial_setup'
          and f.normalized_category in ('real_estate_purchase', 'closing_costs')) is not true
      ) as prop_capital,
      -- Setup echo (source + category only, no guards — the JS
      -- isSetupEchoEvent has none; the counting context applies the
      -- date guard via the disposition below).
      (f.source_system = 'property_financial_setup'
        and f.normalized_category in ('real_estate_purchase', 'closing_costs')
      ) as is_echo,
      -- Excluded acquisition: capitalized asset purchase, not a verified
      -- renovation line, not a setup echo.
      (f.event_date is not null
        and f.status is distinct from 'inactive'
        and f.status is distinct from 'deleted'
        and f.is_deleted is distinct from true
        and f.business_scope is distinct from 'personal'
        and f.capitalized is true
        and f.transaction_kind = 'asset_purchase'
        and f.normalized_category is distinct from 'capital_improvement'
        and (f.source_system = 'property_financial_setup'
          and f.normalized_category in ('real_estate_purchase', 'closing_costs')) is not true
        and f.source_system in ('rentec', 'rentec_api', 'manual', 'forge_rental_payment_adjustment', 'property_financial_setup')
      ) as is_excluded_acq
    from (
      select *, abs(amount::float8) * 100 as cents_x
      from public.financial_events
    ) f
    where f.owner_id = (select owner_id from params)
  ),
  -- Disposition, mirroring the JS loop order exactly: a dateless row is
  -- ineligible before anything else; otherwise eligible wins, then echo,
  -- then excluded acquisition, then ineligible.
  disposed as (
    select
      classified.*,
      (event_date >= (select month_start from params)
        and event_date <= (select ref_date from params)) as in_month,
      (event_date >= (select year_start from params)
        and event_date <= (select ref_date from params)) as in_year,
      (event_date >= (select all_time_start from params)
        and event_date <= (select ref_date from params)) as in_all_time,
      (event_date < date '2014-01-01') as is_pre2014,
      (prop_expense
        and category in ('property_tax', 'taxes_property_tax')) as prop_tax,
      case
        when event_date is null then 'ineligible'
        when prop_income or prop_expense or prop_capital then 'eligible'
        when is_echo then 'echo'
        when is_excluded_acq then 'excluded_acq'
        else 'ineligible'
      end as disposition
    from classified
  ),
  totals as (
    select count(*)::bigint as total_count
    from public.financial_events
    where owner_id = (select owner_id from params)
  ),
  -- Chart monthly series: every month with >= 1 chart-eligible event,
  -- including pre-2014 / future months and zero-valued months.
  months as (
    select jsonb_agg(jsonb_build_object(
        'monthKey', month_key,
        'collectedCents', collected_cents,
        'expensesCents', expenses_cents,
        'eligibleEventCount', eligible_event_count
      ) order by month_key) as months_json
    from (
      select
        to_char(event_date, 'YYYY-MM') as month_key,
        coalesce(sum(cents) filter (where chart_income), 0)::bigint as collected_cents,
        coalesce(sum(cents) filter (where chart_expense), 0)::bigint as expenses_cents,
        count(*) filter (where chart_income or chart_expense)::bigint as eligible_event_count
      from disposed
      where chart_income or chart_expense
      group by 1
    ) m
  ),
  -- Per-raw-slug period totals (one row per raw property_id, NULL distinct).
  prop_periods as (
    select
      raw_property_id,
      count(*) filter (where disposition = 'eligible')::bigint as event_count,
      coalesce(sum(cents) filter (where disposition = 'eligible' and prop_capital), 0)::bigint as capital_total_cents,
      coalesce(sum(cents) filter (where disposition = 'eligible' and prop_income and in_month), 0)::bigint as mtd_income,
      coalesce(sum(cents) filter (where disposition = 'eligible' and prop_expense and in_month), 0)::bigint as mtd_expenses,
      coalesce(sum(cents) filter (where disposition = 'eligible' and prop_tax and in_month), 0)::bigint as mtd_tax,
      coalesce(sum(cents) filter (where disposition = 'eligible' and prop_capital and in_month), 0)::bigint as mtd_capital,
      coalesce(sum(cents) filter (where disposition = 'eligible' and prop_income and in_year), 0)::bigint as ytd_income,
      coalesce(sum(cents) filter (where disposition = 'eligible' and prop_expense and in_year), 0)::bigint as ytd_expenses,
      coalesce(sum(cents) filter (where disposition = 'eligible' and prop_tax and in_year), 0)::bigint as ytd_tax,
      coalesce(sum(cents) filter (where disposition = 'eligible' and prop_capital and in_year), 0)::bigint as ytd_capital,
      coalesce(sum(cents) filter (where disposition = 'eligible' and prop_income and in_all_time), 0)::bigint as at_income,
      coalesce(sum(cents) filter (where disposition = 'eligible' and prop_expense and in_all_time), 0)::bigint as at_expenses,
      coalesce(sum(cents) filter (where disposition = 'eligible' and prop_tax and in_all_time), 0)::bigint as at_tax,
      coalesce(sum(cents) filter (where disposition = 'eligible' and prop_capital and in_all_time), 0)::bigint as at_capital
    from disposed
    group by raw_property_id
    -- Only slugs with >= 1 eligible event form a group. A slug whose rows
    -- are all ineligible (e.g. a personal-source slug) has no group; the
    -- adapter creates zero-event house rows from the UNITS list, never
    -- from an empty event group.
    having count(*) filter (where disposition = 'eligible') > 0
  ),
  -- Per-raw-slug per-category sums (single pass; a category is present in a
  -- window when its event COUNT there is > 0, even if the cents sum is 0 —
  -- the JS builder keeps zero-valued categories the same way). Grouped by
  -- group_category (FR1 P1.2): an empty category and a literal
  -- 'uncategorized' collapse into one group, matching the oracle.
  prop_exp_cat as (
    select
      raw_property_id,
      group_category as category,
      coalesce(sum(cents) filter (where in_month), 0)::bigint as mtd_cents,
      count(*) filter (where in_month)::bigint as mtd_n,
      min(id) filter (where in_month) as mtd_first_seen,
      coalesce(sum(cents) filter (where in_year), 0)::bigint as ytd_cents,
      count(*) filter (where in_year)::bigint as ytd_n,
      min(id) filter (where in_year) as ytd_first_seen,
      coalesce(sum(cents) filter (where in_all_time), 0)::bigint as at_cents,
      count(*) filter (where in_all_time)::bigint as at_n,
      min(id) filter (where in_all_time) as at_first_seen
    from disposed
    where disposition = 'eligible' and prop_expense
    group by raw_property_id, group_category
  ),
  prop_cap_cat as (
    select
      raw_property_id,
      group_category as category,
      coalesce(sum(cents) filter (where in_month), 0)::bigint as mtd_cents,
      count(*) filter (where in_month)::bigint as mtd_n,
      min(id) filter (where in_month) as mtd_first_seen,
      coalesce(sum(cents) filter (where in_year), 0)::bigint as ytd_cents,
      count(*) filter (where in_year)::bigint as ytd_n,
      min(id) filter (where in_year) as ytd_first_seen,
      coalesce(sum(cents) filter (where in_all_time), 0)::bigint as at_cents,
      count(*) filter (where in_all_time)::bigint as at_n,
      min(id) filter (where in_all_time) as at_first_seen
    from disposed
    where disposition = 'eligible' and prop_capital
    group by raw_property_id, group_category
  ),
  -- Category arrays per raw slug, built in ONE aggregation over the
  -- single-pass per-category CTEs (jsonb_agg FILTER, not a correlated
  -- subquery per property per period — the correlated form cost ~180 ms
  -- of the probe's 240 ms on 11,783 rows).
  prop_cat as (
    select raw_property_id, category, 'expense'::text as kind,
      mtd_cents, mtd_n, mtd_first_seen, ytd_cents, ytd_n, ytd_first_seen, at_cents, at_n, at_first_seen
    from prop_exp_cat
    union all
    select raw_property_id, category, 'capital'::text as kind,
      mtd_cents, mtd_n, mtd_first_seen, ytd_cents, ytd_n, ytd_first_seen, at_cents, at_n, at_first_seen
    from prop_cap_cat
  ),
  prop_categories as (
    select
      raw_property_id,
      coalesce(jsonb_agg(jsonb_build_object('category', category, 'cents', mtd_cents, 'firstSeen', mtd_first_seen)
        order by mtd_cents desc, category)
        filter (where kind = 'expense' and mtd_n > 0), '[]'::jsonb) as exp_mtd,
      coalesce(jsonb_agg(jsonb_build_object('category', category, 'cents', ytd_cents, 'firstSeen', ytd_first_seen)
        order by ytd_cents desc, category)
        filter (where kind = 'expense' and ytd_n > 0), '[]'::jsonb) as exp_ytd,
      coalesce(jsonb_agg(jsonb_build_object('category', category, 'cents', at_cents, 'firstSeen', at_first_seen)
        order by at_cents desc, category)
        filter (where kind = 'expense' and at_n > 0), '[]'::jsonb) as exp_at,
      coalesce(jsonb_agg(jsonb_build_object('category', category, 'cents', mtd_cents, 'firstSeen', mtd_first_seen)
        order by mtd_cents desc, category)
        filter (where kind = 'capital' and mtd_n > 0), '[]'::jsonb) as cap_mtd,
      coalesce(jsonb_agg(jsonb_build_object('category', category, 'cents', ytd_cents, 'firstSeen', ytd_first_seen)
        order by ytd_cents desc, category)
        filter (where kind = 'capital' and ytd_n > 0), '[]'::jsonb) as cap_ytd,
      coalesce(jsonb_agg(jsonb_build_object('category', category, 'cents', at_cents, 'firstSeen', at_first_seen)
        order by at_cents desc, category)
        filter (where kind = 'capital' and at_n > 0), '[]'::jsonb) as cap_at
    from prop_cat
    group by raw_property_id
  ),
  groups as (
    select jsonb_agg(jsonb_build_object(
        'rawPropertyId', p.raw_property_id,
        'eventCount', p.event_count,
        'capitalImprovementsCents', p.capital_total_cents,
        'periods', jsonb_build_object(
          'monthToDate', jsonb_build_object(
            'incomeCents', p.mtd_income,
            'operatingExpensesCents', p.mtd_expenses,
            'propertyTaxCents', p.mtd_tax,
            'capitalImprovementsCents', p.mtd_capital),
          'yearToDate', jsonb_build_object(
            'incomeCents', p.ytd_income,
            'operatingExpensesCents', p.ytd_expenses,
            'propertyTaxCents', p.ytd_tax,
            'capitalImprovementsCents', p.ytd_capital),
          'allTime', jsonb_build_object(
            'incomeCents', p.at_income,
            'operatingExpensesCents', p.at_expenses,
            'propertyTaxCents', p.at_tax,
            'capitalImprovementsCents', p.at_capital)),
        'expenseCategories', jsonb_build_object(
          'monthToDate', coalesce(c.exp_mtd, '[]'::jsonb),
          'yearToDate', coalesce(c.exp_ytd, '[]'::jsonb),
          'allTime', coalesce(c.exp_at, '[]'::jsonb)),
        'capitalCategories', jsonb_build_object(
          'monthToDate', coalesce(c.cap_mtd, '[]'::jsonb),
          'yearToDate', coalesce(c.cap_ytd, '[]'::jsonb),
          'allTime', coalesce(c.cap_at, '[]'::jsonb))
      ) order by p.raw_property_id nulls first) as groups_json
    from prop_periods p
    left join prop_categories c on c.raw_property_id is not distinct from p.raw_property_id
  ),
  pre2014 as (
    select
      count(*) filter (where disposition = 'eligible' and is_pre2014)::bigint as event_count,
      coalesce(sum(cents) filter (where disposition = 'eligible' and prop_income and is_pre2014), 0)::bigint as income_cents,
      coalesce(sum(cents) filter (where disposition = 'eligible' and prop_expense and is_pre2014), 0)::bigint as expenses_cents,
      coalesce(sum(cents) filter (where disposition = 'eligible' and prop_tax and is_pre2014), 0)::bigint as tax_cents,
      coalesce(sum(cents) filter (where disposition = 'eligible' and prop_capital and is_pre2014), 0)::bigint as capital_cents
    from disposed
  ),
  diag as (
    select
      count(*) filter (where disposition = 'ineligible')::bigint as ineligible_count,
      count(*) filter (where disposition = 'echo')::bigint as echo_count,
      count(*) filter (where disposition = 'excluded_acq')::bigint as excluded_count,
      coalesce(sum(cents) filter (where disposition = 'excluded_acq'), 0)::bigint as excluded_cents
    from disposed
  )
  select jsonb_build_object(
    'schemaVersion', 1,
    'referenceDate', params.ref_date::text,
    'totalEventCount', totals.total_count,
    'portfolioMonths', coalesce(months.months_json, '[]'::jsonb),
    'propertyGroups', coalesce(groups.groups_json, '[]'::jsonb),
    'pre2014', jsonb_build_object(
      'eventCount', pre2014.event_count,
      'incomeCents', pre2014.income_cents,
      'operatingExpensesCents', pre2014.expenses_cents,
      'propertyTaxCents', pre2014.tax_cents,
      'capitalImprovementsCents', pre2014.capital_cents
    ),
    'diagnostics', jsonb_build_object(
      'ineligibleEventCount', diag.ineligible_count,
      'setupEchoEventCount', diag.echo_count,
      'excludedAcquisitionEventCount', diag.excluded_count,
      'excludedAcquisitionCents', diag.excluded_cents
    )
  )
  into v_result
  from params
  cross join totals
  cross join months
  cross join groups
  cross join pre2014
  cross join diag;

  -- FR1 (P1.1): safe-integer bound, enforced BEFORE serialization. PG
  -- bigint sums never wrap (they raise on overflow), but a bigint above
  -- 2^53-1 would serialize into JSON as a number that JS parses rounded —
  -- silently wrong cents. Refuse here: every number anywhere in the result
  -- must be exactly representable as a JS safe integer. The adapter still
  -- validates every field (defense in depth), but an unsafe total can no
  -- longer reach it as a rounded JSON number.
  if exists (
    select 1
    from jsonb_path_query(v_result, '$.**') as v
    where jsonb_typeof(v) = 'number'
      and abs((v::text)::numeric) > 9007199254740991
  ) then
    raise exception 'rental_summary_financial_aggregates_v1: aggregate value exceeds the JS safe-integer bound (9007199254740991).'
      using errcode = 'numeric_value_out_of_range';
  end if;

  return v_result;
end;
$function$;

-- Grants: revoke explicitly from every role Supabase's pg_default_acl
-- pre-grants (REVOKE FROM public alone removes nothing for functions),
-- then grant only to authenticated. No new roles.
revoke all on function public.rental_summary_financial_aggregates_v1(text, date) from public;
revoke all on function public.rental_summary_financial_aggregates_v1(text, date) from anon;
revoke all on function public.rental_summary_financial_aggregates_v1(text, date) from authenticated;
revoke all on function public.rental_summary_financial_aggregates_v1(text, date) from service_role;
grant execute on function public.rental_summary_financial_aggregates_v1(text, date) to authenticated;
