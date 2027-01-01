import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { WORKSPACES } from "@/lib/workspaces";

// Derived from the registry so a new workspace tile can be favorited the
// day it ships (the old hardcoded list silently rejected newer tiles).
// Health joined the registry Dec 31 2026 (membership-gated tile); its
// id was already in the DB CHECK, so no widening migration is owed.
// NOTE: the database CHECK must allow the same set -- a registry addition
// needs a widening migration (see 20261228170000_widen_favorite_workspace_check.sql).
// Until that migration is applied the database rejects newer ids; PATCH
// below turns that check-violation into a plain-words refusal, not a 500.
const VALID_WORKSPACE_IDS = new Set(WORKSPACES.map((workspace) => workspace.id));

const FAVORITE_CHECK_CONSTRAINT = "user_workspace_preferences_favorite_workspace_id_check";

// Postgres check_violation (23514) on the favorite CHECK means the widening
// migration has not been applied to this database yet -- the id is valid in
// the registry, the schema just does not know it yet. PostgREST surfaces the
// SQLSTATE as error.code and names the constraint in message/details.
function isUnappliedFavoriteCheck(error) {
  if (!error) return false;
  const text = `${error.message || ""} ${error.details || ""}`;
  return error.code === "23514" && text.includes(FAVORITE_CHECK_CONSTRAINT);
}

async function requireUser(supabase) {
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error || !user?.id) return { response: NextResponse.json({ error: "Authentication is required." }, { status: 401 }) };
  return { user };
}

export async function GET() {
  const supabase = await createClient();
  const authed = await requireUser(supabase);
  if (authed.response) return authed.response;

  const { data, error } = await supabase
    .from("user_workspace_preferences")
    .select("favorite_workspace_id")
    .eq("user_id", authed.user.id)
    .maybeSingle();
  if (error) return NextResponse.json({ error: "Unable to load your favorite workspace." }, { status: 500 });

  return NextResponse.json({ success: true, favoriteWorkspaceId: data?.favorite_workspace_id ?? null });
}

export async function PATCH(request) {
  const supabase = await createClient();
  const authed = await requireUser(supabase);
  if (authed.response) return authed.response;

  const body = await request.json().catch(() => ({}));
  // null clears the favorite -- back to always showing the workspace picker.
  const favoriteWorkspaceId = body?.favoriteWorkspaceId === null ? null : String(body?.favoriteWorkspaceId || "").trim();
  if (favoriteWorkspaceId !== null && !VALID_WORKSPACE_IDS.has(favoriteWorkspaceId)) {
    return NextResponse.json({ error: "Unknown workspace." }, { status: 400 });
  }

  const { error } = await supabase
    .from("user_workspace_preferences")
    .upsert({ user_id: authed.user.id, favorite_workspace_id: favoriteWorkspaceId, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
  if (isUnappliedFavoriteCheck(error)) {
    return NextResponse.json(
      {
        error: "That favorite can't be saved yet -- the database update for the newer workspaces hasn't been applied. Your current favorite is unchanged.",
        code: "favorite_workspace_not_yet_supported",
      },
      { status: 409 },
    );
  }
  if (error) return NextResponse.json({ error: "Unable to save your favorite workspace." }, { status: 500 });

  return NextResponse.json({ success: true, favoriteWorkspaceId });
}
