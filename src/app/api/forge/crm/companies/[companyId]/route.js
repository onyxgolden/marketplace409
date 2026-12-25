import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateCompanyInput } from "@/domains/crm/crm";

const MISSING_TABLE = "42P01";

function notAppliedResponse() {
  return NextResponse.json(
    { error: "CRM is not available yet — the database change for this feature has not been applied.", notApplied: true },
    { status: 503 },
  );
}

export async function PATCH(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { companyId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateCompanyInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }

    const patch = { ...value, updated_at: new Date().toISOString() };
    const { data, error } = await authenticated.supabaseClient
      .from("crm_companies")
      .update(patch)
      .eq("id", companyId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, name")
      .maybeSingle();
    if (error) {
      if (error.code === MISSING_TABLE) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Company not found." }, { status: 404 });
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
      if (contactsError.code === MISSING_TABLE) return notAppliedResponse();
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
      if (error.code === MISSING_TABLE) return notAppliedResponse();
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
