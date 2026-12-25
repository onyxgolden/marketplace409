import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  contactDisplayName,
  filterByTag,
  filterContacts,
  lastContactedBy,
  validateContactInput,
  withCompanyNames,
  withLinkNames,
  withTags,
} from "@/domains/crm/crm";
import {
  MISSING_TABLE,
  fetchLinkOptions,
  fetchTagsAndLinks,
  insertRecord,
  notAppliedResponse,
  syncTagAssignments,
  validateLinkTargets,
} from "../crmRouteShared";

// FORGE CRM slice 1 -- contacts (route /forge/crm). Same gate as companies:
// auth + RLS, no appKey entitlement yet (see companies/route.js).
// Slice 4: tags (tagIds on save = full desired set, ?tagId= filter) and
// Rental linkage (tenant/vendor/contractor, nullable + clearable). Both
// degrade gracefully until the slice-4 migration is applied.

export async function GET(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const params = new URL(request.url).searchParams;
    const query = params.get("q") || "";
    const tagId = params.get("tagId") || "";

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
    // Slice 4: tags + Rental link names; not-yet-applied slice 4 leaves
    // tags empty and link names null instead of failing contacts.
    const tagData = await fetchTagsAndLinks(
      authenticated.supabaseClient, authenticated.effectiveOwnerId);
    const linkOptions = await fetchLinkOptions(
      authenticated.supabaseClient, authenticated.effectiveOwnerId);
    const enriched = withLinkNames(
      withTags(
        withCompanyNames(contacts || [], companies || [])
          .map((contact) => ({
            ...contact,
            lastContactedAt: lastContacted.get(contact.id) || null,
          })),
        tagData ? tagData.tags : [],
        tagData ? tagData.links : [],
        "contact_id",
      ),
      linkOptions,
    );
    return NextResponse.json({
      success: true,
      contacts: filterByTag(filterContacts(enriched, query), tagId),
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
    const { ok, errors, value, tagIds } = validateContactInput(body);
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
    const linkCheck = await validateLinkTargets(
      authenticated.supabaseClient, authenticated.effectiveOwnerId, value);
    if (linkCheck.response) return linkCheck.response;

    const now = new Date().toISOString();
    const contact = {
      owner_id: authenticated.effectiveOwnerId,
      id: `crm_contact_${crypto.randomUUID()}`,
      ...value,
      created_at: now,
      updated_at: now,
    };
    const inserted = await insertRecord(
      authenticated.supabaseClient, "crm_contacts", contact);
    if (inserted.response) return inserted.response;
    const synced = await syncTagAssignments(
      authenticated.supabaseClient, authenticated.effectiveOwnerId,
      "contact", contact.id, tagIds);
    if (synced.response) return synced.response;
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
