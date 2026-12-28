import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validatePostInput } from "@/domains/publishing/publishing";
import {
  isMissing, loadTable, notAppliedResponse, savePostAtomic,
} from "../../publishingRouteShared";

// Edit + delete one post/page. Edit is one atomic RPC (#909
// fix-forward) carrying the loaded updated_at as the version guard:
// columns + both assignment sets validate completely, then commit
// together or not at all; a concurrent save that landed first is a
// plain-words 409. Delete removes only its tag/author assignments;
// the confirmation states both counts.

async function loadPost(supabaseClient, ownerId, postId) {
  const { data, error } = await supabaseClient
    .from("publishing_posts")
    .select("*")
    .eq("id", postId)
    .eq("owner_id", ownerId)
    .maybeSingle();
  if (error) {
    if (isMissing(error)) return { response: notAppliedResponse() };
    throw error;
  }
  if (!data) {
    return { response: NextResponse.json({ error: "Post not found." }, { status: 404 }) };
  }
  return { post: data };
}

export async function PATCH(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const { postId } = await params;
    const loaded = await loadPost(authenticated.supabaseClient, ownerId, postId);
    if (loaded.response) return loaded.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validatePostInput(
      body, { partial: true, existing: loaded.post });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    const { tagIds, authorIds, ...columns } = value;
    if (Object.keys(columns).length === 0 && tagIds === undefined && authorIds === undefined) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }
    const saved = await savePostAtomic(
      authenticated.supabaseClient, ownerId, {
        postId,
        create: false,
        // Verbatim version stamp from the loaded row (no Date
        // round-trip, which would truncate microseconds).
        expectedUpdatedAt: loaded.post.updated_at,
        columns,
        tagIds,
        authorIds,
        duplicateMessage: value.slug
          ? `The slug "${value.slug}" is already used. Pick another.`
          : undefined,
      });
    if (saved.response) return saved.response;
    return NextResponse.json({
      success: true,
      message: `Saved "${saved.data.title}" as ${saved.data.status}.`,
    });
  } catch (error) {
    console.error("Publishing post update error", error);
    return NextResponse.json({ error: "Unable to update this post." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const { postId } = await params;
    const [postTags, postAuthors] = await Promise.all([
      loadTable(authenticated.supabaseClient, ownerId, "publishing_post_tags"),
      loadTable(authenticated.supabaseClient, ownerId, "publishing_post_authors"),
    ]);
    if (!postTags || !postAuthors) return notAppliedResponse();
    const tagCount = postTags.filter((link) => link.post_id === postId).length;
    const authorCount = postAuthors.filter((link) => link.post_id === postId).length;
    const { data, error } = await authenticated.supabaseClient
      .from("publishing_posts")
      .delete()
      .eq("id", postId)
      .eq("owner_id", ownerId)
      .select("id, title, kind")
      .maybeSingle();
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Post not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Deleted ${data.kind} "${data.title}". It had ${tagCount} tag${tagCount === 1 ? "" : "s"} and ${authorCount} author${authorCount === 1 ? "" : "s"} assigned; the tags and authors were kept.`,
    });
  } catch (error) {
    console.error("Publishing post delete error", error);
    return NextResponse.json({ error: "Unable to delete this post." }, { status: 500 });
  }
}
