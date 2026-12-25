import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { contactDisplayName, validateContactInput } from "@/domains/crm/crm";

const FK_VIOLATION = "23503";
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
    const { contactId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateContactInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0) {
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
        if (companyError.code === MISSING_TABLE) return notAppliedResponse();
        throw companyError;
      }
      if (!company) return NextResponse.json({ error: "That company was not found." }, { status: 400 });
    }

    const patch = { ...value, updated_at: new Date().toISOString() };
    const { data, error } = await authenticated.supabaseClient
      .from("crm_contacts")
      .update(patch)
      .eq("id", contactId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, first_name, last_name")
      .maybeSingle();
    if (error) {
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That company was not found." }, { status: 400 });
      }
      if (error.code === MISSING_TABLE) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Contact not found." }, { status: 404 });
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
      if (error.code === MISSING_TABLE) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Contact not found." }, { status: 404 });
    return NextResponse.json({ success: true, message: `Deleted contact ${contactDisplayName(data)}.` });
  } catch (error) {
    console.error("CRM contact delete error", error);
    return NextResponse.json({ error: "Unable to delete this contact." }, { status: 500 });
  }
}
