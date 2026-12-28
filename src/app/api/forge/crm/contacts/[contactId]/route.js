import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { contactDisplayName, validateContactInput } from "@/domains/crm/crm";
import {
  isMissingTable,
  notAppliedResponse,
  saveRecordWithTags,
  updateRecord,
  validateLinkTargets,
} from "../../crmRouteShared";

// Slice 4: tagIds present = full desired tag set; Rental linkage ids
// nullable + clearable, validated against this workspace.

export async function PATCH(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { contactId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value, tagIds } = validateContactInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0 && tagIds === undefined) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }

    if ("company_id" in value && value.company_id) {
      const { data: company, error: companyError } = await authenticated.supabaseClient
        .from("crm_companies")
        .select("id")
        .eq("owner_id", authenticated.effectiveOwnerId)
        .eq("id", value.company_id)
        .maybeSingle();
      if (companyError) {
        if (isMissingTable(companyError)) return notAppliedResponse();
        throw companyError;
      }
      if (!company) return NextResponse.json({ error: "That company was not found." }, { status: 400 });
    }

    const linkCheck = await validateLinkTargets(
      authenticated.supabaseClient, authenticated.effectiveOwnerId, value);
    if (linkCheck.response) return linkCheck.response;

    if (tagIds !== undefined) {
      // Atomic record + tags (#898): record update and tag-set
      // replacement commit or roll back together.
      const saved = await saveRecordWithTags(
        authenticated.supabaseClient, authenticated.effectiveOwnerId,
        "contact", contactId, false, value, tagIds);
      if (saved.response) return saved.response;
      return NextResponse.json({ success: true, message: `Saved contact ${contactDisplayName(saved.data)}.` });
    }
    let data = null;
    if (Object.keys(value).length) {
      const patch = { ...value, updated_at: new Date().toISOString() };
      const updated = await updateRecord(
        authenticated.supabaseClient, "crm_contacts", patch,
        contactId, authenticated.effectiveOwnerId, "id, first_name, last_name");
      if (updated.response) return updated.response;
      data = updated.data;
      if (!data) return NextResponse.json({ error: "Contact not found." }, { status: 404 });
    } else {
      const { data: existing, error: existingError } = await authenticated.supabaseClient
        .from("crm_contacts")
        .select("id, first_name, last_name")
        .eq("id", contactId)
        .eq("owner_id", authenticated.effectiveOwnerId)
        .maybeSingle();
      if (existingError) {
        if (isMissingTable(existingError)) return notAppliedResponse();
        throw existingError;
      }
      if (!existing) return NextResponse.json({ error: "Contact not found." }, { status: 404 });
      data = existing;
    }
    return NextResponse.json({ success: true, message: `Saved contact ${contactDisplayName(data)}.` });
  } catch (error) {
    console.error("CRM contact update error", error);
    return NextResponse.json({ error: "Unable to update this contact." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { contactId } = await params;

    const { data, error } = await authenticated.supabaseClient
      .from("crm_contacts")
      .delete()
      .eq("id", contactId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, first_name, last_name")
      .maybeSingle();
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Contact not found." }, { status: 404 });
    return NextResponse.json({ success: true, message: `Deleted contact ${contactDisplayName(data)}.` });
  } catch (error) {
    console.error("CRM contact delete error", error);
    return NextResponse.json({ error: "Unable to delete this contact." }, { status: 500 });
  }
}
