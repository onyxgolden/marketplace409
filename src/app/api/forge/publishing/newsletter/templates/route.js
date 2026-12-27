import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateNewsletterTemplateInput } from "@/domains/publishing/newsletter";
import { isMissing, loadTable, notAppliedResponse } from "../../publishingRouteShared";

// Create an editable newsletter template. Setting isDefault clears the
// previous default first (partial unique index is the backstop).
// Deleting every saved template reverts sends to the built-in default.

export async function clearOtherDefaults(client, ownerId, exceptId = null) {
  const templates = await loadTable(
    client, ownerId, "publishing_newsletter_templates");
  if (!templates) return false;
  for (const row of templates) {
    if (row.is_default && row.id !== exceptId) {
      const { error } = await client.from("publishing_newsletter_templates")
        .update({ is_default: false, updated_at: new Date().toISOString() })
        .eq("owner_id", ownerId).eq("id", row.id);
      if (error) throw error;
    }
  }
  return true;
}

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const client = authenticated.supabaseClient;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateNewsletterTemplateInput(body);
    if (!ok) {
      return NextResponse.json(
        { error: Object.values(errors)[0], errors }, { status: 400 });
    }
    const existing = await loadTable(
      client, ownerId, "publishing_newsletter_templates");
    if (!existing) return notAppliedResponse();
    if (value.is_default) await clearOtherDefaults(client, ownerId);
    const now = new Date().toISOString();
    const template = {
      owner_id: ownerId,
      id: `publishing_template_${crypto.randomUUID()}`,
      ...value,
      created_at: now,
      updated_at: now,
    };
    const { error } = await client
      .from("publishing_newsletter_templates").insert(template);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      templateId: template.id,
      message: `Saved template "${template.name}"${template.is_default ? " as the default" : ""}.`,
    });
  } catch (error) {
    console.error("Publishing newsletter template create error", error);
    return NextResponse.json(
      { error: "Unable to save this template." }, { status: 500 });
  }
}
