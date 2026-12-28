import { NextResponse } from "next/server";
import { isMissingTableError } from "@/lib/supabase/isMissingTableError";

// Shared plumbing for FORGE Notifications routes (slice 1): not-applied
// handling and subscriber lookup. Owner-scoped by RLS
// (has_workspace_access); every query also filters by effectiveOwnerId
// so a co-owner acts on the shared workspace explicitly. No appKey gate
// yet (flagged, same as CRM slice 1): auth + RLS is the gate.

export const FK_VIOLATION = "23503";
export const UNIQUE_VIOLATION = "23505";
export const MISSING_TABLE = "42P01";
export const MISSING_COLUMN = "42703";

export function notAppliedResponse() {
  return NextResponse.json(
    { error: "Notifications are not available yet — the database change for this feature has not been applied.", notApplied: true },
    { status: 503 },
  );
}

// Migration not applied yet -> plain-words 503, never a 500. PostgREST
// reports missing table/column through its schema cache (PGRST205/
// PGRST204), not the Postgres 42P01/42703 codes -- checking only the
// Postgres codes reproduced the Dec 25 CRM/Cost 500 here (#899
// fix-forward; same shape as Timekeeper/Publishing). Both families
// count; real failures (permission, constraint, auth) still 500.
export function isMissing(error) {
  return isMissingTableError(error)
    || (Boolean(error) && (error.code === MISSING_COLUMN || error.code === "PGRST204"));
}

// Slice 2 email gate: sending stays off until Jason flips this after
// the migrations are applied. With it off, email rows queue honestly
// ("not turned on yet") and nothing is sent -- no production behavior
// change from merging this slice alone.
export function emailSendingEnabled(env = process.env) {
  return env.FORGE_NOTIFICATIONS_EMAIL_ENABLED === "true";
}

// The subscriber in this workspace, or null. Returns { subscriber } or
// { response } (503 not-applied) to return as-is; throws on real errors.
export async function findSubscriber(supabaseClient, ownerId, subscriberId) {
  const { data, error } = await supabaseClient
    .from("notification_subscribers")
    .select("*")
    .eq("owner_id", ownerId)
    .eq("id", subscriberId)
    .maybeSingle();
  if (error) {
    if (isMissing(error)) return { response: notAppliedResponse() };
    throw error;
  }
  return { subscriber: data || null };
}
