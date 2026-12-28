import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validatePostInput } from "@/domains/publishing/publishing";
import {
  isMissing, loadTable, notAppliedResponse, savePostAtomic,
} from "../../publishingRouteShared";

// Edit + delete one post/page. Edit is one atomic RPC (#909
// fix-forward) carrying the EDITOR's opened updated_at as the
// version guard (#945 fix-forward): the version must arrive in the
// PATCH body, verbatim from the GET/list the editor opened -- never
// substituted with a freshly loaded stamp, which would bless a
// stale full-form save over a newer one after editor think time.
// Missing/invalid version fails closed before any RPC call.
// Columns + both assignment sets validate completely, then commit
// together or not at all; a save that landed first is a plain-words
// 409 with nothing saved. Delete removes only its tag/author
// assignments; the confirmation states both counts.

// The editor's version stamp, verbatim (no Date round-trip, which
// would truncate microseconds). Sanity only: the RPC's equality
// check against the locked row is the actual guard, so a parseable
// but wrong stamp still conflicts there.
function editorVersion(body) {
  const version = body?.expectedUpdatedAt;
  if (typeof version !== "string" || !version || version.length > 64
    || Number.isNaN(Date.parse(version))) return null;
  return version;
}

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
    const expectedUpdatedAt = editorVersion(body);
    if (!expectedUpdatedAt) {
      return NextResponse.json({
        error: "This post was opened without its version stamp, so it "
          + "cannot be saved safely. Nothing was saved. Reload the "
          + "post and try again.",
        conflict: true,
      }, { status: 409 });
    }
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
        // The editor's opened version, verbatim from the request
        // body -- NOT loaded.post.updated_at (see header).
        expectedUpdatedAt,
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
      postId: saved.data.id,
      // New version stamp, so the editor's next save (or a reload)
      // carries the current version, never the just-consumed one.
      updatedAt: saved.data.updated_at,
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
