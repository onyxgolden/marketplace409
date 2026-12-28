import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  filterByTag,
  filterCompanies,
  lastContactedBy,
  validateCompanyInput,
  withContactCounts,
  withLinkNames,
  withTags,
} from "@/domains/crm/crm";
import {
  fetchLinkOptions,
  fetchTagsAndLinks,
  insertRecord,
  isMissingTable,
  saveRecordWithTags,
  validateLinkTargets,
} from "../crmRouteShared";

// FORGE CRM slice 1 -- companies (route /forge/crm).
// Owner-scoped by RLS (has_workspace_access); every query also filters by
// effectiveOwnerId so a co-owner acts on the shared workspace explicitly.
// No appKey gate yet: there is no "crm" entitlement in forge_check_app_access,
// and inventing one here would lock Jason+Brandy out (owner login is never
// subscription-gated). Auth + RLS is the gate until the entitlement slice
// lands (flagged in docs/crm/).


function notAppliedResponse() {
  return NextResponse.json(
    { error: "CRM is not available yet — the database change for this feature has not been applied.", notApplied: true },
    { status: 503 },
  );
}

// Slice 4: tags (tagIds on save = full desired set, ?tagId= filter) and
// linkage (Rental vendor/contractor ids + Cost Tracking company name,
// nullable + clearable). Both degrade gracefully until slice 4 applies.

export async function GET(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const params = new URL(request.url).searchParams;
    const query = params.get("q") || "";
    const tagId = params.get("tagId") || "";

    const { data: companies, error } = await authenticated.supabaseClient
      .from("crm_companies")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .order("name");
    if (error) {
      if (isMissingTable(error)) return notAppliedResponse();
      throw error;
    }
    const { data: contacts, error: contactsError } = await authenticated.supabaseClient
      .from("crm_contacts")
      .select("id, company_id")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (contactsError) {
      if (isMissingTable(contactsError)) return notAppliedResponse();
      throw contactsError;
    }
    // Slice 3: last contacted (latest call/email/meeting); a not-yet-applied
    // activities migration leaves it null instead of failing companies.
    let lastContacted = new Map();
    const { data: activities, error: activitiesError } = await authenticated.supabaseClient
      .from("crm_activities")
      .select("company_id, type, occurred_at")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (activitiesError) {
      if (!isMissingTable(activitiesError)) throw activitiesError;
    } else {
      lastContacted = lastContactedBy(activities || [], "company_id");
    }
    const withLastContacted = withContactCounts(companies || [], contacts || [])
      .map((company) => ({
        ...company,
        lastContactedAt: lastContacted.get(company.id) || null,
      }));
    const tagData = await fetchTagsAndLinks(
      authenticated.supabaseClient, authenticated.effectiveOwnerId);
    const linkOptions = await fetchLinkOptions(
      authenticated.supabaseClient, authenticated.effectiveOwnerId);
    const enriched = withLinkNames(
      withTags(
        withLastContacted,
        tagData ? tagData.tags : [],
        tagData ? tagData.links : [],
        "company_id",
      ),
      linkOptions,
    );
    return NextResponse.json({
      success: true,
      companies: filterByTag(filterCompanies(enriched, query), tagId),
    });
  } catch (error) {
    console.error("CRM company list error", error);
    return NextResponse.json({ error: "Unable to load companies." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value, tagIds } = validateCompanyInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    const linkCheck = await validateLinkTargets(
      authenticated.supabaseClient, authenticated.effectiveOwnerId, value);
    if (linkCheck.response) return linkCheck.response;

    const now = new Date().toISOString();
    const company = {
      owner_id: authenticated.effectiveOwnerId,
      id: `crm_company_${crypto.randomUUID()}`,
      ...value,
      created_at: now,
      updated_at: now,
    };
    if (tagIds && tagIds.length) {
      // Atomic record + tags (#898): unknown tag rolls back the insert.
      const saved = await saveRecordWithTags(
        authenticated.supabaseClient, authenticated.effectiveOwnerId,
        "company", company.id, true, value, tagIds);
      if (saved.response) return saved.response;
    } else {
      const inserted = await insertRecord(
        authenticated.supabaseClient, "crm_companies", company);
      if (inserted.response) return inserted.response;
    }
    return NextResponse.json({ success: true, companyId: company.id, message: `Saved company ${value.name}.` });
  } catch (error) {
    console.error("CRM company create error", error);
    return NextResponse.json({ error: "Unable to create this company." }, { status: 500 });
  }
}
