import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateTagInput } from "@/domains/crm/crm";
import { UNIQUE_VIOLATION, isMissing, notAppliedResponse } from "../../crmRouteShared";

// Rename/recolor + delete one tag. Deleting a tag removes only its
// assignments (link cascade); contacts/companies are never deleted.
// The confirmation states exactly how many assignments went.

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
      .from("crm_tags")
      .update({ ...value, updated_at: new Date().toISOString() })
      .eq("id", tagId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, name")
      .maybeSingle();
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: `A tag named "${value.name}" already exists.` }, { status: 409 });
      }
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Tag not found." }, { status: 404 });
    return NextResponse.json({ success: true, message: `Saved tag ${data.name}.` });
  } catch (error) {
    console.error("CRM tag update error", error);
    return NextResponse.json({ error: "Unable to update this tag." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { tagId } = await params;

    const { data: links, error: linksError } = await authenticated.supabaseClient
      .from("crm_tag_links")
      .select("id, contact_id, company_id")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("tag_id", tagId);
    if (linksError) {
      if (isMissing(linksError)) return notAppliedResponse();
      throw linksError;
    }
    const contactCount = (links || []).filter((link) => link.contact_id).length;
    const companyCount = (links || []).filter((link) => link.company_id).length;

    const { data, error } = await authenticated.supabaseClient
      .from("crm_tags")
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
    const total = contactCount + companyCount;
    const assignments = total === 0
      ? " It was not assigned to anyone."
      : ` It was removed from ${contactCount} contact${contactCount === 1 ? "" : "s"} and ${companyCount} compan${companyCount === 1 ? "y" : "ies"}; they were kept.`;
    return NextResponse.json({
      success: true,
      message: `Deleted tag ${data.name}.${assignments}`,
    });
  } catch (error) {
    console.error("CRM tag delete error", error);
    return NextResponse.json({ error: "Unable to delete this tag." }, { status: 500 });
  }
}
