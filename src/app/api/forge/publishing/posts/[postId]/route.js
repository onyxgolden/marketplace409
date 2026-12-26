import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validatePostInput } from "@/domains/publishing/publishing";
import {
  UNIQUE_VIOLATION, isMissing, loadTable, notAppliedResponse, syncAssignments,
} from "../../publishingRouteShared";

// Edit + delete one post/page. Delete removes only its tag/author
// assignments; the confirmation states both counts.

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
    let title = loaded.post.title;
    let status = loaded.post.status;
    if (Object.keys(columns).length) {
      const { data, error } = await authenticated.supabaseClient
        .from("publishing_posts")
        .update({ ...columns, updated_at: new Date().toISOString() })
        .eq("id", postId)
        .eq("owner_id", ownerId)
        .select("id, title, status")
        .maybeSingle();
      if (error) {
        if (error.code === UNIQUE_VIOLATION) {
          return NextResponse.json(
            { error: `The slug "${value.slug}" is already used. Pick another.` },
            { status: 409 });
        }
        if (isMissing(error)) return notAppliedResponse();
        throw error;
      }
      if (!data) return NextResponse.json({ error: "Post not found." }, { status: 404 });
      title = data.title;
      status = data.status;
    }
    for (const [kind, ids] of [["tag", tagIds], ["author", authorIds]]) {
      const synced = await syncAssignments(
        authenticated.supabaseClient, ownerId, postId, kind, ids);
      if (synced.response) return synced.response;
    }
    return NextResponse.json({
      success: true,
      message: `Saved "${title}" as ${status}.`,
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
