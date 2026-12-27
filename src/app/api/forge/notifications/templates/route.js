import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  DEFAULT_EMAIL_TEMPLATE,
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_CATEGORY_LABELS,
  validateTemplateInput,
} from "@/domains/notifications/notifications";
import { isMissing, notAppliedResponse } from "../notificationsRouteShared";

// Email templates, one per category. GET returns every category with
// its effective template (saved row, or the built-in default marked
// isDefault). PUT saves/replaces a category's template. DELETE
// ?category= removes the saved template so the category reverts to
// the default -- everything editable incl. delete, plain words.

export async function GET() {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const { data, error } = await authenticated.supabaseClient
      .from("notification_templates")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    const saved = new Map((data || []).map((row) => [row.category, row]));
    const templates = NOTIFICATION_CATEGORIES.map((category) => {
      const row = saved.get(category);
      return row
        ? { ...row, isDefault: false }
        : {
          id: null,
          category,
          subject: DEFAULT_EMAIL_TEMPLATE.subject,
          body: DEFAULT_EMAIL_TEMPLATE.body,
          isDefault: true,
        };
    });
    return NextResponse.json({ success: true, templates });
  } catch (error) {
    console.error("Notification templates list error", error);
    return NextResponse.json({ error: "Unable to load email templates." }, { status: 500 });
  }
}

export async function PUT(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const body = await request.json().catch(() => ({}));
    const { ok, errors, value } = validateTemplateInput(body);
    if (!ok) return NextResponse.json({ error: Object.values(errors)[0], errors }, { status: 400 });

    const now = new Date().toISOString();
    const { data: existing, error: lookupError } = await authenticated.supabaseClient
      .from("notification_templates")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("category", value.category)
      .maybeSingle();
    if (lookupError) {
      if (isMissing(lookupError)) return notAppliedResponse();
      throw lookupError;
    }

    if (existing) {
      const { error } = await authenticated.supabaseClient
        .from("notification_templates")
        .update({ subject: value.subject, body: value.body, updated_at: now })
        .eq("owner_id", authenticated.effectiveOwnerId)
        .eq("id", existing.id);
      if (error) {
        if (isMissing(error)) return notAppliedResponse();
        throw error;
      }
    } else {
      const { error } = await authenticated.supabaseClient
        .from("notification_templates")
        .insert({
          owner_id: authenticated.effectiveOwnerId,
          id: `notification_template_${crypto.randomUUID()}`,
          ...value,
          created_at: now,
          updated_at: now,
        });
      if (error) {
        if (isMissing(error)) return notAppliedResponse();
        throw error;
      }
    }
    const label = NOTIFICATION_CATEGORY_LABELS[value.category] || value.category;
    return NextResponse.json({
      success: true,
      message: `Saved the ${label.toLowerCase()} email template. New ${label.toLowerCase()} emails will use it.`,
    });
  } catch (error) {
    console.error("Notification template save error", error);
    return NextResponse.json({ error: "Unable to save this email template." }, { status: 500 });
  }
}

export async function DELETE(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const category = new URL(request.url).searchParams.get("category") || "";
    if (!NOTIFICATION_CATEGORIES.includes(category)) {
      return NextResponse.json(
        { error: `Category must be one of: ${NOTIFICATION_CATEGORIES.join(", ")}.` },
        { status: 400 },
      );
    }
    const { data: existing, error: lookupError } = await authenticated.supabaseClient
      .from("notification_templates")
      .select("*")
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("category", category)
      .maybeSingle();
    if (lookupError) {
      if (isMissing(lookupError)) return notAppliedResponse();
      throw lookupError;
    }
    const label = NOTIFICATION_CATEGORY_LABELS[category] || category;
    if (!existing) {
      return NextResponse.json({
        success: true,
        message: `${label} already uses the built-in default email template. Nothing was deleted.`,
      });
    }
    const { error } = await authenticated.supabaseClient
      .from("notification_templates")
      .delete()
      .eq("owner_id", authenticated.effectiveOwnerId)
      .eq("id", existing.id);
    if (error) {
      if (isMissing(error)) return notAppliedResponse();
      throw error;
    }
    return NextResponse.json({
      success: true,
      message: `Deleted the saved ${label.toLowerCase()} email template. ${label} emails now use the built-in default.`,
    });
  } catch (error) {
    console.error("Notification template delete error", error);
    return NextResponse.json({ error: "Unable to delete this email template." }, { status: 500 });
  }
}
