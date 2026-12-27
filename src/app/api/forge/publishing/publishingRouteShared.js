import { NextResponse } from "next/server";
import { isMissingTableError } from "@/lib/supabase/isMissingTableError";

// Shared plumbing for FORGE Publishing routes (slice 1). Owner-scoped by
// RLS (has_workspace_access); every query also filters by
// effectiveOwnerId. No appKey gate yet (flagged, same as CRM/Cost):
// auth + RLS is the gate. No anon/public read path in slice 1.

export const UNIQUE_VIOLATION = "23505";
export const FK_VIOLATION = "23503";

// Migration not applied yet -> plain-words 503, never a 500. PostgREST
// reports missing table/column through its schema cache (PGRST205/
// PGRST204), not Postgres 42P01/42703 -- checking only the Postgres
// codes turned not-applied degradations into production 500s (Dec 25
// CRM/Cost). Both families count; real errors (42501 etc.) still 500.
export function isMissing(error) {
  return isMissingTableError(error)
    || (Boolean(error) && (error.code === "42703" || error.code === "PGRST204"));
}

export function notAppliedResponse() {
  return NextResponse.json(
    { error: "Publishing is not available yet — the database change for this feature has not been applied.", notApplied: true },
    { status: 503 },
  );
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

// Replace a post's tag/author assignments. Unknown/other-owner ids are
// refused before anything writes. Returns { ok } or { response }.
export async function syncAssignments(supabaseClient, ownerId, postId, kind, ids) {
  if (ids === undefined) return { ok: true };
  const linkTable = kind === "tag" ? "publishing_post_tags" : "publishing_post_authors";
  const targetTable = kind === "tag" ? "publishing_tags" : "publishing_authors";
  const keyField = kind === "tag" ? "tag_id" : "author_id";
  const label = kind === "tag" ? "tag" : "author";
  if (ids.length) {
    const knownRows = await loadTable(supabaseClient, ownerId, targetTable);
    if (!knownRows) return { response: notAppliedResponse() };
    const known = new Set(knownRows.map((row) => row.id));
    if (ids.some((id) => !known.has(id))) {
      return {
        response: NextResponse.json(
          { error: `One of those ${label}s was not found.` }, { status: 400 }),
      };
    }
  }
  const { error: deleteError } = await supabaseClient
    .from(linkTable)
    .delete()
    .eq("owner_id", ownerId)
    .eq("post_id", postId);
  if (deleteError) {
    if (isMissing(deleteError)) return { response: notAppliedResponse() };
    throw deleteError;
  }
  if (ids.length) {
    const now = new Date().toISOString();
    const rows = ids.map((id, index) => ({
      owner_id: ownerId,
      id: `publishing_link_${crypto.randomUUID()}`,
      post_id: postId,
      [keyField]: id,
      ...(kind === "author" ? { sort_order: index } : {}),
      created_at: now,
    }));
    const { error: insertError } = await supabaseClient.from(linkTable).insert(rows);
    if (insertError) {
      if (isMissing(insertError)) return { response: notAppliedResponse() };
      throw insertError;
    }
  }
  return { ok: true };
}
