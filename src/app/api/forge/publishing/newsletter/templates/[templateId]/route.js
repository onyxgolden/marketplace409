import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import { validateNewsletterTemplateInput } from "@/domains/publishing/newsletter";
import { isMissing, loadTable, notAppliedResponse } from "../../../publishingRouteShared";
import { clearOtherDefaults } from "../route";

// Edit + delete one newsletter template. Queued sends keep their
// snapshotted subject/body/address, so editing or deleting a template
// never changes an already-queued email; deleting the default reverts
// future sends to the built-in default.

async function loadTemplate(client, ownerId, templateId) {
  const templates = await loadTable(
    client, ownerId, "publishing_newsletter_templates");
  if (!templates) return { response: notAppliedResponse() };
  const template = templates.find((row) => row.id === templateId);
  if (!template) {
    return {
      response: NextResponse.json(
        { error: "That email template was not found." }, { status: 404 }),
    };
  }
  return { template };
}

export async function PATCH(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const client = authenticated.supabaseClient;
    const { templateId } = await params;
    const loaded = await loadTemplate(client, ownerId, templateId);
    if (loaded.response) return loaded.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateNewsletterTemplateInput(
      body, { partial: true });
    if (!ok) {
      return NextResponse.json(
        { error: Object.values(errors)[0], errors }, { status: 400 });
    }
    if (value.is_default) await clearOtherDefaults(client, ownerId, templateId);
    const { error } = await client.from("publishing_newsletter_templates")
      .update({ ...value, updated_at: new Date().toISOString() })
      .eq("owner_id", ownerId).eq("id", templateId);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      message: `Saved template "${value.name || loaded.template.name}".`,
    });
  } catch (error) {
    console.error("Publishing newsletter template edit error", error);
    return NextResponse.json(
      { error: "Unable to save this template." }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const client = authenticated.supabaseClient;
    const { templateId } = await params;
    const loaded = await loadTemplate(client, ownerId, templateId);
    if (loaded.response) return loaded.response;
    const { error } = await client.from("publishing_newsletter_templates")
      .delete().eq("owner_id", ownerId).eq("id", templateId);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      message: `Deleted template "${loaded.template.name}". `
        + (loaded.template.is_default
          ? "Future sends use the built-in default until you pick another."
          : "Queued sends keep the wording they were queued with."),
    });
  } catch (error) {
    console.error("Publishing newsletter template delete error", error);
    return NextResponse.json(
      { error: "Unable to delete this template." }, { status: 500 });
  }
}
