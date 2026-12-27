import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateMemberInput } from "@/domains/publishing/members";
import {
  FK_VIOLATION, UNIQUE_VIOLATION, checkCrmContactLink, isMissing,
  notAppliedResponse,
} from "../../publishingRouteShared";

// Edit + delete one member. Everything is editable incl. email, status,
// CRM link, unsubscribe/suppression. Delete removes only the member
// row; the confirmation states what was kept (CRM contact, import
// batch) in plain words with counts.

async function loadMember(supabaseClient, ownerId, memberId) {
  const { data, error } = await supabaseClient
    .from("publishing_members")
    .select("*")
    .eq("id", memberId)
    .eq("owner_id", ownerId)
    .maybeSingle();
  if (error) {
    if (isMissing(error)) return { response: notAppliedResponse() };
    throw error;
  }
  if (!data) {
    return { response: NextResponse.json({ error: "Member not found." }, { status: 404 }) };
  }
  return { member: data };
}

export async function PATCH(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const { memberId } = await params;
    const loaded = await loadMember(authenticated.supabaseClient, ownerId, memberId);
    if (loaded.response) return loaded.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateMemberInput(
      body, { partial: true, existing: loaded.member });
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    if (Object.keys(value).length === 0) {
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    }
    if ("crm_contact_id" in value) {
      const link = await checkCrmContactLink(
        authenticated.supabaseClient, ownerId, value.crm_contact_id);
      if (link.response) return link.response;
    }
    const { data, error } = await authenticated.supabaseClient
      .from("publishing_members")
      .update({ ...value, updated_at: new Date().toISOString() })
      .eq("id", memberId)
      .eq("owner_id", ownerId)
      .select("id, email, name")
      .maybeSingle();
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: "That email is already a member (or that CRM contact is already linked)." },
          { status: 409 });
      }
      if (error.code === FK_VIOLATION) {
        return NextResponse.json(
          { error: "That CRM contact was not found." }, { status: 400 });
      }
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Member not found." }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: `Saved member ${data.name || data.email} (${data.email}).`,
    });
  } catch (error) {
    console.error("Publishing member update error", error);
    return NextResponse.json({ error: "Unable to update this member." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const { memberId } = await params;
    const loaded = await loadMember(authenticated.supabaseClient, ownerId, memberId);
    if (loaded.response) return loaded.response;
    const { member } = loaded;
    const { data, error } = await authenticated.supabaseClient
      .from("publishing_members")
      .delete()
      .eq("id", memberId)
      .eq("owner_id", ownerId)
      .select("id, email, name")
      .maybeSingle();
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    if (!data) return NextResponse.json({ error: "Member not found." }, { status: 404 });
    const kept = [];
    if (member.crm_contact_id) kept.push("1 CRM contact link was removed; the CRM contact was kept");
    if (member.import_batch_id) kept.push("the import record was kept");
    const keptText = kept.length ? ` ${kept.join("; ")}.` : "";
    return NextResponse.json({
      success: true,
      message: `Deleted member ${data.name || data.email} (${data.email}).${keptText}`,
    });
  } catch (error) {
    console.error("Publishing member delete error", error);
    return NextResponse.json({ error: "Unable to delete this member." }, { status: 500 });
  }
}
