import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateCompanyInput } from "@/domains/crm/crm";
import {
  isMissingTable,
  notAppliedResponse,
  saveRecordWithTags,
  updateRecord,
  validateLinkTargets,
} from "../../crmRouteShared";

// Slice 4: tagIds present = full desired tag set; linkage ids/name
// nullable + clearable, Rental ids validated against this workspace.

export async function PATCH(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { companyId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value, tagIds } = validateCompanyInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0 && tagIds === undefined) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }
    const linkCheck = await validateLinkTargets(
      authenticated.supabaseClient, authenticated.effectiveOwnerId, value);
    if (linkCheck.response) return linkCheck.response;

    if (tagIds !== undefined) {
      // Atomic record + tags (#898): record update and tag-set
      // replacement commit or roll back together.
      const saved = await saveRecordWithTags(
        authenticated.supabaseClient, authenticated.effectiveOwnerId,
        "company", companyId, false, value, tagIds);
      if (saved.response) return saved.response;
      return NextResponse.json({ success: true, message: `Saved company ${saved.data.name}.` });
    }
    let data = null;
    if (Object.keys(value).length) {
      const patch = { ...value, updated_at: new Date().toISOString() };
      const updated = await updateRecord(
        authenticated.supabaseClient, "crm_companies", patch,
        companyId, authenticated.effectiveOwnerId, "id, name");
      if (updated.response) return updated.response;
      data = updated.data;
      if (!data) return NextResponse.json({ error: "Company not found." }, { status: 404 });
    } else {
      const { data: existing, error: existingError } = await authenticated.supabaseClient
        .from("crm_companies")
        .select("id, name")
        .eq("id", companyId)
        .eq("owner_id", authenticated.effectiveOwnerId)
        .maybeSingle();
      if (existingError) {
        if (isMissingTable(existingError)) return notAppliedResponse();
        throw existingError;
      }
      if (!existing) return NextResponse.json({ error: "Company not found." }, { status: 404 });
      data = existing;
    }
    return NextResponse.json({ success: true, message: `Saved company ${data.name}.` });
  } catch (error) {
    console.error("CRM company update error", error);
    return NextResponse.json({ error: "Unable to update this company." }, { status: 500 });
  }
}

// Deleting a company never deletes its people: the FK sets their company_id
// to null. Count them first so the confirmation can say exactly that.
export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { companyId } = await params;

    const { data: contacts, error: contactsError } = await authenticated.supabaseClient
      .from("crm_contacts")
      .select("id")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("company_id", companyId);
    if (contactsError) {
      if (isMissingTable(contactsError)) return notAppliedResponse();
      throw contactsError;
    }
    const contactCount = (contacts || []).length;

    const { data, error } = await authenticated.supabaseClient
      .from("crm_companies")
      .delete()
      .eq("id", companyId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, name")
      .maybeSingle();
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Company not found." }, { status: 404 });
    const people =
      contactCount === 0
        ? ""
        : contactCount === 1
          ? " Its 1 contact was kept, now with no company."
          : ` Its ${contactCount} contacts were kept, now with no company.`;
    return NextResponse.json({ success: true, message: `Deleted company ${data.name}.${people}` });
  } catch (error) {
    console.error("CRM company delete error", error);
    return NextResponse.json({ error: "Unable to delete this company." }, { status: 500 });
  }
}
