import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateAuthorInput, withCounts } from "@/domains/publishing/publishing";
import {
  UNIQUE_VIOLATION, isMissing, loadTable, notAppliedResponse,
} from "../publishingRouteShared";

// FORGE Publishing slice 1 -- authors (display profiles; user_id link is
// stored unlinked for now, flagged). Slug unique per workspace.

export async function GET() {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const [authors, links] = await Promise.all([
      loadTable(authenticated.supabaseClient, ownerId, "publishing_authors"),
      loadTable(authenticated.supabaseClient, ownerId, "publishing_post_authors"),
    ]);
    if (!authors || !links) return notAppliedResponse();
    const sorted = [...authors].sort((a, b) =>
      a.display_name.localeCompare(b.display_name));
    return NextResponse.json({
      success: true,
      authors: withCounts(sorted, links, "author_id"),
    });
  } catch (error) {
    console.error("Publishing author list error", error);
    return NextResponse.json({ error: "Unable to load authors." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateAuthorInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    const now = new Date().toISOString();
    const author = {
      owner_id: authenticated.effectiveOwnerId,
      id: `publishing_author_${crypto.randomUUID()}`,
      bio: null, email: null, user_id: null,
      ...value,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient
      .from("publishing_authors").insert(author);
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: `An author with slug "${value.slug}" already exists.` },
          { status: 409 });
      }
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      authorId: author.id,
      message: `Saved author ${value.display_name}.`,
    });
  } catch (error) {
    console.error("Publishing author create error", error);
    return NextResponse.json({ error: "Unable to create this author." }, { status: 500 });
  }
}
