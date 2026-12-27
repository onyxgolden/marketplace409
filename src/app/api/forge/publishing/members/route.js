import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  memberCounts, memberStateLabel, validateMemberInput,
} from "@/domains/publishing/members";
import {
  FK_VIOLATION, UNIQUE_VIOLATION, checkCrmContactLink, isMissing,
  loadCrmContactOptions, loadTable, notAppliedResponse,
} from "../publishingRouteShared";

// FORGE Publishing slice 3 -- free members. Email unique per workspace
// (stored lowercased); duplicate refused in plain words (409). CRM
// contact link is a composite FK; unknown/other-workspace contact
// refused before writing. No email is sent from here, ever (slice 4).

export async function GET() {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const members = await loadTable(
      authenticated.supabaseClient, ownerId, "publishing_members");
    if (!members) return notAppliedResponse();
    const crm = await loadCrmContactOptions(authenticated.supabaseClient, ownerId);
    const contactById = new Map(crm.contacts.map((contact) => [contact.id, contact]));
    const sorted = [...members].sort((a, b) =>
      String(b.subscribed_at).localeCompare(String(a.subscribed_at)));
    return NextResponse.json({
      success: true,
      counts: memberCounts(sorted),
      crmContacts: crm.contacts,
      crmUnavailable: crm.unavailable,
      members: sorted.map((member) => ({
        ...member,
        state_label: memberStateLabel(member),
        crm_contact_name: member.crm_contact_id
          ? contactById.get(member.crm_contact_id)?.name || null
          : null,
      })),
    });
  } catch (error) {
    console.error("Publishing member list error", error);
    return NextResponse.json({ error: "Unable to load members." }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateMemberInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });
    const link = await checkCrmContactLink(
      authenticated.supabaseClient, ownerId, value.crm_contact_id);
    if (link.response) return link.response;
    const now = new Date().toISOString();
    const member = {
      owner_id: ownerId,
      id: `publishing_member_${crypto.randomUUID()}`,
      auth_user_id: null,
      import_batch_id: null,
      import_row_fingerprint: null,
      ...value,
      created_at: now,
      updated_at: now,
    };
    const { error } = await authenticated.supabaseClient
      .from("publishing_members").insert(member);
    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: `${value.email} is already a member (or that CRM contact is already linked).` },
          { status: 409 });
      }
      if (error.code === FK_VIOLATION) {
        return NextResponse.json(
          { error: "That CRM contact was not found." }, { status: 400 });
      }
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      memberId: member.id,
      message: `Saved member ${value.name || value.email} (${value.email}).`,
    });
  } catch (error) {
    console.error("Publishing member create error", error);
    return NextResponse.json({ error: "Unable to create this member." }, { status: 500 });
  }
}
