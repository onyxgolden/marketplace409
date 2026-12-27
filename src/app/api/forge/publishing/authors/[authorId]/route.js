import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateAuthorInput } from "@/domains/publishing/publishing";
import {
  UNIQUE_VIOLATION, isMissing, loadTable, notAppliedResponse,
} from "../../publishingRouteShared";

// Edit + delete one author. Delete removes only assignments; posts are
// kept and the confirmation states the count.

export async function PATCH(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { authorId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateAuthorInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }
    const { data, error } = await authenticated.supabaseClient
      .from("publishing_authors")
      .update({ ...value, updated_at: new Date().toISOString() })
      .eq("id", authorId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, display_name")
      .maybeSingle();
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: "That author slug is already used." }, { status: 409 });
      }
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Author not found." }, { status: 404 });
    return NextResponse.json({
      success: true, message: `Saved author ${data.display_name}.`,
    });
  } catch (error) {
    console.error("Publishing author update error", error);
    return NextResponse.json({ error: "Unable to update this author." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { authorId } = await params;
    const links = await loadTable(
      authenticated.supabaseClient, authenticated.effectiveOwnerId,
      "publishing_post_authors");
    if (!links) return notAppliedResponse();
    const count = links.filter((link) => link.author_id === authorId).length;
    const { data, error } = await authenticated.supabaseClient
      .from("publishing_authors")
      .delete()
      .eq("id", authorId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, display_name")
      .maybeSingle();
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Author not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: count === 0
        ? `Deleted author ${data.display_name}. They were not on any posts.`
        : `Deleted author ${data.display_name}. They were removed from ${count} post${count === 1 ? "" : "s"}; the posts were kept.`,
    });
  } catch (error) {
    console.error("Publishing author delete error", error);
    return NextResponse.json({ error: "Unable to delete this author." }, { status: 500 });
  }
}
