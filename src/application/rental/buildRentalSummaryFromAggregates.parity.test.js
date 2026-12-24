// Slice 2B — real-PG parity suite (PGlite).
//
// Applies the SHIPPED migration SQL (read from disk, never ad-hoc grants)
// in an in-memory PGlite database (real PostgreSQL) on top of faithful
// minimal stubs (roles, auth.uid() stub, auth.users, workspace_members,
// the LIVE co_owner-only has_workspace_access body, financial_events with
// the real DDL + RLS + FORCE RLS + the live SELECT policy), then proves
// the golden parity gate (brief section 4):
//
//   - The RPC and the JS oracle builders agree EXACTLY (cents and counts,
//     no tolerance) on a synthetic frozen snapshot of 2,400+ events across
//     every chart period type and every year, every property row/identity/
//     order/category/period, and every dashboard field — compared with a
//     field-path differ, not a blob equality.
//   - Independent hand-computed expectations on a curated fixture (a
//     dedicated small DB with no generated rows, so every number is
//     computable by hand): MTD/YTD/all-time windows, pre-2014 exclusion,
//     future events (counted, zero cents), echo/excluded-acquisition
//     disposition, capital expense vs capital asset_purchase, tax with
//     NOI false, refund, deposit, loan, duplicate-import retirement,
//     zero-valued category presence, and the rounding set.
//   - Rounding: the SQL's half-up fractional-part conversion == JS
//     toCents on the adversarial set (1.005, 1.015, 0.005, 0.025, 0.045,
//     2.675, negative, huge, zero); numeric diverges on 1.005 (101 vs
//     100) and PG round(float8) diverges on 0.005 (half-even 0 vs half-up
//     1) — both documented, neither used.
//   - Authorization: owner / co-owner pass; staff (manager, read_only),
//     stranger, anon, revoked member, and a cross-owner call fail closed
//     with an error (never an empty success); null/malformed args fail.
//     The proacl check proves EXECUTE is granted to authenticated only.
//   - Empty owner: a zeroed aggregate; the adapter builds empty models.
//   - Determinism + single-statement snapshot: two calls are identical;
//     a mutation between calls moves exactly the delta.
//   - Mutation-sensitivity: the differ catches a 1-cent corruption; a
//     mutated SQL (affects_noi filter removed, numeric rounding) FAILS
//     parity — proving the suite is load-bearing, not vacuous.
//
// No production data is used anywhere: the fixture is synthetic (measured
// production distributions + adversarial cases). The real-data frozen
// snapshot run is owed at preview/live measurement time.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { buildRentalFinancialPerformance, toCents } from "./buildRentalFinancialPerformance";
import { canonicalPropertySlug } from "../../domains/property/propertyAliases";
import { buildRentalPropertyPerformance } from "./buildRentalPropertyPerformance";
import { buildRentalDashboardSummary } from "./buildRentalDashboardSummary";
import {
  AggregateValidationError,
  buildFinancialPerformanceFromAggregates,
  buildPropertyPerformanceFromAggregates,
  validateFinancialAggregates,
} from "./buildRentalSummaryFromAggregates";

const HERE = dirname(fileURLToPath(import.meta.url));
const it60 = (name, fn) => it(name, fn, 60000);
const REFERENCE_DATE = "2026-12-02";

const OWNER_A = "11111111-1111-4111-8111-111111111111";
const OWNER_B = "22222222-2222-4222-8222-222222222222";
const COOWNER_C = "33333333-3333-4333-8333-333333333333";
const MANAGER_D = "44444444-4444-4444-8444-444444444444";
const READONLY_E = "55555555-5555-4555-8555-555555555555";
const STRANGER_S = "77777777-7777-4777-8777-777777777777";
const OWNER_EMPTY = "66666666-6666-4666-8666-666666666666";
const REVOKED_R = "99999999-9999-4999-8999-999999999999";
const THIS_MIGRATION = "20261202000000_rental_summary_financial_aggregates_v1.sql";

function loadMigrationSql(name) {
  return readFileSync(join(HERE, "..", "..", "..", "supabase", "migrations", name), "utf8");
}

// Faithful minimal stubs, copied verbatim from the real DDLs where the RPC
// reads them (20260714_create_financial_events + 20260824030000 business
// scope + 20260829001300 policy). The RPC reads ONLY financial_events;
// units and setups are JS inputs to the oracle/adapter, so no tables for
// them are needed here. Note the real constraints the fixture must obey:
// event_date NOT NULL, amount numeric NOT NULL, status in
// (active, inactive, deleted), business_scope in (business, personal),
// affects_noi/capitalized NOT NULL booleans, is_deleted + deleted_at
// consistency. A NULL property_id is the only NULL the RPC ever sees.
const PREREQ_SQL = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin;
  create schema auth;
  create or replace function auth.uid() returns uuid language sql stable as $$
    select current_setting('app.test_uid', true)::uuid
  $$;
  create table auth.users (
    id uuid not null primary key,
    email text,
    email_confirmed_at timestamptz
  );
  create table workspace_members (
    owner_id text not null,
    id text not null,
    member_user_id uuid not null,
    status text not null,
    role text not null,
    primary key (owner_id, id)
  );
  create unique index workspace_members_owner_member_uq
    on workspace_members (owner_id, member_user_id);
  -- The LIVE has_workspace_access body (pre-R17, co_owner-only). The
  -- repo's R17 rewrite (any active role) was never applied to production.
  create or replace function public.has_workspace_access(p_owner_id text)
  returns boolean language sql stable security definer
  set search_path = public set row_security = off as $$
    select p_owner_id = auth.uid()::text
      or exists (
        select 1 from workspace_members
        where owner_id = p_owner_id
          and member_user_id = auth.uid()
          and status = 'active'
          and role = 'co_owner'
      );
  $$;
  revoke all on function public.has_workspace_access(text) from public;
  grant execute on function public.has_workspace_access(text) to authenticated;
  create table financial_events (
    id text primary key default gen_random_uuid()::text,
    owner_id text not null,
    organization_id text,
    property_id text,
    financial_account_id text,
    event_date date not null,
    description text not null,
    amount numeric not null,
    transaction_kind text not null,
    normalized_category text not null,
    tax_deductible boolean not null default false,
    affects_noi boolean not null default false,
    capitalized boolean not null default false,
    source_system text not null,
    source_record_id text,
    metadata jsonb not null default '{}'::jsonb,
    status text not null default 'active'
        check (status in ('active', 'inactive', 'deleted')),
    is_deleted boolean not null default false,
    deleted_at timestamptz,
    created_by text,
    updated_by text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    business_scope text not null default 'business'
        check (business_scope in ('business', 'personal')),
    constraint financial_events_deleted_state_check
        check (
            (is_deleted = false and deleted_at is null)
            or
            (is_deleted = true and deleted_at is not null)
        )
  );
  alter table financial_events enable row level security;
  alter table financial_events force row level security;
  create policy "financial_events_owner_select" on financial_events for select to authenticated
    using (has_workspace_access(owner_id));
  -- Production grants SELECT via the Supabase pg_default_acl (role
  -- postgres grants ALL on new tables to anon/authenticated/service_role),
  -- not via a migration GRANT — no grant statement exists in the real
  -- migrations. PGlite has no such default, so the stub grants it here to
  -- reproduce the production ACL the RPC runs under.
  grant select on financial_events to authenticated;
`;

const SEED_SQL = `
  insert into auth.users (id, email, email_confirmed_at) values
    ('${OWNER_A}', 'owner-a@example.test', now()),
    ('${OWNER_B}', 'owner-b@example.test', now()),
    ('${COOWNER_C}', 'coowner@example.test', now()),
    ('${MANAGER_D}', 'manager@example.test', now()),
    ('${READONLY_E}', 'readonly@example.test', now()),
    ('${STRANGER_S}', 'stranger@example.test', now()),
    ('${OWNER_EMPTY}', 'empty@example.test', now()),
    ('${REVOKED_R}', 'revoked@example.test', now());
  insert into workspace_members (owner_id, id, member_user_id, status, role)
    values ('${OWNER_A}', 'workspace_member_c', '${COOWNER_C}', 'active', 'co_owner'),
           ('${OWNER_A}', 'workspace_member_d', '${MANAGER_D}', 'active', 'manager'),
           ('${OWNER_A}', 'workspace_member_e', '${READONLY_E}', 'active', 'read_only'),
           ('${OWNER_A}', 'workspace_member_r', '${REVOKED_R}', 'revoked', 'co_owner');
`;

async function asRole(db, role, uid, sql) {
  await db.exec(`set role ${role}; set app.test_uid = '${uid}';`);
  try {
    return await db.query(sql);
  } finally {
    await db.exec(`reset role;`);
  }
}

async function asUser(db, uid, sql) {
  return asRole(db, "authenticated", uid, sql);
}

// anon has no uid: reset the GUC so auth.uid() is NULL (an empty string
// would raise a uuid cast error instead of the gate's denial).
async function asAnon(db, sql) {
  await db.exec(`set role anon; reset app.test_uid;`);
  try {
    return await db.query(sql);
  } finally {
    await db.exec(`reset role;`);
  }
}

function sqlStr(value) {
  return value === null || value === undefined ? "null" : `'${String(value).replace(/'/g, "''")}'`;
}

function sqlNum(value) {
  return String(value);
}

// Field-path differ: returns [{ path, expected, actual }] (expected =
// oracle, actual = aggregate). Exact equality, no tolerance; numbers use
// Object.is so 0 vs -0 and NaN are not silently equal.
function collectDiffs(a, b, path, diffs = [], limit = 50) {
  if (diffs.length >= limit) return diffs;
  if (Object.is(a, b)) return diffs;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") {
    diffs.push({ path, expected: a, actual: b });
    return diffs;
  }
  if (Array.isArray(a) !== Array.isArray(b)) {
    diffs.push({ path, expected: Array.isArray(a) ? "array" : "object", actual: Array.isArray(b) ? "array" : "object" });
    return diffs;
  }
  if (Array.isArray(a)) {
    if (a.length !== b.length) diffs.push({ path: `${path}.length`, expected: a.length, actual: b.length });
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
      collectDiffs(a[i], b[i], `${path}[${i}]`, diffs, limit);
    }
    return diffs;
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of [...keys].sort()) {
    collectDiffs(a[key], b[key], path ? `${path}.${key}` : key, diffs, limit);
  }
  return diffs;
}

function assertNoDiffs(diffs, label) {
  if (diffs.length > 0) {
    throw new Error(
      `${label}: ${diffs.length} field-path diff(s) (first ${Math.min(diffs.length, 10)}):\n` +
        diffs.slice(0, 10).map((d) => `  ${d.path}: expected ${JSON.stringify(d.expected)} actual ${JSON.stringify(d.actual)}`).join("\n"),
    );
  }
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

const HOUSE_SLUGS = [
  "1218-wagner", "1900-w-decker", "308-paula", "605-dewitt", "1053-vincent",
  "1420-elm", "77-oak", "2001-maple", "45-birch", "900-pine",
  "33-cedar", "1200-ash", "88-willow", "1500-sycamore", "12-poplar",
  "400-hickory", "700-juniper", "250-magnolia", "90-cypress", "1600-alder",
];
const ALIAS_SLUGS = ["1900-west-decker", "605-south-dewitt", "185-laxon-st", "4800-kent", "1932-west-decker"];
const UNKNOWN_SLUGS = ["unknown-slug-1", "unknown-slug-2"];
const SOURCES = ["rentec", "quicken_simplifi_csv", "rentec_api", "transaction", "forge_rental_payment", "property_financial_setup", "manual", "forge_rental_payment_adjustment"];
const SOURCE_WEIGHTS = [0.45, 0.35, 0.10, 0.05, 0.02, 0.01, 0.01, 0.01];
const KINDS = ["income", "expense", "asset_purchase", "transfer", "liability_payment"];
const KIND_WEIGHTS = [0.28, 0.70, 0.015, 0.003, 0.002];
const CATEGORIES = ["rent", "repairs_maintenance", "property_tax", "taxes_property_tax", "capital_improvement", "real_estate_purchase", "closing_costs", "utilities", "insurance", "uncategorized", "mortgage_interest", "hoa_dues"];

let seed = 20261202;
function rnd() {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
}
function weightedPick(values, weights) {
  const r = rnd();
  let acc = 0;
  for (let i = 0; i < values.length; i += 1) {
    acc += weights[i];
    if (r < acc) return values[i];
  }
  return values[values.length - 1];
}
function slugLabel(slug) {
  return slug.split("-").map((part) => (/^\d+$/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1))).join(" ");
}

function eventRow({
  id, ownerId, propertyId, date, amount, kind, category,
  source, status = "active", isDeleted = false, scope = "business",
  affectsNoi = false, capitalized = false, sourceRecordId = null,
}) {
  return {
    id, owner_id: ownerId, property_id: propertyId, event_date: date,
    description: `parity fixture ${id}`, amount: String(amount),
    transaction_kind: kind, normalized_category: category,
    affects_noi: affectsNoi, capitalized, source_system: source,
    source_record_id: sourceRecordId ?? `src-${id}`,
    status, is_deleted: isDeleted, deleted_at: isDeleted ? "2026-01-01" : null,
    business_scope: scope,
  };
}

function generateEvents(count) {
  const rows = [];
  const startDay = Date.UTC(2005, 0, 1) / 86400000;
  const endDay = Date.UTC(2027, 11, 31) / 86400000;
  for (let i = 0; i < count; i += 1) {
    const day = startDay + Math.floor(rnd() * (endDay - startDay + 1));
    const date = new Date(day * 86400000).toISOString().slice(0, 10);
    const kind = weightedPick(KINDS, KIND_WEIGHTS);
    const source = weightedPick(SOURCES, SOURCE_WEIGHTS);
    const statusRoll = rnd();
    const status = statusRoll < 0.92 ? "active" : statusRoll < 0.97 ? "inactive" : "deleted";
    const isDeleted = rnd() < 0.02;
    let amount = Math.floor(rnd() * 500000) / 100;
    if (rnd() < 0.05) amount = -amount;
    if (rnd() < 0.02) amount = 0;
    const slugRoll = rnd();
    const propertyId = slugRoll < 0.80
      ? HOUSE_SLUGS[Math.floor(rnd() * HOUSE_SLUGS.length)]
      : slugRoll < 0.85
        ? ALIAS_SLUGS[Math.floor(rnd() * ALIAS_SLUGS.length)]
        : slugRoll < 0.90
          ? UNKNOWN_SLUGS[Math.floor(rnd() * UNKNOWN_SLUGS.length)]
          : slugRoll < 0.95
            ? null
            : "";
    rows.push(eventRow({
      id: `evt-${String(i + 1).padStart(5, "0")}`,
      ownerId: OWNER_A,
      propertyId,
      date,
      amount: amount.toFixed(2),
      kind,
      category: CATEGORIES[Math.floor(rnd() * CATEGORIES.length)],
      source,
      status,
      isDeleted,
      scope: rnd() < 0.75 ? "business" : "personal",
      affectsNoi: rnd() < 0.6,
      capitalized: rnd() < 0.08,
    }));
  }
  // Forced boundary dates (the uniform generator may never hit them).
  const boundaries = ["2013-12-31", "2014-01-01", "2024-02-29", "2026-12-01", "2026-12-02", "2026-12-31", "2027-01-01", "2005-01-25"];
  boundaries.forEach((date, i) => {
    rows.push(eventRow({
      id: `evt-boundary-${i}`,
      ownerId: OWNER_A,
      propertyId: HOUSE_SLUGS[i % HOUSE_SLUGS.length],
      date,
      amount: "100.00",
      kind: i % 2 === 0 ? "income" : "expense",
      category: i % 2 === 0 ? "rent" : "repairs_maintenance",
      source: "rentec",
      affectsNoi: true,
    }));
  });
  return rows;
}

// Curated rows on dedicated slugs (no generated row ever uses these slugs),
// so every hand-computed expectation below is exact.
function curatedRows() {
  const rows = [];
  const add = (row) => rows.push(row);
  // Curated MTD house: 9 rows + 1 capital asset_purchase + echo + excluded.
  add(eventRow({ id: "cur-01", ownerId: OWNER_A, propertyId: "curated-mtd-house", date: "2026-12-01", amount: "300.00", kind: "income", category: "rent", source: "rentec" }));
  add(eventRow({ id: "cur-02", ownerId: OWNER_A, propertyId: "curated-mtd-house", date: "2026-12-02", amount: "150.00", kind: "income", category: "rent", source: "rentec_api" }));
  add(eventRow({ id: "cur-03", ownerId: OWNER_A, propertyId: "curated-mtd-house", date: "2026-12-01", amount: "50.00", kind: "expense", category: "repairs_maintenance", source: "rentec", affectsNoi: true }));
  add(eventRow({ id: "cur-04", ownerId: OWNER_A, propertyId: "curated-mtd-house", date: "2026-11-15", amount: "200.00", kind: "income", category: "rent", source: "rentec" }));
  add(eventRow({ id: "cur-05", ownerId: OWNER_A, propertyId: "curated-mtd-house", date: "2026-11-18", amount: "25.00", kind: "expense", category: "property_tax", source: "rentec", affectsNoi: true }));
  add(eventRow({ id: "cur-06", ownerId: OWNER_A, propertyId: "curated-mtd-house", date: "2023-05-01", amount: "1200.00", kind: "expense", category: "capital_improvement", source: "rentec", affectsNoi: true, capitalized: true }));
  add(eventRow({ id: "cur-07", ownerId: OWNER_A, propertyId: "curated-mtd-house", date: "2013-06-15", amount: "1000.00", kind: "income", category: "rent", source: "rentec" }));
  add(eventRow({ id: "cur-08", ownerId: OWNER_A, propertyId: "curated-mtd-house", date: "2027-03-10", amount: "999.00", kind: "income", category: "rent", source: "rentec" }));
  add(eventRow({ id: "cur-09", ownerId: OWNER_A, propertyId: "curated-mtd-house", date: "2026-12-01", amount: "0.00", kind: "expense", category: "utilities", source: "rentec", affectsNoi: true }));
  add(eventRow({ id: "cur-10", ownerId: OWNER_A, propertyId: "curated-mtd-house", date: "2020-01-15", amount: "100000.00", kind: "asset_purchase", category: "real_estate_purchase", source: "property_financial_setup", capitalized: true }));
  add(eventRow({ id: "cur-11", ownerId: OWNER_A, propertyId: "curated-mtd-house", date: "2020-02-01", amount: "50000.00", kind: "asset_purchase", category: "real_estate_purchase", source: "rentec", capitalized: true }));
  add(eventRow({ id: "cur-12", ownerId: OWNER_A, propertyId: "curated-mtd-house", date: "2024-04-01", amount: "750.00", kind: "asset_purchase", category: "capital_improvement", source: "rentec", capitalized: true }));
  // Duplicate-looking imports: same source_record_id, one active + one
  // retired. Only the active one counts.
  add(eventRow({ id: "cur-13", ownerId: OWNER_A, propertyId: "curated-dup-house", date: "2026-11-15", amount: "100.00", kind: "income", category: "rent", source: "rentec", sourceRecordId: "dup-1" }));
  add(eventRow({ id: "cur-14", ownerId: OWNER_A, propertyId: "curated-dup-house", date: "2026-11-15", amount: "100.00", kind: "income", category: "rent", source: "rentec", status: "inactive", sourceRecordId: "dup-1" }));
  // Rounding rows: one amount per isolated future month (no generated row
  // ever lands in 2028 or 2029), so each month's cents prove that amount's
  // conversion exactly. The five small rows sit in 2029, apart from the
  // MAX_SAFE row in 2028-06: under checked arithmetic (FR1 P1.1) the 2028
  // year total would otherwise exceed the safe range by the small rows'
  // 202 cents, and the adapter must refuse that sum — so the boundary
  // month stands alone in its year.
  const rounding = [
    ["cur-r01", "2029-01-10", "1.005", "income"],
    ["cur-r02", "2029-02-10", "1.015", "income"],
    ["cur-r03", "2029-03-10", "-1.005", "expense"],
    ["cur-r04", "2029-04-10", "0.005", "income"],
    ["cur-r05", "2029-05-10", "2.675", "expense"],
    ["cur-r06", "2028-06-10", "90071992547409.91", "income"],
  ];
  for (const [id, date, amount, kind] of rounding) {
    add(eventRow({
      id, ownerId: OWNER_A, propertyId: "curated-round-house", date, amount, kind,
      category: kind === "income" ? "rent" : "repairs_maintenance",
      source: "rentec", affectsNoi: kind === "expense",
    }));
  }
  // Category-parity rows (FR1 P1.2) on a dedicated house, 2026-11-10 (in
  // the yearToDate/allTime windows, not monthToDate): a same-label tie
  // ("repairs__maintenance" and "repairs_maintenance" both display as
  // "Repairs Maintenance", same $50), an empty category and a literal
  // "uncategorized" that must merge into one $50 bucket, and two tax rows
  // ($75 + $25) proving the tax echo sums while classification stays raw.
  // All six are eligible operating expenses, so the hand-computed
  // diagnostics (ineligible 5) are untouched.
  add(eventRow({ id: "cur-cat-01", ownerId: OWNER_A, propertyId: "curated-category-house", date: "2026-11-10", amount: "50.00", kind: "expense", category: "repairs__maintenance", source: "rentec", affectsNoi: true }));
  add(eventRow({ id: "cur-cat-02", ownerId: OWNER_A, propertyId: "curated-category-house", date: "2026-11-10", amount: "50.00", kind: "expense", category: "repairs_maintenance", source: "rentec", affectsNoi: true }));
  add(eventRow({ id: "cur-cat-03", ownerId: OWNER_A, propertyId: "curated-category-house", date: "2026-11-10", amount: "30.00", kind: "expense", category: "", source: "rentec", affectsNoi: true }));
  add(eventRow({ id: "cur-cat-04", ownerId: OWNER_A, propertyId: "curated-category-house", date: "2026-11-10", amount: "20.00", kind: "expense", category: "uncategorized", source: "rentec", affectsNoi: true }));
  add(eventRow({ id: "cur-cat-05", ownerId: OWNER_A, propertyId: "curated-category-house", date: "2026-11-10", amount: "75.00", kind: "expense", category: "property_tax", source: "rentec", affectsNoi: true }));
  add(eventRow({ id: "cur-cat-06", ownerId: OWNER_A, propertyId: "curated-category-house", date: "2026-11-10", amount: "25.00", kind: "expense", category: "property_tax", source: "rentec", affectsNoi: true }));
  // Reversed-order rows (FR2 P1.2) on a dedicated house, 2026-11-10:
  // the same same-label tie as above, but the FIRST event (rev-01) is
  // "repairs_maintenance" and the second (rev-02) is
  // "repairs__maintenance" — the reverse of the curated-category-house
  // ids. Under the FR1 raw-category tie-break the order would flip to
  // "repairs__maintenance" first; under the FR2 firstSeen rule the order
  // follows the first event, so "repairs_maintenance" stays first. This
  // fixture exists to prove the order is the oracle's first-seen order,
  // not the raw category — it must NOT be re-pinned to agree with raw-asc.
  add(eventRow({ id: "rev-01", ownerId: OWNER_A, propertyId: "curated-category-rev-house", date: "2026-11-10", amount: "50.00", kind: "expense", category: "repairs_maintenance", source: "rentec", affectsNoi: true }));
  add(eventRow({ id: "rev-02", ownerId: OWNER_A, propertyId: "curated-category-rev-house", date: "2026-11-10", amount: "50.00", kind: "expense", category: "repairs__maintenance", source: "rentec", affectsNoi: true }));
  // Alias-merge rows (FR2 P1.2) on the real alias pair, 2026-11-10: the
  // canonical slug's event (alias-01, "repairs_maintenance") comes first
  // in id order and the alias slug's event (alias-02,
  // "repairs__maintenance") second. The merged house must order by the
  // per-category minimum firstSeen across both raw groups — so
  // "repairs_maintenance" first — which is the reverse of the raw-category
  // order. Both are eligible operating expenses (diagnostics untouched).
  add(eventRow({ id: "alias-01", ownerId: OWNER_A, propertyId: "1900-w-decker", date: "2026-11-10", amount: "50.00", kind: "expense", category: "repairs_maintenance", source: "rentec", affectsNoi: true }));
  add(eventRow({ id: "alias-02", ownerId: OWNER_A, propertyId: "1900-west-decker", date: "2026-11-10", amount: "50.00", kind: "expense", category: "repairs__maintenance", source: "rentec", affectsNoi: true }));
  // Chart-only rows (no property effect): a refund, a deposit, a loan, and
  // a tax expense with NOI false (chart expense, never property tax).
  add(eventRow({ id: "cur-15", ownerId: OWNER_A, propertyId: null, date: "2026-11-20", amount: "-120.00", kind: "expense", category: "rent", source: "forge_rental_payment_adjustment", affectsNoi: false }));
  add(eventRow({ id: "cur-16", ownerId: OWNER_A, propertyId: "308-paula", date: "2026-11-10", amount: "1600.00", kind: "transfer", category: "rent", source: "rentec" }));
  add(eventRow({ id: "cur-17", ownerId: OWNER_A, propertyId: "308-paula", date: "2026-11-12", amount: "300.00", kind: "liability_payment", category: "rent", source: "rentec" }));
  add(eventRow({ id: "cur-18", ownerId: OWNER_A, propertyId: "curated-mtd-house", date: "2026-11-18", amount: "75.00", kind: "expense", category: "property_tax", source: "rentec", affectsNoi: false }));
  return rows;
}

function ownerBRows() {
  return [
    eventRow({ id: "b-01", ownerId: OWNER_B, propertyId: "1218-wagner", date: "2026-11-05", amount: "1500.00", kind: "income", category: "rent", source: "rentec" }),
    eventRow({ id: "b-02", ownerId: OWNER_B, propertyId: "1218-wagner", date: "2026-11-05", amount: "100.00", kind: "expense", category: "repairs_maintenance", source: "rentec", affectsNoi: true }),
  ];
}

function insertRowsSql(rows) {
  const chunks = [];
  for (let i = 0; i < rows.length; i += 100) {
    const batch = rows.slice(i, i + 100);
    const values = batch.map((r) => `(${sqlStr(r.id)}, ${sqlStr(r.owner_id)}, ${sqlStr(r.property_id)}, ${sqlStr(r.event_date)}, ${sqlStr(r.description)}, ${sqlNum(r.amount)}, ${sqlStr(r.transaction_kind)}, ${sqlStr(r.normalized_category)}, ${r.affects_noi}, ${r.capitalized}, ${sqlStr(r.source_system)}, ${sqlStr(r.source_record_id)}, ${sqlStr(r.status)}, ${r.is_deleted}, ${sqlStr(r.deleted_at)}, ${sqlStr(r.business_scope)})`).join(",\n");
    chunks.push(`insert into financial_events (id, owner_id, property_id, event_date, description, amount, transaction_kind, normalized_category, affects_noi, capitalized, source_system, source_record_id, status, is_deleted, deleted_at, business_scope) values ${values};`);
  }
  return chunks.join("\n");
}

// JS inventory (the projection returns units in label order; the oracle and
// the adapter both take the first unit per canonical slug in array order).
function buildUnits() {
  const units = HOUSE_SLUGS.map((slug, i) => ({ id: `unit-${slug}`, property_id: slug, label: slugLabel(slug), status: "occupied" }));
  units.push({ id: "unit-1900-west-decker", property_id: "1900-west-decker", label: "1900 West Decker", status: "occupied" });
  units.push({ id: "unit-curated-mtd-house", property_id: "curated-mtd-house", label: "Curated MTD House", status: "occupied" });
  units.push({ id: "unit-curated-category-house", property_id: "curated-category-house", label: "Curated Category House", status: "occupied" });
  units.push({ id: "unit-curated-category-rev-house", property_id: "curated-category-rev-house", label: "Curated Category Rev House", status: "occupied" });
  units.push({ id: "unit-curated-dup-house", property_id: "curated-dup-house", label: "Curated Dup House", status: "occupied" });
  units.push({ id: "unit-curated-round-house", property_id: "curated-round-house", label: "Curated Round House", status: "occupied" });
  units.push({ id: "unit-999-no-events", property_id: "999-no-events", label: "999 No Events", status: "vacant" });
  return units.sort((a, b) => a.label.localeCompare(b.label, "en-US"));
}

function buildSetups() {
  return [
    { property_id: "1900-west-decker", purchase_date: "2020-01-15", purchase_price_cents: 10000000, down_payment_cents: 2000000, closing_costs_cents: 150000 },
    { property_id: "605-dewitt", purchase_date: "2021-03-01", purchase_price_cents: 5000000, down_payment_cents: 1000000, closing_costs_cents: 80000 },
    { property_id: "curated-mtd-house", purchase_date: "2020-01-15", purchase_price_cents: 10000000, down_payment_cents: 2000000, closing_costs_cents: 150000 },
    { property_id: "308-paula", purchase_date: "2019-07-01", purchase_price_cents: 2500000, down_payment_cents: 500000, closing_costs_cents: 25000 },
  ];
}

function buildOperationalInputs() {
  return {
    leases: [
      { id: "lease-1", unit_id: "unit-1218-wagner", status: "active", end_date: "2026-12-20" },
      { id: "lease-2", unit_id: "unit-308-paula", status: "active", end_date: "2027-06-01" },
      { id: "lease-3", unit_id: "unit-605-dewitt", status: "inactive", end_date: "2025-01-01" },
    ],
    payments: [
      { id: "pay-1", status: "succeeded", succeeded_at: "2026-12-01", received_at: "2026-12-01", created_at: "2026-12-01", amount_cents: 160000, refunded_amount_cents: 0, deposit_state: "collected" },
      { id: "pay-2", status: "refunded", succeeded_at: "2026-11-15", received_at: "2026-11-15", created_at: "2026-11-15", amount_cents: 50000, refunded_amount_cents: 50000, deposit_state: "refunded" },
    ],
    settlements: [],
    maintenanceRequests: [
      { id: "mr-1", title: "Leak", priority: "urgent", status: "open", submitted_at: "2026-12-01", unit_id: "unit-1218-wagner" },
      { id: "mr-2", title: "Paint", priority: "low", status: "open", submitted_at: "2026-11-20", unit_id: "unit-308-paula" },
    ],
    workOrders: [{ id: "wo-1", status: "open", created_at: "2026-11-25" }],
    insurancePolicies: [],
    deposits: [],
    inspections: [],
    supportCases: [],
    schedules: [{ collection_mode: "auto" }],
    billingEnabled: false,
  };
}

const SNAPSHOT_SQL = `
  select id, owner_id, property_id, event_date::text as event_date, amount::text as amount,
    transaction_kind, normalized_category, affects_noi, capitalized, source_system,
    source_record_id, status, is_deleted, business_scope
  from financial_events
  where owner_id = '${OWNER_A}'
  order by id
`;

function parseJsonb(value) {
  return typeof value === "string" ? JSON.parse(value) : value;
}

async function callRpc(db, uid, ownerId, date) {
  const res = await asUser(db, uid, `select rental_summary_financial_aggregates_v1('${ownerId}', '${date}'::date) as v;`);
  return parseJsonb(res.rows[0].v);
}

// ---------------------------------------------------------------------------
// Main DB: generated snapshot + curated rows, owner A + owner B
// ---------------------------------------------------------------------------

let db;
let snapshotEvents; // the frozen snapshot, as the JS builders see it
let aggregate; // the RPC result for owner A at REFERENCE_DATE
let insertedIds;
let generatedRows;
let curated;

async function setupMainDb() {
  db = new PGlite();
  await db.exec(PREREQ_SQL);
  await db.exec(SEED_SQL);
  await db.exec(loadMigrationSql(THIS_MIGRATION));
  generatedRows = generateEvents(2400);
  curated = curatedRows();
  const allRows = [...generatedRows, ...curated, ...ownerBRows()];
  insertedIds = allRows.filter((r) => r.owner_id === OWNER_A).map((r) => r.id).sort();
  await db.exec(insertRowsSql(allRows));
  // Frozen snapshot: the exact rows the RPC saw, fetched once with a
  // stable order; the oracle runs on THIS snapshot, never on a re-read.
  const snap = await asUser(db, OWNER_A, SNAPSHOT_SQL);
  snapshotEvents = snap.rows;
  aggregate = await callRpc(db, OWNER_A, OWNER_A, REFERENCE_DATE);
}

// A small DB with only the given rows (and only owner A as a user): the
// curated hand-computed expectations and the mutation-sensitivity legs.
async function setupSmallDb(rows, migrationSql) {
  const small = new PGlite();
  await small.exec(PREREQ_SQL);
  await small.exec(`insert into auth.users (id, email, email_confirmed_at) values ('${OWNER_A}', 'owner-a@example.test', now());`);
  await small.exec(migrationSql);
  if (rows.length > 0) await small.exec(insertRowsSql(rows));
  return small;
}

beforeAll(async () => {
  await setupMainDb();
}, 120000);

afterAll(async () => {
  if (db) await db.close();
});

// ---------------------------------------------------------------------------
// Migration + grants
// ---------------------------------------------------------------------------

describe("migration and grants", () => {
  it60("creates the RPC as SECURITY INVOKER STABLE with EXECUTE for authenticated only", async () => {
    const res = await db.query(`
      select prosecdef, provolatile, proacl
      from pg_proc where proname = 'rental_summary_financial_aggregates_v1';
    `);
    expect(res.rows).toHaveLength(1);
    const row = res.rows[0];
    expect(row.prosecdef).toBe(false); // SECURITY INVOKER, never definer
    expect(row.provolatile).toBe("s"); // STABLE
    const acl = row.proacl ?? "";
    expect(String(acl)).toContain("authenticated=X/");
    expect(String(acl)).not.toContain("anon=X");
    expect(String(acl)).not.toContain("public=X");
  });
});

// ---------------------------------------------------------------------------
// Snapshot verification
// ---------------------------------------------------------------------------

describe("frozen snapshot", () => {
  it60("fetches exactly the inserted rows for owner A (count + IDs), no owner B rows", () => {
    expect(snapshotEvents).toHaveLength(insertedIds.length);
    expect(snapshotEvents.map((e) => e.id).sort()).toEqual(insertedIds);
    expect(snapshotEvents.every((e) => e.owner_id === OWNER_A)).toBe(true);
    // Amounts and dates arrive as the production shape (text), so the
    // oracle reads them exactly as the Supabase client would deliver them.
    expect(typeof snapshotEvents[0].amount).toBe("string");
    expect(typeof snapshotEvents[0].event_date).toBe("string");
  });

  it60("validates the aggregate contract and its provenance invariant", () => {
    expect(validateFinancialAggregates(aggregate)).toBe(aggregate);
    const grouped = aggregate.propertyGroups.reduce((sum, g) => sum + g.eventCount, 0);
    expect(aggregate.totalEventCount).toBe(
      grouped + aggregate.diagnostics.ineligibleEventCount
        + aggregate.diagnostics.setupEchoEventCount
        + aggregate.diagnostics.excludedAcquisitionEventCount,
    );
    expect(aggregate.totalEventCount).toBe(insertedIds.length);
  });
});

// ---------------------------------------------------------------------------
// Parity: chart
// ---------------------------------------------------------------------------

describe("parity — chart", () => {
  it60("matches the oracle exactly for every period type and every available year", () => {
    const periods = [{ type: "oneMonth" }, { type: "sixMonths" }, { type: "ytd" }, { type: "allTime" }];
    const years = buildRentalFinancialPerformance(snapshotEvents, { today: REFERENCE_DATE, period: { type: "allTime" } }).availableYears;
    for (const year of years) periods.push({ type: "year", year });
    periods.push({ type: "year", year: 2020 }); // a year with no data
    periods.push({ type: "year", year: 2028 }); // the MAX_SAFE rounding year
    periods.push({ type: "year", year: 2029 }); // the small rounding year
    for (const period of periods) {
      const fromAggregate = buildFinancialPerformanceFromAggregates(aggregate, { period });
      const fromOracle = buildRentalFinancialPerformance(snapshotEvents, { today: REFERENCE_DATE, period });
      assertNoDiffs(collectDiffs(fromOracle, fromAggregate, ""), `chart ${JSON.stringify(period)}`);
    }
  });
});

// ---------------------------------------------------------------------------
// Parity: property model
// ---------------------------------------------------------------------------

describe("parity — property model", () => {
  it60("matches the oracle exactly: every row, identity, order, category, period, diagnostic, and pre-2014", () => {
    const units = buildUnits();
    const setups = buildSetups();
    const fromAggregate = buildPropertyPerformanceFromAggregates(aggregate, { units, propertyFinancialSetups: setups, today: REFERENCE_DATE });
    const fromOracle = buildRentalPropertyPerformance({ units, financialEvents: snapshotEvents, propertyFinancialSetups: setups, today: REFERENCE_DATE });
    assertNoDiffs(collectDiffs(fromOracle, fromAggregate, ""), "property model");
  });
});

// ---------------------------------------------------------------------------
// Parity: dashboard
// ---------------------------------------------------------------------------

describe("parity — dashboard", () => {
  it60("matches the oracle-built dashboard on every field except the event payload itself", () => {
    const units = buildUnits();
    const setups = buildSetups();
    const ops = buildOperationalInputs();
    const legacy = buildRentalDashboardSummary(
      { ...ops, units, propertyFinancialSetups: setups, financialEvents: snapshotEvents },
      null, REFERENCE_DATE,
    );
    const fromAggregate = buildRentalDashboardSummary(
      { ...ops, units, propertyFinancialSetups: setups, financialEvents: [], financialAggregate: aggregate },
      null, REFERENCE_DATE,
    );
    expect(fromAggregate.financialEvents).toEqual([]);
    expect(fromAggregate.financialAggregate).toBe(aggregate);
    const legacyCopy = { ...legacy };
    const aggregateCopy = { ...fromAggregate };
    delete legacyCopy.financialEvents;
    delete aggregateCopy.financialEvents;
    delete aggregateCopy.financialAggregate;
    assertNoDiffs(collectDiffs(legacyCopy, aggregateCopy, ""), "dashboard");
  });

  it60("renders propertyPerformance null (not zeros) on a date mismatch", () => {
    const units = buildUnits();
    const setups = buildSetups();
    const ops = buildOperationalInputs();
    const summary = buildRentalDashboardSummary(
      { ...ops, units, propertyFinancialSetups: setups, financialEvents: [], financialAggregate: aggregate },
      null, "2026-12-03",
    );
    expect(summary.propertyPerformance).toBeNull();
    expect(summary.financialEvents).toEqual([]);
  });

  it60("throws on a corrupt aggregate instead of rendering zeros", () => {
    const units = buildUnits();
    const setups = buildSetups();
    const ops = buildOperationalInputs();
    const corrupt = JSON.parse(JSON.stringify(aggregate));
    corrupt.totalEventCount += 1;
    expect(() =>
      buildRentalDashboardSummary(
        { ...ops, units, propertyFinancialSetups: setups, financialEvents: [], financialAggregate: corrupt },
        null, REFERENCE_DATE,
      ),
    ).toThrow(AggregateValidationError);
  });
});

// ---------------------------------------------------------------------------
// Independent expectations (curated fixture, no generated rows)
// ---------------------------------------------------------------------------

describe("independent expectations — curated fixture", () => {
  let curatedDb;
  let curatedAggregate;
  let curatedSnapshot;

  beforeAll(async () => {
    curatedDb = await setupSmallDb(curatedRows(), loadMigrationSql(THIS_MIGRATION));
    curatedAggregate = await callRpc(curatedDb, OWNER_A, OWNER_A, REFERENCE_DATE);
    const snap = await asUser(curatedDb, OWNER_A, SNAPSHOT_SQL);
    curatedSnapshot = snap.rows;
  }, 60000);

  afterAll(async () => {
    if (curatedDb) await curatedDb.close();
  });

  it60("hand-computed chart months: the rounding rows convert exactly (float8 == JS toCents)", () => {
    const byMonth = new Map(curatedAggregate.portfolioMonths.map((m) => [m.monthKey, m]));
    const expected = [
      ["2029-01", 100, 0], // 1.005 income -> 100 (numeric would give 101)
      ["2029-02", 101, 0], // 1.015 income -> 101 (numeric would give 102)
      ["2029-03", 0, 100], // -1.005 expense -> 100 (abs)
      ["2029-04", 1, 0], // 0.005 income -> 1 (PG round() half-even would give 0)
      ["2029-05", 0, 268], // 2.675 expense -> 268
      ["2028-06", 9007199254740991, 0], // MAX_SAFE boundary, exactly representable
    ];
    for (const [month, collected, expenses] of expected) {
      expect(byMonth.get(month)).toEqual({ monthKey: month, collectedCents: collected, expensesCents: expenses, eligibleEventCount: 1 });
    }
    // The same values from the JS oracle, on the same snapshot.
    for (const [month, collected, expenses] of expected) {
      const year = Number(month.slice(0, 4));
      const oracleMonth = buildRentalFinancialPerformance(curatedSnapshot, { today: REFERENCE_DATE, period: { type: "year", year } })
        .series.find((point) => point.key === month);
      expect(oracleMonth).toEqual({ key: month, collectedCents: collected, expensesCents: expenses, netCents: collected - expenses });
    }
  });

  it60("hand-computed property group: windows, pre-2014, future, capital, and the zero category", () => {
    const units = buildUnits();
    const setups = buildSetups();
    const property = buildPropertyPerformanceFromAggregates(curatedAggregate, { units, propertyFinancialSetups: setups, today: REFERENCE_DATE });
    const house = property.properties.find((row) => row.propertyId === "curated-mtd-house");
    expect(house.eventCount).toBe(10); // 9 rows + the capital asset_purchase; echo + excluded do NOT count
    expect(house.monthToDate).toEqual({ incomeCents: 45000, operatingExpensesCents: 5000, profitCents: 40000, propertyTaxCents: 0, capitalImprovementsCents: 0 });
    expect(house.yearToDate).toEqual({ incomeCents: 65000, operatingExpensesCents: 7500, profitCents: 57500, propertyTaxCents: 2500, capitalImprovementsCents: 0 });
    expect(house.allTime).toEqual({ incomeCents: 65000, operatingExpensesCents: 7500, profitCents: 57500, propertyTaxCents: 2500, capitalImprovementsCents: 195000 });
    // The 2013 income is pre-2014: counted in eventCount, never in allTime.
    expect(house.allTime.incomeCents).toBe(65000);
    // The 2027 income is future: counted in eventCount, zero cents.
    expect(house.eventCount).toBe(10);
    expect(house.expenseCategories.monthToDate).toEqual([
      { category: "repairs_maintenance", label: "Repairs Maintenance", cents: 5000 },
      { category: "utilities", label: "Utilities", cents: 0 }, // zero-valued, present because count > 0
    ]);
    expect(house.expenseCategories.yearToDate).toEqual([
      { category: "repairs_maintenance", label: "Repairs Maintenance", cents: 5000 },
      { category: "property_tax", label: "Property Tax", cents: 2500 },
      { category: "utilities", label: "Utilities", cents: 0 },
    ]);
    expect(house.capitalCategories.allTime).toEqual([
      { category: "capital_improvement", label: "Capital Improvement", cents: 195000 },
    ]);
    // Investment = setup cash (down + closing) + capital improvements.
    // The $100,000 echo row is NOT in it (its figures live on the setup row).
    expect(house.setupCashCents).toBe(2150000);
    expect(house.investmentCents).toBe(2150000 + 195000);
    expect(house.hasSetup).toBe(true);
  });

  it60("hand-computed category parity (FR1 P1.2): empty + literal uncategorized merge, same-label tie order is deterministic, tax echo sums", () => {
    const units = buildUnits();
    const setups = buildSetups();
    const fromAggregate = buildPropertyPerformanceFromAggregates(curatedAggregate, { units, propertyFinancialSetups: setups, today: REFERENCE_DATE });
    const fromOracle = buildRentalPropertyPerformance({ units, financialEvents: curatedSnapshot, propertyFinancialSetups: setups, today: REFERENCE_DATE });
    const house = fromAggregate.properties.find((row) => row.propertyId === "curated-category-house");
    const oracleHouse = fromOracle.properties.find((row) => row.propertyId === "curated-category-house");
    // Six eligible expenses, all 2026-11: outside monthToDate, inside
    // yearToDate and allTime. Tax $75 + $25 = $100; total expenses $250.
    expect(house.eventCount).toBe(6);
    expect(house.monthToDate).toEqual({ incomeCents: 0, operatingExpensesCents: 0, profitCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 });
    expect(house.yearToDate).toEqual({ incomeCents: 0, operatingExpensesCents: 25000, profitCents: -25000, propertyTaxCents: 10000, capitalImprovementsCents: 0 });
    expect(house.allTime).toEqual(house.yearToDate);
    expect(house.expenseCategories.monthToDate).toEqual([]);
    // Order (the FR2 decision): cents desc, display label asc, then
    // firstSeen asc — the id of the first event in exact legacy order.
    // The two $50 repairs share a label, so firstSeen breaks the tie:
    // cur-cat-01 ("repairs__maintenance") was first seen, so it sorts
    // first. "Uncategorized" sorts after "Repairs Maintenance" on the
    // label. The empty category and the literal "uncategorized" merge
    // into ONE $50 bucket. The reversed house below proves the order
    // follows the first event, not the raw category: there the ids are
    // reversed and so is the order.
    const expectedCategories = [
      { category: "property_tax", label: "Property Tax", cents: 10000 },
      { category: "repairs__maintenance", label: "Repairs Maintenance", cents: 5000 },
      { category: "repairs_maintenance", label: "Repairs Maintenance", cents: 5000 },
      { category: "uncategorized", label: "Uncategorized", cents: 5000 },
    ];
    expect(house.expenseCategories.yearToDate).toEqual(expectedCategories);
    expect(house.expenseCategories.allTime).toEqual(expectedCategories);
    // No empty-string bucket survives: the "" row merged into "uncategorized".
    expect(house.expenseCategories.yearToDate.some((entry) => entry.category === "")).toBe(false);
    // The oracle agrees exactly on this house — including the tie order.
    // (The fixture's ids put "repairs__maintenance" first in the snapshot,
    // so the oracle's first-seen order is the order the adapter's
    // firstSeen provenance reproduces; the adapter's unit tests prove its
    // output is independent of input array order.)
    expect(oracleHouse.expenseCategories.yearToDate).toEqual(expectedCategories);
    expect(oracleHouse.expenseCategories.allTime).toEqual(expectedCategories);
    expect(oracleHouse.yearToDate).toEqual(house.yearToDate);
  });

  it60("hand-computed reversed category parity (FR2 P1.2): the same tie, reversed ids, reversed order — firstSeen, not raw category", () => {
    const units = buildUnits();
    const setups = buildSetups();
    const fromAggregate = buildPropertyPerformanceFromAggregates(curatedAggregate, { units, propertyFinancialSetups: setups, today: REFERENCE_DATE });
    const fromOracle = buildRentalPropertyPerformance({ units, financialEvents: curatedSnapshot, propertyFinancialSetups: setups, today: REFERENCE_DATE });
    const house = fromAggregate.properties.find((row) => row.propertyId === "curated-category-rev-house");
    const oracleHouse = fromOracle.properties.find((row) => row.propertyId === "curated-category-rev-house");
    expect(house.eventCount).toBe(2);
    expect(house.yearToDate).toEqual({ incomeCents: 0, operatingExpensesCents: 10000, profitCents: -10000, propertyTaxCents: 0, capitalImprovementsCents: 0 });
    expect(house.allTime).toEqual(house.yearToDate);
    // rev-01 ("repairs_maintenance") was the first event, so it sorts
    // first — the REVERSE of the curated-category-house order and the
    // reverse of the raw-category order ("repairs__maintenance" <
    // "repairs_maintenance"). A raw tie-break would order this house
    // identically to the other one; firstSeen orders it by its own
    // first event, which is exactly the oracle's first-seen order.
    const expectedCategories = [
      { category: "repairs_maintenance", label: "Repairs Maintenance", cents: 5000 },
      { category: "repairs__maintenance", label: "Repairs Maintenance", cents: 5000 },
    ];
    expect(house.expenseCategories.yearToDate).toEqual(expectedCategories);
    expect(house.expenseCategories.allTime).toEqual(expectedCategories);
    expect(oracleHouse.expenseCategories.yearToDate).toEqual(expectedCategories);
    expect(oracleHouse.expenseCategories.allTime).toEqual(expectedCategories);
    expect(oracleHouse.yearToDate).toEqual(house.yearToDate);
  });

  it60("hand-computed alias category parity (FR2 P1.2): an alias merge orders by the minimum firstSeen across raw groups", () => {
    const units = buildUnits();
    const setups = buildSetups();
    const fromAggregate = buildPropertyPerformanceFromAggregates(curatedAggregate, { units, propertyFinancialSetups: setups, today: REFERENCE_DATE });
    const fromOracle = buildRentalPropertyPerformance({ units, financialEvents: curatedSnapshot, propertyFinancialSetups: setups, today: REFERENCE_DATE });
    const house = fromAggregate.properties.find((row) => row.propertyId === "1900-w-decker");
    const oracleHouse = fromOracle.properties.find((row) => row.propertyId === "1900-w-decker");
    // The small DB has no generated rows, so the merged 1900-w-decker
    // house holds exactly the two alias rows: alias-01
    // ("repairs_maintenance", canonical slug) and alias-02
    // ("repairs__maintenance", alias slug), both $50, 2026-11-10.
    expect(house.eventCount).toBe(2);
    expect(house.yearToDate).toEqual({ incomeCents: 0, operatingExpensesCents: 10000, profitCents: -10000, propertyTaxCents: 0, capitalImprovementsCents: 0 });
    expect(house.allTime).toEqual(house.yearToDate);
    // alias-01 was first seen, so "repairs_maintenance" sorts first —
    // again the reverse of the raw-category order. The merged firstSeen
    // is the minimum across the two raw groups (alias-01 < alias-02).
    const expectedCategories = [
      { category: "repairs_maintenance", label: "Repairs Maintenance", cents: 5000 },
      { category: "repairs__maintenance", label: "Repairs Maintenance", cents: 5000 },
    ];
    expect(house.expenseCategories.yearToDate).toEqual(expectedCategories);
    expect(house.expenseCategories.allTime).toEqual(expectedCategories);
    expect(oracleHouse.expenseCategories.yearToDate).toEqual(expectedCategories);
    expect(oracleHouse.expenseCategories.allTime).toEqual(expectedCategories);
    expect(oracleHouse.yearToDate).toEqual(house.yearToDate);
  });

  it60("hand-computed diagnostics: echo, excluded acquisition, and the duplicate retirement", () => {
    expect(curatedAggregate.diagnostics).toEqual({
      ineligibleEventCount: 5, // inactive dup + refund (NOI false) + deposit + loan + non-operating tax
      setupEchoEventCount: 1, // cur-10
      excludedAcquisitionEventCount: 1, // cur-11
      excludedAcquisitionCents: 5000000, // cur-11 $50,000
    });
    expect(curatedAggregate.totalEventCount).toBe(curatedSnapshot.length);
    // The duplicate pair: only the active row counts anywhere.
    const dup = buildPropertyPerformanceFromAggregates(curatedAggregate, {
      units: buildUnits(), propertyFinancialSetups: buildSetups(), today: REFERENCE_DATE,
    }).properties.find((row) => row.propertyId === "curated-dup-house");
    expect(dup.eventCount).toBe(1);
    expect(dup.allTime.incomeCents).toBe(10000);
    // The future rounding house: 6 events counted, zero period cents.
    const roundHouse = buildPropertyPerformanceFromAggregates(curatedAggregate, {
      units: buildUnits(), propertyFinancialSetups: buildSetups(), today: REFERENCE_DATE,
    }).properties.find((row) => row.propertyId === "curated-round-house");
    expect(roundHouse.eventCount).toBe(6);
    expect(roundHouse.allTime).toEqual({ incomeCents: 0, operatingExpensesCents: 0, profitCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 });
    // The no-events unit still gets a $0 row, marked setup-incomplete.
    const noEvents = buildPropertyPerformanceFromAggregates(curatedAggregate, {
      units: buildUnits(), propertyFinancialSetups: buildSetups(), today: REFERENCE_DATE,
    }).properties.find((row) => row.propertyId === "999-no-events");
    expect(noEvents.eventCount).toBe(0);
    expect(noEvents.setupIncomplete).toBe(true);
    expect(noEvents.investmentCents).toBe(0);
  });

  it60("hand-computed pre-2014: the 2013 income is a diagnostic only", () => {
    expect(curatedAggregate.pre2014).toEqual({
      eventCount: 1, incomeCents: 100000, operatingExpensesCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0,
    });
  });
});

// ---------------------------------------------------------------------------
// FR3 P1.1 — firstSeen is insertion-order independent: the SQL aggregate
// must return the identical result when the same rows are inserted in the
// opposite (heap) order, and the oracle on the id-ordered snapshot must
// agree with the aggregate on the tie houses in both directions. The live
// legacy read is now id-ordered (fetchAllOwnerFinancialEvents with
// { order: "id" }), so the live oracle sees the same order this snapshot
// proves — min(id) provenance, not heap order.
// ---------------------------------------------------------------------------

describe("firstSeen insertion-order independence (FR3 P1.1)", () => {
  it60("the same rows inserted in reverse order produce the identical aggregate", async () => {
    const rows = curatedRows();
    const forwardDb = await setupSmallDb(rows, loadMigrationSql(THIS_MIGRATION));
    const reversedDb = await setupSmallDb([...rows].reverse(), loadMigrationSql(THIS_MIGRATION));
    try {
      const forward = await callRpc(forwardDb, OWNER_A, OWNER_A, REFERENCE_DATE);
      const reversed = await callRpc(reversedDb, OWNER_A, OWNER_A, REFERENCE_DATE);
      // The WHOLE aggregate — not just the category order — is identical:
      // min(id) provenance, counts, cents, diagnostics, and pre-2014 do
      // not depend on the physical order the rows were inserted in.
      expect(reversed).toEqual(forward);
      // And the oracle, run on the id-ordered snapshot of the reversed DB,
      // agrees with the aggregate on the tie houses in both directions.
      const snap = await asUser(reversedDb, OWNER_A, SNAPSHOT_SQL);
      expect(snap.rows.map((row) => row.id)).toEqual([...snap.rows.map((row) => row.id)].sort());
      const fromAggregate = buildPropertyPerformanceFromAggregates(reversed, { units: buildUnits(), propertyFinancialSetups: buildSetups(), today: REFERENCE_DATE });
      const fromOracle = buildRentalPropertyPerformance({ units: buildUnits(), financialEvents: snap.rows, propertyFinancialSetups: buildSetups(), today: REFERENCE_DATE });
      for (const propertyId of ["curated-category-house", "curated-category-rev-house"]) {
        const a = fromAggregate.properties.find((row) => row.propertyId === propertyId);
        const o = fromOracle.properties.find((row) => row.propertyId === propertyId);
        expect(a.expenseCategories.yearToDate).toEqual(o.expenseCategories.yearToDate);
        expect(a.expenseCategories.allTime).toEqual(o.expenseCategories.allTime);
      }
    } finally {
      await forwardDb.close();
      await reversedDb.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Rounding proof (direct SQL vs JS)
// ---------------------------------------------------------------------------

describe("rounding proof", () => {
  it60("float8 half-up == JS toCents on the adversarial set; numeric and PG round() diverge where documented", async () => {
    const amounts = ["1.005", "1.015", "-1.005", "0.005", "0.025", "0.045", "2.675", "90071992547409.91", "123456789.12", "0"];
    const res = await db.query(`
      select x,
        (floor(v) + case when v - floor(v) >= 0.5 then 1 else 0 end)::bigint as half_up,
        round(abs(x::float8) * 100)::bigint as pg_round,
        round(abs(x::numeric) * 100)::bigint as numeric_round
      from (select x, abs(x::float8) * 100 as v from (values ${amounts.map((a) => `('${a}'::numeric)`).join(",")}) as t(x)) s;
    `);
    for (const row of res.rows) {
      const js = toCents(row.x);
      expect(Number(row.half_up)).toBe(js);
    }
    // Documented divergences (why the SQL uses neither spelling):
    const byAmount = new Map(res.rows.map((r) => [r.x, r]));
    expect(Number(byAmount.get("1.005").numeric_round)).toBe(101); // numeric rounds half away from zero
    expect(Number(byAmount.get("0.005").pg_round)).toBe(0); // PG round() is half-to-even
    expect(Number(byAmount.get("0.025").pg_round)).toBe(2);
  });

  it60("numeric == float8 on the whole 2-decimal domain (the permitted production domain)", async () => {
    // Every 2-decimal amount from $0.00 to $999.99: the double product never
    // lands on a .5 tie, so numeric and float8 agree everywhere here.
    const res = await db.query(`
      select count(*)::int as mismatches
      from generate_series(0, 99999) as k
      where round(abs((k / 100.0)::float8) * 100)::bigint
        <> round(abs((k / 100.0)::numeric) * 100)::bigint;
    `);
    expect(res.rows[0].mismatches).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

describe("authorization", () => {
  it60("owner and co-owner pass; staff, stranger, anon, revoked, and cross-owner fail closed", async () => {
    await expect(callRpc(db, OWNER_A, OWNER_A, REFERENCE_DATE)).resolves.toBeDefined();
    await expect(callRpc(db, COOWNER_C, OWNER_A, REFERENCE_DATE)).resolves.toBeDefined();
    // The guard raises with errcode insufficient_privilege and the message
    // "caller is not authorized for this owner." — fail closed, never an
    // empty success.
    await expect(callRpc(db, MANAGER_D, OWNER_A, REFERENCE_DATE)).rejects.toThrow(/not authorized/);
    await expect(callRpc(db, READONLY_E, OWNER_A, REFERENCE_DATE)).rejects.toThrow(/not authorized/);
    await expect(callRpc(db, STRANGER_S, OWNER_A, REFERENCE_DATE)).rejects.toThrow(/not authorized/);
    await expect(callRpc(db, REVOKED_R, OWNER_A, REFERENCE_DATE)).rejects.toThrow(/not authorized/);
    await expect(callRpc(db, OWNER_B, OWNER_A, REFERENCE_DATE)).rejects.toThrow(/not authorized/);
    // anon holds no EXECUTE on the function at all (the migration revokes
    // it from public/anon), so the call fails at the privilege check before
    // the gate even runs — still fail closed, never an empty success.
    await expect(asAnon(db, `select rental_summary_financial_aggregates_v1('${OWNER_A}', '${REFERENCE_DATE}'::date) as v;`)).rejects.toThrow(/permission denied for function|not authorized/);
  });

  it60("null, empty, and malformed arguments fail closed with an error, never an empty success", async () => {
    await expect(asUser(db, OWNER_A, `select rental_summary_financial_aggregates_v1(null, '${REFERENCE_DATE}'::date) as v;`)).rejects.toThrow();
    await expect(asUser(db, OWNER_A, `select rental_summary_financial_aggregates_v1('', '${REFERENCE_DATE}'::date) as v;`)).rejects.toThrow();
    await expect(asUser(db, OWNER_A, `select rental_summary_financial_aggregates_v1('${OWNER_A}', null) as v;`)).rejects.toThrow();
    await expect(asUser(db, OWNER_A, `select rental_summary_financial_aggregates_v1('${OWNER_A}', 'not-a-date'::date) as v;`)).rejects.toThrow();
  });

  it60("an owner sees only their own rows (owner B's events never leak into owner A's aggregate)", async () => {
    const bAggregate = await callRpc(db, OWNER_B, OWNER_B, REFERENCE_DATE);
    expect(bAggregate.totalEventCount).toBe(2);
    expect(aggregate.totalEventCount).toBe(insertedIds.length);
    const bMonths = new Map(bAggregate.portfolioMonths.map((m) => [m.monthKey, m]));
    expect(bMonths.get("2026-11")).toEqual({ monthKey: "2026-11", collectedCents: 150000, expensesCents: 10000, eligibleEventCount: 2 });
  });
});

// ---------------------------------------------------------------------------
// Empty owner, determinism, snapshot consistency
// ---------------------------------------------------------------------------

describe("empty owner and snapshot consistency", () => {
  it60("an empty owner gets a zeroed aggregate; the adapter builds empty models from it", async () => {
    const empty = await callRpc(db, OWNER_EMPTY, OWNER_EMPTY, REFERENCE_DATE);
    expect(empty).toEqual({
      schemaVersion: 1,
      referenceDate: REFERENCE_DATE,
      totalEventCount: 0,
      portfolioMonths: [],
      propertyGroups: [],
      pre2014: { eventCount: 0, incomeCents: 0, operatingExpensesCents: 0, propertyTaxCents: 0, capitalImprovementsCents: 0 },
      diagnostics: { ineligibleEventCount: 0, setupEchoEventCount: 0, excludedAcquisitionEventCount: 0, excludedAcquisitionCents: 0 },
    });
    const chart = buildFinancialPerformanceFromAggregates(empty, { period: { type: "sixMonths" } });
    expect(chart.totals).toEqual({ collectedCents: 0, expensesCents: 0, netCents: 0 });
    const property = buildPropertyPerformanceFromAggregates(empty, { units: buildUnits(), propertyFinancialSetups: buildSetups(), today: REFERENCE_DATE });
    // One row per DISTINCT canonical slug (the duplicate alias unit shares
    // the 1900-w-decker house), not one row per unit.
    const distinctCanonical = new Set(buildUnits().map((u) => canonicalPropertySlug(u.property_id)));
    expect(property.properties).toHaveLength(distinctCanonical.size);
    expect(property.properties.every((row) => row.eventCount === 0)).toBe(true);
  });

  it60("two calls without a mutation return identical JSON (deterministic)", async () => {
    const first = await callRpc(db, OWNER_A, OWNER_A, REFERENCE_DATE);
    const second = await callRpc(db, OWNER_A, OWNER_A, REFERENCE_DATE);
    expect(first).toEqual(second);
  });

  it60("a mutation between calls moves exactly the delta (single-statement snapshot)", async () => {
    const before = await callRpc(db, OWNER_B, OWNER_B, REFERENCE_DATE);
    // Superuser insert/delete (the stub has no INSERT policy — the RPC
    // only needs SELECT; the test is about the RPC's snapshot, not RLS
    // insert permissions).
    await db.exec(`
      insert into financial_events (id, owner_id, property_id, event_date, description, amount, transaction_kind, normalized_category, affects_noi, capitalized, source_system, source_record_id, status, is_deleted, business_scope)
      values ('b-03', '${OWNER_B}', '1218-wagner', '2026-12-01', 'mutation probe', 250.00, 'income', 'rent', false, false, 'rentec', 'src-b-03', 'active', false, 'business');
    `);
    const after = await callRpc(db, OWNER_B, OWNER_B, REFERENCE_DATE);
    expect(after.totalEventCount).toBe(before.totalEventCount + 1);
    const beforeDec = before.portfolioMonths.find((m) => m.monthKey === "2026-12");
    const afterDec = after.portfolioMonths.find((m) => m.monthKey === "2026-12");
    expect(afterDec.collectedCents).toBe((beforeDec?.collectedCents ?? 0) + 25000);
    expect(afterDec.eligibleEventCount).toBe((beforeDec?.eligibleEventCount ?? 0) + 1);
    // Clean up so later tests see the original owner-B fixture.
    await db.exec(`delete from financial_events where id = 'b-03';`);
    const restored = await callRpc(db, OWNER_B, OWNER_B, REFERENCE_DATE);
    expect(restored).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// Safe-integer guard: the SQL refuses to serialize a value past
// MAX_SAFE_INTEGER (FR1 P1.1) — the RPC itself throws, so no unsafe value
// can ever reach the adapter or a client.
// ---------------------------------------------------------------------------

describe("safe-integer overflow", () => {
  it60("the RPC refuses a single amount one cent past MAX_SAFE_INTEGER", async () => {
    const unsafeDb = await setupSmallDb(
      [eventRow({ id: "ovf-01", ownerId: OWNER_A, propertyId: "curated-round-house", date: "2028-06-10", amount: "90071992547409.92", kind: "income", category: "rent", source: "rentec" })],
      loadMigrationSql(THIS_MIGRATION),
    );
    try {
      // 90071992547409.92 -> 9007199254740992 cents (2^53, one past the
      // safe bound): the SQL guard raises instead of returning it.
      await expect(callRpc(unsafeDb, OWNER_A, OWNER_A, REFERENCE_DATE)).rejects.toThrow(/safe-integer bound/);
    } finally {
      await unsafeDb.close();
    }
  });

  it60("the RPC refuses two exactly-safe amounts whose sum passes MAX_SAFE_INTEGER", async () => {
    const unsafeDb = await setupSmallDb(
      [
        eventRow({ id: "ovf-02", ownerId: OWNER_A, propertyId: "curated-round-house", date: "2028-06-10", amount: "90071992547409.91", kind: "income", category: "rent", source: "rentec" }),
        eventRow({ id: "ovf-03", ownerId: OWNER_A, propertyId: "curated-round-house", date: "2028-06-11", amount: "90071992547409.91", kind: "income", category: "rent", source: "rentec" }),
      ],
      loadMigrationSql(THIS_MIGRATION),
    );
    try {
      // Each amount is exactly MAX_SAFE cents; their month sum is twice
      // that, so the guard must fire on the sum, not just on single values.
      await expect(callRpc(unsafeDb, OWNER_A, OWNER_A, REFERENCE_DATE)).rejects.toThrow(/safe-integer bound/);
    } finally {
      await unsafeDb.close();
    }
  });

  it60("the RPC accepts a single amount at exactly MAX_SAFE_INTEGER", async () => {
    const safeDb = await setupSmallDb(
      [eventRow({ id: "ovf-04", ownerId: OWNER_A, propertyId: "curated-round-house", date: "2028-06-10", amount: "90071992547409.91", kind: "income", category: "rent", source: "rentec" })],
      loadMigrationSql(THIS_MIGRATION),
    );
    try {
      const safe = await callRpc(safeDb, OWNER_A, OWNER_A, REFERENCE_DATE);
      expect(safe.portfolioMonths[0].collectedCents).toBe(9007199254740991);
      expect(() => validateFinancialAggregates(safe)).not.toThrow();
    } finally {
      await safeDb.close();
    }
  });
});

// ---------------------------------------------------------------------------
// SQL gates: IS NOT TRUE on the nullable echo predicates (FR1)
// ---------------------------------------------------------------------------

describe("sql gates — IS NOT TRUE", () => {
  it60("the migration text uses IS NOT TRUE (never NOT) on both nullable echo predicates and the authorization gate", () => {
    const sql = loadMigrationSql(THIS_MIGRATION);
    const matches = sql.match(/\) is not true/g) ?? [];
    expect(matches.length).toBe(3); // prop_capital + is_excluded_acq + the has_workspace_access authorization gate (FR2 P1.1)
    expect(sql).not.toContain("not (f.source_system = 'property_financial_setup'");
    expect(sql).not.toContain("if not public.has_workspace_access");
  });

  it60("the authorization gate fails closed when has_workspace_access returns NULL (FR2 P1.1)", async () => {
    const nullDb = await setupSmallDb([], loadMigrationSql(THIS_MIGRATION));
    try {
      // Replace the authority with a NULL-returning stub. CREATE OR
      // REPLACE preserves the existing ACL (authenticated-only EXECUTE),
      // so this proves the GATE fails closed on a NULL authority — not
      // the ACL, and not the role scope (co_owner-only, unchanged).
      await nullDb.exec(`
        create or replace function public.has_workspace_access(p_owner_id text)
        returns boolean language sql stable security definer
        set search_path = public set row_security = off as $$
          select null::boolean;
        $$;
      `);
      await expect(callRpc(nullDb, OWNER_A, OWNER_A, REFERENCE_DATE)).rejects.toThrow(/not authorized/);
    } finally {
      await nullDb.close();
    }
  });

  it60("control: the old IF NOT form would NOT fail closed on a NULL authority (proves the gate test catches the regression)", async () => {
    const oldFormSql = loadMigrationSql(THIS_MIGRATION).replace(
      "  if public.has_workspace_access(p_owner_id) is not true then",
      "  if not public.has_workspace_access(p_owner_id) then",
    );
    expect(oldFormSql).not.toBe(loadMigrationSql(THIS_MIGRATION));
    const controlDb = await setupSmallDb([], oldFormSql);
    try {
      await controlDb.exec(`
        create or replace function public.has_workspace_access(p_owner_id text)
        returns boolean language sql stable security definer
        set search_path = public set row_security = off as $$
          select null::boolean;
        $$;
      `);
      // IF NOT NULL is NULL, so the old gate never raises and the RPC
      // proceeds (the RLS policy hides the rows, so the aggregate is
      // empty — but it RETURNS, which is the leak the IS NOT TRUE gate closes).
      const aggregate = await callRpc(controlDb, OWNER_A, OWNER_A, REFERENCE_DATE);
      expect(aggregate.referenceDate).toBe(REFERENCE_DATE);
    } finally {
      await controlDb.close();
    }
  });

  it60("IS NOT TRUE maps a NULL predicate to a definite boolean where NOT leaves NULL", async () => {
    // The DDL makes normalized_category NOT NULL, so a NULL can never
    // arrive through the table today — this is the truth-table proof that
    // the gate is load-bearing if the constraint ever relaxes: with NOT
    // the flag would be NULL (and a downstream disposition would read it
    // as "not capital / not excluded"), with IS NOT TRUE it is false.
    const res = await db.query(`
      select
        (('property_financial_setup' = 'property_financial_setup'
          and null::text in ('real_estate_purchase', 'closing_costs')) is not true) as gate_false,
        (not ('property_financial_setup' = 'property_financial_setup'
          and null::text in ('real_estate_purchase', 'closing_costs'))) as not_form;
    `);
    expect(res.rows[0].gate_false).toBe(true);
    expect(res.rows[0].not_form).toBe(null);
  });
});

// ---------------------------------------------------------------------------
// Mutation-sensitivity: prove the suite catches real errors
// ---------------------------------------------------------------------------

describe("mutation-sensitivity", () => {
  it60("the differ catches a 1-cent corruption at the exact field path", () => {
    const corrupt = JSON.parse(JSON.stringify(aggregate));
    corrupt.portfolioMonths[0].collectedCents += 1;
    const diffs = collectDiffs(aggregate, corrupt, "");
    expect(diffs).toHaveLength(1);
    expect(diffs[0].path).toBe(`portfolioMonths[0].collectedCents`);
  });

  it60("a mutated SQL (affects_noi filter removed) FAILS parity", async () => {
    const mutatedSql = loadMigrationSql(THIS_MIGRATION).replace(
      "        and f.affects_noi is true\n        and f.capitalized is distinct from true",
      "        and f.capitalized is distinct from true",
    );
    expect(mutatedSql).not.toBe(loadMigrationSql(THIS_MIGRATION));
    const mutatedDb = await setupSmallDb(
      [
        eventRow({ id: "mut-01", ownerId: OWNER_A, propertyId: "605-dewitt", date: "2026-11-10", amount: "100.00", kind: "expense", category: "repairs_maintenance", source: "rentec", affectsNoi: true }),
        eventRow({ id: "mut-02", ownerId: OWNER_A, propertyId: "605-dewitt", date: "2026-11-10", amount: "50.00", kind: "expense", category: "repairs_maintenance", source: "rentec", affectsNoi: false }),
      ],
      mutatedSql,
    );
    try {
      const mutatedAggregate = await callRpc(mutatedDb, OWNER_A, OWNER_A, REFERENCE_DATE);
      const snap = await asUser(mutatedDb, OWNER_A, SNAPSHOT_SQL);
      const oracle = buildRentalPropertyPerformance({
        units: buildUnits(), financialEvents: snap.rows, propertyFinancialSetups: buildSetups(), today: REFERENCE_DATE,
      });
      const fromMutated = buildPropertyPerformanceFromAggregates(mutatedAggregate, {
        units: buildUnits(), propertyFinancialSetups: buildSetups(), today: REFERENCE_DATE,
      });
      const diffs = collectDiffs(oracle, fromMutated, "");
      expect(diffs.length).toBeGreaterThan(0);
      expect(diffs.some((d) => d.path.includes("operatingExpensesCents"))).toBe(true);
    } finally {
      await mutatedDb.close();
    }
  });

  it60("a mutated SQL (numeric rounding) FAILS parity on the 1.005 month", async () => {
    const mutatedSql = loadMigrationSql(THIS_MIGRATION).replace(
      "(floor(f.cents_x) + case when f.cents_x - floor(f.cents_x) >= 0.5 then 1 else 0 end)::bigint as cents",
      "round(abs(f.amount::numeric) * 100)::bigint as cents",
    );
    expect(mutatedSql).not.toBe(loadMigrationSql(THIS_MIGRATION));
    const mutatedDb = await setupSmallDb(
      [eventRow({ id: "mut-03", ownerId: OWNER_A, propertyId: "curated-round-house", date: "2028-01-10", amount: "1.005", kind: "income", category: "rent", source: "rentec" })],
      mutatedSql,
    );
    try {
      const mutatedAggregate = await callRpc(mutatedDb, OWNER_A, OWNER_A, REFERENCE_DATE);
      const snap = await asUser(mutatedDb, OWNER_A, SNAPSHOT_SQL);
      const oracle = buildRentalFinancialPerformance(snap.rows, { today: REFERENCE_DATE, period: { type: "year", year: 2028 } });
      const fromMutated = buildFinancialPerformanceFromAggregates(mutatedAggregate, { period: { type: "year", year: 2028 } });
      const diffs = collectDiffs(oracle, fromMutated, "");
      expect(diffs.length).toBeGreaterThan(0);
      expect(diffs[0].path).toContain("collectedCents");
      expect(diffs[0].expected).toBe(100); // JS toCents(1.005)
      expect(diffs[0].actual).toBe(101); // numeric round(1.005)
    } finally {
      await mutatedDb.close();
    }
  });
});
