import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  DEAL_STAGE_DEFAULT_PROBABILITY,
  DEAL_STAGE_LABELS,
  closedAtForStage,
  filterDeals,
  pipelineTotals,
  validateDealInput,
  withDealLinks,
} from "@/domains/crm/crm";

// FORGE CRM slice 2 -- deals / pipeline (route /forge/crm). Same gate as
// contacts/companies: auth + RLS, no appKey entitlement yet (standing flag).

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

    const { data: deals, error } = await authenticated.supabaseClient
      .from("crm_deals")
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
    const { data: contacts, error: contactsError } = await authenticated.supabaseClient
      .from("crm_contacts")
      .select("id, first_name, last_name")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (contactsError) {
      if (contactsError.code === MISSING_TABLE) return notAppliedResponse();
      throw contactsError;
    }
    const linked = withDealLinks(deals || [], companies || [], contacts || []);
    return NextResponse.json({
      success: true,
      deals: filterDeals(linked, query),
      // Totals always describe the whole pipeline, not the search slice.
      totals: pipelineTotals(linked),
    });
  } catch (error) {
    console.error("CRM deal list error", error);
    return NextResponse.json({ error: "Unable to load deals." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateDealInput(body);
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
    if (value.contact_id) {
      const { data: contact, error: contactError } = await authenticated.supabaseClient
        .from("crm_contacts")
        .select("id")
        .eq("owner_id", authenticated.effectiveOwnerId)
        .eq("id", value.contact_id)
        .maybeSingle();
      if (contactError) {
        if (contactError.code === MISSING_TABLE) return notAppliedResponse();
        throw contactError;
      }
      if (!contact) return NextResponse.json({ error: "That contact was not found." }, { status: 400 });
    }

    const now = new Date().toISOString();
    const deal = {
      owner_id: authenticated.effectiveOwnerId,
      id: `crm_deal_${crypto.randomUUID()}`,
      ...value,
      probability: value.probability ?? DEAL_STAGE_DEFAULT_PROBABILITY[value.stage],
      closed_at: closedAtForStage(value.stage, null, now),
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient.from("crm_deals").insert(deal);
    if (error) {
      if (error.code === FK_VIOLATION) {
        return NextResponse.json({ error: "That company or contact was not found." }, { status: 400 });
      }
      if (error.code === MISSING_TABLE) return notAppliedResponse();
      throw error;
    }
    const at = companyName ? ` with ${companyName}` : "";
    return NextResponse.json({
      success: true,
      dealId: deal.id,
      message: `Saved deal ${deal.title}${at} in ${DEAL_STAGE_LABELS[deal.stage]}.`,
    });
  } catch (error) {
    console.error("CRM deal create error", error);
    return NextResponse.json({ error: "Unable to create this deal." }, { status: 500 });
  }
}
