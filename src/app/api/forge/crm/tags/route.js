import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateTagInput, withTagCounts } from "@/domains/crm/crm";
import {
  UNIQUE_VIOLATION,
  fetchTagsAndLinks,
  isMissing,
  notAppliedResponse,
} from "../crmRouteShared";

// FORGE CRM slice 4 -- tags (labels on contacts/companies; scope).
// Tag names are unique case-insensitively per workspace; a duplicate
// create/rename is refused in plain words, never silently merged.

export async function GET() {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const loaded = await fetchTagsAndLinks(
      authenticated.supabaseClient, authenticated.effectiveOwnerId);
    if (!loaded) return notAppliedResponse();
    return NextResponse.json({
      success: true,
      tags: withTagCounts(loaded.tags, loaded.links),
    });
  } catch (error) {
    console.error("CRM tag list error", error);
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
      id: `crm_tag_${crypto.randomUUID()}`,
      color: null,
      ...value,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient.from("crm_tags").insert(tag);
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: `A tag named "${value.name}" already exists.` }, { status: 409 });
      }
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      tagId: tag.id,
      message: `Saved tag ${value.name}.`,
    });
  } catch (error) {
    console.error("CRM tag create error", error);
    return NextResponse.json({ error: "Unable to create this tag." }, { status: 500 });
  }
}
