import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  contactDisplayName,
  filterContacts,
  lastContactedBy,
  validateContactInput,
  withCompanyNames,
} from "@/domains/crm/crm";

// FORGE CRM slice 1 -- contacts (route /forge/crm). Same gate as companies:
// auth + RLS, no appKey entitlement yet (see companies/route.js).

const FK_VIOLATION = "23503";
const MISSING_TABLE = "42P01";

function notAppliedResponse() {
  return NextResponse.json(
    { error: "CRM is not available yet — the database change for this feature has not been applied.", notApplied: true },
    { status: 503 },
  );
}

export async function GET(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const query = new URL(request.url).searchParams.get("q") || "";

    const { data: contacts, error } = await authenticated.supabaseClient
      .from("crm_contacts")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (error) {
      if (error.code === MISSING_TABLE) return notAppliedResponse();
      throw error;
    }
    const { data: companies, error: companiesError } = await authenticated.supabaseClient
      .from("crm_companies")
      .select("id, name")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (companiesError) {
      if (companiesError.code === MISSING_TABLE) return notAppliedResponse();
      throw companiesError;
    }
    // Slice 3: last contacted (latest call/email/meeting). If the
    // activities migration is not applied yet, contacts still load with
    // lastContactedAt null instead of failing the whole screen.
    let lastContacted = new Map();
    const { data: activities, error: activitiesError } = await authenticated.supabaseClient
      .from("crm_activities")
      .select("contact_id, type, occurred_at")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (activitiesError) {
      if (activitiesError.code !== MISSING_TABLE) throw activitiesError;
    } else {
      lastContacted = lastContactedBy(activities || [], "contact_id");
    }
    const withLastContacted = withCompanyNames(contacts || [], companies || [])
      .map((contact) => ({
        ...contact,
        lastContactedAt: lastContacted.get(contact.id) || null,
      }));
    return NextResponse.json({
      success: true,
      contacts: filterContacts(withLastContacted, query),
    });
  } catch (error) {
    console.error("CRM contact list error", error);
    return NextResponse.json({ error: "Unable to load contacts." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateContactInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });

    let companyName = null;
    if (value.company_id) {
      const { data: company, error: companyError } = await authenticated.supabaseClient
        .from("crm_companies")
        .select("id, name")
        .eq("owner_id", authenticated.effectiveOwnerId)
        .eq("id", value.company_id)
        .maybeSingle();
      if (companyError) {
        if (companyError.code === MISSING_TABLE) return notAppliedResponse();
        throw companyError;
      }
      if (!company) return NextResponse.json({ error: "That company was not found." }, { status: 400 });
      companyName = company.name;
    }

    const now = new Date().toISOString();
    const contact = {
      owner_id: authenticated.effectiveOwnerId,
      id: `crm_contact_${crypto.randomUUID()}`,
      ...value,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient.from("crm_contacts").insert(contact);
    if (error) {
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That company was not found." }, { status: 400 });
      }
      if (error.code === MISSING_TABLE) return notAppliedResponse();
      throw error;
    }
    const at = companyName ? ` at ${companyName}` : "";
    return NextResponse.json({
      success: true,
      contactId: contact.id,
      message: `Saved contact ${contactDisplayName(value)}${at}.`,
    });
  } catch (error) {
    console.error("CRM contact create error", error);
    return NextResponse.json({ error: "Unable to create this contact." }, { status: 500 });
  }
}
