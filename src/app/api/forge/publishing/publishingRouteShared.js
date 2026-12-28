import { NextResponse } from "next/server";
import { isMissingTableError } from "@/lib/supabase/isMissingTableError";

// Shared plumbing for FORGE Publishing routes (slices 1-3). Owner-scoped
// by RLS (has_workspace_access); every query also filters by
// effectiveOwnerId. No appKey gate yet (flagged, same as CRM/Cost):
// auth + RLS is the gate. Public/member read paths are the slice 2/3
// RPCs, never these routes.
//
// Post create/edit (#909 fix-forward): one publishing_save_post RPC
// (20261228160000) validates the complete request -- columns plus
// every tag/author id -- and commits post + both link sets in a
// single transaction. There is no sequential insert/sync fallback:
// until that migration is applied the save routes answer the
// plain-words 503 instead of recreating the partial-write shape.
//
// Post list/editor open (#953 fix-forward): one publishing_list_posts
// RPC (20261228245000) returns each post row -- updated_at version
// included -- with its complete tag_ids/author_ids sets from a
// single SQL statement (one snapshot). The old Promise.all of three
// separate table SELECTs could assemble a fresh version with stale
// assignment ids when an assignment-only save landed between the
// reads, and the version guard then blessed overwriting the newer
// links. No separate-read fallback: until that migration is applied
// the list route answers the plain-words 503.

export const UNIQUE_VIOLATION = "23505";
export const FK_VIOLATION = "23503";
export const CHECK_VIOLATION = "23514";

// Migration not applied yet -> plain-words 503, never a 500. PostgREST
// reports missing table/column/function through its schema cache
// (PGRST205/PGRST204/PGRST202), not Postgres 42P01/42703/42883 --
// checking only the Postgres codes turned not-applied degradations
// into production 500s (Dec 25 CRM/Cost). Both families count; real
// errors (42501 etc.) still 500.
export function isMissing(error) {
  return isMissingTableError(error)
    || (Boolean(error) && [
      "42703", "PGRST204", "PGRST202", "42883",
    ].includes(error.code));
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

// Load the editor's post list as coherent snapshots (#953): one RPC,
// one SQL statement, so every post's fields, updated_at version, and
// both complete assignment sets come from the same instant. Returns
// { posts } or { response } (503 not-applied / 403 forbidden); real
// errors throw. A malformed (non-array) result fails loud rather
// than handing the editor a form it cannot trust.
export async function loadPostSnapshots(supabaseClient, ownerId) {
  const { data, error } = await supabaseClient.rpc(
    "publishing_list_posts", { p_owner_id: ownerId });
  if (!error) {
    if (!Array.isArray(data)) {
      throw new Error("publishing_list_posts returned a non-array result");
    }
    return { posts: data };
  }
  if (isMissing(error)) return { response: notAppliedResponse() };
  const message = String(error.message || "");
  const at = message.indexOf("PUB_FORBIDDEN: ");
  if (at >= 0) {
    return {
      response: NextResponse.json(
        { error: message.slice(at + "PUB_FORBIDDEN: ".length) },
        { status: 403 }),
    };
  }
  throw error;
}

const PUB_RPC_ERRORS = [
  ["PUB_CONFLICT: ", 409],
  ["PUB_INVALID: ", 400],
  ["PUB_NOT_FOUND: ", 404],
  ["PUB_FORBIDDEN: ", 403],
];

// Save a post/page and its tag/author assignments atomically.
// tagIds/authorIds undefined means "leave unchanged" (PATCH); an
// empty list clears the set. expectedUpdatedAt is the updated_at the
// editor loaded (PATCH only, passed through verbatim -- converting
// through Date would truncate the version stamp): a concurrent save
// that landed first makes this one a plain-words 409 with nothing
// saved. Returns { data } or { response }.
export async function savePostAtomic(supabaseClient, ownerId, {
  postId, create, expectedUpdatedAt = null, columns,
  tagIds, authorIds, duplicateMessage,
}) {
  const { data, error } = await supabaseClient.rpc("publishing_save_post", {
    p_owner_id: ownerId,
    p_post_id: postId,
    p_create: create,
    p_expected_updated_at: expectedUpdatedAt,
    p_columns: columns,
    p_tag_ids: tagIds === undefined ? null : tagIds,
    p_author_ids: authorIds === undefined ? null : authorIds,
  });
  if (!error) return { data };
  if (isMissing(error)) return { response: notAppliedResponse() };
  const message = String(error.message || "");
  for (const [prefix, status] of PUB_RPC_ERRORS) {
    const at = message.indexOf(prefix);
    if (at >= 0) {
      return {
        response: NextResponse.json(
          {
            error: message.slice(at + prefix.length),
            // Lets the editor keep its form and say so (#945).
            ...(status === 409 ? { conflict: true } : {}),
          }, { status }),
      };
    }
  }
  if (error.code === UNIQUE_VIOLATION) {
    return {
      response: NextResponse.json(
        { error: duplicateMessage || "That slug is already used. Pick another." },
        { status: 409 }),
    };
  }
  if (error.code === FK_VIOLATION || error.code === CHECK_VIOLATION) {
    return {
      response: NextResponse.json(
        { error: "That save does not fit the publishing rules. Nothing was saved." },
        { status: 400 }),
    };
  }
  throw error;
}

// Slice 3 CRM contact link options. CRM is a cross-app read: if its
// tables are not applied, members still load (link names blank) rather
// than 500ing the host app (Dec 25 CRM/Cost coupling lesson).
export async function loadCrmContactOptions(supabaseClient, ownerId) {
  const { data, error } = await supabaseClient
    .from("crm_contacts")
    .select("id, first_name, last_name, email")
    .eq("owner_id", ownerId);
  if (error) {
    if (isMissing(error)) return { contacts: [], unavailable: true };
    throw error;
  }
  const contacts = (data || []).map((contact) => ({
    id: contact.id,
    name: [contact.first_name, contact.last_name].filter(Boolean).join(" "),
    email: contact.email || null,
  })).sort((a, b) => a.name.localeCompare(b.name));
  return { contacts, unavailable: false };
}

// Refuse a CRM link that is not a contact in this workspace before
// anything writes (the composite FK is the backstop). Returns
// { ok } or { response }.
export async function checkCrmContactLink(supabaseClient, ownerId, crmContactId) {
  if (!crmContactId) return { ok: true };
  const { contacts, unavailable } = await loadCrmContactOptions(
    supabaseClient, ownerId);
  if (unavailable) {
    return {
      response: NextResponse.json(
        { error: "CRM contacts are not available yet, so this member cannot be linked." },
        { status: 503 }),
    };
  }
  if (!contacts.some((contact) => contact.id === crmContactId)) {
    return {
      response: NextResponse.json(
        { error: "That CRM contact was not found." }, { status: 400 }),
    };
  }
  return { ok: true };
}
