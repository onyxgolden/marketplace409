import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validatePostInput, withPostAssignments } from "@/domains/publishing/publishing";
import {
  loadTable, notAppliedResponse, savePostAtomic,
} from "../publishingRouteShared";

// FORGE Publishing slice 1 -- posts/pages. Slug unique per workspace
// across posts+pages; duplicate refused in plain words (409). Create
// is one atomic RPC (#909 fix-forward): the complete request,
// tag/author ids included, validates before anything writes, so a
// refused save never leaves a post behind.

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
    const saved = await savePostAtomic(
      authenticated.supabaseClient, ownerId, {
        postId: `publishing_post_${crypto.randomUUID()}`,
        create: true,
        columns: {
          excerpt: null, feature_image_url: null, meta_title: null,
          meta_description: null, canonical_url: null, og_image_url: null,
          ...columns,
        },
        tagIds,
        authorIds,
        duplicateMessage:
          `The slug "${value.slug}" is already used. Pick another.`,
      });
    if (saved.response) return saved.response;
    return NextResponse.json({
      success: true,
      postId: saved.data.id,
      updatedAt: saved.data.updated_at,
      message: `Saved ${saved.data.kind} "${saved.data.title}" as ${saved.data.status}.`,
    });
  } catch (error) {
    console.error("Publishing post create error", error);
    return NextResponse.json({ error: "Unable to create this post." }, { status: 500 });
  }
}
