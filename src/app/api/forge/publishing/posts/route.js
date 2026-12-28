import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validatePostInput, withReadingTime } from "@/domains/publishing/publishing";
import {
  loadPostSnapshots, savePostAtomic,
} from "../publishingRouteShared";

// FORGE Publishing slice 1 -- posts/pages. Slug unique per workspace
// across posts+pages; duplicate refused in plain words (409). Create
// is one atomic RPC (#909 fix-forward): the complete request,
// tag/author ids included, validates before anything writes, so a
// refused save never leaves a post behind.
//
// List/editor open is one snapshot RPC (#953 fix-forward): each
// post's fields, updated_at version, and complete tag/author sets
// come from a single SQL statement. The old Promise.all of separate
// posts/tags/authors SELECTs could pair a fresh version with stale
// assignment ids when an assignment-only save landed between the
// reads; the editor then overwrote the newer links under a valid
// version guard. No separate-read fallback (503 until the snapshot
// migration is applied).

export async function GET() {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const loaded = await loadPostSnapshots(
      authenticated.supabaseClient, ownerId);
    if (loaded.response) return loaded.response;
    return NextResponse.json({
      success: true,
      posts: withReadingTime(loaded.posts),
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
