import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  ACTIVITY_TYPE_LABELS,
  validateActivityInput,
} from "@/domains/crm/crm";

// PATCH edits an activity; { completed: true|false } alone is the task
// complete/reopen action. Type changes re-pair the dates: becoming a task
// needs a due date and clears occurred_at; becoming a logged activity
// stamps occurred_at (supplied, else now) and clears due/completed. The
// merged row is re-checked here and the DB checks enforce it again.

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
    const { activityId } = await params;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateActivityInput(body, { partial: true });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }

    const linkChecks = [
      ["contact_id", "crm_contacts", "That contact was not found."],
      ["company_id", "crm_companies", "That company was not found."],
      ["deal_id", "crm_deals", "That deal was not found."],
    ];
    for (const [field, table, message] of linkChecks) {
      if (!(field in value) || !value[field]) continue;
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

    const { data: current, error: currentError } = await authenticated.supabaseClient
      .from("crm_activities")
      .select("*")
      .eq("id", activityId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .maybeSingle();
    if (currentError) {
      if (currentError.code === MISSING_TABLE) return notAppliedResponse();
      throw currentError;
    }
    if (!current) return NextResponse.json({ error: "Activity not found." }, { status: 404 });

    const now = new Date().toISOString();
    const type = value.type ?? current.type;
    const merged = {
      type,
      subject: value.subject ?? current.subject,
      body: "body" in value ? value.body : current.body,
      contact_id: "contact_id" in value ? value.contact_id : current.contact_id,
      company_id: "company_id" in value ? value.company_id : current.company_id,
      deal_id: "deal_id" in value ? value.deal_id : current.deal_id,
      occurred_at: "occurred_at" in value ? value.occurred_at : current.occurred_at,
      due_at: "due_at" in value ? value.due_at : current.due_at,
      completed_at: current.completed_at,
    };
    if (type === "task") {
      if (!merged.due_at) {
        return NextResponse.json(
          { error: "A task needs a due date.", errors: { dueAt: "A task needs a due date." } },
          { status: 400 },
        );
      }
      merged.occurred_at = null;
      if ("completed" in value) {
        merged.completed_at = value.completed ? (current.completed_at || now) : null;
      } else if (current.type !== "task") {
        merged.completed_at = null;
      }
    } else {
      if ("completed" in value && value.completed) {
        return NextResponse.json(
          { error: "Only a task can be completed.", errors: { completed: "Only a task can be completed." } },
          { status: 400 },
        );
      }
      merged.occurred_at = merged.occurred_at || now;
      merged.due_at = null;
      merged.completed_at = null;
    }

    const { data, error } = await authenticated.supabaseClient
      .from("crm_activities")
      .update({ ...merged, updated_at: now })
      .eq("id", activityId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, type, subject, completed_at")
      .maybeSingle();
    if (error) {
      if (error.code === FK_VIOLATION) {
        return NextResponse.json(
          { error: "That contact, company, or deal was not found." }, { status: 400 });
      }
      if (error.code === MISSING_TABLE) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Activity not found." }, { status: 404 });
    const completeOnly = Object.keys(value).length === 1 && "completed" in value;
    return NextResponse.json({
      success: true,
      message: completeOnly
        ? (data.completed_at
          ? `Completed task ${data.subject}.`
          : `Reopened task ${data.subject}.`)
        : data.type === "task"
          ? `Saved task ${data.subject}.`
          : `Saved ${ACTIVITY_TYPE_LABELS[data.type].toLowerCase()} ${data.subject}.`,
    });
  } catch (error) {
    console.error("CRM activity update error", error);
    return NextResponse.json({ error: "Unable to update this activity." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { activityId } = await params;

    const { data, error } = await authenticated.supabaseClient
      .from("crm_activities")
      .delete()
      .eq("id", activityId)
      .eq("owner_id", authenticated.effectiveOwnerId)
      .select("id, type, subject")
      .maybeSingle();
    if (error) {
      if (error.code === MISSING_TABLE) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Activity not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Deleted ${ACTIVITY_TYPE_LABELS[data.type].toLowerCase()} ${data.subject}.`,
    });
  } catch (error) {
    console.error("CRM activity delete error", error);
    return NextResponse.json({ error: "Unable to delete this activity." }, { status: 500 });
  }
}
