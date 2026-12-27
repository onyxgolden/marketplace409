import { NextResponse } from "next/server";
import { isMissingTableError } from "@/lib/supabase/isMissingTableError";
import { splitWeekHours, weekStartFor } from "@/domains/timekeeper/timekeeper";

// Shared plumbing for FORGE Timekeeper routes (slice 1). Owner-scoped by
// RLS (has_workspace_access); every query also filters by
// effectiveOwnerId. No appKey gate yet (flagged, same as CRM/Cost/
// Publishing): auth + RLS is the gate. No anon surface at all.

export const UNIQUE_VIOLATION = "23505";
export const FK_VIOLATION = "23503";
export const CHECK_VIOLATION = "23514";

export const TK_TABLES = [
  "tk_jobs", "tk_crafts", "tk_workers", "tk_timesheets",
  "tk_time_entries", "tk_revisions", "tk_exports",
];

// Migration not applied yet -> plain-words 503, never a 500. PostgREST
// reports missing table/column as PGRST205/PGRST204, not Postgres
// 42P01/42703 (Dec 25 CRM/Cost lesson); both families count.
export function isMissing(error) {
  return isMissingTableError(error)
    || (Boolean(error) && (error.code === "42703" || error.code === "PGRST204"));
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

export async function loadTable(supabaseClient, ownerId, table) {
  const { data, error } = await supabaseClient
    .from(table)
    .select("*")
    .eq("owner_id", ownerId);
  if (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  return data || [];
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

// Recompute ST/OT/DT splits for one worker's whole workweek after a day
// is saved, so weekly-cap and 7th-day rules always see the full week.
// Entries on locked/approved sheets are recomputed too only when the
// caller just changed a draft day in the same week -- the split is a
// derived value; the revision trail covers locked-day corrections.
export async function recomputeWorkerWeek(supabaseClient, ownerId, job, workerId, anyDateInWeek) {
  const weekStart = weekStartFor(anyDateInWeek, job.workweek_start);
  const allEntries = await loadTable(supabaseClient, ownerId, "tk_time_entries");
  if (!allEntries) return { missing: true };
  const weekEntries = allEntries.filter(
    (entry) => entry.worker_id === workerId
      && weekStartFor(entry.work_date, job.workweek_start) === weekStart,
  );
  if (!weekEntries.length) return { ok: true };
  const { splits } = splitWeekHours(
    weekEntries.map((entry) => ({ ...entry, hours: Number(entry.hours) })),
    {
      ...job,
      daily_st_cap: Number(job.daily_st_cap),
      daily_dt_after: Number(job.daily_dt_after),
      weekly_st_cap: Number(job.weekly_st_cap),
    },
    weekStart,
  );
  for (const entry of weekEntries) {
    const split = splits.get(entry.id);
    if (split.st === entry.st_hundredths
      && split.ot === entry.ot_hundredths
      && split.dt === entry.dt_hundredths) continue;
    const { error } = await supabaseClient
      .from("tk_time_entries")
      .update({
        st_hundredths: split.st, ot_hundredths: split.ot, dt_hundredths: split.dt,
        updated_at: new Date().toISOString(),
      })
      .eq("owner_id", ownerId)
      .eq("id", entry.id);
    if (error) {
      if (isMissing(error)) return { missing: true };
      throw error;
    }
  }
  return { ok: true };
}
