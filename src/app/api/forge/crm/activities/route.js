import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  ACTIVITY_TYPE_LABELS,
  filterActivities,
  lastContactedBy,
  taskBuckets,
  validateActivityInput,
  withActivityLinks,
} from "@/domains/crm/crm";

// FORGE CRM slice 3 -- activities / tasks, one timeline (route /forge/crm).
// Same gate as slices 1-2: auth + RLS, no appKey entitlement yet (standing
// flag). Logged types carry occurred_at; tasks carry due_at + completed_at.
// Links are all optional (unlinked allowed, flagged); deleting a linked
// contact/company/deal clears the link, history survives.

const FK_VIOLATION = "23503";
const MISSING_TABLE = "42P01";

function notAppliedResponse() {
  return NextResponse.json(
    { error: "CRM is not available yet — the database change for this feature has not been applied.", notApplied: true },
    { status: 503 },
  );
}

async function loadRows(authenticated, table, columns) {
  const { data, error } = await authenticated.supabaseClient
    .from(table)
    .select(columns)
    .eq("owner_id", authenticated.effectiveOwnerId);
  if (error) {
    if (error.code === MISSING_TABLE) return { missing: true, rows: [] };
    throw error;
  }
  return { missing: false, rows: data || [] };
}

export async function GET(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const params = new URL(request.url).searchParams;

    const activities = await loadRows(authenticated, "crm_activities", "*");
    if (activities.missing) return notAppliedResponse();
    const companies = await loadRows(authenticated, "crm_companies", "id, name");
    const contacts = await loadRows(authenticated, "crm_contacts", "id, first_name, last_name");
    const deals = await loadRows(authenticated, "crm_deals", "id, title");
    if (companies.missing || contacts.missing || deals.missing) return notAppliedResponse();

    const linked = withActivityLinks(
      activities.rows, companies.rows, contacts.rows, deals.rows,
    );
    const filtered = filterActivities(linked, {
      contactId: params.get("contactId") || undefined,
      companyId: params.get("companyId") || undefined,
      dealId: params.get("dealId") || undefined,
      query: params.get("q") || "",
    });
    const view = params.get("view");
    return NextResponse.json({
      success: true,
      activities: view === "tasks"
        ? filtered.filter((activity) => activity.type === "task")
        : filtered,
      // Buckets always describe the filtered task set; last-contacted maps
      // always describe the whole timeline, not the search slice.
      buckets: taskBuckets(filtered),
      lastContactedByContact: Object.fromEntries(
        lastContactedBy(activities.rows, "contact_id")),
      lastContactedByCompany: Object.fromEntries(
        lastContactedBy(activities.rows, "company_id")),
    });
  } catch (error) {
    console.error("CRM activity list error", error);
    return NextResponse.json({ error: "Unable to load activities." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateActivityInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });

    const linkChecks = [
      ["contact_id", "crm_contacts", "That contact was not found."],
      ["company_id", "crm_companies", "That company was not found."],
      ["deal_id", "crm_deals", "That deal was not found."],
    ];
    for (const [field, table, message] of linkChecks) {
      if (!value[field]) continue;
      const { data, error } = await authenticated.supabaseClient
        .from(table)
        .select("id")
        .eq("owner_id", authenticated.effectiveOwnerId)
        .eq("id", value[field])
        .maybeSingle();
      if (error) {
        if (error.code === MISSING_TABLE) return notAppliedResponse();
        throw error;
      }
      if (!data) return NextResponse.json({ error: message }, { status: 400 });
    }

    const now = new Date().toISOString();
    const isTask = value.type === "task";
    const activity = {
      owner_id: authenticated.effectiveOwnerId,
      id: `crm_activity_${crypto.randomUUID()}`,
      type: value.type,
      subject: value.subject,
      body: value.body ?? null,
      contact_id: value.contact_id ?? null,
      company_id: value.company_id ?? null,
      deal_id: value.deal_id ?? null,
      occurred_at: isTask ? null : (value.occurred_at || now),
      due_at: isTask ? value.due_at : null,
      completed_at: isTask && value.completed ? now : null,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient
      .from("crm_activities").insert(activity);
    if (error) {
      if (error.code === FK_VIOLATION) {
        return NextResponse.json(
          { error: "That contact, company, or deal was not found." }, { status: 400 });
      }
      if (error.code === MISSING_TABLE) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      activityId: activity.id,
      message: isTask
        ? `Saved task ${activity.subject}.`
        : `Logged ${ACTIVITY_TYPE_LABELS[activity.type].toLowerCase()} ${activity.subject}.`,
    });
  } catch (error) {
    console.error("CRM activity create error", error);
    return NextResponse.json({ error: "Unable to create this activity." }, { status: 500 });
  }
}
