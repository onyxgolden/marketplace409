import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateTagInput } from "@/domains/publishing/publishing";
import {
  UNIQUE_VIOLATION, isMissing, loadTable, notAppliedResponse,
} from "../../publishingRouteShared";

// Rename/recolor + delete one tag. Delete removes only assignments;
// posts are kept and the confirmation states the count.

export async function PATCH(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { tagId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateTagInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }
    const { data, error } = await authenticated.supabaseClient
      .from("publishing_tags")
      .update({ ...value, updated_at: new Date().toISOString() })
      .eq("id", tagId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, name")
      .maybeSingle();
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: "That tag name or slug is already used." }, { status: 409 });
      }
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Tag not found." }, { status: 404 });
    return NextResponse.json({ success: true, message: `Saved tag ${data.name}.` });
  } catch (error) {
    console.error("Publishing tag update error", error);
    return NextResponse.json({ error: "Unable to update this tag." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { tagId } = await params;
    const links = await loadTable(
      authenticated.supabaseClient, authenticated.effectiveOwnerId,
      "publishing_post_tags");
    if (!links) return notAppliedResponse();
    const count = links.filter((link) => link.tag_id === tagId).length;
    const { data, error } = await authenticated.supabaseClient
      .from("publishing_tags")
      .delete()
      .eq("id", tagId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, name")
      .maybeSingle();
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Tag not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: count === 0
        ? `Deleted tag ${data.name}. It was not on any posts.`
        : `Deleted tag ${data.name}. It was removed from ${count} post${count === 1 ? "" : "s"}; they were kept.`,
    });
  } catch (error) {
    console.error("Publishing tag delete error", error);
    return NextResponse.json({ error: "Unable to delete this tag." }, { status: 500 });
  }
}
