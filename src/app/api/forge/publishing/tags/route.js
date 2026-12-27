import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateTagInput, withCounts } from "@/domains/publishing/publishing";
import {
  UNIQUE_VIOLATION, isMissing, loadTable, notAppliedResponse,
} from "../publishingRouteShared";

// FORGE Publishing slice 1 -- tags. Name unique case-insensitively and
// slug unique per workspace; duplicates refused in plain words (409).

export async function GET() {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const [tags, links] = await Promise.all([
      loadTable(authenticated.supabaseClient, ownerId, "publishing_tags"),
      loadTable(authenticated.supabaseClient, ownerId, "publishing_post_tags"),
    ]);
    if (!tags || !links) return notAppliedResponse();
    const sorted = [...tags].sort((a, b) => a.name.localeCompare(b.name));
    return NextResponse.json({
      success: true,
      tags: withCounts(sorted, links, "tag_id"),
    });
  } catch (error) {
    console.error("Publishing tag list error", error);
    return NextResponse.json({ error: "Unable to load tags." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateTagInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    const now = new Date().toISOString();
    const tag = {
      owner_id: authenticated.effectiveOwnerId,
      id: `publishing_tag_${crypto.randomUUID()}`,
      color: null, description: null,
      ...value,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient
      .from("publishing_tags").insert(tag);
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: `A tag named "${value.name}" or slug "${value.slug}" already exists.` },
          { status: 409 });
      }
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true, tagId: tag.id, message: `Saved tag ${value.name}.`,
    });
  } catch (error) {
    console.error("Publishing tag create error", error);
    return NextResponse.json({ error: "Unable to create this tag." }, { status: 500 });
  }
}
