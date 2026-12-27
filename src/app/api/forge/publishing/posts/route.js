import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validatePostInput, withPostAssignments } from "@/domains/publishing/publishing";
import {
  UNIQUE_VIOLATION, isMissing, loadTable, notAppliedResponse, syncAssignments,
} from "../publishingRouteShared";

// FORGE Publishing slice 1 -- posts/pages. Slug unique per workspace
// across posts+pages; duplicate refused in plain words (409).

export async function GET() {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const [posts, postTags, postAuthors] = await Promise.all([
      loadTable(authenticated.supabaseClient, ownerId, "publishing_posts"),
      loadTable(authenticated.supabaseClient, ownerId, "publishing_post_tags"),
      loadTable(authenticated.supabaseClient, ownerId, "publishing_post_authors"),
    ]);
    if (!posts || !postTags || !postAuthors) return notAppliedResponse();
    const sorted = [...posts].sort((a, b) =>
      String(b.updated_at).localeCompare(String(a.updated_at)));
    return NextResponse.json({
      success: true,
      posts: withPostAssignments(sorted, postTags, postAuthors),
    });
  } catch (error) {
    console.error("Publishing post list error", error);
    return NextResponse.json({ error: "Unable to load posts." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validatePostInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    const { tagIds, authorIds, ...columns } = value;
    const now = new Date().toISOString();
    const post = {
      owner_id: ownerId,
      id: `publishing_post_${crypto.randomUUID()}`,
      excerpt: null, feature_image_url: null, meta_title: null,
      meta_description: null, canonical_url: null, og_image_url: null,
      ...columns,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient
      .from("publishing_posts").insert(post);
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: `The slug "${value.slug}" is already used. Pick another.` },
          { status: 409 });
      }
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    for (const [kind, ids] of [["tag", tagIds], ["author", authorIds]]) {
      const synced = await syncAssignments(
        authenticated.supabaseClient, ownerId, post.id, kind, ids);
      if (synced.response) return synced.response;
    }
    return NextResponse.json({
      success: true,
      postId: post.id,
      message: `Saved ${value.kind} "${value.title}" as ${value.status}.`,
    });
  } catch (error) {
    console.error("Publishing post create error", error);
    return NextResponse.json({ error: "Unable to create this post." }, { status: 500 });
  }
}
