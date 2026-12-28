import { NextResponse } from "next/server";
import { isMissingTableError } from "@/lib/supabase/isMissingTableError";

// Shared plumbing for FORGE Timekeeper routes. Owner-scoped by RLS
// (has_workspace_access); every query also filters by effectiveOwnerId.
// No appKey gate yet (flagged, same as CRM/Cost/Publishing): auth + RLS
// is the gate. No anon surface at all.
//
// Payroll integrity (#919 fix-forward): authenticated is SELECT-only
// on tk_* tables; every write goes through a security-definer RPC
// (20261228120000) that locks the workweek + sheet row, checks status
// in-transaction, recomputes ST/OT/DT in SQL, and rolls back whole on
// any failure. Reads are paginated with an exact-count completeness
// check, so a capped load can never silently omit workers/crafts.

export const UNIQUE_VIOLATION = "23505";
export const FK_VIOLATION = "23503";
export const CHECK_VIOLATION = "23514";

export const TK_TABLES = [
  "tk_jobs", "tk_crafts", "tk_workers", "tk_timesheets",
  "tk_time_entries", "tk_revisions", "tk_exports",
];

// PostgREST caps a response at its configured row limit; page well
// under it and verify against the exact count.
export const TK_PAGE_SIZE = 1000;

// Migration not applied yet -> plain-words 503, never a 500. PostgREST
// reports missing table/column/function as PGRST205/PGRST204/PGRST202,
// not Postgres 42P01/42703/42883 (Dec 25 CRM/Cost lesson); both
// families count. A missing RPC is NOT a reason to fall back to
// direct writes -- the unsafe path stays closed.
export function isMissing(error) {
  return isMissingTableError(error)
    || (Boolean(error) && [
      "42703", "PGRST204", "PGRST202", "42883",
    ].includes(error.code));
}

export function notAppliedResponse() {
  return NextResponse.json(
    { error: "Timekeeper is not available yet — the database change for this feature has not been applied.", notApplied: true },
    { status: 503 },
  );
}

export function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

export class IncompleteLoadError extends Error {
  constructor(table, expected, received) {
    super(
      `Timekeeper load of ${table} was incomplete: expected ${expected} row(s), received ${received}. Nothing was saved or exported from partial data.`,
    );
    this.name = "IncompleteLoadError";
    this.code = "TK_INCOMPLETE_LOAD";
    this.table = table;
  }
}

// Complete, deterministically ordered table read for one owner (plus
// optional equality filters). Pages by id with an exact count and
// verifies the collected rows match the count with no duplicates; a
// short or drifting load throws instead of returning partial payroll
// data. Returns null when the migration is not applied.
export async function loadTable(supabaseClient, ownerId, table, filters = {}) {
  const rows = [];
  const seen = new Set();
  let expected = null;
  for (let page = 0; ; page += 1) {
    let query = supabaseClient
      .from(table)
      .select("*", { count: "exact" })
      .eq("owner_id", ownerId);
    for (const [field, value] of Object.entries(filters)) {
      query = query.eq(field, value);
    }
    const { data, error, count } = await query
      .order("id", { ascending: true })
      .range(page * TK_PAGE_SIZE, (page + 1) * TK_PAGE_SIZE - 1);
    if (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    if (typeof count === "number") {
      if (expected === null) expected = count;
      else if (count !== expected) {
        throw new IncompleteLoadError(table, expected, rows.length);
      }
    }
    const batch = data || [];
    for (const row of batch) {
      if (seen.has(row.id)) {
        throw new IncompleteLoadError(table, expected ?? rows.length + 1, rows.length);
      }
      seen.add(row.id);
      rows.push(row);
    }
    if (expected !== null && rows.length >= expected) break;
    if (batch.length < TK_PAGE_SIZE) break;
    if (page > 10000) throw new IncompleteLoadError(table, expected ?? -1, rows.length);
  }
  if (expected !== null && rows.length !== expected) {
    throw new IncompleteLoadError(table, expected, rows.length);
  }
  return rows;
}

export async function loadRow(supabaseClient, ownerId, table, id) {
  const { data, error } = await supabaseClient
    .from(table)
    .select("*")
    .eq("owner_id", ownerId)
    .eq("id", id)
    .maybeSingle();
  if (error) {
    if (isMissing(error)) return { missing: true };
    throw error;
  }
  return { row: data || null };
}

const TK_RPC_ERRORS = [
  ["TK_CONFLICT: ", 409],
  ["TK_INVALID: ", 400],
  ["TK_NOT_FOUND: ", 404],
  ["TK_FORBIDDEN: ", 403],
];

// Call a Timekeeper write RPC. Returns { data } on success or
// { response } with a plain-words NextResponse: 503 when the fix
// migration is not applied, the RPC's TK_* message at its status,
// 409 for unique violations (caller wording), 400 for FK/check.
export async function callTkRpc(supabaseClient, name, params, options = {}) {
  const { data, error } = await supabaseClient.rpc(name, params);
  if (!error) return { data };
  if (isMissing(error)) return { response: notAppliedResponse() };
  const message = String(error.message || "");
  for (const [prefix, status] of TK_RPC_ERRORS) {
    const at = message.indexOf(prefix);
    if (at >= 0) {
      return {
        response: NextResponse.json(
          { error: message.slice(at + prefix.length) }, { status }),
      };
    }
  }
  if (error.code === UNIQUE_VIOLATION) {
    return {
      response: NextResponse.json(
        { error: options.duplicateMessage || "That already exists. Open the existing one instead." },
        { status: 409 }),
    };
  }
  if (error.code === FK_VIOLATION || error.code === CHECK_VIOLATION) {
    return {
      response: NextResponse.json(
        { error: options.invalidMessage || "That save does not fit this job's crew sheet rules. Nothing was saved." },
        { status: 400 }),
    };
  }
  throw error;
}
